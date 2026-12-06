import type { PrSnapshot } from '@ghm/core';
import { describe, expect, test } from 'vitest';
import type { Config } from '@ghm/core';
import { decidePr, resolvePolicy, type MergePolicy } from '../src/policy/dependabot.js';
import { bumpDependency, classifyUpdate, type UpdateType } from '../src/policy/semver.js';

const NOW = new Date('2026-12-02T12:00:00Z');
const HOUR = 3_600_000;
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR).toISOString();
function policy(over: Partial<MergePolicy> = {}): MergePolicy {
  return { autoMergeTypes: ['patch', 'minor'], commitBumps: [], minReleaseAgeHours: 0, ...over };
}
/** Legacy call shape: no release age. */
const dp = (p: PrSnapshot, autoMergeTypes: readonly UpdateType[], commitBumps: readonly string[] = []) =>
  decidePr(p, policy({ autoMergeTypes, commitBumps }), NOW);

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
    baseRef: 'main',
    baseSha: 'base1',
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
test('conflict wins over checks', () => expect(dp(pr({ conflict: true, mergeable: false, mergeableState: 'dirty', checks: 'failure' }), ['patch', 'minor'])).toEqual({ kind: 'conflict', state: 'dirty' }));
test('green minor merges', () => expect(dp(pr({ title: 'Bump a from 1.0.0 to 1.1.0' }), ['patch', 'minor'])).toEqual({ kind: 'merge' }));
test('green major needs approval', () => expect(dp(pr({ title: 'Bump a from 1.0.0 to 2.0.0' }), ['patch', 'minor'])).toEqual({ kind: 'approve', reason: 'major' }));
test('pending skips', () => expect(dp(pr({ checks: 'pending' }), ['patch']).kind).toBe('pending'));
test('failing checks stay pending', () => expect(dp(pr({ checks: 'failure' }), ['patch'])).toEqual({ kind: 'pending', reason: 'checks-failed' }));
test('mergeable null treated as pending', () => expect(dp(pr({ mergeable: null }), ['patch', 'minor']).kind).toBe('pending'));
test('mergeable false without conflict treated as pending', () => expect(dp(pr({ mergeable: false, conflict: false }), ['patch', 'minor']).kind).toBe('pending'));

const both = ['patch', 'minor'] as const;
test('pending checks carry reason checks', () => expect(dp(pr({ checks: 'pending' }), both)).toEqual({ kind: 'pending', reason: 'checks' }));
test('mergeable null carries reason checks', () => expect(dp(pr({ mergeable: null }), both)).toEqual({ kind: 'pending', reason: 'checks' }));

// C1: manually fixed (or otherwise edited) PRs are never auto-merged.
test.each([
  ['green patch', {}],
  ['failing checks', { checks: 'failure' as const }],
  ['pending checks', { checks: 'pending' as const }],
  ['blocked', { mergeableState: 'blocked' }],
])('foreign commits → approve manual-fix (%s)', (_name, over) =>
  expect(dp(pr({ title: 'Bump lodash from 4.17.20 to 4.17.21', foreignCommits: true, ...over }), both)).toEqual({ kind: 'approve', reason: 'manual-fix' }),
);

