import type { Config, PreviewResponse } from '@ghm/core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { postPreview } from '../src/api.js';
import { PolicyPreview } from '../src/components/PolicyPreview.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const live: Config['dependabot'] = {
  autoMergeTypes: ['patch', 'minor'],
  mergeMethod: 'squash',
  commitBumps: ['foo'],
  minReleaseAgeHours: 24,
  overrides: [{ dependency: 'tauri*', autoMergeTypes: [] }],
  conflicts: { enabled: true, recreateAfterHours: 24, manualAfterHours: 48 },
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const response: PreviewResponse = {
  evaluatedAt: '2026-12-23T10:00:00.000Z',
  truncated: false,
  cached: true,
  repos: [
    {
      repo: 'app',
      prs: [
        { pr: 1, title: 'bump a', url: 'https://github.com/acme/app/pull/1', verdict: 'merge', current: 'merge' },
        { pr: 2, title: 'bump b', url: 'https://github.com/acme/app/pull/2', verdict: 'merge', reason: undefined, current: 'wait', currentReason: 'too-new' },
        { pr: 3, title: 'bump c', url: 'https://github.com/acme/app/pull/3', verdict: 'wait', reason: 'checks' },
        { pr: 4, title: 'bump d', url: 'https://github.com/acme/app/pull/4', verdict: 'stuck', reason: 'dirty', current: 'stuck' },
      ],
    },
  ],
};

function stub(res: () => Response) {
  const fn = vi.fn(async () => res());
  vi.stubGlobal('fetch', fn);
  return fn;
}

test('panel prefills from live config', () => {
  render(<PolicyPreview dependabot={live} />);
  const box = screen.getByLabelText('Policy (JSON)') as HTMLTextAreaElement;
  expect(JSON.parse(box.value)).toEqual({ autoMergeTypes: ['patch', 'minor'], commitBumps: ['foo'], minReleaseAgeHours: 24, overrides: [{ dependency: 'tauri*', autoMergeTypes: [] }] });
});

