import type { RepoRow } from '@ghm/core';

const TONE: Record<string, string> = { ok: 'ok', pending: 'pending', failing: 'bad', error: 'bad' };

export function RepoTiles({ repos }: { repos: Record<string, RepoRow> }) {
  const list = Object.values(repos).sort((a, b) => a.name.localeCompare(b.name));
  const bad = list.filter((r) => r.status === 'failing' || r.status === 'error').length;
  const pending = list.filter((r) => r.status === 'pending').length;
  return (
    <section className="panel" aria-labelledby="repos-h">
      <h2 id="repos-h">
        Repos <span className="count">{list.length}</span>
        {bad > 0 && <span className="count count-bad">{bad} failing</span>}
        {pending > 0 && <span className="count count-pending">{pending} pending</span>}
      </h2>
      {list.length === 0 ? (
        <p className="empty">No repos seen yet.</p>
      ) : (
        <ul className="tiles">
          {list.map((r) => {
            const label = `${r.name}: ${r.status}${r.message ? ` (${r.message})` : ''}`;
            return (
              <li key={r.name} className={`tile tile-${TONE[r.status] ?? 'other'}`} title={label} aria-label={label} tabIndex={0}>
                {r.status === 'failing' || r.status === 'error' ? '!' : r.status === 'pending' ? '…' : ''}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
