import type { GitHub } from '@ghm/github';
import { AppNotInstalledError, AppTokenError } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import type { Db, FixSessions, PodExec, PodExecSession } from '../src/index.js';
import { buildServer, openDb } from '../src/index.js';

const EVENT_TOKEN = 'event-token-123';
const TERMINAL_TOKEN = 'terminal-token-abc';
const TICKET = 'ticket-0123456789abcdef';
const JSON_HEADERS = { 'content-type': 'application/json' };
const AUTH = { ...JSON_HEADERS, 'x-terminal-token': TERMINAL_TOKEN };
const gh = {} as GitHub;

let db: Db;
let app: FastifyInstance;

interface FakeSessions extends FixSessions {
  open: ReturnType<typeof vi.fn<FixSessions['open']>>;
  redeem: ReturnType<typeof vi.fn<FixSessions['redeem']>>;
  touch: ReturnType<typeof vi.fn<FixSessions['touch']>>;
  close: ReturnType<typeof vi.fn<FixSessions['close']>>;
}

function fakeSessions(): FakeSessions {
  const redeemed = new Set<string>();
  return {
    open: vi.fn(async () => ({ id: 'sess1', ticket: TICKET })),
    // A ticket works once, for session sess1 only.
    redeem: vi.fn((id: string, ticket: string) => {
      if (id !== 'sess1' || ticket !== TICKET || redeemed.has(ticket)) return false;
      redeemed.add(ticket);
      return true;
    }),
    touch: vi.fn(),
    close: vi.fn(async () => {}),
    reap: vi.fn(async () => 0),
    adopt: vi.fn(async () => 0),
    podName: vi.fn((id: string) => (id === 'sess1' ? 'fix-shell-sess1' : undefined)),
  };
}

interface FakeExec extends PodExec {
  start: ReturnType<typeof vi.fn<PodExec['start']>>;
  handlers?: Parameters<PodExec['start']>[2];
  session: FakeSession;
}

type FakeSession = { [K in keyof PodExecSession]: ReturnType<typeof vi.fn> } & PodExecSession;
const fakeSession = (): FakeSession => ({ write: vi.fn(), resize: vi.fn(), close: vi.fn(), pause: vi.fn(), resume: vi.fn() });

function fakeExec(): FakeExec {
  const session = fakeSession();
  const fe: FakeExec = {
    session,
    start: vi.fn(async (_pod, _size, handlers) => {
      fe.handlers = handlers;
      return session;
    }),
  };
  return fe;
}

function insertConflict(repo: string, pr: number, step: number, refs: { headRef: string | null; baseRef: string | null } = { headRef: 'dependabot/npm/x', baseRef: 'main' }): void {
  db.prepare(
    `INSERT INTO conflicts (id, repo, pr, title, url, state, step, stuckSince, headSha, baseSha, headRef, baseRef, runId, updatedAt)
     VALUES (?, ?, ?, 't', 'u', 'conflicting', ?, '2026-12-01T00:00:00.000Z', 'h', 'b', ?, ?, 'run', '2026-12-01T00:00:00.000Z')`,
  ).run(`${repo}#${pr}`, repo, pr, step, refs.headRef, refs.baseRef);
}

function capture(): { stream: Writable; text: () => string } {
  let logged = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logged += String(chunk);
      cb();
    },
  });
  return { stream, text: () => logged };
}

let sessions: FakeSessions;
let exec: FakeExec;

beforeEach(async () => {
  db = openDb(':memory:');
  sessions = fakeSessions();
  exec = fakeExec();
  app = buildServer({ db, eventToken: EVENT_TOKEN, gh, terminal: { token: TERMINAL_TOKEN, sessions, exec, maxFrameBytes: 1024 } });
  await app.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  await app.close();
});

