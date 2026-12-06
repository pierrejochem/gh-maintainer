import type { ApprovalReason, ConflictKind, ConflictState, PrConflictData, PrSnapshot } from '@ghm/core';
import { RateLimitedError } from '@ghm/github';
import { decideConflict } from '../policy/conflicts.js';
import { decidePr, resolvePolicy } from '../policy/dependabot.js';
import type { ModuleContext } from './context.js';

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
    const { files, truncated } = await ctx.conflictFiles(ctx.repo, pr.headRef, pr.baseRef);
    return { files, ...(truncated ? { filesTruncated: true } : {}) };
  } catch (e) {
    if (e instanceof RateLimitedError) throw e;
    return { files: null, filesError: ctx.scrub(e instanceof Error ? e.message : String(e)) };
  }
}

/**
 * Spec §4 conflict ladder for a `dirty`/`behind` PR: report it (`pr.conflict`),
 * then take at most one step: `@dependabot rebase`, `@dependabot recreate` or
 * the hand-over to a person. No server state → no step (conservative).
 */
async function handleConflict(ctx: ModuleContext, pr: PrSnapshot, state: ConflictKind, states: ConflictStates): Promise<void> {
  if (states === 'unavailable') return pending(ctx, pr, 'conflict state unavailable');
  const stuck = states.get(pr.number) ?? null;
  ctx.counts.pending = true;
  const files = await conflictFilesFor(ctx, pr, state, stuck);
  const d = decideConflict({ foreignCommits: pr.foreignCommits, stuck }, ctx.cfg.dependabot.conflicts, ctx.now());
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
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    headRef: pr.headRef,
    baseRef: pr.baseRef,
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
    case 'manual':
      // In dry run the step does not advance, as for rebase/recreate.
      if (!ctx.cfg.dryRun) ctx.emit('pr.manual_required', { pr: pr.number });
      return;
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
  }
}

/**
 * Spec §4.1 Dependabot module: merge, approve, wait or run the conflict ladder for each open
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
