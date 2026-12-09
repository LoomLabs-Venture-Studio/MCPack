import { defineConfig } from 'vitest/config';

// Phase 19's multi-process journal suites (19-07 on): test/multi-copy/*.multi.ts, run only through
// `npm run test:multi` (the journal-multi CI job), never in the coverage job: vitest doesn't count child
// processes, and the logic they exercise is covered in process through injected FileOps (D-19-35).
// Every test starts real processes and waits on fsync, so each gets 60 s (the timing rule: at least 30 s).
// Their children run dist/: build first.
export default defineConfig({
  test: {
    include: ['test/multi-copy/**/*.multi.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: { enabled: false },
  },
});
