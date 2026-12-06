/** The terminal token lives in this browser's localStorage only; it is never put in a URL or logged. */
const KEY = 'ghm.terminalToken';

/** Fallback when storing fails: lets this page session connect; gone on reload. */
let memoryToken: string | null = null;

export function getTerminalToken(): string | null {
  try {
    const t = localStorage.getItem(KEY);
    if (t !== null && t !== '') return t;
  } catch {
    // storage unavailable: fall through to the in-memory token
  }
  return memoryToken;
}

/** Returns false when the token could not be persisted (it is then kept for this page session only). */
export function setTerminalToken(token: string): boolean {
  try {
    localStorage.setItem(KEY, token);
    memoryToken = null;
    return true;
  } catch {
    memoryToken = token;
    return false;
  }
}

export function clearTerminalToken(): void {
  memoryToken = null;
  try {
    localStorage.removeItem(KEY);
  } catch {
    // nothing to clear
  }
}
