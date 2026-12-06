import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { GitHub } from '@ghm/github';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildServer, openDb } from '../src/index.js';

let dir: string;
let app: FastifyInstance;

const start = (configPath: string) =>
  buildServer({
    db: openDb(':memory:'),
    eventToken: 't',
    gh: {} as GitHub,
    info: { version: '1.2.3', commit: 'abc123', owner: 'octocat', configPath, startedAt: '2026-11-29T10:00:00.000Z' },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ghm-info-'));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /info', () => {
  test('returns version, commit, owner and the parsed agent config (defaults applied), no auth needed', async () => {
    const p = join(dir, 'config.yaml');
    writeFileSync(p, 'owner: octocat\ndryRun: false\nbranches: { staleDays: 30 }\n');
    app = start(p);
    const res = await app.inject({ method: 'GET', url: '/info' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ version: '1.2.3', commit: 'abc123', owner: 'octocat', startedAt: '2026-11-29T10:00:00.000Z' });
    expect(body.config.dryRun).toBe(false);
    expect(body.config.branches).toEqual({ staleDays: 30, keep: ['main', 'master', 'develop', 'release/*'] });
    expect(body.config.dependabot.conflicts.manualAfterHours).toBe(48);
    expect(body.configError).toBeUndefined();
  });

  test('re-reads the file on every request (ConfigMap updates show without a restart)', async () => {
    const p = join(dir, 'config.yaml');
    writeFileSync(p, 'owner: octocat\n');
    app = start(p);
    expect((await app.inject({ method: 'GET', url: '/info' })).json().config.dryRun).toBe(true);
    writeFileSync(p, 'owner: octocat\ndryRun: false\n');
    expect((await app.inject({ method: 'GET', url: '/info' })).json().config.dryRun).toBe(false);
  });

  test('missing config file: config null with a reason', async () => {
    app = start(join(dir, 'nope.yaml'));
    const body = (await app.inject({ method: 'GET', url: '/info' })).json();
    expect(body.config).toBeNull();
    expect(body.configError).toMatch(/not mounted/);
  });

  test('invalid config: config null, the validation message as reason', async () => {
    const p = join(dir, 'config.yaml');
    writeFileSync(p, 'owner: CHANGE_ME\n');
    app = start(p);
    const body = (await app.inject({ method: 'GET', url: '/info' })).json();
    expect(body.config).toBeNull();
    expect(body.configError).toMatch(/owner/);
  });
});
