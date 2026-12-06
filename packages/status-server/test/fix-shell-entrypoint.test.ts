import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(__dirname, '../../../docker/fix-shell-entrypoint.sh');
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });

let root: string;
let children: ChildProcess[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fixshell-'));
  children = [];
});
afterEach(() => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

function seedRemote(conflict: boolean): void {
  const repo = join(root, 'remote', 'o', 'r.git');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'f.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'feat');
  writeFileSync(join(repo, 'f.txt'), 'feat\n');
  git(repo, 'commit', '-qam', 'feat');
  git(repo, 'checkout', '-q', 'main');
  if (conflict) {
    writeFileSync(join(repo, 'f.txt'), 'main\n');
    git(repo, 'commit', '-qam', 'main');
  }
}

function start(extra: Record<string, string> = {}): { proc: ChildProcess; work: string; out: () => string } {
  const work = join(root, 'work');
  const secrets = join(root, 'secrets');
  const home = join(work, 'home');
  mkdirSync(work, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, 'token'), 'tok');
  const proc = spawn('bash', [SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      REPO: 'r',
      OWNER: 'o',
      HEAD_REF: 'feat',
      BASE_REF: 'main',
      FIX_SHELL_GIT_BASE: `file://${join(root, 'remote')}`,
      FIX_SHELL_WORK: work,
      FIX_SHELL_SECRETS: secrets,
      ...extra,
    },
  });
  children.push(proc);
  let buf = '';
  proc.stdout!.on('data', (d: Buffer) => (buf += d.toString()));
  proc.stderr!.on('data', (d: Buffer) => (buf += d.toString()));
  return { proc, work, out: () => buf };
}

async function until(cond: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('fix-shell entrypoint', () => {
  it('writes .motd (summary and hint) before .ready, then idles until SIGTERM', async () => {
    seedRemote(true);
    const { proc, work, out } = start();
    await until(() => existsSync(join(work, '.ready')));
    const motd = readFileSync(join(work, '.motd'), 'utf8');
    expect(motd).toContain('fix-shell: ready, 1 conflicted files');
    expect(motd).toContain('git push origin HEAD');
    expect(out()).toContain('ready, 1 conflicted files');
    expect(proc.exitCode).toBeNull();
    const exited = new Promise<number | null>((r) => proc.on('exit', (c) => r(c)));
    proc.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('on a clone failure writes the reason to .motd, marks ready and idles', async () => {
    seedRemote(false);
    const { proc, work } = start({ HEAD_REF: 'nope' });
    await until(() => existsSync(join(work, '.ready')));
    const motd = readFileSync(join(work, '.motd'), 'utf8');
    expect(motd).toContain('clone of o/r (nope) failed');
    expect(motd).not.toContain('tok');
    expect(proc.exitCode).toBeNull();
  });

  it('exits 0 on SIGTERM while still cloning', async () => {
    seedRemote(false);
    const { proc } = start({ FIX_SHELL_GIT_BASE: 'https://127.0.0.1:9' });
    await new Promise((r) => setTimeout(r, 300));
    const exited = new Promise<number | null>((r) => proc.on('exit', (c) => r(c)));
    proc.kill('SIGTERM');
    expect(await exited).toBe(0);
  });
});
