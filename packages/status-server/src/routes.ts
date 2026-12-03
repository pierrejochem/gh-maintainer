import type { AgentEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalResult } from './approve.js';
import { approve, GitHubCallError, reconcileApprovals, reject } from './approve.js';
import { readInfo, type ServerInfo } from './info.js';
import type { Db } from './db.js';
import { getConflict, getState, lastEventId, lastFixAttempt, lastLocalScan } from './db.js';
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
  data: z.record(z.string(), z.unknown()).default({}),
});
const eventsBody = z.union([envelope, z.array(envelope).max(MAX_EVENTS_PER_REQUEST)]);

export const MAX_REJECT_REASON = 500;
const rejectBody = z.object({ reason: z.string().max(MAX_REJECT_REASON).optional() });

export interface RouteContext {
  db: Db;
  hub: SseHub;
  eventToken: string;
  /** Real (non dry-run) client: /approve merges even in a dry run. */
  gh: GitHub;
  /** Facts for GET /info. */
  info: ServerInfo;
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

/** True when the media type (ignoring parameters such as charset) is application/json. */
export function isJsonContentType(header: unknown): boolean {
  if (typeof header !== 'string') return false;
  return header.split(';', 1)[0]!.trim().toLowerCase() === 'application/json';
}

export function registerRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, hub } = ctx;
  /** Cleanup functions of the open SSE responses (ended on server close). */
  const streams = new Set<() => void>();

  // onRequest: runs before content-type parsing and the body limit, so an
  // unauthenticated client never gets its body parsed (or a 400/413 instead of 401).
  const requireBearer = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!bearerMatches(req.headers.authorization, ctx.eventToken)) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };

  // 5xx: generic body, details only in the log. 4xx (validation, parse, body limit) keep the default response.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status < 500) return reply.send(err);
    req.log.error({ err }, 'request failed');
    return reply.code(status).send({ error: 'internal error' });
  });

  // UI routes sit behind ingress basic auth only. A cross-site form POST cannot
  // send application/json without a CORS preflight (which we never answer),
  // so requiring it blocks CSRF. onRequest: checked before the body is parsed.
  const requireJson = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!isJsonContentType(req.headers['content-type'])) {
      await reply.code(415).send({ error: 'content-type must be application/json' });
    }
  };

  /** Sends an approval result, or maps a GitHub failure to 503/502 (never echoing GitHub's message). */
  const respond = async (req: FastifyRequest, reply: FastifyReply, run: () => Promise<ApprovalResult>): Promise<FastifyReply> => {
    let result: ApprovalResult;
    try {
      result = await run();
    } catch (err) {
      if (!(err instanceof GitHubCallError)) throw err;
      if (err.cause instanceof RateLimitedError) {
        req.log.warn({ err: err.cause }, 'github rate limited');
        return reply.code(503).send({ error: 'github rate limited' });
      }
      req.log.error({ err: err.cause }, 'github call failed');
      return reply.code(502).send({ error: 'github error' });
    }
    if (result.ok) return reply.code(200).send({ ok: true });
    return reply.code(result.status).send({ ok: false, reason: result.reason });
  };

  // :id is the URL-encoded `repo#pr`; Fastify has already percent-decoded it.
  app.post<{ Params: { id: string } }>('/approve/:id', { onRequest: requireJson }, (req, reply) =>
    respond(req, reply, () => approve(db, ctx.gh, req.params.id, hub.publish)),
  );

  app.post<{ Params: { id: string } }>('/reject/:id', { onRequest: requireJson }, async (req, reply) => {
    const parsed = rejectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const reason = parsed.data.reason?.trim() || 'rejected';
    return respond(req, reply, () => reject(db, ctx.gh, req.params.id, reason, hub.publish));
  });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/state', async () => getState(db));

  // UI route (behind ingress basic auth): version, owner and the live agent config, read-only.
  app.get('/info', async () => readInfo(ctx.info));

  app.post('/events', { onRequest: requireBearer, bodyLimit: EVENTS_BODY_LIMIT }, async (req, reply) => {
    const parsed = eventsBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const events = (Array.isArray(parsed.data) ? parsed.data : [parsed.data]) as AgentEvent[];
    ingest(db, events, hub.publish);
    // After each agent run, close approvals whose PR was merged/closed elsewhere (not awaited).
    if (events.some((e) => e.type === 'run.finished')) {
      reconcileApprovals(db, ctx.gh, hub.publish).then(
        (n) => n > 0 && req.log.info({ closed: n }, 'closed stale approvals'),
        (err: unknown) => req.log.error({ err }, 'approval reconcile failed'),
      );
    }
    return reply.code(202).send({ accepted: events.length });
  });

  app.get<{ Params: { repo: string; pr: string } }>('/fix-attempts/:repo/:pr', { onRequest: requireBearer }, async (req, reply) => {
    if (!/^\d+$/.test(req.params.pr)) return reply.code(400).send({ error: 'invalid pr' });
    return { lastAttemptAt: lastFixAttempt(db, req.params.repo, Number(req.params.pr)) };
  });

  // Agent route: ladder state of a stuck PR (404 when it is not stuck).
  app.get<{ Params: { repo: string; pr: string } }>('/conflicts/:repo/:pr', { onRequest: requireBearer }, async (req, reply) => {
    if (!/^\d+$/.test(req.params.pr)) return reply.code(400).send({ error: 'invalid pr' });
    const state = getConflict(db, req.params.repo, Number(req.params.pr));
    return state === null ? reply.code(404).send({}) : state;
  });

  app.get<{ Params: { repo: string } }>('/scan-meta/:repo', { onRequest: requireBearer }, async (req) => ({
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
