import { findingId, type Finding, type HygieneInput } from '@ghm/core';
import { describe, expect, test } from 'vitest';
import { auditHygiene } from '../src/policy/hygiene.js';
import { auditWorkflow } from '../src/policy/workflows.js';

const REPO = 'pierrejochem/demo';
const PATH = '.github/workflows/ci.yml';
const SHA = 'a'.repeat(40);

const audit = (yaml: string) => auditWorkflow(REPO, PATH, yaml);
const rules = (fs: Finding[]) => fs.map((f) => f.rule);
const byRule = (fs: Finding[], rule: string) => fs.filter((f) => f.rule === rule);

/** Workflow with top-level permissions so only the rule under test fires. */
function wf(on: string, steps: string, extraJob = ''): string {
  return `on: ${on}
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
${extraJob}    steps:
${steps}`;
}

describe('unpinned-action', () => {
  test('tag ref is reported with path:job:stepIndex location', () => {
    const fs = audit(wf('push', `      - run: echo hi\n      - uses: actions/checkout@v4\n`));
    expect(fs).toEqual([
      {
        id: findingId(REPO, 'workflow', 'unpinned-action', `${PATH}:build:1`),
        repo: REPO,
        source: 'workflow',
        rule: 'unpinned-action',
        severity: 'low',
        title: expect.stringContaining('actions/checkout@v4'),
        location: `${PATH}:build:1`,
      },
    ]);
  });
  test('ref without @ is reported', () =>
    expect(rules(audit(wf('push', `      - uses: actions/checkout\n`)))).toEqual(['unpinned-action']));
  test('short SHA is reported', () =>
    expect(rules(audit(wf('push', `      - uses: actions/checkout@abc1234\n`)))).toEqual(['unpinned-action']));
  test('SHA-pinned action → no finding', () =>
    expect(audit(wf('push', `      - uses: actions/checkout@${SHA} # v4\n`))).toEqual([]));
  test('local ./ action → no finding', () => expect(audit(wf('push', `      - uses: ./.github/actions/setup\n`))).toEqual([]));
  test('docker:// without digest is reported, with @sha256: is not', () => {
    expect(rules(audit(wf('push', `      - uses: docker://alpine:3.20\n`)))).toEqual(['unpinned-action']);
    expect(audit(wf('push', `      - uses: docker://alpine@sha256:${'b'.repeat(64)}\n`))).toEqual([]);
  });
  test('job-level reusable workflow uses: is checked', () => {
    const y = `on: push
permissions: {}
jobs:
  call:
    uses: org/repo/.github/workflows/x.yml@main
  pinned:
    uses: org/repo/.github/workflows/x.yml@${SHA}
  local:
    uses: ./.github/workflows/y.yml
`;
    const fs = audit(y);
    expect(fs.map((f) => [f.rule, f.location])).toEqual([['unpinned-action', `${PATH}:call`]]);
  });
});

describe('prt-head-checkout', () => {
  const headCheckout = `      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`;
  test.each([
    ['string', 'pull_request_target'],
    ['array', '[push, pull_request_target]'],
    ['map', '\n  pull_request_target:\n    types: [opened]'],
  ])('on as %s + head checkout → high finding', (_kind, on) => {
    const fs = byRule(audit(wf(on, headCheckout)), 'prt-head-checkout');
    expect(fs).toHaveLength(1);
    expect(fs[0]).toMatchObject({ severity: 'high', source: 'workflow', location: `${PATH}:build:0` });
  });
  test('pull_request_target without head checkout → none', () =>
    expect(audit(wf('pull_request_target', `      - uses: actions/checkout@${SHA}\n`))).toEqual([]));
  test('pull_request (not _target) with head checkout → none', () =>
    expect(audit(wf('pull_request', headCheckout))).toEqual([]));
});

