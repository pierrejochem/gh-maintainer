import type { AgentEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Db } from '../src/index.js';
import { buildServer, createSseHub, ingest, openDb } from '../src/index.js';
import { renderMetrics } from '../src/metrics.js';

const info = { version: '1.6.0', commit: 'abc1234', owner: 'o', startedAt: '2026-12-01T00:00:00.000Z' };

let db: Db;
let app: FastifyInstance;

function ev(runId: string, type: AgentEvent['type'], ts: string, data: Record<string, unknown> = {}, repo?: string): AgentEvent {
  return { runId, ts, type, ...(repo ? { repo } : {}), data };
}
function put(...events: AgentEvent[]): void {
  ingest(db, events, () => {});
}

beforeEach(() => {
  db = openDb(':memory:');
  app = buildServer({ db, eventToken: 't', gh: {} as GitHub, hub: createSseHub(), info });
});
afterEach(async () => {
  await app.close();
});

function seed(): void {
  put(
    ev('2026-12-01T10:00:00.000Z', 'run.started', '2026-12-01T10:00:00.000Z'),
    ev('2026-12-01T10:00:00.000Z', 'run.finished', '2026-12-01T10:05:00.000Z', { merged: 2, errors: 1 }),
    ev('2026-12-01T12:00:00.000Z', 'run.started', '2026-12-01T12:00:00.000Z'),
    ev('2026-12-01T12:00:00.000Z', 'run.finished', '2026-12-01T12:04:00.000Z', { merged: 3, errors: 0 }),
    ev('2026-12-01T14:00:00.000Z', 'run.started', '2026-12-01T14:00:00.000Z'),
  );
  db.prepare("INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES ('a#1', 'a', 1, 'T \"x\"', 'u', 'major', 'open')").run();
  db.prepare("INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES ('a#2', 'a', 2, 't', 'u', 'major', 'open')").run();
  db.prepare("INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES ('a#3', 'a', 3, 't', 'u', 'major', 'merged')").run();
  db.prepare("INSERT INTO findings (id, repo, source, rule, severity, title, status, firstSeenAt) VALUES ('f1', 'a', 'trivy', 'r', 'high', 't', 'open', 'x')").run();
  db.prepare("INSERT INTO findings (id, repo, source, rule, severity, title, status, firstSeenAt) VALUES ('f2', 'a', 'trivy', 'r', 'high', 't', 'open', 'x')").run();
  db.prepare("INSERT INTO findings (id, repo, source, rule, severity, title, status, firstSeenAt) VALUES ('f3', 'a', 'trivy', 'r', 'low', 't', 'resolved', 'x')").run();
  const c = db.prepare(
    "INSERT INTO conflicts (id, repo, pr, title, url, state, step, stuckSince, headSha, baseSha, runId, updatedAt) VALUES (?, 'a', ?, 'secret title', 'u', 'conflicting', ?, 'x', 'h', 'b', 'r', 'x')",
  );
  c.run('a#10', 10, 1);
  c.run('a#11', 11, 3);
  c.run('a#12', 12, 3);
}

const GOLDEN = `# HELP ghm_runs_total Agent runs recorded, by status. status="running" is the current number of unfinished runs and can go down; use finished/aborted with rate().
# TYPE ghm_runs_total counter
ghm_runs_total{status="running"} 1
ghm_runs_total{status="finished"} 2
ghm_runs_total{status="aborted"} 0
ghm_runs_total{status="error"} 0
# HELP ghm_run_last_start_timestamp_seconds Start time of the latest run, Unix seconds.
# TYPE ghm_run_last_start_timestamp_seconds gauge
ghm_run_last_start_timestamp_seconds 1796133600
# HELP ghm_run_last_finish_timestamp_seconds Finish time of the latest finished run, Unix seconds.
# TYPE ghm_run_last_finish_timestamp_seconds gauge
ghm_run_last_finish_timestamp_seconds 1796126640
# HELP ghm_run_last_status Status of the latest run: 1 on its status, 0 on the others.
# TYPE ghm_run_last_status gauge
ghm_run_last_status{status="running"} 1
ghm_run_last_status{status="finished"} 0
ghm_run_last_status{status="aborted"} 0
ghm_run_last_status{status="error"} 0
# HELP ghm_run_merges_total Pull requests merged by agent runs (sum of run totals). Merges done through Approve are not included; see ghm_approvals{status="merged"}.
# TYPE ghm_run_merges_total counter
ghm_run_merges_total 5
# HELP ghm_run_errors_total Errors reported by agent runs (sum of run totals).
# TYPE ghm_run_errors_total counter
ghm_run_errors_total 1
# HELP ghm_approvals Approvals by status.
# TYPE ghm_approvals gauge
ghm_approvals{status="open"} 2
ghm_approvals{status="merged"} 1
ghm_approvals{status="rejected"} 0
ghm_approvals{status="closed"} 0
# HELP ghm_findings_open Open findings by severity.
# TYPE ghm_findings_open gauge
ghm_findings_open{severity="critical"} 0
ghm_findings_open{severity="high"} 2
ghm_findings_open{severity="medium"} 0
ghm_findings_open{severity="low"} 0
# HELP ghm_stuck_prs Stuck Dependabot PRs by escalation ladder step (0 none, 1 rebase, 2 recreate, 3 manual).
# TYPE ghm_stuck_prs gauge
ghm_stuck_prs{step="0"} 0
ghm_stuck_prs{step="1"} 1
ghm_stuck_prs{step="2"} 0
ghm_stuck_prs{step="3"} 2
# HELP ghm_build_info Build information of the status server; the value is always 1.
# TYPE ghm_build_info gauge
ghm_build_info{version="1.6.0",commit="abc1234"} 1
`;

