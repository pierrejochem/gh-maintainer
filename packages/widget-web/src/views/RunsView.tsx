import type { RunDetailResponse, RunSummary } from '@ghm/core';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { fetchRunDetail, fetchRuns } from '../api.js';
import { describeEvent, formatAgo, formatDuration, formatTime } from '../format.js';

type Page = { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ok'; runs: RunSummary[]; nextCursor: string | null; more: 'idle' | 'busy' | { error: string } };

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "3 merged · 1 approval · 2 branches deleted · 0 errors"; rate-limit count only when non-zero. */
function totalsLine(t: Record<string, unknown>): string {
  const n = (k: string): number => {
    const v = t[k];
    return typeof v === 'number' ? v : 0;
  };
  const parts = [
    `${n('merged')} merged`,
    count(n('approvals'), 'approval', 'approvals'),
    `${count(n('branchesDeleted'), 'branch', 'branches')} deleted`,
    count(n('errors'), 'error', 'errors'),
  ];
  if (t.rateLimited === true) parts.push('rate limited');
  else if (n('rateLimited') > 0) parts.push(`${n('rateLimited')} rate limited`);
  return parts.join(' · ');
}

type Detail = { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ok'; data: RunDetailResponse; truncated: boolean };

function RunDetail({ id, baseUrl }: { id: string; baseUrl: string }) {
  const [d, setD] = useState<Detail>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    void fetchRunDetail(id, { baseUrl }).then((r) => {
      if (live) setD(r.ok ? { status: 'ok', data: r.data, truncated: r.truncated } : { status: 'error', reason: r.reason });
    });
    return () => {
      live = false;
    };
  }, [id, baseUrl]);

  if (d.status === 'loading') {
    return (
      <p className="empty empty-loading" role="status">
        Loading run…
      </p>
    );
  }
  if (d.status === 'error') {
    return (
      <p className="error-text" role="alert">
        Could not load this run: {d.reason}
      </p>
    );
  }
  const { data } = d;
  const stored = data.dryRun !== undefined || data.trigger !== undefined;
  return (
    <div className="run-detail">
      {stored ? (
        <p className="muted">
          {data.dryRun === undefined ? '' : data.dryRun ? 'Dry run' : 'Live run'}
          {data.trigger ? `${data.dryRun === undefined ? 'Started' : ', started'} ${data.trigger === 'manual' ? 'manually' : 'by schedule'}` : ''}
        </p>
      ) : (
        <p className="muted">Mode and trigger are no longer stored for this run (events are pruned after 30 days).</p>
      )}
      {data.repos.length > 0 && (
        <ul className="run-repos" aria-label="Repositories">
          {data.repos.map((r) => (
            <li key={r.repo}>
              <span className="val-mono">{r.repo}</span> <span className="chip chip-neutral">{r.status}</span>
              {r.message && <span className="muted"> {r.message}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="muted">{d.truncated ? `${data.events.length}+ events (truncated)` : `${data.events.length} events`}</p>
      {data.events.length > 0 && (
        <ul className="run-events" aria-label="Events">
          {data.events.map((e) => (
            <li key={e.id}>
              <span className="muted val-mono">{formatTime(e.ts)}</span> {e.repo && <span className="val-mono">{e.repo} </span>}
              {describeEvent(e)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RunItem({ run, baseUrl, now }: { run: RunSummary; baseUrl: string; now: number }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const when = formatAgo(run.startedAt, now);
  // A short name (status, flags, age); duration and totals are the description.
  const name = [run.status, ...(run.trigger === 'manual' ? ['manual'] : []), ...(run.dryRun ? ['dry run'] : []), when].join(', ');
  const described = [...(run.durationMs !== undefined ? [`${panel}-d`] : []), ...(run.totals ? [`${panel}-t`] : [])].join(' ');
  return (
    <li className="run-item">
      <button
        type="button"
        className="run-head"
        aria-label={name}
        {...(described ? { 'aria-describedby': described } : {})}
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`chip run-status run-status-${run.status}`}>{run.status}</span>
        {run.trigger === 'manual' && <span className="chip chip-neutral">manual</span>}
        {run.dryRun && <span className="badge badge-dry">dry run</span>}
        <span className="run-when" title={new Date(run.startedAt).toLocaleString()}>
          {when}
        </span>
        {run.durationMs !== undefined && (
          <span id={`${panel}-d`} className="run-duration muted">
            {formatDuration(run.durationMs)}
          </span>
        )}
        {run.totals && (
          <span id={`${panel}-t`} className="run-totals muted">
            {totalsLine(run.totals)}
          </span>
        )}
      </button>
      <div id={panel} hidden={!open}>
        {open && <RunDetail id={run.id} baseUrl={baseUrl} />}
      </div>
    </li>
  );
}

/** Run history: newest first, expandable detail, cursor paging. */
export function RunsView({ baseUrl = '', now }: { baseUrl?: string; now: number }) {
  const [page, setPage] = useState<Page>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  /** Bumped on every reload: a Load more answer from an older list is dropped. */
  const generation = useRef(0);
  /** Set synchronously, so two clicks in one tick cannot both fetch the same page. */
  const loadingMore = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  /** Where focus goes once the next render has the content: the heading (after Retry) or a run (after Load more). */
  const [focusTarget, setFocusTarget] = useState<'heading' | number | null>(null);

  useEffect(() => {
    let live = true;
    generation.current++;
    loadingMore.current = false;
    setPage({ status: 'loading' });
    void fetchRuns({}, { baseUrl }).then((r) => {
      if (!live) return;
      setPage(r.ok ? { status: 'ok', runs: r.data.runs, nextCursor: r.data.nextCursor, more: 'idle' } : { status: 'error', reason: r.reason });
    });
    return () => {
      live = false;
    };
  }, [baseUrl, attempt]);

  // The control that was clicked is gone after a Retry or a page load: put focus where the new content starts.
  useEffect(() => {
    if (focusTarget === null || page.status === 'loading') return;
    if (focusTarget === 'heading') headingRef.current?.focus();
    else listRef.current?.querySelectorAll<HTMLElement>('.run-head')[focusTarget]?.focus();
    setFocusTarget(null);
  }, [focusTarget, page]);

  const loadMore = useCallback(async () => {
    if (loadingMore.current || page.status !== 'ok' || page.nextCursor === null) return;
    loadingMore.current = true;
    const gen = generation.current;
    const cursor = page.nextCursor;
    const before = page.runs.length;
    setPage({ ...page, more: 'busy' });
    const r = await fetchRuns({ cursor }, { baseUrl });
    if (gen !== generation.current) return;
    loadingMore.current = false;
    if (r.ok) setFocusTarget(before);
    setPage((p) => {
      if (p.status !== 'ok') return p;
      return r.ok ? { status: 'ok', runs: [...p.runs, ...r.data.runs], nextCursor: r.data.nextCursor, more: 'idle' } : { ...p, more: { error: r.reason } };
    });
  }, [page, baseUrl]);

  return (
    <main className="view view-runs" aria-label="Run history">
      <section className="panel" aria-labelledby="runs-h">
        <h2 id="runs-h" ref={headingRef} tabIndex={-1}>
          Run history
        </h2>
        <div aria-live="polite">
          {page.status === 'loading' && (
            <p className="empty empty-loading" role="status">
              Loading runs…
            </p>
          )}
          {page.status === 'error' && (
            <div role="alert">
              <p className="error-text">Could not load runs: {page.reason}</p>
              <div className="panel-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setFocusTarget('heading');
                    setAttempt((n) => n + 1);
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {page.status === 'ok' && page.runs.length === 0 && <p className="empty">No runs recorded yet.</p>}
        </div>
        {page.status === 'ok' && page.runs.length > 0 && (
          <ul className="run-list" ref={listRef}>
            {page.runs.map((r) => (
              <RunItem key={r.id} run={r} baseUrl={baseUrl} now={now} />
            ))}
          </ul>
        )}
        {page.status === 'ok' && typeof page.more === 'object' && (
          <p className="error-text" role="alert">
            Could not load more runs: {page.more.error}
          </p>
        )}
        {page.status === 'ok' && page.nextCursor !== null && (
          <div className="panel-actions">
            <button type="button" className="btn" disabled={page.more === 'busy'} onClick={() => void loadMore()}>
              {page.more === 'busy' ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </section>
    </main>
  );
}
