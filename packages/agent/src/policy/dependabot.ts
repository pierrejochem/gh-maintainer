import { matchesPattern, type ApprovalReason, type Config, type PrSnapshot } from '@ghm/core';
import { bumpDependency, classifyUpdate, commitBumpDependency, type UpdateType } from './semver.js';

export type PendingReason = 'checks' | 'blocked' | 'too-new';

/** The merge rules that apply to one PR, after overrides are resolved. */
export interface MergePolicy {
  autoMergeTypes: readonly UpdateType[];
  commitBumps: readonly string[];
  minReleaseAgeHours: number;
}

const HOUR_MS = 3_600_000;

/**
 * The policy for a PR in `repo` titled `title`: the first override whose given
 * fields (repo, dependency) all match wins; fields it omits fall back to the
 * global values. A title with no dependency (grouped update) matches only
 * overrides without `dependency`. `commitBumps` is always global.
 */
export function resolvePolicy(dependabot: Config['dependabot'], repo: string, title: string): MergePolicy {
  const dep = bumpDependency(title);
  const o = dependabot.overrides.find(
    (x) =>
      (x.repo === undefined || matchesPattern(repo, x.repo)) &&
      (x.dependency === undefined || (dep !== null && matchesPattern(dep, x.dependency))),
  );
  return {
    autoMergeTypes: o?.autoMergeTypes ?? dependabot.autoMergeTypes,
    commitBumps: dependabot.commitBumps,
    minReleaseAgeHours: o?.minReleaseAgeHours ?? dependabot.minReleaseAgeHours,
  };
}

/** Too young to auto-merge; an unparseable or future createdAt counts as too young. Age 0 skips the check. */
function tooNew(createdAt: string, minReleaseAgeHours: number, now: Date): boolean {
  if (minReleaseAgeHours === 0) return false;
  const age = now.getTime() - Date.parse(createdAt);
  return Number.isNaN(age) || age < minReleaseAgeHours * HOUR_MS;
}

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
 * unknown → failure → classify → release age → mergeable state.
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
 * - An auto-mergeable PR younger than minReleaseAgeHours (by createdAt) is
 *   pending 'too-new'; approvals are not delayed.
 */
export function decidePr(pr: PrSnapshot, policy: MergePolicy, now: Date): PrDecision {
  const { autoMergeTypes, commitBumps } = policy;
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
  if (tooNew(pr.createdAt, policy.minReleaseAgeHours, now)) return { kind: 'pending', reason: 'too-new' };
  if (pr.mergeable === true && MERGEABLE_STATES.has(pr.mergeableState)) return { kind: 'merge' };
  return { kind: 'pending', reason: 'blocked' };
}
