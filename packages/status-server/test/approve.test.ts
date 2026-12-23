import type { AgentEvent, StoredEvent } from '@ghm/core';
import type { GitHub, PrDetails } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Db, SseHub } from '../src/index.js';
import { approve, buildServer, fileMergeMethod, createSseHub, getEventsAfter, ingest, openDb, reconcileApprovals, reject } from '../src/index.js';

const ID = 'r#7';
const URL_ID = encodeURIComponent(ID); // r%237
const JSON_HEADERS = { 'content-type': 'application/json' };

let db: Db;
let published: StoredEvent[];
const publish = (e: StoredEvent): void => void published.push(e);

function pr(over: Partial<PrDetails> = {}): PrDetails {
  return { number: 7, title: 'Bump x', body: '', checks: 'success', mergeable: true, conflict: false, mergeableState: 'clean', foreignCommits: false, createdAt: '2026-01-01T00:00:00Z', state: 'open', merged: false, headRef: 'dependabot/x', headSha: 'sha-checked', ...over };
}

type Fake = GitHub & { getPr: ReturnType<typeof vi.fn>; mergePr: ReturnType<typeof vi.fn>; closeApprovalComment: ReturnType<typeof vi.fn>; comment: ReturnType<typeof vi.fn> };

function fakeGh(details: PrDetails | (() => Promise<PrDetails>) = pr()): Fake {
  return {
    getPr: vi.fn(typeof details === 'function' ? details : async () => details),
    mergePr: vi.fn(async () => {}),
    closeApprovalComment: vi.fn(async () => {}),
    comment: vi.fn(async () => {}),
  } as unknown as Fake;
}

function request(repo = 'r', n = 7): void {
  const e: AgentEvent = { runId: 'run-1', ts: '2026-11-28T10:00:00.000Z', type: 'approval.requested', repo, data: { pr: n, title: 'Bump x', url: `https://github.com/o/${repo}/pull/${n}`, reason: 'major' } };
  ingest(db, [e], () => {});
}

function status(id = ID): string | undefined {
  return (db.prepare('SELECT status FROM approvals WHERE id = ?').get(id) as { status: string } | undefined)?.status;
}

beforeEach(() => {
  db = openDb(':memory:');
  published = [];
  request();
});

