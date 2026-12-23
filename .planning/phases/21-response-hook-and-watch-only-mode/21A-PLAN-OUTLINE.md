# Phase 21A: Plan outline (draft)

**Date:** 2026-12-16
**Status:** Draft for the CTO. Built from `21A-CONTRACTS-DRAFT.md`, signed by the board on 2026-12-16 (all section 8 items take their recommendation; N11 is option (a)). Where a plan and the draft differ, the draft wins.
**Reads with:** `21-CONTEXT.md` (D-21-nn), `ROADMAP.md` (SC1 to SC3), `REQUIREMENTS.md`, `STATE.md` (21A rows).
**Sizes:** S about 1 engineer-day, M 2 to 3, L 4 to 6. A pause sign marks a plan that stops for a person (the CTO or the board).
**Branches:** phase branch `feat/21a-enforce-watch-meta` from `plan/21-planning`; one branch and worktree per plan (`plan/21a-NN-<slug>`), merged into the phase branch without asking. The phase PR's merge into `main` stops for the board.
**Scope:** 21A only. Everything the draft's section 11 and STATE.md defer to 21B, Phase 22 or 2.1 is out of scope. Plan 21A-01 is the contracts draft itself (done).

**Before wave 1:** nothing is open. D-21-23's start-of-phase check is done (`.planning/MCP-TASKS-FOR-HOLDS.md`, last entry: the client trigger fired and the 21A contracts don't change). Plan 21A-21b checks the SDK facts at the pinned version and 21A-29 checks the MRTR and tasks drafts once more at close-out.

---

## 1. Waves

| Wave | Plans | Parallel engineers | Gate to the next wave |
|---|---|---|---|
| **1** | 02 journal format 2 (M), then 04 generation fence (M); 03 fingerprint 2 and `destination` (M), then 05 `argHash`, `toolError`, `executionId` bound (M); 06 stage 7 outputs (M), then 07a exact fitting and `cut` (L), then 07b hold limits at admission (M) | 3 lanes: (02, 04), (03, 05), (06, 07a, 07b); 06 starts after 03 and 07a after 05 and 06, so the third lane begins when 03 lands | All seven merged; full gate; `test:multi` |
| **2** | 08a D-9 at a call's commit (M), then 08b D-9 and the fence at other committers (M), then 09a `config.enforce`, seam, test migration (L), then 09b (after 09a) deep snapshot and startup order (M), then 10 report, metric and writer record (M); 14 sudo reader (L, after 09a); 11 account checks (M), 12a owner and mode (M), 12b checked reads and file sink (M), 13a launcher and `secretFiles` (L), 13b upstream (M) each after 10 and their listed deps; 15 `mcpack enforce check` (S, last) | 3 | All merged; the stub registry is deleted (15); full gate, `test:multi`, latency quick, example |
| **3** | 16a two sources holding (L), then 16b legacy pass (M), then 18 admission after a key switch (M); 17a watch pipeline (L), then 17b watch quotas and predictions (M); 19 plans in watch (M, after 16a, 17b, 18); 20 watch duties, approvals, metrics (M, after 17a, 17b, 19) | 3 | All merged; full gate; `test:multi` |
| **4** | 21a `_meta` classifier and allow-list (M, can start with wave 2); 21b where `_meta` enters (M); 22 progress relay and build `ctx.meta` (M); 23 evidence `meta` (M); 24a result `_meta` filter (S); 24b byte-identity tests and the example in watch (M); 25 `separate-user` CI job (L, iterates in CI); 26 live-test runbook and servers (S) | 3 | All merged; the CI job `separate-user` green; full gate |
| **5** | 27a ADR amendments (S, docs-only, after 09a); 27b `docs/contracts.md` (M); 27c operator docs (M); 28 board's WSL and macOS runs (S plus the board's time, pause); 29 close-out (M, pause) | 2 | Board checkpoint and merge approval |

