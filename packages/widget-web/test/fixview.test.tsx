import type { ConflictRow } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FixView } from '../src/views/FixView.js';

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
    focus(): void {}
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
  id: 'acme/api#142', repo: 'acme/api', pr: 142, title: 'Bump vite', url: 'https://github.com/acme/api/pull/142',
  state: 'dirty', files: ['a.ts', 'b.ts'], step: 3, stuckSince: '2026-12-02T00:00:00.000Z', stepAt: null,
  nextStep: null, nextStepAt: null, headSha: 'h', baseSha: 'b', headRef: 'dependabot/vite', baseRef: 'main', runId: 'x', updatedAt: 'x', ...over,
});
const view = (c: ConflictRow | undefined = conflict()) => <FixView repo="acme/api" pr={142} conflict={c} />;

let fetchFn: ReturnType<typeof vi.fn>;
let logs: ReturnType<typeof vi.spyOn>[];

function respond(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
const sock = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
const posts = () => fetchFn.mock.calls.filter((c) => (c[1] as RequestInit).method === 'POST');
const deletes = () => fetchFn.mock.calls.filter((c) => (c[1] as RequestInit).method === 'DELETE');

beforeEach(() => {
  localStorage.clear();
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
  render(<FixView repo="acme/api" pr={142} />);
  expect(screen.getByText(/not waiting for a manual fix/)).toBeDefined();
  await new Promise((r) => setTimeout(r, 30));
  expect(fetchFn).not.toHaveBeenCalled();
  expect(FakeWebSocket.instances).toHaveLength(0);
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
  expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ type: 'resize', cols: 100, rows: 30 });
  expect(screen.getByRole('application', { name: 'Terminal' })).toBeDefined();
  expect(screen.getByText(/connected/i)).toBeDefined();
});

test('forwards keystrokes as in frames and writes out frames', async () => {
  const ws = await connectedView();
  const term = xt.FakeTerminal.instances[0]!;
  term.dataHandler!('ls\r');
  expect(JSON.parse(ws.sent[ws.sent.length - 1]!)).toEqual({ type: 'in', data: 'ls\r' });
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
