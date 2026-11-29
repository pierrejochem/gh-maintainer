/** The gh-maintainer logo mark; while `running`, a dot travels around the ring. */
export function Mark({ running = false, large = false }: { running?: boolean; large?: boolean }) {
  return (
    <span className={`mark${large ? ' mark-lg' : ''}${running ? ' mark-running' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 64 64" width="28" height="28">
        <g fill="none" stroke="currentColor" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round">
          <path className="mark-ring" d="M51.32 26.82A20 20 0 1 1 37.18 12.68" />
          <path d="M32 32L40.66 27" />
        </g>
        <g fill="currentColor">
          <circle cx="37.18" cy="12.68" r="6.5" />
          <circle cx="46.14" cy="46.14" r="6.5" />
          <circle cx="12.68" cy="37.18" r="6.5" />
          <circle cx="32" cy="32" r="5.5" />
        </g>
        {running && (
          <circle className="mark-traveller" r="4.2">
            <animateMotion dur="2.4s" repeatCount="indefinite" path="M37.18 12.68A20 20 0 1 0 51.32 26.82" />
          </circle>
        )}
      </svg>
    </span>
  );
}

/** "gh-maintainer" with the accent hyphen. */
export function Wordmark() {
  return (
    <>
      gh<span className="wordmark-hyphen">-</span>maintainer
    </>
  );
}
