/* eslint-disable @typescript-eslint/no-explicit-any */
import type { StoredEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BatchApiLike, RunNowConfig } from '../src/index.js';
import { buildServer, createMutex, createManualRun, createSseHub, openDb, openEventStream, parseRunNowEnv } from '../src/index.js';

const CFG: RunNowConfig = { cronJob: 'gh-maintainer-agent', namespace: 'gh-maintainer' };
const JSON_HEADERS = { 'content-type': 'application/json' };

function cronJob(): any {
  return {
    apiVersion: 'batch/v1',
    kind: 'CronJob',
    metadata: { name: CFG.cronJob, namespace: CFG.namespace, uid: 'cj-uid-1' },
    spec: {
      schedule: '0 */2 * * *',
      concurrencyPolicy: 'Forbid',
      jobTemplate: {
        metadata: { labels: { app: 'gh-maintainer-agent' } },
        spec: {
          activeDeadlineSeconds: 5400,
          backoffLimit: 0,
          template: {
            metadata: { labels: { app: 'gh-maintainer-agent' } },
            spec: {
              restartPolicy: 'Never',
              initContainers: [{ name: 'init-work', image: 'gh-maintainer/agent', env: [{ name: 'X', value: '1' }] }],
              containers: [
                { name: 'agent', image: 'gh-maintainer/agent', env: [{ name: 'STATUS_URL', value: 'http://status-server:8080' }] },
                { name: 'sidecar', image: 'busybox' },
              ],
            },
          },
        },
      },
    },
  };
}

interface FakeJob {
  metadata?: { name?: string; labels?: Record<string, string>; ownerReferences?: { kind?: string; name?: string; uid?: string; controller?: boolean }[] };
  status?: { conditions?: { type: string; status: string }[] };
}

/** Fake BatchV1Api: Jobs live in memory, list sees created Jobs (like the API server). */
function fakeBatch(opts: { jobs?: FakeJob[]; readError?: unknown; listError?: unknown; createError?: unknown; delayMs?: number } = {}) {
  const jobs: FakeJob[] = [...(opts.jobs ?? [])];
  const created: any[] = [];
  const calls: { op: string; arg: any }[] = [];
  let n = 0;
  // No delay: resolve on a microtask, so fake-timer tests need no timer advance.
  const tick = () => (opts.delayMs ? new Promise((r) => setTimeout(r, opts.delayMs)) : Promise.resolve());
  const batch: BatchApiLike = {
    async readNamespacedCronJob(p) {
      calls.push({ op: 'read', arg: p });
      await tick();
      if (opts.readError) throw opts.readError;
      return cronJob();
    },
    async listNamespacedJob(p) {
      calls.push({ op: 'list', arg: p });
      await tick();
      if (opts.listError) throw opts.listError;
      return { items: structuredClone(jobs) };
    },
    async createNamespacedJob(p) {
      calls.push({ op: 'create', arg: p });
      await tick();
      if (opts.createError) throw opts.createError;
      const body = structuredClone(p.body) as any;
      const name = `${body.metadata.generateName}${String(++n).padStart(5, 'x')}`;
      const job = { ...body, metadata: { ...body.metadata, name } };
      created.push(job);
      jobs.push(job);
      return job;
    },
  };
  return { batch, created, calls, jobs };
}

const apiError = (code: number, message: string) => Object.assign(new Error(`HTTP-Code: ${code}\nMessage: ${message}\nBody: {"message":"${message}"}`), { code, body: { reason: 'NotFound', message } });

const done = (type: 'Complete' | 'Failed'): FakeJob['status'] => ({ conditions: [{ type, status: 'True' }] });

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function logSink(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { lines, stream };
}

function start(batch?: BatchApiLike, extra: { logStream?: Writable; hub?: ReturnType<typeof createSseHub>; db?: ReturnType<typeof openDb>; timeoutMs?: number; now?: () => Date } = {}) {
  const db = extra.db ?? openDb(':memory:');
  app = buildServer({
    db,
    eventToken: 't',
    gh: {} as GitHub,
    ...(extra.hub ? { hub: extra.hub } : {}),
    ...(extra.logStream ? { logStream: extra.logStream } : {}),
    ...(batch ? { runNow: { batch, cfg: CFG, ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}), ...(extra.now ? { now: extra.now } : {}) } } : {}),
  });
  return { app, db };
}

