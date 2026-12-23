import type { AgentEvent, MergeMethod, StoredEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import type { Db } from './db.js';
import { getApproval, openApprovals } from './db.js';
import { ingest } from './ingest.js';

export type ApprovalResult = { ok: true } | { ok: false; status: 404 | 409; reason: string };

/** Wraps any error thrown by a GitHub call, so the route can tell it from a server bug. */
export class GitHubCallError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'GitHubCallError';
  }
}

/**
 * Ids with an approve or reject in flight. Shared by approve and reject, so a
 * reject cannot slip in while a merge is running (and vice versa).
 */
const defaultInFlight = new Set<string>();

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new GitHubCallError(err);
  }
}

function emit(db: Db, publish: (e: StoredEvent) => void, repo: string, type: AgentEvent['type'], data: Record<string, unknown>): void {
  ingest(db, [{ runId: 'server', ts: new Date().toISOString(), type, repo, data }], publish);
}

function httpStatus(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
}

const fail = (status: 404 | 409, reason: string): ApprovalResult => ({ ok: false, status, reason });

/**
 * Looks the approval up, checks it is open and takes the per-id lock, then
 * runs `action`. The lock is always released.
 */
async function withOpenApproval(
  db: Db,
  id: string,
  inFlight: Set<string>,
  action: (a: { repo: string; pr: number; title: string }) => Promise<ApprovalResult>,
): Promise<ApprovalResult> {
  const approval = getApproval(db, id);
  if (!approval) return fail(404, 'approval not found');
  if (approval.status !== 'open') return fail(409, 'approval not open');
  if (inFlight.has(id)) return fail(409, 'approval in progress');
  inFlight.add(id);
  try {
    return await action(approval);
  } finally {
    inFlight.delete(id);
  }
}

/** mergeable_state values GitHub accepts a merge for. */
const MERGEABLE_STATES: ReadonlySet<string | null> = new Set(['clean', 'has_hooks']);

/**
 * Merges the PR of an open approval, with the configured dependabot.mergeMethod
 * (default squash; squash with one warning when the config is unreadable), when it is still open, green and
 * mergeable (mergeable_state clean/has_hooks; anything else is 409 'blocked by
 * branch protection', approval left open). A PR merged or closed by a human closes the approval (409).
 * GitHub 405 on the merge (method not allowed on the repo) is 409 and leaves the approval open.
 * Other GitHub failures throw GitHubCallError and leave the approval open.
 */
export function approve(
  db: Db,
  gh: GitHub,
  id: string,
  publish: (e: StoredEvent) => void,
  inFlight: Set<string> = defaultInFlight,
  getMergeMethod: () => Promise<MergeMethod> = async () => 'squash',
  warn: (msg: string) => void = () => {},
): Promise<ApprovalResult> {
  return withOpenApproval(db, id, inFlight, async ({ repo, pr, title }) => {
    const details = await call(() => gh.getPr(repo, pr));
    if (details.merged) {
      emit(db, publish, repo, 'approval.closed', { pr, reason: 'pr already merged' });
      return fail(409, 'pr already merged');
    }
    if (details.state === 'closed') {
      emit(db, publish, repo, 'approval.closed', { pr, reason: 'pr closed' });
      return fail(409, 'pr closed');
    }
    if (details.checks !== 'success') return fail(409, 'checks not green');
    if (details.mergeable !== true) return fail(409, 'not mergeable');
    // e.g. 'blocked' (required review), 'behind': GitHub would answer 405 for the merge.
    // Say why instead of a 502. (A 405 that still arrives is told apart below by its message.)
    if (!MERGEABLE_STATES.has(details.mergeableState)) return fail(409, 'blocked by branch protection');

    let method: MergeMethod;
    try {
      method = await getMergeMethod();
    } catch (err) {
      warn(`approve: merge method lookup failed (${err instanceof Error ? err.message : String(err)}); merging with squash`);
      method = 'squash';
    }
    try {
      // Pinned to the sha whose checks were just read: a push in between makes GitHub answer 409.
      await gh.mergePr(repo, pr, method, details.headSha);
    } catch (err) {
      if (httpStatus(err) === 409) return fail(409, 'pr changed, re-check');
      if (httpStatus(err) === 405) {
        // GitHub answers 405 both for a merge method the repo disallows and for branch protection.
        const msg = err instanceof Error ? err.message : '';
        return fail(409, /not allowed on this repository/i.test(msg) ? 'merge method not allowed on this repo' : 'blocked by branch protection');
      }
      throw new GitHubCallError(err);
    }
    emit(db, publish, repo, 'pr.merged', { pr, title });
    return { ok: true };
  });
}

/**
 * Rejects an open approval: posts the closing comment (the PR itself stays
 * open) and marks the approval rejected. A GitHub failure throws
 * GitHubCallError and leaves the approval open.
 */
export function reject(
  db: Db,
  gh: GitHub,
  id: string,
  reason: string,
  publish: (e: StoredEvent) => void,
  inFlight: Set<string> = defaultInFlight,
): Promise<ApprovalResult> {
  return withOpenApproval(db, id, inFlight, async ({ repo, pr }) => {
    await call(() => gh.closeApprovalComment(repo, pr, reason));
    emit(db, publish, repo, 'approval.rejected', { pr, reason });
    return { ok: true };
  });
}

/**
 * Closes open approvals whose PR was merged or closed outside the widget
 * (approval.closed, same reasons as approve()). Approvals with an approve or
 * reject in flight are skipped. A GitHub error leaves that approval open and
 * moves on; a rate limit stops the pass. Returns the number closed.
 */
export async function reconcileApprovals(
  db: Db,
  gh: GitHub,
  publish: (e: StoredEvent) => void,
  inFlight: Set<string> = defaultInFlight,
): Promise<number> {
  let closed = 0;
  for (const { id } of openApprovals(db)) {
    if (inFlight.has(id)) continue;
    inFlight.add(id);
    try {
      const approval = getApproval(db, id);
      if (approval?.status !== 'open') continue;
      const details = await gh.getPr(approval.repo, approval.pr);
      if (details.merged || details.state === 'closed') {
        emit(db, publish, approval.repo, 'approval.closed', { pr: approval.pr, reason: details.merged ? 'pr already merged' : 'pr closed' });
        closed++;
      }
    } catch (err) {
      if (err instanceof RateLimitedError) break;
    } finally {
      inFlight.delete(id);
    }
  }
  return closed;
}
