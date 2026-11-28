import type { Approval } from '@ghm/core';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApprovalQueue } from '../src/components/ApprovalQueue.js';

const approval: Approval = { id: 'my-repo#7', repo: 'my-repo', pr: 7, title: 'Bump react from 18 to 19', url: 'https://github.com/o/my-repo/pull/7', reason: 'major', status: 'open' };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch whose response the test resolves by hand. */
function deferredFetch() {
  let resolve!: (r: Response) => void;
  const fn = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
  return { fn, respond: (r: Response) => act(async () => resolve(r)) };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ApprovalQueue', () => {
  test('renders title, PR link (new tab, noopener) and reason chip', () => {
    render(<ApprovalQueue approvals={[approval]} />);
    expect(screen.getByText('Bump react from 18 to 19')).toBeTruthy();
    const link = screen.getByRole('link', { name: /my-repo#7/ });
    expect(link.getAttribute('href')).toBe(approval.url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(screen.getByText('major')).toBeTruthy();
  });

  test.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'not a url'])('unsafe PR url %s renders as plain text, no href', (url) => {
    const { container } = render(<ApprovalQueue approvals={[{ ...approval, url }]} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('[href]')).toBeNull();
    expect(screen.getByText('my-repo#7')).toBeTruthy();
  });

  test('empty queue says so', () => {
    render(<ApprovalQueue approvals={[]} />);
    expect(screen.getByText(/no approvals waiting/i)).toBeTruthy();
  });

  test('Approve POSTs /approve/<encoded id>, buttons disabled while in flight', async () => {
    const f = deferredFetch();
    vi.stubGlobal('fetch', f.fn);
    render(<ApprovalQueue approvals={[approval]} />);
    const approveBtn = screen.getByRole('button', { name: 'Approve my-repo#7' });
    fireEvent.click(approveBtn);
    expect(f.fn).toHaveBeenCalledWith('/approve/my-repo%237', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect((approveBtn as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Reject my-repo#7' }) as HTMLButtonElement).disabled).toBe(true);
    await f.respond(jsonResponse(200, { ok: true }));
  });

  test('a 409 shows the reason inline and re-enables the buttons', async () => {
    const f = deferredFetch();
    vi.stubGlobal('fetch', f.fn);
    render(<ApprovalQueue approvals={[approval]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve my-repo#7' }));
    await f.respond(jsonResponse(409, { ok: false, reason: 'checks not green' }));
    expect(screen.getByRole('alert').textContent).toContain('checks not green');
    expect((screen.getByRole('button', { name: 'Approve my-repo#7' }) as HTMLButtonElement).disabled).toBe(false);
  });

  test('Reject asks for an optional reason, then POSTs /reject/<encoded id> with it', async () => {
    const f = deferredFetch();
    vi.stubGlobal('fetch', f.fn);
    render(<ApprovalQueue approvals={[approval]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject my-repo#7' }));
    expect(f.fn).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /reject reason/i }), { target: { value: 'wait for 19.1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reject my-repo#7' }));
    expect(f.fn).toHaveBeenCalledWith('/reject/my-repo%237', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'wait for 19.1' }) });
    await f.respond(jsonResponse(200, { ok: true }));
  });

  test('Reject can be cancelled', () => {
    vi.stubGlobal('fetch', vi.fn());
    render(<ApprovalQueue approvals={[approval]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject my-repo#7' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel reject my-repo#7' }));
    expect(screen.getByRole('button', { name: 'Approve my-repo#7' })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });
});
