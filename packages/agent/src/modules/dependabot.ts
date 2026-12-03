import type { ApprovalReason, ConflictKind, ConflictState, PrConflictData, PrSnapshot } from '@ghm/core';
import { RateLimitedError } from '@ghm/github';
import { decideConflict } from '../policy/conflicts.js';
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

/** Why the fixer cannot run on `pr` now (a pr.pending reason), or null when it can. */
async function fixBlocker(ctx: ModuleContext, pr: PrSnapshot): Promise<string | null> {
  if (!fixerAllowed(ctx)) return 'fixer disabled';
  if (ctx.now().getTime() - ctx.runStart.getTime() > RUN_FIX_CUTOFF_MS) return 'time budget';
  if (inCooldown(ctx, await ctx.meta.lastFixAttempt(ctx.repo, pr.number))) return 'cooldown';
  return null;
}

/**
 * Runs the fixer on a PR: 'checks' fixes failing CI, 'conflict' merges the base
 * in and resolves the conflicts. Gated by fixer.enabled/repos, the run's time
 * budget and the per-PR cooldown. A pushed fix always goes to a human.
 */
async function fixPr(ctx: ModuleContext, pr: PrSnapshot, mode: 'checks' | 'conflict' = 'checks', gateChecked = false): Promise<void> {
  if (!gateChecked) {
    const blocked = await fixBlocker(ctx, pr);
    if (blocked !== null) return pending(ctx, pr, blocked);
  }
  const details = await ctx.gh.getPr(ctx.repo, pr.number);
  const conflict = mode === 'conflict';
  const logs = conflict ? '' : await ctx.gh.failedJobLogs(ctx.repo, pr.number, FIX_LOG_LINES);
  const kind = conflict ? { kind: 'conflict' } : {};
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
    ...(conflict ? { mode: 'conflict' as const, baseRef: pr.baseRef } : {}),
    ...(ctx.claudeOAuthToken ? { claudeOAuthToken: ctx.claudeOAuthToken } : {}),
    ...(ctx.extraSecrets.length > 0 ? { extraSecrets: ctx.extraSecrets } : {}),
  });
  if (res.status === 'pushed') {
    ctx.emit('pr.fix_pushed', { pr: pr.number, sha: res.sha, ...kind });
    ctx.counts.fixes++;
    // An AI-fixed PR always goes to a human; it is never merged here.
    requestApproval(ctx, { ...pr, title: details.title }, conflict ? 'conflict-fix' : 'ai-fix');
  } else if (ctx.cfg.dryRun && res.status === 'no-change') {
    // Dry run: the fixer never pushes; report what it would have done. Not a failure, not a fix.
    ctx.emit('action.would_push_fix', { pr: pr.number, summary: ctx.scrub(res.summary), ...kind });
  } else {
    ctx.emit('pr.fix_failed', { pr: pr.number, status: res.status, summary: ctx.scrub(res.summary), ...kind });
    ctx.counts.failing = true;
  }
}

/** Conflicting files for `pr.conflict`: none for `behind`, reused while head and base are unchanged, else a test merge. */
async function conflictFilesFor(
  ctx: ModuleContext,
  pr: PrSnapshot,
  state: ConflictKind,
  stuck: ConflictState | null,
): Promise<Pick<PrConflictData, 'files' | 'filesTruncated' | 'filesError'>> {
  if (state === 'behind') return { files: [] };
  if (stuck?.files && stuck.headSha === pr.headSha && stuck.baseSha === pr.baseSha) {
    return { files: stuck.files, ...(stuck.filesTruncated ? { filesTruncated: true } : {}) };
  }
  try {
    const { headRef } = await ctx.gh.getPr(ctx.repo, pr.number);
    const { files, truncated } = await ctx.conflictFiles(ctx.repo, headRef, pr.baseRef);
    return { files, ...(truncated ? { filesTruncated: true } : {}) };
  } catch (e) {
    if (e instanceof RateLimitedError) throw e;
    return { files: null, filesError: ctx.scrub(e instanceof Error ? e.message : String(e)) };
  }
}

/**
 * Spec §4 conflict ladder for a `dirty`/`behind` PR: report it (`pr.conflict`),
 * then take at most one step: `@dependabot rebase`, `@dependabot recreate` or
 * the AI conflict fix. No server state → no step (conservative).
 */
