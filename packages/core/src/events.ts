import type { Finding, FindingSource } from './findings.js';

export type EventType =
  | 'run.started'
  | 'run.finished'
  | 'run.rate_limited'
  | 'run.requested'
  | 'repo.started'
  | 'repo.done'
  | 'repo.error'
  | 'repo.findings'
  | 'repo.dependabot_prs'
  | 'pr.merged'
  | 'pr.pending'
  | 'pr.rebase_requested'
  | 'pr.manual_required'
  | 'pr.conflict'
  | 'pr.conflict_resolved'
  | 'approval.requested'
  | 'approval.rejected'
  | 'approval.closed'
  | 'branch.deleted'
  | 'finding.new'
  | 'finding.resolved'
  | 'housekeeping.repo'
  | `action.would_${string}`;

export interface AgentEvent {
  runId: string;
  ts: string;
  type: EventType;
  repo?: string;
  data: Record<string, unknown>;
}

export interface StoredEvent extends AgentEvent {
  id: number;
}

export type ApprovalReason = 'major' | 'manual-fix' | 'conflict-fix';

/** `data` payload of a `run.requested` event (runId 'server': Run now created this Job). */
export interface RunRequestedData {
  job: string;
}

/** `data` payload of a `repo.findings` event. */
export interface RepoFindingsData {
  sources: FindingSource[];
  findings: Finding[];
}

/** `data` payload of an `approval.requested` event. */
export interface ApprovalRequestedData {
  pr: number;
  title: string;
  url: string;
  reason: ApprovalReason;
}

/** `data` payload of the server-emitted `approval.rejected` and `approval.closed` events. */
export interface ApprovalEndedData {
  pr: number;
  reason: string;
}

export interface Approval {
  /** `${repo}#${pr}` */
  id: string;
  repo: string;
  pr: number;
  title: string;
  url: string;
  reason: ApprovalReason;
  status: 'open' | 'merged' | 'rejected' | 'closed';
}

/** Why a Dependabot PR is stuck: `dirty` = merge conflict, `behind` = out of date with a required up-to-date base. */
export type ConflictKind = 'dirty' | 'behind';

/** Escalation ladder step taken so far: 0 none, 1 `@dependabot rebase`, 2 `@dependabot recreate`, 3 handed over to a person (manual). */
export type LadderStep = 0 | 1 | 2 | 3;

/** Ladder state the status server keeps for a stuck PR (served to the agent). */
export interface ConflictState {
  stuckSince: string;
  step: LadderStep;
  stepAt: string | null;
  headSha: string;
  baseSha: string;
  files: string[] | null;
  /** The file list was cut at 200 paths. */
  filesTruncated?: boolean;
}

/** `data` payload of a `pr.conflict` event. */
export interface PrConflictData {
  pr: number;
  title: string;
  url: string;
  state: ConflictKind;
  /** Conflicting paths (empty for `behind`); null when the test merge failed. */
  files: string[] | null;
  filesTruncated?: boolean;
  filesError?: string;
  step: LadderStep;
  stuckSince: string;
  nextStep: 'recreate' | 'manual' | null;
  nextStepAt: string | null;
  headSha: string;
  baseSha: string;
  /** Head and base branch names, for the manual fix console. */
  headRef: string;
  baseRef: string;
}

/** A stuck PR as stored by the status server and shown by the widget. */
export interface ConflictRow extends PrConflictData {
  /** `${repo}#${pr}` */
  id: string;
  repo: string;
  stepAt: string | null;
  /** Run that last reported the PR stuck. */
  runId: string;
  updatedAt: string;
}
