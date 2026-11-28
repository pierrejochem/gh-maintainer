import type { Finding, StateSnapshot, StoredEvent } from '@ghm/core';
import { describe, expect, test } from 'vitest';
import { FEED_MAX, applyEvent, emptyState, fromSnapshot, type UiState } from '../src/state.js';

let nextId = 1;
function ev(type: string, data: Record<string, unknown> = {}, repo?: string, over: Partial<StoredEvent> = {}): StoredEvent {
  return { id: nextId++, runId: 'run-1', ts: '2026-11-28T10:00:00.000Z', type: type as StoredEvent['type'], ...(repo ? { repo } : {}), data, ...over };
}
function apply(s: UiState, ...events: StoredEvent[]): UiState {
  return events.reduce(applyEvent, s);
}

const finding: Finding = { id: 'f1', repo: 'r', source: 'trivy', rule: 'CVE-1', severity: 'high', title: 'bad lib', url: 'https://x/1' };

describe('fromSnapshot', () => {
  test('indexes repos and findings, keeps approvals and lastEventId, empty feed', () => {
    const snap: StateSnapshot = {
      run: { id: 'run-1', status: 'running', startedAt: '2026-11-28T10:00:00.000Z' },
      repos: [{ name: 'a', status: 'ok', lastRunId: 'run-1' }],
      approvals: [{ id: 'a#1', repo: 'a', pr: 1, title: 'Bump', url: 'u', reason: 'major', status: 'open' }],
      findings: [finding],
      lastEventId: 42,
      dryRun: true,
      recentEvents: [],
    };
    const s = fromSnapshot(snap);
    expect(s.repos).toEqual({ a: { name: 'a', status: 'ok', lastRunId: 'run-1' } });
    expect(s.findings).toEqual({ f1: finding });
    expect(s.approvals).toHaveLength(1);
    expect(s.lastEventId).toBe(42);
    expect(s.feed).toEqual([]);
    expect(s.dryRun).toBe(true);
    expect(s.run?.id).toBe('run-1');
    // Loaded mid-run: how many repos are done is unknown until the next run.started.
    expect(s.reposDone).toBeNull();
  });

  test('reposDone is [] when the snapshot run is not running; stays unknown mid-run until run.started', () => {
    const snap = (status: 'running' | 'finished'): StateSnapshot => ({ run: { id: 'r', status, startedAt: 't' }, repos: [], approvals: [], findings: [], lastEventId: 0, dryRun: false, recentEvents: [] });
    expect(fromSnapshot(snap('finished')).reposDone).toEqual([]);
    let s = applyEvent(fromSnapshot(snap('running')), ev('repo.done', { status: 'ok' }, 'a'));
    expect(s.reposDone).toBeNull();
    s = apply(s, ev('run.started'), ev('repo.done', { status: 'ok' }, 'a'));
    expect(s.reposDone).toEqual(['a']);
  });
});

describe('fromSnapshot feed', () => {
  test('seeds the feed from recentEvents (newest first, capped at 100)', () => {
    const recent = Array.from({ length: 120 }, (_, i) => ev('pr.pending', { pr: 1 }, 'r', { id: 200 - i }));
    const s = fromSnapshot({ run: null, repos: [], approvals: [], findings: [], lastEventId: 200, dryRun: false, recentEvents: recent });
    expect(s.feed).toHaveLength(100);
    expect(s.feed[0]!.id).toBe(200);
    expect(s.feed[99]!.id).toBe(101);
    // A replayed event already in the seeded feed is ignored.
    expect(applyEvent(s, recent[0]!)).toBe(s);
  });
});

