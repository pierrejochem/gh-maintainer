const SAFE_PROTOCOLS = new Set(['https:', 'http:']);

/** The URL if it is an absolute http(s) URL, else undefined (never link javascript:, data:, file: ...). */
export function safeHref(u: string | undefined): string | undefined {
  if (typeof u !== 'string' || u === '') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return undefined;
  }
  return SAFE_PROTOCOLS.has(parsed.protocol) ? parsed.href : undefined;
}
