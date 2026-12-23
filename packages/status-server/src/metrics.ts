import type { Db } from './db.js';
import type { ServerInfo } from './info.js';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const RUN_STATUSES = ['running', 'finished', 'aborted', 'error'];
const APPROVAL_STATUSES = ['open', 'merged', 'rejected', 'closed'];
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const LADDER_STEPS = ['0', '1', '2', '3'];

/** Escapes a label value for the text exposition format: backslash, double quote, newline. */
export function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** HELP text escapes only backslash and newline. */
function escapeHelp(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

interface Sample {
  labels?: Record<string, string>;
  value: number;
}

function family(name: string, type: 'counter' | 'gauge', help: string, samples: Sample[]): string {
  const lines = [`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`];
  for (const s of samples) {
    const labels = s.labels ? `{${Object.entries(s.labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}` : '';
    lines.push(`${name}${labels} ${Number.isFinite(s.value) ? s.value : 0}`);
  }
  return lines.join('\n');
}

/** One sample per known value (0 when absent), then any other value found in the database. */
function byLabel(label: string, known: string[], found: Map<string, number>): Sample[] {
  const keys = [...known, ...[...found.keys()].filter((k) => !known.includes(k)).sort()];
  return keys.map((k) => ({ labels: { [label]: k }, value: found.get(k) ?? 0 }));
}

function counts(db: Db, sql: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of db.prepare(sql).all() as { k: string | number; n: number }[]) out.set(String(r.k), r.n);
  return out;
}

function epochSeconds(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/** Sum of a numeric field of the run totals; corrupt JSON and non-numeric values count as 0. */
function sumTotals(db: Db, field: 'merged' | 'errors'): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN json_valid(totals) AND json_type(totals, '$.${field}') IN ('integer', 'real') THEN json_extract(totals, '$.${field}') ELSE 0 END), 0) AS n FROM runs WHERE totals IS NOT NULL`,
    )
    .get() as { n: number };
  return row.n;
}

/**
 * Prometheus text exposition (v0.0.4) of the status database. Read-only. Counters come from the
 * permanent tables (`runs`, `approvals`, `findings`, `conflicts`), never from `events`, which is
 * pruned. Labels are fixed enums or build facts, never PR titles or repo names.
 */
export function renderMetrics(db: Db, info: ServerInfo): string {
  const lastRun = db.prepare('SELECT status, startedAt FROM runs ORDER BY startedAt DESC, id DESC LIMIT 1').get() as { status: string; startedAt: string } | undefined;
  const lastFinish = db.prepare('SELECT finishedAt FROM runs WHERE finishedAt IS NOT NULL ORDER BY finishedAt DESC LIMIT 1').get() as { finishedAt: string } | undefined;
  const start = epochSeconds(lastRun?.startedAt);
  const finish = epochSeconds(lastFinish?.finishedAt);

  const parts = [
    family('ghm_runs_total', 'counter', 'Agent runs recorded, by status. status="running" is the current number of unfinished runs and can go down; use finished/aborted with rate().', byLabel('status', RUN_STATUSES, counts(db, 'SELECT status AS k, count(*) AS n FROM runs GROUP BY status'))),
    family('ghm_run_last_start_timestamp_seconds', 'gauge', 'Start time of the latest run, Unix seconds.', start === undefined ? [] : [{ value: start }]),
    family('ghm_run_last_finish_timestamp_seconds', 'gauge', 'Finish time of the latest finished run, Unix seconds.', finish === undefined ? [] : [{ value: finish }]),
    family(
      'ghm_run_last_status',
      'gauge',
      'Status of the latest run: 1 on its status, 0 on the others.',
      lastRun ? byLabel('status', RUN_STATUSES, new Map([[lastRun.status, 1]])) : [],
    ),
    family('ghm_run_merges_total', 'counter', 'Pull requests merged by agent runs (sum of run totals). Merges done through Approve are not included; see ghm_approvals{status="merged"}.', [{ value: sumTotals(db, 'merged') }]),
    family('ghm_run_errors_total', 'counter', 'Errors reported by agent runs (sum of run totals).', [{ value: sumTotals(db, 'errors') }]),
    family('ghm_approvals', 'gauge', 'Approvals by status.', byLabel('status', APPROVAL_STATUSES, counts(db, 'SELECT status AS k, count(*) AS n FROM approvals GROUP BY status'))),
    family('ghm_findings_open', 'gauge', 'Open findings by severity.', byLabel('severity', SEVERITIES, counts(db, "SELECT severity AS k, count(*) AS n FROM findings WHERE status = 'open' GROUP BY severity"))),
    family('ghm_stuck_prs', 'gauge', 'Stuck Dependabot PRs by escalation ladder step (0 none, 1 rebase, 2 recreate, 3 manual).', byLabel('step', LADDER_STEPS, counts(db, 'SELECT step AS k, count(*) AS n FROM conflicts GROUP BY step'))),
    family('ghm_build_info', 'gauge', 'Build information of the status server; the value is always 1.', [{ labels: { version: info.version, commit: info.commit }, value: 1 }]),
  ];
  return `${parts.join('\n')}\n`;
}
