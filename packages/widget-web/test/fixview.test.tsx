import type { ConflictRow } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { clearTerminalToken } from '../src/terminal-token.js';
import { chunkInput, FixView, NOTICE_DELAY_MS } from '../src/views/FixView.js';

const xt = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = [];
    cols = 100;
    rows = 30;
    written: string[] = [];
    disposed = false;
    dataHandler: ((d: string) => void) | null = null;
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
      FakeTerminal.instances.push(this);
    }
    loadAddon(): void {}
    focused = 0;
    blurred = 0;
    keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
    focus(): void {
      this.focused++;
    }
    blur(): void {
      this.blurred++;
    }
    attachCustomKeyEventHandler(h: (ev: KeyboardEvent) => boolean): void {
      this.keyHandler = h;
    }
    open(): void {}
    reset(): void {
      this.written = [];
    }
    write(d: string): void {
      this.written.push(d);
    }
    onData(cb: (d: string) => void): { dispose(): void } {
      this.dataHandler = cb;
      return { dispose: () => (this.dataHandler = null) };
    }
    dispose(): void {
      this.disposed = true;
    }
  }
  class FakeFit {
    static fits = 0;
    fit(): void {
      FakeFit.fits++;
    }
  }
  return { FakeTerminal, FakeFit };
});
vi.mock('@xterm/xterm', () => ({ Terminal: xt.FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: xt.FakeFit }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: number | undefined | 'none' = 'none';
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(d: string): void {
    this.sent.push(d);
  }
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  msg(o: unknown): void {
    this.onmessage?.({ data: JSON.stringify(o) });
  }
  end(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const TOKEN = 'tok-SECRET-123';
const conflict = (over: Partial<ConflictRow> = {}): ConflictRow => ({
  id: 'acme/api#142',
  repo: 'acme/api',
  pr: 142,
  title: 'Bump vite',
  url: 'https://github.com/acme/api/pull/142',
  state: 'dirty',
  files: ['a.ts', 'b.ts'],
  step: 3,
  stuckSince: '2026-12-02T00:00:00.000Z',
  stepAt: null,
  nextStep: null,
  nextStepAt: null,
  headSha: 'h',
  baseSha: 'b',
  headRef: 'dependabot/vite',
  baseRef: 'main',
  runId: 'x',
  updatedAt: 'x',
  ...over,
});
const view = (c: ConflictRow | undefined = conflict()) => <FixView repo="acme/api" pr={142} conflict={c} />;

let fetchFn: ReturnType<typeof vi.fn>;
let logs: ReturnType<typeof vi.spyOn>[];

function respond(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
const sock = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
const posts = () => fetchFn.mock.calls.filter((c) => (c[1] as RequestInit).method === 'POST');
const deletes = () => fetchFn.mock.calls.filter((c) => (c[1] as RequestInit).method === 'DELETE');

beforeEach(() => {
  localStorage.clear();
  clearTerminalToken();
  xt.FakeTerminal.instances = [];
  FakeWebSocket.instances = [];
  fetchFn = vi.fn(async (_url: string, init: RequestInit) => (init.method === 'DELETE' ? respond(204, null) : respond(200, { id: 's1', ticket: 'tick-1' })));
  vi.stubGlobal('fetch', fetchFn);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connectedView(): Promise<FakeWebSocket> {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  render(view());
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  await act(async () => sock().open());
  return sock();
}

test('a PR that is not at the manual step shows a notice and starts no session', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  const { unmount } = render(view(conflict({ step: 2 })));
  expect(screen.getByText(/not waiting for a manual fix/)).toBeDefined();
  expect(screen.getByRole('link', { name: 'Back to dashboard' }).getAttribute('href')).toBe('#/');
  unmount();
  await new Promise((r) => setTimeout(r, 30));
  expect(fetchFn).not.toHaveBeenCalled();
  expect(FakeWebSocket.instances).toHaveLength(0);
});

test('a missing row shows Loading… first and the notice only after the delay', async () => {
  vi.useFakeTimers();
  try {
    localStorage.setItem('ghm.terminalToken', TOKEN);
    render(<FixView repo="acme/api" pr={142} />);
    expect(screen.getByText('Loading…')).toBeDefined();
    expect(screen.queryByText(/not waiting for a manual fix/)).toBeNull();
    await act(async () => vi.advanceTimersByTime(NOTICE_DELAY_MS + 10));
    expect(screen.getByText(/not waiting for a manual fix/)).toBeDefined();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

test('shows the header, conflicted files (20 + N more) and the back link', async () => {
  const files = Array.from({ length: 23 }, (_, i) => `f${i}.ts`);
  render(view(conflict({ files })));
  expect(screen.getByText(/Fix acme\/api#142 — Bump vite \(dependabot\/vite ← main\)/)).toBeDefined();
  expect(screen.getByText('f19.ts')).toBeDefined();
  expect(screen.queryByText('f20.ts')).toBeNull();
  expect(screen.getByText('+3 more')).toBeDefined();
  expect(screen.getByRole('link', { name: 'Back to dashboard' })).toBeDefined();
});

test('without a stored token it shows the form and does not call the API', async () => {
  render(view());
  const input = screen.getByLabelText('Terminal token') as HTMLInputElement;
  expect(input.type).toBe('password');
  expect(screen.getByText(/localStorage/)).toBeDefined();
  await new Promise((r) => setTimeout(r, 30));
  expect(fetchFn).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: TOKEN } });
  fireEvent.click(screen.getByRole('button', { name: 'Open console' }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(localStorage.getItem('ghm.terminalToken')).toBe(TOKEN);
  expect(screen.getByRole('button', { name: 'Forget token' })).toBeDefined();
});

test('with a stored token: one POST, a ticket-only ws URL, a resize frame after open', async () => {
  const ws = await connectedView();
  expect(posts()).toHaveLength(1);
  const [url, init] = posts()[0] as [string, RequestInit];
  expect(url).toBe('/fix-sessions');
  expect(init.body).toBe(JSON.stringify({ repo: 'acme/api', pr: 142 }));
  expect((init.headers as Record<string, string>)['x-terminal-token']).toBe(TOKEN);
  expect(ws.url).toBe(`ws://${window.location.host}/fix-sessions/s1/tty?ticket=tick-1`);
  expect(ws.url).not.toContain(TOKEN);
  expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({
    type: 'resize',
    cols: 100,
    rows: 30,
  });
  expect(screen.getByRole('application', { name: 'Terminal' })).toBeDefined();
  expect(screen.getByText(/connected/i)).toBeDefined();
});

test('forwards keystrokes as in frames and writes out frames', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  term.dataHandler!('ls\r');
  expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({
    type: 'in',
    data: 'ls\r',
  });
  await act(async () => ws.msg({ type: 'out', data: 'hello\r\n' }));
  expect(term.written).toEqual(['hello\r\n']);
  await act(async () => ws.msg({ type: 'exit' }));
  expect(screen.getByText(/session ended/i)).toBeDefined();
});

test('an error frame shows its message', async () => {
  const ws = await connectedView();
  await act(async () => ws.msg({ type: 'error', message: 'git push failed' }));
  expect(screen.getByText(/git push failed/)).toBeDefined();
});

test('401 clears the stored token and shows the form with the error', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  fetchFn.mockImplementation(async () => respond(401, { error: 'unauthorized' }));
  render(view());
  await screen.findByLabelText('Terminal token');
  expect(screen.getByText(/terminal token rejected/)).toBeDefined();
  expect(localStorage.getItem('ghm.terminalToken')).toBeNull();
  expect(FakeWebSocket.instances).toHaveLength(0);
});

test('other open failures show the reason and keep the token', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  fetchFn.mockImplementation(async () => respond(503, {}));
  render(view());
  await screen.findByText(/the terminal is not enabled on this server/);
  expect(localStorage.getItem('ghm.terminalToken')).toBe(TOKEN);
});

test.each([
  [4000, /opened in another tab/],
  [1013, /output was too fast, session detached/],
  [1008, /ticket rejected/],
  [1000, /ended/],
])('close code %i is explained', async (code, text) => {
  const ws = await connectedView();
  await act(async () => ws.end(code));
  expect(screen.getAllByText(text).length).toBeGreaterThan(0);
});

test('Reconnect closes the socket and opens a fresh one with a fresh ticket', async () => {
  const first = await connectedView();
  fetchFn.mockImplementation(async () => respond(200, { id: 's1', ticket: 'tick-2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(first.closedWith).not.toBe('none');
  expect(sock().url).toContain('ticket=tick-2');
  expect(posts()).toHaveLength(2);
  // late events from the old socket are ignored
  await act(async () => first.end(4000));
  expect(screen.queryByText(/opened in another tab/)).toBeNull();
});

test('Close session sends DELETE with the token and closes the socket', async () => {
  const ws = await connectedView();
  fireEvent.click(screen.getByRole('button', { name: 'Close session' }));
  await waitFor(() => expect(deletes()).toHaveLength(1));
  const [url, init] = deletes()[0] as [string, RequestInit];
  expect(url).toBe('/fix-sessions/s1');
  expect((init.headers as Record<string, string>)['x-terminal-token']).toBe(TOKEN);
  expect(ws.closedWith).not.toBe('none');
  await screen.findByText(/session closed/i);
});

test('unmount closes the socket and disposes the terminal without DELETE', async () => {
  const ws = await connectedView();
  cleanup();
  expect(ws.closedWith).not.toBe('none');
  expect(xt.FakeTerminal.instances[0]!.disposed).toBe(true);
  expect(deletes()).toHaveLength(0);
});

test('StrictMode double mount makes one session and one socket', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  render(<StrictMode>{view()}</StrictMode>);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 50));
  expect(posts()).toHaveLength(1);
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(xt.FakeTerminal.instances.filter((t) => !t.disposed)).toHaveLength(1);
});

test('the token never reaches the DOM text, a ws URL or the console', async () => {
  const ws = await connectedView();
  await act(async () => ws.msg({ type: 'out', data: 'x' }));
  await act(async () => ws.end(1013));
  expect(document.body.textContent).not.toContain(TOKEN);
  expect(FakeWebSocket.instances.every((w) => !w.url.includes(TOKEN))).toBe(true);
  for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
});

test('Forget token clears storage and shows the form', async () => {
  await connectedView();
  fireEvent.click(screen.getByRole('button', { name: 'Forget token' }));
  await screen.findByLabelText('Terminal token');
  expect(localStorage.getItem('ghm.terminalToken')).toBeNull();
});

const esc = (): KeyboardEvent => new KeyboardEvent('keydown', { key: 'Escape' });

test('Esc twice within the window leaves the terminal and is not forwarded; a single Esc is', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  // first Esc is forwarded to the shell as usual
  expect(term.keyHandler!(esc())).toBe(true);
  term.dataHandler!('\x1b');
  expect(ws.sent.map((x) => JSON.parse(x))).toContainEqual({
    type: 'in',
    data: '\x1b',
  });
  expect(term.blurred).toBe(0);
  // second Esc: swallowed, terminal blurred, focus on Reconnect
  expect(term.keyHandler!(esc())).toBe(false);
  expect(term.blurred).toBe(1);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reconnect' }));
});

test('Esc presses further apart than the window do not leave the terminal', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  let t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => t);
  expect(term.keyHandler!(esc())).toBe(true);
  t += 700;
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.blurred).toBe(0);
  // the second press started a new window: a third one inside it leaves
  t += 100;
  expect(term.keyHandler!(esc())).toBe(false);
  expect(term.blurred).toBe(1);
});

test('a repeated Esc (key held) is forwarded and never escapes or advances the window', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  const rep = new KeyboardEvent('keydown', { key: 'Escape', repeat: true });
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.keyHandler!(rep)).toBe(true);
  expect(term.keyHandler!(rep)).toBe(true);
  expect(term.blurred).toBe(0);
  // a repeat did not reset the first press: a plain Esc inside the window still leaves
  expect(term.keyHandler!(esc())).toBe(false);
});

