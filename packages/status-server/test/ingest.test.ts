import type { AgentEvent, Finding, FindingSource, StoredEvent } from '@ghm/core';
import { findingId } from '@ghm/core';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import type { Db } from '../src/index.js';
import { getState, repoConflicts, ingest, lastLocalScan, openDb, pruneEvents } from '../src/index.js';

const RUN1 = '2026-11-28T10:00:00.000Z';
const RUN2 = '2026-11-28T12:00:00.000Z';

let db: Db;
let published: StoredEvent[];

beforeEach(() => {
  db = openDb(':memory:');
  published = [];
});

function run(events: AgentEvent[]): void {
  ingest(db, events, (e) => published.push(e));
}

function ev(type: AgentEvent['type'], data: Record<string, unknown> = {}, repo?: string, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { runId: RUN1, ts: '2026-11-28T10:00:01.000Z', type, ...(repo ? { repo } : {}), data, ...extra };
}

function finding(repo: string, source: FindingSource, rule: string, location = ''): Finding {
  return { id: findingId(repo, source, rule, location), repo, source, rule, severity: 'high', title: `${rule} title`, location };
}

function rows(sql: string): unknown[] {
  return db.prepare(sql).all();
}

test('every event is stored and published with increasing ids', () => {
  run([ev('run.started', { dryRun: false }), ev('pr.pending', { pr: 1, title: 't' }, 'r'), ev('action.would_merge', { pr: 2 }, 'r')]);
  expect(published.map((e) => e.type)).toEqual(['run.started', 'pr.pending', 'action.would_merge']);
  expect(published.map((e) => e.id)).toEqual([1, 2, 3]);
  expect(published[1]).toEqual({ id: 2, runId: RUN1, ts: '2026-11-28T10:00:01.000Z', type: 'pr.pending', repo: 'r', data: { pr: 1, title: 't' } });
  const stored = rows('SELECT id, runId, ts, type, repo, data FROM events ORDER BY id') as { data: string; repo: string | null }[];
  expect(stored).toHaveLength(3);
  expect(JSON.parse(stored[1]!.data)).toEqual({ pr: 1, title: 't' });
  expect(stored[0]!.repo).toBeNull();
  expect(getState(db).lastEventId).toBe(3);
});

test('empty database yields an empty snapshot', () => {
  expect(getState(db)).toEqual({ run: null, repos: [], approvals: [], findings: [], conflicts: [], lastEventId: 0, dryRun: false, recentEvents: [] });
});

describe('snapshot dryRun and recentEvents', () => {
  test('dryRun comes from the latest run.started (false without one or without the flag)', () => {
    run([ev('pr.pending', { pr: 1 }, 'r')]);
    expect(getState(db).dryRun).toBe(false);
    run([ev('run.started', { dryRun: true })]);
    expect(getState(db).dryRun).toBe(true);
    run([ev('action.would_merge', { pr: 1 }, 'r')]);
    expect(getState(db).dryRun).toBe(true);
    run([ev('run.started', { dryRun: false }, undefined, { runId: RUN2 })]);
    expect(getState(db).dryRun).toBe(false);
    run([ev('run.started', {}, undefined, { runId: 'run-3' })]);
    expect(getState(db).dryRun).toBe(false);
  });

  test('recentEvents: the last 100 stored events, newest first, matching the stream format', () => {
    run(Array.from({ length: 130 }, (_, i) => ev('pr.pending', { pr: i + 1 }, 'r')));
    const s = getState(db);
    expect(s.recentEvents).toHaveLength(100);
    expect(s.recentEvents[0]).toEqual({ id: 130, runId: RUN1, ts: '2026-11-28T10:00:01.000Z', type: 'pr.pending', repo: 'r', data: { pr: 130 } });
    expect(s.recentEvents[99]!.id).toBe(31);
    expect(s.lastEventId).toBe(130);
  });
});

test('run.started inserts a running run', () => {
  run([ev('run.started', { dryRun: true }, undefined, { ts: RUN1 })]);
  expect(getState(db).run).toEqual({ id: RUN1, status: 'running', startedAt: RUN1 });
});