The waves overlap in practice (21a and 27a have no code dependency on their wave's peers; see each plan's `depends_on`). The table follows the dependency order, not the calendar.

## 2. Plans

### Wave 1

**21A-02 Journal format 2 and the newer-format refusal** (M). A-26's first half, B-21A-5. The numbering every later 21A record depends on: a format-2 file is refused by Phase 20 code before it reads anything (not "recovers" or truncates). Builds `test/support/prior-build.ts` (a Phase 20 build from `a58cc87` via `git archive`) and adds `fetch-depth: 0` to the `journal-multi` job. *Files:* `src/journal/format.ts`, `file-store.ts`, `tool.ts`, `.github/workflows/ci.yml`.

**21A-03 Fingerprint 2 and `destination`** (M). A-27, A-32; the config fingerprint's new fields (secret files' keyed digests, forwarded environment values, the evidence sink's and store's `destination`, the effective D9 limits) and the `destination` identity of sinks and stores. *Files:* `src/manifest/fingerprint.ts`, `src/proxy.ts`, `src/evidence/`, `src/contracts.ts`.

**21A-04 Generation fence** (M, after 02). Supersession through `mcpack/writers`, `isFencedBatch`, queued ordinary batches refused under the lock. *Files:* `src/journal/file-store.ts`, `chain.ts`, `src/evidence/buffer.ts`.

**21A-05 `argHash`, `toolError`, `executionId` bound** (M). Q12 (A): one content hash on a call's records; `toolError` by origin; the dead-letter field; the `executionId` bound. *Files:* `src/contracts.ts`, `src/pipeline/reserve.ts`, `src/gate.ts`, `examples/e2e/run.ts`.

**21A-06 Stage 7's outputs** (M, after 03). Scores in records, the full hit lists, the frozen engine identity. The hold limits and the per-holder digest need these. *Files:* `src/pipeline/stages.ts`, `src/state/records.ts`, `src/holds/admit.ts`.

**21A-07a Exact fitting and `cut`** (L, after 05, 06). A-23 and N4: records are fitted exactly to the 16,384-byte limit by the draft's seven steps, with the never-cut fields, the `cut` marker and no silent trimming. *Files:* `src/state/records.ts`, `src/pipeline/reserve.ts`, `src/plans/plan-store.ts`.

**21A-07b Hold limits at admission** (M, after 06, 07a). A-29: at most 16 rules, a 2,048-byte principal, `hold.too_many_rules`, `hold.request_too_large`, the `worstHold` guard; vectors H1 to H5 asserted without `meta` (re-asserted with it in 23). *Files:* `src/holds/admit.ts`.

### Wave 2

**21A-08a D-9 at a call's commit** (M, after 04, 05, 07a). S2: D-9 refuses in watch as in enforce; the watch branch of the buffer is removed; causes (`closing`, `superseded`, `buffer_full`, `disk_low`, `disk_failed`) are named at the commit.

**21A-08b D-9 and the fence at other committers** (M, after 07b, 08a). Holds, plans, approvals and duties: `UNAVAILABLE` for an unresolved commit; `declare_intent` asks the store first.

**21A-09a `config.enforce`, mode and the seam** (L, after 03, 08b; Task 3 owns the MODE multi-process tests). S1, A-25: `config.mode` is removed; `config.enforce` given means enforce; the enforce check's seam (`test/support/enforce.ts`) is the only way tests reach enforce; about 163 `mode: 'enforce'` test occurrences and the e2e example migrate. A stub registry that fails closed (an internal `unbuiltChecksPass` member) stands in until 15.

**21A-09b Deep snapshot and startup order** (M, after 09a). Section 1.5 and C21A-R2-12: the whole enforce config is deep-copied and frozen at startup; the order is fixed (snapshot, check, journal, writer record, serve).

**21A-10 The report** (M, after 02, 09b). The three startup lines, `metrics().copy.mode` and `copy.enforcement`, the writer record's `enforcement`, and `mcpack journal verify`'s writer lines. Creates the check runner and `src/enforce/io.ts`.

