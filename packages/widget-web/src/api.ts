import type { HousekeepingResponse, InfoResponse, PreviewResponse, RunDetailResponse, RunsResponse, StateSnapshot, StoredEvent } from '@ghm/core';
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

export type PreviewResult = { ok: true; data: PreviewResponse } | { ok: false; status: number; reason: string; issues: string[] };

/** One line per validation issue of a 400 body: `path: message`. */
function issueLines(body: unknown): string[] {
  const issues = (body as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return [];
  return issues.map((i: { path?: unknown; message?: unknown }) => {
    const path = Array.isArray(i?.path) ? i.path.join('.') : '';
    const message = typeof i?.message === 'string' ? i.message : 'invalid';
    return path === '' ? message : `${path}: ${message}`;
  });
}

/** POST /preview: what would the candidate Dependabot policy do to the open PRs. Never throws. */
export async function postPreview(policy: unknown, repo?: string, opts: ApiOptions = {}): Promise<PreviewResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(repo ? { policy, repo } : { policy }),
    });
  } catch (err) {
    return { ok: false, status: 0, reason: err instanceof Error ? err.message : String(err), issues: [] };
  }
  const body = await jsonOrNull(res);
  if (res.ok) {
    const data = body as Partial<PreviewResponse> | null;
    if (!data || !Array.isArray(data.repos)) return { ok: false, status: res.status, reason: 'invalid response', issues: [] };
    return { ok: true, data: data as PreviewResponse };
  }
  const error = (body as { error?: unknown } | null)?.error;
  return { ok: false, status: res.status, reason: typeof error === 'string' && error !== '' ? error : `HTTP ${res.status}`, issues: issueLines(body) };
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

export type OpenFixResult = { ok: true; id: string; ticket: string } | { ok: false; status: number; reason: string };

function fixReason(status: number, serverError: unknown): string {
  switch (status) {
    case 401:
      return 'terminal token rejected';
    case 404:
      return 'this PR no longer needs a manual fix';
    case 409:
      return typeof serverError === 'string' && serverError !== '' ? serverError : 'cannot start a session for this PR';
    case 502:
      return 'could not start the session';
    case 503:
      return 'the terminal is not enabled on this server';
    default:
      return `HTTP ${status}`;
  }
}

async function jsonOrNull(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** POST /fix-sessions: start (or re-attach to) the manual fix session of a stuck PR. Never throws. */
export async function openFixSession(repo: string, pr: number, token: string, opts: ApiOptions = {}): Promise<OpenFixResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}/fix-sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-terminal-token': token },
      body: JSON.stringify({ repo, pr }),
    });
  } catch (err) {
    return { ok: false, status: 0, reason: err instanceof Error ? err.message : String(err) };
  }
  const body = (await jsonOrNull(res)) as { id?: unknown; ticket?: unknown; error?: unknown } | null;
  if (!res.ok) return { ok: false, status: res.status, reason: fixReason(res.status, body?.error) };
  if (!body || typeof body.id !== 'string' || typeof body.ticket !== 'string') return { ok: false, status: res.status, reason: 'invalid response' };
  return { ok: true, id: body.id, ticket: body.ticket };
}

/** DELETE /fix-sessions/:id: end the session for good. Never throws. */
export async function closeFixSession(id: string, token: string, opts: ApiOptions = {}): Promise<ActionResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}/fix-sessions/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'x-terminal-token': token } });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (res.ok) return { ok: true };
  return { ok: false, reason: fixReason(res.status, ((await jsonOrNull(res)) as { error?: unknown } | null)?.error) };
}

/** ws(s) URL of a session's terminal; same origin as the page unless `baseUrl` is given. Carries only the one-time ticket. */
export function fixSessionSocketUrl(id: string, ticket: string, location: { protocol: string; host: string } = globalThis.location, baseUrl = ''): string {
  const where = baseUrl !== '' ? new URL(baseUrl) : location;
  const scheme = where.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${where.host}/fix-sessions/${encodeURIComponent(id)}/tty?ticket=${encodeURIComponent(ticket)}`;
}

export type RunsResult = { ok: true; data: RunsResponse } | { ok: false; reason: string };
/** `truncated`: the page cap was hit, so `data.events` is only the first part of the run. */
export type RunDetailResult = { ok: true; data: RunDetailResponse; truncated: boolean } | { ok: false; reason: string };

/** GET `path`; a non-2xx answer becomes `{ error }` from the body or `HTTP <status>`. Never throws. */
async function getJson(path: string, opts: ApiOptions): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}${path}`);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const body = await jsonOrNull(res);
  if (res.ok) return { ok: true, body };
  const error = (body as { error?: unknown } | null)?.error;
  return { ok: false, reason: typeof error === 'string' && error !== '' ? error : `HTTP ${res.status}` };
}