describe('approve()', () => {
  test('open approval, green and mergeable PR: squash-merges once, status merged, pr.merged published', async () => {
    const gh = fakeGh();
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: true });
    expect(gh.getPr).toHaveBeenCalledWith('r', 7);
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
    expect(gh.mergePr).toHaveBeenCalledWith('r', 7, 'squash', 'sha-checked');
    expect(status()).toBe('merged');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ runId: 'server', type: 'pr.merged', repo: 'r', data: { pr: 7, title: 'Bump x' } });
    expect(published[0]!.id).toBeGreaterThan(1);
    expect(Number.isNaN(Date.parse(published[0]!.ts))).toBe(false);
    // stored, so SSE replay sees it too
    expect(getEventsAfter(db, 1, 10).map((e) => e.type)).toEqual(['pr.merged']);
  });

  test('checks failure: 409 checks not green, still open, no merge', async () => {
    const gh = fakeGh(pr({ checks: 'failure' }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'checks not green' });
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test('checks pending: 409 checks not green', async () => {
    expect(await approve(db, fakeGh(pr({ checks: 'pending' })), ID, publish)).toEqual({ ok: false, status: 409, reason: 'checks not green' });
    expect(status()).toBe('open');
  });

  test.each([false, null])('mergeable %s: 409 not mergeable, still open', async (mergeable) => {
    const gh = fakeGh(pr({ mergeable }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'not mergeable' });
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('open');
  });

  test.each(['blocked', 'behind', 'unstable', 'unknown', null])('mergeableState %s: 409 blocked by branch protection, mergePr not called, still open', async (mergeableState) => {
    const gh = fakeGh(pr({ mergeableState }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'blocked by branch protection' });
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test('mergeableState has_hooks still merges', async () => {
    const gh = fakeGh(pr({ mergeableState: 'has_hooks' }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: true });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
  });

  test('PR already merged by a human: 409 pr already merged, approval closed', async () => {
    const gh = fakeGh(pr({ state: 'closed', merged: true }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'pr already merged' });
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('closed');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ runId: 'server', type: 'approval.closed', repo: 'r', data: { pr: 7, reason: 'pr already merged' } });
  });

  test('PR closed by a human: 409 pr closed, approval closed', async () => {
    const gh = fakeGh(pr({ state: 'closed', merged: false }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'pr closed' });
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('closed');
    expect(published[0]).toMatchObject({ type: 'approval.closed', data: { pr: 7, reason: 'pr closed' } });
  });

  test('second approve on a merged approval: 409 approval not open, mergePr not called again', async () => {
    const gh = fakeGh();
    await approve(db, gh, ID, publish);
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'approval not open' });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
    expect(gh.getPr).toHaveBeenCalledTimes(1);
  });

  test('unknown id: 404 approval not found, GitHub untouched', async () => {
    const gh = fakeGh();
    expect(await approve(db, gh, 'r#99', publish)).toEqual({ ok: false, status: 404, reason: 'approval not found' });
    expect(gh.getPr).not.toHaveBeenCalled();
  });

  test('concurrent second approve: 409 approval in progress, merged once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const gh = fakeGh(async () => {
      await gate;
      return pr();
    });
    const first = approve(db, gh, ID, publish);
    const second = await approve(db, gh, ID, publish);
    expect(second).toEqual({ ok: false, status: 409, reason: 'approval in progress' });
    release();
    expect(await first).toEqual({ ok: true });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
  });

  test('a reject while an approve is in flight: 409 approval in progress', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const gh = fakeGh(async () => {
      await gate;
      return pr();
    });
    const first = approve(db, gh, ID, publish);
    expect(await reject(db, gh, ID, 'no', publish)).toEqual({ ok: false, status: 409, reason: 'approval in progress' });
    expect(gh.closeApprovalComment).not.toHaveBeenCalled();
    release();
    expect(await first).toEqual({ ok: true });
    expect(status()).toBe('merged');
  });

  test('head moved between check and merge (GitHub 409): 409 pr changed, re-check, still open', async () => {
    const gh = fakeGh();
    gh.mergePr.mockRejectedValueOnce(Object.assign(new Error('Head branch was modified. Review and try the merge again.'), { status: 409 }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'pr changed, re-check' });
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test.each(['squash', 'merge', 'rebase'] as const)('merges with the configured method %s', async (method) => {
    const gh = fakeGh();
    expect(await approve(db, gh, ID, publish, undefined, async () => method)).toEqual({ ok: true });
    expect(gh.mergePr).toHaveBeenCalledWith('r', 7, method, 'sha-checked');
  });

  test('falls back to squash and warns once when config unreadable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghm-approve-'));
    const warn = vi.fn();
    const gh = fakeGh();
    try {
      const get = fileMergeMethod(join(dir, 'missing.yaml'), warn);
      expect(await approve(db, gh, ID, publish, undefined, get, warn)).toEqual({ ok: true });
      expect(gh.mergePr).toHaveBeenCalledWith('r', 7, 'squash', 'sha-checked');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('invalid mergeMethod in the file falls back to squash without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghm-approve-'));
    const path = join(dir, 'config.yaml');
    writeFileSync(path, 'owner: acme\ndependabot:\n  mergeMethod: bogus\n');
    const warn = vi.fn();
    const gh = fakeGh();
    try {
      expect(await approve(db, gh, ID, publish, undefined, fileMergeMethod(path, warn))).toEqual({ ok: true });
      expect(gh.mergePr).toHaveBeenCalledWith('r', 7, 'squash', 'sha-checked');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('config change between two requests takes effect', async () => {
    const methods = ['rebase', 'merge'] as const;
    let i = 0;
    const get = async () => methods[i++]!;
    const gh = fakeGh();
    request('r', 8);
    await approve(db, gh, ID, publish, undefined, get);
    await approve(db, gh, 'r#8', publish, undefined, get);
    expect(gh.mergePr.mock.calls.map((c) => c[2])).toEqual(['rebase', 'merge']);
  });

  test('405 for another reason maps to 409 blocked by branch protection and leaves approval open', async () => {
    const gh = fakeGh();
    gh.mergePr.mockRejectedValueOnce(Object.assign(new Error('Required status check is expected'), { status: 405 }));
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'blocked by branch protection' });
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test.each([
    ['an Error with an empty message', new Error('')],
    ['a non-Error value', { status: 405 }],
  ])('405 with %s maps to 409 blocked by branch protection', async (_n, err) => {
    const gh = fakeGh();
    gh.mergePr.mockRejectedValueOnce(err instanceof Error ? Object.assign(err, { status: 405 }) : err);
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: false, status: 409, reason: 'blocked by branch protection' });
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test('maps GitHub 405 to 409 merge method not allowed and leaves approval open', async () => {
    const gh = fakeGh();
    gh.mergePr.mockRejectedValueOnce(Object.assign(new Error('Merge commits are not allowed on this repository.'), { status: 405 }));
    expect(await approve(db, gh, ID, publish, undefined, async () => 'merge')).toEqual({ ok: false, status: 409, reason: 'merge method not allowed on this repo' });
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });

  test('the lock is released after a GitHub error', async () => {
    const gh = fakeGh();
    gh.mergePr.mockRejectedValueOnce(new Error('boom'));
    await expect(approve(db, gh, ID, publish)).rejects.toThrow();
    expect(status()).toBe('open');
    expect(published).toEqual([]);
    expect(await approve(db, gh, ID, publish)).toEqual({ ok: true });
  });
});

