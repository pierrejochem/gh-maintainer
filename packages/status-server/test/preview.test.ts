import type { PreviewResponse, PrSnapshot } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Db } from '../src/index.js';
import { buildServer, ingest, openDb, SNAPSHOT_TTL_MS } from '../src/index.js';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const JSON_HEADERS = { 'content-type': 'application/json' };
const WRITES = ['mergePr', 'comment', 'closeApprovalComment', 'deleteBranch'];

let db: Db;
let app: FastifyInstance;
let dir: string;
let clock: number;

function snap(n: number, over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    number: n,
    title: `Bump lodash from 4.17.20 to 4.17.21`,
    body: '',
    checks: 'success',
    mergeable: true,
    conflict: false,
    mergeableState: 'clean',
    headSha: 's',
    headRef: 'dependabot/x',
    baseRef: 'main',
    baseSha: 'b',
    foreignCommits: false,
    createdAt: '2026-12-01T00:00:00Z',
    ...over,
  };
}

type Fake = { listDependabotPrs: ReturnType<typeof vi.fn>; rateRemaining: ReturnType<typeof vi.fn>; touched: Set<string> };

/** Fake client: reads are spies, every write method throws, and every property a preview touches is recorded. */
function fakeGh(byRepo: Record<string, PrSnapshot[]> = {}, remaining = 5000): GitHub & Fake {
  const reads: Fake = {
    listDependabotPrs: vi.fn(async (repo: string, cap?: number) => (byRepo[repo] ?? []).slice(0, cap)),
    rateRemaining: vi.fn(() => remaining),
    touched: new Set<string>(),
  };
  return new Proxy(reads, {
    get(t, prop) {
      if (typeof prop === 'string' && prop !== 'touched') t.touched.add(prop);
      if (typeof prop === 'string' && WRITES.includes(prop)) throw new Error(`write method ${prop} called`);
      return (t as Record<string | symbol, unknown>)[prop];
    },
  }) as unknown as GitHub & Fake;
}

function makeApp(gh: GitHub, config?: string): void {
  // Named repos must be known to the server (repos table); seed a default set.
  for (const name of ['r', 'a', 'b', 'c']) db.prepare("INSERT OR IGNORE INTO repos (name, status, lastRunId) VALUES (?, 'ok', 'r1')").run(name);
  let configPath: string | undefined;
  if (config !== undefined) {
    configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, config);
  }
  app = buildServer({
    db,
    eventToken: 't',
    gh,
    previewNow: () => clock,
    info: { version: 'dev', commit: 'x', owner: 'o', startedAt: 'now', ...(configPath ? { configPath } : {}) },
  });
}

const post = (body: unknown) => app.inject({ method: 'POST', url: '/preview', headers: JSON_HEADERS, payload: JSON.stringify(body) });
const json = async (body: unknown): Promise<PreviewResponse> => (await post(body)).json();

function seedRepo(name: string, prs: number[]): void {
  db.prepare("INSERT INTO repos (name, status, lastRunId) VALUES (?, 'ok', 'r1')").run(name);
  ingest(db, [{ runId: 'r1', ts: '2026-12-23T10:00:00.000Z', type: 'repo.dependabot_prs', repo: name, data: { prs } }], () => {});
}

