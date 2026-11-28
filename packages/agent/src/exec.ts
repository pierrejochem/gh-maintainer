import { spawn } from 'node:child_process';

/**
 * Runs a command and resolves with its exit code and stdout. Rejects on spawn failure or timeout.
 * `env`, when given, replaces the child's environment entirely (default: inherit `process.env`).
 */
export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<{ code: number; stdout: string }>;

/**
 * Default `ExecFn` built on `spawn` (no shell). stderr is drained and discarded.
 * The child gets its own process group; on timeout the whole group is SIGKILLed
 * (so grandchildren die too) and the promise rejects with an Error named
 * `TimeoutError`. A process killed by a signal resolves with code -1.
 */
export const defaultExec: ExecFn = (cmd, args, { cwd, timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      try {
        if (child.pid === undefined) throw new Error('no pid');
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      const err = new Error(`${cmd} timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      finish(() => reject(err));
    }, timeoutMs);

    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.resume();
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => finish(() => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks).toString('utf8') })));
  });
