import type { AgentEvent, RunDetailResponse, RunsResponse } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Db } from '../src/index.js';
import { buildServer, createSseHub, getConflict, getEventsAfter, getRun, ingest, listRuns, openDb, openEventStream, repoConflicts } from '../src/index.js';

let db: Db;
let app: FastifyInstance;

function ev(runId: string, type: AgentEvent['type'], ts: string, data: Record<string, unknown> = {}, repo?: string): AgentEvent {
  return { runId, ts, type, ...(repo ? { repo } : {}), data };
}

function start(id: string, ts = id, data: Record<string, unknown> = {}): void {
  ingest(db, [ev(id, 'run.started', ts, data)], () => {});
}

function finish(id: string, ts: string): void {
  ingest(db, [ev(id, 'run.finished', ts, { merged: 1 })], () => {});
}

async function getRuns(qs = ''): Promise<{ status: number; body: RunsResponse & { error?: string } }> {
  const res = await app.inject({ method: 'GET', url: `/runs${qs}` });
  return { status: res.statusCode, body: res.json() };
}

beforeEach(() => {
  db = openDb(':memory:');
  app = buildServer({ db, eventToken: 't', gh: {} as GitHub, hub: createSseHub() });
});

afterEach(async () => {
  await app.close();
});

describe('corrupt event rows', () => {
  test('GET /state and the SSE replay survive a corrupt events row', async () => {
    start('r-c', '2026-12-01T10:00:00.000Z');
    for (const bad of ['{not json', '[1,2]', 'null', '"s"']) {
      db.prepare("INSERT INTO events (runId, ts, type, repo, data) VALUES ('r-c', 'x', 'run.started', NULL, ?)").run(bad);
    }
    const res = await app.inject({ method: 'GET', url: '/state' });
    expect(res.statusCode).toBe(200);
    expect(res.json().dryRun).toBe(false);
    const replay = getEventsAfter(db, 0, 100);
    expect(replay.length).toBeGreaterThan(0);
    for (const e of replay) expect(typeof e.data === 'object' && e.data !== null && !Array.isArray(e.data)).toBe(true);
  });

  test('openEventStream replays a corrupt row as a frame with empty data instead of throwing', () => {
    start('r-c', '2026-12-01T10:00:00.000Z');
    db.prepare("INSERT INTO events (runId, ts, type, repo, data) VALUES ('r-c', 'x', 'repo.done', NULL, '{not json')").run();
    const chunks: string[] = [];
    const close = openEventStream(db, createSseHub(), 0, (c) => void chunks.push(c));
    close();
    const frames = chunks.filter((c) => c.startsWith('id: ')).map((c) => JSON.parse(c.split('data: ')[1]!) as { type: string; data: unknown });
    expect(frames.map((f) => f.type)).toEqual(['run.started', 'repo.done']);
    expect(frames[1]!.data).toEqual({});
  });
});

