import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readlink, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultExec, type ExecFn } from '../exec.js';
import { buildConflictPrompt, buildFixPrompt } from './prompt.js';

export type FixResult = { status: 'pushed'; sha: string } | { status: 'no-change' | 'timeout' | 'error'; summary: string };

export interface FixParams {
  repo: string;
  owner: string;
  pr: number;
  headRef: string;
  title: string;
  logs: string;
  /** Parent directory; the PR is cloned into `<workDir>/<repo>-<pr>`. */
  workDir: string;
  token: string;
  /** Timeout for the claude call. */
  timeoutMs: number;
  maxTurns: number;
  dryRun: boolean;
  /** Claude Code OAuth token. Injected only into claude's env, never into git's or process.env. */
  claudeOAuthToken?: string;
  /** Other secret values (e.g. EVENT_TOKEN): a staged diff containing one is refused; scrubbed from every summary. */
  extraSecrets?: string[];
  /** 'checks' (default): fix failing CI. 'conflict': merge `baseRef` in and resolve the conflicts. */
  mode?: 'checks' | 'conflict';
  /** Base branch to merge; required in conflict mode. */
  baseRef?: string;
}

/** Per-git-command timeout: 5 minutes. */
export const GIT_TIMEOUT_MS = 5 * 60 * 1000;
/** Conflict mode clones the full history of the PR branch: 15 minutes. */
export const CONFLICT_CLONE_TIMEOUT_MS = 15 * 60 * 1000;
/** HOME for the claude process (writable emptyDir in the pod). */
export const CLAUDE_HOME = '/work/home';
const SUMMARY_MAX = 2000;
const BOT_NAME = 'gh-maintainer[bot]';
const BOT_EMAIL = 'gh-maintainer@users.noreply.github.com';
/** Env vars never handed to claude: the CI logs and PR title it reads are untrusted. */
const SECRET_ENV = ['GITHUB_TOKEN', 'GH_TOKEN', 'EVENT_TOKEN'];

/** Thrown for a failed step; its message becomes the error summary. */
class StepError extends Error {}

/** `fix: adapt to <dep> <version>` from a Dependabot title, or a generic message. */
export function commitMessage(title: string): string {
  const m = /bump (\S+) from \S+ to (\S+)/i.exec(title);
  return m ? `fix: adapt to ${m[1]} ${m[2]}` : 'fix: adapt to dependency update';
}

/** Commit message of a conflict-resolution merge. */
export function conflictCommitMessage(baseRef: string): string {
  return `Resolve merge conflicts with ${baseRef}`;
}

/** Leftover conflict markers (`git grep -E`): a line starting with 7 `<` or `>` and then a space or the end. */
const MARKER_RE = '^(<{7}|>{7})( |$)';

/** process.env minus GitHub/event tokens. */
function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];
  return env;
}

/** claude's env: scrubbed, with HOME pointed at the writable work dir and the OAuth token when given. */
function claudeEnv(oauthToken?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...scrubbedEnv(), HOME: CLAUDE_HOME };
  if (oauthToken) env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  return env;
}

/**
 * Env for git commands that run after claude touched the work tree: scrubbed,
 * inherited GIT_* vars dropped, global and system config ignored, and the git
 * dir pinned to `gitDir` (outside claude's tree) so nothing in the work tree is
 * ever read as repository metadata.
 */
