import type { RepoRow } from '@ghm/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { cityCols, RepoTiles } from '../src/components/RepoTiles.js';

afterEach(cleanup);

const repo = (name: string, status: RepoRow['status'], message?: string): RepoRow => ({ name, status, lastRunId: 'r', ...(message ? { message } : {}) });

describe('RepoTiles', () => {
  test('city is 4..12 blocks wide', () => {
    expect([0, 1, 16, 17, 50, 400].map(cityCols)).toEqual([4, 4, 4, 5, 8, 12]);
  });

  test('one focusable block per repo, filler blocks hidden, caption follows focus', () => {
    const repos = Object.fromEntries([repo('b', 'ok'), repo('a', 'failing', 'checks red'), repo('c', 'pending')].map((r) => [r.name, r]));
    const { container } = render(<RepoTiles repos={repos} />);
    const tiles = screen.getAllByRole('listitem').filter((li) => li.tabIndex === 0);
    expect(tiles.map((t) => t.getAttribute('aria-label'))).toEqual(['a: failing (checks red)', 'b: ok', 'c: pending']);
    expect(container.querySelectorAll('.tile-empty[aria-hidden="true"]')).toHaveLength(16 - 3);
    expect(container.querySelector('.city-caption')!.textContent).toBe('1 healthy, 1 pending, 1 failing. Point at a block for details.');
    fireEvent.focus(tiles[0]!);
    expect(container.querySelector('.city-caption')!.textContent).toBe('afailing: checks red');
    fireEvent.blur(tiles[0]!);
    expect(container.querySelector('.city-caption')!.textContent).toMatch(/^1 healthy/);
  });

  test('empty state', () => {
    render(<RepoTiles repos={{}} />);
    expect(screen.getByText('No repos seen yet.')).toBeTruthy();
  });
});
