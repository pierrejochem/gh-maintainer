import type { ConflictRow, StoredEvent } from '@ghm/core';

/** "now", "42s", "5m", "3h 2m", "2d 4h". */
export function formatAge(fromIso: string, now: number): string {
  const ms = now - Date.parse(fromIso);
  if (!Number.isFinite(ms)) return '?';
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 5) return 'now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "just now" or "5m ago". */
export function formatAgo(fromIso: string, now: number): string {
  const age = formatAge(fromIso, now);
  return age === 'now' ? 'just now' : `${age} ago`;
}

/** Header text for the last run: "last run just now" or "last run 5m ago". */
export function lastRunLabel(startedIso: string, now: number): string {
  return `last run ${formatAgo(startedIso, now)}`;
}

/** Local HH:MM:SS. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

const pr = (d: Record<string, unknown>): string => (typeof d.pr === 'number' ? `#${d.pr}` : '');
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): string => (typeof v === 'number' ? String(v) : '?');

/** One-line human summary of an event (repo shown separately). */
/** Friendlier wording for some pr.pending reasons; others are shown as sent. */
const PENDING_LABELS: Record<string, string> = { 'too-new': 'waiting for release age' };

export function describeEvent(e: StoredEvent): string {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const type: string = e.type;
  switch (type) {
    case 'run.started':
      return d.dryRun === true ? 'run started (dry run)' : 'run started';
    case 'run.finished':
      return `run finished: ${num(d.merged)} merged, ${num(d.approvals)} approvals, ${num(d.branchesDeleted)} branches deleted, ${num(d.errors)} errors`;
    case 'run.requested':
      return `run requested manually: job ${text(d.job)}`;
    case 'run.rate_limited':
      return `rate limited (${typeof d.remaining === 'number' ? `${d.remaining} left` : 'remaining unknown'})`;
    case 'repo.started':
      return 'scan started';
    case 'repo.done':
      return `done: ${text(d.status) || 'ok'}`;
    case 'repo.error':
      return `error: ${text(d.message)}`;
    case 'housekeeping.repo':
      return 'Housekeeping scan';
    case 'repo.findings':
      return `scanned: ${Array.isArray(d.findings) ? d.findings.length : 0} findings`;
    case 'pr.merged':
      return `merged ${pr(d)} ${text(d.title)}`;
    case 'pr.pending':
      return `pending ${pr(d)}${d.reason ? ` (${PENDING_LABELS[text(d.reason)] ?? text(d.reason)})` : ''} ${text(d.title)}`;
    case 'pr.rebase_requested':
      return `@dependabot ${d.command === 'recreate' ? 'recreate' : 'rebase'} requested ${pr(d)}`;
    case 'pr.conflict_resolved':
      return `conflict resolved ${pr(d)} ${text(d.title)}`;
    case 'pr.manual_required':
      return `manual fix needed ${pr(d)}`;
    case 'approval.requested':
      return `approval needed ${pr(d)} (${text(d.reason)}) ${text(d.title)}`;
    case 'approval.rejected':
      return `rejected ${pr(d)}${d.reason ? `: ${text(d.reason)}` : ''}`;
    case 'approval.closed':
      return `approval closed ${pr(d)}${d.reason ? `: ${text(d.reason)}` : ''}`;
    case 'branch.deleted':
      return `branch deleted ${text(d.name)} (${text(d.reason)})`;
    case 'finding.new':
      return `new ${text(d.severity)} finding: ${text(d.title)}`;
    case 'finding.resolved':
      return 'finding resolved';
    case 'action.would_push_fix':
      return `would push fix ${pr(d)}: ${text(d.summary)}`;
    default:
      if (type.startsWith('action.would_')) return `would ${type.slice('action.would_'.length).replace(/_/g, ' ')} ${pr(d)}`.trim();
      return type;
  }
}

const STEP_DONE: Record<number, string> = { 1: 'rebase requested', 2: 'recreate requested' };
const NEXT_LABEL: Record<string, string> = { recreate: 'recreate', manual: 'manual fix' };

/** Where a stuck PR is on the ladder: "rebase requested 3h 0m ago · recreate in 21h 0m". */
export function ladderText(c: ConflictRow, now: number): string {
  if (c.step === 0) return 'rebase pending';
  if (c.step === 3) return 'needs manual fix';
  const done = STEP_DONE[c.step] ?? '';
  const head = c.stepAt ? `${done} ${formatAge(c.stepAt, now)} ago` : done;
  if (!c.nextStep || !c.nextStepAt) return head;
  const at = Date.parse(c.nextStepAt);
  const label = NEXT_LABEL[c.nextStep] ?? c.nextStep;
  const when = Number.isFinite(at) && at > now ? `in ${formatAge(new Date(now).toISOString(), at)}` : 'next run';
  return `${head} · ${label} ${when}`;
}

/** Elapsed time: "850ms", "42s", "2m 5s", "1h 3m". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
