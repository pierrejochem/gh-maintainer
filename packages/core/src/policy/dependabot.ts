import type { Config } from '../config.js';
import type { ApprovalReason, ConflictKind } from '../events.js';
import type { PrSnapshot } from '../github-types.js';
import { matchesPattern } from '../pattern.js';
import { stuckKind } from './conflicts.js';
import { bumpDependency, classifyUpdate, commitBumpDependency, type UpdateType } from './semver.js';

export type PendingReason = 'checks' | 'checks-failed' | 'blocked' | 'too-new';

/** The merge rules that apply to one PR, after overrides are resolved. */
export interface MergePolicy {
  autoMergeTypes: readonly UpdateType[];
  commitBumps: readonly string[];
  minReleaseAgeHours: number;
}

const HOUR_MS = 3_600_000;

/** Pattern match ignoring case: GitHub repo names and most registry package names are case-insensitive. */
const matchesNoCase = (value: string, pattern: string) => matchesPattern(value.toLowerCase(), pattern.toLowerCase());

/**
 * The policy for a PR in `repo` titled `title`. Every override whose given
 * fields (repo, dependency) all match applies; each setting comes from the first
 * matching override that sets it, else the global value. So a restricting entry
 * is never shadowed by an earlier entry that sets a different field. A title
 * with no dependency (grouped update) matches only overrides without
 * `dependency`. An override with `autoMergeTypes: []` also turns off the
 * commit-bump allow-list, so "approve everything" holds for commit bumps too.
 */
export function resolvePolicy(dependabot: Config['dependabot'], repo: string, title: string): MergePolicy {
  const dep = bumpDependency(title);
  const matching = dependabot.overrides.filter(
    (x) =>
      (x.repo === undefined || matchesNoCase(repo, x.repo)) &&
      (x.dependency === undefined || (dep !== null && matchesNoCase(dep, x.dependency))),
  );
  const overrideTypes = matching.find((x) => x.autoMergeTypes !== undefined)?.autoMergeTypes;
  const minReleaseAgeHours = matching.find((x) => x.minReleaseAgeHours !== undefined)?.minReleaseAgeHours ?? dependabot.minReleaseAgeHours;
  return {
    autoMergeTypes: overrideTypes ?? dependabot.autoMergeTypes,
    commitBumps: overrideTypes?.length === 0 ? [] : dependabot.commitBumps,
    minReleaseAgeHours,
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
  | { kind: 'conflict'; state: ConflictKind };

/** mergeable_state values GitHub will accept a merge for. */
const MERGEABLE_STATES: ReadonlySet<string | null> = new Set(['clean', 'has_hooks']);

/**
 * Decision order: conflict/behind → foreign commits → checks pending /
 * mergeable unknown → failure → classify → release age → mergeable state.
 * - A conflicted (`dirty`) or out-of-date (`behind`) PR goes to the conflict
 *   ladder first, whatever its checks, type or commits.
 * - Otherwise a PR with any non-Dependabot commit (e.g. a human edit) goes to the
 *   approval queue, whatever its checks.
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
  const stuck = stuckKind(pr);
  if (stuck !== null) return { kind: 'conflict', state: stuck };
  if (pr.foreignCommits) return { kind: 'approve', reason: 'manual-fix' };
  if (pr.checks === 'pending' || pr.mergeable === null) return { kind: 'pending', reason: 'checks' };
  if (pr.checks === 'failure') return { kind: 'pending', reason: 'checks-failed' };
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
