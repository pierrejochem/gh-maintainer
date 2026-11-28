import { findingId, type Finding, type HygieneInput, type Severity } from '@ghm/core';

/**
 * Repository hygiene rules. Location is the rule name (one finding per rule per repo).
 * An empty repo has no branches or settings to protect, so only the file-based
 * rules (`no-dependabot-config`, `no-security-md`) apply.
 * `secretScanningEnabled: null` means unknown and is never reported.
 */
export function auditHygiene(repo: string, h: HygieneInput): Finding[] {
  const out: Finding[] = [];
  const add = (rule: string, severity: Severity, title: string) =>
    out.push({ id: findingId(repo, 'hygiene', rule, rule), repo, source: 'hygiene', rule, severity, title, location: rule });

  if (!h.isEmpty && !h.hasBranchProtection) add('no-branch-protection', 'medium', 'Default branch is not protected');
  if (!h.hasDependabotConfig) add('no-dependabot-config', 'low', 'No .github/dependabot.yml');
  if (!h.isEmpty && h.secretScanningEnabled === false) add('secret-scanning-disabled', 'medium', 'Secret scanning is disabled');
  if (!h.hasSecurityMd) add('no-security-md', 'low', 'No SECURITY.md');
  return out;
}