test('a second run.started aborts the first (killed agent pod)', () => {
  run([ev('run.started', {}, undefined, { ts: RUN1 })]);
  run([ev('run.started', {}, undefined, { runId: RUN2, ts: RUN2 })]);
  expect(getState(db).run).toEqual({ id: RUN2, status: 'running', startedAt: RUN2 });
  expect(rows('SELECT id, status FROM runs ORDER BY startedAt')).toEqual([
    { id: RUN1, status: 'aborted' },
    { id: RUN2, status: 'running' },
  ]);
});

test('run.finished sets finished, finishedAt and totals', () => {
  const totals = { merged: 2, approvals: 1, branchesDeleted: 3, errors: 0, rateLimited: 0 };
  run([ev('run.started', {}, undefined, { ts: RUN1 }), ev('run.finished', totals, undefined, { ts: '2026-11-28T10:30:00.000Z' })]);
  expect(getState(db).run).toEqual({ id: RUN1, status: 'finished', startedAt: RUN1, finishedAt: '2026-11-28T10:30:00.000Z', totals });
});

test('run.rate_limited with null remaining is stored without other effects', () => {
  run([ev('run.started', {}, undefined, { ts: RUN1 }), ev('run.rate_limited', { remaining: null })]);
  expect(published.map((e) => e.type)).toEqual(['run.started', 'run.rate_limited']);
  expect(getState(db).run?.status).toBe('running');
});

test('repo.started creates a pending repo, but keeps the status of a known repo', () => {
  run([ev('repo.started', {}, 'a')]);
  expect(getState(db).repos).toEqual([{ name: 'a', status: 'pending', lastRunId: RUN1 }]);
  run([ev('repo.done', { status: 'ok', merged: 0, approvals: 0, branchesDeleted: 0 }, 'a')]);
  run([ev('repo.started', {}, 'a', { runId: RUN2 })]);
  expect(getState(db).repos).toEqual([{ name: 'a', status: 'ok', lastRunId: RUN2 }]);
});

test('repo.done sets data.status and repo.error sets error with message', () => {
  run([
    ev('repo.started', {}, 'a'),
    ev('repo.started', {}, 'b'),
    ev('repo.done', { status: 'failing' }, 'a'),
    ev('repo.error', { message: 'boom' }, 'b'),
  ]);
  expect(getState(db).repos).toEqual([
    { name: 'a', status: 'failing', lastRunId: RUN1 },
    { name: 'b', status: 'error', lastRunId: RUN1, message: 'boom' },
  ]);
  run([ev('repo.done', { status: 'ok' }, 'b', { runId: RUN2 })]);
  expect(getState(db).repos[1]).toEqual({ name: 'b', status: 'ok', lastRunId: RUN2 });
});

test('approval.requested upserts an open approval; pr.merged closes it; a re-request reopens it', () => {
  const req = { pr: 7, title: 'Bump x', url: 'https://github.com/pierrejochem/r/pull/7', reason: 'major' };
  run([ev('approval.requested', req, 'r')]);
  expect(getState(db).approvals).toEqual([{ id: 'r#7', repo: 'r', pr: 7, title: 'Bump x', url: req.url, reason: 'major', status: 'open' }]);

  run([ev('pr.merged', { pr: 7, title: 'Bump x' }, 'r')]);
  expect(getState(db).approvals).toEqual([]);
  expect(rows("SELECT status FROM approvals WHERE id = 'r#7'")).toEqual([{ status: 'merged' }]);

  run([ev('approval.requested', { ...req, title: 'Fix y', reason: 'manual-fix' }, 'r')]);
  expect(getState(db).approvals).toEqual([{ id: 'r#7', repo: 'r', pr: 7, title: 'Fix y', url: req.url, reason: 'manual-fix', status: 'open' }]);
  expect(rows('SELECT COUNT(*) AS n FROM approvals')).toEqual([{ n: 1 }]);
});