beforeEach(() => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'ghm-preview-'));
  clock = NOW;
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('POST /preview', () => {
  test('rejects invalid policy with 400 and issues', async () => {
    makeApp(fakeGh());
    const res = await post({ policy: { autoMergeTypes: ['huge'], bogus: 1 }, repo: 'r' });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.length).toBeGreaterThan(0);
  });

  test('requires application/json', async () => {
    makeApp(fakeGh());
    const res = await app.inject({ method: 'POST', url: '/preview', payload: '{}' });
    expect(res.statusCode).toBe(415);
  });

  test('each verdict reachable', async () => {
    const gh = fakeGh({
      r: [
        snap(1), // merge
        snap(2, { checks: 'pending' }), // wait checks
        snap(3, { checks: 'failure' }), // wait checks-failed
        snap(4, { mergeableState: 'blocked' }), // wait blocked
        snap(5, { createdAt: '2026-12-23T11:00:00Z' }), // wait too-new (policy below: 24h)
        snap(6, { title: 'Bump lodash from 4.17.20 to 5.0.0' }), // approve major
        snap(7, { foreignCommits: true }), // approve manual-fix
        snap(8, { conflict: true, mergeable: false, mergeableState: 'dirty' }), // stuck
      ],
    });
    makeApp(gh);
    const out = await json({ policy: { minReleaseAgeHours: 24 }, repo: 'r' });
    const got = out.repos[0]!.prs.map((p) => [p.pr, p.verdict, p.reason]);
    expect(got).toEqual([
      [1, 'merge', undefined],
      [2, 'wait', 'checks'],
      [3, 'wait', 'checks-failed'],
      [4, 'wait', 'blocked'],
      [5, 'wait', 'too-new'],
      [6, 'approve', 'major'],
      [7, 'approve', 'manual-fix'],
      [8, 'stuck', 'dirty'],
    ]);
    expect(out.repos[0]!.prs[0]!.url).toBe('https://github.com/o/r/pull/1');
  });

  test('current differs from candidate', async () => {
    makeApp(fakeGh({ r: [snap(1, { title: 'Bump x from 1.0.0 to 1.1.0' })] }), 'owner: o\ndependabot:\n  autoMergeTypes: [patch]\n');
    const out = await json({ policy: { autoMergeTypes: ['patch', 'minor'] }, repo: 'r' });
    expect(out.repos[0]!.prs[0]).toMatchObject({ verdict: 'merge', current: 'approve', currentReason: 'major' });
  });

  test('current is absent when the live config is unreadable', async () => {
    makeApp(fakeGh({ r: [snap(1)] }));
    const out = await json({ policy: {}, repo: 'r' });
    expect(out.repos[0]!.prs[0]).not.toHaveProperty('current');
  });

  test('second call within 60 s costs zero listDependabotPrs calls and sets cached', async () => {
    const gh = fakeGh({ r: [snap(1)] });
    makeApp(gh);
    expect((await json({ policy: {}, repo: 'r' })).cached).toBe(false);
    clock += SNAPSHOT_TTL_MS - 1;
    const second = await json({ policy: { minReleaseAgeHours: 1 }, repo: 'r' });
    expect(second.cached).toBe(true);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1);
    clock += 1;
    expect((await json({ policy: {}, repo: 'r' })).cached).toBe(false);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(2);
  });

  test('concurrent requests share one fetch', async () => {
    const gh = fakeGh({ r: [snap(1)] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    gh.listDependabotPrs.mockImplementation(async () => {
      await gate;
      return [snap(1)];
    });
    makeApp(gh);
    const a = post({ policy: {}, repo: 'r' });
    const b = post({ policy: {}, repo: 'r' });
    await vi.waitFor(() => expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.statusCode, rb.statusCode]).toEqual([200, 200]);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1);
  });

  test('concurrent requests share one failed fetch (one GitHub call, both 502)', async () => {
    const gh = fakeGh();
    let fail!: () => void;
    const gate = new Promise<void>((_, rej) => (fail = () => rej(new Error('boom'))));
    gh.listDependabotPrs.mockImplementation(() => gate);
    makeApp(gh);
    const a = post({ policy: {}, repo: 'r' });
    const b = post({ policy: {}, repo: 'r' });
    await vi.waitFor(() => expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1));
    fail();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.statusCode, rb.statusCode]).toEqual([502, 502]);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1);
  });

  test('a request that waited on another request fetch reports cached false', async () => {
    const gh = fakeGh({ r: [snap(1)] });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    gh.listDependabotPrs.mockImplementation(async () => {
      await gate;
      return [snap(1)];
    });
    makeApp(gh);
    const a = post({ policy: {}, repo: 'r' });
    const b = post({ policy: {}, repo: 'r' });
    await vi.waitFor(() => expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.json().cached, rb.json().cached]).toEqual([false, false]);
  });

  test('at most one fetch in flight server-wide', async () => {
    const gh = fakeGh();
    let active = 0;
    let peak = 0;
    gh.listDependabotPrs.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return [snap(1)];
    });
    makeApp(gh);
    await Promise.all(['a', 'b', 'c'].map((repo) => post({ policy: {}, repo })));
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
  });

  test('caps at 10 repos and sets truncated', async () => {
    const byRepo: Record<string, PrSnapshot[]> = {};
    for (let i = 0; i < 12; i++) {
      const name = `r${String(i).padStart(2, '0')}`;
      byRepo[name] = [snap(1)];
      seedRepo(name, [1]);
    }
    const gh = fakeGh(byRepo);
    makeApp(gh);
    const out = await json({ policy: {} });
    expect(out.repos).toHaveLength(10);
    expect(out.truncated).toBe(true);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(10);
  });

  test('exactly 10 repos is not truncated', async () => {
    const byRepo: Record<string, PrSnapshot[]> = {};
    for (let i = 0; i < 10; i++) {
      const name = `r${String(i).padStart(2, '0')}`;
      byRepo[name] = [snap(1)];
      seedRepo(name, [1]);
    }
    const gh = fakeGh(byRepo);
    makeApp(gh);
    const out = await json({ policy: {} });
    expect(out.repos).toHaveLength(10);
    expect(out.truncated).toBe(false);
  });

  test('caps at 100 PRs and sets truncated', async () => {
    const many = Array.from({ length: 150 }, (_, i) => snap(i + 1));
    makeApp(fakeGh({ r: many }));
    const out = await json({ policy: {}, repo: 'r' });
    expect(out.repos[0]!.prs).toHaveLength(100);
    expect(out.truncated).toBe(true);
  });

  test('asks GitHub for at most 101 PRs (cap + 1 to detect truncation)', async () => {
    const many = Array.from({ length: 150 }, (_, i) => snap(i + 1));
    const gh = fakeGh({ r: many });
    makeApp(gh);
    const out = await json({ policy: {}, repo: 'r' });
    expect(gh.listDependabotPrs).toHaveBeenCalledWith('r', 101);
    expect(out.repos[0]!.prs).toHaveLength(100);
    expect(out.truncated).toBe(true);
  });

  test('a PR count exactly at the cap is not truncated', async () => {
    makeApp(fakeGh({ r: Array.from({ length: 100 }, (_, i) => snap(i + 1)) }));
    expect((await json({ policy: {}, repo: 'r' })).truncated).toBe(false);
  });

  test('stops fetching further repos once 100 PRs are collected', async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => snap(i + 1));
    seedRepo('a', [1]);
    seedRepo('b', [1]);
    const gh = fakeGh({ a: hundred, b: [snap(1)] });
    makeApp(gh);
    const out = await json({ policy: {} });
    expect(out.repos.map((r) => r.repo)).toEqual(['a']);
    expect(out.truncated).toBe(true);
    expect(gh.listDependabotPrs).toHaveBeenCalledTimes(1);
    expect(gh.listDependabotPrs).toHaveBeenCalledWith('a', 101);
  });

  test('rate floor 500 returns 503', async () => {
    const gh = fakeGh({ r: [snap(1)] }, 499);
    makeApp(gh);
    const res = await post({ policy: {}, repo: 'r' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github rate limit low' });
    expect(gh.listDependabotPrs).not.toHaveBeenCalled();
  });

  test('rate remaining exactly 500 is allowed', async () => {
    makeApp(fakeGh({ r: [snap(1)] }, 500));
    expect((await post({ policy: {}, repo: 'r' })).statusCode).toBe(200);
  });

  test('RateLimitedError returns 503', async () => {
    const gh = fakeGh();
    gh.listDependabotPrs.mockRejectedValue(new RateLimitedError('secret detail'));
    makeApp(gh);
    const res = await post({ policy: {}, repo: 'r' });
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('secret');
  });

  test('other GitHub failure returns 502 with a generic body and is not cached', async () => {
    const gh = fakeGh({ r: [snap(1)] });
    gh.listDependabotPrs.mockRejectedValueOnce(new Error('boom token=abc'));
    makeApp(gh);
    const res = await post({ policy: {}, repo: 'r' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'github error' });
    expect((await post({ policy: {}, repo: 'r' })).statusCode).toBe(200);
  });

  test('502 logs status and error name at warn, never the message', async () => {
    const gh = fakeGh({ r: [snap(1)] });
    gh.listDependabotPrs.mockRejectedValueOnce(Object.assign(new TypeError('boom token=abc'), { status: 500 }));
    let logs = '';
    app = buildServer({
      db,
      eventToken: 't',
      gh,
      previewNow: () => clock,
      logStream: new Writable({ write: (c: Buffer, _e, cb) => ((logs += c.toString()), cb()) }),
      info: { version: 'dev', commit: 'x', owner: 'o', startedAt: 'now' },
    });
    db.prepare("INSERT OR IGNORE INTO repos (name, status, lastRunId) VALUES ('r', 'ok', 'r1')").run();
    expect((await post({ policy: {}, repo: 'r' })).statusCode).toBe(502);
    expect(logs).toContain('"errName":"TypeError"');
    expect(logs).toContain('"upstreamStatus":500');
    expect(logs).not.toContain('token=abc');
  });

  test('never calls write methods', async () => {
    const gh = fakeGh({ r: [snap(1), snap(2, { conflict: true, mergeableState: 'dirty' })] });
    makeApp(gh, 'owner: o\n');
    const res = await post({ policy: {} , repo: 'r' });
    expect(res.statusCode).toBe(200);
    // Only the two read methods were reached: a write method would also have been recorded here.
    expect([...gh.touched].sort()).toEqual(['listDependabotPrs', 'rateRemaining']);
  });

  test('repo with zero PRs returns empty list', async () => {
    seedRepo('empty', []);
    makeApp(fakeGh());
    const res = await post({ policy: {}, repo: 'empty' });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos).toEqual([{ repo: 'empty', prs: [] }]);
  });

  test('named repo absent from the repos table returns empty with no GitHub call', async () => {
    const gh = fakeGh({ unknown: [snap(1)] });
    makeApp(gh);
    const res = await post({ policy: {}, repo: 'unknown' });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos).toEqual([]);
    expect(gh.listDependabotPrs).not.toHaveBeenCalled();
  });

  test('repo in the table whose GitHub call 404s returns 502, no write', async () => {
    seedRepo('r', [1]);
    const gh = fakeGh();
    gh.listDependabotPrs.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    makeApp(gh);
    const res = await post({ policy: {}, repo: 'r' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'github error' });
  });

  test.each(['a/b', '..', '', 'x'.repeat(101)])('invalid repo name %j returns 400', async (repo) => {
    const gh = fakeGh();
    makeApp(gh);
    expect((await post({ policy: {}, repo })).statusCode).toBe(400);
    expect(gh.listDependabotPrs).not.toHaveBeenCalled();
  });

  test('omitted repo uses repos whose latest dependabot_prs event listed >= 1 PR, intersected with repos table', async () => {
    seedRepo('has-prs', [1]);
    seedRepo('later-empty', [1]);
    ingest(db, [{ runId: 'r2', ts: '2026-12-23T11:00:00.000Z', type: 'repo.dependabot_prs', repo: 'later-empty', data: { prs: [] } }], () => {});
    // event but no repos row
    ingest(db, [{ runId: 'r1', ts: '2026-12-23T10:00:00.000Z', type: 'repo.dependabot_prs', repo: 'gone', data: { prs: [3] } }], () => {});
    // repos row but no event
    db.prepare("INSERT INTO repos (name, status, lastRunId) VALUES ('no-event', 'ok', 'r1')").run();
    const gh = fakeGh({ 'has-prs': [snap(1)] });
    makeApp(gh);
    const out = await json({ policy: {} });
    expect(out.repos.map((r) => r.repo)).toEqual(['has-prs']);
    expect(gh.listDependabotPrs.mock.calls.map((c) => c[0])).toEqual(['has-prs']);
  });

  test('omitted repo with nothing to evaluate answers empty without GitHub calls', async () => {
    const gh = fakeGh();
    makeApp(gh);
    const out = await json({ policy: {} });
    expect(out).toMatchObject({ repos: [], truncated: false });
    expect(gh.listDependabotPrs).not.toHaveBeenCalled();
  });
});
