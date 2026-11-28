import type { Config } from '@ghm/core';
import { RateLimitedError, withDryRun, type GitHub, type RepoSummary } from '@ghm/github';
import type { Emitter, ServerMeta } from './emitter.js';
import type { runFix } from './fixer/fixer.js';
import { runBranches } from './modules/branches.js';
import { newCounts, type ModuleContext } from './modules/context.js';
import { runDependabot } from './modules/dependabot.js';
import { runSecurity } from './modules/security.js';
import type { runScanners } from './scanners/run.js';

/** Stop starting new repos below this many remaining GitHub requests. */
export const RATE_LIMIT_FLOOR = 100;
export const DEFAULT_FIX_WORK_DIR = '/work/fix';

export interface RunDeps {
  gh: GitHub;
  cfg: Config;
  emit: Emitter;
  meta: ServerMeta;
  fix: typeof runFix;
  scan: typeof runScanners;
  clone: (repo: string, ref: string) => Promise<string>;
  now: () => Date;
  /** GitHub token: handed to the fixer and scrubbed from every error message. */
  token: string;
  /** Claude Code OAuth token, passed to the fixer for claude's env only. */
  claudeOAuthToken?: string;
  /** Parent dir for fixer clones (default /work/fix). */
  fixWorkDir?: string;
}

export interface RunResult {
  merged: number;
  approvals: number;
  fixes: number;
  branchesDeleted: number;
  errors: number;
  rateLimited: boolean;
}

/** Removes the token (and any `x-access-token:<secret>@` credential) from a message. */
export function scrubToken(message: string, token: string): string {
  let out = message.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');
  if (token) out = out.split(token).join('***');
  return out;
}

/** Non-archived, non-fork repos, then `include` (when non-empty) and `exclude`. */
export function selectRepos(repos: RepoSummary[], cfg: Config): RepoSummary[] {
  const { include, exclude } = cfg.repos;
  return repos
    .filter((r) => !r.archived && !r.fork)
    .filter((r) => include.length === 0 || include.includes(r.name))
    .filter((r) => !exclude.includes(r.name));
}

const repoTotals = ({ counts: c }: ModuleContext) => ({
  merged: c.merged,
  approvals: c.approvals,
  fixes: c.fixes,
  branchesDeleted: c.branchesDeleted,
});

const remainingData = (gh: GitHub) => {
  const n = gh.rateRemaining();
  return { remaining: Number.isFinite(n) ? n : null };
};

/**
 * The agent run loop (spec §4.1, §8). Emits `run.started`, then for each repo
 * `repo.started`, the module events and `repo.done` (or `repo.error`), then
 * `run.finished` with totals. With `cfg.dryRun`, `gh` is wrapped with
 * `withDryRun`, so every write becomes an `action.would_*` event.
 * A rate limit (remaining < 100 before a repo, or a RateLimitedError anywhere)
 * emits `run.rate_limited` and stops the loop; a repo interrupted by it first
 * gets `repo.done {status:'pending', rateLimited:true}`. In dry run the
 * `action.would_*` events replace pr.merged, pr.rebase_requested and
 * branch.deleted, and those are not counted. Any other repo error emits
 * `repo.error` and the loop continues. Only a non-rate-limit `listRepos`
 * failure rejects (after `run.finished`).
 */
export async function runAll(deps: RunDeps): Promise<RunResult> {
  const { cfg, emit, token } = deps;
  const gh = cfg.dryRun ? withDryRun(deps.gh, (type, repo, data) => emit.emit(type, repo, data)) : deps.gh;
  const runStart = deps.now();
  const totals: RunResult = { merged: 0, approvals: 0, fixes: 0, branchesDeleted: 0, errors: 0, rateLimited: false };
  const finish = () => emit.emit('run.finished', undefined, { ...totals });

  emit.emit('run.started', undefined, { dryRun: cfg.dryRun });

  let repos: RepoSummary[];
  try {
    repos = selectRepos(await gh.listRepos(cfg.owner), cfg);
  } catch (e) {
    if (e instanceof RateLimitedError) {
      totals.rateLimited = true;
      emit.emit('run.rate_limited', undefined, remainingData(gh));
      finish();
      return totals;
    }
    totals.errors++;
    finish();
    throw e;
  }

  for (const r of repos) {
    if (gh.rateRemaining() < RATE_LIMIT_FLOOR) {
      totals.rateLimited = true;
      emit.emit('run.rate_limited', undefined, remainingData(gh));
      break;
    }
    const ctx: ModuleContext = {
      repo: r.name,
      defaultBranch: r.defaultBranch,
      empty: r.empty,
      gh,
      cfg,
      meta: deps.meta,
      fix: deps.fix,
      scan: deps.scan,
      clone: deps.clone,
      now: deps.now,
      runStart,
      token,
      ...(deps.claudeOAuthToken ? { claudeOAuthToken: deps.claudeOAuthToken } : {}),
      fixWorkDir: deps.fixWorkDir ?? DEFAULT_FIX_WORK_DIR,
      emit: (type, data) => emit.emit(type, r.name, data),
      counts: newCounts(),
    };
    ctx.emit('repo.started', {});
    try {
      await runDependabot(ctx);
      await runBranches(ctx);
      await runSecurity(ctx);
    } catch (e) {
      if (e instanceof RateLimitedError) {
        totals.rateLimited = true;
        // Close the interrupted repo; it is picked up again next run.
        ctx.emit('repo.done', { ...repoTotals(ctx), status: 'pending', rateLimited: true });
        emit.emit('run.rate_limited', undefined, remainingData(gh));
        break;
      }
      totals.errors++;
      const message = e instanceof Error ? e.message : String(e);
      ctx.emit('repo.error', { message: scrubToken(message, token) });
      continue;
    } finally {
      // Actions already taken count even when the repo failed later on.
      totals.merged += ctx.counts.merged;
      totals.approvals += ctx.counts.approvals;
      totals.fixes += ctx.counts.fixes;
      totals.branchesDeleted += ctx.counts.branchesDeleted;
    }
    const c = ctx.counts;
    ctx.emit('repo.done', { status: c.failing ? 'failing' : c.pending ? 'pending' : 'ok', ...repoTotals(ctx) });
  }

  finish();
  return totals;
}
