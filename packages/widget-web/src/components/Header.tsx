import type { RunRow } from '@ghm/core';
import { formatAge } from '../format.js';

export interface HeaderProps {
  run: RunRow | null;
  /** null = unknown (loaded mid-run). */
  reposDone: number | null;
  dryRun: boolean;
  /** undefined while the first connection is pending. */
  connected: boolean | undefined;
  now: number;
}

function agentState(run: RunRow | null, reposDone: number | null): { text: string; tone: 'idle' | 'running' | 'error' } {
  if (!run) return { text: 'idle · no runs yet', tone: 'idle' };
  switch (run.status) {
    case 'running':
      // The total repo count is not known up front, so only the done count is shown.
      if (reposDone === null) return { text: 'running', tone: 'running' };
      return { text: `running · ${reposDone} ${reposDone === 1 ? 'repo' : 'repos'} done`, tone: 'running' };
    case 'finished':
      return { text: 'idle', tone: 'idle' };
    case 'aborted':
      return { text: 'error · last run aborted', tone: 'error' };
    default:
      return { text: 'error · last run failed', tone: 'error' };
  }
}

export function Header({ run, reposDone, dryRun, connected, now }: HeaderProps) {
  const state = agentState(run, reposDone);
  return (
    <header className="header">
      <div className="header-row">
        <h1>gh-maintainer</h1>
        {dryRun && (
          <span className="badge badge-dry" title="Dry run: the agent only reports what it would do">
            DRY-RUN
          </span>
        )}
        <span className={`conn conn-${connected === false ? 'off' : connected ? 'on' : 'wait'}`} role="status" aria-live="polite">
          {connected === false ? 'offline · reconnecting' : connected ? 'live' : 'connecting'}
        </span>
      </div>
      <div className="header-row header-sub">
        <span className={`agent agent-${state.tone}`} aria-label={`Agent state: ${state.text}`}>
          <span className="dot" aria-hidden="true" />
          {state.text}
        </span>
        {run && (
          <span className="muted" title={`Last run started ${new Date(run.startedAt).toLocaleString()}`}>
            last run {formatAge(run.startedAt, now)} ago
          </span>
        )}
      </div>
    </header>
  );
}
