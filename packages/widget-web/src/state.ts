// Type-only imports: erased at build time, so no node code from @ghm/core is bundled.
import type { Approval, ApprovalReason, Finding, RepoRow, RunRow, StateSnapshot, StoredEvent } from '@ghm/core';

export const FEED_MAX = 100;

export interface UiState {
  run: RunRow | null;
  repos: Record<string, RepoRow>;
  approvals: Approval[];
  findings: Record<string, Finding>;
  /** Newest first, at most FEED_MAX. */
  feed: StoredEvent[];
  lastEventId: number;
  dryRun: boolean;
  /**
   * Repos with repo.done / repo.error since the current run.started (arrival order).
   * null = unknown (page loaded mid-run; the snapshot cannot tell started from done).
   */
  reposDone: string[] | null;
}

export function emptyState(): UiState {
  return { run: null, repos: {}, approvals: [], findings: {}, feed: [], lastEventId: 0, dryRun: false, reposDone: [] };
}

export function fromSnapshot(s: StateSnapshot): UiState {
  return {
    ...emptyState(),
    run: s.run,
    repos: Object.fromEntries(s.repos.map((r) => [r.name, r])),
    approvals: s.approvals.filter((a) => a.status === 'open'),
    findings: Object.fromEntries(s.findings.map((f) => [f.id, f])),
    lastEventId: s.lastEventId,
    // The server is the source of truth: the feed and the dry-run flag come from the snapshot.
    feed: [...(s.recentEvents ?? [])].sort((a, b) => b.id - a.id).slice(0, FEED_MAX),
    dryRun: s.dryRun === true,
    reposDone: s.run?.status === 'running' ? null : [],
  };
}

/** Statuses a repo.done may carry (as the server's ingest); anything else leaves the repo unchanged. */
const REPO_DONE_STATUSES = new Set<RepoRow['status']>(['ok', 'pending', 'failing']);
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const REASONS = new Set<ApprovalReason>(['major', 'ai-fix']);

const isPr = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function isFinding(v: Record<string, unknown>): boolean {
  return ['id', 'source', 'rule', 'title'].every((k) => typeof v[k] === 'string') && SEVERITIES.has(v.severity as string);
}

function withoutApproval(s: UiState, id: string): Approval[] {
  return s.approvals.some((a) => a.id === id) ? s.approvals.filter((a) => a.id !== id) : s.approvals;
}

function markDone(s: UiState, repo: string): string[] | null {
  return s.reposDone === null || s.reposDone.includes(repo) ? s.reposDone : [...s.reposDone, repo];
}

/**
 * Pure reducer. Ignores events at or below lastEventId (returns the same object),
 * otherwise advances lastEventId, prepends to the feed and applies the event's
 * effect. Unknown types and malformed data only touch the id and the feed.
 */
export function applyEvent(s: UiState, e: StoredEvent): UiState {
  if (!(e.id > s.lastEventId)) return s;
  const base: UiState = { ...s, lastEventId: e.id, feed: [e, ...s.feed].slice(0, FEED_MAX) };
  const d = (e.data ?? {}) as Record<string, unknown>;
  const repo = e.repo;
  const type: string = e.type;

  if (type.startsWith('action.would_')) return { ...base, dryRun: true };

  switch (type) {
    case 'run.started':
      return { ...base, run: { id: e.runId, status: 'running', startedAt: e.ts }, reposDone: [], dryRun: d.dryRun === true };

    case 'run.finished': {
      const totals: Record<string, number> = {};
      for (const [k, v] of Object.entries(d)) {
        if (typeof v === 'number') totals[k] = v;
        else if (typeof v === 'boolean') totals[k] = v ? 1 : 0;
      }
      const startedAt = s.run?.id === e.runId ? s.run.startedAt : e.ts;
      return { ...base, run: { id: e.runId, status: 'finished', startedAt, finishedAt: e.ts, totals } };
    }

    case 'repo.started': {
      if (!repo) return base;
      const prev = s.repos[repo];
      const row: RepoRow = prev ? { ...prev, lastRunId: e.runId } : { name: repo, status: 'pending', lastRunId: e.runId };
      return { ...base, repos: { ...s.repos, [repo]: row } };
    }

    case 'repo.done': {
      if (!repo || !REPO_DONE_STATUSES.has(d.status as RepoRow['status'])) return base;
      const status = d.status as RepoRow['status'];
      return { ...base, repos: { ...s.repos, [repo]: { name: repo, status, lastRunId: e.runId } }, reposDone: markDone(s, repo) };
    }

    case 'repo.error': {
      if (!repo) return base;
      const message = str(d.message);
      const row: RepoRow = { name: repo, status: 'error', lastRunId: e.runId, ...(message !== undefined ? { message } : {}) };
      return { ...base, repos: { ...s.repos, [repo]: row }, reposDone: markDone(s, repo) };
    }

    case 'approval.requested': {
      const title = str(d.title);
      const url = str(d.url);
      const reason = d.reason as ApprovalReason;
      // data.ignored: the server kept a human reject (sticky) and did not reopen the approval.
      if (d.ignored === true || !repo || !isPr(d.pr) || title === undefined || url === undefined || !REASONS.has(reason)) return base;
      const id = `${repo}#${d.pr}`;
      const approval: Approval = { id, repo, pr: d.pr, title, url, reason, status: 'open' };
      const i = s.approvals.findIndex((a) => a.id === id);
      const approvals = i === -1 ? [...s.approvals, approval] : s.approvals.map((a, j) => (j === i ? approval : a));
      return { ...base, approvals };
    }

    case 'pr.merged':
    case 'approval.rejected':
    case 'approval.closed': {
      if (!repo || !isPr(d.pr)) return base;
      return { ...base, approvals: withoutApproval(s, `${repo}#${d.pr}`) };
    }

    case 'finding.new': {
      if (!isFinding(d)) return base;
      const f = { ...d, repo: repo ?? str(d.repo) ?? '' } as unknown as Finding;
      return { ...base, findings: { ...s.findings, [f.id]: f } };
    }

    case 'finding.resolved': {
      const id = str(d.id);
      if (id === undefined || !(id in s.findings)) return base;
      const findings = { ...s.findings };
      delete findings[id];
      return { ...base, findings };
    }

    default:
      return base;
  }
}
