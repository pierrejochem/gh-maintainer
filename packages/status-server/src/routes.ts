import type { AgentEvent } from '@ghm/core';
import type { GitHub } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import { AppNotInstalledError, AppTokenError } from '@ghm/github';
import websocket from '@fastify/websocket';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalResult } from './approve.js';
import { approve, GitHubCallError, reconcileApprovals, reject } from './approve.js';
import { fileMergeMethod, readAgentConfig, readInfo, type ServerInfo } from './info.js';
import { createPreview, PREVIEW_BODY_LIMIT, PreviewError } from './preview.js';
import { clusterErrSummary, createManualRun, createMutex, type RunNowContext } from './run-now.js';
import type { Db } from './db.js';
import { getConflict, getHousekeeping, getRun, getState, InvalidCursorError, listRuns, repoConflicts, lastEventId, lastLocalScan, RUN_EVENTS_DEFAULT_LIMIT, RUNS_DEFAULT_LIMIT } from './db.js';
import { ingest } from './ingest.js';
import { METRICS_CONTENT_TYPE, renderMetrics } from './metrics.js';
import type { FixSessions } from './fix-sessions.js';
import type { SseHub } from './sse.js';
import { openEventStream } from './sse.js';
import type { PodExec, PodExecSession } from './tty.js';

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
  /** Clock for the preview snapshot cache (default Date.now). */
  previewNow?: () => number;
  /** Manual-fix terminal. Absent: disabled, its routes answer 503. */
  terminal?: TerminalContext;
  /** Run now (creates an agent Job from the CronJob). Absent: disabled, POST /run-now answers 503. */
  runNow?: RunNowContext;
}

export interface TerminalContext {
  /** Shared secret the UI sends as `x-terminal-token`. */
  token: string;
  sessions: FixSessions;
  exec: PodExec;
  /** Largest WebSocket frame accepted (default 64 KiB); larger closes with 1009. */
  maxFrameBytes?: number;
  /** Unsent output bytes that pause the exec (default DEFAULT_HIGH_WATER_BYTES, 1 MiB). */
  highWaterBytes?: number;
  /** Unsent output bytes that close the socket with 1013 (default DEFAULT_HARD_CAP_BYTES, 16 MiB). */
  hardCapBytes?: number;
}

const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Constant-time bearer check. Hashing first makes both sides 32 bytes, so a length mismatch cannot throw or leak. */
export function bearerMatches(header: unknown, token: string): boolean {
  if (typeof header !== 'string') return false;
  const m = /^Bearer +(\S+)$/i.exec(header);
  if (!m) return false;
  return timingSafeEqual(sha256(m[1]!), sha256(token));
}

