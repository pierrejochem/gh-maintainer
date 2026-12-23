import { findingId } from '@ghm/core';
import nock from 'nock';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { createGitHub, RateLimitedError } from '../src/index.js';

const API = 'https://api.github.com';
const OWNER = 'pierrejochem';
const R = `/repos/${OWNER}/r`;

beforeAll(() => {
  nock.disableNetConnect();
});

beforeEach(() => {
  nock.cleanAll();
});

afterEach(() => {
  const pending = nock.pendingMocks();
  nock.cleanAll();
  expect(pending).toEqual([]);
});

const noSleep = async () => {};

function gh() {
  return createGitHub('t0ken', OWNER, { sleep: noSleep });
}

function pull(n: number, login: string, over: Record<string, unknown> = {}) {
  return {
    number: n,
    title: `PR ${n}`,
    body: `body ${n}`,
    user: { login },
    state: 'open',
    merged: false,
    created_at: '2026-12-01T10:00:00Z',
    head: { ref: `branch-${n}`, sha: `sha${n}`, repo: { full_name: `${OWNER}/r` } },
    base: { ref: 'main', sha: 'basesha' },
    ...over,
  };
}

function mockChecks(sha: string, runs: { status: string; conclusion: string | null }[], status = { state: 'success', statuses: [] as unknown[] }) {
  nock(API)
    .get(`${R}/commits/${sha}/check-runs`)
    .query(true)
    .reply(200, { total_count: runs.length, check_runs: runs.map((x, i) => ({ id: i, name: `c${i}`, ...x })) });
  nock(API).get(`${R}/commits/${sha}/status`).query(true).reply(200, status);
}

const DEP_EMAIL = '49699333+dependabot[bot]@users.noreply.github.com';

/** A commit as GET /pulls/{n}/commits returns it; Dependabot's unless overridden. */
function commit(over: { login?: string | null; committerLogin?: string | null; name?: string; email?: string; committerName?: string; committerEmail?: string } = {}) {
  const login = over.login === undefined ? 'dependabot[bot]' : over.login;
  const committerLogin = over.committerLogin === undefined ? login : over.committerLogin;
  return {
    sha: 'c',
    author: login === null ? null : { login },
    committer: committerLogin === null ? null : { login: committerLogin },
    commit: {
      author: { name: over.name ?? 'dependabot[bot]', email: over.email ?? DEP_EMAIL },
      committer: { name: over.committerName ?? over.name ?? 'dependabot[bot]', email: over.committerEmail ?? over.email ?? DEP_EMAIL },
    },
  };
}

function mockCommits(n: number, commits: unknown[] = [commit()]) {
  nock(API).get(`${R}/pulls/${n}/commits`).query(true).reply(200, commits);
}

test('listRepos maps size 0 to empty and filters nothing', async () => {
  nock(API).get(`/users/${OWNER}`).reply(200, { login: OWNER, type: 'User' });
  nock(API)
    .get('/user/repos')
    .query(true)
    .reply(200, [
      { name: 'a', default_branch: 'main', archived: false, fork: false, size: 10, owner: { login: OWNER } },
      { name: 'b', default_branch: 'master', archived: true, fork: true, size: 0, owner: { login: OWNER } },
      { name: 'other', default_branch: 'main', archived: false, fork: false, size: 5, owner: { login: 'someone-else' } },
    ]);
  const repos = await gh().listRepos(OWNER);
  expect(repos).toEqual([
    { name: 'a', defaultBranch: 'main', archived: false, fork: false, empty: false },
    { name: 'b', defaultBranch: 'master', archived: true, fork: true, empty: true },
  ]);
});

test('listRepos uses the org endpoint for organizations', async () => {
  nock(API).get('/users/acme').reply(200, { login: 'acme', type: 'Organization' });
  nock(API)
    .get('/orgs/acme/repos')
    .query(true)
    .reply(200, [{ name: 'x', default_branch: 'main', archived: false, fork: false, size: 1, owner: { login: 'acme' } }]);
  const repos = await createGitHub('t', 'acme', { sleep: noSleep }).listRepos('acme');
  expect(repos.map((x) => x.name)).toEqual(['x']);
});

test('listDependabotPrs keeps only dependabot PRs and derives checks/conflict', async () => {
  nock(API)
    .get(`${R}/pulls`)
    .query(true)
    .reply(200, [pull(1, 'dependabot[bot]'), pull(2, 'human'), pull(3, 'dependabot[bot]'), pull(4, 'dependabot[bot]'), pull(5, 'dependabot[bot]')]);
  nock(API).get(`${R}/pulls/1`).reply(200, pull(1, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
  nock(API).get(`${R}/pulls/3`).reply(200, pull(3, 'dependabot[bot]', { mergeable: false, mergeable_state: 'dirty' }));
  nock(API).get(`${R}/pulls/4`).reply(200, pull(4, 'dependabot[bot]', { mergeable: null, mergeable_state: 'unknown' }));
  nock(API).get(`${R}/pulls/5`).reply(200, pull(5, 'dependabot[bot]', { mergeable: true, mergeable_state: 'unstable' }));
  mockChecks('sha1', [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'skipped' },
  ]);
  mockChecks('sha3', [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'failure' },
    { status: 'in_progress', conclusion: null },
  ]);
  mockChecks('sha4', []);
  mockChecks('sha5', [{ status: 'queued', conclusion: null }]);
  for (const n of [1, 3, 4, 5]) mockCommits(n);
  const prs = await gh().listDependabotPrs('r');
  const extra = (n: number, mergeableState: string) => ({ mergeableState, headSha: `sha${n}`, headRef: `branch-${n}`, baseRef: 'main', baseSha: 'basesha', foreignCommits: false, createdAt: '2026-12-01T10:00:00Z' });
  expect(prs).toEqual([
    { number: 1, title: 'PR 1', body: 'body 1', checks: 'success', mergeable: true, conflict: false, ...extra(1, 'clean') },
    { number: 3, title: 'PR 3', body: 'body 3', checks: 'failure', mergeable: false, conflict: true, ...extra(3, 'dirty') },
    { number: 4, title: 'PR 4', body: 'body 4', checks: 'pending', mergeable: null, conflict: false, ...extra(4, 'unknown') },
    { number: 5, title: 'PR 5', body: 'body 5', checks: 'pending', mergeable: true, conflict: false, ...extra(5, 'unstable') },
  ]);
});

