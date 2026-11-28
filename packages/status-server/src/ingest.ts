import type { AgentEvent, Finding, FindingSource, StoredEvent } from '@ghm/core';
import { diffFindings } from '@ghm/core';
import type { Db } from './db.js';
import { openFindings } from './db.js';

/** Thrown when a known event type carries data the server cannot apply. */
class MalformedEvent extends Error {}

const LOCAL_SCANNERS: ReadonlySet<string> = new Set<FindingSource>(['trivy', 'gitleaks', 'osv']);
const REPO_DONE_STATUSES: ReadonlySet<unknown> = new Set(['ok', 'pending', 'failing']);
const APPROVAL_REASONS: ReadonlySet<unknown> = new Set(['major', 'ai-fix']);

function fail(e: AgentEvent, what: string): never {
  throw new MalformedEvent(`${e.type}: ${what}`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function needRepo(e: AgentEvent): string {
  if (typeof e.repo !== 'string' || e.repo === '') fail(e, 'missing repo');
  return e.repo;
}

function needPr(e: AgentEvent): number {
  const pr = e.data.pr;
  if (typeof pr !== 'number' || !Number.isInteger(pr)) fail(e, 'missing or invalid pr');
  return pr;
}

function needString(e: AgentEvent, key: string): string {
  const v = e.data[key];
  if (typeof v !== 'string') fail(e, `missing or invalid ${key}`);
  return v;
}

type ApprovalPrev = { title: string; reason: string; status: string } | undefined;

/** A human reject sticks until the request changes (new title or new reason). */
function isStickyRejected(prev: ApprovalPrev, title: unknown, reason: unknown): boolean {
  return prev?.status === 'rejected' && prev.title === title && prev.reason === reason;
}

/**
 * True for an approval.requested that the sticky reject will ignore. Checked
 * before the event is stored, so the stored (and replayed) event carries
 * data.ignored = true. Never throws on malformed data (apply() reports that).
 */
function isIgnoredRequest(db: Db, e: AgentEvent, data: Record<string, unknown>): boolean {
  if (e.type !== 'approval.requested' || typeof e.repo !== 'string' || typeof data.pr !== 'number') return false;
  const prev = db.prepare('SELECT title, reason, status FROM approvals WHERE id = ?').get(`${e.repo}#${data.pr}`) as ApprovalPrev;
  return isStickyRejected(prev, data.title, data.reason);
}

function isFinding(v: unknown): v is Finding {
  if (!isRecord(v)) return false;
  const strings = ['id', 'source', 'rule', 'severity', 'title'].every((k) => typeof v[k] === 'string');
  const optional = ['location', 'url'].every((k) => v[k] === undefined || typeof v[k] === 'string');
  return strings && optional;
}

type Derived = Omit<AgentEvent, 'type'> & { type: 'finding.new' | 'finding.resolved' };

/**
 * Applies the state effect of one event. Throws MalformedEvent on bad data;
 * the caller runs it in a savepoint so a throw undoes any partial effect.
 * Returns derived events to store and publish after the source event.
 */
function apply(db: Db, e: AgentEvent): Derived[] {
  switch (e.type) {
    case 'run.started':
      db.prepare("UPDATE runs SET status = 'aborted' WHERE status = 'running' AND id <> ?").run(e.runId);
      db.prepare("INSERT INTO runs (id, status, startedAt) VALUES (?, 'running', ?) ON CONFLICT (id) DO NOTHING").run(e.runId, e.ts);
      return [];

    case 'run.finished':
      db.prepare(
        `INSERT INTO runs (id, status, startedAt, finishedAt, totals) VALUES (?, 'finished', ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = 'finished', finishedAt = excluded.finishedAt, totals = excluded.totals`,
      ).run(e.runId, e.ts, e.ts, JSON.stringify(e.data));
      return [];

    case 'repo.started':
      db.prepare(
        `INSERT INTO repos (name, status, lastRunId) VALUES (?, 'pending', ?)
         ON CONFLICT (name) DO UPDATE SET lastRunId = excluded.lastRunId`,
      ).run(needRepo(e), e.runId);
      return [];

    case 'repo.done': {
      const repo = needRepo(e);
      if (!REPO_DONE_STATUSES.has(e.data.status)) fail(e, 'invalid status');
      db.prepare(
        `INSERT INTO repos (name, status, lastRunId, message) VALUES (?, ?, ?, NULL)
         ON CONFLICT (name) DO UPDATE SET status = excluded.status, lastRunId = excluded.lastRunId, message = NULL`,
      ).run(repo, e.data.status, e.runId);
      return [];
    }

    case 'repo.error': {
      const repo = needRepo(e);
      const message = typeof e.data.message === 'string' ? e.data.message : null;
      db.prepare(
        `INSERT INTO repos (name, status, lastRunId, message) VALUES (?, 'error', ?, ?)
         ON CONFLICT (name) DO UPDATE SET status = 'error', lastRunId = excluded.lastRunId, message = excluded.message`,
      ).run(repo, e.runId, message);
      return [];
    }

    case 'approval.requested': {
      const repo = needRepo(e);
      const pr = needPr(e);
      const title = needString(e, 'title');
      const url = needString(e, 'url');
      if (!APPROVAL_REASONS.has(e.data.reason)) fail(e, 'invalid reason');
      const id = `${repo}#${pr}`;
      // The agent re-requests every run while the PR is open. A human reject sticks
      // until the request changes (new Dependabot version = new title, or a new reason).
      const prev = db.prepare('SELECT title, reason, status FROM approvals WHERE id = ?').get(id) as
        | { title: string; reason: string; status: string }
        | undefined;
      if (isStickyRejected(prev, title, e.data.reason)) return [];
      db.prepare(
        `INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES (?, ?, ?, ?, ?, ?, 'open')
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, url = excluded.url, reason = excluded.reason, status = 'open'`,
      ).run(id, repo, pr, title, url, e.data.reason);
      return [];
    }

    case 'pr.merged': {
      const repo = needRepo(e);
      db.prepare("UPDATE approvals SET status = 'merged' WHERE id = ?").run(`${repo}#${needPr(e)}`);
      return [];
    }

    case 'approval.rejected':
    case 'approval.closed': {
      const repo = needRepo(e);
      const status = e.type === 'approval.rejected' ? 'rejected' : 'closed';
      db.prepare('UPDATE approvals SET status = ? WHERE id = ?').run(status, `${repo}#${needPr(e)}`);
      return [];
    }

    case 'pr.fix_pushed':
    case 'pr.fix_failed':
    // A dry-run fix still ran claude: it counts for the cooldown too.
    case 'action.would_push_fix': {
      const repo = needRepo(e);
      db.prepare('INSERT INTO fix_attempts (repo, pr, at) VALUES (?, ?, ?)').run(repo, needPr(e), e.ts);
      return [];
    }

    case 'repo.findings':
      return applyFindings(db, e);

    default:
      // run.rate_limited, pr.pending, branch.deleted, other action.would_* ...: stored only.
      return [];
  }
}

function applyFindings(db: Db, e: AgentEvent): Derived[] {
  const repo = needRepo(e);
  const { sources, findings } = e.data;
  if (!Array.isArray(sources) || !sources.every((s) => typeof s === 'string')) fail(e, 'invalid sources');
  if (!Array.isArray(findings) || !findings.every(isFinding)) fail(e, 'invalid findings');

  // Dedupe by id so a repeated finding in one payload cannot publish finding.new twice.
  const current = [...new Map(findings.map((f) => [f.id, f])).values()];
  const { added, resolved } = diffFindings(openFindings(db, repo), current, sources as FindingSource[]);

  const upsert = db.prepare(
    `INSERT INTO findings (id, repo, source, rule, severity, title, location, url, status, firstSeenAt, resolvedAt)
     VALUES (@id, @repo, @source, @rule, @severity, @title, @location, @url, 'open', @ts, NULL)
     ON CONFLICT (id) DO UPDATE SET repo = excluded.repo, source = excluded.source, rule = excluded.rule,
       severity = excluded.severity, title = excluded.title, location = excluded.location, url = excluded.url,
       status = 'open', resolvedAt = NULL`,
  );
  for (const f of added) {
    upsert.run({ ...f, repo, location: f.location ?? null, url: f.url ?? null, ts: e.ts });
  }
  const resolve = db.prepare("UPDATE findings SET status = 'resolved', resolvedAt = ? WHERE id = ?");
  for (const f of resolved) resolve.run(e.ts, f.id);

  if (sources.some((s) => LOCAL_SCANNERS.has(s))) {
    db.prepare(
      `INSERT INTO scan_meta (repo, lastLocalScanAt) VALUES (?, ?)
       ON CONFLICT (repo) DO UPDATE SET lastLocalScanAt = MAX(lastLocalScanAt, excluded.lastLocalScanAt)`,
    ).run(repo, e.ts);
  }

  const base = { runId: e.runId, ts: e.ts, repo };
  return [
    ...added.map((f): Derived => ({ ...base, type: 'finding.new', data: { ...f } })),
    ...resolved.map((f): Derived => ({ ...base, type: 'finding.resolved', data: { id: f.id } })),
  ];
}

/**
 * Stores every event, applies its state effect and publishes it, plus any
 * derived finding events. The whole batch runs in one transaction; publish is
 * called only after commit. An event whose data is malformed is still stored
 * and published, but its effect is skipped (rolled back to a savepoint) and
 * the rest of the batch is unaffected.
 */
export function ingest(db: Db, events: AgentEvent[], publish: (e: StoredEvent) => void): void {
  const insert = db.prepare('INSERT INTO events (runId, ts, type, repo, data) VALUES (?, ?, ?, ?, ?)');
  const store = (e: AgentEvent): StoredEvent => {
    let data = isRecord(e.data) ? e.data : {};
    if (e.type === 'approval.requested') {
      // `ignored` is set by the server only: drop a client-sent flag, then set it for a sticky-rejected request.
      const rest = { ...data };
      delete rest.ignored;
      data = isIgnoredRequest(db, e, rest) ? { ...rest, ignored: true } : rest;
    }
    const id = Number(insert.run(e.runId ?? null, e.ts, e.type, e.repo ?? null, JSON.stringify(data)).lastInsertRowid);
    const stored: StoredEvent = { id, runId: e.runId, ts: e.ts, type: e.type, data };
    if (e.repo !== undefined) stored.repo = e.repo;
    return stored;
  };
  // Nested better-sqlite3 transactions become savepoints: a throw rolls back only this event's effect.
  const effect = db.transaction((e: AgentEvent) => apply(db, e));

  const out: StoredEvent[] = [];
  db.transaction(() => {
    for (const raw of events) {
      const stored = store(raw);
      out.push(stored);
      let derived: Derived[] = [];
      try {
        derived = effect({ ...raw, data: stored.data });
      } catch (err) {
        // Malformed data (or any constraint failure it causes) must not sink the batch.
        console.warn(`ingest: skipped effect of event ${stored.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      for (const d of derived) out.push(store(d));
    }
  })();

  for (const e of out) {
    try {
      publish(e);
    } catch (err) {
      console.warn(`ingest: publish of event ${e.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
