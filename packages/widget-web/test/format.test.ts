import { describe, expect, test } from 'vitest';
import { lastRunLabel } from '../src/format.js';

describe('lastRunLabel()', () => {
  const start = '2026-11-29T10:00:00.000Z';
  const at = (s: number) => Date.parse(start) + s * 1000;

  test('within 5 s: "last run just now" (not "now ago")', () => {
    expect(lastRunLabel(start, at(2))).toBe('last run just now');
  });

  test('older: "last run <age> ago"', () => {
    expect(lastRunLabel(start, at(42))).toBe('last run 42s ago');
    expect(lastRunLabel(start, at(2 * 3600 + 5 * 60))).toBe('last run 2h 5m ago');
  });
});
