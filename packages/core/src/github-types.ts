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