describe('terminal disabled', () => {
  test('all three routes answer 503 before anything else', async () => {
    const s = buildServer({ db, eventToken: EVENT_TOKEN, gh });
    try {
      for (const [method, url, headers] of [
        ['POST', '/fix-sessions', {}],
        ['POST', '/fix-sessions', AUTH],
        ['GET', '/fix-sessions/sess1/tty?ticket=x', {}],
        ['DELETE', '/fix-sessions/sess1', {}],
        ['DELETE', '/fix-sessions/sess1', { 'x-terminal-token': TERMINAL_TOKEN }],
      ] as const) {
        const res = await s.inject({ method, url, headers, payload: method === 'POST' ? '{"repo":"r","pr":1}' : undefined });
        expect(res.statusCode, `${method} ${url}`).toBe(503);
        expect(res.json()).toEqual({ error: 'terminal disabled' });
      }
    } finally {
      await s.close();
    }
  });
});

describe('POST /fix-sessions', () => {
  test('missing or wrong terminal token is 401 and nothing is opened', async () => {
    insertConflict('r', 1, 3);
    for (const headers of [JSON_HEADERS, { ...JSON_HEADERS, 'x-terminal-token': 'wrong' }, { ...JSON_HEADERS, 'x-terminal-token': '' }, { ...JSON_HEADERS, authorization: `Bearer ${TERMINAL_TOKEN}` }]) {
      const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers, payload: { repo: 'r', pr: 1 } });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
      expect(res.json()).toEqual({ error: 'unauthorized' });
    }
    expect(sessions.open).not.toHaveBeenCalled();
  });

  test('non-JSON content type is 415, even with a token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/fix-sessions',
      headers: { 'content-type': 'text/plain', 'x-terminal-token': TERMINAL_TOKEN },
      payload: '{"repo":"r","pr":1}',
    });
    expect(res.statusCode).toBe(415);
    expect(sessions.open).not.toHaveBeenCalled();
  });

  test('invalid body is 400', async () => {
    for (const payload of [{}, { repo: 'r' }, { repo: 'r', pr: 0 }, { repo: 'r', pr: 1.5 }, { repo: 'r', pr: '1' }, { repo: '..', pr: 1 }, { repo: '.', pr: 1 }, { repo: 'a/b', pr: 1 }, { repo: '', pr: 1 }, { repo: 'x'.repeat(101), pr: 1 }]) {
      const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(sessions.open).not.toHaveBeenCalled();
  });

  test('unknown PR or a PR not at step 3 is 404', async () => {
    insertConflict('r', 2, 2);
    for (const payload of [{ repo: 'r', pr: 1 }, { repo: 'r', pr: 2 }, { repo: 'other', pr: 2 }]) {
      const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(404);
      expect(res.json()).toEqual({ error: 'no stuck PR needing a manual fix' });
    }
    expect(sessions.open).not.toHaveBeenCalled();
  });

  test('unknown branch refs are 409', async () => {
    insertConflict('r', 1, 3, { headRef: null, baseRef: 'main' });
    insertConflict('r', 2, 3, { headRef: 'h', baseRef: null });
    for (const pr of [1, 2]) {
      const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload: { repo: 'r', pr } });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'branch refs unknown, wait for the next agent run' });
    }
    expect(sessions.open).not.toHaveBeenCalled();
  });

  test('success returns {id, ticket} and opens with the row refs', async () => {
    insertConflict('my.repo-1', 7, 3);
    const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload: { repo: 'my.repo-1', pr: 7 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'sess1', ticket: TICKET });
    expect(sessions.open).toHaveBeenCalledWith('my.repo-1', 7, { headRef: 'dependabot/npm/x', baseRef: 'main' });
  });

  test('open errors map to 409/502 without leaking the message', async () => {
    insertConflict('r', 1, 3);
    const cases: [Error, number, string][] = [
      [new AppNotInstalledError('o', 'r'), 409, 'github app not installed on this repo'],
      [new AppTokenError('access token request failed: HTTP 500 secret-detail'), 502, 'github app error'],
      [new Error('createPod failed: HTTP 403 secret-detail'), 502, 'could not start session'],
    ];
    for (const [err, status, error] of cases) {
      sessions.open.mockRejectedValueOnce(err);
      const res = await app.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload: { repo: 'r', pr: 1 } });
      expect(res.statusCode, err.name).toBe(status);
      expect(res.json()).toEqual({ error });
      expect(res.body).not.toContain(err.message);
    }
  });
});

