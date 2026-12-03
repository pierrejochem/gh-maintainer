import type { AgentEvent, StoredEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Db, SseHub } from '../src/index.js';
import { buildServer, createSseHub, getEventsAfter, ingest, openDb, openEventStream } from '../src/index.js';

const TOKEN = 'secret-token-123';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const gh = {} as GitHub;

let db: Db;
let hub: SseHub;
let app: FastifyInstance;

function ev(type: AgentEvent['type'], data: Record<string, unknown> = {}, repo?: string, ts = '2026-11-28T10:00:01.000Z'): AgentEvent {
  return { runId: 'run-1', ts, type, ...(repo ? { repo } : {}), data };
}

beforeEach(() => {
  db = openDb(':memory:');
  hub = createSseHub();
  app = buildServer({ db, eventToken: TOKEN, gh, hub });
});

afterEach(async () => {
  await app.close();
});

describe('POST /events', () => {
  test('run.finished closes approvals whose PR was merged elsewhere; other events do not check', async () => {
    const getPr = vi.fn(async () => ({ merged: true, state: 'closed' }));
    const s = buildServer({ db, eventToken: TOKEN, gh: { getPr } as unknown as GitHub, hub });
    try {
      const approval = ev('approval.requested', { pr: 7, title: 'Bump x', url: 'https://github.com/o/r/pull/7', reason: 'major' }, 'r');
      await s.inject({ method: 'POST', url: '/events', headers: AUTH, payload: [approval] });
      expect(getPr).not.toHaveBeenCalled();
      const res = await s.inject({ method: 'POST', url: '/events', headers: AUTH, payload: [ev('run.finished', { merged: 0 })] });
      expect(res.statusCode).toBe(202);
      await vi.waitFor(async () => expect((await s.inject({ method: 'GET', url: '/state' })).json().approvals).toEqual([]));
      expect(getPr).toHaveBeenCalledWith('r', 7);
    } finally {
      await s.close();
    }
  });

  test('missing, malformed or wrong bearer token is 401', async () => {
    const body = [ev('run.started')];
    for (const headers of [{}, { authorization: TOKEN }, { authorization: 'Basic abc' }, { authorization: 'Bearer wrong' }, { authorization: 'Bearer ' }]) {
      const res = await app.inject({ method: 'POST', url: '/events', headers, payload: body });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
  });

  test('invalid envelope is 400 with zod issues and no stack', async () => {
    const bad = [
      { ts: 't', type: 'run.started', data: {} }, // no runId
      { runId: 'r', ts: '', type: 'run.started', data: {} }, // empty ts
      { runId: 'r', ts: 't', type: 'run.started', data: [] }, // data not an object
      { runId: 'r', ts: 't', type: 'run.started', repo: 5, data: {} }, // repo not a string
      'nope',
    ];
    for (const payload of bad) {
      const res = await app.inject({ method: 'POST', url: '/events', headers: { ...AUTH, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      const json = res.json() as Record<string, unknown>;
      expect(Array.isArray(json.issues)).toBe(true);
      expect(res.body).not.toContain('stack');
    }
  });

  test('auth runs before body parsing: no token is 401 for invalid JSON, oversize and valid bodies', async () => {
    const json = { 'content-type': 'application/json' };
    const invalid = await app.inject({ method: 'POST', url: '/events', headers: json, payload: '{not json' });
    expect(invalid.statusCode).toBe(401);
    const huge = await app.inject({ method: 'POST', url: '/events', headers: json, payload: JSON.stringify([ev('pr.pending', { blob: 'x'.repeat(6 * 1024 * 1024) })]) });
    expect(huge.statusCode).toBe(401);
    const valid = await app.inject({ method: 'POST', url: '/events', headers: json, payload: JSON.stringify([ev('run.started')]) });
    expect(valid.statusCode).toBe(401);
    // Wrong token behaves the same.
    const wrong = await app.inject({ method: 'POST', url: '/events', headers: { ...json, authorization: 'Bearer nope' }, payload: '{not json' });
    expect(wrong.statusCode).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
  });

  test('a 5xx returns a generic body and logs the error', async () => {
    let logged = '';
    const stream = new Writable({
      write(chunk, _enc, cb) {
        logged += String(chunk);
        cb();
      },
    });
    const failing = openDb(':memory:');
    const s = buildServer({ db: failing, eventToken: TOKEN, gh, logStream: stream });
    failing.close(); // every query now throws "The database connection is not open"
    try {
      const res = await s.inject({ method: 'POST', url: '/events', headers: AUTH, payload: [ev('run.started')] });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'internal error' });
      expect(res.body).not.toContain('not open');
      const state = await s.inject({ method: 'GET', url: '/state' });
      expect(state.statusCode).toBe(500);
      expect(state.json()).toEqual({ error: 'internal error' });
    } finally {
      await s.close();
    }
    expect(logged).toContain('not open');
  });

  test('4xx framework errors keep their message (invalid JSON with a valid token)', async () => {
    const res = await app.inject({ method: 'POST', url: '/events', headers: { ...AUTH, 'content-type': 'application/json' }, payload: '{not json' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400 });
    expect(res.body).not.toContain('internal error');
  });

  test('more than 1000 events in one request is 400', async () => {
    const many = Array.from({ length: 1001 }, () => ev('pr.pending'));
    const res = await app.inject({ method: 'POST', url: '/events', headers: AUTH, payload: many });
    expect(res.statusCode).toBe(400);
  });

  test('accepts a single event or an array; data defaults to {}; posting 3 events sets lastEventId 3', async () => {
    const one = await app.inject({ method: 'POST', url: '/events', headers: AUTH, payload: { runId: 'r', ts: 't', type: 'run.started' } });
    expect(one.statusCode).toBe(202);
    expect(one.json()).toEqual({ accepted: 1 });
    const two = await app.inject({ method: 'POST', url: '/events', headers: AUTH, payload: [ev('pr.pending', { pr: 1 }, 'a'), ev('branch.deleted', {}, 'a')] });
    expect(two.statusCode).toBe(202);
    expect(two.json()).toEqual({ accepted: 2 });

    const state = await app.inject({ method: 'GET', url: '/state' });
    expect(state.statusCode).toBe(200);
    expect(state.json().lastEventId).toBe(3);
    expect(getEventsAfter(db, 0, 10)[0]).toMatchObject({ id: 1, data: {} });
  });
});

describe('meta routes', () => {
  test('require the bearer token', async () => {
    expect((await app.inject({ method: 'GET', url: '/fix-attempts/a/1' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/scan-meta/a' })).statusCode).toBe(401);
  });

  test('GET /fix-attempts/:repo/:pr returns lastAttemptAt (URL-encoded repo)', async () => {
    const url = `/fix-attempts/${encodeURIComponent('my repo')}/7`;
    expect((await app.inject({ method: 'GET', url, headers: AUTH })).json()).toEqual({ lastAttemptAt: null });
    ingest(db, [ev('pr.fix_failed', { pr: 7 }, 'my repo', '2026-11-28T11:00:00.000Z')], () => {});
    const res = await app.inject({ method: 'GET', url, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lastAttemptAt: '2026-11-28T11:00:00.000Z' });
  });

  test('GET /fix-attempts with a non-integer pr is 400', async () => {
    expect((await app.inject({ method: 'GET', url: '/fix-attempts/a/x', headers: AUTH })).statusCode).toBe(400);
  });

  test('GET /conflicts/:repo/:pr returns the ladder state or 404', async () => {
    const url = `/conflicts/${encodeURIComponent('my repo')}/4`;
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url, headers: AUTH })).statusCode).toBe(404);
    ingest(db, [ev('pr.conflict', {
      pr: 4, title: 't', url: 'u', state: 'behind', files: [], step: 0, stuckSince: '2026-12-01T00:00:00.000Z',
      nextStep: null, nextStepAt: null, headSha: 'h', baseSha: 'b',
    }, 'my repo')], () => {});
    const res = await app.inject({ method: 'GET', url, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ stuckSince: '2026-12-01T00:00:00.000Z', step: 0, stepAt: null, headSha: 'h', baseSha: 'b', files: [] });
    expect((await app.inject({ method: 'GET', url: '/conflicts/a/x', headers: AUTH })).statusCode).toBe(400);
  });

  test('GET /scan-meta/:repo returns lastLocalScanAt', async () => {
    expect((await app.inject({ method: 'GET', url: '/scan-meta/a', headers: AUTH })).json()).toEqual({ lastLocalScanAt: null });
    ingest(db, [ev('repo.findings', { sources: ['trivy'], findings: [] }, 'a.b', '2026-11-28T12:00:00.000Z')], () => {});
    const res = await app.inject({ method: 'GET', url: `/scan-meta/${encodeURIComponent('a.b')}`, headers: AUTH });
    expect(res.json()).toEqual({ lastLocalScanAt: '2026-11-28T12:00:00.000Z' });
  });
});

test('GET /healthz', async () => {
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ ok: true });
});

