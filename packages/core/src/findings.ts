import { createHash } from 'node:crypto';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type FindingSource =
  | 'dependabot-alert'
  | 'code-scanning'
  | 'secret-scanning'
  | 'hygiene'
  | 'workflow'
  | 'trivy'
  | 'gitleaks'
  | 'osv';

export interface Finding {
  id: string;
  repo: string;
  source: FindingSource;
  rule: string;
  severity: Severity;
  title: string;
  location?: string;
  url?: string;
}

/**
 * Stable finding ID: sha1 hex of repo, source, rule and location.
 * Fields are joined with a NUL separator so that different field splits
 * (e.g. rule "ab" + location "c" vs rule "a" + location "bc") never collide.
 */
export function findingId(repo: string, source: FindingSource, rule: string, location = ''): string {
  return createHash('sha1').update([repo, source, rule, location].join('\0')).digest('hex');
}

/**
 * Compares the known findings with a fresh scan.
 * `added`: current findings not yet known.
 * `resolved`: known findings that are absent from `current`, restricted to the
 * sources that were actually scanned this time (`sources`), so a source that
 * did not run never resolves its findings.
 */
export function diffFindings(
  known: Finding[],
  current: Finding[],
  sources: FindingSource[],
): { added: Finding[]; resolved: Finding[] } {
  const knownIds = new Set(known.map((x) => x.id));
  const currentIds = new Set(current.map((x) => x.id));
  const covered = new Set(sources);
  return {
    added: current.filter((x) => !knownIds.has(x.id)),
    resolved: known.filter((x) => covered.has(x.source) && !currentIds.has(x.id)),
  };
}
