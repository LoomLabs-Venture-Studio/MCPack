# Phase 20: Phase Gate Record

**Date:** 2026-12-12. **Branch:** `feat/20-conformance-e2e` (draft PR #9), head `7c4f97c` (pushed; 20-RV-13 merged). **Node:** 22.23.3. **Plan:** 20-16 Task 3. Written from the plans' and fixes' summaries, `20-CONTEXT.md`, the signed `20-CONTRACTS-DRAFT.md`, `.planning/STATE.md` and the review archive. The local gate, the judged and CI latency figures, the CI run and the MCP-tasks re-check below are for head `7c4f97c`. The board approved and the merge followed on 2026-12-12 (see "Merge" at the end).

**What Phase 20 delivers.** Anyone can plug in their own risk engine, evidence sink or checkpoint store and prove it behaves, with the suite `@llvs/mcpack/conformance`. The whole flow (a declared plan, a held call, an approval, one run, the check-back, the verified evidence) runs without credentials in `npm run example:e2e` and in CI. ADR-004 v1 is on the page `docs/contracts.md`, written from the contracts draft the board signed on 2026-12-11. Along the way the phase built the Q3 helpers, the identity limits, the ingress refusal texts, the evidence order, one canonicaliser, the duty and checkpoint fixes, `quotaKey`, and fixes from three rounds of independent review.

**Nothing here is released.** npm still serves 1.1.1, and the release guard still refuses (`sameUserCheckReady` is `false` until Phase 21).

## Local gate commands

Run on the final head, `7c4f97c`, on 2026-12-12, Node 22.23.3, as 20-16 Task 3's verify.

| Command | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Pass |
| `npm run test:coverage` | 116 files, 5,264 tests. Statements 99.41% (floor 99%), branches 97.81%, functions 98.61%, lines 99.76%. No `TimeoutOverflowWarning` under `--trace-warnings` |
| `npm run test:multi` | 19 files, 67 passed, 1 skipped (T-D1 needs CI's 32 MiB volume). `duties-review.multi.ts` I-4 (T2b) failed once under load earlier (12 of 12 alone; follow-ups, below); it passed in every full run since |
| `npx tsx test/harness/ph2-timing.ts` | PASS |
| `npm run example:e2e` | 30 of 30 checks |
| `npx tsx test/harness/rc18-self-check.ts`, `npx tsx test/harness/rc19-self-check.ts` | rc18: 90 passed, 0 failed. rc19: 83 passed, 0 failed |
| `npx tsx test/harness/journal-soak.ts --quick` | 100,000 calls in 17.3 s, 1 compaction. Largest journal 101.5 MiB (bound 132.0); memory growth 74.0 MiB (bound 256.0). T-S1 PASS |
| `npm --prefix packages/mcpack-oidc run typecheck`, `typecheck:test`, `test:coverage` | 421 tests, statements 100% |
| `npm audit --omit=dev --audit-level=high`; the zero-runtime-dependencies check | 0 vulnerabilities; zero runtime dependencies |
| `cmp README.md docs/docs.md`; `npm run check:invisible` | Identical; 703 files clean |
| `! node scripts/release-guard.mjs` | The guard still refuses |
| Privacy: the private-terms check over the files and commit messages since `main` | 0 hits in the file names, the contents of every file changed since `main`, and the commit messages |

## Success criterion 1

*The reference engine, the reference file sink and the reference checkpoint store pass the conformance suite (determinism, fail-closed, record ordering, idempotent acknowledgement, buffer draining, compare-and-append with read-back).*

**Met.** `test/conformance.test.ts`, "SC1: the references pass the suite", runs all three references and gets `ok: true` with an empty `notChecked`:
- **The reference engine:** the built-in rule engine, over the rulebook and corpus of the RE-5 test.
- **The reference evidence sink:** `fileEvidenceSink`, given a fault hook through its I/O seam. Without the hook, S3 is listed in `notChecked` and every other check passes.
- **The reference checkpoint store:** the file sink's local store, declared single-appender (board Q2), with its fault and `tearNextAppend` hooks. A second case runs the tests' remote store with every hook, so C6 and R4 run.

The suite is `@llvs/mcpack/conformance`: functions that return a report, no test runner, no runtime dependency. It judges with core's own code (`runEngine`, the drain, the buffer, the record chain, `checkpointProblem`).

| Property | Checks | Tests |
|---|---|---|
| Determinism | D1 to D3 required; D4 and D5 advisory; PD1 to PD3 over plans | `test/conformance-engine.test.ts` |
| Fail-closed | F1 to F3 required; F4 and F5 advisory; PF1 to PF3; sink S1 to S3; store X1 to X4 | `test/conformance-engine.test.ts`, `test/conformance-sink.test.ts`, `test/conformance-store.test.ts` |
| Record ordering | O1 to O3 | `test/conformance-sink.test.ts` |
| Idempotent acknowledgement | I1 to I5 | `test/conformance-sink.test.ts` |
| Buffer draining | B1 (core's drain and buffer over an in-memory journal stand-in); B2 (per 1 MiB batch) | `test/conformance-sink.test.ts` |
| Compare-and-append with read-back | C1 to C6, R1 to R4, V1 and V2 | `test/conformance-store.test.ts` |

- **Broken adapters fail the matching checks.** `test/support/broken-sinks.ts` and `broken-stores.ts` hold one broken adapter per check; each gets `ok: false` and names its check. The review rounds added a broken adapter for every hole a reviewer found (20-RV-3, 20-RV-6, 20-RV-8, 20-RV-11).
- **Without Vitest.** `test/conformance.test.ts` also runs two plain-node scripts against the built package: `test/fixtures/conformance/check-engine.mjs` (a good engine exits 0; `CHECK_ENGINE_BROKEN=1` exits 1 and names F1) and `check-sink.mjs` (draft §3.5's script as signed: exit 1, with S3 alone not checked and every other check passing).
- **Documents:** `docs/contracts.md` §14 (the suite, its options, every check, what it can't prove); `CHANGELOG.md` ("Upgrade notes (2.0.0 in progress)").
- **Plans:** 20-05a, 20-05b (the package and the engine checks), 20-09a (sinks), 20-09b (stores), 20-12b (the sink script); review fixes 20-RV-3, 20-RV-6, 20-RV-8, 20-RV-11.

## Success criterion 2

*The end-to-end example passes in CI: a plan is declared, an over-limit call is held, approved through the approver API, run by the gate exactly once (one effect at the counting upstream), returned to the agent's check-back, and the evidence chain verifies.*

**Met, locally and in CI.** CI run 48942553614 on `7c4f97c` passed all 14 jobs, including `e2e-example` on `ubuntu-24.04` and `macos-15` ("CI run", below).
- **`npm run example:e2e`** (`tsx examples/e2e/run.ts`; `tsx` 4.23.15 is an exact dev dependency, board Q10). Proxy mode in front of a separate counting upstream (`examples/e2e/counting-upstream.mjs`), stdio with a static principal (role `agent`), the developer approver (role `finance`) through `createApproverClient({ journal })`, a checked-in manifest, and an auditor that runs `verifyEvidenceChain` and `mcpack journal verify`. The run exits 0 only if all 30 checks pass (26 when first built; the review rounds added the rest) and takes about 1.6 s.
- **Exactly once.** The ledger counts every delivery with its exact arguments and `_meta`; the held refund is delivered once.
- **The public API only.** The example imports `@llvs/mcpack`, the MCP SDK and `node:*`. `test/examples-guard.test.ts` enforces that for everything under `examples/`.
- **The auditor fails when what it proves breaks.** Eleven `MCPACK_E2E_FAULT` values each make the run exit 1 (`deliver-twice`, `deliver-at-shutdown`, `drop-evidence`, `drop-first-evidence`, `drop-last-checkpoint`, `evidence-after-delivery`, `fresh-run-key`, `stderr-error-line`, `torn-checkpoint-line`, `torn-journal-tail`, `view-differs`). The CI job runs every one and checks the exit code and the `FAIL` line.
- **CI job `e2e-example`:** `ubuntu-24.04` and `macos-15`, Node 22.13.0, no secrets. CI goes from 12 to 14 jobs.
- **Tests:** `test/e2e-ledger.test.ts`, `test/e2e-faults.test.ts`, `test/e2e-manifest.test.ts`, `test/e2e-stripe.test.ts`, `test/examples-guard.test.ts`.
- **Documents:** `docs/walkthrough.md` (in the nav; linked from the README); the Stripe runbook section (D-20-10 below).
- **Plans:** 20-08, 20-11a, 20-11b, 20-12a, 20-12b (the helpers the example uses), 20-13a (the example), 20-13b (CI, the walkthrough); review fixes 20-RV-1, 20-RV-7, 20-RV-9.

**What the example can't show** (20-RV-9; Phase 22 carry list): that the idempotency key is the same across attempts, or that the execution ID ties to a record, needs a dead-letter re-dispatch in the example or a change in `src/`. A deterministic "durable before acting" check needs an `fsync` shim under the gate; the example observes it where the call arrives and says so. The run's `argHash` and the hold's differ by design today (Phase 21 carry list).

## Success criterion 3

*ADR-004 v1 is published, revised once from Phases 17 to 19.*

**Met. Published means on `main`** (board Q9, D-20-11); the docs site follows at the 2.0.0 release. **Item 7 asks the board to accept v1 at this checkpoint (below).**
- **`docs/contracts.md`** ("Adapter contracts" in the nav; linked from the README): ADR-004 v1, §0 to §17. Every declaration of `src/contracts.ts` is in a marked contract block, word for word with its doc comment. ADR-004 v0 carries a "superseded by v1" banner.
- **`test/contracts.test.ts`** fails if a block drifts from `src/contracts.ts`. A second check holds the [PUBLIC, STABLE] declarations that live elsewhere in `src/` (the suite's API, `ApproverClientOptions`, `manifestToolPins`, `readFileSinkRecords`, `destroy`, `whenActive`, the two metrics members). With `test/contracts-sink-notes.test.ts` and `test/evidence-vocabulary.test.ts` (every frozen list of rule IDs and fact names; `docs/evidence-rules.md`).
- **The history, Appendix A and Appendix B:** `ADR-004-v1-HISTORY.md` (items 1 to 139, one row each; the Phase 18 summaries' changes; the 21 breaking changes B-20-1 to B-20-21). **Appendix C:** `ADR-004-v1-APPENDIX-C.md` (the amendments to ADR-001, ADR-002 and ADR-003, with the Phase 20 revision sections in each; RT-20 rewritten for D-18-51).
- **The independent review** (D-20-21, below): the draft was reviewed in two rounds before the board signed; the phase, including v1 and the code that implements it, in three rounds before this merge.
- **Plans:** 20-01 (the signed draft, `f011bf3`), 20-14a (`quotaKey`), 20-14b (the contract move), 20-14c, 20-15a, 20-15b, 20-15c.

## Requirements

| ID | Plans | Evidence |
|---|---|---|
| REQ-v2-conformance-suite | 20-05a, 20-05b, 20-09a, 20-09b, 20-12b | `test/conformance.test.ts` (SC1: the three references `ok`; the plain-node scripts); `test/conformance-engine.test.ts`, `test/conformance-sink.test.ts`, `test/conformance-store.test.ts` (each check, each broken adapter); `docs/contracts.md` §14; `@llvs/mcpack/conformance` in `package.json` `exports`, with no runtime dependency |
| REQ-v2-e2e-example | 20-08, 20-11a, 20-11b, 20-12a, 20-12b, 20-13a, 20-13b | `npm run example:e2e` (30 checks); the `e2e-example` CI job (Linux and macOS; run 48942553614, 2026-12-12, both runners success); `test/e2e-ledger.test.ts`, `test/e2e-faults.test.ts`, `test/e2e-manifest.test.ts`, `test/examples-guard.test.ts`; `docs/walkthrough.md`. **For the board:** the requirement calls the same flow against Stripe in test mode an *optional* manual check. The board closed D-20-10 as "key check only" (below), so 2.0 ships the key check and the runbook section, not a Stripe scenario |
| REQ-v2-adr004-v1 | 20-01, 20-14a, 20-14b, 20-14c, 20-15a, 20-15b, 20-15c | `docs/contracts.md`; `test/contracts.test.ts`, `test/contracts-sink-notes.test.ts`, `test/evidence-vocabulary.test.ts`; the history with Appendices A and B (items 1 to 139 placed; B-20-1 to B-20-21); Appendix C; the three ADR revision sections; the independent review. Acceptance: board item 7 |

## The Phase 19 carry list, items 1 to 30

Triage: `20-RESEARCH.md` §5, then the board's answers Q5, Q7 and Q8 (2026-12-11). "Phase 21" and "Phase 22" mean the lists at the end of this record.

| # | Item | Where it was done, or where it moved and why |
|---|---|---|
| 1 | Incremental compaction | Moved: after 2.0, with item 30's build, in one pass over the snapshot writer (Q7, Q8). It matters only past about 186 MiB of live state; the soak's snapshot was 0.9 MiB |
| 2 | The journal's encoding CPU | Moved: Phase 22, and only if Phase 21's response hook erodes the latency margin; otherwise after 2.0 (Q8). Phase 20 stayed off the durable write path |
| 3 | A priority lane for approver decisions | Moved with item 2, for the same reason (Q8) |
| 4 | Thread the hash method through the gate | Not built: 2.0 writes SHA-384 only and other methods verify only (Q4d; B-20-10; Appendix C item 94). Built when the method becomes configurable, after 2.0 |
| 5 | `handle.destroy()` returning a promise | Done in 20-11a: one promise, eight steps, 5,000 ms by default, never rejects (B-20-2; v1 §15.1). Review fixes: 20-RV-2 (a late result in step 2), 20-RV-4, 20-RV-10 (shutdown bounds), 20-RV-13 (`quiet` waits for checkpoint appends; merged at `7c4f97c`) |
| 6 | A plan-revoke command | Moved: designed for 2.1 (Q4f); named in ADR-003's revision and in v1 §16 |
| 7 | `verifyHoldWebhook`'s replay window | Done in 20-07b: a removal floor per `seen` map, so a backward clock step can't reopen the window (B-20-8; v1 §8.1) |
| 8 | One canonicaliser | Done in 20-03 (a differential test: no input both forms accepted changes bytes; hashes unchanged; startup messages name the field; B-20-18) and 20-14c (the journal's `canonicalJson` alias removed) |
| 9 | The ADR-004 revision | Done in 20-15a (ADR-001, ADR-002, ADR-003 revisions and Appendix C), 20-15b (v1, Appendices A and B), 20-15c (the evidence vocabulary). The two metrics proposals are decided (item 28). Acceptance: board item 7 |
| 10 | 19-15's remainders | Moved: Phase 22 (Q8). All fail closed |
| 11 | Checkpoints | Done in part: the closed `Checkpoint` and its forward-compatibility rule (20-09b; v1 §9.6) and the confirmation written by a copy that skipped startup's extend (20-04). Moved: `checkpoints.jsonl` rotation, later (no user impact in 2.0) |
| 12 | Small cleanups | Done: the stale `AnalyticsEvent` comment (20-14b); the D9 rule names and count, now read from `D9_RULES` and the buffer's cause list by the gate (20-10). Moved: `markDry`, `chain.maxTime`'s name, the `Date.now` defaults: Phase 22 |
| 13 | Evidence format questions | Done: a run on approval's `approval` record before its `authorized` record (Q5 5a; 20-08; B-20-5; v1 §9.2). Decided, built in Phase 21: the tool-error flag is `toolError: true` on `completed` (Q5 5b; v1 §9.3, [PROVISIONAL]) |
| 14 | Identity and time | Done: the scope limits and the other identity limits (20-07a); lone surrogates and the limits for principals handed to `createGate`, `handle.approvals` and the approver listener (20-07b; B-20-4). Moved: the session-handle TTL, duty liveness on the wall clock, the SDK's auth-info expiry: Phase 22 |
| 15 | Roles-only deployments run no hold sweep | Moved: later. Nothing sets the operation ID there |
| 16 | The 10 M soak | Done after the Phase 19 merge (2026-12-11, `b444e33`). It runs weekly in `soak.yml`; Phase 20 only watches. The last weekly run, 48802570413 (2026-12-11, on `main`), succeeded; the next follows the merge |
| 17 | The RC19 test server's start-up line | Done in 20-13b: it says it stands by only once another copy answers on the socket |
| 18 | `tsx` as a dev dependency | Done in 20-13a (exact 4.23.15, board Q10) and 20-13b (every CI and npm script step runs `npx --no-install tsx`) |
| 19 | N-2, a holder noticing its own pause | Moved: Phase 22 or later. The overdue retry does it in effect (about 0.1 s) |
| 20 | C4 (b): a `duties` section in `journal verify` | Moved: Phase 22 (Q8) |
| 21 | B's two restart residuals, with R-2 | Done in 20-04: a checkpoint at the replaced head anchors the kept file in `settleKept` and `checkBeforeJournal`; a compaction made while the store is away carries the last known anchor (`mcpack/anchor`; the CTO kept the full design) |
| 22 | D's remainders | Done in 20-02: `readSink` returns MCPack's own file sink as it is (`configuredFileSinkReopen` is gone); the drain sets `wasSending` after `beforeSending()`, so a failed reopen is retried |
| 23 | C's remainder | Done in 20-08 (Q5 5c): a tool error for an `uncertain` execution adds one `uncertain` record (`hold.after_uncertain`) and no second `hold.uncertain` event (B-20-6; the duplicate event was found by D-20-23 (1), test first). The sweep stop's bound was not changed: no plan took up the question whether it should be fixed rather than `durableWaitTimeoutMs` |
| 24 | A's unsettled items | Done: R-4 (`epochCurrent` compares epoch and writer; 20-02). Moved: the rest (a copy that never read the heartbeat, `nodeHeartbeatIo` shared in one process, T1c not rerun, a phantom epoch record after `durable_timeout`, the per-beat `stat`, `!needsKept`, R-3): Phase 22 or later |
| 25 | Descriptive ingress refusals | Done in 20-06: the signed texts, the request's `id` echoed only when it parsed and is plain, a decision ID on scan and hook refusals (B-20-3; v1 §4.3, §4.4) |
| 26 | Duty operator lines in ADR-004 | Done in 20-15b: v1 §13.2 lists the lines (with 20-02's narrowed fence line, 20-04's, 20-11a's two and 20-FIX-1's) |
| 27 | An exact re-read when a fenced commit is refused | Done in 20-02 (`DutyHandle.fenceRefused`; the warning is exact), with 20-04 (the confirmation commit) and 20-10 (the compaction duty) reporting too |
| 28 | A `metrics()` field for fence refusals | Done in 20-10: `duties.<name>.fenceRefusals` and `clock.recordsLost` are public (Q6; v1 §13.1). Compaction's lock hold stays internal |
| 29 | `unref()` on the sweep stop's wait timer | Done in 20-02: the timer is no longer unreferenced, so a stalled sweep can't let Node exit with the stop unsettled |
| 30 | Carry unconfirmed evidence forward at compaction | Designed in 20-15a (ADR-001's revision, Appendix C.2); built after 2.0 with item 1 (Q7). 2.0.0 keeps the documented limit: sealed raw data in the kept file can outlive its deadline while the sink is down |

Also from `20-RESEARCH.md` §5 (not numbered on Phase 19's list): S1 (the contract types in `src/contracts.ts`, duplicates removed) is 20-14b; S2 (RT-20 rewritten for D-18-51) is 20-15a; S3 (MCPack's transports record the negotiated protocol version; the MRTR guard stops reading the SDK's deprecated method) is 20-06; S4 (the vague-search fallback) is on the Phase 22 list; W7-L1 (raw `TypeError`s on bad config shapes) is on the Phase 22 list.

## D-20 decisions

| ID | Decision | Final status |
|---|---|---|
| D-20-01 | How Phase 20 runs: planned by hand; plan branches merge into the phase branch without asking; the merge into `main` stops for the board | Decided (board, 2026-12-11). Followed. This record is the stop |
| D-20-02 | Scope: the carry triage of `20-RESEARCH.md` §5 | Decided (board, 2026-12-11). Carried out as the table above shows. Note: `20-CONTEXT.md` calls Q5's two items "13 (a) and 23"; the carry list's own letters are (a) the flag and (b) the order, and the plans follow Q5's letters |
| D-20-03 | Contracts draft first | Decided (board, 2026-12-11). Reviewed in two rounds (56 and 22 findings, none rejected); signed as written in 20-01 (`f011bf3`) |
| D-20-04 | The conformance checks | Built (20-05b, 20-09a, 20-09b). Engine: D1 to D5, F1 to F5, PD1 to PD3, PF1 to PF3. Sink: I1 to I5, O1 to O3, S1 to S3, B1, B2. Store: C1 to C6, R1 to R4, X1 to X4, V1, V2. D4, D5, F4, F5 and every latency figure are advisory; C6 and R4 apply to `'remote'` stores. Richer than the proposal (D5, O3, B1, B2, C6, V1, V2 were added in the draft's review) |
| D-20-05 | The suite judges with core's own code, with zero runtime dependencies | Built. It embeds `runEngine`, the drain, the buffer, the record chain and `checkpointProblem`; its built files import only `node:` modules and the package's own files; D4 replaces `globalThis.Date` and runs serially; durations use `performance.now` |
| D-20-06 | A record generator in `src/` | Built (20-09a): `sampleEvidenceRecords(count, options?)`, exported from the suite only. Its records include non-ASCII text and records near the 16 KiB limit (20-RV-3) |
| D-20-07 | The suite is versioned | Built (20-05b): `SUITE_VERSION` 1, `CONTRACTS` `'adr004-v1'`. Phase 21 raises it |
| D-20-08 | The example | Built (20-13a), then hardened by the review (20-RV-1, 20-RV-7, 20-RV-9): 30 checks, 11 self-test faults, public API only |
| D-20-09 | No HTTP variant of the example | Kept. Logged for later: it needs a public local issuer |
| D-20-10 | The Stripe check stays manual | **Closed by the board on 2026-12-11 as "key check only"; no Stripe scenario is planned.** Built: the test-mode key check (15 cases; only `sk_test_` or `rk_test_`, checked before anything starts, never printed) and the runbook section; with a valid test key the driver exits 2 with "not in this release". Why (20-13b): Stripe's MCP server no longer has a refund tool whose arguments name the amount; refunds go through `stripe_api_write` with free-form parameters, Stripe holds agent refunds for its own approval by default, and from 2027-01-11 it accepts only agent API keys and OAuth. The counting upstream stays the CI proof. The CTO's redesign (hold `stripe_api_write` on `PostRefunds`, `denyIf` `/livemode`) is not carried |
| D-20-11 | Where ADR-004 v1 lives | Decided (board, Q9). `docs/contracts.md`; the history and appendices stay here; the docs site follows at 2.0.0. ADR-001, ADR-002 and ADR-003 have "Revision (Phase 20)" sections (20-15a); RT-20 is rewritten |
| D-20-12 | Stability marks | Built (v1 §0.1; a [PROVISIONAL] row added, defining draft §1.3's mark). `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` are [INTERNAL] (B-20-9) |
| D-20-13 | Format versions don't follow the ADR's revision | Kept. `v: 0` on the five records, `MCPackMetrics.v` 1, approver routes `/v0/` (v1 §0.2) |
| D-20-14 | Change-log disposition | Done (20-15b): Appendix A places items 1 to 139 (a counting command prints "items 1-139: one row each"); Appendix B holds every breaking change on `main` (B-20-1 to B-20-21); Appendix C is 20-15a's |
| D-20-15 | Phase 21's shapes, provisional in v1 | Done: v1 §0.4 lists five provisional parts. Phase 21 changes only those. Board item 7 asks to add one |
| D-20-16 | One canonicaliser | Done (20-03, 20-14c); no hash changed |
| D-20-17 | Descriptive ingress refusals | Done (20-06). Direction decided by the board on 2026-12-10; texts signed in 20-01 |
| D-20-18 | Duty fixes | Done (20-02; also 20-04, 20-10 for the reporting) |
| D-20-19 | Checkpoint residuals | Done (20-04). No signed record changed; the CTO kept the `mcpack/anchor` design and accepted the confirmation line as [DOCUMENTED] |
| D-20-20 | The judged latency run at close | Run 2026-12-12 on `7c4f97c`: every gated cell and three of four durable cells PASS; Gp′d at N=32 failed on its upper bound. **The board accepted the run (2026-12-12); performance work on the durable path goes to a future phase.** "Judged run" below |
| D-20-21 | Independent reviews | Done for the draft (two rounds) and for the phase (three rounds): "Independent review" below |
| D-20-22 | MCP tasks for held calls: revisit | Start-of-phase check done (2026-12-11, `@modelcontextprotocol/server` 2.5.0: an experimental `ServerExtension` mechanism and a skills extension, no tasks runtime; stays deferred). Close check done (2026-12-12): no trigger fired; stays deferred; next check at Phase 21's close. Below |
| D-20-23 | Independent review of Q1 to Q10 | Done (2026-12-11). Its eight findings went into plans: (1) the duplicate `hold.uncertain` event, 20-08; (2) the reference store refuses a malformed or foreign checkpoint, 20-09b; (3) `destroy()`'s order, 20-11a; (4) v1 lives outside `.planning/`, D-20-11; (5) W7-L1, Phase 22; (6) `manifest pins` and its code helper, 20-12a; (7) the approver client resolves the socket at its first send, 20-11b; (8) `npx --no-install tsx`, 20-13b |

## Board-visible items, with status

| # | Item | Status |
|---|---|---|
| 1 | New public API: the `./conformance` subpath export and the example's helpers | Signed 2026-12-11 (Q1, Q3). Built: `@llvs/mcpack/conformance` (20-05b, 20-09a, 20-09b); `destroy()` returning a promise (20-11a); `manifestToolPins` and `mcpack manifest pins` (20-12a); `mcpack keys init` and `readFileSinkRecords` (20-12b); `createApproverClient({ journal })` and `listener.whenActive` (20-11b). Not built, as decided: `verifyJournal`, a credential-free HTTP path. Additive since the draft: the type `RiskEngineCheckOptions`, and the suite's refusal of options it doesn't know (20-05b; one line to remove if the board reads it as an option change); the types `CallerEvidencePhase` and `GateEvidencePhase` (20-RV-5); the `swt_` decision-ID prefix of a switch's records (20-FIX-1) |
| 2 | Contract changes on unreleased `main` | Signed 2026-12-11 (Q4). Built: `StateStore` [INTERNAL]; `budgetKey` is `quotaKey` with a read fallback (20-14a; B-20-1); rule IDs and fact names [DOCUMENTED], never renamed or removed in 2.x (four renames made before the freeze, B-20-15); SHA-384 only (B-20-10); scope limits of 128, 256 and 4,096 (B-20-4). Each is in Appendix B |
| 3 | Evidence format changes | Signed 2026-12-11 (Q5). Built: `approval` before `authorized` (20-08; B-20-5); the late tool error as an `uncertain` record (B-20-6, B-20-12). The `toolError` flag's shape is in v1 §9.3, built in Phase 21 |
| 4 | Ingress refusal texts | Signed 2026-12-11 (20-01). Built in 20-06 (32 signed vectors, a seeded fuzz of the `id` echo; B-20-3) |
| 5 | Metrics | Signed 2026-12-11 (Q6). Built in 20-10: `clock.recordsLost` and `duties.<name>.fenceRefusals`; `v` stays 1. Compaction's lock hold stays internal. A duty's entry keeps its last values after the listener closes (B-20-16) |
| 6 | CI additions and a dev dependency | Approved 2026-12-11 (Q10). Built (20-13a, 20-13b): the `e2e-example` job on Linux and macOS; `tsx` 4.23.15 as an exact dev dependency; CI runs `npx --no-install tsx`. First CI run: 48942553614 on `7c4f97c`, `e2e-example` success on both runners ("CI run", below) |
| 7 | ADR-004 v1 itself | **For acceptance at this checkpoint.** Sub-items below |

### Item 7: ADR-004 v1, for acceptance

The board signed the contracts draft as written on 2026-12-11. v1 is that draft, written as a whole from the code that implements it. Four things need the board's eye.

**(a) Wording v1 adds beyond the signed draft.** None is a new rule; each says what the code does. The full list is `20-15b-SUMMARY.md` ("Every place v1 differs from the signed draft's wording"). In brief:
- *From 20-15b (the CTO's close-out note):* `whenActive` resolves for an active listener before an already-aborted signal is looked at (§7.2); `formatReport` prints a heading line first; `checkEvidenceSink` stops a run stalled past 3 × `sinkTimeoutMs`; `sampleEvidenceRecords` takes a count from 1 to 1,000,000. The contracts test now also holds [PUBLIC, STABLE] declarations outside `src/contracts.ts`.
- *Corrections and consequences:* §2.3 (the held-call sentence holds for any principal, with the measured limits); §3.3 rule 6 (the log-once set is bounded at 64 engine versions); §15.2 (`--timeout-ms` is 1 to 600,000); §3.4 ("or rolling-cap ID": open item 3's second call site is a rolling cap's ID); §3.3 rule 4 (`hold` absent or an object; `null` isn't).
- *The CTO's notes:* a store that never answers takes about 2.5 minutes to report (§14.4); an unknown `v` is a whole number from 1 (§9.6); one `seen` map for the receiver's lifetime (§8.1); two operator texts from 20-11a and the switch's line (§13.2, §15.1); four rule IDs renamed (§9.9); refusals are recorded only while the journal takes writes (§9.8); 20-FIX-1, 20-FIX-2 and 20-FIX-3 (§6.3, §9.2, §10).
- *Added in review round 1 (20-RV-2, 20-RV-5, 20-RV-7):* §2.3's issuer figures (1,235 bytes, or 1,492 with a tenant; below) and its operator line naming a long issuer; a principal from outside needn't be frozen (20-RV-2 m8); §15.2's `manifestToolPins` refuses a schema that isn't an object and one holding `NaN` or an infinity; `isReservedRuleId` stays unexported; §9.1 says what each record's `argHash` covers.
- *Added in review round 2:* §14.4's rows for I4, I5, S1 to S3, B1, D1, C1, C4, R3, R4, X3, X4, V1 and V2 say what each stricter check does (20-RV-6, 20-RV-8, 20-RV-11); **§9.4 rule 3's tightened wording** (idempotence holds against what the storage holds now, across instances open at the same time; the board approved it on 2026-12-11); §15.1 one sentence on a sink write that never settles, safe by rule 3 (20-RV-4), and step 8 as one deadline with its residual case (20-RV-8, 20-RV-10).

**(b) The §4.3 (b) wording correction** (v1 §6.3 (b)). The signed draft stores a result for an execution an operator settled "under (a)'s guard", which is the hold's latest execution and no `tombstoneUntil`. As built (20-08), (b)'s guard is the hold's latest execution only; "no `tombstoneUntil`" applies to (a)'s `uncertain` case alone. v1 says so. This corrects signed words, not the rule.

**(c) A request: add "which argument hash a record carries" to v1 §0.4's provisional list.** Within one hold, the `held`, `approval`, `completed` and `uncertain` records carry the hold's content hash (tool and arguments) as `argHash`; the run's `authorized` record carries the call's argument hash (arguments alone). Both fit the signed shape, but an auditor can't tie the run's `authorized` record to the held request by `argHash` (20-RV-1, M4). Choosing one form changes stored values of a [PUBLIC, STABLE] field, and §0.4 lets Phase 21 change only what it lists. The CTO recommends the board add it to the list. The alternative is to accept today's two forms as final (v1 §9.1 describes both). Phase 21 would then decide before the 2.0.0 freeze.

**(d) Appendix B's breaking changes B-20-14 to B-20-21** (added by the plans and fixes; B-20-1 to B-20-13 are the signed draft's §10). For Phase 22's migration guide.

| # | Change | Plan |
|---|---|---|
| B-20-14 | A rulebook condition ID or rolling-cap ID under a reserved prefix, equal to a bare prefix, or equal to a reserved rule ID refuses startup | 20-05a |
| B-20-15 | Four rule IDs renamed before the freeze: `plan.unknown_or_other_principal` to `plan.handle_not_string`, `role.unknown_tool` to `tool.unknown`, `caller.check_failed` to `caller.check_unavailable`, `dead_letter.expired` to `dead_letter.retention_ended`; `hold.request_unreadable` is named once in `rulesFired`, not twice | 20-15c |
| B-20-16 | `createApproverListener()` after `destroy()` rejects with a fixed text; a duty's metrics keep their last values after the listener closes | 20-11a |
| B-20-17 | A key or hash-method switch that finds a run on approval still running makes it a dead letter (`errorClass` `switch`, an `uncertain` record, one `hold.uncertain` event, the tool's retention) | 20-FIX-1 |
| B-20-18 | One canonicaliser: canonical JSON refuses an array with a hole and any object that isn't plain JSON data; no input both forms accepted changes bytes | 20-03 |
| B-20-19 | MCPack's own abort is never recorded as the tool's answer: a wrap or proxy call past its handler timeout stays `uncertain`; a caller's cancellation is `quota.uncertain_error` or `quota.failed_error` | 20-FIX-2 |
| B-20-20 | A lost connection to the tool is no answer (`lost_reply`; `quota.uncertain_error` or `quota.failed_error` on a direct call) | 20-FIX-3 |
| B-20-21 | `admission.openPlans` and `pendingHolds` are at most 50 at startup (the default, 32, is unchanged); a person's admission record must fit `recordBytes` | 20-RV-12 |

## Follow-ups decided

The CTO's decisions of 2026-12-11 on the open items found in the waves (STATE.md; 20-16 Task 1).

| Follow-up | Decision |
|---|---|
| A run on approval's transport failure recorded as `tool_error`, not `lost_reply` (found in 20-08) | **Fixed in Phase 20** as 20-FIX-3: `lost_reply`, with existing values only (B-20-20) |
| The torn-tail repair allows exactly 4 MiB, where the board's errata means one maximum batch (44 bytes more) | Kept as it is: it fails closed (startup stops for an operator where it could repair). **Phase 22 carry** (hardening). The CHANGELOG's Phase 20 known limits now say it ("A torn journal tail is repaired only up to 4 MiB…"); ADR-001's revision records both figures |
| The hold estimate in `src/holds/admit.ts` writes roles as 64 plain characters | Accepted as it is: 179 bytes of slack cover escaped roles, measured and pinned by a test |
| `principalKeyBytes` shadows `issuerBytes` for tokens | Known limit, in the CHANGELOG and `docs/contracts.md` §2.3 (the figures corrected in 20-RV-2). **Phase 22 carry:** a startup check on configured issuers |
| A sealed principal that fails the check on read logs no operator line | Accepted for 2.0: `hold.request_unreadable` is the record |
| The listener's metrics after close | **Fixed in 20-11a** (B-20-16): a duty's entry keeps its last values |
| Rule IDs with no writing path in 2.0 (`raw_scan.hook`, `quota.operator_release`, the reconcile family, `quota.*_error` through the gate before 20-FIX-3, `rules.no_entry`, others) | Kept in the catalogue: 2.x removes none (20-15c) |
| The example's `canonicalise` (`examples/e2e/ledger.ts`) turns a `Date` or `Map` into `{}`, where core refuses them | **Not fixed** in the review rounds; recorded as a limit of the example (its arguments never hold one). A copy used on other data should refuse non-plain objects as core does. **Phase 22 carry** |
| A build handler that wraps the abort reason in an error of its own counts as answering (20-FIX-2) | Accepted, documented. Also a known limit: in wrap and proxy mode an answer already received and still being validated when the timer fires settles as late |
| `duties-review.multi.ts` I-4 (T2b) failed once under load locally (12 of 12 alone; CI green) | Watch in the local gate (above) |
| The switch's other closings write no evidence (20-FIX-1): a pending call hold becomes `closed` and a pending plan hold `expired` with no record and no event; `closed` has no evidence phase | **Phase 22 carry** (a closing record needs a signed-format change; nothing ran, and the `held` record stays). CHANGELOG known limit |
| A late tool error after `handler_timeout` raised a second `hold.uncertain` event (D-20-23 (1)) | Fixed in 20-08 |
| Two instances of the file sink writing the same batch at once store it twice (found in review round 2) | Fixed within a process (20-RV-8); across processes a **Phase 22 carry**, with one residual case documented (below) |

## Independent review (D-20-21)

**The draft** (before the board signed it): Gemini, then a fresh Claude reviewer, each in an isolated clone, in two rounds: 56 findings (49 adopted, 7 adopted with change) and 22 (18 adopted, 4 adopted with change); none rejected.

**The phase** (before this merge): the diff `main...feat/20-conformance-e2e`, the signed draft and the summaries, given to Gemini (Neon) in an isolated clone and to a fresh Claude reviewer with no context from this phase. The reports are in the local review archive. Three rounds, as the plan allows at most; Gemini and the fresh Claude reviewer in rounds 1 and 2, Gemini only in round 3 (the fresh Claude reviewer didn't run: the board asked to reduce usage on 2026-12-12). The review closed at the 3-round cap.

| Round | Head reviewed | Fresh Claude (blocker / major / minor / nit) | Gemini (blocker / major / minor / nit) | Fixes |
|---|---|---|---|---|
| 1 | `134c4c8` | 0 / 4 / 12 / 9 (25) | 2 / 7 / 4 / 1 (14) | 20-RV-1 (the example's auditor), 20-RV-2 (core), 20-RV-3 (the suite), 20-RV-4 (shutdown blockers), 20-RV-5 (core), 20-RV-6 (the file sink and the suite; rule 3), 20-RV-7 (`argHash` text; the auditor) |
| 2 | `dca5997` | new 0 / 1 / 4 / 5 (10); of round 1's 25: 21 fixed, 3 partly, 1 by decision | new 0 / 3 / 3 / 1 (7); of round 1's 14: 10 fixed, 4 partly | 20-RV-8 (the file sink and the sink checks), 20-RV-9 (the example), 20-RV-10 (shutdown and duties), 20-RV-11 (the store checks), 20-RV-12 (plan admission) |
| 3 | `4146e5c` | not run | new 0 / 0 / 1 / 0 (1); of round 2's 7: 5 fixed, 1 partly, 1 not fixed | 20-RV-13 (below) |

Round 3 counts are confirmed (STATE.md): 0 blocker, 0 major, 1 minor, 0 nit; the minor is fixed in 20-RV-13.

- **Round 1.** Gemini found two blockers (the shutdown path: a timer it couldn't keep, and the order of steps under a spent bound; fixed in 20-RV-4). The fresh Claude reviewer found that the example's auditor passed runs with real defects; each defect is now a self-test fault (20-RV-1), and the review added a broken adapter to the suite for every hole (20-RV-3).
- **Round 2.** Both reviewers found the same major: two instances of the file sink writing one batch at once store it twice, and I4 never overlapped writes. The board decided on 2026-12-11 that sink rule 3 is tightened (idempotence holds against what the storage holds now, across instances open at the same time); 20-RV-6 made the file sink meet it. After round 2: I4 overlaps writes; the file sink's instances in one process take turns per directory (evidence files and `checkpoints.jsonl`); across processes it relies on the drain's lock.
- **Round 3.** One new minor, reproduced: after a drain duty is lost or resigned, `destroy()` calls `sink.close()` under a `checkpoints.append()` still in flight, because `quiet` waits for sink writes but not checkpoint appends. The fix is to wait for the appends in `quiet`. **20-RV-13:** failing test first (`44a10d1`), then the fix; merged at `7c4f97c`, and the judged runs below ran on that head.

**Left by decision:**
- **Fresh Claude, round 1, n7:** the tally judges core's drain, as signed.
- **`argHash`:** the run's `authorized` record and the hold's other records carry different hashes (M4's third check). Board item 7 (c); Phase 21 carry list.
- **B2** stays per 1 MiB batch, as its signed row says; **R3** is unchanged: a local store holds one deployment (§9.5 rule 6), so one that keeps a chain per `place.deployment` fails R3 rightly (20-RV-8, 20-RV-11).
- **Round 2, Gemini #6:** the example doesn't bind the records' `policyHash` to `examples/e2e/manifest.json`, because no public command prints the policy hash. **Phase 22 carry:** `mcpack manifest check --json` prints it.
- **The file sink across processes:** a cross-process lock is a Phase 22 carry. One residual case (a local write, or a checkpoint append, hung past the journal's close bound at shutdown) is in `docs/contracts.md` §15.1 and the CHANGELOG's known limits.
- **Not reconciled:** the second reviewer's round-2 note that `test/contracts.test.ts` skips `package.json` `exports` and parent optionality isn't in any RV summary. **Phase 22 carry** (item 11). The fresh Claude reviewer didn't see the round-2 fixes (20-RV-8 to 20-RV-12); Gemini's round 3 checked the shutdown, drain, duty, file-store and file-sink fixes in the code.

## Judged run

**D-20-20.** The judged runs come last, after every code change including the review fixes (20-RV-13), on the board's machine, idle, Node 22.23.3, the journal on the WSL2 ext4 disk. Limits unchanged (D-18-47: no plan 1 ms at N=1 and 2 ms at N=32; plan 1.5 ms and 20 ms; D-19-08: the durable run adds 2 × `fsync_p99`). Per-call code changed in this phase: the one canonicaliser, the ingress refusals, the principal checks, the evidence order.

Commands: `npx tsx test/harness/latency-v2.ts --gated --reps 15` and `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits board`.

**Run:** 2026-12-12, starting about 00:39 local time, on head `7c4f97c`, Node 22.23.3, on the idle board machine (load average 0.49 at the start), with the journal on the WSL2 ext4 disk. No cell was invalid. No call was refused in the judged cells.
- **Gated run** (`--gated --reps 15`): exit 0, 8 min 17 s. Every cell PASS.
- **Durable run** (`--durable --reps 15 --limits board`): exit 1, 115 min. F = `fsync_p99` = 6.0602 ms. Three cells PASS; **Gp′d at N=32 FAILED on its upper bound** (below).

| Workload | N | HL (ms) | 95% CI (ms) | Limit (ms) | Verdict | Phase 19 judged (HL) |
|---|---|---|---|---|---|---|
| Gated, no plan (G0′ − B1′) | 1 | 0.699 | 0.666 to 0.724 | 1 | PASS | not recorded here |
| Gated, no plan (G0′ − B1′) | 32 | 0.525 | 0.315 to 0.771 | 2 | PASS | not recorded here |
| Gated, with a plan (Gp′ − B1′) | 1 | 1.149 | 1.111 to 1.178 | 1.5 | PASS | not recorded here |
| Gated, with a plan (Gp′ − B1′) | 32 | 14.401 | 14.126 to 14.692 | 20 | PASS | not recorded here |
| Durable, no plan (G0′d − B1′) | 1 | 7.939 | 7.836 to 8.364 | 1 + 2F = 13.12 | PASS | 8.872 (limit 15.489) |
| Durable, no plan (G0′d − B1′) | 32 | 11.563 | 11.101 to 12.951 | 2 + 2F = 14.12 | PASS | 12.579 (limit 16.489) |
| Durable, with a plan (Gp′d − B1′) | 1 | 8.222 | 8.043 to 8.526 | 1.5 + 2F = 13.62 | PASS | 9.071 (limit 15.989) |
| Durable, with a plan (Gp′d − B1′) | 32 | 20.002 | 19.266 to 39.2 | 20 + 2F = 32.12 | **FAIL** (upper bound over by 7.08 ms; HL under the limit) | 20.723 (limit 34.489) |

Phase 19's judged run: 2026-12-10, `66638ac`, F = 7.2443 ms. A failed cell stops for the board (D-20-20).

**The failed cell.** Gp′d at N=32: HL 20.002 ms (Phase 19: 20.723), 95% CI 19.266 to 39.2 ms, limit 32.12 ms. Two of the 15 repetitions had disk-flush stalls: rep 6 (p99 63.4 ms, flush p99 54.1 ms) and rep 8 (p99 148.0 ms, flush p99 144.7 ms). The other 13 had p99 22.0 to 25.4 ms and flush p99 12.6 to 15.2 ms. The point estimate is within the limit; the stalls widened the interval.

**Board decision, 2026-12-12 (D-20-20):** the board accepted the run. Performance work on the durable path goes to a future phase (Phase 22 carry list, below).

**Reported cells** (not judged):

| Cell | Figure | Against |
|---|---|---|
| Two copies, N=1: two copies − one copy | HL 6.551 ms [5.76, 7.535] | |
| Two copies, N=1: two copies − B1′ | HL 14.527 ms [13.904, 15.422] | the one-copy line, 13.12 ms: over. 0 calls refused |
| T-M9, N=1: lock-wait p99 | HL 7.368 ms | the ½F line, 3.03 ms: over |
| T-M9, N=1: handoff p99 | HL 0.427 ms | within |
| T-M9, N=32: lock-wait p99 | HL 6.557 ms | over |
| One busy, one idle: the idle copy's added p99 | HL 6.671 ms | The idle copy was not starved; 0 idle calls refused |

`20-LD-latency.md` (named by 20-16 Task 3) doesn't exist yet; this section holds the figures.

**CI latency (the `latency` job).** Limits: 50 ms without a plan, 150 ms with one, plus 2 × the runner's `fsync_p99` for the durable step. Reference: Phase 19's CI run 48572487318 (`66638ac`): gated Gp′ 1.543 / 18.879 ms and G0′ 1.018 / 1.963 ms; durable G0′d 1.622 / 11.096 ms and Gp′d 2.044 / 22.508 ms at N=1 / N=32 (F = 0.3552 ms).

| Step, variant | N | HL (ms) | Limit (ms) | Verdict |
|---|---|---|---|---|
| Gated, G0′ − B1′ | 1 / 32 | 0.722 / 1.657 | 50 | PASS |
| Gated, Gp′ − B1′ | 1 / 32 | 0.957 / 14.154 | 150 | PASS |
| Durable, G0′d − B1′ | 1 / 32 | passed (not itemised here) | 50 + 2F | PASS |
| Durable, Gp′d − B1′ | 1 / 32 | passed (not itemised here) | 150 + 2F | PASS |

Observations so far (STATE.md; 20-03): CI latency on `0ef46d0` read about 0.3 ms higher at N=1 than Phase 19's CI figures, and the next runs read 1.31 and 1.61 ms (runner noise). 20-03's local run of both steps (a loaded machine, F = 6.4136 ms) passed every cell. The judged run decided (above).

## CI run

Run **48942553614** on `7c4f97c`, 2026-12-12, 06:37 to 07:13 UTC. **All 14 jobs succeeded.** No red, expected or unexpected.

| Job | Result |
|---|---|
| `core`, Node 22.13.0 | success |
| `core`, Node 22 | success |
| `ph2-timing` | success |
| `latency` (gated and durable steps; figures above) | success |
| `journal-multi` | success |
| `journal-macos` | success |
| `sdk2-compat`, the SDK 2.x floor | success |
| `sdk2-compat`, the latest 2.x | success |
| `sdk1-client-compat`, 1.0.0 | success |
| `sdk1-client-compat`, the latest 1.x | success |
| `oidc` | success |
| `embeddings` | success |
| `e2e-example`, `ubuntu-24.04` (new in this phase) | success |
| `e2e-example`, `macos-15` (new in this phase) | success |

The `e2e-example` job's first run on both runners is its acceptance (20-13b): met.

## MCP-tasks re-check (D-20-22)

The start-of-phase check (2026-12-11): `@modelcontextprotocol/server` 2.5.0 (2026-12-08) adds an experimental `ServerExtension` mechanism and a skills extension, but no tasks runtime. No other trigger had fired. Held calls stay deferred; the extension mechanism is the likely route.

**Close check (2026-12-12),** recorded in `.planning/MCP-TASKS-FOR-HOLDS.md`, "Checks at phase close". No trigger fired. `@modelcontextprotocol/server` is at 2.5.0 (2026-12-08), with no tasks runtime; no target client advertises the tasks extension. Held calls stay deferred; the extension mechanism remains the likely route. **Next check: Phase 21's close.**

## Release guard

`package.json` still has `"mcpack": { "enforceReady": true, "sameUserCheckReady": false }`. No Phase 20 plan touched either switch. Publishing stays refused until Phase 21's separate-OS-user check sets `sameUserCheckReady` with the board's OK. Checked at `7c4f97c`: `! node scripts/release-guard.mjs` passes, so the guard still refuses (local gate above).

## Phase 21 carry list

1. **Set `package.json` `mcpack.sameUserCheckReady` to `true`** once the separate-OS-user start-up check (ADR-001 decision 11; T-J2, T-J4 to T-J6) is built and tested, with the board's OK; in the same commit change `test/release-guard.test.ts`'s case for the repository. Until then the release guard refuses to publish.
2. **The `argHash` decision.** Choose one form for all of a hold's records, or accept today's two. Needs the board to add it to v1 §0.4, or to accept the two forms (item 7 (c)). If one form is chosen, the example's auditor gains `run.argHash === held.argHash`. `HoldStatement.contentHash` equals the held record's `argHash` today; keep that in mind when choosing.
3. **The provisional parts of v1 §0.4:** `RiskEngine.evaluateResponse` and its `ResponseContext` (timeout and throw rules, the per-principal drift score and reach on `CallContext`, data-class labels); watch-mode evidence ("would have denied", D9's watch-branch `gap` record, whether watch mode charges quotas; Phase 19's carry, 19-09); the separate-OS-user check's report (the writer-record field, the metric, the log line); the cross-tool-rules adapter's name and shape.
4. **The `toolError` flag** on `completed` records (`toolError: true`; v1 §9.3): built with the response hook, so `completed` changes once. Readers ignore fields they don't know.
5. **Raise `SUITE_VERSION`** and add checks for the response hook and watch-mode records (D-20-07).
6. **Rule IDs for the reserved prefixes** `response` and `watch` (20-15c: seven reserved prefixes have no ID yet: `call`, `mcpack`, `response`, `run`, `schema`, `tool`, `watch`). Phase 21 writes the ones it needs.
7. **Freeze ADR-004** for 2.0.0 once the last hook is in. Phase 21 changes only the status and the provisional sections.
8. **Revisit trigger (20-06):** the MRTR prompt decision reads the request's own revision, which equals what the SDK binds while 2026-07-28 is the only modern revision. Revisit when an `@modelcontextprotocol/*` 2.x release adds another.

## Phase 22 carry list

From STATE.md, the summaries and the board's Q8 triage. Contract changes can't wait for Phase 22 (Phase 21 freezes ADR-004), so none of these changes a public contract unless it says so.

**Hardening and fixes found in this phase**
1. **A cross-process lock for the file sink** (20-RV-8). Within a process, instances take turns; across processes the sink relies on the drain's lock, with one residual case (a local write or a checkpoint append hung past the journal's close bound at shutdown), documented in `docs/contracts.md` §15.1 and the CHANGELOG's known limits.
2. **The torn-tail repair's bound:** 4 MiB exactly, where the errata means one maximum batch, 44 bytes more (`src/journal/recover.ts`). Fails closed; the CHANGELOG's Phase 20 known limits say so. Fix to one maximum batch, or keep and record.
3. **A startup check on configured issuers:** `principalKeyBytes` shadows `issuerBytes` for tokens, so an issuer within a few tens of bytes of 2,048 passes its own limit but every token from it fails the key limit (20-07a).
4. **The switch's closing records** (20-FIX-1): a key switch closes a pending call hold (`closed`) and a pending plan hold (`expired`) with no record and no event. `closed` has no evidence phase, so a record needs a format change.
5. **`policyHash` from `mcpack manifest check --json`** (20-RV-7), so an auditor can tie every record to the reviewed manifest; then bind it in the example (round 2, Gemini #6).
6. **20-RV-9's items:** the example can't check the idempotency key across attempts or tie the execution ID to a record without a dead-letter re-dispatch in the example or the execution ID in the hold's view; a deterministic "durable before acting" check needs an `fsync` shim under the gate.
7. **20-RV-5's items:** the manifest loader's error names the raw `JSON.parse` message, which can quote the operator's own file (documented text); a wrapped server whose `tools/call` result is a string may not answer until the handler timeout (unverified).
8. **The generation drain** doesn't wait for a direct call's late settlement, so a superseded copy can close its store while one is being recorded. The operation stays `uncertain` on disk (20-RV-2 finding 4; pre-existing).
9. **W7-L1:** bad config shapes (`mcpack(server, null)`, malformed fallback tools, `createMCPackServer(null)`) give raw `TypeError`s instead of `MCPack: ...` messages. Fails closed.
10. **S4:** the vague-search fallback (17-20 finding 4).
11. **`test/contracts.test.ts` skips `package.json` `exports` and parent optionality** (the second reviewer's round-2 note): extend the contracts test to hold both.
12. **The example's `canonicalise`** (`examples/e2e/ledger.ts`) turns a `Date` or `Map` into `{}`, where core refuses them. A recorded limit of the example; make it refuse non-plain objects as core does.

**Done in this phase, not carried:** a plan's own record passing `recordBytes` (formerly item 8; 20-RV-2 finding 1). 20-RV-5 measures the plan record at admission, and 20-RV-12 names the refusal `record_too_large`.

**Moved by the board's Q8 and the carry triage**
13. Carry items 10 (19-15's remainders), 19 (N-2), 20 (C4 (b)), 24's rest, 14's clock items, and the rest of 12 (`markDry`, `chain.maxTime`'s name, the `Date.now` defaults), as the table above says.
14. Carry items 2 and 3 (the encoding CPU; the approver priority lane): only if Phase 21's response hook erodes the latency margin; otherwise after 2.0.
15. **Durable-path performance:** Gp′d at N=32 failed its upper bound in the judged run (disk-flush stalls in two of 15 repetitions), and two copies read over the one-copy line (reported cells, above). The board accepted the run on 2026-12-12; the work is for **a future phase (board, 2026-12-12)**.

**For the release itself**
16. **The migration guide** takes Appendix B (B-20-1 to B-20-21) and every CHANGELOG known limit. The CHANGELOG's Phase 20 upgrade notes and known limits are to be read as one list at close; the board sees it with item 7.
17. **Docs deploy** only on a published GitHub release; `docs/contracts.md` reaches the site then.
18. **To check later and retest: CI's durable latency step is flaky on GitHub's runners** (incident, 2026-12-12 to 13). On the Phase 20 merge (`18b0466`, run 48996579163) the `latency` job failed: in one Gp′d N=32 repetition a single journal flush took 3,444.6 ms on the runner, 32 calls hit the 2 s durable wait and were refused (fail closed, by design), and the harness counts a refused call as a failed run. A rerun of the job passed (all 14 jobs green). PR #10 (docs only) failed the same job on a durable cell's upper bound (G0′d N=32: 60.8 ms against 51.7 ms; the runner's `fsync_p99` 0.84 ms), from flush stalls. The same code passed the job on `7c4f97c` and `4146e5c`. To do: rerun the job on `main` a few times to measure how often it fails; then decide with the board whether the CI step retries a cell once, reports instead of blocking, or excludes repetitions with a runner flush stall, so CI reflects MCPack rather than the runner's disk. Ties to item 15.

**After 2.0** (not Phase 22): carry items 1 (incremental compaction), 30 (carry unconfirmed evidence at compaction), 4 (the hash method, when configurable), 6 (plan revoke, for 2.1), 15, and `checkpoints.jsonl` rotation; the Stripe scenario is not planned (D-20-10). A cluster mode is the first item after 2.0.

## Board checkpoint

The board is asked to:
1. **Accept this record and board-visible items 1 to 7.** Item 7 is ADR-004 v1, with its wording additions, the §4.3 (b) correction, the `argHash` addition to §0.4's provisional list, and Appendix B's B-20-14 to B-20-21.
2. **Note the latency decision already taken** (2026-12-12): the judged durable run's Gp′d cell at N=32 failed on its upper bound; the board accepted the run, and durable-path performance work goes to a future phase.
3. **Approve removing the Stripe sentence from REQ-v2-e2e-example** ("The same flow against Stripe in test mode stays an optional manual check."), since D-20-10 closed as "key check only". Not done in `REQUIREMENTS.md`.
4. **Approve closing PR #8** as carried by PR #9.
5. **Approve the squash merge of PR #9 into `main`** (like PRs #3 and #4).

## Board decision

**Approved by the board on 2026-12-12:** this record and board-visible items 1 to 7, ADR-004 v1 among them (with its wording additions, the §4.3 (b) correction, `argHash` added to §0.4's provisional list, and Appendix B's B-20-14 to B-20-21); the Stripe sentence removed from REQ-v2-e2e-example; PR #8 closed as carried by PR #9; and the squash merge of PR #9 into `main`.

## Merge (2026-12-12)

At the board's approval, Phase 20 was squash-merged to `main` as **18b0466** (PR #9). The PR's head (`7c4f97c`) had passed all 14 CI jobs (run 48942553614). PR #8 was closed as carried by PR #9. STATE.md, ROADMAP.md, PLAYBOOK.md and CLAUDE.md now show Phase 20 merged and Phase 21 next.