/** Constant-time compare of the x-terminal-token header (same hashing as bearerMatches). */
export function terminalTokenMatches(header: unknown, token: string): boolean {
  if (typeof header !== 'string' || header === '') return false;
  return timingSafeEqual(sha256(header), sha256(token));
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
    respond(req, reply, () => {
      const warn = (msg: string): void => req.log.warn(msg);
      return approve(db, ctx.gh, req.params.id, hub.publish, undefined, fileMergeMethod(ctx.info?.configPath, warn), warn);
    }),
  );

  app.post<{ Params: { id: string } }>('/reject/:id', { onRequest: requireJson }, async (req, reply) => {
    const parsed = rejectBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const reason = parsed.data.reason?.trim() || 'rejected';
    return respond(req, reply, () => reject(db, ctx.gh, req.params.id, reason, hub.publish));
  });

  // UI route: evaluates a candidate Dependabot policy on cached read-only PR snapshots. Reads GitHub, never writes.
  const preview = createPreview({
    gh: ctx.gh,
    db,
    owner: ctx.info.owner,
    liveConfig: async () => {
      const read = await readAgentConfig(ctx.info.configPath);
      return 'config' in read ? read.config : null;
    },
    ...(ctx.previewNow ? { now: ctx.previewNow } : {}),
  });
  app.post('/preview', { onRequest: requireJson, bodyLimit: PREVIEW_BODY_LIMIT }, async (req, reply) => {
    try {
      return reply.code(200).send(await preview(req.body));
    } catch (err) {
      if (!(err instanceof PreviewError)) throw err;
      if (err.status >= 500) req.log.warn({ status: err.status, ...(err.cause ? { upstreamStatus: err.cause.status, errName: err.cause.name } : {}) }, 'preview refused');
      return reply.code(err.status).send(err.body);
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/state', async () => getState(db));

  // Prometheus scrape target. No app-level auth and not in the ingress: in-cluster scraping only (see docs).
  app.get('/metrics', async (_req, reply) => reply.type(METRICS_CONTENT_TYPE).send(renderMetrics(db, ctx.info)));

  // UI routes (behind ingress basic auth): run history. Lists are permanent; per-run events live 30 days.
  app.get<{ Querystring: { limit?: string | string[]; cursor?: string | string[] } }>('/runs', async (req, reply) => {
    const { limit, cursor } = req.query;
    if (Array.isArray(cursor)) return reply.code(400).send({ error: 'invalid cursor' });
    if (Array.isArray(limit)) return reply.code(400).send({ error: 'invalid query' });
    try {
      return listRuns(db, { limit: parseLimit(limit, RUNS_DEFAULT_LIMIT), ...(cursor ? { cursor } : {}) });
    } catch (err) {
      if (err instanceof InvalidCursorError) return reply.code(400).send({ error: 'invalid cursor' });
      throw err;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>('/runs/:id', async (req, reply) => {
    const { after, limit } = req.query;
    if (after !== undefined && !/^\d+$/.test(String(after))) return reply.code(400).send({ error: 'invalid after' });
    const run = getRun(db, req.params.id, { ...(after !== undefined ? { after: Number(after) } : {}), limit: parseLimit(limit, RUN_EVENTS_DEFAULT_LIMIT) });
    return run ?? reply.code(404).send({ error: 'run not found' });
  });

  // UI route (behind ingress basic auth): latest read-only Housekeeping data per repo.
  app.get('/housekeeping', async () => getHousekeeping(db, new Date()));

  // UI route (behind ingress basic auth): version, owner and the live agent config, read-only.
  app.get('/info', async () => readInfo(ctx.info, { runNow: ctx.runNow !== undefined }));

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

  // Agent route: ladder state of every stuck PR of a repo, keyed by PR number (one request per repo).
  app.get<{ Params: { repo: string } }>('/conflicts/:repo', { onRequest: requireBearer }, async (req) => ({
    conflicts: repoConflicts(db, req.params.repo),
  }));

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

  registerTerminalRoutes(app, ctx, requireJson);
  registerRunNowRoutes(app, ctx, requireJson);
}

type Hook = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

export const DEFAULT_MAX_FRAME_BYTES = 64 * 1024;
const DEFAULT_TTY_SIZE = { cols: 80, rows: 24 };
/** Frames sent before the exec has started are queued, up to this many. */
const MAX_QUEUED_FRAMES = 256;
/**
 * Output backpressure. Once the socket's unsent bytes pass the high-water mark,
 * the exec output is paused; it resumes when a send completes below it.
 */
export const DEFAULT_HIGH_WATER_BYTES = 1024 * 1024;
/** Unsent bytes past this (a producer that ignores pause) close the socket with 1013. */
export const DEFAULT_HARD_CAP_BYTES = 16 * 1024 * 1024;

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const fixSessionBody = z.object({
  repo: z
    .string()
    .regex(REPO_NAME)
    .refine((r) => r !== '.' && r !== '..'),
  pr: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const clientFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('in'), data: z.string() }),
  z.object({ type: z.literal('resize'), cols: z.number().int().min(1).max(500), rows: z.number().int().min(1).max(200) }),
]);
type ClientFrame = z.infer<typeof clientFrame>;

/** Name and message only: never an error's cause, body or headers. */
const errSummary = (err: unknown): { name: string; message: string } =>
  err instanceof Error ? { name: err.name, message: err.message } : { name: 'unknown', message: String(err) };

/** True when there is no Origin header, or its host equals the Host header. */
export function sameOrigin(origin: unknown, host: unknown): boolean {
  if (origin === undefined) return true;
  if (typeof origin !== 'string' || typeof host !== 'string' || host === '') return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function registerRunNowRoutes(app: FastifyInstance, ctx: RouteContext, requireJson: Hook): void {
  const runNow = ctx.runNow;
  if (!runNow) {
    // onRequest: answered before any body parsing.
    const disabled: Hook = async (_req, reply) => {
      await reply.code(503).send({ error: 'run now disabled' });
    };
    app.post('/run-now', { onRequest: disabled }, async (): Promise<never> => {
      throw new Error('run now disabled');
    });
    return;
  }
  // Unlike approve/reject a click is not idempotent and costs cluster resources: also refuse a foreign Origin.
  const sameOriginGuard: Hook = async (req, reply) => {
    if (!sameOrigin(req.headers.origin, req.headers.host)) await reply.code(403).send({ error: 'forbidden origin' });
  };
  // One lock per server: check-and-create never overlaps (single replica).
  const mutex = createMutex();
  app.post('/run-now', { onRequest: [requireJson, sameOriginGuard] }, async (req, reply) => {
    let result: Awaited<ReturnType<typeof createManualRun>>;
    // One clock for the requested-at annotation and the event ts.
    const requestedAt = (runNow.now ?? (() => new Date()))();
    try {
      result = await createManualRun({
        batch: runNow.batch,
        cfg: runNow.cfg,
        mutex,
        now: () => requestedAt,
        ...(runNow.timeoutMs !== undefined ? { timeoutMs: runNow.timeoutMs } : {}),
      });
    } catch (err) {
      req.log.error({ err: clusterErrSummary(err) }, 'run now failed');
      return reply.code(502).send({ error: 'cluster error' });
    }
    if ('conflict' in result) return reply.code(409).send({ error: 'a run is already active', job: result.conflict });
    req.log.info({ job: result.job }, 'run now: job created');
    try {
      ingest(ctx.db, [{ runId: 'server', ts: requestedAt.toISOString(), type: 'run.requested', data: { job: result.job } }], ctx.hub.publish);
    } catch (err) {
      // The Job exists: report success; the 409 guard still covers a repeat click.
      req.log.warn({ job: result.job, err: { name: err instanceof Error ? err.name : 'unknown' } }, 'run.requested not recorded');
    }
    return reply.code(202).send({ job: result.job });
  });
}

function registerTerminalRoutes(app: FastifyInstance, ctx: RouteContext, requireJson: Hook): void {
  const term = ctx.terminal;
  if (!term) {
    // onRequest: answered before any body parsing or auth.
    const disabled: Hook = async (_req, reply) => {
      await reply.code(503).send({ error: 'terminal disabled' });
    };
    const unreachable = async (): Promise<never> => {
      throw new Error('terminal disabled');
    };
    app.post('/fix-sessions', { onRequest: disabled }, unreachable);
    app.get('/fix-sessions/:id/tty', { onRequest: disabled }, unreachable);
    app.delete('/fix-sessions/:id', { onRequest: disabled }, unreachable);
    return;
  }
  const { sessions, exec } = term;
  const maxFrameBytes = term.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const highWater = term.highWaterBytes ?? DEFAULT_HIGH_WATER_BYTES;
  const hardCap = term.hardCapBytes ?? DEFAULT_HARD_CAP_BYTES;
  /** One console per session: the attached socket and how to detach it. */
  const attached = new Map<string, { detach: (code?: number, reason?: string) => void }>();

  const requireTerminalToken: Hook = async (req, reply) => {
    if (!terminalTokenMatches(req.headers['x-terminal-token'], term.token)) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };

  // UI route: the token is an extra secret on top of ingress basic auth.
  app.post('/fix-sessions', { onRequest: [requireJson, requireTerminalToken] }, async (req, reply) => {
    const parsed = fixSessionBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const { repo, pr } = parsed.data;
    const row = getConflict(ctx.db, `${repo}#${pr}`);
    if (!row || row.step !== 3) return reply.code(404).send({ error: 'no stuck PR needing a manual fix' });
    if (!row.headRef || !row.baseRef) return reply.code(409).send({ error: 'branch refs unknown, wait for the next agent run' });
    try {
      const { id, ticket } = await sessions.open(repo, pr, { headRef: row.headRef, baseRef: row.baseRef });
      req.log.info({ repo, pr, session: id }, 'fix session opened');
      return reply.code(200).send({ id, ticket });
    } catch (err) {
      req.log.error({ err: errSummary(err), repo, pr }, 'fix session open failed');
      if (err instanceof AppNotInstalledError) return reply.code(409).send({ error: 'github app not installed on this repo' });
      if (err instanceof AppTokenError) return reply.code(502).send({ error: 'github app error' });
      return reply.code(502).send({ error: 'could not start session' });
    }
  });

  // A custom-header DELETE cannot be sent cross-site without a CORS preflight we never answer.
  app.delete<{ Params: { id: string } }>('/fix-sessions/:id', { onRequest: requireTerminalToken }, async (req, reply) => {
    await sessions.close(req.params.id, 'requested');
    return reply.code(204).send();
  });

  // Browsers do not apply CORS to WebSockets: check Origin ourselves (before the
  // upgrade), then the single-use ticket from POST /fix-sessions.
  void app.register(websocket, { options: { maxPayload: maxFrameBytes } });
  void app.register(async (scoped) => {
    scoped.get<{ Params: { id: string }; Querystring: { ticket?: unknown } }>(
      '/fix-sessions/:id/tty',
      {
        websocket: true,
        preValidation: async (req, reply) => {
          if (!sameOrigin(req.headers.origin, req.headers.host)) await reply.code(403).send({ error: 'forbidden origin' });
        },
      },
      (socket, req) => {
        const id = req.params.id;
        const ticket = req.query.ticket;
        if (typeof ticket !== 'string' || !sessions.redeem(id, ticket)) {
          socket.close(1008, 'unauthorized');
          return;
        }
        const pod = sessions.podName(id);
        if (!pod) {
          socket.close(1008, 'unauthorized');
          return;
        }

        let session: PodExecSession | undefined;
        let wsClosed = false;
        let paused = false;
        let overflowed = false;
        const queue: ClientFrame[] = [];
        /** Stops the exec stream (the session pod lives on for a reconnect). */
        const detach = (code?: number, reason?: string): void => {
          wsClosed = true;
          session?.close();
          if (code !== undefined) socket.close(code, reason);
        };
        // Replace an earlier console of this session before starting a new exec.
        attached.get(id)?.detach(4000, 'replaced');
        const entry = { detach };
        attached.set(id, entry);

        const maybeResume = (): void => {
          if (paused && !overflowed && socket.bufferedAmount < highWater) {
            paused = false;
            session?.resume();
          }
        };
        const send = (frame: object): void => {
          if (overflowed || socket.readyState !== socket.OPEN) return;
          sessions.touch(id);
          socket.send(JSON.stringify(frame), maybeResume);
          if (socket.bufferedAmount > hardCap) {
            overflowed = true;
            socket.send(JSON.stringify({ type: 'error', message: 'output too fast' }));
            detach(1013, 'output too fast');
          } else if (!paused && socket.bufferedAmount > highWater) {
            paused = true;
            session?.pause();
          }
        };
        const apply = (s: PodExecSession, f: ClientFrame): void => {
          if (f.type === 'in') s.write(f.data);
          else s.resize(f.cols, f.rows);
        };

        // Listeners first, synchronously: frames may arrive before exec.start resolves.
        socket.on('message', (data, isBinary) => {
          sessions.touch(id);
          if (isBinary) return;
          let json: unknown;
          try {
            json = JSON.parse(String(data));
          } catch {
            return;
          }
          const f = clientFrame.safeParse(json);
          if (!f.success) return;
          if (session) apply(session, f.data);
          else if (queue.length < MAX_QUEUED_FRAMES) queue.push(f.data);
        });
        socket.on('close', () => {
          // Only the exec stream stops: the session pod lives on for a reconnect.
          detach();
          if (attached.get(id) === entry) attached.delete(id);
        });

        exec
          .start(pod, DEFAULT_TTY_SIZE, {
            onData: (data) => send({ type: 'out', data }),
            onExit: () => {
              send({ type: 'exit' });
              socket.close(1000, 'exit');
            },
            onError: (message) => {
              send({ type: 'error', message });
              socket.close(1011, 'error');
            },
          })
          .then(
            (s) => {
              if (wsClosed) {
                s.close();
                return;
              }
              session = s;
              if (paused) s.pause();
              for (const f of queue.splice(0)) apply(s, f);
            },
            (err: unknown) => {
              req.log.error({ err: errSummary(err), session: id }, 'fix session attach failed');
              send({ type: 'error', message: 'could not attach to the session' });
              socket.close(1011, 'error');
            },
          );
      },
    );
  });
}

/** `?limit=`: a non-numeric value means the default; the clamp to the route's maximum is done by the query. */
function parseLimit(v: string | string[] | undefined, dflt: number): number {
  const n = typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : dflt;
}
