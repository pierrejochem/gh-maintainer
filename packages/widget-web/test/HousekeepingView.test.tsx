import type { HousekeepingResponse, HousekeepingRow } from '@ghm/core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchHousekeeping } from '../src/api.js';
import { HousekeepingView } from '../src/views/HousekeepingView.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const item = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `Title ${n}`,
  url: `https://github.com/acme/x/pull/${n}`,
  updatedAt: '2026-10-01T00:00:00.000Z',
  author: 'alice',
  ...over,
});
const row = (repo: string, over: Partial<HousekeepingRow> = {}): HousekeepingRow => ({
  repo,
  updatedAt: '2026-12-23T11:00:00.000Z',
  runs: { status: 'ok', oldCount: 0 },
  prs: { status: 'ok', stale: [], total: 0, more: false },
  issues: { status: 'ok', stale: [], total: 0, more: false },
  protection: { status: 'ok', branch: 'main', protected: true, findings: [] },
  ...over,
});
const body = (repos: HousekeepingRow[]): HousekeepingResponse => ({ evaluatedAt: '2026-12-23T12:00:00.000Z', repos });
const stub = (...answers: (() => Response | Promise<Response>)[]) => vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!()));
const section = (name: string) => screen.getByRole('region', { name });

describe('fetchHousekeeping', () => {
  test('returns the body and throws on HTTP errors and bad bodies', async () => {
    const ok = body([row('a')]);
    vi.stubGlobal('fetch', vi.fn(async () => json(200, ok)));
    expect(await fetchHousekeeping('http://s')).toEqual(ok);
    vi.stubGlobal('fetch', vi.fn(async () => json(500, {})));
    await expect(fetchHousekeeping('')).rejects.toThrow('HTTP 500');
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { nope: 1 })));
    await expect(fetchHousekeeping('')).rejects.toThrow('invalid response');
  });
});

