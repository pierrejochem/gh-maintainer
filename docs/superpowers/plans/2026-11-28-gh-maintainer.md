# gh-maintainer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A microk8s CronJob agent that maintains all `pierrejochem` GitHub repos (Dependabot PRs, stale branches, security findings). It streams its work to a status server, a web widget and a Tauri desktop widget.

**Architecture:** pnpm TypeScript monorepo. The `agent` package holds pure policy functions plus thin Octokit adapters (`github` package). It pushes events to `status-server` (Fastify + SQLite + SSE). The server persists state, derives finding diffs, handles approvals and serves the `widget-web` React build. `widget-desktop` is a Tauri 2 shell that loads the server URL.

**Tech Stack:** Node 22, pnpm 9, TypeScript 5 (strict, ESM), vitest, zod 3, @octokit/rest 21, semver, yaml, Fastify 5, better-sqlite3, React 19 + Vite 6 + @testing-library/react, Tauri 2, kustomize, Docker.

**Spec:** `docs/superpowers/specs/2026-11-28-gh-maintainer-design.md`

## Global Constraints

- Owner `pierrejochem`. Scope: non-archived, non-fork repos, then config `include`/`exclude` applied.
- Schedule `0 */2 * * *`, `concurrencyPolicy: Forbid`, `activeDeadlineSeconds: 5400`.
- Auto-merge only `patch`/`minor` Dependabot PRs with green checks, using squash. Major, unparseable and AI-fixed PRs always go to the approval queue.
- Fixer: at most once per PR per 24h, 15-minute timeout, `--max-turns 40`, last 300 log lines per failed job.
- Stale branch: no commit for more than 90 days and no open PR, or PR merged. Never delete the default branch, protected branches, `main`, `master`, `develop` or `release/*`.
- Local scanners (`trivy fs --scanners vuln,misconfig`, `gitleaks detect --no-git`, `osv-scanner -r`) run at most once per 24h per repo.
- Finding ID = `sha1(repo + source + rule + location)`.
- `dryRun: true` replaces every mutating GitHub call with an `action.would_<verb>` event. `/approve` still merges.
- Event retention is 30 days. Widget update latency is under 2s.
- Agent auth: `EVENT_TOKEN` bearer token. UI routes are protected by ingress basic auth only.
- Pods run as non-root with a read-only root filesystem. Writable paths are `/work` (emptyDir) and `/data` (server PVC).
- Never set `CARGO_TARGET_DIR`/`--target-dir` for Tauri builds. The user config already routes builds to tmpfs.

## Review Focus

1. **SSE reconnect mid-run:** the widget reloads `/state`, then resumes with `Last-Event-ID`. The feed shows no duplicate or missing events (Task 12 test).
2. **Stale approval:** an approval is clicked twice, or the human already merged/closed the PR. `/approve` returns 409 with a reason and closes the approval (Task 11 test).
3. **Grouped Dependabot PRs:** a title like "Bump the npm group with 5 updates" is unparseable, so it is classified `major` and never auto-merged (Task 2 test).
4. **Empty or minimal repos:** a repo with no commits, no `.github/workflows` or no default-branch protection must not raise `repo.error` for those missing parts. It yields hygiene findings only (Task 4 and Task 8 tests).
5. **Killed agent pod:** a run has `run.started` but no `run.finished`. When the next `run.started` arrives, the server marks it `aborted` (Task 9 test).

---

## File Structure

```
package.json, pnpm-workspace.yaml, tsconfig.base.json, vitest.workspace.ts, .gitignore
packages/core/src/{events.ts,findings.ts,config.ts,index.ts}
packages/github/src/{client.ts,dryrun.ts,index.ts}
packages/agent/src/
  policy/{semver.ts,dependabot.ts,branches.ts,workflows.ts,hygiene.ts}
  scanners/{parse.ts,run.ts}
  fixer/{prompt.ts,fixer.ts}
  emitter.ts, modules/{dependabot.ts,branches.ts,security.ts}, run.ts, main.ts
packages/agent/test/fixtures/*.json
packages/status-server/src/{db.ts,ingest.ts,routes.ts,sse.ts,approve.ts,server.ts,main.ts}
packages/widget-web/src/{state.ts,api.ts,App.tsx,components/*.tsx}
packages/widget-desktop/src-tauri/{Cargo.toml,tauri.conf.json,src/main.rs}
docker/{agent.Dockerfile,status-server.Dockerfile}
deploy/{kustomization.yaml,namespace.yaml,configmap.yaml,cronjob.yaml,server.yaml,ingress.yaml,netpol.yaml,secret.example.yaml}
scripts/{build-images.sh,seed-sandbox.sh}
```

