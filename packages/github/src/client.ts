import type { BranchInfo, BranchPrState, ChecksState, Finding, HousekeepingItem, HygieneInput, PrSnapshot, ProtectionIssue, Severity } from '@ghm/core';
import { findingId } from '@ghm/core';
import { Octokit } from '@octokit/rest';

export interface RepoSummary {
  name: string;
  /** Empty string when GitHub reports no default branch (e.g. an empty repo). Callers must skip the branch module (and branch protection checks) when it is empty. */
  defaultBranch: string;
  archived: boolean;
  fork: boolean;
  empty: boolean;
}

/** headSha (from PrSnapshot): the head commit the checks were read for; pass it to mergePr to pin the merge. */
export type PrDetails = PrSnapshot & { state: 'open' | 'closed'; merged: boolean };

export interface AlertsResult {
  findings: Finding[];
  disabled: { dependabot: boolean; codeScanning: boolean; secretScanning: boolean };
}

export interface GitHub {
  // reads
  listRepos(owner: string): Promise<RepoSummary[]>;
  /** Open Dependabot PRs with checks and commits. `cap` stops the (4 calls per PR) detail fetching after that many PRs; default: all. */
  listDependabotPrs(repo: string, cap?: number): Promise<PrSnapshot[]>;
  getPr(repo: string, pr: number): Promise<PrDetails>;
  failedJobLogs(repo: string, pr: number, maxLines: number): Promise<string>;
  listBranches(repo: string): Promise<BranchInfo[]>;
  listAlerts(repo: string): Promise<AlertsResult>;
  hygiene(repo: string, defaultBranch: string): Promise<HygieneInput>;
  /** Files in `.github/workflows` ending in .yml/.yaml. A missing directory yields []. */
  listWorkflowFiles(repo: string): Promise<{ path: string; content: string }[]>;
  /** Runs created before `cutoffIso`: exact total_count and the created_at of the oldest one (second call, last page). 2 calls. Throws the Octokit error on 403/404. */
  housekeepingRuns(repo: string, cutoffIso: string): Promise<{ count: number; oldestAt?: string }>;
  /** Open, non-draft, non-dependabot PRs with updated_at < cutoffIso, stalest first, one page of 100, at most `max` items. `more` = the page was full. 1 call. */
  housekeepingPrs(repo: string, cutoffIso: string, max: number): Promise<{ items: HousekeepingItem[]; total: number; more: boolean }>;
  /** Same for open issues; entries with `pull_request` are dropped. 1 call. */
  housekeepingIssues(repo: string, cutoffIso: string, max: number): Promise<{ items: HousekeepingItem[]; total: number; more: boolean }>;
  /** Default-branch protection. 404 => { protected: false, findings: ['no-protection'] }. 403 and other errors throw. 1 call. */
  protectionAudit(repo: string, branch: string): Promise<{ protected: boolean; findings: ProtectionIssue[] }>;
  /** Last seen `x-ratelimit-remaining`; Infinity until a response has been seen. */
  rateRemaining(): number;
  // writes
  /** With `sha`, GitHub merges only if the head is still that commit (409 otherwise). */
  mergePr(repo: string, pr: number, method: 'squash' | 'merge' | 'rebase', sha?: string): Promise<void>;
  comment(repo: string, pr: number, body: string): Promise<void>;
  closeApprovalComment(repo: string, pr: number, reason: string): Promise<void>;
  deleteBranch(repo: string, name: string): Promise<void>;
}

/** Thrown when GitHub refuses a request because of a primary or secondary rate limit. */
export class RateLimitedError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

export interface CreateGitHubOptions {
  /** API base URL (default https://api.github.com). */
  baseUrl?: string;
  /** Sleep used before a retry (retry-after or 5xx; injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** A retry-after longer than this (seconds) is not waited for; RateLimitedError is thrown instead. Default 60. */
  maxRetryAfterSeconds?: number;
}

