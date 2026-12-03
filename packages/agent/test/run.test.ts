import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  findingId,
  loadConfig,
  type BranchInfo,
  type Config,
  type ConflictState,
  type EventType,
  type Finding,
  type HygieneInput,
  type PrSnapshot,
} from '@ghm/core';
import { RateLimitedError, type AlertsResult, type GitHub, type PrDetails, type RepoSummary } from '@ghm/github';
import { runAll, type RunDeps } from '../src/run.js';
import type { Emitter, ServerMeta } from '../src/emitter.js';
import type { FixResult } from '../src/fixer/fixer.js';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const HOUR = 3_600_000;
const TOKEN = 'ghp_TOPSECRETTOKEN123';
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

// ---------- fake GitHub ----------

interface RepoFixture {
  summary: Partial<RepoSummary> & { name: string };
  prs?: PrSnapshot[];
  details?: Record<number, Partial<PrDetails>>;
  logs?: string;
  branches?: BranchInfo[];
  alerts?: AlertsResult;
  hygiene?: Partial<HygieneInput>;
  workflows?: { path: string; content: string }[];
  /** Method name → error thrown when called for this repo. */
  fail?: Partial<Record<keyof GitHub, Error>>;
}

interface Call {
  op: string;
  args: unknown[];
}

function fakeGitHub(fixtures: RepoFixture[], rate: () => number = () => 5000) {
  const reads: Call[] = [];
  const writes: Call[] = [];
  const byName = new Map(fixtures.map((f) => [f.summary.name, f]));
  const get = (op: keyof GitHub, repo: string, args: unknown[]): RepoFixture => {
    reads.push({ op, args });
    const f = byName.get(repo);
    if (!f) throw new Error(`unknown repo ${repo}`);
    const err = f.fail?.[op];
    if (err) throw err;
    return f;
  };
  const write = (op: string, repo: string, args: unknown[]) => {
    const f = byName.get(repo);
    const err = f?.fail?.[op as keyof GitHub];
    if (err) throw err;
    writes.push({ op, args });
  };
  const gh: GitHub = {
    async listRepos(owner) {
      reads.push({ op: 'listRepos', args: [owner] });
      return fixtures.map((f) => ({ defaultBranch: 'main', archived: false, fork: false, empty: false, ...f.summary }));
    },
    async listDependabotPrs(repo) {
      return get('listDependabotPrs', repo, [repo]).prs ?? [];
    },
    async getPr(repo, pr) {
      const f = get('getPr', repo, [repo, pr]);
      const snap = f.prs?.find((p) => p.number === pr);
      if (!snap) throw new Error(`no pr ${pr}`);
      return { ...snap, state: 'open', merged: false, headRef: `dependabot/npm/pr-${pr}`, ...f.details?.[pr] };
    },
    async failedJobLogs(repo, pr, maxLines) {
      return get('failedJobLogs', repo, [repo, pr, maxLines]).logs ?? 'error: failed';
    },
    async listBranches(repo) {
      return get('listBranches', repo, [repo]).branches ?? [];
    },
    async listAlerts(repo) {
      return (
        get('listAlerts', repo, [repo]).alerts ?? {
          findings: [],
          disabled: { dependabot: false, codeScanning: false, secretScanning: false },
        }
      );
    },
    async hygiene(repo, defaultBranch) {
      const f = get('hygiene', repo, [repo, defaultBranch]);
      return {
        hasBranchProtection: true,
        hasDependabotConfig: true,
        secretScanningEnabled: true,
        hasSecurityMd: true,
        isEmpty: false,
        ...f.hygiene,
      };
    },
    async listWorkflowFiles(repo) {
      return get('listWorkflowFiles', repo, [repo]).workflows ?? [];
    },
    rateRemaining: () => rate(),
    async mergePr(repo, pr, method, sha) {
      write('mergePr', repo, sha === undefined ? [repo, pr, method] : [repo, pr, method, sha]);
    },
    async comment(repo, pr, body) {
      write('comment', repo, [repo, pr, body]);
    },
    async closeApprovalComment(repo, pr, reason) {
      write('closeApprovalComment', repo, [repo, pr, reason]);
    },
    async deleteBranch(repo, name) {
      write('deleteBranch', repo, [repo, name]);
    },
  };
  return { gh, reads, writes };
}

// ---------- fakes for the other deps ----------

interface Ev {
  type: EventType;
  repo: string | undefined;
  data: Record<string, unknown>;
}

function fakeEmitter() {
  const events: Ev[] = [];
  const emit: Emitter = {
    emit: (type, repo, data) => void events.push({ type, repo, data: data as Record<string, unknown> }),
    flush: async () => {},
  };
  return { emit, events };
}

const pr = (number: number, over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  number,
  title: `Bump lodash from 4.17.20 to 4.17.21`,
  body: '',
  checks: 'success',
  mergeable: true,
  conflict: false,
  mergeableState: 'clean',
  headSha: `head-${number}`,
  baseRef: 'main',
  baseSha: 'base-sha',
  foreignCommits: false,
  createdAt: '2026-01-01T00:00:00Z',
  ...over,
});

const branch = (name: string, over: Partial<BranchInfo> = {}): BranchInfo => ({
  name,
  sha: `sha-${name}`,
  protected: false,
  lastCommitAt: ago(HOUR),
  prState: 'none',
  ...over,
});

interface Setup {
  cfg?: Partial<Config> | string;
  meta?: Partial<ServerMeta>;
  fix?: FixResult;
  scanFindings?: Finding[];
  now?: () => Date;
  rate?: () => number;
  conflictFiles?: RunDeps['conflictFiles'];
}

function setup(fixtures: RepoFixture[], s: Setup = {}) {
  const { gh, reads, writes } = fakeGitHub(fixtures, s.rate);
  const { emit, events } = fakeEmitter();
  const cfg = typeof s.cfg === 'string' ? loadConfig(`owner: pierrejochem\n${s.cfg}`) : { ...loadConfig('owner: pierrejochem\ndryRun: false'), ...s.cfg };
  const meta: ServerMeta = {
    lastFixAttempt: vi.fn(async () => null),
    lastLocalScan: vi.fn(async () => ago(1 * HOUR)),
    conflictStates: vi.fn(async () => new Map<number, ConflictState>()),
    ...s.meta,
  };
  const fix = vi.fn(async () => s.fix ?? ({ status: 'pushed', sha: 'fixsha' } as FixResult));
  const scan = vi.fn(async () => s.scanFindings ?? []);
  const clonedDirs: string[] = [];
  const clone = vi.fn(async (repo: string) => {
    const dir = await mkdtemp(join(tmpdir(), `ghm-run-${repo}-`));
    clonedDirs.push(dir);
    return dir;
  });
  const conflictFiles = vi.fn(s.conflictFiles ?? (async () => ({ files: ['pnpm-lock.yaml'], truncated: false })));
  const deps: RunDeps = {
    gh,
    cfg,
    emit,
    meta,
    fix: fix as unknown as RunDeps['fix'],
    scan: scan as unknown as RunDeps['scan'],
    clone,
    conflictFiles,
    now: s.now ?? (() => NOW),
    token: TOKEN,
  };
  return { deps, events, reads, writes, fix, scan, clone, clonedDirs, meta, conflictFiles };
}