**Spec interpretation (two additions to the spec's API table):**
- For finding dedup, the agent sends one `repo.findings` snapshot per repo. The server diffs it against its stored findings and emits the `finding.new`/`finding.resolved` SSE events itself. This keeps dedup state in one place.
- The agent reads `GET /scan-meta/:repo` (EVENT_TOKEN) to enforce the 24h local-scan interval.

---

### Task 1: Monorepo scaffold and `core` types

**Files:**
- Create: root config files, `packages/core/src/{events.ts,findings.ts,config.ts,index.ts}`
- Test: `packages/core/test/{config.test.ts,findings.test.ts}`

**Interfaces — Produces:**
```ts
type Severity = 'critical'|'high'|'medium'|'low'
type FindingSource = 'dependabot-alert'|'code-scanning'|'secret-scanning'|'hygiene'|'workflow'|'trivy'|'gitleaks'|'osv'
interface Finding { id: string; repo: string; source: FindingSource; rule: string; severity: Severity; title: string; location?: string; url?: string }
type EventType = 'run.started'|'run.finished'|'run.rate_limited'|'repo.started'|'repo.done'|'repo.error'|'repo.findings'
  |'pr.merged'|'pr.pending'|'pr.rebase_requested'|'pr.fix_pushed'|'pr.fix_failed'|'approval.requested'
  |'branch.deleted'|'finding.new'|'finding.resolved'|`action.would_${string}`
interface AgentEvent { runId: string; ts: string; type: EventType; repo?: string; data: Record<string, unknown> }
interface StoredEvent extends AgentEvent { id: number }
// repo.findings data: { sources: FindingSource[]; findings: Finding[] }
// approval.requested data: { pr: number; title: string; url: string; reason: 'major'|'ai-fix' }
interface Approval { id: string /* `${repo}#${pr}` */; repo: string; pr: number; title: string; url: string; reason: 'major'|'ai-fix'; status: 'open'|'merged'|'rejected'|'closed' }
const ConfigSchema: z.ZodType<Config>   // shape = spec §5, defaults = spec §5 values
function loadConfig(yamlText: string): Config
function findingId(repo: string, source: FindingSource, rule: string, location = ''): string  // sha1 hex
function diffFindings(known: Finding[], current: Finding[], sources: FindingSource[]): { added: Finding[]; resolved: Finding[] }
```

- [ ] **Step 1: Scaffold the workspace.** Add a root `package.json` with scripts `test` (`vitest run`), `typecheck` (`tsc -b`) and `lint`. Add `pnpm-workspace.yaml` (`packages/*`), `tsconfig.base.json` (strict, `module: NodeNext`) and a `.gitignore` covering `node_modules`, `dist` and `target`. Run `pnpm install`. Expected: exits 0.
- [ ] **Step 2: Write failing tests**
```ts
test('loadConfig applies spec defaults', () => {
  const c = loadConfig('owner: pierrejochem')
  expect(c.dryRun).toBe(true); expect(c.branches.staleDays).toBe(90)
  expect(c.dependabot.autoMergeTypes).toEqual(['patch','minor'])
  expect(c.fixer).toEqual({ timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24 })
  expect(c.branches.keep).toEqual(['main','master','develop','release/*'])
})
test('loadConfig rejects unknown merge type', () => expect(() => loadConfig('owner: x\ndependabot: {autoMergeTypes: [huge]}')).toThrow())
test('findingId is stable and location-sensitive', () => {
  expect(findingId('r','trivy','CVE-1','a')).toBe(findingId('r','trivy','CVE-1','a'))
  expect(findingId('r','trivy','CVE-1','a')).not.toBe(findingId('r','trivy','CVE-1','b'))
})
test('diffFindings only resolves findings of covered sources', () => {
  const k = [f('trivy','A'), f('workflow','B')]
  const r = diffFindings(k, [f('workflow','C')], ['workflow'])
  expect(r.added.map(x=>x.rule)).toEqual(['C']); expect(r.resolved.map(x=>x.rule)).toEqual(['B'])
})
```
- [ ] **Step 3: Run `pnpm -F core test`.** Expected: FAIL, modules missing.
- [ ] **Step 4: Implement `core`.** Use `node:crypto` for the sha1 and `yaml` for parsing.
- [ ] **Step 5: Run `pnpm -F core test && pnpm typecheck`.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(core): event, finding and config types`

---

### Task 2: Dependabot policy (semver classification and decision table)

**Files:** Create `packages/agent/src/policy/{semver.ts,dependabot.ts}`. Test `packages/agent/test/policy-dependabot.test.ts`.

**Interfaces — Produces:**
```ts
type UpdateType = 'patch'|'minor'|'major'
function classifyUpdate(title: string, body: string): UpdateType   // unparseable => 'major'
type ChecksState = 'success'|'pending'|'failure'
interface PrSnapshot { number: number; title: string; body: string; checks: ChecksState; mergeable: boolean | null; conflict: boolean }
type PrDecision = { kind: 'merge' } | { kind: 'approve'; reason: 'major' } | { kind: 'pending' } | { kind: 'fix' } | { kind: 'rebase' }
function decidePr(pr: PrSnapshot, autoMergeTypes: UpdateType[]): PrDecision
```

- [ ] **Step 1: Write failing tests**
```ts
test.each([
  ['Bump lodash from 4.17.20 to 4.17.21', 'patch'],
  ['Bump vite from 5.1.0 to 5.4.2', 'minor'],
  ['chore(deps): bump react from 18.3.1 to 19.0.0', 'major'],
  ['Bump the npm group with 5 updates', 'major'],
  ['Bump actions/checkout from 3 to 4', 'major'],
  ['Bump foo from v1.2 to v1.3', 'minor'],
])('classify %s', (t, e) => expect(classifyUpdate(t, '')).toBe(e))
test('conflict wins over checks', () => expect(decidePr(pr({conflict:true, checks:'success'}), ['patch','minor'])).toEqual({kind:'rebase'}))
test('green minor merges', () => expect(decidePr(pr({title:'Bump a from 1.0.0 to 1.1.0'}), ['patch','minor'])).toEqual({kind:'merge'}))
test('green major needs approval', () => expect(decidePr(pr({title:'Bump a from 1.0.0 to 2.0.0'}), ['patch','minor'])).toEqual({kind:'approve', reason:'major'}))
test('pending skips', () => expect(decidePr(pr({checks:'pending'}), ['patch']).kind).toBe('pending'))
test('failure fixes', () => expect(decidePr(pr({checks:'failure'}), ['patch']).kind).toBe('fix'))
test('mergeable null treated as pending', () => expect(decidePr(pr({mergeable:null}), ['patch','minor']).kind).toBe('pending'))
```
- [ ] **Step 2: Run `pnpm -F agent test policy-dependabot`.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use the regex `/from v?(\S+) to v?(\S+)/i`. Pad versions to 3 parts with `semver.coerce`; if either side fails, return `major`. The decision order is: conflict → checks pending or mergeable null → failure → classify.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): dependabot merge policy`

---

### Task 3: Branch deletion policy

**Files:** Create `packages/agent/src/policy/branches.ts`. Test `packages/agent/test/policy-branches.test.ts`.

**Interfaces — Produces:**
```ts
interface BranchInfo { name: string; sha: string; protected: boolean; lastCommitAt: string; prState: 'open'|'merged'|'closed'|'none' }
function shouldDelete(b: BranchInfo, defaultBranch: string, keep: string[], staleDays: number, now: Date): { delete: boolean; reason?: 'merged'|'stale' }
```
`keep` entries support a trailing `*` glob only.

- [ ] **Step 1: Write failing tests** covering:
  - default branch kept even when merged;
  - protected branch kept;
  - `release/1.2` kept by `release/*`;
  - `develop` kept;
  - merged PR → `merged`;
  - open PR on a 200-day-old branch → kept;
  - 91 days, no PR → `stale`;
  - 89 days, no PR → kept;
  - closed-unmerged PR at 91 days → `stale`;
  - `feature/x/y` with slashes handled like any other name.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): stale branch policy`

---

### Task 4: Workflow audit and hygiene rules

**Files:** Create `packages/agent/src/policy/{workflows.ts,hygiene.ts}`. Test `packages/agent/test/policy-security.test.ts`.

**Interfaces — Produces:**
```ts
function auditWorkflow(repo: string, path: string, yamlText: string): Finding[]
interface HygieneInput { hasBranchProtection: boolean; hasDependabotConfig: boolean; secretScanningEnabled: boolean | null; hasSecurityMd: boolean; isEmpty: boolean }
function auditHygiene(repo: string, h: HygieneInput): Finding[]
```

Rules, with `rule` IDs:
- `unpinned-action` (low): a `uses:` value that is not `./` and has no 40-hex SHA after `@`. Location is `path:job:stepIndex`.
- `prt-head-checkout` (high): an `on: pull_request_target` trigger plus a step using `actions/checkout` whose `with.ref` contains `github.event.pull_request.head`.
- `permissions-broad` (medium): no top-level or job-level `permissions` at all, or `permissions: write-all`.
- Hygiene rules: `no-branch-protection` (medium), `no-dependabot-config` (low), `secret-scanning-disabled` (medium, only when the value is `false`), `no-security-md` (low). An empty repo yields only `no-dependabot-config` and `no-security-md`.

- [ ] **Step 1: Write failing tests**, one per rule with inline YAML. Also cover:
  - SHA-pinned and local `./` actions produce no finding;
  - `pull_request_target` without a head checkout produces no `prt-head-checkout`;
  - invalid YAML returns one `workflow-parse-error` low finding and does not throw;
  - hygiene with `secretScanningEnabled: null` emits no `secret-scanning-disabled`;
  - empty-repo case.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** with `yaml.parse`. Use `findingId` from core.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): workflow audit and hygiene rules`

---

### Task 5: Scanner output parsers and runner

**Files:** Create `packages/agent/src/scanners/{parse.ts,run.ts}` and `packages/agent/test/fixtures/{trivy.json,gitleaks.json,osv.json}`. Test `packages/agent/test/scanners.test.ts`.

**Interfaces — Produces:**
```ts
function parseTrivy(repo: string, json: unknown): Finding[]     // Results[].Vulnerabilities[] + Misconfigurations[]
function parseGitleaks(repo: string, json: unknown): Finding[]  // severity always 'high'; title must NOT include the Secret/Match field
function parseOsv(repo: string, json: unknown): Finding[]       // results[].packages[].vulnerabilities[]; severity from database_specific.severity, else 'medium'
function runScanners(repoDir: string, repo: string, exec?: ExecFn): Promise<Finding[]>
type ExecFn = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => Promise<{ code: number; stdout: string }>
```

- [ ] **Step 1: Write the fixtures.** Use small real-format samples: 2 trivy vulns plus 1 misconfig, 1 gitleaks leak and 1 osv vuln.
- [ ] **Step 2: Write failing tests.**
  - Expected counts.
  - Severity mapping: `CRITICAL` → `critical` and `UNKNOWN` → `low`.
  - Location is `file:line` or `package@version`.
  - `JSON.stringify(parseGitleaks(...))` does not contain the fixture's secret value.
  - `runScanners` with a fake `ExecFn`: one scanner exits non-zero → the other two still return findings and a `scanner-error` low finding is added.
- [ ] **Step 3: Run the tests.** Expected: FAIL.
- [ ] **Step 4: Implement.**
  - Scanner exit codes 0 and 1 both mean "ran". Exits ≥2 or a timeout mean failure.
  - 10-minute timeout per scanner.
  - Output goes to stdout as JSON: `trivy fs --scanners vuln,misconfig -f json .`, `gitleaks detect --no-git -f json -r /dev/stdout`, `osv-scanner -r --format json .`.
- [ ] **Step 5: Run the tests.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(agent): local scanner parsers`

---

### Task 6: GitHub adapter and dry-run wrapper

**Files:** Create `packages/github/src/{client.ts,dryrun.ts,index.ts}`. Test `packages/github/test/{client.test.ts,dryrun.test.ts}`.

**Interfaces — Produces** (used by agent and status-server):
```ts
interface GitHub {
  // reads
  listRepos(owner: string): Promise<{ name: string; defaultBranch: string; archived: boolean; fork: boolean; empty: boolean }[]>
  listDependabotPrs(repo: string): Promise<PrSnapshot[]>            // PrSnapshot from agent policy -> move type to core
  getPr(repo: string, pr: number): Promise<PrSnapshot & { state: 'open'|'closed'; merged: boolean; headRef: string }>
  failedJobLogs(repo: string, pr: number, maxLines: number): Promise<string>
  listBranches(repo: string): Promise<BranchInfo[]>                 // BranchInfo -> move type to core
  listAlerts(repo: string): Promise<{ findings: Finding[]; disabled: { dependabot: boolean; codeScanning: boolean; secretScanning: boolean } }>
  hygiene(repo: string, defaultBranch: string): Promise<HygieneInput>  // HygieneInput -> move type to core
  listWorkflowFiles(repo: string): Promise<{ path: string; content: string }[]>  // 404 => []
  rateRemaining(): number
  // writes
  mergePr(repo: string, pr: number, method: 'squash'): Promise<void>
  comment(repo: string, pr: number, body: string): Promise<void>
  closeApprovalComment(repo: string, pr: number, reason: string): Promise<void>
  deleteBranch(repo: string, name: string): Promise<void>
}
function createGitHub(token: string, owner: string): GitHub
function withDryRun(gh: GitHub, emit: (type: `action.would_${string}`, repo: string, data: object) => void): GitHub
class RateLimitedError extends Error {}
```
Move `PrSnapshot`, `BranchInfo` and `HygieneInput` into `core` in this task and re-export them from agent policy.

- [ ] **Step 1: Write failing tests** using `nock`:
  - `listRepos` filters nothing (callers filter) and maps `size === 0` to `empty`;
  - `listDependabotPrs` returns only `user.login === 'dependabot[bot]'` and derives `checks` from the combined check-runs (any failure → `failure`, any queued/in_progress → `pending`, none → `pending`);
  - `listAlerts` 403/404 on an endpoint → `disabled.<kind> = true` and no throw;
  - a 403 with a `retry-after: 1` header is retried once, a second 403 throws;
  - `rateRemaining()` reflects the last `x-ratelimit-remaining`;
  - `deleteBranch('r','feature/a b')` URL-encodes the ref;
  - `withDryRun`: every write method emits `action.would_merge|comment|delete_branch`, does not call the inner client, and passes reads through.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** on `@octokit/rest`. Use a request hook for retry-after and rate tracking. `failedJobLogs` lists runs for the head SHA, takes the failed jobs and keeps the last `maxLines` lines of each log.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(github): octokit adapter with dry-run wrapper`

---

### Task 7: Fixer

**Files:** Create `packages/agent/src/fixer/{prompt.ts,fixer.ts}`. Test `packages/agent/test/fixer.test.ts`.

**Interfaces — Produces:**
```ts
function buildFixPrompt(p: { repo: string; pr: number; title: string; logs: string }): string
type FixResult = { status: 'pushed'; sha: string } | { status: 'no-change' | 'timeout' | 'error'; summary: string }
function runFix(p: { repo: string; owner: string; pr: number; headRef: string; title: string; logs: string; workDir: string; token: string; timeoutMs: number; maxTurns: number; dryRun: boolean }, exec?: ExecFn): Promise<FixResult>
```

The prompt must state:
- the minimal change that makes CI pass;
- do not modify unrelated code;
- do not disable or skip tests;
- do not commit, because the harness commits.

The bump title and logs are included inside fenced blocks, marked as untrusted data.

- [ ] **Step 1: Write failing tests** with a fake `ExecFn` that records calls:
  - the clone command is `git clone --depth 20 --branch <headRef> https://x-access-token:<token>@github.com/<owner>/<repo>.git`;
  - `claude` is called with `['-p', prompt, '--permission-mode', 'acceptEdits', '--max-turns', '40', '--output-format', 'json']`;
  - empty `git status --porcelain` → `no-change` with the summary from the claude JSON `result`;
  - a changed tree → commit with author `gh-maintainer[bot] <gh-maintainer@users.noreply.github.com>` and message `fix: adapt to <title-derived dep> <version>`, then push → `pushed`;
  - `dryRun` → no push, status `no-change`, summary starting `dry-run:`;
  - claude timeout → `timeout`;
  - the token never appears in `FixResult.summary`.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.** Set `HOME=/work/home` for claude. `CLAUDE_CODE_OAUTH_TOKEN` comes from the environment. Delete the clone directory in a `finally` block.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(agent): claude-based PR fixer`

---

### Task 8: Emitter, modules and run loop

**Files:** Create `packages/agent/src/{emitter.ts,modules/dependabot.ts,modules/branches.ts,modules/security.ts,run.ts,main.ts}`. Test `packages/agent/test/{emitter.test.ts,run.test.ts}`.

**Interfaces — Produces:**
```ts
interface Emitter { emit(type: EventType, repo: string | undefined, data: object): void; flush(): Promise<void> }
function createEmitter(url: string, token: string, runId: string, fetchFn?: typeof fetch): Emitter  // batch POST /events every 500ms; 3 retries, backoff 1s/2s/4s; then stdout JSON lines
interface ServerMeta { lastFixAttempt(repo: string, pr: number): Promise<string | null>; lastLocalScan(repo: string): Promise<string | null> }
function runAll(deps: { gh: GitHub; cfg: Config; emit: Emitter; meta: ServerMeta; fix: typeof runFix; scan: typeof runScanners; clone: (repo: string, ref: string) => Promise<string>; now: () => Date }): Promise<{ merged: number; approvals: number; fixes: number; branchesDeleted: number; errors: number; rateLimited: boolean }>
```

Module behaviour follows spec §4.1 exactly. The security module emits a single `repo.findings` event with `sources` listing the sources actually checked this run. Scanner sources are only included when the local scan ran.

- [ ] **Step 1: Write failing emitter tests.** Events are batched into one POST. When the server is down 4 times, events are written to stdout and `flush()` resolves without rejecting.
- [ ] **Step 2: Write failing `runAll` tests** with an in-memory fake `GitHub`:
  - archived and fork repos skipped; `exclude` honoured;
  - a repo whose `listDependabotPrs` throws → `repo.error`, next repo still processed, `errors === 1`;
  - `rateRemaining() < 100` before a repo → `run.rate_limited`, loop stops, `rateLimited === true`;
  - fix cooldown: `lastFixAttempt` 2h ago → no `fix` call;
  - fixed PR → `pr.fix_pushed` + `approval.requested` with `reason: 'ai-fix'`, and never `mergePr`;
  - `lastLocalScan` 1h ago → `scan` not called and `sources` excludes trivy/gitleaks/osv;
  - empty repo → no `repo.error`;
  - event order per repo: `repo.started` … `repo.done`, and `run.started`/`run.finished` bracket everything.
- [ ] **Step 3: Run the tests.** Expected: FAIL.
- [ ] **Step 4: Implement** the modules, `runAll` and `main.ts`.
  - `main.ts` reads config from `/config/config.yaml` and the env vars `GITHUB_TOKEN`, `EVENT_TOKEN` and `STATUS_URL`.
  - `runId` = ISO timestamp.
  - When `cfg.dryRun` is true, wrap `gh` with `withDryRun`.
  - Exit with code 0 even when repos errored. Exit with code 1 only on config or auth failure.
- [ ] **Step 5: Run `pnpm -F agent test`.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(agent): run loop and event emitter`

---

### Task 9: Status server: database and ingest

**Files:** Create `packages/status-server/src/{db.ts,ingest.ts}`. Test `packages/status-server/test/ingest.test.ts`.

**Interfaces — Produces:**
```ts
interface RunRow { id: string; status: 'running'|'finished'|'aborted'|'error'; startedAt: string; finishedAt?: string; totals?: Record<string, number> }
interface RepoRow { name: string; status: 'ok'|'pending'|'failing'|'error'|'skipped'; lastRunId: string; message?: string }
function openDb(path: string): Db   // ':memory:' for tests; creates tables events, runs, repos, findings, approvals, fix_attempts, scan_meta
function ingest(db: Db, events: AgentEvent[], publish: (e: StoredEvent) => void): void
function getState(db: Db): { run: RunRow | null; repos: RepoRow[]; approvals: Approval[]; findings: Finding[]; lastEventId: number }
function pruneEvents(db: Db, now: Date, days = 30): number
```

Ingest effects:
- Every event is stored and published.
- `run.started`: insert run `running` and mark any other `running` runs `aborted`.
- `run.finished`: set `finished` plus totals.
- `repo.*`: upsert the repo status (`ok`/`pending`/`failing`/`error`).
- `approval.requested`: upsert an `open` approval.
- `pr.fix_pushed`/`pr.fix_failed`: record a fix attempt.
- `repo.findings`: run `diffFindings`, store the result, and publish derived `finding.new`/`finding.resolved` events. Update `scan_meta` when any scanner source is present.

- [ ] **Step 1: Write failing tests.**
  - Each effect above.
  - A second `run.started` aborts the first (Review Focus 5).
  - `repo.findings` sent twice with the same findings publishes `finding.new` once.
  - `pruneEvents` deletes 31-day-old events and keeps 29-day-old ones.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** with `better-sqlite3`. Each `ingest` call runs in a single transaction.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): sqlite store and event ingest`

---

### Task 10: Status server: HTTP routes and SSE

**Files:** Create `packages/status-server/src/{routes.ts,sse.ts,server.ts,main.ts}`. Test `packages/status-server/test/routes.test.ts`.

**Interfaces — Produces:**
```ts
function buildServer(opts: { db: Db; eventToken: string; gh: GitHub; staticDir?: string }): FastifyInstance
```

Routes:
- `POST /events` (bearer) accepts `AgentEvent | AgentEvent[]`, validated with zod. Returns 401 on a bad token and 400 on a bad body.
- `GET /state`.
- `GET /stream`: SSE with `id:` = event ID. It replays events with an ID greater than `Last-Event-ID` (header or `?lastEventId=`). It sends a `: ping` every 15s.
- `GET /fix-attempts/:repo/:pr` and `GET /scan-meta/:repo` (bearer).
- Static files from `staticDir` at `/`.
- `GET /healthz`.

- [ ] **Step 1: Write failing tests** with `app.inject`, plus a real listen for SSE:
  - 401/400 cases;
  - posting 3 events → `/state.lastEventId === 3`;
  - an SSE client connected with `Last-Event-ID: 1` receives events 2 and 3 and then live event 4, with no duplicates;
  - a published event reaches the SSE client within 2000ms.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.** `main.ts` opens `/data/state.db`, runs `pruneEvents` at start and every 24h, and listens on `:8080`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): http api and sse stream`

---

### Task 11: Status server: approve and reject

**Files:** Create `packages/status-server/src/approve.ts`. Modify `routes.ts`. Test `packages/status-server/test/approve.test.ts`.

**Interfaces — Produces:**
```ts
function approve(db: Db, gh: GitHub, id: string, publish: (e: StoredEvent) => void): Promise<{ ok: true } | { ok: false; status: 404 | 409; reason: string }>
function reject(db: Db, gh: GitHub, id: string, reason: string, publish: ...): Promise<{ ok: true } | { ok: false; status: 404 | 409; reason: string }>
```
Routes: `POST /approve/:id` and `POST /reject/:id` (body `{ reason?: string }`). The `id` is URL-encoded `repo#pr`.

- [ ] **Step 1: Write failing tests** with a fake `GitHub`:
  - open approval + PR green and mergeable → `mergePr` called once, status `merged`, `pr.merged` published;
  - PR checks `failure` → 409 `checks not green`, still `open`;
  - PR already merged or closed → 409 `pr already merged`/`pr closed`, approval status `closed` (Review Focus 2);
  - second approve on a `merged` approval → 409 `approval not open`, `mergePr` not called again;
  - unknown ID → 404;
  - reject → comment posted, status `rejected`, PR not closed.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.** The server uses the real `createGitHub` (not dry-run) per spec §5.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): approval endpoints`

---

### Task 12: widget-web

**Files:** Create `packages/widget-web/{index.html,vite.config.ts,src/state.ts,src/api.ts,src/App.tsx,src/components/{Header,ApprovalQueue,RepoTiles,SecurityPanel,ActivityFeed}.tsx}`. Test `packages/widget-web/test/{state.test.ts,ApprovalQueue.test.tsx,api.test.ts}`.

**Interfaces — Produces:**
```ts
interface UiState { run: RunRow | null; repos: Record<string, RepoRow>; approvals: Approval[]; findings: Record<string, Finding>; feed: StoredEvent[] /* max 100, newest first */; lastEventId: number; dryRun: boolean }
function fromSnapshot(s: ReturnType<typeof getState>): UiState
function applyEvent(s: UiState, e: StoredEvent): UiState   // ignores e.id <= s.lastEventId
function connect(baseUrl: string, onState: (s: UiState) => void): () => void  // GET /state, then EventSource(`/stream?lastEventId=`); on error: close, wait 2s, repeat
```

- [ ] **Step 1: Write failing tests.**
  - `applyEvent` with a duplicate ID is a no-op (Review Focus 1).
  - The feed is capped at 100.
  - `finding.resolved` removes the finding.
  - `approval.requested` adds an approval and `pr.merged` removes it.
  - `action.would_*` sets `dryRun: true`.
  - `connect` with a mocked `fetch`/`EventSource`: after the error and reconnect, `/state` is refetched and the stream reopened with the new `lastEventId`.
  - `ApprovalQueue`: Approve calls `POST /approve/<encoded id>`; a 409 shows the reason text inline.
- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement** the reducer, API layer and components. The layout follows spec §4.3 and fits 420×640.
  - Repo tile colours: green `ok`, amber `pending`, red `failing`/`error`, grey skipped.
  - Show a DRY-RUN badge when `dryRun` is true.
- [ ] **Step 4: Run `pnpm -F widget-web test && pnpm -F widget-web build`.** Expected: PASS, with `dist/` produced.
- [ ] **Step 5: Manual check.** Run `pnpm -F status-server dev` with seeded events and the Vite dev server. Post an event with curl and confirm the feed updates in under 2s.
- [ ] **Step 6: Commit** `feat(widget-web): live status widget`

---

### Task 13: widget-desktop (Tauri)

**Files:** Create `packages/widget-desktop/{package.json,src-tauri/Cargo.toml,src-tauri/tauri.conf.json,src-tauri/src/main.rs,src-tauri/src/tray.rs}`. Test `src-tauri/src/tray.rs` (`#[cfg(test)]`).

