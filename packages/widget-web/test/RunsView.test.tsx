import type { RunDetailResponse, RunsResponse, RunSummary } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchRunDetail, fetchRuns } from '../src/api.js';
import { RunsView } from '../src/views/RunsView.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const run = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: 'r1',
  status: 'finished',
  startedAt: '2026-12-22T08:00:00.000Z',
  finishedAt: '2026-12-22T08:02:05.000Z',
  durationMs: 125_000,
  totals: { merged: 3, approvals: 1, branchesDeleted: 2, errors: 0, rateLimited: false },
  dryRun: false,
  trigger: 'schedule',
  ...over,
});

/** Routes by URL; `runs` answers GET /runs in order, `detail` answers GET /runs/:id. */
function stub(opts: { runs?: (() => Response)[]; detail?: (url: string) => Response }) {
  const pages = [...(opts.runs ?? [])];
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (/\/runs\/[^?]+/.test(url)) return opts.detail ? opts.detail(url) : json(404, {});
    if (url.includes('/runs')) return (pages.shift() ?? (() => json(500, {})))();
    return json(404, {});
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('RunsView list', () => {
  test('list renders status, duration, totals', async () => {
    stub({ runs: [() => json(200, { runs: [run()], nextCursor: null } satisfies RunsResponse)] });
    render(<RunsView now={Date.parse('2026-12-22T09:00:00.000Z')} />);
    const row = await screen.findByRole('listitem');
    expect(within(row).getByText('finished')).toBeTruthy();
    expect(within(row).getByText('2m 5s')).toBeTruthy();
    expect(row.textContent).toContain('3 merged');
    expect(row.textContent).toContain('1 approval');
    expect(row.textContent).not.toContain('1 approvals');
    expect(row.textContent).toContain('2 branches deleted');
    expect(row.textContent).toContain('0 errors');
  });

  test('manual badge shown for trigger manual, none otherwise', async () => {
    stub({ runs: [() => json(200, { runs: [run({ id: 'a', trigger: 'manual' }), run({ id: 'b', trigger: undefined })], nextCursor: null })] });
    render(<RunsView now={0} />);
    const rows = await screen.findAllByRole('listitem');
    expect(within(rows[0]!).getByText('manual')).toBeTruthy();
    expect(within(rows[1]!).queryByText('manual')).toBeNull();
  });

  test('dry-run badge shown when dryRun', async () => {
    stub({ runs: [() => json(200, { runs: [run({ dryRun: true })], nextCursor: null })] });
    render(<RunsView now={0} />);
    expect(await screen.findByText('dry run')).toBeTruthy();
  });

  test('rateLimited true renders "rate limited", never "true"', async () => {
    stub({ runs: [() => json(200, { runs: [run({ totals: { merged: 1, approvals: 0, branchesDeleted: 0, errors: 0, rateLimited: true } })], nextCursor: null })] });
    render(<RunsView now={0} />);
    expect(await screen.findByText(/rate limited/)).toBeTruthy();
    expect(screen.queryByText(/true/)).toBeNull();
  });

  test('a running run shows its status', async () => {
    stub({ runs: [() => json(200, { runs: [run({ status: 'running', finishedAt: undefined, durationMs: undefined, totals: undefined })], nextCursor: null })] });
    render(<RunsView now={Date.parse('2026-12-22T09:00:00.000Z')} />);
    const row = await screen.findByRole('listitem');
    expect(within(row).getByText('running')).toBeTruthy();
  });

  test('empty list shows an empty state', async () => {
    stub({ runs: [() => json(200, { runs: [], nextCursor: null })] });
    render(<RunsView now={0} />);
    expect(await screen.findByText(/No runs recorded yet/)).toBeTruthy();
  });

  test('fetch error shows a message and retry reloads', async () => {
    stub({ runs: [() => json(500, {}), () => json(200, { runs: [run()], nextCursor: null })] });
    render(<RunsView now={0} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('listitem')).toBeTruthy();
  });

  test('load more uses nextCursor, is busy while loading and disappears when null', async () => {
    let release!: (r: Response) => void;
    const second = new Promise<Response>((r) => (release = r));
    const fn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('cursor=abc')) return second;
      return json(200, { runs: [run({ id: 'a' })], nextCursor: 'abc' });
    });
    vi.stubGlobal('fetch', fn);
    render(<RunsView now={0} />);
    const more = await screen.findByRole('button', { name: 'Load more' });
    fireEvent.click(more);
    const busy = await screen.findByRole('button', { name: /Loading/ });
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect(String(fn.mock.calls.at(-1)![0])).toContain('cursor=abc');
    release(json(200, { runs: [run({ id: 'b' })], nextCursor: null }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(screen.queryByRole('button', { name: /Load more|Loading/ })).toBeNull();
  });
});

