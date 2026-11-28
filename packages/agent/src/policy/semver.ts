import type { Config } from '@ghm/core';
import semver from 'semver';

/** Config's auto-mergeable types plus 'major' (which is never auto-merged). */
export type UpdateType = Config['dependabot']['autoMergeTypes'][number] | 'major';

const FROM_TO = /from v?(\S+) to v?(\S+)/i;
/** Plain numeric versions only: no ranges, operators, SHAs, prereleases or build metadata. */
const PLAIN_VERSION = /^\d+(\.\d+){0,2}$/;

/**
 * Classifies a Dependabot PR by the version bump in its title.
 * Anything unparseable (e.g. grouped "Bump the npm group with 5 updates") is 'major'.
 * The body is deliberately not parsed: grouped PRs list several bumps there, and
 * picking one would let a group be auto-merged.
 */
export function classifyUpdate(title: string, body: string): UpdateType {
  void body;
  const m = FROM_TO.exec(title);
  if (!m?.[1] || !m[2]) return 'major';
  const rawFrom = m[1].replace(/^v/i, '');
  const rawTo = m[2].replace(/^v/i, '');
  if (!PLAIN_VERSION.test(rawFrom) || !PLAIN_VERSION.test(rawTo)) return 'major';
  const from = semver.coerce(rawFrom);
  const to = semver.coerce(rawTo);
  if (!from || !to || semver.eq(from, to)) return 'major';
  if (from.major !== to.major) return 'major';
  if (from.minor !== to.minor) return 'minor';
  return 'patch';
}
