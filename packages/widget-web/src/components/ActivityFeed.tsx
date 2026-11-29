import type { StoredEvent } from '@ghm/core';
import { describeEvent, formatTime } from '../format.js';

/** Node colour of a feed line. */
export function tone(type: string): string {
  if (type === 'repo.error' || type === 'pr.fix_failed' || type === 'run.rate_limited') return 'bad';
  if (type === 'approval.requested' || type === 'finding.new') return 'warn';
  if (type === 'pr.merged' || type === 'pr.fix_pushed' || type === 'finding.resolved') return 'good';
  return 'plain';
}

export function ActivityFeed({ feed }: { feed: StoredEvent[] }) {
  return (
    <section className="panel panel-feed" aria-labelledby="feed-h">
      <h2 id="feed-h">Activity</h2>
      {feed.length === 0 ? (
        <p className="empty">Waiting for events…</p>
      ) : (
        <ol className="feed" aria-live="polite" aria-relevant="additions">
          {feed.map((e) => {
            const summary = describeEvent(e);
            return (
              <li key={e.id} className={`feed-line feed-${tone(e.type)}`} title={`${e.ts} ${e.repo ?? ''} ${e.type}: ${summary}`}>
                <span className="feed-node" aria-hidden="true" />
                <time dateTime={e.ts}>{formatTime(e.ts)}</time>
                <span className="feed-repo">{e.repo ?? '—'}</span>
                <span className="feed-text">{summary}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
