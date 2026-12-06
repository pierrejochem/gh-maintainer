import type { Approval, ConflictRow, ConflictState, Finding, RepoRow, RunRow, StateSnapshot, StoredEvent } from '@ghm/core';
import Database from 'better-sqlite3';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  repo TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS events_type ON events (type);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  startedAt TEXT NOT NULL,
  finishedAt TEXT,
  totals TEXT
);

CREATE TABLE IF NOT EXISTS repos (
  name TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  lastRunId TEXT NOT NULL,
  message TEXT
);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  source TEXT NOT NULL,
  rule TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT,
  url TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  firstSeenAt TEXT NOT NULL,
  resolvedAt TEXT
);
CREATE INDEX IF NOT EXISTS findings_repo_status ON findings (repo, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fix_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fix_attempts_repo_pr ON fix_attempts (repo, pr);

CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr INTEGER NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL,
  files TEXT,
  filesTruncated INTEGER NOT NULL DEFAULT 0,
  filesError TEXT,
  step INTEGER NOT NULL,
  stuckSince TEXT NOT NULL,
  stepAt TEXT,
  nextStep TEXT,
  nextStepAt TEXT,
  headSha TEXT NOT NULL,
  baseSha TEXT NOT NULL,
  headRef TEXT,
  baseRef TEXT,
  runId TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_meta (
  repo TEXT PRIMARY KEY,
  lastLocalScanAt TEXT NOT NULL
);
`;

/**
 * Columns added to `conflicts` after the first release. `CREATE TABLE IF NOT
 * EXISTS` leaves an existing table alone, so older databases get them here.
 * The retired `blocked` and `fixOutcome` columns stay in old databases, unused.
 */
const ADDED_CONFLICT_COLUMNS = ['headRef', 'baseRef'];

function migrate(db: Db): void {
  const have = new Set((db.pragma('table_info(conflicts)') as { name: string }[]).map((c) => c.name));
  for (const col of ADDED_CONFLICT_COLUMNS) if (!have.has(col)) db.exec(`ALTER TABLE conflicts ADD COLUMN ${col} TEXT`);
}

/** Opens (or creates) the status database. Use ':memory:' for tests. */
export function openDb(path: string): Db {
  const db = new Database(path);
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

interface RunDbRow {
  id: string;
  status: RunRow['status'];
  startedAt: string;
  finishedAt: string | null;
  totals: string | null;
}

interface RepoDbRow {
  name: string;
  status: RepoRow['status'];
  lastRunId: string;
  message: string | null;
}

interface FindingDbRow {
  id: string;
  repo: string;
  source: Finding['source'];
  rule: string;
  severity: Finding['severity'];
  title: string;
  location: string | null;
  url: string | null;
}

function toRun(r: RunDbRow): RunRow {
  const run: RunRow = { id: r.id, status: r.status, startedAt: r.startedAt };
  if (r.finishedAt !== null) run.finishedAt = r.finishedAt;
  if (r.totals !== null) run.totals = JSON.parse(r.totals) as Record<string, number>;
  return run;
}

function toRepo(r: RepoDbRow): RepoRow {
  const repo: RepoRow = { name: r.name, status: r.status, lastRunId: r.lastRunId };
  if (r.message !== null) repo.message = r.message;
  return repo;
}

function toFinding(r: FindingDbRow): Finding {
  const f: Finding = { id: r.id, repo: r.repo, source: r.source, rule: r.rule, severity: r.severity, title: r.title };
  if (r.location !== null) f.location = r.location;
  if (r.url !== null) f.url = r.url;
  return f;
}

/** Open findings of one repo (or of all repos), in insertion order. */
export function openFindings(db: Db, repo?: string): Finding[] {
  const cols = 'id, repo, source, rule, severity, title, location, url';
  const rows =
    repo === undefined
      ? db.prepare(`SELECT ${cols} FROM findings WHERE status = 'open' ORDER BY rowid`).all()
      : db.prepare(`SELECT ${cols} FROM findings WHERE status = 'open' AND repo = ? ORDER BY rowid`).all(repo);
  return (rows as FindingDbRow[]).map(toFinding);
}

/**
 * Highest event id ever assigned. Read from sqlite_sequence so that it never
 * goes backwards after pruning (SSE clients resume from it).
 */
export function lastEventId(db: Db): number {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined;
  return row?.seq ?? 0;
}

/** Open approvals, oldest first. */
export function openApprovals(db: Db): Approval[] {
  return db
    .prepare("SELECT id, repo, pr, title, url, reason, status FROM approvals WHERE status = 'open' ORDER BY rowid")
    .all() as Approval[];
}

export function getState(db: Db): StateSnapshot {
  const run = db.prepare('SELECT * FROM runs ORDER BY startedAt DESC, rowid DESC LIMIT 1').get() as RunDbRow | undefined;
  const repos = (db.prepare('SELECT * FROM repos ORDER BY name').all() as RepoDbRow[]).map(toRepo);
  const approvals = openApprovals(db);
  const lastStart = db.prepare("SELECT data FROM events WHERE type = 'run.started' ORDER BY id DESC LIMIT 1").get() as { data: string } | undefined;
  const dryRun = lastStart !== undefined && (JSON.parse(lastStart.data) as Record<string, unknown>).dryRun === true;
  const recent = db.prepare(`SELECT id, runId, ts, type, repo, data FROM events ORDER BY id DESC LIMIT ${RECENT_EVENTS}`).all() as EventDbRow[];
  return {
    run: run ? toRun(run) : null,
    repos,
    approvals,
    findings: openFindings(db),
    conflicts: openConflicts(db),
    lastEventId: lastEventId(db),
    dryRun,
    recentEvents: recent.map(toEvent),
  };
}

/** Number of events in the snapshot's recentEvents (the widget's feed size). */
export const RECENT_EVENTS = 100;

/** One approval by id (`repo#pr`), whatever its status. */
export function getApproval(db: Db, id: string): Approval | undefined {
  return db.prepare('SELECT id, repo, pr, title, url, reason, status FROM approvals WHERE id = ?').get(id) as Approval | undefined;
}

/** Deletes events older than `days` days before `now`. Returns the number deleted. */
export function pruneEvents(db: Db, now: Date, days = 30): number {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  return db.prepare('DELETE FROM events WHERE ts < ?').run(cutoff).changes;
}

interface ConflictDbRow {
  id: string;
  repo: string;
  pr: number;
  title: string;
  url: string;
  state: ConflictRow['state'];
  files: string | null;
  filesTruncated: number;
  filesError: string | null;
  step: ConflictRow['step'];
  stuckSince: string;
  stepAt: string | null;
  nextStep: ConflictRow['nextStep'];
  nextStepAt: string | null;
  headSha: string;
  baseSha: string;
  headRef: string | null;
  baseRef: string | null;
  runId: string;
  updatedAt: string;
}

function toConflict(r: ConflictDbRow): ConflictRow {
  return {
    id: r.id,
    repo: r.repo,
    pr: r.pr,
    title: r.title,
    url: r.url,
    state: r.state,
    step: r.step,
    stuckSince: r.stuckSince,
    stepAt: r.stepAt,
    nextStep: r.nextStep,
    nextStepAt: r.nextStepAt,
    headSha: r.headSha,
    baseSha: r.baseSha,
    headRef: r.headRef ?? '',
    baseRef: r.baseRef ?? '',
    runId: r.runId,
    updatedAt: r.updatedAt,
    files: r.files === null ? null : (JSON.parse(r.files) as string[]),
    ...(r.filesTruncated ? { filesTruncated: true } : {}),
    ...(r.filesError !== null ? { filesError: r.filesError } : {}),
  };
}

/** Stuck Dependabot PRs, oldest first. */
export function openConflicts(db: Db): ConflictRow[] {
  return (db.prepare('SELECT * FROM conflicts ORDER BY stuckSince, id').all() as ConflictDbRow[]).map(toConflict);
}

/** Ladder state of every stuck PR of a repo for the agent, keyed by PR number. */
export function repoConflicts(db: Db, repo: string): Record<number, ConflictState> {
  const out: Record<number, ConflictState> = {};
  for (const r of db.prepare('SELECT * FROM conflicts WHERE repo = ?').all(repo) as ConflictDbRow[]) {
    const c = toConflict(r);
    out[c.pr] = {
      stuckSince: c.stuckSince,
      step: c.step,
      stepAt: c.stepAt,
      headSha: c.headSha,
      baseSha: c.baseSha,
      files: c.files,
      ...(c.filesTruncated ? { filesTruncated: true } : {}),
    };
  }
  return out;
}

/** Timestamp of the latest fix attempt (pushed or failed) for a PR, or null. */
export function lastFixAttempt(db: Db, repo: string, pr: number): string | null {
  const row = db.prepare('SELECT MAX(at) AS at FROM fix_attempts WHERE repo = ? AND pr = ?').get(repo, pr) as { at: string | null };
  return row.at;
}

/** Timestamp of the latest local scanner run (trivy/gitleaks/osv) for a repo, or null. */
export function lastLocalScan(db: Db, repo: string): string | null {
  const row = db.prepare('SELECT lastLocalScanAt FROM scan_meta WHERE repo = ?').get(repo) as { lastLocalScanAt: string } | undefined;
  return row?.lastLocalScanAt ?? null;
}

interface EventDbRow {
  id: number;
  runId: string | null;
  ts: string;
  type: StoredEvent['type'];
  repo: string | null;
  data: string;
}

/** Stored events with id > afterId, ascending, at most `limit`. */
export function getEventsAfter(db: Db, afterId: number, limit: number): StoredEvent[] {
  const rows = db.prepare('SELECT id, runId, ts, type, repo, data FROM events WHERE id > ? ORDER BY id LIMIT ?').all(afterId, limit) as EventDbRow[];
  return rows.map(toEvent);
}

function toEvent(r: EventDbRow): StoredEvent {
  const e: StoredEvent = { id: r.id, runId: r.runId ?? '', ts: r.ts, type: r.type, data: JSON.parse(r.data) as Record<string, unknown> };
  if (r.repo !== null) e.repo = r.repo;
  return e;
}
