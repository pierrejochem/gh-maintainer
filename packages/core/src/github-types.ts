export type ChecksState = 'success' | 'pending' | 'failure';

/** Minimal view of an open pull request used by policy decisions. */
export interface PrSnapshot {
  number: number;
  title: string;
  body: string;
  checks: ChecksState;
  /** null = GitHub has not computed mergeability yet. */
  mergeable: boolean | null;
  conflict: boolean;
  /** GitHub's mergeable_state (clean, has_hooks, blocked, behind, unstable, dirty, unknown, draft); null when absent. */
  mergeableState: string | null;
  /** Head commit the checks were read for; merges are pinned to it. */
  headSha: string;
  /** Head branch name. */
  headRef: string;
  /** Base branch name and its current head commit. */
  baseRef: string;
  baseSha: string;
  /** Some commit on the PR is not Dependabot's (e.g. pushed by a person). Such a PR is never auto-merged. */
  foreignCommits: boolean;
  /** ISO-8601 time the PR was opened; the proxy for release age. */
  createdAt: string;
}

export type BranchPrState = 'open' | 'merged' | 'closed' | 'none';

/** Minimal view of a branch used by the stale branch policy. */
export interface BranchInfo {
  name: string;
  sha: string;
  protected: boolean;
  /** ISO-8601 timestamp of the branch head commit. */
  lastCommitAt: string;
  /** PR state for this head branch. When several PRs share the head branch, precedence is open > merged > closed > none. */
  prState: BranchPrState;
}

/** Repository-level facts checked by the hygiene rules. */
export interface HygieneInput {
  hasBranchProtection: boolean;
  hasDependabotConfig: boolean;
  /** null = unknown (e.g. no permission to read the setting); never reported. */
  secretScanningEnabled: boolean | null;
  hasSecurityMd: boolean;
  /** Repo has no commits; only file-based rules apply. */
  isEmpty: boolean;
}
