# Phase 20: Research (adapter conformance and the end-to-end example)

**Date:** 2026-12-11
**Code read at:** `main` 1d5a611 (Phase 19 merged).
**Reads with:** `20-CONTEXT.md` (decisions D-20-nn, board questions Qn) and `20-PLAN-OUTLINE.md`.
**Method:** four read-only research passes (conformance suite, end-to-end example, ADR-004 revision, carry-list triage), checked and merged by the CTO. File and line references are to 1d5a611.

---

## 0. Summary

- **Most of Phase 20 is writing down and proving what Phases 17–19 built.** Almost every ADR-004 change-log item is already built. The work is the contract text, a suite that lets an outside adapter prove it behaves like ours, and one example that shows the whole flow on the public API only.
- **The three adapter interfaces are public as types only.** `RiskEngine` (`src/engine/risk-engine.ts:133-145`), `EvidenceSink` and `CheckpointStore` (`src/evidence/sink.ts:66-106`) are exported from `src/index.ts`. Everything a suite needs to judge them (core's engine guard `runEngine`, the drain, the buffer, the record chain, the checkpoint rule) is internal.
- **The suite should ship inside core, as a subpath export with no test-runner dependency** (`@llvs/mcpack/conformance`), so it can run core's real drain, buffer and guard against an adapter without making them public. That is new public API (board).
- **"The reference checkpoint store" needs a definition.** Two exist: the file sink's local store (public, through `fileEvidenceSink(...).checkpoints`) and `memoryCheckpointStore` (test-only; the board dropped it from the exports on 2026-12-09). No remote store exists. Recommendation: the file sink's store is the reference; the memory store also runs the suite inside the repo.
- **The example should use proxy mode with a separate counting upstream process**, so "one effect at the upstream" is counted by a process the gate doesn't control. `rc19-self-check.ts` already runs most of the flow but uses internals, isn't in CI, and counts inside the gate's own process.
- **Writing the example on the public API only finds ten rough edges** (§3.3, A–J). The two that matter most: `handle.destroy()` returns nothing, so a program can't wait for the journal to close or the sink to catch up (carry item 5); and there is no public way to compute a manifest's tool pins.
- **ADR-004 v1 is larger than the numbered change log suggests.** Items 1–19 are headlines; each Phase 18 summary carries about 60 more contract changes not in the numbered list. Items 20–139 name changes whose text is in the summaries. Most of items 27–118 belong in ADR-001/002/003 revision sections, not ADR-004.
- **"Published for adapter authors" collides with the docs rule.** The docs site deploys only when a GitHub release is published (board, 2026-12-07; `.github/workflows/docs.yml:3-10`). So in Phase 20 "published" means readable on `main`, or a manual deploy of the 2.0 docs before 2.0 is on npm (board).
- **Two contract decisions gate the suite:** where a run on approval's `authorized` record sits relative to its `approval` record (carry 13), and whether `Checkpoint` is validated strictly (carry 11). Both change what "record ordering" and "read-back" assert.

---

## 1. Boundary

**Phase 20 owns** (ROADMAP Phase 20; REQ-v2-conformance-suite, REQ-v2-e2e-example, REQ-v2-adr004-v1):
1. The conformance suite and its run against the reference engine, file sink and checkpoint store (SC1).
2. The credential-free end-to-end example in CI (SC2), and the optional Stripe test-mode check as a manual runbook.
3. ADR-004 v1, revised once from Phases 17–19 and readable by adapter authors (SC3), with revision sections in ADR-001/002/003.
4. The Phase 20 carry list from `19-PHASE-GATE.md` (items 1–30) and STATE.md's Phase 20 bullets, as triaged in §5: what the contract, the suite or the example needs lands here; the rest moves to Phase 22 or later, by the board.

**Phase 20 leaves:**
- Phase 21: the response hook, watch-only mode, cross-tool rules, the invariant properties, the separate-OS-user check and `sameUserCheckReady`, and the ADR-004 freeze. Phase 20 settles the *shapes* Phase 21 will fill (§4.5), marked provisional, so engine and sink authors don't break twice.
- Phase 22: hardening, the migration guide, the 2.0.0 release and the docs deploy that goes with it.

---

## 2. The conformance suite (REQ-v2-conformance-suite, SC1)

### 2.1 Interfaces today

| Adapter | Interface | Exported | Reference | Core's guard |
|---|---|---|---|---|
| Risk engine | `RiskEngine` `{ name, version, evaluateCall(ctx, signal), evaluatePlan?, evaluateResponse? }` (`risk-engine.ts:133-145`); `Decision` :48-57, `CallContext` :80-96, `PlanContext` :113-123 | Types only (`index.ts:98-109`); configured as `MCPackConfig.riskEngine` | `createRuleEngine` (`rule-engine.ts:45`), internal, needs a normalised rulebook | `runEngine` (`risk-engine.ts:278-310`): 5 s timeout; a throw, timeout or malformed output is a deny; a critical hit never allows |
| Evidence sink | `EvidenceSink` `{ name, write(batch, signal) → { ackedThroughSeq }, checkpoints?, close() }` (`sink.ts:100-106`; contract text :80-99) | Type and `fileEvidenceSink` (`index.ts:49-51`) | `fileEvidenceSink` (`file-sink.ts:99`) | Drain (`drain.ts:250`) and buffer (`buffer.ts:184`): ≤ 1 MiB contiguous batches; a throw, timeout or no new acknowledgement is a failure |
| Checkpoint store | `CheckpointStore` `{ location, append(cp, signal) → ok | conflict, latest(signal) }` (`sink.ts:66-78`); `Checkpoint` :40-56 | Type only | File sink's local store (`file-sink.ts:263-356`); `memoryCheckpointStore` in `test/checkpoints.test.ts:102-122` | `appendVerdict` (`checkpoint.ts:112-116`), `checkpointDigest` (:97-100), `checkpointProblem` (:129-147), all internal |

The engine types already differ from ADR-004 v0 (`Limits.measure`, `target[]`, `usedInWindow`). The suite must be written against v1's types, so it lands with or after the revision (§6).

### 2.2 What each property asserts

**Risk engine.** Determinism is the property that matters: a run on approval re-evaluates the stored request with a new `decisionId` and a later `now`, and the approval stands only if the same rule IDs and approver role fire (`src/approvals/run.ts:337-367`, `rules.other_hold`).
- D1: N evaluations of one frozen context, and of a `structuredClone` of it, give deep-equal `{ outcome, scores, rulesFired, hold }`.
- D2: changing only `decisionId` changes nothing else.
- D3: a corpus evaluated shuffled and concurrently gives the same result per context (catches hidden mutable state).
- D4 (advisory, opt-out; it patches a global): with `Date.now` moved +1 h and −3 s, results are identical. Catches engines that read the wall clock, which on the board's WSL2 machine steps back about 2.6 s every 32 s and would turn a valid approval into `rules_changed`.
- F1: every output passes core's output check unchanged (run through the embedded `runEngine`: no `engine.error`, no `engine.timeout`, no `allow` with a critical hit).
- F2: every call settles inside 5 s, timed with `performance.now`; latency reported.
- F3: contexts the author marks "must not allow" never allow (for the rule engine: no rulebook entry, a missing measure `rule-engine.ts:61-63`, wrong-type arguments R1-A-2).
- F4 (advisory): an aborted signal settles promptly and doesn't allow.
- `evaluatePlan` gets the same checks.

**Evidence sink.** The interface has no read path, so ordering and "held once" need an author-supplied `readBack(storage)`.
- Idempotent acknowledgement: I1 the same batch twice acknowledges n; I2 an overlapping batch acknowledges its top; I3 a stale subset still acknowledges the highest held, never lower; I4 a new instance over the same storage, replayed, answers the same and holds each `evidenceSeq` once; I5 the acknowledgement is never above the highest record held.
- Record ordering: O1 read-back is contiguous from 1, ascending, and passes `verifyEvidenceChain`; O2 fixtures include a clock-reset stretch where `ts` goes down, and order still follows `evidenceSeq`.
- Fail-closed: S1 an aborted signal rejects with nothing held; S2 a write aborted partway, then replayed, leaves each record once; S3 with an author fault hook, `write` rejects while storage is down and never acknowledges; a replay after recovery leaves no torn or duplicate record.
- Buffer draining (D9): core's real drain and buffer over an in-memory journal stand-in with a backlog above two batches (about 3 MiB), the first K writes failing and one partial acknowledgement. Asserts: `buffer.bytes` reaches 0; the acknowledgement reaches the head; every batch ≤ 1 MiB and contiguous; read-back is exactly 1..head; each 1 MiB batch acknowledged within `sinkTimeoutMs` (default 10 s; a slower sink never drains, and D9 eventually refuses every gated call). Throughput reported, with the time to drain the 256 MiB default buffer.

**Checkpoint store.**
- Compare-and-append: C1 CK-4's case table as it is (`checkpoints.test.ts:800-814`); C2 `latest` unchanged after every conflict; C3 a fork (extends an older checkpoint) conflicts; C4 a lower `ts` that extends the latest is accepted (`ts` is not in the rule); C5 two concurrent appends extending the same latest: exactly one accepted.
- Authenticated read-back: R1 `latest` returns a value canonically equal (RFC 8785) to what was appended and passing `checkpointProblem`; R2 a fresh instance returns it too; R3 stores opened for two deployments never see each other's checkpoints; R4 with an author hook, wrong credentials make calls reject, not return null.
- Fail-closed: X1 an unreadable store rejects and never answers null (null means empty, and startup would re-anchor the journal); X2 a failed append rejects, never ok; X3 an aborted signal rejects; X4 a torn append is never returned.

**The file sink's store fails C5 across two instances over one directory:** each instance has its own serial queue (`file-sink.ts:161`, `345-356`; "isn't atomic across processes", :24-25). In production the drain duty's lock prevents two appenders. So C5 across instances can only be required of stores that declare several appenders (a contract choice for ADR-004 v1).

### 2.3 How it ships

| Option | For | Against |
|---|---|---|
| **(a) Subpath export `@llvs/mcpack/conformance`** | Embeds the real `runEngine`, drain, buffer, chain and digest without making them public, so adapters are judged against core's actual behaviour; zero runtime dependencies (a seeded generator, as RE-5 uses, instead of fast-check); works with any test runner or a plain script; versioned with ADR-004 | New public API under 2.0 semver; the record generator ships in `dist`; `package.json` exports only `"."` today |
| (b) A separate package | Keeps core's surface smaller on paper | Core must export its internals (a larger surface than (a)) or the package copies them and drifts; a new package and peer-version coupling |
| (c) Vitest helpers (like `test/support/store-contract.ts:52`) | Familiar | Forces adapter authors onto Vitest; breaks zero dependencies if shipped in core |

**Recommendation: (a).** Sketch:

```ts
type Property = 'determinism' | 'fail_closed' | 'record_ordering' | 'idempotent_ack'
  | 'buffer_draining' | 'compare_and_append' | 'read_back';
interface CheckResult { id: string; property: Property; level: 'required' | 'advisory';
  status: 'pass' | 'fail' | 'skip'; message?: string; ms: number }
interface ConformanceReport { suiteVersion: 1; contracts: 'adr004-v1'; subject: string; ok: boolean; results: CheckResult[] }

checkRiskEngine(engine, { contexts?, plans?, mustNotAllow?, repeats?, stubWallClock? }): Promise<ConformanceReport>
checkEvidenceSink(open, { readBack?, fault?, backlogBytes?, sinkTimeoutMs?, singleWriter? }): Promise<ConformanceReport>
checkCheckpointStore(open, { fault?, wrongCredentials?, singleAppender? }): Promise<ConformanceReport>
callContext(partial), sampleEvidenceRecords(n, opts), formatReport(report)
```

In the repo, `test/conformance.test.ts` runs the three reports against the references (plus the memory store) and expects `ok`.

### 2.4 Tests to lift, and limits

- Lift: RE-5 (`test/risk-engine.test.ts:207-224`) → D1; the decision cases and R1-A-2 (:226-339) → the rule engine's F3 corpus; "skips records at or below what it holds, across a reopen" (`evidence-sink.test.ts:396-408`) → I1–I4; the aborted-signal test (:500) → S1; SK-4's chain check (:318-339) → O1; `standInStore` and `drainOf` (:609-659) and the drain tests (:662, :681) → draining; D9-2's recovery tail (`test/d9.test.ts:231-237`); CK-4's table → C1; `evidence-sink.test.ts:600-604` and `checkpoints.test.ts:829-839` → X1.
- Stay as core integration tests: RE-1 to RE-4 and R1-A-10 (they test core's guard), SK-1 to SK-3 and D9-1 to D9-4 (they need `assemble`'s internal I/O settings).
- Needed in `src/`: a public generator of valid chained records (today `test/support/journal-builder.ts`), and drain timings injectable by the suite so it runs fast.
- Limits: ordering and "held once" checks are only as strong as the author's `readBack`; without fault hooks, fail-closed coverage for sinks and stores is limited to aborted signals; the suite checks read-back after a reopen, not durability across a power loss (it can't prove an adapter `fsync`s before acknowledging); the `Date.now` checks must run serially.