describe('DELETE /fix-sessions/:id', () => {
  test('without or with a wrong token is 401 and nothing is closed', async () => {
    for (const headers of [{}, { 'x-terminal-token': 'nope' }]) {
      const res = await app.inject({ method: 'DELETE', url: '/fix-sessions/sess1', headers });
      expect(res.statusCode).toBe(401);
    }
    expect(sessions.close).not.toHaveBeenCalled();
  });

  test('with the token closes the session, 204 (also for unknown ids)', async () => {
    for (const id of ['sess1', 'unknown']) {
      const res = await app.inject({ method: 'DELETE', url: `/fix-sessions/${id}`, headers: { 'x-terminal-token': TERMINAL_TOKEN } });
      expect(res.statusCode).toBe(204);
      expect(sessions.close).toHaveBeenLastCalledWith(id, 'requested');
    }
  });
});

const base = (a: FastifyInstance): string => {
  const addr = a.server.address();
  if (addr === null || typeof addr === 'string') throw new Error('not listening');
  return `127.0.0.1:${addr.port}`;
};

interface Client {
  ws: WebSocket;
  frames: unknown[];
  closed: Promise<{ code: number; reason: string }>;
}

/** Real WebSocket client (injectWS never delivers a client-initiated close to the server). */
async function connect(path: string, opts: { origin?: string; headers?: Record<string, string> } = {}, a: FastifyInstance = app): Promise<Client> {
  const frames: unknown[] = [];
  const ws = new WebSocket(`ws://${base(a)}${path}`, { ...opts, ...(opts.headers ? { headers: opts.headers } : {}) });
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
  ws.on('message', (data) => frames.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, frames, closed };
}