test('approval.rejected and approval.closed set the approval status', () => {
  const req = { pr: 7, title: 'Bump x', url: 'https://github.com/pierrejochem/r/pull/7', reason: 'major' };
  run([ev('approval.requested', req, 'r'), ev('approval.requested', { ...req, pr: 8 }, 'r')]);
  run([ev('approval.rejected', { pr: 7, reason: 'no' }, 'r'), ev('approval.closed', { pr: 8, reason: 'pr closed' }, 'r')]);
  expect(rows('SELECT id, status FROM approvals ORDER BY id')).toEqual([
    { id: 'r#7', status: 'rejected' },
    { id: 'r#8', status: 'closed' },
  ]);
  expect(getState(db).approvals).toEqual([]);
});

describe('approval.requested after a reject', () => {
  const req = { pr: 7, title: 'Bump x from 1 to 2', url: 'https://github.com/pierrejochem/r/pull/7', reason: 'major' };
  const status = () => rows("SELECT status FROM approvals WHERE id = 'r#7'");
  beforeEach(() => {
    run([ev('approval.requested', req, 'r'), ev('approval.rejected', { pr: 7, reason: 'no' }, 'r')]);
    published = [];
  });

  test('same title and reason: stays rejected, but the event is stored and published', () => {
    run([ev('approval.requested', req, 'r')]);
    expect(status()).toEqual([{ status: 'rejected' }]);
    expect(getState(db).approvals).toEqual([]);
    expect(published.map((e) => e.type)).toEqual(['approval.requested']);
    expect(rows("SELECT COUNT(*) AS n FROM events WHERE type = 'approval.requested'")).toEqual([{ n: 2 }]);
  });

  test('a sticky-ignored request is stored and published with data.ignored = true (replays carry it)', () => {
    run([ev('approval.requested', req, 'r')]);
    expect(published[0]!.data).toEqual({ ...req, ignored: true });
    const stored = rows("SELECT data FROM events WHERE type = 'approval.requested' ORDER BY id") as { data: string }[];
    expect(JSON.parse(stored[0]!.data)).toEqual(req);
    expect(JSON.parse(stored[1]!.data)).toEqual({ ...req, ignored: true });
    expect(getState(db).recentEvents[0]!.data.ignored).toBe(true);
  });

  test('a client-sent ignored flag is dropped (only the server sets it)', () => {
    run([ev('approval.requested', { ...req, pr: 9, ignored: true }, 'r')]);
    expect(published[0]!.data.ignored).toBeUndefined();
    expect(getState(db).approvals.map((a) => a.id)).toEqual(['r#9']);
  });

  test('a reopening request is not flagged', () => {
    run([ev('approval.requested', { ...req, title: 'Bump x from 1 to 3' }, 'r')]);
    expect(published[0]!.data.ignored).toBeUndefined();
  });

  test('changed title (new version): reopened', () => {
    run([ev('approval.requested', { ...req, title: 'Bump x from 1 to 3' }, 'r')]);
    expect(getState(db).approvals).toEqual([{ id: 'r#7', repo: 'r', pr: 7, title: 'Bump x from 1 to 3', url: req.url, reason: 'major', status: 'open' }]);
  });

  test('changed reason (major -> manual-fix): reopened', () => {
    run([ev('approval.requested', { ...req, reason: 'manual-fix' }, 'r')]);
    expect(getState(db).approvals).toEqual([{ id: 'r#7', repo: 'r', pr: 7, title: req.title, url: req.url, reason: 'manual-fix', status: 'open' }]);
  });

  test('a closed approval still reopens on the same request', () => {
    run([ev('approval.requested', { ...req, pr: 8 }, 'r'), ev('approval.closed', { pr: 8, reason: 'pr closed' }, 'r')]);
    run([ev('approval.requested', { ...req, pr: 8 }, 'r')]);
    expect(rows("SELECT status FROM approvals WHERE id = 'r#8'")).toEqual([{ status: 'open' }]);
  });
});

test('pr.merged without an approval creates none', () => {
  run([ev('pr.merged', { pr: 3, title: 't' }, 'r')]);
  expect(rows('SELECT COUNT(*) AS n FROM approvals')).toEqual([{ n: 0 }]);
});

