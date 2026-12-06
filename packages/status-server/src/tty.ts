import type { KubeConfig } from '@kubernetes/client-node';
import { PassThrough, type Readable, type Writable } from 'node:stream';

export interface PodExecSession {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  /** Stop delivering output (backpressure); the pod's output then waits in the exec connection. */
  pause(): void;
  resume(): void;
  close(): void;
}

export interface PodExecHandlers {
  onData(data: string): void;
  onExit(): void;
  onError(message: string): void;
}

/** An interactive shell in a session pod. Tests inject a fake; createPodExec is the real one. */
export interface PodExec {
  start(pod: string, size: { cols: number; rows: number }, handlers: PodExecHandlers): Promise<PodExecSession>;
}

/** The slice of a V1Pod read here. */
export interface PodLike {
  status?: { phase?: string; containerStatuses?: { name: string; ready: boolean }[] };
}

/** The exec connection (a WebSocket in the real client). */
export interface ExecConnLike {
  close(): void;
  on(event: 'close', cb: () => void): unknown;
  /** ws pauses reading its socket, so TCP backpressure reaches the API server. */
  pause?(): void;
  resume?(): void;
}

/** The slice of client-node's Exec used here (same positional signature). */
export interface ExecLike {
  exec(
    namespace: string,
    podName: string,
    containerName: string,
    command: string | string[],
    stdout: Writable | null,
    stderr: Writable | null,
    stdin: Readable | null,
    tty: boolean,
    statusCallback?: (status: unknown) => void,
  ): Promise<ExecConnLike>;
}

export interface PodExecOptions {
  namespace: string;
  kubeConfig?: KubeConfig;
  /** How long to wait for the pod's shell container to become ready (default 180 s: image pull plus clone and merge). */
  waitReadyMs?: number;
  /** Readiness poll interval (default 1 s). */
  pollMs?: number;
  /** Test hooks; the real ones are built from the kubeconfig on first use. */
  readPod?: (name: string) => Promise<PodLike>;
  exec?: ExecLike;
}

const CONTAINER = 'shell';
const COMMAND = ['/bin/bash', '-c', 'cat /work/.motd 2>/dev/null; cd "/work/$REPO" && exec env TERM=xterm-256color bash -l'];
const WAITING = 'waiting for the session pod...\r\n';
const NOT_READY = 'session pod did not become ready';
const ATTACH_FAILED = 'could not attach to the session';
/** Input buffered while the pod is still starting is capped; more is dropped. */
const MAX_PENDING_INPUT = 1024 * 1024;

const isReady = (p: PodLike): boolean =>
  p.status?.phase === 'Running' && (p.status.containerStatuses ?? []).some((c) => c.name === CONTAINER && c.ready);
const isDead = (p: PodLike): boolean => p.status?.phase === 'Failed' || p.status?.phase === 'Succeeded';

/**
 * Real PodExec over the Kubernetes exec API. Builds its clients only when first
 * used, so importing this module (or a disabled terminal) costs nothing.
 *
 * start() resolves at once with a session; waiting for the pod and attaching
 * happen in the background and report through the handlers. stderr is not
 * requested: with a tty the kubelet merges it into stdout.
 */
