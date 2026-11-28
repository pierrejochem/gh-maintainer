import type { PrSnapshot } from '@ghm/core';
import { decidePr } from '../policy/dependabot.js';
import type { ModuleContext } from './context.js';

const HOUR_MS = 3_600_000;
/** Last lines kept per failed job when collecting CI logs for the fixer. */
export const FIX_LOG_LINES = 300;

const prUrl = (ctx: ModuleContext, pr: number) => `https://github.com/${ctx.cfg.owner}/${ctx.repo}/pull/${pr}`;

function requestApproval(ctx: ModuleContext, pr: PrSnapshot, reason: 'major' | 'ai-fix'): void {
  ctx.emit('approval.requested', { pr: pr.number, title: pr.title, url: prUrl(ctx, pr.number), reason });
  ctx.counts.approvals++;
  ctx.counts.pending = true;
}

/** True when the last attempt is within the cooldown, or its timestamp is unreadable (conservative). */
function inCooldown(ctx: ModuleContext, last: string | null): boolean {
  if (last === null) return false;
  const t = Date.parse(last);
  if (Number.isNaN(t)) return true;
  return ctx.now().getTime() - t < ctx.cfg.fixer.cooldownHours * HOUR_MS;
}

async function fixPr(ctx: ModuleContext, pr: PrSnapshot): Promise<void> {
  if (inCooldown(ctx, await ctx.meta.lastFixAttempt(ctx.repo, pr.number))) {
    ctx.emit('pr.pending', { pr: pr.number, title: pr.title, reason: 'cooldown' });
    ctx.counts.pending = true;
    return;
  }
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
  });
  if (res.status === 'pushed') {
    ctx.emit('pr.fix_pushed', { pr: pr.number, sha: res.sha });
    ctx.counts.fixes++;
    // An AI-fixed PR always goes to a human; it is never merged here.
    requestApproval(ctx, { ...pr, title: details.title }, 'ai-fix');
  } else if (ctx.cfg.dryRun && res.status === 'no-change') {
    // Dry run: the fixer never pushes; report what it would have done. Not a failure, not a fix.
    ctx.emit('action.would_push_fix', { pr: pr.number, summary: res.summary });
  } else {
    ctx.emit('pr.fix_failed', { pr: pr.number, status: res.status, summary: res.summary });
    ctx.counts.failing = true;
  }
}

/** Spec §4.1 Dependabot module: merge, approve, wait, rebase or fix each open Dependabot PR. */
export async function runDependabot(ctx: ModuleContext): Promise<void> {
  const prs = await ctx.gh.listDependabotPrs(ctx.repo);
  for (const pr of prs) {
    const d = decidePr(pr, ctx.cfg.dependabot.autoMergeTypes);
    switch (d.kind) {
      case 'merge':
        await ctx.gh.mergePr(ctx.repo, pr.number, 'squash');
        // In dry run the action.would_merge event from withDryRun is the record.
        if (!ctx.cfg.dryRun) {
          ctx.emit('pr.merged', { pr: pr.number, title: pr.title });
          ctx.counts.merged++;
        }
        break;
      case 'approve':
        requestApproval(ctx, pr, d.reason);
        break;
      case 'pending':
        ctx.emit('pr.pending', { pr: pr.number, title: pr.title, reason: 'checks' });
        ctx.counts.pending = true;
        break;
      case 'rebase':
        await ctx.gh.comment(ctx.repo, pr.number, '@dependabot rebase');
        if (!ctx.cfg.dryRun) ctx.emit('pr.rebase_requested', { pr: pr.number });
        break;
      case 'fix':
        await fixPr(ctx, pr);
        break;
    }
  }
}