---

## 3. The end-to-end example (REQ-v2-e2e-example, SC2)

### 3.1 What exists

- `test/harness/rc19-self-check.ts` run A with `rc19-server.ts` covers plan → hold → `mcpack-approve` → check-back → one run (`runs.jsonl`, A17) → `mcpack journal verify` and `verifyEvidenceChain` (A29/A31). But it is not in CI, is Linux-only (`/proc`), counts inside the gate's own build-mode handlers (rc19-server.ts:597-641), imports internals (`assemble`, `startAssembled`, `KEY_PURPOSES`, `manifestToolEntry`, `loadManifest`, `journalApproverSocketPath`, `runMcpackCli`, `inspectJournal`; rc19-server.ts:106-125), and is mostly about several copies.
- `test/proxy.test.ts:533-606` (RA-11) proxies to a real stdio upstream that logs its calls, but uses the test-only memory store and approves in process.
- `test/support/proxy-sdk-upstream.mjs` (27 lines, a real SDK 2.x server) is the natural base for a counting upstream.

### 3.2 Which mode

| | Build (counting handler) | **Proxy (counting stdio upstream)** | Wrap |
|---|---|---|---|
| "One effect at the upstream" | Weak: same process as the gate | **Strong**: a separate process keeps its own ledger | Medium |
| Shows forwarding (canonical arguments, `_meta` idempotency key on the wire) | `ctx.idempotencyKey` only | **Yes** | In process |
| Stripe by swapping the upstream | Needs a Stripe handler (a dependency) | **Swap the command** | No |

