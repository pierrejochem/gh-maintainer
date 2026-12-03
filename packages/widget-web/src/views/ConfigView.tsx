import type { Config } from '@ghm/core';
import type { ReactNode } from 'react';
import { useInfo } from '../useInfo.js';
import { InfoStatus } from './InfoStatus.js';

const MERGE_METHODS: Record<string, string> = { squash: 'Squash', merge: 'Merge commit', rebase: 'Rebase' };

type Override = Config['dependabot']['overrides'][number];

/** `repo · dependency → patch, minor · 72h`; omitted fields are left out. */
function describeOverride(o: Override): string {
  const match = [o.repo, o.dependency].filter((x) => x !== undefined).join(' · ');
  const rules = [
    o.autoMergeTypes === undefined ? null : o.autoMergeTypes.length === 0 ? 'approve all' : o.autoMergeTypes.join(', '),
    o.minReleaseAgeHours === undefined ? null : `${o.minReleaseAgeHours}h`,
  ].filter((x) => x !== null);
  return rules.length > 0 ? `${match} → ${rules.join(' · ')}` : match;
}

export const CONFIG_DOCS_URL = 'https://pierrejochem.github.io/gh-maintainer/reference/configuration/';

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="kv-row">
      <dt>
        <span className="kv-label">{label}</span>
        {hint && <span className="kv-hint">{hint}</span>}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function Chips({ items, mono = false, empty }: { items: string[]; mono?: boolean; empty: string }) {
  if (items.length === 0) return <span className="muted">{empty}</span>;
  return (
    <ul className="chips">
      {items.map((it) => (
        <li key={it} className={`chip ${mono ? 'chip-mono' : 'chip-neutral'}`}>
          {it}
        </li>
      ))}
    </ul>
  );
}

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="panel" aria-labelledby={`cfg-${id}-h`}>
      <h2 id={`cfg-${id}-h`}>{title}</h2>
      <dl className="kv">{children}</dl>
    </section>
  );
}

