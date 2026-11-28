import { rm } from 'node:fs/promises';
import { findingId, type Finding, type FindingSource, type HygieneInput } from '@ghm/core';
import { auditHygiene } from '../policy/hygiene.js';
import { auditWorkflow } from '../policy/workflows.js';
import type { ModuleContext } from './context.js';

const HOUR_MS = 3_600_000;
/** No new local scans start once the run is older than this. */
export const RUN_SCAN_CUTOFF_MS = 60 * 60_000;

/** No default branch: only the file-based hygiene rules can apply, and none of those files can exist. */
const NO_BRANCH_HYGIENE: HygieneInput = {
  hasBranchProtection: false,
  hasDependabotConfig: false,
  secretScanningEnabled: null,
  hasSecurityMd: false,
  isEmpty: true,
};

const SCANNER_SOURCES = ['trivy', 'gitleaks', 'osv'] as const satisfies readonly FindingSource[];

const ALERT_SOURCES = [
  ['dependabot', 'dependabot-alert'],
  ['codeScanning', 'code-scanning'],
  ['secretScanning', 'secret-scanning'],
] as const;

async function localScanDue(ctx: ModuleContext): Promise<boolean> {
  if (ctx.empty || ctx.defaultBranch === '') return false;
  if (ctx.now().getTime() - ctx.runStart.getTime() > RUN_SCAN_CUTOFF_MS) return false;
  const last = await ctx.meta.lastLocalScan(ctx.repo);
  if (last === null) return true;
  const t = Date.parse(last);
  return Number.isNaN(t) || ctx.now().getTime() - t >= ctx.cfg.security.localScanIntervalHours * HOUR_MS;
}

/**
 * Spec §4.1 Security module: GitHub alerts, hygiene, workflow audit and (when
 * due) local scanners. Emits one `repo.findings` with the sources actually
 * checked, so a source that did not run never resolves its findings.
 */
export async function runSecurity(ctx: ModuleContext): Promise<void> {
  const sources: FindingSource[] = ['workflow', 'hygiene'];
  const findings: Finding[] = [];
  const { repo } = ctx;

  const alerts = await ctx.gh.listAlerts(repo);
  for (const [key, source] of ALERT_SOURCES) if (!alerts.disabled[key]) sources.push(source);
  findings.push(...alerts.findings);
  if (alerts.disabled.dependabot) {
    const rule = 'dependabot-alerts-disabled';
    findings.push({
      id: findingId(repo, 'hygiene', rule, rule),
      repo,
      source: 'hygiene',
      rule,
      severity: 'medium',
      title: 'Dependabot alerts are disabled',
      location: rule,
    });
  }

  // Without a default branch there is no branch protection to check.
  const hygiene = ctx.defaultBranch === '' ? NO_BRANCH_HYGIENE : await ctx.gh.hygiene(repo, ctx.defaultBranch);
  findings.push(...auditHygiene(repo, hygiene));

  for (const wf of await ctx.gh.listWorkflowFiles(repo)) findings.push(...auditWorkflow(repo, wf.path, wf.content));

  if (await localScanDue(ctx)) {
    let dir: string | undefined;
    try {
      dir = await ctx.clone(repo, ctx.defaultBranch);
    } catch {
      // No checkout: report the other findings, claim no scanner source, retry next run.
    }
    if (dir !== undefined) {
      let scanned: Finding[];
      try {
        scanned = await ctx.scan(dir, repo);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      findings.push(...scanned);
      // A failed scanner reports `scanner-error`; leave its source out so its findings are not resolved.
      const failed = new Set(scanned.filter((f) => f.rule === 'scanner-error').map((f) => f.source));
      for (const s of SCANNER_SOURCES) if (!failed.has(s)) sources.push(s);
    }
  }

  ctx.emit('repo.findings', { sources, findings });
}
