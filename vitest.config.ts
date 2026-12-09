import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: '.',
    include: ['server/test/**/*.test.ts', 'web/test/**/*.test.ts', 'relay/test/**/*.test.ts'],
    testTimeout: 15_000,
  },
});
