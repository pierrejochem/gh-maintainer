import { expect, test } from 'vitest';
import { diffFindings, findingId, type Finding, type FindingSource } from '../src/index.js';

function f(source: FindingSource, rule: string): Finding {
  return {
    id: findingId('r', source, rule),
    repo: 'r',
    source,
    rule,
    severity: 'medium',
    title: rule,
  };
}

test('findingId is stable and location-sensitive', () => {
  expect(findingId('r', 'trivy', 'CVE-1', 'a')).toBe(findingId('r', 'trivy', 'CVE-1', 'a'));
  expect(findingId('r', 'trivy', 'CVE-1', 'a')).not.toBe(findingId('r', 'trivy', 'CVE-1', 'b'));
});

test('diffFindings only resolves findings of covered sources', () => {
  const k = [f('trivy', 'A'), f('workflow', 'B')];
  const r = diffFindings(k, [f('workflow', 'C')], ['workflow']);
  expect(r.added.map((x) => x.rule)).toEqual(['C']);
  expect(r.resolved.map((x) => x.rule)).toEqual(['B']);
});
