import type { KubeConfig } from '@kubernetes/client-node';
import type { Readable, Writable } from 'node:stream';
import { describe, expect, test, vi } from 'vitest';
import type { ExecLike, PodLike } from '../src/index.js';
import { createPodExec, terminalEnv } from '../src/index.js';

const READY: PodLike = { status: { phase: 'Running', containerStatuses: [{ name: 'shell', ready: true }] } };
const PENDING: PodLike = { status: { phase: 'Pending' } };

interface FakeConn {
  close: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  on(event: 'close', cb: () => void): void;
  fireClose(): void;
}

function fakeExecApi(): {
  api: ExecLike;
  calls: { args: unknown[]; stdout: Writable & { columns: number; rows: number }; stdin: Readable }[];
  conn: FakeConn;
} {
  const listeners: (() => void)[] = [];
  const conn: FakeConn = {
    close: vi.fn(() => conn.fireClose()),
    pause: vi.fn(),
    resume: vi.fn(),
    on: (_e, cb) => void listeners.push(cb),
    fireClose: () => listeners.splice(0).forEach((cb) => cb()),
  };
  const calls: { args: unknown[]; stdout: Writable & { columns: number; rows: number }; stdin: Readable }[] = [];
  const api: ExecLike = {
    exec: vi.fn(async (...args: unknown[]) => {
      calls.push({ args, stdout: args[4] as Writable & { columns: number; rows: number }, stdin: args[6] as Readable });
      return conn;
    }),
  };
  return { api, calls, conn };
}

const handlers = () => ({ onData: vi.fn<(d: string) => void>(), onExit: vi.fn(), onError: vi.fn<(m: string) => void>() });

describe('createPodExec', () => {
  test('waits for the shell container, then execs a login bash with a tty in the repo dir', async () => {
    const reads = [PENDING, PENDING, READY];
    const readPod = vi.fn(async () => reads.shift() ?? READY);
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod, exec: fake.api, pollMs: 1, waitReadyMs: 1000 });
    const h = handlers();
    const session = await pe.start('fix-shell-a', { cols: 100, rows: 30 }, h);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(readPod).toHaveBeenCalledWith('fix-shell-a');
    expect(h.onData.mock.calls.filter(([d]) => d === 'waiting for the session pod...\r\n')).toHaveLength(1);
    const { args, stdout, stdin } = fake.calls[0]!;
    expect(args.slice(0, 4)).toEqual(['ns', 'fix-shell-a', 'shell', ['/bin/bash', '-c', 'cat /work/.motd 2>/dev/null; cd "/work/$REPO" && exec env TERM=xterm-256color bash -l']]);
    expect(args[5]).toBeNull(); // a tty merges stderr into stdout
    expect(args[7]).toBe(true);
    expect([stdout.columns, stdout.rows]).toEqual([100, 30]);

    // stdin
    const got: string[] = [];
    stdin.on('data', (b: Buffer) => got.push(String(b)));
    session.write('ls\r');
    await vi.waitFor(() => expect(got.join('')).toBe('ls\r'));

    // stdout, including a UTF-8 character split across chunks
    const euro = Buffer.from('€');
    stdout.write(Buffer.concat([Buffer.from('hi '), euro.subarray(0, 1)]));
    stdout.write(euro.subarray(1));
    await vi.waitFor(() => expect(h.onData.mock.calls.map(([d]) => d).join('')).toContain('hi €'));

    // resize: updates the stream size and emits 'resize' (what the client's TerminalSizeQueue listens to)
    const resized = vi.fn();
    stdout.on('resize', resized);
    session.resize(120, 40);
    expect([stdout.columns, stdout.rows]).toEqual([120, 40]);
    expect(resized).toHaveBeenCalledTimes(1);

    // exit when the exec connection closes on its own
    fake.conn.fireClose();
    expect(h.onExit).toHaveBeenCalledTimes(1);
    expect(h.onError).not.toHaveBeenCalled();
  });

  test('a pod already ready gets no waiting message', async () => {
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod: async () => READY, exec: fake.api, pollMs: 1 });
    const h = handlers();
    await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    expect(h.onData).not.toHaveBeenCalled();
  });

  test('times out with an error when the pod never becomes ready', async () => {
    const fake = fakeExecApi();
    const readPod = vi
      .fn<(n: string) => Promise<PodLike>>()
      .mockResolvedValueOnce({ status: { phase: 'Running', containerStatuses: [{ name: 'shell', ready: false }] } })
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue(PENDING);
    const pe = createPodExec({ namespace: 'ns', readPod, exec: fake.api, pollMs: 2, waitReadyMs: 30 });
    const h = handlers();
    await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalledWith('session pod did not become ready'));
    expect(fake.calls).toHaveLength(0);
    expect(h.onExit).not.toHaveBeenCalled();
  });

  test('a failed pod errors at once', async () => {
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod: async () => ({ status: { phase: 'Failed' } }), exec: fake.api, pollMs: 1, waitReadyMs: 60_000 });
    const h = handlers();
    await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalledWith('session pod did not become ready'), { timeout: 500 });
  });

  test('an exec failure becomes a generic error', async () => {
    const pe = createPodExec({
      namespace: 'ns',
      readPod: async () => READY,
      exec: { exec: async () => Promise.reject(new Error('401 secret')) },
      pollMs: 1,
    });
    const h = handlers();
    await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(h.onError).toHaveBeenCalledWith('could not attach to the session'));
  });

  test('close stops the exec without reporting an exit', async () => {
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod: async () => READY, exec: fake.api, pollMs: 1 });
    const h = handlers();
    const s = await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    s.close();
    expect(fake.conn.close).toHaveBeenCalled();
    expect(h.onExit).not.toHaveBeenCalled();
    s.write('ignored'); // no throw after close
  });

  test('close while waiting for the pod stops polling and never execs', async () => {
    const fake = fakeExecApi();
    const readPod = vi.fn(async () => PENDING);
    const pe = createPodExec({ namespace: 'ns', readPod, exec: fake.api, pollMs: 2, waitReadyMs: 10_000 });
    const h = handlers();
    const s = await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(readPod).toHaveBeenCalled());
    s.close();
    const n = readPod.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(readPod.mock.calls.length).toBeLessThanOrEqual(n + 1);
    expect(fake.calls).toHaveLength(0);
    expect(h.onError).not.toHaveBeenCalled();
  });

  test('close while the exec is connecting closes the connection once it arrives', async () => {
    const fake = fakeExecApi();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api: ExecLike = {
      exec: async (...args) => {
        await gate;
        return fake.api.exec(...args);
      },
    };
    const pe = createPodExec({ namespace: 'ns', readPod: async () => READY, exec: api, pollMs: 1 });
    const h = handlers();
    const s = await pe.start('p', { cols: 80, rows: 24 }, h);
    await new Promise((r) => setTimeout(r, 10));
    s.close();
    release();
    await vi.waitFor(() => expect(fake.conn.close).toHaveBeenCalled());
    expect(h.onExit).not.toHaveBeenCalled();
  });
});

