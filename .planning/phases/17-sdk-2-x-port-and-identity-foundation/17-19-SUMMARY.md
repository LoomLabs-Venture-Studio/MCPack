---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 19
subsystem: measurement
tags: [fu-05, tool-surface, call-tool, token-cost, chars-per-4, tm-51, sep-2567, cto-checkpoint]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-15)
    provides: "test/harness/corpus.ts: buildSyntheticTools, the shared 50-tool corpus"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-14)
    provides: "assemble() shared by build and wrap mode; the gate's call_tool surface"
provides:
  - "test/harness/surface-cost.ts: the FU-05 token-cost measurement through the real gate"
  - "17-FU05-surface.md: measurements, recommendation and the CTO's decision (call-tool-only)"
affects: [17-20, 17-21, v2.1]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Surface payloads measured as a client receives them (assemble + connectGate); hypothetical surfaces built from the served payload plus toSdkTools"
    - "Role-visible set read from the gate itself: a tool is visible when a direct call is not refused"

key-files:
  created:
    - test/harness/surface-cost.ts
    - .planning/phases/17-sdk-2-x-port-and-identity-foundation/17-FU05-surface.md
  modified:
    - .gitignore

key-decisions:
  - "FU-05 (CTO, 2026-12-07): call-tool-only; tools/list stays search_tools + call_tool; no setting added; revisit opt-in listing in v2.1"

patterns-established: []

requirements-completed: [FU-05]

# Metrics
duration: about 40 min, plus the CTO checkpoint
completed: 2026-12-07
---

# Phase 17 Plan 19: the default tool surface by token cost (FU-05) Summary

**FU-05 is decided: `call-tool-only`. The token cost of the two candidate surfaces was measured through the real gate on the 50-tool corpus, per role and per search detail level, with the break-even point. The CTO kept `tools/list` as `search_tools` + `call_tool` for every caller. No source changed and no public API changed. The 28-tool Stripe corpus was not measured: there is no `STRIPE_SECRET_KEY` on this machine.**

## Performance

- **Completed:** 2026-12-07
- **Tasks:** 3 of 3 (Task 2 was the CTO decision checkpoint)
- **Files:** 2 created, 1 modified (plus this summary)

## CTO decision (verbatim)

> call-tool-only (CTO, 2026-12-07). An opt-in listing setting can be added later without a breaking change, so v2.0 keeps the smallest surface and configuration. The measured gain is small where listing is cheap (narrow roles repay after about 2 full searches) and the cost is large where it is not (all-tools listing adds about 5,844 tokens and repays only after about 10 full searches). The Stripe corpus and the real-client results (17-20) are not in yet; revisit opt-in listing in v2.1 with that evidence.

The executor had recommended `opt-in-listing` (default off); `17-FU05-surface.md` keeps that recommendation and its reasoning next to the decision.

## Accomplishments

### Task 1: the surface-cost harness and the 50-tool measurement

- **`test/harness/surface-cost.ts`** (`npx tsx test/harness/surface-cost.ts`):
  - one `assemble` per role (`defaultRole`, a static principal) and an SDK 2.x client through `connectGate`, so payloads are what a client receives;
  - **(a)** the `call_tool`-only `tools/list` result as the gate sent it; **(b)** (a) plus the role-visible tools with full schemas, in the gate's wire form (`toSdkTools`); **(c)** (b) with names and descriptions only; **(d)** the 10 `perf-bench.ts` queries, cold (no session handle), `limit` 5, at detail `names`, `descriptions` and `full`, counting arguments plus result text per call; **(e)** the break-even in `search_tools` calls;
  - the role-visible set is read from the gate (a direct call that is not refused);
  - the Stripe corpus runs only with `STRIPE_SECRET_KEY` (SDK 1.x stdio client, as `stripe-harness.ts`), otherwise it prints "Stripe corpus skipped: STRIPE_SECRET_KEY not set" and continues; Stripe schemas are never written;
  - chars/4 estimate with the stripe-harness disclaimer; the report `test/harness/surface-cost-report.json` has no absolute paths and is gitignored.
- **`17-FU05-surface.md`:** method, tables, recommendation and the `Decision:` line.

Headline numbers (estimated tokens, 50-tool corpus):

| Role | Visible | (a) | (b) | (c) | (b) − (a) | Break-even vs `full` search, (b) / (c) |
|---|---:|---:|---:|---:|---:|---:|
| all | 50 | 409 | 6,253 | 2,683 | 5,844 | 10 / 4 |
| mid | 26 | 409 | 3,464 | 1,600 | 3,055 | 5 / 2 |
| narrow | 8 | 409 | 1,348 | 775 | 939 | 2 / 1 |

