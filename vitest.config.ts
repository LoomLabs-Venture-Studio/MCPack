import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts', 'packages/**'],
      // CI floor: `npm run test:coverage` fails below 99% statement coverage.
      thresholds: {
        statements: 99,
      },
    },
  },
});
