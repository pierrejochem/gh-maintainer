import type { PrSnapshot } from '@ghm/core';
import { expect, test } from 'vitest';
import { decidePr } from '../src/policy/dependabot.js';
import { classifyUpdate } from '../src/policy/semver.js';

function pr(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    number: 1,
    title: 'Bump vite from 5.1.0 to 5.4.2',
    body: '',
    checks: 'success',
    mergeable: true,
    conflict: false,
    ...over,
  };
}

test.each([
  ['Bump lodash from 4.17.20 to 4.17.21', 'patch'],
  ['Bump vite from 5.1.0 to 5.4.2', 'minor'],
  ['chore(deps): bump react from 18.3.1 to 19.0.0', 'major'],
  ['Bump the npm group with 5 updates', 'major'],
  ['Bump actions/checkout from 3 to 4', 'major'],
  ['Bump foo from v1.2 to v1.3', 'minor'],
  ['Update foo requirement from >=1.0,<2.0 to >=1.0,<3.0', 'major'],
  ['Bump actions/x from a1b2c3d to a1f9e8d', 'major'],
  ['Bump foo from 1.2.3-rc.1 to 1.2.3', 'major'],
  ['Bump foo from 1.2.3 to 1.2.3', 'major'],
])('classify %s', (t, e) => expect(classifyUpdate(t, '')).toBe(e));
test('conflict wins over checks', () => expect(decidePr(pr({ conflict: true, checks: 'success' }), ['patch', 'minor'])).toEqual({ kind: 'rebase' }));
test('green minor merges', () => expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.1.0' }), ['patch', 'minor'])).toEqual({ kind: 'merge' }));
test('green major needs approval', () => expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 2.0.0' }), ['patch', 'minor'])).toEqual({ kind: 'approve', reason: 'major' }));
test('pending skips', () => expect(decidePr(pr({ checks: 'pending' }), ['patch']).kind).toBe('pending'));
test('failure fixes', () => expect(decidePr(pr({ checks: 'failure' }), ['patch']).kind).toBe('fix'));
test('mergeable null treated as pending', () => expect(decidePr(pr({ mergeable: null }), ['patch', 'minor']).kind).toBe('pending'));
test('mergeable false without conflict treated as pending', () => expect(decidePr(pr({ mergeable: false, conflict: false }), ['patch', 'minor']).kind).toBe('pending'));
