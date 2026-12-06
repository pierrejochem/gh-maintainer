import type { ConflictRow } from '@ghm/core';
import { ladderText } from '../format.js';
import { safeHref } from '../url.js';

/** Files listed per PR before "+N more". */
const FILES_SHOWN = 20;

function Files({ c }: { c: ConflictRow }) {
  if (c.state === 'behind') return null;
  if (c.files === null) return <p className="conflict-files-error" title={c.filesError}>file list unavailable</p>;
  if (c.files.length === 0) return null;
  const rest = c.files.length - FILES_SHOWN;
  const plus = c.filesTruncated ? '+' : '';
  return (
    <details className="conflict-files">
      <summary>
        {c.files.length}
        {plus} files
      </summary>
      <ul>
        {c.files.slice(0, FILES_SHOWN).map((f) => (
          <li key={f} title={f}>
            {f}
          </li>
        ))}
      </ul>
      {rest > 0 && <p className="conflict-files-more">{`+${rest}${plus} more`}</p>}
    </details>
  );
}

/** Dependabot PRs stuck on a conflict or an out-of-date base, with their ladder step. Hidden when none. */
export function ConflictsPanel({ conflicts, now }: { conflicts: Record<string, ConflictRow>; now: number }) {
  const rows = Object.values(conflicts).sort((a, b) => a.stuckSince.localeCompare(b.stuckSince) || a.id.localeCompare(b.id));
  if (rows.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="conflicts-h">
      <h2 id="conflicts-h">
        Conflicts <span className="count count-pending">{rows.length}</span>
      </h2>
      <ul className="conflicts">
        {rows.map((c) => {
          const href = safeHref(c.url);
          const label = `${c.repo}#${c.pr} ${c.title}`;
          return (
            <li key={c.id} className="conflict">
              <div className="conflict-head">
                <span className={`chip chip-${c.state}`} title={c.state === 'dirty' ? 'Merge conflict' : 'Out of date with the base branch'}>
                  {c.state === 'dirty' ? 'conflict' : 'behind'}
                </span>
                {href ? (
                  <a className="conflict-title" href={href} target="_blank" rel="noopener noreferrer" title={label}>
                    {label}
                  </a>
                ) : (
                  <span className="conflict-title" title={label}>
                    {label}
                  </span>
                )}
              </div>
              <p className="conflict-ladder">{ladderText(c, now)}</p>
              {c.step === 3 && (
                <a className="btn conflict-fix" href={`#/fix/${encodeURIComponent(c.repo)}/${c.pr}`} aria-label={`Fix ${c.repo}#${c.pr} manually`}>
                  Fix manually
                </a>
              )}
              <Files c={c} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