const post = (a: FastifyInstance, headers: Record<string, string> = JSON_HEADERS, payload: unknown = {}) =>
  a.inject({ method: 'POST', url: '/run-now', headers: { host: 'ghm.example', ...headers }, payload: payload as any });

describe('parseRunNowEnv', () => {
  test('neither set: null (disabled); empty strings count as unset', () => {
    expect(parseRunNowEnv({})).toBeNull();
    expect(parseRunNowEnv({ RUN_NOW_CRONJOB: '', RUN_NOW_NAMESPACE: '' })).toBeNull();
  });

  test('both set: enabled', () => {
    expect(parseRunNowEnv({ RUN_NOW_CRONJOB: 'cj', RUN_NOW_NAMESPACE: 'ns' })).toEqual({ cronJob: 'cj', namespace: 'ns' });
  });

  test('exactly one set: throws naming the missing one', () => {
    expect(() => parseRunNowEnv({ RUN_NOW_CRONJOB: 'cj' })).toThrow(/RUN_NOW_NAMESPACE/);
    expect(() => parseRunNowEnv({ RUN_NOW_NAMESPACE: 'ns' })).toThrow(/RUN_NOW_CRONJOB/);
    expect(() => parseRunNowEnv({ RUN_NOW_NAMESPACE: 'ns', RUN_NOW_CRONJOB: '' })).toThrow(/RUN_NOW_CRONJOB/);
  });
});

describe('POST /run-now disabled', () => {
  test('answers 503 before body parsing (no content type, invalid JSON)', async () => {
    const { app } = start();
    for (const res of [
      await app.inject({ method: 'POST', url: '/run-now' }),
      await app.inject({ method: 'POST', url: '/run-now', headers: JSON_HEADERS, payload: '{not json' }),
    ]) {
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'run now disabled' });
    }
  });
});

describe('POST /run-now guards', () => {
  test('415 without JSON content type, no cluster call', async () => {
    const f = fakeBatch();
    const { app } = start(f.batch);
    const res = await post(app, { 'content-type': 'text/plain' }, 'x');
    expect(res.statusCode).toBe(415);
    expect(f.calls).toEqual([]);
  });

  test('403 on a foreign Origin, no cluster call; same Origin and no Origin pass', async () => {
    const f = fakeBatch();
    const { app } = start(f.batch);
    const res = await post(app, { ...JSON_HEADERS, origin: 'https://evil.example' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'forbidden origin' });
    expect(f.calls).toEqual([]);
    expect((await post(app, { ...JSON_HEADERS, origin: 'https://ghm.example' })).statusCode).toBe(202);
  });
});

