import { describe, expect, it } from 'vitest';
import { createFixSessions, type FixPodSpec, type KubePods } from '../src/fix-sessions.js';

const TOKEN = 'ghs_SECRETTOKENVALUE';

function setup(over: { failRevoke?: boolean; failSecret?: boolean; failPod?: boolean; failMint?: boolean; failDeletePod?: boolean; leakErr?: boolean } = {}) {
  let t = 1_000_000;
  const calls: string[] = [];
  const pods = new Map<string, { spec: FixPodSpec; createdAt: string }>();
  const secrets = new Map<string, Record<string, string>>();
  const secretLabels = new Map<string, Record<string, string>>();
  const extraSecrets: { name: string; createdAt: string }[] = [];
  const hooks: { beforeList?: () => Promise<void>; beforeListSecrets?: () => Promise<void>; failDeletes?: boolean } = {};
  const extra: { name: string; createdAt: string }[] = [];
  const kube: KubePods = {
    async createSecret(name, data, labels) {
      calls.push(`createSecret:${name}`);
      secretLabels.set(name, labels);
      if (over.leakErr) throw Object.assign(new Error(`body: ${TOKEN}`), { code: 422, cause: new Error(TOKEN) });
      if (over.failSecret) throw new Error('secret boom');
      secrets.set(name, data);
    },
    async createPod(spec) {
      calls.push(`createPod:${spec.name}`);
      if (over.failPod) throw new Error('pod boom');
      pods.set(spec.name, { spec, createdAt: new Date(t).toISOString() });
    },
    async deletePod(name) {
      calls.push(`deletePod:${name}`);
      if (hooks.failDeletes) throw new Error('down');
      pods.delete(name);
      const i = extra.findIndex((e) => e.name === name);
      if (i >= 0) extra.splice(i, 1);
      if (over.failDeletePod) throw new Error('delete boom');
    },
    async deleteSecret(name) {
      calls.push(`deleteSecret:${name}`);
      if (hooks.failDeletes) throw new Error('down');
      secrets.delete(name);
      const j = extraSecrets.findIndex((e) => e.name === name);
      if (j >= 0) extraSecrets.splice(j, 1);
    },
    async listPods() {
      await hooks.beforeList?.();
      return [...[...pods].map(([name, p]) => ({ name, createdAt: p.createdAt })), ...extra];
    },
    async listSecrets() {
      await hooks.beforeListSecrets?.();
      return [...[...secrets.keys()].map((name) => ({ name, createdAt: 'x' })), ...extraSecrets];
    },
  };
  let n = 0;
  const revoked: string[] = [];
  const logs: { msg: string; fields: Record<string, unknown> }[] = [];
  const mintCalls: [string, string][] = [];
  const sessions = createFixSessions({
    kube,
    mint: async (repo, owner) => {
      mintCalls.push([repo, owner]);
      if (over.failMint) throw new Error('mint boom');
      return { token: TOKEN, expiresAt: 'x' };
    },
    revoke: async (token) => {
      revoked.push(token);
      if (over.failRevoke) throw new Error('revoke boom');
    },
    log: (msg, fields) => logs.push({ msg, fields }),
    now: () => new Date(t),
    image: 'img:1',
    owner: 'me',
    randomId: () => `id${++n}`,
  });
  return { revoked, logs, sessions, kube, secretLabels, extraSecrets, hooks, calls, pods, secrets, extra, mintCalls, advance: (ms: number) => (t += ms) };
}
const refs = { headRef: 'dependabot/x', baseRef: 'main' };
const MIN = 60_000;

