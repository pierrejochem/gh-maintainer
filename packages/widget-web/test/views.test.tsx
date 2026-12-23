import type { InfoResponse } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { App } from '../src/App.js';
import { fetchInfo } from '../src/api.js';
import { AboutView, shortCommit, uptime } from '../src/views/AboutView.js';
import { CONFIG_DOCS_URL, ConfigView } from '../src/views/ConfigView.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const info: InfoResponse = {
  version: '1.4.0',
  commit: SHA,
  owner: 'acme',
  startedAt: '2026-11-29T08:00:00.000Z',
  config: {
    owner: 'acme',
    dryRun: true,
    repos: { include: [], exclude: ['legacy'] },
    dependabot: { autoMergeTypes: ['patch', 'minor'], mergeMethod: 'squash', commitBumps: [], minReleaseAgeHours: 0, overrides: [], conflicts: { enabled: true, recreateAfterHours: 24, manualAfterHours: 48 } },
    branches: { staleDays: 45, keep: ['main', 'release/*'] },
    security: { localScanIntervalHours: 24 },
    housekeeping: { enabled: true, workflowRunDays: 30, staleDays: 60, maxItems: 20 },
  },
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const emptySnapshot = { run: null, repos: [], approvals: [], findings: [], lastEventId: 0, dryRun: false, recentEvents: [] };

/** Stubs global fetch: /info answers with `infoRes()`, /state with an empty snapshot. */
function stubFetch(infoRes: () => Response | Promise<Response>) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/info')) return infoRes();
    if (url.endsWith('/state')) return json(200, emptySnapshot);
    return json(404, {});
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

class FakeEventSource {
  onmessage = null;
  onerror = null;
  onopen = null;
  close() {}
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

describe('fetchInfo', () => {
  test('GETs <baseUrl>/info and returns the body', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, info));
    expect(await fetchInfo('http://h', { fetch: f })).toEqual({ ok: true, info });
    expect(f.mock.calls[0]![0]).toBe('http://h/info');
  });

  test('HTTP errors, network errors and garbage resolve to a reason', async () => {
    expect(await fetchInfo('', { fetch: async () => json(500, {}) })).toEqual({ ok: false, reason: 'HTTP 500' });
    expect(
      await fetchInfo('', {
        fetch: async () => {
          throw new TypeError('Failed to fetch');
        },
      }),
    ).toEqual({ ok: false, reason: 'Failed to fetch' });
    expect(await fetchInfo('', { fetch: async () => new Response('<html>', { status: 200 }) })).toEqual({ ok: false, reason: 'invalid response (not JSON)' });
    expect(await fetchInfo('', { fetch: async () => json(200, { hello: 1 }) })).toEqual({ ok: false, reason: 'invalid response' });
  });
});

describe('ConfigView', () => {
  test('renders the config: owner, dry-run badge, staleDays, keep chips, docs link', async () => {
    stubFetch(() => json(200, info));
    render(<ConfigView />);
    expect(screen.getByRole('status').textContent).toMatch(/Loading/);
    const general = await screen.findByRole('region', { name: 'General' });
    expect(within(general).getByText('acme')).toBeTruthy();
    expect(within(general).getByText('DRY-RUN')).toBeTruthy();
    expect(screen.getByText('All repositories of acme')).toBeTruthy();
    expect(screen.getByText('legacy')).toBeTruthy();
    const branches = screen.getByRole('region', { name: 'Stale branches' });
    expect(within(branches).getByText('45 days')).toBeTruthy();
    const chips = within(branches).getAllByRole('listitem').map((li) => li.textContent);
    expect(chips).toEqual(['main', 'release/*']);
    expect(screen.getByText(/Major bumps and manual fixes always need your approval/)).toBeTruthy();
    const docs = screen.getByRole('link', { name: 'Configuration reference' });
    expect(docs.getAttribute('href')).toBe(CONFIG_DOCS_URL);
    expect(docs.getAttribute('target')).toBe('_blank');
    expect(docs.getAttribute('rel')).toBe('noopener noreferrer');
  });

  test('live mode', async () => {
    stubFetch(() => json(200, { ...info, config: { ...info.config!, dryRun: false } }));
    render(<ConfigView />);
    expect(await screen.findByText('Live')).toBeTruthy();
    expect(screen.queryByText('DRY-RUN')).toBeNull();
  });

  test('release age, overrides and merge method', async () => {
    const dependabot = { ...info.config!.dependabot, mergeMethod: 'rebase' as const, minReleaseAgeHours: 72, overrides: [{ dependency: 'tauri*', autoMergeTypes: [] }] };
    stubFetch(() => json(200, { ...info, config: { ...info.config!, dependabot } }));
    render(<ConfigView />);
    const dep = await screen.findByRole('region', { name: 'Dependabot' });
    expect(within(dep).getByText('72 hours')).toBeTruthy();
    expect(within(dep).getByText(/tauri\*/)).toBeTruthy();
    expect(within(dep).getByText('Rebase')).toBeTruthy();
  });

  test('stuck PRs: the conflict ladder, or rebase only when it is off', async () => {
    stubFetch(() => json(200, info));
    const { unmount } = render(<ConfigView />);
    let dep = await screen.findByRole('region', { name: 'Dependabot' });
    expect(within(dep).getByText('Stuck PRs')).toBeTruthy();
    expect(within(dep).getByText('rebase at once · recreate after 24 hours · manual after 48 hours')).toBeTruthy();
    unmount();
    const off = { ...info.config!.dependabot, conflicts: { enabled: false, recreateAfterHours: 24, manualAfterHours: 48 } };
    stubFetch(() => json(200, { ...info, config: { ...info.config!, dependabot: off } }));
    render(<ConfigView />);
    dep = await screen.findByRole('region', { name: 'Dependabot' });
    expect(within(dep).getByText('rebase only')).toBeTruthy();
  });

  test('older agent config without release age or overrides renders', async () => {
    const old: Partial<NonNullable<InfoResponse['config']>['dependabot']> = { ...info.config!.dependabot };
    delete old.minReleaseAgeHours;
    delete old.overrides;
    delete old.conflicts;
    stubFetch(() => json(200, { ...info, config: { ...info.config!, dependabot: old } }));
    render(<ConfigView />);
    const dep = await screen.findByRole('region', { name: 'Dependabot' });
    expect(within(dep).getByText('No wait')).toBeTruthy();
    expect(within(dep).getByText('None: global rules apply everywhere')).toBeTruthy();
    expect(within(dep).queryByText('Stuck PRs')).toBeNull();
  });

  test('config null shows configError', async () => {
    stubFetch(() => json(200, { ...info, config: null, configError: 'agent config not mounted' }));
    render(<ConfigView />);
    const panel = await screen.findByRole('region', { name: 'Config not available' });
    expect(within(panel).getByText('agent config not mounted')).toBeTruthy();
  });

  test('fetch error shows the reason; Retry loads again', async () => {
    let fail = true;
    const fn = stubFetch(() => (fail ? json(502, {}) : json(200, info)));
    render(<ConfigView />);
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('HTTP 502')).toBeTruthy();
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'General' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fn.mock.calls.filter(([u]) => String(u).endsWith('/info'))).toHaveLength(2);
  });
});

