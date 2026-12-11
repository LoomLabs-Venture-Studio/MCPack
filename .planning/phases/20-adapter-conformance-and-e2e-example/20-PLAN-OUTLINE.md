# Phase 20: Plan outline (draft)

**Date:** 2026-12-11
**Status:** Revised 2026-12-11 after the board's answers to Q1–Q10 (`20-CONTEXT.md`, "Board answers"; D-20-23). The board signed `20-CONTRACTS-DRAFT.md` on 2026-12-11, as written (f011bf3). **Where this outline differs from the signed draft, the draft wins**; where a PLAN.md differs from this outline, the plan wins. Known differences: 20-07's "high-water mark" is the draft's removal floor (§7.1); Q4g's 64 scopes became 128 (§7); 20-05's checks are D1–D5 and F1–F5 (§3.4); 20-09's add O3, B1–B2, C6 and V1–V2 (§3.4). The PLAN files split 20-05 into 20-05a (the engine contract in core) and 20-05b (the suite and the engine checks), and 20-07 into 20-07a (the limits, MCPack's own principals, resolvers) and 20-07b (the other entry points and the webhook floor).
**Reads with:** `20-RESEARCH.md` (the why) and `20-CONTEXT.md` (decisions D-20-nn, questions Qn).
**Sizes:** S ≈ 1 engineer-day, M ≈ 2–3, L ≈ 4–6. ⏸ marks a plan that stops for a person (the CTO or the board).
**Branches:** phase branch `feat/20-conformance-e2e` from `main`; one branch and worktree per plan (`plan/20-NN-<slug>`), merged into the phase branch without asking (D-20-01). The phase PR's merge into `main` stops for the board.

---

## 1. Waves

| Wave | Plans | Parallel engineers | Gate to the next wave |
|---|---|---|---|
| **1** | 20-01 ⏸ contracts draft and sign-off (CTO, after the board's answers); 20-02 duty and drain fixes (M); 20-03 one canonicaliser (M); 20-04 checkpoint residuals (M) | 3, plus the CTO | 20-01 signed by the board |
| **2** | 20-05a engine contract in core (S–M), then 20-05b conformance package and engine checks (M); 20-06 ingress refusals and the negotiated version (M); 20-07a identity limits (M), then 20-07b the other entry points and the webhook floor (S–M); 20-08 evidence order and late results (S–M; Q5 approved) | 4 | 20-05b merged (20-09 builds on its harness) |
| **3** | 20-09 sink and checkpoint-store checks (M); 20-10 metrics (S–M); 20-11 lifecycle: `destroy()` promise, `whenActive`, `createApproverClient({ journal })` (M); 20-12 operator helpers: `manifest pins`, `keys init`, `readFileSinkRecords` (S–M) | 4 | 20-11 and 20-12 merged |
| **4** | 20-13 the end-to-end example, walkthrough and CI job (M); 20-14 the contract move and renames, tree-wide (M) | 2 | Every code plan merged |
| **5** | 20-15 ADR-004 v1 and the ADR-001/002/003 revisions, final (L; drafting starts in wave 2 on its own branch, docs only); 20-16 ⏸ close-out | 1–2 | Board checkpoint and merge approval |

## 2. Plans

### Wave 1

**20-01 ⏸ Contracts draft and sign-off** (CTO; S–M). Writes `20-CONTRACTS-DRAFT.md` from the board's answers: the v1 sections for `RiskEngine`, `EvidenceSink`, `CheckpointStore`; the conformance checks with levels (D-20-04); evidence order (Q5); `Checkpoint`'s forward-compatibility rule (carry 11); the `./conformance` API (Q1) and the example's helpers (Q3) with signatures; ingress refusal texts (D-20-17); scope limits (Q4g); stability marks (D-20-12). Independent review (Gemini, then a fresh Claude; D-20-21) before the board signs. *Output:* the signed draft; it binds 20-05 to 20-15.

**20-02 Duty and drain fixes** (M). Carry 27 (exact fence re-read on a refused fenced commit: a duty-handle method called by the sweep's commit helper, the drain, delivery and the checkpoint fence), 29 (R-1: the sweep stop's wait settles at its bound), 24's R-4 (`epochCurrent` compares epoch and writer), 22 (`readSink` returns MCPack's own file sink as it is, removing `configuredFileSinkReopen`; the drain's `wasSending` after `beforeSending()`), and the STATE nit on `webhookSubscriber`'s default name. *Files:* `src/journal/duties.ts`, `src/serve.ts`, `src/gate.ts`, `src/evidence/drain.ts`, `src/evidence/sink.ts`, `src/events/delivery.ts`, `src/evidence/checkpoint.ts`; `test/duties.test.ts`, `test/multi-copy/duties-review.multi.ts`, `test/multi-copy/evidence-review.multi.ts`. *Acceptance:* each item has a test that fails before the fix; `npm run test:multi` green; the fence warning is exact (no inferred line without a refusal).

**20-03 One canonicaliser** (M). Carry 8 (D-20-16). *Files:* `src/canonical.ts`, `src/journal/format.ts`, `src/manifest/manifest.ts`, `src/rulebook/validate.ts`; a differential property test. *Acceptance:* identical bytes for every input both functions accept today (seeded, at least 100,000 cases plus the existing fixtures); no `policyHash`, manifest hash or journal frame changes on any existing fixture; startup messages name the field for a lone surrogate; the CI latency step passes.

**20-04 Checkpoint residuals** (M). Carry 21 and 11's confirmation fix (D-20-19). *Files:* `src/journal/compaction.ts`, `src/journal/file-store.ts`, `src/evidence/checkpoint.ts`, `src/serve.ts`; `test/checkpoints.test.ts`, `test/compaction.test.ts`. *Acceptance:* the empty-stretch restart and the two-deadline outage restart are accepted, with tests reproducing both refusals first; any change to a signed record stops for the board.

### Wave 2

**20-05 Conformance harness and engine checks** (M–L). The `./conformance` subpath export (Q1), the report type, `formatReport`, `callContext`, the record generator moved into `src/` (D-20-06), and the engine checks D1–D4 and F1–F4, embedding core's `runEngine`. The rule engine passes with its own corpus (RE-5, R1-A-2 lifted). *Files:* `src/conformance/` (new), `package.json` `exports`, `src/engine/risk-engine.ts`, `test/support/journal-builder.ts` (moved), `test/conformance.test.ts` (new). *Acceptance:* no runtime dependency; works without Vitest (a plain `node` script in the tests calls it); the report is `ok` for the rule engine; a deliberately broken engine (reads `Date.now`, keeps hidden state, allows on a critical hit, hangs) fails the matching checks.

**20-06 Ingress refusals and the negotiated version** (M). Carry 25 with the signed texts (D-20-17), and S3 (MCPack's transports record the negotiated protocol version; the MRTR guard reads it). *Files:* `src/transport/ingress.ts`, `src/transport/stdio.ts`, `src/transport/http-edge.ts`, `src/gate.ts`, `src/holds/mrtr.ts`, `src/serve.ts`; tests (IG family). *Acceptance:* every refusal class answers its signed text; the `id` echo rule holds for hostile ids (oversized, control, invisible, BiDi, nested objects); no other input byte appears in any refusal; MR-4 passes without the SDK's deprecated method.

**20-07 Identity limits and the webhook replay window** (S–M). Carry 14 (scope cap per Q4g: at most 128 scopes, each at most 256 UTF-8 bytes, at most 4,096 bytes in total, for verified tokens and custom resolvers alike, in `PERSISTED_LIMITS`; `isUsablePrincipal` checks lone surrogates for principals handed to `createGate`, cached per principal) and carry 7 (`verifyHoldWebhook` keeps a high-water mark beside `seen`, so a backward clock step doesn't reopen the window). *Files:* `src/identity/principal.ts`, `src/identity/resolver.ts`, `src/contracts.ts` (`PERSISTED_LIMITS`), `src/gate.ts`, `src/events/verify.ts`; tests (ID family). *Acceptance:* over-limit tokens and resolver outputs refused at the edge with the documented reason; a replay after a −2.6 s and a −15 s step is refused.

**20-08 Evidence order and the `uncertain` record** (S–M; Q5 approved). 5a (`approval` before `authorized` for a run on approval, and for a dead letter's re-dispatch, which shares `reserveRun`) and 5c (a tool-error result after `copy_died` kept as an evidence-only `uncertain` record), and the duplicate `hold.uncertain` event a late tool error after `handler_timeout` raises today (D-20-23 (1); a test reproduces it first). *Files:* `src/approvals/queue.ts`, `src/approvals/run.ts`, `src/holds/hold-store.ts`, `src/serve.ts`; tests. *Acceptance:* the chain order holds under load and across two copies; one `hold.uncertain` event per execution whatever arrives late; `verifyEvidenceChain` and `mcpack journal verify` pass; 19-FORMAT-DRAFT §3 updated in the same plan.

**ADR drafting** (starts in wave 2, docs only, branch `plan/20-15-adr004-v1`): the engineer for 20-15 drafts the v1 text and the ADR-001/002/003 revision sections from the signed draft while the code plans run.

### Wave 3

**20-09 Sink and checkpoint-store checks** (M). I1–I5, O1–O2, S1–S3, draining (with core's drain and buffer over an in-memory journal stand-in), C1–C5, R1–R4, X1–X4. The file sink and its store pass (single-appender, Q2); the memory store passes inside the repo. The reference store refuses a malformed checkpoint and one naming another deployment (`appendVerdict` and the file store's `append` check `checkpointProblem` and the deployment; D-20-23 (2)). *Files:* `src/conformance/`, `src/evidence/drain.ts` (injectable timings), `src/evidence/checkpoint.ts` (rule shared with the suite); `test/conformance.test.ts`. *Acceptance:* the reports are `ok` for the references; broken sinks (acknowledge too high, reorder, drop on abort, acknowledge without holding) and broken stores (accept a fork, answer null when unreadable, return a torn append) fail the matching checks; the draining check reports throughput and the 256 MiB drain time.

**20-10 Metrics** (S–M; after 20-02). Q6's fields (`clock.recordsLost`; fence refusals per duty) and moving the D9 rule names and count into `D9_RULES` and the gate's counter (carry 12). *Files:* `src/metrics.ts`, `src/serve.ts`, `src/gate.ts`, the duty callers; tests. *Acceptance:* each field counts in a test that forces the event; `metrics()` stays additive.

**20-11 Lifecycle** (M; after 20-02). Q3's A, G and H: `destroy()` returns a promise settling after a bounded final drain and the journal's close (default bound documented; a sink that doesn't answer doesn't hang shutdown); `closeJournal`'s order changes so the final drain runs while this copy still holds the drain duty, then the duties are released (D-20-23 (3)); `createApproverClient({ journal })`, construction stays synchronous and the socket is resolved at the first send (D-20-23 (7)); `listener.whenActive(signal?)`, settling on `close()` and on the signal, since a standby copy may never become active. *Files:* `src/types.ts`, `src/serve.ts`, `src/journal/file-store.ts`, `src/evidence/drain.ts`, `src/approver/client.ts`, `src/approver/listener.ts`; tests. *Acceptance:* after `await destroy()` the sink holds every record the journal accepted (when the sink is up); the bound holds when it is down; existing callers that ignore the promise behave as before.

**20-12 Operator helpers** (S–M). Q3's B, C and E: `mcpack manifest pins` (for a stdio upstream) and a code helper computing the same pins for build and wrap mode's tools (D-20-23 (6)), `mcpack keys init` (mode 0600, refuses to overwrite), `readFileSinkRecords(dir)`. *Files:* `src/bin/mcpack.ts`, `src/journal/tool.ts` or `src/manifest/`, `src/keys/`, `src/evidence/file-sink.ts`, `src/index.ts`; tests (CLI exit codes as documented). *Acceptance:* `manifest pins` output pasted into a manifest makes startup pass; `keys init` output is accepted by `fileKeyProvider`; the reader matches `verifyEvidenceChain`'s input order and drops only a torn last line.

### Wave 4

**20-13 The end-to-end example** (M; after 20-08, 20-11, 20-12). D-20-08: `examples/e2e/` (`counting-upstream.mjs`, `manifest.json`, `gate.ts`, `run.ts`), the `example:e2e` script, the import guard test, the ledger-checker self-test, `docs/walkthrough.md` (nav, README link, `cmp` kept), the Stripe runbook (D-20-10), the CI job (Q10), `tsx` pinned (Q10) with every CI `npx tsx` step changed to `npx --no-install tsx`, and carry 17 (the rc19 start-up line). *Acceptance:* SC2 exactly as written; one delivery for the held call; the evidence chain verifies with the sink caught up to the journal; runs on Linux and macOS in CI; refuses on native Windows; no internal import.

**20-14 The contract move and renames** (M; last code plan). S1: the [PUBLIC, STABLE] types into `src/contracts.ts` with re-exports; duplicates removed (`HashAlg`/`Digest`/`KeyedDigest`, `Outcome`, `ExecutionRecord`); `RESERVED_ARGS` comment fixed; the stale `AnalyticsEvent` comment (carry 12); `budgetKey` → `quotaKey` (Q4b) with a read fallback for sealed requests in existing journals. *Acceptance:* `npm run typecheck`, `typecheck:test`, the full suite and `test:multi` green; an old journal with sealed requests still restarts and runs its held calls.

### Wave 5

**20-15 ADR-004 v1 and the ADR revisions** (L). D-20-11 to D-20-15: the full v1 text in `docs/contracts.md` (nav; it must outlive the planning folder), the history and Appendices A–C in this folder, `test/contracts.test.ts` pointed at v1 and at the docs block, the CHANGELOG upgrade notes, and the revision sections in ADR-001 (with RT-20 rewritten, and carry 30's design: unacknowledged evidence restated at compaction, built after 2.0 with carry 1, Q7), ADR-002 and ADR-003; carry 26's operator lines. *Acceptance:* the drift test passes; every change-log item 1–139 and every Phase 18 summary contract change has a disposition in Appendix A; every breaking change on `main` is in Appendix B; independent review (D-20-21).

**20-16 ⏸ Close-out** (like 19-18). `20-PHASE-GATE.md` (SC1–SC3, the three requirements, tests, board decisions, the Phase 21 and Phase 22 carry lists); every CI job's command run locally; the judged latency run on the board machine (D-20-20); the independent phase review (D-20-21); the MCP-tasks re-check (D-20-22); STATE.md, ROADMAP, REQUIREMENTS, PLAYBOOK and CLAUDE.md updated; the board checkpoint and the merge request.

## 3. Merge order for shared files

`src/serve.ts` is touched by 20-02, 20-04, 20-06, 20-10, 20-11 and 20-14 (20-08 plans no change there), in different places. Merge order into the phase branch: 20-02 → 20-04 → 20-06 → 20-08 → 20-10 → 20-11 → 20-14; a later plan rebases on the phase branch before it merges. `src/evidence/drain.ts`: 20-02 → 20-09 → 20-11. `src/gate.ts`: 20-02 → 20-05a → 20-06 → 20-07b → 20-10 → 20-14. `src/contracts.ts`: 20-05a → 20-07a → 20-14. `src/index.ts`: 20-05a → 20-12 → 20-14.

## 4. Coverage

| Target | Plans |
|---|---|
| SC1 / REQ-v2-conformance-suite | 20-01, 20-05, 20-09 |
| SC2 / REQ-v2-e2e-example | 20-08, 20-11, 20-12, 20-13 |
| SC3 / REQ-v2-adr004-v1 | 20-01, 20-14, 20-15 |
| Carry 5, 7, 8, 11, 12, 14, 17, 18, 21, 22, 24 (R-4), 25, 26, 27, 28, 29; S1–S3 | 20-11; 20-07; 20-03; 20-04; 20-10, 20-14; 20-07; 20-13; 20-13; 20-04; 20-02; 20-02; 20-06; 20-15; 20-02; 20-10; 20-02; 20-14, 20-15, 20-06 |
| Carry 13, 23 (Q5) | 20-08 (record order, 23, the duplicate event); the tool-error flag's shape in 20-01, built in Phase 21 |
| Carry 30 (Q7) | Designed in 20-15 (ADR-001 revision); built after 2.0 with carry 1 |
| Carry 1, 2, 3, 4, 6, 10, 15, 19, 20, S4, W7-L1 | Moved per Q8 (2 and 3: Phase 22 only if Phase 21 erodes the latency margin, else after 2.0); recorded in 20-16's carry lists |
