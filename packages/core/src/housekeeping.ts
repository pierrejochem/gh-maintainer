/** Why a Housekeeping section could not be read. */
export type UnavailableReason = 'forbidden' | 'not-found' | 'error';

/** A stale pull request or issue (title cut and scrubbed by the agent). */
export interface HousekeepingItem {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  author: string;
}

export type ProtectionIssue =
  | 'no-protection'
  | 'no-required-review'
  | 'no-required-checks'
  | 'force-push-allowed'
  | 'deletion-allowed';

/** One section of a repo's Housekeeping data: readable (`ok`) or unavailable with a reason. */
export type Section<T> = ({ status: 'ok' } & T) | { status: 'unavailable'; reason: UnavailableReason };

/** `data` payload of a `housekeeping.repo` event. */
export interface HousekeepingRepoData {
  runs: Section<{ oldCount: number; oldestAt?: string }>;
  prs: Section<{ stale: HousekeepingItem[]; total: number; more: boolean }>;
  issues: Section<{ stale: HousekeepingItem[]; total: number; more: boolean }>;
  protection: Section<{ branch: string; protected: boolean; findings: ProtectionIssue[] }>;
}

/** A repo's latest Housekeeping data as stored by the status server. */
export interface HousekeepingRow extends HousekeepingRepoData {
  repo: string;
  updatedAt: string;
}

/** Response of `GET /housekeeping`. */
export interface HousekeepingResponse {
  evaluatedAt: string;
  repos: HousekeepingRow[];
}
