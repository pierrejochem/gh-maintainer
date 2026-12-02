/** Exact match, or prefix match when the pattern ends in `*` (`release/*` matches `release/1.2`). */
export function matchesPattern(value: string, pattern: string): boolean {
  return pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : value === pattern;
}
