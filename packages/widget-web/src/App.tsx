import { useEffect, useState } from 'react';
import { connect, fetchInfo } from './api.js';
import { ActivityFeed } from './components/ActivityFeed.js';
import { ApprovalQueue } from './components/ApprovalQueue.js';
import { ConflictsPanel } from './components/ConflictsPanel.js';
import { Header } from './components/Header.js';
import { RunNowButton } from './components/RunNowButton.js';
import { RepoTiles } from './components/RepoTiles.js';
import { SecurityPanel } from './components/SecurityPanel.js';
import { useFixTarget, useRoute } from './route.js';
import { emptyState, type UiState } from './state.js';
import { AboutView } from './views/AboutView.js';
import { ConfigView } from './views/ConfigView.js';
import { FixView } from './views/FixView.js';
import { HousekeepingView } from './views/HousekeepingView.js';
import { RunsView } from './views/RunsView.js';

/** Re-render every `ms` so relative times stay current. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function App({ baseUrl = '' }: { baseUrl?: string }) {
  // App owns the live state, so the SSE connection survives switching views.
  const [state, setState] = useState<UiState>(emptyState);
  const [connected, setConnected] = useState<boolean | undefined>(undefined);
  const now = useNow(15_000);
  const route = useRoute();
  const fix = useFixTarget();

  // Optional server features (Run now). Failure or an older server: everything stays off.
  const [runNow, setRunNow] = useState(false);
  useEffect(() => {
    let live = true;
    void fetchInfo(baseUrl).then((r) => {
      if (live) setRunNow(r.ok && r.info.capabilities?.runNow === true);
    });
    return () => {
      live = false;
    };
  }, [baseUrl]);

  useEffect(() => connect(baseUrl, setState, { onConnectionChange: setConnected }), [baseUrl]);

  return (
    <div className="app">
      <Header run={state.run} reposDone={state.reposDone?.length ?? null} dryRun={state.dryRun} connected={connected} now={now} route={route} />
      {route === 'config' ? (
        <ConfigView baseUrl={baseUrl} />
      ) : route === 'fix' && fix ? (
        <FixView key={`${fix.repo}#${fix.pr}`} repo={fix.repo} pr={fix.pr} conflict={state.conflicts[`${fix.repo}#${fix.pr}`]} baseUrl={baseUrl} />
      ) : route === 'runs' ? (
        <RunsView baseUrl={baseUrl} now={now} />
      ) : route === 'housekeeping' ? (
        <HousekeepingView baseUrl={baseUrl} now={now} />
      ) : route === 'about' ? (
        <AboutView baseUrl={baseUrl} now={now} />
      ) : (
        <>
          {runNow && <RunNowButton baseUrl={baseUrl} />}
          <main className="main">
            <ApprovalQueue approvals={state.approvals} baseUrl={baseUrl} />
            <ConflictsPanel conflicts={state.conflicts} now={now} />
            <RepoTiles repos={state.repos} />
            <SecurityPanel findings={state.findings} />
            <ActivityFeed feed={state.feed} now={now} />
          </main>
        </>
      )}
    </div>
  );
}
