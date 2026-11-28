import { expect, test } from 'vitest';
import { loadConfig } from '../src/index.js';

test('loadConfig applies spec defaults', () => {
  const c = loadConfig('owner: pierrejochem');
  expect(c.dryRun).toBe(true);
  expect(c.branches.staleDays).toBe(90);
  expect(c.dependabot.autoMergeTypes).toEqual(['patch', 'minor']);
  expect(c.fixer).toEqual({ timeoutMinutes: 15, maxTurns: 40, cooldownHours: 24, enabled: true });
  expect(c.fixer.repos).toBeUndefined();
  expect(c.branches.keep).toEqual(['main', 'master', 'develop', 'release/*']);
});

test('loadConfig rejects unknown merge type', () =>
  expect(() => loadConfig('owner: x\ndependabot: {autoMergeTypes: [huge]}')).toThrow());

test('fixer.enabled and fixer.repos allow-list parse', () => {
  const c = loadConfig('fixer: {enabled: false, repos: [a, b]}');
  expect(c.fixer.enabled).toBe(false);
  expect(c.fixer.repos).toEqual(['a', 'b']);
  expect(() => loadConfig('fixer: {repos: a}')).toThrow();
});