describe('POST /run-now creates a Job', () => {
  test('one Job: the jobTemplate spec plus labels, annotations, ownerReference (no blockOwnerDeletion), TTL, GHM_TRIGGER only on agent', async () => {
    const f = fakeBatch();
    const { app } = start(f.batch);
    const res = await post(app);
    expect(res.statusCode).toBe(202);
    expect(f.created).toHaveLength(1);
    const job = f.created[0];
    expect(res.json()).toEqual({ job: job.metadata.name });

    const read = f.calls.find((c) => c.op === 'read')!.arg;
    expect(read).toEqual({ name: CFG.cronJob, namespace: CFG.namespace });
    const create = f.calls.find((c) => c.op === 'create')!.arg;
    expect(create.namespace).toBe(CFG.namespace);

    expect(job.apiVersion).toBe('batch/v1');
    expect(job.kind).toBe('Job');
    expect(job.metadata.generateName).toBe('gh-maintainer-agent-manual-');
    expect(job.metadata.namespace).toBe(CFG.namespace);
    expect(job.metadata.labels).toEqual({ app: 'gh-maintainer-agent', 'ghm.io/trigger': 'manual' });
    expect(Object.keys(job.metadata.annotations).sort()).toEqual(['cronjob.kubernetes.io/instantiate', 'ghm.io/requested-at', 'ghm.io/requested-via']);
    expect(job.metadata.annotations['cronjob.kubernetes.io/instantiate']).toBe('manual');
    expect(job.metadata.annotations['ghm.io/requested-via']).toBe('widget');
    expect(new Date(job.metadata.annotations['ghm.io/requested-at']).toISOString()).toBe(job.metadata.annotations['ghm.io/requested-at']);
    expect(job.metadata.ownerReferences).toEqual([{ apiVersion: 'batch/v1', kind: 'CronJob', name: CFG.cronJob, uid: 'cj-uid-1', controller: true }]);
    expect(job.metadata.ownerReferences[0]).not.toHaveProperty('blockOwnerDeletion');

    // Spec: the template verbatim except TTL and the agent container's env.
    const expected = cronJob().spec.jobTemplate.spec;
    expected.ttlSecondsAfterFinished = 86400;
    expected.template.spec.containers[0].env.push({ name: 'GHM_TRIGGER', value: 'manual' });
    expect(job.spec).toEqual(expected);
  });

  test('replaces a GHM_TRIGGER already in the template instead of duplicating it', async () => {
    const f = fakeBatch();
    const orig = f.batch.readNamespacedCronJob.bind(f.batch);
    f.batch.readNamespacedCronJob = async (p) => {
      const cj: any = await orig(p);
      cj.spec.jobTemplate.spec.template.spec.containers[0].env.push({ name: 'GHM_TRIGGER', value: 'schedule' });
      return cj;
    };
    const { app } = start(f.batch);
    expect((await post(app)).statusCode).toBe(202);
    const env = f.created[0].spec.template.spec.containers[0].env;
    expect(env.filter((e: any) => e.name === 'GHM_TRIGGER')).toEqual([{ name: 'GHM_TRIGGER', value: 'manual' }]);
  });

  test('run.requested {job} with runId server reaches an SSE subscriber', async () => {
    const hub = createSseHub();
    const db = openDb(':memory:');
    const chunks: string[] = [];
    const close = openEventStream(db, hub, 0, (c) => void chunks.push(c));
    const f = fakeBatch();
    const { app } = start(f.batch, { hub, db });
    const res = await post(app);
    expect(res.statusCode).toBe(202);
    close();
    const frames = chunks.filter((c) => c.startsWith('id: '));
    expect(frames).toHaveLength(1);
    const e = JSON.parse(frames[0]!.split('data: ')[1]!) as StoredEvent;
    expect(e).toMatchObject({ runId: 'server', type: 'run.requested', data: { job: res.json().job } });
  });
});

