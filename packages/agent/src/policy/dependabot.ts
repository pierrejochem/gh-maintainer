import type { PrSnapshot } from '@ghm/core';
import { classifyUpdate, type UpdateType } from './semver.js';

export type PrDecision =
  | { kind: 'merge' }
  | { kind: 'approve'; reason: 'major' }
  | { kind: 'pending' }
  | { kind: 'fix' }
  | { kind: 'rebase' };

/**
 * Decision order: conflict → checks pending / mergeable unknown or false → failure → classify.
 * mergeable === false without a conflict (e.g. blocked/behind) is treated as pending.
 */
export function decidePr(pr: PrSnapshot, autoMergeTypes: readonly UpdateType[]): PrDecision {
  if (pr.conflict) return { kind: 'rebase' };
  if (pr.checks === 'pending' || pr.mergeable !== true) return { kind: 'pending' };
  if (pr.checks === 'failure') return { kind: 'fix' };
  const type = classifyUpdate(pr.title, pr.body);
  if (type !== 'major' && autoMergeTypes.includes(type)) return { kind: 'merge' };
  return { kind: 'approve', reason: 'major' };
}