describe('AboutView', () => {
  test('shows version, short commit link, owner, uptime and the docs link', async () => {
    stubFetch(() => json(200, info));
    render(<AboutView now={Date.parse('2026-11-29T11:02:00.000Z')} />);
    expect(await screen.findByText('1.4.0')).toBeTruthy();
    const commit = screen.getByRole('link', { name: '0123456' });
    expect(commit.getAttribute('href')).toBe(`https://github.com/pierrejochem/gh-maintainer/commit/${SHA}`);
    expect(screen.getByText('3h 2m')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Documentation/ }).getAttribute('href')).toBe('https://pierrejochem.github.io/gh-maintainer/');
    expect(screen.getByRole('link', { name: /Report a security issue/ }).getAttribute('href')).toBe('https://github.com/pierrejochem/gh-maintainer/security');
    expect(screen.getByText(/MIT licence/)).toBeTruthy();
    expect(screen.getByText('Not affiliated with GitHub.')).toBeTruthy();
  });

  test('unknown commit is not linked', async () => {
    stubFetch(() => json(200, { ...info, commit: 'unknown' }));
    render(<AboutView now={Date.now()} />);
    expect(await screen.findByText('unknown')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'unknown' })).toBeNull();
  });

  test('helpers', () => {
    expect(shortCommit(SHA)).toBe('0123456');
    expect(shortCommit('unknown')).toBeNull();
    expect(uptime('2026-11-29T08:00:00.000Z', Date.parse('2026-11-29T08:00:02.000Z'))).toBe('just started');
  });
});

describe('App navigation', () => {
  test('hash routes switch views and mark the current tab; the connection stays up', async () => {
    const fn = stubFetch(() => json(200, info));
    render(<App />);
    const tab = (name: string) => screen.getByRole('link', { name });
    expect(tab('Dashboard').getAttribute('aria-current')).toBe('page');
    expect(tab('Agent config').getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('region', { name: /Approvals/ })).toBeTruthy();
    expect(tab('Agent config').getAttribute('href')).toBe('#/config');

    await act(async () => {
      window.location.hash = '#/config';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(tab('Agent config').getAttribute('aria-current')).toBe('page');
    expect(tab('Dashboard').getAttribute('aria-current')).toBeNull();
    expect(await screen.findByRole('region', { name: 'Stale branches' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: /Approvals/ })).toBeNull();

    await act(async () => {
      window.location.hash = '#/about';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(tab('About').getAttribute('aria-current')).toBe('page');
    expect(await screen.findByText('1.4.0')).toBeTruthy();

    await act(async () => {
      window.location.hash = '#/';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(tab('Dashboard').getAttribute('aria-current')).toBe('page'));
    expect(screen.getByRole('region', { name: /Approvals/ })).toBeTruthy();
    // One /state load only: App kept its connection across the view switches.
    expect(fn.mock.calls.filter(([u]) => String(u).endsWith('/state'))).toHaveLength(1);
  });

  test('starts on the view in the hash', async () => {
    window.location.hash = '#/about';
    stubFetch(() => json(200, info));
    render(<App />);
    expect(screen.getByRole('link', { name: 'About' }).getAttribute('aria-current')).toBe('page');
    expect(await screen.findByText('1.4.0')).toBeTruthy();
  });
});

describe('ConfigView policy preview', () => {
  test('shows the Try a policy panel prefilled from the live config', async () => {
    stubFetch(() => json(200, info));
    render(<ConfigView />);
    const panel = await screen.findByRole('region', { name: 'Try a policy' });
    const box = within(panel).getByLabelText('Policy (JSON)') as HTMLTextAreaElement;
    expect(JSON.parse(box.value).autoMergeTypes).toEqual(['patch', 'minor']);
  });
});