describe('GET /fix-sessions/:id/tty', () => {
  test('bad, missing or reused tickets close with 1008 and never start an exec', async () => {
    for (const url of ['/fix-sessions/sess1/tty?ticket=wrong', '/fix-sessions/sess1/tty', '/fix-sessions/other/tty?ticket=' + TICKET]) {
      const c = await connect(url);
      expect(await c.closed, url).toMatchObject({ code: 1008, reason: 'unauthorized' });
    }
    expect(exec.start).not.toHaveBeenCalled();
    // First use works, reuse does not.
    const ok = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalledTimes(1));
    ok.ws.close();
    const again = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    expect((await again.closed).code).toBe(1008);
    expect(exec.start).toHaveBeenCalledTimes(1);
  });

  test('a foreign Origin is rejected before the upgrade', async () => {
    for (const origin of ['https://evil.example', `http://${base(app)}.evil.example`, 'null']) {
      await expect(connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`, { origin }), origin).rejects.toThrow(/403/);
    }
    expect(sessions.redeem).not.toHaveBeenCalled();
    expect(exec.start).not.toHaveBeenCalled();
    // Same host is fine.
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`, { origin: `http://${base(app)}` });
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    c.ws.close();
  });

  test('bridges frames between the client and the exec stream', async () => {
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    expect(exec.start.mock.calls[0]![0]).toBe('fix-shell-sess1');
    expect(exec.start.mock.calls[0]![1]).toEqual({ cols: 80, rows: 24 });

    c.ws.send(JSON.stringify({ type: 'in', data: 'ls\r' }));
    c.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    // Invalid frames are ignored.
    c.ws.send('not json');
    c.ws.send(JSON.stringify({ type: 'resize', cols: 0, rows: 40 }));
    c.ws.send(JSON.stringify({ type: 'resize', cols: 501, rows: 40 }));
    c.ws.send(JSON.stringify({ type: 'in', data: 5 }));
    c.ws.send(JSON.stringify({ type: 'nope' }));
    c.ws.send(JSON.stringify({ type: 'in', data: 'pwd\r' }));
    await vi.waitFor(() => expect(exec.session.write).toHaveBeenCalledTimes(2));
    expect(exec.session.write.mock.calls).toEqual([['ls\r'], ['pwd\r']]);
    expect(exec.session.resize.mock.calls).toEqual([[120, 40]]);
    const touchesAfterIn = sessions.touch.mock.calls.length;
    expect(touchesAfterIn).toBeGreaterThanOrEqual(8);
    expect(sessions.touch).toHaveBeenCalledWith('sess1');

    exec.handlers!.onData('hello\r\n');
    await vi.waitFor(() => expect(c.frames).toContainEqual({ type: 'out', data: 'hello\r\n' }));
    expect(sessions.touch.mock.calls.length).toBe(touchesAfterIn + 1);

    exec.handlers!.onExit();
    await vi.waitFor(() => expect(c.frames).toContainEqual({ type: 'exit' }));
    await c.closed;
    expect(sessions.close).not.toHaveBeenCalled();
  });

  test('exec errors are sent as an error frame', async () => {
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    exec.handlers!.onError('session pod did not become ready');
    await vi.waitFor(() => expect(c.frames).toContainEqual({ type: 'error', message: 'session pod did not become ready' }));
    await c.closed;
    expect(exec.session.close).toHaveBeenCalled();
  });

  test('frames sent before the exec has started are delivered once it has', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    exec.start.mockImplementationOnce(async (_pod, _size, handlers) => {
      exec.handlers = handlers;
      await gate;
      return exec.session;
    });
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    c.ws.send(JSON.stringify({ type: 'in', data: 'early' }));
    await vi.waitFor(() => expect(sessions.touch).toHaveBeenCalled());
    expect(exec.session.write).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(exec.session.write).toHaveBeenCalledWith('early'));
    c.ws.close();
  });

  test('an oversized frame closes with 1009', async () => {
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    c.ws.send(JSON.stringify({ type: 'in', data: 'x'.repeat(2000) }));
    expect((await c.closed).code).toBe(1009);
    expect(exec.session.write).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(exec.session.close).toHaveBeenCalled());
  });

  test('closing the WebSocket stops the exec stream but keeps the session', async () => {
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    c.ws.close();
    await vi.waitFor(() => expect(exec.session.close).toHaveBeenCalled());
    expect(sessions.close).not.toHaveBeenCalled();
  });

  test('closing before the exec has started still closes it once started', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    exec.start.mockImplementationOnce(async () => {
      await gate;
      return exec.session;
    });
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    c.ws.close();
    await c.closed;
    release();
    await vi.waitFor(() => expect(exec.session.close).toHaveBeenCalled());
  });

  test('a failed exec start sends an error frame and closes', async () => {
    exec.start.mockRejectedValueOnce(new Error('boom secret-detail'));
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`);
    expect((await c.closed).code).toBe(1011);
    expect(c.frames).toEqual([{ type: 'error', message: 'could not attach to the session' }]);
  });
});

describe('terminal backpressure', () => {
  const CHUNK = 'x'.repeat(64 * 1024);
  /** Floods onData with 64 KiB chunks until `stop()` or 64 MiB. */
  const flood = (stop: () => boolean): number => {
    let n = 0;
    while (!stop() && n < 1024) {
      exec.handlers!.onData(CHUNK);
      n++;
    }
    return n;
  };

  test('a slow client pauses the exec past the high-water mark and resumes it once drained', async () => {
    const s = buildServer({ db, eventToken: EVENT_TOKEN, gh, terminal: { token: TERMINAL_TOKEN, sessions, exec, highWaterBytes: 64 * 1024, hardCapBytes: 1024 * 1024 * 1024 } });
    await s.listen({ host: '127.0.0.1', port: 0 });
    try {
      const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`, {}, s);
      await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
      c.ws.pause(); // stop reading: the server's send buffer fills up
      flood(() => exec.session.pause.mock.calls.length > 0);
      expect(exec.session.pause).toHaveBeenCalledTimes(1);
      expect(exec.session.resume).not.toHaveBeenCalled();
      c.ws.resume();
      await vi.waitFor(() => expect(exec.session.resume).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(exec.session.close).not.toHaveBeenCalled();
      c.ws.close();
      await c.closed;
    } finally {
      await s.close();
    }
  });

  test('output past the hard cap sends an error frame and closes with 1013', async () => {
    const s = buildServer({ db, eventToken: EVENT_TOKEN, gh, terminal: { token: TERMINAL_TOKEN, sessions, exec, highWaterBytes: 64 * 1024, hardCapBytes: 1024 * 1024 } });
    await s.listen({ host: '127.0.0.1', port: 0 });
    try {
      const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`, {}, s);
      await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
      c.ws.pause();
      // This fake ignores pause(), like a stream that keeps producing.
      flood(() => exec.session.close.mock.calls.length > 0);
      expect(exec.session.close).toHaveBeenCalled();
      c.ws.resume();
      expect((await c.closed).code).toBe(1013);
      expect(c.frames.at(-1)).toEqual({ type: 'error', message: 'output too fast' });
      expect(sessions.close).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
  });
});

describe('single console per session', () => {
  test('a new attach replaces the previous socket (4000) and stops its exec', async () => {
    sessions.redeem.mockReturnValue(true);
    const s1 = fakeSession();
    const s2 = fakeSession();
    const s3 = fakeSession();
    exec.start.mockResolvedValueOnce(s1).mockResolvedValueOnce(s2).mockResolvedValueOnce(s3);
    const url = `/fix-sessions/sess1/tty?ticket=${TICKET}`;
    const a = await connect(url);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalledTimes(1));
    const b = await connect(url);
    expect(await a.closed).toEqual({ code: 4000, reason: 'replaced' });
    expect(s1.close).toHaveBeenCalled();
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalledTimes(2));
    b.ws.send(JSON.stringify({ type: 'in', data: 'b' }));
    await vi.waitFor(() => expect(s2.write).toHaveBeenCalledWith('b'));
    expect(s1.write).not.toHaveBeenCalled();
    // a's late close did not drop b from the map: a third attach still replaces b.
    const c = await connect(url);
    expect(await b.closed).toEqual({ code: 4000, reason: 'replaced' });
    expect(s2.close).toHaveBeenCalled();
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalledTimes(3));
    c.ws.close();
    await vi.waitFor(() => expect(s3.close).toHaveBeenCalled());
  });
});

test('logs never contain the terminal token, the ticket or the Authorization header', async () => {
  const log = capture();
  const s = buildServer({ db, eventToken: EVENT_TOKEN, gh, logStream: log.stream, terminal: { token: TERMINAL_TOKEN, sessions, exec } });
  insertConflict('r', 1, 3);
  try {
    await s.listen({ host: '127.0.0.1', port: 0 });
    await s.inject({ method: 'POST', url: '/fix-sessions', headers: { ...AUTH, authorization: `Bearer ${EVENT_TOKEN}` }, payload: { repo: 'r', pr: 1 } });
    await s.inject({ method: 'POST', url: '/fix-sessions', headers: { ...JSON_HEADERS, 'x-terminal-token': 'wrong-terminal-xyz' }, payload: { repo: 'r', pr: 1 } });
    await s.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload: { repo: 'r', pr: 1 } });
    sessions.open.mockRejectedValueOnce(new AppTokenError('failed'));
    await s.inject({ method: 'POST', url: '/fix-sessions', headers: AUTH, payload: { repo: 'r', pr: 1 } });
    await s.inject({ method: 'DELETE', url: '/fix-sessions/sess1', headers: { 'x-terminal-token': TERMINAL_TOKEN } });
    const c = await connect(`/fix-sessions/sess1/tty?ticket=${TICKET}`, { headers: { 'x-terminal-token': TERMINAL_TOKEN } }, s);
    await vi.waitFor(() => expect(exec.start).toHaveBeenCalled());
    c.ws.close();
    await c.closed;
    s.log.info({ headers: { 'x-terminal-token': TERMINAL_TOKEN } }, 'explicit');
  } finally {
    await s.close();
  }
  const text = log.text();
  expect(text).toContain('/fix-sessions/sess1/tty');
  expect(text).toContain('fix session open failed');
  expect(text).toContain('fix session opened');
  expect(text).toMatch(/"session":"sess1"/);
  for (const secret of [TERMINAL_TOKEN, TICKET, EVENT_TOKEN, 'wrong-terminal-xyz']) expect(text).not.toContain(secret);
});
