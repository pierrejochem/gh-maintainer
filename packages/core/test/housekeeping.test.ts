import { expect, expectTypeOf, test } from 'vitest';
import type { AgentEvent, HousekeepingRepoData, HousekeepingResponse, HousekeepingRow } from '../src/index.js';

test('HousekeepingRepoData accepts ok and unavailable sections', () => {
  const data: HousekeepingRepoData = {
    runs: { status: 'ok', oldCount: 3, oldestAt: '2026-01-01T00:00:00Z' },
    prs: { status: 'ok', stale: [{ number: 1, title: 't', url: 'u', updatedAt: 'x', author: 'a' }], total: 1, more: false },
    issues: { status: 'unavailable', reason: 'forbidden' },
    protection: { status: 'ok', branch: 'main', protected: false, findings: ['no-protection'] },
  };
  const row: HousekeepingRow = { ...data, repo: 'o/r', updatedAt: 'x' };
  const res: HousekeepingResponse = { evaluatedAt: 'x', repos: [row] };
  expect(res.repos[0]?.issues.status).toBe('unavailable');
  expectTypeOf<AgentEvent['type']>().toMatchTypeOf<string>();
  const ev: AgentEvent = { runId: 'r', ts: 't', type: 'housekeeping.repo', repo: 'o/r', data: {} };
  expect(ev.type).toBe('housekeeping.repo');
});
