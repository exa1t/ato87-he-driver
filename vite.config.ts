import { defineConfig } from 'vite';

export default defineConfig({
  // Relative asset paths so the build also works from a GitHub Pages sub-path (Phase 3).
  base: './',
  server: { port: 5173, strictPort: true },
});