export function createPodExec(opts: PodExecOptions): PodExec {
  const ns = opts.namespace;
  const waitReadyMs = opts.waitReadyMs ?? 180_000;
  const pollMs = opts.pollMs ?? 1000;
  // The client library is loaded on first use: importing this module stays cheap.
  let clients: Promise<{ readPod: (name: string) => Promise<PodLike>; exec: ExecLike }> | undefined;
  const real = (): Promise<{ readPod: (name: string) => Promise<PodLike>; exec: ExecLike }> =>
    (clients ??= import('@kubernetes/client-node')
      .then((k) => {
        const kc = opts.kubeConfig ?? new k.KubeConfig();
        if (!opts.kubeConfig) kc.loadFromCluster();
        const api = kc.makeApiClient(k.CoreV1Api);
        return {
          readPod: (name: string) => api.readNamespacedPod({ name, namespace: ns }) as Promise<PodLike>,
          exec: new k.Exec(kc) as unknown as ExecLike,
        };
      })
      .catch((err: unknown) => {
        clients = undefined; // not cached: a later call retries
        throw err;
      }));
  const readPod = async (name: string): Promise<PodLike> => (opts.readPod ?? (await real()).readPod)(name);
  const exec = async (): Promise<ExecLike> => opts.exec ?? (await real()).exec;

  return {
    async start(pod, size, handlers) {
      let closed = false;
      let ended = false;
      let paused = false;
      let conn: ExecConnLike | undefined;
      const stdin = new PassThrough();
      // client-node treats a stdout with columns/rows/on('resize') as resizable and
      // feeds its size into the exec's terminal-size channel (initially and on 'resize').
      const stdout = Object.assign(new PassThrough(), { columns: size.cols, rows: size.rows });
      stdout.setEncoding('utf8'); // decodes UTF-8 sequences split across chunks
      stdout.on('data', (d: string) => {
        if (!closed) handlers.onData(d);
      });
      const end = (report: () => void): void => {
        if (ended || closed) return;
        ended = true;
        report();
      };
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

      const waitReady = async (): Promise<boolean> => {
        const deadline = Date.now() + waitReadyMs;
        let told = false;
        for (;;) {
          let p: PodLike | undefined;
          try {
            p = await readPod(pod);
          } catch {
            p = undefined; // transient API error: keep polling until the deadline
          }
          if (closed) return false;
          if (p && isReady(p)) return true;
          if (p && isDead(p)) return false;
          if (Date.now() >= deadline) return false;
          if (!told) {
            told = true;
            handlers.onData(WAITING);
          }
          await sleep(pollMs);
          if (closed) return false;
        }
      };

      void (async () => {
        const ready = await waitReady();
        if (closed) return;
        if (!ready) return end(() => handlers.onError(NOT_READY));
        let c: ExecConnLike;
        try {
          c = await (await exec()).exec(ns, pod, CONTAINER, COMMAND, stdout, null, stdin, true, () => end(() => handlers.onExit()));
        } catch {
          return end(() => handlers.onError(ATTACH_FAILED));
        }
        if (closed) {
          c.close();
          return;
        }
        conn = c;
        if (paused) c.pause?.();
        c.on('close', () => end(() => handlers.onExit()));
      })();

      return {
        write(data) {
          if (closed || ended || stdin.writableLength > MAX_PENDING_INPUT) return;
          stdin.write(data);
        },
        resize(cols, rows) {
          if (closed) return;
          stdout.columns = cols;
          stdout.rows = rows;
          stdout.emit('resize');
        },
        pause() {
          if (closed || paused) return;
          paused = true;
          stdout.pause();
          conn?.pause?.();
        },
        resume() {
          if (closed || !paused) return;
          paused = false;
          conn?.resume?.();
          stdout.resume();
        },
        close() {
          if (closed) return;
          closed = true;
          conn?.close();
          stdin.end();
        },
      };
    },
  };
}

export type TerminalEnv =
  | { kind: 'disabled' }
  | { kind: 'invalid'; missing: string[] }
  | { kind: 'enabled'; token: string; appId: string; privateKeyFile: string; image: string; namespace: string };

const REQUIRED = ['TERMINAL_TOKEN', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'FIX_SHELL_IMAGE'] as const;

/** The terminal is optional: all four unset disables it, some unset is a config error. */
export function terminalEnv(env: Record<string, string | undefined>): TerminalEnv {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length === REQUIRED.length) return { kind: 'disabled' };
  if (missing.length > 0) return { kind: 'invalid', missing };
  return {
    kind: 'enabled',
    token: env.TERMINAL_TOKEN!,
    appId: env.GITHUB_APP_ID!,
    privateKeyFile: env.GITHUB_APP_PRIVATE_KEY_FILE!,
    image: env.FIX_SHELL_IMAGE!,
    namespace: env.POD_NAMESPACE || 'gh-maintainer',
  };
}