A cold `full` search costs about 587–619 tokens per call; 1 of the 10 queries misses in every role.

### Task 2: CTO decision

`call-tool-only`, with the reason quoted above.

### Task 3: record and apply

- The `Decision:` line in `17-FU05-surface.md` holds the CTO's text verbatim, followed by an "Applied" note.
- **Nothing in `src/` changed**, as the decision requires. The IE-11 tests (`test/gate.test.ts`, `test/eras.test.ts`) still assert exactly two tools.

## Public API changes

None. No `listVisibleTools` setting was added; `MCPackConfig` and the gate are unchanged.

## Task Commits

1. **Task 1: harness** - `8676b88` (test). Files: `test/harness/surface-cost.ts`, `.gitignore`.
2. **Task 1: results** - `fdc3959` (docs). File: `17-FU05-surface.md`.
3. **Task 3: decision and this summary** - the `docs(17-19)` commit that adds this summary. `STATE.md` and `ROADMAP.md` are not touched.

Commits 1 and 2 were made by the coordinator from the executor's prepared messages.

## Verification

| Check | Result |
|---|---|
| Task 1 verify (`env -u STRIPE_SECRET_KEY npx tsx test/harness/surface-cost.ts`, report has `corpora.synthetic50`, `git check-ignore`, `grep "^Decision:"`) | pass |
| Task 2 verify (report and `17-FU05-surface.md` non-empty) | pass |
| Task 3 verify (`grep -nE "^Decision: (call-tool-only\|opt-in-listing)"`, `npm run typecheck`, `npx vitest run test/gate.test.ts`, `npm run test:coverage`) | exit 0; `gate.test.ts` 89 passed |
| `-t "IE-11"` across `test/gate.test.ts` and `test/eras.test.ts` | 24 passed |
| `git diff --stat` for Task 3 | only `17-FU05-surface.md` (plus this summary) |
| `npm run build` | pass |
| `npm run test:coverage` | 32 files, **2,015 tests**, all pass; **statements 99.9% (2,143/2,145)** |
| CI floor 1.0.0 recipe (`npm install --no-save @modelcontextprotocol/sdk@1.0.0`, typecheck, `npm test`) | typecheck pass; 1,999 passed, 16 skipped; restored with `npm ci` (SDK 1.32.2) |
| Strict typecheck of `test/harness/surface-cost.ts` (scratch tsconfig), on SDK 1.32.2 and 1.0.0 | 0 errors (the 1.0.0 run found a one-argument `Client` constructor, fixed with `{ capabilities: {} }` before commit) |
| Privacy: private-terms list and the absolute-path pattern, on tracked files and commit messages | 0 hits |

## Deviations from Plan

**1. [Method] (b) and (c) are built, not served.** Listing is not implemented, so the gate cannot send them. They are the served (a) payload with the role-visible tools appended in the gate's own wire form, which is what the setting would send.

**2. [Method] Discovery cost includes the arguments.** Each `search_tools` call counts the arguments JSON the model writes plus the result text it reads; the plan names only the responses. The difference is about 60 characters per call.

**3. [Not run] Stripe corpus.** No `STRIPE_SECRET_KEY` on this machine; the harness supports it, and the CTO's decision defers that evidence to v2.1.

**4. [Process] Shell.** `. "$HOME/.nvm/nvm.sh" && nvm use 22.23.3`, as instructed, instead of the plan's `nvm use 22`.

**Total deviations:** 4. **Impact:** none on the decision's inputs beyond the missing Stripe corpus.

## Issues Encountered

- The query "show all coupons" finds nothing on the synthetic corpus in every role (keyword search). Recorded as a miss; it costs a call and is counted.

## User Setup Required

None.

## Next Phase Readiness

- **17-20 (real clients):** its results are one of the two inputs the CTO named for revisiting listing.
- **v2.1:** revisit opt-in listing with the Stripe corpus (`STRIPE_SECRET_KEY=… npx tsx test/harness/surface-cost.ts` on a machine with the key) and the 17-20 results. Adding the setting then is not a breaking change.
- **17-21 (docs):** no new setting to document; the docs should say `tools/list` is `search_tools` + `call_tool` for every caller.

## Self-Check: PASSED

- `test/harness/surface-cost.ts`, `.gitignore` and `17-FU05-surface.md` are in `8676b88` and `fdc3959`; Task 3 changes only `17-FU05-surface.md` and adds this summary.
- `src/` is unchanged since `6ba0129`.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-07*