**21A-11 Account checks** (M, after 10). `root`, `privileges`, `ancestor_user`, `wsl`, `developer_approver`, `declaration`.

**21A-12a Sets, `owner` and `mode`** (M, after 10). The private-path set and the owner and mode rules.

**21A-12b Checked reads** (M, after 12a). Descriptor-checked reads (manifest, a shared `readCheckedFile`), the file sink's A-33 refusals, the approver socket's temporary-directory refusal.

**21A-13a Launcher, allow-list, `secretFiles`** (L, after 03, 09b, 10, 12b). The `launcher` check, Node's option allow-list and the launch-sensitive names, `secretFiles`, the reference launcher fixture.

**21A-13b `upstream`** (M, after 12a, 13a). The `upstream` check and the proxy upstream's launch chain.

**21A-14 The sudoers and doas reader** (L, after 09a). The reader, 29 vectors exported as `SUDO_VECTORS` (the CI job in 25 compares them with the real tools).

**21A-15 `mcpack enforce check`** (S, after 11, 12a, 13a, 13b, 14). The CLI; removes the stub registry and adds a guard test naming all 11 check IDs.

### Wave 3

**21A-16a Two sources holding** (L, after 07b, 08b). A-21, N6: `v: 2` hold and plan records, `holdRulesDigest`, FU-13 per holder, `hold.approvers_incompatible`, `plan.approvers_incompatible`, alternates only under the rule's own role, and the startup proof of the stored hold (HS).

**21A-16b The legacy pass** (M, after 02, 10, 16a). A-26's second half: `v: 1` holds and plans are ended at the first 21A start (`hold.legacy`, `plan.legacy`), also inside a content-key switch's closing batches.

**21A-17a The watch pipeline** (L, after 09a, 07a, 08a, 15). Section 2.1, 2.2, 2.4: `wouldBe`, `cumulativeSkipped`, stage verdicts, arguments as sent, the unreserved path, no handler timeout. From here the pipeline follows the mode.

**21A-17b Watch quotas and predictions** (M, after 16a, 17a). Section 2.5 and the `'record'` prediction; vectors W and W-raw.

**21A-18 Admission after a key switch** (M, after 16b). A-28 as the board narrowed it: carried counters, pruning, one merged balance, uncarried drops in compaction, a switch refused when its carried list doesn't fit.

**21A-19 Plans in watch** (M, after 16a, 17b, 18). Section 2.3: would-be dispositions, `admission/watch/` keys, `plan.watch_only`, engine rule IDs kept.

**21A-20 Watch duties, approvals and metrics** (M, after 10, 17a, 17b, 19). Section 2.6, 2.8: the listener never listens, `'watch_mode'` (HTTP 409), `wouldDeny` and `wouldHold`, analytics, the clock alarm.

### Wave 4

**21A-21a The `_meta` classifier and allow-list** (M). Pure module for rules 1 to 11 and `ToolRule.meta`; sealed in the rulebook.

**21A-21b Where `_meta` enters** (M, after 21a, 17a). Includes the SDK facts re-check at the pinned version; reverses RA-11 for the listed keys only.

**21A-22 Progress relay and build `ctx.meta`** (M, after 21b, 08b). Per-call, per-principal and per-connection bounds; slot released on every pre-dispatch exit.

**21A-23 Evidence `meta`** (M, after 07b, 21b, 22). `MetaEvidence`, profiles, caps, fitting steps 1 to 3 live; vectors rebuilt with `meta`.

**21A-24a Result `_meta` filtering** (S, after 21b, 22). Applied in `toBackend` and again at delivery of a kept result.

**21A-24b Byte-identity tests and the example in watch** (M, after 17b, 19, 20, 21b, 24a). WT-bytes, WT-seeded, the mode line, the four-way `argHash` equality, the 11 fault self-tests.