describe('fix sessions', () => {
  it('creates Secret before Pod; token only in Secret', async () => {
    const s = setup();
    const { id } = await s.sessions.open('r', 1, refs);
    expect(s.calls).toEqual([`createSecret:fix-${id}`, `createPod:fix-shell-${id}`]);
    expect(s.mintCalls).toEqual([['r', 'me']]);
    expect(s.secrets.get(`fix-${id}`)).toEqual({ token: TOKEN });
    expect(s.secretLabels.get(`fix-${id}`)).toEqual({ app: 'fix-shell', session: id });
    const spec = s.pods.get(`fix-shell-${id}`)!.spec;
    expect(spec.secretName).toBe(`fix-${id}`);
    expect(spec.image).toBe('img:1');
    expect(spec.labels).toEqual({ app: 'fix-shell', session: id });
    expect(spec.env).toEqual({ REPO: 'r', OWNER: 'me', HEAD_REF: 'dependabot/x', BASE_REF: 'main' });
    expect(JSON.stringify(spec)).not.toContain(TOKEN);
    expect(s.sessions.podName(id)).toBe(`fix-shell-${id}`);
  });

  it('same PR returns same id with fresh ticket; old ticket dead', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    const b = await s.sessions.open('r', 1, refs);
    expect(b.id).toBe(a.id);
    expect(b.ticket).not.toBe(a.ticket);
    expect(s.calls.filter((c) => c.startsWith('createPod'))).toHaveLength(1);
    expect(s.sessions.redeem(a.id, a.ticket)).toBe(false);
    expect(s.sessions.redeem(b.id, b.ticket)).toBe(true);
  });

  it('concurrent open dedupes', async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.sessions.open('r', 1, refs), s.sessions.open('r', 1, refs)]);
    expect(a.id).toBe(b.id);
    expect(s.calls.filter((c) => c.startsWith('createPod'))).toHaveLength(1);
    expect(s.mintCalls).toHaveLength(1);
    expect(s.sessions.redeem(a.id, a.ticket)).toBe(false);
    expect(s.sessions.redeem(b.id, b.ticket)).toBe(true);
  });

  it('different PRs get different sessions', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    const b = await s.sessions.open('r', 2, refs);
    expect(a.id).not.toBe(b.id);
  });

  it('redeem works once', async () => {
    const s = setup();
    const { id, ticket } = await s.sessions.open('r', 1, refs);
    expect(s.sessions.redeem(id, ticket)).toBe(true);
    expect(s.sessions.redeem(id, ticket)).toBe(false);
  });

  it('redeem rejects wrong ticket, unknown id, and expired ticket', async () => {
    const s = setup();
    const { id, ticket } = await s.sessions.open('r', 1, refs);
    expect(s.sessions.redeem(id, 'nope')).toBe(false);
    expect(s.sessions.redeem('unknown', ticket)).toBe(false);
    s.advance(60_001);
    expect(s.sessions.redeem(id, ticket)).toBe(false);
  });

  it('redeem still ok just inside ttl', async () => {
    const s = setup();
    const { id, ticket } = await s.sessions.open('r', 1, refs);
    s.advance(59_999);
    expect(s.sessions.redeem(id, ticket)).toBe(true);
  });

  it('real tickets are 128-bit hex even with injected ids', async () => {
    const s = setup();
    const { ticket } = await s.sessions.open('r', 1, refs);
    expect(ticket).toMatch(/^[0-9a-f]{32}$/);
  });

  it('reap closes idle sessions, touch extends', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    const b = await s.sessions.open('r', 2, refs);
    s.advance(20 * MIN);
    s.sessions.touch(b.id);
    s.advance(11 * MIN);
    expect(await s.sessions.reap()).toBe(1);
    expect(s.sessions.podName(a.id)).toBeUndefined();
    expect(s.sessions.podName(b.id)).toBeDefined();
    expect(s.pods.has(`fix-shell-${a.id}`)).toBe(false);
    expect(s.secrets.has(`fix-${a.id}`)).toBe(false);
  });

  it('reap closes sessions older than max even if active', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    for (let i = 0; i < 5; i++) {
      s.advance(25 * MIN);
      s.sessions.touch(a.id);
    }
    expect(await s.sessions.reap()).toBe(1);
    expect(s.sessions.podName(a.id)).toBeUndefined();
  });

  it('reap returns 0 when nothing is stale', async () => {
    const s = setup();
    await s.sessions.open('r', 1, refs);
    expect(await s.sessions.reap()).toBe(0);
  });

  it('closed PR can be opened again with a new id', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    await s.sessions.close(a.id);
    const b = await s.sessions.open('r', 1, refs);
    expect(b.id).not.toBe(a.id);
  });

  it('createPod failure deletes Secret and rethrows', async () => {
    const s = setup({ failPod: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('createPod failed');
    expect(s.secrets.size).toBe(0);
    expect(s.calls.some((c) => c.startsWith('deleteSecret'))).toBe(true);
  });

  it('createPod failure also deletes a possibly created pod and revokes the token', async () => {
    const s = setup({ failPod: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('createPod failed');
    const i = s.calls.findIndex((c) => c.startsWith('deletePod'));
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(s.calls.findIndex((c) => c.startsWith('deleteSecret')));
    expect(s.revoked).toEqual([TOKEN]);
  });

  it('the hard limit defaults to 55 minutes, shorter than the token lifetime', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    for (let i = 0; i < 5; i++) {
      s.advance(10 * MIN);
      s.sessions.touch(a.id);
    }
    expect(await s.sessions.reap()).toBe(0);
    s.advance(5.5 * MIN);
    s.sessions.touch(a.id);
    expect(await s.sessions.reap()).toBe(1);
  });

  it('close and reap revoke the session token (best effort) and log the reason', async () => {
    const s = setup({ failRevoke: true });
    const a = await s.sessions.open('r', 1, refs);
    await s.sessions.close(a.id, 'requested');
    expect(s.revoked).toEqual([TOKEN]);
    const b = await s.sessions.open('r', 2, refs);
    s.advance(31 * MIN);
    await s.sessions.reap();
    expect(s.revoked).toEqual([TOKEN, TOKEN]);
    expect(s.logs.map((l) => [l.msg, l.fields.session, l.fields.reason])).toEqual([
      ['fix session closed', a.id, 'requested'],
      ['fix session closed', b.id, 'idle'],
    ]);
    expect(JSON.stringify(s.logs)).not.toContain(TOKEN);
  });

  it('createSecret failure creates no pod', async () => {
    const s = setup({ failSecret: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('createSecret failed');
    expect(s.calls.some((c) => c.startsWith('createPod'))).toBe(false);
  });

  it('mint failure creates nothing and rethrows', async () => {
    const s = setup({ failMint: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('mint boom');
    expect(s.calls).toEqual([]);
  });

  it('failed open can be retried', async () => {
    const s = setup({ failMint: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow();
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow();
    expect(s.mintCalls).toHaveLength(2);
  });

  it('close deletes pod and secret even if the first delete throws', async () => {
    const s = setup({ failDeletePod: true });
    const { id } = await s.sessions.open('r', 1, refs);
    await expect(s.sessions.close(id)).resolves.toBeUndefined();
    expect(s.calls).toContain(`deleteSecret:fix-${id}`);
    expect(s.sessions.podName(id)).toBeUndefined();
  });

  it('close of unknown id is a no-op', async () => {
    const s = setup();
    await s.sessions.close('nope');
    expect(s.calls).toEqual([]);
  });

  it('adopt deletes unknown labelled pods and keeps live ones', async () => {
    const s = setup();
    const live = await s.sessions.open('r', 1, refs);
    s.extra.push({ name: 'fix-shell-stale', createdAt: 'x' });
    expect(await s.sessions.adopt()).toBe(1);
    expect(s.calls).toContain('deletePod:fix-shell-stale');
    expect(s.calls).toContain('deleteSecret:fix-stale');
    expect(s.sessions.podName(live.id)).toBeDefined();
    expect(s.pods.has(`fix-shell-${live.id}`)).toBe(true);
  });

  it('wraps createSecret/createPod errors without message, body or cause', async () => {
    const s = setup({ leakErr: true });
    const err = (await s.sessions.open('r', 1, refs).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('createSecret failed: HTTP 422');
    expect(err.message).not.toContain(TOKEN);
    expect(err.cause).toBeUndefined();
    const p = setup({ failPod: true });
    const e2 = (await p.sessions.open('r', 1, refs).catch((e: unknown) => e)) as Error;
    expect(e2.message).toBe('createPod failed: HTTP unknown');
    expect(e2.cause).toBeUndefined();
  });

  it('adopt keeps a session that finishes opening during listPods', async () => {
    const s = setup();
    let release!: () => void;
    s.hooks.beforeList = () => new Promise<void>((r) => (release = r));
    const adopting = s.sessions.adopt();
    const { id } = await s.sessions.open('r', 1, refs);
    release(); // the pod list is taken only now, so it includes the new pod
    expect(await adopting).toBe(0);
    expect(s.calls).not.toContain(`deletePod:fix-shell-${id}`);
    expect(s.calls).not.toContain(`deleteSecret:fix-${id}`);
    expect(s.pods.has(`fix-shell-${id}`)).toBe(true);
  });

  it('adopt skips an in-flight session whose pod is listed', async () => {
    const s = setup();
    const { id } = await s.sessions.open('r', 1, refs);
    s.hooks.beforeList = async () => void (await s.sessions.close(id).then(() => undefined));
    // pod listed then session closed during list: id stays in usedIds so nothing is double-deleted/adopted
    expect(await s.sessions.adopt()).toBe(0);
  });

  it('adopt wraps listPods/listSecrets errors without message, body or cause', async () => {
    const leak = () => Object.assign(new Error(`body: ${TOKEN}`), { code: 403, cause: new Error(TOKEN) });
    const s = setup();
    s.hooks.beforeList = async () => {
      throw leak();
    };
    const e1 = (await s.sessions.adopt().catch((e: unknown) => e)) as Error;
    expect(e1.message).toBe('listPods failed: HTTP 403');
    expect(e1.cause).toBeUndefined();
    const t = setup();
    t.hooks.beforeListSecrets = async () => {
      throw leak();
    };
    const e2 = (await t.sessions.adopt().catch((e: unknown) => e)) as Error;
    expect(e2.message).toBe('listSecrets failed: HTTP 403');
    expect(e2.cause).toBeUndefined();
    expect(JSON.stringify(e2) + String(e2.stack)).not.toContain(TOKEN);
  });

  it('adopt deletes unknown labelled secrets', async () => {
    const s = setup();
    const live = await s.sessions.open('r', 1, refs);
    s.extraSecrets.push({ name: 'fix-orphan', createdAt: 'x' });
    expect(await s.sessions.adopt()).toBe(1);
    expect(s.calls).toContain('deleteSecret:fix-orphan');
    expect(s.secrets.has(`fix-${live.id}`)).toBe(true);
  });

  it('open recreates a session past the idle limit', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    s.advance(31 * MIN);
    const b = await s.sessions.open('r', 1, refs);
    expect(b.id).not.toBe(a.id);
    expect(s.pods.has(`fix-shell-${a.id}`)).toBe(false);
    expect(s.pods.has(`fix-shell-${b.id}`)).toBe(true);
  });

  it('open recreates a session past the max age even if active', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    for (let i = 0; i < 5; i++) {
      s.advance(25 * MIN);
      s.sessions.touch(a.id);
    }
    const b = await s.sessions.open('r', 1, refs);
    expect(b.id).not.toBe(a.id);
  });

  it('open during an in-progress close creates a fresh session', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    let release!: () => void;
    const origDelete = s.kube.deletePod.bind(s.kube);
    s.kube.deletePod = (name) => new Promise<void>((r) => (release = () => void origDelete(name).then(r)));
    const closing = s.sessions.close(a.id);
    const b = await s.sessions.open('r', 1, refs);
    expect(b.id).not.toBe(a.id);
    expect(s.sessions.podName(b.id)).toBeDefined();
    release();
    await closing;
  });

  it('reap rechecks staleness just before closing', async () => {
    const s = setup();
    const a = await s.sessions.open('r', 1, refs);
    const b = await s.sessions.open('r', 2, refs);
    s.advance(31 * MIN);
    // while a's close is in flight, b becomes active again
    s.hooks.failDeletes = false;
    const origDelete = s.kube.deletePod.bind(s.kube);
    s.kube.deletePod = async (name) => {
      s.sessions.touch(b.id);
      return origDelete(name);
    };
    expect(await s.sessions.reap()).toBe(1);
    expect(s.sessions.podName(a.id)).toBeUndefined();
    expect(s.sessions.podName(b.id)).toBeDefined();
  });

  it('close with a failing kube queues deletes; reap retries them', async () => {
    const s = setup();
    const { id } = await s.sessions.open('r', 1, refs);
    s.hooks.failDeletes = true;
    await expect(s.sessions.close(id)).resolves.toBeUndefined();
    expect(s.secrets.has(`fix-${id}`)).toBe(true);
    expect(await s.sessions.reap()).toBe(0); // still failing, still queued
    s.hooks.failDeletes = false;
    expect(await s.sessions.reap()).toBe(0); // retried, closes no sessions
    expect(s.secrets.has(`fix-${id}`)).toBe(false);
    expect(s.pods.has(`fix-shell-${id}`)).toBe(false);
    const before = s.calls.length;
    await s.sessions.reap();
    expect(s.calls.length).toBe(before); // queue drained
  });

  it('redeem returns false for non-string input', async () => {
    const s = setup();
    const { id } = await s.sessions.open('r', 1, refs);
    expect(s.sessions.redeem(id, undefined as unknown as string)).toBe(false);
    expect(s.sessions.redeem(42 as unknown as string, 'x')).toBe(false);
  });
});