describe('RunsView list a11y and races', () => {
  test('singular counts: 1 approval, 1 error, 1 branch deleted', async () => {
    stub({ runs: [() => json(200, { runs: [run({ totals: { merged: 1, approvals: 1, branchesDeleted: 1, errors: 1 } })], nextCursor: null })] });
    render(<RunsView now={0} />);
    const row = await screen.findByRole('listitem');
    expect(row.textContent).toContain('1 merged · 1 approval · 1 branch deleted · 1 error');
  });

  test('the run button has a short accessible name; totals and duration are its description', async () => {
    stub({ runs: [() => json(200, { runs: [run({ trigger: 'manual', dryRun: true })], nextCursor: null })] });
    render(<RunsView now={Date.parse('2026-12-22T09:00:00.000Z')} />);
    const btn = await screen.findByRole('button', { name: 'finished, manual, dry run, 1h 0m ago' });
    const ids = btn.getAttribute('aria-describedby')!.split(' ');
    expect(ids).toHaveLength(2);
    expect(ids.map((i) => document.getElementById(i)!.textContent)).toEqual(['2m 5s', expect.stringContaining('3 merged')]);
  });

  test('a double click on Load more in one tick fetches the page once', async () => {
    const fn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('cursor=abc')) return json(200, { runs: [run({ id: 'b' })], nextCursor: null });
      return json(200, { runs: [run({ id: 'a' })], nextCursor: 'abc' });
    });
    vi.stubGlobal('fetch', fn);
    render(<RunsView now={0} />);
    const more = await screen.findByRole('button', { name: 'Load more' });
    act(() => {
      more.click();
      more.click();
    });
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(fn.mock.calls.filter(([u]) => String(u).includes('cursor=abc'))).toHaveLength(1);
  });

  test('a Load more answer that arrives after the list was reloaded is dropped', async () => {
    let release!: (r: Response) => void;
    const late = new Promise<Response>((r) => (release = r));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('cursor=abc')) return late;
        return url.startsWith('http://two') ? json(200, { runs: [run({ id: 'two', status: 'aborted' })], nextCursor: null }) : json(200, { runs: [run({ id: 'one' })], nextCursor: 'abc' });
      }),
    );
    const { rerender } = render(<RunsView baseUrl="http://one" now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    rerender(<RunsView baseUrl="http://two" now={0} />);
    // The reloaded list ("two" is the only aborted run) is on screen before the stale answer arrives.
    await screen.findByText('aborted');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    await act(async () => {
      release(json(200, { runs: [run({ id: 'stale', status: 'error' })], nextCursor: null }));
      await late;
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText('error')).toBeNull();
  });

  test('Retry moves focus to the heading only after the reload has settled', async () => {
    let release!: (r: Response) => void;
    const second = new Promise<Response>((r) => (release = r));
    const pages = [() => Promise.resolve(json(500, {})), () => second];
    vi.stubGlobal('fetch', vi.fn(async () => pages.shift()!()));
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByText('Loading runs…');
    expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: 'Run history' }));
    release(json(200, { runs: [run()], nextCursor: null }));
    await screen.findByRole('listitem');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Run history' })));
  });

  test('Load more keeps focus on the button while busy (aria-disabled) and a second click does nothing', async () => {
    let release!: (r: Response) => void;
    const second = new Promise<Response>((r) => (release = r));
    const fn = vi.fn(async (input: RequestInfo | URL) => (String(input).includes('cursor=abc') ? second : json(200, { runs: [run({ id: 'a' })], nextCursor: 'abc' })));
    vi.stubGlobal('fetch', fn);
    render(<RunsView now={0} />);
    const more = (await screen.findByRole('button', { name: 'Load more' })) as HTMLButtonElement;
    more.focus();
    fireEvent.click(more);
    await waitFor(() => expect(more.getAttribute('aria-disabled')).toBe('true'));
    expect(more.disabled).toBe(false);
    expect(document.activeElement).toBe(more);
    fireEvent.click(more);
    expect(fn.mock.calls.filter(([u]) => String(u).includes('cursor=abc'))).toHaveLength(1);
    release(json(200, { runs: [run({ id: 'b' })], nextCursor: null }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
  });

  test('Retry moves focus to the heading; Load more moves it to the first new run', async () => {
    stub({ runs: [() => json(500, {}), () => json(200, { runs: [run({ id: 'a' })], nextCursor: 'abc' }), () => json(200, { runs: [run({ id: 'b' })], nextCursor: null })] });
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('listitem');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Run history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    await waitFor(() => expect(document.activeElement).toBe(within(screen.getAllByRole('listitem')[1]!).getByRole('button')));
  });
});

