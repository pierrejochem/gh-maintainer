import { useState } from 'react';
import { postRunNow } from '../api.js';

type Outcome = { kind: 'ok'; job: string } | { kind: 'error'; reason: string } | null;

/** Starts an agent run now. Rendered only when /info reports `capabilities.runNow`. */
export function RunNowButton({ baseUrl = '' }: { baseUrl?: string }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const click = async (): Promise<void> => {
    // aria-disabled keeps focus on the button while busy (`disabled` would drop it), so the click itself is guarded.
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    const res = await postRunNow({ baseUrl });
    // The run.requested event arrives over SSE and shows in the activity feed.
    setOutcome(res.ok ? { kind: 'ok', job: res.job } : { kind: 'error', reason: res.reason });
    setBusy(false);
  };

  return (
    <div className="run-now">
      <button type="button" className="btn" aria-disabled={busy} onClick={() => void click()}>
        {busy ? 'Starting…' : 'Run now'}
      </button>
      {/* Live regions are mounted empty and filled later: a region that appears with its text is often not announced. */}
      <span role="status">{outcome?.kind === 'ok' ? `Run started: job ${outcome.job}` : ''}</span>
      <span role="alert" className="run-now-error">
        {outcome?.kind === 'error' ? outcome.reason : ''}
      </span>
    </div>
  );
}
