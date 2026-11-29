import type { RepoRow } from '@ghm/core';
import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';

const TONE: Record<string, string> = { ok: 'ok', pending: 'pending', failing: 'bad', error: 'bad', skipped: 'skipped' };

/** Grid width of the city: about square, 4..12 blocks wide. */
export function cityCols(n: number): number {
  return Math.min(12, Math.max(4, Math.ceil(Math.sqrt(n))));
}

const reducedMotion = (): boolean => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

/** Custom properties on style objects. */
type Vars = CSSProperties & Record<`--${string}`, string | number>;

/** Repos as an isometric city: one block per repo, its height and colour by status. */
export function RepoTiles({ repos }: { repos: Record<string, RepoRow> }) {
  const list = Object.values(repos).sort((a, b) => a.name.localeCompare(b.name));
  const bad = list.filter((r) => r.status === 'failing' || r.status === 'error').length;
  const pending = list.filter((r) => r.status === 'pending').length;
  const ok = list.filter((r) => r.status === 'ok').length;
  const [focused, setFocused] = useState<RepoRow | null>(null);
  const [tilt, setTilt] = useState({ x: 0, y: 0 });
  const stage = useRef<HTMLDivElement>(null);

  const cols = cityCols(list.length);
  const rows = Math.max(cols, Math.ceil(list.length / cols));
  const filler = rows * cols - list.length;

  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.pointerType !== 'mouse' || reducedMotion() || !stage.current) return;
    const box = stage.current.getBoundingClientRect();
    setTilt({ x: ((e.clientX - box.left) / box.width - 0.5) * 2, y: ((e.clientY - box.top) / box.height - 0.5) * 2 });
  };

  // Show the live row (status may have changed since it was focused).
  const shown = focused && repos[focused.name] ? repos[focused.name]! : null;
  const leave = (name: string) => setFocused((cur) => (cur?.name === name ? null : cur));

  return (
    <section className="panel panel-repos" aria-labelledby="repos-h">
      <h2 id="repos-h">
        Repos <span className="count">{list.length}</span>
        {bad > 0 && <span className="count count-bad">{bad} failing</span>}
        {pending > 0 && <span className="count count-pending">{pending} pending</span>}
      </h2>
      {list.length === 0 ? (
        <p className="empty">No repos seen yet.</p>
      ) : (
        <>
          <div className="stage" ref={stage} onPointerMove={onPointerMove} onPointerLeave={() => setTilt({ x: 0, y: 0 })}>
            <ul className="city" style={{ '--cols': cols, '--rows': rows, '--tx': tilt.x, '--ty': tilt.y } as Vars}>
              {list.map((r, i) => {
                const label = `${r.name}: ${r.status}${r.message ? ` (${r.message})` : ''}`;
                return (
                  <li
                    key={r.name}
                    className={`tile tile-${TONE[r.status] ?? 'other'}`}
                    style={{ '--i': i } as Vars}
                    title={label}
                    aria-label={label}
                    tabIndex={0}
                    onPointerEnter={() => setFocused(r)}
                    onPointerLeave={() => leave(r.name)}
                    onFocus={() => setFocused(r)}
                    onBlur={() => leave(r.name)}
                  >
                    <span className="face face-top" aria-hidden="true" />
                    <span className="face face-s" aria-hidden="true" />
                    <span className="face face-e" aria-hidden="true" />
                  </li>
                );
              })}
              {Array.from({ length: filler }, (_, i) => (
                <li key={`empty-${i}`} className="tile tile-empty" aria-hidden="true" />
              ))}
            </ul>
          </div>
          <p className="city-caption" aria-hidden="true">
            {shown ? (
              <>
                <span className={`caption-dot caption-${TONE[shown.status] ?? 'other'}`} />
                <span className="caption-name">{shown.name}</span>
                <span className="muted">
                  {shown.status}
                  {shown.message ? `: ${shown.message}` : ''}
                </span>
              </>
            ) : (
              <span className="muted">
                {ok} healthy{pending > 0 ? `, ${pending} pending` : ''}
                {bad > 0 ? `, ${bad} failing` : ''}. Point at a block for details.
              </span>
            )}
          </p>
        </>
      )}
    </section>
  );
}
