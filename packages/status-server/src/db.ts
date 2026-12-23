import type { Approval, ConflictRow, ConflictState, Finding, HousekeepingResponse, HousekeepingRow, RepoRow, RunDetailResponse, RunRepoOutcome, RunRow, RunsResponse, RunSummary, StateSnapshot, StoredEvent } from '@ghm/core';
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
CREATE INDEX IF NOT EXISTS events_run ON events (runId);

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

CREATE TABLE IF NOT EXISTS housekeeping (
  repo TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updatedAt TEXT NOT NULL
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
  // The AI fixer was replaced by the manual console: rename its stored values (idempotent).
  db.exec("UPDATE approvals SET reason = 'manual-fix' WHERE reason = 'ai-fix'");
  db.exec("UPDATE conflicts SET nextStep = 'manual' WHERE nextStep = 'fix'");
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

/** JSON.parse that returns undefined instead of throwing on a corrupt stored value. */
function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toRun(r: RunDbRow): RunRow {
  const run: RunRow = { id: r.id, status: r.status, startedAt: r.startedAt };
  if (r.finishedAt !== null) run.finishedAt = r.finishedAt;
  if (r.totals !== null) {
    const totals = tryParse(r.totals);
    if (totals !== undefined) run.totals = totals as Record<string, number | boolean>;
  }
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
  const d = lastStart ? tryParse(lastStart.data) : undefined;
  const dryRun = typeof d === 'object' && d !== null && (d as Record<string, unknown>).dryRun === true;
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

/** The stored file list: only the strings of a JSON array. Corrupt JSON or any other shape reads as null (unknown). */
function parseFiles(text: string | null): string[] | null {
  if (text === null) return null;
  const v = tryParse(text);
  return Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : null;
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
    files: parseFiles(r.files),
    ...(r.filesTruncated ? { filesTruncated: true } : {}),
    ...(r.filesError !== null ? { filesError: r.filesError } : {}),
  };
}

/** Stuck Dependabot PRs, oldest first. */
export function openConflicts(db: Db): ConflictRow[] {
  return (db.prepare('SELECT * FROM conflicts ORDER BY stuckSince, id').all() as ConflictDbRow[]).map(toConflict);
}

/** One stuck PR by id (`repo#pr`), or undefined. */
export function getConflict(db: Db, id: string): ConflictRow | undefined {
  const r = db.prepare('SELECT * FROM conflicts WHERE id = ?').get(id) as ConflictDbRow | undefined;
  return r ? toConflict(r) : undefined;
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

/** The stored payload when it is a JSON object; undefined for corrupt JSON, arrays and scalars. */
function parseObject(text: string): Record<string, unknown> | undefined {
  const d = tryParse(text);
  return typeof d === 'object' && d !== null && !Array.isArray(d) ? (d as Record<string, unknown>) : undefined;
}

/** A stored event from a row and its already parsed payload (undefined reads as an empty object). */
function eventOf(r: EventDbRow, data: Record<string, unknown> | undefined): StoredEvent {
  const e: StoredEvent = { id: r.id, runId: r.runId ?? '', ts: r.ts, type: r.type, data: data ?? {} };
  if (r.repo !== null) e.repo = r.repo;
  return e;
}

/** A corrupt or non-object payload reads as an empty object instead of throwing. */
function toEvent(r: EventDbRow): StoredEvent {
  return eventOf(r, parseObject(r.data));
}

/** Thrown by `listRuns` for a cursor it did not issue. */
export class InvalidCursorError extends Error {
  constructor() {
    super('invalid cursor');
  }
}

export const RUNS_DEFAULT_LIMIT = 20;
export const RUNS_MAX_LIMIT = 100;
export const RUN_EVENTS_DEFAULT_LIMIT = 200;
export const RUN_EVENTS_MAX_LIMIT = 500;

function encodeCursor(startedAt: string, id: string): string {
  return Buffer.from(JSON.stringify([startedAt, id])).toString('base64url');
}

/** Decodes `(startedAt, id)`. Accepts only what `encodeCursor` emits (canonical base64url of a 2-string array). */
function decodeCursor(cursor: string): { startedAt: string; id: string } {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && encodeCursor(v[0], v[1]) === cursor) {
      return { startedAt: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new InvalidCursorError();
}

/** `dryRun` / `trigger` per run id, from the runs' `run.started` events (absent once events are pruned). */
function startInfo(db: Db, ids: string[]): Map<string, Pick<RunSummary, 'dryRun' | 'trigger'>> {
  const out = new Map<string, Pick<RunSummary, 'dryRun' | 'trigger'>>();
  if (ids.length === 0) return out;
  const marks = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT runId, data FROM events WHERE type = 'run.started' AND runId IN (${marks}) ORDER BY id`).all(...ids) as { runId: string; data: string }[];
  for (const r of rows) {
    const d = tryParse(r.data) as Record<string, unknown> | undefined;
    if (typeof d !== 'object' || d === null) continue;
    const info: Pick<RunSummary, 'dryRun' | 'trigger'> = {};
    if (typeof d.dryRun === 'boolean') info.dryRun = d.dryRun;
    if (d.trigger === 'manual' || d.trigger === 'schedule') info.trigger = d.trigger;
    out.set(r.runId, info);
  }
  return out;
}

function toSummary(r: RunDbRow, info: Pick<RunSummary, 'dryRun' | 'trigger'> | undefined): RunSummary {
  const s: RunSummary = { ...toRun(r), ...info };
  if (s.finishedAt !== undefined) {
    const ms = Date.parse(s.finishedAt) - Date.parse(r.startedAt);
    if (Number.isFinite(ms)) s.durationMs = Math.max(0, ms);
  }
  return s;
}

/** One page of runs, newest first (`startedAt DESC, id DESC`). Throws InvalidCursorError on a bad cursor. */
export function listRuns(db: Db, opts: { limit: number; cursor?: string }): RunsResponse {
  const limit = Math.min(RUNS_MAX_LIMIT, Math.max(1, Math.trunc(opts.limit)));
  const cur = opts.cursor === undefined ? undefined : decodeCursor(opts.cursor);
  const rows = (
    cur
      ? db.prepare('SELECT * FROM runs WHERE startedAt < ? OR (startedAt = ? AND id < ?) ORDER BY startedAt DESC, id DESC LIMIT ?').all(cur.startedAt, cur.startedAt, cur.id, limit + 1)
      : db.prepare('SELECT * FROM runs ORDER BY startedAt DESC, id DESC LIMIT ?').all(limit + 1)
  ) as RunDbRow[];
  const page = rows.slice(0, limit);
  const info = startInfo(db, page.map((r) => r.id));
  const last = page[page.length - 1];
  return {
    runs: page.map((r) => toSummary(r, info.get(r.id))),
    nextCursor: rows.length > limit && last ? encodeCursor(last.startedAt, last.id) : null,
  };
}

/** One run with its events (id > `after`, at most `limit`) and per repo outcomes; undefined when unknown. */
export function getRun(db: Db, id: string, opts: { after?: number; limit: number }): RunDetailResponse | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunDbRow | undefined;
  if (!row) return undefined;
  const limit = Math.min(RUN_EVENTS_MAX_LIMIT, Math.max(1, Math.trunc(opts.limit)));
  const events = (db.prepare('SELECT id, runId, ts, type, repo, data FROM events WHERE runId = ? AND id > ? ORDER BY id LIMIT ?').all(id, opts.after ?? 0, limit) as EventDbRow[]).flatMap((r) => {
    // A row whose payload is not an object is corrupt: skip it rather than show an empty event.
    const data = parseObject(r.data);
    return data === undefined ? [] : [eventOf(r, data)];
  });
  const outcomes = new Map<string, RunRepoOutcome>();
  const done = db.prepare("SELECT type, repo, data FROM events WHERE runId = ? AND type IN ('repo.done', 'repo.error') AND repo IS NOT NULL ORDER BY id").all(id) as { type: string; repo: string; data: string }[];
  for (const e of done) {
    const d = tryParse(e.data) as Record<string, unknown> | undefined;
    if (typeof d !== 'object' || d === null) continue;
    const o: RunRepoOutcome = { repo: e.repo, status: e.type === 'repo.error' ? 'error' : typeof d.status === 'string' ? d.status : 'ok' };
    if (e.type === 'repo.error' && typeof d.message === 'string') o.message = d.message;
    outcomes.delete(e.repo);
    outcomes.set(e.repo, o);
  }
  return { ...toSummary(row, startInfo(db, [id]).get(id)), events, repos: [...outcomes.values()] };
}

const HOUSEKEEPING_SECTIONS = ['runs', 'prs', 'issues', 'protection'] as const;

function isHousekeepingData(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return HOUSEKEEPING_SECTIONS.every((k) => {
    const sec = o[k];
    return typeof sec === 'object' && sec !== null && typeof (sec as { status?: unknown }).status === 'string';
  });
}

/** Latest Housekeeping data per known repo, sorted by repo name. A corrupt stored row is skipped. */
export function getHousekeeping(db: Db, now: Date): HousekeepingResponse {
  const rows = db
    .prepare('SELECT h.repo AS repo, h.data AS data, h.updatedAt AS updatedAt FROM housekeeping h JOIN repos r ON r.name = h.repo ORDER BY h.repo')
    .all() as { repo: string; data: string; updatedAt: string }[];
  const repos = rows.flatMap((r): HousekeepingRow[] => {
    const d = tryParse(r.data);
    return isHousekeepingData(d) ? [{ ...(d as unknown as Omit<HousekeepingRow, 'repo' | 'updatedAt'>), repo: r.repo, updatedAt: r.updatedAt }] : [];
  });
  return { evaluatedAt: now.toISOString(), repos };
}