test('listDependabotPrs with a cap stops detail calls at the cap', async () => {
  nock(API)
    .get(`${R}/pulls`)
    .query(true)
    .reply(200, [pull(1, 'dependabot[bot]'), pull(2, 'human'), pull(3, 'dependabot[bot]'), pull(4, 'dependabot[bot]')]);
  for (const n of [1, 3]) {
    nock(API).get(`${R}/pulls/${n}`).reply(200, pull(n, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
    mockChecks(`sha${n}`, [{ status: 'completed', conclusion: 'success' }]);
    mockCommits(n);
  }
  // PR 4 has no mocks: a detail call for it fails the test (net connect disabled, pending mocks checked).
  const prs = await gh().listDependabotPrs('r', 2);
  expect(prs.map((p) => p.number)).toEqual([1, 3]);
});

test('a failing commit status makes checks failure even when check-runs pass', async () => {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [pull(1, 'dependabot[bot]')]);
  nock(API).get(`${R}/pulls/1`).reply(200, pull(1, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean', body: null }));
  mockChecks('sha1', [{ status: 'completed', conclusion: 'success' }], { state: 'error', statuses: [{ state: 'error' }] });
  mockCommits(1);
  const [p] = await gh().listDependabotPrs('r');
  expect(p?.checks).toBe('failure');
  expect(p?.body).toBe('');
});

test('listDependabotPrs exposes the PR createdAt', async () => {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [pull(1, 'dependabot[bot]')]);
  nock(API).get(`${R}/pulls/1`).reply(200, pull(1, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
  mockChecks('sha1', [{ status: 'completed', conclusion: 'success' }]);
  mockCommits(1);
  const [p] = await gh().listDependabotPrs('r');
  expect(p?.createdAt).toBe('2026-12-01T10:00:00Z');
});

test('PR snapshots carry the head ref and the base ref and sha', async () => {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [pull(1, 'dependabot[bot]')]);
  nock(API)
    .get(`${R}/pulls/1`)
    .reply(200, pull(1, 'dependabot[bot]', { mergeable: false, mergeable_state: 'dirty', base: { ref: 'develop', sha: 'abc' } }));
  mockChecks('sha1', [{ status: 'completed', conclusion: 'success' }]);
  mockCommits(1);
  const [p] = await gh().listDependabotPrs('r');
  expect(p).toMatchObject({ headRef: 'branch-1', baseRef: 'develop', baseSha: 'abc' });
});

test('getPr returns the snapshot plus state, merged, headRef and headSha', async () => {
  nock(API)
    .get(`${R}/pulls/7`)
    .reply(200, pull(7, 'dependabot[bot]', { state: 'closed', merged: true, mergeable: null, mergeable_state: 'unknown' }));
  mockChecks('sha7', [{ status: 'completed', conclusion: 'success' }]);
  mockCommits(7);
  const p = await gh().getPr('r', 7);
  expect(p).toEqual({
    number: 7,
    title: 'PR 7',
    body: 'body 7',
    checks: 'success',
    mergeable: null,
    conflict: false,
    mergeableState: 'unknown',
    foreignCommits: false,
    createdAt: '2026-12-01T10:00:00Z',
    state: 'closed',
    merged: true,
    headRef: 'branch-7',
    headSha: 'sha7',
    baseRef: 'main',
    baseSha: 'basesha',
  });
});

test('listBranches pages branches, reads commit dates and maps prState with precedence', async () => {
  nock(API)
    .get(`${R}/branches`)
    .query((q) => q.page === undefined || q.page === '1')
    .reply(
      200,
      [
        { name: 'main', protected: true, commit: { sha: 's-main' } },
        { name: 'feat/a', protected: false, commit: { sha: 's-a' } },
      ],
      { link: `<${API}${R}/branches?per_page=100&page=2>; rel="next"` },
    );
  nock(API)
    .get(`${R}/branches`)
    .query((q) => q.page === '2')
    .reply(200, [
      { name: 'feat/b', protected: false, commit: { sha: 's-b' } },
      { name: 'feat/c', protected: false, commit: { sha: 's-c' } },
    ]);
  for (const [sha, date] of [
    ['s-main', '2026-11-01T00:00:00Z'],
    ['s-a', '2026-01-01T00:00:00Z'],
    ['s-b', '2026-02-01T00:00:00Z'],
    ['s-c', '2026-03-01T00:00:00Z'],
  ] as const) {
    nock(API).get(`${R}/commits/${sha}`).reply(200, { sha, commit: { committer: { date } } });
  }
  const mine = { full_name: `${OWNER}/r` };
  nock(API)
    .get(`${R}/pulls`)
    .query((q) => q.state === 'all')
    .reply(200, [
      { number: 1, state: 'closed', merged_at: null, head: { ref: 'feat/a', sha: 's-a', repo: mine } },
      { number: 2, state: 'closed', merged_at: '2026-01-02T00:00:00Z', head: { ref: 'feat/a', sha: 's-a', repo: mine } },
      { number: 3, state: 'open', merged_at: null, head: { ref: 'feat/b', sha: 'older', repo: mine } },
      { number: 4, state: 'closed', merged_at: '2026-01-02T00:00:00Z', head: { ref: 'feat/b', sha: 's-b', repo: mine } },
      { number: 5, state: 'open', merged_at: null, head: { ref: 'feat/c', sha: 's-c', repo: { full_name: 'fork/r' } } },
      { number: 6, state: 'open', merged_at: null, head: { ref: 'gone', sha: 'x', repo: null } },
    ]);
  const branches = await gh().listBranches('r');
  expect(branches).toEqual([
    { name: 'main', sha: 's-main', protected: true, lastCommitAt: '2026-11-01T00:00:00Z', prState: 'none' },
    { name: 'feat/a', sha: 's-a', protected: false, lastCommitAt: '2026-01-01T00:00:00Z', prState: 'merged' },
    { name: 'feat/b', sha: 's-b', protected: false, lastCommitAt: '2026-02-01T00:00:00Z', prState: 'open' },
    { name: 'feat/c', sha: 's-c', protected: false, lastCommitAt: '2026-03-01T00:00:00Z', prState: 'none' },
  ]);
});

test('listAlerts maps all three sources to findings without the secret value', async () => {
  nock(API)
    .get(`${R}/dependabot/alerts`)
    .query((q) => q.state === 'open')
    .reply(200, [
      {
        number: 1,
        state: 'open',
        html_url: 'https://github.com/x/1',
        dependency: { package: { name: 'lodash', ecosystem: 'npm' }, manifest_path: 'package-lock.json' },
        security_advisory: { ghsa_id: 'GHSA-1', summary: 'Prototype pollution', severity: 'moderate' },
      },
    ]);
  nock(API)
    .get(`${R}/code-scanning/alerts`)
    .query((q) => q.state === 'open')
    .reply(200, [
      {
        number: 2,
        state: 'open',
        html_url: 'https://github.com/x/2',
        rule: { id: 'js/xss', description: 'XSS', severity: 'error', security_severity_level: null },
        most_recent_instance: { location: { path: 'src/a.ts', start_line: 12 } },
      },
      {
        number: 3,
        state: 'open',
        html_url: 'https://github.com/x/3',
        rule: { id: 'js/sqli', description: 'SQLi', severity: 'warning', security_severity_level: 'critical' },
        most_recent_instance: { location: { path: 'src/b.ts', start_line: 3 } },
      },
      {
        number: 4,
        state: 'open',
        html_url: 'https://github.com/x/4',
        rule: { id: 'js/note', description: 'Note', severity: 'note' },
        most_recent_instance: { location: { path: 'src/c.ts', start_line: 1 } },
      },
    ]);
  nock(API)
    .get(`${R}/secret-scanning/alerts`)
    .query((q) => q.state === 'open' && q.hide_secret === 'true')
    .reply(200, [
      {
        number: 5,
        state: 'open',
        html_url: 'https://github.com/x/5',
        secret_type: 'github_personal_access_token',
        secret_type_display_name: 'GitHub Personal Access Token',
        secret: 'ghp_SUPERSECRETVALUE',
      },
    ]);
  const { findings, disabled } = await gh().listAlerts('r');
  expect(disabled).toEqual({ dependabot: false, codeScanning: false, secretScanning: false });
  expect(JSON.stringify(findings)).not.toContain('SUPERSECRET');
  const by = Object.fromEntries(findings.map((f) => [f.rule, f]));
  expect(by['GHSA-1']).toMatchObject({ repo: 'r', source: 'dependabot-alert', severity: 'medium', url: 'https://github.com/x/1' });
  expect(by['GHSA-1']?.id).toBe(findingId('r', 'dependabot-alert', 'GHSA-1', '1'));
  expect(by['GHSA-1']?.title).toContain('package-lock.json');
  expect(by['js/xss']).toMatchObject({ source: 'code-scanning', severity: 'high', location: '2' });
  expect(by['js/xss']?.id).toBe(findingId('r', 'code-scanning', 'js/xss', '2'));
  expect(by['js/xss']?.title).toContain('src/a.ts:12');
  expect(by['js/sqli']?.severity).toBe('critical');
  expect(by['js/note']?.severity).toBe('low');
  const s = by['github_personal_access_token'];
  expect(s).toMatchObject({ source: 'secret-scanning', severity: 'high', url: 'https://github.com/x/5' });
  expect(s?.title).toContain('GitHub Personal Access Token');
  expect(s?.id).toBe(findingId('r', 'secret-scanning', 'github_personal_access_token', '5'));
});

test('listAlerts 403/404 on an endpoint marks it disabled and does not throw', async () => {
  nock(API).get(`${R}/dependabot/alerts`).query(true).reply(403, { message: 'Dependabot alerts are disabled' });
  nock(API).get(`${R}/code-scanning/alerts`).query(true).reply(404, { message: 'no analysis found' });
  nock(API).get(`${R}/secret-scanning/alerts`).query(true).reply(404, { message: 'Not Found' });
  const res = await gh().listAlerts('r');
  expect(res).toEqual({ findings: [], disabled: { dependabot: true, codeScanning: true, secretScanning: true } });
});

test('a 403 with retry-after is retried once', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(403, { message: 'secondary rate limit' }, { 'retry-after': '1' });
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(200, []);
  await expect(gh().listWorkflowFiles('r')).resolves.toEqual([]);
});

test('a second retry-after 403 throws RateLimitedError', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).times(2).reply(403, { message: 'secondary rate limit' }, { 'retry-after': '1' });
  await expect(gh().listWorkflowFiles('r')).rejects.toBeInstanceOf(RateLimitedError);
});

