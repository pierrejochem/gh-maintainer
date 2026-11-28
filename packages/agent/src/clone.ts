import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultExec, type ExecFn } from './exec.js';
import { scrubToken } from './scrub.js';

/** Timeout per git command: 5 minutes. */
export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Returns `deps.clone` for runAll: a shallow clone of `ref` into a fresh
 * `<workDir>/scan/<repo>-XXXXXX` dir. The token is only in the clone argv; the
 * remote is reset to the public URL right after, and errors are token-scrubbed.
 * On failure the dir is removed. The caller removes it after a successful clone.
 */
export function createClone(owner: string, token: string, workDir: string, exec: ExecFn = defaultExec) {
  return async (repo: string, ref: string): Promise<string> => {
    const parent = join(workDir, 'scan');
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(join(parent, `${repo}-`));
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete env.GITHUB_TOKEN;
    delete env.EVENT_TOKEN;
    const git = async (args: string[], step: string) => {
      const res = await exec('git', args, { cwd: parent, timeoutMs: CLONE_TIMEOUT_MS, env });
      if (res.code !== 0) throw new Error(`git ${step} failed with exit code ${res.code}`);
    };
    try {
      await git(
        ['clone', '--depth', '1', '--branch', ref, `https://x-access-token:${token}@github.com/${owner}/${repo}.git`, dir],
        'clone',
      );
      await git(['-C', dir, 'remote', 'set-url', 'origin', `https://github.com/${owner}/${repo}.git`], 'remote set-url');
      return dir;
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw new Error(scrubToken(e instanceof Error ? e.message : String(e), token));
    }
  };
}