describe('GET /runs', () => {
  test('paginates across pages with equal startedAt without gaps or duplicates', async () => {
    const T = '2026-12-01T10:00:00.000Z';
    const ids = ['r-a', 'r-b', 'r-c', 'r-d', 'r-e', 'r-f', 'r-g'];
    for (const id of ids) db.prepare("INSERT INTO runs (id, status, startedAt) VALUES (?, 'finished', ?)").run(id, T);
    db.prepare("INSERT INTO runs (id, status, startedAt) VALUES ('r-old', 'finished', '2026-11-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO runs (id, status, startedAt) VALUES ('r-new', 'finished', '2026-12-02T00:00:00.000Z')").run();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { status, body } = await getRuns(`?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(status).toBe(200);
      seen.push(...body.runs.map((r) => r.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 20);
    expect(seen).toEqual(['r-new', 'r-g', 'r-f', 'r-e', 'r-d', 'r-c', 'r-b', 'r-a', 'r-old']);
    expect(pages).toBe(5);
  });

  test('cursor round trip', async () => {
    for (const id of ['2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-03T00:00:00.000Z']) start(id);
    const first = listRuns(db, { limit: 2 });
    expect(first.runs.map((r) => r.id)).toEqual(['2026-12-03T00:00:00.000Z', '2026-12-02T00:00:00.000Z']);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const second = listRuns(db, { limit: 2, cursor: first.nextCursor! });
    expect(second.runs.map((r) => r.id)).toEqual(['2026-12-01T00:00:00.000Z']);
    expect(second.nextCursor).toBeNull();
  });

  test.each([
    ['not base64 json', '!!!'],
    ['json but wrong shape', Buffer.from('{"a":1}').toString('base64url')],
    ['array of numbers', Buffer.from('[1,2]').toString('base64url')],
    ['three elements', Buffer.from('["a","b","c"]').toString('base64url')],
    ['padded (non canonical)', Buffer.from('["a","bc"]').toString('base64')],
  ])('malformed cursor returns 400: %s', async (_n, cursor) => {
    const { status, body } = await getRuns(`?cursor=${encodeURIComponent(cursor)}`);
    expect(status).toBe(400);
    expect(body.error).toBe('invalid cursor');
  });

  test('empty cursor means the first page', async () => {
    start('2026-12-01T00:00:00.000Z');
    const { status, body } = await getRuns('?cursor=');
    expect(status).toBe(200);
    expect(body.runs).toHaveLength(1);
  });

  test('tampered cursor returns 400', async () => {
    start('2026-12-01T00:00:00.000Z');
    start('2026-12-02T00:00:00.000Z');
    const c = listRuns(db, { limit: 1 }).nextCursor!;
    expect((await getRuns(`?cursor=${c}x`)).status).toBe(400);
    expect((await getRuns(`?cursor=${c.slice(0, -2)}`)).status).toBe(400);
    expect((await getRuns(`?cursor=${c}&cursor=${c}`)).status).toBe(400);
  });

  test('array limit answers invalid query, array cursor invalid cursor', async () => {
    const l = await app.inject({ method: 'GET', url: '/runs?limit=1&limit=2' });
    expect(l.statusCode).toBe(400);
    expect(l.json()).toEqual({ error: 'invalid query' });
    const c = await app.inject({ method: 'GET', url: '/runs?cursor=a&cursor=b' });
    expect(c.json()).toEqual({ error: 'invalid cursor' });
  });

  test('limit clamped to 1..100', async () => {
    for (let i = 0; i < 105; i++) db.prepare("INSERT INTO runs (id, status, startedAt) VALUES (?, 'finished', ?)").run(`r${i}`, `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
    expect((await getRuns('?limit=1000')).body.runs).toHaveLength(100);
    expect((await getRuns('?limit=0')).body.runs).toHaveLength(1);
    expect((await getRuns('?limit=-5')).body.runs).toHaveLength(1);
    expect((await getRuns('')).body.runs).toHaveLength(20);
    expect((await getRuns('?limit=abc')).body.runs).toHaveLength(20);
    expect((await getRuns('?limit=')).body.runs).toHaveLength(20);
  });

  test('summary has durationMs, totals, dryRun and trigger', async () => {
    const id = '2026-12-01T10:00:00.000Z';
    start(id, id, { dryRun: true, trigger: 'manual' });
    finish(id, '2026-12-01T10:00:05.000Z');
    const { body } = await getRuns();
    expect(body.runs).toEqual([
      { id, status: 'finished', startedAt: id, finishedAt: '2026-12-01T10:00:05.000Z', durationMs: 5000, totals: { merged: 1 }, dryRun: true, trigger: 'manual' },
    ]);
  });

  test('pruned run keeps row but omits dryRun/trigger', async () => {
    const id = '2026-12-01T10:00:00.000Z';
    start(id, id, { dryRun: true, trigger: 'schedule' });
    finish(id, '2026-12-01T10:00:05.000Z');
    db.prepare('DELETE FROM events').run();
    const run = (await getRuns()).body.runs[0]!;
    expect(run.status).toBe('finished');
    expect(run).not.toHaveProperty('dryRun');
    expect(run).not.toHaveProperty('trigger');
    expect(run.durationMs).toBe(5000);
  });

  test('crashed run is running then aborted after next run.started', async () => {
    const a = '2026-12-01T10:00:00.000Z';
    const b = '2026-12-02T10:00:00.000Z';
    start(a);
    expect((await getRuns()).body.runs[0]!.status).toBe('running');
    start(b);
    const runs = (await getRuns()).body.runs;
    expect(runs.map((r) => [r.id, r.status])).toEqual([[b, 'running'], [a, 'aborted']]);
    expect(runs[1]).not.toHaveProperty('finishedAt');
    expect(runs[1]).not.toHaveProperty('durationMs');
  });

  test('events with runId server never attributed to a run', async () => {
    const id = '2026-12-01T10:00:00.000Z';
    start(id);
    ingest(db, [ev('server', 'approval.rejected', '2026-12-01T10:00:01.000Z', {})], () => {});
    db.prepare("INSERT INTO events (runId, ts, type, data) VALUES ('server', '2026-12-01T10:00:02.000Z', 'run.started', '{\"dryRun\":true,\"trigger\":\"manual\"}')").run();
    const { body } = await getRuns();
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).not.toHaveProperty('dryRun');
    expect((await app.inject({ method: 'GET', url: '/runs/server' })).statusCode).toBe(404);
    expect(getRun(db, id, { limit: 10 })!.events.every((e) => e.runId === id)).toBe(true);
  });
});

