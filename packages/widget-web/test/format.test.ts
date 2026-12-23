import { describe, expect, test } from 'vitest';
import type { StoredEvent } from '@ghm/core';
import { describeEvent, formatAgo, ladderText, lastRunLabel } from '../src/format.js';
import type { ConflictRow } from '@ghm/core';

describe('lastRunLabel()', () => {
  const start = '2026-11-29T10:00:00.000Z';
  const at = (s: number) => Date.parse(start) + s * 1000;

  test('within 5 s: "last run just now" (not "now ago")', () => {
    expect(lastRunLabel(start, at(2))).toBe('last run just now');
  });

  test('older: "last run <age> ago"', () => {
    expect(lastRunLabel(start, at(42))).toBe('last run 42s ago');
    expect(lastRunLabel(start, at(2 * 3600 + 5 * 60))).toBe('last run 2h 5m ago');
  });
});

describe('formatAgo()', () => {
  const start = '2026-12-23T10:00:00.000Z';
  const at = (s: number) => Date.parse(start) + s * 1000;
  test('"just now" for a fresh timestamp, "<age> ago" otherwise, "? ago" for an invalid one', () => {
    expect(formatAgo(start, at(2))).toBe('just now');
    expect(formatAgo(start, at(300))).toBe('5m ago');
    expect(formatAgo('not a date', at(0))).toBe('? ago');
  });
});

describe('describeEvent(pr.pending)', () => {
  const ev = (data: object) => ({ id: 1, ts: '2026-12-02T12:00:00Z', type: 'pr.pending', repo: 'r', data }) as unknown as StoredEvent;
  test('too-new reads as waiting for release age', () =>
    expect(describeEvent(ev({ pr: 5, reason: 'too-new', title: 'Bump a' }))).toContain('(waiting for release age)'));
  test('other reasons are shown as-is', () => expect(describeEvent(ev({ pr: 5, reason: 'checks', title: 'Bump a' }))).toContain('(checks)'));
});

describe('describeEvent(housekeeping.repo)', () => {
  test('short human text, not the raw type', () => {
    const e = { id: 1, runId: 'r', ts: 't', type: 'housekeeping.repo', data: {} } as unknown as StoredEvent;
    expect(describeEvent(e)).toBe('Housekeeping scan');
  });
});

describe('ladderText()', () => {
  const NOW = Date.parse('2026-12-02T03:00:00.000Z');
  const c = (over: Partial<ConflictRow>): ConflictRow => ({
    id: 'r#4', repo: 'r', pr: 4, title: 't', url: 'u', state: 'dirty', files: [], step: 1, stuckSince: '2026-12-02T00:00:00.000Z',
    stepAt: '2026-12-02T00:00:00.000Z', nextStep: 'recreate', nextStepAt: '2026-12-03T00:00:00.000Z', headSha: 'h', baseSha: 'b', headRef: 'dependabot/x', baseRef: 'main',
    runId: 'x', updatedAt: 'x', ...over,
  });
  test.each<[string, Partial<ConflictRow>, string]>([
    ['step 1 waiting for recreate', {}, 'rebase requested 3h 0m ago · recreate in 21h 0m'],
    ['step 2 waiting for manual', { step: 2, stepAt: '2026-12-01T03:00:00.000Z', nextStep: 'manual', nextStepAt: '2026-12-02T08:00:00.000Z' }, 'recreate requested 1d 0h ago · manual fix in 5h 0m'],
    ['step 3', { step: 3, stepAt: '2026-12-02T01:00:00.000Z', nextStep: null, nextStepAt: null }, 'needs manual fix'],
    ['step 0', { step: 0, stepAt: null, nextStep: null, nextStepAt: null }, 'rebase pending'],
    ['next step overdue', { nextStepAt: '2026-12-02T02:00:00.000Z' }, 'rebase requested 3h 0m ago · recreate next run'],
    ['ladder disabled', { nextStep: null, nextStepAt: null }, 'rebase requested 3h 0m ago'],
    ['step without stepAt', { stepAt: null, nextStep: null, nextStepAt: null }, 'rebase requested'],
  ])('%s', (_n, over, expected) => expect(ladderText(c(over), NOW)).toBe(expected));
});

describe('describeEvent(conflicts)', () => {
  const e = (type: string, data: Record<string, unknown>) => ({ id: 1, runId: 'r', ts: 't', type, data }) as StoredEvent;
  test('rebase_requested names the command', () => {
    expect(describeEvent(e('pr.rebase_requested', { pr: 4, command: 'recreate' }))).toBe('@dependabot recreate requested #4');
    expect(describeEvent(e('pr.rebase_requested', { pr: 4 }))).toBe('@dependabot rebase requested #4');
  });
  test('manual_required', () => expect(describeEvent(e('pr.manual_required', { pr: 4 }))).toBe('manual fix needed #4'));
  test('conflict_resolved', () => expect(describeEvent(e('pr.conflict_resolved', { pr: 4, title: 'Bump a' }))).toBe('conflict resolved #4 Bump a'));
});