describe('static files', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ghm-static-'));
    writeFileSync(join(dir, 'index.html'), '<html>widget</html>');
    writeFileSync(join(dir, 'app.js'), 'console.log(1)');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('serves staticDir at / when set', async () => {
    const s = buildServer({ db, eventToken: TOKEN, gh, staticDir: dir });
    try {
      const index = await s.inject({ method: 'GET', url: '/' });
      expect(index.statusCode).toBe(200);
      expect(index.body).toBe('<html>widget</html>');
      expect((await s.inject({ method: 'GET', url: '/app.js' })).body).toBe('console.log(1)');
      expect((await s.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true });
    } finally {
      await s.close();
    }
  });

  test('path traversal never serves files outside staticDir', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'ghm-outer-'));
    const root = join(outer, 'pub');
    mkdirSync(root);
    writeFileSync(join(root, 'index.html'), 'ok');
    writeFileSync(join(outer, 'package.json'), 'TOP-SECRET');
    const s = buildServer({ db, eventToken: TOKEN, gh, staticDir: root });
    try {
      const paths = ['/../package.json', '/%2e%2e/package.json', '/%2E%2E%2Fpackage.json', '/..%2fpackage.json'];
      for (const url of paths) {
        const res = await s.inject({ method: 'GET', url });
        expect([403, 404], url).toContain(res.statusCode);
        expect(res.body).not.toContain('TOP-SECRET');
      }
      // Over a real socket too (no client-side path normalisation).
      const addr = await s.listen({ port: 0, host: '127.0.0.1' });
      const port = Number(new URL(addr).port);
      for (const path of paths) {
        const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const r = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
            let b = '';
            res.on('data', (c) => (b += String(c)));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
          });
          r.on('error', reject);
          r.end();
        });
        expect([400, 403, 404], path).toContain(status);
        expect(body).not.toContain('TOP-SECRET');
      }
    } finally {
      await s.close();
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test('no static route without staticDir', async () => {
    expect((await app.inject({ method: 'GET', url: '/' })).statusCode).toBe(404);
  });
});

