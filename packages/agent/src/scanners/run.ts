import { findingId, type Finding, type FindingSource } from '@ghm/core';
import { defaultExec, type ExecFn } from '../exec.js';
import { parseGitleaks, parseOsv, parseTrivy } from './parse.js';

/** Per-scanner timeout: 10 minutes. */
export const SCANNER_TIMEOUT_MS = 10 * 60 * 1000;

interface Scanner {
  source: FindingSource;
  cmd: string;
  args: string[];
  parse: (repo: string, json: unknown) => Finding[];
}

const SCANNERS: Scanner[] = [
  { source: 'trivy', cmd: 'trivy', args: ['fs', '--scanners', 'vuln,misconfig', '-f', 'json', '.'], parse: parseTrivy },
  { source: 'gitleaks', cmd: 'gitleaks', args: ['detect', '--no-git', '-f', 'json', '-r', '/dev/stdout'], parse: parseGitleaks },
  { source: 'osv', cmd: 'osv-scanner', args: ['-r', '--format', 'json', '.'], parse: parseOsv },
];

/** Runs one scanner; returns its findings, or a reason string on failure. */
async function runOne(s: Scanner, repoDir: string, repo: string, exec: ExecFn): Promise<Finding[] | string> {
  let res: { code: number; stdout: string };
  try {
    res = await exec(s.cmd, s.args, { cwd: repoDir, timeoutMs: SCANNER_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return `timed out after ${SCANNER_TIMEOUT_MS / 60_000} minutes`;
    // Error messages from spawn (e.g. ENOENT) carry no scanner output.
    return err instanceof Error ? err.message : 'failed to start';
  }
  // Exit 0 and 1 both mean "ran" (1 = findings present for some scanners).
  if (res.code !== 0 && res.code !== 1) return `exited with code ${res.code}`;
  let json: unknown;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // Never include stdout: it may contain secrets.
    return 'produced unparseable output';
  }
  return s.parse(repo, json);
}

/**
 * Runs trivy, gitleaks and osv-scanner sequentially in `repoDir`. A scanner that
 * fails (exit >= 2, timeout, spawn error, bad JSON) adds one low `scanner-error`
 * finding for its source; the other scanners still report.
 */
export async function runScanners(repoDir: string, repo: string, exec: ExecFn = defaultExec): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const s of SCANNERS) {
    const r = await runOne(s, repoDir, repo, exec);
    if (typeof r === 'string') {
      out.push({
        id: findingId(repo, s.source, 'scanner-error'),
        repo,
        source: s.source,
        rule: 'scanner-error',
        severity: 'low',
        title: `${s.cmd} ${r}`,
      });
    } else {
      out.push(...r);
    }
  }
  return out;
}
