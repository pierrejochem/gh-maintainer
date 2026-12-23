/** Verdict of the Dependabot merge policy for one open PR (mirrors `PrDecision`; `conflict` is `stuck`). */
export type PreviewVerdict = 'merge' | 'wait' | 'approve' | 'stuck';

export interface PreviewPr {
  pr: number;
  title: string;
  url: string;
  /** Verdict under the candidate policy. */
  verdict: PreviewVerdict;
  /** `wait`: checks | checks-failed | blocked | too-new; `approve`: major | manual-fix; `stuck`: dirty | behind. */
  reason?: string;
  /** Verdict under the live config; absent when the live config is unreadable. */
  current?: PreviewVerdict;
  /** Reason under the live config. */
  currentReason?: string;
}

/** Body of the status-server's POST /preview. */
export interface PreviewResponse {
  /** When the verdicts were computed (ISO). */
  evaluatedAt: string;
  repos: { repo: string; prs: PreviewPr[] }[];
  /** Repo or PR caps cut the result short. */
  truncated: boolean;
  /** Every PR snapshot came from the server's cache: no GitHub call was made. */
  cached: boolean;
}
