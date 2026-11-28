import { mkdir, rm } from 'node:fs/promises';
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

/** process.env minus GitHub/event tokens, with HOME pointed at the writable work dir. */
function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: CLAUDE_HOME };
  for (const k of SECRET_ENV) delete env[k];
  return env;
}

/** Extracts `result` from claude's JSON output; falls back to the raw stdout (truncated). */
function claudeSummary(stdout: string): string {
  try {
    const json: unknown = JSON.parse(stdout);
    if (json && typeof json === 'object' && 'result' in json && typeof json.result === 'string') return json.result;
  } catch {
    // fall through to raw stdout
  }
  return stdout.slice(0, SUMMARY_MAX);
}

/**
 * Clones the PR branch, runs Claude Code headless to make a minimal CI fix,
 * then commits and pushes it. The token appears only in the clone and push
 * argv (the remote is reset right after cloning), is withheld from claude's
 * env, and is scrubbed from every string in the result. The clone directory
 * is always removed. `dryRun` runs clone and claude but never commits or pushes.
 */
export async function runFix(p: FixParams, exec: ExecFn = defaultExec): Promise<FixResult> {
  const dir = join(p.workDir, `${p.repo}-${p.pr}`);
  const publicUrl = `https://github.com/${p.owner}/${p.repo}.git`;
  const authUrl = `https://x-access-token:${p.token}@github.com/${p.owner}/${p.repo}.git`;
  const scrub = (s: string) => (p.token ? s.split(p.token).join('***') : s);
  const scrubResult = (r: FixResult): FixResult => (r.status === 'pushed' ? { status: 'pushed', sha: scrub(r.sha) } : { status: r.status, summary: scrub(r.summary) });

  const git = async (args: string[], cwd: string, label: string): Promise<string> => {
    let res: { code: number; stdout: string };
    try {
      res = await exec('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
    } catch (err) {
      const why = err instanceof Error ? (err.name === 'TimeoutError' ? 'timed out' : err.message) : 'failed to start';
      throw new StepError(`git ${label} failed: ${why}`);
    }
    if (res.code !== 0) throw new StepError(`git ${label} exited with code ${res.code}`);
    return res.stdout;
  };

  try {
    await mkdir(p.workDir, { recursive: true });
    await rm(dir, { recursive: true, force: true });
    await git(['clone', '--depth', '20', '--branch', p.headRef, authUrl, dir], p.workDir, 'clone');
    await git(['-C', dir, 'remote', 'set-url', 'origin', publicUrl], p.workDir, 'remote set-url');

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
    const summary = claudeSummary(out.stdout);
    if (out.code !== 0) return scrubResult({ status: 'error', summary: `claude exited with code ${out.code}: ${summary}` });

    const changed = (await git(['-C', dir, 'status', '--porcelain'], dir, 'status')).trim() !== '';
    if (p.dryRun) return scrubResult({ status: 'no-change', summary: `dry-run: ${summary || (changed ? 'changes detected' : 'no changes')}` });
    if (!changed) return scrubResult({ status: 'no-change', summary });

    await git(['-C', dir, 'add', '-A'], dir, 'add');
    await git(
      ['-C', dir, '-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'commit', '-am', commitMessage(p.title)],
      dir,
      'commit',
    );
    const sha = (await git(['-C', dir, 'rev-parse', 'HEAD'], dir, 'rev-parse')).trim();
    await git(['-C', dir, 'push', authUrl, `HEAD:refs/heads/${p.headRef}`], dir, 'push');
    return scrubResult({ status: 'pushed', sha });
  } catch (err) {
    const msg = err instanceof StepError ? err.message : `fixer failed: ${err instanceof Error ? err.message : String(err)}`;
    return scrubResult({ status: 'error', summary: msg });
  } finally {
    // Never let cleanup replace the result.
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
