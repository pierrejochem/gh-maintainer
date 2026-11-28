import { shouldDelete } from '../policy/branches.js';
import type { ModuleContext } from './context.js';

/**
 * Spec §4.1 Branch module: deletes merged and stale branches. Skipped entirely
 * when the default branch is unknown ('') or the repo is empty: without it the
 * default branch cannot be protected from deletion.
 */
export async function runBranches(ctx: ModuleContext): Promise<void> {
  if (ctx.defaultBranch === '' || ctx.empty) return;
  const now = ctx.now();
  for (const b of await ctx.gh.listBranches(ctx.repo)) {
    const d = shouldDelete(b, ctx.defaultBranch, ctx.cfg.branches.keep, ctx.cfg.branches.staleDays, now);
    if (!d.delete) continue;
    await ctx.gh.deleteBranch(ctx.repo, b.name);
    // In dry run the action.would_delete_branch event from withDryRun is the record.
    if (ctx.cfg.dryRun) continue;
    ctx.emit('branch.deleted', { name: b.name, sha: b.sha, reason: d.reason });
    ctx.counts.branchesDeleted++;
  }
}
