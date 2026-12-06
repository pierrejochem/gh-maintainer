import type { StateSnapshot, StoredEvent } from '@ghm/core';
import { describe, expect, test, vi } from 'vitest';
import { approve, closeFixSession, connect, fixSessionSocketUrl, openFixSession, reject, RECONNECT_MS, type EventSourceLike } from '../src/api.js';
import type { UiState } from '../src/state.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('approve / reject', () => {
  test('approve POSTs JSON {} to /approve/<encoded id>', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    expect(await approve('my-repo#12', { baseUrl: 'http://h', fetch: fetchFn })).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledWith('http://h/approve/my-repo%2312', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  });

  test('base url defaults to same origin', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, { ok: true }));
    await approve('r#1', { fetch: fetchFn });
    expect(fetchFn.mock.calls[0]![0]).toBe('/approve/r%231');
  });

  test('reject POSTs {reason}', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { ok: true }));
    expect(await reject('r#1', 'not now', { fetch: fetchFn })).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledWith('/reject/r%231', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'not now' }) });
  });

  test('409 / 404 resolve to the server reason', async () => {
    const f409 = vi.fn(async () => jsonResponse(409, { ok: false, reason: 'checks not green' }));
    expect(await approve('r#1', { fetch: f409 })).toEqual({ ok: false, reason: 'checks not green' });
    const f404 = vi.fn(async () => jsonResponse(404, { ok: false, reason: 'unknown approval' }));
    expect(await reject('r#1', undefined, { fetch: f404 })).toEqual({ ok: false, reason: 'unknown approval' });
  });

  test('error without a reason falls back to HTTP <status>; network errors resolve too', async () => {
    const f502 = vi.fn(async () => jsonResponse(502, { error: 'github error' }));
    expect(await approve('r#1', { fetch: f502 })).toEqual({ ok: false, reason: 'HTTP 502' });
    const fText = vi.fn(async () => new Response('oops', { status: 500 }));
    expect(await approve('r#1', { fetch: fText })).toEqual({ ok: false, reason: 'HTTP 500' });
    const fNet = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await approve('r#1', { fetch: fNet })).toEqual({ ok: false, reason: 'Failed to fetch' });
  });
});

