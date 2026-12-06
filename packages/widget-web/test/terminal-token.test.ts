import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { clearTerminalToken, getTerminalToken, setTerminalToken } from '../src/terminal-token.js';

beforeEach(() => {
  localStorage.clear();
  clearTerminalToken();
});
afterEach(() => vi.unstubAllGlobals());

test('round trips through localStorage key ghm.terminalToken', () => {
  expect(getTerminalToken()).toBeNull();
  setTerminalToken('s3cret');
  expect(localStorage.getItem('ghm.terminalToken')).toBe('s3cret');
  expect(getTerminalToken()).toBe('s3cret');
  clearTerminalToken();
  expect(getTerminalToken()).toBeNull();
});

test('an empty stored value counts as no token', () => {
  localStorage.setItem('ghm.terminalToken', '');
  expect(getTerminalToken()).toBeNull();
});

test('tolerates a throwing localStorage', () => {
  const boom = (): never => {
    throw new Error('denied');
  };
  vi.stubGlobal('localStorage', {
    getItem: boom,
    setItem: boom,
    removeItem: boom,
  });
  expect(getTerminalToken()).toBeNull();
  expect(() => setTerminalToken('x')).not.toThrow();
  expect(() => clearTerminalToken()).not.toThrow();
});

test('a failing setItem keeps the token in memory for this page session', () => {
  const boom = (): never => {
    throw new Error('denied');
  };
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: boom,
    removeItem: () => {},
  });
  expect(setTerminalToken('mem')).toBe(false);
  expect(getTerminalToken()).toBe('mem');
  clearTerminalToken();
  expect(getTerminalToken()).toBeNull();
});

test('setTerminalToken returns true when stored', () => {
  expect(setTerminalToken('ok')).toBe(true);
});

test('tolerates localStorage being absent', () => {
  vi.stubGlobal('localStorage', undefined);
  expect(getTerminalToken()).toBeNull();
  expect(() => setTerminalToken('x')).not.toThrow();
  expect(() => clearTerminalToken()).not.toThrow();
});
