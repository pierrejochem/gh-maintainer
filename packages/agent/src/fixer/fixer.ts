import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultExec, type ExecFn } from '../exec.js';
import { buildFixPrompt } from './prompt.js';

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
}

/** Per-git-command timeout: 5 minutes. */
export const GIT_TIMEOUT_MS = 5 * 60 * 1000;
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

/** process.env minus GitHub/event tokens. */
function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];
  return env;
}

/** claude's env: scrubbed, with HOME pointed at the writable work dir. */
function claudeEnv(): NodeJS.ProcessEnv {
  return { ...scrubbedEnv(), HOME: CLAUDE_HOME };
}

/**
 * Env for git commands that run after claude touched the checkout: scrubbed,
 * and ignoring global and system config so only the (hash-checked) repo config applies.
 */
function hardenedGitEnv(): NodeJS.ProcessEnv {
  return { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
}

/** `-c` overrides that disable hooks and fsmonitor for post-claude git commands. */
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

/** sha256 of `<dir>/.git/config`, or null when it is missing. */
async function gitConfigHash(dir: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(join(dir, '.git', 'config'))).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Clones the PR branch, runs Claude Code headless to make a minimal CI fix,
 * then commits and pushes it. The token appears only in the clone and push
 * argv (the remote is reset right after cloning), is withheld from claude's
 * env, and is scrubbed from every string in the result. After claude runs,
 * the checkout is untrusted: a changed `.git/config` aborts, and every later
 * git command runs with hooks/fsmonitor disabled, no global/system config,
 * a token-free env and `--no-verify`. Changes under `.github/` are refused.
 * The clone directory is always removed. `dryRun` never commits or pushes.
 */
export async function runFix(p: FixParams, exec: ExecFn = defaultExec): Promise<FixResult> {
  const dir = join(p.workDir, `${p.repo}-${p.pr}`);
  const publicUrl = `https://github.com/${p.owner}/${p.repo}.git`;
  const authUrl = `https://x-access-token:${p.token}@github.com/${p.owner}/${p.repo}.git`;
  const scrub = (s: string) => (p.token ? s.split(p.token).join('***') : s);
  const scrubResult = (r: FixResult): FixResult => (r.status === 'pushed' ? { status: 'pushed', sha: scrub(r.sha) } : { status: r.status, summary: scrub(r.summary) });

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
  const gitAfter = (args: string[], label: string) => run([...HARDENED_GIT_ARGS, '-C', dir, ...args], dir, label, hardenedGitEnv());

  try {
    await mkdir(p.workDir, { recursive: true });
    await rm(dir, { recursive: true, force: true });
    await run(['clone', '--depth', '20', '--branch', p.headRef, authUrl, dir], p.workDir, 'clone');
    await run(['-C', dir, 'remote', 'set-url', 'origin', publicUrl], p.workDir, 'remote set-url');
    const configHash = await gitConfigHash(dir);
    if (configHash === null) return scrubResult({ status: 'error', summary: 'clone has no .git/config' });

    const prompt = buildFixPrompt({ repo: `${p.owner}/${p.repo}`, pr: p.pr, title: p.title, logs: p.logs });
    let out: { code: number; stdout: string };
    try {
      out = await exec(
        'claude',
        ['-p', prompt, '--permission-mode', 'acceptEdits', '--max-turns', String(p.maxTurns), '--output-format', 'json'],
        { cwd: dir, timeoutMs: p.timeoutMs, env: claudeEnv() },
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

    // From here on the checkout is untrusted: claude could have planted hooks or config.
    if ((await gitConfigHash(dir)) !== configHash) return { status: 'error', summary: 'refusing: .git/config modified' };

    const paths = porcelainPaths(await gitAfter(['status', '--porcelain'], 'status'));
    if (touchesGithubDir(paths)) return { status: 'error', summary: 'refusing: change touches .github/ — needs a human' };
    const changed = paths.length > 0;
    if (p.dryRun) return scrubResult({ status: 'no-change', summary: `dry-run: ${summary || (changed ? 'changes detected' : 'no changes')}` });
    if (!changed) return scrubResult({ status: 'no-change', summary });

    await gitAfter(['add', '-A'], 'add');
    await gitAfter(['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'commit', '--no-verify', '-am', commitMessage(p.title)], 'commit');
    const sha = (await gitAfter(['rev-parse', 'HEAD'], 'rev-parse')).trim();
    await gitAfter(['push', '--no-verify', authUrl, `HEAD:refs/heads/${p.headRef}`], 'push');
    return scrubResult({ status: 'pushed', sha });
  } catch (err) {
    const msg = err instanceof StepError ? err.message : `fixer failed: ${err instanceof Error ? err.message : String(err)}`;
    return scrubResult({ status: 'error', summary: msg });
  } finally {
    // Never let cleanup replace the result.
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