describe('reject()', () => {
  test('posts the closing comment, status rejected, PR not closed or merged', async () => {
    const gh = fakeGh();
    expect(await reject(db, gh, ID, 'not now', publish)).toEqual({ ok: true });
    expect(gh.closeApprovalComment).toHaveBeenCalledWith('r', 7, 'not now');
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(gh.getPr).not.toHaveBeenCalled();
    expect(status()).toBe('rejected');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ runId: 'server', type: 'approval.rejected', repo: 'r', data: { pr: 7, reason: 'not now' } });
  });

  test('unknown id: 404; not open: 409', async () => {
    const gh = fakeGh();
    expect(await reject(db, gh, 'r#99', 'x', publish)).toEqual({ ok: false, status: 404, reason: 'approval not found' });
    await reject(db, gh, ID, 'x', publish);
    expect(await reject(db, gh, ID, 'x', publish)).toEqual({ ok: false, status: 409, reason: 'approval not open' });
    expect(gh.closeApprovalComment).toHaveBeenCalledTimes(1);
  });

  test('a failed comment leaves the approval open', async () => {
    const gh = fakeGh();
    gh.closeApprovalComment.mockRejectedValueOnce(new Error('boom'));
    await expect(reject(db, gh, ID, 'x', publish)).rejects.toThrow();
    expect(status()).toBe('open');
    expect(published).toEqual([]);
  });
});

