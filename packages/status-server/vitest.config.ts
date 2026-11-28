import { defineProject } from 'vitest/config';

export default defineProject({
  test: { name: 'status-server', include: ['test/**/*.test.ts'] },
});