test('a 403 with x-ratelimit-remaining 0 throws RateLimitedError', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
  await expect(gh().listWorkflowFiles('r')).rejects.toBeInstanceOf(RateLimitedError);
});

test('a 429 with retry-after is retried once', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(429, { message: 'slow down' }, { 'retry-after': '1' });
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(200, []);
  await expect(gh().listWorkflowFiles('r')).resolves.toEqual([]);
});

test('a GET that fails with 5xx is retried once', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(502, { message: 'Server Error' });
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(200, []);
  await expect(gh().listWorkflowFiles('r')).resolves.toEqual([]);
});

test('a GET that fails with 5xx twice throws', async () => {
  nock(API).get(`${R}/contents/.github%2Fworkflows`).times(2).reply(500, { message: 'Server Error' });
  await expect(gh().listWorkflowFiles('r')).rejects.toMatchObject({ status: 500 });
});

test('a non-idempotent request that fails with 5xx is not retried', async () => {
  nock(API).post(`${R}/issues/1/comments`).reply(502, { message: 'Server Error' });
  await expect(gh().comment('r', 1, 'hi')).rejects.toMatchObject({ status: 502 });
  expect(nock.isDone()).toBe(true);
});

test('rateRemaining starts at Infinity and reflects the last x-ratelimit-remaining', async () => {
  const g = gh();
  expect(g.rateRemaining()).toBe(Infinity);
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(200, [], { 'x-ratelimit-remaining': '4321' });
  await g.listWorkflowFiles('r');
  expect(g.rateRemaining()).toBe(4321);
  nock(API).get(`${R}/contents/.github%2Fworkflows`).reply(404, { message: 'Not Found' }, { 'x-ratelimit-remaining': '4320' });
  await g.listWorkflowFiles('r');
  expect(g.rateRemaining()).toBe(4320);
});

