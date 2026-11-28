import type { BranchInfo } from '@ghm/core';

export type BranchDecision = { delete: boolean; reason?: 'merged' | 'stale' };

const DAY_MS = 86_400_000;

/** Never deleted, regardless of the caller-supplied `keep` list. */
export const ALWAYS_KEEP: readonly string[] = ['main', 'master', 'develop', 'release/*'];

/** Exact match, or prefix match when the pattern ends in `*` (`release/*` matches `release/1.2`). */
function matchesKeep(name: string, pattern: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/**
 * Decision order: default/protected/ALWAYS_KEEP+keep → open PR → merged PR → stale (age strictly > staleDays).
 * A closed-unmerged PR is treated like no PR.
 */
export function shouldDelete(
  b: BranchInfo,
  defaultBranch: string,
  keep: readonly string[],
  staleDays: number,
  now: Date,
): BranchDecision {
  if (b.name === defaultBranch || b.protected) return { delete: false };
  if ([...ALWAYS_KEEP, ...keep].some((p) => matchesKeep(b.name, p))) return { delete: false };
  if (b.prState === 'open') return { delete: false };
  if (b.prState === 'merged') return { delete: true, reason: 'merged' };
  const ageDays = (now.getTime() - Date.parse(b.lastCommitAt)) / DAY_MS;
  if (ageDays > staleDays) return { delete: true, reason: 'stale' };
  return { delete: false };
}
