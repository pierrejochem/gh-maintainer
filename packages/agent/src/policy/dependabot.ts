import type { ApprovalReason, PrSnapshot } from '@ghm/core';
import { classifyUpdate, type UpdateType } from './semver.js';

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
 * unknown → mergeable false → failure → mergeable_state → classify.
 * A PR with any non-Dependabot commit (e.g. an AI fix) always goes to the
 * approval queue, whatever its checks or conflict state. Green checks with a
 * mergeable_state other than clean/has_hooks (blocked, behind, unstable, ...)
 * are pending 'blocked', never merged.
 */
export function decidePr(pr: PrSnapshot, autoMergeTypes: readonly UpdateType[]): PrDecision {
  if (pr.foreignCommits) return { kind: 'approve', reason: 'ai-fix' };
  if (pr.conflict) return { kind: 'rebase' };
  if (pr.checks === 'pending' || pr.mergeable === null) return { kind: 'pending', reason: 'checks' };
  if (pr.mergeable === false) return { kind: 'pending', reason: 'blocked' };
  if (pr.checks === 'failure') return { kind: 'fix' };
  if (!MERGEABLE_STATES.has(pr.mergeableState)) return { kind: 'pending', reason: 'blocked' };
  const type = classifyUpdate(pr.title, pr.body);
  if (type !== 'major' && autoMergeTypes.includes(type)) return { kind: 'merge' };
  return { kind: 'approve', reason: 'major' };
}
