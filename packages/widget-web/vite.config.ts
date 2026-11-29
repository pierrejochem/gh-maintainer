import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Relative asset URLs: works when served by the status server at / and when loaded by the Tauri shell.
  base: './',
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    // `pnpm dev` against a local status server on :8080.
    proxy: Object.fromEntries(['/state', '/stream', '/approve', '/reject', '/events', '/healthz', '/info'].map((p) => [p, 'http://localhost:8080'])),
  },
});
