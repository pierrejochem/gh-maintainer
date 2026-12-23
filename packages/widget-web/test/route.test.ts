import { describe, expect, test } from 'vitest';
import { parseFixTarget, parseHash, ROUTES } from '../src/route.js';

describe('parseHash', () => {
  test('existing routes are unchanged', () => {
    expect(parseHash('')).toBe('dashboard');
    expect(parseHash('#/')).toBe('dashboard');
    expect(parseHash('#/config')).toBe('config');
    expect(parseHash('#/about/')).toBe('about');
    expect(parseHash('#/nope')).toBe('dashboard');
  });
  test('parseHash maps #/runs', () => {
    expect(parseHash('#/runs')).toBe('runs');
    expect(parseHash('#/runs/')).toBe('runs');
    expect(ROUTES.map((r) => r.route)).toContain('runs');
  });
  test('a valid fix hash is the fix route', () => {
    expect(parseHash('#/fix/acme%2Fapi/142')).toBe('fix');
    expect(parseHash('#/fix/demo/7/')).toBe('fix');
  });
  test('an invalid fix hash falls back to the dashboard', () => {
    expect(parseHash('#/fix/demo/0')).toBe('dashboard');
    expect(parseHash('#/fix/demo')).toBe('dashboard');
  });
  test('the nav does not list the fix route', () => {
    expect(ROUTES.map((r) => r.route)).not.toContain('fix');
  });
});

describe('parseFixTarget', () => {
  test('leading zeros are accepted', () => {
    expect(parseFixTarget('#/fix/demo/007')).toEqual({ repo: 'demo', pr: 7 });
  });
  test('decodes the repo and parses the pr', () => {
    expect(parseFixTarget('#/fix/acme%2Fapi/142')).toEqual({
      repo: 'acme/api',
      pr: 142,
    });
    expect(parseFixTarget('#/fix/demo/7')).toEqual({ repo: 'demo', pr: 7 });
  });
  test.each([
    '',
    '#/',
    '#/config',
    '#/fix',
    '#/fix/demo',
    '#/fix//7',
    '#/fix/demo/0',
    '#/fix/demo/-3',
    '#/fix/demo/abc',
    '#/fix/demo/1.5',
    '#/fix/demo/1e3',
    '#/fix/demo/+5',
    '#/fix/demo/99999999999999999999',
    '#/fix/%E0%A4%A/7',
    '#/fix/demo/7/extra',
  ])('null for %j', (h) => {
    expect(parseFixTarget(h)).toBeNull();
  });
});

describe('housekeeping route', () => {
  test('parseHash maps #/housekeeping and the header lists it', () => {
    expect(parseHash('#/housekeeping')).toBe('housekeeping');
    expect(parseHash('#/housekeeping/')).toBe('housekeeping');
    expect(ROUTES).toContainEqual({ route: 'housekeeping', hash: '#/housekeeping', label: 'Housekeeping' });
  });
});
