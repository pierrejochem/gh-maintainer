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

type Phase = 'form' | 'connecting' | 'connected' | 'ended' | 'error' | 'closed';
interface Status {
  phase: Phase;
  message?: string;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(n) || lo));

/** xterm and its CSS load on first use, so the dashboard bundle stays small. */
let xtermLoad: Promise<{ Terminal: typeof Terminal; FitAddon: typeof FitAddon }> | null = null;
function loadXterm(): Promise<{ Terminal: typeof Terminal; FitAddon: typeof FitAddon }> {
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
      return { phase: 'error', message: 'output was too fast, session detached' };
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
}

function Console({ repo, pr, baseUrl }: { repo: string; pr: number; baseUrl?: string }) {
  const [status, setStatus] = useState<Status>(() => ({ phase: getTerminalToken() === null ? 'form' : 'connecting' }));
  const [hasToken, setHasToken] = useState(() => getTerminalToken() !== null);
  const [tokenInput, setTokenInput] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const run = useRef<Run>({ gen: 0, ws: null, term: null, fit: null, onData: null, sessionId: null });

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
    if (ws && ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'resize', cols: clamp(term.cols, 1, 500), rows: clamp(term.rows, 1, 200) }));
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
      if (gen === r.gen) setStatus({ phase: 'error', message: 'could not load the terminal' });
      return;
    }
    if (gen !== r.gen || !box.current) return;
    if (!r.term) {
      const term = new xterm.Terminal({
        fontSize: 13,
        fontFamily: cssVar('--mono', 'ui-monospace, Menlo, Consolas, monospace'),
        cursorBlink: true,
        theme: { background: cssVar('--inset', '#010409'), foreground: cssVar('--text', '#f0f6fc'), cursor: cssVar('--accent', '#4493f8') },
      });
      const fit = new xterm.FitAddon();
      term.loadAddon(fit);
      term.open(box.current);
      r.term = term;
      r.fit = fit;
      r.onData = term.onData((d) => {
        const ws = run.current.ws;
        if (ws && ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'in', data: d }));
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
      else if (frame.type === 'error') setStatus({ phase: 'error', message: typeof frame.message === 'string' ? frame.message : 'terminal error' });
    };
    ws.onclose = (ev: CloseEvent) => {
      if (run.current.ws !== ws) return;
      run.current.ws = null;
      // An exit or error frame already said why; keep that message.
      setStatus((prev) => (prev.phase === 'connecting' || prev.phase === 'connected' ? closeReason(ev.code) : prev));
    };
    ws.onerror = () => {};
    term.focus();
  }, [repo, pr, baseUrl, detachSocket, sendResize]);

  // Deferred so React StrictMode's mount/unmount/mount opens one session, not two.
  useEffect(() => {
    const t = setTimeout(() => void start(), 0);
    const r = run.current;
    return () => {
      clearTimeout(t);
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
    if (!res.ok) setStatus({ phase: 'closed', message: `session closed locally; the server said: ${res.reason}` });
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
    setTerminalToken(t);
    setTokenInput('');
    void start();
  };

  const form = status.phase === 'form';
  const label: Record<Phase, string> = { form: 'Terminal token needed', connecting: 'Connecting…', connected: 'Connected', ended: 'Session ended', error: 'Error', closed: 'Session closed' };
  return (
    <>
      {form && (
        <form className="fix-token" onSubmit={submitToken}>
          <label htmlFor="fix-token-input">Terminal token</label>
          <input id="fix-token-input" type="password" autoComplete="off" spellCheck={false} value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} />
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
      <p className={`fix-status fix-status-${status.phase}`} role="status" aria-live="polite">
        {label[status.phase]}
        {status.message && status.phase !== 'form' ? `: ${status.message}` : ''}
      </p>
      <div className="fix-actions">
        <button type="button" className="btn" onClick={() => void start()}>
          Reconnect
        </button>
        <button type="button" className="btn btn-danger" onClick={() => void closeSession()} disabled={status.phase === 'form' || status.phase === 'closed'}>
          Close session
        </button>
        {hasToken && (
          <button type="button" className="btn" onClick={forgetToken}>
            Forget token
          </button>
        )}
        <a className="btn" href="#/">
          Back to dashboard
        </a>
      </div>
      <div ref={box} className="fix-terminal" role="application" aria-label="Terminal" hidden={form} />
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
  if (!conflict || conflict.step !== 3) {
    return (
      <main className="main fix">
        <section className="panel">
          <h2>
            Fix {repo}#{pr}
          </h2>
          <p className="fix-notice">This PR is not waiting for a manual fix (any more).</p>
          <a className="btn" href="#/">
            Back to dashboard
          </a>
        </section>
      </main>
    );
  }
  const files = conflict.files ?? [];
  const rest = files.length - FILES_SHOWN;
  return (
    <main className="main fix">
      <section className="panel">
        <h2>
          {`Fix ${repo}#${pr} — ${conflict.title} (${conflict.headRef} ← ${conflict.baseRef})`}
        </h2>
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
            {rest > 0 && <p className="fix-more">{`+${rest}${conflict.filesTruncated ? '+' : ''} more`}</p>}
          </div>
        )}
        <Console repo={repo} pr={pr} baseUrl={baseUrl} />
      </section>
    </main>
  );
}