/** Wait before retrying a GET/HEAD that failed with 5xx. */
const SERVER_ERROR_RETRY_MS = 2000;
const DEPENDABOT = 'dependabot[bot]';
/** Dependabot's git email (`<id>+dependabot[bot]@users.noreply.github.com`). */
const DEPENDABOT_EMAIL = /^(\d+\+)?dependabot\[bot\]@users\.noreply\.github\.com$/i;
/** The fixer's commit email: always foreign, whatever login GitHub links it to. */
const FIXER_EMAIL = 'gh-maintainer@users.noreply.github.com';
/** Check-run / job conclusions that count as a failure. */
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
/** Check-run conclusions that are ignored when deriving the checks state. */
const IGNORED_CONCLUSIONS = new Set(['cancelled', 'skipped', 'neutral']);
const RATE_LIMIT_MESSAGE = /rate limit/i;

/** Body of the comment posted when an approval is closed without merging. */
export function approvalClosedBody(reason: string): string {
  return `gh-maintainer: approval closed without merging. Reason: ${reason}`;
}

type Headers = Record<string, string | number | undefined>;

function statusOf(e: unknown): number | undefined {
  if (typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number') return e.status;
  return undefined;
}

function messageOf(e: unknown): string {
  if (typeof e !== 'object' || e === null) return '';
  const data = (e as { response?: { data?: unknown } }).response?.data;
  const bodyMsg =
    typeof data === 'object' && data !== null && 'message' in data && typeof data.message === 'string' ? data.message : '';
  const msg = 'message' in e && typeof e.message === 'string' ? e.message : '';
  return `${bodyMsg} ${msg}`;
}

function headersOf(e: unknown): Headers | undefined {
  if (typeof e === 'object' && e !== null && 'response' in e) {
    const r = (e as { response?: { headers?: Headers } }).response;
    return r?.headers;
  }
  return undefined;
}

/** Runs `fn`; resolves `fallback` when it fails with one of `statuses`, rethrows otherwise. */
async function orOn<T>(statuses: number[], fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RateLimitedError) throw e;
    const s = statusOf(e);
    if (s !== undefined && statuses.includes(s)) return fallback;
    throw e;
  }
}

function lastLines(text: string, maxLines: number): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

function dependabotSeverity(s: string | undefined | null): Severity {
  switch (s) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'high';
    case 'moderate':
    case 'medium':
      return 'medium';
    default:
      return 'low';
  }
}

function codeScanningSeverity(securityLevel: string | undefined | null, ruleSeverity: string | undefined | null): Severity {
  switch (securityLevel) {
    case 'critical':
    case 'high':
    case 'medium':
    case 'low':
      return securityLevel;
  }
  switch (ruleSeverity) {
    case 'error':
      return 'high';
    case 'warning':
      return 'medium';
    default:
      return 'low';
  }
}

type GitIdentity = { name?: string | null; email?: string | null } | null | undefined;

/**
 * One commit role (author or committer) is Dependabot's when GitHub links it to
 * the dependabot[bot] login, or, with no linked login, when its git name and
 * email are both Dependabot's. The fixer's email is never Dependabot's.
 */
function isDependabotRole(user: { login?: string } | null | undefined, git: GitIdentity): boolean {
  if (git?.email?.toLowerCase() === FIXER_EMAIL) return false;
  if (user?.login) return user.login === DEPENDABOT;
  return git?.name === DEPENDABOT && DEPENDABOT_EMAIL.test(git.email ?? '');
}

/**
 * GitHub's own committer identity (login `web-flow`, git `GitHub <noreply@github.com>`),
 * used for commits GitHub creates and signs on Dependabot's behalf.
 */
function isGitHubCommitter(user: { login?: string } | null | undefined, git: GitIdentity): boolean {
  if (user?.login) return user.login === 'web-flow';
  return git?.name === 'GitHub' && git.email?.toLowerCase() === 'noreply@github.com';
}

