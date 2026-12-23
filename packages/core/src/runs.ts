import type { StoredEvent } from './events.js';
import type { RunRow } from './state.js';

/** One run in the status-server's GET /runs list. */
export interface RunSummary {
  id: string;
  status: RunRow['status'];
  startedAt: string;
  finishedAt?: string;
  /** finishedAt - startedAt; absent while the run has no finishedAt. */
  durationMs?: number;
  totals?: Record<string, number | boolean>;
  /** From the run's `run.started` event; absent once events are pruned (30 days). */
  dryRun?: boolean;
  /** From the run's `run.started` event; absent when pruned or sent by an older agent. */
  trigger?: 'manual' | 'schedule';
}

/** Body of GET /runs. */
export interface RunsResponse {
  runs: RunSummary[];
  /** Opaque; pass back as `?cursor=` for the next page. Null on the last page. */
  nextCursor: string | null;
}

/** Last recorded outcome of one repo within a run (from `repo.done` / `repo.error` events). */
export interface RunRepoOutcome {
  repo: string;
  status: string;
  message?: string;
}

/** Body of GET /runs/:id. `events` are paged with `?after=<event id>&limit=`. */
export interface RunDetailResponse extends RunSummary {
  events: StoredEvent[];
  repos: RunRepoOutcome[];
}
