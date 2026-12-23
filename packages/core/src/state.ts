import type { Approval, ConflictRow, StoredEvent } from './events.js';
import type { Finding } from './findings.js';

export interface RunRow {
  id: string;
  status: 'running' | 'finished' | 'aborted' | 'error';
  startedAt: string;
  finishedAt?: string;
  totals?: Record<string, number | boolean>;
}

export interface RepoRow {
  name: string;
  status: 'ok' | 'pending' | 'failing' | 'error' | 'skipped';
  lastRunId: string;
  message?: string;
}

/** Snapshot served by the status server's `/state` route. */
export interface StateSnapshot {
  /** Most recently started run, or null when no run was ever seen. */
  run: RunRow | null;
  repos: RepoRow[];
  /** Open approvals only. */
  approvals: Approval[];
  /** Open findings only. */
  findings: Finding[];
  /** Dependabot PRs currently stuck (conflicted or behind), oldest first. */
  conflicts: ConflictRow[];
  /** Highest stored event id (0 when there are none). */
  lastEventId: number;
  /** `data.dryRun` of the latest stored run.started event (false when there is none). */
  dryRun: boolean;
  /** The last 100 stored events, newest first (seeds the widget's activity feed). */
  recentEvents: StoredEvent[];
}
