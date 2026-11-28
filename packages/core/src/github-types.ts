export type ChecksState = 'success' | 'pending' | 'failure';

/** Minimal view of an open pull request used by policy decisions. */
export interface PrSnapshot {
  number: number;
  title: string;
  body: string;
  checks: ChecksState;
  /** null = GitHub has not computed mergeability yet. */
  mergeable: boolean | null;
  conflict: boolean;
}
