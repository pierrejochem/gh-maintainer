import type { ConflictRow } from '@ghm/core';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { closeFixSession, fixSessionSocketUrl, openFixSession } from '../api.js';
import { clearTerminalToken, getTerminalToken, setTerminalToken } from '../terminal-token.js';

/** Conflicted files listed before "+N more". */
const FILES_SHOWN = 20;
const RESIZE_DEBOUNCE_MS = 100;
const WS_OPEN = 1;
/**
 * Max UTF-16 code units per `in` frame. The server closes the socket (1009) on
 * frames over 64 KiB; 8192 units is at most 48 KiB even if every unit is a
 * control character that JSON escapes to 6 bytes.
 */
export const IN_CHUNK_UNITS = 8192;

/** Split pasted input into frame-sized pieces without splitting a surrogate pair. */
export function chunkInput(data: string, max = IN_CHUNK_UNITS): string[] {
  const out: string[] = [];
  for (let i = 0; i < data.length; ) {
    let end = Math.min(i + max, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end = end - 1 > i ? end - 1 : end + 1; // keep a surrogate pair together
    out.push(data.slice(i, end));
    i = end;
  }
  return out;
}
/** Two Esc presses within this window leave the terminal (the first still reaches the shell). */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']);
export const ESC_WINDOW_MS = 600;
/** Without a state snapshot signal, wait this long before saying a PR is not waiting for a fix. */
export const NOTICE_DELAY_MS = 2000;

type Phase = 'form' | 'connecting' | 'connected' | 'ended' | 'error' | 'closed';
interface Status {
  phase: Phase;
  message?: string;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(n) || lo));

/** xterm and its CSS load on first use, so the dashboard bundle stays small. */
let xtermLoad: Promise<{
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
}> | null = null;
function loadXterm(): Promise<{
  Terminal: typeof Terminal;
  FitAddon: typeof FitAddon;
}> {
  xtermLoad ??= Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')])
    .then(([x, f]) => ({ Terminal: x.Terminal, FitAddon: f.FitAddon }))
    .catch((err: unknown) => {
      xtermLoad = null;
      throw err;
    });
  return xtermLoad;
}

