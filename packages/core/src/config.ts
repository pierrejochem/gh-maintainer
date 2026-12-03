import { parse } from 'yaml';
import { z } from 'zod';

/** GitHub user/org login: 1–39 alphanumerics or single hyphens, no leading/trailing hyphen. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** True for a syntactically valid GitHub user or organization name. */
export function isGitHubLogin(value: unknown): value is string {
  return typeof value === 'string' && GITHUB_LOGIN.test(value);
}

const AutoMergeTypes = z.array(z.enum(['patch', 'minor']));

/** Per-repo / per-dependency policy. First matching entry wins; omitted fields fall back to the global values. */
const DependabotOverrideSchema = z
  .object({
    /** Repository name pattern (exact, or prefix with a trailing `*`). */
    repo: z.string().min(1).optional(),
    /** Dependency name pattern, matched against `Bump <dep> from …`. */
    dependency: z.string().min(1).optional(),
    autoMergeTypes: AutoMergeTypes.optional(),
    minReleaseAgeHours: z.number().nonnegative().optional(),
  })
  .strict()
  .refine((o) => o.repo !== undefined || o.dependency !== undefined, 'override needs repo or dependency');

export type DependabotOverride = z.infer<typeof DependabotOverrideSchema>;

// Shape and defaults follow spec §5. `owner` has no default: every install names
// its own account, and a placeholder such as CHANGE_ME fails validation.
export const ConfigSchema = z.object({
  owner: z.string().regex(GITHUB_LOGIN, 'owner must be your GitHub user or organization name'),
  dryRun: z.boolean().default(true),
  repos: z
    .object({
      include: z.array(z.string()).default([]),
      exclude: z.array(z.string()).default([]),
    })
    .strict()
    .prefault({}),
  dependabot: z
    .object({
      autoMergeTypes: AutoMergeTypes.default(['patch', 'minor']),
      mergeMethod: z.enum(['squash', 'merge', 'rebase']).default('squash'),
      /** Dependencies whose git-commit bumps (`from `abc1234` to `def5678``) auto-merge when green. Default: none. */
      commitBumps: z.array(z.string().min(1)).default([]),
      /** A PR younger than this (by created_at) is not auto-merged yet. 0 = no wait. */
      minReleaseAgeHours: z.number().nonnegative().default(0),
      overrides: z.array(DependabotOverrideSchema).default([]),
      /** Escalation ladder for conflicted/behind PRs: rebase at once, recreate, then AI conflict fix. */
      conflicts: z
        .object({
          /** false: only `@dependabot rebase` (step 1); no recreate, no AI fix. */
          enabled: z.boolean().default(true),
          /** Hours after the PR first got stuck before `@dependabot recreate`. */
          recreateAfterHours: z.number().positive().default(24),
          /** Hours after the PR first got stuck before the AI conflict fix. */
          fixAfterHours: z.number().positive().default(48),
        })
        .strict()
        .refine((c) => c.fixAfterHours > c.recreateAfterHours, 'fixAfterHours must be greater than recreateAfterHours')
        .prefault({}),
    })
    .strict()
    .prefault({}),
  branches: z
    .object({
      staleDays: z.number().int().positive().default(90),
      keep: z.array(z.string()).default(['main', 'master', 'develop', 'release/*']),
    })
    .strict()
    .prefault({}),
  fixer: z
    .object({
      timeoutMinutes: z.number().int().positive().default(15),
      maxTurns: z.number().int().positive().default(40),
      cooldownHours: z.number().positive().default(24),
      /** Off: failing Dependabot PRs stay pending ('fixer disabled'). */
      enabled: z.boolean().default(true),
      /** When set, the fixer runs only in these repos (a fixer push runs the PR's CI with the owner's Actions secrets). */
      repos: z.array(z.string()).optional(),
    })
    .strict()
    .prefault({}),
  security: z
    .object({
      localScanIntervalHours: z.number().positive().default(24),
    })
    .strict()
    .prefault({}),
}).strict();

export type Config = z.infer<typeof ConfigSchema>;

/** Parses and validates YAML config text. Throws on invalid YAML or schema violations. */
export function loadConfig(yamlText: string): Config {
  return ConfigSchema.parse(parse(yamlText) ?? {});
}