describe('RunsView detail', () => {
  test('expanded detail shows "no longer stored" when events pruned', async () => {
    const pruned = run({ dryRun: undefined, trigger: undefined });
    stub({
      runs: [() => json(200, { runs: [pruned], nextCursor: null })],
      detail: () => json(200, { ...pruned, events: [], repos: [] } satisfies RunDetailResponse),
    });
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: /finished/ }));
    expect(await screen.findByText(/no longer stored/)).toBeTruthy();
  });

  test('only trigger stored: no Live run claim', async () => {
    const r = run({ dryRun: undefined, trigger: 'manual' });
    stub({
      runs: [() => json(200, { runs: [r], nextCursor: null })],
      detail: () => json(200, { ...r, events: [], repos: [] } satisfies RunDetailResponse),
    });
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: /finished/ }));
    expect(await screen.findByText(/[Ss]tarted manually/)).toBeTruthy();
    expect(screen.queryByText(/Live run/)).toBeNull();
  });

  test('detail shows repo outcomes and pages events by last id', async () => {
    const events = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, runId: 'r1', ts: '2026-12-22T08:00:00.000Z', type: 'repo.started', repo: 'acme/api', data: {} }));
    const urls: string[] = [];
    stub({
      runs: [() => json(200, { runs: [run()], nextCursor: null })],
      detail: (url) => {
        urls.push(url);
        const body = url.includes('after=200') ? { events: events(201, 3) } : { events: events(1, 200) };
        return json(200, { ...run(), ...body, repos: [{ repo: 'acme/api', status: 'done' }] });
      },
    });
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: /finished/ }));
    expect(within(await screen.findByRole('list', { name: 'Repositories' })).getByText('acme/api')).toBeTruthy();
    await waitFor(() => expect(urls).toHaveLength(2));
    expect(urls[1]).toContain('after=200');
    expect(screen.getByText('203 events')).toBeTruthy();
  });

  test('detail error is shown', async () => {
    stub({ runs: [() => json(200, { runs: [run()], nextCursor: null })], detail: () => json(404, { error: 'not found' }) });
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: /finished/ }));
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('not found'))).toBe(true);
  });
});

describe('fetchRunDetail paging', () => {
  const evs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, runId: 'r1', ts: '2026-12-22T08:00:00.000Z', type: 'repo.started', repo: 'acme/api', data: {} }));
  const body = (events: unknown[]) => ({ ...run(), events, repos: [] });

  test('always-full pages stop at exactly 10 fetches and are truncated', async () => {
    let next = 1;
    const fn = vi.fn(async () => {
      const e = evs(next, 200);
      next += 200;
      return json(200, body(e));
    });
    vi.stubGlobal('fetch', fn);
    const r = await fetchRunDetail('r1');
    expect(fn).toHaveBeenCalledTimes(10);
    expect(r.ok && r.truncated).toBe(true);
    expect(r.ok && r.data.events).toHaveLength(2000);
  });

  test('an empty page ends the loop, not truncated', async () => {
    const pages = [evs(1, 200), []];
    const fn = vi.fn(async () => json(200, body(pages.shift()!)));
    vi.stubGlobal('fetch', fn);
    const r = await fetchRunDetail('r1');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(r.ok && r.truncated).toBe(false);
    expect(r.ok && r.data.events).toHaveLength(200);
  });

  test('after advances to the last event id on each fetch', async () => {
    const pages = [evs(10, 200), evs(500, 200), evs(900, 5)];
    const fn = vi.fn(async () => json(200, body(pages.shift()!)));
    vi.stubGlobal('fetch', fn);
    await fetchRunDetail('r1');
    const afters = fn.mock.calls.map((c) => /after=(\d+)/.exec(String((c as unknown[])[0]))![1]);
    expect(afters).toEqual(['0', '209', '699']);
  });

  test('a mid-loop error is an error, not a partial list', async () => {
    const pages = [() => json(200, body(evs(1, 200))), () => json(500, {})];
    vi.stubGlobal('fetch', vi.fn(async () => pages.shift()!()));
    expect(await fetchRunDetail('r1')).toEqual({ ok: false, reason: 'HTTP 500' });
  });

  test('RunsView shows the truncated text', async () => {
    // Pages follow the `after` parameter, so the result does not depend on how many fetches the mount makes.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (/\/runs\/r1/.test(url)) return json(200, body(evs(Number(/after=(\d+)/.exec(url)![1]) + 1, 200)));
        return json(200, { runs: [run()], nextCursor: null });
      }),
    );
    render(<RunsView now={0} />);
    fireEvent.click(await screen.findByRole('button', { name: /finished/ }));
    expect(await screen.findByText('2000+ events (truncated)', {}, { timeout: 5000 })).toBeTruthy();
  });
});

describe('api', () => {
  test('fetchRuns builds the query and reports errors', async () => {
    const fn = stub({ runs: [() => json(200, { runs: [], nextCursor: null }), () => json(400, { error: 'bad cursor' })] });
    expect(await fetchRuns({ cursor: 'a b', limit: 5 })).toEqual({ ok: true, data: { runs: [], nextCursor: null } });
    expect(String(fn.mock.calls[0]![0])).toBe('/runs?limit=5&cursor=a%20b');
    expect(await fetchRuns({})).toEqual({ ok: false, reason: 'bad cursor' });
  });
  test('fetchRunDetail on network failure does not throw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('boom'); }));
    expect(await fetchRunDetail('r1')).toEqual({ ok: false, reason: 'boom' });
  });
});
