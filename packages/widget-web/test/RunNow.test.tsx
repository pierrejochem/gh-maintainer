import type { InfoResponse } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../src/App.js';
import { postRunNow } from '../src/api.js';
import { RunNowButton } from '../src/components/RunNowButton.js';
import { describeEvent } from '../src/format.js';

class FakeEventSource {
  onmessage = null;
  onerror = null;
  onopen = null;
  close() {}
}

beforeEach(() => vi.stubGlobal('EventSource', FakeEventSource));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const snapshot = { run: null, repos: [], approvals: [], findings: [], lastEventId: 0, dryRun: false, recentEvents: [] };
const info = (capabilities?: { runNow: boolean }): InfoResponse => ({
  version: '1.6.0', commit: 'unknown', owner: 'acme', startedAt: '2026-12-23T08:00:00.000Z', config: null, ...(capabilities ? { capabilities } : {}),
});

/** A response whose body reads on microtasks only, so `settle` can wait for the app to have consumed it. */
const plain = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

function stubApp(infoRes: () => Response) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/info')) return infoRes();
    if (url.endsWith('/state')) return json(200, snapshot);
    return json(404, {});
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** Lets every pending promise continuation (the /info answer and the state update it causes) run. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

test('button hidden while capabilities are absent', async () => {
  const fn = stubApp(() => plain(200, info()));
  render(<App />);
  await waitFor(() => expect(fn.mock.calls.some(([u]) => String(u).endsWith('/info'))).toBe(true));
  await settle();
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
});

test('button hidden when runNow is false or /info fails', async () => {
  stubApp(() => plain(200, info({ runNow: false })));
  const { unmount } = render(<App />);
  await settle();
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
  unmount();
  stubApp(() => plain(500, {}));
  render(<App />);
  await settle();
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
});

test('button shown when runNow is true', async () => {
  stubApp(() => json(200, info({ runNow: true })));
  render(<App />);
  expect(await screen.findByRole('button', { name: 'Run now' })).toBeTruthy();
});

test('success shows the job name', async () => {
  const fn = vi.fn(async () => json(202, { job: 'gh-maintainer-agent-manual-abc' }));
  vi.stubGlobal('fetch', fn);
  render(<RunNowButton />);
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  expect(await screen.findByText(/gh-maintainer-agent-manual-abc/)).toBeTruthy();
});

test('click posts /run-now with a JSON body and shows the 409 message', async () => {
  const fn = vi.fn(async () => json(409, { error: 'a run is already active', job: 'x' }));
  vi.stubGlobal('fetch', fn);
  render(<RunNowButton baseUrl="http://h" />);
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('a run is already active'));
  const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('http://h/run-now');
  expect(init.method).toBe('POST');
  expect(init.body).toBe('{}');
  expect(new Headers(init.headers).get('content-type')).toBe('application/json');
});

test('aria-disabled (not disabled, which would drop focus) in flight; a second click posts nothing', async () => {
  let release: (r: Response) => void = () => {};
  const fn = vi.fn(() => new Promise<Response>((res) => (release = res)));
  vi.stubGlobal('fetch', fn);
  render(<RunNowButton />);
  const btn = screen.getByRole('button', { name: /Run now|Starting/ }) as HTMLButtonElement;
  btn.focus();
  fireEvent.click(btn);
  await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBe('true'));
  expect(btn.disabled).toBe(false);
  expect(document.activeElement).toBe(btn);
  fireEvent.click(btn);
  expect(fn).toHaveBeenCalledTimes(1);
  release(json(202, { job: 'j1' }));
  await waitFor(() => expect(btn.getAttribute('aria-disabled')).toBe('false'));
});

test('the status and alert regions exist, empty, before any click', () => {
  render(<RunNowButton />);
  expect(screen.getByRole('status').textContent).toBe('');
  expect(screen.getByRole('alert').textContent).toBe('');
});

test('a new click clears the previous outcome; only the latest answer shows', async () => {
  const answers = [() => json(409, { error: 'a run is already active', job: 'x' }), () => json(202, { job: 'j2' })];
  let release: (r: Response) => void = () => {};
  let n = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => (n++ === 0 ? Promise.resolve(answers[0]!()) : new Promise<Response>((res) => (release = res)))),
  );
  render(<RunNowButton />);
  const btn = screen.getByRole('button', { name: 'Run now' });
  fireEvent.click(btn);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already active'));
  fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(''));
  expect(screen.getByRole('status').textContent).toBe('');
  release(json(202, { job: 'j2' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('j2'));
  expect(screen.getByRole('alert').textContent).toBe('');
});

test('503, 502 and network errors give generic messages', async () => {
  const f = (status: number) => async () => json(status, { error: 'whatever internal' });
  expect(await postRunNow({ fetch: f(503) })).toEqual({ ok: false, status: 503, reason: 'run now is not enabled on this server' });
  expect(await postRunNow({ fetch: f(502) })).toEqual({ ok: false, status: 502, reason: 'could not reach the cluster' });
  expect(await postRunNow({ fetch: f(500) })).toEqual({ ok: false, status: 500, reason: 'HTTP 500' });
  const net = await postRunNow({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  expect(net.ok).toBe(false);
});

test('run.requested reads sensibly in the feed', () => {
  expect(describeEvent({ id: 1, runId: 'server', ts: 't', type: 'run.requested', data: { job: 'j1' } })).toBe('run requested manually: job j1');
});