**21A-25 The `separate-user` CI job** (L, after 15, 13b, 14, 24b). Real accounts, the grant, real `sudo` and `doas` comparison, T-J4, the third-account approval through a TLS proxy. Iterates in CI on a dedicated branch (pushes cancel running CI).

**21A-26 Live-test runbook and servers** (S, after 22, 23, 24a, 24b). `docs/live-test.md`, `test/harness/rc21a-*`.

### Wave 5

**21A-27a ADR-001 amendment and Appendix C section C.4** (S, after 09a). A-7's three items in ADR-001 and section C.4 in `ADR-004-v1-APPENDIX-C.md` (not ADR-003, not the signed draft); the 'Closed in build' table goes into `21A-PHASE-GATE.md`.

**21A-27b `docs/contracts.md` and the History appendix** (M). B-21A-1 to 37 in `ADR-004-v1-HISTORY.md` Appendix B; `docs/contracts.md` gets only the contract-level changes; a doc-versus-code test holds the B-21A table.

**21A-27c Operator docs** (M). `enforce-mode.md`, `watch-mode.md` and the pages 21A touched; README and `docs/docs.md` (`cmp`); CHANGELOG.

**21A-28 Board's WSL and macOS runs** (S plus the board, pause). N13: each leg ends with a copy serving in enforce mode.

**21A-29 Close-out** (M, pause). Full gate, MRTR and MCP-tasks re-check, independent reviews (D-21-21), the judged gated and durable latency runs (N9, unconditional), phase gate file, records; `sameUserCheckReady` only on the board's explicit OK, in its own commit.

## 3. How the plans differ from the suggested skeleton

1. **The seam moved into 09a.** With `config.mode` gone the seam is the only way a test reaches enforce, so it has to exist before the test migration. A stub registry that fails closed stands in until 15, which deletes the `unbuiltChecksPass` member and adds a guard test. Interim state on the phase branch only: from 09a the label says watch or enforce, but the pipeline enforces whatever the label until 17a.
2. **The startup proof of the stored hold (limit 4, vector HS) moved from wave 1 to 16a.** HS is measured on the `v: 2` layout that 16a introduces.
3. **Section 4 (two sources holding) moved to the start of wave 3** because it introduces the `v: 2` plan and hold records that watch plans need.
4. **The check is split across eight plans** (10, 11, 12a, 12b, 13a, 13b, 14, 15) so each plan has one kind of verdict and one test style.
5. **Size splits (a/b):** 07, 08, 09, 12, 13, 16, 17, 21, 24.
6. **Docs split into 27a, 27b, 27c.** 27a (ADRs) has no code dependency on 09a's names beyond the mode names; 27b waits for the code names; 27c waits for the built behaviour and the CI job, so every command in it was run.
7. **The prior-build harness** (a58cc87 through `git archive`) needs `fetch-depth: 0` in `journal-multi`; this touches `ci.yml` in 02.
8. **Each code plan updates** `docs/evidence-rules.md`, its vocabulary test and its CHANGELOG lines, as the draft requires; 27b and 27c finalize.

## 4. Merge order for shared files

Regenerated from the plans' `files_modified` in plan check M28 (the first draft of this table was incomplete). The global merge order is the dependency order, ties broken by wave and then plan number: **02, 03, 04, 05, 06, 07a, 07b, 08a, 08b, 09a, 09b, 10, 11, 12a, 12b, 13a, 13b, 14, 15, 16a, 16b, 17a, 17b, 18, 19, 20, 21a, 21b, 22, 23, 24a, 24b, 25, 26, 27a, 27b, 27c, 28, 29**. Where two plans edit one file the earlier merges first and the later rebases onto it; no order below contradicts a `depends_on`. Plans in the same wave with no dependency between them (for example 03, 05 and 06 on `src/contracts.ts`, or 11, 12a, 13a, 13b and 14 on the check registry) edit different declarations or different registry entries and are merged in this order, never in parallel into the phase branch. `src/contracts.ts` and `docs/contracts.md` change together in each plan (plan check B1). The generated table lists every file two or more plans edit.