test('listWorkflowFiles returns decoded yaml files; 404 => []', async () => {
  nock(API)
    .get(`${R}/contents/.github%2Fworkflows`)
    .reply(200, [
      { type: 'file', name: 'ci.yml', path: '.github/workflows/ci.yml' },
      { type: 'file', name: 'README.md', path: '.github/workflows/README.md' },
      { type: 'file', name: 'rel.yaml', path: '.github/workflows/rel.yaml' },
    ]);
  nock(API)
    .get(`${R}/contents/.github%2Fworkflows%2Fci.yml`)
    .reply(200, { type: 'file', encoding: 'base64', content: Buffer.from('name: ci\n').toString('base64') });
  nock(API)
    .get(`${R}/contents/.github%2Fworkflows%2Frel.yaml`)
    .reply(200, { type: 'file', encoding: 'base64', content: Buffer.from('name: rel\n').toString('base64') });
  expect(await gh().listWorkflowFiles('r')).toEqual([
    { path: '.github/workflows/ci.yml', content: 'name: ci\n' },
    { path: '.github/workflows/rel.yaml', content: 'name: rel\n' },
  ]);
});

test('hygiene: everything present', async () => {
  nock(API)
    .get(R)
    .reply(200, { size: 10, security_and_analysis: { secret_scanning: { status: 'enabled' } } });
  nock(API).get(`${R}/branches/main/protection`).reply(200, {});
  nock(API).get(`${R}/contents/.github%2Fdependabot.yml`).reply(200, { type: 'file' });
  nock(API).get(`${R}/contents/SECURITY.md`).reply(200, { type: 'file' });
  expect(await gh().hygiene('r', 'main')).toEqual({
    hasBranchProtection: true,
    hasDependabotConfig: true,
    secretScanningEnabled: true,
    hasSecurityMd: true,
    isEmpty: false,
  });
});

test('hygiene: empty repo with nothing configured', async () => {
  nock(API)
    .get(R)
    .reply(200, { size: 0, security_and_analysis: { secret_scanning: { status: 'disabled' } } });
  nock(API).get(`${R}/branches/main/protection`).reply(404, { message: 'Branch not found' });
  nock(API).get(`${R}/contents/.github%2Fdependabot.yml`).reply(404, { message: 'This repository is empty.' });
  nock(API).get(`${R}/contents/.github%2Fdependabot.yaml`).reply(404, { message: 'This repository is empty.' });
  nock(API).get(`${R}/contents/SECURITY.md`).reply(404, { message: 'Not Found' });
  nock(API).get(`${R}/contents/.github%2FSECURITY.md`).reply(404, { message: 'Not Found' });
  nock(API).get(`${R}/contents/docs%2FSECURITY.md`).reply(404, { message: 'Not Found' });
  expect(await gh().hygiene('r', 'main')).toEqual({
    hasBranchProtection: false,
    hasDependabotConfig: false,
    secretScanningEnabled: false,
    hasSecurityMd: false,
    isEmpty: true,
  });
});