/** GET /runs: one page of run history. Never throws. */
export async function fetchRuns(q: { cursor?: string; limit?: number } = {}, opts: ApiOptions = {}): Promise<RunsResult> {
  const params: string[] = [];
  if (q.limit !== undefined) params.push(`limit=${q.limit}`);
  if (q.cursor !== undefined) params.push(`cursor=${encodeURIComponent(q.cursor)}`);
  const r = await getJson(`/runs${params.length > 0 ? `?${params.join('&')}` : ''}`, opts);
  if (!r.ok) return r;
  const data = r.body as Partial<RunsResponse> | null;
  if (!data || !Array.isArray(data.runs)) return { ok: false, reason: 'invalid response' };
  return { ok: true, data: { runs: data.runs, nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null } };
}

/** GET /housekeeping. Throws an Error with a readable message on network, HTTP or shape errors. */
export async function fetchHousekeeping(baseUrl: string): Promise<HousekeepingResponse> {
  const r = await getJson('/housekeeping', { baseUrl });
  if (!r.ok) throw new Error(r.reason);
  const data = r.body as Partial<HousekeepingResponse> | null;
  if (!data || !Array.isArray(data.repos)) throw new Error('invalid response');
  return { evaluatedAt: typeof data.evaluatedAt === 'string' ? data.evaluatedAt : '', repos: data.repos };
}

const DETAIL_PAGE = 200;
const DETAIL_MAX_PAGES = 10;

/** GET /runs/:id, paging events by last event id until a short page (at most DETAIL_MAX_PAGES pages). Never throws. */
export async function fetchRunDetail(id: string, opts: ApiOptions = {}): Promise<RunDetailResult> {
  let detail: RunDetailResponse | undefined;
  let after = 0;
  let truncated = false;
  for (let page = 0; page < DETAIL_MAX_PAGES; page++) {
    const r = await getJson(`/runs/${encodeURIComponent(id)}?after=${after}&limit=${DETAIL_PAGE}`, opts);
    if (!r.ok) return r;
    const body = r.body as Partial<RunDetailResponse> | null;
    if (!body || !Array.isArray(body.events)) return { ok: false, reason: 'invalid response' };
    detail = detail ? { ...detail, events: [...detail.events, ...body.events] } : ({ ...body, repos: body.repos ?? [] } as RunDetailResponse);
    const last = body.events.at(-1);
    if (body.events.length < DETAIL_PAGE || !last) break;
    after = last.id;
    if (page === DETAIL_MAX_PAGES - 1) truncated = true;
  }
  return { ok: true, data: detail!, truncated };
}

export type RunNowResult = { ok: true; job: string } | { ok: false; status: number; reason: string };

function runNowReason(status: number, serverError: unknown): string {
  switch (status) {
    case 409:
      return typeof serverError === 'string' && serverError !== '' ? serverError : 'a run is already active';
    case 503:
      return 'run now is not enabled on this server';
    case 502:
      return 'could not reach the cluster';
    default:
      return `HTTP ${status}`;
  }
}

/** POST /run-now: start the agent now instead of at the next schedule tick. Never throws. */
export async function postRunNow(opts: ApiOptions = {}): Promise<RunNowResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(`${opts.baseUrl ?? ''}/run-now`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  } catch (err) {
    return { ok: false, status: 0, reason: err instanceof Error ? err.message : String(err) };
  }
  const body = (await jsonOrNull(res)) as { job?: unknown; error?: unknown } | null;
  if (!res.ok) return { ok: false, status: res.status, reason: runNowReason(res.status, body?.error) };
  if (!body || typeof body.job !== 'string') return { ok: false, status: res.status, reason: 'invalid response' };
  return { ok: true, job: body.job };
}
