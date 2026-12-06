import { describe, expect, it } from 'vitest';
import { createFixSessions, type FixPodSpec, type KubePods } from '../src/fix-sessions.js';

const TOKEN = 'ghs_SECRETTOKENVALUE';

function setup(over: { failSecret?: boolean; failPod?: boolean; failMint?: boolean; failDeletePod?: boolean } = {}) {
  let t = 1_000_000;
  const calls: string[] = [];
  const pods = new Map<string, { spec: FixPodSpec; createdAt: string }>();
  const secrets = new Map<string, Record<string, string>>();
  const extra: { name: string; createdAt: string }[] = [];
  const kube: KubePods = {
    async createSecret(name, data) {
      calls.push(`createSecret:${name}`);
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
      pods.delete(name);
      const i = extra.findIndex((e) => e.name === name);
      if (i >= 0) extra.splice(i, 1);
      if (over.failDeletePod) throw new Error('delete boom');
    },
    async deleteSecret(name) {
      calls.push(`deleteSecret:${name}`);
      secrets.delete(name);
    },
    async listPods() {
      return [...[...pods].map(([name, p]) => ({ name, createdAt: p.createdAt })), ...extra];
    },
  };
  let n = 0;
  const mintCalls: [string, string][] = [];
  const sessions = createFixSessions({
    kube,
    mint: async (repo, owner) => {
      mintCalls.push([repo, owner]);
      if (over.failMint) throw new Error('mint boom');
      return { token: TOKEN, expiresAt: 'x' };
    },
    now: () => new Date(t),
    image: 'img:1',
    owner: 'me',
    randomId: () => `id${++n}`,
  });
  return { sessions, kube, calls, pods, secrets, extra, mintCalls, advance: (ms: number) => (t += ms) };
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
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('pod boom');
    expect(s.secrets.size).toBe(0);
    expect(s.calls.some((c) => c.startsWith('deleteSecret'))).toBe(true);
  });

  it('createSecret failure creates no pod', async () => {
    const s = setup({ failSecret: true });
    await expect(s.sessions.open('r', 1, refs)).rejects.toThrow('secret boom');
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

  it('never leaks the token in thrown errors', async () => {
    const s = setup({ failPod: true });
    const err = await s.sessions.open('r', 1, refs).catch((e: unknown) => e);
    expect(String((err as Error).message) + String((err as Error).stack)).not.toContain(TOKEN);
  });
});
