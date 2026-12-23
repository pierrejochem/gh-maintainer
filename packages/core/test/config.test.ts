import { expect, test } from 'vitest';
import { parse } from 'yaml';
import { DependabotConfigSchema, isGitHubLogin, loadConfig } from '../src/index.js';

test('loadConfig applies spec defaults', () => {
  const c = loadConfig('owner: pierrejochem');
  expect(c.dryRun).toBe(true);
  expect(c.branches.staleDays).toBe(90);
  expect(c.dependabot.autoMergeTypes).toEqual(['patch', 'minor']);
  expect(c.dependabot.commitBumps).toEqual([]);
  expect(c.branches.keep).toEqual(['main', 'master', 'develop', 'release/*']);
});

test('loadConfig rejects unknown merge type', () =>
  expect(() => loadConfig('owner: x\ndependabot: {autoMergeTypes: [huge]}')).toThrow());

test('a fixer section is rejected: the fixer is gone', () => {
  expect(() => loadConfig('owner: octocat\nfixer: {enabled: false}')).toThrow();
  expect(() => loadConfig('owner: octocat\nfixer: {}')).toThrow();
});

test('owner is required: no built-in default account', () => {
  expect(() => loadConfig('dryRun: true')).toThrow(/owner/);
  expect(() => loadConfig('')).toThrow(/owner/);
});

test.each(['CHANGE_ME', '-leading-dash', 'has space', 'a'.repeat(40), ''])('owner %j is not a valid GitHub login', (owner) => {
  expect(() => loadConfig(`owner: "${owner}"`)).toThrow(/owner/);
});

test.each(['octocat', 'my-org', 'A1', 'a'.repeat(39)])('owner %j is accepted', (owner) => {
  expect(loadConfig(`owner: ${owner}`).owner).toBe(owner);
});

test('isGitHubLogin()', () => {
  expect(isGitHubLogin('octocat')).toBe(true);
  expect(isGitHubLogin('CHANGE_ME')).toBe(false);
  expect(isGitHubLogin(undefined)).toBe(false);
});

test('dependabot release age and overrides default to no-op', () => {
  const c = loadConfig('owner: me');
  expect(c.dependabot.minReleaseAgeHours).toBe(0);
  expect(c.dependabot.overrides).toEqual([]);
});

test('dependabot overrides parse', () => {
  const c = loadConfig('owner: me\ndependabot: {overrides: [{repo: "pikiosk-*", dependency: "tauri*", autoMergeTypes: [], minReleaseAgeHours: 168}]}');
  expect(c.dependabot.overrides).toEqual([{ repo: 'pikiosk-*', dependency: 'tauri*', autoMergeTypes: [], minReleaseAgeHours: 168 }]);
});

test('an override needs repo or dependency', () =>
  expect(() => loadConfig('owner: me\ndependabot: {overrides: [{autoMergeTypes: []}]}')).toThrow(/repo or dependency/));

test('override keys are strict and release age is non-negative', () => {
  expect(() => loadConfig('owner: me\ndependabot: {overrides: [{repo: a, typo: 1}]}')).toThrow();
  expect(() => loadConfig('owner: me\ndependabot: {minReleaseAgeHours: -1}')).toThrow();
  expect(() => loadConfig('owner: me\ndependabot: {overrides: [{repo: a, minReleaseAgeHours: -1}]}')).toThrow();
});

test('dependabot.conflicts defaults', () => {
  const c = loadConfig('owner: me');
  expect(c.dependabot.conflicts).toEqual({ enabled: true, recreateAfterHours: 24, manualAfterHours: 48 });
});

test('dependabot.conflicts rejects manualAfterHours <= recreateAfterHours; fixAfterHours is rejected', () => {
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 24, manualAfterHours: 24}}')).toThrow();
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {fixAfterHours: 72}}')).toThrow();
  expect(loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 2, manualAfterHours: 3}}').dependabot.conflicts.manualAfterHours).toBe(3);
});

test('dependabot.conflicts rejects unknown key and non-positive hours', () => {
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {foo: 1}}')).toThrow();
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 0}}')).toThrow();
});

test('config parses identically after schema extraction', () => {
  const yaml = 'owner: octocat\ndependabot:\n  mergeMethod: rebase\n  commitBumps: [kiosk-kit]\n  minReleaseAgeHours: 12\n  conflicts:\n    recreateAfterHours: 10\n    manualAfterHours: 20\n';
  const cfg = loadConfig(yaml);
  expect(DependabotConfigSchema.parse(parse(yaml).dependabot)).toEqual(cfg.dependabot);
  expect(DependabotConfigSchema.parse(undefined)).toEqual(loadConfig('owner: octocat').dependabot);
});

test('housekeeping defaults when the section is absent', () => {
  expect(loadConfig('owner: octocat').housekeeping).toEqual({
    enabled: true,
    workflowRunDays: 30,
    staleDays: 60,
    maxItems: 20,
  });
});

test('housekeeping rejects unknown keys and out-of-range values', () => {
  expect(() => loadConfig('owner: x\nhousekeeping: {nope: 1}')).toThrow();
  expect(() => loadConfig('owner: x\nhousekeeping: {maxItems: 0}')).toThrow();
  expect(() => loadConfig('owner: x\nhousekeeping: {maxItems: 101}')).toThrow();
  expect(() => loadConfig('owner: x\nhousekeeping: {maxItems: 1.5}')).toThrow();
  expect(() => loadConfig('owner: x\nhousekeeping: {staleDays: 0}')).toThrow();
  expect(() => loadConfig('owner: x\nhousekeeping: {workflowRunDays: 0}')).toThrow();
  const hk = loadConfig('owner: x\nhousekeeping: {maxItems: 100, enabled: false}').housekeeping;
  expect(hk.maxItems).toBe(100);
  expect(hk.enabled).toBe(false);
});
