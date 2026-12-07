import { defineConfig } from 'vitest/config';

// The adapter's own config, so vitest does not pick up the repository-root
// vitest.config.ts from the parent directory.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // src/index.ts holds createOidcVerifier, so it is measured too.
      include: ['src/**/*.ts'],
      // `npm run test:coverage` fails below 99% statement coverage.
      thresholds: {
        statements: 99,
      },
    },
  },
});
