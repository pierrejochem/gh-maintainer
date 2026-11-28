import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createClone } from '../src/clone.js';
import type { ExecFn } from '../src/exec.js';

const TOKEN = 'ghp_CLONESECRET999';
let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'ghm-clone-'));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

test('shallow-clones the ref into <work>/scan/<repo>-XXX and resets the remote', async () => {
  const calls: { args: string[]; timeoutMs: number; env?: NodeJS.ProcessEnv }[] = [];
  const exec: ExecFn = async (_cmd, args, opts) => {
    calls.push({ args, timeoutMs: opts.timeoutMs, env: opts.env });
    return { code: 0, stdout: '' };
  };
  const dir = await createClone('pierrejochem', TOKEN, work, exec)('demo', 'main');
  expect(dir.startsWith(join(work, 'scan', 'demo-'))).toBe(true);
  expect(existsSync(dir)).toBe(true);
  expect(calls[0]!.args).toEqual([
    'clone', '--depth', '1', '--branch', 'main',
    `https://x-access-token:${TOKEN}@github.com/pierrejochem/demo.git`, dir,
  ]);
  expect(calls[1]!.args).toEqual(['-C', dir, 'remote', 'set-url', 'origin', 'https://github.com/pierrejochem/demo.git']);
  expect(calls.every((c) => c.timeoutMs === 5 * 60_000)).toBe(true);
  expect(calls[0]!.env?.GIT_TERMINAL_PROMPT).toBe('0');
});

test('failure removes the dir and scrubs the token', async () => {
  const exec: ExecFn = async () => {
    throw new Error(`git clone https://x-access-token:${TOKEN}@github.com/x timed out`);
  };
  const err = await createClone('pierrejochem', TOKEN, work, exec)('demo', 'main').catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).not.toContain(TOKEN);
  expect(readdirSync(join(work, 'scan'))).toEqual([]);
});

test('non-zero git exit fails the clone', async () => {
  const exec: ExecFn = async () => ({ code: 128, stdout: '' });
  await expect(createClone('o', TOKEN, work, exec)('demo', 'main')).rejects.toThrow('git clone failed with exit code 128');
  expect(readdirSync(join(work, 'scan'))).toEqual([]);
});