class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  onmessage: ((m: MessageEvent<string>) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onopen: ((e: Event) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
  emit(e: StoredEvent): void {
    this.onmessage?.({ data: JSON.stringify(e) } as MessageEvent<string>);
  }
  fail(): void {
    this.onerror?.(new Event('error'));
  }
}

function snapshot(lastEventId: number, over: Partial<StateSnapshot> = {}): StateSnapshot {
  return { run: null, repos: [], approvals: [], findings: [], conflicts: [], lastEventId, dryRun: false, recentEvents: [], ...over };
}
function stored(id: number, type = 'repo.started', repo = 'r'): StoredEvent {
  return { id, runId: 'run-1', ts: '2026-11-28T10:00:00.000Z', type: type as StoredEvent['type'], repo, data: {} };
}

/** Manual timer queue. */
function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    setTimeout: (fn: () => void, ms: number) => {
      pending.set(next, { fn, ms });
      return next++;
    },
    clearTimeout: (h: unknown) => void pending.delete(h as number),
    runAll() {
      const items = [...pending.entries()];
      pending.clear();
      for (const [, t] of items) t.fn();
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(snaps: StateSnapshot[]) {
  FakeEventSource.instances = [];
  const fetchFn = vi.fn<typeof fetch>(async () => jsonResponse(200, snaps.shift() ?? snapshot(0)));
  const timers = fakeTimers();
  const states: UiState[] = [];
  const stop = connect('http://h', (s) => states.push(s), {
    fetch: fetchFn as unknown as typeof fetch,
    EventSource: FakeEventSource,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  return { fetchFn, timers, states, stop };
}

describe('connect', () => {
  test('loads /state, then opens /stream with its lastEventId and applies messages', async () => {
    const { fetchFn, states } = setup([snapshot(5)]);
    await flush();
    expect(fetchFn).toHaveBeenCalledWith('http://h/state');
    expect(FakeEventSource.instances.map((x) => x.url)).toEqual(['http://h/stream?lastEventId=5']);
    expect(states.at(-1)!.lastEventId).toBe(5);
    FakeEventSource.instances[0]!.emit(stored(6));
    expect(states.at(-1)!.lastEventId).toBe(6);
    expect(states.at(-1)!.feed.map((e) => e.id)).toEqual([6]);
  });

  test('duplicate or garbage messages do not emit a new state', async () => {
    const { states } = setup([snapshot(5)]);
    await flush();
    const n = states.length;
    const es = FakeEventSource.instances[0]!;
    es.emit(stored(5));
    es.onmessage?.({ data: 'not json' } as MessageEvent<string>);
    expect(states).toHaveLength(n);
  });

  test('on error: closes, waits 2s, refetches /state and reopens with the new lastEventId', async () => {
    const { fetchFn, timers, states } = setup([snapshot(5), snapshot(9)]);
    await flush();
    const first = FakeEventSource.instances[0]!;
    first.emit(stored(6));
    first.fail();
    expect(first.closed).toBe(true);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([RECONNECT_MS]);
    expect(RECONNECT_MS).toBe(2000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    timers.runAll();
    await flush();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(FakeEventSource.instances.map((x) => x.url)).toEqual(['http://h/stream?lastEventId=5', 'http://h/stream?lastEventId=9']);
    expect(states.at(-1)!.lastEventId).toBe(9);

    // Late messages from the closed source are ignored.
    first.emit(stored(10));
    expect(states.at(-1)!.lastEventId).toBe(9);
  });

  test('after a reconnect the feed is the snapshot recentEvents plus live events, no duplicates; dryRun survives', async () => {
    const recent1 = [stored(5), stored(4)];
    // Events 6..8 happened while disconnected: the second snapshot carries them.
    const recent2 = [stored(8, 'action.would_merge'), stored(7), stored(6), stored(5), stored(4)];
    const { timers, states } = setup([snapshot(5, { recentEvents: recent1, dryRun: true }), snapshot(8, { recentEvents: recent2, dryRun: true })]);
    await flush();
    expect(states.at(-1)!.feed.map((e) => e.id)).toEqual([5, 4]);
    expect(states.at(-1)!.dryRun).toBe(true);
    const first = FakeEventSource.instances[0]!;
    first.emit(stored(6));
    first.fail();
    timers.runAll();
    await flush();
    const second = FakeEventSource.instances[1]!;
    second.emit(stored(8)); // replay overlap: deduped
    second.emit(stored(9));
    const last = states.at(-1)!;
    expect(last.feed.map((e) => e.id)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(new Set(last.feed.map((e) => e.id)).size).toBe(last.feed.length);
    expect(last.dryRun).toBe(true);
  });

  test('a failed /state fetch retries after 2s without opening a stream', async () => {
    FakeEventSource.instances = [];
    const timers = fakeTimers();
    const fetchFn = vi.fn(async () => jsonResponse(503, {})).mockResolvedValueOnce(jsonResponse(503, {})).mockResolvedValueOnce(jsonResponse(200, snapshot(3)));
    const connected: boolean[] = [];
    connect('', () => {}, { fetch: fetchFn as unknown as typeof fetch, EventSource: FakeEventSource, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, onConnectionChange: (c) => connected.push(c) });
    await flush();
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(timers.pending.size).toBe(1);
    expect(connected).toEqual([false]);
    timers.runAll();
    await flush();
    expect(FakeEventSource.instances.map((x) => x.url)).toEqual(['/stream?lastEventId=3']);
  });

  test('unsubscribe closes the source and cancels a pending reconnect', async () => {
    const { timers, stop, fetchFn } = setup([snapshot(1)]);
    await flush();
    FakeEventSource.instances[0]!.fail();
    expect(timers.pending.size).toBe(1);
    stop();
    expect(timers.pending.size).toBe(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test('unsubscribe while /state is in flight never opens a stream', async () => {
    const { stop } = setup([snapshot(1)]);
    stop();
    await flush();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  test('unsubscribe closes an open stream', async () => {
    const { stop } = setup([snapshot(1)]);
    await flush();
    stop();
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
  });
});

describe('fix sessions', () => {
  const ok = (body: unknown, status = 200) => vi.fn<typeof fetch>(async () => jsonResponse(status, body));

  test('openFixSession POSTs {repo, pr} with the token header and returns id + ticket', async () => {
    const fetchFn = ok({ id: 's1', ticket: 't1' });
    expect(await openFixSession('acme/api', 142, 'tok', { fetch: fetchFn })).toEqual({ ok: true, id: 's1', ticket: 't1' });
    expect(fetchFn).toHaveBeenCalledWith('/fix-sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-terminal-token': 'tok' },
      body: JSON.stringify({ repo: 'acme/api', pr: 142 }),
    });
  });

  test.each([
    [401, {}, 'terminal token rejected'],
    [404, {}, 'this PR no longer needs a manual fix'],
    [409, { error: 'app not installed' }, 'app not installed'],
    [409, {}, 'cannot start a session for this PR'],
    [502, {}, 'could not start the session'],
    [503, {}, 'the terminal is not enabled on this server'],
    [500, {}, 'HTTP 500'],
  ])('status %i maps to a reason', async (status, body, reason) => {
    expect(await openFixSession('r', 1, 't', { fetch: ok(body, status) })).toEqual({ ok: false, status, reason });
  });

  test('never throws: network error and bad body', async () => {
    const down = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await openFixSession('r', 1, 't', { fetch: down })).toEqual({ ok: false, status: 0, reason: 'offline' });
    expect(await openFixSession('r', 1, 't', { fetch: ok({ nope: 1 }) })).toMatchObject({ ok: false });
    const text = vi.fn(async () => new Response('<html>', { status: 200 }));
    expect(await openFixSession('r', 1, 't', { fetch: text })).toMatchObject({ ok: false });
  });

  test('openFixSession honours baseUrl', async () => {
    const fetchFn = ok({ id: 's', ticket: 't' });
    await openFixSession('r', 1, 't', { baseUrl: 'http://h:1', fetch: fetchFn });
    expect(fetchFn.mock.calls[0]![0]).toBe('http://h:1/fix-sessions');
  });

  test('closeFixSession DELETEs with the token and never throws', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await closeFixSession('s 1', 'tok', { fetch: fetchFn })).toEqual({ ok: true });
    expect(fetchFn).toHaveBeenCalledWith('/fix-sessions/s%201', { method: 'DELETE', headers: { 'x-terminal-token': 'tok' } });
    const down = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await closeFixSession('s', 't', { fetch: down })).toEqual({ ok: false, reason: 'offline' });
    expect(await closeFixSession('s', 't', { fetch: ok({}, 401) })).toEqual({ ok: false, reason: 'terminal token rejected' });
  });

  test('fixSessionSocketUrl: ws for http, wss for https, host from baseUrl, ticket encoded', () => {
    expect(fixSessionSocketUrl('s1', 'a b', { protocol: 'http:', host: 'x:8080' })).toBe('ws://x:8080/fix-sessions/s1/tty?ticket=a%20b');
    expect(fixSessionSocketUrl('s1', 't', { protocol: 'https:', host: 'x.example' })).toBe('wss://x.example/fix-sessions/s1/tty?ticket=t');
    expect(fixSessionSocketUrl('s1', 't', { protocol: 'https:', host: 'page' }, 'http://api:9')).toBe('ws://api:9/fix-sessions/s1/tty?ticket=t');
    expect(fixSessionSocketUrl('s1', 't', { protocol: 'http:', host: 'page' }, 'https://api.example')).toBe('wss://api.example/fix-sessions/s1/tty?ticket=t');
  });
});