/**
 * A commit is Dependabot's when its author is Dependabot and its committer is
 * Dependabot or GitHub itself (signed Dependabot commits). Anything else (the
 * fixer's commit, a human edit, an "Update branch" merge) is foreign.
 */
function isDependabotCommit(c: {
  author: { login?: string } | null;
  committer: { login?: string } | null;
  commit: { author: GitIdentity; committer: GitIdentity };
}): boolean {
  return (
    isDependabotRole(c.author, c.commit.author) &&
    (isDependabotRole(c.committer, c.commit.committer) || isGitHubCommitter(c.committer, c.commit.committer))
  );
}

const PR_STATE_RANK: Record<BranchPrState, number> = { none: 0, closed: 1, merged: 2, open: 3 };

export function createGitHub(token: string, owner: string, opts: CreateGitHubOptions = {}): GitHub {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetryAfter = opts.maxRetryAfterSeconds ?? 60;
  const octokit = new Octokit({
    auth: token,
    baseUrl: opts.baseUrl,
    userAgent: 'gh-maintainer',
    // Expected 403/404s (disabled alerts, missing files) are handled by the caller; failures surface as thrown errors.
    log: { debug: () => {}, info: () => {}, warn: console.warn, error: () => {} },
  });
  let remaining = Infinity;

  const track = (headers: Headers | undefined): void => {
    const v = headers?.['x-ratelimit-remaining'];
    if (v === undefined) return;
    const n = Number(v);
    if (Number.isFinite(n)) remaining = n;
  };

  // Rate tracking, a single retry on retry-after for 403/429, and a single
  // retry of a GET/HEAD that fails with 5xx (GitHub blips). Writes are not
  // retried on 5xx: the first attempt may have taken effect.
  octokit.hook.wrap('request', async (request, options) => {
    let retried = false;
    let retried5xx = false;
    for (;;) {
      try {
        const res = await request(options);
        track(res.headers as Headers);
        return res;
      } catch (e) {
        const status = statusOf(e);
        const headers = headersOf(e);
        track(headers);
        const method = String(options.method).toUpperCase();
        if (status !== undefined && status >= 500 && !retried5xx && (method === 'GET' || method === 'HEAD')) {
          retried5xx = true;
          await sleep(SERVER_ERROR_RETRY_MS);
          continue;
        }
        if (status === 403 || status === 429) {
          const ra = headers?.['retry-after'];
          const retryAfter = ra === undefined ? undefined : Number(ra);
          const rl = headers?.['x-ratelimit-remaining'];
          if (retryAfter !== undefined && Number.isFinite(retryAfter)) {
            if (!retried && retryAfter <= maxRetryAfter) {
              retried = true;
              await sleep(retryAfter * 1000);
              continue;
            }
            throw new RateLimitedError(`GitHub rate limit (retry-after ${retryAfter}s) on ${options.method} ${options.url}`, retryAfter);
          }
          if (rl !== undefined && Number(rl) === 0) {
            throw new RateLimitedError(`GitHub rate limit exhausted on ${options.method} ${options.url}`);
          }
          if (RATE_LIMIT_MESSAGE.test(messageOf(e))) {
            throw new RateLimitedError(`GitHub rate limit (${status}) on ${options.method} ${options.url}`);
          }
          if (status === 429) throw new RateLimitedError(`GitHub returned 429 on ${options.method} ${options.url}`);
        }
        throw e;
      }
    }
  });

  const r = (repo: string) => ({ owner, repo });

  async function checksFor(repo: string, sha: string): Promise<ChecksState> {
    const allRuns = await octokit.paginate(octokit.rest.checks.listForRef, { ...r(repo), ref: sha, per_page: 100 });
    const runs = allRuns.filter((x) => !(x.status === 'completed' && IGNORED_CONCLUSIONS.has(x.conclusion ?? '')));
    const { data: combined } = await octokit.rest.repos.getCombinedStatusForRef({ ...r(repo), ref: sha, per_page: 100 });
    const statusFailed = combined.state === 'failure' || combined.state === 'error';
    const hasStatuses = combined.statuses.length > 0;
    if (statusFailed || runs.some((x) => x.status === 'completed' && FAILED_CONCLUSIONS.has(x.conclusion ?? ''))) {
      return 'failure';
    }
    if (runs.some((x) => x.status !== 'completed' || x.conclusion === 'action_required')) return 'pending';
    if (hasStatuses && combined.state === 'pending') return 'pending';
    if (runs.length === 0 && !hasStatuses) return 'pending';
    return 'success';
  }

  /** True when any commit on the PR is not Dependabot's (see isDependabotCommit). */
  async function hasForeignCommits(repo: string, pr: number): Promise<boolean> {
    const commits = await octokit.paginate(octokit.rest.pulls.listCommits, { ...r(repo), pull_number: pr, per_page: 100 });
    return commits.some((c) => !isDependabotCommit(c));
  }

  async function prDetails(repo: string, pr: number): Promise<PrDetails> {
    const { data: p } = await octokit.rest.pulls.get({ ...r(repo), pull_number: pr });
    return {
      number: p.number,
      title: p.title,
      body: p.body ?? '',
      checks: await checksFor(repo, p.head.sha),
      mergeable: p.mergeable ?? null,
      conflict: p.mergeable_state === 'dirty',
      mergeableState: p.mergeable_state ?? null,
      foreignCommits: await hasForeignCommits(repo, pr),
      createdAt: p.created_at,
      state: p.state === 'closed' ? 'closed' : 'open',
      merged: p.merged === true,
      headRef: p.head.ref,
      headSha: p.head.sha,
      baseRef: p.base.ref,
      baseSha: p.base.sha,
    };
  }

  async function exists(repo: string, path: string): Promise<boolean> {
    return orOn([404], false, async () => {
      await octokit.rest.repos.getContent({ ...r(repo), path });
      return true;
    });
  }

  async function anyExists(repo: string, paths: string[]): Promise<boolean> {
    for (const p of paths) if (await exists(repo, p)) return true;
    return false;
  }

  return {
    async listRepos(o) {
      const { data: user } = await octokit.rest.users.getByUsername({ username: o });
      type Raw = { name: string; default_branch?: string; archived?: boolean; fork: boolean; size?: number; owner: { login: string } };
      let raw: Raw[];
      if (user.type === 'Organization') {
        raw = await octokit.paginate(octokit.rest.repos.listForOrg, { org: o, type: 'all', per_page: 100 });
      } else {
        // /user/repos includes private repos; keep only those owned by `o`.
        const all: Raw[] = await octokit.paginate(octokit.rest.repos.listForAuthenticatedUser, {
          affiliation: 'owner',
          visibility: 'all',
          per_page: 100,
        });
        raw = all.filter((x) => x.owner.login.toLowerCase() === o.toLowerCase());
      }
      return raw.map((x) => ({
        name: x.name,
        defaultBranch: x.default_branch ?? '',
        archived: x.archived === true,
        fork: x.fork,
        empty: x.size === 0,
      }));
    },

    async listDependabotPrs(repo, cap) {
      const open = await octokit.paginate(octokit.rest.pulls.list, { ...r(repo), state: 'open', per_page: 100 });
      const out: PrSnapshot[] = [];
      for (const p of open) {
        if (p.user?.login !== DEPENDABOT) continue;
        if (cap !== undefined && out.length >= cap) break;
        const d = await prDetails(repo, p.number);
        out.push({
          number: d.number,
          title: d.title,
          body: d.body,
          checks: d.checks,
          mergeable: d.mergeable,
          conflict: d.conflict,
          mergeableState: d.mergeableState,
          headSha: d.headSha,
          headRef: d.headRef,
          baseRef: d.baseRef,
          baseSha: d.baseSha,
          foreignCommits: d.foreignCommits,
          createdAt: d.createdAt,
        });
      }
      return out;
    },

    async getPr(repo, pr) {
      return prDetails(repo, pr);
    },

    async failedJobLogs(repo, pr, maxLines) {
      const { data: p } = await octokit.rest.pulls.get({ ...r(repo), pull_number: pr });
      const runs = await octokit.paginate(octokit.rest.actions.listWorkflowRunsForRepo, {
        ...r(repo),
        head_sha: p.head.sha,
        per_page: 100,
      });
      const parts: string[] = [];
      for (const run of runs) {
        if (!FAILED_CONCLUSIONS.has(run.conclusion ?? '')) continue;
        const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
          ...r(repo),
          run_id: run.id,
          filter: 'latest',
          per_page: 100,
        });
        for (const job of jobs) {
          if (!FAILED_CONCLUSIONS.has(job.conclusion ?? '')) continue;
          // The endpoint answers 302 to a short-lived log URL; fetch follows it and the body is plain text.
          const res = await octokit.rest.actions.downloadJobLogsForWorkflowRun({ ...r(repo), job_id: job.id });
          const raw: unknown = res.data;
          const text = typeof raw === 'string' ? raw : raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : String(raw ?? '');
          parts.push(`### ${job.name}\n${lastLines(text, maxLines)}`);
        }
      }
      return parts.join('\n\n');
    },

    async listBranches(repo) {
      const branches = await octokit.paginate(octokit.rest.repos.listBranches, { ...r(repo), per_page: 100 });
      const pulls = await octokit.paginate(octokit.rest.pulls.list, { ...r(repo), state: 'all', per_page: 100 });
      const fullName = `${owner}/${repo}`.toLowerCase();
      const prsByRef = new Map<string, { state: BranchPrState; sha: string }[]>();
      for (const p of pulls) {
        if (p.head.repo?.full_name?.toLowerCase() !== fullName) continue;
        const state: BranchPrState = p.state === 'open' ? 'open' : p.merged_at ? 'merged' : 'closed';
        const list = prsByRef.get(p.head.ref) ?? [];
        list.push({ state, sha: p.head.sha });
        prsByRef.set(p.head.ref, list);
      }
      // An open PR always counts. A merged/closed PR counts only when it was for the current tip,
      // so a recreated branch never inherits an old merged PR.
      const prStateFor = (name: string, tip: string): BranchPrState => {
        let best: BranchPrState = 'none';
        for (const p of prsByRef.get(name) ?? []) {
          if (p.state !== 'open' && p.sha !== tip) continue;
          if (PR_STATE_RANK[p.state] > PR_STATE_RANK[best]) best = p.state;
        }
        return best;
      };
      const out: BranchInfo[] = [];
      for (const b of branches) {
        const { data: c } = await octokit.rest.repos.getCommit({ ...r(repo), ref: b.commit.sha });
        const date = c.commit.committer?.date;
        // Without a committer date the branch age is unknown: skip it rather than guess.
        if (!date) continue;
        out.push({
          name: b.name,
          sha: b.commit.sha,
          protected: b.protected === true,
          lastCommitAt: date,
          prState: prStateFor(b.name, b.commit.sha),
        });
      }
      return out;
    },

    async listAlerts(repo) {
      const disabled = { dependabot: false, codeScanning: false, secretScanning: false };
      const findings: Finding[] = [];

      const dep = await orOn([403, 404], null, () =>
        octokit.paginate(octokit.rest.dependabot.listAlertsForRepo, { ...r(repo), state: 'open', per_page: 100 }),
      );
      if (dep === null) disabled.dependabot = true;
      for (const a of dep ?? []) {
        const pkg = a.dependency?.package?.name ?? 'unknown';
        const rule = a.security_advisory?.ghsa_id ?? `alert-${a.number}`;
        const location = String(a.number);
        const manifest = a.dependency?.manifest_path;
        findings.push({
          id: findingId(repo, 'dependabot-alert', rule, location),
          repo,
          source: 'dependabot-alert',
          rule,
          severity: dependabotSeverity(a.security_advisory?.severity ?? a.security_vulnerability?.severity),
          title: `${pkg}: ${a.security_advisory?.summary ?? rule}${manifest ? ` (${manifest})` : ''}`,
          location,
          url: a.html_url,
        });
      }

      const cs = await orOn([403, 404], null, () =>
        octokit.paginate(octokit.rest.codeScanning.listAlertsForRepo, { ...r(repo), state: 'open', per_page: 100 }),
      );
      if (cs === null) disabled.codeScanning = true;
      for (const a of cs ?? []) {
        const rule = a.rule.id ?? a.rule.name ?? `alert-${a.number}`;
        const loc = a.most_recent_instance?.location;
        const where = loc?.path ? `${loc.path}${loc.start_line ? `:${loc.start_line}` : ''}` : '';
        const location = String(a.number);
        findings.push({
          id: findingId(repo, 'code-scanning', rule, location),
          repo,
          source: 'code-scanning',
          rule,
          severity: codeScanningSeverity(a.rule.security_severity_level, a.rule.severity),
          title: `${a.rule.description ?? rule}${where ? ` (${where})` : ''}`,
          location,
          url: a.html_url,
        });
      }

      const ss = await orOn([403, 404], null, () =>
        octokit.paginate(octokit.rest.secretScanning.listAlertsForRepo, {
          ...r(repo),
          state: 'open',
          hide_secret: true,
          per_page: 100,
        }),
      );
      if (ss === null) disabled.secretScanning = true;
      for (const a of ss ?? []) {
        // Never copy `a.secret` (the secret value) into a finding.
        const rule = a.secret_type ?? 'secret';
        const location = String(a.number);
        findings.push({
          id: findingId(repo, 'secret-scanning', rule, location),
          repo,
          source: 'secret-scanning',
          rule,
          severity: 'high',
          title: `Secret detected: ${a.secret_type_display_name ?? rule} (alert #${a.number})`,
          location,
          url: a.html_url,
        });
      }

      return { findings, disabled };
    },

    async hygiene(repo, defaultBranch) {
      const { data: info } = await octokit.rest.repos.get(r(repo));
      const hasBranchProtection = await orOn([403, 404], false, async () => {
        await octokit.rest.repos.getBranchProtection({ ...r(repo), branch: defaultBranch });
        return true;
      });
      const hasDependabotConfig = await anyExists(repo, ['.github/dependabot.yml', '.github/dependabot.yaml']);
      const hasSecurityMd = await anyExists(repo, ['SECURITY.md', '.github/SECURITY.md', 'docs/SECURITY.md']);
      const ssStatus = info.security_and_analysis?.secret_scanning?.status;
      return {
        hasBranchProtection,
        hasDependabotConfig,
        secretScanningEnabled: ssStatus === 'enabled' ? true : ssStatus === 'disabled' ? false : null,
        hasSecurityMd,
        isEmpty: info.size === 0,
      };
    },

    async listWorkflowFiles(repo) {
      const dir = await orOn([404], null, async () => (await octokit.rest.repos.getContent({ ...r(repo), path: '.github/workflows' })).data);
      if (!Array.isArray(dir)) return [];
      const out: { path: string; content: string }[] = [];
      for (const f of dir) {
        if (f.type !== 'file' || !/\.ya?ml$/.test(f.name)) continue;
        const { data } = await octokit.rest.repos.getContent({ ...r(repo), path: f.path });
        if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) continue;
        out.push({ path: f.path, content: Buffer.from(data.content, 'base64').toString('utf8') });
      }
      return out;
    },

    async housekeepingRuns(repo, cutoffIso) {
      const params = { ...r(repo), created: `<${cutoffIso}`, per_page: 1 };
      const { data } = await octokit.rest.actions.listWorkflowRunsForRepo(params);
      const count = data.total_count;
      if (count === 0) return { count: 0 };
      // GitHub caps `created`-filtered listings (observed: total_count 2,500); pages past 1,000 results come back 200 with an empty list.
      // So `oldestAt` is only known for up to 1,000 old runs. A 422 is tolerated too.
      const last = await orOn([422], null, async () => (await octokit.rest.actions.listWorkflowRunsForRepo({ ...params, page: count })).data);
      const oldestAt = last?.workflow_runs[0]?.created_at;
      return oldestAt === undefined ? { count } : { count, oldestAt };
    },

    async housekeepingPrs(repo, cutoffIso, max) {
      const cutoffMs = Date.parse(cutoffIso);
      const { data } = await octokit.rest.pulls.list({ ...r(repo), state: 'open', sort: 'updated', direction: 'asc', per_page: 100 });
      const stale: HousekeepingItem[] = [];
      for (const p of data) {
        // Compare as times: the cutoff may carry milliseconds, GitHub's timestamps do not.
        if (Date.parse(p.updated_at) >= cutoffMs || p.draft || p.user?.login === 'dependabot[bot]') continue;
        stale.push({ number: p.number, title: p.title, url: p.html_url, updatedAt: p.updated_at, author: p.user?.login ?? '' });
      }
      return { items: stale.slice(0, max), total: stale.length, more: data.length >= 100 };
    },

    async housekeepingIssues(repo, cutoffIso, max) {
      const cutoffMs = Date.parse(cutoffIso);
      const { data } = await octokit.rest.issues.listForRepo({ ...r(repo), state: 'open', sort: 'updated', direction: 'asc', per_page: 100 });
      const stale: HousekeepingItem[] = [];
      for (const i of data) {
        if (i.pull_request || Date.parse(i.updated_at) >= cutoffMs) continue;
        stale.push({ number: i.number, title: i.title, url: i.html_url, updatedAt: i.updated_at, author: i.user?.login ?? '' });
      }
      return { items: stale.slice(0, max), total: stale.length, more: data.length >= 100 };
    },

    async protectionAudit(repo, branch) {
      const prot = await orOn([404], null, async () => (await octokit.rest.repos.getBranchProtection({ ...r(repo), branch })).data);
      if (prot === null) return { protected: false, findings: ['no-protection'] };
      const findings: ProtectionIssue[] = [];
      if (!prot.required_pull_request_reviews) findings.push('no-required-review');
      if (!prot.required_status_checks) findings.push('no-required-checks');
      if (prot.allow_force_pushes?.enabled) findings.push('force-push-allowed');
      if (prot.allow_deletions?.enabled) findings.push('deletion-allowed');
      return { protected: true, findings };
    },

    rateRemaining() {
      return remaining;
    },

    async mergePr(repo, pr, method, sha) {
      await octokit.rest.pulls.merge({ ...r(repo), pull_number: pr, merge_method: method, ...(sha !== undefined ? { sha } : {}) });
    },

    async comment(repo, pr, body) {
      await octokit.rest.issues.createComment({ ...r(repo), issue_number: pr, body });
    },

    async closeApprovalComment(repo, pr, reason) {
      await octokit.rest.issues.createComment({
        ...r(repo),
        issue_number: pr,
        body: approvalClosedBody(reason),
      });
    },

    async deleteBranch(repo, name) {
      // Encode each path segment so spaces and other reserved characters survive, but keep `/` separators.
      const ref = name.split('/').map(encodeURIComponent).join('/');
      try {
        await octokit.request(`DELETE /repos/{owner}/{repo}/git/refs/heads/${ref}`, r(repo));
      } catch (e) {
        // Already gone (e.g. "automatically delete head branches" after a merge): the goal is met.
        const err = e as { status?: number; message?: string };
        if (err.status === 422 && /reference does not exist/i.test(err.message ?? '')) return;
        throw e;
      }
    },
  };
}
