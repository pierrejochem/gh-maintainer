import { isGitHubLogin } from '@ghm/core';
import { createAppTokenMinter, createGitHub } from '@ghm/github';
import { readFileSync } from 'node:fs';
import { reconcileApprovals } from './approve.js';
import { openDb, pruneEvents } from './db.js';
import { createFixSessions, type FixSessions } from './fix-sessions.js';
import { createKubePods } from './kube-pods.js';
import type { TerminalContext } from './routes.js';
import { lazyBatchApi, parseRunNowEnv, type RunNowConfig } from './run-now.js';
import { buildServer } from './server.js';
import { createSseHub } from './sse.js';
import { createPodExec, terminalEnv } from './tty.js';

const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REAP_INTERVAL_MS = 60 * 1000;
const ADOPT_TIMEOUT_MS = 15 * 1000;

const eventToken = process.env.EVENT_TOKEN;
const githubToken = process.env.GITHUB_TOKEN;
if (!eventToken || !githubToken) {
  console.error('status-server: EVENT_TOKEN and GITHUB_TOKEN must be set');
  process.exit(1);
}

const dbPath = process.env.DB_PATH || '/data/state.db';
const staticDir = process.env.STATIC_DIR || '/app/public';
const owner = process.env.OWNER;
if (!isGitHubLogin(owner)) {
  console.error(`status-server: OWNER must be your GitHub user or organization name (got ${JSON.stringify(owner ?? '')})`);
  process.exit(1);
}
const port = Number(process.env.PORT || 8080);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`status-server: invalid PORT ${process.env.PORT}`);
  process.exit(1);
}

// Manual-fix terminal: optional, so a deployment without its secrets keeps starting.
const termEnv = terminalEnv(process.env);
if (termEnv.kind === 'invalid') {
  console.error(`status-server: the fix terminal needs ${termEnv.missing.join(', ')} (set all four or none)`);
  process.exit(1);
}
let terminal: TerminalContext | undefined;
if (termEnv.kind === 'enabled') {
  let privateKeyPem: string;
  try {
    privateKeyPem = readFileSync(termEnv.privateKeyFile, 'utf8');
  } catch {
    console.error(`status-server: cannot read GITHUB_APP_PRIVATE_KEY_FILE ${termEnv.privateKeyFile}`);
    process.exit(1);
  }
  const minter = createAppTokenMinter({ appId: termEnv.appId, privateKeyPem });
  const sessions: FixSessions = createFixSessions({
    kube: createKubePods({ namespace: termEnv.namespace }),
    mint: minter.mint,
    revoke: minter.revoke,
    log: (msg, fields) => app.log.info(fields, msg),
    now: () => new Date(),
    image: termEnv.image,
    owner,
  });
  terminal = { token: termEnv.token, sessions, exec: createPodExec({ namespace: termEnv.namespace }) };
}

// Run now: optional, both env vars or neither.
let runNowCfg: RunNowConfig | null;
try {
  runNowCfg = parseRunNowEnv(process.env);
} catch (err) {
  console.error(`status-server: ${(err as Error).message}`);
  process.exit(1);
}

const db = openDb(dbPath);
const gh = createGitHub(githubToken, owner);
const hub = createSseHub();
const info = {
  version: process.env.GHM_VERSION || 'dev',
  commit: process.env.GHM_COMMIT || 'unknown',
  owner,
  configPath: process.env.AGENT_CONFIG_PATH || '/config/config.yaml',
  startedAt: new Date().toISOString(),
};
const app = buildServer({
  db,
  eventToken,
  gh,
  hub,
  info,
  staticDir,
  logStream: process.stdout,
  ...(terminal ? { terminal } : {}),
  ...(runNowCfg ? { runNow: { batch: lazyBatchApi(), cfg: runNowCfg } } : {}),
});
if (runNowCfg) app.log.info({ cronJob: runNowCfg.cronJob, namespace: runNowCfg.namespace }, 'run now enabled');
else app.log.info('run now disabled (RUN_NOW_CRONJOB, RUN_NOW_NAMESPACE unset)');

const prune = (): void => {
  try {
    const n = pruneEvents(db, new Date());
    app.log.info({ deleted: n }, 'pruned old events');
  } catch (err) {
    app.log.error({ err }, 'event prune failed');
  }
};
prune();
setInterval(prune, PRUNE_INTERVAL_MS).unref();

/** Name and message only: a client error's cause may carry request details. */
const errSummary = (err: unknown): { name: string; message: string } =>
  err instanceof Error ? { name: err.name, message: err.message } : { name: 'unknown', message: String(err) };

let reapTimer: NodeJS.Timeout | undefined;
if (terminal) {
  const { sessions } = terminal;
  // Session pods and secrets left by a previous process (sessions live in memory only).
  // Bounded: a slow API server must not hold up listen. adopt keeps running on timeout.
  const adopting = sessions.adopt().then(
    (n) => app.log.info({ deleted: n }, 'cleaned up stale fix sessions'),
    (err: unknown) => app.log.error({ err: errSummary(err) }, 'fix session cleanup failed'),
  );
  let adoptTimer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((r) => (adoptTimer = setTimeout(() => r('timeout'), ADOPT_TIMEOUT_MS)));
  if ((await Promise.race([adopting, timedOut])) === 'timeout') app.log.error('adopt timed out');
  clearTimeout(adoptTimer);
  reapTimer = setInterval(() => {
    sessions.reap().then(
      (n) => n > 0 && app.log.info({ closed: n }, 'reaped idle fix sessions'),
      (err: unknown) => app.log.error({ err: errSummary(err) }, 'fix session reap failed'),
    );
  }, REAP_INTERVAL_MS);
  reapTimer.unref();
} else {
  app.log.info('fix terminal disabled (TERMINAL_TOKEN, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_FILE, FIX_SHELL_IMAGE unset)');
}

const shutdown = (signal: string): void => {
  app.log.info({ signal }, 'shutting down');
  // Live session pods are left running: adopt() on the next start removes them.
  if (reapTimer) clearInterval(reapTimer);
  app
    .close()
    .then(() => db.close())
    .then(
      () => process.exit(0),
      () => process.exit(1),
    );
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

try {
  await app.listen({ host: '0.0.0.0', port });
  // Catch PRs merged/closed elsewhere while the server was down.
  reconcileApprovals(db, gh, hub.publish).then(
    (n) => app.log.info({ closed: n }, 'reconciled approvals'),
    (err: unknown) => app.log.error({ err }, 'approval reconcile failed'),
  );
} catch (err) {
  app.log.error({ err }, 'listen failed');
  process.exit(1);
}
