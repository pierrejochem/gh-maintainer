import type { Finding } from '@ghm/core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { SecurityPanel } from '../src/components/SecurityPanel.js';
import { safeHref } from '../src/url.js';

afterEach(cleanup);

function f(id: string, url?: string): Finding {
  return { id, repo: 'r', source: 'trivy', rule: id, severity: 'high', title: `title ${id}`, ...(url !== undefined ? { url } : {}) };
}

describe('safeHref', () => {
  test('allows only http(s) absolute URLs', () => {
    expect(safeHref('https://github.com/o/r/pull/1')).toBe('https://github.com/o/r/pull/1');
    expect(safeHref('http://example.com/x')).toBe('http://example.com/x');
    for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', '/relative', 'not a url', '', undefined]) {
      expect(safeHref(bad), String(bad)).toBeUndefined();
    }
  });
});

describe('SecurityPanel', () => {
  test('counts by severity; expanding lists findings, linking only safe urls', () => {
    const findings = Object.fromEntries(
      [f('ok', 'https://example.com/1'), f('js', 'javascript:alert(1)'), f('data', 'data:text/html,x'), f('file', 'file:///etc/passwd'), f('none')].map((x) => [x.id, x]),
    );
    const { container } = render(<SecurityPanel findings={findings} />);
    fireEvent.click(screen.getByRole('button', { name: /5 high findings/ }));
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(['title ok']);
    expect(links[0]!.getAttribute('href')).toBe('https://example.com/1');
    expect(links[0]!.getAttribute('rel')).toContain('noopener');
    expect(container.querySelectorAll('[href]')).toHaveLength(1);
    for (const id of ['js', 'data', 'file', 'none']) expect(screen.getByText(`title ${id}`)).toBeTruthy();
  });
});
