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
  createSecret(name: string, data: Record<string, string>): Promise<void>;
  createPod(spec: FixPodSpec): Promise<void>;
  deletePod(name: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  listPods(label: string): Promise<{ name: string; createdAt: string }[]>;
}

export interface FixSessions {
  open(repo: string, pr: number, refs: { headRef: string; baseRef: string }): Promise<{ id: string; ticket: string }>;
  redeem(id: string, ticket: string): boolean;
  touch(id: string): void;
  close(id: string): Promise<void>;
  reap(): Promise<number>;
  adopt(): Promise<number>;
  podName(id: string): string | undefined;
}

export interface FixSessionsDeps {
  kube: KubePods;
  mint: AppTokenMinter['mint'];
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
  createdAt: number;
  lastActive: number;
  ticketHash?: Buffer;
  ticketExpires: number;
}

const APP_LABEL = 'app=fix-shell';
const POD_PREFIX = 'fix-shell-';
const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export function createFixSessions(deps: FixSessionsDeps): FixSessions {
  const idleMs = deps.idleMs ?? 30 * 60_000;
  const maxMs = deps.maxMs ?? 2 * 60 * 60_000;
  const ticketTtlMs = deps.ticketTtlMs ?? 60_000;
  const newId = deps.randomId ?? (() => randomBytes(16).toString('hex'));

  const byId = new Map<string, Session>();
  const byKey = new Map<string, Session>();
  const inflight = new Map<string, Promise<Session>>();
  const usedIds = new Set<string>();
  const nowMs = (): number => deps.now().getTime();

  function issueTicket(s: Session): string {
    const ticket = randomBytes(16).toString('hex');
    s.ticketHash = sha(ticket);
    s.ticketExpires = nowMs() + ticketTtlMs;
    return ticket;
  }

  async function create(
    key: string,
    repo: string,
    refs: { headRef: string; baseRef: string },
  ): Promise<Session> {
    const { token } = await deps.mint(repo, deps.owner);
    let id = newId();
    while (usedIds.has(id)) id = newId();
    usedIds.add(id);
    const secretName = `fix-${id}`;
    const name = `${POD_PREFIX}${id}`;
    await deps.kube.createSecret(secretName, { token });
    try {
      await deps.kube.createPod({
        name,
        secretName,
        image: deps.image,
        env: { REPO: repo, OWNER: deps.owner, HEAD_REF: refs.headRef, BASE_REF: refs.baseRef },
        labels: { app: 'fix-shell', session: id },
      });
    } catch (err) {
      await deps.kube.deleteSecret(secretName).catch(() => undefined);
      throw err;
    }
    const t = nowMs();
    const s: Session = { id, key, podName: name, secretName, createdAt: t, lastActive: t, ticketExpires: 0 };
    byId.set(id, s);
    byKey.set(key, s);
    return s;
  }

  async function removeResources(podName: string, secretName: string): Promise<void> {
    await deps.kube.deletePod(podName).catch(() => undefined);
    await deps.kube.deleteSecret(secretName).catch(() => undefined);
  }

  async function close(id: string): Promise<void> {
    const s = byId.get(id);
    if (!s) return;
    byId.delete(id);
    if (byKey.get(s.key) === s) byKey.delete(s.key);
    await removeResources(s.podName, s.secretName);
  }

  return {
    async open(repo, pr, refs) {
      const key = `${repo}#${pr}`;
      let s = byKey.get(key);
      if (!s) {
        let p = inflight.get(key);
        if (!p) {
          p = create(key, repo, refs).finally(() => inflight.delete(key));
          inflight.set(key, p);
        }
        s = await p;
      }
      s.lastActive = nowMs();
      return { id: s.id, ticket: issueTicket(s) };
    },

    redeem(id, ticket) {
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
      const t = nowMs();
      const stale = [...byId.values()].filter((s) => t - s.lastActive > idleMs || t - s.createdAt > maxMs);
      for (const s of stale) await close(s.id);
      return stale.length;
    },

    async adopt() {
      const live = new Set([...byId.values()].map((s) => s.podName));
      const pods = await deps.kube.listPods(APP_LABEL);
      let n = 0;
      for (const p of pods) {
        if (live.has(p.name)) continue;
        const session = p.name.startsWith(POD_PREFIX) ? p.name.slice(POD_PREFIX.length) : undefined;
        await deps.kube.deletePod(p.name).catch(() => undefined);
        if (session) await deps.kube.deleteSecret(`fix-${session}`).catch(() => undefined);
        n++;
      }
      return n;
    },

    podName: (id) => byId.get(id)?.podName,
  };
}
