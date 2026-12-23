import {
  DependabotConfigSchema,
  decidePr,
  resolvePolicy,
  type Config,
  type PrDecision,
  type PreviewPr,
  type PreviewResponse,
  type PreviewVerdict,
  type PrSnapshot,
} from '@ghm/core';
import type { GitHub } from '@ghm/github';
import { RateLimitedError } from '@ghm/github';
import { z } from 'zod';
import type { Db } from './db.js';

export const PREVIEW_BODY_LIMIT = 32 * 1024;
export const SNAPSHOT_TTL_MS = 60_000;
export const MAX_REPOS = 10;
export const MAX_PRS = 100;
/** Below this many remaining GitHub calls a preview that needs a fetch is refused. */
export const RATE_FLOOR = 500;
/** Cached repos kept at most; named repos are caller-chosen, so the cache needs a bound. */
const MAX_CACHE_ENTRIES = 50;

/** The only GitHub surface a preview may touch: reads, so no write path exists by construction. */
export type PreviewGitHub = Pick<GitHub, 'listDependabotPrs' | 'rateRemaining'>;

export interface PreviewDeps {
  gh: PreviewGitHub;
  db: Db;
  /** GitHub user/org, for PR urls. */
  owner: string;
  /** The live agent config; null when unreadable. */
  liveConfig: () => Promise<Config | null>;
  now?: () => number;
}

/** A failure with the HTTP answer to give. */
export class PreviewError extends Error {
  /** `cause` is for the server log only; it is never sent to the client. */
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly cause?: { name: string; status?: number },
  ) {
    super(String(body.error));
  }
}

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const previewBody = z.object({
  policy: z.unknown(),
  repo: z
    .string()
    .regex(REPO_NAME)
    .refine((r) => r !== '.' && r !== '..')
    .optional(),
});

function toVerdict(d: PrDecision): { verdict: PreviewVerdict; reason?: string } {
  switch (d.kind) {
    case 'merge':
      return { verdict: 'merge' };
    case 'pending':
      return { verdict: 'wait', reason: d.reason };
    case 'approve':
      return { verdict: 'approve', reason: d.reason };
    case 'conflict':
      return { verdict: 'stuck', reason: d.state };
  }
}