const ofType = (events: Ev[], type: EventType, repo?: string) =>
  events.filter((e) => e.type === type && (repo === undefined || e.repo === repo));
const startedRepos = (events: Ev[]) => ofType(events, 'repo.started').map((e) => e.repo);

// ---------- tests ----------

describe('runAll: repo selection', () => {
  test('skips archived and fork repos and honours exclude', async () => {
    const t = setup(
      [
        { summary: { name: 'a' } },
        { summary: { name: 'b', archived: true } },
        { summary: { name: 'c', fork: true } },
        { summary: { name: 'd' } },
      ],
      { cfg: 'dryRun: false\nrepos:\n  exclude: [d]' },
    );
    await runAll(t.deps);
    expect(startedRepos(t.events)).toEqual(['a']);
    expect(t.reads.find((r) => r.op === 'listRepos')?.args).toEqual(['pierrejochem']);
  });

  test('include limits to the listed repos, exclude still applies', async () => {
    const t = setup([{ summary: { name: 'a' } }, { summary: { name: 'b' } }, { summary: { name: 'c' } }], {
      cfg: 'dryRun: false\nrepos:\n  include: [a, c]\n  exclude: [c]',
    });
    await runAll(t.deps);
    expect(startedRepos(t.events)).toEqual(['a']);
  });

  test('include never resurrects archived or fork repos', async () => {
    const t = setup([{ summary: { name: 'a', archived: true } }, { summary: { name: 'b', fork: true } }], {
      cfg: 'dryRun: false\nrepos:\n  include: [a, b]',
    });
    await runAll(t.deps);
    expect(startedRepos(t.events)).toEqual([]);
  });
});

describe('runAll: errors and rate limits', () => {
  test('a repo whose listDependabotPrs throws gets repo.error; the next repo is still processed', async () => {
    const t = setup([
      { summary: { name: 'a' }, fail: { listDependabotPrs: new Error('boom') } },
      { summary: { name: 'b' } },
    ]);
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'repo.error', 'a')).toEqual([{ type: 'repo.error', repo: 'a', data: { message: 'boom' } }]);
    expect(ofType(t.events, 'repo.done', 'a')).toHaveLength(0);
    // The rest of repo a is aborted.
    expect(t.reads.some((r) => r.op === 'listBranches' && r.args[0] === 'a')).toBe(false);
    expect(ofType(t.events, 'repo.done', 'b')).toHaveLength(1);
    expect(res.errors).toBe(1);
    expect(ofType(t.events, 'run.finished')[0]?.data).toMatchObject({ errors: 1, rateLimited: false });
  });

  test('repo.error messages have the token scrubbed', async () => {
    const t = setup([
      { summary: { name: 'a' }, fail: { listBranches: new Error(`clone https://x-access-token:${TOKEN}@github.com failed`) } },
    ]);
    await runAll(t.deps);
    const msg = String(ofType(t.events, 'repo.error')[0]?.data.message);
    expect(msg).not.toContain(TOKEN);
    expect(msg).toContain('***');
  });

  test('rateRemaining() < 100 before a repo emits run.rate_limited and stops the loop', async () => {
    let remaining = 5000;
    const t = setup([{ summary: { name: 'a' } }, { summary: { name: 'b' } }], { rate: () => remaining });
    // Rate drops while repo a is processed.
    t.deps.gh.listWorkflowFiles = async () => {
      remaining = 99;
      return [];
    };
    const res = await runAll(t.deps);
    expect(startedRepos(t.events)).toEqual(['a']);
    expect(ofType(t.events, 'repo.done', 'a')).toHaveLength(1);
    expect(ofType(t.events, 'run.rate_limited')).toEqual([{ type: 'run.rate_limited', repo: undefined, data: { remaining: 99 } }]);
    expect(res.rateLimited).toBe(true);
    const types = t.events.map((e) => e.type);
    expect(types.at(-1)).toBe('run.finished');
    expect(ofType(t.events, 'run.finished')[0]?.data).toMatchObject({ rateLimited: true });
  });

  test('rateRemaining() exactly 100 still processes the repo', async () => {
    const t = setup([{ summary: { name: 'a' } }], { rate: () => 100 });
    const res = await runAll(t.deps);
    expect(startedRepos(t.events)).toEqual(['a']);
    expect(res.rateLimited).toBe(false);
  });

  test('a RateLimitedError inside a repo gives run.rate_limited, not repo.error, and stops the loop', async () => {
    const t = setup([
      { summary: { name: 'a' }, fail: { listBranches: new RateLimitedError('GitHub rate limit exhausted', 120) } },
      { summary: { name: 'b' } },
    ]);
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'repo.error')).toHaveLength(0);
    expect(ofType(t.events, 'run.rate_limited')).toHaveLength(1);
    expect(startedRepos(t.events)).toEqual(['a']);
    expect(res).toMatchObject({ rateLimited: true, errors: 0 });
    // The interrupted repo is closed with repo.done before run.rate_limited.
    const types = t.events.map((e) => `${e.type}:${e.repo ?? ''}`);
    expect(types.slice(-3)).toEqual(['repo.done:a', 'run.rate_limited:', 'run.finished:']);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data).toMatchObject({ status: 'pending', rateLimited: true });
  });

  test('a RateLimitedError thrown by a write (mergePr) also stops the loop', async () => {
    const t = setup([
      { summary: { name: 'a' }, prs: [pr(1)], fail: { mergePr: new RateLimitedError('secondary rate limit') } },
      { summary: { name: 'b' } },
    ]);
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'repo.error')).toHaveLength(0);
    expect(res.rateLimited).toBe(true);
    expect(startedRepos(t.events)).toEqual(['a']);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data).toMatchObject({ status: 'pending', rateLimited: true });
  });

  test('a RateLimitedError from listRepos gives run.rate_limited and run.finished', async () => {
    const t = setup([]);
    t.deps.gh.listRepos = async () => {
      throw new RateLimitedError('rate limit');
    };
    const res = await runAll(t.deps);
    expect(res.rateLimited).toBe(true);
    expect(t.events.map((e) => e.type)).toEqual(['run.started', 'run.rate_limited', 'run.finished']);
    expect(ofType(t.events, 'run.finished')[0]?.data).toMatchObject({ rateLimited: true, errors: 0 });
  });
});

