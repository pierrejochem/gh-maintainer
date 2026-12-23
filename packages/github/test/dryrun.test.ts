import { expect, test, vi } from 'vitest';
import type { GitHub } from '../src/index.js';
import { approvalClosedBody, withDryRun } from '../src/index.js';

function fake(): GitHub {
  return {
    listRepos: vi.fn(async () => [{ name: 'r', defaultBranch: 'main', archived: false, fork: false, empty: false }]),
    listDependabotPrs: vi.fn(async () => []),
    getPr: vi.fn(async () => ({
      number: 1,
      title: 't',
      body: '',
      checks: 'success' as const,
      mergeable: true,
      conflict: false,
      mergeableState: 'clean',
      foreignCommits: false,
      createdAt: '2026-01-01T00:00:00Z',
      state: 'open' as const,
      merged: false,
      headRef: 'h',
      headSha: 's',
    })),
    failedJobLogs: vi.fn(async () => 'logs'),
    listBranches: vi.fn(async () => []),
    listAlerts: vi.fn(async () => ({ findings: [], disabled: { dependabot: false, codeScanning: false, secretScanning: false } })),
    hygiene: vi.fn(async () => ({
      hasBranchProtection: true,
      hasDependabotConfig: true,
      secretScanningEnabled: null,
      hasSecurityMd: true,
      isEmpty: false,
    })),
    listWorkflowFiles: vi.fn(async () => []),
    housekeepingRuns: vi.fn(async () => ({ count: 3, oldestAt: '2026-01-01T00:00:00Z' })),
    housekeepingPrs: vi.fn(async () => ({ items: [], total: 0, more: false })),
    housekeepingIssues: vi.fn(async () => ({ items: [], total: 0, more: false })),
    protectionAudit: vi.fn(async () => ({ protected: false, findings: ['no-protection' as const] })),
    rateRemaining: vi.fn(() => 42),
    mergePr: vi.fn(async () => {}),
    comment: vi.fn(async () => {}),
    closeApprovalComment: vi.fn(async () => {}),
    deleteBranch: vi.fn(async () => {}),
  };
}

test('write methods emit action.would_* and never call the inner client', async () => {
  const inner = fake();
  const emit = vi.fn();
  const g = withDryRun(inner, emit);
  await g.mergePr('r', 1, 'squash');
  await g.comment('r', 2, 'hi');
  await g.closeApprovalComment('r', 3, 'nope');
  await g.deleteBranch('r', 'feature/x');
  expect(emit.mock.calls).toEqual([
    ['action.would_merge', 'r', { pr: 1, method: 'squash' }],
    ['action.would_comment', 'r', { pr: 2, body: 'hi' }],
    ['action.would_comment', 'r', { pr: 3, reason: 'nope', closeApproval: true, body: approvalClosedBody('nope') }],
    ['action.would_delete_branch', 'r', { branch: 'feature/x' }],
  ]);
  expect(inner.mergePr).not.toHaveBeenCalled();
  expect(inner.comment).not.toHaveBeenCalled();
  expect(inner.closeApprovalComment).not.toHaveBeenCalled();
  expect(inner.deleteBranch).not.toHaveBeenCalled();
});

test('read methods pass through to the inner client', async () => {
  const inner = fake();
  const emit = vi.fn();
  const g = withDryRun(inner, emit);
  expect(await g.listRepos('o')).toHaveLength(1);
  expect(inner.listRepos).toHaveBeenCalledWith('o');
  await g.listDependabotPrs('r');
  expect(inner.listDependabotPrs).toHaveBeenCalledWith('r');
  expect((await g.getPr('r', 1)).headRef).toBe('h');
  expect(await g.failedJobLogs('r', 1, 300)).toBe('logs');
  expect(inner.failedJobLogs).toHaveBeenCalledWith('r', 1, 300);
  await g.listBranches('r');
  await g.listAlerts('r');
  await g.hygiene('r', 'main');
  expect(inner.hygiene).toHaveBeenCalledWith('r', 'main');
  await g.listWorkflowFiles('r');
  expect(g.rateRemaining()).toBe(42);
  for (const k of ['listBranches', 'listAlerts', 'listWorkflowFiles'] as const) {
    expect(inner[k]).toHaveBeenCalledWith('r');
  }
  expect(emit).not.toHaveBeenCalled();
});

test('housekeeping reads pass through and emit nothing', async () => {
  const inner = fake();
  const emit = vi.fn();
  const g = withDryRun(inner, emit);
  expect(await g.housekeepingRuns('r', 'c')).toEqual({ count: 3, oldestAt: '2026-01-01T00:00:00Z' });
  expect(inner.housekeepingRuns).toHaveBeenCalledWith('r', 'c');
  await g.housekeepingPrs('r', 'c', 20);
  expect(inner.housekeepingPrs).toHaveBeenCalledWith('r', 'c', 20);
  await g.housekeepingIssues('r', 'c', 20);
  expect(inner.housekeepingIssues).toHaveBeenCalledWith('r', 'c', 20);
  expect(await g.protectionAudit('r', 'main')).toEqual({ protected: false, findings: ['no-protection'] });
  expect(inner.protectionAudit).toHaveBeenCalledWith('r', 'main');
  expect(emit).not.toHaveBeenCalled();
});

test('approvalClosedBody includes the reason', () => {
  expect(approvalClosedBody('superseded')).toContain('superseded');
});

test('would_merge carries the pinned sha when given', async () => {
  const emit = vi.fn();
  await withDryRun(fake(), emit).mergePr('r', 1, 'squash', 'abc123');
  expect(emit.mock.calls).toEqual([['action.would_merge', 'r', { pr: 1, method: 'squash', sha: 'abc123' }]]);
});
