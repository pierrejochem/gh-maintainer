import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CLONE_TIMEOUT_MS } from './clone.js';
import { defaultExec, type ExecFn } from './exec.js';
import { scrubToken } from './scrub.js';

/** Most conflicting paths reported per PR; the rest is flagged as truncated. */
export const MAX_CONFLICT_FILES = 200;

/**
 * Conflicting paths from `git merge-tree --write-tree --name-only --no-messages -z`:
 * `<tree oid>\0<path>\0<path>\0…`. Exit 0 = clean, 1 = conflicts, anything else throws.
 */
export function parseMergeTree(stdout: string, code: number): string[] {
  if (code === 0) return [];
  if (code !== 1) throw new Error(`merge-tree exited with code ${code}`);
  const [, ...paths] = stdout.split('\0');
  return [...new Set(paths.filter((p) => p !== ''))];
}

/**
 * Returns `deps.conflictFiles`: the paths that conflict when `baseRef` is
 * merged into `headRef`, found without a checkout (blobless clone + fetch +
 * merge-tree in `<workDir>/conflicts/<repo>-XXXXXX`). The token is only in
 * argv, the remote is reset to the public URL, errors are token-scrubbed and
 * the dir is always removed.
 */
export function createConflictFiles(owner: string, token: string, workDir: string, exec: ExecFn = defaultExec) {
  return async (repo: string, headRef: string, baseRef: string): Promise<{ files: string[]; truncated: boolean }> => {
    const parent = join(workDir, 'conflicts');
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(join(parent, `${repo}-`));
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    delete env.GITHUB_TOKEN;
    delete env.EVENT_TOKEN;
    const publicUrl = `https://github.com/${owner}/${repo}.git`;
    const authUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
    // Blobless: merge-tree fetches blobs lazily from the promisor remote (origin, public URL).
    // insteadOf authenticates those fetches with the token in argv only, never in .git/config.
    const auth = ['-c', `url.${authUrl}.insteadOf=${publicUrl}`];
    const git = (args: string[]) => exec('git', args, { cwd: parent, timeoutMs: CLONE_TIMEOUT_MS, env });
    const step = async (args: string[], name: string) => {
      const res = await git(args);
      if (res.code !== 0) throw new Error(`git ${name} failed with exit code ${res.code}`);
    };
    try {
      await step(['clone', '--filter=blob:none', '--no-checkout', '--branch', headRef, authUrl, dir], 'clone');
      await step(['-C', dir, 'remote', 'set-url', 'origin', publicUrl], 'remote set-url');
      await step([...auth, '-C', dir, 'fetch', '--filter=blob:none', 'origin', `refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`], 'fetch');
      const res = await git([...auth, '-C', dir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `refs/remotes/origin/${baseRef}`, 'HEAD']);
      const files = parseMergeTree(res.stdout, res.code);
      return { files: files.slice(0, MAX_CONFLICT_FILES), truncated: files.length > MAX_CONFLICT_FILES };
    } catch (e) {
      throw new Error(scrubToken(e instanceof Error ? e.message : String(e), token));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