describe('runAll: dependabot module', () => {
  test('the configured mergeMethod is used', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1)] }], { cfg: 'dryRun: false\ndependabot: {mergeMethod: rebase}' });
    await runAll(t.deps);
    expect(t.writes).toEqual([{ op: 'mergePr', args: ['a', 1, 'rebase', 'head-1'] }]);
  });

  test('a PR younger than minReleaseAgeHours is pending too-new, not merged', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { createdAt: ago(HOUR) })] }], { cfg: 'dryRun: false\ndependabot: {minReleaseAgeHours: 72}' });
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toMatchObject({ pr: 1, reason: 'too-new' });
  });

  test('a dependency override with no autoMergeTypes sends a green minor to approval', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { title: 'Bump vite from 5.1.0 to 5.4.2' })] }], {
      cfg: 'dryRun: false\ndependabot: {overrides: [{dependency: vite, autoMergeTypes: []}]}',
    });
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'approval.requested')[0]?.data).toMatchObject({ pr: 1, reason: 'major' });
  });

  test('green patch PR is squash-merged (pinned to the head sha) and pr.merged emitted', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1)] }]);
    const res = await runAll(t.deps);
    expect(t.writes).toEqual([{ op: 'mergePr', args: ['a', 1, 'squash', 'head-1'] }]);
    expect(ofType(t.events, 'pr.merged')[0]?.data).toEqual({ pr: 1, title: pr(1).title });
    expect(res.merged).toBe(1);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data).toEqual({ status: 'ok', merged: 1, approvals: 0, fixes: 0, branchesDeleted: 0 });
  });

  test('major PR requests approval and is never merged', async () => {
    const title = 'Bump react from 17.0.2 to 18.0.0';
    const t = setup([{ summary: { name: 'a' }, prs: [pr(2, { title })] }]);
    const res = await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'approval.requested')[0]?.data).toEqual({
      pr: 2,
      title,
      url: 'https://github.com/pierrejochem/a/pull/2',
      reason: 'major',
    });
    expect(res.approvals).toBe(1);
    expect(ofType(t.events, 'repo.done')[0]?.data.status).toBe('pending');
  });

  test('pending checks emit pr.pending with reason checks', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(3, { checks: 'pending' })] }]);
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 3, title: pr(3).title, reason: 'checks' });
    expect(ofType(t.events, 'repo.done')[0]?.data.status).toBe('pending');
  });

  test('fix cooldown: lastFixAttempt 2h ago → no fix call, pr.pending reason cooldown', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(5, { checks: 'failure' })] }], {
      meta: { lastFixAttempt: vi.fn(async () => ago(2 * HOUR)) },
    });
    await runAll(t.deps);
    expect(t.fix).not.toHaveBeenCalled();
    expect(t.meta.lastFixAttempt).toHaveBeenCalledWith('a', 5);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 5, title: pr(5).title, reason: 'cooldown' });
  });

  test('fix attempt older than the cooldown runs the fixer', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(5, { checks: 'failure' })] }], {
      meta: { lastFixAttempt: vi.fn(async () => ago(25 * HOUR)) },
    });
    await runAll(t.deps);
    expect(t.fix).toHaveBeenCalledTimes(1);
  });

  test('fixed PR → pr.fix_pushed + approval.requested ai-fix, never mergePr', async () => {
    const title = 'Bump lodash from 4.17.20 to 4.17.21';
    const t = setup([
      {
        summary: { name: 'a' },
        prs: [pr(6, { checks: 'failure', title })],
        details: { 6: { headRef: 'dependabot/npm_and_yarn/lodash-4.17.21' } },
        logs: 'TS2345',
      },
    ]);
    const res = await runAll(t.deps);
    expect(t.reads.find((r) => r.op === 'failedJobLogs')?.args).toEqual(['a', 6, 300]);
    expect(t.fix).toHaveBeenCalledWith({
      repo: 'a',
      owner: 'pierrejochem',
      pr: 6,
      headRef: 'dependabot/npm_and_yarn/lodash-4.17.21',
      title,
      logs: 'TS2345',
      workDir: '/work/fix',
      token: TOKEN,
      timeoutMs: 15 * 60_000,
      maxTurns: 40,
      dryRun: false,
    });
    expect(ofType(t.events, 'pr.fix_pushed')[0]?.data).toEqual({ pr: 6, sha: 'fixsha' });
    expect(ofType(t.events, 'approval.requested')[0]?.data).toEqual({
      pr: 6,
      title,
      url: 'https://github.com/pierrejochem/a/pull/6',
      reason: 'ai-fix',
    });
    expect(t.writes.filter((w) => w.op === 'mergePr')).toEqual([]);
    expect(res).toMatchObject({ fixes: 1, approvals: 1, merged: 0 });
    expect(ofType(t.events, 'repo.done')[0]?.data.status).toBe('pending');
  });

  test('failed fix → pr.fix_failed and repo status failing', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(7, { checks: 'failure' })] }], {
      fix: { status: 'no-change', summary: 'could not fix' },
    });
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'pr.fix_failed')[0]?.data).toEqual({ pr: 7, status: 'no-change', summary: 'could not fix' });
    expect(ofType(t.events, 'approval.requested')).toHaveLength(0);
    expect(res.fixes).toBe(0);
    expect(ofType(t.events, 'repo.done')[0]?.data.status).toBe('failing');
  });

  test('fixWorkDir dep overrides the fixer work dir', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(8, { checks: 'failure' })] }]);
    await runAll({ ...t.deps, fixWorkDir: '/tmp/x/fix' });
    expect(t.fix.mock.calls[0]).toBeDefined();
    expect((t.fix.mock.calls[0] as unknown[])[0]).toMatchObject({ workDir: '/tmp/x/fix' });
  });
});

