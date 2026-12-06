import type { ConflictState, PrSnapshot } from '@ghm/core';
import { expect, test } from 'vitest';
import { decideConflict, MIN_STEP_GAP_HOURS, stuckKind, type ConflictDecision } from '../src/policy/conflicts.js';

const SINCE = '2026-12-01T00:00:00.000Z';
const H = 3_600_000;
const at = (hours: number) => new Date(Date.parse(SINCE) + hours * H);
const cfg = { enabled: true, recreateAfterHours: 24, manualAfterHours: 48 };
const st = (step: ConflictState['step'], stuckSince = SINCE): ConflictState => ({
  stuckSince,
  step,
  stepAt: step === 0 ? null : SINCE,
  headSha: 'h',
  baseSha: 'b',
  files: [],
});
const wait = (nextStep: 'recreate' | 'fix' | null, nextStepAt: string | null): ConflictDecision => ({ kind: 'wait', nextStep, nextStepAt });

test.each<[string, boolean, ConflictState | null, Date, ConflictDecision]>([
  ['newly stuck', false, null, at(0), { kind: 'rebase' }],
  ['newly stuck with foreign commits', true, null, at(0), { kind: 'fix' }],
  ['step 0 (comment failed earlier)', false, st(0), at(5), { kind: 'rebase' }],
  ['step 0 with foreign commits', true, st(0), at(5), { kind: 'fix' }],
  ['foreign commits at step 1', true, st(1), at(1), { kind: 'fix' }],
  ['foreign commits at step 2', true, st(2), at(1), { kind: 'fix' }],
  ['step 1 before recreate', false, st(1), at(3), wait('recreate', '2026-12-02T00:00:00.000Z')],
  ['step 1 one ms before recreate', false, st(1), new Date(at(24).getTime() - 1), wait('recreate', '2026-12-02T00:00:00.000Z')],
  ['step 1 exactly at recreate', false, st(1), at(24), { kind: 'recreate' }],
  ['step 2 before fix', false, st(2), at(30), wait('fix', '2026-12-03T00:00:00.000Z')],
  ['step 2 exactly at fix', false, st(2), at(48), { kind: 'fix' }],
  // Still stuck after a fix attempt: try again; the fixer cooldown spaces the attempts.
  ['step 3 retries the fix', false, st(3), at(100), { kind: 'fix' }],
  ['step 3 with foreign commits retries the fix', true, st(3), at(100), { kind: 'fix' }],
  // A late step 1 (e.g. after a server outage) still gets MIN_STEP_GAP_HOURS before recreate.
  ['late step 1 waits the minimum gap', false, { ...st(1), stepAt: at(29).toISOString() }, at(30), wait('recreate', at(33).toISOString())],
  ['late step 1 after the gap', false, { ...st(1), stepAt: at(29).toISOString() }, at(33), { kind: 'recreate' }],
  ['late step 2 waits the minimum gap', false, { ...st(2), stepAt: at(60).toISOString() }, at(61), wait('fix', at(64).toISOString())],
  ['unparseable stuckSince', false, st(1, 'garbage'), at(100), wait(null, null)],
])('%s', (_name, foreignCommits, stuck, now, expected) => {
  expect(decideConflict({ foreignCommits, stuck }, cfg, now)).toEqual(expected);
});

test('disabled ladder stops after step 1', () => {
  const off = { ...cfg, enabled: false };
  expect(decideConflict({ foreignCommits: false, stuck: null }, off, at(0))).toEqual({ kind: 'rebase' });
  expect(decideConflict({ foreignCommits: false, stuck: st(1) }, off, at(100))).toEqual(wait(null, null));
  // No AI fix either: not for foreign-commit PRs, not as a retry.
  expect(decideConflict({ foreignCommits: true, stuck: null }, off, at(0))).toEqual(wait(null, null));
  expect(decideConflict({ foreignCommits: true, stuck: st(1) }, off, at(100))).toEqual(wait(null, null));
  expect(decideConflict({ foreignCommits: false, stuck: st(3) }, off, at(100))).toEqual(wait(null, null));
});

const pr = (mergeableState: string | null) => ({ mergeableState }) as PrSnapshot;
test.each<[string | null, string | null]>([
  ['dirty', 'dirty'],
  ['behind', 'behind'],
  ['clean', null],
  ['blocked', null],
  ['unknown', null],
  [null, null],
])('stuckKind(%s) = %s', (state, expected) => expect(stuckKind(pr(state))).toBe(expected));

test('minimum gap between steps is 4 hours (two 2-hourly runs)', () => expect(MIN_STEP_GAP_HOURS).toBe(4));