function cssVar(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function closeReason(code: number): Status {
  switch (code) {
    case 1000:
      return { phase: 'ended', message: 'session ended' };
    case 1008:
      return { phase: 'error', message: 'ticket rejected' };
    case 1009:
      return { phase: 'error', message: 'message too big' };
    case 1013:
      return {
        phase: 'error',
        message: 'output was too fast, session detached',
      };
    case 4000:
      return { phase: 'error', message: 'opened in another tab' };
    default:
      return { phase: 'error', message: `connection lost (code ${code})` };
  }
}

interface Run {
  /** Bumped by every start and teardown; an async step that sees a newer value stops. */
  gen: number;
  ws: WebSocket | null;
  term: Terminal | null;
  fit: FitAddon | null;
  onData: { dispose(): void } | null;
  sessionId: string | null;
  /** The user already started a session before the automatic start ran. */
  userStarted: boolean;
}

function Console({ repo, pr, baseUrl, stale }: { repo: string; pr: number; baseUrl?: string; stale: boolean }) {
  const [status, setStatus] = useState<Status>(() => ({
    phase: getTerminalToken() === null ? 'form' : 'connecting',
  }));
  const [hasToken, setHasToken] = useState(() => getTerminalToken() !== null);
  const [tokenInput, setTokenInput] = useState('');
  const [storeWarn, setStoreWarn] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const reconnectBtn = useRef<HTMLButtonElement>(null);
  const backLink = useRef<HTMLAnchorElement>(null);
  const tokenBox = useRef<HTMLInputElement>(null);
  const lastEsc = useRef(0);
  /** Set by a click on Open console / Reconnect; the next successful connect then focuses the terminal. */
  const wantFocus = useRef(false);
  const run = useRef<Run>({
    gen: 0,
    ws: null,
    term: null,
    fit: null,
    onData: null,
    sessionId: null,
    userStarted: false,
  });

  const detachSocket = useCallback((): void => {
    const ws = run.current.ws;
    run.current.ws = null;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close(1000);
    } catch {
      // already closed
    }
  }, []);

  const sendResize = useCallback((): void => {
    const { term, fit, ws } = run.current;
    if (!term || !fit) return;
    try {
      fit.fit();
    } catch {
      // not laid out (hidden container)
    }
    if (ws && ws.readyState === WS_OPEN)
      ws.send(
        JSON.stringify({
          type: 'resize',
          cols: clamp(term.cols, 1, 500),
          rows: clamp(term.rows, 1, 200),
        }),
      );
  }, []);

  const start = useCallback(async (): Promise<void> => {
    const r = run.current;
    const gen = ++r.gen;
    detachSocket();
    const token = getTerminalToken();
    setHasToken(token !== null);
    if (token === null) {
      setStatus({ phase: 'form' });
      return;
    }
    setStatus({ phase: 'connecting' });
    const opened = await openFixSession(repo, pr, token, { baseUrl });
    if (gen !== r.gen) return;
    if (!opened.ok) {
      wantFocus.current = false;
      if (opened.status === 401) {
        clearTerminalToken();
        setHasToken(false);
        setStatus({ phase: 'form', message: opened.reason });
      } else {
        setStatus({ phase: 'error', message: opened.reason });
      }
      return;
    }
    r.sessionId = opened.id;
    let xterm;
    try {
      xterm = await loadXterm();
    } catch {
      if (gen === r.gen) {
        wantFocus.current = false;
        setStatus({ phase: 'error', message: 'could not load the terminal' });
      }
      return;
    }
    if (gen !== r.gen || !box.current) return;
    if (!r.term) {
      const term = new xterm.Terminal({
        fontSize: 13,
        fontFamily: cssVar('--mono', 'ui-monospace, Menlo, Consolas, monospace'),
        cursorBlink: !(typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches),
        theme: {
          background: cssVar('--inset', '#010409'),
          foreground: cssVar('--text', '#f0f6fc'),
          cursor: cssVar('--accent', '#4493f8'),
        },
      });
      const fit = new xterm.FitAddon();
      term.loadAddon(fit);
      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== 'keydown') return true;
        if (ev.key !== 'Escape') {
          // Any real key between two Esc presses breaks the chord (vim: Esc : Esc); bare modifiers do not.
          if (!MODIFIER_KEYS.has(ev.key)) lastEsc.current = 0;
          return true;
        }
        // Key repeat and modified Esc go to the shell and never touch the chord state.
        if (ev.repeat || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey) return true;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (lastEsc.current !== 0 && now - lastEsc.current <= ESC_WINDOW_MS) {
          lastEsc.current = 0;
          term.blur();
          const target =
            reconnectBtn.current && !reconnectBtn.current.disabled
              ? reconnectBtn.current
              : actions.current?.querySelector<HTMLElement>('button:not(:disabled), a[href]');
          target?.focus();
          return false;
        }
        lastEsc.current = now;
        return true;
      });
      term.open(box.current);
      r.term = term;
      r.fit = fit;
      r.onData = term.onData((d) => {
        const ws = run.current.ws;
        if (ws && ws.readyState === WS_OPEN) for (const part of chunkInput(d)) ws.send(JSON.stringify({ type: 'in', data: part }));
      });
    } else {
      r.term.reset();
    }
    const term = r.term;
    const ws = new WebSocket(fixSessionSocketUrl(opened.id, opened.ticket, window.location, baseUrl));
    r.ws = ws;
    ws.onopen = () => {
      setStatus({ phase: 'connected' });
      sendResize();
    };
    ws.onmessage = (ev: MessageEvent) => {
      let frame: { type?: unknown; data?: unknown; message?: unknown };
      try {
        frame = JSON.parse(String(ev.data)) as typeof frame;
      } catch {
        return;
      }
      if (frame.type === 'out' && typeof frame.data === 'string') term.write(frame.data);
      else if (frame.type === 'exit') setStatus({ phase: 'ended', message: 'session ended' });
      else if (frame.type === 'error')
        setStatus({
          phase: 'error',
          message: typeof frame.message === 'string' ? frame.message : 'terminal error',
        });
    };
    ws.onclose = (ev: CloseEvent) => {
      if (run.current.ws !== ws) return;
      run.current.ws = null;
      // An exit or error frame already said why; keep that message.
      setStatus((prev) => (prev.phase === 'connecting' || prev.phase === 'connected' ? closeReason(ev.code) : prev));
    };
    ws.onerror = () => {};
    if (wantFocus.current) {
      wantFocus.current = false;
      // Do not steal focus the user has moved to a control outside the console.
      const active = document.activeElement;
      if (!active || active === document.body || box.current.parentElement?.contains(active)) term.focus();
    }
  }, [repo, pr, baseUrl, detachSocket, sendResize]);

  // Deferred so React StrictMode's mount/unmount/mount opens one session, not two.
  useEffect(() => {
    const r = run.current;
    const t = setTimeout(() => {
      if (!r.userStarted) void start();
    }, 0);
    return () => {
      clearTimeout(t);
      r.userStarted = false;
      r.gen++;
      detachSocket();
      r.onData?.dispose();
      r.term?.dispose();
      r.onData = r.term = r.fit = null;
      r.sessionId = null;
    };
  }, [start, detachSocket]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = (): void => {
      clearTimeout(timer);
      timer = setTimeout(sendResize, RESIZE_DEBOUNCE_MS);
    };
    window.addEventListener('resize', onResize);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', onResize);
    };
  }, [sendResize]);

  const closeSession = async (): Promise<void> => {
    const r = run.current;
    const id = r.sessionId;
    const token = getTerminalToken();
    r.gen++;
    r.sessionId = null;
    detachSocket();
    setStatus({ phase: 'closed', message: 'session closed' });
    if (!id || !token) return;
    const res = await closeFixSession(id, token, { baseUrl });
    if (!res.ok)
      setStatus({
        phase: 'closed',
        message: `session closed locally; the server said: ${res.reason}`,
      });
  };

  const forgetToken = (): void => {
    clearTerminalToken();
    run.current.gen++;
    detachSocket();
    setHasToken(false);
    setStatus({ phase: 'form' });
  };

  const submitToken = (e: FormEvent): void => {
    e.preventDefault();
    const t = tokenInput.trim();
    if (t === '') return;
    setStoreWarn(!setTerminalToken(t));
    setTokenInput('');
    wantFocus.current = true;
    run.current.userStarted = true;
    void start();
  };

  const form = status.phase === 'form';
  // After a rejected token or an error the form is back: put the keyboard in it.
  useEffect(() => {
    if (status.phase === 'form' && status.message) tokenBox.current?.focus();
  }, [status]);
  const label: Record<Phase, string> = {
    form: 'Terminal token needed',
    connecting: 'Connecting…',
    connected: 'Connected',
    ended: 'Session ended',
    error: 'Error',
    closed: 'Session closed',
  };
  return (
    <>
      {stale && (
        <p className="fix-banner" role="status">
          This PR no longer needs a manual fix (it may have been resolved).
        </p>
      )}
      {form && (
        <form className="fix-token" onSubmit={submitToken}>
          <label htmlFor="fix-token-input">Terminal token</label>
          <input
            ref={tokenBox}
            id="fix-token-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
          />
          <button type="submit" className="btn btn-ok" disabled={tokenInput.trim() === ''}>
            Open console
          </button>
          <p className="fix-note">The token is stored in this browser&apos;s localStorage, never in a URL.</p>
          {status.message && (
            <p className="fix-error" role="alert">
              {status.message}
            </p>
          )}
        </form>
      )}
      {storeWarn && <p className="fix-note">could not store the token in this browser; it will be forgotten on reload</p>}
      <p className={`fix-status fix-status-${status.phase}`} role="status" aria-live="polite">
        {label[status.phase]}
        {status.message && status.phase !== 'form' ? `: ${status.message}` : ''}
      </p>
      <div className="fix-actions" ref={actions}>
        {!form && (
          <button
            type="button"
            className="btn"
            ref={reconnectBtn}
            disabled={status.phase === 'connecting'}
            onClick={() => {
              wantFocus.current = true;
              void start();
            }}
          >
            Reconnect
          </button>
        )}
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => void closeSession()}
          disabled={status.phase === 'form' || status.phase === 'connecting' || status.phase === 'closed'}
        >
          Close session
        </button>
        {hasToken && (
          <button type="button" className="btn" onClick={forgetToken}>
            Forget token
          </button>
        )}
        <a className="btn" href="#/" ref={backLink}>
          Back to dashboard
        </a>
      </div>
      {!form && (
        <p id="fix-hint" className="fix-note">
          Press Esc twice to leave the terminal
        </p>
      )}
      <div ref={box} className="fix-terminal" role="application" aria-label="Terminal" aria-describedby="fix-hint" hidden={form} />
      {!form && (
        <button type="button" className="btn fix-leave" onClick={() => backLink.current?.focus()}>
          Leave terminal
        </button>
      )}
    </>
  );
}

