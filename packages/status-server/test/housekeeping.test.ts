import type { AgentEvent, HousekeepingRepoData, HousekeepingResponse } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Db } from '../src/index.js';
import { buildServer, createSseHub, getHousekeeping, ingest, openDb } from '../src/index.js';

let db: Db;
let app: FastifyInstance;

const data = (oldCount = 3): HousekeepingRepoData => ({
  runs: { status: 'ok', oldCount, oldestAt: '2026-01-01T00:00:00Z' },
  prs: { status: 'ok', stale: [], total: 0, more: false },
  issues: { status: 'unavailable', reason: 'forbidden' },
  protection: { status: 'ok', branch: 'main', protected: false, findings: ['no-protection'] },
});

function hk(repo: string | undefined, ts: string, d: unknown = data()): AgentEvent {
  return { runId: 'r1', ts, type: 'housekeeping.repo', ...(repo ? { repo } : {}), data: d as Record<string, unknown> };
}

function repoRow(name: string): void {
  db.prepare("INSERT INTO repos (name, status, lastRunId) VALUES (?, 'ok', 'r1') ON CONFLICT (name) DO NOTHING").run(name);
}

async function get(): Promise<{ status: number; body: HousekeepingResponse }> {
  const res = await app.inject({ method: 'GET', url: '/housekeeping' });
  return { status: res.statusCode, body: res.json() };
}

beforeEach(() => {
  db = openDb(':memory:');
  app = buildServer({ db, eventToken: 't', gh: {} as GitHub, hub: createSseHub() });
});

afterEach(async () => {
  await app.close();
});

describe('housekeeping ingest', () => {
  test('upserts the latest event per repo, updatedAt = event ts, and stores the event', () => {
    ingest(db, [hk('a/x', '2026-12-01T00:00:00.000Z', data(1))], () => {});
    ingest(db, [hk('a/x', '2026-12-02T00:00:00.000Z', data(2))], () => {});
    const rows = db.prepare('SELECT repo, data, updatedAt FROM housekeeping').all() as { repo: string; data: string; updatedAt: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.updatedAt).toBe('2026-12-02T00:00:00.000Z');
    expect(JSON.parse(rows[0]!.data)).toEqual(data(2));
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'housekeeping.repo'").get()).toEqual({ n: 2 });
  });

  test('invalid data or missing repo: event stored, no row', () => {
    ingest(db, [hk('a/x', 't', { runs: { status: 'ok' } }), hk(undefined, 't', data()), hk('a/y', 't', { ...data(), prs: { stale: [] } })], () => {});
    expect(db.prepare('SELECT count(*) AS n FROM housekeeping').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'housekeeping.repo'").get()).toEqual({ n: 3 });
  });

  test('an unknown event type still ingests', () => {
    ingest(db, [{ runId: 'r1', ts: 't', type: 'future.thing' as AgentEvent['type'], data: {} }], () => {});
    expect(db.prepare("SELECT count(*) AS n FROM events WHERE type = 'future.thing'").get()).toEqual({ n: 1 });
  });
});

describe('getHousekeeping and GET /housekeeping', () => {
  test('200 with empty repos on an empty table', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body.repos).toEqual([]);
    expect(typeof r.body.evaluatedAt).toBe('string');
  });

  test('sorted by repo name, rows carry repo and updatedAt', async () => {
    for (const n of ['b/y', 'a/x']) repoRow(n);
    ingest(db, [hk('b/y', '2026-12-01T00:00:00.000Z'), hk('a/x', '2026-12-02T00:00:00.000Z')], () => {});
    const r = await get();
    expect(r.body.repos.map((x) => x.repo)).toEqual(['a/x', 'b/y']);
    expect(r.body.repos[0]).toEqual({ repo: 'a/x', updatedAt: '2026-12-02T00:00:00.000Z', ...data() });
  });

  test('evaluatedAt is the given now', () => {
    expect(getHousekeeping(db, new Date('2026-12-23T12:00:00.000Z')).evaluatedAt).toBe('2026-12-23T12:00:00.000Z');
  });

  test('corrupt data row is skipped, not a 500', async () => {
    repoRow('a/x');
    repoRow('b/y');
    ingest(db, [hk('b/y', 't')], () => {});
    for (const bad of ['{not json', 'null', '[1]', '"s"', '{"runs":1}']) {
      db.prepare('INSERT OR REPLACE INTO housekeeping (repo, data, updatedAt) VALUES (?, ?, ?)').run('a/x', bad, 't');
      const r = await get();
      expect(r.status).toBe(200);
      expect(r.body.repos.map((x) => x.repo)).toEqual(['b/y']);
    }
  });

  test('a row whose repo is not in repos is not served', async () => {
    ingest(db, [hk('gone/z', 't')], () => {});
    expect((await get()).body.repos).toEqual([]);
  });
});

test('opening an old database creates the housekeeping table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghm-hk-'));
  const path = join(dir, 's.db');
  try {
    const first = openDb(path);
    first.exec('DROP TABLE housekeeping');
    first.close();
    const again = openDb(path);
    expect(again.prepare('SELECT count(*) AS n FROM housekeeping').get()).toEqual({ n: 0 });
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
