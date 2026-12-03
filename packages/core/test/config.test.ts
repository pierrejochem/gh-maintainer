import { expect, test } from 'vitest';
import { isGitHubLogin, loadConfig } from '../src/index.js';

test('loadConfig applies spec defaults', () => {
  const c = loadConfig('owner: pierrejochem');
  expect(c.dryRun).toBe(true);
  expect(c.branches.staleDays).toBe(90);
  expect(c.dependabot.autoMergeTypes).toEqual(['patch', 'minor']);
  expect(c.dependabot.commitBumps).toEqual([]);
  expect(c.fixer).toEqual({ timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true });
  expect(c.fixer.repos).toBeUndefined();
  expect(c.branches.keep).toEqual(['main', 'master', 'develop', 'release/*']);
});

test('loadConfig rejects unknown merge type', () =>
  expect(() => loadConfig('owner: x\ndependabot: {autoMergeTypes: [huge]}')).toThrow());

test('fixer.enabled and fixer.repos allow-list parse', () => {
  const c = loadConfig('owner: octocat\nfixer: {enabled: false, repos: [a, b]}');
  expect(c.fixer.enabled).toBe(false);
  expect(c.fixer.repos).toEqual(['a', 'b']);
  expect(() => loadConfig('fixer: {repos: a}')).toThrow();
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
  expect(c.dependabot.conflicts).toEqual({ enabled: true, recreateAfterHours: 24, fixAfterHours: 48 });
});

test('dependabot.conflicts rejects fixAfterHours <= recreateAfterHours', () => {
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 24, fixAfterHours: 24}}')).toThrow();
  expect(loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 2, fixAfterHours: 3}}').dependabot.conflicts.fixAfterHours).toBe(3);
});

test('dependabot.conflicts rejects unknown key and non-positive hours', () => {
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {foo: 1}}')).toThrow();
  expect(() => loadConfig('owner: me\ndependabot: {conflicts: {recreateAfterHours: 0}}')).toThrow();
});