describe('GET /metrics', () => {
  test('golden output on seeded database', async () => {
    seed();
    expect(renderMetrics(db, info)).toBe(GOLDEN);
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(GOLDEN);
    expect(res.body).not.toContain('secret title');
  });

  test('empty database has HELP/TYPE and no NaN', () => {
    const out = renderMetrics(db, info);
    expect(out).not.toMatch(/NaN|Infinity|undefined|null/);
    const names = [...out.matchAll(/^# TYPE (\S+) /gm)].map((m) => m[1]);
    expect(names).toEqual([
      'ghm_runs_total', 'ghm_run_last_start_timestamp_seconds', 'ghm_run_last_finish_timestamp_seconds', 'ghm_run_last_status',
      'ghm_run_merges_total', 'ghm_run_errors_total', 'ghm_approvals', 'ghm_findings_open', 'ghm_stuck_prs', 'ghm_build_info',
    ]);
    expect([...out.matchAll(/^# HELP /gm)]).toHaveLength(10);
    expect(out).toContain('ghm_run_merges_total 0\n');
    expect(out).toContain('ghm_runs_total{status="finished"} 0\n');
    for (const line of out.split('\n').filter((l) => l && !l.startsWith('#'))) expect(line).toMatch(/^[a-z_]+(\{.*\})? -?\d+(\.\d+)?$/);
  });

  test('label values escape quote backslash newline', () => {
    db.prepare("INSERT INTO runs (id, status, startedAt) VALUES ('r', 'we\"ird\\x\ny', '2026-12-01T10:00:00.000Z')").run();
    const out = renderMetrics(db, { ...info, version: 'v"1\\2\n3', commit: 'c' });
    expect(out).toContain('ghm_runs_total{status="we\\"ird\\\\x\\ny"} 1\n');
    expect(out).toContain('ghm_build_info{version="v\\"1\\\\2\\n3",commit="c"} 1\n');
    expect(out.split('\n').every((l) => l === '' || /^(#|ghm_)/.test(l))).toBe(true);
  });

  test('content type is text/plain; version=0.0.4', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
  });

  test('route does not write (two calls identical)', async () => {
    seed();
    const before = db.prepare('SELECT (SELECT count(*) FROM events) e, (SELECT count(*) FROM runs) r, (SELECT count(*) FROM approvals) a').get();
    const a = await app.inject({ method: 'GET', url: '/metrics' });
    const b = await app.inject({ method: 'GET', url: '/metrics' });
    expect(b.body).toBe(a.body);
    expect(db.prepare('SELECT (SELECT count(*) FROM events) e, (SELECT count(*) FROM runs) r, (SELECT count(*) FROM approvals) a').get()).toEqual(before);
  });

  test('HELP of ghm_run_merges_total says Approve merges are not included', () => {
    expect(renderMetrics(db, info)).toMatch(/^# HELP ghm_run_merges_total .*Approve.* not included/m);
  });

  test('corrupt or non-numeric totals do not fail and count as zero', async () => {
    seed();
    db.prepare("INSERT INTO runs (id, status, startedAt, finishedAt, totals) VALUES ('bad', 'finished', '2026-12-01T01:00:00.000Z', '2026-12-01T01:01:00.000Z', '{not json')").run();
    db.prepare("INSERT INTO runs (id, status, startedAt, finishedAt, totals) VALUES ('str', 'finished', '2026-12-01T02:00:00.000Z', '2026-12-01T02:01:00.000Z', '{\"merged\":\"7\",\"errors\":null}')").run();
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('ghm_run_merges_total 5\n');
    expect(res.body).toContain('ghm_run_errors_total 1\n');
    expect(res.body).toContain('ghm_runs_total{status="finished"} 4\n');
  });

  test('counters survive event pruning', () => {
    seed();
    db.prepare('DELETE FROM events').run();
    expect(renderMetrics(db, info)).toContain('ghm_run_merges_total 5\n');
  });
});
