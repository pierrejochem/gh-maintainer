#!/usr/bin/env node
// Regenerates the docs screenshots from fictional demo data.
//
//   corepack pnpm -F @ghm/status-server -F @ghm/widget-web build   (once)
//   corepack pnpm -F @ghm/docs-site screenshots
//
// Starts a throwaway status-server (temp SQLite DB, widget build as static
// dir), posts demo events for the made-up org "acme", and captures the widget
// with Chromium. Nothing here talks to a real cluster or a real repository.
// If Chromium is missing: `corepack pnpm -F @ghm/docs-site exec playwright-core install chromium`.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const out = resolve(here, '../src/assets/screenshots');
// The README embeds the same images from the media kit.
const mediaOut = resolve(root, 'media/screenshots');
const PORT = 18_080;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'demo-event-token';
const ORG = 'acme';

const tmp = mkdtempSync(join(tmpdir(), 'ghm-shots-'));
// Demo agent config for the widget's "Agent config" tab (GET /info).
writeFileSync(
  join(tmp, 'config.yaml'),
  [
    `owner: ${'acme'}`,
    'dryRun: false',
    'repos: { include: [], exclude: [legacy-site, sandbox] }',
    'dependabot: { autoMergeTypes: [patch, minor] }',
    'branches: { staleDays: 60, keep: [main, develop, "release/*", "hotfix/*"] }',
    'fixer: { timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true, repos: [billing-api, web-shop] }',
    'security: { localScanIntervalHours: 24 }',
    '',
  ].join('\n'),
);
const server = spawn(process.execPath, [join(root, 'packages/status-server/dist/main.js')], {
  env: {
    ...process.env,
    EVENT_TOKEN: TOKEN,
    // Never used for anything that matters: the demo approvals point at a fictional org.
    GITHUB_TOKEN: 'demo-not-a-token',
    OWNER: ORG,
    DB_PATH: join(tmp, 'state.db'),
    STATIC_DIR: join(root, 'packages/widget-web/dist'),
    PORT: String(PORT),
    AGENT_CONFIG_PATH: join(tmp, 'config.yaml'),
    GHM_VERSION: '1.0.0',
    GHM_COMMIT: '5c71786a9e0f4c2b8d3e1f6a7b9c0d2e4f6a8b1c',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('status-server did not start');
}

async function post(events) {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(events),
  });
  if (res.status !== 202) throw new Error(`POST /events: ${res.status} ${await res.text()}`);
}

// ---- demo data -------------------------------------------------------------

let clock = Date.parse('2026-11-29T08:00:00.000Z');
const ts = (stepSeconds = 4) => new Date((clock += stepSeconds * 1000)).toISOString();
const pr = (repo, n) => `https://github.com/${ORG}/${repo}/pull/${n}`;
let fid = 0;
const finding = (repo, source, rule, severity, title, location) => ({
  id: `demo${String(++fid).padStart(36, '0')}`,
  repo,
  source,
  rule,
  severity,
  title,
  ...(location ? { location } : {}),
});