test('repo.findings stores added findings and publishes finding.new derived events', () => {
  const f1 = finding('r', 'hygiene', 'no-security-md');
  const f2 = finding('r', 'workflow', 'pull-request-target', '.github/workflows/ci.yml');
  run([ev('repo.findings', { sources: ['hygiene', 'workflow'], findings: [f1, f2] }, 'r', { ts: '2026-11-28T10:00:09.000Z' })]);
  expect(published.map((e) => e.type)).toEqual(['repo.findings', 'finding.new', 'finding.new']);
  expect(published[1]).toEqual({ id: 2, runId: RUN1, ts: '2026-11-28T10:00:09.000Z', type: 'finding.new', repo: 'r', data: f1 });
  expect(published[2]!.data).toEqual(f2);
  expect(getState(db).findings).toEqual([f1, f2]);
  const stored = rows("SELECT id, runId, ts, type FROM events WHERE type = 'finding.new' ORDER BY id");
  expect(stored).toEqual([
    { id: 2, runId: RUN1, ts: '2026-11-28T10:00:09.000Z', type: 'finding.new' },
    { id: 3, runId: RUN1, ts: '2026-11-28T10:00:09.000Z', type: 'finding.new' },
  ]);
});

test('repo.findings sent twice with the same findings publishes finding.new once', () => {
  const f1 = finding('r', 'hygiene', 'no-security-md');
  const data = { sources: ['hygiene'], findings: [f1] };
  run([ev('repo.findings', data, 'r')]);
  run([ev('repo.findings', data, 'r', { runId: RUN2 })]);
  expect(published.filter((e) => e.type === 'finding.new')).toHaveLength(1);
  expect(getState(db).findings).toEqual([f1]);
});

test('repo.findings resolves missing findings of scanned sources only', () => {
  const h = finding('r', 'hygiene', 'no-security-md');
  const t = finding('r', 'trivy', 'CVE-1', 'package-lock.json');
  const other = finding('s', 'hygiene', 'no-security-md');
  run([ev('repo.findings', { sources: ['hygiene', 'trivy'], findings: [h, t] }, 'r')]);
  run([ev('repo.findings', { sources: ['hygiene'], findings: [other] }, 's')]);
  published = [];
  // trivy did not run this time, so its finding stays open; hygiene ran and h is gone.
  run([ev('repo.findings', { sources: ['hygiene'], findings: [] }, 'r', { runId: RUN2, ts: RUN2 })]);
  expect(published.map((e) => [e.type, e.data])).toEqual([
    ['repo.findings', { sources: ['hygiene'], findings: [] }],
    ['finding.resolved', { id: h.id }],
  ]);
  expect(published[1]).toMatchObject({ runId: RUN2, ts: RUN2, repo: 'r' });
  expect(getState(db).findings).toEqual([t, other]);
  expect(rows(`SELECT status FROM findings WHERE id = '${h.id}'`)).toEqual([{ status: 'resolved' }]);
});

test('a resolved finding that reappears is reopened, not duplicated', () => {
  const h = finding('r', 'hygiene', 'no-security-md');
  run([ev('repo.findings', { sources: ['hygiene'], findings: [h] }, 'r')]);
  run([ev('repo.findings', { sources: ['hygiene'], findings: [] }, 'r')]);
  expect(getState(db).findings).toEqual([]);
  published = [];
  run([ev('repo.findings', { sources: ['hygiene'], findings: [h] }, 'r')]);
  expect(published.map((e) => e.type)).toEqual(['repo.findings', 'finding.new']);
  expect(getState(db).findings).toEqual([h]);
  expect(rows('SELECT COUNT(*) AS n FROM findings')).toEqual([{ n: 1 }]);
});

test('repo.findings updates scan_meta only when a local scanner source is present', () => {
  run([ev('repo.findings', { sources: ['hygiene', 'workflow'], findings: [] }, 'r')]);
  expect(lastLocalScan(db, 'r')).toBeNull();
  run([ev('repo.findings', { sources: ['hygiene', 'osv'], findings: [] }, 'r', { ts: '2026-11-28T10:05:00.000Z' })]);
  expect(lastLocalScan(db, 'r')).toBe('2026-11-28T10:05:00.000Z');
  run([ev('repo.findings', { sources: ['gitleaks'], findings: [] }, 'r', { ts: '2026-11-29T10:05:00.000Z' })]);
  expect(lastLocalScan(db, 'r')).toBe('2026-11-29T10:05:00.000Z');
  expect(lastLocalScan(db, 'other')).toBeNull();
});

