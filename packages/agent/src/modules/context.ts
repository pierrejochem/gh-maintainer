import type { Config, EventType } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { ServerMeta } from '../emitter.js';
import type { runScanners } from '../scanners/run.js';

/** Per-repo tallies; they feed `repo.done` and the run totals. */
export interface RepoCounts {
  merged: number;
  approvals: number;
  fixes: number;
  branchesDeleted: number;
  /** A `pr.pending` or `approval.requested` was emitted. */
  pending: boolean;
  failing: boolean;
}

/** Everything a module needs to process one repo. */
export interface ModuleContext {
  repo: string;
  /** '' when GitHub reports none; modules needing a branch must skip. */
  defaultBranch: string;
  empty: boolean;
  gh: GitHub;
  cfg: Config;
  meta: ServerMeta;
  scan: typeof runScanners;
  clone: (repo: string, ref: string) => Promise<string>;
  /** Paths that conflict when `baseRef` is merged into `headRef` (see createConflictFiles). */
  conflictFiles: (repo: string, headRef: string, baseRef: string) => Promise<{ files: string[]; truncated: boolean }>;
  now: () => Date;
  /** When the run started; local scans are not started after RUN_SCAN_CUTOFF_MS. */
  runStart: Date;
  token: string;
  /** Other secret values (e.g. EVENT_TOKEN): scrubbed from messages. */
  extraSecrets: string[];
  /** Removes token and extraSecrets from a message. */
  scrub: (message: string) => string;
  emit: (type: EventType, data: object) => void;
  counts: RepoCounts;
}

export const newCounts = (): RepoCounts => ({
  merged: 0,
  approvals: 0,
  fixes: 0,
  branchesDeleted: 0,
  pending: false,
  failing: false,
});