/** Repos whose latest repo.dependabot_prs event listed at least one PR, still in the repos table. */
function candidateRepos(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT e.repo AS repo, e.data AS data FROM events e
       JOIN (SELECT repo, MAX(id) AS id FROM events WHERE type = 'repo.dependabot_prs' AND repo IS NOT NULL GROUP BY repo) l ON l.id = e.id
       JOIN repos r ON r.name = e.repo
       ORDER BY e.repo`,
    )
    .all() as { repo: string; data: string }[];
  const out: string[] = [];
  for (const row of rows) {
    try {
      const prs = (JSON.parse(row.data) as { prs?: unknown }).prs;
      if (Array.isArray(prs) && prs.length > 0) out.push(row.repo);
    } catch {
      // unparseable event data: skip the repo
    }
  }
  return out;
}

/**
 * Builds the preview function. Snapshots are fetched once per repo and cached
 * (they do not depend on the candidate policy); evaluation is free.
 */
export function createPreview(deps: PreviewDeps): (body: unknown) => Promise<PreviewResponse> {
  const now = deps.now ?? Date.now;
  /** `cap`: how many PRs the fetch was allowed to return; fewer returned than that means the list is complete. */
  const cache = new Map<string, { at: number; cap: number; prs: PrSnapshot[] }>();
  const inflight = new Map<string, Promise<PrSnapshot[]>>();
  /** Server-wide: one fetch at a time. */
  let tail: Promise<unknown> = Promise.resolve();

  /** A cached snapshot that is young enough and holds at least `want` PRs (or the whole list). */
  const fresh = (repo: string, want: number): PrSnapshot[] | undefined => {
    const hit = cache.get(repo);
    if (!hit) return undefined;
    if (now() - hit.at >= SNAPSHOT_TTL_MS) {
      cache.delete(repo);
      return undefined;
    }
    return hit.prs.length < hit.cap || hit.cap >= want ? hit.prs : undefined;
  };

  /** At most `want` PRs are fetched (4 GitHub calls each); the list may be longer when the repo has more. */
  const fetchRepo = (repo: string, want: number): Promise<PrSnapshot[]> => {
    const key = `${repo}:${want}`;
    const running = inflight.get(key);
    if (running) return running;
    const job = tail.then(async () => {
      const hit = fresh(repo, want);
      if (hit) return hit;
      if (deps.gh.rateRemaining() < RATE_FLOOR) throw new PreviewError(503, { error: 'github rate limit low' });
      let prs: PrSnapshot[];
      try {
        prs = await deps.gh.listDependabotPrs(repo, want);
      } catch (err) {
        if (err instanceof RateLimitedError) throw new PreviewError(503, { error: 'github rate limited' });
        const status = (err as { status?: unknown } | null)?.status;
        throw new PreviewError(502, { error: 'github error' }, { name: err instanceof Error ? err.name : typeof err, ...(typeof status === 'number' ? { status } : {}) });
      }
      cache.set(repo, { at: now(), cap: want, prs });
      while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
      return prs;
    });
    const settled = job.finally(() => inflight.delete(key));
    inflight.set(key, settled);
    tail = settled.catch(() => undefined);
    return settled;
  };

  return async (rawBody) => {
    const parsed = previewBody.safeParse(rawBody);
    if (!parsed.success) throw new PreviewError(400, { error: 'invalid body', issues: parsed.error.issues });
    const policy = DependabotConfigSchema.safeParse(parsed.data.policy);
    if (!policy.success) throw new PreviewError(400, { error: 'invalid policy', issues: policy.error.issues });
    const candidate = policy.data;
    const live = await deps.liveConfig();
    const at = new Date(now());

    // A named repo must be one the server already shows (repos table): no GitHub read for others.
    const known = (repo: string): boolean => deps.db.prepare('SELECT 1 FROM repos WHERE name = ?').get(repo) !== undefined;
    let names = parsed.data.repo !== undefined ? (known(parsed.data.repo) ? [parsed.data.repo] : []) : candidateRepos(deps.db);
    let truncated = false;
    if (names.length > MAX_REPOS) {
      names = names.slice(0, MAX_REPOS);
      truncated = true;
    }

    const repos: PreviewResponse['repos'] = [];
    let total = 0;
    let fetched = false;
    for (const repo of names) {
      if (total >= MAX_PRS) {
        truncated = true;
        break;
      }
      // One more than allowed, to tell "exactly at the cap" from "more than the cap".
      const room = MAX_PRS - total;
      const wasCached = fresh(repo, room + 1) !== undefined;
      let snaps = await fetchRepo(repo, room + 1);
      if (!wasCached) fetched = true;
      if (snaps.length > room) {
        snaps = snaps.slice(0, room);
        truncated = true;
      }
      total += snaps.length;
      const prs: PreviewPr[] = snaps.map((s) => {
        const next = toVerdict(decidePr(s, resolvePolicy(candidate, repo, s.title), at));
        const out: PreviewPr = { pr: s.number, title: s.title, url: `https://github.com/${deps.owner}/${repo}/pull/${s.number}`, verdict: next.verdict };
        if (next.reason !== undefined) out.reason = next.reason;
        if (live) {
          const cur = toVerdict(decidePr(s, resolvePolicy(live.dependabot, repo, s.title), at));
          out.current = cur.verdict;
          if (cur.reason !== undefined) out.currentReason = cur.reason;
        }
        return out;
      });
      repos.push({ repo, prs });
    }
    return { evaluatedAt: at.toISOString(), repos, truncated, cached: !fetched };
  };
}
