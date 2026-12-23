import type { HousekeepingItem, HousekeepingRepoData, UnavailableReason } from '@ghm/core';
import { RateLimitedError } from '@ghm/github';
import type { ModuleContext } from './context.js';

const DAY_MS = 86_400_000;
const TITLE_MAX = 200;

/** Maps a read error to a section reason; a rate limit is never a section problem. */
function reasonOf(e: unknown): UnavailableReason {
  if (e instanceof RateLimitedError) throw e;
  const status = (e as { status?: number } | null)?.status;
  return status === 403 ? 'forbidden' : status === 404 ? 'not-found' : 'error';
}

type Unavailable = { status: 'unavailable'; reason: UnavailableReason };

async function section<T>(read: () => Promise<T>): Promise<({ status: 'ok' } & T) | Unavailable> {
  try {
    return { status: 'ok', ...(await read()) };
  } catch (e) {
    return { status: 'unavailable', reason: reasonOf(e) };
  }
}

/**
 * Read-only housekeeping: old workflow runs, stale PRs and issues, and a
 * default-branch protection audit. Emits one `housekeeping.repo` event with
 * four independent sections (at most 6 GitHub calls). A failing section is
 * `unavailable`; a `RateLimitedError` rejects and emits nothing.
 */
export async function runHousekeeping(ctx: ModuleContext): Promise<void> {
  const hk = ctx.cfg.housekeeping;
  if (!hk.enabled || ctx.empty) return;
  const { repo, gh } = ctx;
  const cutoff = (days: number) => new Date(ctx.now().getTime() - days * DAY_MS).toISOString();
  // Scrub first so a secret straddling the cut is still removed.
  const clean = (items: HousekeepingItem[]): HousekeepingItem[] =>
    items.map((i) => ({ ...i, title: ctx.scrub(i.title).slice(0, TITLE_MAX) }));

  const runs = await section(async () => {
    const r = await gh.housekeepingRuns(repo, cutoff(hk.workflowRunDays));
    return r.oldestAt === undefined ? { oldCount: r.count } : { oldCount: r.count, oldestAt: r.oldestAt };
  });
  const staleCutoff = cutoff(hk.staleDays);
  const prs = await section(async () => {
    const r = await gh.housekeepingPrs(repo, staleCutoff, hk.maxItems);
    return { stale: clean(r.items), total: r.total, more: r.more };
  });
  const issues = await section(async () => {
    const r = await gh.housekeepingIssues(repo, staleCutoff, hk.maxItems);
    return { stale: clean(r.items), total: r.total, more: r.more };
  });
  const branch = ctx.defaultBranch;
  const protection: HousekeepingRepoData['protection'] =
    branch === ''
      ? { status: 'unavailable', reason: 'not-found' }
      : await section(async () => ({ branch, ...(await gh.protectionAudit(repo, branch)) }));

  const data: HousekeepingRepoData = { runs, prs, issues, protection };
  ctx.emit('housekeeping.repo', data);
}
