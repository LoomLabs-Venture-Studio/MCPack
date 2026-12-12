# Phase 20: Plan check (QA)

**Date:** 2026-12-11
**Scope:** 20-05a to 20-15c and `20-PLAN-OUTLINE.md`, checked against the signed `20-CONTRACTS-DRAFT.md` (f011bf3). QA read the code at `feat/20-conformance-e2e` 576920b and re-checked the cites after 20-08 merged (4eabe56). The check was read-only.
**Result:** no blockers; 3 major, 10 minor, 6 nit. No plan fails: 13 pass with fixes, 7 pass, and the outline passes with fixes. The CTO decided how each finding is resolved, and every resolution is applied to the plan files in this commit. The full report is archived outside the repository.

## Verdicts

| Plan | Verdict | Findings |
|---|---|---|
| 20-05a | PASS WITH FIXES | m8 |
| 20-05b | PASS WITH FIXES | M3, n1 |
| 20-06 | PASS | n3 |
| 20-07a | PASS WITH FIXES | M2, m9 |
| 20-07b | PASS WITH FIXES | m5 |
| 20-08 | PASS (built, merged 4eabe56) | F1, resolved in the build |
| 20-09a | PASS WITH FIXES | M3, m7, n6 |
| 20-09b | PASS WITH FIXES | M3, m9, n5, n6 |
| 20-10 | PASS | none |
| 20-11a | PASS WITH FIXES | m1, m9 |
| 20-11b | PASS | none (m2 is the outline's) |
| 20-12a | PASS | n4 |
| 20-12b | PASS WITH FIXES | M3, m1 |
| 20-13a | PASS WITH FIXES | m3 |
| 20-13b | PASS | n2 |
| 20-14a | PASS WITH FIXES | m4 |
| 20-14b | PASS | none |
| 20-15a | PASS WITH FIXES | m9 |
| 20-15b | PASS WITH FIXES | m6, m9, m10 |
| 20-15c | PASS WITH FIXES | M4 |
| Outline | PASS WITH FIXES | m2 |

## Findings and resolutions

- **F1** (major; 20-08): two lines of 20-08 together would never store a contradicted success's result. **Resolved in the build:** the result is stored for the hold's latest execution only (`20-08-SUMMARY.md`), agreed with the CTO. The wording follow-up is m10.
- **M2** (major; 20-07a Task 3 step 3): "small arguments: it must be held, else stop" contradicts the decided point that the largest principal can't be held: its claims alone exceed `recordBytes`. **Resolved:** the check's fix, and the stop is removed. The test asserts held or `record_too_large` at admission, with no writer refusal and nothing written in part. It then measures the two practical limits (small arguments, 8 KiB arguments) and pins them in tests, the CHANGELOG and the summary.
- **M3** (major; 20-05b, 20-09a, 20-09b, 20-12b): tests that need `dist/` would turn `sdk2-compat` and `sdk1-client-compat` (four legs) red, since they run `npm test` without a build. **Resolved:** 20-05b adds `.github/workflows/ci.yml`, with `npm run build` before "Tests" in both jobs. The merge table gains `ci.yml`: 20-05b → 20-13b. 20-09a notes it.
- **M4** (major; 20-15c): no plan built the audit §2.1 rule 8 promises. **Resolved:** 20-15c's test asserts that every rule-ID literal and template prefix collected from `src/` satisfies `isReservedRuleId`. Its `board_checkpoint` stops if a core ID falls outside the signed lists.
- **m1** (20-11a, 20-12b): `depends_on` lacked 20-09b. **Resolved:** added to both.
- **m2** (outline): the merge table had no order for files that parallel plans both change. **Resolved:** rows added for `docs/journal.md`, `docs/approvals.md`, `docs/evidence.md`, `test/evidence-sink.test.ts`, and `test/dead-letter.test.ts` with `test/evidence-records.test.ts` (rebased on 20-08's merge). `listener.ts` is now 20-07b → 20-11b.
- **m3** (20-13a): a prefix Vitest alias turns `@llvs/mcpack/conformance` into `src/index.ts/conformance`. **Resolved:** exact aliases for both entries, the same in `tsconfig.test.json` `paths`.
- **m4** (20-14a): the file list lacked `src/identity/limits.ts`, and "30 references" would go stale. **Resolved:** `limits.ts` added, with 07a's and 07b's uses. The count is replaced by "`grep -rn budgetKey src` finds only the read fallback afterwards".
- **m5** (20-07b): wrong references (`callTool` is at :1140; `listTools()` takes no principal). **Resolved:** the entry points with a principal are `callTool` (:1140), `declareIntent` (:1136), `call_tool` (:1167) and `scanRefused` (:1315), and `listTools` is dropped.
- **m6** (20-15b): "nothing else changes" in v0 contradicts §8.4. **Resolved:** the signed text is followed. 20-15b makes §8.4's two edits to v0 (lines 83 and 547), then adds the banner.
- **m7** (20-09a): a too-high acknowledgement fails more than I3 and I5. **Resolved:** it is listed as failing I1–I5.
- **m8** (20-05a): the log-once set bounded at 64 isn't in the signed rule. **Resolved:** the CTO accepts it as a deviation. 20-05a records it in its summary, and 20-15b records it in v1 §2.1.
- **m9** (20-07a, 20-11a, 20-15a, 20-15b, 20-09b): some acceptance criteria weren't concrete. **Resolved:**
  - 20-07a names the boundary tests (`subject`/`clientId` 256/257, delegation 8/9 hops, hop strings, claim values 256/257, empty strings, `kind`).
  - 20-11a adds a hanging duty stop (settles by D) and a stalled compaction. The compaction is awaited to its end as §5.1 signs ("even past start + D"), which corrects the check's "settles by D".
  - 20-15a and 20-15b put the exact counting command in `<verify>`, with one row per item.
  - 20-09b runs in process from `src/`; `dist/` is used only through the node scripts.
- **m10** (20-15b): no step for 20-08's reading of §4.3 (b). **Resolved:** 20-15b words the guard as "the hold's latest execution", with "no `tombstoneUntil`" for (a) only. Its `board_checkpoint` names this as a wording correction the board sees at close-out. The other 20-15b notes in `.planning/STATE.md` are folded in: §7's held-call sentence, `hold.uncertain` at most once per execution in `docs/approvals.md`, `validate.ts:665`, and Appendix B's reserved-prefix check.
- **n1** (20-05b): §3.5 places the node run in `test/conformance.test.ts`. **Resolved:** the split is recorded in 20-05b and 20-09b. The scripts run from the engine and sink test files.
- **n2** (20-13b): `mkdocs.yml` "before 20-15a", which doesn't touch it. **Resolved:** "before 20-15c and 20-15b".
- **n3** (20-06): vector 8's description was imprecise. **Resolved:** §6.2's bytes are quoted, with the escaped key spelled out.
- **n4** (20-12a): the `--timeout-ms` range 1–600,000 isn't signed. **Resolved:** the CTO accepts it as a deviation. 20-12a records it in its summary, and 20-15b records it in v1.
- **n5** (20-09b): a conditional board stop on an already decided point. **Resolved:** the stop is dropped.
- **n6** (20-09a, 20-09b): two test cites were wrong. **Resolved:** `evidence-sink.test.ts:501` for S1. The `checkpoints.test.ts:829-839` cite for X1 is dropped.
