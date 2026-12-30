# ADR-004 v1: history, Appendix A and Appendix B

**Plan:** 20-15b (D-20-11, D-20-14). **Date:** 2026-12-11.
**ADR-004 v1 itself** is [`docs/contracts.md`](../../../docs/contracts.md) ("Adapter contracts" in the nav). This file holds how v1 got there, Appendix A (where every change-log item went) and Appendix B (the breaking changes on unreleased `main`, for Phase 22's migration guide). Appendix C, the amendments to ADR-001, ADR-002 and ADR-003, is [`ADR-004-v1-APPENDIX-C.md`](ADR-004-v1-APPENDIX-C.md) (20-15a).

## History

### v0 to v1

- **v0** ([`ADR-004-interface-contracts-v0.md`](../16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md)) was accepted by the board on 2026-12-05. It stayed frozen through Phases 17 to 19 (D-17-12, D-18-14, D-19-37): no ADR was edited, and each phase logged its contract changes instead.
  - Items 1–19: `18-CONTEXT.md` (Phase 18).
  - Items 20–139: `19-PHASE-GATE.md`, "ADR change log for Phase 20" (Phase 19).
  - The Phase 18 plan summaries' own change-log sections, named 18-S1 to 18-S9 in Appendix A.2.
- **Research** (`20-RESEARCH.md` §4.3) sorted the log: A built, document only; B needs a decision; C overlaps another item; D superseded.
- **The board** answered Q1–Q10 on 2026-12-11, after an independent review of the questions (D-20-23).
- **The contracts draft** (`20-CONTRACTS-DRAFT.md`, D-20-03) was written from those answers, reviewed independently in two rounds (D-20-21), and signed by the board on 2026-12-11 as written (plan 20-01, `f011bf3`). It is binding: where code and draft disagreed, the code changed.
- **The build.** Plans 20-02 to 20-14c and 20-FIX-1 built the draft. 20-15a revised ADR-001, ADR-002 and ADR-003 (Appendix C). 20-15c published the evidence vocabulary (`docs/evidence-rules.md`).
- **v1.** 20-15b wrote v1 from the draft as a whole: draft §1 became v1 §0, draft §2 to §9 the contract text, and draft §10 Appendix B below. `src/contracts.ts` holds every type v1 copies, and `test/contracts.test.ts` checks v1's contract blocks against it word for word. v0 keeps its text, apart from draft §8.4's two edits, under a "superseded by v1" banner.

**v0 to v1, the type changes in brief:**
- `Principal.budgetKey` is `quotaKey`, with a read fallback for sealed requests (B-20-1).
- `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` are [INTERNAL]; the public views are `HoldView`, `PlanView` and `DeadLetterView` (B-20-9).
- `EvidenceRecord` is a union of caller and gate records (item 21; 19-FORMAT-DRAFT §3), with the order and late-result rules (draft §4).
- `Limits.measure`, `CallContext.target[]` and `usedInWindow` are as the code has them (items 12–16).
- `PERSISTED_LIMITS` gains the eight identity limits (draft §7); `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS` are new (draft §2.1 rule 8).
- `HashAlg` keeps three methods for reading; 2.0 writes SHA-384 only, and v0's "may still choose SHA-256" is withdrawn (B-20-10).
- `ApprovalEvidence.selfApproval` is always `false` in 2.0 (draft §8.4).
- The adapter types (`RiskEngine`, `EvidenceSink`, `CheckpointStore`, `Checkpoint`) and the hash and evidence types they use moved into `src/contracts.ts` (20-14b).
- New: the conformance suite (`@llvs/mcpack/conformance`) and the helpers of draft §5.

### Where v1 lives (D-20-11; board Q9)

The full text is `docs/contracts.md`, because planning folders are removed when a milestone closes. This folder keeps the history and the appendices. "Published" means on `main`; the docs site follows at the 2.0.0 release.

### The reviews of the draft (D-20-21; draft §13)

Two independent reviewers (draft §13's `G-` and `C-` findings) read the draft in two rounds, each in an isolated clone.
- **First round:** 56 findings: 49 adopted, 7 adopted with change, none rejected. The parts not taken: C-m10's `{ journal, deployment }` option; G-B6's unescape-and-compare test (replaced by a stricter rule); G-M2's D2 opt-out (replaced by the advisory D5); C-m5 (b)'s alignment of the two late-result phases; C-m6's pacing option; G-B2's caching of frozen inputs; G-m3's streamlined lookup.
- **Second round:** 22 findings: 18 adopted, 4 adopted with change, none rejected. The parts not taken: G-R2-M2's ⌊D/4⌋ runs deadline (⌊D/2⌋ instead); C-N3's abort signal for the compaction tick; C-N4's configuration cap on issuer URLs (a higher limit instead) and its `validateStaticConfig` change (already in place).
- **v1's own review** (D-20-21: at most three rounds, after this plan) is the CTO's to run. Its findings go in `20-15b-SUMMARY.md`.

### The board's decisions

**Q1–Q10** (2026-12-11; `20-CONTEXT.md`, "Board answers"):

| Q | Decided |
|---|---|
| 1 | The suite ships in core as `@llvs/mcpack/conformance`: functions returning a report, no test runner, no dependency (v1 §14) |
| 2 | The file sink's store is the reference, declared single-appender; `'remote'` stores must pass cross-appender atomicity and keep deployments apart; the reference store refuses malformed and other deployments' checkpoints (v1 §9.5) |
| 3 | All six helpers: `destroy()` returning a promise, `mcpack manifest pins` with a code helper, `mcpack keys init`, `readFileSinkRecords`, `createApproverClient({ journal })`, `listener.whenActive()`; not `verifyJournal` or a credential-free HTTP path (v1 §7, §15, §16) |
| 4 | a `StateStore` [INTERNAL]; b `budgetKey` renamed `quotaKey` with a read fallback; c record shapes [PUBLIC, STABLE], rule IDs and fact names [DOCUMENTED], added but never renamed or removed in 2.x; d SHA-384 only in 2.0; e the self-approval wording dropped, self-approval stays off; f plan revoke in 2.1; g at most 128 scopes of at most 256 bytes, 4,096 bytes in all, refused and never cut (v1 §2, §6.2, §9.9, §10, §11, §16) |
| 5 | a `approval` before `authorized`, built in Phase 20; b the `toolError` shape decided, built in Phase 21; c a late tool error after `copy_died` an evidence-only `uncertain` record, with the duplicate `hold.uncertain` event fixed (v1 §6.3, §9.2, §9.3) |
| 6 | Public: `clock.recordsLost` and fence refusals per duty; compaction's lock hold stays internal (v1 §13.1) |
| 7 | Carry 30 designed in Phase 20 (ADR-001's revision), built after 2.0 with incremental compaction |
| 8 | The moves as listed, except carry items 2 and 3: Phase 22 only if Phase 21's response hook erodes the latency margin |
| 9 | Published means on `main`, in `docs/contracts.md`; the site at 2.0.0 |
| 10 | The `e2e-example` CI job on Linux and macOS; `tsx` pinned as an exact dev dependency |

**Open items 1–5** (draft §11), each as recommended:
1. `destroy()`'s default is 5,000 ms: runs until ½, flush and final drain until ⅞, checkpoint and sink close until the end (v1 §15.1).
2. `readBack` is required; `ok` needs every hook a required check needs; F3 and PF3 run only with their inputs (v1 §14.2).
3. A rulebook ID under a reserved prefix is a startup error (v1 §3.4; B-20-14 below).
4. Engine `detail` and `hold.reason` are capped now: 1,024 and 256 bytes, no lone surrogate (v1 §3.3 rule 4).
5. A missing approver socket is `network` in every client mode (v1 §7.1; B-20-13).

**Four changes for the board's attention**, accepted with the draft: the scope-limit rationale corrected (stored size only; v1 §2.3); 5c updates `errorClass` and the sealed result too (v1 §6.3 (a)); results after an operator's settlement recorded whether late or not (v1 §6.3 (b)); identity limits beyond the scopes, for principals from outside and MCPack's own (v1 §2.3).

### Wording corrections and accepted deviations v1 records

Each differs from the signed draft's words, not from its rules, unless marked a deviation. `20-15b-SUMMARY.md` lists every difference with its reason.
- **Draft §4.3 (b)'s result guard** is "the hold's latest execution"; "no `tombstoneUntil`" applies to (a) only, as 20-08 built it (plan check m10, F1). A wording correction to signed text, for the board at close-out (v1 §6.3).
- **Draft §7's held-call sentence** holds for any principal, an ordinary one included; v1 gives the two practical limits 20-07a measured (v1 §2.3).
- **Draft §2.1 rule 6's log-once set** is bounded at 64 engine versions, after which nothing more is logged (20-05a; deviation accepted by the CTO, plan check m8; v1 §3.3).
- **Draft §5.2's `--timeout-ms`** is a whole number from 1 to 600,000 (20-12a; deviation accepted by the CTO, plan check n4; v1 §15.2).
- **Open item 3's** `validate.ts:665` is a rolling-cap ID, not a condition ID; it is checked as signed ("both call sites") (20-05a; v1 §3.4).
- **Draft §8.6's catalogue** lists nine fact names; the code writes eleven (adding `hold.request_too_large` and `operatorKey`), and the vocabulary test checks every frozen list, not only the last release's (20-15c; v1 §9.9).

## Appendix A: where each change-log item went

Dispositions (D-20-14):
- **v1 §n:** built, and documented in ADR-004 v1 at that section.
- **Merged:** one of D-20-14's groups; each member points to the group. The groups: the sink contract (22, 53, 60, 82, 139(a)); the approver listener (25, 83, 139(b)); gate time (19, 30, 43, 110–115); keys (3, 23, 120); the proxy upstream (6, 17).
- **Superseded:** 9, 11, 81's timing and 18-S1.
- **Appendix C:** placed in ADR-001, ADR-002 or ADR-003 by 20-15a. Items 1–19 were logged as ADR-004 type changes (D-18-14), so those placed there also have a type side, given here.
- **Not ADR material:** 18-S8.

### A.1 Items 1–139

| Item | Disposition | Where, and what |
|---|---|---|
| 1 | Appendix C; type side v1 §4.1 | ADR-002 §1. `declare_intent` reachable through `call_tool`; `RESERVED_TOOLS` and `CallToolArguments` |
| 2 | Appendix C; type side v1 §12 | ADR-003 §5.9. `holdPrompt: 'none' \| 'mrtr'`, configuration by reference |
| 3 | Merged (keys) | ADR-001 §5. `KeyProvider`, `KeyRing`, `KeyPurpose` and `keys`: v1 §10, §12 |
| 4 | v1 §5, §12 | The rulebook types are configuration, sealed in the manifest, referred to (docs/manifest.md) rather than copied (research §4.3 B: decided by reference) |
| 5 | v1 §6, §12 | `ApprovalConnector`, with the approval types (docs/approvals.md) |
| 6 | Merged (proxy upstream) | ADR-002 §2. `upstreams` configuration: v1 §12 |
| 7 | v1 §9.9 | `mixedScript` and `plan.unused_burst` are in the vocabulary catalogue, [DOCUMENTED] (board Q4c) |
| 8 | v1 §7 | The listener is POSIX only (a Unix socket, or loopback TCP); named pipes stay deferred (D-18-11; a CHANGELOG known limit) |
| 9 | Superseded | By item 20: the store's sequence numbers, conflict codes and clock. `StateStore` is [INTERNAL] (v1 §11) |
| 10 | v1 §12 | `createMCPackServer` returns a promise (D-18-28); the three modes by reference to the README and the types |
| 11 | Superseded | `hold.targetPattern` never shipped; `hold.when` replaced it (D-18-29) |
| 12 | Appendix C; type side v1 §5 | ADR-003 §3. `PlanRequest.limits`, `Limits`, `PlanView` and `PlanContext.caps` per tool |
| 13 | Appendix C; type side v1 §3.1, §5 | ADR-003 §3a. `CallContext.target` an array; composite `PlanRequest.targets` |
| 14 | Appendix C; type side v1 §3.1 | ADR-003 §3a. `CallContext.usedInWindow` for a tool without a target |
| 15 | Appendix C; type side v1 §6 | ADR-003 §5.4, §5.10. The execution error classes (docs/approvals.md) |
| 16 | Appendix C; type side v1 §2.2, §3.1, §5 | ADR-003 §3a, §4, §5a. `Limits.measure`, `max_measure`, `usedInWindow`; `budgetKey` → `quotaKey` built in 20-14a (B-20-1) |
| 17 | Merged (proxy upstream) | ADR-002 §2. `upstreams[].env`: v1 §12 |
| 18 | Appendix C; type side v1 §12 | ADR-003 §3a. `Condition` and the rulebook types, by reference |
| 19 | Merged (gate time) | ADR-001 §4.4; ADR-003 §1. Type side: the `'clock'` phase and `ClockEvidence` (v1 §9.1), `clock_unavailable` (docs/approvals.md), the fixed text `CLOCK_UNAVAILABLE` (v1 §4.2). RT-20's monotonic carry is superseded (D-18-51) |
| 20 | Appendix C; v1 §11 | ADR-001 §4.1. The store contract's additions; `StateStore` stays [INTERNAL] (board Q4a) |
| 21 | v1 §9.1 | The `EvidenceRecord` union of caller and gate records, `ToolRef`, the tool-less `denied` record, `role`, the clock event `reset` |
| 22 | Merged (sink contract) | `ackedThroughSeq` is an `evidenceSeq`: v1 §9.4 |
| 23 | Merged (keys) | ADR-001 §5. The fifth purpose, `principal`; `HashSetting.principalKeyId`: v1 §10 |
| 24 | Appendix C; v1 §12 | ADR-001 §4.7 item 10. `journal`, `evidence` and `manifest` configuration, by reference |
| 25 | Merged (approver listener) | ADR-001 §4.7 item 8. Standby, `active`, a default socket per deployment: v1 §7, §7.2 |
| 26 | v1 §10 | `policyHash` is a fixed SHA-384 identifier in lowercase hex (board Q4d); `policyHash(null)` for a risk engine without a rulebook, as built |
| 27 | Appendix C | ADR-001 §4.4. Journal format v1 |
| 28 | Appendix C | ADR-002 §3, §4. The durable limits |
| 29 | v1 §10 | Running windows carried across a content-key switch: part of the switch procedure (docs/journal.md) |
| 30 | Merged (gate time) | ADR-001 §4.4. Header times, copies within 5 s, forward-step recovery |
| 31 | Appendix C | ADR-001 §4.4 (logged as §4.7 item 8). A person's turn ends at enqueue |
| 32 | v1 §8 | `HoldEvent.seq` is the journal's `seq`; delivery in `seq` order |
| 33 | Appendix C | ADR-001 §4.4. A write, directory-`fsync` or `ftruncate` error enters the failed state |
| 34 | Appendix C | ADR-001 §4.3. The SQLite calls and the self-check |
| 35 | Appendix C | ADR-001 §4.3. The filesystem checks |
| 36 | Appendix C | ADR-002 §3. The startup probe's parameters |
| 37 | v1 §9.1, §10 | The method for each record: the first record's checkpoint and the switch rules (`EvidenceBase.prev`, the `checkpoint` record's `nextHash`) |
| 38 | v1 §10 | `policyHash` is SHA-384 hex whatever the setting (with 26) |
| 39 | v1 §9.7, §10 | Digests and keyed digests name their method and key; `verifyEvidenceChain` checks them |
| 40 | Appendix C | ADR-001 §4.5. The torn tail and its 4 MiB bound |
| 41 | Appendix C | ADR-001 §4.5. The refusal message, the discard list, the commands' names |
| 42 | Appendix C | ADR-001 §4.4. One canonical JSON function (with 131; carry 8, 20-03) |
| 43 | Merged (gate time) | ADR-001 §4.4. A lower header time only in a clock-reset batch and the next |
| 44 | Appendix C | ADR-001 §4.4. One ordered queue per copy |
| 45 | Appendix C; v1 §11 | ADR-001 §4.1. Two-phase commit and conflict codes, inside the [INTERNAL] store |
| 46 | Appendix C | ADR-001 §4.4. `notAfter` checked when queued and at append |
| 47 | Appendix C | ADR-001 §4.2 (research's "unclear"; placed by 20-15a) |
| 48 | Appendix C | ADR-001 §4.5. The double-fault window |
| 49 | Appendix C | ADR-001 §4.7 item 10. The latest `writer` record at startup |
| 50 | Appendix C | ADR-001 §4.7 item 7; ADR-002 §3. The durable wait |
| 51 | Appendix C | ADR-001 §4.2. A journal needs the manifest and keys |
| 52 | v1 §13.1 | `metrics()`; its sources stay internal |
| 53 | Merged (sink contract) | `EvidenceSink` as built: 1 MiB batches, failures, acknowledgements: v1 §9.4 |
| 54 | v1 §9.4 | The drain's batches and pacing; its stored position stays internal |
| 55 | Appendix C | ADR-001 §4.6. The reserved space |
| 56 | v1 §9.8 | D9 as a sink sees it; the operator's view in docs/evidence.md |
| 57 | v1 §9.8 | D9's operator line, by reference to docs/evidence.md |
| 58 | v1 §15.1 | `journal_unavailable`: the approvals answer while a copy can't decide (the approver API's 503) |
| 59 | v1 §9.4, §12 | `evidence.sinkTimeoutMs`; `config.evidence` needs `config.journal` |
| 60 | Merged (sink contract) | `fileEvidenceSink` as built, the reference sink: v1 §9.4 |
| 61 | v1 §13.1 | The evidence metrics, by reference |
| 62 | v1 §0.4 | D9's watch-branch `gap` record is [PROVISIONAL], for Phase 21 |
| 63 | Appendix C | ADR-001 §4.5. The checkpoint comparison |
| 64 | Appendix C | ADR-001 §4.4. Checkpoints anchor both chains |
| 65 | Appendix C | ADR-001 §4.5. An empty declared store and the one-time confirmation |
| 66 | v1 §9.5, §9.6 | `CheckpointStore` and the closed `Checkpoint` (carry 11; board Q2) |
| 67 | v1 §9.5, §12 | `evidence.enableCheckpointsAtSeq` |
| 68 | v1 §9.5 | The reference store; `checkpoints.jsonl`'s format by reference to docs/evidence.md, [DOCUMENTED] |
| 69 | Appendix C | ADR-001 §4.5. `mcpack journal verify --checkpoints` |
| 70 | v1 §13.1 | Metrics are one copy's, the checkpoint metrics included |
| 71 | Appendix C | ADR-001 §4.5. The checkpoint messages |
| 72 | Appendix C | ADR-001 §4.7 item 2. Catch-up under the lock |
| 73 | Appendix C | ADR-001 §4.4. The lock released right after `fsync` |
| 74 | Appendix C | ADR-001 §4.7 item 2. The cross-copy cascade |
| 75 | Appendix C | ADR-001 §4.5. The failed state from catch-up |
| 76 | Appendix C | ADR-001 §4.3. I-worker and the fairness window |
| 77 | Appendix C | ADR-001 §4.7 item 10. A superseded copy drains |
| 78 | Appendix C | ADR-002 §3. Concurrent startup probes |
| 79 | Appendix C | ADR-001 §4.5. The lost torn-tail `gap` |
| 80 | Appendix C | ADR-001 §4.7, §7 T-M9. MC-5 judged by WB's rules |
| 81 | Appendix C; timing superseded | ADR-001 §4.7 item 8. Duties as built; the "about 20 s" takeover is superseded by item 136 |
| 82 | Merged (sink contract) | Local sinks and checkpoint stores need the drain lock: v1 §9.5 rule 6 |
| 83 | Merged (approver listener) | ADR-001 §4.7 item 8. The health request, rename into place, `mcpack-approve --journal`: v1 §7 |
| 84 | v1 §8 | Hold-event delivery and `outboxRetention`, by reference to docs/approvals.md |
| 85 | Appendix C | ADR-001 §4.7 item 2. Authority reads catch up first |
| 86 | Appendix C | ADR-003 §5.8. FL-3's line replaced (D-19-46) |
| 87 | v1 §9.4 | The drain sends contiguously after the last acknowledged record; its position, read once at startup, stays internal |
| 88 | Appendix C | ADR-001 §4.6. Compaction as built |
| 89 | Appendix C | ADR-001 §4.6. The kept file waits for the sink |
| 90 | Appendix C | ADR-001 §4.5. The kept file compared by rebuilding the snapshot |
| 91 | Appendix C | ADR-001 §4.7 item 9. A reloading copy refuses a replacement that doesn't continue |
| 92 | Appendix C | ADR-001 §4.7 item 10. The startup switch |
| 93 | v1 §10 | Decision 9 as built (carried IDs, admission counters, rule AR under the hold's key): the switch procedure, docs/journal.md |
| 94 | Appendix C; v1 §10 | ADR-001 §4.4. SHA-384 only in 2.0 (board Q4d; B-20-10) |
| 95 | Appendix C | ADR-001 §4.6. The near-cap warning |
| 96 | Appendix C | ADR-001 §4.6. Compaction drafts before the write lock |
| 97 | Appendix C | ADR-001 §4.6. Operation records deleted at settlement |
| 98 | Appendix C | ADR-001 §4.6. The size trigger |
| 99 | Appendix C; v1 §13.3 | ADR-001 §4.5. `mcpack journal verify`, `restore`, `accept-truncation`; exit codes 0–4 |
| 100 | Appendix C | ADR-001 §4.5. Accepting a truncation |
| 101 | Appendix C | ADR-001 §4.5. Restoring a backup |
| 102 | Appendix C | ADR-001 §4.5. `journal verify --json` |
| 103 | v1 §12, §13.3 | `mcpack manifest check` is structural; full validation at startup (docs/manifest.md) |
| 104 | Appendix C | ADR-001 §4.3. Writer 0 reserved for offline tools |
| 105 | v1 §12 | The analytics mapping from records: the analytics view, by reference to the README and docs/analytics.md |
| 106 | v1 §12 | The analytics view's sources (commits, catch-up), by reference |
| 107 | v1 §12 | The analytics view's two bounds of 10,000, by reference |
| 108 | v1 §12 | REQ-v11-analytics-storage restated, by reference |
| 109 | v1 §12 | A call counts whether or not the tool reported an error (WR-02 reversed), by reference |
| 110 | Merged (gate time) | ADR-001 §4.4. Gate time across copies |
| 111 | Merged (gate time) | ADR-001 §4.4. The reset through the journal |
| 112 | Merged (gate time) | ADR-001 §4.4. The reset's `clock` record; `ClockEvidence`: v1 §9.1 |
| 113 | Merged (gate time) | ADR-001 §4.4. The alarm record's retry with the next batch |
| 114 | Merged (gate time) | ADR-001 §4.4, §4.5. `clock-reset`'s refusals |
| 115 | Merged (gate time) | ADR-001 §4.4, §4.5. The reset's limit and its startup refusal |
| 116 | Appendix C | ADR-001 §4.7 item 11, §7 T-M9 |
| 117 | Appendix C | ADR-001 §4.3. No `SETLK_TIMEOUT` |
| 118 | Appendix C | ADR-001 §4.7, §8 decision 5 |
| 119 | v1 §9.1 | Holds store `callerRole`: `role` on `approval` and `dead_letter` records is the hold's caller's |
| 120 | Merged (keys) | ADR-001 §5. Pseudonyms under the principal key; a switch recomputes them: v1 §9.1, §10 |
| 121 | v1 §9.1, §9.2 | Check-backs recorded `denied`; `declare_intent` refusals and no-rule tools recorded; raw-scan refusals tool-less |
| 122 | Appendix C | ADR-001 §4.6. Facts on records that aren't holds are bounded |
| 123 | v1 §9.1 | `ClockEvidence.expiredAtReset` is a number |
| 124 | Appendix C | ADR-001 §4.7 item 10. The fingerprint's inputs |
| 125 | v1 §12, §15.2 | v0's "not in v0": sealing is the manifest; the authorized-path schemas are the tool pins |
| 126 | Appendix C | ADR-002 §3. CI's `fsync_p99` |
| 127 | Appendix C | ADR-002 §3. The two-copy cell |
| 128 | v1 §9.1, §9.7 | The fields required on read and write, the caller and gate record shapes (research's "shape levels"), rule IDs of at most 64 bytes; `verifyEvidenceChain` checks them |
| 129 | Appendix C | ADR-001 §4.2. Roles-only deployments write no evidence |
| 130 | Appendix C | ADR-001 §1. The OIDC adapter's key-set age |
| 131 | Appendix C | ADR-001 §1. Lone surrogates refused (with 42; 20-03) |
| 132 | Appendix C | ADR-001 §4.7 (terms). One machine in 2.0 |
| 133 | Appendix C | ADR-002 §3. The benchmark client |
| 134 | Appendix C | ADR-001 §4.6. Compaction's lock hold |
| 135 | Appendix C | ADR-002 §3. The journal's encoding CPU |
| 136 | Appendix C; v1 §13.2 | ADR-001 §4.7 item 8. Duties fixed; the takeover, lost, gave-up, heartbeat and fence lines are v1's operator lines (carry 26) |
| 137 | Appendix C; v1 §13.2 | ADR-001 §4.6. The kept file's deletion; its operator lines (carry 26) |
| 138 | Appendix C | ADR-003 §5.10. An execution marked `uncertain` once |
| 139(a) | Merged (sink contract) | A configured `fileEvidenceSink` gets the default sink's lock and reopen: v1 §9.4 (MCPack's own file sink used as it is) |
| 139(b) | Merged (approver listener) | ADR-001 §4.7 item 8. The listener reads its inode before the rename; a fixed TCP port with several copies |

### A.2 The Phase 18 summaries' contract changes (18-S1 to 18-S9)

`20-RESEARCH.md` §4.3 counted these beside items 1–19 without listing them. They are named here from the summaries' "ADR-004 change log" sections, keeping the research's dispositions for 18-S1, 18-S3, 18-S5 and 18-S8.

| ID | Change (source) | Disposition |
|---|---|---|
| 18-S1 | The fields the in-memory `StateStore` proved missing: `CommitResult.seq`, named conflict codes, the store's gate clock (18-02) | Superseded: absorbed by item 20; `StateStore` is [INTERNAL] (v1 §11) |
| 18-S2 | The engine and plan types made per tool and renamed: `Limits.measure`; `PlanView.limits` and `used`, `PlanContext.caps` per tool; `CallContext.target` as `{ hash, usedInWindow }[]` and `CallContext.usedInWindow`; the target hash keyed over `[tool, canonical target]`; `riskEngine` configuration; `NO_RULEBOOK_POLICY_HASH`; engine output over the caps cut, not an error (18-06, 18-07, 18-09) | v1 §3.1, §3.3 rule 6, §5, §12 |
| 18-S3 | `PlanResult`: an approved plan echoes per-tool limits and targets; a denied plan is the fixed text `Plan denied. (decision dec_…)` with `isError`, not v0's `{ status: 'denied' }` object (v0 line 450) (18-08) | Merged with item 12's per-tool limits; v0's object form is withdrawn, and the denial is one of the fixed refusal texts (v1 §4.2) |
| 18-S4 | Holds, approvals and dead letters: `HoldStatement` (nullable plan, per-tool limits, `approverRoles`, its digests); `ApprovalQueue` (`list`, `get`, `decide`, `deadLetters`, `deadLetter`, `act`; pages of 50, at most 100); `HoldView` (`holdId`, `kind`, `tool`, `requesterExact`); `DeadLetterView`, `DeadLetterAction`, `ProofVerifier`, `ExecutionRecord` (`reservedAt`, `contradicted`); the handler context's `trigger`, `holdId`, `executionId`, `attempt`, `decisionId` and `idempotencyKey`; the listener's fixed answers; the developer approver; `TruncatedFact`'s hash label (18-10 to 18-13, R1-B, R1-C) | v1 §6 (the types by reference to docs/approvals.md), §9.1 (`ApprovalEvidence`, `TruncatedFact`); the state records `Hold` and `ApprovalGrant` [INTERNAL] (B-20-9) |
| 18-S5 | The evidence rule IDs and fact names the summaries add (`plan.*`, `quota.*`, `target.*`, `hold.*`, `approval.*`, `caller.*`, `rules.*`, `dead_letter.*`, `measure.invalid`, `settlement.contradicted`; the facts `effect`, `measure`, `unit`, `cumulative`, `target…`, `mixedScript`, `nonAscii`) (18-08 to 18-12, R1-B, R1-C) | Decided by the board (Q4c): v1 §9.9 and the catalogue, docs/evidence-rules.md (20-15c); four renamed before 2.0.0 (B-20-15) |
| 18-S6 | Hold events and webhooks: `HoldEvent.seq`; `HoldEventSubscriber.scope`; the webhook's headers, body, retries and limits; `verifyHoldWebhook`'s result and `seen`; `holdEvents` configuration; `ApprovalConnector` and `runApprovalConnector`; `createApproverClient`, `ApproverClient`, `ApproverClientError` (18-14, 18-15) | v1 §7, §8 (docs/approvals.md) |
| 18-S7 | Move `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` and the store types into `src/contracts.ts` (18-05; `18-PHASE-GATE.md`) | Built by 20-14b for the hash and evidence types, now v1's contract blocks (v1 §9.1, §10); `SealedBlob` and the store types stay internal (v1 §11) |
| 18-S8 | MR-4: record the negotiated protocol version in MCPack's own transports instead of the SDK's deprecated `Server.getNegotiatedProtocolVersion()` (`18-PHASE-GATE.md`) | Not ADR material: a code carry, built with 20-06 (the MRTR guard reads the served revision from MCPack's transports) |
| 18-S9 | The rest: the MRTR prompt made concrete (18-17); `mcpack-approve` (18-16); `EvidenceRecord.upstream`, `UpstreamConfig` and `createMCPackProxy` (18-18); `MCPackConfig.keys` taking a `KeyProvider`, startup as one async step (18-22); D-18-37's split between always-on and full-strict argument parsing (ADR-003 §5a); a still-pending MRTR retry answers `HeldResult` (ADR-003 §5.9) | v1 §9.1 (`upstream`), §12 (configuration and the modes), §13.3 (`mcpack-approve`'s exit codes); ADR-003 §5.9 in Appendix C (item 2). D-18-37's split is in ADR-003's Phase 20 revision, §5a (added by 20-15b), and the CHANGELOG's Phase 18 upgrade notes |

## Appendix B: breaking changes on unreleased `main`

### B.1 As signed (contracts draft §10, word for word)

Section numbers in this part are the draft's. In v1: draft §2.1 is v1 §3.3 and §3.4; §4.3 is §6.3; §5.1 is §15.1; §5.5 is §7.1; §7 is §2.3; §7.1 is §8.1; §8.1 is §2.2.

For Phase 22's migration guide. None affects 1.1.x users beyond what is already listed in the CHANGELOG's "Upgrade notes (2.0.0 in progress)".

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-20-1 | `Principal.budgetKey` renamed `quotaKey` | Custom `identity.resolver`s and code reading the principal (`MCPackHandlerContext.principal`, engines) | 20-14 |
| B-20-2 | `MCPackHandle.destroy()` returns `Promise<void>` and takes `{ timeoutMs }`. After it is called, with or without a journal: every new tool call is refused, direct, through `call_tool`, or `declare_intent` (generic refusal, rule `gate.closing`); `handle.approvals` decisions and actions answer `journal_unavailable`; the approver listener closes; the listener, events, sweep and compaction duties start stopping at once. Runs on approval and dispatched calls are awaited first, up to half the bound, then the final drain runs (§5.1). A compaction in progress is awaited past the bound | Code with `no-floating-promises` linting; code that relied on the backend closing at once; code that called the handle after `destroy()` | 20-11 |
| B-20-3 | Ingress refusal `message` texts change. The HTTP edge refuses non-JSON-RPC objects itself (they used to reach the SDK's own answer). Scan, hook and not-JSON-RPC refusals may echo the request's `id` (requests only). Scan and hook refusals carry a decision ID. Empty and unreadable HTTP bodies get their own texts | Clients matching on the exact texts `Invalid Request`, `Parse error`, `Message too large`, `Batch requests are not supported`, `Forbidden`, or on the SDK's answer to a non-JSON-RPC HTTP body | 20-06 |
| B-20-4 | Principals over 128 scopes, 256 bytes a scope or 4,096 bytes of scopes as JSON are refused. That covers tokens at the MCP and approver endpoints, custom resolvers, `handle.approvals` and `createGate`. Principals from outside are also held to the other identity limits (§7: issuer 2,048 bytes, tenant 289, `quotaKey` and `userKey` 2,048, 64 claims of 256-byte names, finite claim numbers), deep-copied (unknown fields dropped) and frozen. MCPack's own principals are held to the same limits: a token over one is refused, and a static principal over one (`identity.static` or `config.developerApprover.principal`) is a startup error. A claims allowlist of more than 64 names, or a name over 256 bytes, is a startup error. A held call sealed before 20-07 under a principal over the limits ends `hold.request_unreadable` when approved (§8.1) | Deployments whose issuer puts many scopes in tokens; custom resolvers returning long values, extra fields or mutable principals; identity values heavy with control characters; claims allowlists over 64 names; holds pending across the upgrade | 20-07 |
| B-20-5 | A run on approval's `approval` record comes before its `authorized` record; a re-dispatch's `dead_letter` comes before `authorized` | Evidence readers that assumed the old order | 20-08 |
| B-20-6 | A tool error for an `uncertain` execution adds an `uncertain` record (`hold.after_uncertain`). It no longer raises a second `hold.uncertain` event or resets the dead letter's retention. `errorClass` is still updated, and the sealed result too, but only for the hold's latest execution and before the dead letter expires | Hold-event consumers that counted two events | 20-08 |
| B-20-7 | `fileEvidenceSink`'s checkpoint store rejects a malformed checkpoint or one for another deployment (it used to answer by the chain rule alone). `checkpointProblem`'s three messages that quote input become fixed texts | Only misuse, since MCPack never sends these; operators matching the old startup message | 20-09 |
| B-20-8 | `verifyHoldWebhook` refuses as `stale` a delivery whose `until` is at or below the highest `until` it has removed from that `seen` map (§7.1; carry 7) | Receivers whose clock steps back past removed entries: they refuse only possible replays | 20-07 |
| B-20-9 | ADR-004 v0's `Hold`, `Plan`, `PlanStatus`, `ApprovalGrant` become [INTERNAL] (none was exported) | Nobody in code; adapter authors reading v0 | 20-15 |
| B-20-10 | v0's "may still choose SHA-256" withdrawn for 2.0 | Nobody in code (it was never configurable) | 20-15 |
| B-20-11 | A configured engine's output is `engine.error` when: a rule ID uses a reserved prefix (including `call_tool`, `watch` and `response`) or ID, or equals a bare prefix; any ID, score key, `detail` or `hold.reason` has a lone surrogate; `detail` is over 1,024 bytes or `hold.reason` over 256; `hold.approverRole` isn't a role in `config.roles`; or `hold` isn't an object (it used to be coerced) (§2.1) | Engines using core-looking rule IDs, long details, or approver roles outside `config.roles` | 20-05, 20-14 |
| B-20-12 | A tool result for an execution an operator settled is handled the same whether it arrived late or not; an on-time one used to be dropped. It is evidence only, except a success after `settled_not_done`, which completes the execution and is charged again. A failed result after `settled_done` no longer releases the charge the settlement kept (§4.3 (b)) | Evidence readers, hold-event consumers and quota reports | 20-08 |
| B-20-13 | `ApproverClientError` reports a socket that doesn't exist as `network`, not `unsafe_socket` (§5.5) | Approver tools that matched `unsafe_socket` to mean "not started yet" | 20-11 |

These are additive and not breaking:
- the `./conformance` export;
- `manifestToolPins` and `ManifestToolEntry`;
- `readFileSinkRecords`;
- `ApproverClientOptions.journal`;
- `listener.whenActive`;
- the two metrics fields;
- `mcpack manifest pins` and `mcpack keys init`;
- `PERSISTED_LIMITS`' eight new keys;
- `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`;
- the rule IDs `hold.after_uncertain` and `gate.closing`.

### B.2 Added by Phase 20's plans

Breaking changes the plans' and fixes' summaries recorded beyond B-20-1 to B-20-13. Section numbers here are v1's.

| # | Change | Who notices | Plan |
|---|---|---|---|
| B-20-14 | A rulebook condition ID (`denyIf`, `hold.when`) or rolling-cap ID under a reserved prefix, equal to a bare prefix, or equal to a reserved rule ID refuses startup (open item 3; v1 §3.4). The draft named both checked call sites condition IDs; the second (`src/rulebook/validate.ts:665`) is a rolling cap's ID, checked as signed ("both call sites") | Rulebooks with core-looking IDs, such as `hold.big` or `rules` | 20-05a |
| B-20-15 | Four rule IDs renamed before 2.0.0 freezes the vocabulary: `plan.unknown_or_other_principal` → `plan.handle_not_string`, `role.unknown_tool` → `tool.unknown`, `caller.check_failed` → `caller.check_unavailable`, `dead_letter.expired` → `dead_letter.retention_ended`. A run on approval refused because its request can't be read names `hold.request_unreadable` once in `rulesFired`, not twice (v1 §9.9) | Evidence readers, queries and alerts that match the old IDs or count the duplicate | 20-15c |
| B-20-16 | `createApproverListener()` called after `destroy()` rejects with `MCPack: handle.destroy() was called; this copy starts no approver listener.` (a CTO decision; the text is [DOCUMENTED], not signed). A duty's `metrics()` entry keeps its last values after the listener closes or the copy is destroyed; the listener's used to read zeros (v1 §13.1, §15.1) | Code that created a listener after `destroy()`; metrics readers of a closed listener | 20-11a |
| B-20-17 | A content-key or hash-method switch that finds a run on approval still running makes it a dead letter as the sweep's `copy_died` does: `errorClass` `switch`, an `uncertain` record with `hold.uncertain` and `hold.switch`, one `hold.uncertain` event, and the tool's `deadLetter.retentionDays`. It used to be marked `uncertain` with no record, no event, no error class, and kept 7 days (v1 §10) | Hold-event consumers and evidence readers (a new event and record at a switch); operators (the retention) | 20-FIX-1 |
| B-20-18 | One canonicaliser (carry 8, D-20-16): canonical JSON refuses an array with a hole and an object that isn't plain JSON data (a class instance, `Date`, `Map`, a boxed primitive, a typed array, `Buffer`) everywhere. The argument and hash form used to write them (`{}` for a `Date`; a hole as text that isn't JSON). No input both forms accepted changes bytes. The refusal texts are new (`MCPack: canonical JSON (RFC 8785) refuses …`), and a lone surrogate in configuration is refused naming its field | In-process code or configuration passing such values where MCPack canonicalises them (the wire can't carry them); operators who matched the old texts | 20-03 |
| B-20-19 | MCPack's own abort is never recorded as the tool's answer. A wrap or proxy call past its handler timeout stays `uncertain`: no `quota.completed_late`, no `tool_error` or `hold.after_uncertain` on a run, nothing stored as the tool's result. A build-mode handler that rethrows exactly `ctx.signal.reason` gives no answer; an error of its own still does. A caller's cancellation the tool didn't answer (wrap and proxy mode, or that rethrow), or one before dispatch, is `quota.uncertain_error` (usage reserved) or, for a `sideEffects: 'none'` tool, `quota.failed_error`; it used to be `completed` with MCPack's failure text as the result. Known limit: no late answer in wrap or proxy mode (v1 §6.3, §9.2) | Evidence and dead-letter readers, who see `uncertain` where they saw `completed`, `quota.completed_late` or `hold.after_uncertain` for a tool that never answered; operators, who now settle those calls | 20-FIX-2 |
| B-20-20 | A lost connection to the tool (the wrapped server closes, the proxy upstream exits, a call after the connection is gone) is no answer. A run on approval becomes a dead letter with `lost_reply` before its timeout, nothing stored, and a lost reply after `copy_died` writes nothing; a `sideEffects: 'none'` run fails with MCPack's fixed text. A direct call is `quota.uncertain_error`, or `quota.failed_error` for a `sideEffects: 'none'` tool. It used to be a tool error: `tool_error` and the transport text stored on a run (and `hold.after_uncertain` after `copy_died`), `quota.completed` on a direct call. What the upstream sent itself (a JSON-RPC error, an `isError` result, a malformed result) is still its answer (v1 §6.3, §9.2) | The same readers and operators, after an upstream or wrapped server goes away | 20-FIX-3 |
| B-20-21 | `admission.openPlans` and `pendingHolds`, rulebook-wide or per role, are capped at 50 at startup; a rulebook over the cap fails to start: `MCPack: config.rulebook.admission.openPlans must be an integer from 0 to 50, but it is number 51. …`. The default (32) is unchanged. A person's admission record must fit `PERSISTED_LIMITS.recordBytes` (20-RV-12). | An operator whose rulebook sets either above 50 | 20-RV-12 |

**Within the signed rows.** A custom resolver's `delegation` hop given as a bare string is refused, since §7's check takes hop objects `{ subject, issuer? }` (20-07a; part of B-20-4).

**Also additive since the draft** (not breaking): the type `RiskEngineCheckOptions` and the suite's refusal of options it doesn't know (20-05b); the `swt_` decision-ID prefix of a switch's records (20-FIX-1); the [DOCUMENTED] operator lines added by 20-04 (the checkpoint confirmation not yet written), 20-11a (a failed shutdown step; a listener after `destroy()`) and 20-FIX-1 (a switch that closed running holds without their record); the `mcpack` group usage texts that list `keys` and the "does not apply to" refusals of the new options (20-12a, 20-12b; output text, exit codes unchanged).

### B.3 Added by Phase 21A (contracts draft §6, word for word)

The 21A contracts draft was signed by the board on 2026-12-16 (with its amendment on declared programs), and B-21A-1 to B-21A-37 are its Appendix B additions. They follow B-20-1 to B-20-21 and are for Phase 22's migration guide. They replace the combined draft's B-21-1 to B-21-27; 21B numbers its own. None affects 1.1.x users beyond what the CHANGELOG's "Upgrade notes (2.0.0 in progress)" lists.

Section numbers in this part are the 21A draft's, which is `.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md`. In v1 (`docs/contracts.md`): draft §0.3 and §1.6 are §13.4; §1.7 is §13.5; §2 is §9.10 and §9.8; §3 is §4.5; §4 is §6.4; §5.1 is §9.1; §5.3 is §2.4; §5.4 is §9.3; §5.5 is §9.9. The items name the operator-level behaviour too (the launch chain, the check, the journal's format); `docs/contracts.md` holds only the contract-level part of each, and `docs/enforce-mode.md`, `docs/proxy.md`, `docs/journal.md` and `docs/evidence.md` hold the rest.

| # | Change | Who notices | From |
|---|---|---|---|
| B-21A-1 | **A gated deployment runs in watch mode unless `config.enforce` is given; with it, the check must pass or startup is refused** (§0.3): every same-user run is watch (laptops, the example, CI, tests through the public API; MCPack's own tests reach enforce through the seam) | Every deployment that enforced as the agent's user | B-21-1, changed (S1) |
| B-21A-2 | **`config.mode` is removed,** refused with a fixed text (A-25) | Configurations and tests that set `mode` | New (S1) |
| B-21A-3 | **`config.enforce` is needed to enforce:** `launcher` (`wrapper` required, `env` exact) and the declaration | Deployments meant to enforce | B-21-2, changed |
| B-21A-4 | **The developer approver refuses an enforce start** | stdio deployments with `config.developerApprover` | B-21-3, changed (S1) |
| B-21A-5 | **The writer record gains `enforcement`,** and `mode` is `'enforce'` or `'watch'`; a 21A journal can't be opened by earlier `main` code: every 21A batch is format 2, which it refuses at startup and before its next write; one left running reads stale state until then (§4) | Older `main` builds | B-21-4, changed (rounds 3 and 4) |
| B-21A-6 | **`fingerprint: 2`:** the mode, `config.enforce`, the secret files' names and paths; a development deployment from Phase 20's `main` needs a new generation | Development deployments | B-21-5, changed |
| B-21A-7 | **The check runs before a proxy upstream starts, a wrapped server connects, or a key or secret file is read;** build and wrap check unknown keys before the backend | Tests that relied on the old order | New |
| B-21A-8 | **Caller `_meta` reaches upstreams** (RA-11 reversed), and progress is relayed with MCPack's own token | Upstreams that assumed none; the example's ledger in watch | B-21-7 |
| B-21A-9 | **Result `_meta` is filtered on every path** (MCPack's family, MCP-reserved and host-action keys) | Clients reading an upstream's `io.modelcontextprotocol/*` or `mcp/*` result keys | B-21-8 |
| B-21A-10 | **A run's `authorized` record carries the hold's content hash** as `argHash` | Readers comparing it with a direct call's | B-21-9 |
| B-21A-11 | **Two sources holding for different roles are refused** (`hold.approvers_incompatible`, `plan.approvers_incompatible`); FU-13 compares each holder's rules on their own, an engine newly holding included; alternates approve only under the rule's own role | Deployments with a rulebook and an engine that both hold; users of alternates for an engine-chosen role | Replaces B-21-10, B-21-23 |
| B-21A-12 | **A D9 refusal at a commit records its cause's rule:** a call's `authorized` commit (counted in `refusedD9`; it was `quota.store_refused`), a plan's (it was `plan.store_refused`) and a call hold's (it was `hold.store_refused`); `declare_intent` asks D9 first and takes no token when refused; a superseded run on approval answers `journal_unavailable` (it was an exception, HTTP 503 `unavailable`) | Operators counting the `store_refused` rules; callers of `handle.approvals` | B-21-13, widened |
| B-21A-13 | **In watch, the listener never listens, `whenActive()` rejects, and `decide` and `act` answer `'watch_mode'`** (HTTP 409, `{"ok":false,"reason":"watch_mode"}`) | Scripts awaiting a listener; exhaustive switches over `ApprovalRefusal` | B-21-14 |
| B-21A-14 | **`MCPackMetrics` gains required members** (`copy.mode`, `copy.enforcement`, `decisions` and `plans` `wouldDeny` and `wouldHold`) **and loses `evidence.unrecorded`** | Code that builds or reads `MCPackMetrics` (fixtures) | B-21-16, changed |
| B-21A-15 | **The static principal over HTTP is refused in every mode** | Deployments that planned it for watch | B-21-18 |
| B-21A-16 | **An enforce copy refuses the approver socket's temporary-directory fallback** | Long `journal.dir` paths | B-21-20 |
| B-21A-17 | **D9 refuses in watch; its internal watch branch and the `gap` cause `'unrecorded'` are gone** (a journal holding one, which only the test seam wrote, no longer opens) | Tests using `evidenceIo.watch` | New (S2) |
| B-21A-18 | **A `plan` record whose engine denied keeps the engine's rule IDs** | Readers expecting one rule | B-21-21 |
| B-21A-19 | **The launch chain must be root's, and a proxy upstream's credentials come from `secretFiles`:** a unit its own user owns, a user-level service manager, Homebrew's Node, links out of a code tree, code on Windows storage under WSL, an untrusted upstream executable or code, or a code-loading Node flag refuses an enforce start | User-level services; Homebrew Node; pnpm with store hard links; proxies passing credentials by environment | B-21-24, widened |
| B-21A-20 | **A superseded copy's queued batch is refused** `journal.superseded` (the fence); it was written. A copy is superseded by a newer generation in either form of its writer record, a compaction's `mcpack/writers` included | Tests relying on the overlap | New |
| B-21A-21 | **Hold admission sizes later records by their own fields:** some calls `worstAuthorized` refused are held, some with escape-heavy roles `worstHold` admitted are refused; fitted records say `cut` (refused plans and alerts included) | Long delegation chains; evidence readers | New |
| B-21A-22 | **The example runs in watch mode** and says so; its ledger check changes there; its watch run doesn't await a listener | Readers of the walkthrough | B-21-15 |
| B-21A-23 | **`config.riskEngine.name` and `version` are 1–64 bytes; a dead-letter action's `executionId` is 1–64 bytes of `[A-Za-z0-9_-]`** | Long engine names; other execution IDs | New |
| B-21A-24 | **A watch call forwards its arguments as sent,** an omitted `arguments` kept omitted (wrap, proxy) | Upstreams relying on canonical arguments or `{}` in watch | New |
| B-21A-25 | **An enforce proxy deployment needs a verifiable launch:** `config.enforce.upstreamCode`, and a Node or native upstream inside it (relative entry points resolved, library folders walked); interpreters such as Python, shells, `npx` and container runtimes are refused in enforce mode. **Round 3:** `upstreams[].command` absolute; a native executable, or a Node other than the gate's, named itself in `upstreamCode`; process wrappers (`timeout`, `nice`, `stdbuf` and the rest of the list) refused even when named; the entry point's directory, ancestors' `package.json` and the selected Node's `<prefix>/lib/node` walked | Proxies of non-Node upstreams that meant to enforce; upstreams started through a wrapper, a bare command name or a native program inside a listed directory | New (round 2), widened (round 3) |
| B-21A-26 | **Node's options come from an allow-list,** for the gate's own `command` and a Node upstream's | Gates or upstreams started with other Node options | New (round 2) |
| B-21A-27 | **`PATH` and `HOME` are launch-sensitive:** no grant may keep them, no `secretFiles` entry may name them, and `upstreams[].env` may name only `HOME` of the list | Grants with `env_keep += "PATH"` or `"HOME"`; proxies listing launch-sensitive names | New (round 2) |
| B-21A-28 | **Hold limits:** at most 16 rule IDs across holders (`hold.too_many_rules`), counted before any engine's cap (round 3: a rulebook entry firing 16 conditions and its threshold is refused, where the cap hid the seventeenth, and at the run such a hold ends `rules.other_hold`); a hold's principal at most 2,048 bytes of JSON (`hold.request_too_large`), where a larger one with small arguments could be held before; a held tool whose largest stored hold can't fit refuses startup; the stored hold keeps a digest of its holders' rules (`v: 2`) | Deployments with large principals, long role names or many alternates, and two engines firing many rules | New (round 2) |
| B-21A-29 | **Holds and plans written before 21A are ended at the first 21A start** (`hold.legacy`, `plan.legacy`) | Development journals with pending holds or live plans | New (round 2) |
| B-21A-30 | **The fingerprint covers each secret file's content, the sink's name and directory, the checkpoint store's location and the effective D9 limits:** copies of one generation must agree; a rotated upstream credential needs a new generation. **Round 3:** also the forwarded environment's values, the effective durable wait and both evidence destinations (the checkpoint store's `location` replaced by its `destination`); changing a forwarded variable is a new generation. **Round 4:** the checkpoint store's declared status and `location` | Operators rotating credentials in place; copies configured differently | New (round 2), widened (rounds 3 and 4) |
| B-21A-31 | **Old-key admission records:** compaction drops one the carried list doesn't name; `declare_intent` counts carried counters after a content-key switch; carried records are pruned before a decision; every token taken spends the merged balance, so after a switch fewer calls and plans are admitted than today's code let through. **Round 4:** the switch carries as today (rate debt alone isn't carried; round 3's 24-hour rule withdrawn) | Journals compacted after a key switch (today's snapshot refuses such a record's tag) | New (round 2), widened (round 3), narrowed (round 4) |
| B-21A-32 | **The configuration's nested values are read once, at startup** (deep snapshot) | Configurations with getters or proxies in nested values | New (round 2) |
| B-21A-33 | **A call hold or plan whose commit didn't resolve answers `UNAVAILABLE`** with no record, where it was refused `hold.store_refused` or `plan.store_refused`; a batch that lands is an ordinary hold or plan | Clients that read every error as final (the call may still be held and run, and the text gives no retry advice, round 5); operators counting `store_refused` | New (round 3), replaced (round 4: A-30 withdrawn) |
| B-21A-34 | **A content-key switch whose carried list doesn't fit one record is refused at startup** (more than 95 usage windows or 90 admission records) (the limit: changed on 2026-12-29 with the board's approval: see 19-FORMAT-DRAFT §2.1 and §5.5); today it fails at every start after closing the old key's holds and plans | Deployments with many live windows or counters | New (round 3), replaced (round 4: A-31 withdrawn) |
| B-21A-35 | **`EvidenceSink.destination` and `CheckpointStore.destination` are required** and in the fingerprint | Evidence sink and checkpoint store adapters (ADR-004 v1 §9.4, §9.5) | New (round 3) |
| B-21A-36 | **A reference file sink outside the journal is checked:** in enforce mode its directory is in the private set; in both modes a linked, shared or foreign directory or file refuses startup | Deployments with `fileEvidenceSink({ dir })` in a shared or linked directory | New (round 3) |
| B-21A-37 | **A superseded copy's queued approver denial is refused** (`journal_unavailable`), as its approvals are (§1.7 parts 2 and 3); refused decisions are still recorded. **Round 5:** a queued plan refusal that takes a creation-rate token is refused too (the caller's answer is the same fixed refusal) | Approver tooling that retried against a draining copy | New (round 3) |

**Additive, not breaking:** `config.enforce`, `upstreams[].secretFiles`, the rulebook's `meta`; `EnforceConfig`, `WouldBeStage`, `MetaEvidence`, `MetaKeyRule`, `MCPackHandlerContext.meta` and `reportProgress`; `wouldBe`, `cumulativeSkipped`, `toolError`, `meta`, `cut` (including `meta`'s own caps and `rulesFired` past 16), and `scores` on §5.2's records; §5.5's rule IDs; the check ID `upstream`; `mcpack enforce check` with `--gate-user` and `--policy-root`, and `journal verify`'s `writer:` lines; `PERSISTED_LIMITS.metaEvidenceBytes` and `heldPrincipalBytes`, `META_LIMITS`; the reading of a timed-out `authorized` record beside its `denied` record, and the `UNAVAILABLE` text (§2.7).

**Also additive since the draft's table** (not breaking): `config.enforce.declaredPrograms` (the board's amendment of 2026-12-16, built in 21A-13c), which leaves §1.3's and §1.4's signed text as it was for every upstream it doesn't name; `ENFORCE_LIMITS`; `MetaKeyRule` in the rulebook's tool rules; the `hold.legacy` and `plan.legacy` rule IDs and the other §5.5 IDs (listed in v1 §9.9).

### B.4 Corrections to the draft's figures and measured vectors (plan 21A-27b)

The draft's §5.3 vectors were computed by hand from the record layouts. Each plan that built a record rebuilt its vectors with the real builders, and 21A-27b rebuilt S, A and L at their legal maxima (`facts` of 1,024 bytes of JSON, a 27-character plan ID on every record). The tests pin the measured figures (`test/holds.test.ts` for R, H, HS and P; `test/evidence-records.test.ts` for S, A, L, E, D, W, W-raw and M); the draft's figures are kept here for the record. **No result changes**: every vector fits or is refused as the draft says, and every difference is in the direction of fitting except E (17 bytes more, still whole) and the W family (37 bytes more, same cuts).

| Vector | Draft | Measured | Result (as the draft) | Where it is pinned |
|---|---|---|---|---|
| R1 and R2: a run's `authorized`, `raw`, arguments at the held-request bound, the largest approval; R2 with a 128-character tool | 15,940; 15,940 | 15,913; 15,913 | fit | 21A-07b |
| R3: a run's `authorized`, `facts` | 8,527 | 8,500 | fits | 21A-07b |
| A: `approval`, a 4,096-byte attestation | 8,812 | 8,747 | fits | 21A-27b |
| L: `dead_letter` of an accepted override | 14,528 | 14,146 | fits | 21A-27b |
| S: `completed` (with `toolError`); `uncertain`; `expired` | 4,139; 4,122; 4,117 | 4,156; 4,139; 4,131 | fit | 21A-27b |
| H1: `held`, ASCII, 16 rules and scores | 6,246 | 6,226 | fits, nothing cut | 21A-23 |
| H2: worst escaping, 16 rules, 16 scores, `meta` | 12,063 after step 4 | 12,063 after step 4 | fits, `cut: ['meta', 'scores']`, 4 scores kept | 21A-23 |
| H3: `held`, `raw` at the bound, ASCII | 14,299 | 14,279 | fits | 21A-23 |
| H4: `held`, `raw` at the bound, worst escaping | refused | refused | `record_too_large`, nothing stored | 21A-23 |
| H4's line: bytes of arguments, with 16, 17 to 99, 100 and 1,000 `_meta` names received | 6,743; 6,726; 6,725; 6,724 | 6,743; 6,726; 6,725; 6,724 (each record exactly 16,384 bytes; one more refused) | exact | 21A-23 |
| H5: `held`, `raw` at the bound, ASCII rule IDs | 14,376 after step 4 | 14,356 after step 4 | fits, `cut: ['meta', 'scores']`, 4 scores kept | 21A-23 |
| HS: the stored hold at its largest, with 0, 1, 2, 3, 4 and 5 worst-escaped alternates | 14,837; 15,223; 15,610; 15,997; 16,384; 16,771 | 14,822; 15,208; 15,595; 15,982; 16,369; 16,756 | fits up to 4; 5 refuses startup for that tool | 21A-16a |
| P: the sealed request, principal at its 2,048-byte cap, tool `x`, worst-escaped role | 864 bytes of plaintext to spare | 1,230 record bytes to spare | fits | 21A-07b |
| E: a direct enforce `authorized`, 16 scores, `meta` | 11,206 | 11,223 | fits whole | 21A-23 |
| D: a `denied` record's core, all four `cut` values | 4,963 | 4,960 | fits whole | 21A-23 |
| W: a watch `authorized`, full `meta`; after step 3; after step 4 | 18,557; 16,415; 11,488 | 18,594; 16,452; 11,505 | `cut: ['meta', 'scores']`, 4 scores kept | 21A-23 |
| W-raw: the same under `raw`, a 12,000-byte argument; after step 6 | 29,806; 9,065 | 31,349; 9,849 | `cut: ['args', 'meta', 'scores']` | 21A-23 |
| M: `meta` at its caps under `raw` | 3,911 | 3,911 | within `metaEvidenceBytes` (4,096) | 21A-23 |

Where the draft's own arithmetic is off (found by 21A-07b, 21A-16a and 21A-23; none changes a result):
- **R1 to R3.** The draft's run record names its decision ID with an `.authorized` suffix (11 bytes in the value and 11 in the key, the shape of the old worst case) and a 16-digit time (3 bytes); a real run's decision ID is a plain 26-character ID. With both put back the figure is 15,938, 2 bytes under the draft's, and the cause of those 2 was not found. R1 and R2 are equal because the tool and the arguments share the held-request bound.
- **H1, H3 and H5** are 20 bytes above their own listed fields (6,226, 14,279 and 14,356 by them); H2, worst-escaped throughout, is exact after step 4, though its 18,046 and 16,990 before are 20 below its fields (18,066 and 17,010).
- **HS** is a constant 15 bytes above the measured figures, which equals `"holdRules":[],`; the draft's row probably still carried the empty `holdRules` that a `v: 2` hold doesn't have (an inference, not verified). The boundary is the same: 4 alternates fit (16,369 bytes), 5 refuse (16,756). The inclusive limit is pinned apart: four worst alternates and a fifth of 12 characters is exactly 16,384 and starts; 13 characters is 16,385 and refuses.
- **E and D.** E is 17 bytes above the draft with a plan ID (8 below without one), D is 3 below; the draft lists neither field by field.
- **W** has no field-by-field breakdown in the draft. The measured figures are 37, 37 and 17 bytes above it, and its step-4 subtraction (4,927) is 20 bytes less than removing 12 of its stated score entries (4,947), as in H2.
- **W-raw after step 6.** The draft's 9,065 is about 770 bytes below what its own W after step 4 implies (11,488 less 4 scores); the measured 9,849 is consistent with W.
- **S, A and L** were first measured with 1,021-byte `facts` and no plan ID (21A-07b: 4,118; 4,101; 4,093, 8,714 and 14,113), and with full-size names after 21A-23's fix of the shared worst-name builder (4,128; 4,111; 4,103, 8,719 and 14,118). At their true maxima they are the figures in the table.

**Other contract-surface changes the plans made** (not in the draft's table):
- The `gap` record lost its optional `gapCount` together with the cause `'unrecorded'` (21A-08a). Only that cause used the field, and no writer is left. The draft's "Deleted" list cites both lines (`src/contracts.ts:447` and `:452`). `gap` now has two causes: `'torn_tail'` and `'accepted_truncation'`. A journal holding a `gap` record of the removed cause, which only the test seam wrote, no longer opens (B-21A-17).
- `docs/contracts.md` §2.3 quoted the old hold-size figures. Ordinary principals now hold up to the 8 KiB held-request bound (7,302 bytes of arguments before), a principal over `heldPrincipalBytes` (2,048 bytes of JSON) is refused `hold.request_too_large` with any arguments (a principal of 11,449 bytes could be held with tiny arguments before), and an escape-heavy role name can make admission refuse where the ASCII worst case admitted it (21A-07b).

### B.5 Where the built code is stricter than the draft, or goes beyond it

The page describes the code. Each place below is where the signed draft says less than the code does; none contradicts it, and none changes a signed format or a decision. The phase gate reads this list.

| # | What the code does | Where |
|---|---|---|
| 1 | The `sudo` check treats `env_check` like `env_keep`, lets `env_file`, `restricted_env_file` and `runchroot`/`CHROOT=` loosen a grant, refuses a file with CRLF line ends, and refuses ("can't be judged") on constructs it can't read | `src/enforce/sudo/defaults.ts`, `src/enforce/sudo/sudoers.ts` |
| 2 | `privileges` also reads the saved group ID on the `Gid:` line of `/proc/self/status`, and compares the runtime groups (docker, podman, lxd, kvm and the rest of the list) as a list, without regard to case | `src/enforce/checks/privileges.ts` (`RUNTIME_GROUPS`) |
| 3 | `ancestor_user` is `unreadable` when `/proc` hides an ancestor's IDs (`hidepid`), and walks at most 4,096 ancestors | `src/enforce/checks/ancestor-user.ts` (`ANCESTOR_LIMIT`), `src/enforce/checks/account-io.ts` |
| 4 | An enforce copy refuses any approver socket under the temporary directory, the no-journal default included; a given `socketPath` directory is judged by the same walk | `src/approver/listener.ts` (`APPROVER_SOCKET_UNDER_TMPDIR`), `src/enforce/socket.ts` |
| 5 | A proxy upstream's native form is identified by a strict header test (the machine's own ELF or Mach-O file) and a refused list wider than the draft's (board decisions Q1 and Q2, 2026-12-16) | `src/enforce/binary.ts`, `src/enforce/refused-names.ts` |
| 6 | `declaredPrograms` (the board's amendment) skips the refused list, the form test and Node's option allow-list, and reports `declared`; its detail is not printed anywhere in 2.0, and `mcpack enforce check` can't show it | `src/enforce/checks/upstream.ts` |
| 7 | A secret file is refused when its bytes aren't UTF-8 or can't be read (`can't be read (<code>)`); an empty value is allowed; POSIX only | `src/proxy.ts` |
| 8 | `launcher` never compares `argv[0]`; the script's index is `1 + execArgv.length`; a difference in the environment is reported by its count, never by a value | `src/enforce/checks/launcher.ts` |
| 9 | A watch copy gives `CallContext.remaining` (an enforce copy never does); a watch open-plan entry's `auto` means "enforce mode would have approved it"; a watch `authorized` record of a planned call carries `planId: null` | `src/pipeline/stages.ts`, `src/plans/admission.ts`, `src/plans/plan-store.ts` |
| 10 | The watch operator line is logged once per copy, at the first `createApproverListener()`; the watch listener checks its options but reads no developer token file | `src/approver/listener.ts` (`startWatchApproverListener`) |
| 11 | The progress relay counts "32 queued" as 32 sends outstanding; a notification with a bad `total` is dropped whole; a token with no `progress` channel counts as dropped | `src/meta/relay.ts` |
| 12 | A rulebook refuses reserved names in any letter case, and an empty `chars`; a safe integer, a negative one included, is a relayable progress token | `src/meta/keys.ts`, `src/meta/rule-format.ts`, `src/meta/classify.ts` |
| 13 | A result's `_meta` is filtered on any content part with an object `resource`; an emptied `_meta` stays `{}`; a `_meta` that isn't a plain object is left alone | `src/meta/result.ts` |
| 14 | `hold.too_many_rules` is checked before the other hold checks; a stage-8 `denied` record keeps `args` when it fits; `hold.approvers_incompatible` lists every engine's hits without de-duplication; the digest's members are named `rules` and `engine` | `src/holds/admit.ts`, `src/holds/hold-store.ts` |
| 15 | A journal with a `gap` record of the cause `'unrecorded'` is refused as damaged, and `gapCount` is gone | `src/journal/format.ts` (`GAP_CAUSES`) |
| 16 | `mcpack enforce check` fails `wsl` on WSL (it reads no declaration), reads groups with `id -Gn <user>`, and refuses a `--policy-root` that isn't a directory | `src/enforce/checks/wsl.ts`, `src/enforce/cli.ts` |
| 17 | The tamper alarm in the report follows the checkpoint store in watch mode as in enforce mode | `src/serve.ts` (`tamperAlarmOf`), `src/enforce/report.ts` |
| 18 | `PERSISTED_LIMITS`' own comment still says a call whose worst-case `authorized` record wouldn't fit is denied at hold time; admission now measures exact sizes (§2.4, "Fitting a record"). The comment is inside a block the page compares word for word, so changing it is a source edit and is left for the phase gate | `src/contracts.ts` |