test('logger never logs the Authorization header', async () => {
  let logged = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logged += String(chunk);
      cb();
    },
  });
  const s = buildServer({ db, eventToken: TOKEN, gh, logStream: stream });
  try {
    await s.inject({ method: 'POST', url: '/events', headers: AUTH, payload: [ev('run.started')] });
    await s.inject({ method: 'GET', url: '/scan-meta/a', headers: { authorization: 'Bearer wrong-token-xyz' } });
    s.log.info({ headers: AUTH }, 'explicit');
  } finally {
    await s.close();
  }
  expect(logged).not.toBe('');
  expect(logged).not.toContain(TOKEN);
  expect(logged).not.toContain('wrong-token-xyz');
});

// ---------------------------------------------------------------------------
// SSE

describe('openEventStream (unit)', () => {
  function collect(): { chunks: string[]; ids: () => number[]; write: (c: string) => void } {
    const chunks: string[] = [];
    return {
      chunks,
      write: (c) => void chunks.push(c),
      ids: () => chunks.flatMap((c) => [...c.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))),
    };
  }

  test('frames are id/event/data', () => {
    ingest(db, [ev('run.started')], () => {});
    const out = collect();
    const close = openEventStream(db, hub, 0, out.write);
    close();
    const stored = getEventsAfter(db, 0, 10)[0]!;
    expect(out.chunks).toEqual([`id: 1\nevent: message\ndata: ${JSON.stringify(stored)}\n\n`]);
  });

  test('events published during replay are delivered once, in order (subscribe first, dedupe)', () => {
    ingest(db, [ev('run.started'), ev('pr.pending'), ev('pr.pending')], () => {});
    const out = collect();
    let injected = false;
    const write = (c: string) => {
      out.write(c);
      if (!injected) {
        injected = true;
        // A new event arrives mid-replay: it is committed (so replay may see it) and published.
        ingest(db, [ev('pr.merged', { pr: 1 }, 'a')], hub.publish);
        // And one that only arrives live (never in the DB).
        hub.publish({ id: 99, runId: 'x', ts: 't', type: 'pr.pending', data: {} });
      }
    };
    const close = openEventStream(db, hub, 0, write, { batchSize: 1 });
    expect(out.ids()).toEqual([1, 2, 3, 4, 99]);
    ingest(db, [ev('pr.pending')], hub.publish); // id 5 < 99: already superseded, dropped
    hub.publish({ id: 100, runId: 'x', ts: 't', type: 'pr.pending', data: {} });
    expect(out.ids()).toEqual([1, 2, 3, 4, 99, 100]);
    close();
    expect(hub.size).toBe(0);
  });

  test('replays only id > afterId, in batches', () => {
    ingest(db, Array.from({ length: 7 }, () => ev('pr.pending')), () => {});
    const out = collect();
    openEventStream(db, hub, 2, out.write, { batchSize: 2 })();
    expect(out.ids()).toEqual([3, 4, 5, 6, 7]);
  });

  test('sends a ping every interval and stops after close', async () => {
    const out = collect();
    const close = openEventStream(db, hub, 0, out.write, { pingIntervalMs: 10 });
    await new Promise((r) => setTimeout(r, 35));
    const pings = out.chunks.filter((c) => c === ': ping\n\n').length;
    expect(pings).toBeGreaterThanOrEqual(2);
    close();
    const after = out.chunks.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(out.chunks.length).toBe(after);
  });
});