test.each(['shiftKey', 'ctrlKey', 'altKey', 'metaKey'])('%s+Esc is forwarded and does not count', async (mod) => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  const modified = new KeyboardEvent('keydown', { key: 'Escape', [mod]: true });
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.keyHandler!(modified)).toBe(true);
  expect(term.blurred).toBe(0);
  // modified Esc alone never arms the chord
  expect(term.keyHandler!(modified)).toBe(true);
  expect(term.keyHandler!(modified)).toBe(true);
  expect(term.blurred).toBe(0);
});

test('Open console retried after a 401 while focus is elsewhere does not steal focus', async () => {
  fetchFn.mockImplementation(async () => respond(401, {}));
  render(view());
  fireEvent.change(screen.getByLabelText('Terminal token'), { target: { value: TOKEN } });
  fireEvent.click(screen.getByRole('button', { name: 'Open console' }));
  await screen.findByRole('alert');
  fetchFn.mockImplementation(async () => respond(200, { id: 's1', ticket: 't' }));
  // the user retries from the form while focus sits on another control
  const other = document.createElement('button');
  document.body.appendChild(other);
  fireEvent.change(screen.getByLabelText('Terminal token'), { target: { value: TOKEN } });
  other.focus();
  fireEvent.submit(screen.getByLabelText('Terminal token').closest('form')!);
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  expect(xt.FakeTerminal.instances[0]!.focused).toBe(0);
  other.remove();
});