describe('routes', () => {
  let hub: SseHub;
  let app: FastifyInstance;
  let gh: Fake;
  let logs: string;

  const post = (url: string, payload: unknown = {}, headers: Record<string, string> = JSON_HEADERS) =>
    app.inject({ method: 'POST', url, headers, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });

  beforeEach(() => {
    hub = createSseHub();
    gh = fakeGh();
    logs = '';
    const logStream = new Writable({ write: (c: Buffer, _e, cb) => ((logs += c.toString()), cb()) });
    app = buildServer({ db, eventToken: 'tok', gh, hub, logStream });
  });

  afterEach(async () => {
    await app.close();
  });

  test('POST /approve/:id merges and publishes to SSE subscribers', async () => {
    const seen: StoredEvent[] = [];
    hub.subscribe((e) => seen.push(e));
    const res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(gh.mergePr).toHaveBeenCalledWith('r', 7, 'squash', 'sha-checked');
    expect(seen.map((e) => e.type)).toEqual(['pr.merged']);
    expect(status()).toBe('merged');
  });

  test('POST /approve/:id merges with the method in the mounted config, re-read per request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghm-approve-'));
    const path = join(dir, 'config.yaml');
    try {
      writeFileSync(path, 'owner: acme\ndependabot:\n  mergeMethod: rebase\n');
      const app2 = buildServer({ db, eventToken: 'tok', gh, hub, logStream: new Writable({ write: (_c, _e, cb) => cb() }), info: { version: 'v', commit: 'c', owner: 'o', startedAt: 'x', configPath: path } });
      request('r', 8);
      await app2.inject({ method: 'POST', url: `/approve/${URL_ID}`, headers: JSON_HEADERS, payload: '{}' });
      writeFileSync(path, 'owner: acme\ndependabot:\n  mergeMethod: merge\n');
      await app2.inject({ method: 'POST', url: `/approve/${encodeURIComponent('r#8')}`, headers: JSON_HEADERS, payload: '{}' });
      expect(gh.mergePr.mock.calls.map((c) => c[2])).toEqual(['rebase', 'merge']);
      await app2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('approve needs no bearer token', async () => {
    expect((await post(`/approve/${URL_ID}`)).statusCode).toBe(200);
  });

  test('a repo#pr id with an encoded hash, dots and dashes resolves', async () => {
    request('my.repo-x', 12);
    const res = await post(`/approve/${encodeURIComponent('my.repo-x#12')}`);
    expect(res.statusCode).toBe(200);
    expect(gh.getPr).toHaveBeenCalledWith('my.repo-x', 12);
  });

  test('404 and 409 use {ok:false, reason}', async () => {
    let res = await post(`/approve/${encodeURIComponent('r#99')}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, reason: 'approval not found' });

    gh.getPr.mockResolvedValueOnce(pr({ checks: 'failure' }));
    res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, reason: 'checks not green' });
  });

  test('stale approval clicked twice: second is 409 approval not open', async () => {
    expect((await post(`/approve/${URL_ID}`)).statusCode).toBe(200);
    const res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, reason: 'approval not open' });
    expect(gh.mergePr).toHaveBeenCalledTimes(1);
  });

  test('GitHub 409 on merge maps to 409 pr changed, re-check', async () => {
    gh.mergePr.mockRejectedValueOnce(Object.assign(new Error('Head branch was modified'), { status: 409 }));
    const res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, reason: 'pr changed, re-check' });
    expect(status()).toBe('open');
  });

  test('rate limit maps to 503, approval stays open', async () => {
    gh.mergePr.mockRejectedValueOnce(new RateLimitedError('GitHub rate limit exhausted on PUT /repos/o/r/pulls/7/merge'));
    const res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github rate limited' });
    expect(status()).toBe('open');
  });

  test('other GitHub errors map to 502 without leaking the message, and are logged', async () => {
    gh.getPr.mockRejectedValueOnce(new Error('secret-ish upstream detail'));
    const res = await post(`/approve/${URL_ID}`);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'github error' });
    expect(res.body).not.toContain('secret-ish');
    expect(logs).toContain('secret-ish upstream detail');
    expect(status()).toBe('open');
  });

  test('cross-site guard: text/plain is 415 and nothing happens', async () => {
    for (const url of [`/approve/${URL_ID}`, `/reject/${URL_ID}`]) {
      const res = await post(url, '{}', { 'content-type': 'text/plain' });
      expect(res.statusCode, url).toBe(415);
    }
    const form = await post(`/approve/${URL_ID}`, 'a=1', { 'content-type': 'application/x-www-form-urlencoded' });
    expect(form.statusCode).toBe(415);
    expect(gh.getPr).not.toHaveBeenCalled();
    expect(gh.closeApprovalComment).not.toHaveBeenCalled();
    expect(status()).toBe('open');
  });

  test('application/json with a charset parameter is accepted', async () => {
    expect((await post(`/approve/${URL_ID}`, {}, { 'content-type': 'application/json; charset=utf-8' })).statusCode).toBe(200);
  });

  test('POST /reject/:id posts the comment and rejects', async () => {
    const res = await post(`/reject/${URL_ID}`, { reason: 'too risky' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(gh.closeApprovalComment).toHaveBeenCalledWith('r', 7, 'too risky');
    expect(gh.mergePr).not.toHaveBeenCalled();
    expect(status()).toBe('rejected');
  });

  test('reject without a reason uses "rejected"', async () => {
    expect((await post(`/reject/${URL_ID}`, {})).statusCode).toBe(200);
    expect(gh.closeApprovalComment).toHaveBeenCalledWith('r', 7, 'rejected');
  });

  test('reject reason over 500 characters or not a string is 400', async () => {
    for (const body of [{ reason: 'x'.repeat(501) }, { reason: 5 }]) {
      const res = await post(`/reject/${URL_ID}`, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
    expect((await post(`/reject/${URL_ID}`, { reason: 'x'.repeat(500) })).statusCode).toBe(200);
  });

  test('reject 404/409 and rate limit', async () => {
    let res = await post(`/reject/${encodeURIComponent('r#99')}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ ok: false, reason: 'approval not found' });

    gh.closeApprovalComment.mockRejectedValueOnce(new RateLimitedError('limit'));
    res = await post(`/reject/${URL_ID}`);
    expect(res.statusCode).toBe(503);
    expect(status()).toBe('open');

    await post(`/reject/${URL_ID}`);
    res = await post(`/reject/${URL_ID}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ ok: false, reason: 'approval not open' });
  });
});

describe('reconcileApprovals()', () => {
  test('closes approvals whose PR was merged or closed elsewhere; open PRs stay open', async () => {
    request('r', 8);
    request('r', 9);
    const byPr: Record<number, PrDetails> = { 7: pr({ merged: true, state: 'closed' }), 8: pr({ number: 8, state: 'closed' }), 9: pr({ number: 9 }) };
    const gh = fakeGh();
    gh.getPr.mockImplementation(async (_repo: string, n: number) => byPr[n]!);
    expect(await reconcileApprovals(db, gh, publish)).toBe(2);
    expect(status('r#7')).toBe('closed');
    expect(status('r#8')).toBe('closed');
    expect(status('r#9')).toBe('open');
    expect(published.map((e) => [e.type, e.data])).toEqual([
      ['approval.closed', { pr: 7, reason: 'pr already merged' }],
      ['approval.closed', { pr: 8, reason: 'pr closed' }],
    ]);
    expect(gh.mergePr).not.toHaveBeenCalled();
  });

  test('a GitHub error on one approval leaves it open and continues with the rest', async () => {
    request('r', 8);
    const gh = fakeGh();
    gh.getPr.mockImplementation(async (_repo: string, n: number) => {
      if (n === 7) throw new Error('boom');
      return pr({ number: 8, merged: true, state: 'closed' });
    });
    expect(await reconcileApprovals(db, gh, publish)).toBe(1);
    expect(status('r#7')).toBe('open');
    expect(status('r#8')).toBe('closed');
  });

  test('rate limited: stops without touching the remaining approvals', async () => {
    request('r', 8);
    const gh = fakeGh();
    gh.getPr.mockRejectedValue(new RateLimitedError('rate limited'));
    expect(await reconcileApprovals(db, gh, publish)).toBe(0);
    expect(gh.getPr).toHaveBeenCalledTimes(1);
    expect(status('r#7')).toBe('open');
  });

  test('skips an approval with an approve/reject in flight', async () => {
    const gh = fakeGh(pr({ merged: true, state: 'closed' }));
    expect(await reconcileApprovals(db, gh, publish, new Set([ID]))).toBe(0);
    expect(gh.getPr).not.toHaveBeenCalled();
    expect(status()).toBe('open');
  });
});