**Recommendation: proxy mode**, with the upstream started as `process.execPath upstream.mjs` (not `npx`, which forks and can orphan its child; docs/proxy.md). The ledger counts **deliveries** (every `tools/call` received, with the exact `arguments` and `_meta` bytes), not deduplicated effects, so the upstream's own idempotency can't hide a second run, and so Phase 21's watch-mode byte comparison (ROADMAP Phase 21 SC1) can reuse it.

### 3.3 Configuration on the public API, and the rough edges

Minimal deployment: `createMCPackProxy` with roles `agent` and `finance`; one stdio upstream; `fileKeyProvider` (mode 0600, five purposes, distinct 32-byte keys); a checked-in `manifest.json` (absolute path; rulebook inside, since inline rulebooks are refused outside tests) with its hash as a literal; `journal.dir` under a temp directory (default file sink); a static principal with role `agent` on stdio; `developerApprover` with role `finance`; `createApproverListener()`.

Rulebook: `issue_refund` needs a plan, measure `/amount` (cents), target `/invoice_id`, hold at 10,000 for `finance` (fires `hold.threshold`); `lookup_invoice` needs no plan; `planCaps['*']` approves the agent's plan by rule.

Rough edges found by writing it on the public API only (input to ADR-004 v1 and to D-20 decisions):

