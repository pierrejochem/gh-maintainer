import type { ApprovalReason, PrSnapshot } from '@ghm/core';
import { RateLimitedError } from '@ghm/github';
import { decidePr, resolvePolicy } from '../policy/dependabot.js';
import type { ModuleContext } from './context.js';

const HOUR_MS = 3_600_000;
/** Last lines kept per failed job when collecting CI logs for the fixer. */
export const FIX_LOG_LINES = 300;
/** No new fixes start once the run is older than this. */
export const RUN_FIX_CUTOFF_MS = 45 * 60_000;

const prUrl = (ctx: ModuleContext, pr: number) => `https://github.com/${ctx.cfg.owner}/${ctx.repo}/pull/${pr}`;

const statusOf = (e: unknown) =>
  typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : undefined;

function requestApproval(ctx: ModuleContext, pr: PrSnapshot, reason: ApprovalReason): void {
  ctx.emit('approval.requested', { pr: pr.number, title: pr.title, url: prUrl(ctx, pr.number), reason });
  ctx.counts.approvals++;
  ctx.counts.pending = true;
}

function pending(ctx: ModuleContext, pr: PrSnapshot, reason: string, extra: object = {}): void {
  ctx.emit('pr.pending', { pr: pr.number, title: pr.title, reason, ...extra });
  ctx.counts.pending = true;
}

/** True when the last attempt is within the cooldown, or its timestamp is unreadable (conservative). */
function inCooldown(ctx: ModuleContext, last: string | null): boolean {
  if (last === null) return false;
  const t = Date.parse(last);
  if (Number.isNaN(t)) return true;
  return ctx.now().getTime() - t < ctx.cfg.fixer.cooldownHours * HOUR_MS;
}

/** fixer.enabled, and the fixer.repos allow-list when set. */
function fixerAllowed(ctx: ModuleContext): boolean {
  const { enabled, repos } = ctx.cfg.fixer;
  return enabled && (repos === undefined || repos.includes(ctx.repo));
}

async function fixPr(ctx: ModuleContext, pr: PrSnapshot): Promise<void> {
  if (!fixerAllowed(ctx)) return pending(ctx, pr, 'fixer disabled');
  if (ctx.now().getTime() - ctx.runStart.getTime() > RUN_FIX_CUTOFF_MS) return pending(ctx, pr, 'time budget');
  if (inCooldown(ctx, await ctx.meta.lastFixAttempt(ctx.repo, pr.number))) return pending(ctx, pr, 'cooldown');
  const details = await ctx.gh.getPr(ctx.repo, pr.number);
  const logs = await ctx.gh.failedJobLogs(ctx.repo, pr.number, FIX_LOG_LINES);
  const res = await ctx.fix({
    repo: ctx.repo,
    owner: ctx.cfg.owner,
    pr: pr.number,
    headRef: details.headRef,
    title: details.title,
    logs,
    workDir: ctx.fixWorkDir,
    token: ctx.token,
    timeoutMs: ctx.cfg.fixer.timeoutMinutes * 60_000,
    maxTurns: ctx.cfg.fixer.maxTurns,
    dryRun: ctx.cfg.dryRun,
    ...(ctx.claudeOAuthToken ? { claudeOAuthToken: ctx.claudeOAuthToken } : {}),
    ...(ctx.extraSecrets.length > 0 ? { extraSecrets: ctx.extraSecrets } : {}),
  });
  if (res.status === 'pushed') {
    ctx.emit('pr.fix_pushed', { pr: pr.number, sha: res.sha });
    ctx.counts.fixes++;
    // An AI-fixed PR always goes to a human; it is never merged here.
    requestApproval(ctx, { ...pr, title: details.title }, 'ai-fix');
  } else if (ctx.cfg.dryRun && res.status === 'no-change') {
    // Dry run: the fixer never pushes; report what it would have done. Not a failure, not a fix.
    ctx.emit('action.would_push_fix', { pr: pr.number, summary: ctx.scrub(res.summary) });
  } else {
    ctx.emit('pr.fix_failed', { pr: pr.number, status: res.status, summary: ctx.scrub(res.summary) });
    ctx.counts.failing = true;
  }
}

async function mergePr(ctx: ModuleContext, pr: PrSnapshot): Promise<void> {
  try {
    // Pinned to the head the checks were read for: a push since then makes GitHub answer 409.
    await ctx.gh.mergePr(ctx.repo, pr.number, ctx.cfg.dependabot.mergeMethod, pr.headSha);
  } catch (e) {
    if (statusOf(e) === 409) return pending(ctx, pr, 'head moved');
    throw e;
  }
  // In dry run the action.would_merge event from withDryRun is the record.
  if (!ctx.cfg.dryRun) {
    ctx.emit('pr.merged', { pr: pr.number, title: pr.title });
    ctx.counts.merged++;
  }
}

async function handlePr(ctx: ModuleContext, pr: PrSnapshot): Promise<void> {
  const d = decidePr(pr, resolvePolicy(ctx.cfg.dependabot, ctx.repo, pr.title), ctx.now());
  switch (d.kind) {
    case 'merge':
      return mergePr(ctx, pr);
    case 'approve':
      return requestApproval(ctx, pr, d.reason);
    case 'pending':
      return pending(ctx, pr, d.reason);
    case 'conflict': // replaced by the ladder in handleConflict (Task 8)
      await ctx.gh.comment(ctx.repo, pr.number, '@dependabot rebase');
      if (!ctx.cfg.dryRun) ctx.emit('pr.rebase_requested', { pr: pr.number });
      return;
    case 'fix':
      return fixPr(ctx, pr);
  }
}

/**
 * Spec §4.1 Dependabot module: merge, approve, wait, rebase or fix each open
 * Dependabot PR. A failure on one PR (other than a rate limit) emits
 * `pr.pending {reason:'error'}` and moves on, so one stuck PR never blocks the
 * rest of the repo.
 */
export async function runDependabot(ctx: ModuleContext): Promise<void> {
  const prs = await ctx.gh.listDependabotPrs(ctx.repo);
  for (const pr of prs) {
    try {
      await handlePr(ctx, pr);
    } catch (e) {
      if (e instanceof RateLimitedError) throw e;
      pending(ctx, pr, 'error', { message: ctx.scrub(e instanceof Error ? e.message : String(e)) });
    }
  }
}