test('hygiene: 403 protection => false, .yaml and docs/SECURITY.md found, secret scanning unknown', async () => {
  nock(API).get(R).reply(200, { size: 3 });
  nock(API).get(`${R}/branches/dev%2Fx/protection`).reply(403, { message: 'Upgrade to GitHub Pro' });
  nock(API).get(`${R}/contents/.github%2Fdependabot.yml`).reply(404, { message: 'Not Found' });
  nock(API).get(`${R}/contents/.github%2Fdependabot.yaml`).reply(200, { type: 'file' });
  nock(API).get(`${R}/contents/SECURITY.md`).reply(404, { message: 'Not Found' });
  nock(API).get(`${R}/contents/.github%2FSECURITY.md`).reply(404, { message: 'Not Found' });
  nock(API).get(`${R}/contents/docs%2FSECURITY.md`).reply(200, { type: 'file' });
  expect(await gh().hygiene('r', 'dev/x')).toEqual({
    hasBranchProtection: false,
    hasDependabotConfig: true,
    secretScanningEnabled: null,
    hasSecurityMd: true,
    isEmpty: false,
  });
});

test('failedJobLogs follows the log redirect and keeps the last maxLines per failed job', async () => {
  nock(API).get(`${R}/pulls/9`).reply(200, pull(9, 'dependabot[bot]'));
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.head_sha === 'sha9')
    .reply(200, {
      total_count: 2,
      workflow_runs: [
        { id: 100, conclusion: 'failure' },
        { id: 101, conclusion: 'success' },
      ],
    });
  nock(API)
    .get(`${R}/actions/runs/100/jobs`)
    .query(true)
    .reply(200, {
      total_count: 3,
      jobs: [
        { id: 1, name: 'build', conclusion: 'failure' },
        { id: 2, name: 'lint', conclusion: 'success' },
        { id: 3, name: 'test', conclusion: 'failure' },
      ],
    });
  nock(API).get(`${R}/actions/jobs/1/logs`).reply(302, '', { location: 'https://logs.example.test/1.txt' });
  nock(API).get(`${R}/actions/jobs/3/logs`).reply(302, '', { location: 'https://logs.example.test/3.txt' });
  nock('https://logs.example.test').get('/1.txt').reply(200, 'a1\na2\na3\na4\n', { 'content-type': 'text/plain' });
  nock('https://logs.example.test').get('/3.txt').reply(200, 'b1\nb2', { 'content-type': 'text/plain' });
  const logs = await gh().failedJobLogs('r', 9, 2);
  expect(logs).toBe('### build\na3\na4\n\n### test\nb1\nb2');
});

test('mergePr squash-merges', async () => {
  const scope = nock(API)
    .put(`${R}/pulls/3/merge`, (b) => b.merge_method === 'squash')
    .reply(200, { merged: true });
  await gh().mergePr('r', 3, 'squash');
  expect(scope.isDone()).toBe(true);
});

test('mergePr without a sha sends no sha', async () => {
  const scope = nock(API)
    .put(`${R}/pulls/3/merge`, (b) => b.merge_method === 'squash' && !('sha' in b))
    .reply(200, { merged: true });
  await gh().mergePr('r', 3, 'squash');
  expect(scope.isDone()).toBe(true);
});

test('mergePr pins the merge to the given head sha', async () => {
  const scope = nock(API)
    .put(`${R}/pulls/3/merge`, (b) => b.merge_method === 'squash' && b.sha === 'abc123')
    .reply(200, { merged: true });
  await gh().mergePr('r', 3, 'squash', 'abc123');
  expect(scope.isDone()).toBe(true);
});

test('mergePr on a moved head rejects with status 409', async () => {
  nock(API).put(`${R}/pulls/3/merge`).reply(409, { message: 'Head branch was modified. Review and try the merge again.' });
  await expect(gh().mergePr('r', 3, 'squash', 'old')).rejects.toMatchObject({ status: 409 });
});

test('comment and closeApprovalComment post issue comments', async () => {
  nock(API)
    .post(`${R}/issues/3/comments`, (b) => b.body === 'hello')
    .reply(201, {});
  nock(API)
    .post(`${R}/issues/3/comments`, (b) => typeof b.body === 'string' && b.body.includes('not now'))
    .reply(201, {});
  const g = gh();
  await g.comment('r', 3, 'hello');
  await g.closeApprovalComment('r', 3, 'not now');
});

test('deleteBranch URL-encodes the ref', async () => {
  const scope = nock(API).delete(`${R}/git/refs/heads/feature/a%20b`).reply(204);
  await gh().deleteBranch('r', 'feature/a b');
  expect(scope.isDone()).toBe(true);
});

test('deleteBranch treats an already deleted branch (422 Reference does not exist) as done', async () => {
  // e.g. GitHub's "automatically delete head branches" removed it after a merge.
  nock(API)
    .delete(`${R}/git/refs/heads/dependabot/cargo/bytes-1.12.2`)
    .reply(422, { message: 'Reference does not exist', documentation_url: 'https://docs.github.com/rest/git/refs#delete-a-reference' });
  await expect(gh().deleteBranch('r', 'dependabot/cargo/bytes-1.12.2')).resolves.toBeUndefined();
});