test('no focus steal: a user-initiated connect leaves focus on a control outside the console', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  const other = document.createElement('button');
  document.body.appendChild(other);
  fetchFn.mockImplementation(() => new Promise<Response>((r) => setTimeout(() => r(respond(200, { id: 's1', ticket: 't9' })), 20)));
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  other.focus();
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(term.focused).toBe(0);
  expect(document.activeElement).toBe(other);
  other.remove();
});

test('with Reconnect disabled the double Esc focuses the first enabled control', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  fetchFn.mockImplementation(() => new Promise(() => {}));
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(true));
  void ws;
  term.keyHandler!(esc());
  term.keyHandler!(esc());
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Forget token' }));
});

test('the hint is linked to the terminal and Leave terminal focuses Back to dashboard', async () => {
  await connectedView();
  const hint = screen.getByText('Press Esc twice to leave the terminal');
  expect(screen.getByRole('application', { name: 'Terminal' }).getAttribute('aria-describedby')).toBe(hint.id);
  fireEvent.click(screen.getByRole('button', { name: 'Leave terminal' }));
  expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Back to dashboard' }));
});

test('no auto-focus on an automatic connect; a Reconnect click focuses the terminal on connect', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  expect(term.focused).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  expect(term.focused).toBe(1);
});

test('Open console focuses the terminal after connecting', async () => {
  render(view());
  fireEvent.change(screen.getByLabelText('Terminal token'), {
    target: { value: TOKEN },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Open console' }));
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  expect(xt.FakeTerminal.instances[0]!.focused).toBe(1);
});

test('Reconnect and Close session are disabled while connecting; Reconnect is hidden with the form', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  fetchFn.mockImplementation(() => new Promise(() => {}));
  render(view());
  await waitFor(() => expect(fetchFn).toHaveBeenCalled());
  expect((screen.getByRole('button', { name: 'Reconnect' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'Close session' }) as HTMLButtonElement).disabled).toBe(true);
  cleanup();
  localStorage.clear();
  render(view());
  expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
});

test('after a 401 the token input has focus', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  fetchFn.mockImplementation(async () => respond(401, {}));
  render(view());
  const input = await screen.findByLabelText('Terminal token');
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(screen.getByRole('alert').textContent).toMatch(/terminal token rejected/);
});

