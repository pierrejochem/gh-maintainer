import type { ConflictRow } from '@ghm/core';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { ConflictsPanel } from '../src/components/ConflictsPanel.js';

afterEach(cleanup);

const NOW = Date.parse('2026-12-02T03:00:00.000Z');
const row = (over: Partial<ConflictRow> = {}): ConflictRow => ({
  id: 'demo#4', repo: 'demo', pr: 4, title: 'Bump vite from 5.1.0 to 5.4.2', url: 'https://github.com/o/demo/pull/4',
  state: 'dirty', files: ['pnpm-lock.yaml'], step: 1, stuckSince: '2026-12-02T00:00:00.000Z', stepAt: '2026-12-02T00:00:00.000Z',
  nextStep: 'recreate', nextStepAt: '2026-12-03T00:00:00.000Z', headSha: 'h', baseSha: 'b', headRef: 'dependabot/x', baseRef: 'main', runId: 'x', updatedAt: 'x', ...over,
});
const panel = (rows: ConflictRow[]) => render(<ConflictsPanel conflicts={Object.fromEntries(rows.map((r) => [r.id, r]))} now={NOW} />);

test('renders nothing when no PR is stuck', () => {
  const { container } = panel([]);
  expect(container.innerHTML).toBe('');
});

test('shows the PR link, badge, ladder text and count', () => {
  panel([row(), row({ id: 'demo#5', pr: 5, state: 'behind', files: [] })]);
  expect(screen.getByRole('heading', { name: /Conflicts\s*2/ })).toBeDefined();
  const link = screen.getByRole('link', { name: /demo#4 Bump vite/ });
  expect(link.getAttribute('href')).toBe('https://github.com/o/demo/pull/4');
  expect(screen.getByText('conflict')).toBeDefined();
  expect(screen.getByText('behind')).toBeDefined();
  expect(screen.getAllByText('rebase requested 3h 0m ago · recreate in 21h 0m')).toHaveLength(2);
});

test('lists 20 files, then +N more (counting a truncated list as 200+)', () => {
  const files = Array.from({ length: 25 }, (_, i) => `f${i}.ts`);
  panel([row({ files }), row({ id: 'demo#5', pr: 5, files: Array.from({ length: 200 }, (_, i) => `g${i}`), filesTruncated: true })]);
  const [first, second] = screen.getAllByRole('group');
  expect(within(first!).getAllByRole('listitem')).toHaveLength(20);
  expect(within(first!).getByText('+5 more')).toBeDefined();
  expect(within(first!).getByText(/25 files/)).toBeDefined();
  expect(within(second!).getByText('+180+ more')).toBeDefined();
});

test('a failed test merge says the file list is unavailable', () => {
  panel([row({ files: null, filesError: 'git clone failed' })]);
  expect(screen.getByText('file list unavailable')).toBeDefined();
});

test('an unsafe url is not linked', () => {
  panel([row({ url: 'javascript:alert(1)' })]);
  expect(screen.queryByRole('link')).toBeNull();
});

test('"Fix manually" link only on step-3 rows, to #/fix/<encoded repo>/<pr>', () => {
  panel([row({ id: 'acme/api#9', repo: 'acme/api', pr: 9, step: 3, nextStep: null, nextStepAt: null }), row({ id: 'demo#4', step: 2 })]);
  const links = screen.getAllByRole('link', { name: /manually/ });
  expect(links).toHaveLength(1);
  expect(links[0]!.getAttribute('href')).toBe('#/fix/acme%2Fapi/9');
  expect(links[0]!.getAttribute('aria-label')).toBe('Fix acme/api#9 manually');
  expect(links[0]!.textContent).toBe('Fix manually');
});