test('deleteBranch still throws other 422s', async () => {
  nock(API).delete(`${R}/git/refs/heads/x`).reply(422, { message: 'Validation Failed' });
  await expect(gh().deleteBranch('r', 'x')).rejects.toThrow();
});

test('recreated branch does not inherit a merged PR on an older sha', async () => {
  nock(API)
    .get(`${R}/branches`)
    .query(true)
    .reply(200, [{ name: 'feature/x', protected: false, commit: { sha: 'new-tip' } }]);
  nock(API)
    .get(`${R}/commits/new-tip`)
    .reply(200, { sha: 'new-tip', commit: { committer: { date: '2026-11-01T00:00:00Z' } } });
  nock(API)
    .get(`${R}/pulls`)
    .query((q) => q.state === 'all')
    .reply(200, [
      { number: 1, state: 'closed', merged_at: '2026-01-02T00:00:00Z', head: { ref: 'feature/x', sha: 'old-tip', repo: { full_name: `${OWNER}/r` } } },
    ]);
  const [b] = await gh().listBranches('r');
  expect(b?.prState).toBe('none');
});

test('listBranches skips a branch whose commit lacks committer.date', async () => {
  nock(API)
    .get(`${R}/branches`)
    .query(true)
    .reply(200, [
      { name: 'a', protected: false, commit: { sha: 's1' } },
      { name: 'b', protected: false, commit: { sha: 's2' } },
    ]);
  nock(API).get(`${R}/commits/s1`).reply(200, { sha: 's1', commit: { committer: null, author: { date: '2020-01-01T00:00:00Z' } } });
  nock(API).get(`${R}/commits/s2`).reply(200, { sha: 's2', commit: { committer: { date: '2026-01-01T00:00:00Z' } } });
  nock(API).get(`${R}/pulls`).query(true).reply(200, []);
  const branches = await gh().listBranches('r');
  expect(branches.map((x) => x.name)).toEqual(['b']);
});

test('listRepos surfaces a missing default branch as an empty string', async () => {
  nock(API).get(`/users/${OWNER}`).reply(200, { login: OWNER, type: 'User' });
  nock(API)
    .get('/user/repos')
    .query(true)
    .reply(200, [{ name: 'e', archived: false, fork: false, size: 0, owner: { login: OWNER } }]);
  const [repo] = await gh().listRepos(OWNER);
  expect(repo?.defaultBranch).toBe('');
});

test('secondary rate limit 403 without retry-after on an alerts endpoint throws RateLimitedError', async () => {
  nock(API)
    .get(`${R}/dependabot/alerts`)
    .query(true)
    .reply(403, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, { 'x-ratelimit-remaining': '4000' });
  await expect(gh().listAlerts('r')).rejects.toBeInstanceOf(RateLimitedError);
});

test('secondary rate limit 403 on the protection endpoint throws RateLimitedError', async () => {
  nock(API).get(R).reply(200, { size: 3 });
  nock(API)
    .get(`${R}/branches/main/protection`)
    .reply(403, { message: 'You have exceeded a secondary rate limit.' }, { 'x-ratelimit-remaining': '4000' });
  await expect(gh().hygiene('r', 'main')).rejects.toBeInstanceOf(RateLimitedError);
});

test('check-run conclusions: cancelled/skipped/neutral ignored, action_required pending', async () => {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [pull(1, 'dependabot[bot]'), pull(2, 'dependabot[bot]')]);
  nock(API).get(`${R}/pulls/1`).reply(200, pull(1, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
  nock(API).get(`${R}/pulls/2`).reply(200, pull(2, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
  mockChecks('sha1', [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'cancelled' },
    { status: 'completed', conclusion: 'neutral' },
    { status: 'completed', conclusion: 'skipped' },
  ]);
  mockChecks('sha2', [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'action_required' },
  ]);
  mockCommits(1);
  mockCommits(2);
  const prs = await gh().listDependabotPrs('r');
  expect(prs.map((p) => p.checks)).toEqual(['success', 'pending']);
});

// C1: foreign commits on a Dependabot PR (fixer push, human edit) block auto-merge.
async function foreignFor(commits: unknown[]): Promise<boolean | undefined> {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [pull(1, 'dependabot[bot]')]);
  nock(API).get(`${R}/pulls/1`).reply(200, pull(1, 'dependabot[bot]', { mergeable: true, mergeable_state: 'clean' }));
  mockChecks('sha1', [{ status: 'completed', conclusion: 'success' }]);
  mockCommits(1, commits);
  const [p] = await gh().listDependabotPrs('r');
  return p?.foreignCommits;
}

test('foreignCommits: only Dependabot commits → false', async () => {
  expect(await foreignFor([commit(), commit()])).toBe(false);
});

test('foreignCommits: Dependabot git identity without a linked GitHub user → false', async () => {
  expect(await foreignFor([commit({ login: null })])).toBe(false);
});

test('foreignCommits: a gh-maintainer[bot] fixer commit → true', async () => {
  const fix = commit({ login: null, name: 'gh-maintainer[bot]', email: 'gh-maintainer@users.noreply.github.com' });
  expect(await foreignFor([commit(), fix])).toBe(true);
});