describe('applyEvent', () => {
  test('an event with id <= lastEventId is a no-op (same object)', () => {
    const s = apply(emptyState(), ev('run.started'));
    const again = applyEvent(s, { ...s.feed[0]! });
    expect(again).toBe(s);
    const older = applyEvent(s, ev('repo.started', {}, 'x', { id: 0 }));
    expect(older).toBe(s);
  });

  test('advances lastEventId and prepends to the feed', () => {
    const a = ev('run.started');
    const b = ev('repo.started', {}, 'r');
    const s = apply(emptyState(), a, b);
    expect(s.lastEventId).toBe(b.id);
    expect(s.feed.map((e) => e.id)).toEqual([b.id, a.id]);
  });

  test('feed is capped at 100, newest first', () => {
    const events = Array.from({ length: 130 }, () => ev('pr.pending', { pr: 1, title: 't' }, 'r'));
    const s = apply(emptyState(), ...events);
    expect(FEED_MAX).toBe(100);
    expect(s.feed).toHaveLength(100);
    expect(s.feed[0]!.id).toBe(events[129]!.id);
    expect(s.feed[99]!.id).toBe(events[30]!.id);
  });

  test('unknown event types advance id and feed and never throw', () => {
    const e = ev('something.weird', { x: 1 });
    const s = apply(emptyState(), e);
    expect(s.lastEventId).toBe(e.id);
    expect(s.feed[0]).toEqual(e);
  });

  test('malformed data does not throw', () => {
    const bad = [ev('approval.requested', { pr: 'x' }, 'r'), ev('repo.done', {}, undefined), ev('finding.new', { nope: true }, 'r'), ev('finding.resolved', {}, 'r'), ev('run.finished', { merged: 'many' })];
    const s = apply(emptyState(), ...bad);
    expect(s.approvals).toEqual([]);
    expect(s.findings).toEqual({});
    expect(s.feed).toHaveLength(bad.length);
  });

  test('run.started / run.finished', () => {
    const started = ev('run.started', { dryRun: false }, undefined, { runId: 'run-9', ts: '2026-11-28T11:00:00.000Z' });
    let s = apply(emptyState(), started);
    expect(s.run).toEqual({ id: 'run-9', status: 'running', startedAt: '2026-11-28T11:00:00.000Z' });
    s = apply(s, ev('run.finished', { merged: 2, approvals: 1, fixes: 0, branchesDeleted: 3, errors: 0, rateLimited: false }, undefined, { runId: 'run-9' }));
    expect(s.run?.status).toBe('finished');
    expect(s.run?.totals).toMatchObject({ merged: 2, approvals: 1, branchesDeleted: 3 });
  });

  test('repo.started sets pending only for an unseen repo; repo.done / repo.error update it', () => {
    let s = fromSnapshot({ run: null, repos: [{ name: 'seen', status: 'ok', lastRunId: 'old' }], approvals: [], findings: [], lastEventId: 0, dryRun: false, recentEvents: [] });
    s = apply(s, ev('run.started'), ev('repo.started', {}, 'seen'), ev('repo.started', {}, 'new'));
    expect(s.repos.seen!.status).toBe('ok');
    expect(s.repos.new!.status).toBe('pending');
    s = apply(s, ev('repo.done', { status: 'failing' }, 'seen'), ev('repo.error', { message: 'boom' }, 'new'));
    expect(s.repos.seen).toMatchObject({ status: 'failing', lastRunId: 'run-1' });
    expect(s.repos.new).toMatchObject({ status: 'error', message: 'boom' });
    expect(s.reposDone).toEqual(['seen', 'new']);
  });

  test('run.started resets the repos-done counter', () => {
    let s = apply(emptyState(), ev('run.started'), ev('repo.done', { status: 'ok' }, 'a'));
    expect(s.reposDone).toEqual(['a']);
    s = apply(s, ev('run.started', {}, undefined, { runId: 'run-2' }));
    expect(s.reposDone).toEqual([]);
  });

  test('approval.requested adds (replacing by id) and pr.merged removes', () => {
    const req = (title: string) => ev('approval.requested', { pr: 7, title, url: 'https://github.com/o/r/pull/7', reason: 'major' }, 'r');
    let s = apply(emptyState(), req('Bump a'), req('Bump b'));
    expect(s.approvals).toEqual([{ id: 'r#7', repo: 'r', pr: 7, title: 'Bump b', url: 'https://github.com/o/r/pull/7', reason: 'major', status: 'open' }]);
    s = apply(s, ev('pr.merged', { pr: 7, title: 'Bump b' }, 'r'));
    expect(s.approvals).toEqual([]);
  });

  test('approval.rejected and approval.closed remove the approval', () => {
    const req = (pr: number) => ev('approval.requested', { pr, title: 't', url: 'u', reason: 'ai-fix' }, 'r');
    let s = apply(emptyState(), req(1), req(2));
    s = apply(s, ev('approval.rejected', { pr: 1, reason: 'no' }, 'r'));
    expect(s.approvals.map((a) => a.id)).toEqual(['r#2']);
    s = apply(s, ev('approval.closed', { pr: 2, reason: 'pr closed' }, 'r'));
    expect(s.approvals).toEqual([]);
  });

  test('an approval.requested flagged data.ignored does not (re-)add the approval but is in the feed', () => {
    const req = (extra: Record<string, unknown> = {}) => ev('approval.requested', { pr: 1, title: 'Bump 1', url: 'u', reason: 'major', ...extra }, 'r');
    let s = apply(emptyState(), req(), ev('approval.rejected', { pr: 1, reason: 'no' }, 'r'));
    const ignored = req({ ignored: true });
    s = apply(s, ignored);
    expect(s.approvals).toEqual([]);
    expect(s.feed[0]).toEqual(ignored);
    // It also does not replace an open approval.
    s = apply(emptyState(), req({ pr: 2 }), req({ pr: 2, title: 'other', ignored: true }));
    expect(s.approvals.map((a) => a.title)).toEqual(['Bump 1']);
  });

  test('repo.done with an invalid status leaves the repo unchanged (matches the server)', () => {
    const s0 = apply(emptyState(), ev('run.started'), ev('repo.done', { status: 'ok' }, 'a'));
    const bad = ev('repo.done', { status: 'weird' }, 'a', { runId: 'run-2' });
    const s = apply(s0, bad);
    expect(s.repos.a).toEqual(s0.repos.a);
    expect(s.feed[0]).toEqual(bad);
    expect(apply(s0, ev('repo.done', {}, 'b')).repos.b).toBeUndefined();
  });

  test('finding.new adds and finding.resolved removes', () => {
    let s = apply(emptyState(), ev('finding.new', { ...finding }, 'r'));
    expect(s.findings.f1).toEqual(finding);
    s = apply(s, ev('finding.resolved', { id: 'f1' }, 'r'));
    expect(s.findings).toEqual({});
  });

  test('action.would_* sets dryRun', () => {
    const s = apply(emptyState(), ev('action.would_merge', { pr: 1 }, 'r'));
    expect(s.dryRun).toBe(true);
    expect(apply(emptyState(), ev('action.would_push_fix', { pr: 1, summary: 's' }, 'r')).dryRun).toBe(true);
  });

  test('run.started takes dryRun from its data', () => {
    expect(apply(emptyState(), ev('run.started', { dryRun: true })).dryRun).toBe(true);
    expect(apply(emptyState(), ev('action.would_merge', {}, 'r'), ev('run.started', { dryRun: false })).dryRun).toBe(false);
  });

  test('does not mutate the input state', () => {
    const s = apply(emptyState(), ev('approval.requested', { pr: 1, title: 't', url: 'u', reason: 'major' }, 'r'));
    const frozen = structuredClone(s);
    apply(s, ev('pr.merged', { pr: 1 }, 'r'), ev('repo.started', {}, 'z'));
    expect(s).toEqual(frozen);
  });
});
