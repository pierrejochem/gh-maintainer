import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createConflictFiles, MAX_CONFLICT_FILES, parseMergeTree } from '../src/conflicts.js';
import type { ExecFn } from '../src/exec.js';

const TOKEN = 'ghp_CONFLICTSECRET42';
const OID = 'b59629f1b3a994f99037cd40c4188e282081ed9b';
let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'ghm-conflicts-'));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

test('parseMergeTree: clean merge has no files', () => expect(parseMergeTree(`${OID}\0`, 0)).toEqual([]));

test('parseMergeTree: conflicted paths kept exactly (spaces, newline, unicode)', () =>
  expect(parseMergeTree(`${OID}\0a.json\0dir/my file.ts\0naïve\nname.md\0`, 1)).toEqual(['a.json', 'dir/my file.ts', 'naïve\nname.md']));

test('parseMergeTree: dedupes paths', () => expect(parseMergeTree(`${OID}\0a\0a\0b\0`, 1)).toEqual(['a', 'b']));

test('parseMergeTree: other exit codes throw', () => expect(() => parseMergeTree('', 128)).toThrow('merge-tree exited with code 128'));

/** exec fake: records argv, answers merge-tree with `mergeTree`. */
function fake(mergeTree: { code: number; stdout: string }) {
  const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const exec: ExecFn = async (_cmd, args, opts) => {
    calls.push({ args, env: opts.env });
    return args.includes('merge-tree') ? mergeTree : { code: 0, stdout: '' };
  };
  return { calls, exec };
}

test('clones blobless, fetches the base and runs merge-tree; removes the dir', async () => {
  const { calls, exec } = fake({ code: 1, stdout: `${OID}\0pnpm-lock.yaml\0` });
  const res = await createConflictFiles('pierrejochem', TOKEN, work, exec)('demo', 'dependabot/npm/x', 'main');
  expect(res).toEqual({ files: ['pnpm-lock.yaml'], truncated: false });
  const dir = calls[0]!.args.at(-1)!;
  const AUTH = ['-c', `url.https://x-access-token:${TOKEN}@github.com/pierrejochem/demo.git.insteadOf=https://github.com/pierrejochem/demo.git`];
  expect(dir.startsWith(join(work, 'conflicts', 'demo-'))).toBe(true);
  expect(calls.map((c) => c.args)).toEqual([
    ['clone', '--filter=blob:none', '--no-checkout', '--branch', 'dependabot/npm/x', `https://x-access-token:${TOKEN}@github.com/pierrejochem/demo.git`, dir],
    ['-C', dir, 'remote', 'set-url', 'origin', 'https://github.com/pierrejochem/demo.git'],
    // Lazy blob fetches go to the promisor remote: authenticate them through insteadOf (argv only, never .git/config).
    [...AUTH, '-C', dir, 'fetch', '--filter=blob:none', 'origin', 'refs/heads/main:refs/remotes/origin/main'],
    [...AUTH, '-C', dir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'refs/remotes/origin/main', 'HEAD'],
  ]);
  expect(calls.every((c) => c.env?.GIT_TERMINAL_PROMPT === '0' && c.env.GITHUB_TOKEN === undefined)).toBe(true);
  expect(existsSync(dir)).toBe(false);
});

test(`caps the list at ${MAX_CONFLICT_FILES} paths`, async () => {
  const paths = Array.from({ length: 250 }, (_, i) => `f${i}`);
  const { exec } = fake({ code: 1, stdout: `${OID}\0${paths.join('\0')}\0` });
  const res = await createConflictFiles('o', TOKEN, work, exec)('demo', 'h', 'main');
  expect(res.files).toHaveLength(200);
  expect(res.truncated).toBe(true);
});

test('failure scrubs the token and removes the dir', async () => {
  const exec: ExecFn = async () => {
    throw new Error(`git fetch https://x-access-token:${TOKEN}@github.com/x failed`);
  };
  const err = await createConflictFiles('o', TOKEN, work, exec)('demo', 'h', 'main').catch((e: Error) => e);
  expect((err as Error).message).not.toContain(TOKEN);
  expect(readdirSync(join(work, 'conflicts'))).toEqual([]);
});

test('non-zero git exit (not merge-tree 1) fails', async () => {
  const exec: ExecFn = async (_c, args) => ({ code: args.includes('fetch') ? 128 : 0, stdout: '' });
  await expect(createConflictFiles('o', TOKEN, work, exec)('demo', 'h', 'main')).rejects.toThrow('git fetch failed with exit code 128');
});