function ConfigPanels({ config }: { config: Config }) {
  const { owner, dryRun, repos, dependabot, branches, fixer, security } = config;
  return (
    <>
      <Group id="general" title="General">
        <Row label="Owner" hint="GitHub user or organization the agent maintains.">
          <span className="val val-mono">{owner}</span>
        </Row>
        <Row label="Mode" hint={dryRun ? 'Only reports what it would do: nothing is merged, pushed or deleted.' : 'Merges, pushes fixes and deletes branches.'}>
          {dryRun ? (
            <span className="badge badge-dry">DRY-RUN</span>
          ) : (
            <span className="badge badge-live">Live</span>
          )}
        </Row>
      </Group>

      <Group id="repos" title="Repositories">
        <Row label="Included" hint="Repositories the agent scans.">
          {repos.include.length === 0 ? <span className="val">All repositories of {owner}</span> : <Chips items={repos.include} mono empty="" />}
        </Row>
        <Row label="Excluded" hint="Never touched, even when included.">
          <Chips items={repos.exclude} mono empty="None" />
        </Row>
      </Group>

      <Group id="dependabot" title="Dependabot">
        <Row label="Auto-merged updates" hint="Merged once checks pass. Major bumps and AI fixes always need your approval.">
          <Chips items={dependabot.autoMergeTypes} empty="None: every update needs approval" />
        </Row>
        <Row label="Git-commit bumps" hint="Dependencies whose commit bumps (from `abc1234` to `def5678`) are merged once checks pass, like a patch.">
          {/* Older agents do not send commitBumps. */}
          <Chips items={dependabot.commitBumps ?? []} mono empty="None: commit bumps need approval" />
        </Row>
        <Row label="Minimum release age" hint="An update younger than this (counted from when Dependabot opened the PR) waits before it is merged.">
          {/* Older agents do not send minReleaseAgeHours. */}
          <span className="val">{dependabot.minReleaseAgeHours ? plural(dependabot.minReleaseAgeHours, 'hour') : 'No wait'}</span>
        </Row>
        <Row label="Overrides" hint="Per-repository or per-dependency rules. Each setting comes from the first matching entry that sets it; unset settings use the rules above.">
          <Chips items={(dependabot.overrides ?? []).map(describeOverride)} mono empty="None: global rules apply everywhere" />
        </Row>
        <Row label="Merge method" hint="How auto-merged Dependabot PRs are merged.">
          <span className="val">{MERGE_METHODS[dependabot.mergeMethod] ?? 'Squash'}</span>
        </Row>
        {/* Older agents do not send conflicts. */}
        {dependabot.conflicts && (
          <Row label="Stuck PRs" hint="Conflicted or out-of-date PRs: @dependabot rebase, then recreate, then an AI conflict fix that waits for your approval. Times count from when the PR got stuck.">
            <span className="val">
              {dependabot.conflicts.enabled
                ? `rebase at once · recreate after ${plural(dependabot.conflicts.recreateAfterHours, 'hour')} · AI fix after ${plural(dependabot.conflicts.fixAfterHours, 'hour')}`
                : 'rebase only'}
            </span>
          </Row>
        )}
      </Group>

      <Group id="branches" title="Stale branches">
        <Row label="Delete after" hint="Branches with no open PR and no commit for this long are deleted. Branches whose PR was merged go right away.">
          <span className="val">{plural(branches.staleDays, 'day')}</span>
        </Row>
        <Row label="Always kept" hint="Never deleted. Glob patterns, such as release/*.">
          <Chips items={branches.keep} mono empty="None" />
        </Row>
      </Group>

      <Group id="fixer" title="Fixer">
        <Row label="AI fixer" hint={fixer.enabled ? 'Tries to fix failing Dependabot PRs; every fix waits for your approval.' : 'Failing Dependabot PRs stay pending.'}>
          {fixer.enabled ? <span className="chip chip-on">Enabled</span> : <span className="chip chip-off">Disabled</span>}
        </Row>
        <Row label="Time limit" hint="Per fix attempt.">
          <span className="val">{plural(fixer.timeoutMinutes, 'minute')}</span>
        </Row>
        <Row label="Max turns" hint="Agent steps per attempt.">
          <span className="val">{fixer.maxTurns}</span>
        </Row>
        <Row label="Cooldown" hint="Before the same PR is tried again.">
          <span className="val">{plural(fixer.cooldownHours, 'hour')}</span>
        </Row>
        <Row label="Repositories" hint="A fixer push runs the PR's CI with your Actions secrets.">
          {fixer.repos === undefined ? <span className="val">All repositories</span> : <Chips items={fixer.repos} mono empty="None" />}
        </Row>
      </Group>

      <Group id="security" title="Security">
        <Row label="Local scan interval" hint="How often each repository gets a local scan (gitleaks, OSV, Trivy).">
          <span className="val">every {plural(security.localScanIntervalHours, 'hour')}</span>
        </Row>
      </Group>
    </>
  );
}

/** Read-only view of the agent config, from GET /info. */
export function ConfigView({ baseUrl = '' }: { baseUrl?: string }) {
  const { state, retry } = useInfo(baseUrl);
  return (
    <main className="view view-config" aria-label="Agent config">
      {state.status !== 'ok' ? (
        <InfoStatus state={state} retry={retry} />
      ) : state.info.config ? (
        <ConfigPanels config={state.info.config} />
      ) : (
        <section className="panel panel-error" aria-labelledby="cfg-error-h">
          <h2 id="cfg-error-h">Config not available</h2>
          <p className="error-text">{state.info.configError ?? 'unknown error'}</p>
          <p className="muted panel-hint">The server reads the same config file as the agent. Fix it and reload this view.</p>
          <div className="panel-actions">
            <button type="button" className="btn" onClick={retry}>
              Reload
            </button>
          </div>
        </section>
      )}
      {state.status === 'ok' && (
        <p className="view-note">
          Read-only. The config lives in the <code>gh-maintainer-config</code> ConfigMap; change it in your kustomize overlay.{' '}
          <a href={CONFIG_DOCS_URL} target="_blank" rel="noopener noreferrer">
            Configuration reference
          </a>
        </p>
      )}
    </main>
  );
}
