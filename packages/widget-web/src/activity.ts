import type { StoredEvent } from '@ghm/core';

/** Filter chips of the Activity panel. */
export type Category = 'changes' | 'approvals' | 'findings' | 'errors';
export type ActivityFilter = 'all' | Category;
export const FILTERS: readonly ActivityFilter[] = ['all', 'changes', 'approvals', 'findings', 'errors'];

/**
 * What an event is about. `info` events (a PR still pending) only show under
 * "all"; `null` is bookkeeping (run/repo start and end, scan summaries) that is
 * folded into the run and repo rows instead of being listed.
 */
export function categoryOf(type: string): Category | 'info' | null {
  switch (type) {
    case 'pr.merged':
    case 'pr.manual_required':
    case 'pr.rebase_requested':
    case 'pr.conflict_resolved':
    case 'branch.deleted':
      return 'changes';
    case 'approval.requested':
    case 'approval.rejected':
    case 'approval.closed':
      return 'approvals';
    case 'finding.new':
    case 'finding.resolved':
      return 'findings';
    case 'repo.error':
    case 'run.rate_limited':
      return 'errors';
    case 'pr.pending':
      return 'info';
    case 'run.started':
    case 'run.finished':
    case 'repo.started':
    case 'repo.done':
    case 'repo.findings':
    // Shown by the Housekeeping page instead.
    case 'housekeeping.repo':
    // Shown by the Conflicts panel instead.
    case 'pr.conflict':
    case 'repo.dependabot_prs':
      return null;
    default:
      return type.startsWith('action.would_') ? 'changes' : 'info';
  }
}

const matches = (type: string, filter: ActivityFilter): boolean => {
  const c = categoryOf(type);
  return c !== null && (filter === 'all' || c === filter);
};

export interface RepoActivity {
  repo: string;
  /** Result of the repo in this run: ok / pending / failing / skipped (repo.done), error, running, or unknown. */
  status: string;
  /** Time of the repo's latest event. */
  lastTs: string;
  /** Listed events, oldest first. */
  items: StoredEvent[];
}

export interface RunTotals {
  merged: number;
  approvals: number;
  branchesDeleted: number;
  errors: number;
}

export interface RunActivity {
  runId: string;
  /** An agent run, or approve/reject actions taken in the widget (runId "server"). */
  kind: 'run' | 'manual';
  /** First event seen (run.started when the run is complete). */
  startedAt: string;
  finishedAt?: string;
  /** Newest run and not finished yet. */
  live: boolean;
  /** run.started is in the feed (older runs can be cut off by the feed limit). */
  complete: boolean;
  dryRun: boolean;
  totals?: RunTotals;
  /** Repos with listed events (or running), in the order they were processed. */
  repos: RepoActivity[];
  /** Repos that finished without anything to list. */
  quietRepos: number;
  /** Run-level events worth listing (rate limit). */
  notes: StoredEvent[];
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Groups the feed (newest first, as kept in UiState) into runs, newest run
 * first, and each run into repos. `filter` keeps only matching events; repos
 * and runs left without any are dropped (a live run's running repo stays
 * under "all").
 */
export function groupActivity(feed: readonly StoredEvent[], filter: ActivityFilter = 'all'): RunActivity[] {
  const byRun = new Map<string, StoredEvent[]>();
  const lastId = new Map<string, number>();
  for (const e of feed) {
    const list = byRun.get(e.runId) ?? [];
    list.push(e);
    byRun.set(e.runId, list);
    lastId.set(e.runId, Math.max(lastId.get(e.runId) ?? 0, e.id));
  }
  const order = [...byRun.keys()].sort((a, b) => lastId.get(b)! - lastId.get(a)!);
  const newestAgentRun = order.find((id) => id !== 'server');

  const runs: RunActivity[] = [];
  for (const runId of order) {
    const events = [...byRun.get(runId)!].sort((a, b) => a.id - b.id);
    const kind = runId === 'server' ? 'manual' : 'run';
    const started = events.find((e) => e.type === 'run.started');
    const finished = events.find((e) => e.type === 'run.finished');
    const live = kind === 'run' && runId === newestAgentRun && finished === undefined && started !== undefined;

    const repos = new Map<string, RepoActivity & { done: boolean }>();
    const notes: StoredEvent[] = [];
    for (const e of events) {
      if (!e.repo) {
        if (matches(e.type, filter)) notes.push(e);
        continue;
      }
      let r = repos.get(e.repo);
      if (!r) {
        r = { repo: e.repo, status: live ? 'running' : 'unknown', lastTs: e.ts, items: [], done: false };
        repos.set(e.repo, r);
      }
      r.lastTs = e.ts;
      if (e.type === 'repo.done') {
        r.status = typeof e.data?.status === 'string' ? e.data.status : 'ok';
        r.done = true;
      } else if (e.type === 'repo.error') {
        r.status = 'error';
        r.done = true;
      }
      if (matches(e.type, filter)) r.items.push(e);
    }

    const all = [...repos.values()];
    const listed = all.filter((r) => r.items.length > 0 || (filter === 'all' && r.status === 'running'));
    const quietRepos = filter === 'all' ? all.filter((r) => r.done && r.items.length === 0).length : 0;
    if (filter !== 'all' && listed.length === 0 && notes.length === 0) continue;

    const run: RunActivity = {
      runId,
      kind,
      startedAt: (started ?? events[0]!).ts,
      live,
      complete: started !== undefined,
      dryRun: started?.data?.dryRun === true,
      repos: listed.map((r) => ({ repo: r.repo, status: r.status, lastTs: r.lastTs, items: r.items })),
      quietRepos,
      notes,
    };
    if (finished) {
      run.finishedAt = finished.ts;
      const d = finished.data ?? {};
      run.totals = { merged: num(d.merged), approvals: num(d.approvals), branchesDeleted: num(d.branchesDeleted), errors: num(d.errors) };
    }
    runs.push(run);
  }
  return runs;
}

/** Number of listed events per filter chip ("all" = every listed event). */
export function countByCategory(feed: readonly StoredEvent[]): Record<ActivityFilter, number> {
  const counts: Record<ActivityFilter, number> = { all: 0, changes: 0, approvals: 0, findings: 0, errors: 0 };
  for (const e of feed) {
    const c = categoryOf(e.type);
    if (c === null) continue;
    counts.all++;
    if (c !== 'info') counts[c]++;
  }
  return counts;
}
