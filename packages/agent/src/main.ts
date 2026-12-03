import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, type Config } from '@ghm/core';
import { createGitHub } from '@ghm/github';
import { createClone } from './clone.js';
import { createConflictFiles } from './conflicts.js';
import { createEmitter, createServerMeta } from './emitter.js';
import { runFix } from './fixer/fixer.js';
import { runAll, scrubSecrets } from './run.js';
import { runScanners } from './scanners/run.js';

/** Reads one secret file (k8s secret volume); throws when missing or empty. */
async function readSecret(dir: string, name: string): Promise<string> {
  const v = (await readFile(join(dir, name), 'utf8')).trim();
  if (!v) throw new Error(`secret ${name} is empty`);
  return v;
}

const statusOf = (e: unknown) =>
  typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : undefined;

/**
 * CronJob entrypoint. Exit code 1 only for config, secret or GitHub auth (401)
 * failures; repo errors and other failures still exit 0.
 */
async function main(): Promise<number> {
  const env = process.env;
  const configPath = env.GHM_CONFIG ?? '/config/config.yaml';
  const secretsDir = env.GHM_SECRETS_DIR ?? '/secrets';
  const workDir = env.GHM_WORK_DIR ?? '/work';
  const statusUrl = env.STATUS_URL;
  if (!statusUrl) {
    console.error('gh-maintainer: STATUS_URL is not set');
    return 1;
  }

  let cfg: Config;
  let ghToken: string;
  let eventToken: string;
  let claudeOAuthToken: string;
  try {
    cfg = loadConfig(await readFile(configPath, 'utf8'));
    ghToken = await readSecret(secretsDir, 'GITHUB_TOKEN');
    eventToken = await readSecret(secretsDir, 'EVENT_TOKEN');
    // No secret enters process.env; the fixer injects the OAuth token into claude's env only.
    claudeOAuthToken = await readSecret(secretsDir, 'CLAUDE_CODE_OAUTH_TOKEN');
  } catch (e) {
    console.error(`gh-maintainer: startup failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const runId = new Date().toISOString();
  const emit = createEmitter(statusUrl, eventToken, runId);
  let code = 0;
  try {
    const res = await runAll({
      gh: createGitHub(ghToken, cfg.owner),
      cfg,
      emit,
      meta: createServerMeta(statusUrl, eventToken),
      fix: runFix,
      scan: runScanners,
      clone: createClone(cfg.owner, ghToken, workDir),
      conflictFiles: createConflictFiles(cfg.owner, ghToken, workDir),
      now: () => new Date(),
      token: ghToken,
      claudeOAuthToken,
      extraSecrets: [eventToken],
      fixWorkDir: join(workDir, 'fix'),
    });
    console.log(`gh-maintainer: run ${runId} finished ${JSON.stringify(res)}`);
  } catch (e) {
    const msg = scrubSecrets(e instanceof Error ? e.message : String(e), [ghToken, claudeOAuthToken, eventToken]);
    console.error(`gh-maintainer: run failed: ${msg}`);
    if (statusOf(e) === 401) code = 1;
  }
  await emit.flush();
  return code;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error('gh-maintainer: unexpected failure', e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