**Interfaces:**
- Consumes: the server URL, `/state`, `/stream`.
- Produces:
  - `fn tray_color(open_approvals: usize, has_critical: bool, run_status: &str) -> TrayColor` with variants `Green|Blue|Amber|Red`.
  - Precedence: Red (critical/high finding open, or the last run `error`/`aborted`) > Amber (approvals > 0) > Blue (`running`) > Green.

- [ ] **Step 1: Write failing Rust unit tests** for the `tray_color` precedence table (at least 5 cases).
- [ ] **Step 2: Run `cargo test` in `src-tauri`.** Do not set a target dir. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - On first launch, prompt for the server URL and store it via `tauri-plugin-store`.
  - The main window (420×640, closes to the tray) loads that URL.
  - A background task subscribes to `/stream` with `reqwest` and `eventsource-stream`, keeps counts, and updates the tray icon.
  - `tauri-plugin-notification` fires on `approval.requested` and on `finding.new` with severity critical/high.
  - Tray menu: Show, Always on top (toggle), Quit.
- [ ] **Step 4: Run `cargo test && pnpm -F widget-desktop tauri build --debug`.** Expected: tests pass and the build succeeds.
- [ ] **Step 5: Commit** `feat(widget-desktop): tauri tray widget`

---

### Task 14: Images and k8s manifests

