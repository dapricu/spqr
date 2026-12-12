import { defineConfig } from 'vitest/config';

// Tests live in test/ at the repository root (vite.config.ts is for the site).
export default defineConfig({
  test: {
    root: '.',
    include: ['test/**/*.test.ts'],
  },
});
