import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppTokenMinter } from '@ghm/github';

export interface FixPodSpec {
  name: string;
  secretName: string;
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
}

export interface KubePods {
  createSecret(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void>;
  createPod(spec: FixPodSpec): Promise<void>;
  deletePod(name: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  listPods(label: string): Promise<{ name: string; createdAt: string }[]>;
  listSecrets(label: string): Promise<{ name: string; createdAt: string }[]>;
}

export interface FixSessions {
  open(repo: string, pr: number, refs: { headRef: string; baseRef: string }): Promise<{ id: string; ticket: string }>;
  redeem(id: string, ticket: string): boolean;
  touch(id: string): void;
  close(id: string, reason?: string): Promise<void>;
  reap(): Promise<number>;
  adopt(): Promise<number>;
  podName(id: string): string | undefined;
}

export interface FixSessionsDeps {
  kube: KubePods;
  mint: AppTokenMinter['mint'];
  /** Best-effort revoke of the session's installation token when the session ends. */
  revoke?: AppTokenMinter['revoke'];
  /** Audit hook for session lifecycle lines. Fields never carry tokens or tickets. */
  log?: (msg: string, fields: Record<string, unknown>) => void;
  now: () => Date;
  image: string;
  owner: string;
  idleMs?: number;
  maxMs?: number;
  ticketTtlMs?: number;
  /** Test hook for session ids only. Tickets always use real randomness. */
  randomId?: () => string;
}

interface Session {
  id: string;
  key: string;
  podName: string;
  secretName: string;
  repo: string;
  pr: number;
  token: string;
  createdAt: number;
  lastActive: number;
  ticketHash?: Buffer;
  ticketExpires: number;
}

const APP_LABEL = 'app=fix-shell';
const POD_PREFIX = 'fix-shell-';
const SECRET_PREFIX = 'fix-';

/** Wrap a client error without carrying its message, body or cause (they may echo the token). */
function sanitized(op: string, err: unknown): Error {
  const e = err as { code?: unknown; statusCode?: unknown; response?: { statusCode?: unknown } } | null;
  const raw = e?.code ?? e?.statusCode ?? e?.response?.statusCode;
  const code = typeof raw === 'number' ? String(raw) : 'unknown';
  return new Error(`${op} failed: HTTP ${code}`);
}
const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export function createFixSessions(deps: FixSessionsDeps): FixSessions {
  const idleMs = deps.idleMs ?? 30 * 60_000;
  const maxMs = deps.maxMs ?? 55 * 60_000;
  const ticketTtlMs = deps.ticketTtlMs ?? 60_000;
  const newId = deps.randomId ?? (() => randomBytes(16).toString('hex'));

  const byId = new Map<string, Session>();
  const byKey = new Map<string, Session>();
  const inflight = new Map<string, Promise<Session>>();
  const usedIds = new Set<string>();
  const pendingDeletes = new Set<string>();
  const nowMs = (): number => deps.now().getTime();
  const isStale = (s: Session, t: number): boolean => t - s.lastActive > idleMs || t - s.createdAt > maxMs;

  function issueTicket(s: Session): string {
    const ticket = randomBytes(16).toString('hex');
    s.ticketHash = sha(ticket);
    s.ticketExpires = nowMs() + ticketTtlMs;
    return ticket;
  }

  async function del(kind: 'pod' | 'secret', name: string): Promise<void> {
    try {
      await (kind === 'pod' ? deps.kube.deletePod(name) : deps.kube.deleteSecret(name));
      pendingDeletes.delete(`${kind}:${name}`);
    } catch {
      pendingDeletes.add(`${kind}:${name}`);
    }
  }

  async function create(
    key: string,
    repo: string,
    pr: number,
    refs: { headRef: string; baseRef: string },
  ): Promise<Session> {
    const { token } = await deps.mint(repo, deps.owner);
    let id = newId();
    while (usedIds.has(id)) id = newId();
    usedIds.add(id);
    const secretName = `${SECRET_PREFIX}${id}`;
    const name = `${POD_PREFIX}${id}`;
    try {
      await deps.kube.createSecret(secretName, { token }, { app: 'fix-shell', session: id });
    } catch (err) {
      throw sanitized('createSecret', err);
    }
    try {
      await deps.kube.createPod({
        name,
        secretName,
        image: deps.image,
        env: { REPO: repo, OWNER: deps.owner, HEAD_REF: refs.headRef, BASE_REF: refs.baseRef },
        labels: { app: 'fix-shell', session: id },
      });
    } catch (err) {
      // The pod may exist even though the call failed (e.g. a timeout): remove it too.
      await del('pod', name);
      await del('secret', secretName);
      await revokeToken(token);
      throw sanitized('createPod', err);
    }
    const t = nowMs();
    const s: Session = { id, key, podName: name, secretName, repo, pr, token, createdAt: t, lastActive: t, ticketExpires: 0 };
    byId.set(id, s);
    byKey.set(key, s);
    return s;
  }

  async function revokeToken(token: string): Promise<void> {
    try {
      await deps.revoke?.(token);
    } catch {
      /* best effort */
    }
  }

  async function close(id: string, reason = 'closed'): Promise<void> {
    const s = byId.get(id);
    if (!s) return;
    byId.delete(id);
    if (byKey.get(s.key) === s) byKey.delete(s.key);
    await del('pod', s.podName);
    await del('secret', s.secretName);
    await revokeToken(s.token);
    deps.log?.('fix session closed', { repo: s.repo, pr: s.pr, session: s.id, reason });
  }

  const staleReason = (s: Session, t: number): string => (t - s.createdAt > maxMs ? 'max-age' : 'idle');

  return {
    async open(repo, pr, refs) {
      const key = `${repo}#${pr}`;
      for (;;) {
        let s = byKey.get(key);
        if (s && isStale(s, nowMs())) {
          await close(s.id, staleReason(s, nowMs()));
          s = undefined;
        }
        if (!s) {
          let p = inflight.get(key);
          if (!p) {
            p = create(key, repo, pr, refs).finally(() => inflight.delete(key));
            inflight.set(key, p);
          }
          s = await p;
        }
        if (byId.get(s.id) !== s) continue; // closed while we waited
        s.lastActive = nowMs();
        return { id: s.id, ticket: issueTicket(s) };
      }
    },

    redeem(id, ticket) {
      if (typeof id !== 'string' || typeof ticket !== 'string') return false;
      const s = byId.get(id);
      if (!s?.ticketHash) return false;
      const ok = timingSafeEqual(s.ticketHash, sha(ticket)) && nowMs() <= s.ticketExpires;
      if (!ok) return false;
      s.ticketHash = undefined;
      return true;
    },

    touch(id) {
      const s = byId.get(id);
      if (s) s.lastActive = nowMs();
    },

    close,

    async reap() {
      for (const entry of [...pendingDeletes]) {
        const i = entry.indexOf(':');
        await del(entry.slice(0, i) as 'pod' | 'secret', entry.slice(i + 1));
      }
      let n = 0;
      for (const s of [...byId.values()]) {
        if (byId.get(s.id) !== s || !isStale(s, nowMs())) continue;
        await close(s.id, staleReason(s, nowMs()));
        n++;
      }
      return n;
    },

    async adopt() {
      const [pods, secrets] = await Promise.all([
        deps.kube.listPods(APP_LABEL).catch((err: unknown) => {
          throw sanitized('listPods', err);
        }),
        deps.kube.listSecrets(APP_LABEL).catch((err: unknown) => {
          throw sanitized('listSecrets', err);
        }),
      ]);
      let n = 0;
      const handled = new Set<string>();
      for (const p of pods) {
        const session = p.name.startsWith(POD_PREFIX) ? p.name.slice(POD_PREFIX.length) : undefined;
        if (session !== undefined && usedIds.has(session)) continue;
        await del('pod', p.name);
        if (session) {
          handled.add(`${SECRET_PREFIX}${session}`);
          await del('secret', `${SECRET_PREFIX}${session}`);
        }
        n++;
      }
      for (const sec of secrets) {
        if (handled.has(sec.name)) continue;
        const session = sec.name.startsWith(SECRET_PREFIX) ? sec.name.slice(SECRET_PREFIX.length) : undefined;
        if (session !== undefined && usedIds.has(session)) continue;
        await del('secret', sec.name);
        n++;
      }
      return n;
    },

    podName: (id) => byId.get(id)?.podName,
  };
}
