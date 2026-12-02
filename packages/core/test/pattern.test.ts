import { expect, test } from 'vitest';
import { matchesPattern } from '../src/index.js';

test.each([
  ['release/1.2', 'release/*', true],
  ['main', 'main', true],
  ['mainx', 'main', false],
  ['anything', '*', true],
  ['tauri-build', 'tauri*', true],
  ['my-tauri', 'tauri*', false],
])('matchesPattern(%j, %j) is %s', (v, p, e) => expect(matchesPattern(v, p)).toBe(e));