| File | Merge order |
|---|---|
| `src/approvals/dead-letter.ts` | 05, 08b, 20 |
| `src/approvals/queue.ts` | 08b, 16a, 20 |
| `src/approvals/rule-ar.ts` | 16a, 20 |
| `src/approvals/run.ts` | 05, 08b, 09a, 16a, 19 |
| `src/approver/listener.ts` | 12b, 20 |
| `src/approver/routes.ts` | 05, 08b, 20 |
| `src/backend.ts` | 09b, 17a, 21b, 22, 24a |
| `src/build.ts` | 09b, 21b, 22 |
| `src/contracts.ts` | 03, 05, 06, 07a, 07b, 08a, 17a, 19, 21a, 22, 23 |
| `src/enforce/check.ts` | 09a, 10, 11, 12a, 13a, 13b, 14, 15 |
| `src/enforce/io.ts` | 09a, 11, 12a, 13a, 13b, 14, 15 |
| `src/enforce/paths.ts` | 12a, 12b, 13b |
| `src/engine/rule-engine.ts` | 06, 17a |
| `src/evidence/buffer.ts` | 04, 08a, 08b |
| `src/evidence/file-sink.ts` | 03, 12b |
| `src/evidence/profile.ts` | 07a, 23 |
| `src/gate.ts` | 08b, 17a, 19, 21b, 22, 23, 24a |
| `src/holds/admit.ts` | 06, 07b, 08b, 16a, 17b, 18, 21b, 23 |
| `src/holds/hold-store.ts` | 05, 16a, 16b |
| `src/index.ts` | 09a, 10, 20, 21a, 22 |
| `src/journal/compaction.ts` | 02, 04, 16a, 18 |
| `src/journal/file-store.ts` | 02, 04, 10, 23 |
| `src/journal/format.ts` | 02, 08a, 10 |
| `src/journal/switch.ts` | 02, 16b, 18 |
| `src/journal/tool.ts` | 02, 10 |
| `src/keys/file-provider.ts` | 09b, 12a, 12b, 13a |
| `src/manifest/fingerprint.ts` | 03, 06, 09a, 13a |
| `src/metrics.ts` | 08a, 10, 20 |
| `src/pipeline/refusals.ts` | 07b, 08b |
| `src/pipeline/reserve.ts` | 05, 07a, 08a, 16b, 17a, 17b, 19, 21b, 23, 24a |
| `src/pipeline/stages.ts` | 06, 07a, 07b, 08a, 09a, 16a, 16b, 17a, 17b, 19, 21b |
| `src/plans/admission.ts` | 18, 19 |
| `src/plans/declare.ts` | 08b, 19 |
| `src/plans/plan-store.ts` | 07a, 08b, 09a, 16a, 16b, 18, 19 |
| `src/proxy.ts` | 03, 09b, 13a, 21b |
| `src/serve.ts` | 03, 04, 06, 08a, 08b, 09a, 09b, 10, 12b, 16a, 16b, 20, 22 |
| `src/state/records.ts` | 05, 06, 07a, 17a, 17b, 19, 23 |
| `src/types.ts` | 09a, 10, 13a, 20, 21b, 22 |
| `src/wrap.ts` | 09b, 21b |
| `.github/workflows/ci.yml` | 02, 24b, 25 |
| `docs/contracts.md` | 03, 05, 06, 07a, 07b, 08a, 17a, 19, 21a, 22, 23, 27b |
| `docs/enforce-mode.md` | 27c, 28, 29 |
| `docs/evidence-rules.md` | 07b, 08a, 08b, 16a, 16b, 19, 27b |
| `examples/e2e/run.ts` | 05, 24b |
| `mkdocs.yml` | 26, 27c |
| `test/admission.test.ts` | 07a, 18, 19 |
| `test/analytics-view.test.ts` | 05, 20 |
| `test/approval.test.ts` | 08b, 16a, 20 |
| `test/approver-api.test.ts` | 05, 08b, 20 |
| `test/build.test.ts` | 09b, 22 |
| `test/catch-up.test.ts` | 02, 04 |
| `test/cli-mcpack.test.ts` | 02, 10 |
| `test/compaction.test.ts` | 03, 16a, 18 |
| `test/d9.test.ts` | 04, 08a, 08b |
| `test/dead-letter.test.ts` | 05, 08b, 20 |
| `test/declare-intent.test.ts` | 07a, 08b, 16a, 16b, 18, 19 |
| `test/e2e-ledger.test.ts` | 05, 24b |
| `test/enforce-config.test.ts` | 09a, 15 |
| `test/enforce-paths.test.ts` | 12a, 12b |
| `test/eras.test.ts` | 21b, 22 |
| `test/evidence-profile.test.ts` | 07a, 23 |
| `test/evidence-records.test.ts` | 05, 06, 07a, 07b, 17a, 17b, 23 |
| `test/evidence-sink.test.ts` | 03, 12b |
| `test/evidence-vocabulary.test.ts` | 07b, 08a, 08b, 16a, 16b, 19, 27b |
| `test/fingerprint.test.ts` | 03, 09a, 13a |
| `test/harness/journal-soak.ts` | 09a, 15 |
| `test/harness/ph2-timing.ts` | 09a, 15 |
| `test/holds.test.ts` | 06, 07b, 08b, 16a, 16b, 17b, 18, 23 |
| `test/journal-format.test.ts` | 02, 08a, 10, 23 |
| `test/metrics.test.ts` | 08a, 10, 20 |
| `test/multi-copy/compaction.multi.ts` | 18, 19 |
| `test/multi-copy/d9-faults.multi.ts` | 08a, 08b, 19 |
| `test/multi-copy/generations.multi.ts` | 03, 04, 09a, 10 |
| `test/no-evidence.test.ts` | 08a, 24a |
| `test/passthrough.test.ts` | 17a, 21b |
| `test/pipeline.test.ts` | 06, 17a |
| `test/proxy.test.ts` | 09b, 13a, 21b |
| `test/run-on-approval.test.ts` | 05, 07b, 16a, 24a |
| `test/serve.test.ts` | 09a, 09b |
| `test/support/conformance-references.ts` | 03, 09a |
| `test/support/copy-runner.ts` | 02, 09a |
| `test/support/counting-upstream.ts` | 09a, 24b |
| `test/support/enforce.ts` | 09a, 11, 12a, 13a, 13b, 14, 15 |
| `test/support/journal-builder.ts` | 02, 09a |
| `test/switch.test.ts` | 03, 05, 16b, 18 |
| `test/watch-verdicts.test.ts` | 17a, 17b |