describe('POST /run-now single-flight guard', () => {
  test('409 with an active manual Job (label)', async () => {
    const f = fakeBatch({ jobs: [{ metadata: { name: 'gh-maintainer-agent-manual-abc', labels: { app: 'gh-maintainer-agent', 'ghm.io/trigger': 'manual' } }, status: {} }] });
    const { app } = start(f.batch);
    const res = await post(app);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'a run is already active', job: 'gh-maintainer-agent-manual-abc' });
    expect(f.created).toEqual([]);
  });

  test('409 with an active scheduled Job found only by its ownerReference (no label, no status.active)', async () => {
    const f = fakeBatch({
      jobs: [{ metadata: { name: 'gh-maintainer-agent-2912', ownerReferences: [{ kind: 'CronJob', name: CFG.cronJob, uid: 'cj-uid-1', controller: true }] } }],
    });
    const { app } = start(f.batch);
    const res = await post(app);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'a run is already active', job: 'gh-maintainer-agent-2912' });
    expect(f.created).toEqual([]);
  });

  test('finished Jobs and unrelated Jobs do not block', async () => {
    const f = fakeBatch({
      jobs: [
        { metadata: { name: 'old-ok', labels: { app: 'gh-maintainer-agent' } }, status: done('Complete') },
        { metadata: { name: 'old-failed', ownerReferences: [{ kind: 'CronJob', name: CFG.cronJob, uid: 'cj-uid-1' }] }, status: done('Failed') },
        { metadata: { name: 'other', labels: { app: 'something-else' } }, status: {} },
        { metadata: { name: 'other-owner', ownerReferences: [{ kind: 'CronJob', name: 'another-cronjob', uid: 'x' }] }, status: {} },
        // A condition that is not (yet) True does not count as finished.
        { metadata: { name: 'still-running', labels: { app: 'nope' } }, status: { conditions: [{ type: 'Complete', status: 'False' }] } },
      ],
    });
    const { app } = start(f.batch);
    const res = await post(app);
    expect(res.statusCode).toBe(202);
    expect(f.created).toHaveLength(1);
  });

  test('a Complete condition with status False keeps an agent Job active', async () => {
    const f = fakeBatch({ jobs: [{ metadata: { name: 'j', labels: { app: 'gh-maintainer-agent' } }, status: { conditions: [{ type: 'Complete', status: 'False' }] } }] });
    const { app } = start(f.batch);
    expect((await post(app)).statusCode).toBe(409);
  });

  test('two simultaneous requests create exactly one Job', async () => {
    const f = fakeBatch({ delayMs: 5 });
    const { app } = start(f.batch);
    const [a, b] = await Promise.all([post(app), post(app)]);
    expect(f.created).toHaveLength(1);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([202, 409]);
    const name = f.created[0].metadata.name;
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json()).toEqual({ error: 'a run is already active', job: name });
  });

  test('createManualRun: a shared mutex serialises check-and-create', async () => {
    const f = fakeBatch({ delayMs: 5 });
    const mutex = createMutex();
    const results = await Promise.all([1, 2, 3].map(() => createManualRun({ batch: f.batch, cfg: CFG, mutex })));
    expect(f.created).toHaveLength(1);
    expect(results.filter((r) => 'job' in r)).toHaveLength(1);
    expect(results.filter((r) => 'conflict' in r)).toHaveLength(2);
  });

  test('the mutex is released after a failure', async () => {
    const mutex = createMutex();
    const failing = fakeBatch({ readError: apiError(500, 'boom') });
    await expect(createManualRun({ batch: failing.batch, cfg: CFG, mutex })).rejects.toThrow();
    const ok = fakeBatch();
    await expect(createManualRun({ batch: ok.batch, cfg: CFG, mutex })).resolves.toHaveProperty('job');
  });
});

describe('POST /run-now cluster errors', () => {
  const SECRET_MSG = 'cronjobs.batch "gh-maintainer-agent" not found';

  test.each([
    ['missing CronJob', { readError: apiError(404, SECRET_MSG) }],
    ['list fails', { listError: apiError(403, SECRET_MSG) }],
    ['create fails', { createError: apiError(422, SECRET_MSG) }],
    ['non-Error throw', { readError: SECRET_MSG }],
  ])('%s: 502 with a generic body, logged server-side, no event', async (_name, opts) => {
    const f = fakeBatch(opts);
    const sink = logSink();
    const { app, db } = start(f.batch, { logStream: sink.stream });
    const res = await post(app);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'cluster error' });
    expect(res.body).not.toContain('not found');
    expect(res.body).not.toContain('HTTP-Code');
    expect(f.created).toEqual([]);
    expect(sink.lines.some((l) => l.includes('run now failed'))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'run.requested'").get()).toEqual({ n: 0 });
  });

  test('CronJob without a container named agent: 502, nothing created', async () => {
    const f = fakeBatch();
    f.batch.readNamespacedCronJob = async () => {
      const cj = cronJob();
      cj.spec.jobTemplate.spec.template.spec.containers[0].name = 'main';
      return cj;
    };
    const { app } = start(f.batch);
    const res = await post(app);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'cluster error' });
    expect(f.created).toEqual([]);
  });
});

