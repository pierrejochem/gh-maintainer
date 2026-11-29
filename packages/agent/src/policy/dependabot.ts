import type { ApprovalReason, PrSnapshot } from '@ghm/core';
import { classifyUpdate, commitBumpDependency, type UpdateType } from './semver.js';

export type PendingReason = 'checks' | 'blocked';

export type PrDecision =
  | { kind: 'merge' }
  | { kind: 'approve'; reason: ApprovalReason }
  | { kind: 'pending'; reason: PendingReason }
  | { kind: 'fix' }
  | { kind: 'rebase' };

/** mergeable_state values GitHub will accept a merge for. */
const MERGEABLE_STATES: ReadonlySet<string | null> = new Set(['clean', 'has_hooks']);

/**
 * Decision order: foreign commits → conflict → checks pending / mergeable
 * unknown → failure → classify.
 * - A PR with any non-Dependabot commit (e.g. an AI fix) always goes to the
 *   approval queue, whatever its checks or conflict state.
 * - Major or unparseable bumps go to the approval queue whatever the
 *   mergeable_state ('blocked' often means "needs an approving review", which
 *   is exactly the human gate).
 * - Patch/minor bumps in autoMergeTypes merge only when mergeable is true and
 *   mergeable_state is clean/has_hooks; otherwise they are pending 'blocked'.
 * - Patch/minor bumps not in autoMergeTypes go to the approval queue.
 * - A git-commit bump (`from `abc1234` to `def5678``) of a dependency named in
 *   commitBumps is treated like an auto-mergeable bump; any other is 'major'.
 */
export function decidePr(pr: PrSnapshot, autoMergeTypes: readonly UpdateType[], commitBumps: readonly string[] = []): PrDecision {
  if (pr.foreignCommits) return { kind: 'approve', reason: 'ai-fix' };
  if (pr.conflict) return { kind: 'rebase' };
  if (pr.checks === 'pending' || pr.mergeable === null) return { kind: 'pending', reason: 'checks' };
  if (pr.checks === 'failure') return { kind: 'fix' };
  const dep = commitBumpDependency(pr.title);
  const allowedCommitBump = dep !== null && commitBumps.includes(dep);
  if (!allowedCommitBump) {
    const type = classifyUpdate(pr.title, pr.body);
    if (type === 'major' || !autoMergeTypes.includes(type)) return { kind: 'approve', reason: 'major' };
  }
  if (pr.mergeable === true && MERGEABLE_STATES.has(pr.mergeableState)) return { kind: 'merge' };
  return { kind: 'pending', reason: 'blocked' };
}
