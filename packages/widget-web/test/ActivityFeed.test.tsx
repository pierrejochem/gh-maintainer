import type { StoredEvent } from '@ghm/core';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { ActivityFeed } from '../src/components/ActivityFeed.js';

afterEach(cleanup);

let id = 0;
let clock = Date.parse('2026-11-29T09:00:00.000Z');
function ev(runId: string, type: string, repo?: string, data: Record<string, unknown> = {}): StoredEvent {
  return { id: ++id, runId, ts: new Date((clock += 2000)).toISOString(), type: type as StoredEvent['type'], ...(repo ? { repo } : {}), data };
}
const newestFirst = (events: StoredEvent[]) => [...events].reverse();

function feed() {
  const older = [
    ev('r1', 'run.started'),
    ev('r1', 'repo.started', 'mobile-app'),
    ev('r1', 'pr.merged', 'mobile-app', { pr: 230, title: 'bump kotlin' }),
    ev('r1', 'repo.done', 'mobile-app', { status: 'ok' }),
    ev('r1', 'run.finished', undefined, { merged: 1, approvals: 0, fixes: 0, branchesDeleted: 0, errors: 0 }),
  ];
  const latest = [
    ev('r2', 'run.started'),
    ev('r2', 'repo.started', 'billing-api'),
    ev('r2', 'pr.merged', 'billing-api', { pr: 412, title: 'bump fastify' }),
    ev('r2', 'repo.done', 'billing-api', { status: 'ok' }),
    ev('r2', 'repo.started', 'docs'),
    ev('r2', 'repo.done', 'docs', { status: 'ok' }),
    ev('r2', 'repo.started', 'infra-terraform-modules-shared'),
    ev('r2', 'repo.error', 'infra-terraform-modules-shared', { message: 'npm ci failed: ERESOLVE could not resolve peer dependency' }),
    ev('r2', 'repo.started', 'web-shop'),
    ev('r2', 'approval.requested', 'web-shop', { pr: 88, title: 'bump react-router', reason: 'major', url: 'https://github.com/acme/web-shop/pull/88' }),
    ev('r2', 'run.finished', undefined, { merged: 1, approvals: 1, fixes: 0, branchesDeleted: 0, errors: 1 }),
  ];
  return newestFirst([...older, ...latest]);
}

const NOW = Date.parse('2026-11-29T09:05:00.000Z');

describe('ActivityFeed', () => {
  test('empty feed: waiting message', () => {
    render(<ActivityFeed feed={[]} now={NOW} />);
    expect(screen.getByText('Waiting for events…')).toBeTruthy();
  });

  test('newest run expanded with its repos and full (unclipped) messages; older run collapsed', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    const runs = screen.getAllByRole('button', { name: /^Run / });
    expect(runs).toHaveLength(2);
    expect(runs[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(runs[1]!.getAttribute('aria-expanded')).toBe('false');
    const repos = screen.getAllByTestId('repo-name').map((n) => n.textContent);
    expect(repos).toEqual(['billing-api', 'infra-terraform-modules-shared', 'web-shop']);
    expect(screen.getByText('npm ci failed: ERESOLVE could not resolve peer dependency')).toBeTruthy();
    // bookkeeping is folded: "docs" only scanned
    expect(screen.getByText('1 more repository had nothing to do')).toBeTruthy();
    expect(screen.queryByText(/scan started/)).toBeNull();
  });

  test('run totals as chips', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    const head = screen.getAllByRole('button', { name: /^Run / })[0]!;
    expect(within(head).getByText('1 merged')).toBeTruthy();
    expect(within(head).getByText('1 approval')).toBeTruthy();
    expect(within(head).getByText('1 error')).toBeTruthy();
  });

  test('toggling an older run expands it', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    const older = screen.getAllByRole('button', { name: /^Run / })[1]!;
    fireEvent.click(older);
    expect(older.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('mobile-app')).toBeTruthy();
  });

  test('filter chips show counts and narrow the list', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    const errors = screen.getByRole('button', { name: 'Errors (1)' });
    expect(screen.getByRole('button', { name: 'All (4)' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(errors);
    expect(errors.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('repo-name').map((n) => n.textContent)).toEqual(['infra-terraform-modules-shared']);
  });

  test('a filter with no matches says so', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Findings (0)' }));
    expect(screen.getByText('No findings events in the recent activity.')).toBeTruthy();
  });

  test('approval items link to the PR', () => {
    render(<ActivityFeed feed={feed()} now={NOW} />);
    const link = screen.getByRole('link', { name: '#88' });
    expect(link.getAttribute('href')).toBe('https://github.com/acme/web-shop/pull/88');
  });

  test('a live run is marked and its running repo shown', () => {
    const live = newestFirst([ev('r9', 'run.started'), ev('r9', 'repo.started', 'web-shop')]);
    render(<ActivityFeed feed={live} now={NOW} />);
    expect(screen.getByText('live')).toBeTruthy();
    expect(screen.getByText('running')).toBeTruthy();
  });
});