test('submit posts the edited policy merged over the live one, with the repo', async () => {
  const fn = stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.change(screen.getByLabelText('Policy (JSON)'), { target: { value: '{"autoMergeTypes":["patch"],"minReleaseAgeHours":0}' } });
  fireEvent.change(screen.getByLabelText('Repository (optional)'), { target: { value: 'app' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByText('bump a');
  const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('/preview');
  expect(JSON.parse(init.body as string)).toEqual({ policy: { ...live, autoMergeTypes: ['patch'], minReleaseAgeHours: 0 }, repo: 'app' });
});

test('shows PRs grouped by verdict and highlights verdict != current', async () => {
  stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const merge = await screen.findByRole('region', { name: 'Would merge' });
  expect(within(merge).getAllByRole('listitem')).toHaveLength(2);
  expect(within(screen.getByRole('region', { name: 'Would wait' })).getByText('bump c')).toBeTruthy();
  const changed = within(merge).getByText('bump b').closest('li')!;
  expect(changed.className).toMatch(/preview-changed/);
  expect(changed.textContent).toMatch(/now: wait \(too-new\)/);
  expect(within(merge).getByText('bump a').closest('li')!.className).not.toMatch(/preview-changed/);
});

test('absent current: no highlight', async () => {
  const noCurrent: PreviewResponse = { ...response, repos: [{ repo: 'app', prs: [{ pr: 9, title: 'x', url: 'https://github.com/a/b/pull/9', verdict: 'merge' }] }] };
  stub(() => json(200, noCurrent));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const li = (await screen.findByText('x')).closest('li')!;
  expect(li.className).not.toMatch(/preview-changed/);
});

test('shows invalid-policy issues from a 400', async () => {
  stub(() => json(400, { error: 'invalid policy', issues: [{ path: ['minReleaseAgeHours'], message: 'Too small' }] }));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/minReleaseAgeHours/);
  expect(alert.textContent).toMatch(/Too small/);
});

test('invalid JSON is reported without a request', () => {
  const fn = stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.change(screen.getByLabelText('Policy (JSON)'), { target: { value: '{nope' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('alert').textContent).toMatch(/not valid JSON/);
  expect(fn).not.toHaveBeenCalled();
});

test('stuck PRs labelled "policy cannot change this"', async () => {
  stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const stuck = await screen.findByRole('region', { name: 'Stuck' });
  expect(stuck.textContent).toMatch(/policy cannot change this/);
});

test('503 and empty results get plain messages', async () => {
  stub(() => json(503, { error: 'github rate limit low' }));
  const { unmount } = render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/github rate limit low/);
  unmount();
  stub(() => json(200, { ...response, repos: [] }));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await waitFor(() => expect(screen.getByText(/No open Dependabot PRs/)).toBeTruthy());
});

test('postPreview maps network failure to a reason', async () => {
  const r = await postPreview({}, undefined, { fetch: async () => Promise.reject(new Error('down')) });
  expect(r).toEqual({ ok: false, status: 0, reason: 'down', issues: [] });
});

test('a 502 with a non-JSON body shows an HTTP reason', async () => {
  stub(() => new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/HTTP 502/);
});

test.each(['[1]', '"text"', 'null', '5'])('policy input %s that is not a JSON object is reported without a request', (value) => {
  const fn = stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.change(screen.getByLabelText('Policy (JSON)'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(screen.getByRole('alert').textContent).toMatch(/must be a JSON object/);
  expect(fn).not.toHaveBeenCalled();
});

test('the button is aria-disabled, keeps focus and reads Evaluating while in flight; a second click posts nothing', async () => {
  let release: (r: Response) => void = () => {};
  const fn = vi.fn(() => new Promise<Response>((res) => (release = res)));
  vi.stubGlobal('fetch', fn);
  render(<PolicyPreview dependabot={live} />);
  const btn = screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement;
  btn.focus();
  fireEvent.click(btn);
  const busy = (await screen.findByRole('button', { name: 'Evaluating…' })) as HTMLButtonElement;
  expect(busy.getAttribute('aria-disabled')).toBe('true');
  expect(busy.disabled).toBe(false);
  expect(document.activeElement).toBe(busy);
  fireEvent.click(busy);
  expect(fn).toHaveBeenCalledTimes(1);
  release(json(200, response));
  const done = (await screen.findByRole('button', { name: 'Preview' })) as HTMLButtonElement;
  expect(done.getAttribute('aria-disabled')).toBe('false');
});

test('a verdict group without PRs is not rendered', async () => {
  stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Would merge' });
  expect(screen.queryByRole('region', { name: 'Needs approval' })).toBeNull();
});

test('with several repositories each PR title is prefixed with its repository', async () => {
  const two: PreviewResponse = {
    ...response,
    repos: [
      { repo: 'app', prs: [{ pr: 1, title: 'bump a', url: 'https://github.com/acme/app/pull/1', verdict: 'merge' }] },
      { repo: 'lib', prs: [{ pr: 1, title: 'bump a', url: 'https://github.com/acme/lib/pull/1', verdict: 'merge' }] },
    ],
  };
  stub(() => json(200, two));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(await screen.findByText('app: bump a')).toBeTruthy();
  expect(screen.getByText('lib: bump a')).toBeTruthy();
});

test('a note says so when the live config could not be compared', async () => {
  const noCurrent: PreviewResponse = { ...response, cached: false, repos: [{ repo: 'app', prs: [{ pr: 9, title: 'x', url: 'https://github.com/a/b/pull/9', verdict: 'merge' }] }] };
  stub(() => json(200, noCurrent));
  render(<PolicyPreview dependabot={live} />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByText('x');
  expect(screen.getByText(/live config could not be read/)).toBeTruthy();
  expect(screen.queryByText(/Highlighted rows differ/)).toBeNull();
});

test('results are announced through a live region that exists before the first run', async () => {
  stub(() => json(200, response));
  render(<PolicyPreview dependabot={live} />);
  const region = screen.getByTestId('preview-live');
  expect(region.getAttribute('aria-live')).toBe('polite');
  expect(region.textContent).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Would merge' });
  expect(region.textContent).toContain('bump a');
});

test('the policy box is described by its hint', () => {
  render(<PolicyPreview dependabot={live} />);
  const box = screen.getByLabelText('Policy (JSON)');
  expect(document.getElementById(box.getAttribute('aria-describedby')!)!.textContent).toMatch(/Nothing is saved or merged/);
});