describe('permissions-broad', () => {
  test('no top-level and no job-level permissions → one finding per job', () => {
    const y = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps: [{ run: echo }]
  b:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps: [{ run: echo }]
  c:
    runs-on: ubuntu-latest
    steps: [{ run: echo }]
`;
    const fs = audit(y);
    expect(fs.map((f) => [f.rule, f.severity, f.location])).toEqual([
      ['permissions-broad', 'medium', `${PATH}:a`],
      ['permissions-broad', 'medium', `${PATH}:c`],
    ]);
    expect(fs[0]!.id).toBe(findingId(REPO, 'workflow', 'permissions-broad', `${PATH}:a`));
  });
  test('top-level write-all → workflow-level finding', () => {
    const y = `on: push
permissions: write-all
jobs:
  a:
    runs-on: ubuntu-latest
    steps: [{ run: echo }]
`;
    expect(audit(y).map((f) => [f.rule, f.location])).toEqual([['permissions-broad', PATH]]);
  });
  test('job-level write-all → job-level finding', () => {
    const y = `on: push
permissions: read-all
jobs:
  a:
    runs-on: ubuntu-latest
    permissions: write-all
    steps: [{ run: echo }]
`;
    expect(audit(y).map((f) => [f.rule, f.location])).toEqual([['permissions-broad', `${PATH}:a`]]);
  });
  test('top-level permissions present, jobs without → none', () =>
    expect(audit(wf('push', `      - run: echo\n`))).toEqual([]));
});

describe('workflow-parse-error', () => {
  test('invalid YAML → one low finding, no throw', () => {
    const fs = audit('on: push\njobs:\n  a: [unclosed\n');
    expect(fs).toEqual([
      {
        id: findingId(REPO, 'workflow', 'workflow-parse-error', PATH),
        repo: REPO,
        source: 'workflow',
        rule: 'workflow-parse-error',
        severity: 'low',
        title: expect.any(String),
        location: PATH,
      },
    ]);
  });
  test('non-mapping document → parse error finding', () =>
    expect(rules(audit('- just\n- a list\n'))).toEqual(['workflow-parse-error']));
  test('empty file → parse error finding', () => expect(rules(audit(''))).toEqual(['workflow-parse-error']));
});

describe('auditHygiene', () => {
  const ok: HygieneInput = {
    hasBranchProtection: true,
    hasDependabotConfig: true,
    secretScanningEnabled: true,
    hasSecurityMd: true,
    isEmpty: false,
  };
  const run = (over: Partial<HygieneInput>) => auditHygiene(REPO, { ...ok, ...over });

  test('healthy repo → no findings', () => expect(run({})).toEqual([]));
  test('no-branch-protection (medium)', () => {
    expect(run({ hasBranchProtection: false })).toEqual([
      {
        id: findingId(REPO, 'hygiene', 'no-branch-protection', 'no-branch-protection'),
        repo: REPO,
        source: 'hygiene',
        rule: 'no-branch-protection',
        severity: 'medium',
        title: expect.any(String),
        location: 'no-branch-protection',
      },
    ]);
  });
  test('no-dependabot-config (low)', () =>
    expect(run({ hasDependabotConfig: false }).map((f) => [f.rule, f.severity])).toEqual([
      ['no-dependabot-config', 'low'],
    ]));
  test('secret-scanning-disabled (medium) only when false', () => {
    expect(run({ secretScanningEnabled: false }).map((f) => [f.rule, f.severity])).toEqual([
      ['secret-scanning-disabled', 'medium'],
    ]);
    expect(run({ secretScanningEnabled: null })).toEqual([]);
  });
  test('no-security-md (low)', () =>
    expect(run({ hasSecurityMd: false }).map((f) => [f.rule, f.severity])).toEqual([['no-security-md', 'low']]));
  test('empty repo → only no-dependabot-config and no-security-md', () => {
    const fs = auditHygiene(REPO, {
      hasBranchProtection: false,
      hasDependabotConfig: false,
      secretScanningEnabled: false,
      hasSecurityMd: false,
      isEmpty: true,
    });
    expect(rules(fs).sort()).toEqual(['no-dependabot-config', 'no-security-md']);
  });
});