test('approval.requested with the removed ai-fix reason is skipped', () => {
  run([ev('approval.requested', { pr: 7, title: 't', url: 'u', reason: 'ai-fix' }, 'r')]);
  expect(getState(db).approvals).toEqual([]);
});

test('malformed data on a known type is stored but skipped; the rest of the batch still applies', () => {
  const f1 = finding('r', 'hygiene', 'no-security-md');
  expect(() =>
    run([
      ev('approval.requested', { title: 't', url: 'u', reason: 'major' }, 'r'), // missing pr
      ev('approval.rejected', {}, 'r'), // missing pr
      ev('repo.done', { status: 'weird' }, 'r'),
      ev('repo.findings', { sources: ['hygiene'], findings: 'nope' }, 'r'),
      ev('repo.findings', { sources: ['hygiene'], findings: [f1, { id: 5 }] }, 'r'), // one bad finding
      ev('repo.started', {}), // repo missing
      ev('run.finished', { merged: 1 }, undefined, { runId: 'unknown-run' }),
      ev('approval.requested', { pr: 9, title: 't', url: 'u', reason: 'major' }, 'r'),
      ev('repo.findings', { sources: ['hygiene'], findings: [f1] }, 'r'),
    ]),
  ).not.toThrow();
  expect(published.map((e) => e.type)).toEqual([
    'approval.requested',
    'approval.rejected',
    'repo.done',
    'repo.findings',
    'repo.findings',
    'repo.started',
    'run.finished',
    'approval.requested',
    'repo.findings',
    'finding.new',
  ]);
  expect(rows('SELECT COUNT(*) AS n FROM events')).toEqual([{ n: 10 }]);
  const state = getState(db);
  expect(state.approvals.map((a) => a.id)).toEqual(['r#9']);
  expect(state.repos).toEqual([]);
  expect(state.findings).toEqual([f1]);
});

test('ingest runs in a single transaction: publish happens only after commit', () => {
  let seen = -1;
  ingest(db, [ev('run.started'), ev('repo.started', {}, 'a')], () => {
    seen = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  });
  expect(seen).toBe(2);
});

test('pruneEvents deletes 31-day-old events and keeps 29-day-old ones', () => {
  const now = new Date('2026-11-28T12:00:00.000Z');
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
  run([ev('pr.pending', { pr: 1 }, 'r', { ts: daysAgo(31) }), ev('pr.pending', { pr: 2 }, 'r', { ts: daysAgo(29) })]);
  expect(pruneEvents(db, now)).toBe(1);
  expect(rows('SELECT ts FROM events')).toEqual([{ ts: daysAgo(29) }]);
  expect(pruneEvents(db, now, 10)).toBe(1);
  expect(getState(db).lastEventId).toBe(2); // AUTOINCREMENT ids never go backwards
});