describe('runAll: dry run', () => {
  test('with cfg.dryRun no write reaches GitHub and action.would_* is emitted', async () => {
    const t = setup(
      [
        {
          summary: { name: 'a' },
          prs: [pr(1), pr(2, { conflict: true, mergeable: false, mergeableState: 'dirty' })],
          branches: [branch('old', { prState: 'merged' })],
        },
      ],
      { cfg: 'dryRun: true' },
    );
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'action.would_merge')).toEqual([
      { type: 'action.would_merge', repo: 'a', data: { pr: 1, method: 'squash', sha: 'head-1' } },
    ]);
    expect(ofType(t.events, 'action.would_comment')[0]?.data).toMatchObject({ pr: 2, body: '@dependabot rebase' });
    // The stuck PR is still reported; the stored step does not advance in dry run.
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ pr: 2, step: 0 });
    expect(ofType(t.events, 'action.would_delete_branch')[0]?.data).toEqual({ branch: 'old' });
    expect(ofType(t.events, 'run.started')[0]?.data).toEqual({ dryRun: true });
    // The would_* events are the record: no outcome events, nothing counted.
    expect(ofType(t.events, 'pr.merged')).toEqual([]);
    expect(ofType(t.events, 'pr.rebase_requested')).toEqual([]);
    expect(ofType(t.events, 'branch.deleted')).toEqual([]);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data).toEqual({ status: 'pending', merged: 0, approvals: 0, fixes: 0, branchesDeleted: 0 });
    expect(ofType(t.events, 'run.finished')[0]?.data).toMatchObject({ merged: 0, branchesDeleted: 0 });
  });

  test('dry-run fix → action.would_push_fix, not pr.fix_failed; repo status unaffected', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(3, { checks: 'failure' })] }], {
      cfg: 'dryRun: true',
      fix: { status: 'no-change', summary: 'dry-run: Updated the call site.' },
    });
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'action.would_push_fix')).toEqual([
      { type: 'action.would_push_fix', repo: 'a', data: { pr: 3, summary: 'dry-run: Updated the call site.' } },
    ]);
    expect(ofType(t.events, 'pr.fix_failed')).toEqual([]);
    expect(ofType(t.events, 'pr.fix_pushed')).toEqual([]);
    expect(res.fixes).toBe(0);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data.status).toBe('ok');
  });

  test('claudeOAuthToken dep is passed to the fixer', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(3, { checks: 'failure' })] }]);
    await runAll({ ...t.deps, claudeOAuthToken: 'oauth-x' });
    expect((t.fix.mock.calls[0] as unknown[])[0]).toMatchObject({ claudeOAuthToken: 'oauth-x' });
  });

  test('dryRun is passed to the fixer', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(3, { checks: 'failure' })] }], { cfg: 'dryRun: true' });
    await runAll(t.deps);
    expect((t.fix.mock.calls[0] as unknown[])[0]).toMatchObject({ dryRun: true });
  });
});

describe('runAll: branch module', () => {
  test('deletes merged and stale branches, keeps default, protected, kept and open-PR branches', async () => {
    const t = setup([
      {
        summary: { name: 'a' },
        branches: [
          branch('main', { prState: 'merged' }),
          branch('feat/done', { prState: 'merged' }),
          branch('feat/old', { lastCommitAt: ago(100 * 24 * HOUR) }),
          branch('feat/old-open', { lastCommitAt: ago(100 * 24 * HOUR), prState: 'open' }),
          branch('prot', { protected: true, prState: 'merged' }),
          branch('release/1.0', { prState: 'merged' }),
          branch('feat/fresh'),
        ],
      },
    ]);
    const res = await runAll(t.deps);
    expect(t.writes).toEqual([
      { op: 'deleteBranch', args: ['a', 'feat/done'] },
      { op: 'deleteBranch', args: ['a', 'feat/old'] },
    ]);
    expect(ofType(t.events, 'branch.deleted').map((e) => e.data)).toEqual([
      { name: 'feat/done', sha: 'sha-feat/done', reason: 'merged' },
      { name: 'feat/old', sha: 'sha-feat/old', reason: 'stale' },
    ]);
    expect(res.branchesDeleted).toBe(2);
  });

  test('defaultBranch "" skips the branch module and the branch protection check', async () => {
    const t = setup([
      { summary: { name: 'a', defaultBranch: '' }, branches: [branch('feat/done', { prState: 'merged' })] },
    ], { meta: { lastLocalScan: vi.fn(async () => null) } });
    await runAll(t.deps);
    expect(t.reads.some((r) => r.op === 'listBranches')).toBe(false);
    expect(t.reads.some((r) => r.op === 'hygiene')).toBe(false);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'repo.error')).toHaveLength(0);
    const findings = ofType(t.events, 'repo.findings')[0]?.data.findings as Finding[];
    expect(findings.map((f) => f.rule).sort()).toEqual(['no-dependabot-config', 'no-security-md']);
    // No default branch to clone: no local scan.
    expect(t.clone).not.toHaveBeenCalled();
  });
});

