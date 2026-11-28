import type { AgentEvent, EventType } from '@ghm/core';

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
}

/** Waits before retry 1, 2 and 3. */
export const RETRY_BACKOFF_MS = [1000, 2000, 4000] as const;
const DEFAULT_INTERVAL_MS = 500;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const defaultStdout = (line: string) => void process.stdout.write(`${line}\n`);

/**
 * Event emitter that batches events and POSTs them as a JSON array to
 * `<url>/events` every `intervalMs`. A failed POST (network error or non-2xx)
 * is retried 3 times with 1s/2s/4s backoff; after that each event is written
 * to stdout as one JSON line and dropped. Batches are sent one at a time, in
 * order. Maintenance never depends on the status server.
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
  const endpoint = `${url.replace(/\/+$/, '')}/events`;

  let queue: AgentEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Tail of the send chain; every batch waits for the previous one. */
  let chain: Promise<void> = Promise.resolve();

  async function post(batch: AgentEvent[]): Promise<boolean> {
    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(batch),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async function send(batch: AgentEvent[]): Promise<void> {
    if (await post(batch)) return;
    for (const wait of RETRY_BACKOFF_MS) {
      await sleep(wait);
      if (await post(batch)) return;
    }
    for (const e of batch) {
      try {
        stdout(JSON.stringify(e));
      } catch {
        // Nowhere left to report to.
      }
    }
  }

  function drain(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (queue.length > 0) {
      const batch = queue;
      queue = [];
      chain = chain.then(() => send(batch)).catch(() => {});
    }
    return chain;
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
}

/**
 * HTTP client for the status server's run metadata. Failures are conservative:
 * `lastFixAttempt` answers "just now" (the fix is skipped) and `lastLocalScan`
 * answers null (the scan runs).
 */
export function createServerMeta(url: string, token: string, fetchFn: typeof fetch = fetch): ServerMeta {
  const base = url.replace(/\/+$/, '');

  async function getField(path: string, field: string): Promise<string | null> {
    const res = await fetchFn(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`status server returned ${res.status}`);
    const json: unknown = await res.json();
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
    async lastLocalScan(repo) {
      try {
        return await getField(`/scan-meta/${encodeURIComponent(repo)}`, 'lastLocalScanAt');
      } catch {
        return null;
      }
    },
  };
}
