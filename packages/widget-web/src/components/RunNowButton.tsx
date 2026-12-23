import { useState } from 'react';
import { postRunNow } from '../api.js';

type Outcome = { kind: 'ok'; job: string } | { kind: 'error'; reason: string } | null;

/** Starts an agent run now. Rendered only when /info reports `capabilities.runNow`. */
export function RunNowButton({ baseUrl = '' }: { baseUrl?: string }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const click = async (): Promise<void> => {
    setBusy(true);
    setOutcome(null);
    const res = await postRunNow({ baseUrl });
    // The run.requested event arrives over SSE and shows in the activity feed.
    setOutcome(res.ok ? { kind: 'ok', job: res.job } : { kind: 'error', reason: res.reason });
    setBusy(false);
  };

  return (
    <div className="run-now">
      <button type="button" className="btn" disabled={busy} onClick={() => void click()}>
        {busy ? 'Starting…' : 'Run now'}
      </button>
      {outcome?.kind === 'ok' && <span role="status">Run started: job {outcome.job}</span>}
      {outcome?.kind === 'error' && (
        <span role="alert" className="run-now-error">
          {outcome.reason}
        </span>
      )}
    </div>
  );
}
