import fastifyStatic from '@fastify/static';
import type { GitHub } from '@ghm/github';
import Fastify, { type FastifyInstance } from 'fastify';
import { resolve } from 'node:path';
import type { Db } from './db.js';
import type { ServerInfo } from './info.js';
import { registerRoutes, type TerminalContext } from './routes.js';
import type { RunNowContext } from './run-now.js';
import type { SseHub } from './sse.js';
import { createSseHub } from './sse.js';

export interface BuildServerOptions {
  db: Db;
  /** Bearer token the agent uses for POST /events and the meta GETs. */
  eventToken: string;
  /** GitHub client (used by the approval routes). */
  gh: GitHub;
  /** Directory served at `/` (widget build). No static route when unset. */
  staticDir?: string;
  /** SSE fan-out hub (default: a new one). */
  hub?: SseHub;
  /** SSE ping interval (default 15s). */
  pingIntervalMs?: number;
  /** Clock for the preview snapshot cache (default Date.now). */
  previewNow?: () => number;
  /** Version, owner and agent config path for GET /info (default: "dev", no config). */
  info?: ServerInfo;
  /** Enables JSON logging to this stream (default: logging off). */
  logStream?: NodeJS.WritableStream;
  /** Manual-fix terminal (sessions, pod exec, token). Absent: its routes answer 503. */
  terminal?: TerminalContext;
  /** Run now (Batch API seam and CronJob). Absent: POST /run-now answers 503. */
  runNow?: RunNowContext;
}

/** Never log credentials, whatever object they come in. */
const REDACT_PATHS = [
  'req.headers.authorization',
  'request.headers.authorization',
  'headers.authorization',
  'authorization',
  'req.headers["x-terminal-token"]',
  'request.headers["x-terminal-token"]',
  'headers["x-terminal-token"]',
];

/** Request log line without the query string (the terminal WebSocket carries its ticket there). */
function serializeReq(req: { method: string; url: string; hostname?: string; ip?: string }): Record<string, unknown> {
  return { method: req.method, url: req.url.split('?', 1)[0], hostname: req.hostname, remoteAddress: req.ip };
}

export function buildServer(opts: BuildServerOptions): FastifyInstance {
  const app = Fastify({
    // SSE sockets are long-lived: close() must not wait for them to go idle.
    forceCloseConnections: true,
    logger: opts.logStream
      ? { level: 'info', stream: opts.logStream, redact: { paths: REDACT_PATHS, censor: '[redacted]' }, serializers: { req: serializeReq } }
      : false,
  });
  registerRoutes(app, {
    db: opts.db,
    hub: opts.hub ?? createSseHub(),
    eventToken: opts.eventToken,
    gh: opts.gh,
    info: opts.info ?? { version: 'dev', commit: 'unknown', owner: '', startedAt: new Date().toISOString() },
    ...(opts.pingIntervalMs !== undefined ? { pingIntervalMs: opts.pingIntervalMs } : {}),
    ...(opts.previewNow ? { previewNow: opts.previewNow } : {}),
    ...(opts.terminal ? { terminal: opts.terminal } : {}),
    ...(opts.runNow ? { runNow: opts.runNow } : {}),
  });
  if (opts.staticDir !== undefined) {
    void app.register(fastifyStatic, { root: resolve(opts.staticDir), index: 'index.html' });
  }
  return app;
}
