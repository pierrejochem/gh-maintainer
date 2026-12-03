import type { StoredEvent } from '@ghm/core';
import { describe, expect, test } from 'vitest';
import { categoryOf, countByCategory, groupActivity } from '../src/activity.js';

let id = 0;
let clock = Date.parse('2026-11-29T09:00:00.000Z');
function ev(runId: string, type: string, repo?: string, data: Record<string, unknown> = {}): StoredEvent {
  return { id: ++id, runId, ts: new Date((clock += 1000)).toISOString(), type: type as StoredEvent['type'], ...(repo ? { repo } : {}), data };
}
/** The state's feed is newest first. */
const feedOf = (events: StoredEvent[]) => [...events].reverse();

function finishedRun(runId: string) {
  return [
    ev(runId, 'run.started', undefined, { dryRun: false }),
    ev(runId, 'repo.started', 'billing-api'),
    ev(runId, 'pr.merged', 'billing-api', { pr: 412, title: 'bump fastify' }),
    ev(runId, 'branch.deleted', 'billing-api', { name: 'old', reason: 'stale' }),
    ev(runId, 'repo.done', 'billing-api', { status: 'ok' }),
    ev(runId, 'repo.started', 'docs'),
    ev(runId, 'repo.findings', 'docs', { sources: [], findings: [] }),
    ev(runId, 'repo.done', 'docs', { status: 'ok' }),
    ev(runId, 'repo.started', 'infra'),
    ev(runId, 'repo.error', 'infra', { message: 'npm ci failed' }),
    ev(runId, 'repo.started', 'web-shop'),
    ev(runId, 'approval.requested', 'web-shop', { pr: 88, title: 'bump react-router', reason: 'major' }),
    ev(runId, 'finding.new', 'web-shop', { severity: 'high', title: 'jwt bypass' }),
    ev(runId, 'repo.done', 'web-shop', { status: 'pending' }),
    ev(runId, 'run.finished', undefined, { merged: 1, approvals: 1, fixes: 0, branchesDeleted: 1, errors: 1 }),
  ];
}

describe('categoryOf()', () => {
  test.each([
    ['pr.merged', 'changes'],
    ['pr.fix_pushed', 'changes'],
    ['branch.deleted', 'changes'],
    ['pr.rebase_requested', 'changes'],
    ['pr.conflict_resolved', 'changes'],
    ['pr.conflict', null],
    ['action.would_merge', 'changes'],
    ['approval.requested', 'approvals'],
    ['approval.rejected', 'approvals'],
    ['approval.closed', 'approvals'],
    ['finding.new', 'findings'],
    ['finding.resolved', 'findings'],
    ['repo.error', 'errors'],
    ['pr.fix_failed', 'errors'],
    ['run.rate_limited', 'errors'],
    ['pr.pending', 'info'],
    ['repo.started', null],
    ['repo.done', null],
    ['repo.findings', null],
    ['run.started', null],
    ['run.finished', null],
  ])('%s → %s', (type, cat) => {
    expect(categoryOf(type)).toBe(cat);
  });
});

describe('groupActivity()', () => {
  test('one card per run with totals; repos with notable events, in the order they ran; noise folded away', () => {
    const [run] = groupActivity(feedOf(finishedRun('r1')));
    expect(run).toMatchObject({ runId: 'r1', kind: 'run', live: false, complete: true, dryRun: false });
    expect(run!.totals).toEqual({ merged: 1, approvals: 1, fixes: 0, branchesDeleted: 1, errors: 1 });
    expect(run!.repos.map((r) => r.repo)).toEqual(['billing-api', 'infra', 'web-shop']);
    expect(run!.repos.map((r) => r.status)).toEqual(['ok', 'error', 'pending']);
    // events of a repo are chronological
    expect(run!.repos[0]!.items.map((e) => e.type)).toEqual(['pr.merged', 'branch.deleted']);
    // repos that only scanned are counted, not listed
    expect(run!.quietRepos).toBe(1);
    expect(run!.finishedAt).toBeDefined();
  });

  test('newest run first; only the newest unfinished run is live, with the running repo shown', () => {
    const old = finishedRun('r1');
    const live = [
      ev('r2', 'run.started', undefined, { dryRun: true }),
      ev('r2', 'repo.started', 'billing-api'),
      ev('r2', 'repo.done', 'billing-api', { status: 'ok' }),
      ev('r2', 'repo.started', 'web-shop'),
    ];
    const runs = groupActivity(feedOf([...old, ...live]));
    expect(runs.map((r) => r.runId)).toEqual(['r2', 'r1']);
    expect(runs[0]).toMatchObject({ live: true, dryRun: true });
    expect(runs[0]!.repos).toEqual([expect.objectContaining({ repo: 'web-shop', status: 'running', items: [] })]);
    expect(runs[0]!.quietRepos).toBe(1);
    expect(runs[1]!.live).toBe(false);
  });

  test('a run cut off by the feed limit (no run.started) is marked incomplete', () => {
    const events = finishedRun('r1').slice(3);
    const [run] = groupActivity(feedOf(events));
    expect(run!.complete).toBe(false);
  });

  test('approve/reject from the widget (runId "server") form a manual group', () => {
    const events = [...finishedRun('r1'), ev('server', 'pr.merged', 'web-shop', { pr: 88, title: 'x' })];
    const runs = groupActivity(feedOf(events));
    expect(runs[0]).toMatchObject({ kind: 'manual', runId: 'server' });
    expect(runs[0]!.repos[0]!.items[0]!.type).toBe('pr.merged');
  });

  test('run-level notes: rate limit', () => {
    const events = [ev('r3', 'run.started'), ev('r3', 'run.rate_limited', undefined, { remaining: 3 })];
    const [run] = groupActivity(feedOf(events));
    expect(run!.notes.map((e) => e.type)).toEqual(['run.rate_limited']);
  });

  test('filter keeps only matching events; repos and runs without matches disappear', () => {
    const events = [...finishedRun('r1'), ev('r2', 'run.started'), ev('r2', 'repo.started', 'a'), ev('r2', 'pr.merged', 'a', { pr: 1 })];
    const runs = groupActivity(feedOf(events), 'errors');
    expect(runs.map((r) => r.runId)).toEqual(['r1']);
    expect(runs[0]!.repos.map((r) => r.repo)).toEqual(['infra']);
    expect(groupActivity(feedOf(events), 'approvals')[0]!.repos[0]!.items.map((e) => e.type)).toEqual(['approval.requested']);
  });
});

describe('countByCategory()', () => {
  test('counts notable events per filter chip', () => {
    expect(countByCategory(feedOf(finishedRun('r1')))).toEqual({ all: 5, changes: 2, approvals: 1, findings: 1, errors: 1 });
  });
});
