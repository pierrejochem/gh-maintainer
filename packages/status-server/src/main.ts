import { isGitHubLogin } from '@ghm/core';
import { createGitHub } from '@ghm/github';
import { reconcileApprovals } from './approve.js';
import { openDb, pruneEvents } from './db.js';
import { buildServer } from './server.js';
import { createSseHub } from './sse.js';

const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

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
const app = buildServer({ db, eventToken, gh, hub, info, staticDir, logStream: process.stdout });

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

const shutdown = (signal: string): void => {
  app.log.info({ signal }, 'shutting down');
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
