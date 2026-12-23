import type { Config } from '../config.js';
import semver from 'semver';

/** Config's auto-mergeable types plus 'major' (which is never auto-merged). */
export type UpdateType = Config['dependabot']['autoMergeTypes'][number] | 'major';

const FROM_TO = /from v?(\S+) to v?(\S+)/i;
/** Plain numeric versions only: no ranges, operators, SHAs or prereleases. */
const PLAIN_VERSION = /^\d+(\.\d+){0,2}$/;
/** SemVer build metadata (`+spec-1.1.0`), stripped only when identical on both sides. */
const BUILD_METADATA = /\+([0-9A-Za-z.-]+)$/;
/** A git-commit bump: `Bump <dep> from `<sha>` to `<sha>``, optionally `in <dir>`. */
const COMMIT_BUMP = /\bbump (\S+) from `?([0-9a-f]{7,40})`? to `?([0-9a-f]{7,40})`?(?: in \S+)?$/i;

/** `Bump <dep> from …` (any prefix such as `chore(deps): `); grouped titles have no `from`. */
const BUMP_DEPENDENCY = /\bbump (\S+) from /i;

/** The dependency named by a `Bump <dep> from …` title, or null (e.g. grouped updates). */
export function bumpDependency(title: string): string | null {
  return BUMP_DEPENDENCY.exec(title.trim())?.[1] ?? null;
}

/** The dependency name of a git-commit bump title, or null when the title is not one. */
export function commitBumpDependency(title: string): string | null {
  const m = COMMIT_BUMP.exec(title.trim());
  return m?.[1] ?? null;
}

/**
 * Classifies a Dependabot PR by the version bump in its title.
 * Anything unparseable (e.g. grouped "Bump the npm group with 5 updates") is 'major',
 * and so are downgrades, 0.x minor bumps and any 0.0.x change.
 * The body is deliberately not parsed: grouped PRs list several bumps there, and
 * picking one would let a group be auto-merged.
 */
export function classifyUpdate(title: string, body: string): UpdateType {
  void body;
  const m = FROM_TO.exec(title);
  if (!m?.[1] || !m[2]) return 'major';
  let rawFrom = m[1].replace(/^v/i, '');
  let rawTo = m[2].replace(/^v/i, '');
  // Build metadata carries no precedence, but a change in it (e.g. the TOML
  // spec version in `+spec-1.1.0`) may matter, so only identical metadata is stripped.
  if (BUILD_METADATA.exec(rawFrom)?.[1] !== BUILD_METADATA.exec(rawTo)?.[1]) return 'major';
  rawFrom = rawFrom.replace(BUILD_METADATA, '');
  rawTo = rawTo.replace(BUILD_METADATA, '');
  if (!PLAIN_VERSION.test(rawFrom) || !PLAIN_VERSION.test(rawTo)) return 'major';
  const from = semver.coerce(rawFrom);
  const to = semver.coerce(rawTo);
  if (!from || !to || semver.eq(from, to)) return 'major';
  // A downgrade is never routine.
  if (semver.lt(to, from)) return 'major';
  if (from.major !== to.major) return 'major';
  // Below 1.0.0 there is no stability promise (SemVer §4); npm/Cargo caret ranges
  // treat a 0.x minor and any 0.0.x change as breaking.
  if (from.major === 0 && (from.minor !== to.minor || from.minor === 0)) return 'major';
  if (from.minor !== to.minor) return 'minor';
  return 'patch';
}
