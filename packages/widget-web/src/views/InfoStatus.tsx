import type { InfoState } from '../useInfo.js';

/** Loading and error states shared by the views that read GET /info. */
export function InfoStatus({ state, retry }: { state: Exclude<InfoState, { status: 'ok' }>; retry: () => void }) {
  if (state.status === 'loading') {
    return (
      <p className="empty empty-loading" role="status">
        Loading server info…
      </p>
    );
  }
  return (
    <section className="panel panel-error" aria-labelledby="info-error-h" role="alert">
      <h2 id="info-error-h">Could not load server info</h2>
      <p className="error-text">{state.reason}</p>
      <div className="panel-actions">
        <button type="button" className="btn" onClick={retry}>
          Retry
        </button>
      </div>
    </section>
  );
}
