import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The examples import the package by its own name, as an outside user does
    // (D-20-08). In the unit suite those names resolve to src/, so a test that
    // drives an example (test/approval-connector.test.ts) exercises the source
    // and counts toward coverage. Exact matches only: a prefix alias would turn
    // '@llvs/mcpack/conformance' into 'src/index.ts/conformance' (plan check m3).
    // Outside Vitest (npm run example:e2e) the names resolve to dist/ through the
    // package's exports.
    alias: [
      { find: /^@llvs\/mcpack$/, replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)) },
      { find: /^@llvs\/mcpack\/conformance$/, replacement: fileURLToPath(new URL('./src/conformance/index.ts', import.meta.url)) },
    ],
  },
  test: {
    // Vitest's 5 s default is a hang detector, not a judgement. Tests that use a real journal take seconds on a slow
    // runner; a test that judges time measures it itself or names its own limit.
    testTimeout: 30_000,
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
