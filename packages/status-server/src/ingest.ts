import type { AgentEvent, Finding, FindingSource, StoredEvent } from '@ghm/core';
import { diffFindings } from '@ghm/core';
import type { Db } from './db.js';
import { openFindings } from './db.js';

/** Thrown when a known event type carries data the server cannot apply. */
class MalformedEvent extends Error {}

const LOCAL_SCANNERS: ReadonlySet<string> = new Set<FindingSource>(['trivy', 'gitleaks', 'osv']);
const REPO_DONE_STATUSES: ReadonlySet<unknown> = new Set(['ok', 'pending', 'failing']);
const APPROVAL_REASONS: ReadonlySet<unknown> = new Set(['major', 'ai-fix', 'conflict-fix']);
const CONFLICT_STATES: ReadonlySet<unknown> = new Set(['dirty', 'behind']);
const LADDER_STEPS: ReadonlySet<unknown> = new Set([0, 1, 2, 3]);
const NEXT_STEPS: ReadonlySet<unknown> = new Set([null, 'recreate', 'fix']);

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

/**
 * After a conflict fix, the next runs see a clean PR with foreign commits and ask
 * again as `ai-fix`. While that approval is open or rejected it stays `conflict-fix`,
 * so the label holds and a reject sticks.
 */
function effectiveReason(prev: ApprovalPrev, reason: unknown): unknown {
  const live = prev?.status === 'open' || prev?.status === 'rejected';
  return live && prev?.reason === 'conflict-fix' && reason === 'ai-fix' ? 'conflict-fix' : reason;
}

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
  return isStickyRejected(prev, data.title, effectiveReason(prev, data.reason));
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
      const reason = effectiveReason(prev, e.data.reason);
      if (isStickyRejected(prev, title, reason)) return [];
      db.prepare(
        `INSERT INTO approvals (id, repo, pr, title, url, reason, status) VALUES (?, ?, ?, ?, ?, ?, 'open')
         ON CONFLICT (id) DO UPDATE SET title = excluded.title, url = excluded.url, reason = excluded.reason, status = 'open'`,
      ).run(id, repo, pr, title, url, reason);
      return [];
    }

    case 'pr.merged': {
      const repo = needRepo(e);
      const id = `${repo}#${needPr(e)}`;
      db.prepare("UPDATE approvals SET status = 'merged' WHERE id = ?").run(id);
      db.prepare('DELETE FROM conflicts WHERE id = ?').run(id);
      return [];
    }

    case 'pr.conflict':
      applyConflict(db, e);
      return [];

    case 'repo.dependabot_prs': {
      // Stuck-PR rows of PRs that are no longer open were closed or merged elsewhere.
      const repo = needRepo(e);
      const prs = e.data.prs;
      if (!Array.isArray(prs) || !prs.every((n) => typeof n === 'number' && Number.isInteger(n))) fail(e, 'invalid prs');
      const open = new Set(prs as number[]);
      const rows = db.prepare('SELECT pr FROM conflicts WHERE repo = ?').all(repo) as { pr: number }[];
      const del = db.prepare('DELETE FROM conflicts WHERE repo = ? AND pr = ?');
      for (const r of rows) if (!open.has(r.pr)) del.run(repo, r.pr);
      return [];
    }

    case 'pr.conflict_resolved':
      db.prepare('DELETE FROM conflicts WHERE id = ?').run(`${needRepo(e)}#${needPr(e)}`);
      return [];

    case 'pr.rebase_requested': {
      const step = e.data.command === 'recreate' ? 2 : 1;
      db.prepare('UPDATE conflicts SET step = ?, stepAt = ? WHERE id = ?').run(step, e.ts, `${needRepo(e)}#${needPr(e)}`);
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
      const pr = needPr(e);
      db.prepare('INSERT INTO fix_attempts (repo, pr, at) VALUES (?, ?, ?)').run(repo, pr, e.ts);
      // A dry run never advances the ladder (spec §4); it still counts for the cooldown above.
      if (e.data.kind === 'conflict' && e.type !== 'action.would_push_fix') {
        const outcome = e.type === 'pr.fix_pushed' ? 'pushed' : 'failed';
        db.prepare('UPDATE conflicts SET step = 3, stepAt = ?, fixOutcome = ?, blocked = NULL WHERE id = ?').run(e.ts, outcome, `${repo}#${pr}`);
      }
      return [];
    }

    case 'repo.findings':
      return applyFindings(db, e);

    default:
      // run.rate_limited, pr.pending, branch.deleted, other action.would_* ...: stored only.
      return [];
  }
}

/**
 * Upserts a stuck PR. stuckSince, step and stepAt of an existing row are kept:
 * the server owns the ladder clock and step; the agent only reports them.
 */
function applyConflict(db: Db, e: AgentEvent): void {
  const repo = needRepo(e);
  const pr = needPr(e);
  const d = e.data;
  const title = needString(e, 'title');
  const url = needString(e, 'url');
  const stuckSince = needString(e, 'stuckSince');
  const headSha = needString(e, 'headSha');
  const baseSha = needString(e, 'baseSha');
  if (!CONFLICT_STATES.has(d.state)) fail(e, 'invalid state');
  if (!LADDER_STEPS.has(d.step)) fail(e, 'invalid step');
  if (!NEXT_STEPS.has(d.nextStep ?? null)) fail(e, 'invalid nextStep');
  if (d.nextStepAt !== undefined && d.nextStepAt !== null && typeof d.nextStepAt !== 'string') fail(e, 'invalid nextStepAt');
  if (d.blocked !== undefined && typeof d.blocked !== 'string') fail(e, 'invalid blocked');
  const files = d.files;
  if (files !== null && !(Array.isArray(files) && files.every((f) => typeof f === 'string'))) fail(e, 'invalid files');
  db.prepare(
    `INSERT INTO conflicts (id, repo, pr, title, url, state, files, filesTruncated, filesError, step, stuckSince, stepAt, nextStep, nextStepAt, blocked, headSha, baseSha, runId, updatedAt)
     VALUES (@id, @repo, @pr, @title, @url, @state, @files, @filesTruncated, @filesError, @step, @stuckSince, NULL, @nextStep, @nextStepAt, @blocked, @headSha, @baseSha, @runId, @ts)
     ON CONFLICT (id) DO UPDATE SET title = excluded.title, url = excluded.url, state = excluded.state, files = excluded.files,
       filesTruncated = excluded.filesTruncated, filesError = excluded.filesError, nextStep = excluded.nextStep,
       nextStepAt = excluded.nextStepAt, blocked = excluded.blocked, headSha = excluded.headSha, baseSha = excluded.baseSha, runId = excluded.runId, updatedAt = excluded.updatedAt`,
  ).run({
    id: `${repo}#${pr}`,
    repo,
    pr,
    title,
    url,
    state: d.state,
    files: files === null ? null : JSON.stringify(files),
    filesTruncated: d.filesTruncated === true ? 1 : 0,
    filesError: typeof d.filesError === 'string' ? d.filesError : null,
    step: d.step,
    stuckSince,
    nextStep: d.nextStep ?? null,
    nextStepAt: typeof d.nextStepAt === 'string' ? d.nextStepAt : null,
    blocked: typeof d.blocked === 'string' ? d.blocked : null,
    headSha,
    baseSha,
    runId: e.runId,
    ts: e.ts,
  });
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
