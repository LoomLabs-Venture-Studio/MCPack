---
phase: 20-adapter-conformance-and-e2e-example
plan: 16
status: complete; Phase 20 merged to main 2026-12-12 (PR #9, squash 18b0466) at the board's approval; PR #8 closed as carried by #9
requirements: [REQ-v2-conformance-suite, REQ-v2-e2e-example, REQ-v2-adr004-v1]
---

# 20-16 Summary: closing Phase 20

Branch `feat/20-conformance-e2e`, head `7c4f97c` (pushed), Node 22.23.3. **The records are written.** The board's checkpoint and the merge remain, and nothing is released: npm still serves 1.1.1 and the release guard still refuses.

**What this plan did:**
- wrote [20-PHASE-GATE.md](20-PHASE-GATE.md): SC1 to SC3, the three requirements, the Phase 19 carry list (items 1 to 30 placed), the D-20 decisions, board-visible items 1 to 7, the follow-ups decided, the independent review (three rounds), the judged and CI latency figures, the CI run, the MCP-tasks re-check, and the Phase 21 and Phase 22 carry lists;
- ticked REQ-v2-conformance-suite, REQ-v2-e2e-example and REQ-v2-adr004-v1 in `REQUIREMENTS.md` (Complete, Phase 20), and listed the plans and fixes in `ROADMAP.md` (the Phase 20 line stays unticked until the merge);
- recorded the MCP-tasks close check in `MCP-TASKS-FOR-HOLDS.md` ("Checks at phase close");
- put the torn-tail known limit in the CHANGELOG's Phase 20 known limits.

**Nothing in `src/` changed in this plan.**

## Gates (head `7c4f97c`, 2026-12-12)

**Local gate:**
- typecheck, typecheck:test and build pass;
- `test:coverage`: 116 files, 5,264 tests; statements 99.41%, branches 97.81%, functions 98.61%, lines 99.76%; no `TimeoutOverflowWarning`;
- `test:multi`: 19 files, 67 passed, 1 skipped (T-D1 needs CI's volume); the I-4 watch passed in every full run;
- ph2-timing PASS; rc18 90 / 0; rc19 83 / 0;
- `journal-soak --quick`: 100,000 calls in 17.3 s, 1 compaction, largest journal 101.5 MiB (bound 132.0), memory growth 74.0 MiB (bound 256.0), T-S1 PASS;
- `example:e2e`: 30 of 30 checks; `mcpack-oidc`: 421 tests, 100% statements;
- `npm audit --omit=dev`: 0 vulnerabilities; zero runtime dependencies; `cmp README.md docs/docs.md` identical; `check:invisible` 703 files clean;
- the release guard still refuses.

**Judged latency (D-20-20)**, board machine idle, Node 22.23.3, F = 6.0602 ms:
- gated: all four cells PASS (Gp′ 1.149 / 14.401 ms against 1.5 / 20; G0′ 0.699 / 0.525 against 1 / 2);
- durable: G0′d and Gp′d at N=1 PASS, G0′d at N=32 PASS; **Gp′d at N=32 failed on its upper bound** (HL 20.002 ms; 95% CI to 39.2 ms against 32.12), from two disk-flush stalls in 15 repetitions;
- **the board accepted the run (2026-12-12); durable-path performance goes to a future phase** (Phase 22 carry list).

**CI:** run 48942553614 on `7c4f97c`, 2026-12-12, all 14 jobs success, including `e2e-example` on `ubuntu-24.04` and `macos-15`. The CI latency job's gated figures: Gp′ 0.957 / 14.154 ms, G0′ 0.722 / 1.657 ms; the durable step passed.

**Independent review (D-20-21):** three rounds, closed at the cap. Round 3 (Gemini only; the board asked to reduce usage): 0 blocker, 0 major, 1 minor, 0 nit; the minor is fixed in 20-RV-13.

**MCP tasks (D-20-22):** checked at close; no trigger fired (`@modelcontextprotocol/server` 2.5.0, no tasks runtime). Next check: Phase 21's close.

## Decisions recorded

- Carry item 8 of the Phase 22 list (a plan's own record) is closed by 20-RV-5 and moved to a "done" note.
- Phase 22 gained: `test/contracts.test.ts` holding `package.json` `exports` and parent optionality; the example's `canonicalise` refusing non-plain objects; durable-path performance ("a future phase (board, 2026-12-12)").
- The CHANGELOG's Phase 20 upgrade notes and known limits are read as one list at close; the board sees it with item 7.

## Deviations

1. **`20-LD-latency.md`** (named in Task 3's file list) was not written; the judged figures are in the phase-gate record's "Judged run".
2. **`REQUIREMENTS.md`'s traceability rows** read "Complete", where Phase 19's read "Met (board merge pending)".
3. **Left for the board:** the Stripe sentence in REQ-v2-e2e-example; the ROADMAP's Phase 20 tick and the 20-16 line; `STATE.md`, `PLAYBOOK.md` and `CLAUDE.md` after the merge.

## For the board (Task 4)

1. Accept the phase-gate record and board-visible items 1 to 7 (item 7: ADR-004 v1, its wording additions, the §4.3 (b) correction, the `argHash` addition to §0.4's provisional list, Appendix B's B-20-14 to B-20-21).
2. Note the latency decision already taken.
3. Approve removing the Stripe sentence from REQ-v2-e2e-example.
4. Approve closing PR #8 as carried by PR #9.
5. Approve the squash merge of PR #9 into `main`.

## Task 4 done: the merge (2026-12-12)

The board approved the phase-gate record and items 1 to 7, the removal of the Stripe sentence, the closing of PR #8 and the merge. Phase 20 was squash-merged to `main` as 18b0466 (PR #9); PR #8 was closed as carried by #9. ROADMAP.md (the Phase 20 and 20-16 ticks), STATE.md, PLAYBOOK.md and CLAUDE.md were updated after the merge.