describe('runAll: security module', () => {
  test('emits one repo.findings with workflow, hygiene and alert findings; sources list checked sources', async () => {
    const alert: Finding = {
      id: findingId('a', 'code-scanning', 'js/xss', '1'),
      repo: 'a',
      source: 'code-scanning',
      rule: 'js/xss',
      severity: 'high',
      title: 'XSS',
      location: '1',
    };
    const t = setup([
      {
        summary: { name: 'a' },
        alerts: { findings: [alert], disabled: { dependabot: false, codeScanning: false, secretScanning: true } },
        hygiene: { hasSecurityMd: false },
        workflows: [{ path: '.github/workflows/ci.yml', content: 'on: push\npermissions: write-all\njobs: {}\n' }],
      },
    ]);
    await runAll(t.deps);
    const rf = ofType(t.events, 'repo.findings');
    expect(rf).toHaveLength(1);
    const data = rf[0]!.data as { sources: string[]; findings: Finding[] };
    expect([...data.sources].sort()).toEqual(['code-scanning', 'dependabot-alert', 'hygiene', 'workflow']);
    expect(data.findings.map((f) => `${f.source}:${f.rule}`).sort()).toEqual([
      'code-scanning:js/xss',
      'hygiene:no-security-md',
      'workflow:permissions-broad',
    ]);
    expect(t.reads.find((r) => r.op === 'hygiene')?.args).toEqual(['a', 'main']);
  });

  test('dependabot alerts disabled → hygiene finding dependabot-alerts-disabled, source omitted', async () => {
    const t = setup([
      {
        summary: { name: 'a' },
        alerts: { findings: [], disabled: { dependabot: true, codeScanning: true, secretScanning: true } },
      },
    ]);
    await runAll(t.deps);
    const data = ofType(t.events, 'repo.findings')[0]!.data as { sources: string[]; findings: Finding[] };
    expect([...data.sources].sort()).toEqual(['hygiene', 'workflow']);
    expect(data.findings).toEqual([
      {
        id: findingId('a', 'hygiene', 'dependabot-alerts-disabled', 'dependabot-alerts-disabled'),
        repo: 'a',
        source: 'hygiene',
        rule: 'dependabot-alerts-disabled',
        severity: 'medium',
        title: 'Dependabot alerts are disabled',
        location: 'dependabot-alerts-disabled',
      },
    ]);
  });

  test('lastLocalScan 1h ago → scan not called and sources exclude trivy/gitleaks/osv', async () => {
    const t = setup([{ summary: { name: 'a' } }], { meta: { lastLocalScan: vi.fn(async () => ago(HOUR)) } });
    await runAll(t.deps);
    expect(t.scan).not.toHaveBeenCalled();
    expect(t.clone).not.toHaveBeenCalled();
    const sources = ofType(t.events, 'repo.findings')[0]!.data.sources as string[];
    for (const s of ['trivy', 'gitleaks', 'osv']) expect(sources).not.toContain(s);
  });

  test('due local scan clones the default branch, scans, adds sources and removes the clone', async () => {
    const scanFinding: Finding = {
      id: findingId('a', 'gitleaks', 'aws-key', 'x.env:1'),
      repo: 'a',
      source: 'gitleaks',
      rule: 'aws-key',
      severity: 'high',
      title: 'AWS key',
      location: 'x.env:1',
    };
    const t = setup([{ summary: { name: 'a', defaultBranch: 'trunk' } }], {
      meta: { lastLocalScan: vi.fn(async () => ago(25 * HOUR)) },
      scanFindings: [scanFinding],
    });
    await runAll(t.deps);
    expect(t.clone).toHaveBeenCalledWith('a', 'trunk');
    expect(t.scan).toHaveBeenCalledWith(t.clonedDirs[0], 'a');
    expect(existsSync(t.clonedDirs[0]!)).toBe(false);
    const data = ofType(t.events, 'repo.findings')[0]!.data as { sources: string[]; findings: Finding[] };
    expect(data.sources).toEqual(expect.arrayContaining(['trivy', 'gitleaks', 'osv']));
    expect(data.findings).toContainEqual(scanFinding);
  });

  test('a failed scanner is left out of sources; the others stay', async () => {
    const trivyErr: Finding = {
      id: findingId('a', 'trivy', 'scanner-error'),
      repo: 'a',
      source: 'trivy',
      rule: 'scanner-error',
      severity: 'low',
      title: 'trivy exited with code 2',
    };
    const t = setup([{ summary: { name: 'a' } }], { meta: { lastLocalScan: vi.fn(async () => null) }, scanFindings: [trivyErr] });
    await runAll(t.deps);
    const data = ofType(t.events, 'repo.findings')[0]!.data as { sources: string[]; findings: Finding[] };
    expect(data.sources).not.toContain('trivy');
    expect(data.sources).toEqual(expect.arrayContaining(['gitleaks', 'osv']));
    expect(data.findings).toContainEqual(trivyErr);
  });

  test('clone failure keeps the other findings, omits scanner sources and continues the repo', async () => {
    const t = setup(
      [{ summary: { name: 'a' }, hygiene: { hasSecurityMd: false } }, { summary: { name: 'b' } }],
      { meta: { lastLocalScan: vi.fn(async () => null) } },
    );
    t.clone.mockRejectedValueOnce(new Error('git clone failed with exit code 128'));
    await runAll(t.deps);
    expect(t.scan).toHaveBeenCalledTimes(1); // only repo b
    expect(ofType(t.events, 'repo.error')).toEqual([]);
    const data = ofType(t.events, 'repo.findings', 'a')[0]!.data as { sources: string[]; findings: Finding[] };
    for (const s of ['trivy', 'gitleaks', 'osv']) expect(data.sources).not.toContain(s);
    expect([...data.sources].sort()).toEqual(['code-scanning', 'dependabot-alert', 'hygiene', 'secret-scanning', 'workflow']);
    expect(data.findings.map((f) => f.rule)).toEqual(['no-security-md']);
    expect(data.findings.some((f) => f.rule === 'scanner-error')).toBe(false);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data.status).toBe('ok');
  });

  test('the clone is removed even when the scan throws', async () => {
    const t = setup([{ summary: { name: 'a' } }], { meta: { lastLocalScan: vi.fn(async () => null) } });
    t.scan.mockRejectedValueOnce(new Error('scan exploded'));
    await runAll(t.deps);
    expect(existsSync(t.clonedDirs[0]!)).toBe(false);
    expect(ofType(t.events, 'repo.error', 'a')).toHaveLength(1);
  });

  test('no new local scans after the run has been going for more than 60 minutes', async () => {
    let calls = 0;
    // First call fixes the run start; every later call is 61 minutes on.
    const now = () => (calls++ === 0 ? NOW : new Date(NOW.getTime() + 61 * 60_000));
    const t = setup([{ summary: { name: 'a' } }], { meta: { lastLocalScan: vi.fn(async () => null) }, now });
    await runAll(t.deps);
    expect(t.scan).not.toHaveBeenCalled();
    expect(t.clone).not.toHaveBeenCalled();
    const sources = ofType(t.events, 'repo.findings')[0]!.data.sources as string[];
    expect(sources).not.toContain('trivy');
  });

  test('scans still start at 59 minutes into the run', async () => {
    let calls = 0;
    const now = () => (calls++ === 0 ? NOW : new Date(NOW.getTime() + 59 * 60_000));
    const t = setup([{ summary: { name: 'a' } }], { meta: { lastLocalScan: vi.fn(async () => null) }, now });
    await runAll(t.deps);
    expect(t.scan).toHaveBeenCalledTimes(1);
  });

  test('empty repo: no repo.error, hygiene findings only, no scan', async () => {
    const t = setup(
      [{ summary: { name: 'e', empty: true }, hygiene: { isEmpty: true, hasDependabotConfig: false, hasSecurityMd: false, hasBranchProtection: false } }],
      { meta: { lastLocalScan: vi.fn(async () => null) } },
    );
    await runAll(t.deps);
    expect(ofType(t.events, 'repo.error')).toHaveLength(0);
    expect(ofType(t.events, 'repo.done', 'e')[0]?.data.status).toBe('ok');
    const findings = ofType(t.events, 'repo.findings')[0]!.data.findings as Finding[];
    expect(findings.every((f) => f.source === 'hygiene')).toBe(true);
    expect(findings.map((f) => f.rule).sort()).toEqual(['no-dependabot-config', 'no-security-md']);
    expect(t.scan).not.toHaveBeenCalled();
    expect(t.reads.some((r) => r.op === 'listBranches')).toBe(false);
  });
});

