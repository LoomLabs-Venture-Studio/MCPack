# Phase 21A: Plan check (QA)

**Date:** 2026-12-16
**Scope:** `21A-02` to `21A-29` (39 plans) and `21A-PLAN-OUTLINE.md`, checked against the board-signed `21A-CONTRACTS-DRAFT.md` (sections 0 to 7; section 8 open items take their recommendation, N11 is option (a); section 10 unverified; section 11 deferred), on `plan/21-planning` at b8c4095 (plans at 263819c). QA read the code at `main` (a58cc87) to check the plans' cites. The check was read-only for `src/`, `test/`, `scripts/`, `docs/`, `examples/`, `packages/` and `package.json`.
**Result:** 3 blockers, 28 major, 30 minor, 5 nit (66 findings). No plan fails; 3 plans were rewritten in part (27a, 27b, 15's dependencies), 30 pass with fixes, and the outline passes with fixes. Every planning-level resolution is applied to the plan files and the outline in this commit. Three items change or need wording beyond the draft and are left for the CTO (see "For the CTO"). Wave 1 can start.
**Method:** frontmatter, dependency closure, cycle and same-wave shared-file scripts over all 39 plans; a grep of every A-n, rule ID and B-21A row for its owning plan; four read-only reviewers by draft section (section 1 and the check plans; section 2 and the fence; sections 3 and 5; sections 0.4, 4, 6, 8, 11 and the docs plans), whose claims QA re-verified against the code before accepting them.

## What was checked, and the result

1. **Coverage.** Every section 0 to 7 behaviour, A-n, open item, section 5.5 rule ID and Appendix B row has an owner. Gaps found and fixed: MODE tests had no owner (M1), B-21A-4 was built by 11 but cited nowhere (m7), the watch D9 cells (M11), N11 (a) (M14), the H4 boundaries and the vectors that include `meta` were asserted before `meta` exists (M15, M16), and 27c lacked a docs checklist (M23). The section 7 families are all assigned.
2. **Scope.** No plan builds A-30 provisional holds, A-31 partitions, N22 rate debt, A-26's snapshot marker or any 21B, Phase 22 or 2.1 item; 08b and 18 say so. No signed format changes.
3. **Dependencies and order.** No cycles, no missing dependency. Wrong or missing edges: 15 (M2), 20 (M10), 23 (m20), 27b (B3), 09b and 27a in the outline. The outline's merge-order table was incomplete (M28); regenerated from the plans' `files_modified`, ordered by dependency.
4. **Buildable units.** Three plans would leave the phase branch red (B1, and the stub text in 13b and 14). Plans over about eight source files (08b, 09a, 10, 13a, 16a, 19, 20, 21b) are kept, each with a named split point at a task boundary where every task ends green (m1).
5. **Acceptance criteria.** Vague or unsatisfiable ones were rewritten (the `grep unrecorded` criterion, "quick latency passes", 21b's Task 0 verify).
6. **Board checkpoints.** Only `sameUserCheckReady`, the board's real-machine runs, a judged-latency miss, a signed-contract change and the merge stop; plan 29's list was rewritten to the CTO's answers.
7. **Rules.** All 39 plans restate the seven rules (grep).

## Verdicts

| Plan | Verdict | Findings |
|---|---|---|
| 02 | PASS WITH FIXES | M21, m31 |
| 03 | PASS WITH FIXES | B1, M27 |
| 04 | PASS WITH FIXES | m11 |
| 05 | PASS WITH FIXES | B1, m24, m27 |
| 06 | PASS WITH FIXES | B1, m26, m28 |
| 07a | PASS WITH FIXES | B1, M15, M17, m26 |
| 07b | PASS WITH FIXES | B1, M15, M16, m26 |
| 08a | PASS WITH FIXES | B1, M13, m12 |
| 08b | PASS WITH FIXES | M12, m1, m13 |
| 09a | PASS WITH FIXES | M1, M4, M8, m14 (files) |
| 09b | PASS WITH FIXES | M5, M6 |
| 10 | PASS WITH FIXES | m5, m6 |
| 11 | PASS WITH FIXES | M3, m2, m7 |
| 12a | PASS WITH FIXES | M3, M6, m2, m4, m5 |
| 12b | PASS WITH FIXES | M7 |
| 13a | PASS WITH FIXES | M3, m1, m3, m33 |
| 13b | PASS WITH FIXES | M2, M3 |
| 14 | PASS WITH FIXES | M2, M3, m2, m8 |
| 15 | PASS WITH FIXES | M2, M4, m2 |
| 16a | PASS WITH FIXES | M26, m1, n2 |
| 16b | PASS WITH FIXES | M25 |
| 17a | PASS WITH FIXES | B1, M1, M11, M14 |
| 17b | PASS WITH FIXES | m15 |
| 18 | PASS WITH FIXES | m29 |
| 19 | PASS WITH FIXES | B1, M11, m16 |
| 20 | PASS WITH FIXES | M10, m1, m14 |
| 21a | PASS WITH FIXES | B1, M19, M20, CTO-2 |
| 21b | PASS WITH FIXES | M18, M20, m1, m21, n1 |
| 22 | PASS WITH FIXES | B1, M19, m22 |
| 23 | PASS WITH FIXES | B1, M15, M16, m19, m20 |
| 24a | PASS | none |
| 24b | PASS WITH FIXES | m17, m24 |
| 25 | PASS WITH FIXES | M9, m24 |
| 26 | PASS WITH FIXES | m23 |
| 27a | REWRITTEN | B2, CTO-1 |
| 27b | REWRITTEN | B3, M24 |
| 27c | PASS WITH FIXES | M23 |
| 28 | PASS WITH FIXES | m9 |
| 29 | PASS WITH FIXES | M22 |
| Outline | PASS WITH FIXES | M1, M22, M28, m32 and the CTO's nine answers |

## Findings and resolutions

### Blockers

- **B1** (blocker; 03, 05, 06, 07a, 07b, 08a, 17a, 19, 21a, 22, 23): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`, and 27b was the only plan that touched the page, so the phase branch would be red from plan 03 on and no plan could end green. **Resolved:** each of the 11 plans adds `docs/contracts.md` to its files, updates the matching blocks in the same commit and runs `npx vitest run test/contracts.test.ts`. 27b writes only the prose and the doc-versus-code test.
- **B2** (blocker; 27a): the plan edits "Appendix C" of ADR-003 and the signed draft; no such section exists there (Phase 20's Appendix C is `ADR-004-v1-APPENDIX-C.md`), and editing the signed draft is out of bounds. **Resolved:** 27a rewritten: A-7's three items go into ADR-001 (the line-100 in-place edit "tests only" is the one exception to additions-only) and section C.4 into Appendix C; the "Closed in build" table goes into `21A-PHASE-GATE.md`.
- **B3** (blocker; 27b): the plan puts B-21A-1 to 37 into `docs/contracts.md`, but Appendix B lives in `ADR-004-v1-HISTORY.md` (after B-20-21). **Resolved:** 27b rewritten: B-21A rows appended to HISTORY Appendix B; `docs/contracts.md` gets only the contract-level changes (v1 section 4.5, the `argHash` table, the 7,302-byte figure, `copy.mode`, `destination`, `toolError`, `cut`, `scores`, `wouldBe`, fingerprint 2, the fence, rule IDs; the `[PROVISIONAL]` marks stay for 21B); `test/contracts-doc.test.ts` holds a B-21A-1 to 37 table with anchors. Dependencies added: 13b, 14, 20.

### Major

- **M1** (09a, 17a, outline): MODE tests (two copies of one generation, one with `config.enforce` refused; a new generation of the other mode superseding both ways; the across-a-compaction case with a real watch copy) had no owner. **Resolved:** 09a Task 3 (`test/multi-copy/generations.multi.ts`, `copy-runner.ts`); 17a acceptance for the compaction case; the outline's MODE row and 09a line say so.
- **M2** (13b, 14, 15): 15 depended only on 11, 12a and 14 but deletes `unbuiltChecksPass` and asserts no stub; the `launcher` and `upstream` stubs could still exist. 13b's "every check but sudo is real" and 14's "sudo is the last real check" were order-dependent and wrong. **Resolved:** 15 depends on 13a and 13b too; the two sentences reworded; the guard test names all 11 check IDs.
- **M3** (11, 12a, 13a, 13b, 14): no plan said who adds the healthy seam answers, so each check plan would turn the suite red. **Resolved:** each check plan adds its own healthy answers to `test/support/enforce.ts`; 15 only deletes the shortcut and adds the degrade helper. 11 also migrates tests that set `developerApprover` with `enforcing()`.
- **M4** (09a, 15): the migration list covered `*.test.ts` only. Harness and support files also set `mode: 'enforce'` (`test/support/{journal-gate,journal-builder,copy-runner,counting-upstream,conformance-references}.ts`, `test/multi-copy/{compaction-kept,duties-review,sweep-review}.multi.ts`, `test/harness/{journal-soak,ph2-timing}.ts`), and the verify skipped CI jobs that run them. **Resolved:** files and verify extended (`ph2-timing`, quick gated latency, quick soak, rc18, rc19, `test:multi`, `example:e2e`); acceptance greps for any remaining configuration use; repeated in 15.
- **M5** (09b): "when the check runs" was undefined and `assemble`'s `gated` is computed after a proxy upstream starts. **Resolved:** a pure function of the snapshot (`config.enforce`, rulebook, manifest, risk engine), evaluated before any backend starts; test with the counting upstream.
- **M6** (09b, 12a): the key-provider path `WeakMap` was in 12a, but 09b's snapshot needs it. **Resolved:** moved to 09b (adds `src/keys/file-provider.ts`); 12a reads it.
- **M7** (12b): the approver `socketPath` is an argument of `createApproverListener` after startup, so the startup check can't judge it. **Resolved:** `createApproverListener` runs the owner and mode walk in enforce mode. The refusal text isn't in the draft: see "For the CTO" (c).
- **M8** (09a, 11): 09a required the `declaration` members to be exactly `true`, so a false statement would be a config error and never reach the report. **Resolved:** 09a validates shape only; 11's `declaration` check fails on a non-`true`, with a test.
- **M9** (25): OpenDoas was listed as a spike, but rows 14 to 19 and 24 are native `doas` comparisons. **Resolved:** installing it is a required first step; if it can't be installed the plan stops (CTO answer 4).
- **M10** (20, outline): 20 reads watch plans, watch quotas and would-be holds but didn't depend on 17b and 19. **Resolved:** depends_on and outline updated.
- **M11** (17a, 19): the watch D9 cells (each cause, `gate.closing`, a superseded watch copy's check-backs and `search_tools`, zero deliveries, `declare_intent` under D9) had no tests. **Resolved:** added to 17a and 19; the unreachable cells (call hold and run on approval in watch) are asserted to answer `watch_mode`.
- **M12** (08b): the decision and action column for `durable_timeout` and `journal_failed` was unspecified, `commitDecision` throws on those, and a code comment (`guardApprovals`) is wrong. **Resolved:** every cause maps to `journal_unavailable` (HTTP 503); one test per cause and operation; the comment corrected; the caller half of the plan refusal asserted.
- **M13** (08a): the criterion `grep unrecorded src` finds nothing is unsatisfiable (`SwitchReport.unrecorded` and `unrecordedSwitchWarning` are key-switch code). **Resolved:** a targeted grep; `test:multi` added; a test that `completed` is never refused by D9.
- **M14** (17a): the must_have promised more than 17a builds (rolling caps and plan prediction come in 17b and 19); missing tests for `plan.*` stage-6 rules, always-on rule IDs, read-only check-back, N11 (a), section 2.2, the forwarded copy's `argHash`, and row 9's properties. **Resolved:** wording and tests added.
- **M15** (07a, 07b, 23): vectors E (11,206), D (4,963) and H1 (6,246) include `meta`, which doesn't exist until 23. **Resolved:** 07a and 07b record the measured figures only; 23 re-asserts all three.
- **M16** (07b, 23): H4's boundaries (6,743 / 16 names, 6,726 / 17, 6,725 / 100) need `meta` names. **Resolved:** 07b tests the exact 16,383, 16,384 and 16,385 byte `held` record with a padded fixture; 23 asserts H4's three boundaries and the one-byte-more refusals.
- **M17** (07a): `denied` was fitted only by the reactive `commitDenied` re-commit, which drops `args` before `meta` and `scores` and breaks the section 5.3 step order. **Resolved:** fitted before the first commit; the re-commit is the fallback and merges `cut`; tests for the denied re-commit and the unused-burst alert.
- **M18** (21b): the old RA-11 and IE-8 tests assert the opposite of the new rule and no plan rewrote them; `test/passthrough.test.ts` missing. **Resolved:** 21b rewrites them (`proxy.test.ts`, `wrap-backend.test.ts`, `gate.test.ts`, `passthrough.test.ts`); `docs/proxy.md:63` is 27c's.
- **M19** (21a, 21b, 22): rule 5 (`progressToken`) depends on whether the relay took a slot, which 22 owns. **Resolved:** `classify` takes `progressSlot`; 21b passes `false`; 22 wires the real value and asserts the `dropped` count.
- **M20** (21a, 21b): 21b's Task 0 verify greps a summary that doesn't exist yet and the fact list lacked wire `_meta` validation, per-hop SDK keys and the quiet failed notify. **Resolved:** Task 0 creates the summary with its "SDK facts" table; facts added; 21a states that rule 4's list is section 3.2's and 21b's check reopens 21a if it differs.
- **M21** (02): exit codes unnamed (CTO answer 6); other `inspectJournal` callers (`clock-reset`, `restore`, `checkBeforeJournal`, the switch) would silently append format-2 batches to a newer file; `copy-runner.ts` and `journal-process.ts` hard-code `dist/`. **Resolved:** `verify` exits 3 (`MCPACK_EXIT.invalid`), `accept-truncation` exits 1; every caller refuses with the same text; a `dist` option; a test that a missing prior-build object fails in CI.
- **M22** (29, outline): checkpoints and the latency step didn't match the CTO's answers. **Resolved:** judged gated and durable runs unconditional, a miss stops for the board, Phase 20's failed durable cell reported against Phase 20's and 19's figures; review findings are fixed or logged by the CTO (D-21-21), a stop only if a signed contract would change; scope is the whole diff against `main`; verify list expanded to every CI job's command; flip commit changes `package.json`, `test/release-guard.test.ts` and `scripts/release-guard.mjs`'s texts only; D-21-23's start check removed from "before wave 1".
- **M23** (27c): no checklist for what the docs must say. **Resolved:** added (stop older copies and format 2; "Switching keys"; rehearsals and watch-to-enforce; N14; N20 and `UNAVAILABLE`; N18; different-trust upstreams; evidence files not to be rotated; section 10 items marked unverified; `docs/evidence.md:296,300` text; the late-hold note); the cite "section 6 startup lines" fixed to 1.6; invented downgrade steps removed.
- **M24** (27b): no doc-versus-code check for B-21A rows. **Resolved:** the table test (with B3).
- **M25** (16b): verify lacked `test:multi`; no `approved` v1 hold case; legacy-scan cost unrecorded. **Resolved.**
- **M26** (16a): verify lacked `test:multi`; `plan.approvers_incompatible` and `rules.other_hold` not in the vocabulary tests; AP tests for executing, uncertain and v1 runs; H2 and H5 split between holders. **Resolved.**
- **M27** (03): `files_modified` omitted the test doubles that implement a sink or store and `evidence-review.multi.ts`; no test for the free-space reserve in the fingerprint; the "which re-runs them" sentence was wrong. **Resolved.**
- **M28** (outline): the merge-order table missed many files and rows. **Resolved:** regenerated (86 files) from the plans' `files_modified`, in dependency order, with the rule that later plans rebase. No order contradicts a dependency.

### Minor

- **m1** (08b, 13a, 16a, 19, 20, 21b, 25, 10): plans over about eight source files. **Resolved:** kept; named split points at task boundaries (each task ends green) in 08b, 16a, 20; the others noted in the verdicts (13a, 19, 21b, 25, 10 are sized L or have unrelated parts only at task level).
- **m2** (11, 12a, 14, 15): the checks assumed the process's own user; `--gate-user` needs a subject input. **Resolved:** a subject parameter from the start; 15 only supplies it.
- **m3** (13a): missing tests: section 1.3's configuration passes, a failed check opens no key or secret file, `secretFiles` bounds (16 and 17 names, 4,096 and 4,097 bytes, `\r\n`, a name also in `env`), `launcher.env` names. **Resolved.**
- **m4** (12a): trusted-set items not listed (execPath, wrapper, serviceFile, PATH dirs, proxy command, code-tree links). **Resolved;** the secret-file directory clause moved to 13a.
- **m5** (10, 12a): `owner pass (12 paths)` needs `paths` in the result. **Resolved.**
- **m6** (10): boundary tests for the writer record shape check and the exact `unreadable` text. **Resolved.**
- **m7** (11): B-21A-4 had no test or cite. **Resolved.**
- **m8** (14): `SUDO_VECTORS` had no file. **Resolved:** `test/support/sudo-vectors.ts`, shared with 25 and compared with the contracts page.
- **m9** (28): `wsl.exe -u` pre-step, capture of `metrics().copy` and the launcher environment, the self-scan run by a vitest test, a placeholder cite "D-21-xx". **Resolved.**
- **m11** (04): test gaps: both catch-ups, `dead_letter` fencing, an evidence-only record not fenced, `test/catch-up.test.ts`. **Resolved.**
- **m12** (08a): `completed` never refused by D9. **Resolved** with M13.
- **m13** (08b): gates lacked `test:multi` and `example:e2e`. **Resolved.**
- **m14** (20): criteria for drain and compaction in watch, the operator line text, `decisions.held` 0, clock records. **Resolved.**
- **m15** (17b): `remaining` from limits alone; a store spy on usage, rolling, plans and operations reads. **Resolved.**
- **m16** (19): row 5 and 6 rules, the `v: 2` watch record fields, naming 08b as an input. **Resolved.**
- **m17** (24b): build before vitest (the tests run `dist/`), the example agent file in files, drop "WT-ordered's twin". **Resolved.**
- **m19** (23): `test:multi`; two-copy `evidenceTags`. **Resolved.**
- **m20** (23): `meta` in the `'record'` prediction; dependency on 17b. **Resolved.**
- **m21** (21b): MT-1 over the wire (31 and 33 keys); no-rulebook enforce forwards only valid trace keys. **Resolved.**
- **m22** (22): numbers with fake timers, per-notification bounds, `call_tool` and both eras (`test/eras.test.ts`), check-back and refusal relay nothing. **Resolved.**
- **m23** (26): wrong file (`test/harness-session.test.ts` tests the Stripe harness), an environment variable for the fault (the draft adds none), no mode-by-check matrix, `hold_me` approval route. **Resolved:** `test/rc21a-harness.test.ts`, `--fault <name>`, the matrix, `handle.approvals.decide`.
- **m24** (05, 24b, 25): the four-way `argHash` line had three owners. **Resolved:** owner 05; 24b asserts it on a synthetic ledger; 25's enforce flow runs it for real.
- **m26** (06, 07a, 07b, 21b, 23): "quick latency passes" undefined. **Resolved:** each plan records p50 and p99 against D-18-47's limits; durable quick for 07a, 07b and 23.
- **m27** (05): handler-throw `toolError` tests and `test/analytics-view.test.ts`. **Resolved.**
- **m28** (06): `fingerprint.ts` missing from files; a stage 8 refusal carries no scores. **Resolved.**
- **m29** (18): wording: rate debt alone is not carried; stop only if the frame limit differs from 17,408 bytes, report the entry maxima. **Resolved.**
- **m30** (27a): Task 2 edited the signed draft. **Resolved** with B2.
- **m31** (02): acceptance wording; a CI-missing-object test; 16b's use of the prior-build helper. **Resolved.**
- **m32** (outline): wrong cites: 02 is B-21A-5, not B-21A-1; 03's fingerprint fields (it named "hook versions, meta rules"). **Resolved.**
- **m33** (13a): a Node option missing on the 22.13 floor stopped the plan. **Resolved:** drop it from the allow-list for that floor and report; stop only if it loads code.

### Nit

- **n1** (21b): file list over-broad. **Resolved.**
- **n2** (07b, 16a): the 17-hit cap case overlaps. **Resolved:** 07b single holder, 16a across holders.
- **n3** (27b): one B-21A cite pointed at a section that doesn't hold it. **Resolved** in the rewrite.
- **n4**, **n5** (09a, outline): "163 uses of `mode: 'enforce'` in tests" is 163 across `test/`, `examples/` and `src/` (152 in 50 test files). **Resolved:** wording.

## For the CTO

These are not resolved here because each changes or extends the signed draft.

- **(a) S1 against ADR-001 section 4.8.** S1 (no store changes the mode) contradicts ADR-001's watch fallback text (about lines 369 and 376 and T-J4 (i) at about line 428), which A-7 doesn't list. 27a currently doesn't touch them. Add to 27a's task, or leave the text and note it in the phase gate?
- **(b) Section 3.2 rule 10 against rule 7 in watch.** With an invalid `traceparent` and a valid `tracestate`, rule 7 forwards as sent while rule 10 says dropped without a forwarded `traceparent`. 21a's classifier follows rule 7's column until you decide; the one test is skipped with a note.
- **(c) Approver socket refusal text (12b).** The draft gives no text for a given `socketPath` whose directory fails the enforce check. 12b uses `MCPack: the approver socket's directory <path> fails the enforce check: <detail>.` Approve or replace.
- **(d) Flaky gates.** STATE.md notes the durable latency CI step is flaky on runners; the plans' "quick latency passes" gates may flake. Suggest a rerun-once rule (not added to any plan).

## Wave 1 start

Wave 1 can start: plans 02, 03, 04, 05, 06, 07a and 07b carry the contracts-page rule and their fixes. None of (a) to (d) blocks wave 1 (they touch 27a, 21a, 12b and the CI rule).

## CTO decisions on "For the CTO" (2026-12-16)

- **(a)** 27a covers it: ADR-001 §4.8's watch-fallback text (about lines 369 and 376) and T-J4 (i) (about line 428) are brought into line with S1, which the board already signed. Not a spec change.
- **(b)** No conflict. In watch, rule 6 forwards an invalid `traceparent` as sent (`wouldDrop`), so rule 10's condition (a forwarded `traceparent`) holds and `tracestate` is forwarded as sent too, with `wouldDrop` on both: enforce would drop `traceparent` by rule 6 and `tracestate` by rule 10. Rule 11 can still drop `traceparent` for size, and rule 10 then drops `tracestate`. 21a un-skips the test with this expectation.
- **(c)** Approved as written: `MCPack: the approver socket's directory <path> fails the enforce check: <detail>.`
- **(d)** A local quick latency gate that misses may be rerun once; the plan's SUMMARY records both results. A second miss stops for the CTO. Judged runs follow the board method only, with no extra reruns.