describe('HousekeepingView', () => {
  test('no data yet', async () => {
    stub(() => json(200, body([])));
    render(<HousekeepingView baseUrl="" now={NOW} />);
    expect(await screen.findByText(/No data yet\. Run the agent once/)).toBeTruthy();
  });

  test('read-only note and last scanned', async () => {
    stub(() => json(200, body([row('a')])));
    render(<HousekeepingView baseUrl="" now={NOW} />);
    expect(await screen.findByText(/read-only: gh-maintainer does not change anything here/)).toBeTruthy();
    expect(screen.getByText(/Last scanned 1h 0m ago/)).toBeTruthy();
  });

  test('all sections empty say nothing to report', async () => {
    stub(() => json(200, body([row('a'), row('b')])));
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    for (const n of ['Old workflow runs', 'Stale pull requests', 'Stale issues', 'Branch protection']) {
      expect(within(section(n)).getByText('Nothing to report')).toBeTruthy();
    }
    expect(within(section('Branch protection')).getByText('0 of 2 repos have findings')).toBeTruthy();
  });

  test('runs sorted by oldCount desc with plural-correct counts', async () => {
    stub(() =>
      json(
        200,
        body([
          row('one', { runs: { status: 'ok', oldCount: 1, oldestAt: '2026-11-01T00:00:00.000Z' } }),
          row('many', { runs: { status: 'ok', oldCount: 5 } }),
          row('zero'),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    const items = within(section('Old workflow runs')).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('many');
    expect(items[0]!.textContent).toContain('5 runs');
    expect(items[1]!.textContent).toContain('1 run');
    expect(items[1]!.textContent).not.toContain('1 runs');
    expect(within(section('Old workflow runs')).getByText('6 runs')).toBeTruthy();
  });

  test('PRs sorted stalest first, link out safely, more shows N+', async () => {
    stub(() =>
      json(
        200,
        body([
          row('a', { prs: { status: 'ok', stale: [item(1, { updatedAt: '2026-11-01T00:00:00.000Z' })], total: 1, more: false } }),
          row('b', { prs: { status: 'ok', stale: [item(2, { updatedAt: '2026-09-01T00:00:00.000Z' })], total: 20, more: true } }),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    const sec = within(section('Stale pull requests'));
    const links = sec.getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(['Title 2', 'Title 1']);
    expect(links[0]!.getAttribute('target')).toBe('_blank');
    expect(links[0]!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(links[0]!.getAttribute('href')).toBe('https://github.com/acme/x/pull/2');
    expect(sec.getByText('21+ PRs')).toBeTruthy();
  });

  test('1 PR is singular', async () => {
    stub(() => json(200, body([row('a', { prs: { status: 'ok', stale: [item(1)], total: 1, more: false } })])));
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    expect(within(section('Stale pull requests')).getByText('1 PR')).toBeTruthy();
  });

  test('issues section lists issues', async () => {
    stub(() => json(200, body([row('a', { issues: { status: 'ok', stale: [item(7, { title: 'Bug' })], total: 1, more: false } })])));
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    expect(within(section('Stale issues')).getByRole('link', { name: 'Bug' })).toBeTruthy();
    expect(within(section('Stale issues')).getByText('1 issue')).toBeTruthy();
  });

  test('protection: findings repos first, then by name; clean repos hidden', async () => {
    stub(() =>
      json(
        200,
        body([
          row('aaa'),
          row('zzz', { protection: { status: 'ok', branch: 'main', protected: false, findings: ['no-protection'] } }),
          row('mmm', { protection: { status: 'ok', branch: 'main', protected: true, findings: ['force-push-allowed', 'no-required-review'] } }),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    const items = within(section('Branch protection')).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain('mmm');
    expect(items[0]!.textContent).toContain('Force pushes allowed');
    expect(items[0]!.textContent).toContain('No required review');
    expect(items[1]!.textContent).toContain('zzz');
    expect(items[1]!.textContent).toContain('Not protected');
    expect(within(section('Branch protection')).getByText('2 of 3 repos have findings')).toBeTruthy();
  });

  test('unavailable section shows not available with the reason', async () => {
    stub(() =>
      json(
        200,
        body([
          row('a', {
            runs: { status: 'unavailable', reason: 'forbidden' },
            prs: { status: 'unavailable', reason: 'not-found' },
            issues: { status: 'unavailable', reason: 'error' },
            protection: { status: 'unavailable', reason: 'forbidden' },
          }),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    const runs = within(section('Old workflow runs'));
    expect(runs.getByText(/not available/)).toBeTruthy();
    expect(runs.getByText(/access denied/)).toBeTruthy();
    expect(runs.queryByText('Nothing to report')).toBeNull();
    expect(runs.queryByText(/\d+ runs?/)).toBeNull();
    expect(within(section('Stale pull requests')).queryByText(/\d+\+? PRs?/)).toBeNull();
    expect(within(section('Stale issues')).queryByText(/\d+\+? issues?/)).toBeNull();
    expect(screen.getByRole('main').textContent).not.toMatch(/permission/i);
    expect(within(section('Branch protection')).getByText('0 of 1 repo has findings')).toBeTruthy();
    expect(within(section('Stale pull requests')).getByText(/not found/)).toBeTruthy();
    expect(within(section('Stale issues')).getByText(/could not be read/)).toBeTruthy();
    expect(within(section('Branch protection')).getByText(/not available/)).toBeTruthy();
  });

  test('every repo row shows its own scan age with the ISO in a title', async () => {
    const at = '2026-12-23T10:00:00.000Z';
    stub(() =>
      json(
        200,
        body([
          row('a', {
            updatedAt: at,
            runs: { status: 'ok', oldCount: 2 },
            prs: { status: 'ok', stale: [item(1)], total: 1, more: false },
            issues: { status: 'ok', stale: [item(2)], total: 1, more: false },
            protection: { status: 'ok', branch: 'main', protected: false, findings: ['no-protection'] },
          }),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(/read-only/);
    for (const n of ['Old workflow runs', 'Stale pull requests', 'Stale issues', 'Branch protection']) {
      const li = within(section(n)).getAllByRole('listitem')[0]!;
      const el = within(li).getByText('scanned 2h 0m ago');
      expect(el.getAttribute('title')).toBe(at);
    }
  });

  test('unsafe URLs are not linked: the title stays as text', async () => {
    stub(() =>
      json(
        200,
        body([
          row('a', {
            prs: { status: 'ok', stale: [item(1, { title: 'JS one', url: 'javascript:alert(1)' })], total: 1, more: false },
            issues: { status: 'ok', stale: [item(2, { title: 'Data one', url: 'data:text/html,x' })], total: 1, more: false },
          }),
        ]),
      ),
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    expect(await screen.findByText('JS one')).toBeTruthy();
    expect(screen.getByText('Data one')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  test('HTML-like titles render as text', async () => {
    const title = '<img src=x onerror=alert(1)>';
    stub(() => json(200, body([row('a', { prs: { status: 'ok', stale: [item(1, { title })], total: 1, more: false } })])));
    const { container } = render(<HousekeepingView baseUrl="" now={NOW} />);
    await screen.findByText(title);
    expect(container.querySelector('img')).toBeNull();
  });

  test('error shows Retry; focus moves to heading after the reload settles', async () => {
    let release!: (r: Response) => void;
    const second = new Promise<Response>((r) => (release = r));
    stub(
      () => json(500, {}),
      () => second,
    );
    render(<HousekeepingView baseUrl="" now={NOW} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Loading housekeeping…');
    expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: 'Housekeeping' }));
    release(json(200, body([row('a')])));
    await screen.findByText(/read-only/);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Housekeeping' })));
  });

  test('has a polite live region', () => {
    stub(() => new Promise<Response>(() => {}));
    const { container } = render(<HousekeepingView baseUrl="" now={NOW} />);
    const live = container.querySelector('[aria-live]')!;
    expect(live).toBeTruthy();
  });
});
