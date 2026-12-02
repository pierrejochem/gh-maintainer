import type { PrSnapshot } from '@ghm/core';
import { describe, expect, test } from 'vitest';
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
    mergeableState: 'clean',
    headSha: 'sha1',
    foreignCommits: false,
    createdAt: '2026-01-01T00:00:00Z',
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
  ['Bump toml from 1.2.1+spec-1.1.0 to 1.2.3+spec-1.1.0 in /apps/weather', 'patch'],
  ['Bump toml from 1.2.1+spec-1.0.0 to 1.2.3+spec-1.1.0', 'major'],
  ['Bump foo from 1.2.1 to 1.2.3+build.5', 'major'],
  ['Bump foo from 1.2.1-rc.1+b to 1.2.3+b', 'major'],
  ['Bump kiosk-kit from `ef323d4` to `76052bf` in /apps/hello', 'major'],
  ['Bump foo from 0.1.0 to 0.2.0', 'major'],
  ['Bump foo from 0.1.0 to 0.1.1', 'patch'],
  ['Bump foo from 0.0.1 to 0.0.2', 'major'],
  ['Bump foo from 0.0.1 to 0.1.0', 'major'],
  ['Bump foo from 1.3.0 to 1.2.0', 'major'],
  ['Bump foo from 1.2.4 to 1.2.3', 'major'],
  ['Bump foo from 1.2.3 to 1.2.4', 'patch'],
  ['Bump foo from 1.2.0 to 1.3.0', 'minor'],
])('classify %s', (t, e) => expect(classifyUpdate(t, '')).toBe(e));
test('conflict wins over checks', () => expect(decidePr(pr({ conflict: true, checks: 'success' }), ['patch', 'minor'])).toEqual({ kind: 'rebase' }));
test('green minor merges', () => expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.1.0' }), ['patch', 'minor'])).toEqual({ kind: 'merge' }));
test('green major needs approval', () => expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 2.0.0' }), ['patch', 'minor'])).toEqual({ kind: 'approve', reason: 'major' }));
test('pending skips', () => expect(decidePr(pr({ checks: 'pending' }), ['patch']).kind).toBe('pending'));
test('failure fixes', () => expect(decidePr(pr({ checks: 'failure' }), ['patch']).kind).toBe('fix'));
test('mergeable null treated as pending', () => expect(decidePr(pr({ mergeable: null }), ['patch', 'minor']).kind).toBe('pending'));
test('mergeable false without conflict treated as pending', () => expect(decidePr(pr({ mergeable: false, conflict: false }), ['patch', 'minor']).kind).toBe('pending'));

const both = ['patch', 'minor'] as const;
test('pending checks carry reason checks', () => expect(decidePr(pr({ checks: 'pending' }), both)).toEqual({ kind: 'pending', reason: 'checks' }));
test('mergeable null carries reason checks', () => expect(decidePr(pr({ mergeable: null }), both)).toEqual({ kind: 'pending', reason: 'checks' }));

// C1: AI-fixed (or otherwise edited) PRs are never auto-merged.
test.each([
  ['green patch', {}],
  ['conflict', { conflict: true, mergeable: false, mergeableState: 'dirty' }],
  ['failing checks', { checks: 'failure' as const }],
  ['pending checks', { checks: 'pending' as const }],
  ['blocked', { mergeableState: 'blocked' }],
])('foreign commits → approve ai-fix (%s)', (_name, over) =>
  expect(decidePr(pr({ title: 'Bump lodash from 4.17.20 to 4.17.21', foreignCommits: true, ...over }), both)).toEqual({ kind: 'approve', reason: 'ai-fix' }),
);

// I1: only clean / has_hooks are auto-merged.
test.each(['clean', 'has_hooks'])('green patch with mergeable_state %s merges', (mergeableState) =>
  expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.0.1', mergeableState }), both)).toEqual({ kind: 'merge' }),
);
test.each(['blocked', 'behind', 'unstable', 'unknown', 'draft', null])('green PR with mergeable_state %s → pending blocked', (mergeableState) =>
  expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.0.1', mergeableState }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('mergeable false without conflict → pending blocked', () =>
  expect(decidePr(pr({ mergeable: false, mergeableState: 'blocked' }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('dirty stays rebase', () => expect(decidePr(pr({ conflict: true, mergeable: false, mergeableState: 'dirty' }), both)).toEqual({ kind: 'rebase' }));
test('failing checks on an unstable PR still go to the fixer', () =>
  expect(decidePr(pr({ checks: 'failure', mergeableState: 'unstable' }), both)).toEqual({ kind: 'fix' }),
);

// Corrected I1 ruling: majors reach the approval queue whatever mergeable_state says.
test.each(['blocked', 'behind', 'unstable', null])('green major with mergeable_state %s → approve major', (mergeableState) =>
  expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 2.0.0', mergeableState }), both)).toEqual({ kind: 'approve', reason: 'major' }),
);
test('green unparseable (grouped) bump that is blocked → approve major', () =>
  expect(decidePr(pr({ title: 'Bump the npm group with 5 updates', mergeableState: 'blocked' }), both)).toEqual({ kind: 'approve', reason: 'major' }),
);
test('green minor that is blocked → pending blocked', () =>
  expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.1.0', mergeableState: 'blocked' }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('green minor not in autoMergeTypes, blocked → approve as today', () =>
  expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 1.1.0', mergeableState: 'blocked' }), ['patch'])).toEqual({ kind: 'approve', reason: 'major' }),
);
test('failing checks with mergeable false (no conflict) → fix', () =>
  expect(decidePr(pr({ checks: 'failure', mergeable: false, mergeableState: 'blocked' }), both)).toEqual({ kind: 'fix' }),
);

describe('commitBumps', () => {
  const kk = (over: Partial<PrSnapshot> = {}) => pr({ title: 'Bump kiosk-kit from `ef323d4` to `76052bf` in /apps/hello', ...over });
  test('allow-listed git-commit bump merges', () => expect(decidePr(kk(), both, ['kiosk-kit'])).toEqual({ kind: 'merge' }));
  test('conventional-commit prefix still matches', () =>
    expect(decidePr(kk({ title: 'build(deps): bump kiosk-kit from `ef323d4` to `76052bf`' }), both, ['kiosk-kit'])).toEqual({ kind: 'merge' }));
  test('not allow-listed → approve', () => expect(decidePr(kk(), both, ['other'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('default (no list) → approve', () => expect(decidePr(kk(), both)).toEqual({ kind: 'approve', reason: 'major' }));
  test('allow-listed but blocked → pending blocked', () =>
    expect(decidePr(kk({ mergeableState: 'blocked' }), both, ['kiosk-kit'])).toEqual({ kind: 'pending', reason: 'blocked' }));
  test('allow-listed with foreign commits → approve ai-fix', () =>
    expect(decidePr(kk({ foreignCommits: true }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'ai-fix' }));
  test('allow-listed with failing checks → fix', () => expect(decidePr(kk({ checks: 'failure' }), both, ['kiosk-kit']).kind).toBe('fix'));
  test('allow-listed name in a version bump uses semver', () =>
    expect(decidePr(pr({ title: 'Bump kiosk-kit from 1.0.0 to 2.0.0' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('name must match exactly', () =>
    expect(decidePr(kk({ title: 'Bump kiosk-kit-extra from `ef323d4` to `76052bf`' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('grouped PR never matches', () =>
    expect(decidePr(pr({ title: 'Bump the cargo group with 2 updates' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
});
