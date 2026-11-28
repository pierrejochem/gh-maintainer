/** Removes every secret (and any `x-access-token:<secret>@` credential) from a message. */
export function scrubSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message.replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@');
  for (const s of secrets) if (s) out = out.split(s).join('***');
  return out;
}

/** Removes the token (and any `x-access-token:<secret>@` credential) from a message. */
export function scrubToken(message: string, token: string): string {
  return scrubSecrets(message, [token]);
}