describe('conflicts', () => {
  const T0 = '2026-12-01T00:00:00.000Z';
  const conflict = (over: Record<string, unknown> = {}) => ({
    pr: 4,
    title: 'Bump a from 1.0.0 to 1.0.1',
    url: 'https://github.com/o/r/pull/4',
    state: 'dirty',
    files: ['pnpm-lock.yaml'],
    step: 0,
    stuckSince: T0,
    nextStep: null,
    nextStepAt: null,
    headSha: 'h1',
    baseSha: 'b1',
    headRef: 'dependabot/npm/a',
    baseRef: 'main',
    ...over,
  });
  const at = (ts: string, runId = RUN1) => ({ ts, runId });
  const conflicts = () => getState(db).conflicts;

  test('pr.conflict inserts a row that appears in the state', () => {
    run([ev('pr.conflict', conflict(), 'r')]);
    expect(conflicts()).toEqual([
      { ...conflict(), id: 'r#4', repo: 'r', stepAt: null, runId: RUN1, updatedAt: '2026-11-28T10:00:01.000Z' },
    ]);
    expect(repoConflicts(db, 'r')).toEqual({ 4: { stuckSince: T0, step: 0, stepAt: null, headSha: 'h1', baseSha: 'b1', files: ['pnpm-lock.yaml'] } });
    expect(repoConflicts(db, 'other')).toEqual({});
    run([ev('pr.conflict', conflict({ pr: 6, filesTruncated: true }), 'r')]);
    expect(repoConflicts(db, 'r')[6]?.filesTruncated).toBe(true);
  });

  test('a repeated pr.conflict keeps stuckSince and step but updates the rest', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.rebase_requested', { pr: 4, command: 'rebase' }, 'r', at('2026-12-01T01:00:00.000Z'))]);
    run([ev('pr.conflict', conflict({ stuckSince: '2026-12-02T00:00:00.000Z', step: 0, files: ['a', 'b'], headSha: 'h2', filesTruncated: true }), 'r', at('2026-12-02T00:00:00.000Z', RUN2))]);
    const [c] = conflicts();
    expect(c).toMatchObject({ stuckSince: T0, step: 1, stepAt: '2026-12-01T01:00:00.000Z', files: ['a', 'b'], filesTruncated: true, headSha: 'h2', runId: RUN2 });
  });

  test('rebase_requested sets step 1, recreate step 2; a missing command counts as rebase', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.rebase_requested', { pr: 4 }, 'r')]);
    expect(conflicts()[0]?.step).toBe(1);
    run([ev('pr.rebase_requested', { pr: 4, command: 'recreate' }, 'r', at('2026-12-02T00:00:00.000Z'))]);
    expect(conflicts()[0]).toMatchObject({ step: 2, stepAt: '2026-12-02T00:00:00.000Z' });
  });

  test('rebase_requested without a row inserts nothing', () => {
    run([ev('pr.rebase_requested', { pr: 9, command: 'rebase' }, 'r')]);
    expect(conflicts()).toEqual([]);
  });

  test('manual_required sets step 3 and stepAt; no row inserts nothing', () => {
    run([ev('pr.manual_required', { pr: 9 }, 'r')]);
    expect(conflicts()).toEqual([]);
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.manual_required', { pr: 4 }, 'r', at('2026-12-03T00:00:00.000Z'))]);
    expect(conflicts()[0]).toMatchObject({ step: 3, stepAt: '2026-12-03T00:00:00.000Z' });
    // A later report keeps step 3 (the server owns the step).
    run([ev('pr.conflict', conflict({ step: 0 }), 'r', at('2026-12-04T00:00:00.000Z', RUN2))]);
    expect(conflicts()[0]).toMatchObject({ step: 3 });
    expect(repoConflicts(db, 'r')[4]).toMatchObject({ step: 3 });
  });

  test('a stored row without refs (older database) is served with empty refs', () => {
    run([ev('pr.conflict', conflict(), 'r')]);
    db.prepare("UPDATE conflicts SET headRef = NULL, baseRef = NULL").run();
    expect(conflicts()[0]).toMatchObject({ headRef: '', baseRef: '' });
  });

  test('an existing database without the ref columns is upgraded, old columns ignored', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ghm-')), 'old.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE conflicts (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, state TEXT NOT NULL,
      files TEXT, filesTruncated INTEGER NOT NULL DEFAULT 0, filesError TEXT, step INTEGER NOT NULL, stuckSince TEXT NOT NULL, stepAt TEXT, nextStep TEXT, nextStepAt TEXT,
      blocked TEXT, fixOutcome TEXT, headSha TEXT NOT NULL, baseSha TEXT NOT NULL, runId TEXT NOT NULL, updatedAt TEXT NOT NULL)`);
    old.prepare("INSERT INTO conflicts VALUES ('r#4','r',4,'t','u','dirty',NULL,0,NULL,1,?,NULL,NULL,NULL,'cooldown','failed','h','b','x','x')").run(T0);
    old.close();
    const upgraded = openDb(path);
    expect(getState(upgraded).conflicts).toEqual([
      { id: 'r#4', repo: 'r', pr: 4, title: 't', url: 'u', state: 'dirty', files: null, step: 1, stuckSince: T0, stepAt: null, nextStep: null, nextStepAt: null,
        headSha: 'h', baseSha: 'b', headRef: '', baseRef: '', runId: 'x', updatedAt: 'x' },
    ]);
    upgraded.close();
  });

  test.each([
    ['missing headRef', { headRef: undefined }],
    ['missing baseRef', { baseRef: undefined }],
    ['non-string baseRef', { baseRef: 3 }],
  ])('pr.conflict with %s is rejected', (_n, over) => {
    run([ev('pr.conflict', conflict(over), 'r')]);
    expect(conflicts()).toEqual([]);
  });

  test('pr.conflict_resolved and pr.merged delete the row', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.conflict', conflict({ pr: 5 }), 'r'), ev('pr.conflict_resolved', { pr: 4, title: 't' }, 'r'), ev('pr.merged', { pr: 5, title: 't' }, 'r')]);
    expect(conflicts()).toEqual([]);
  });

  test('repo.dependabot_prs prunes rows of PRs that are no longer open', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.conflict', conflict({ pr: 5 }), 'r'), ev('pr.conflict', conflict(), 'other')]);
    run([ev('repo.dependabot_prs', { prs: [5, 9] }, 'r', { runId: RUN2 })]);
    expect(conflicts().map((c) => c.id).sort()).toEqual(['other#4', 'r#5']);
  });

  test('a stuck PR not re-reported in a run keeps its row (mergeable null, rate limit, error)', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('pr.rebase_requested', { pr: 4, command: 'rebase' }, 'r')]);
    run([ev('repo.dependabot_prs', { prs: [4] }, 'r', { runId: RUN2 }), ev('repo.done', { status: 'pending' }, 'r', { runId: RUN2 })]);
    expect(conflicts()[0]).toMatchObject({ id: 'r#4', step: 1, stuckSince: T0 });
  });

  test('malformed repo.dependabot_prs prunes nothing', () => {
    run([ev('pr.conflict', conflict(), 'r'), ev('repo.dependabot_prs', { prs: 'x' }, 'r')]);
    expect(conflicts()).toHaveLength(1);
  });

  test('conflicts are ordered by stuckSince', () => {
    run([ev('pr.conflict', conflict({ pr: 1, stuckSince: '2026-12-03T00:00:00.000Z' }), 'r'), ev('pr.conflict', conflict({ pr: 2 }), 'r')]);
    expect(conflicts().map((c) => c.pr)).toEqual([2, 1]);
  });

  test.each([
    ['bad state', { state: 'weird' }],
    ['bad step', { step: 7 }],
    ['bad nextStep', { nextStep: 'fix' }],
    ['bad files', { files: [1] }],
    ['missing url', { url: undefined }],
    ['missing stuckSince', { stuckSince: undefined }],
  ])('malformed pr.conflict (%s) changes nothing', (_n, over) => {
    run([ev('pr.conflict', conflict(over), 'r')]);
    expect(conflicts()).toEqual([]);
  });

  test('a later manual-fix request keeps the conflict-fix reason', () => {
    const req = (reason: string) => ev('approval.requested', { pr: 4, title: 't', url: 'u', reason }, 'r');
    run([req('conflict-fix'), req('manual-fix')]);
    expect(getState(db).approvals.map((a) => a.reason)).toEqual(['conflict-fix']);
  });

  test('a rejected conflict-fix stays rejected when the next run asks again as manual-fix', () => {
    const req = (reason: string) => ev('approval.requested', { pr: 4, title: 't', url: 'u', reason }, 'r');
    run([req('conflict-fix'), ev('approval.rejected', { pr: 4, reason: 'no' }, 'r')]);
    published = [];
    run([req('manual-fix')]);
    expect(getState(db).approvals).toEqual([]);
    expect(published[0]?.data).toMatchObject({ ignored: true });
  });

  test('approval.requested accepts reason conflict-fix', () => {
    run([ev('approval.requested', { pr: 4, title: 't', url: 'u', reason: 'conflict-fix' }, 'r')]);
    expect(getState(db).approvals.map((a) => a.reason)).toEqual(['conflict-fix']);
  });
});
