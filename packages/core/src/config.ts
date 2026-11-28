import { parse } from 'yaml';
import { z } from 'zod';

// Shape and defaults follow spec §5.
export const ConfigSchema = z.object({
  owner: z.string().min(1).default('pierrejochem'),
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
      autoMergeTypes: z.array(z.enum(['patch', 'minor'])).default(['patch', 'minor']),
      mergeMethod: z.enum(['squash', 'merge', 'rebase']).default('squash'),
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