function completedRun(runId) {
  const ev = (type, repo, data = {}) => ({ runId, ts: ts(), type, ...(repo ? { repo } : {}), data });
  const repoDone = (repo, status, totals = {}) =>
    ev('repo.done', repo, { status, merged: 0, approvals: 0, fixes: 0, branchesDeleted: 0, ...totals });
  return [
    ev('run.started', undefined, { dryRun: false }),

    ev('repo.started', 'billing-api'),
    ev('pr.merged', 'billing-api', { pr: 412, title: 'chore(deps): bump fastify from 5.6.1 to 5.6.2' }),
    ev('pr.merged', 'billing-api', { pr: 413, title: 'chore(deps-dev): bump vitest from 5.1.1 to 5.1.2' }),
    ev('branch.deleted', 'billing-api', { name: 'feature/invoice-pdf', sha: '4be1c0d', reason: 'stale' }),
    ev('repo.findings', 'billing-api', {
      sources: ['dependabot-alert', 'secret-scanning', 'hygiene', 'workflow', 'gitleaks', 'osv', 'trivy'],
      findings: [
        finding('billing-api', 'dependabot-alert', 'GHSA-demo-0001', 'high', 'jsonwebtoken: signature bypass with weak keys', 'package-lock.json'),
        finding('billing-api', 'workflow', 'unpinned-action', 'medium', 'Action not pinned to a commit SHA', '.github/workflows/deploy.yml'),
      ],
    }),
    repoDone('billing-api', 'ok', { merged: 2, branchesDeleted: 1 }),

    ev('repo.started', 'web-shop'),
    ev('approval.requested', 'web-shop', { pr: 88, title: 'chore(deps): bump react-router from 6.30.1 to 7.9.4', url: pr('web-shop', 88), reason: 'major' }),
    ev('pr.fix_pushed', 'web-shop', { pr: 91, sha: '9c2f7aa' }),
    ev('approval.requested', 'web-shop', { pr: 91, title: 'chore(deps-dev): bump eslint from 9.39.1 to 10.2.0', url: pr('web-shop', 91), reason: 'ai-fix' }),
    ev('pr.merged', 'web-shop', { pr: 90, title: 'chore(deps): bump @tanstack/react-query from 5.90.1 to 5.90.5' }),
    repoDone('web-shop', 'pending', { merged: 1, approvals: 2, fixes: 1 }),

    ev('repo.started', 'infra-terraform'),
    ev('pr.pending', 'infra-terraform', { pr: 57, title: 'chore(deps): bump hashicorp/aws from 6.12.0 to 6.14.0', reason: 'checks' }),
    ev('repo.findings', 'infra-terraform', {
      sources: ['hygiene', 'trivy', 'gitleaks'],
      findings: [
        finding('infra-terraform', 'trivy', 'AVD-AWS-0086', 'critical', 'S3 bucket allows public ACLs', 'modules/assets/main.tf'),
        finding('infra-terraform', 'hygiene', 'no-branch-protection', 'medium', 'Default branch is not protected', 'no-branch-protection'),
      ],
    }),
    repoDone('infra-terraform', 'failing'),

    ev('repo.started', 'mobile-app'),
    ev('pr.merged', 'mobile-app', { pr: 230, title: 'build(deps): bump kotlin from 2.2.20 to 2.2.21' }),
    ev('branch.deleted', 'mobile-app', { name: 'spike/compose-nav', sha: 'e01a9b2', reason: 'stale' }),
    ev('branch.deleted', 'mobile-app', { name: 'release/2.3', sha: '77ad310', reason: 'merged' }),
    repoDone('mobile-app', 'ok', { merged: 1, branchesDeleted: 2 }),

    ev('repo.started', 'data-pipeline'),
    ev('approval.requested', 'data-pipeline', { pr: 19, title: 'build(deps): bump apache-airflow from 2.11.0 to 3.1.2', url: pr('data-pipeline', 19), reason: 'major' }),
    ev('repo.findings', 'data-pipeline', {
      sources: ['secret-scanning', 'gitleaks'],
      findings: [finding('data-pipeline', 'gitleaks', 'generic-api-key', 'high', 'Generic API key in source', 'dags/export.py:14')],
    }),
    repoDone('data-pipeline', 'pending', { approvals: 1 }),

    ev('repo.started', 'docs'),
    repoDone('docs', 'ok'),

    ev('run.finished', undefined, { merged: 4, approvals: 3, fixes: 1, branchesDeleted: 3, errors: 0, rateLimited: false }),
  ];
}

function runningRun(runId) {
  clock += 2 * 60 * 60 * 1000;
  const ev = (type, repo, data = {}) => ({ runId, ts: ts(), type, ...(repo ? { repo } : {}), data });
  return [
    ev('run.started', undefined, { dryRun: false }),
    ev('repo.started', 'billing-api'),
    ev('pr.merged', 'billing-api', { pr: 415, title: 'chore(deps): bump pino from 10.1.0 to 10.1.1' }),
    ev('repo.done', 'billing-api', { status: 'ok', merged: 1, approvals: 0, fixes: 0, branchesDeleted: 0 }),
    ev('repo.started', 'web-shop'),
    ev('pr.rebase_requested', 'web-shop', { pr: 92 }),
  ];
}

// ---- capture ---------------------------------------------------------------

async function shoot(browser, name, { width, height, scheme, fullPage = false, hash = '' }) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme, deviceScaleFactor: 2 });
  await page.goto(`${BASE}/${hash}`, { waitUntil: 'networkidle' });
  await sleep(800);
  await page.screenshot({ path: join(out, `${name}.png`), fullPage });
  copyFileSync(join(out, `${name}.png`), join(mediaOut, `${name}.png`));
  await page.close();
  console.log(`  ${name}.png`);
}

try {
  await waitForServer();
  await post(completedRun('2026-11-29T08:00:00.000Z'));
  await sleep(500);

  const browser = await chromium.launch();
  console.log(`writing to ${out}`);
  await shoot(browser, 'widget-dark', { width: 1100, height: 860, scheme: 'dark' });
  await shoot(browser, 'widget-light', { width: 1100, height: 860, scheme: 'light' });
  await shoot(browser, 'desktop-window', { width: 420, height: 640, scheme: 'dark' });
  await shoot(browser, 'widget-config', { width: 1100, height: 860, scheme: 'dark', hash: '#/config' });

  await post(runningRun('2026-11-29T10:00:00.000Z'));
  await sleep(500);
  await shoot(browser, 'widget-running', { width: 1100, height: 860, scheme: 'dark' });
  await browser.close();
} finally {
  server.kill();
  rmSync(tmp, { recursive: true, force: true });
}
