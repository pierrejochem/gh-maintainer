import type { Finding, FindingSource } from './findings.js';

export type EventType =
  | 'run.started'
  | 'run.finished'
  | 'run.rate_limited'
  | 'repo.started'
  | 'repo.done'
  | 'repo.error'
  | 'repo.findings'
  | 'pr.merged'
  | 'pr.pending'
  | 'pr.rebase_requested'
  | 'pr.fix_pushed'
  | 'pr.fix_failed'
  | 'approval.requested'
  | 'approval.rejected'
  | 'approval.closed'
  | 'branch.deleted'
  | 'finding.new'
  | 'finding.resolved'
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

export type ApprovalReason = 'major' | 'ai-fix';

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
