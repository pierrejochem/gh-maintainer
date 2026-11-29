import type { StoredEvent } from '@ghm/core';
import { useMemo, useState, type ReactNode } from 'react';
import { countByCategory, FILTERS, groupActivity, type ActivityFilter, type RunActivity } from '../activity.js';
import { describeEvent, formatAge, formatTime } from '../format.js';
import { safeHref } from '../url.js';

/** Node / text colour of an event. */
export function tone(type: string): 'bad' | 'warn' | 'good' | 'plain' {
  if (type === 'repo.error' || type === 'pr.fix_failed' || type === 'run.rate_limited') return 'bad';
  if (type === 'approval.requested' || type === 'finding.new') return 'warn';
  if (type === 'pr.merged' || type === 'pr.fix_pushed' || type === 'finding.resolved') return 'good';
  return 'plain';
}

const FILTER_LABEL: Record<ActivityFilter, string> = { all: 'All', changes: 'Changes', approvals: 'Approvals', findings: 'Findings', errors: 'Errors' };

// 16×16 line icons (stroke = currentColor).
const ICONS: Record<string, ReactNode> = {
  merge: <path d="M5 3v10M5 6c0 3 6 2 6 6M5 13a1.5 1.5 0 1 0 0 .01M11 13.5a1.5 1.5 0 1 0 0 .01M5 3a1.5 1.5 0 1 0 0 .01" />,
  branchX: <path d="M5 3v10M5 3a1.5 1.5 0 1 0 0 .01M5 13a1.5 1.5 0 1 0 0 .01M9.5 5.5l4 4M13.5 5.5l-4 4" />,
  wrench: <path d="M10.5 2.5a3 3 0 0 0-2.9 3.8L2.8 11.1a1.4 1.4 0 0 0 2 2l4.8-4.8a3 3 0 0 0 3.8-2.9l-1.8 1.1-1.6-.4-.4-1.6z" />,
  rebase: <path d="M3 6h8l-2.5-2.5M13 10H5l2.5 2.5" />,
  approval: <path d="M8 2l5.5 6L8 14 2.5 8zM8 5.5V9M8 11v.01" />,
  shield: <path d="M8 2l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4zM8 6v3M8 11v.01" />,
  check: <path d="M8 2l5 2v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4zM5.8 8.2l1.6 1.6 3-3.2" />,
  error: <path d="M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM6 6l4 4M10 6l-4 4" />,
  clock: <path d="M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM8 4.8V8l2.2 1.4" />,
  ghost: <path strokeDasharray="2 2" d="M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2z" />,
  dot: <path d="M8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />,
};

function iconFor(type: string): ReactNode {
  if (type === 'pr.merged') return ICONS.merge;
  if (type === 'branch.deleted') return ICONS.branchX;
  if (type === 'pr.fix_pushed' || type === 'pr.fix_failed') return ICONS.wrench;
  if (type === 'pr.rebase_requested') return ICONS.rebase;
  if (type.startsWith('approval.')) return ICONS.approval;
  if (type === 'finding.new') return ICONS.shield;
  if (type === 'finding.resolved') return ICONS.check;
  if (type === 'repo.error' || type === 'run.rate_limited') return ICONS.error;
  if (type === 'pr.pending') return ICONS.clock;
  if (type.startsWith('action.would_')) return ICONS.ghost;
  return ICONS.dot;
}

function Icon({ type }: { type: string }) {
  return (
    <svg className="act-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {iconFor(type)}
    </svg>
  );
}

