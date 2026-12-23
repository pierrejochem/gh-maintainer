import { describe, expect, test } from 'vitest';
import { loadConfig, type HousekeepingItem } from '@ghm/core';
import { RateLimitedError, type GitHub } from '@ghm/github';
import { runHousekeeping } from '../src/modules/housekeeping.js';
import type { ModuleContext } from '../src/modules/context.js';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const DAY = 86_400_000;
const err = (status: number) => Object.assign(new Error(`http ${status}`), { status });
const item = (n: number, title = `t${n}`): HousekeepingItem => ({ number: n, title, url: `u${n}`, updatedAt: 'x', author: 'a' });

interface Over {
  runs?: () => unknown;
  prs?: () => unknown;
  issues?: () => unknown;
  prot?: () => unknown;
}

function setup(over: Over = {}, ctxOver: Partial<ModuleContext> = {}, cfgYaml = '') {
  const calls: { op: string; args: unknown[] }[] = [];
  // Loose on purpose: tests index into sections that are unions.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const events: { type: string; data: any }[] = [];
  const gh = {
    async housekeepingRuns(...args: unknown[]) {
      calls.push({ op: 'runs', args });
      return (over.runs ?? (() => ({ count: 3, oldestAt: '2026-01-01T00:00:00Z' })))();
    },
    async housekeepingPrs(...args: unknown[]) {
      calls.push({ op: 'prs', args });
      return (over.prs ?? (() => ({ items: [item(1)], total: 1, more: false })))();
    },
    async housekeepingIssues(...args: unknown[]) {
      calls.push({ op: 'issues', args });
      return (over.issues ?? (() => ({ items: [item(2)], total: 1, more: false })))();
    },
    async protectionAudit(...args: unknown[]) {
      calls.push({ op: 'prot', args });
      return (over.prot ?? (() => ({ protected: true, findings: [] })))();
    },
  } as unknown as GitHub;
  const ctx = {
    repo: 'a',
    defaultBranch: 'main',
    empty: false,
    gh,
    cfg: loadConfig(`owner: o\n${cfgYaml}`),
    now: () => NOW,
    scrub: (m: string) => m.replaceAll('SECRET', '***'),
    emit: (type: string, data: unknown) => void events.push({ type, data }),
    ...ctxOver,
  } as unknown as ModuleContext;
  return { ctx, calls, events };
}

describe('runHousekeeping', () => {
  test('disabled: no calls, no event', async () => {
    const { ctx, calls, events } = setup({}, {}, 'housekeeping:\n  enabled: false\n');
    await runHousekeeping(ctx);
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
  });

  test('empty repo: no event', async () => {
    const { ctx, calls, events } = setup({}, { empty: true });
    await runHousekeeping(ctx);
    expect(calls).toEqual([]);
    expect(events).toEqual([]);
  });

  test('happy path: one event, four sections, cutoffs and max from config, <= 6 calls', async () => {
    const { ctx, calls, events } = setup();
    await runHousekeeping(ctx);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('housekeeping.repo');
    expect(events[0]!.data).toEqual({
      runs: { status: 'ok', oldCount: 3, oldestAt: '2026-01-01T00:00:00Z' },
      prs: { status: 'ok', stale: [item(1)], total: 1, more: false },
      issues: { status: 'ok', stale: [item(2)], total: 1, more: false },
      protection: { status: 'ok', branch: 'main', protected: true, findings: [] },
    });
    expect(calls.length).toBeLessThanOrEqual(6);
    const by = Object.fromEntries(calls.map((c) => [c.op, c.args]));
    expect(by.runs).toEqual(['a', new Date(NOW.getTime() - 30 * DAY).toISOString()]);
    expect(by.prs).toEqual(['a', new Date(NOW.getTime() - 60 * DAY).toISOString(), 20]);
    expect(by.issues).toEqual(['a', new Date(NOW.getTime() - 60 * DAY).toISOString(), 20]);
    expect(by.prot).toEqual(['a', 'main']);
  });

  test('runs without oldestAt omits the key', async () => {
    const { ctx, events } = setup({ runs: () => ({ count: 0 }) });
    await runHousekeeping(ctx);
    expect(events[0]!.data.runs).toEqual({ status: 'ok', oldCount: 0 });
  });

  test('titles are cut to 200 chars and scrubbed', async () => {
    const long = 'x'.repeat(300);
    const { ctx, events } = setup({
      prs: () => ({ items: [item(1, `SECRET ${long}`)], total: 1, more: false }),
      issues: () => ({ items: [item(2, long)], total: 1, more: false }),
    });
    await runHousekeeping(ctx);
    const pt = events[0]!.data.prs.stale[0].title as string;
    expect(pt.length).toBeLessThanOrEqual(200);
    expect(pt).not.toContain('SECRET');
    expect(events[0]!.data.issues.stale[0].title).toHaveLength(200);
  });

  test('a secret straddling the 200 cut is still scrubbed (scrub before cut)', async () => {
    const title = `${'y'.repeat(197)}SECRET`;
    const { ctx, events } = setup({ prs: () => ({ items: [item(1, title)], total: 1, more: false }) });
    await runHousekeeping(ctx);
    expect(events[0]!.data.prs.stale[0].title).not.toContain('SEC');
  });

  test('403 on runs: only runs unavailable/forbidden', async () => {
    const { ctx, events } = setup({
      runs: () => {
        throw err(403);
      },
    });
    await runHousekeeping(ctx);
    const d = events[0]!.data;
    expect(d.runs).toEqual({ status: 'unavailable', reason: 'forbidden' });
    expect(d.prs.status).toBe('ok');
    expect(d.issues.status).toBe('ok');
    expect(d.protection.status).toBe('ok');
  });

  test('404 on runs: not-found; generic error: error', async () => {
    const a = setup({ runs: () => { throw err(404); } });
    await runHousekeeping(a.ctx);
    expect(a.events[0]!.data.runs).toEqual({ status: 'unavailable', reason: 'not-found' });
    const b = setup({ issues: () => { throw new Error('boom'); } });
    await runHousekeeping(b.ctx);
    expect(b.events[0]!.data.issues).toEqual({ status: 'unavailable', reason: 'error' });
    expect(b.events[0]!.data.runs.status).toBe('ok');
  });

  test('protection not protected result passes through', async () => {
    const { ctx, events } = setup({ prot: () => ({ protected: false, findings: ['no-protection'] }) });
    await runHousekeeping(ctx);
    expect(events[0]!.data.protection).toEqual({ status: 'ok', branch: 'main', protected: false, findings: ['no-protection'] });
  });

  test('protection 403: unavailable/forbidden', async () => {
    const { ctx, events } = setup({ prot: () => { throw err(403); } });
    await runHousekeeping(ctx);
    expect(events[0]!.data.protection).toEqual({ status: 'unavailable', reason: 'forbidden' });
  });

  test('empty defaultBranch: protection unavailable/not-found without a call', async () => {
    const { ctx, calls, events } = setup({}, { defaultBranch: '' });
    await runHousekeeping(ctx);
    expect(events[0]!.data.protection).toEqual({ status: 'unavailable', reason: 'not-found' });
    expect(calls.some((c) => c.op === 'prot')).toBe(false);
  });

  for (const op of ['runs', 'prs', 'issues', 'prot'] as const) {
    test(`RateLimitedError from ${op} rejects and emits no event`, async () => {
      const { ctx, events } = setup({
        [op]: () => {
          throw new RateLimitedError('limited', 10);
        },
      });
      await expect(runHousekeeping(ctx)).rejects.toBeInstanceOf(RateLimitedError);
      expect(events).toEqual([]);
    });
  }
});
