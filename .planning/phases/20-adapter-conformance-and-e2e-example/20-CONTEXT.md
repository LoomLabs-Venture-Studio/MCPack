# Phase 20: Adapter conformance and end-to-end example - Context

**Gathered:** 2026-12-11
**Status:** The board answered Q1–Q10 on 2026-12-11 (the "Board answers" table below), after an independent review of the questions (D-20-23). The board signed the contracts draft (`20-CONTRACTS-DRAFT.md`, D-20-03) on 2026-12-11, as written (plan 20-01). Next: the PLAN.md files for 20-05 to 20-16. Wave 1's code plans (20-02, 20-03, 20-04) are merged into the phase branch.
**Source:** `20-RESEARCH.md` (this folder), ADR-001 to ADR-004 (`../16-sdk2-identity-spike/`), `19-PHASE-GATE.md` (the ADR change log items 20–139, the board's decisions of 2026-12-10/11, the Phase 20 carry list), `18-CONTEXT.md` (change-log items 1–19), `19-FORMAT-DRAFT.md`, STATE.md, and the code at `main` 1d5a611.

**How to read the labels.** Decisions here are **D-20-01** onward; D-19-nn and D-18-nn are earlier phases'. "Carry n" is item n of `19-PHASE-GATE.md`'s Phase 20 carry list; "item n" without "carry" is ADR change-log item n. Check IDs (D1, F1, I1, O1, S1, C1, R1, X1, …) are the conformance checks in `20-RESEARCH.md` §2.2; A–J are the example's API findings in §3.3. Proposed test families: **CF** conformance suite, **E2E** the example, **CT** contracts and the drift test, **IG** ingress refusals, **ID** identity limits. Status values: **PROPOSED (CTO)**, a technical choice the CTO can accept; **BOARD**, a choice the board must make (questions below); **Decided (board, date)**.

<domain>
## Phase Boundary

**Goal (ROADMAP.md):** anyone can plug in their own engine and sink and prove they behave, and the whole flow is shown end to end without credentials.

**In scope:**
- The conformance suite for risk engines, evidence sinks and checkpoint stores, and its run against the references (SC1).
- The credential-free end-to-end example in CI, with the optional Stripe test-mode check as a manual runbook (SC2).
- ADR-004 v1, readable by adapter authors, with revision sections in ADR-001/002/003 (SC3).
- The carry items the contract, the suite or the example need, and those that must be settled before Phase 21 freezes ADR-004 (`20-RESEARCH.md` §5, "Phase 20" rows).

**Out of scope:** the response hook, watch-only mode, cross-tool rules, the invariant properties and the separate-OS-user check (Phase 21; Phase 20 only fixes their shapes, marked provisional); write-path performance work and other hardening (Phase 22); several upstreams, cluster mode, named pipes, direct TLS (after 2.0).
</domain>

<decisions>
## Implementation Decisions (draft)

| ID | Decision | Status | Source |
|---|---|---|---|
| D-20-01 | **How Phase 20 runs.** Planned by hand in the usual layout (RESEARCH, CONTEXT, PLAN-OUTLINE, PLAN files, PLAN-CHECK, SUMMARY files); GSD commands are not used. Like Phase 19: plan branches merge into the phase branch without asking; the phase PR's merge into `main` stops for the board; Slack DM for blockers and milestones; the standing stop list (destructive actions, a new dependency, a missed latency limit, a change to signed-off formats or decisions, npm publish) | **Decided (board, 2026-12-11)** | Board |
| D-20-02 | **Scope.** The carry triage in `20-RESEARCH.md` §5: Phase 20 takes carry 5, 7, 8, 9, 11 (validation rule and confirmation fix), 12 (where already touched), 14 (scope cap and surrogate check), 17, 18, 21, 22, 24 (R-4), 25, 26, 27, 28, 29, and STATE's S1–S3; 13 (a) and 23 (Q5, approved); carry 30 designed only (Q7). The moves are Q8's as answered | **Decided (board, 2026-12-11)** | RESEARCH §5; Q5, Q7, Q8 |
| D-20-03 | **Contracts draft first** (`20-CONTRACTS-DRAFT.md`, written by the CTO after the board's answers, signed in plan 20-01, like 19-02's format draft). It covers: the v1 sections for `RiskEngine`, `EvidenceSink` and `CheckpointStore`; the conformance properties with their required and advisory levels; evidence ordering (Q5); `Checkpoint`'s forward-compatibility rule (carry 11); the public API additions with signatures (Q1, Q3); the ingress refusal texts (D-20-17); the scope limits (Q4g); the stability marks (D-20-12) | **Decided (board, 2026-12-11)**: directions in Q1–Q6; the draft signed off as written in 20-01 after two independent review rounds | 19-02 precedent; RESEARCH §6 |
| D-20-04 | **The conformance checks** are those of RESEARCH §2.2: determinism D1–D4, fail-closed F1–F4, S1–S3 and X1–X4, idempotent acknowledgement I1–I5, ordering O1–O2, draining, compare-and-append C1–C5, read-back R1–R4. D4, F4 and every latency figure are advisory; the rest are required. C5 across instances is required only of stores that declare several appenders (Q2) | PROPOSED (CTO) | RESEARCH §2.2 |
| D-20-05 | **The suite judges adapters with core's own code**: the real engine guard (`runEngine`), drain, buffer, record chain and checkpoint rule, embedded in the suite and not made public. Zero runtime dependencies (a seeded generator, as RE-5 uses). Every duration timed with `performance.now`; checks that patch `Date.now` run serially. Drain timings are injectable so the suite runs in seconds | PROPOSED (CTO) | RESEARCH §2.3–2.4; WSL2 clock |
| D-20-06 | **A record generator in `src/`.** The chained-record builder in `test/support/journal-builder.ts` moves into `src/` and is reachable only through the suite (`sampleEvidenceRecords`) | PROPOSED (CTO) | RESEARCH §2.4 |
| D-20-07 | **The suite is versioned** (`suiteVersion: 1`, `contracts: 'adr004-v1'`). Phase 21 raises it when `evaluateResponse` and watch-mode records are added | PROPOSED (CTO) | RESEARCH §7 |
| D-20-08 | **The example** (`examples/e2e/`): proxy mode with a separate counting upstream (`.mjs`, started with `process.execPath`, not `npx`); the ledger counts every delivery with its exact `arguments` and `_meta`, so Phase 21's watch-mode byte comparison can reuse it; stdio with a static principal (role `agent`) and the developer approver (role `finance`); approval through `createApproverClient`; a checked-in manifest with its hash as a literal; the auditor runs `verifyEvidenceChain` and `mcpack journal verify`. The example imports the library by its own package name (`@llvs/mcpack`, which resolves to `dist`), and a guard test in `npm test` allows only `node:*`, `@modelcontextprotocol/*` and the package entry in `examples/**` | PROPOSED (CTO) | RESEARCH §3 |
| D-20-09 | **No HTTP variant of the example in Phase 20** (finding I: a credential-free HTTP run needs the test-only identity kit). Logged for later | PROPOSED (CTO) | RESEARCH §3.3 |
| D-20-10 | **The Stripe check stays manual**: the same driver with `--upstream stripe`, refusing anything but a test-mode key, with a runbook. It checks the gate's at-most-once only (`@stripe/mcp` doesn't pass MCPack's idempotency key on to Stripe); the counting upstream stays the CI proof | PROPOSED (CTO) | REQ-v2-e2e-example; RESEARCH §3.5 |
| D-20-11 | **Where ADR-004 v1 lives.** The full v1 text in `docs/contracts.md` ("Adapter contracts" in the nav): planning folders are removed when a milestone closes (the planning-files rule), so the contract adapter authors rely on must live outside `.planning/`. This folder keeps the history (the change log's dispositions, Appendices A–C) and a pointer. `src/contracts.ts` stays the source of truth, with `test/contracts.test.ts` checking the docs page's code blocks against it. v0 stays with a "superseded" banner. ADR-001/002/003 get "Revision (Phase 20)" sections, which take most of items 27–118, and ADR-001's RT-20 is rewritten for D-18-51 | PROPOSED (CTO); "published" **Decided (board, 2026-12-11; Q9)** | RESEARCH §4.1; D-20-23 |
| D-20-12 | **Stability marks** [PUBLIC, STABLE], [DOCUMENTED], [INTERNAL] (from `19-FORMAT-DRAFT.md`). v0's `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` become [INTERNAL] (state records, none exported); the public views are `HoldView`, `PlanView` and `DeadLetterView` | PROPOSED (CTO) | RESEARCH §4.2 |
| D-20-13 | **Format versions don't follow the ADR's revision.** `v: 0` stays on `EvidenceRecord`, `HoldStatement`, `SignedAction`, `HoldEvent` and `Checkpoint`, and the approver routes stay `/v0/`, for 2.0.0 | PROPOSED (CTO) | ADR-004 v0 line 141 |
| D-20-14 | **Change-log disposition.** Duplicate entries merged (22/53/60/82/139(a); 25/83/139(b); 19/30/43/110–115; 3/23/120; 6/17); superseded ones recorded as such (9, 11, 81's timing, 18-S1); every item placed in Appendix A; every breaking change on unreleased `main` in Appendix B for Phase 22's migration guide | PROPOSED (CTO) | RESEARCH §4.3 |
| D-20-15 | **Phase 21's shapes, provisional in v1**: the response hook (`ResponseContext`, timeout and throw rules, the per-principal drift score and reach on `CallContext`, data-class labels); watch-mode evidence ("would have denied", D9's watch `gap` record, whether watch mode charges quotas); what the separate-OS-user check reports; the cross-tool-rules interface name. Freeze rule: Phase 21 changes only the status and the provisional sections | PROPOSED (CTO) | RESEARCH §4.5 |
| D-20-16 | **One canonicaliser** (carry 8): `canonicalise` and the journal's `canonicalJson` become one function. A differential property test must show identical bytes for every input both accept today, so no stored hash or keyed digest changes; where they disagree (`undefined` members, array holes, class instances), the stricter refusal wins. Startup messages name the field holding a lone surrogate | PROPOSED (CTO) | RESEARCH §5 |
| D-20-17 | **Descriptive ingress refusals** (carry 25). Direction decided by the board on 2026-12-10: a raw-scan refusal says what was refused and echoes the request's JSON-RPC `id` and a decision ID. Proposed rule: one fixed text per refusal class; the `id` is echoed only when the message parsed as JSON-RPC and the `id` is a number or a string of at most 128 bytes with no control, invisible or BiDi characters, otherwise `null`; no other input byte is ever echoed. The texts are signed in 20-01. With it, MCPack's transports record the negotiated protocol version, so the MRTR guard stops reading the SDK's deprecated method (S3) | Direction **Decided (board, 2026-12-10)**; texts BOARD in 20-01 | `19-PHASE-GATE.md` board item 8; `src/transport/ingress.ts:45-84` |
| D-20-18 | **Duty fixes** (carry 27, 29, 24's R-4): an immediate re-read of the fence when a fenced commit is refused, so the fence is renewed at once and the warning is exact; the sweep stop's wait settles at its bound at shutdown (R-1); `epochCurrent` compares epoch and writer, like `retry()` and the beat. With 22: `readSink` returns MCPack's own file sink as it is; the drain sets `wasSending` after `beforeSending()` (R-4), so a failed reopen is retried | PROPOSED (CTO) | Carry 22, 24, 27, 29 |
| D-20-19 | **Checkpoint residuals** (carry 21, 11): a store whose latest checkpoint is exactly the earlier snapshot's replaced head counts as anchored, in both `settleKept` and `checkBeforeJournal`; a compaction made while the store is away carries the last known anchor; a copy that skips startup's extend still writes a given `enableCheckpointsAtSeq` confirmation. If any of this needs a change to a signed record, the plan stops for the board | PROPOSED (CTO) | Carry 11, 21 |
| D-20-20 | **The judged latency run at close**, on the board machine (Node 22.23.3, idle), because per-call code changes (canonicaliser, ingress, principal checks). Limits unchanged (D-18-47, D-19-08) | PROPOSED (CTO) | Standing stop list |
| D-20-21 | **Independent reviews** (the board's standing preference): Gemini (Neon) in an isolated clone, then a fresh Claude reviewer, on the contracts draft before sign-off and on the phase before the merge into `main`; at most 3 rounds each | PROPOSED (CTO) | Board preference (Phase 19) |
| D-20-22 | **MCP tasks for held calls: revisit check at Phase 20's start** (`.planning/MCP-TASKS-FOR-HOLDS.md`). `@modelcontextprotocol/server` 2.5.0 (2026-12-08) adds an experimental `ServerExtension` mechanism and a skills extension, but no tasks runtime; no other trigger has fired. Stays deferred; the extension mechanism is the likely route. Next check at Phase 20's close | PROPOSED (CTO) | STATE.md "Later" |
| D-20-23 | **Independent review of Q1–Q10** (Gemini Neon, isolated clone of `main` 1d5a611, not shown the CTO's recommendations; 2026-12-11). It agreed on Q1–Q6, Q9 and Q10; the board took its position on Q4g (a total cap), Q7 (build after 2.0) and Q8 (items 2 and 3 only if needed). Findings the CTO confirmed in the code, folded into plans: (1) a late tool error after `handler_timeout` raises a second `hold.uncertain` event (`src/holds/hold-store.ts`: the I-2 early return covers only `late: false`) → 20-08, test first; (2) the reference checkpoint store accepts a checkpoint naming another deployment, and its `append` skips `checkpointProblem` → 20-09; (3) `closeJournal` stops the duties before the drain, so `destroy()`'s final drain needs the order changed → 20-11; (4) ADR-004 v1 must live outside `.planning/` → D-20-11; (5) W7-L1 (raw `TypeError`s on bad config shapes) was missing from the triage → Phase 22; (6) `manifest pins` can inspect only a stdio upstream, so build and wrap mode need a code helper → 20-12; (7) `createApproverClient({ journal })` resolves the socket at its first send, since the fallback lookup is async → 20-11; (8) CI runs `npx --no-install tsx` once `tsx` is pinned → 20-13. The answers are archived outside the repository | **Decided (CTO); board answers 2026-12-11** | Board preference (Phase 19) |

### Claude's Discretion
- File layout within `src/` for the suite (for example `src/conformance/`), the check IDs' exact names, and the report's formatting.
- The example's tool names, amounts and wording, and the walkthrough's structure.
- The order of plans touching `src/serve.ts`, fixed in `20-PLAN-OUTLINE.md`.
</decisions>

<canonical_refs>
## Canonical References
- `.planning/ROADMAP.md` Phase 20; `.planning/REQUIREMENTS.md` REQ-v2-conformance-suite, REQ-v2-e2e-example, REQ-v2-adr004-v1.
- `../16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md` and ADR-001/002/003.
- `../18-gate-pipeline-and-declared-plans/18-CONTEXT.md` (change-log items 1–19), `18-PHASE-GATE.md`.
- `../19-sealed-policy-shared-journal-evidence/19-PHASE-GATE.md` (items 20–139; board decisions; the carry lists), `19-FORMAT-DRAFT.md` (signed formats), `19-17-SUMMARY.md` (O-3, O-4).
- Code: `src/contracts.ts`, `src/index.ts`, `src/engine/`, `src/evidence/`, `src/serve.ts`, `src/transport/ingress.ts`, `test/harness/rc19-*.ts`, `test/support/journal-builder.ts`, `test/support/store-contract.ts`.
</canonical_refs>

<deferred>
## Deferred Ideas
- A credential-free HTTP example (finding I), once a public local issuer exists.
- `verifyJournal` as a library export (finding D); the `mcpack journal verify --json` output is the interface for now.
- Configurable hash method end to end (carry 4), plan revoke (carry 6), `checkpoints.jsonl` rotation (carry 11), incremental compaction (carry 1): see Q4 and Q8.
- An evidence-ledger sink and a remote checkpoint store as a separate package: the suite's first outside adapter (Q7).
</deferred>

## Board-visible items

Each needs the board's explicit OK; most are signed together with the contracts draft in 20-01.
1. **New public API:** the `./conformance` subpath export (Q1) and the additions from the example (Q3), including `destroy()` returning a promise.
2. **Contract changes on unreleased `main`** (Q4): `StateStore` internal, the `quotaKey` rename, the evidence vocabulary's stability, SHA-384 only in 2.0, the scope limits. Each is listed in Appendix B.
3. **Evidence format changes** (Q5): record order for a run on approval; the tool-error flag's shape; the `uncertain` evidence-only record.
4. **Ingress refusal texts** (D-20-17).
5. **Metrics** (Q6).
6. **CI additions and a dev dependency** (Q10).
7. **ADR-004 v1 itself**, at the close.

## Board answers (2026-12-11)

The board approved the combined position below (the CTO's recommendations, revised after the independent review, D-20-23). The questions as asked follow it, for the record; where an answer differs from the recommendation printed with its question, this table wins.

| Q | Decided |
|---|---|
| 1 | The suite ships in core as the subpath export `@llvs/mcpack/conformance`: functions returning a report, no test runner, no dependency |
| 2 | The file sink's store is the reference, declared single-appender; stores declaring several appenders (`location: 'remote'`) must pass cross-appender atomicity and keep deployments apart. The reference store itself refuses a malformed checkpoint and one naming another deployment |
| 3 | All six helpers: A `destroy()` returning a promise (bounded final drain), B `mcpack manifest pins` (plus a code helper for build and wrap mode), C `mcpack keys init`, E `readFileSinkRecords(dir)`, G `createApproverClient({ journal })`, H `listener.whenActive()`. Not D (`verifyJournal`) or I (credential-free HTTP) |
| 4 | a `StateStore` [INTERNAL] in 2.0; b rename `budgetKey` to `quotaKey` now, with a read fallback; c record shapes [PUBLIC, STABLE], rule IDs and fact names [DOCUMENTED], 2.x may add but never rename or remove; d 2.0 writes SHA-384 only, other methods verify only; e drop the self-approval wording, self-approval stays off; f plan revoke in 2.1; g **at most 128 scopes, each at most 256 UTF-8 bytes, at most 4,096 bytes in total**, for verified tokens and custom resolvers alike; over the limit is refused, never truncated |
| 5 | a `approval` before `authorized`, built in Phase 20; b the tool-error flag's shape decided in 20-01, built in Phase 21 with the response hook; c a late tool error after `copy_died` kept as an evidence-only `uncertain` record, built in Phase 20, with the duplicate `hold.uncertain` event fixed (D-20-23 (1)) |
| 6 | Public: `clock.recordsLost` and fence refusals per duty. Compaction's lock hold stays internal |
| 7 | **Carry 30 is designed in Phase 20 (the ADR-001 revision) and built after 2.0, together with incremental compaction (carry 1).** 2.0.0 keeps the documented limit: sealed raw data in the kept file can outlive its deadline while the sink is down. The ledger sink and a remote checkpoint store become a separate package once the suite exists |
| 8 | As listed below, except items 2 and 3: done in Phase 22 only if Phase 21's response hook erodes the latency margin, otherwise after 2.0 |
| 9 | Published means on `main`, in `docs/contracts.md` (D-20-11); the docs site follows at the 2.0.0 release |
| 10 | A new `e2e-example` CI job on Linux and macOS; `tsx` pinned as an exact dev dependency (approved), and CI's `npx tsx` steps run `npx --no-install tsx` |

## The questions as asked

Each has options, a recommendation and its consequences. Q1–Q5 shape the contracts draft; Q6–Q10 shape single plans or the scope.

### Q1. How does the conformance suite ship?

**Why it matters.** An adapter author (say, a team writing a sink that sends evidence to their SIEM) needs to run the suite in their own CI. A fair suite uses MCPack's real drain and engine guard, which are internal today.

| Option | What it means | Consequence |
|---|---|---|
| **(a) A subpath export, `@llvs/mcpack/conformance`** | Functions that run the checks and return a report; no test runner needed | Judges adapters with core's real code without making it public; zero dependencies; new public API under 2.0 semver |
| (b) A separate package | `@llvs/mcpack-conformance` | Core must export its internals (a bigger surface than (a)), or the package copies them and drifts; a new package |
| (c) Vitest helpers | Like the repo's own store contract suite | Forces adapter authors onto Vitest; can't ship in core without a dependency |

**Recommendation: (a).**

### Q2. What is "the reference checkpoint store", and what must stores guarantee?

**Why it matters.** ROADMAP SC1 names "the reference checkpoint store". Two exist: the file sink's local store (public) and a memory store in the tests (the board dropped it from the exports on 2026-12-09). The file store's compare-and-append is safe within one process, and only one copy appends at a time (the drain duty), but two processes appending at once could both succeed.

| Option | What it means | Consequence |
|---|---|---|
| **(a) The file sink's store, declared single-appender** | The suite skips cross-instance atomicity for stores that declare one appender; `remote` stores must pass it and must keep deployments apart | Matches how it runs in production; the contract states the precondition |
| (b) (a), plus a cross-process lock on the file store | It passes the full check | More code for no production benefit |
| (c) The memory store, exported again | A simple reference | Reverses the 2026-12-09 decision; not a real store |

**Recommendation: (a).**

### Q3. Which public helpers does the example justify?

**Why it matters.** Writing the example on the public API only hit ten rough edges (`20-RESEARCH.md` §3.3). Without fixes the example still works, but it teaches users workarounds such as copying tool pins out of an error message.

| Proposal | Shape | Recommended |
|---|---|---|
| A | `handle.destroy()` returns a promise that settles after a bounded final drain and the journal's close (carry 5) | Yes |
| B | `mcpack manifest pins`: prints the tool entries for a manifest | Yes |
| C | `mcpack keys init <file>`: writes a key file with the five purposes, mode 0600 | Yes |
| E | `readFileSinkRecords(dir)`: reads the default sink's files in order, dropping a torn last line | Yes |
| G | `createApproverClient({ journal })`: finds the deployment's socket | Yes |
| H | `listener.whenActive()`: settles when this copy serves the approver API | Yes |
| D | Export `verifyJournal` | No: `mcpack journal verify --json` stays the interface |
| I | A credential-free HTTP path | No: later (D-20-09) |

**Options:** (a) all the "Yes" rows; (b) only A, with workarounds documented; (c) A plus the CLI commands (B, C). **Recommendation: (a).** Each is small and additive; after 2.0 they could still be added in a minor release, but the walkthrough would teach the workarounds meanwhile.

### Q4. The contract surface for v1

**Why it matters.** Phase 21 freezes these for 2.0.0. Changing them later is a major version. Each line can be answered separately.

| | Decision | Recommendation | Consequence |
|---|---|---|---|
| 4a | Is `StateStore` (the storage contract) public in 2.0? | **No: [INTERNAL]**, published with cluster mode, the first item after 2.0 | Nobody can plug in their own store in 2.0; we keep freedom to change it |
| 4b | Rename `Principal.budgetKey` to `quotaKey`, matching the board's "quota" vocabulary (D-18-31)? | **Yes, now** | Breaking for unreleased `main` only (custom resolvers; journals with sealed requests get a read fallback); impossible after 2.0 |
| 4c | How stable are evidence rule IDs and fact names (about 120)? SIEMs and approval screens will match on them | **Record shapes [PUBLIC, STABLE]; rule IDs and fact names [DOCUMENTED]: 2.x may add, never rename or remove** | Integrators can rely on them; we can still add |
| 4d | Is the hash method configurable in 2.0? | **No: 2.0 writes SHA-384; other methods verify only; `policyHash` is a fixed SHA-384 identifier.** Configurable later (carry 4) | Narrows ADR-004 decision 9's "may still choose SHA-256" for 2.0; no security loosening; saves threading about 15 call sites |
| 4e | v0 says self-approval happens when "the rulebook allowed", but the rulebook has no such field | **Drop the wording; self-approval stays off** (an internal, default-off option only) | No security loosening |
| 4f | Plan revoke for operators (carry 6) in 2.0? | **No: designed for 2.1** | Operators close a plan only by waiting for it to expire |
| 4g | Limits on a principal's scopes | **At most 64 scopes of at most 256 bytes each**; a token over that is refused; a custom resolver's output bounded the same | A tightening: an identity provider issuing more is refused at the edge |

### Q5. Evidence format changes (signed format, 19-FORMAT-DRAFT §3)

**Why it matters.** The suite checks record order, so the order must be settled before it is written. Auditors read these records.

| | Change | Recommendation |
|---|---|---|
| 5a | A run on approval writes its `approval` record **before** its `authorized` record. Today `authorized` comes first (19-17 O-3: #8 `authorized` at .974, #9 `approval` at .973) | **Yes, build in Phase 20**: the chain then reads in the order things happened |
| 5b | An optional tool-error flag on `completed` records (a tool that answered with `isError`) | **Decide the shape now (`toolError: true`), build in Phase 21** with the response hook, so `completed` changes once |
| 5c | A tool-error result that arrives after the copy that ran it was declared dead becomes an `uncertain` evidence-only record (no hold event) | **Yes, build in Phase 20**: the operator keeps the information |

### Q6. Which operator metrics become public?

All are internal today; `handle.metrics()` is frozen in Phase 21 (D-19-30).

| Option | What it means |
|---|---|
| (a) None | Operators keep the log lines only |
| (b) All three | `clock.recordsLost`, fence refusals per duty, compaction's write-lock hold |
| **(c) `clock.recordsLost` and fence refusals per duty** | Both signal lost evidence or a stopped duty; compaction's hold waits until incremental compaction is decided, since its meaning may change |

**Recommendation: (c).** Adding a field later is a minor release, so deferring costs little.

### Q7. Carry 30 (unacknowledged evidence at compaction) and the evidence-ledger sink

**Why it matters.** The board placed carry 30 in Phase 20, "alongside the evidence-ledger sink work". It lets the raw-data file be deleted on time even when the sink is behind, by restating unacknowledged evidence in the snapshot. It changes the signed snapshot format and compaction's lock hold (judged latency run), and it shares the snapshot writer with incremental compaction (carry 1). The evidence-ledger sink isn't planned in any phase.

| Option | What it means | Consequence |
|---|---|---|
| **(a) Design in Phase 20, build in Phase 22**; the ledger sink and a remote checkpoint store as a separate package once the suite exists | The ADR-001 revision specifies it; Phase 22 builds it before release | 2.0.0 ships with it; the ledger adapter becomes the suite's first outside customer and the first real `remote` store |
| (b) Build in Phase 20 | L, high risk; a signed format change and a judged run in Phase 20 | A longer Phase 20 |
| (c) Design in Phase 20, build after 2.0 with carry 1 | One pass over the snapshot writer | 2.0.0 keeps the documented limit: the raw-data file can outlive its deadline while the sink is down |

**Recommendation: (a).**

### Q8. Other items proposed to move out of Phase 20

| Item | Proposed | Reason |
|---|---|---|
| 2 Encoding CPU; 3 priority lane for approver decisions | Phase 22 (together) | Same flush code, one judged run; today's limits pass. The board had said "Phase 20 or 22" |
| 6 Plan revoke | 2.1 (Q4f) | A new evidence record and approver route; designed in v1 |
| 1 Incremental compaction | Later (with Q7's build if (c)) | Matters only past about 186 MiB of live state |
| 4 Hash method threading | When configurable (Q4d) | — |
| 10, 19, 20, 24 (except R-4), 14's clock items, S4 vague-search fallback, the rest of 12 | Phase 22 | No contract effect; all fail closed |
| 11 rotation, 15 | Later | No user impact in 2.0 |

**Recommendation: accept as listed.**

### Q9. What does "published" mean for ADR-004 v1?

**Why it matters.** The docs site deploys only when a GitHub release is published (board, 2026-12-07), so the site shows 1.1.x until 2.0.0.

| Option | Consequence |
|---|---|
| **(a) On `main`: the ADR and `docs/contracts.md`, readable on GitHub; the site at the 2.0.0 release** | Keeps the 2026-12-07 rule; adapter authors read it on GitHub until release |
| (b) A manual docs deploy now | Reverses the 2026-12-07 rule: the site would show the 2.0 API while `npm i` installs 1.1.1 |

**Recommendation: (a).**

### Q10. CI and a dev dependency

| Option | What it means |
|---|---|
| **(a) A new `e2e-example` job (Linux and macOS); `tsx` pinned as an exact dev dependency** | Easy to read when it fails; CI's 9 `npx tsx` steps stop fetching an unpinned tool |
| (b) A step inside `journal-multi`; `npx tsx` stays unpinned | No new job or dependency; failures harder to read |

The Stripe check stays manual in both (no CI secret). **Recommendation: (a).** `tsx` is a new (dev) dependency, so it needs the board's OK.

## Risks
- **Scope growth.** 30 carry items and about 60 unnumbered contract changes. Mitigation: the triage and Q7/Q8; the contracts draft is the single place where scope can still change before plans are written.
- **Phase 21 changes the contracts again.** Mitigation: provisional sections (D-20-15) and the suite's version (D-20-07).
- **`src/serve.ts` contention.** Six plans touch it. Mitigation: a fixed merge order in the outline.
- **The example's timing across three processes.** Mitigation: bounded polling with generous timeouts, `performance.now`, the upstream started directly so nothing is orphaned.
- **Hash stability in the canonicaliser merge.** Mitigation: the differential test (D-20-16); a byte change in any accepted input stops the plan.