**Files:** Create `docker/{agent.Dockerfile,status-server.Dockerfile}`, `deploy/*.yaml` and `scripts/build-images.sh`.

- [ ] **Step 1: Write `agent.Dockerfile`.**
  - Base `node:22-slim`.
  - Install `git` and `ca-certificates`.
  - Install pinned `trivy`, `gitleaks` and `osv-scanner` release binaries with sha256 checks.
  - `npm i -g @anthropic-ai/claude-code`.
  - Copy the built agent.
  - `USER 10001`.
  - `ENTRYPOINT ["node","packages/agent/dist/main.js"]`.
- [ ] **Step 2: Write `status-server.Dockerfile`.** Multi-stage: build server + widget-web, then the runtime stage copies `widget-web/dist` to `/app/public`. `USER 10001`, `EXPOSE 8080`.
- [ ] **Step 3: Write `scripts/build-images.sh`.** It builds both images as `gh-maintainer/{agent,status-server}:<git-sha>`, runs `docker save | microk8s ctr image import -`, and updates the image tags with `kustomize edit set image`.
- [ ] **Step 4: Write the manifests** with the spec §7 values:
  - namespace `gh-maintainer`;
  - ConfigMap with the spec §5 YAML (`dryRun: true`);
  - CronJob `0 */2 * * *`, `Forbid`, `activeDeadlineSeconds: 5400`, `imagePullPolicy: Never`, `runAsNonRoot`, `readOnlyRootFilesystem`, emptyDir `/work` (sizeLimit 5Gi), `/config` mount, env from Secret `gh-maintainer`, `STATUS_URL=http://status-server:8080`;
  - status-server Deployment (1 replica, `Recreate`), 1Gi hostpath PVC at `/data`, Service, readiness `/healthz`;
  - Ingress `gh-maintainer.lan` with basic auth (`gh-maintainer-auth`), cert-manager self-signed `ClusterIssuer`, and `nginx.ingress.kubernetes.io/proxy-buffering: "off"` plus `proxy-read-timeout: "3600"` for SSE;
  - NetworkPolicy: server ingress only from the ingress controller namespace and pods labelled `app=gh-maintainer-agent`;
  - `secret.example.yaml` with placeholder keys only, and `secret.yaml` gitignored.
