import { configDefaults, defineConfig } from 'vitest/config';

// Phase 19's multi-process journal suites (19-07 on): test/multi-copy/*.multi.ts, run only through
// `npm run test:multi` (the journal-multi CI job), never in the coverage job: vitest doesn't count child
// processes, and the logic they exercise is covered in process through injected FileOps (D-19-35).
// Every test starts real processes and waits on fsync, so each gets 60 s (the timing rule: at least 30 s).
// Their children run dist/: build first.
//
// Three groups, run one after another (sequence.groupOrder, lowest first; 19-12, CTO decision). A suite that
// judges a call's or a decision's time against a line runs alone, so no other suite competes with it for the CPU
// or the disk: MC-5 (shared-quota.multi.ts: no wait over 2,000 ms, beside its own saturating copy) and FL-3
// (flood.multi.ts: decision p99 under 250 ms). Every other suite, new ones included, runs in parallel in the
// first group; `npm run test:multi -- <files>` still selects files across the groups.
const ALONE = ['test/multi-copy/shared-quota.multi.ts', 'test/multi-copy/flood.multi.ts'];

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: { enabled: false },
    projects: [
      { extends: true, test: { name: 'multi', include: ['test/multi-copy/**/*.multi.ts'], exclude: [...configDefaults.exclude, ...ALONE], sequence: { groupOrder: 0 } } },
      ...ALONE.map((file, i) => ({ extends: true as const, test: { name: file.slice(file.lastIndexOf('/') + 1, -'.multi.ts'.length), include: [file], sequence: { groupOrder: i + 1 } } })),
    ],
  },
});