| | Finding | Today's workaround |
|---|---|---|
| A | `destroy(): void` (`src/types.ts:574`) does `void journal?.close()` (`serve.ts:849`); no final drain (carry 5) | Poll `handle.metrics().evidence` until acknowledged equals head, then destroy and let the process exit |
| B | No public way to compute tool pins (`manifestToolEntry`, `manifest.ts:523`, is internal) | Start with `"tools": []` and copy entries out of the refusal text |
| C | No key-generation helper or documented recipe (`KEY_PURPOSES` internal) | Hand-written in the example |
| D | Journal verification is CLI only (`verifyJournal` internal; its JSON type unexported); inside the repo `npx mcpack` would fetch 1.1.1, which has no bin | `node dist/bin/mcpack.js` after a build |
| E | No reader for the sink's files | Glob, sort, drop a torn last line by hand (as rc19-server.ts:1301-1314) |
| F | `verifyEvidenceChain` needs the hash setting from the caller; the algorithm isn't visible publicly (carry 4) | Derive key IDs from the key file; assume SHA-384 |
| G | Finding the approver socket from another process (`journalApproverSocketPath` internal; no `{ journal }` option on `createApproverClient`) | Pass `listener.address.socketPath` along |
| H | No readiness signal for the listener (`active` is a getter only) | Retry on `network`/`unsafe_socket` until bound |
| I | HTTP without credentials isn't possible on the public API (needs an SDK `OAuthTokenVerifier`, trusted issuers, a verified approver token; the only local issuer is the test-only identity kit) | Stdio only in Phase 20 |
| J | The developer approver's principal exists only behind the listener | Fits "through the approver API"; documented for adapter authors |

### 3.4 How the run is driven