test('a failing localStorage still connects this session and the form says so', async () => {
  const boom = (): never => {
    throw new Error('denied');
  };
  vi.stubGlobal('localStorage', {
    getItem: boom,
    setItem: boom,
    removeItem: boom,
  });
  render(view());
  fireEvent.change(screen.getByLabelText('Terminal token'), {
    target: { value: TOKEN },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Open console' }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect((posts()[0]![1] as RequestInit).headers).toMatchObject({
    'x-terminal-token': TOKEN,
  });
  expect(screen.getByText('could not store the token in this browser; it will be forgotten on reload')).toBeDefined();
});

test('the console stays and shows a banner when the row stops being manual or disappears', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  const { rerender } = render(view());
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  rerender(view(undefined as unknown as ConflictRow));
  rerender(<FixView repo="acme/api" pr={142} />);
  expect(screen.getByText('This PR no longer needs a manual fix (it may have been resolved).')).toBeDefined();
  expect(screen.getByRole('application', { name: 'Terminal' })).toBeDefined();
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(xt.FakeTerminal.instances.every((t) => !t.disposed)).toBe(true);
});

test('cursorBlink is off under prefers-reduced-motion', async () => {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('reduce'),
    media: q,
  }));
  await connectedView();
  expect((xt.FakeTerminal.instances[0]!.options as { cursorBlink: boolean }).cursorBlink).toBe(false);
});

test('unmount while the POST is pending leaves no socket and no terminal', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  let release!: (r: Response) => void;
  fetchFn.mockImplementation(() => new Promise<Response>((r) => (release = r)));
  render(view());
  await waitFor(() => expect(fetchFn).toHaveBeenCalled());
  cleanup();
  release(respond(200, { id: 's1', ticket: 't' }));
  await new Promise((r) => setTimeout(r, 30));
  expect(FakeWebSocket.instances).toHaveLength(0);
  expect(xt.FakeTerminal.instances).toHaveLength(0);
});

