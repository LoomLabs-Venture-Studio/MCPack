import { configDefaults, defineConfig } from 'vitest/config';

// Phase 19's multi-process journal suites (19-07 on): test/multi-copy/*.multi.ts, run only through
// `npm run test:multi` (the journal-multi CI job), never in the coverage job: vitest doesn't count child
// processes, and the logic they exercise is covered in process through injected FileOps (D-19-35).
// Every test starts real processes and waits on fsync, so each gets 60 s (the timing rule: at least 30 s).
// Their children run dist/: build first.
//
// Two projects (19-12, CTO decision): FL-3 (flood.multi.ts) times decisions against a line, so it runs alone,
// after every other suite has finished (sequence.groupOrder: groups run one after another, lowest first). The
// others run in parallel as before. `npm run test:multi -- <files>` still selects files across both.
const FLOOD = 'test/multi-copy/flood.multi.ts';

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: { enabled: false },
    projects: [
      { extends: true, test: { name: 'multi', include: ['test/multi-copy/**/*.multi.ts'], exclude: [...configDefaults.exclude, FLOOD], sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: 'flood', include: [FLOOD], sequence: { groupOrder: 1 } } },
    ],
  },
});