describe('createPodExec backpressure and client loading', () => {
  test('pause stops reading stdout and the exec connection; resume restarts both', async () => {
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod: async () => READY, exec: fake.api, pollMs: 1 });
    const h = handlers();
    const s = await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    const { stdout } = fake.calls[0]!;
    s.pause();
    expect(fake.conn.pause).toHaveBeenCalledTimes(1);
    stdout.write('held');
    await new Promise((r) => setTimeout(r, 10));
    expect(h.onData).not.toHaveBeenCalled();
    s.resume();
    expect(fake.conn.resume).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(h.onData).toHaveBeenCalledWith('held'));
  });

  test('a pause before the exec connects pauses the connection when it arrives', async () => {
    const fake = fakeExecApi();
    const pe = createPodExec({ namespace: 'ns', readPod: async () => READY, exec: fake.api, pollMs: 1 });
    const s = await pe.start('p', { cols: 80, rows: 24 }, handlers());
    s.pause();
    await vi.waitFor(() => expect(fake.conn.pause).toHaveBeenCalledTimes(1));
  });

  test('a failed client load is not cached: the next poll retries it', async () => {
    const fake = fakeExecApi();
    const makeApiClient = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('no in-cluster config');
      })
      .mockImplementation(() => ({ readNamespacedPod: async () => READY }));
    const kubeConfig = { makeApiClient } as unknown as KubeConfig;
    const pe = createPodExec({ namespace: 'ns', kubeConfig, exec: fake.api, pollMs: 1, waitReadyMs: 2000 });
    const h = handlers();
    await pe.start('p', { cols: 80, rows: 24 }, h);
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1), { timeout: 2000 });
    expect(makeApiClient).toHaveBeenCalledTimes(2);
    expect(h.onError).not.toHaveBeenCalled();
  });
});

describe('terminalEnv', () => {
  const full = {
    TERMINAL_TOKEN: 't',
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY_FILE: '/k.pem',
    FIX_SHELL_IMAGE: 'img:1',
  };

  test('all unset: disabled', () => {
    expect(terminalEnv({})).toEqual({ kind: 'disabled' });
    expect(terminalEnv({ POD_NAMESPACE: 'x', TERMINAL_TOKEN: '' })).toEqual({ kind: 'disabled' });
  });

  test('some set: names the missing ones', () => {
    expect(terminalEnv({ TERMINAL_TOKEN: 't', FIX_SHELL_IMAGE: 'i' })).toEqual({ kind: 'invalid', missing: ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE'] });
  });

  test('all set: enabled, namespace defaults to gh-maintainer', () => {
    expect(terminalEnv(full)).toEqual({ kind: 'enabled', token: 't', appId: '123', privateKeyFile: '/k.pem', image: 'img:1', namespace: 'gh-maintainer' });
    expect(terminalEnv({ ...full, POD_NAMESPACE: 'other' })).toMatchObject({ namespace: 'other' });
  });
});