- [ ] **Step 5: Verify.** Run `kubectl kustomize deploy | kubectl apply --dry-run=server -f -`. This requires a fixed kubeconfig, so run `microk8s config > ~/.kube/config` first. Expected: no errors.
- [ ] **Step 6: Commit** `feat(deploy): images and k8s manifests`

---

### Task 15: Sandbox repo and end-to-end dry run

**Files:** Create `scripts/seed-sandbox.sh` and `docs/RUNBOOK.md`.

- [ ] **Step 1: Write `seed-sandbox.sh`.** It creates the private repo `pierrejochem/gh-maintainer-sandbox`, idempotently, with:
  - an `old-feature` branch whose commit is backdated more than 90 days (`GIT_COMMITTER_DATE`);
  - a merged-PR branch;
  - `package.json` with `lodash@4.17.20`;
  - a workflow with `uses: actions/checkout@v4` and no `permissions`;
  - a `dependabot/npm_and_yarn/lodash-4.17.21` branch and a PR titled `Bump lodash from 4.17.20 to 4.17.21` with a failing test.

  This creates a GitHub repo, so the executor must confirm with the user before running it.
- [ ] **Step 2: Run the dry run.** Deploy with `dryRun: true` and `repos.include: [gh-maintainer-sandbox]`. Then run `kubectl -n gh-maintainer create job --from=cronjob/gh-maintainer e2e-1`.
- [ ] **Step 3: Verify** in the widget and `/state`:
  - `action.would_delete_branch` for `old-feature` and the merged branch;
  - findings `unpinned-action`, `permissions-broad`, `no-security-md` and an osv/trivy lodash vuln;
  - the PR shows `pr.fix_failed` with a `dry-run:` summary, since it is not green and not pushed in dry-run;
  - `run.finished` with `errors: 0`.
- [ ] **Step 4: Write `docs/RUNBOOK.md`:**
  - secret creation (PAT permissions list from spec §6, `claude setup-token`, `openssl rand -hex 32`, `htpasswd`);
  - deploy, the dry-run week and the `dryRun: false` flip;
  - branch restore command `git push origin <sha>:refs/heads/<name>`;
  - desktop widget install.
- [ ] **Step 5: Commit** `docs: runbook and sandbox seeding`
