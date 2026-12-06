import type { Approval } from '@ghm/core';
import { useState } from 'react';
import { safeHref } from '../url.js';
import { approve as apiApprove, reject as apiReject, type ActionResult } from '../api.js';

export interface ApprovalQueueProps {
  approvals: Approval[];
  /** Status server origin ('' = same origin). */
  baseUrl?: string;
}

const REASON_LABEL: Record<Approval['reason'], string> = { major: 'major', 'manual-fix': 'manual fix', 'conflict-fix': 'conflict fix' };
const REASON_TITLE: Record<Approval['reason'], string> = {
  major: 'Major version bump',
  'manual-fix': 'Commits by a person',
  'conflict-fix': 'Merge conflicts resolved by the agent',
};

function ApprovalItem({ a, baseUrl }: { a: Approval; baseUrl: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');

  const run = async (call: () => Promise<ActionResult>): Promise<void> => {
    setBusy(true);
    setError(null);
    const res = await call();
    // On success the server publishes pr.merged / approval.rejected and the item disappears;
    // keep the buttons disabled until then.
    if (!res.ok) {
      setError(res.reason);
      setBusy(false);
    }
  };

  const label = `${a.repo}#${a.pr}`;
  const href = safeHref(a.url);
  return (
    <li className="approval">
      <div className="approval-head">
        <span className={`chip chip-${a.reason}`} title={REASON_TITLE[a.reason]}>
          {REASON_LABEL[a.reason]}
        </span>
        <span className="approval-title" title={a.title}>
          {a.title}
        </span>
      </div>
      <div className="approval-actions">
        {href ? (
          <a className="pr-link" href={href} target="_blank" rel="noopener noreferrer">
            {label}
          </a>
        ) : (
          <span className="pr-link">{label}</span>
        )}
        {rejecting ? (
          <form
            className="reject-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              const r = reason.trim();
              void run(() => apiReject(a.id, r === '' ? undefined : r, { baseUrl }));
            }}
          >
            <input
              aria-label={`Reject reason for ${label} (optional)`}
              placeholder="reason (optional)"
              maxLength={500}
              value={reason}
              disabled={busy}
              onChange={(ev) => setReason(ev.target.value)}
            />
            <button type="submit" className="btn btn-danger" disabled={busy} aria-label={`Confirm reject ${label}`}>
              Reject
            </button>
            <button type="button" className="btn" disabled={busy} aria-label={`Cancel reject ${label}`} onClick={() => setRejecting(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            <button type="button" className="btn btn-ok" disabled={busy} aria-label={`Approve ${label}`} onClick={() => void run(() => apiApprove(a.id, { baseUrl }))}>
              Approve
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              aria-label={`Reject ${label}`}
              onClick={() => {
                setError(null);
                setRejecting(true);
              }}
            >
              Reject
            </button>
          </>
        )}
      </div>
      {error !== null && (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

export function ApprovalQueue({ approvals, baseUrl = '' }: ApprovalQueueProps) {
  return (
    <section className="panel" aria-labelledby="approvals-h">
      <h2 id="approvals-h">
        Approvals <span className="count">{approvals.length}</span>
      </h2>
      {approvals.length === 0 ? (
        <p className="empty">No approvals waiting.</p>
      ) : (
        <ul className="approvals">
          {approvals.map((a) => (
            <ApprovalItem key={a.id} a={a} baseUrl={baseUrl} />
          ))}
        </ul>
      )}
    </section>
  );
}