## 5. Coverage

| Item | Plans |
|---|---|
| SC1 (watch run, byte identity) | 17a, 17b, 19, 20, 24b |
| SC2 (enforce check, separate user) | 09a to 15, 25, 28 |
| SC3 (`_meta`) | 21a, 21b, 22, 23, 24a, 24b, 26 |
| REQ-v2-watch-mode | 17a, 17b, 19, 20, 24b |
| R-34, FU-14, FU-15 | 11, 14, 15, 20, 25, 27c, 28 |
| Draft section 1 (check) | 09a to 15, 25 |
| Section 2 (watch) | 17a, 17b, 18, 19, 20 |
| Section 3 (`_meta`) | 21a to 24b |
| Section 4 (two holders, legacy) | 16a, 16b |
| Section 5 (fitting, hold limits) | 06, 07a, 07b, 16a, 23 |
| Section 6 (startup lines) | 10, 27c |
| Section 7 test families | EN 09 to 15; LA 11 to 15, 25; MODE 09a (Task 3, two copies and generations), 17a (the compaction case); T-J 25; WT 17a to 24b; D9 08a, 08b; MT 21a to 24a; AP 16a, 16b, 18; RC 02, 18, 26 |
| Appendix B (B-21A-1 to 37) | code plans per item; 27b |
| Appendix C | 27a |
| Release guard | 29 (flip only on the board's OK) |

## 6. Questions for the CTO (answered 2026-12-16)

Answers: 1 accepted; 2 accepted (phase branch only, never merged to `main` mid-phase); 3 accepted; 4 accepted (dedicated branch; stop if the native `sudo` or `doas` query forms are rejected; OpenDoas must install, plan check M9); 5 not conditional; 6 reuse an existing code; 7 accepted; 8 as written; 9 one plan, the engineer may commit by directory. D-21-23's start-of-phase check is done.

1. **The `unbuiltChecksPass` stub.** Between 09a and 15 an internal stub registry stands in for the unbuilt checks and fails closed. This leaves tests unable to reach enforce except through the seam, as intended. Accept? **Accepted.** (Plan check M2: 15 now depends on 13a and 13b as well, so no stub is left when it asserts there is none.)
2. **Interim label state.** From 09a to 17a the pipeline enforces regardless of the mode label (phase branch only). Acceptable, or should 17a move before 09a? It can't: 17a needs the mode.
3. **`fetch-depth: 0` in `journal-multi`** (plan 02, touches `ci.yml`) so the a58cc87 prior-build helper can run in CI. Accept the added checkout time?
4. **CI job 25 needs iteration.** Pushes cancel running CI, so the engineer works on a dedicated branch. The native query forms (`sudo -n -l -U ... -u mcpack-gate`, `doas -C <file> -u mcpack-gate`) are unverified (draft section 10); the job's first step checks them and the plan stops if either isn't accepted. macOS and a transient service are spikes, not gates.
5. **Judged latency at close (N9). Decided by the CTO: not conditional.** Plan 29 runs the judged gated run and the judged durable run at close; a miss stops for the board; the durable cell with a plan at N=32 that failed in Phase 20 is reported against Phase 20's and Phase 19's figures and a repeat failure is also a stop. Plan 29 still records the quick cells' margins.
6. **Exit code of `journal verify` on a newer format. Decided: reuse an existing code, no new one.** Plan 02 names them: `journal verify` exits 3 (`MCPACK_EXIT.invalid`, as for a damaged journal) and `accept-truncation` exits 1 (`refused`); every other `inspectJournal` caller refuses with the same text.
7. **H2 and H4 vectors** are asserted without `meta` in 07b and re-asserted with it in 23 (as `meta` doesn't exist until 21a to 23). Accept the two-step check?
8. **27a (docs-only) and 21a (pure module) could start in wave 2.** Listed later by dependency order; start them early if an engineer is free.
9. **The `mode: 'enforce'` occurrences** (163 across `test/`, `examples/` and `src/`, 152 of them in 50 test files, plus harness and support files that aren't `*.test.ts`) migrate in 09a (L). If the diff is too large for one review it can split by directory; say if you prefer that.

Nothing in the draft is unbuildable as written. Every choice above is within it or a sequencing decision.

## 7. Raised by the plan check (see `21A-PLAN-CHECK.md`, "For the CTO")

1. Section 1.6 or ADR-001 section 4.8: S1 makes the watch fallback text in ADR-001 (lines about 369, 376 and T-J4 (i) about 428) wrong; A-7 doesn't list them. Add to 27a or leave?
2. Section 3.2 rule 10 against rule 7 in watch (an invalid `traceparent` with a valid `tracestate`).
3. The refusal text for an approver socket directory that fails the enforce check (21A-12b) isn't in the draft.

## Quick latency gates (CTO, 2026-12-16)

A plan's local quick latency gate that misses may be rerun once, with both results in the plan's SUMMARY; a second miss stops for the CTO. Judged runs follow the board method only (`21A-PLAN-CHECK.md`, CTO decision (d)).
