import type { InfoResponse, StateSnapshot, StoredEvent } from '@ghm/core';
import { applyEvent, fromSnapshot, type UiState } from './state.js';

export type ActionResult = { ok: true } | { ok: false; reason: string };

export interface ApiOptions {
  /** Server origin, '' (default) = same origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

async function post(path: string, body: unknown, opts: ApiOptions): Promise<ActionResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (res.ok) return { ok: true };
  let reason: unknown;
  try {
    reason = ((await res.json()) as { reason?: unknown } | null)?.reason;
  } catch {
    // not JSON
  }
  return { ok: false, reason: typeof reason === 'string' && reason !== '' ? reason : `HTTP ${res.status}` };
}

export type InfoResult = { ok: true; info: InfoResponse } | { ok: false; reason: string };

/** GET /info: server version, owner and the agent config. Never throws. */
export async function fetchInfo(baseUrl = '', opts: Pick<ApiOptions, 'fetch'> = {}): Promise<InfoResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/info`);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: 'invalid response (not JSON)' };
  }
  const info = body as Partial<InfoResponse> | null;
  if (!info || typeof info !== 'object' || typeof info.version !== 'string' || typeof info.commit !== 'string' || typeof info.owner !== 'string') {
    return { ok: false, reason: 'invalid response' };
  }
  return { ok: true, info: { ...info, config: info.config ?? null } as InfoResponse };
}

/** POST /approve/:id (id = `${repo}#${pr}`, URL-encoded). */
export function approve(id: string, opts: ApiOptions = {}): Promise<ActionResult> {
  return post(`/approve/${encodeURIComponent(id)}`, {}, opts);
}

/** POST /reject/:id with an optional reason. */
export function reject(id: string, reason?: string, opts: ApiOptions = {}): Promise<ActionResult> {
  return post(`/reject/${encodeURIComponent(id)}`, { reason }, opts);
}

/** The part of EventSource that connect() uses. */
export interface EventSourceLike {
  onmessage: ((m: MessageEvent<string>) => void) | null;
  onerror: ((e: Event) => void) | null;
  onopen: ((e: Event) => void) | null;
  close(): void;
}

export interface ConnectDeps {
  fetch?: typeof fetch;
  EventSource?: new (url: string) => EventSourceLike;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** Called with true when the stream is open, false when the connection is lost. */
  onConnectionChange?: (connected: boolean) => void;
}

export const RECONNECT_MS = 2000;

/**
 * Live state: GET /state, then EventSource(/stream?lastEventId=<state.lastEventId>),
 * applying every message with applyEvent. On any error the source is closed and
 * the whole cycle (including /state) is repeated after RECONNECT_MS.
 * Returns an unsubscribe function that stops everything, including a pending retry.
 */
export function connect(baseUrl: string, onState: (s: UiState) => void, deps: ConnectDeps = {}): () => void {
  const fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const ES = deps.EventSource ?? globalThis.EventSource;
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h: unknown) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));

  let stopped = false;
  let source: EventSourceLike | undefined;
  let timer: unknown;
  let hasTimer = false;
  let connected: boolean | undefined;

  const setConnected = (c: boolean): void => {
    if (connected === c) return;
    connected = c;
    deps.onConnectionChange?.(c);
  };

  const retry = (): void => {
    source?.close();
    source = undefined;
    setConnected(false);
    if (stopped || hasTimer) return;
    hasTimer = true;
    timer = setT(() => {
      hasTimer = false;
      void cycle();
    }, RECONNECT_MS);
  };

  const cycle = async (): Promise<void> => {
    let snap: StateSnapshot;
    try {
      const res = await fetchFn(`${baseUrl}/state`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      snap = (await res.json()) as StateSnapshot;
    } catch {
      if (!stopped) retry();
      return;
    }
    if (stopped) return;

    let state = fromSnapshot(snap);
    onState(state);
    const es = new ES(`${baseUrl}/stream?lastEventId=${state.lastEventId}`);
    source = es;
    es.onopen = () => {
      if (source === es) setConnected(true);
    };
    es.onmessage = (m) => {
      if (stopped || source !== es) return;
      let e: StoredEvent;
      try {
        e = JSON.parse(m.data) as StoredEvent;
      } catch {
        return;
      }
      if (typeof e?.id !== 'number') return;
      const next = applyEvent(state, e);
      if (next === state) return;
      state = next;
      onState(state);
    };
    es.onerror = () => {
      if (source === es) retry();
    };
  };

  void cycle();

  return () => {
    stopped = true;
    source?.close();
    source = undefined;
    if (hasTimer) clearT(timer);
    hasTimer = false;
  };
}
