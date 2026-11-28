import type { BranchInfo } from '@ghm/core';
import { expect, test } from 'vitest';
import { shouldDelete } from '../src/policy/branches.js';

const NOW = new Date('2026-11-28T00:00:00Z');
const KEEP = ['main', 'master', 'develop', 'release/*'];
const DAY = 86_400_000;

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * DAY).toISOString();
}

function br(over: Partial<BranchInfo> = {}): BranchInfo {
  return {
    name: 'feature/x',
    sha: 'abc123',
    protected: false,
    lastCommitAt: daysAgo(1),
    prState: 'none',
    ...over,
  };
}

const run = (b: BranchInfo, def = 'main') => shouldDelete(b, def, KEEP, 90, NOW);

test('default branch kept even when merged', () =>
  expect(run(br({ name: 'trunk', prState: 'merged', lastCommitAt: daysAgo(200) }), 'trunk')).toEqual({ delete: false }));
test('protected branch kept', () =>
  expect(run(br({ protected: true, prState: 'merged', lastCommitAt: daysAgo(200) }))).toEqual({ delete: false }));
test('release/1.2 kept by release/*', () =>
  expect(run(br({ name: 'release/1.2', prState: 'merged', lastCommitAt: daysAgo(200) }))).toEqual({ delete: false }));
test('develop kept', () =>
  expect(run(br({ name: 'develop', prState: 'merged', lastCommitAt: daysAgo(200) }))).toEqual({ delete: false }));
test('release prefix without slash is not matched by release/*', () =>
  expect(run(br({ name: 'release-1.2', lastCommitAt: daysAgo(91) }))).toEqual({ delete: true, reason: 'stale' }));
test('exact keep entry does not prefix-match', () =>
  expect(run(br({ name: 'develop-old', lastCommitAt: daysAgo(91) }))).toEqual({ delete: true, reason: 'stale' }));
test('merged PR → merged', () => expect(run(br({ prState: 'merged' }))).toEqual({ delete: true, reason: 'merged' }));
test('open PR on 200-day-old branch kept', () =>
  expect(run(br({ prState: 'open', lastCommitAt: daysAgo(200) }))).toEqual({ delete: false }));
test('91 days, no PR → stale', () =>
  expect(run(br({ lastCommitAt: daysAgo(91) }))).toEqual({ delete: true, reason: 'stale' }));
test('89 days, no PR → kept', () => expect(run(br({ lastCommitAt: daysAgo(89) }))).toEqual({ delete: false }));
test('exactly 90 days → kept (strictly greater than staleDays)', () =>
  expect(run(br({ lastCommitAt: daysAgo(90) }))).toEqual({ delete: false }));
test('closed-unmerged PR at 91 days → stale', () =>
  expect(run(br({ prState: 'closed', lastCommitAt: daysAgo(91) }))).toEqual({ delete: true, reason: 'stale' }));
test('closed-unmerged PR at 10 days → kept', () =>
  expect(run(br({ prState: 'closed', lastCommitAt: daysAgo(10) }))).toEqual({ delete: false }));
test('feature/x/y with slashes handled like any other name', () => {
  expect(run(br({ name: 'feature/x/y', lastCommitAt: daysAgo(91) }))).toEqual({ delete: true, reason: 'stale' });
  expect(run(br({ name: 'feature/x/y', prState: 'merged' }))).toEqual({ delete: true, reason: 'merged' });
  expect(run(br({ name: 'feature/x/y', lastCommitAt: daysAgo(5) }))).toEqual({ delete: false });
});
test('feature/* keep pattern matches nested names', () =>
  expect(shouldDelete(br({ name: 'feature/x/y', prState: 'merged' }), 'main', ['feature/*'], 90, NOW)).toEqual({
    delete: false,
  }));
test('unparseable lastCommitAt → kept (conservative)', () =>
  expect(run(br({ lastCommitAt: 'not-a-date' }))).toEqual({ delete: false }));
test.each(['main', 'master', 'develop', 'release/1.2'])('%s always kept even with empty keep', (name) => {
  expect(shouldDelete(br({ name, prState: 'merged' }), 'trunk', [], 90, NOW)).toEqual({ delete: false });
  expect(shouldDelete(br({ name, lastCommitAt: daysAgo(200) }), 'trunk', [], 90, NOW)).toEqual({ delete: false });
});