function hardenedGitEnv(gitDir: string, workTree: string): NodeJS.ProcessEnv {
  const env = scrubbedEnv();
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return {
    ...env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: workTree,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * `-c` overrides that disable hooks and fsmonitor for post-claude git commands.
 * (`-c url.https://github.com/.insteadOf=` is deliberately absent: an empty
 * insteadOf matches every URL and rewrites the push URL to
 * `https://github.com/https://x-access-token:...`, verified with git 2.53.)
 */
export const HARDENED_GIT_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/** Parsed claude JSON output: `result` as summary (raw stdout, truncated, if unparseable). */
function parseClaude(stdout: string): { summary: string; isError: boolean } {
  try {
    const json: unknown = JSON.parse(stdout);
    if (json && typeof json === 'object') {
      const o = json as { result?: unknown; is_error?: unknown; subtype?: unknown };
      const isError = o.is_error === true || (typeof o.subtype === 'string' && o.subtype.startsWith('error'));
      if (typeof o.result === 'string') return { summary: o.result, isError };
      return { summary: isError && typeof o.subtype === 'string' ? o.subtype : stdout.slice(0, SUMMARY_MAX), isError };
    }
  } catch {
    // fall through to raw stdout
  }
  return { summary: stdout.slice(0, SUMMARY_MAX), isError: false };
}

/** Paths from `git status --porcelain` (v1) output; renames yield both sides. */
export function porcelainPaths(out: string): string[] {
  const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
  return out
    .split('\n')
    .filter((l) => l.length > 3)
    .flatMap((l) => l.slice(3).split(' -> '))
    .map(unquote);
}

const touchesGithubDir = (paths: string[]) => paths.some((f) => f === '.github' || f.startsWith('.github/'));

/** Files that redirect git to config/objects elsewhere; none exist in a fresh clone. */
export const GITDIR_REDIRECTS = ['commondir', 'config.worktree', join('objects', 'info', 'alternates')];

const exists = (path: string) => lstat(path).then(() => true, () => false);

/**
 * Staged entries from `git diff --cached --raw --no-renames` that would smuggle
 * a repository into the push: gitlinks (mode 160000) or any `.git` path segment.
 */
export function unsafeStagedPaths(raw: string): string[] {
  const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
  const bad: string[] = [];
  for (const line of raw.split('\n')) {
    const tab = line.indexOf('\t');
    if (!line.startsWith(':') || tab < 0) continue;
    const [srcMode, dstMode] = line.slice(1, tab).split(' ');
    const path = unquote(line.slice(tab + 1));
    const gitSegment = path.split('/').some((seg) => seg.toLowerCase() === '.git');
    if (srcMode === '160000' || dstMode === '160000' || gitSegment) bad.push(path);
  }
  return bad;
}

/**
 * sha256 of what is at `path` without following links: file content, link
 * target (`link:` prefix), `dir`, or null when nothing is there.
 */
async function pathFingerprint(path: string): Promise<string | null> {
  try {
    const st = await lstat(path);
    const h = createHash('sha256');
    if (st.isSymbolicLink()) h.update(`link:${await readlink(path)}`);
    else if (st.isFile()) h.update(await readFile(path));
    else h.update('dir');
    return h.digest('hex');
  } catch {
    return null;
  }
}

/** sha256 of `<gitDir>/config`, or null when it is missing. */
async function gitConfigHash(gitDir: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(join(gitDir, 'config'))).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Clones the PR branch, runs Claude Code headless to make a minimal CI fix,
 * then commits and pushes it. The token appears only in the clone and push
 * argv (the remote is reset right after cloning), is withheld from claude's
 * env, and is scrubbed from every string in the result. Before claude runs,
 * `.git` is moved out of the clone into an unpredictable `mkdtemp` dir
 * (`<workDir>/.gd-XXXXXX/git`), so claude never sees repository metadata.
 * After claude, a changed git config, a git-dir redirect file
 * (`GITDIR_REDIRECTS`) or a recreated `<clone>/.git` aborts; staged gitlinks
 * or `.git` paths, and a staged diff containing the GitHub token, the OAuth
 * token or any `extraSecrets` value, are refused before commit; and every later git command runs with explicit
 * GIT_DIR/GIT_WORK_TREE, hooks/fsmonitor disabled, no global/system config,
 * a token-free env and `--no-verify`. Changes under `.github/` are refused.
 * Both directories are always removed. `dryRun` never commits or pushes.
 */
export async function runFix(p: FixParams, exec: ExecFn = defaultExec): Promise<FixResult> {
  const conflictMode = p.mode === 'conflict';
  if (conflictMode && !p.baseRef) return { status: 'error', summary: 'conflict mode needs baseRef' };
  const baseRef = p.baseRef ?? '';
  const dir = join(p.workDir, `${p.repo}-${p.pr}`);
  /** mkdtemp parent of the moved git dir; set once created. */
  let gitTmp: string | undefined;
  let gitDir = '';
  const publicUrl = `https://github.com/${p.owner}/${p.repo}.git`;
  const authUrl = `https://x-access-token:${p.token}@github.com/${p.owner}/${p.repo}.git`;
  const secrets = [p.token, p.claudeOAuthToken, ...(p.extraSecrets ?? [])].filter((t): t is string => !!t);
  const scrub = (s: string) => secrets.reduce((acc, t) => acc.split(t).join('***'), s);
  const scrubResult = (r: FixResult): FixResult => (r.status === 'pushed' ? { status: 'pushed', sha: scrub(r.sha) } : { status: r.status, summary: scrub(r.summary) });

  /** Runs git; exit codes in `ok` (default 0) succeed, anything else is a StepError. Returns stdout and code. */
  const runCode = async (args: string[], cwd: string, label: string, env?: NodeJS.ProcessEnv, ok: readonly number[] = [0], timeoutMs = GIT_TIMEOUT_MS) => {
    let res: { code: number; stdout: string };
    try {
      res = await exec('git', args, env ? { cwd, timeoutMs, env } : { cwd, timeoutMs });
    } catch (err) {
      const why = err instanceof Error ? (err.name === 'TimeoutError' ? 'timed out' : err.message) : 'failed to start';
      throw new StepError(`git ${label} failed: ${why}`);
    }
    if (!ok.includes(res.code)) throw new StepError(`git ${label} exited with code ${res.code}`);
    return res;
  };
  const run = async (args: string[], cwd: string, label: string, env?: NodeJS.ProcessEnv): Promise<string> => {
    let res: { code: number; stdout: string };
    try {
      res = await exec('git', args, env ? { cwd, timeoutMs: GIT_TIMEOUT_MS, env } : { cwd, timeoutMs: GIT_TIMEOUT_MS });
    } catch (err) {
      const why = err instanceof Error ? (err.name === 'TimeoutError' ? 'timed out' : err.message) : 'failed to start';
      throw new StepError(`git ${label} failed: ${why}`);
    }
    if (res.code !== 0) throw new StepError(`git ${label} exited with code ${res.code}`);
    return res.stdout;
  };
  /** git in the checkout after claude ran: hardened argv and env. */
  const gitAfter = (args: string[], label: string) => run([...HARDENED_GIT_ARGS, '-C', dir, ...args], dir, label, hardenedGitEnv(gitDir, dir));
  const cleanup = () =>
    Promise.allSettled([dir, gitTmp].filter((d): d is string => d !== undefined).map((d) => rm(d, { recursive: true, force: true })));

  try {
    await mkdir(p.workDir, { recursive: true });
    await cleanup();
    // A merge needs the merge base: conflict mode clones the full history of the PR branch only.
    if (conflictMode) {
      await runCode(['clone', '--single-branch', '--branch', p.headRef, authUrl, dir], p.workDir, 'clone', undefined, [0], CONFLICT_CLONE_TIMEOUT_MS);
    } else {
      await run(['clone', '--depth', '20', '--branch', p.headRef, authUrl, dir], p.workDir, 'clone');
    }
    await run(['-C', dir, 'remote', 'set-url', 'origin', publicUrl], p.workDir, 'remote set-url');
    const ident = ['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`];
    /** Conflict mode: paths left unmerged by merging the base in (before claude runs). */
    let conflicted: string[] = [];
    if (conflictMode) {
      // --literal-pathspecs: path arguments are file names, never pathspec magic.
      const g = (args: string[], label: string, ok?: readonly number[]) =>
        runCode([...HARDENED_GIT_ARGS, ...ident, '--literal-pathspecs', '-C', dir, ...args], p.workDir, label, undefined, ok);
      await g(['fetch', '--no-tags', authUrl, `refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], 'fetch');
      // Exit 1 = merge stopped on conflicts.
      await g(['merge', '--no-ff', '--no-commit', `refs/remotes/origin/${baseRef}`], 'merge', [0, 1]);
      // No MERGE_HEAD: the base was already merged in (a stale `behind`), nothing to do.
      if ((await g(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 'rev-parse MERGE_HEAD', [0, 1])).code === 1) {
        return scrubResult({ status: 'no-change', summary: `already up to date with ${baseRef}` });
      }
      // The token has no Workflows permission: GitHub rejects a push that changes workflow files,
      // including a merge that only brings in the base's workflow changes. Stop before claude runs.
      const workflows = (await g(['diff', '--cached', '--name-only', '-z', 'HEAD', '--', '.github/workflows'], 'diff --cached')).stdout;
      if (workflows.split('\0').some((f) => f !== '')) {
        return scrubResult({ status: 'error', summary: 'refusing: the base changed .github/workflows; the token cannot push workflow changes — needs a human' });
      }
      conflicted = (await g(['diff', '--name-only', '--diff-filter=U', '-z'], 'diff --diff-filter=U')).stdout.split('\0').filter((f) => f !== '');
      if (touchesGithubDir(conflicted)) return scrubResult({ status: 'error', summary: 'refusing: conflicts under .github/ — needs a human' });
      if (conflicted.length === 0) {
        // Clean merge (an out-of-date PR): nothing for claude to do.
        if (p.dryRun) return scrubResult({ status: 'no-change', summary: 'dry-run: clean merge' });
        await g(['commit', '--no-verify', '-m', conflictCommitMessage(baseRef)], 'commit');
        const sha = (await g(['rev-parse', 'HEAD'], 'rev-parse')).stdout.trim();
        await g(['push', '--no-verify', authUrl, `HEAD:refs/heads/${p.headRef}`], 'push');
        return scrubResult({ status: 'pushed', sha });
      }
    }
    // What each conflicted path looked like before claude, to tell which ones it resolved.
    const before = new Map<string, string | null>();
    for (const f of conflicted) before.set(f, await pathFingerprint(join(dir, f)));
    // Claude must never have a .git in its tree: move it to an unpredictable sibling dir.
    gitTmp = await mkdtemp(join(p.workDir, '.gd-'));
    gitDir = join(gitTmp, 'git');
    await rename(join(dir, '.git'), gitDir);
    const configHash = await gitConfigHash(gitDir);
    if (configHash === null) return scrubResult({ status: 'error', summary: 'clone has no .git/config' });

    const prompt = conflictMode
      ? buildConflictPrompt({ repo: `${p.owner}/${p.repo}`, pr: p.pr, title: p.title, baseRef, files: conflicted })
      : buildFixPrompt({ repo: `${p.owner}/${p.repo}`, pr: p.pr, title: p.title, logs: p.logs });
    let out: { code: number; stdout: string };
    try {
      out = await exec(
        'claude',
        ['-p', prompt, '--permission-mode', 'acceptEdits', '--max-turns', String(p.maxTurns), '--output-format', 'json'],
        { cwd: dir, timeoutMs: p.timeoutMs, env: claudeEnv(p.claudeOAuthToken) },
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        return scrubResult({ status: 'timeout', summary: `claude timed out after ${Math.round(p.timeoutMs / 1000)}s` });
      }
      return scrubResult({ status: 'error', summary: `claude failed: ${err instanceof Error ? err.message : 'failed to start'}` });
    }
    const { summary, isError } = parseClaude(out.stdout);
    if (out.code !== 0) return scrubResult({ status: 'error', summary: `claude exited with code ${out.code}: ${summary}` });
    if (isError) return scrubResult({ status: 'error', summary: `claude reported an error: ${summary}` });

    // From here on the work tree is untrusted. A .git in it (file or dir, e.g. with
    // a commondir pointing elsewhere) would be a planted repository: refuse.
    if (await exists(join(dir, '.git'))) {
      return { status: 'error', summary: 'refusing: .git created in the work tree' };
    }
    // Defence in depth: the moved git dir is outside claude's cwd but check it anyway.
    if ((await gitConfigHash(gitDir)) !== configHash) return { status: 'error', summary: 'refusing: .git/config modified' };
    for (const f of GITDIR_REDIRECTS) {
      if (await exists(join(gitDir, f))) return { status: 'error', summary: `refusing: git dir contains ${f}` };
    }

    // Conflict mode: the merged base files are already staged, so only claude's
    // own edits (work tree vs index, plus new files) count; the conflicted files are among them.
    const nul = (out: string) => out.split('\0').filter((f) => f !== '');
    const paths = conflictMode
      ? [
          ...nul(await gitAfter(['diff', '--name-only', '-z'], 'diff --name-only')),
          ...nul(await gitAfter(['ls-files', '--others', '--exclude-standard', '-z'], 'ls-files')),
        ]
      : porcelainPaths(await gitAfter(['status', '--porcelain'], 'status'));
    if (touchesGithubDir(paths)) return { status: 'error', summary: 'refusing: change touches .github/ — needs a human' };
    if (conflictMode) {
      // A conflict without markers (modify/delete, binary) would otherwise be committed as whatever is on disk.
      const untouched: string[] = [];
      for (const [f, fp] of before) if ((await pathFingerprint(join(dir, f))) === fp) untouched.push(f);
      if (untouched.length > 0) return scrubResult({ status: 'error', summary: `conflicts left unresolved in: ${untouched.slice(0, 5).join(', ')}` });
    }
    const changed = paths.length > 0;
    if (p.dryRun) return scrubResult({ status: 'no-change', summary: `dry-run: ${summary || (changed ? 'changes detected' : 'no changes')}` });
    if (!changed) return scrubResult({ status: 'no-change', summary });

    await gitAfter(['add', '-A'], 'add');
    if (conflictMode) {
      // git grep: exit 0 = markers found, 1 = none.
      const hits = await runCode(
        [...HARDENED_GIT_ARGS, '--literal-pathspecs', '-C', dir, 'grep', '--cached', '-l', '-E', MARKER_RE, '--', ...conflicted],
        dir,
        'grep',
        hardenedGitEnv(gitDir, dir),
        [0, 1],
      );
      if (hits.code === 0) return scrubResult({ status: 'error', summary: `unresolved conflict markers in: ${hits.stdout.trim().split('\n').slice(0, 5).join(', ')}` });
    }
    const unsafe = unsafeStagedPaths(await gitAfter(['diff', '--cached', '--raw', '--no-renames'], 'diff --cached'));
    if (unsafe.length > 0) return scrubResult({ status: 'error', summary: `refusing: staged gitlink or .git path: ${unsafe.slice(0, 5).join(', ')}` });
    // A pushed secret would land in the PR (and run in its CI): refuse. --text so "binary" files are checked too;
    // no external diff drivers or textconv (the work tree's .gitattributes is untrusted).
    const patch = await gitAfter(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--text', '--no-color'], 'diff --cached');
    if (secrets.some((t) => patch.includes(t))) return { status: 'error', summary: 'refusing: diff contains a secret' };
    const message = conflictMode ? conflictCommitMessage(baseRef) : commitMessage(p.title);
    await gitAfter([...ident, 'commit', '--no-verify', '-am', message], 'commit');
    const sha = (await gitAfter(['rev-parse', 'HEAD'], 'rev-parse')).trim();
    await gitAfter(['push', '--no-verify', authUrl, `HEAD:refs/heads/${p.headRef}`], 'push');
    return scrubResult({ status: 'pushed', sha });
  } catch (err) {
    const msg = err instanceof StepError ? err.message : `fixer failed: ${err instanceof Error ? err.message : String(err)}`;
    return scrubResult({ status: 'error', summary: msg });
  } finally {
    // Never let cleanup replace the result.
    await cleanup().catch(() => undefined);
  }
}