describe('runAll: event order', () => {
  test('run.started/run.finished bracket everything; each repo is repo.started … repo.done', async () => {
    const t = setup([
      { summary: { name: 'a' }, prs: [pr(1)], branches: [branch('x', { prState: 'merged' })] },
      { summary: { name: 'b' }, fail: { listAlerts: new Error('nope') } },
      { summary: { name: 'c' } },
    ]);
    const res = await runAll(t.deps);
    const ev = t.events;
    expect(ev[0]).toEqual({ type: 'run.started', repo: undefined, data: { dryRun: false } });
    expect(ev.at(-1)).toEqual({
      type: 'run.finished',
      repo: undefined,
      data: { merged: 1, approvals: 0, fixes: 0, branchesDeleted: 1, errors: 1, rateLimited: false },
    });
    expect(res).toEqual({ merged: 1, approvals: 0, fixes: 0, branchesDeleted: 1, errors: 1, rateLimited: false });

    for (const repo of ['a', 'b', 'c']) {
      const idx = ev.map((e, i) => (e.repo === repo ? i : -1)).filter((i) => i >= 0);
      const types = idx.map((i) => ev[i]!.type);
      expect(types[0]).toBe('repo.started');
      expect(types.at(-1)).toBe(repo === 'b' ? 'repo.error' : 'repo.done');
      // Contiguous: repos never interleave.
      expect(idx.at(-1)! - idx[0]! + 1).toBe(idx.length);
    }
    expect(ev.filter((e) => e.repo === 'a').map((e) => e.type)).toEqual([
      'repo.started',
      'repo.dependabot_prs',
      'pr.merged',
      'branch.deleted',
      'repo.findings',
      'repo.done',
    ]);
  });

  test('listRepos failure propagates (main treats it as fatal)', async () => {
    const t = setup([]);
    t.deps.gh.listRepos = async () => {
      throw new Error('Bad credentials');
    };
    await expect(runAll(t.deps)).rejects.toThrow('Bad credentials');
    expect(t.events.map((e) => e.type)).toEqual(['run.started', 'run.finished']);
    expect(ofType(t.events, 'run.finished')[0]?.data).toEqual({
      merged: 0,
      approvals: 0,
      fixes: 0,
      branchesDeleted: 0,
      errors: 1,
      rateLimited: false,
    });
  });
});

describe('runAll: final fix wave', () => {
  const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

  // C1
  test('green patch PR with a foreign (fixer) commit → approval.requested ai-fix, never merged or re-fixed', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { foreignCommits: true })] }]);
    const res = await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(t.fix).not.toHaveBeenCalled();
    expect(ofType(t.events, 'approval.requested')[0]?.data).toEqual({
      pr: 1,
      title: pr(1).title,
      url: 'https://github.com/pierrejochem/a/pull/1',
      reason: 'ai-fix',
    });
    expect(ofType(t.events, 'pr.merged')).toEqual([]);
    expect(res).toMatchObject({ merged: 0, approvals: 1 });
  });

  test('a 409 from the sha-pinned merge (head moved) → pr.pending head moved, not repo.error', async () => {
    const t = setup([
      { summary: { name: 'a' }, prs: [pr(1)], fail: { mergePr: httpError(409, 'Head branch was modified') } },
    ]);
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'repo.error')).toEqual([]);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'head moved' });
    expect(ofType(t.events, 'pr.merged')).toEqual([]);
    expect(res).toMatchObject({ merged: 0, errors: 0 });
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data.status).toBe('pending');
  });

  // I1
  test('green PR with mergeable_state blocked → pr.pending blocked, no merge attempt', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { mergeableState: 'blocked' })] }]);
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'blocked' });
  });

  test('one PR write failure → pr.pending error (token scrubbed); next PR, branches and security still run', async () => {
    const major = 'Bump react from 17.0.2 to 18.0.0';
    const t = setup([
      {
        summary: { name: 'a' },
        prs: [pr(1), pr(2, { title: major })],
        branches: [branch('feat/done', { prState: 'merged' })],
        fail: { mergePr: httpError(405, `Base branch policy prohibits the merge (token ${TOKEN})`) },
      },
    ]);
    const res = await runAll(t.deps);
    expect(ofType(t.events, 'repo.error')).toEqual([]);
    const pending = ofType(t.events, 'pr.pending')[0]?.data;
    expect(pending).toMatchObject({ pr: 1, title: pr(1).title, reason: 'error' });
    expect(String(pending?.message)).toContain('Base branch policy prohibits the merge');
    expect(String(pending?.message)).not.toContain(TOKEN);
    expect(ofType(t.events, 'approval.requested')[0]?.data).toMatchObject({ pr: 2, reason: 'major' });
    expect(t.writes).toContainEqual({ op: 'deleteBranch', args: ['a', 'feat/done'] });
    expect(ofType(t.events, 'repo.findings', 'a')).toHaveLength(1);
    expect(ofType(t.events, 'repo.done', 'a')[0]?.data.status).toBe('pending');
    expect(res.errors).toBe(0);
  });

  test('a read failure while preparing a fix is per-PR too', async () => {
    const t = setup([
      { summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' }), pr(2, { title: 'Bump react from 17.0.2 to 18.0.0' })], fail: { failedJobLogs: new Error('logs gone') } },
    ]);
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'error', message: 'logs gone' });
    expect(ofType(t.events, 'approval.requested')).toHaveLength(1);
    expect(ofType(t.events, 'repo.error')).toEqual([]);
  });

  // I2
  test('no new fixes once the run is older than 45 minutes → pr.pending time budget', async () => {
    let calls = 0;
    const now = () => (calls++ === 0 ? NOW : new Date(NOW.getTime() + 46 * 60_000));
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' })] }], { now });
    await runAll(t.deps);
    expect(t.fix).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'time budget' });
  });

  test('fixes still start 44 minutes into the run', async () => {
    let calls = 0;
    const now = () => (calls++ === 0 ? NOW : new Date(NOW.getTime() + 44 * 60_000));
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' })] }], { now });
    await runAll(t.deps);
    expect(t.fix).toHaveBeenCalledTimes(1);
  });

  test('repo order rotates by run (2-hour slot since epoch mod N)', async () => {
    const fixtures = [{ summary: { name: 'a' } }, { summary: { name: 'b' } }, { summary: { name: 'c' } }];
    const orderAt = async (offsetHours: number) => {
      const t = setup(fixtures, { now: () => new Date(NOW.getTime() + offsetHours * HOUR) });
      await runAll(t.deps);
      return startedRepos(t.events);
    };
    // NOW is slot 249426, which is 0 mod 3.
    expect(await orderAt(0)).toEqual(['a', 'b', 'c']);
    expect(await orderAt(1)).toEqual(['a', 'b', 'c']);
    expect(await orderAt(2)).toEqual(['b', 'c', 'a']);
    expect(await orderAt(4)).toEqual(['c', 'a', 'b']);
    expect(await orderAt(6)).toEqual(['a', 'b', 'c']);
  });

  // I4
  test('fixer.enabled false → pr.pending fixer disabled, fixer never called', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' })] }], { cfg: 'dryRun: false\nfixer:\n  enabled: false' });
    await runAll(t.deps);
    expect(t.fix).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'fixer disabled' });
    expect(ofType(t.events, 'approval.requested')).toEqual([]);
  });

  test('fixer.repos allow-list: fixer runs only there; elsewhere pr.pending fixer disabled', async () => {
    const t = setup(
      [
        { summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' })] },
        { summary: { name: 'b' }, prs: [pr(2, { checks: 'failure' })] },
      ],
      { cfg: 'dryRun: false\nfixer:\n  repos: [b]' },
    );
    await runAll(t.deps);
    expect(t.fix).toHaveBeenCalledTimes(1);
    expect((t.fix.mock.calls[0] as unknown[])[0]).toMatchObject({ repo: 'b', pr: 2 });
    expect(ofType(t.events, 'pr.pending', 'a')[0]?.data).toEqual({ pr: 1, title: pr(1).title, reason: 'fixer disabled' });
  });

  test('extraSecrets (EVENT_TOKEN) reach the fixer and are scrubbed from error messages', async () => {
    const EV = 'evt_SECRET_456';
    const t = setup([
      { summary: { name: 'a' }, prs: [pr(1, { checks: 'failure' })] },
      { summary: { name: 'b' }, fail: { listBranches: new Error(`boom ${EV}`) } },
    ]);
    await runAll({ ...t.deps, extraSecrets: [EV] });
    expect((t.fix.mock.calls[0] as unknown[])[0]).toMatchObject({ extraSecrets: [EV] });
    const msg = String(ofType(t.events, 'repo.error', 'b')[0]?.data.message);
    expect(msg).not.toContain(EV);
    expect(msg).toContain('***');
  });
});

