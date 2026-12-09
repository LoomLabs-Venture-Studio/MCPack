# Phase 19: Plan check

**Date:** 2026-12-09
**Checked:** `19-01-PLAN.md` … `19-18-PLAN.md` against `19-CONTEXT.md` (board decisions of 2026-12-09), `19-FORMAT-DRAFT.md`, `19-PLAN-OUTLINE.md`, ROADMAP Phase 19 and REQUIREMENTS.
**Method:** each plan's frontmatter (`wave`, `depends_on`, `files_modified`, `requirements`, `autonomous`, `board_checkpoint`) and the text of its `<acceptance_criteria>` and `<automated>` blocks were parsed mechanically, then read by hand. Results below are after the fixes in §6.
**Result: PASS.** Four items are left for the CTO (§7); none blocks.

---

## 1. Requirements: each in one plan's acceptance criteria, or justified in two

All 19 are covered; none is owned by more than two plans; 19-18 records all of them in the phase gate but owns none.

| Requirement | Owner(s) | Why two |
|---|---|---|
| REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest | 19-06 | — |
| REQ-v2-evidence-failure | 19-09 | — |
| REQ-v2-analytics-view | 19-11 | — |
| REQ-v2-latency-durable-ci | 19-16 | — |
| R-3, R-18 | 19-04 | — |
| R-12 | 19-08 | — |
| R-13, R-29 | 19-03 | — |
| R-17 | 19-05 | — |
| FU-07 | 19-14 | — |
| FU-08 | 19-15 | — |
| R-10 | 19-05, 19-09 | What a record contains (keyed hashes, profile) vs. how it reaches the sink and the disk before its effect |
| R-14 | 19-05, 19-15 | Caps on caller fields vs. compaction, streaming recovery and size metrics |
| R-19 | 19-04, 19-15 | Self-describing hashes and their verification vs. one-way switches |
| R-20 | 19-08, 19-12 | State shared by copies vs. single duties |
| R-30 | 19-13, 19-15 | Read, compare, extend vs. the kept file until acknowledgement |
| R-33 | 19-07, 19-14 | `notAfter` and the restored high-water mark on one copy vs. across copies and the clock reset |

## 2. T-* tests: each in one plan's acceptance criteria, or justified in two