describe('GET /stream (real listen)', () => {
  let base: string;

  beforeEach(async () => {
    await app.close();
    app = buildServer({ db, eventToken: TOKEN, gh, hub, pingIntervalMs: 50 });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    base = addr;
  });

  interface Client {
    res: Response;
    frames: { id: number; event: string; data: StoredEvent }[];
    raw: string;
    waitFor(pred: () => boolean, ms?: number): Promise<void>;
    abort(): void;
  }

  async function connect(path: string, headers: Record<string, string> = {}): Promise<Client> {
    const ctrl = new AbortController();
    const res = await fetch(`${base}${path}`, { headers, signal: ctrl.signal });
    const client: Client = {
      res,
      frames: [],
      raw: '',
      async waitFor(pred, ms = 2000) {
        const start = Date.now();
        while (!pred()) {
          if (Date.now() - start > ms) throw new Error(`timeout; raw=${JSON.stringify(client.raw)}`);
          await new Promise((r) => setTimeout(r, 10));
        }
      },
      abort: () => ctrl.abort(),
    };
    void (async () => {
      const decoder = new TextDecoder();
      let buf = '';
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          const text = decoder.decode(chunk, { stream: true });
          client.raw += text;
          buf += text;
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const lines = Object.fromEntries(
              block
                .split('\n')
                .filter((l) => !l.startsWith(':'))
                .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]),
            );
            if (lines.id !== undefined) client.frames.push({ id: Number(lines.id), event: lines.event!, data: JSON.parse(lines.data!) });
          }
        }
      } catch {
        // aborted
      }
    })();
    return client;
  }

  async function post(events: AgentEvent[]): Promise<void> {
    const res = await fetch(`${base}/events`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify(events) });
    expect(res.status).toBe(202);
  }

  test('sets SSE headers', async () => {
    const c = await connect('/stream');
    expect(c.res.status).toBe(200);
    expect(c.res.headers.get('content-type')).toBe('text/event-stream');
    expect(c.res.headers.get('cache-control')).toBe('no-cache');
    expect(c.res.headers.get('x-accel-buffering')).toBe('no');
    c.abort();
  });

  test('Last-Event-ID: 1 replays 2 and 3, then live 4, no duplicates', async () => {
    await post([ev('run.started'), ev('pr.pending'), ev('pr.pending')]);
    const c = await connect('/stream', { 'last-event-id': '1' });
    await c.waitFor(() => c.frames.length >= 2);
    await post([ev('pr.merged', { pr: 1 }, 'a')]);
    await c.waitFor(() => c.frames.length >= 3);
    await new Promise((r) => setTimeout(r, 100));
    expect(c.frames.map((f) => f.id)).toEqual([2, 3, 4]);
    expect(c.frames.every((f) => f.event === 'message')).toBe(true);
    expect(c.frames[2]!.data).toMatchObject({ id: 4, type: 'pr.merged', repo: 'a', data: { pr: 1 } });
    c.abort();
  });

  test('?lastEventId= query works and the header wins over it (EventSource reconnect)', async () => {
    await post([ev('run.started'), ev('pr.pending'), ev('pr.pending')]);
    const q = await connect('/stream?lastEventId=2');
    await q.waitFor(() => q.frames.length >= 1);
    const h = await connect('/stream?lastEventId=0', { 'last-event-id': '2' });
    await h.waitFor(() => h.frames.length >= 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(q.frames.map((f) => f.id)).toEqual([3]);
    expect(h.frames.map((f) => f.id)).toEqual([3]);
    q.abort();
    h.abort();
  });

  test('invalid Last-Event-ID is 400', async () => {
    const res = await fetch(`${base}/stream`, { headers: { 'last-event-id': 'abc' } });
    expect(res.status).toBe(400);
  });

  test('a published event reaches the client within 2000ms', async () => {
    const c = await connect('/stream');
    await c.waitFor(() => hub.size === 1);
    const t0 = Date.now();
    await post([ev('run.started')]);
    await c.waitFor(() => c.frames.length === 1, 2000);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(c.frames[0]!.id).toBe(1);
    c.abort();
  });

  test('sends pings and cleans up the subscriber on client close', async () => {
    const c = await connect('/stream');
    await c.waitFor(() => c.raw.includes(': ping\n\n'));
    expect(hub.size).toBe(1);
    c.abort();
    await c.waitFor(() => hub.size === 0);
  });

  test('app.close() ends open streams', async () => {
    const c = await connect('/stream');
    await c.waitFor(() => hub.size === 1);
    await app.close();
    expect(hub.size).toBe(0);
  });
});

test('POST /events body over 5 MB is 413 and nothing is stored', async () => {
  const big = [ev('pr.pending', { blob: 'x'.repeat(5 * 1024 * 1024) })];
  const res = await app.inject({ method: 'POST', url: '/events', headers: AUTH, payload: big });
  expect(res.statusCode).toBe(413);
  expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 0 });
});
