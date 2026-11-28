import type { StoredEvent } from '@ghm/core';
import type { Db } from './db.js';
import { getEventsAfter } from './db.js';

export type Subscriber = (e: StoredEvent) => void;

/** In-memory fan-out of stored events to every connected SSE client. */
export interface SseHub {
  /** Sends an event to every subscriber. A throwing subscriber does not affect the others. */
  publish(e: StoredEvent): void;
  /** Returns the unsubscribe function. */
  subscribe(fn: Subscriber): () => void;
  /** Number of current subscribers. */
  readonly size: number;
}

export function createSseHub(): SseHub {
  const subs = new Set<Subscriber>();
  return {
    publish(e) {
      for (const fn of [...subs]) {
        try {
          fn(e);
        } catch (err) {
          console.warn(`sse: subscriber failed on event ${e.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    get size() {
      return subs.size;
    },
  };
}

export const PING_INTERVAL_MS = 15_000;
export const REPLAY_BATCH_SIZE = 500;
export const PING_FRAME = ': ping\n\n';

export function sseFrame(e: StoredEvent): string {
  return `id: ${e.id}\nevent: message\ndata: ${JSON.stringify(e)}\n\n`;
}

export interface StreamOptions {
  /** Interval between `: ping` comments (default 15s). */
  pingIntervalMs?: number;
  /** Replay page size (default 500). */
  batchSize?: number;
}

/**
 * Starts an event stream for one client: replays stored events with
 * id > afterId, then forwards live events. The hub subscription is taken
 * BEFORE the replay and live events are buffered meanwhile, so nothing
 * published during the replay is lost; every event is written at most once,
 * in ascending id order (anything with id <= the last id sent is dropped).
 * Returns the cleanup function (unsubscribes and stops the ping timer).
 */
export function openEventStream(db: Db, hub: SseHub, afterId: number, write: (chunk: string) => void, opts: StreamOptions = {}): () => void {
  const batchSize = opts.batchSize ?? REPLAY_BATCH_SIZE;
  let lastSent = afterId;
  let buffer: StoredEvent[] | null = [];

  let closed = false;
  const send = (e: StoredEvent): void => {
    if (closed || e.id <= lastSent) return;
    lastSent = e.id;
    write(sseFrame(e));
  };

  const unsubscribe = hub.subscribe((e) => {
    if (buffer) buffer.push(e);
    else send(e);
  });
  let timer: ReturnType<typeof setInterval> | undefined = undefined;
  const close = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (timer !== undefined) clearInterval(timer);
  };

  try {
    for (;;) {
      const batch = getEventsAfter(db, lastSent, batchSize);
      for (const e of batch) send(e);
      if (batch.length < batchSize) break;
    }
    // Drain the buffer; events published while draining are appended and picked up by this loop.
    for (let i = 0; i < buffer.length; i++) send(buffer[i]!);
    buffer = null;
  } catch (err) {
    close();
    throw err;
  }

  if (closed) return close; // the client went away during the replay
  timer = setInterval(() => write(PING_FRAME), opts.pingIntervalMs ?? PING_INTERVAL_MS);
  timer.unref?.();
  return close;
}