// I1: only clean / has_hooks are auto-merged.
test.each(['clean', 'has_hooks'])('green patch with mergeable_state %s merges', (mergeableState) =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 1.0.1', mergeableState }), both)).toEqual({ kind: 'merge' }),
);
test.each(['blocked', 'unstable', 'unknown', 'draft', null])('green PR with mergeable_state %s → pending blocked', (mergeableState) =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 1.0.1', mergeableState }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('mergeable false without conflict → pending blocked', () =>
  expect(dp(pr({ mergeable: false, mergeableState: 'blocked' }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('dirty → conflict dirty', () => expect(dp(pr({ conflict: true, mergeable: false, mergeableState: 'dirty' }), both)).toEqual({ kind: 'conflict', state: 'dirty' }));
test('behind → conflict behind', () => expect(dp(pr({ mergeableState: 'behind' }), both)).toEqual({ kind: 'conflict', state: 'behind' }));
test('behind major → conflict behind (rebased before it reaches approval)', () =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 2.0.0', mergeableState: 'behind' }), both)).toEqual({ kind: 'conflict', state: 'behind' }));
test('dirty PR with foreign commits → conflict, not approval', () =>
  expect(dp(pr({ foreignCommits: true, mergeable: false, mergeableState: 'dirty' }), both)).toEqual({ kind: 'conflict', state: 'dirty' }));
test('clean PR with foreign commits still → approve manual-fix', () =>
  expect(dp(pr({ foreignCommits: true }), both)).toEqual({ kind: 'approve', reason: 'manual-fix' }));
test('failing checks on an unstable PR stay pending', () =>
  expect(dp(pr({ checks: 'failure', mergeableState: 'unstable' }), both)).toEqual({ kind: 'pending', reason: 'checks-failed' }),
);

// Corrected I1 ruling: majors reach the approval queue whatever mergeable_state says.
test.each(['blocked', 'unstable', null])('green major with mergeable_state %s → approve major', (mergeableState) =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 2.0.0', mergeableState }), both)).toEqual({ kind: 'approve', reason: 'major' }),
);
test('green unparseable (grouped) bump that is blocked → approve major', () =>
  expect(dp(pr({ title: 'Bump the npm group with 5 updates', mergeableState: 'blocked' }), both)).toEqual({ kind: 'approve', reason: 'major' }),
);
test('green minor that is blocked → pending blocked', () =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 1.1.0', mergeableState: 'blocked' }), both)).toEqual({ kind: 'pending', reason: 'blocked' }),
);
test('green minor not in autoMergeTypes, blocked → approve as today', () =>
  expect(dp(pr({ title: 'Bump a from 1.0.0 to 1.1.0', mergeableState: 'blocked' }), ['patch'])).toEqual({ kind: 'approve', reason: 'major' }),
);
test('failing checks with mergeable false (no conflict) → pending', () =>
  expect(dp(pr({ checks: 'failure', mergeable: false, mergeableState: 'blocked' }), both)).toEqual({ kind: 'pending', reason: 'checks-failed' }),
);

describe('commitBumps', () => {
  const kk = (over: Partial<PrSnapshot> = {}) => pr({ title: 'Bump kiosk-kit from `ef323d4` to `76052bf` in /apps/hello', ...over });
  test('allow-listed git-commit bump merges', () => expect(dp(kk(), both, ['kiosk-kit'])).toEqual({ kind: 'merge' }));
  test('conventional-commit prefix still matches', () =>
    expect(dp(kk({ title: 'build(deps): bump kiosk-kit from `ef323d4` to `76052bf`' }), both, ['kiosk-kit'])).toEqual({ kind: 'merge' }));
  test('not allow-listed → approve', () => expect(dp(kk(), both, ['other'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('default (no list) → approve', () => expect(dp(kk(), both)).toEqual({ kind: 'approve', reason: 'major' }));
  test('allow-listed but blocked → pending blocked', () =>
    expect(dp(kk({ mergeableState: 'blocked' }), both, ['kiosk-kit'])).toEqual({ kind: 'pending', reason: 'blocked' }));
  test('allow-listed with foreign commits → approve manual-fix', () =>
    expect(dp(kk({ foreignCommits: true }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'manual-fix' }));
  test('allow-listed with failing checks → pending', () => expect(dp(kk({ checks: 'failure' }), both, ['kiosk-kit']).kind).toBe('pending'));
  test('allow-listed name in a version bump uses semver', () =>
    expect(dp(pr({ title: 'Bump kiosk-kit from 1.0.0 to 2.0.0' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('name must match exactly', () =>
    expect(dp(kk({ title: 'Bump kiosk-kit-extra from `ef323d4` to `76052bf`' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
  test('grouped PR never matches', () =>
    expect(dp(pr({ title: 'Bump the cargo group with 2 updates' }), both, ['kiosk-kit'])).toEqual({ kind: 'approve', reason: 'major' }));
});

describe('minimum release age', () => {
  const patch = (createdAt: string, over: Partial<PrSnapshot> = {}) => pr({ title: 'Bump a from 1.0.0 to 1.0.1', createdAt, ...over });
  const age72 = policy({ minReleaseAgeHours: 72 });
  test('71h old green patch → pending too-new', () => expect(decidePr(patch(ago(71)), age72, NOW)).toEqual({ kind: 'pending', reason: 'too-new' }));
  test('exactly 72h old → merge', () => expect(decidePr(patch(ago(72)), age72, NOW)).toEqual({ kind: 'merge' }));
  test('73h old → merge', () => expect(decidePr(patch(ago(73)), age72, NOW)).toEqual({ kind: 'merge' }));
  test('unparseable createdAt → too-new', () => expect(decidePr(patch('garbage'), age72, NOW)).toEqual({ kind: 'pending', reason: 'too-new' }));
  test('createdAt in the future → too-new', () => expect(decidePr(patch(ago(-1)), age72, NOW)).toEqual({ kind: 'pending', reason: 'too-new' }));
  test('age 0 skips the check, even for unparseable createdAt', () => expect(decidePr(patch('garbage'), policy(), NOW)).toEqual({ kind: 'merge' }));
  test('young major is not delayed', () =>
    expect(decidePr(pr({ title: 'Bump a from 1.0.0 to 2.0.0', createdAt: ago(1) }), age72, NOW)).toEqual({ kind: 'approve', reason: 'major' }));
  test('young allow-listed commit bump → too-new', () =>
    expect(decidePr(pr({ title: 'Bump kiosk-kit from `ef323d4` to `76052bf`', createdAt: ago(1) }), policy({ minReleaseAgeHours: 72, commitBumps: ['kiosk-kit'] }), NOW))
      .toEqual({ kind: 'pending', reason: 'too-new' }));
  test('young PR with failing checks still stays pending', () => expect(decidePr(patch(ago(1), { checks: 'failure' }), age72, NOW)).toEqual({ kind: 'pending', reason: 'checks-failed' }));
});

test.each([
  ['Bump @types/node from 20.1.0 to 20.2.0 in /web', '@types/node'],
  ['chore(deps): bump react from 18.3.1 to 19.0.0', 'react'],
  ['Bump kiosk-kit from `ef323d4` to `76052bf` in /apps/hello', 'kiosk-kit'],
  ['Bump the npm group with 5 updates', null],
  ['Bump the npm group across 1 directory with 2 updates', null],
])('bumpDependency(%j) is %j', (t, e) => expect(bumpDependency(t)).toBe(e));

describe('resolvePolicy', () => {
  const global = (overrides: Config['dependabot']['overrides'] = []): Config['dependabot'] => ({
    autoMergeTypes: ['patch', 'minor'], mergeMethod: 'squash', commitBumps: ['kiosk-kit'], minReleaseAgeHours: 0, overrides,
  });
  const tauri = 'Bump tauri from 2.1.0 to 2.1.1';
  test('no overrides → global values', () =>
    expect(resolvePolicy(global(), 'app', tauri)).toEqual({ autoMergeTypes: ['patch', 'minor'], commitBumps: ['kiosk-kit'], minReleaseAgeHours: 0 }));
  test('per field, the first matching override that sets it wins', () =>
    expect(resolvePolicy(global([{ dependency: 'tauri*', autoMergeTypes: [] }, { repo: 'app', autoMergeTypes: ['patch'], minReleaseAgeHours: 5 }]), 'app', tauri))
      .toEqual({ autoMergeTypes: [], commitBumps: [], minReleaseAgeHours: 5 }));
  test('global autoMergeTypes: [] keeps the commit-bump allow-list', () =>
    expect(resolvePolicy({ ...global(), autoMergeTypes: [] }, 'app', tauri).commitBumps).toEqual(['kiosk-kit']));
  test('repo and dependency must both match', () =>
    expect(resolvePolicy(global([{ repo: 'x', dependency: 'tauri*', autoMergeTypes: [] }]), 'y', tauri).autoMergeTypes).toEqual(['patch', 'minor']));
  test('age-only override keeps global autoMergeTypes', () =>
    expect(resolvePolicy(global([{ repo: 'app', minReleaseAgeHours: 168 }]), 'app', tauri))
      .toEqual({ autoMergeTypes: ['patch', 'minor'], commitBumps: ['kiosk-kit'], minReleaseAgeHours: 168 }));
  test('scoped npm dependency matches a scope pattern', () =>
    expect(resolvePolicy(global([{ dependency: '@types/*', minReleaseAgeHours: 1 }]), 'web', 'Bump @types/node from 20.1.0 to 20.2.0 in /web').minReleaseAgeHours).toBe(1));
  test('grouped PR matches a repo-only override but not a dependency override', () => {
    const grouped = 'Bump the npm group with 5 updates';
    expect(resolvePolicy(global([{ dependency: '*', minReleaseAgeHours: 9 }]), 'app', grouped).minReleaseAgeHours).toBe(0);
    expect(resolvePolicy(global([{ repo: 'app', minReleaseAgeHours: 9 }]), 'app', grouped).minReleaseAgeHours).toBe(9);
  });
});

describe('resolvePolicy review fixes', () => {
  const g = (overrides: Config['dependabot']['overrides']): Config['dependabot'] => ({
    autoMergeTypes: ['patch', 'minor'], mergeMethod: 'squash', commitBumps: ['kiosk-kit'], minReleaseAgeHours: 0, overrides,
  });
  const kk = 'Bump kiosk-kit from `ef323d4` to `76052bf`';
  test('an override with autoMergeTypes: [] also blocks allow-listed commit bumps', () => {
    const p = resolvePolicy(g([{ repo: 'pikiosk-*', autoMergeTypes: [] }]), 'pikiosk-app', kk);
    expect(decidePr(pr({ title: kk }), p, NOW)).toEqual({ kind: 'approve', reason: 'major' });
  });
  test('each field comes from the first matching override that sets it', () =>
    expect(resolvePolicy(g([{ repo: 'pikiosk-*', minReleaseAgeHours: 168 }, { dependency: 'tauri*', autoMergeTypes: [] }]), 'pikiosk-x', 'Bump tauri from 2.1.0 to 2.1.1'))
      .toEqual({ autoMergeTypes: [], commitBumps: [], minReleaseAgeHours: 168 }));
  test('dependency and repo patterns ignore case', () => {
    expect(resolvePolicy(g([{ dependency: 'django', autoMergeTypes: [] }]), 'app', 'Bump Django from 4.2.0 to 4.2.1').autoMergeTypes).toEqual([]);
    expect(resolvePolicy(g([{ repo: 'PiKiosk-*', autoMergeTypes: [] }]), 'pikiosk-app', 'Bump a from 1.0.0 to 1.0.1').autoMergeTypes).toEqual([]);
  });
});
