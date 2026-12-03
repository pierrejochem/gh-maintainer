import { afterEach, describe, expect, test, vi } from 'vitest';
import { createEmitter, createServerMeta } from '../src/emitter.js';

const URL_ = 'http://status:8080';
const TOKEN = 'evt-secret';
const RUN_ID = '2026-11-28T12:00:00.000Z';

type FetchCall = { url: string; init: RequestInit };

function okFetch(calls: FetchCall[]) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
}

afterEach(() => {
  vi.useRealTimers();
});

/** A fetch that never settles and ignores its abort signal. */
const hangingFetch = () => vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;


describe('createEmitter', () => {
  test('batches events into one POST with bearer auth', async () => {
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    em.emit('run.started', undefined, { dryRun: true });
    em.emit('repo.started', 'demo', {});
    em.emit('repo.done', 'demo', { status: 'ok' });
    await em.flush();

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`${URL_}/events`);
    expect(call.init.method).toBe('POST');
    const headers = new Headers(call.init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(headers.get('content-type')).toBe('application/json');
    const body = JSON.parse(String(call.init.body)) as Record<string, unknown>[];
    expect(body.map((e) => e.type)).toEqual(['run.started', 'repo.started', 'repo.done']);
    expect(body[0]).toMatchObject({ runId: RUN_ID, type: 'run.started', data: { dryRun: true } });
    expect(body[0]).not.toHaveProperty('repo');
    expect(body[1]).toMatchObject({ runId: RUN_ID, repo: 'demo', data: {} });
    for (const e of body) expect(Number.isNaN(Date.parse(String(e.ts)))).toBe(false);
  });

  test('flush with nothing queued sends nothing', async () => {
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    await em.flush();
    expect(calls).toHaveLength(0);
  });

  test('sends queued events on its own after 500ms', async () => {
    vi.useFakeTimers();
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    em.emit('run.started', undefined, {});
    em.emit('repo.started', 'a', {});
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect((JSON.parse(String(calls[0]!.init.body)) as unknown[]).length).toBe(2);
    await em.flush();
    expect(calls).toHaveLength(1);
  });

  test('retries with 1s/2s/4s backoff and succeeds without writing to stdout', async () => {
    let n = 0;
    const fetchFn = vi.fn(async () => {
      n++;
      if (n <= 2) throw new Error('ECONNREFUSED');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, {
      sleep: async (ms) => void sleeps.push(ms),
      stdout: (l) => lines.push(l),
    });
    em.emit('run.started', undefined, {});
    await em.flush();
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1000, 2000]);
    expect(lines).toEqual([]);
  });

  test('server down 4 times: events go to stdout as JSON lines and flush resolves', async () => {
    const fetchFn = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, {
      sleep: async (ms) => void sleeps.push(ms),
      stdout: (l) => lines.push(l),
    });
    em.emit('run.started', undefined, { dryRun: false });
    em.emit('repo.error', 'demo', { message: 'boom' });
    await expect(em.flush()).resolves.toBeUndefined();

    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(lines).toHaveLength(2);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed[0]).toMatchObject({ runId: RUN_ID, type: 'run.started', data: { dryRun: false } });
    expect(parsed[1]).toMatchObject({ type: 'repo.error', repo: 'demo', data: { message: 'boom' } });
    for (const l of lines) expect(l).not.toContain('\n');

    // Dropped after stdout: a later flush does not resend them.
    await em.flush();
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  test('a large queue is sent in chunks of at most 500 events, in order (M4)', async () => {
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    for (let i = 0; i < 1201; i++) em.emit('pr.pending', 'r', { pr: i });
    await em.flush();
    const bodies = calls.map((c) => JSON.parse(String(c.init.body)) as { data: { pr: number } }[]);
    expect(bodies.map((b) => b.length)).toEqual([500, 500, 201]);
    expect(bodies.flat().map((e) => e.data.pr)).toEqual(Array.from({ length: 1201 }, (_, i) => i));
  });

  test.each([400, 401, 413, 422])('a %i response is not retried: the batch goes straight to stdout (M4)', async (status) => {
    const fetchFn = vi.fn(async () => new Response('no', { status })) as unknown as typeof fetch;
    const sleeps: number[] = [];
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, { sleep: async (ms) => void sleeps.push(ms), stdout: (l) => lines.push(l) });
    em.emit('run.started', undefined, {});
    em.emit('repo.started', 'a', {});
    await em.flush();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
    expect(lines.map((l) => (JSON.parse(l) as { type: string }).type)).toEqual(['run.started', 'repo.started']);
  });

  test.each([408, 429])('a %i response is retried like a server error (M4)', async (status) => {
    const fetchFn = vi.fn(async () => new Response('later', { status })) as unknown as typeof fetch;
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, { sleep: async () => {}, stdout: (l) => lines.push(l) });
    em.emit('run.started', undefined, {});
    await em.flush();
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(lines).toHaveLength(1);
  });

  test('a rejected chunk does not stop the next chunk from being sent (M4)', async () => {
    let n = 0;
    const fetchFn = vi.fn(async () => new Response('', { status: ++n === 1 ? 400 : 200 })) as unknown as typeof fetch;
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, { sleep: async () => {}, stdout: (l) => lines.push(l) });
    for (let i = 0; i < 501; i++) em.emit('pr.pending', 'r', { pr: i });
    await em.flush();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(lines).toHaveLength(500);
  });

  test('flush never rejects even when fetch throws synchronously', async () => {
    const fetchFn = vi.fn(() => {
      throw new TypeError('bad url');
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, { sleep: async () => {}, stdout: (l) => lines.push(l) });
    em.emit('run.finished', undefined, {});
    await expect(em.flush()).resolves.toBeUndefined();
    expect(lines).toHaveLength(1);
  });

  test('every POST carries an abort signal', async () => {
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    em.emit('run.started', undefined, {});
    await em.flush();
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  test('a POST that never resolves times out, is retried, then falls back to stdout', async () => {
    const fetchFn = hangingFetch();
    const lines: string[] = [];
    const sleeps: number[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, {
      sleep: async (ms) => void sleeps.push(ms),
      stdout: (l) => lines.push(l),
      timeoutMs: 20,
    });
    em.emit('run.started', undefined, {});
    await expect(em.flush()).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(lines).toHaveLength(1);
  });

  test('events queued during a send are coalesced into one next batch, in order', async () => {
    const bodies: { type: string }[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { type: string }[]);
      if (n++ === 0) await gate;
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const em = createEmitter(URL_, TOKEN, RUN_ID, fetchFn, { sleep: async () => {} });
    em.emit('run.started', undefined, {});
    const first = em.flush();
    em.emit('repo.started', 'a', {});
    const second = em.flush();
    em.emit('repo.done', 'a', {});
    const third = em.flush();
    em.emit('repo.started', 'b', {});
    release();
    await Promise.all([first, second, third]);
    await em.flush();
    expect(bodies.map((b) => b.map((e) => e.type))).toEqual([
      ['run.started'],
      ['repo.started', 'repo.done', 'repo.started'],
    ]);
  });

  test('keeps event order across batches', async () => {
    const calls: FetchCall[] = [];
    const em = createEmitter(URL_, TOKEN, RUN_ID, okFetch(calls), { sleep: async () => {} });
    em.emit('run.started', undefined, {});
    const first = em.flush();
    em.emit('repo.started', 'a', {});
    await Promise.all([first, em.flush()]);
    const types = calls.flatMap((c) => (JSON.parse(String(c.init.body)) as { type: string }[]).map((e) => e.type));
    expect(types).toEqual(['run.started', 'repo.started']);
  });
});

describe('createServerMeta', () => {
  test('lastFixAttempt GETs /fix-attempts/:repo/:pr with bearer and URL-encoded repo', async () => {
    const calls: FetchCall[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Response.json({ lastAttemptAt: '2026-11-28T10:00:00.000Z' });
    }) as unknown as typeof fetch;
    const meta = createServerMeta(URL_, TOKEN, fetchFn);
    await expect(meta.lastFixAttempt('my repo', 7)).resolves.toBe('2026-11-28T10:00:00.000Z');
    expect(calls[0]!.url).toBe(`${URL_}/fix-attempts/my%20repo/7`);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  test('lastFixAttempt passes null through', async () => {
    const fetchFn = vi.fn(async () => Response.json({ lastAttemptAt: null })) as unknown as typeof fetch;
    await expect(createServerMeta(URL_, TOKEN, fetchFn).lastFixAttempt('demo', 1)).resolves.toBeNull();
  });

  describe('conflictStates', () => {
    const STATE = { stuckSince: '2026-12-01T00:00:00.000Z', step: 1, stepAt: '2026-12-01T00:10:00.000Z', headSha: 'h', baseSha: 'b', files: ['a'] };
    const reply = (r: () => Response | Promise<Response>) => vi.fn(async () => r()) as unknown as typeof fetch;
    const body = (conflicts: unknown) => Response.json({ conflicts });

    test('one GET /conflicts/:repo with bearer returns every stuck PR of the repo', async () => {
      const calls: FetchCall[] = [];
      const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return body({ 4: STATE, 7: { ...STATE, files: null, filesTruncated: true } });
      }) as unknown as typeof fetch;
      const res = await createServerMeta(URL_, TOKEN, fetchFn).conflictStates('my repo');
      expect(res).toEqual(new Map([[4, STATE], [7, { ...STATE, files: null, filesTruncated: true }]]));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe(`${URL_}/conflicts/my%20repo`);
      expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    });

    test('no stuck PRs → empty map', async () => {
      await expect(createServerMeta(URL_, TOKEN, reply(() => body({}))).conflictStates('r')).resolves.toEqual(new Map());
    });

    test('500 → unavailable', async () => {
      await expect(createServerMeta(URL_, TOKEN, reply(() => Response.json({}, { status: 500 }))).conflictStates('r')).resolves.toBe('unavailable');
    });

    test('network error → unavailable', async () => {
      const fetchFn = vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch;
      await expect(createServerMeta(URL_, TOKEN, fetchFn).conflictStates('r')).resolves.toBe('unavailable');
    });

    test('timeout → unavailable', async () => {
      const fetchFn = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
      await expect(createServerMeta(URL_, TOKEN, fetchFn, { timeoutMs: 20 }).conflictStates('r')).resolves.toBe('unavailable');
    });

    test.each([
      ['bad step', { 4: { ...STATE, step: 9 } }],
      ['missing stuckSince', { 4: { ...STATE, stuckSince: undefined } }],
      ['bad files', { 4: { ...STATE, files: [1] } }],
      ['bad filesTruncated', { 4: { ...STATE, filesTruncated: 'yes' } }],
      ['non-numeric key', { x: STATE }],
      ['not an object', [1]],
    ])('malformed body (%s) → unavailable', async (_n, conflicts) => {
      await expect(createServerMeta(URL_, TOKEN, reply(() => body(conflicts))).conflictStates('r')).resolves.toBe('unavailable');
    });
  });

  test('lastLocalScan GETs /scan-meta/:repo', async () => {
    const calls: FetchCall[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Response.json({ lastLocalScanAt: '2026-11-27T12:00:00.000Z' });
    }) as unknown as typeof fetch;
    const meta = createServerMeta(URL_, TOKEN, fetchFn);
    await expect(meta.lastLocalScan('a/b')).resolves.toBe('2026-11-27T12:00:00.000Z');
    expect(calls[0]!.url).toBe(`${URL_}/scan-meta/a%2Fb`);
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  test('requests carry an abort signal', async () => {
    const calls: FetchCall[] = [];
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Response.json({ lastAttemptAt: null, lastLocalScanAt: null });
    }) as unknown as typeof fetch;
    const meta = createServerMeta(URL_, TOKEN, fetchFn);
    await meta.lastFixAttempt('demo', 1);
    await meta.lastLocalScan('demo');
    for (const c of calls) expect(c.init.signal).toBeInstanceOf(AbortSignal);
  });

  test('a hung server times out: lastFixAttempt returns now, lastLocalScan returns null', async () => {
    const meta = createServerMeta(URL_, TOKEN, hangingFetch(), { timeoutMs: 20 });
    const before = Date.now();
    const fix = await meta.lastFixAttempt('demo', 1);
    expect(Date.parse(fix!)).toBeGreaterThanOrEqual(before - 1);
    await expect(meta.lastLocalScan('demo')).resolves.toBeNull();
  });

  test.each([
    ['network error', () => Promise.reject(new Error('ECONNREFUSED'))],
    ['HTTP 500', () => Promise.resolve(new Response('err', { status: 500 }))],
    ['invalid JSON', () => Promise.resolve(new Response('not json', { status: 200 }))],
    ['wrong shape', () => Promise.resolve(Response.json({ lastAttemptAt: 42, lastLocalScanAt: 42 }))],
  ])('on %s: lastFixAttempt returns now (skip fix), lastLocalScan returns null (scan)', async (_name, impl) => {
    const fetchFn = vi.fn(impl) as unknown as typeof fetch;
    const meta = createServerMeta(URL_, TOKEN, fetchFn);
    const before = Date.now();
    const fix = await meta.lastFixAttempt('demo', 3);
    expect(fix).not.toBeNull();
    const t = Date.parse(fix!);
    expect(t).toBeGreaterThanOrEqual(before - 1);
    expect(t).toBeLessThanOrEqual(Date.now() + 1);
    await expect(meta.lastLocalScan('demo')).resolves.toBeNull();
  });
});