/** Event text without the repo (shown on the repo row) and without the "error:" prefix (shown by the icon). */
function ItemText({ e }: { e: StoredEvent }) {
  const d = (e.data ?? {}) as Record<string, unknown>;
  if (e.type === 'repo.error') return <>{typeof d.message === 'string' ? d.message : 'error'}</>;
  if (e.type === 'finding.new') {
    return (
      <>
        <b className="act-sev">{typeof d.severity === 'string' ? d.severity : 'new'}</b> {typeof d.title === 'string' ? d.title : 'finding'}
      </>
    );
  }
  const url = e.type === 'approval.requested' ? safeHref(typeof d.url === 'string' ? d.url : undefined) : undefined;
  const text = describeEvent(e);
  if (url && typeof d.pr === 'number') {
    const tag = `#${d.pr}`;
    const at = text.indexOf(tag);
    if (at >= 0) {
      return (
        <>
          {text.slice(0, at)}
          <a href={url} target="_blank" rel="noopener noreferrer">
            {tag}
          </a>
          {text.slice(at + tag.length)}
        </>
      );
    }
  }
  return <>{text}</>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function duration(fromIso: string, toMs: number): string {
  const s = Math.max(0, Math.round((toMs - Date.parse(fromIso)) / 1000));
  if (!Number.isFinite(s)) return '';
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function hhmm(iso: string): string {
  return formatTime(iso).slice(0, 5);
}

function RunTotalsChips({ run }: { run: RunActivity }) {
  if (run.live) return <span className="act-chip act-chip-live">live</span>;
  const t = run.totals;
  if (!t) return null;
  const chips: [string, string][] = [];
  if (t.merged) chips.push([plural(t.merged, 'merged', 'merged'), 'good']);
  if (t.fixes) chips.push([plural(t.fixes, 'fix', 'fixes'), 'good']);
  if (t.approvals) chips.push([plural(t.approvals, 'approval'), 'warn']);
  if (t.branchesDeleted) chips.push([plural(t.branchesDeleted, 'branch', 'branches') + ' pruned', 'plain']);
  if (t.errors) chips.push([plural(t.errors, 'error'), 'bad']);
  if (chips.length === 0) return <span className="act-chip act-chip-plain">all quiet</span>;
  return (
    <>
      {chips.map(([label, cls]) => (
        <span key={label} className={`act-chip act-chip-${cls}`}>
          {label}
        </span>
      ))}
    </>
  );
}

function RunCard({ run, open, onToggle, now }: { run: RunActivity; open: boolean; onToggle: () => void; now: number }) {
  const title = run.kind === 'manual' ? 'Widget actions' : `Run ${hhmm(run.startedAt)}`;
  const meta: string[] = [];
  if (run.kind === 'run') {
    if (run.finishedAt) meta.push(duration(run.startedAt, Date.parse(run.finishedAt)));
    else if (run.live) meta.push(duration(run.startedAt, now));
    if (run.dryRun) meta.push('dry run');
    if (!run.complete) meta.push('partial');
  }
  const state = run.live ? 'live' : run.totals?.errors ? 'bad' : 'done';
  return (
    <li className={`act-run act-run-${state}`}>
      <button type="button" className="act-run-head" aria-expanded={open} onClick={onToggle}>
        <span className="act-run-node" aria-hidden="true" />
        <span className="act-run-title">{title}</span>
        {meta.length > 0 && <span className="act-run-meta">{meta.join(' · ')}</span>}
        <span className="act-run-totals">
          <RunTotalsChips run={run} />
        </span>
        <svg className="act-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="act-run-body">
          {run.notes.map((e) => (
            <p key={e.id} className={`act-note act-${tone(e.type)}`}>
              <Icon type={e.type} />
              {describeEvent(e)}
            </p>
          ))}
          <ul className="act-repos">
            {run.repos.map((r) => (
              <li key={r.repo} className={`act-repo act-repo-${r.status}`}>
                <div className="act-repo-row">
                  <span className="act-repo-node" aria-hidden="true" />
                  <span className="act-repo-name" data-testid="repo-name" title={r.repo}>
                    {r.repo}
                  </span>
                  {r.status !== 'unknown' && <span className="act-status">{r.status}</span>}
                  <time className="act-age" dateTime={r.lastTs} title={new Date(r.lastTs).toLocaleString()}>
                    {formatAge(r.lastTs, now)}
                  </time>
                </div>
                {r.items.length > 0 && (
                  <ul className="act-items">
                    {r.items.map((e) => (
                      <li key={e.id} className={`act-item act-${tone(e.type)}`} title={`${formatTime(e.ts)} · ${e.type}`}>
                        <Icon type={e.type} />
                        <span className="act-text">
                          <ItemText e={e} />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
          {run.quietRepos > 0 && (
            <p className="act-quiet">{run.quietRepos === 1 ? '1 more repository had nothing to do' : `${run.quietRepos} more repositories had nothing to do`}</p>
          )}
        </div>
      )}
    </li>
  );
}

export function ActivityFeed({ feed, now = Date.now() }: { feed: StoredEvent[]; now?: number }) {
  const [filter, setFilter] = useState<ActivityFilter>('all');
  /** Explicit open/closed choices per run; default: only the newest run is open. */
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const counts = useMemo(() => countByCategory(feed), [feed]);
  const runs = useMemo(() => groupActivity(feed, filter), [feed, filter]);

  return (
    <section className="panel panel-feed" aria-labelledby="feed-h">
      <div className="act-head">
        <h2 id="feed-h">Activity</h2>
        {feed.length > 0 && (
          <div className="act-filters" role="group" aria-label="Filter activity">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                className={`act-filter${f !== 'all' && counts[f] === 0 ? ' act-filter-empty' : ''}`}
                aria-pressed={filter === f}
                aria-label={`${FILTER_LABEL[f]} (${counts[f]})`}
                onClick={() => setFilter(f)}
              >
                {FILTER_LABEL[f]}
                <span className="act-filter-n" aria-hidden="true">
                  {counts[f]}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      {feed.length === 0 ? (
        <p className="empty">Waiting for events…</p>
      ) : runs.length === 0 ? (
        <p className="empty">No {FILTER_LABEL[filter].toLowerCase()} events in the recent activity.</p>
      ) : (
        <ol className="act-runs" aria-live="polite" aria-relevant="additions">
          {runs.map((run, i) => {
            const open = toggled[run.runId] ?? (i === 0 || filter !== 'all');
            return <RunCard key={run.runId} run={run} open={open} now={now} onToggle={() => setToggled((t) => ({ ...t, [run.runId]: !open }))} />;
          })}
        </ol>
      )}
    </section>
  );
}