test('unmount right as the POST resolves (before xterm is ready) leaves no socket and no live terminal', async () => {
  localStorage.setItem('ghm.terminalToken', TOKEN);
  let release!: (r: Response) => void;
  fetchFn.mockImplementation(() => new Promise<Response>((r) => (release = r)));
  render(view());
  await waitFor(() => expect(fetchFn).toHaveBeenCalled());
  release(respond(200, { id: 's1', ticket: 't' }));
  cleanup();
  await new Promise((r) => setTimeout(r, 30));
  expect(FakeWebSocket.instances).toHaveLength(0);
  expect(xt.FakeTerminal.instances.filter((t) => !t.disposed)).toHaveLength(0);
});

test('window resize is debounced and sends clamped resize frames', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  const before = ws.sent.length;
  term.cols = 900;
  term.rows = 0;
  for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('resize'));
  expect(ws.sent.length).toBe(before);
  await waitFor(() => expect(ws.sent.length).toBe(before + 1));
  expect(JSON.parse(ws.sent[before]!)).toEqual({
    type: 'resize',
    cols: 500,
    rows: 1,
  });
  term.cols = 0;
  term.rows = 999;
  window.dispatchEvent(new Event('resize'));
  await waitFor(() => expect(ws.sent.length).toBe(before + 2));
  expect(JSON.parse(ws.sent[before + 1]!)).toEqual({
    type: 'resize',
    cols: 1,
    rows: 200,
  });
});

test('an abnormal close (1006) says the connection was lost', async () => {
  const ws = await connectedView();
  await act(async () => ws.end(1006));
  expect(screen.getByText(/connection lost \(code 1006\)/)).toBeDefined();
});

test('Esc, another key, Esc within the window forwards both Escs and never blurs', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.keyHandler!(new KeyboardEvent('keydown', { key: 'a' }))).toBe(true);
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.blurred).toBe(0);
});

test('a bare modifier keydown between two Escs does not reset the chord', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  expect(term.keyHandler!(esc())).toBe(true);
  for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) expect(term.keyHandler!(new KeyboardEvent('keydown', { key }))).toBe(true);
  expect(term.keyHandler!(esc())).toBe(false);
  expect(term.blurred).toBe(1);
});

test('keyup and keypress of other keys neither reset nor start the chord', async () => {
  await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  // they do not start it
  expect(term.keyHandler!(new KeyboardEvent('keyup', { key: 'Escape' }))).toBe(true);
  expect(term.keyHandler!(new KeyboardEvent('keypress', { key: 'Escape' }))).toBe(true);
  expect(term.keyHandler!(esc())).toBe(true);
  expect(term.blurred).toBe(0);
  // they do not reset it
  expect(term.keyHandler!(new KeyboardEvent('keyup', { key: 'a' }))).toBe(true);
  expect(term.keyHandler!(new KeyboardEvent('keypress', { key: 'a' }))).toBe(true);
  expect(term.keyHandler!(esc())).toBe(false);
  expect(term.blurred).toBe(1);
});

test('a large paste is sent as several bounded in frames that rejoin to the input', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  const before = ws.sent.length;
  const paste = 'a'.repeat(100_000);
  term.dataHandler!(paste);
  const frames = ws.sent.slice(before).map((x) => JSON.parse(x) as { type: string; data: string });
  expect(frames.length).toBeGreaterThan(1);
  for (const f of frames) {
    expect(f.type).toBe('in');
    expect(new TextEncoder().encode(JSON.stringify(f)).length).toBeLessThan(64 * 1024);
  }
  expect(frames.map((f) => f.data).join('')).toBe(paste);
});

test('chunkInput never splits a surrogate pair', () => {
  const s = '😀'.repeat(10);
  for (const max of [1, 2, 3, 5]) {
    const parts = chunkInput(s, max);
    expect(parts.join('')).toBe(s);
    for (const p of parts) expect(p.length).toBeGreaterThanOrEqual(1);
    for (const p of parts) expect(p.charCodeAt(0) >= 0xdc00 && p.charCodeAt(0) <= 0xdfff).toBe(false);
  }
  expect(chunkInput('')).toEqual([]);
});
