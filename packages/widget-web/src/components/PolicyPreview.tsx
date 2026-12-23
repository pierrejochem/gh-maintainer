import type { Config, PreviewPr, PreviewResponse, PreviewVerdict } from '@ghm/core';
import { useId, useRef, useState } from 'react';
import { postPreview } from '../api.js';
import { safeHref } from '../url.js';

type Dependabot = Config['dependabot'];

/** Result groups in display order. */
const GROUPS: { verdict: PreviewVerdict; title: string }[] = [
  { verdict: 'merge', title: 'Would merge' },
  { verdict: 'wait', title: 'Would wait' },
  { verdict: 'approve', title: 'Needs approval' },
  { verdict: 'stuck', title: 'Stuck' },
];

/** The editable part of the policy; the rest (merge method, conflict ladder) is sent unchanged. */
function editable(d: Dependabot): Record<string, unknown> {
  return { autoMergeTypes: d.autoMergeTypes, commitBumps: d.commitBumps ?? [], minReleaseAgeHours: d.minReleaseAgeHours ?? 0, overrides: d.overrides ?? [] };
}

const label = (verdict: string, reason?: string): string => (reason ? `${verdict} (${reason})` : verdict);

function PrRow({ p }: { p: PreviewPr }) {
  const href = safeHref(p.url);
  // `current` is absent when the live config is unreadable: nothing to compare with.
  const changed = p.current !== undefined && (p.current !== p.verdict || p.currentReason !== p.reason);
  const title = `#${p.pr} ${p.title}`;
  return (
    <li className={changed ? 'preview-pr preview-changed' : 'preview-pr'}>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" title={title}>
          {p.title}
        </a>
      ) : (
        <span title={title}>{p.title}</span>
      )}
      <span className="muted preview-num">#{p.pr}</span>
      {p.reason && <span className="chip chip-neutral">{p.reason}</span>}
      {changed && p.current !== undefined && <span className="preview-now">now: {label(p.current, p.currentReason)}</span>}
      {p.verdict === 'stuck' && <span className="muted preview-note">policy cannot change this</span>}
    </li>
  );
}

function Results({ data }: { data: PreviewResponse }) {
  const prs = data.repos.flatMap((r) => r.prs.map((p) => ({ ...p, title: data.repos.length > 1 ? `${r.repo}: ${p.title}` : p.title })));
  if (prs.length === 0) return <p className="muted panel-hint">No open Dependabot PRs to evaluate.</p>;
  const compared = prs.some((p) => p.current !== undefined);
  return (
    <div className="preview-results">
      {GROUPS.map((g) => {
        const rows = prs.filter((p) => p.verdict === g.verdict);
        if (rows.length === 0) return null;
        return (
          <section key={g.verdict} className="preview-group" aria-label={g.title}>
            <h3>
              {g.title} <span className="count">{rows.length}</span>
            </h3>
            <ul className="preview-list">
              {rows.map((p) => (
                <PrRow key={`${p.url}`} p={p} />
              ))}
            </ul>
          </section>
        );
      })}
      <p className="muted panel-hint">
        {data.cached ? 'From cached PR data. ' : ''}
        {data.truncated ? 'Result cut short by the repository or PR limit. ' : ''}
        {compared ? 'Highlighted rows differ from the live config.' : 'The live config could not be read, so nothing is compared with it.'}
      </p>
    </div>
  );
}

type Run = { status: 'idle' } | { status: 'busy' } | { status: 'error'; reason: string; issues: string[] } | { status: 'done'; data: PreviewResponse };

/** "Try a policy": evaluate a candidate Dependabot policy against the live open PRs. Read-only. */
export function PolicyPreview({ dependabot, baseUrl = '' }: { dependabot: Dependabot; baseUrl?: string }) {
  const id = useId();
  const [text, setText] = useState(() => JSON.stringify(editable(dependabot), null, 2));
  const [repo, setRepo] = useState('');
  const [run, setRun] = useState<Run>({ status: 'idle' });

  /** Set synchronously: two clicks in one tick cannot both post. aria-disabled (not disabled) keeps focus on the button. */
  const posting = useRef(false);

  const submit = async (): Promise<void> => {
    if (posting.current) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setRun({ status: 'error', reason: 'The policy is not valid JSON.', issues: [] });
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setRun({ status: 'error', reason: 'The policy must be a JSON object.', issues: [] });
      return;
    }
    posting.current = true;
    setRun({ status: 'busy' });
    const r = await postPreview({ ...dependabot, ...parsed }, repo.trim() === '' ? undefined : repo.trim(), { baseUrl });
    posting.current = false;
    setRun(r.ok ? { status: 'done', data: r.data } : { status: 'error', reason: r.reason, issues: r.issues });
  };

  return (
    <section className="panel panel-preview" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>Try a policy</h2>
      <p id={`${id}-hint`} className="muted panel-hint">
        Edit the rules and see what the agent would do with the open Dependabot PRs. Nothing is saved or merged.
      </p>
      <label className="preview-label" htmlFor={`${id}-policy`}>
        Policy (JSON)
      </label>
      <textarea id={`${id}-policy`} className="preview-policy" aria-describedby={`${id}-hint`} spellCheck={false} rows={10} value={text} onChange={(e) => setText(e.target.value)} />
      <label className="preview-label" htmlFor={`${id}-repo`}>
        Repository (optional)
      </label>
      <input id={`${id}-repo`} className="preview-repo" type="text" placeholder="all repositories with open PRs" value={repo} onChange={(e) => setRepo(e.target.value)} />
      <div className="panel-actions">
        <button type="button" className="btn" aria-disabled={run.status === 'busy'} onClick={() => void submit()}>
          {run.status === 'busy' ? 'Evaluating…' : 'Preview'}
        </button>
      </div>
      {run.status === 'error' && (
        <div role="alert" className="error-text preview-error">
          <p>{run.reason}</p>
          {run.issues.length > 0 && (
            <ul>
              {run.issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {/* Mounted before the first run: a live region that appears together with its text is often not announced. */}
      <div aria-live="polite" data-testid="preview-live">
        {run.status === 'done' && <Results data={run.data} />}
      </div>
    </section>
  );
}