test('foreignCommits: the gh-maintainer email is foreign even under a dependabot login', async () => {
  expect(await foreignFor([commit({ email: 'gh-maintainer@users.noreply.github.com' })])).toBe(true);
});

test('foreignCommits: a human web-UI edit (author human, committer web-flow) → true', async () => {
  const human = commit({ login: 'pierrejochem', committerLogin: 'web-flow', name: 'Pierre', email: 'p@example.com', committerName: 'GitHub', committerEmail: 'noreply@github.com' });
  expect(await foreignFor([commit(), human])).toBe(true);
});

test('foreignCommits: Dependabot author committed by GitHub (web-flow, signed commit) → false', async () => {
  const signed = commit({ committerLogin: 'web-flow', committerName: 'GitHub', committerEmail: 'noreply@github.com' });
  expect(await foreignFor([signed])).toBe(false);
  expect(await foreignFor([commit({ committerLogin: null, committerName: 'GitHub', committerEmail: 'noreply@github.com' })])).toBe(false);
});

test('foreignCommits: a web-flow committer only passes with a Dependabot author', async () => {
  const human = commit({ login: 'mallory', committerLogin: 'web-flow', name: 'm', email: 'm@example.com', committerName: 'GitHub', committerEmail: 'noreply@github.com' });
  expect(await foreignFor([human])).toBe(true);
});

test('foreignCommits: Dependabot author but a foreign committer → true', async () => {
  expect(await foreignFor([commit({ committerLogin: 'someone', committerName: 'someone', committerEmail: 's@example.com' })])).toBe(true);
});

test('foreignCommits: a dependabot name with a non-Dependabot email and no login → true', async () => {
  expect(await foreignFor([commit({ login: null, email: 'evil@example.com' })])).toBe(true);
});

// --- housekeeping reads ---

const CUTOFF = '2026-11-01T00:00:00Z';

test('housekeepingRuns counts runs created before the cutoff and reads the oldest from the last page', async () => {
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.created === `<${CUTOFF}` && q.per_page === '1' && (q.page === undefined || q.page === '1'))
    .reply(200, { total_count: 7, workflow_runs: [{ id: 1, created_at: '2026-10-30T00:00:00Z' }] });
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.created === `<${CUTOFF}` && q.per_page === '1' && q.page === '7')
    .reply(200, { total_count: 7, workflow_runs: [{ id: 7, created_at: '2026-01-02T03:04:05Z' }] });
  expect(await gh().housekeepingRuns('r', CUTOFF)).toEqual({ count: 7, oldestAt: '2026-01-02T03:04:05Z' });
});

test('housekeepingRuns makes one call and no oldestAt when nothing is old', async () => {
  nock(API).get(`${R}/actions/runs`).query(true).reply(200, { total_count: 0, workflow_runs: [] });
  expect(await gh().housekeepingRuns('r', CUTOFF)).toEqual({ count: 0 });
});

test('housekeepingRuns rethrows 403 and 404', async () => {
  nock(API).get(`${R}/actions/runs`).query(true).reply(403, { message: 'Resource not accessible by integration' });
  await expect(gh().housekeepingRuns('r', CUTOFF)).rejects.toMatchObject({ status: 403 });
  nock(API).get(`${R}/actions/runs`).query(true).reply(404, { message: 'Not Found' });
  await expect(gh().housekeepingRuns('r', CUTOFF)).rejects.toMatchObject({ status: 404 });
});

function hkPull(n: number, login: string, updated: string, over: Record<string, unknown> = {}) {
  return { number: n, title: `PR ${n}`, html_url: `https://github.com/${OWNER}/r/pull/${n}`, updated_at: updated, user: { login }, draft: false, ...over };
}

test('housekeepingPrs filters dependabot, drafts and fresh PRs, keeps order, cuts at max', async () => {
  nock(API)
    .get(`${R}/pulls`)
    .query((q) => q.state === 'open' && q.sort === 'updated' && q.direction === 'asc' && q.per_page === '100')
    .reply(200, [
      hkPull(1, 'dependabot[bot]', '2026-01-01T00:00:00Z'),
      hkPull(2, 'alice', '2026-02-01T00:00:00Z', { draft: true }),
      hkPull(3, 'bob', '2026-03-01T00:00:00Z'),
      hkPull(4, 'carol', '2026-04-01T00:00:00Z'),
      hkPull(5, 'dave', '2026-05-01T00:00:00Z'),
      hkPull(6, 'erin', '2026-12-01T00:00:00Z'),
    ]);
  const out = await gh().housekeepingPrs('r', CUTOFF, 2);
  expect(out.items.map((i) => i.number)).toEqual([3, 4]);
  expect(out.total).toBe(3);
  expect(out.more).toBe(false);
  expect(out.items[0]).toEqual({ number: 3, title: 'PR 3', url: `https://github.com/${OWNER}/r/pull/3`, updatedAt: '2026-03-01T00:00:00Z', author: 'bob' });
});

test('housekeepingPrs: a full page of dependabot PRs yields no items and more=true', async () => {
  nock(API)
    .get(`${R}/pulls`)
    .query(true)
    .reply(200, Array.from({ length: 100 }, (_, i) => hkPull(i + 1, 'dependabot[bot]', '2026-01-01T00:00:00Z')));
  expect(await gh().housekeepingPrs('r', CUTOFF, 20)).toEqual({ items: [], total: 0, more: true });
});

