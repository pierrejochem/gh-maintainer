import type { AgentEvent } from '@ghm/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.js';
import { getState, lastEventId, lastFixAttempt, lastLocalScan } from './db.js';
import { ingest } from './ingest.js';
import type { SseHub } from './sse.js';
import { openEventStream } from './sse.js';

export const MAX_EVENTS_PER_REQUEST = 1000;
export const EVENTS_BODY_LIMIT = 5 * 1024 * 1024;

const envelope = z.object({
  runId: z.string().min(1),
  ts: z.string().min(1),
  type: z.string().min(1),
  repo: z.string().optional(),
  data: z.record(z.unknown()).default({}),
});
const eventsBody = z.union([envelope, z.array(envelope).max(MAX_EVENTS_PER_REQUEST)]);

export interface RouteContext {
  db: Db;
  hub: SseHub;
  eventToken: string;
  pingIntervalMs?: number;
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time bearer check. Hashing first makes both sides 32 bytes, so a length mismatch cannot throw or leak. */
export function bearerMatches(header: unknown, token: string): boolean {
  if (typeof header !== 'string') return false;
  const m = /^Bearer +(\S+)$/i.exec(header);
  if (!m) return false;
  return timingSafeEqual(sha256(m[1]!), sha256(token));
}

/** Parses Last-Event-ID (header wins over ?lastEventId=). undefined: none given; null: invalid. */
function requestedLastEventId(req: FastifyRequest): number | undefined | null {
  const header = req.headers['last-event-id'];
  const query = (req.query as Record<string, unknown>).lastEventId;
  const raw = typeof header === 'string' && header !== '' ? header : typeof query === 'string' && query !== '' ? query : undefined;
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export function registerRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, hub } = ctx;
  /** Cleanup functions of the open SSE responses (ended on server close). */
  const streams = new Set<() => void>();

  const requireBearer = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!bearerMatches(req.headers.authorization, ctx.eventToken)) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/state', async () => getState(db));

  app.post('/events', { preHandler: requireBearer, bodyLimit: EVENTS_BODY_LIMIT }, async (req, reply) => {
    const parsed = eventsBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const events = (Array.isArray(parsed.data) ? parsed.data : [parsed.data]) as AgentEvent[];
    ingest(db, events, hub.publish);
    return reply.code(202).send({ accepted: events.length });
  });

  app.get<{ Params: { repo: string; pr: string } }>('/fix-attempts/:repo/:pr', { preHandler: requireBearer }, async (req, reply) => {
    if (!/^\d+$/.test(req.params.pr)) return reply.code(400).send({ error: 'invalid pr' });
    return { lastAttemptAt: lastFixAttempt(db, req.params.repo, Number(req.params.pr)) };
  });

  app.get<{ Params: { repo: string } }>('/scan-meta/:repo', { preHandler: requireBearer }, async (req) => ({
    lastLocalScanAt: lastLocalScan(db, req.params.repo),
  }));

  app.get('/stream', (req, reply) => {
    const requested = requestedLastEventId(req);
    if (requested === null) {
      void reply.code(400).send({ error: 'invalid Last-Event-ID' });
      return;
    }
    // No id given: live only (the widget loads /state first and passes its lastEventId).
    const afterId = requested ?? lastEventId(db);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    const write = (chunk: string): void => {
      if (!res.writableEnded && !res.destroyed) res.write(chunk);
    };

    let stop: (() => void) | undefined;
    const end = (): void => {
      stop?.();
      streams.delete(end);
      if (!res.writableEnded) res.end();
    };
    streams.add(end);
    res.on('close', end);
    try {
      stop = openEventStream(db, hub, afterId, write, ctx.pingIntervalMs !== undefined ? { pingIntervalMs: ctx.pingIntervalMs } : {});
    } catch (err) {
      req.log.error({ err }, 'sse replay failed');
      end();
      return;
    }
    // The client may have gone away during the replay.
    if (res.destroyed) end();
  });

  app.addHook('preClose', async () => {
    for (const end of [...streams]) end();
  });
}