describe('GET /runs/:id', () => {
  const id = '2026-12-01T10:00:00.000Z';
  const url = `/runs/${encodeURIComponent(id)}`;

  test('404 for an unknown run', async () => {
    expect((await app.inject({ method: 'GET', url: '/runs/nope' })).statusCode).toBe(404);
  });

  test('returns the row, events and per repo outcomes', async () => {
    start(id, id, { dryRun: false, trigger: 'schedule' });
    ingest(db, [ev(id, 'repo.started', id, {}, 'a'), ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.error', id, { message: 'boom' }, 'b')], () => {});
    const body = (await app.inject({ method: 'GET', url })).json<RunDetailResponse>();
    expect(body).toMatchObject({ id, status: 'running', dryRun: false, trigger: 'schedule' });
    expect(body.events.map((e) => e.type)).toEqual(['run.started', 'repo.started', 'repo.done', 'repo.error']);
    expect(body.repos).toEqual([
      { repo: 'a', status: 'ok' },
      { repo: 'b', status: 'error', message: 'boom' },
    ]);
  });

  test('pages events after id, limit max 500', async () => {
    start(id);
    const rows = Array.from({ length: 600 }, () => ev(id, 'repo.started', id, {}, 'a'));
    ingest(db, rows, () => {});
    const all = (await app.inject({ method: 'GET', url })).json<RunDetailResponse>();
    expect(all.events).toHaveLength(200);
    const big = (await app.inject({ method: 'GET', url: `${url}?limit=9999` })).json<RunDetailResponse>();
    expect(big.events).toHaveLength(500);
    const last = all.events[199]!.id;
    const next = (await app.inject({ method: 'GET', url: `${url}?after=${last}&limit=3` })).json<RunDetailResponse>();
    expect(next.events.map((e) => e.id)).toEqual([last + 1, last + 2, last + 3]);
  });

  test('bad after returns 400', async () => {
    start(id);
    expect((await app.inject({ method: 'GET', url: `${url}?after=abc` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `${url}?after=-1` })).statusCode).toBe(400);
  });
});

describe('corrupt stored JSON', () => {
  const id = '2026-12-01T10:00:00.000Z';

  test('run row with corrupt totals still lists, without totals', async () => {
    start(id, id, { dryRun: true });
    db.prepare("UPDATE runs SET status = 'finished', finishedAt = ?, totals = '{oops' WHERE id = ?").run('2026-12-01T10:00:05.000Z', id);
    const res = await app.inject({ method: 'GET', url: '/runs' });
    expect(res.statusCode).toBe(200);
    const run = res.json<RunsResponse>().runs[0]!;
    expect(run).toMatchObject({ id, status: 'finished', durationMs: 5000, dryRun: true });
    expect(run).not.toHaveProperty('totals');
  });

  test('corrupt run.started data leaves dryRun and trigger absent, row present', async () => {
    start(id, id, { dryRun: true, trigger: 'manual' });
    db.prepare("UPDATE events SET data = 'not json' WHERE type = 'run.started'").run();
    const res = await app.inject({ method: 'GET', url: '/runs' });
    expect(res.statusCode).toBe(200);
    const run = res.json<RunsResponse>().runs[0]!;
    expect(run.id).toBe(id);
    expect(run).not.toHaveProperty('dryRun');
    expect(run).not.toHaveProperty('trigger');
  });

  test('GET /runs/:id skips a corrupt event and keeps the rest', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.error', id, { message: 'boom' }, 'b'), ev(id, 'repo.done', id, { status: 'ok' }, 'c')], () => {});
    db.prepare("UPDATE events SET data = '{bad' WHERE type = 'repo.error'").run();
    const res = await app.inject({ method: 'GET', url: `/runs/${encodeURIComponent(id)}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<RunDetailResponse>();
    expect(body.events.map((e) => e.type)).toEqual(['run.started', 'repo.done', 'repo.done']);
    expect(body.repos).toEqual([{ repo: 'a', status: 'ok' }, { repo: 'c', status: 'ok' }]);
  });

  test('GET /runs/:id skips an event whose data is not an object', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.done', id, { status: 'ok' }, 'b'), ev(id, 'repo.done', id, { status: 'ok' }, 'c')], () => {});
    db.prepare("UPDATE events SET data = '5' WHERE repo = 'a'").run();
    db.prepare("UPDATE events SET data = '[1,2]' WHERE repo = 'b'").run();
    const res = await app.inject({ method: 'GET', url: `/runs/${encodeURIComponent(id)}` });
    expect(res.statusCode).toBe(200);
    expect(res.json<RunDetailResponse>().events.map((e) => [e.type, e.repo])).toEqual([['run.started', undefined], ['repo.done', 'c']]);
  });

  test('GET /runs/:id ignores a corrupt repo.done row and keeps the other outcomes', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.done', id, { status: 'ok' }, 'b')], () => {});
    db.prepare("UPDATE events SET data = '{bad' WHERE repo = 'a'").run();
    const res = await app.inject({ method: 'GET', url: `/runs/${encodeURIComponent(id)}` });
    expect(res.statusCode).toBe(200);
    expect(res.json<RunDetailResponse>().repos).toEqual([{ repo: 'b', status: 'ok' }]);
  });

  test.each([
    ['not json', '{bad'],
    ['an object', '{"a":1}'],
    ['a scalar', '5'],
  ])('a conflicts row whose files column is %s does not break /state, getConflict or repoConflicts', async (_n, bad) => {
    ingest(
      db,
      [
        ev(id, 'pr.conflict', id, {
          pr: 4,
          title: 't',
          url: 'https://github.com/o/r/pull/4',
          state: 'dirty',
          files: ['a.lock'],
          step: 0,
          stuckSince: id,
          nextStep: null,
          nextStepAt: null,
          headSha: 'h',
          baseSha: 'b',
          headRef: 'x',
          baseRef: 'main',
        }, 'r'),
      ],
      () => {},
    );
    db.prepare('UPDATE conflicts SET files = ?').run(bad);
    const res = await app.inject({ method: 'GET', url: '/state' });
    expect(res.statusCode).toBe(200);
    expect(res.json().conflicts).toHaveLength(1);
    expect(res.json().conflicts[0].files).toBeNull();
    expect(getConflict(db, 'r#4')!.files).toBeNull();
    expect(repoConflicts(db, 'r')[4]!.files).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/conflicts/r', headers: { authorization: 'Bearer t' } })).statusCode).toBe(200);
  });
});

describe('GET /runs/:id repo outcomes', () => {
  const id = '2026-12-01T10:00:00.000Z';
  const outcomes = async () => (await app.inject({ method: 'GET', url: `/runs/${encodeURIComponent(id)}` })).json<RunDetailResponse>().repos;

  test('the last event of a repo wins: error then done', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.error', id, { message: 'boom' }, 'a'), ev(id, 'repo.done', id, { status: 'ok' }, 'a')], () => {});
    expect(await outcomes()).toEqual([{ repo: 'a', status: 'ok' }]);
  });

  test('the last event of a repo wins: done then error', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.error', id, { message: 'boom' }, 'a')], () => {});
    expect(await outcomes()).toEqual([{ repo: 'a', status: 'error', message: 'boom' }]);
  });

  test('a repeated repo moves to the end of the list', async () => {
    start(id);
    ingest(db, [ev(id, 'repo.done', id, { status: 'ok' }, 'a'), ev(id, 'repo.done', id, { status: 'ok' }, 'b'), ev(id, 'repo.done', id, { status: 'ok' }, 'a')], () => {});
    expect((await outcomes()).map((r) => r.repo)).toEqual(['b', 'a']);
  });
});
