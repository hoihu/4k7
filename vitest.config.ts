import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  // (Svelte components compile for the tests that draw with the app's own canvas, e.g. the schematic PDF)
  plugins: [svelte({ configFile: false })],
  test: {
    include: ['packages/*/test/**/*.test.ts', 'tools/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    setupFiles: ['packages/kernel/test/setup.ts'],
  },
});