Processes: `run.ts` (agent, approver, auditor) → `gate.ts` (started by the SDK's `StdioClientTransport`, as a client would) → `counting-upstream.mjs` (started by the gate).

- Agent (SDK 2.x `Client`): `tools/list` gives three tools; `search_tools`; a call without a plan gets `PLAN_REQUIRED`; `declare_intent` gives a `plan_handle`; a 2,500-cent refund runs; a 25,000-cent refund is held (`{ status: 'held', hold_id }`, ledger unchanged); an early check-back is still held.
- Approver: `createApproverClient({ socketPath, token })`: `listHolds({ status: 'pending' })` → `getHold` (facts, `requestDisplay`) → `decide(approve, statementDigest)` → `executing`; a second `decide` → `already_decided`; optionally two concurrent approvals → exactly one `ok`. The `mcpack-approve` commands are shown in the docs (already tested by rc19 and `cli-approve.test.ts`).
- Exactly once: the agent polls the check-back (`{ hold_id }`) until the stored result returns, then repeats it directly and through `call_tool`. The ledger shows exactly one delivery for the held invoice, `_meta` with only `mcpack/idempotency-key` and `mcpack/execution-id`, canonical arguments, and no `_meta` on the direct call. A self-test proves the ledger checker fails on a duplicated delivery.
- Evidence: after `client.close()` the gate waits for the drain, then stops. The auditor runs `verifyEvidenceChain` over the sink's records and checks the records (`plan`, `held` with `hold.threshold`, `denied` with `hold.check_back`, `approval` with `approverKind: 'static'` and `selfApproval: false`, `authorized` and `completed` with the `holdId`), then `mcpack journal verify --json --checkpoints …` expecting no damage, no divergence, and the sink's last `evidenceSeq` equal to the journal's.

### 3.5 Platform, time, CI, Stripe

- POSIX only (journal, Unix socket, `fileKeyProvider`); on native Windows the script refuses and points to WSL. macOS's long temp path is covered by reading `listener.address.socketPath`.
- About 10–25 s for the example; 2–3 min for a CI job including `npm ci` and the build.
- CI: a new `e2e-example` job (ubuntu-24.04, optional macos-15 leg), or a step in `journal-multi` (cheaper, harder to read on failure). Plus a guard test in `npm test` that `examples/**` imports only `node:*`, `@modelcontextprotocol/*` and the package entry, which enforces "public API only" mechanically.
- Stripe: the same driver with `--upstream stripe` and a scenario object (upstream entry, manifest, plan, held call, effect counting). Needs a test-mode key (refuse anything but `sk_test_`/`rk_test_`), the pinned `@stripe/mcp` 0.3.1 already used by the harness, `env: ['STRIPE_SECRET_KEY', 'HOME']`, a manifest generated at run time (Stripe's surface changes; finding B), and counting by listing refunds on a test PaymentIntent created with `fetch`. `@stripe/mcp` doesn't map MCPack's idempotency key to Stripe's `Idempotency-Key`, so this checks the gate's at-most-once only; the counting upstream stays the CI proof.

Layout: `examples/e2e/{counting-upstream.mjs, manifest.json, gate.ts, run.ts}`; an `example:e2e` npm script; `docs/walkthrough.md` with a nav entry and a README link (keeping `cmp README.md docs/docs.md` passing); the guard and ledger-checker tests; the CI job. Size M (2–3 days), +1 day for the Stripe runbook.

---

## 4. ADR-004 v1 (REQ-v2-adr004-v1, SC3)

### 4.1 Where it lives

- The ADR: `.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-interface-contracts-v1.md`, with the decision history. v0 stays, with a "superseded by v1" banner.
- The adapter guide: `docs/contracts.md` ("Adapter contracts" in the nav), the contract without the history.
- The source of truth: `src/contracts.ts`. `test/contracts.test.ts:12-29,69-73` already requires the ADR's code block to match it word for word; point it at v1 and check the docs page's block too.
- ADR-001/002/003 get "Revision (Phase 20)" sections, as they already carry revision sections (`ADR-001:494-531`). Most of items 27–118 (journal format, locks, recovery, latency method, duties, compaction) belong there.

### 4.2 Proposed sections

§0 status, change policy and stability marks ([PUBLIC, STABLE], [DOCUMENTED], [INTERNAL], from `19-FORMAT-DRAFT.md:6-12`), and what Phase 21's freeze may still change · §1 contract map · §2 identity · §3 pipeline and `RiskEngine` · §4 wire surface (reserved tools and arguments, fixed texts, ingress refusals, `holdPrompt`) · §5 plans, targets, quotas (engine-visible views; the rulebook by reference to manifest v1) · §6 holds, approvals, dead letters · §7 approver API and listener · §8 hold events and webhooks · §9 evidence (union, profiles, vocabulary, ordering, sink, checkpoint, `verifyEvidenceChain`, D9 as a sink sees it) · §10 hashes, keys, sealing · §11 state store · §12 configuration by reference · §13 operational surface (`metrics()`, operator lines, CLI exit codes) · §14 limits · §15 not in v1 · §16 decisions and consequences · Appendix A change-log disposition · Appendix B v0 → v1 type diff and the running breaking-change list (feeds Phase 22's migration guide) · Appendix C ADR-001/002/003 amendments.

### 4.3 Change-log disposition (summary)

Categories: **A** built, document only; **B** needs a decision; **C** overlaps another item; **D** superseded. The full table goes into Appendix A.

- **A, by far the majority:** 1, 2, 3/23/120, 5, 6/17, 8, 10, 12–15, 19 (one clause D), 21/123/128, 22/53/60/82/139(a), 24/51/59/67, 25/83/139(b), 27–37, 39–50, 52–58, 61, 63–65, 68–92, 95–119, 121–138, and the unnumbered Phase 18 summary items (18-S2 to 18-S6, 18-S9).
- **B:** 4/18 (rulebook in the ADR or by reference), 7 and 18-S5 (stability of about 120 rule IDs and fact names), 16's last rename (`budgetKey` → `quotaKey` was never applied: `src/contracts.ts:30`, about 30 references in `src/`, 29 test and docs files), 20/45 (`StateStore` public or internal), 26/38 (`policyHash` as fixed SHA-384), 66 (`Checkpoint` forward compatibility), 94 (hash method configurable in 2.0 or not).
- **C (merge):** 22/53/60/82/139(a) one sink contract; 25/83/139(b) one listener topic; 30/43/110–115 with 19 one gate-time rule (rewrite ADR-001 RT-20 for D-18-51, `ADR-001:186`, `:432`, `:526`); 42/131 overlap carry 8 (one canonicaliser); 18-S3 contradicts `v0:450` (`PlanResult.denied` is text, not an object).
- **D:** 9 and 18-S1 (absorbed by 20); 11 (`hold.targetPattern`, never shipped); 81's "about 20 s" (replaced by 136).
- **Not ADR material:** 18-S8 (MR-4: record the negotiated protocol version in MCPack's own transports; a code carry, `src/gate.ts:1216`).
- Unclear: 47 ("as built", no contract effect) and 128's "shape levels" (defined only in `19-FIX-evidence-shape-SUMMARY.md:10`).

Code facts found on the way: `Outcome` is declared twice (`src/state/store.ts:41`, `src/engine/risk-engine.ts:22`); `ExecutionRecord` twice (`src/approvals/dead-letter.ts:108`, `src/holds/hold-store.ts:242`); `HashAlg`/`Digest`/`KeyedDigest` in both `src/crypto/digest.ts:20-27` and `src/state/store.ts:16-37`; the comment at `src/contracts.ts:92` names `RESERVED_ARGS`, but the constant is `RESERVED_ARGUMENTS` (`src/canonical.ts:84`). v0's `ApprovalEvidence.selfApproval` says "the rulebook allowed", but the signed rulebook has no such field (only the internal, default-off `selfApprovalRoles`, `src/gate.ts:272`).

### 4.4 The metrics proposals (board review list item 11)

All internal today; `src/metrics.ts:25-26` lets later minor releases add optional fields; D-19-30 freezes the `metrics()` shape with ADR-004 in Phase 21.
1. `clock.recordsLost`: clock evidence records the store refused twice (internal as `gate.clockMetrics().recordsLost`).
2. Compaction's write-lock hold (internal as `journalMetrics().exclusive { holds, maxHoldMs, maxLockWaitMs }`); its meaning changes if incremental compaction (carry 1) lands.
3. Fence refusals per duty (carry 28; not counted anywhere today).

Options: (a) keep all internal; (b) expose all three; **(c) expose 1 and 3 (both signal lost evidence or a stopped duty), defer 2 until incremental compaction is decided.**

### 4.5 Phase 21 shapes to settle now, marked provisional

1. The response hook: a `ResponseContext` with a bounded projection of the result, its timeout and throw rules; the per-principal drift score and "reach" on `CallContext`; data-class labels on tool rules.
2. Watch-mode evidence: how a record shows "would have denied", D9's watch branch `gap` record (item 62), whether watch mode charges quotas. The suite checks record shape and ordering, so changing these in Phase 21 would touch every sink and the suite.
3. What the separate-OS-user check reports: the writer-record field, the metric, the log line.
4. The cross-tool-rules adapter's name and shape (REQ-v2-cross-tool-rules).
5. Freeze mechanics: Phase 21 changes only the status and the provisional sections; after 2.0 minor releases may add optional fields.

### 4.6 Size

Minimal (ADR-004 v1 text L; ADR-001/002/003 sections M; the contract move into `src/contracts.ts` M; test and docs S; scope limits S; provisional Phase 21 types S–M): about 13–16 engineer-days. With the `quotaKey` rename (M), hash-method threading (M) and the metrics: about 18–21.

---

## 5. Carry-list triage

Three rules drive it:
1. **Contract changes land in Phase 20.** Phase 21 freezes ADR-004 for 2.0.0, so anything that changes a public contract is decided here and preferably built here. Phase 22 takes only work that leaves the contracts alone.
2. **Phase 20 stays off the durable write path where it can.** Then the judged latency run at close is a check, not a risk; the write-path work (encoding CPU, the priority lane) moves to Phase 22, which needs a judged run anyway (REQ-v2-perf-verify).
3. **Board-assigned items that would change a signed format or a security property are not moved silently**: each is a board question (`20-CONTEXT.md`).

Size S ≈ 1 engineer-day, M ≈ 2–3, L ≈ 4–6. "Path / format" marks the durable path's latency (judged run) or a signed-off format (board stop).

| # | Item | Size / risk | Contract or suite | Path / format | Proposed |
|---|---|---|---|---|---|
| 1 | Incremental compaction (+ reload a replaced journal before the lock) | L / high | ADR-001 §4.6 text | Both (compaction's lock hold; snapshot layout) | Later, with 30's build. Matters only past about 186 MiB of live state; the soak's snapshot was 0.9 MiB |
| 2 | Journal encoding CPU | L / high | No | Judged run; frames byte-identical | Phase 22, with 3 |
| 3 | Priority lane for approver decisions; FL-3's ratio | M–L / high | No | Judged run; `flood.multi.ts` | Phase 22, with 2 (same flush code). D-19-46's limits pass today |
| 4 | Hash method through the gate (about 15 `keyedDigest` call sites, `statement.ts:144`) | M / med | ADR: is the method configurable in 2.0? | Changes state-key derivation | Decide in the ADR (Q4: SHA-384 only in 2.0); build when the method becomes configurable |
| 5 | `destroy()` returns a promise; final drain | M / med | Public `MCPackHandle`; the example needs it | No | **Phase 20** |
| 6 | Plan-revoke command | M–L / med | Approver API v0 | New evidence record (format) | Decide in the ADR (not in 2.0); build in 2.1 |
| 7 | `verifyHoldWebhook` replay window after a backward clock step | S / low | `verifyHoldWebhook` semantics | No | **Phase 20** |
| 8 | One canonicaliser (`canonical.ts:294` vs `journal/format.ts:243-289`); startup messages naming the field | M / med | The suite's determinism checks use it | Hash stability (`policyHash`, keyed argument digests); per-call code | **Phase 20**, with a differential test: identical output for every input both accept. Today they differ on `undefined` members, array holes and class instances |
| 9 | The ADR-004 revision | L docs + M code | The deliverable | No | **Phase 20** |
| 10 | 19-15's remainders (key-switch edge cases) | M–L / med | No | New warnings | Phase 22; all fail closed |
| 11 | Checkpoints: strict `latest` validation; `enableCheckpointsAtSeq` confirmation; `checkpoints.jsonl` rotation | S / S / M | Forward-compatibility rule in v1 and the suite | Rotation changes a documented file | **Validation rule and confirmation fix: Phase 20**; rotation later |
| 12 | Small cleanups (stale `AnalyticsEvent` comment `types.ts:657`; D9 counter in `serve.ts:819`; `markDry`; `chain.maxTime`; `Date.now` defaults) | S / low | Comment rides the ADR pass | No | **Phase 20 where already touched** (D9 counter with metrics, comment with the type move); the rest Phase 22 |
| 13 | Evidence format: (a) tool-error flag on `completed`; (b) a run on approval's `authorized` after its `approval` (19-17 O-3) | S–M / med | `EvidenceRecord` | Signed format (19-FORMAT-DRAFT §3.2) | **Board (Q5)**: decide both now; build (b) in Phase 20 before the suite and example check order; build (a) in Phase 21 with the response hook, so `completed` changes once |
| 14 | Identity and time: scope byte cap; `isUsablePrincipal` lone surrogates for principals given to `createGate`; session-handle TTL and duty liveness on the wall clock; the SDK's auth-info expiry | S each | Scope cap changes `Principal` limits | `isUsablePrincipal` per call | **Scope cap and surrogate check: Phase 20** (Q4); clock items Phase 22 |
| 15 | Roles-only deployments run no hold sweep | S / low | No | No | Later (nothing sets the operation ID there) |
| 16 | 10 M soak | — | — | — | Done (2026-12-11, b444e33); weekly from `soak.yml` |
| 17 | RC19 server's start-up line (`rc19-server.ts:920`) | S / low | No | No | **Phase 20**, with the example |
| 18 | `tsx` as a dev dependency (CI has 9 unpinned `npx tsx` steps) | S / low | No | New dependency: board | **Phase 20** (Q10) |
| 19 | N-2: a holder noticing its own pause | S–M / med | No | Duty suites | Phase 22 or later (in effect about 0.1 s since DU-6) |
| 20 | C4 (b): duty section in `journal verify` | M / low–med | No | Additive verify output | Phase 22 |
| 21 | B's restart residuals and Gemini's R-2 (`settleKept` vs `checkBeforeJournal`; anchor carried into a compaction made while the store is away) | M / med–high | ADR-001 §4.5 text | Internal state field | **Phase 20**: a remote checkpoint store can see a restart wrongly refused |
| 22 | D's remainders (`readSink` returns MCPack's own file sink as it is; the drain's `wasSending` after `beforeSending`, Gemini R-4) | S / low–med | The reference sink must pass the suite | `evidence-review.multi.ts` | **Phase 20**, with the sink suite |
| 23 | C's remainder: a tool-error result after `copy_died` kept as an `uncertain` evidence-only record; the sweep stop's bound | S–M / med | Evidence contract | Signed format: board | **Board (Q5)**; build in Phase 20 if approved |
| 24 | A's unsettled items; `!needsKept`; Gemini R-4 (`epochCurrent` → `ours()`), R-3 | M / med | No | `!needsKept` changes compaction's hold | **R-4 in Phase 20**; the rest Phase 22 or later |
| 25 | Descriptive ingress refusals | M / med | Wire refusal set (ADR-004 decision 4) | No | **Phase 20** (Q7: texts and what is echoed) |
| 26 | Duty operator lines in ADR-004 | S | Yes | No | **Phase 20**, after 27 settles the fence line |
| 27 | Exact re-read when a fenced commit is refused | M / med | No | Duty suites | **Phase 20** |
| 28 | Fence-refusal metric | S / low | New `MCPackMetrics` field | No | **Phase 20** after 27 (Q6) |
| 29 | Gemini R-1: the sweep stop's wait timer (`serve.ts:2121`) | S / low | No | No | **Phase 20** |
| 30 | Carry unacknowledged evidence forward at compaction | L / high | ADR-001 §4.6, the chain | Signed snapshot format; compaction's hold | **Board (Q8)**: the board placed it in Phase 20; proposed design in Phase 20, build in Phase 22 |
| S1 | Move the contract types into `src/contracts.ts`; remove duplicates (`HashAlg`/`Digest`/`KeyedDigest` twice, `Outcome` twice, `ExecutionRecord` twice) | M / low | Yes | No | **Phase 20, last** (tree-wide; re-exports keep the diff small) |
| S2 | ADR-001 RT-20 rewritten for D-18-51 | S | No | No | **Phase 20**, with items 30 and 110–115 |
| S3 | MRTR guard: record the negotiated protocol version in MCPack's transports (`gate.ts:1216`) | S–M / med | No | Trivial per call | **Phase 20, with 25** (same transport files) |
| S4 | Vague-search fallback (17-20 finding 4) | S–M / low | No | No | Phase 22 |

Items that go together: 1 and 30 (the snapshot writer); 2 and 3 (the flush path, one judged run); 25 and S3 (transport files); 27 → 28 → 26 (each needs the one before); 22 → 5 → the example; 13 (a) with Phase 21's response hook; 4 stays out while 8 is in (hash stability risked once); S1 last. `src/serve.ts` (2,384 lines) is edited by six candidate plans in different places, so they merge in a fixed order.

**Stale STATE.md entries found:** the "public `handle.metrics()`" item under "Board, later" (Phase 19 made it public); the nit about two `hold.uncertain` events (fixed by the duty review's I-2 and M-1).

---

## 6. Order and dependencies

0. **Work that needs no board answer starts first:** the duty fixes (27, 29, R-4), the canonicaliser (8) and the checkpoint residuals (21, 11's confirmation).
1. **Board decisions** (`20-CONTEXT.md` questions): the public API list for v1, the suite's shipping form, the reference checkpoint store, what "published" means, the metrics, the evidence vocabulary's stability, the example's CI job.
2. **Contract decisions the suite depends on:** evidence ordering for runs on approval and the tool-error flag (carry 13), `Checkpoint` strictness (carry 11), the sink acknowledgement wording (item 22), C5 for single-appender stores.
3. **The contract move in code** (types into `src/contracts.ts`, duplicates removed), then the ADR text checked against the code by the existing drift test.
4. **The suite**, against v1's types, run on the references.
5. **The example**, after `destroy()` returns a promise (finding A) if the board takes that into Phase 20, and with the suite's record generator available for its auditor if useful.
6. **Docs:** `docs/contracts.md`, `docs/walkthrough.md`, CHANGELOG upgrade notes, Appendix B.

---

## 7. Risks

- **Interfaces still moving.** Phase 21 adds the response hook and watch mode; if engines keep a per-principal drift score, "identical inputs" must include that state. Mitigation: provisional sections and a suite version number.
- **Scope growth.** 30 carry items plus about 60 unnumbered contract changes. Mitigation: the triage in §5; anything not needed by the contract, the suite or the example moves out of Phase 20 by the board's decision.
- **Timing flakiness in the example** across three processes (listener duty claim, drain, run on approval). Mitigation: bounded polling with rc19's timeouts (60 s per request, 30 s per wait); `performance.now` for every duration (WSL2 clock).
- **Orphaned processes** when a run fails. Mitigation: start the upstream with `process.execPath`, kill the process tree on failure.
- **The developer approver's token is readable by any same-user agent (TM-64).** The example labels it as not a production pattern.
- **Breaking changes on unreleased `main`:** the `quotaKey` rename (if taken) touches sealed requests in existing journals (`src/journal/switch.ts:293` reads `principal.budgetKey` back) and needs a fallback; scope limits refuse over-limit tokens. Both go into Appendix B.
