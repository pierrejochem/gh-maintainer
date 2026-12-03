import type { AgentEvent, ConflictState, EventType } from '@ghm/core';

export interface Emitter {
  emit(type: EventType, repo: string | undefined, data: object): void;
  /** Sends everything queued so far. Never rejects. */
  flush(): Promise<void>;
}

export interface EmitterOptions {
  /** Batch interval in ms (default 500). */
  intervalMs?: number;
  /** Sleep used between retries (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Sink for events that could not be delivered: one JSON line each (default process.stdout). */
  stdout?: (line: string) => void;
  /** Per-request timeout in ms (default 10s). */
  timeoutMs?: number;
}

/** Waits before retry 1, 2 and 3. */
export const RETRY_BACKOFF_MS = [1000, 2000, 4000] as const;
const DEFAULT_INTERVAL_MS = 500;
/** Largest number of events in one POST (the server accepts up to 1000). */
export const MAX_BATCH_EVENTS = 500;
/** Timeout for every request to the status server. */
export const STATUS_TIMEOUT_MS = 10_000;

/**
 * fetch with `AbortSignal.timeout(timeoutMs)`. The call is also raced against
 * the signal, so even a fetch that ignores it cannot hang the caller.
 */
async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  read: (res: Response) => Promise<unknown> = async () => undefined,
): Promise<{ res: Response; body: unknown }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error('request timed out'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => {});
  const work = (async () => {
    const res = await fetchFn(url, { ...init, signal });
    return { res, body: await read(res) };
  })();
  return Promise.race([work, aborted]);
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultStdout = (line: string) => void process.stdout.write(`${line}\n`);

/**
 * Event emitter that batches events and POSTs them as a JSON array to
 * `<url>/events` every `intervalMs`, at most 500 events per POST. A failed
 * POST (network error, 5xx, 408, 429) or a timeout (10s per request) is
 * retried 3 times with 1s/2s/4s backoff; any other 4xx is not retried. After
 * that each event of the chunk is written to stdout as one JSON line and
 * dropped. One send is in flight at a time;
 * everything queued meanwhile goes out as one batch, in order. Maintenance never depends on the status server.
 */
export function createEmitter(
  url: string,
  token: string,
  runId: string,
  fetchFn: typeof fetch = fetch,
  opts: EmitterOptions = {},
): Emitter {
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const stdout = opts.stdout ?? defaultStdout;
  const timeoutMs = opts.timeoutMs ?? STATUS_TIMEOUT_MS;
  const endpoint = `${url.replace(/\/+$/, '')}/events`;

  let queue: AgentEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The single in-flight send loop, if any. */
  let sending: Promise<void> | undefined;

  /** 'ok', 'retry' (network error, timeout, 5xx, 408, 429) or 'rejected' (any other 4xx: resending cannot help). */
  async function post(batch: AgentEvent[]): Promise<'ok' | 'retry' | 'rejected'> {
    try {
      const { res } = await fetchWithTimeout(
        fetchFn,
        endpoint,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(batch),
        },
        timeoutMs,
      );
      if (res.ok) return 'ok';
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return 'rejected';
      return 'retry';
    } catch {
      return 'retry';
    }
  }

  async function sendChunk(batch: AgentEvent[]): Promise<void> {
    let r = await post(batch);
    for (const wait of RETRY_BACKOFF_MS) {
      if (r !== 'retry') break;
      await sleep(wait);
      r = await post(batch);
    }
    if (r === 'ok') return;
    for (const e of batch) {
      try {
        stdout(JSON.stringify(e));
      } catch {
        // Nowhere left to report to.
      }
    }
  }

  async function send(batch: AgentEvent[]): Promise<void> {
    for (let i = 0; i < batch.length; i += MAX_BATCH_EVENTS) await sendChunk(batch.slice(i, i + MAX_BATCH_EVENTS));
  }

  /** Sends until the queue is empty; each pass takes everything queued as ONE batch. */
  async function loop(): Promise<void> {
    while (queue.length > 0) {
      const batch = queue;
      queue = [];
      await send(batch).catch(() => {});
    }
  }

  function drain(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    // A send is in flight: wait for it (it picks up newly queued events), then drain again.
    if (sending) return sending.then(drain);
    if (queue.length === 0) return Promise.resolve();
    const p = loop().finally(() => {
      if (sending === p) sending = undefined;
    });
    sending = p;
    return p;
  }

  return {
    emit(type, repo, data) {
      const ev: AgentEvent = { runId, ts: new Date().toISOString(), type, data: data as Record<string, unknown> };
      if (repo !== undefined) ev.repo = repo;
      queue.push(ev);
      if (timer === undefined) {
        timer = setTimeout(() => void drain(), intervalMs);
        timer.unref?.();
      }
    },
    flush: drain,
  };
}

