import type { RunDetailResponse, RunSummary } from '@ghm/core';
import { useCallback, useEffect, useId, useState } from 'react';
import { fetchRunDetail, fetchRuns } from '../api.js';
import { describeEvent, formatAge, formatDuration, formatTime } from '../format.js';

type Page = { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ok'; runs: RunSummary[]; nextCursor: string | null; more: 'idle' | 'busy' | { error: string } };

/** "3 merged · 1 approvals · 2 branches deleted · 0 errors"; rate-limit count only when non-zero. */
function totalsLine(t: Record<string, unknown>): string {
  const n = (k: string): number => {
    const v = t[k];
    return typeof v === 'number' ? v : 0;
  };
  const parts = [`${n('merged')} merged`, `${n('approvals')} approvals`, `${n('branchesDeleted')} branches deleted`, `${n('errors')} errors`];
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
  return (
    <li className="run-item">
      <button type="button" className="run-head" aria-expanded={open} aria-controls={panel} onClick={() => setOpen((o) => !o)}>
        <span className={`chip run-status run-status-${run.status}`}>{run.status}</span>
        {run.trigger === 'manual' && <span className="chip chip-neutral">manual</span>}
        {run.dryRun && <span className="badge badge-dry">dry run</span>}
        <span className="run-when" title={new Date(run.startedAt).toLocaleString()}>
          {formatAge(run.startedAt, now) === 'now' ? 'just now' : `${formatAge(run.startedAt, now)} ago`}
        </span>
        {run.durationMs !== undefined && <span className="run-duration muted">{formatDuration(run.durationMs)}</span>}
        {run.totals && <span className="run-totals muted">{totalsLine(run.totals)}</span>}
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

  useEffect(() => {
    let live = true;
    setPage({ status: 'loading' });
    void fetchRuns({}, { baseUrl }).then((r) => {
      if (!live) return;
      setPage(r.ok ? { status: 'ok', runs: r.data.runs, nextCursor: r.data.nextCursor, more: 'idle' } : { status: 'error', reason: r.reason });
    });
    return () => {
      live = false;
    };
  }, [baseUrl, attempt]);

  const loadMore = useCallback(async () => {
    if (page.status !== 'ok' || page.nextCursor === null || page.more === 'busy') return;
    const cursor = page.nextCursor;
    setPage({ ...page, more: 'busy' });
    const r = await fetchRuns({ cursor }, { baseUrl });
    setPage((p) => {
      if (p.status !== 'ok') return p;
      return r.ok ? { status: 'ok', runs: [...p.runs, ...r.data.runs], nextCursor: r.data.nextCursor, more: 'idle' } : { ...p, more: { error: r.reason } };
    });
  }, [page, baseUrl]);

  return (
    <main className="view view-runs" aria-label="Run history">
      <section className="panel" aria-labelledby="runs-h">
        <h2 id="runs-h">Run history</h2>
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
                <button type="button" className="btn" onClick={() => setAttempt((n) => n + 1)}>
                  Retry
                </button>
              </div>
            </div>
          )}
          {page.status === 'ok' && page.runs.length === 0 && <p className="empty">No runs recorded yet.</p>}
        </div>
        {page.status === 'ok' && page.runs.length > 0 && (
          <ul className="run-list">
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