async function handleConflict(ctx: ModuleContext, pr: PrSnapshot, state: ConflictKind, states: ConflictStates): Promise<void> {
  if (states === 'unavailable') return pending(ctx, pr, 'conflict state unavailable');
  const stuck = states.get(pr.number) ?? null;
  ctx.counts.pending = true;
  const files = await conflictFilesFor(ctx, pr, state, stuck);
  const d = decideConflict({ foreignCommits: pr.foreignCommits, stuck }, ctx.cfg.dependabot.conflicts, ctx.now());
  // A due fix that the fixer gate stops is reported on pr.conflict, so the widget can say why.
  const blocked = d.kind === 'fix' ? await fixBlocker(ctx, pr) : null;
  const data: PrConflictData = {
    pr: pr.number,
    title: pr.title,
    url: prUrl(ctx, pr.number),
    state,
    ...files,
    step: stuck?.step ?? 0,
    stuckSince: stuck?.stuckSince ?? ctx.now().toISOString(),
    nextStep: d.kind === 'wait' ? d.nextStep : null,
    nextStepAt: d.kind === 'wait' ? d.nextStepAt : null,
    ...(blocked !== null ? { blocked } : {}),
    headSha: pr.headSha,
    baseSha: pr.baseSha,
  };
  // Before any step event: the server needs the row to record the step on.
  ctx.emit('pr.conflict', data);
  switch (d.kind) {
    case 'rebase':
    case 'recreate':
      await ctx.gh.comment(ctx.repo, pr.number, `@dependabot ${d.kind}`);
      // In dry run the action.would_comment event is the record and the step does not advance.
      if (!ctx.cfg.dryRun) ctx.emit('pr.rebase_requested', { pr: pr.number, command: d.kind });
      return;
    case 'fix':
      return blocked !== null ? pending(ctx, pr, blocked) : fixPr(ctx, pr, 'conflict', true);
    case 'wait':
      return;
  }
}

/** A PR the server still lists as stuck is mergeable again: tell it (and the widget). */
function reportResolved(ctx: ModuleContext, pr: PrSnapshot, states: ConflictStates): void {
  if (states !== 'unavailable' && states.has(pr.number)) ctx.emit('pr.conflict_resolved', { pr: pr.number, title: pr.title });
}

/** Ladder state of the repo's stuck PRs, read once per repo (see ServerMeta.conflictStates). */
type ConflictStates = Map<number, ConflictState> | 'unavailable';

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

async function handlePr(ctx: ModuleContext, pr: PrSnapshot, states: ConflictStates): Promise<void> {
  const d = decidePr(pr, resolvePolicy(ctx.cfg.dependabot, ctx.repo, pr.title), ctx.now());
  // mergeable null: GitHub is still computing, so "no longer stuck" is not known yet.
  if (d.kind !== 'conflict' && pr.mergeable !== null) reportResolved(ctx, pr, states);
  switch (d.kind) {
    case 'merge':
      return mergePr(ctx, pr);
    case 'approve':
      return requestApproval(ctx, pr, d.reason);
    case 'pending':
      return pending(ctx, pr, d.reason);
    case 'conflict':
      return handleConflict(ctx, pr, d.state, states);
    case 'fix':
      return fixPr(ctx, pr);
  }
}

/**
 * Spec §4.1 Dependabot module: merge, approve, wait, fix or run the conflict ladder for each open
 * Dependabot PR. A failure on one PR (other than a rate limit) emits
 * `pr.pending {reason:'error'}` and moves on, so one stuck PR never blocks the
 * rest of the repo.
 */
export async function runDependabot(ctx: ModuleContext): Promise<void> {
  const prs = await ctx.gh.listDependabotPrs(ctx.repo);
  // The server drops stuck-PR rows of PRs not in this list (closed or merged elsewhere).
  ctx.emit('repo.dependabot_prs', { prs: prs.map((p) => p.number) });
  if (prs.length === 0) return;
  const states = await ctx.meta.conflictStates(ctx.repo);
  for (const pr of prs) {
    try {
      await handlePr(ctx, pr, states);
    } catch (e) {
      if (e instanceof RateLimitedError) throw e;
      pending(ctx, pr, 'error', { message: ctx.scrub(e instanceof Error ? e.message : String(e)) });
    }
  }
}
