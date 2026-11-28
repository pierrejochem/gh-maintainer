import react from '@vitejs/plugin-react';
import { defineProject } from 'vitest/config';

export default defineProject({
  plugins: [react()],
  test: { name: 'widget-web', environment: 'jsdom', include: ['test/**/*.test.{ts,tsx}'] },
});