describe('runAll: conflict ladder', () => {
  const SINCE = '2026-11-27T00:00:00.000Z';
  const dirty = (n: number, over: Partial<PrSnapshot> = {}) => pr(n, { conflict: true, mergeable: false, mergeableState: 'dirty', ...over });
  const stored = (step: 0 | 1 | 2 | 3, over: Partial<ConflictState> = {}): ConflictState => ({
    stuckSince: SINCE,
    step,
    stepAt: step === 0 ? null : SINCE,
    headSha: 'head-4',
    baseSha: 'base-sha',
    files: ['stored.json'],
    ...over,
  });
  /** Server state for PR 4 (null = not stuck). */
  const states = (st: ConflictState | null | 'unavailable') => vi.fn(async () => (st === 'unavailable' ? st : new Map(st ? [[4, st]] : [])));
  const withState = (st: ConflictState | null | 'unavailable') => ({ meta: { conflictStates: states(st) } });
  const URL4 = 'https://github.com/pierrejochem/a/pull/4';

  test('the ladder state is read once per repo, and not at all without Dependabot PRs', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4), pr(5), pr(6)] }, { summary: { name: 'b' } }]);
    await runAll(t.deps);
    expect(t.meta.conflictStates).toHaveBeenCalledTimes(1);
    expect(t.meta.conflictStates).toHaveBeenCalledWith('a');
  });

  test('a reused file list keeps the stored truncation flag', async () => {
    const files = Array.from({ length: 200 }, (_, i) => `f${i}`);
    const exact = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(1 * HOUR), files })));
    await runAll(exact.deps);
    expect(ofType(exact.events, 'pr.conflict')[0]?.data).not.toHaveProperty('filesTruncated');
    const cut = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(1 * HOUR), files, filesTruncated: true })));
    await runAll(cut.deps);
    expect(ofType(cut.events, 'pr.conflict')[0]?.data).toMatchObject({ filesTruncated: true });
  });

  test('the open Dependabot PR numbers are reported before any PR is handled', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4), pr(7)] }]);
    await runAll(t.deps);
    expect(ofType(t.events, 'repo.dependabot_prs')[0]?.data).toEqual({ prs: [4, 7] });
    const types = t.events.map((e) => e.type);
    expect(types.indexOf('repo.dependabot_prs')).toBeLessThan(types.indexOf('pr.conflict'));
  });

  test('newly dirty PR: pr.conflict with files first, then @dependabot rebase once', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }]);
    await runAll(t.deps);
    expect(t.conflictFiles).toHaveBeenCalledWith('a', 'dependabot/npm/pr-4', 'main');
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toEqual({
      pr: 4, title: pr(4).title, url: URL4, state: 'dirty', files: ['pnpm-lock.yaml'], step: 0,
      stuckSince: NOW.toISOString(), nextStep: null, nextStepAt: null, headSha: 'head-4', baseSha: 'base-sha',
    });
    expect(t.writes).toEqual([{ op: 'comment', args: ['a', 4, '@dependabot rebase'] }]);
    expect(ofType(t.events, 'pr.rebase_requested')[0]?.data).toEqual({ pr: 4, command: 'rebase' });
    const types = t.events.map((e) => e.type);
    expect(types.indexOf('pr.conflict')).toBeLessThan(types.indexOf('pr.rebase_requested'));
    expect(ofType(t.events, 'repo.done')[0]?.data.status).toBe('pending');
  });

  test('step 1 before 24h waits and reports the next step', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(3 * HOUR) })));
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ step: 1, nextStep: 'recreate', nextStepAt: new Date(NOW.getTime() + 21 * HOUR).toISOString() });
  });

  test('step 1 after 24h comments @dependabot recreate', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(25 * HOUR) })));
    await runAll(t.deps);
    expect(t.writes).toEqual([{ op: 'comment', args: ['a', 4, '@dependabot recreate'] }]);
    expect(ofType(t.events, 'pr.rebase_requested')[0]?.data).toEqual({ pr: 4, command: 'recreate' });
  });

  test('step 2 after 48h runs the conflict fix and requests conflict-fix approval', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(2, { stuckSince: ago(49 * HOUR) })));
    await runAll(t.deps);
    expect(t.fix).toHaveBeenCalledWith(expect.objectContaining({ pr: 4, mode: 'conflict', baseRef: 'main', headRef: 'dependabot/npm/pr-4', logs: '' }));
    expect(ofType(t.events, 'pr.fix_pushed')[0]?.data).toEqual({ pr: 4, sha: 'fixsha', kind: 'conflict' });
    expect(ofType(t.events, 'approval.requested')[0]?.data).toEqual({ pr: 4, title: pr(4).title, url: URL4, reason: 'conflict-fix' });
    expect(t.writes).toEqual([]);
  });

  test('a failed conflict fix emits pr.fix_failed with kind conflict', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], { ...withState(stored(2, { stuckSince: ago(49 * HOUR) })), fix: { status: 'error', summary: 'nope' } });
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.fix_failed')[0]?.data).toEqual({ pr: 4, status: 'error', summary: 'nope', kind: 'conflict' });
    expect(ofType(t.events, 'approval.requested')).toEqual([]);
  });

  test('step 3 fix is gated by the fixer settings, and pr.conflict says why', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], { ...withState(stored(2, { stuckSince: ago(49 * HOUR) })), cfg: 'dryRun: false\nfixer: {enabled: false}' });
    await runAll(t.deps);
    expect(t.fix).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ pr: 4, blocked: 'fixer disabled' });
    expect(ofType(t.events, 'pr.pending')[0]?.data).toMatchObject({ pr: 4, reason: 'fixer disabled' });
  });

  test('an unblocked fix carries no blocked field and checks the cooldown once', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(2, { stuckSince: ago(49 * HOUR) })));
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.conflict')[0]?.data).not.toHaveProperty('blocked');
    expect(t.meta.lastFixAttempt).toHaveBeenCalledTimes(1);
    expect(t.fix).toHaveBeenCalledOnce();
  });

  test('still stuck at step 3: the fix is retried only after the fixer cooldown', async () => {
    const recent = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], {
      meta: { conflictStates: states(stored(3)), lastFixAttempt: vi.fn(async () => ago(2 * HOUR)) },
    });
    await runAll(recent.deps);
    expect(recent.fix).not.toHaveBeenCalled();
    expect(ofType(recent.events, 'pr.pending')[0]?.data).toMatchObject({ pr: 4, reason: 'cooldown' });
    const old = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], {
      meta: { conflictStates: states(stored(3)), lastFixAttempt: vi.fn(async () => ago(25 * HOUR)) },
    });
    await runAll(old.deps);
    expect(old.fix).toHaveBeenCalledWith(expect.objectContaining({ mode: 'conflict' }));
  });

  test('a dirty PR with foreign commits goes straight to the conflict fix', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4, { foreignCommits: true })] }]);
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(t.fix).toHaveBeenCalledWith(expect.objectContaining({ mode: 'conflict' }));
  });

  test('behind PR: no test merge, files []', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(4, { mergeableState: 'behind' })] }]);
    await runAll(t.deps);
    expect(t.conflictFiles).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ state: 'behind', files: [] });
    expect(t.writes).toEqual([{ op: 'comment', args: ['a', 4, '@dependabot rebase'] }]);
  });

  test('unchanged head and base reuse the stored files', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(1 * HOUR) })));
    await runAll(t.deps);
    expect(t.conflictFiles).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ files: ['stored.json'] });
  });

  test('a moved head re-runs the test merge', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState(stored(1, { stuckSince: ago(1 * HOUR), headSha: 'old' })));
    await runAll(t.deps);
    expect(t.conflictFiles).toHaveBeenCalledOnce();
  });

  test('a merge-tree failure still advances the ladder, with a scrubbed filesError', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], {
      conflictFiles: async () => {
        throw new Error(`clone failed for x-access-token:${TOKEN}@github.com`);
      },
    });
    await runAll(t.deps);
    const d = ofType(t.events, 'pr.conflict')[0]?.data as { files: unknown; filesError: string };
    expect(d.files).toBeNull();
    expect(d.filesError).not.toContain(TOKEN);
    expect(t.writes).toEqual([{ op: 'comment', args: ['a', 4, '@dependabot rebase'] }]);
  });

  test('truncated file lists are flagged', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], { conflictFiles: async () => ({ files: ['a'], truncated: true }) });
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.conflict')[0]?.data).toMatchObject({ files: ['a'], filesTruncated: true });
  });

  test('status server unavailable: no comment, no fix, pending reason', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], withState('unavailable'));
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(t.fix).not.toHaveBeenCalled();
    expect(ofType(t.events, 'pr.conflict')).toEqual([]);
    expect(ofType(t.events, 'pr.pending')[0]?.data).toEqual({ pr: 4, title: pr(4).title, reason: 'conflict state unavailable' });
  });

  test('a previously stuck PR that is now clean emits pr.conflict_resolved and is handled normally', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(4)] }], withState(stored(1)));
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.conflict_resolved')[0]?.data).toEqual({ pr: 4, title: pr(4).title });
    expect(t.writes.map((w) => w.op)).toEqual(['mergePr']);
  });

  test('a clean PR that was never stuck emits no conflict_resolved', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(4)] }]);
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.conflict_resolved')).toEqual([]);
  });

  test('mergeable null on a stuck PR: no resolution, no step', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [pr(4, { mergeable: null, mergeableState: 'unknown' })] }], withState(stored(1)));
    await runAll(t.deps);
    expect(ofType(t.events, 'pr.conflict_resolved')).toEqual([]);
    expect(ofType(t.events, 'pr.rebase_requested')).toEqual([]);
  });

  test('dry run: would_comment, no step event', async () => {
    const t = setup([{ summary: { name: 'a' }, prs: [dirty(4)] }], { cfg: 'dryRun: true' });
    await runAll(t.deps);
    expect(t.writes).toEqual([]);
    expect(ofType(t.events, 'action.would_comment')[0]?.data).toMatchObject({ pr: 4, body: '@dependabot rebase' });
    expect(ofType(t.events, 'pr.rebase_requested')).toEqual([]);
  });
});
