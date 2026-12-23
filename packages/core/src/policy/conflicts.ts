import type { Config } from '../config.js';
import type { ConflictKind, ConflictState } from '../events.js';
import type { PrSnapshot } from '../github-types.js';

const HOUR_MS = 3_600_000;

/** Least time between two ladder steps, so Dependabot gets a chance to act (two 2-hourly runs). */
export const MIN_STEP_GAP_HOURS = 4;

/** `dirty` (merge conflict) or `behind` (out of date with a required up-to-date base); null when not stuck. */
export function stuckKind(pr: Pick<PrSnapshot, 'mergeableState'>): ConflictKind | null {
  return pr.mergeableState === 'dirty' || pr.mergeableState === 'behind' ? pr.mergeableState : null;
}

export type ConflictDecision =
  | { kind: 'rebase' }
  | { kind: 'recreate' }
  | { kind: 'manual' }
  | { kind: 'wait'; nextStep: 'recreate' | 'manual' | null; nextStepAt: string | null };

const WAIT_DONE: ConflictDecision = { kind: 'wait', nextStep: null, nextStepAt: null };

/**
 * Next escalation step for a stuck Dependabot PR. The clock is `stuckSince`:
 * step 1 `@dependabot rebase` at once, step 2 `@dependabot recreate` after
 * recreateAfterHours, step 3 the hand-over to a person (`manual`) after
 * manualAfterHours. A PR with foreign commits goes straight to step 3
 * (rebase/recreate would refuse or discard them). `manual` is returned once:
 * a PR at step 3 waits for good. `enabled: false` allows only step 1
 * (no recreate, no hand-over); an unparseable stuckSince waits (conservative).
 */
export function decideConflict(
  input: { foreignCommits: boolean; stuck: ConflictState | null },
  cfg: Config['dependabot']['conflicts'],
  now: Date,
): ConflictDecision {
  const { foreignCommits, stuck } = input;
  const step = stuck?.step ?? 0;
  if (!cfg.enabled) {
    // Only step 1, and never for a PR with foreign commits (rebase would refuse or drop them).
    return step === 0 && !foreignCommits ? { kind: 'rebase' } : WAIT_DONE;
  }
  // Handed over already: nothing more to do.
  if (step === 3) return WAIT_DONE;
  if (foreignCommits) return { kind: 'manual' };
  if (step === 0) return { kind: 'rebase' };
  const since = Date.parse(stuck?.stuckSince ?? '');
  if (Number.isNaN(since)) return WAIT_DONE;
  const [next, hours] = step === 1 ? (['recreate', cfg.recreateAfterHours] as const) : (['manual', cfg.manualAfterHours] as const);
  // A step taken late (server outage, reset) still leaves MIN_STEP_GAP_HOURS before the next one.
  const stepAt = Date.parse(stuck?.stepAt ?? '');
  const due = Math.max(since + hours * HOUR_MS, Number.isNaN(stepAt) ? 0 : stepAt + MIN_STEP_GAP_HOURS * HOUR_MS);
  if (now.getTime() >= due) return { kind: next };
  return { kind: 'wait', nextStep: next, nextStepAt: new Date(due).toISOString() };
}