test('housekeepingIssues drops pull requests and fresh issues', async () => {
  nock(API)
    .get(`${R}/issues`)
    .query((q) => q.state === 'open' && q.sort === 'updated' && q.direction === 'asc' && q.per_page === '100')
    .reply(200, [
      { ...hkPull(1, 'a', '2026-01-01T00:00:00Z'), pull_request: { url: 'x' } },
      hkPull(2, 'b', '2026-02-01T00:00:00Z'),
      hkPull(3, 'c', '2026-12-01T00:00:00Z'),
    ]);
  const out = await gh().housekeepingIssues('r', CUTOFF, 20);
  expect(out.items.map((i) => i.number)).toEqual([2]);
  expect(out.total).toBe(1);
  expect(out.more).toBe(false);
});

const fullProtection = {
  required_pull_request_reviews: { required_approving_review_count: 1 },
  required_status_checks: { contexts: [] },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
};

test('protectionAudit: fully protected branch has no findings', async () => {
  nock(API).get(`${R}/branches/main/protection`).reply(200, fullProtection);
  expect(await gh().protectionAudit('r', 'main')).toEqual({ protected: true, findings: [] });
});

test('protectionAudit maps each missing protection to a finding', async () => {
  nock(API)
    .get(`${R}/branches/main/protection`)
    .reply(200, { allow_force_pushes: { enabled: true }, allow_deletions: { enabled: true } });
  expect(await gh().protectionAudit('r', 'main')).toEqual({
    protected: true,
    findings: ['no-required-review', 'no-required-checks', 'force-push-allowed', 'deletion-allowed'],
  });
});

test('protectionAudit: 404 means not protected', async () => {
  nock(API).get(`${R}/branches/main/protection`).reply(404, { message: 'Branch not protected' });
  expect(await gh().protectionAudit('r', 'main')).toEqual({ protected: false, findings: ['no-protection'] });
});

test('protectionAudit rethrows 403', async () => {
  nock(API).get(`${R}/branches/main/protection`).reply(403, { message: 'Resource not accessible by integration' });
  await expect(gh().protectionAudit('r', 'main')).rejects.toMatchObject({ status: 403 });
});

// --- housekeeping review round 1 ---

test('housekeepingRuns: 422 on the last-page call (1,000 result cap) keeps the count without oldestAt', async () => {
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.page === undefined || q.page === '1')
    .reply(200, { total_count: 1000, workflow_runs: [{ id: 1, created_at: '2026-10-30T00:00:00Z' }] });
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.page === '1000')
    .reply(422, { message: 'Cannot access beyond the first 1000 results' });
  expect(await gh().housekeepingRuns('r', CUTOFF)).toEqual({ count: 1000 });
});

test('housekeepingRuns: an empty last page keeps the count without oldestAt', async () => {
  nock(API)
    .get(`${R}/actions/runs`)
    .query((q) => q.page === undefined || q.page === '1')
    .reply(200, { total_count: 4, workflow_runs: [{ id: 1, created_at: '2026-10-30T00:00:00Z' }] });
  nock(API).get(`${R}/actions/runs`).query((q) => q.page === '4').reply(200, { total_count: 4, workflow_runs: [] });
  expect(await gh().housekeepingRuns('r', CUTOFF)).toEqual({ count: 4 });
});

test('housekeepingRuns: 403 on the first call still throws', async () => {
  nock(API).get(`${R}/actions/runs`).query(true).reply(403, { message: 'Resource not accessible by integration' });
  await expect(gh().housekeepingRuns('r', CUTOFF)).rejects.toMatchObject({ status: 403 });
});

test('updated_at equal to the cutoff is not stale (PRs and issues)', async () => {
  nock(API).get(`${R}/pulls`).query(true).reply(200, [hkPull(1, 'a', CUTOFF)]);
  nock(API).get(`${R}/issues`).query(true).reply(200, [hkPull(2, 'a', CUTOFF)]);
  expect((await gh().housekeepingPrs('r', CUTOFF, 20)).items).toEqual([]);
  expect((await gh().housekeepingIssues('r', CUTOFF, 20)).items).toEqual([]);
});

test('cutoff with milliseconds compares by time, not by string', async () => {
  const cutoff = '2026-10-31T23:59:59.500Z';
  nock(API).get(`${R}/pulls`).query(true).reply(200, [hkPull(1, 'a', '2026-10-31T23:59:59Z')]);
  nock(API).get(`${R}/issues`).query(true).reply(200, [hkPull(2, 'a', '2026-10-31T23:59:59Z')]);
  expect((await gh().housekeepingPrs('r', cutoff, 20)).items.map((i) => i.number)).toEqual([1]);
  expect((await gh().housekeepingIssues('r', cutoff, 20)).items.map((i) => i.number)).toEqual([2]);
});

test('full 100-entry page with stale items sets more=true for PRs and issues', async () => {
  const page = Array.from({ length: 100 }, (_, i) => hkPull(i + 1, 'a', '2026-01-01T00:00:00Z'));
  nock(API).get(`${R}/pulls`).query(true).reply(200, page);
  nock(API).get(`${R}/issues`).query(true).reply(200, page);
  const prs = await gh().housekeepingPrs('r', CUTOFF, 20);
  const issues = await gh().housekeepingIssues('r', CUTOFF, 20);
  for (const o of [prs, issues]) {
    expect(o.items).toHaveLength(20);
    expect(o.total).toBe(100);
    expect(o.more).toBe(true);
  }
});
