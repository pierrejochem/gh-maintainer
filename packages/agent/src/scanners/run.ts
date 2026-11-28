import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findingId, type Finding, type FindingSource } from '@ghm/core';
import { defaultExec, type ExecFn } from '../exec.js';
import { parseGitleaks, parseOsv, parseTrivy } from './parse.js';

/** Per-scanner timeout: 10 minutes. */
export const SCANNER_TIMEOUT_MS = 10 * 60 * 1000;

interface Scanner {
  source: FindingSource;
  cmd: string;
  args: string[];
  /**
   * Write the JSON report to a temp file passed after this flag, instead of
   * stdout. gitleaks cannot open /dev/stdout when stdout is a Node pipe (a
   * socket: ENXIO), so it gets a real file.
   */
  reportFlag?: string;
  parse: (repo: string, json: unknown) => Finding[];
  /** Extra exit codes meaning "ran, nothing to scan" (zero findings). */
  emptyCodes?: number[];
  /** Exit 1 means "ran, findings present" (only with non-empty parseable JSON). */
  exit1MeansFindings: boolean;
  /** Top-level shape check; a wrong shape is a scanner error, never zero findings. */
  validShape: (json: unknown) => boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const SCANNERS: Scanner[] = [
  {
    source: 'trivy',
    cmd: 'trivy',
    args: ['fs', '--scanners', 'vuln,misconfig', '-f', 'json', '.'],
    parse: parseTrivy,
    // trivy exits 0 even with findings: any other exit code is a failure (e.g. DB download).
    exit1MeansFindings: false,
    validShape: (j) => isObject(j) && 'SchemaVersion' in j,
  },
  {
    source: 'gitleaks',
    cmd: 'gitleaks',
    args: ['detect', '--no-git', '-f', 'json'],
    reportFlag: '-r',
    parse: parseGitleaks,
    exit1MeansFindings: true,
    validShape: (j) => Array.isArray(j),
  },
  {
    source: 'osv',
    cmd: 'osv-scanner',
    args: ['-r', '--format', 'json', '.'],
    parse: parseOsv,
    emptyCodes: [128],
    exit1MeansFindings: true,
    validShape: (j) => isObject(j) && (Array.isArray(j['results']) || Object.keys(j).length === 0),
  },
];

/** Runs one scanner; returns its findings, or a reason string on failure. */
async function runOne(s: Scanner, repoDir: string, repo: string, exec: ExecFn, reportDir?: string): Promise<Finding[] | string> {
  let res: { code: number; stdout: string };
  const reportPath = reportDir ? join(reportDir, 'report.json') : undefined;
  try {
    const args = reportPath && s.reportFlag ? [...s.args, s.reportFlag, reportPath] : s.args;
    res = await exec(s.cmd, args, { cwd: repoDir, timeoutMs: SCANNER_TIMEOUT_MS });
    if (reportPath) {
      const report = await readFile(reportPath, 'utf8').catch(() => '');
      res = { code: res.code, stdout: report };
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return `timed out after ${SCANNER_TIMEOUT_MS / 60_000} minutes`;
    // Error messages from spawn (e.g. ENOENT) carry no scanner output.
    return err instanceof Error ? err.message : 'failed to start';
  }
  // osv-scanner exits 128 when it finds no package sources: ran, nothing to report.
  if (s.emptyCodes?.includes(res.code)) return [];
  const findingsExit = res.code === 1 && s.exit1MeansFindings;
  if (res.code !== 0 && !findingsExit) return `exited with code ${res.code}`;
  if (res.stdout.trim() === '') {
    // Empty output is "no findings" only for a clean exit; exit 1 promises findings.
    return res.code === 0 ? [] : `exited with code ${res.code} without output`;
  }
  let json: unknown;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // Never include stdout: it may contain secrets.
    return 'produced unparseable output';
  }
  if (!s.validShape(json)) return 'produced output of an unexpected shape';
  return s.parse(repo, json);
}

/**
 * Runs trivy, gitleaks and osv-scanner concurrently in `repoDir`; results keep
 * that order. A scanner that fails adds one low `scanner-error` finding for its
 * source; the other scanners still report. Failure = timeout, spawn error,
 * unparseable JSON or a wrong top-level shape (trivy: object with
 * SchemaVersion; gitleaks: array; osv: object with a results array, or {}),
 * any non-zero trivy exit, gitleaks/osv exit >= 2 (osv 128 = ran, nothing to
 * scan), or exit 1 without output. Empty stdout means no findings only on exit 0.
 */
export async function runScanners(repoDir: string, repo: string, exec: ExecFn = defaultExec): Promise<Finding[]> {
  // Report dirs live outside repoDir (the other scanners never see them) and are
  // created up front, so all three scanners still start together.
  const reportDirs = await Promise.all(
    SCANNERS.map((s) => (s.reportFlag ? mkdtemp(join(tmpdir(), `ghm-${s.cmd}-`)) : Promise.resolve(undefined))),
  );
  // allSettled: even an unexpected rejection only affects its own scanner.
  const settled = await Promise.allSettled(SCANNERS.map((s, i) => runOne(s, repoDir, repo, exec, reportDirs[i])));
  await Promise.all(reportDirs.map((d) => (d ? rm(d, { recursive: true, force: true }) : undefined)));
  const out: Finding[] = [];
  SCANNERS.forEach((s, i) => {
    const res = settled[i];
    const r = res?.status === 'fulfilled' ? res.value : 'failed unexpectedly';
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
  });
  return out;
}