describe('POST /run-now hung cluster calls', () => {
  const never = () => new Promise<never>(() => {});

  test.each(['create', 'list', 'read'] as const)('hung %s: 502 within the timeout, logged, and the next request is not wedged', async (op) => {
    const f = fakeBatch();
    const real = { ...f.batch };
    let hang = true;
    const calls: string[] = [];
    const wrap = <K extends keyof BatchApiLike>(k: K, name: string): BatchApiLike[K] =>
      (async (p: any) => {
        calls.push(name);
        if (hang && name === op) return never();
        return (real[k] as any)(p);
      }) as BatchApiLike[K];
    f.batch.readNamespacedCronJob = wrap('readNamespacedCronJob', 'read');
    f.batch.listNamespacedJob = wrap('listNamespacedJob', 'list');
    f.batch.createNamespacedJob = wrap('createNamespacedJob', 'create');
    const sink = logSink();
    const { app } = start(f.batch, { logStream: sink.stream, timeoutMs: 30 });
    const t0 = Date.now();
    const res = await post(app);
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'cluster error' });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(sink.lines.some((l) => l.includes('run now failed') && l.includes('RunNowTimeoutError'))).toBe(true);
    // The lock was released: a second request reaches the cluster and completes.
    hang = false;
    const before = calls.length;
    const second = await post(app);
    expect(calls.length).toBeGreaterThan(before);
    expect(second.statusCode).toBe(202);
  });
});

describe('POST /run-now abandoned after a timeout', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  test.each(['read', 'list'] as const)('%s answering after the timeout fired: 502 and no Job is ever created', async (op) => {
    const f = fakeBatch();
    const late = deferred<void>();
    const realRead = f.batch.readNamespacedCronJob.bind(f.batch);
    const realList = f.batch.listNamespacedJob.bind(f.batch);
    if (op === 'read') f.batch.readNamespacedCronJob = async (p) => (await late.promise, realRead(p));
    else f.batch.listNamespacedJob = async (p) => (await late.promise, realList(p));
    const { app } = start(f.batch, { timeoutMs: 20 });
    const res = await post(app);
    expect(res.statusCode).toBe(502);
    late.resolve();
    // The abandoned work only continues on microtasks (the fake answers without timers): one macrotask lets it finish.
    await new Promise((r) => setImmediate(r));
    expect(f.calls.filter((c) => c.op === 'create')).toEqual([]);
    expect(f.created).toEqual([]);
  });

  test('the timeout timer is cleared on success', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeBatch();
      const r = await createManualRun({ batch: f.batch, cfg: CFG, mutex: createMutex(), timeoutMs: 1000 });
      expect(r).toHaveProperty('job');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('POST /run-now event recording', () => {
  test('ingest failure after a created Job: still 202 {job}, warns run.requested not recorded', async () => {
    const f = fakeBatch();
    const sink = logSink();
    const db = openDb(':memory:');
    const { app } = start(f.batch, { logStream: sink.stream, db });
    db.close(); // every insert now throws
    const res = await post(app);
    expect(res.statusCode).toBe(202);
    expect(f.created).toHaveLength(1);
    expect(res.json()).toEqual({ job: f.created[0].metadata.name });
    const line = sink.lines.find((l) => l.includes('run.requested not recorded'));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ level: 40, job: f.created[0].metadata.name });
  });

  test('event ts equals the requested-at annotation', async () => {
    const hub = createSseHub();
    const db = openDb(':memory:');
    const events: StoredEvent[] = [];
    hub.subscribe((e) => void events.push(e));
    const f = fakeBatch();
    // Advances one second per call: two reads of the clock would differ.
    let calls = 0;
    const now = () => new Date(Date.UTC(2026, 11, 23, 10, 0, calls++));
    const { app } = start(f.batch, { hub, db, now });
    expect((await post(app)).statusCode).toBe(202);
    expect(events[0]!.ts).toBe(f.created[0].metadata.annotations['ghm.io/requested-at']);
    expect(events[0]!.ts).toBe('2026-12-23T10:00:00.000Z');
  });
});

describe('GET /info capabilities', () => {
  test('runNow true only when configured', async () => {
    const off = start();
    expect((await off.app.inject({ method: 'GET', url: '/info' })).json().capabilities).toEqual({ runNow: false });
    await off.app.close();
    const f = fakeBatch({ readError: apiError(500, 'down') });
    const on = start(f.batch);
    expect((await on.app.inject({ method: 'GET', url: '/info' })).json().capabilities).toEqual({ runNow: true });
    // Configured, not "the cluster last answered": no cluster call for /info.
    expect(f.calls).toEqual([]);
  });
});
