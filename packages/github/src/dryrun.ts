import { approvalClosedBody, type GitHub } from './client.js';

export type DryRunEmit = (type: `action.would_${string}`, repo: string, data: object) => void;

/**
 * Wraps a GitHub client so every write emits an `action.would_<verb>` event
 * instead of calling GitHub. Reads pass through unchanged.
 */
export function withDryRun(gh: GitHub, emit: DryRunEmit): GitHub {
  return {
    listRepos: (owner) => gh.listRepos(owner),
    listDependabotPrs: (repo, cap) => (cap === undefined ? gh.listDependabotPrs(repo) : gh.listDependabotPrs(repo, cap)),
    getPr: (repo, pr) => gh.getPr(repo, pr),
    failedJobLogs: (repo, pr, maxLines) => gh.failedJobLogs(repo, pr, maxLines),
    listBranches: (repo) => gh.listBranches(repo),
    listAlerts: (repo) => gh.listAlerts(repo),
    hygiene: (repo, defaultBranch) => gh.hygiene(repo, defaultBranch),
    listWorkflowFiles: (repo) => gh.listWorkflowFiles(repo),
    housekeepingRuns: (repo, cutoffIso) => gh.housekeepingRuns(repo, cutoffIso),
    housekeepingPrs: (repo, cutoffIso, max) => gh.housekeepingPrs(repo, cutoffIso, max),
    housekeepingIssues: (repo, cutoffIso, max) => gh.housekeepingIssues(repo, cutoffIso, max),
    protectionAudit: (repo, branch) => gh.protectionAudit(repo, branch),
    rateRemaining: () => gh.rateRemaining(),

    async mergePr(repo, pr, method, sha) {
      emit('action.would_merge', repo, { pr, method, ...(sha !== undefined ? { sha } : {}) });
    },
    async comment(repo, pr, body) {
      emit('action.would_comment', repo, { pr, body });
    },
    async closeApprovalComment(repo, pr, reason) {
      emit('action.would_comment', repo, { pr, reason, closeApproval: true, body: approvalClosedBody(reason) });
    },
    async deleteBranch(repo, name) {
      emit('action.would_delete_branch', repo, { branch: name });
    },
  };
}
