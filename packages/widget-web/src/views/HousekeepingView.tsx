import type { HousekeepingItem, HousekeepingResponse, HousekeepingRow, ProtectionIssue, Section, UnavailableReason } from '@ghm/core';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { fetchHousekeeping } from '../api.js';
import { formatAgo } from '../format.js';
import { safeHref } from '../url.js';

type Page = { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ok'; data: HousekeepingResponse };

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const REASON: Record<UnavailableReason, string> = {
  forbidden: 'access denied',
  'not-found': 'not found',
  error: 'could not be read',
};
const FINDING: Record<ProtectionIssue, string> = {
  'no-protection': 'Not protected',
  'no-required-review': 'No required review',
  'no-required-checks': 'No required checks',
  'force-push-allowed': 'Force pushes allowed',
  'deletion-allowed': 'Deletion allowed',
};

function Scanned({ at, now }: { at: string; now: number }) {
  return (
    <span className="muted" title={at}>
      scanned {formatAgo(at, now)}
    </span>
  );
}

function Unavailable({ repo, reason, at, now }: { repo: string; reason: UnavailableReason; at: string; now: number }) {
  const text = REASON[reason] ?? REASON.error;
  return (
    <li>
      <span className="val-mono">{repo}</span>
      <span className="muted">not available ({text})</span>
      <Scanned at={at} now={now} />
    </li>
  );
}

function Panel({ id, title, total, note, children, empty }: { id: string; title: string; total?: string; note?: string; children: ReactNode; empty: boolean }) {
  return (
    <section className="panel" aria-labelledby={`${id}-t`}>
      <h3>
        <span id={`${id}-t`}>{title}</span>
        {total !== undefined && <span className="hk-count muted">{total}</span>}
      </h3>
      {note !== undefined && <p className="muted">{note}</p>}
      {empty ? <p className="empty">Nothing to report</p> : <ul className="hk-list">{children}</ul>}
    </section>
  );
}

type ItemKey = 'prs' | 'issues';

function itemsPanel(rows: HousekeepingRow[], key: ItemKey, id: string, title: string, one: string, many: string, now: number) {
  const items: { repo: string; item: HousekeepingItem }[] = [];
  const unavailable: ReactNode[] = [];
  const scanned = new Map(rows.map((r) => [r.repo, r.updatedAt]));
  let total = 0;
  let more = false;
  for (const r of rows) {
    const s: Section<{ stale: HousekeepingItem[]; total: number; more: boolean }> = r[key];
    if (s.status === 'unavailable') {
      unavailable.push(<Unavailable key={r.repo} repo={r.repo} reason={s.reason} at={r.updatedAt} now={now} />);
      continue;
    }
    total += s.total;
    more ||= s.more;
    for (const item of s.stale) items.push({ repo: r.repo, item });
  }
  items.sort((a, b) => a.item.updatedAt.localeCompare(b.item.updatedAt) || byName(a.repo, b.repo) || a.item.number - b.item.number);
  const n = more ? `${total}+` : String(total);
  const label = total === 1 && !more ? one : many;
  return (
    <Panel id={id} title={title} total={items.length + unavailable.length > 0 && total > 0 ? `${n} ${label}` : undefined} empty={items.length + unavailable.length === 0}>
      {items.map(({ repo, item }) => (
        <li key={`${repo}#${item.number}`}>
          <span className="val-mono">{repo}</span>
          {safeHref(item.url) ? (
            <a href={safeHref(item.url)} target="_blank" rel="noopener noreferrer">
              {item.title}
            </a>
          ) : (
            <span>{item.title}</span>
          )}
          <span className="muted">
            #{item.number} by {item.author}, updated {formatAgo(item.updatedAt, now)}
          </span>
          <Scanned at={scanned.get(repo) ?? ''} now={now} />
        </li>
      ))}
      {unavailable}
    </Panel>
  );
}

/** Read-only housekeeping report: old runs, stale PRs/issues and a branch protection audit per repo. */
export function HousekeepingView({ baseUrl = '', now }: { baseUrl?: string; now: number }) {
  const [page, setPage] = useState<Page>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** After Retry the clicked button is replaced: focus the heading once the reload settled. */
  const focusRef = useRef<{ needsReload: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    setPage({ status: 'loading' });
    fetchHousekeeping(baseUrl).then(
      (data) => live && setPage({ status: 'ok', data }),
      (err: unknown) => live && setPage({ status: 'error', reason: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      live = false;
    };
  }, [baseUrl, attempt]);

  useEffect(() => {
    const f = focusRef.current;
    if (!f) return;
    if (page.status === 'loading') {
      f.needsReload = false;
      return;
    }
    if (f.needsReload) return;
    headingRef.current?.focus();
    focusRef.current = null;
  }, [page]);

  const rows = page.status === 'ok' ? page.data.repos : [];
  const newest = rows.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), '');

  const runs = rows
    .map((r) => ({ r, s: r.runs }))
    .filter(({ s }) => s.status === 'unavailable' || s.oldCount > 0)
    .sort((a, b) => (b.s.status === 'ok' ? b.s.oldCount : -1) - (a.s.status === 'ok' ? a.s.oldCount : -1) || byName(a.r.repo, b.r.repo));
  const runTotal = runs.reduce((n, { s }) => n + (s.status === 'ok' ? s.oldCount : 0), 0);

  const prot = rows
    .map((r) => ({ r, s: r.protection }))
    .filter(({ s }) => s.status === 'unavailable' || s.findings.length > 0)
    .sort((a, b) => Number(b.s.status === 'ok') - Number(a.s.status === 'ok') || byName(a.r.repo, b.r.repo));

  return (
    <main className="view view-housekeeping" aria-label="Housekeeping">
      <section className="panel" aria-labelledby="hk-h">
        <h2 id="hk-h" ref={headingRef} tabIndex={-1}>
          Housekeeping
        </h2>
        <div aria-live="polite">
          {page.status === 'loading' && (
            <p className="empty empty-loading" role="status">
              Loading housekeeping…
            </p>
          )}
          {page.status === 'error' && (
            <div role="alert">
              <p className="error-text">Could not load housekeeping: {page.reason}</p>
              <div className="panel-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    focusRef.current = { needsReload: true };
                    setAttempt((n) => n + 1);
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {page.status === 'ok' && rows.length === 0 && <p className="empty">No data yet. Run the agent once.</p>}
        </div>
        {page.status === 'ok' && rows.length > 0 && (
          <p className="muted">
            Last scanned {formatAgo(newest, now)} · read-only: gh-maintainer does not change anything here.
          </p>
        )}
      </section>
      {page.status === 'ok' && rows.length > 0 && (
        <>
          <Panel id="hk-runs" title="Old workflow runs" total={runTotal > 0 ? count(runTotal, 'run', 'runs') : undefined} empty={runs.length === 0}>
            {runs.map(({ r, s }) =>
              s.status === 'unavailable' ? (
                <Unavailable key={r.repo} repo={r.repo} reason={s.reason} at={r.updatedAt} now={now} />
              ) : (
                <li key={r.repo}>
                  <span className="val-mono">{r.repo}</span>
                  <span>{count(s.oldCount, 'run', 'runs')}</span>
                  {s.oldestAt && <span className="muted">oldest {formatAgo(s.oldestAt, now)}</span>}
                  <Scanned at={r.updatedAt} now={now} />
                </li>
              ),
            )}
          </Panel>
          {itemsPanel(rows, 'prs', 'hk-prs', 'Stale pull requests', 'PR', 'PRs', now)}
          {itemsPanel(rows, 'issues', 'hk-issues', 'Stale issues', 'issue', 'issues', now)}
          <Panel id="hk-prot" title="Branch protection" note={`${prot.filter(({ s }) => s.status === 'ok').length} of ${count(rows.length, 'repo', 'repos')} ${rows.length === 1 ? 'has' : 'have'} findings`} empty={prot.length === 0}>
            {prot.map(({ r, s }) =>
              s.status === 'unavailable' ? (
                <Unavailable key={r.repo} repo={r.repo} reason={s.reason} at={r.updatedAt} now={now} />
              ) : (
                <li key={r.repo}>
                  <span className="val-mono">{r.repo}</span>
                  <span className="muted">{s.branch}</span>
                  <span>{s.findings.map((f) => FINDING[f] ?? f).join(', ')}</span>
                  <Scanned at={r.updatedAt} now={now} />
                </li>
              ),
            )}
          </Panel>
        </>
      )}
    </main>
  );
}
