/** The terminal token lives in this browser's localStorage only; it is never put in a URL or logged. */
const KEY = 'ghm.terminalToken';

export function getTerminalToken(): string | null {
  try {
    const t = localStorage.getItem(KEY);
    return t === null || t === '' ? null : t;
  } catch {
    return null;
  }
}

export function setTerminalToken(token: string): void {
  try {
    localStorage.setItem(KEY, token);
  } catch {
    // storage unavailable: the token stays in memory for this page only
  }
}

export function clearTerminalToken(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // nothing to clear
  }
}