All 33 Phase 19 T-* tests are owned (T-J2, T-J4, T-J5, T-J6 are Phase 21's). Four are split, each by a part of the test's own text:

| Test | Owners | Split |
|---|---|---|
| T-C4 | 19-13, 19-15 | (a), (b), (c), (e), (f) need the checkpoint store; (d) needs compaction |
| T-M5 | 19-08, 19-15 | Generations (upgrade, rollback, flapping) vs. the hash-method switch |
| T-M9 | 19-01, 19-16 | The decision (before the store exists) vs. the confirmation under the real write path in CI |
| T-M10 | 19-07, 19-12 | Same-generation refusal at startup vs. stale reads by a copy holding the listener duty |

Every other T-* test has exactly one owner (table in `19-PLAN-OUTLINE.md` §7.2). Phase 18's deferrals (H-6, RA-4, AP-10, RA-12(b), FL-3) and the ADR-003 restart and two-copy forms each have one owner (§7.3).

## 3. Dependencies are acyclic and match the waves

Every `depends_on` names an existing plan in an earlier wave, and every plan's wave is exactly one more than its latest dependency's. The graph is acyclic.

| Wave | Plans | Latest dependency |
|---|---|---|
| 1 | 19-01, 19-02, 19-03 | — |
| 2 | 19-04 (19-02, 19-03), 19-05 (19-02), 19-06 (19-02) | wave 1 |
| 3 | 19-07 (19-03 … 19-06), 19-10 (19-04, 19-06) | wave 2 |
| 4 | 19-08 (19-01, 19-07), 19-09 (19-07), 19-11 (19-05, 19-07) | wave 3 |
| 5 | 19-12 (19-08, 19-09), 19-13 (19-09), 19-14 (19-08, 19-10) | wave 4 |
| 6 | 19-15 (19-12, 19-13, 19-14) | wave 5 |
| 7 | 19-16 (19-08, 19-09, 19-15), 19-17 (19-12, 19-14, 19-15) | wave 6 |
| 8 | 19-18 (all) | wave 7 |

## 4. Same-wave plans that change one file have a stated merge order

| Wave | Shared file | Plans | Order (stated in each plan's `<context>`) |
|---|---|---|---|
| 2 | `src/serve.ts`, `src/types.ts`, `src/wrap.ts` | 19-05, 19-06 | 19-06, then 19-05 |
| 3 | `package.json`, `docs/journal.md` | 19-07, 19-10 | 19-07, then 19-10 |
| 4 | `src/serve.ts`, `.github/workflows/ci.yml` | 19-08, 19-09 | 19-08, then 19-09 (then 19-11) |
| 5 | `src/evidence/drain.ts` (19-12, 19-13), `src/serve.ts` (all three), `src/journal/file-store.ts` (19-13, 19-14) | 19-12, 19-13, 19-14 | 19-13, then 19-14, then 19-12 |

Waves 1, 6, 7 and 8 have no shared files.

## 5. Every board decision is reflected

| Decision (2026-12-09) | Plan and test |
|---|---|
| Q1 (b) journal only with a rulebook or risk engine | 19-07 FS-7, FS-8 |
| Q2 (a) every call and refusal recorded before it takes effect | 19-05 EVD-4 … EVD-6; 19-07 FS-10 (dispatch after `durable`) |
| Q3 (b) manifest with a pinned hash and tool pins | 19-06 SL-1 … SL-6; 19-10 BIN-5 |
| Q4 (a) each Phase 18 limit + 2 × fsync_p99 | 19-16 LD-1; 19-18 judged run |
| Q5 (a) carried windows | 19-15 CP-5 |
| Q6a `role` | 19-05 EVD-2; 19-11 AN-2 |
| Q6b `principal` key | 19-05 EVD-3; 19-15 CP-6 |
| Q7 (a) Linux and macOS, Windows refused | 19-07 FS-9; 19-08 `journal-macos` job |
| Q8 (a) operator clock reset | 19-14 FU-07, CL-3, CL-4 |
| Q9 (a) public `handle.metrics()` | 19-07 FS-12; sections registered in 19-09, 19-12, 19-15 |
| Q10 deferred to T-M9 | 19-01 Task 3; 19-08's objective (branch to 19-08R) |
| D-19-34 already done as D-18-52 | No Phase 19 plan changes the store guard (removed from 19-07) |

## 6. Rules checked, and what was fixed

| Rule | Result |
|---|---|
| Every verify chains with `&&`; no `; test $? -ne 0`; expected refusals use `!` | PASS (19-18 Task 1 ends `! node scripts/release-guard.mjs`) |
| Every `auto` task's verify runs `npm run test:coverage` (99% floor) and the oidc gate | PASS after fix 1 |
| Test-ID greps in Phase 18's style; IDs that already exist in Phase 18 tests (AP-10, RA-1, RA-5, RA-9, RA-13, RD-7 … RD-10, EV-*, SS-*) are grepped in the new file only, so an old test can't satisfy them | PASS |
| Only timeout tests get short timeouts; multi-process tests ≥ 30 s (`testTimeout: 60_000`; T-L1 600 s; SIGSTOP takeover 120 s) | PASS (stated in every plan with tests) |
| Latency plans name Node 22.23.3 and an idle machine | PASS (19-01, 19-16, 19-18) |
| Board-dependent plans are `autonomous: false` with a `board_checkpoint` | PASS (19-01, 19-02, 19-16, 19-17, 19-18) |
| 19-18 sets `enforceReady` only on D-19-36's evidence and the board's acceptance | PASS (Task 2 is a checkpoint; Task 1 asserts the guard still refuses) |
| Plan files contain no absolute personal paths | PASS after fix 3 |

**Fixes made during the check:**
1. 19-01 Task 1 (pre-registration, docs only) had no coverage or oidc gate in its verify; added.
2. 19-10's T-C5 criterion named T-C2 and T-C3, which read as co-ownership; reworded to the damage builders it reuses.
3. 19-17's verify grep contained literal home-directory prefixes; rewritten as a pattern.
4. 19-14 referenced a non-existent copy of the clock summary; now points at `18-CLOCK-SUMMARY.md`.
5. 19-07 still listed the store-guard change (carry C13), done in Phase 18 as D-18-52; removed.
6. 19-09 and 19-12 didn't say which `handle.metrics()` sections they register; added (`evidence`; `approverListener`).
7. 18-PHASE-GATE's "cross-copy late result" form of RA-12 had no test; added MC-6 to 19-08.
8. `19-FORMAT-DRAFT.md` §10 didn't list `mcpack-approve --journal`; added.
9. `19-PLAN-OUTLINE.md`: dependencies of 19-15 (+19-14) and 19-17 (+19-15), the moved items, the merge orders (§4) and the coverage tables (§7) updated to the plans.

## 7. For the CTO (not blocking)

1. **19-05 reads the evidence profile before 19-06's manifest exists in its tree.** The plan uses an internal option defaulting to `facts` until it rebases on 19-06 (same wave, 19-06 merges first). If that is awkward, move 19-05 to wave 3: it would then run beside 19-07, which depends on it, so 19-07 would slip to wave 4.
2. **The pre-registration verify in 19-01 Task 1 fails once results exist** (it checks that Results is empty). That is deliberate, to prove the order. Rerunning it later in the phase gate would fail; 19-18 doesn't rerun it.
3. **19-18's phase-gate grep is substring-based** (`grep -F "T-M1"` is also satisfied by `T-M10`), as 18-21's was. Every ID is still required separately, so a missing T-M1 row would only slip through if T-M10 were present; the record's table makes that visible.
4. **CI resources** (19-08, 19-09, 19-15): Docker, `sudo` loop mounts, a C compiler for the test-only shim, a macOS job and a weekly soak job. These are CI tools, not npm dependencies, and they are board-visible item 8.