export interface FixViewProps {
  repo: string;
  pr: number;
  conflict?: ConflictRow;
  baseUrl?: string;
}

/** Manual fix console: a terminal on a fix session of a stuck PR (ladder step 3). */
export function FixView({ repo, pr, conflict, baseUrl }: FixViewProps) {
  const manual = conflict?.step === 3;
  // Once the console started for this PR it stays, whatever the live state does next.
  const latched = useRef<ConflictRow | null>(null);
  if (manual) latched.current = conflict;
  // No snapshot-loaded signal exists in UiState, so a missing row is "loading" for a moment.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), NOTICE_DELAY_MS);
    return () => clearTimeout(t);
  }, []);
  const shown = latched.current;
  if (!shown) {
    return (
      <main className="main fix">
        <section className="panel">
          <h2>
            Fix {repo}#{pr}
          </h2>
          {waited || conflict !== undefined ? (
            <p className="fix-notice">This PR is not waiting for a manual fix (any more).</p>
          ) : (
            <p className="fix-notice">Loading…</p>
          )}
          <a className="btn" href="#/">
            Back to dashboard
          </a>
        </section>
      </main>
    );
  }
  const files = shown.files ?? [];
  const rest = files.length - FILES_SHOWN;
  return (
    <main className="main fix">
      <section className="panel">
        <h2>{`Fix ${repo}#${pr} — ${shown.title} (${shown.headRef} ← ${shown.baseRef})`}</h2>
        {files.length > 0 && (
          <div className="fix-files">
            <h3>Conflicted files</h3>
            <ul>
              {files.slice(0, FILES_SHOWN).map((f) => (
                <li key={f} title={f}>
                  {f}
                </li>
              ))}
            </ul>
            {rest > 0 && <p className="fix-more">{`+${rest}${shown.filesTruncated ? '+' : ''} more`}</p>}
          </div>
        )}
        <Console repo={repo} pr={pr} baseUrl={baseUrl} stale={!manual} />
      </section>
    </main>
  );
}
