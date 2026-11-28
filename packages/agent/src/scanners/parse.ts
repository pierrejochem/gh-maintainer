import { findingId, type Finding, type FindingSource, type Severity } from '@ghm/core';

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Objects of `v` if it is an array; `null`, missing or non-array values yield []. */
function objs(v: unknown): Obj[] {
  return Array.isArray(v) ? v.filter(isObj) : [];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function line(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** CRITICAL/HIGH/MEDIUM(MODERATE)/LOW map directly; anything else (UNKNOWN, missing) -> `fallback`. */
function mapSeverity(v: unknown, fallback: Severity): Severity {
  switch (typeof v === 'string' ? v.toUpperCase() : '') {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MEDIUM':
    case 'MODERATE':
      return 'medium';
    case 'LOW':
      return 'low';
    default:
      return fallback;
  }
}

/** Collects findings, dropping duplicates by ID (e.g. the same vuln in two lockfiles). */
function collector(repo: string, source: FindingSource) {
  const out: Finding[] = [];
  const seen = new Set<string>();
  const add = (rule: string, severity: Severity, title: string, location: string) => {
    const id = findingId(repo, source, rule, location);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, repo, source, rule, severity, title, location });
  };
  return { out, add };
}

/** `trivy fs -f json`: Results[].Vulnerabilities[] and Results[].Misconfigurations[]. Never throws. */
export function parseTrivy(repo: string, json: unknown): Finding[] {
  const { out, add } = collector(repo, 'trivy');
  if (!isObj(json)) return out;
  for (const result of objs(json['Results'])) {
    const target = str(result['Target']) ?? '';
    for (const v of objs(result['Vulnerabilities'])) {
      const rule = str(v['VulnerabilityID']);
      if (!rule) continue;
      const pkg = str(v['PkgName']) ?? 'unknown';
      const location = `${pkg}@${str(v['InstalledVersion']) ?? ''}`;
      const summary = str(v['Title']);
      add(rule, mapSeverity(v['Severity'], 'low'), `${rule} in ${location}${summary ? `: ${summary}` : ''}`, location);
    }
    for (const m of objs(result['Misconfigurations'])) {
      const rule = str(m['ID']) ?? str(m['AVDID']);
      if (!rule) continue;
      const cause = isObj(m['CauseMetadata']) ? m['CauseMetadata'] : {};
      const start = line(cause['StartLine']);
      const location = start ? `${target}:${start}` : target;
      add(rule, mapSeverity(m['Severity'], 'low'), `${rule} in ${target}: ${str(m['Title']) ?? 'misconfiguration'}`, location);
    }
  }
  return out;
}

/**
 * `gitleaks detect -f json`: an array of leaks. Severity is always `high`.
 * Only RuleID, File and StartLine are read; Secret, Match, Line and Description
 * are never touched so the secret cannot leak into a finding.
 */
export function parseGitleaks(repo: string, json: unknown): Finding[] {
  const { out, add } = collector(repo, 'gitleaks');
  for (const leak of objs(json)) {
    const rule = str(leak['RuleID']);
    const file = str(leak['File']);
    if (!rule || !file) continue;
    const start = line(leak['StartLine']);
    const location = start ? `${file}:${start}` : file;
    add(rule, 'high', `Possible secret (${rule}) in ${location}`, location);
  }
  return out;
}

/** `osv-scanner --format json`: results[].packages[].vulnerabilities[]. Severity from database_specific.severity, else medium. */
export function parseOsv(repo: string, json: unknown): Finding[] {
  const { out, add } = collector(repo, 'osv');
  if (!isObj(json)) return out;
  for (const result of objs(json['results'])) {
    for (const p of objs(result['packages'])) {
      const pkg = isObj(p['package']) ? p['package'] : {};
      const location = `${str(pkg['name']) ?? 'unknown'}@${str(pkg['version']) ?? ''}`;
      for (const v of objs(p['vulnerabilities'])) {
        const rule = str(v['id']);
        if (!rule) continue;
        const db = isObj(v['database_specific']) ? v['database_specific'] : {};
        const summary = str(v['summary']);
        add(rule, mapSeverity(db['severity'], 'medium'), `${rule} in ${location}${summary ? `: ${summary}` : ''}`, location);
      }
    }
  }
  return out;
}