/** Run metadata kept by the status server. */
export interface ServerMeta {
  /** ISO timestamp of the last fix attempt for this PR, or null if none. */
  lastFixAttempt(repo: string, pr: number): Promise<string | null>;
  /** ISO timestamp of the last local scan for this repo, or null if none. */
  lastLocalScan(repo: string): Promise<string | null>;
  /** Ladder state of every stuck PR of a repo by PR number; 'unavailable' = the server could not tell (take no ladder action). */
  conflictStates(repo: string): Promise<Map<number, ConflictState> | 'unavailable'>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The body of GET /conflicts/:repo/:pr, or null when it is not a valid ConflictState. */
function toConflictState(v: unknown): ConflictState | null {
  if (!isRecord(v)) return null;
  const { stuckSince, step, stepAt, headSha, baseSha, files } = v;
  if (typeof stuckSince !== 'string' || typeof headSha !== 'string' || typeof baseSha !== 'string') return null;
  if (step !== 0 && step !== 1 && step !== 2 && step !== 3) return null;
  if (stepAt !== null && typeof stepAt !== 'string') return null;
  if (files !== null && !(Array.isArray(files) && files.every((f) => typeof f === 'string'))) return null;
  const { filesTruncated } = v;
  if (filesTruncated !== undefined && typeof filesTruncated !== 'boolean') return null;
  return { stuckSince, step, stepAt, headSha, baseSha, files: files as string[] | null, ...(filesTruncated ? { filesTruncated: true } : {}) };
}

/**
 * HTTP client for the status server's run metadata. Failures are conservative:
 * `lastFixAttempt` answers "just now" (the fix is skipped) and `lastLocalScan`
 * answers null (the scan runs).
 */
export function createServerMeta(
  url: string,
  token: string,
  fetchFn: typeof fetch = fetch,
  opts: { timeoutMs?: number } = {},
): ServerMeta {
  const base = url.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? STATUS_TIMEOUT_MS;

  async function getField(path: string, field: string): Promise<string | null> {
    const { res, body: json } = await fetchWithTimeout(
      fetchFn,
      `${base}${path}`,
      { headers: { authorization: `Bearer ${token}` } },
      timeoutMs,
      (r) => (r.ok ? r.json() : Promise.resolve(undefined)),
    );
    if (!res.ok) throw new Error(`status server returned ${res.status}`);
    const v = typeof json === 'object' && json !== null ? (json as Record<string, unknown>)[field] : undefined;
    if (v === null) return null;
    if (typeof v === 'string') return v;
    throw new Error(`status server response lacks ${field}`);
  }

  return {
    async lastFixAttempt(repo, pr) {
      try {
        return await getField(`/fix-attempts/${encodeURIComponent(repo)}/${pr}`, 'lastAttemptAt');
      } catch {
        return new Date().toISOString();
      }
    },
    async conflictStates(repo) {
      try {
        const { res, body } = await fetchWithTimeout(
          fetchFn,
          `${base}/conflicts/${encodeURIComponent(repo)}`,
          { headers: { authorization: `Bearer ${token}` } },
          timeoutMs,
          (r) => (r.ok ? r.json() : Promise.resolve(undefined)),
        );
        if (!res.ok || !isRecord(body) || !isRecord(body.conflicts)) return 'unavailable';
        const out = new Map<number, ConflictState>();
        for (const [k, v] of Object.entries(body.conflicts)) {
          const state = toConflictState(v);
          if (!/^\d+$/.test(k) || state === null) return 'unavailable';
          out.set(Number(k), state);
        }
        return out;
      } catch {
        return 'unavailable';
      }
    },
    async lastLocalScan(repo) {
      try {
        return await getField(`/scan-meta/${encodeURIComponent(repo)}`, 'lastLocalScanAt');
      } catch {
        return null;
      }
    },
  };
}
