---
gsd_state_version: 1.0
milestone: v2.0
milestone_name: Secure MCP Gate
status: planning
stopped_at: 21D merged but for its live run by 2026-12-31; then the freeze (21C PR 13), then the rest of Phase 22
last_updated: "2026-12-31T09:00:00.000Z"
last_activity: 2026-12-31 -- several tool servers and your own tools behind one gate are in main (21D)
progress:
  total_phases: 7
  completed_phases: 5
  total_plans: 63
  completed_plans: 62
  percent: 29
---

# Project State

## Project Reference

See: .planning/PROJECT.md (updated 2026-12-05)

**Core value:** Every tool call an agent makes through MCPack is decided against who is calling, what the agent declared it would do, and a sealed rulebook, and every decision can be proven afterwards.
**Current focus:** Phase 21D — Several tool servers behind one gate (the live run), then the freeze of ADR-004 (21C PR 13)

## Current Position

Phase: 21A of 16–22 (Separate-user enforcement, watch mode and `_meta`) — **complete, merged to `main` 2026-12-23** (PR #12, squash d19371b; PR #11 closed as carried by #12). CI on `main` after the merge: 16 of 16 jobs, first attempt (run 51272283869).
Record: `phases/21-response-hook-and-watch-only-mode/21A-PHASE-GATE.md` (gate results, the live runs, the speed comparison, the board's answers, the 21B, 22 and 2.1 carry lists).
**Open before the 2.0 release:** the judged latency runs (gated and durable, Node 22.23.3, idle machine; postponed by the board, 2026-12-22; the comparison on GitHub's runners showed no clear slowdown); `sameUserCheckReady`, off until they pass, then the board's explicit OK. The one-off `test/duties.test.ts` failure is explained and fixed: a flaw in the test (PR #15). Enforce mode on macOS is deferred (issue #13).
**Since then (2026-12-30):** Phase 21B, remote tool servers and a separate OS user for the tool server, is complete (14 PRs). Phase 21C (the response hook, sessions, data labels): PRs 1 to 12 are merged; PR 13, the ADR-004 freeze, waits for **Phase 21D**, several tool servers behind one gate, which the user moved into 2.0 on 2026-12-30. The design is approved and built (`21D-DESIGN.md`; #103 to #109 and #111 to #113); its live run is left. The board split the former 21B on 2026-12-26; earlier records say "21B" for both. Carry list: `21A-PHASE-GATE.md` section 11.

Phase: 20 of 16–22 (Adapter conformance and end-to-end example) — **complete, merged to `main` 2026-12-12** (PR #9, squash 18b0466; PR #8 closed as carried by #9). All 16 plans, the 3 fixes and the review fixes merged. The conformance suite `@llvs/mcpack/conformance`, the credential-free end-to-end example (`npm run example:e2e`, the `e2e-example` CI job on Linux and macOS) and ADR-004 v1 (`docs/contracts.md`) are on `main`. CI on the PR: all 14 jobs green (run 48942553614). Judged latency: every gated cell and three of four durable cells passed; the durable cell with a plan at N=32 failed its upper bound (disk-flush stalls), and the board accepted the run (2026-12-12): durable-path performance goes to a future phase.
Record: `phases/20-adapter-conformance-and-e2e-example/20-PHASE-GATE.md` (SC1–SC3, the requirements, the D-20 decisions, the board's decisions, the independent review, the judged run, the Phase 21 and Phase 22 carry lists).

Phase 19 (complete, merged to `main` 2026-12-11, PR #4, squash b444e33; CLAUDE.md refreshed in PR #6, 824d5eb; CI green on `main`, all 12 jobs; the 10 M-call soak passed on `main`, T-S1):
Plan: 17 of 18 merged into `feat/19-sealed-journal`, with the fixes (FIX-evidence-shape, FIX-surrogates, FIX-identity-surrogates, FIX-invisible-check, FIX-noplan-latency, FIX-mc5-fairness, FIX-iv14, FIX-duties A to D). 19-18: Task 1 (phase-gate record, docs, upgrade notes, requirements) and Task 2's board checkpoint done; the merge approval is requested next, after the final CI run.
Record: `phases/19-sealed-policy-shared-journal-evidence/19-PHASE-GATE.md` (SC1–SC5, the 19 requirements, every T-* test, the judged durable run, the real-client run, the duty review, the ADR change log 20–139, the board's decisions, the Phase 20 and Phase 21 carry lists).
**The board's decisions (2026-12-10/11, all 14 review items):** the release guard has two switches (`enforceReady: true`; `sameUserCheckReady: false` until Phase 21's separate-OS-user check, so nothing is published before it); the record accepted; the 19-01 remote branch deleted; "evidence first" accepted (carry unconfirmed evidence forward at compaction: Phase 20); compaction at 100 MiB and twice the snapshot; the benchmark client accepted; the SDK issue later (root cause in Node's `AbortSignal.any` cleanup); all security fixes accepted (F-1 with the duty review; descriptive ingress refusals to Phase 20); all known limits and public additions accepted; metrics kept internal until the Phase 20 ADR-004 revision (with a fence-refusal count); the deployment docs accepted; the 10 M soak dispatched once right after the merge to `main`, then weekly; the duty review's fixes accepted as built.
**Next: Phase 20** (adapter conformance and the end-to-end example; ADR-004 revised to v1), with the carry list in `19-PHASE-GATE.md` ("Phase 20 carry list", items 1–30). Phase 21 sets `sameUserCheckReady` once its check exists ("Phase 21 carry list").

Phase 18 (complete, merged to `main` 2026-12-09, PR #3; its open items for Phase 19 were all closed there, `19-PHASE-GATE.md`):
Plans 18-01..18-20 and 18-22 merged into `feat/18-gate-pipeline` (2026-12-07 to 2026-12-09), with review round 1 (R1-A, R1-B, R1-C), performance plan P1, the whole-millisecond clock fix and D-18-51's clock alarm. 18-20 real clients (2026-12-09): RC-1 (Claude Code), RC-2 (Claude Desktop, `--private-socket`), RC-3 (Claude Code, MRTR, one Accept) PASS; RC-4 WAIVED (D-18-50). Decisions D-18-01..51 in `18-CONTEXT.md`.

Phase 17 (complete):
Plan: 23 of 23 complete. 17-22 (2026-12-07): full local gate green (root 99.9% statements, oidc 100%), CI green on all 8 jobs, record in 17-PHASE-GATE.md. 17-15 PASS under the board's sounder method (run 6, 2026-12-07): N=1 added p99 0.699 ms (95% CI 0.638–0.741; limit 1 ms), N=32 0.416 ms (CI −0.051–0.916; limit 2 ms); wrap mode reported, not judged, 1.177 ms at N=1 (no budget, board). 17-21 complete (2026-12-07): CI on Node 22.13.0/22, SDK 2.x and SDK 1.x clients, the oidc job; CHANGELOG upgrade notes; docs without removed APIs; first CI run on PR #1 passed all 8 jobs. QA waves 8 and 9 closed. 17-20 complete (2026-12-07): FU-01 PASS 2 of 3 (Claude Desktop), FU-02 PASS (Claude Code renewal), FU-03 PASS (MRTR), FU-04 waived. Next: 17-22
Status: Phase 17 complete and merged to `main` (PR #1, squash `dfae37b`, 2026-12-07; board-approved). The D-17-02 dependency checkpoint passed (board, 2026-12-05)
QA: wave 3 QA passed 17-05, 17-06 and 17-23. Wave 4 QA passed 17-07 and 17-09 and confirmed the W3-M1 and W3-L1 fixes closed; its three LOW findings (W4-L1, W4-L2, W4-L3) are fixed and merged. Wave 5 QA passed 17-10, 17-11 and 17-12 and confirmed the W4 fixes closed; its two LOW findings (W5-L1, W5-L2) are fixed in 17-13. Wave 6 QA passed 17-13 and confirmed W5-L1 and W5-L2 closed; its LOW finding W6-L1 is fixed in 17-14. Wave 7 QA (17-14, 17-16, 17-15 harness) requested changes: W7-H1 and W7-M2 are fixed and merged; W7-M1 and W7-L1 are open (see below)
Last activity: 2026-12-06 — Wave 7 merged. 17-14: wrap mode is an in-process proxy on SDK 2.x through the shared assembly (tool list frozen at startup, only a copy of the arguments passed on), the legacy v1 session path is deleted, an invalid tool result becomes a fixed tool error in both modes (QA O1), unknown top-level config keys are refused (W6-L1), and `serveStdio` refuses a null stream. 17-16: roadmap success criterion 2 holds over real HTTP; a local test authorization server, the FU-02 renewal precursor and the board's FU-02 server; HTTP edge follow-ups (CORS on the metadata document, `Expect: 100-continue` answered only after authentication, a lingering 413). 17-15 Task 1: the 2026-07-28 latency harness and the shared corpus, with `perf-bench.ts` ported off `handleToolsList`. 1,916 root tests pass on Node 22, 99.9% statement coverage; `packages/mcpack-oidc` 356 tests pass

Progress: [█████░░] 5 of 7 phases merged (Phase 20 merged 2026-12-12); Phase 21A merged 2026-12-23, 21B complete, 21C one PR short, 21D one PR short, its live run (2026-12-31)

## Performance Metrics

**v1.0 milestone summary (historical):**

- 7 phases, 10 plans, 21 tasks across 4 days (2026-03-19 → 2026-03-23)
- 100 tests, 99.56% statement coverage
- 80.7% aggregate token reduction on real Stripe MCP (28 tools)
- 946 LOC src / 1,846 LOC tests

**v1.1 milestone summary (historical):** 5 phases (6–10), 11 plans, 2026-04-25 → 2026-04-27; 234 tests, 99.78% statement coverage.

**v2.0:** Phase 16 (spike) complete 2026-12-05. Phase 17: plan 17-01 complete 2026-12-06 (3 tasks, 3 files). v1.1.1 baseline on Node 22: 403 tests, 99.82% statement coverage. Wave 2 (17-02, 17-03, 17-04) complete 2026-12-06: 752 tests, 99.88% statement coverage. Wave 3 (17-05, 17-06, 17-08, 17-23) complete 2026-12-06: 1,198 root tests, 99.93% statement coverage (only `src/wrap.ts:41` uncovered); `packages/mcpack-oidc` 158 tests, 100% statement coverage; on SDK floor 1.0.0, 1,197 pass and 1 skips (the SDK 1.x HTTP client case). Wave 4 (17-07, 17-09) and the wave 3 QA fixes (W3-M1, W3-L1) complete 2026-12-06: 1,430 root tests, 99.94% statement coverage (only `src/wrap.ts:41` uncovered); `packages/mcpack-oidc` 352 tests, 100% statement coverage; on SDK floor 1.0.0, 1,429 pass and 1 skips (the same case). Wave 5 (17-10, 17-11, 17-12) and the wave 4 QA fixes (W4-L1, W4-L2, W4-L3) complete 2026-12-06: 1,720 root tests, 99.95% statement coverage (only `src/wrap.ts:41` uncovered); `packages/mcpack-oidc` 356 tests, 100% statement coverage; on SDK floor 1.0.0, 1,719 pass and 1 skips (the same case). Wave 6 (17-13) with the wave 5 QA fixes (W5-L1, W5-L2) complete 2026-12-06: 1,814 root tests, 99.95% statement coverage (only `src/wrap.ts:41` uncovered); `packages/mcpack-oidc` 356 tests, 100% statement coverage; on SDK floor 1.0.0, 1,813 pass and 1 skips (the same case). Wave 7 (17-14, 17-16, and 17-15's harness) complete 2026-12-06: 1,916 root tests, 99.9% statement coverage (2 of 2,144 statements uncovered, both defensive `.catch` bodies: `src/backend.ts:333` and `src/transport/http-edge.ts:751`; the old `src/wrap.ts:41` is gone); `packages/mcpack-oidc` 356 tests, 100% statement coverage; on SDK floor 1.0.0, 1,915 pass and 1 skips (the same case).

**v2.0 Phase 18 (2026-12-09, 18-21 local gate, Node 22.23.3):** 67 root test files, 3,079 tests, statements 99.83% (7,816/7,829), branches 98.76%, functions 99.6%, lines 100%; `packages/mcpack-oidc` 416 tests, 100% statements; `npm audit --omit=dev` 0 vulnerabilities; core has zero runtime dependencies. Judged latency (board method, D-18-47; `18-LC-latency.md` third full run, tree 0cfec6e): with a plan HL 1.241 ms (CI upper 1.267; limit 1.5) at N=1 and 15.372 ms (15.760; limit 20) at N=32; without a plan 0.730 ms (0.751; limit 1) and 0.713 ms (1.024; limit 2). All four PASS.

## Accumulated Context

- **Phase 22 (board, 2026-12-14): open-source security hygiene.** `SECURITY.md` with private reporting (GitHub security advisories); a publishing rule for the public repo (no unfixed holes in released versions in public files until patched; no deployment rulebooks, keys or private detectors in the repo); the `license` field in `package.json`. The repository stays public and MIT: the guarantees don't depend on secrecy, and the evadable heuristics (risk scoring, flow detection) are pluggable so deployments can keep their own private. See `ROADMAP.md`, Phase 22.

- **LIVE TEST AFTER THE PHASES (board, 2026-12-13):** once Phase 21's `_meta` design is built (Q7: progress relay, tracing keys, per-tool allow-list in enforce, pass-through in watch, reserved keys stripped, results cleaned), test it live with real clients (Claude Code, Claude Desktop and others) after the 2.0 phases are finished, before the release.

- **TO CHECK LATER AND RETEST (board, 2026-12-13): CI's durable latency step is flaky on GitHub's runners.** The Phase 20 merge's run (48996579163) failed `latency` on a 3.4 s runner flush (32 calls refused by the 2 s durable wait) and passed on rerun; PR #10 (docs only) failed the same job on a durable cell's upper bound (G0′d N=32, 60.8 against 51.7 ms). Retest on `main` several times to measure the failure rate, then decide the fix with the board. Details: `20-PHASE-GATE.md`, Phase 22 carry list item 18. 2026-12-26: PR #17 (documents and comments) failed the same cell once, 136.7 against 52.7 ms, and read 41.5 ms on the next run; at first slow-disk warnings didn't seem to explain it, but seven runs do: with 0 to 2 warnings the cell read 11 to 15 ms (three passes), with 25 to 44 it read 41, 84, 84 and 137 ms (one pass, three fails), while the in-memory figures stayed the same. The runner's disk decides.

- Phase 22 carry (21A round 4, board 2026-12-15): a content-key switch whose carried list doesn't fit one journal record (more than 95 usage windows or 90 admission records) is refused at startup in 21A; partitioning the carried list, the snapshot restating `mcpack/carried` past 4 MiB of state, and whether a switch should carry creation-rate debt alone (today it doesn't) come here (`21A-CONTRACTS-DRAFT.md` §2.3, §15).

- Phase 22 carry (21A round 4, board 2026-12-15): the reference file sink doesn't notice a file replaced (a same-name link) while it holds it open; check it with the cross-process file-sink lock. Until then the docs say not to rotate or replace files in the evidence directory while MCPack runs (§1.4, C21A-R4-6).

- Phase 22 carry, **before the 2.0 release** (21A round 4): a running copy's unlocked reads stop silently at a batch of a newer journal format (`src/journal/catch-up.ts:281`); make them stop the copy as at startup, where 21A already refuses a newer format with its own message and no truncation offer, in `mcpack journal verify` and `accept-truncation` too (§4; round 5). 2.0 is the older copy at the next format change.

- **21C carry (board, 2026-12-16; 21B before the split): agent identity review before ADR-004 is frozen.** 21C's contracts draft answers whether `Principal` and the evidence records need an agent field apart from `userKey` and `quotaKey`, for agents with their own identity (Workload Authorization Grant, agent identity tokens). Shape changes before the freeze; additions can wait for 2.x. Research: `.planning/AGENT-IDENTITY-SPIKE.md`.

- Phase 22 carry (board, 2026-12-16): a docs section on serving agents with their own identity through 2.0's configuration (the person claim or a person resolver), with what each choice means for quotas and self-approval.

- 2.1 carry (board, 2026-12-16): budgets at more than one level at once (agent, person, accountable entity such as a department), and a Workload Authorization Grant example with an external authorization server. MCPack still issues no identity (D6).

- 2.1 carry, **first item** (board, 2026-12-16): held calls answered as MCP tasks (`io.modelcontextprotocol/tasks`), off by default; research in `.planning/MCP-TASKS-SPIKE.md`, decision in `MCP-TASKS-FOR-HOLDS.md`. **It needs SDK 2.6 or later** (its `ext/tasks` runtime, marked experimental), while MCPack's minimum stays `^2.4.0` (board, 2026-12-22): the runtime is loaded only when the feature is on, and an older SDK is refused at startup with a message naming the version needed.

- 2.1 carry (21A round 4, board 2026-12-15): exact answers after a hold or plan write times out. 21A answers `UNAVAILABLE` (outcome unknown; no retry advice, since a late hold can be approved and run before a retry) with no record; a retry after the original was approved makes a fresh hold, a dedupe hit can read a queued hold that never lands, and a plan that lands late is orphaned until it expires (§2.7).

### Open items from Phase 18 (moved from `18-CARRY.md` by 18-21, 2026-12-09)

Grouped by when they are due. The source of each is in brackets; details in that plan's summary.

**Phase 19 (sealed policy, shared journal and evidence):** all closed in Phase 19; each is mapped in `19-PHASE-GATE.md` (requirements, tests, "Phase 18 deferrals, closed"). Kept below for the record.
- Set `package.json` `"mcpack": { "enforceReady": true }` with the durable journal, and update `test/release-guard.test.ts` (18-21).
- `denied` evidence record for raw-scan-refused `tools/call` messages: needs a refusal callback in both transports and a placeholder principal (18-07, CTO).
- Durable-store sweeps and compaction: the memory store's sweep scans and sorts every key each 60 s; plan records (`plan/`) are never deleted; outbox entries are never pruned and each delivery poll scans the whole outbox (no read-after-version in `StateStore`); `deadLetters()` and the approver `list` scan every `hold/` key per page (18-08, 18-09, 18-11, 18-12, 18-13, 18-14).
- Duty locks across copies: the hold-event delivery duty, the approver listener (one per deployment; ADR-004 decision 10), the journal assigning `seq`, webhook key IDs and check values in the configuration fingerprint. Events read after their hold's tombstone reach no one (counted `unscoped`) (18-13, 18-14).
- **Clients that start a stdio server twice** (18-20 RC-2, replaces the earlier era-probe note): Claude Desktop keeps two instances of one configured stdio server running (an older launcher and the `LocalMcpServerManager` pool that serves chats); SDK 2.x clients that negotiate the protocol can also start it twice in quick succession. On the default approver socket only one can listen, and per-process memory stores split holds between instances. Requirement: a shared durable store and the listener duty lock across copies. The CHANGELOG known limits warn stdio deployments with an approver listener until then.
- RD-10's restart, `kill -9`, compaction and key-switch forms and the two-copy forms of RD-*; H-6, RA-4, AP-10 (two copies), RA-12(b), FL-3, RA-1's cross-copy part on the file store (18-12, 18-PHASE-GATE).
- `EvidenceRecord.upstream` is stamped at commit by `withUpstreamEvidence`: the journal must hash each evidence record after that stamp (18-18).
- Gate time (D-18-51): restore the high-water mark from the journal at start (`observe` the journal's highest time); every store read must `observe`; copies sharing a store keep clocks within 5 s (document as a deployment requirement); the file store's clock implements `alarm()` (or reuses `createGateClock`); decide whether the journal retries the best-effort alarm record (`18-CLOCK-SUMMARY.md`). `gateClockOf` in `src/gate.ts` uses a store's own `clock` when it has one, so the durable store's clock must also return whole milliseconds (whole-ms fix).
- The raw-data retention cap on `deadLetter.retentionDays` (18-12).
- ~~Store-guard scope (found in 18-21): a `riskEngine` without a rulebook started in enforce mode and held calls in process memory.~~ Fixed in 18-21 review round 1 (CTO decision D-18-52): the guard refuses enforce mode on the memory store when a rulebook or a risk engine is present (test SS-7 (D-18-52)).

**Phase 20 (adapter conformance; ADR-004 revised to v1):** also the Phase 19 carry list, `19-PHASE-GATE.md` "Phase 20 carry list" (items 1–30: incremental compaction, the journal's encoding CPU, a priority lane for approver decisions, the hash method through the gate, `destroy()` returning a promise, a plan-revoke command, the webhook replay window, one canonicaliser, the ADR-004 revision with change-log items 20–139 and the metrics decisions, the duty review's residuals, descriptive ingress refusals, carrying unconfirmed evidence forward at compaction, the 10 M soak run after the merge, and more).
- The ADR-004 change log for Phase 20 (`18-CONTEXT.md` items 1–19 and each Phase 18 summary's change-log section; listed in `18-PHASE-GATE.md`), including moving `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` (`src/crypto/`) and the store types (`src/state/store.ts`) into `contracts.ts` (18-02, 18-03, 18-05).
- ADR-001's gate-time rule (RT-20) rewritten for D-18-51: system clock, high-water mark, 5 s backward-step alarm; no monotonic carry; backward steps only, since forward steps can't be detected without a reference.
- MRTR's 2025-stdio guard reads the SDK's deprecated `Server.getNegotiatedProtocolVersion()` (public in 2.4; MR-4 fails if it goes): record the negotiated version in MCPack's own transports (18-17).
- Vague-search fallback (17-20 finding 4).

**Later (no phase yet):**
- A startup warning for a rulebook tool whose name is over 128 bytes (documented as a known limit; needs a `src/` change) (18-09 / R1-C-10).
- Gate with neither rulebook nor risk engine has no sweep; nothing sets MCPack's operation ID there today. Reconcile (operation-ID retry) stays outside the per-person queue and can lose its 16 attempts under heavy concurrency. Revisit when something sets the operation ID (18-09, 18-11).
- Approver listener: direct TLS (Phase 18 ships proxy-only) (18-13).
- `mcpack-approve`: an `--attestation` option for `approve` and `deny` (18-16).
- Proxy mode: upstream auto-restart (policy, back-off, in-flight calls, restart evidence); killing the upstream's process group; MCPack-side protocol negotiation for 2026-07-28-only upstreams; an explicit upstream startup timeout (today the SDK's 60 s); a metric for dropped upstream diagnostics; an entry-level `stderr` option; several upstreams (moved into 2.0 on 2026-12-30: Phase 21D) (18-18). HTTP upstreams moved from this list into 21B (board, 2026-12-16).
- Only if users report breakage (D-18-50): extend the `PLAN_REQUIRED` answer with the `call_tool` route and `declare_intent`'s argument shape (revealing no caps), then rerun RC-4 (`--phase17-list`).
- **MCP tasks for held calls**, so agents learn approval outcomes without being prompted (board request 2026-12-08). Research note `.planning/MCP-TASKS-FOR-HOLDS.md` (no code change; protocol 2026-07-28 moved tasks to the `io.modelcontextprotocol/tasks` extension; SDK 2.4 has no runtime for it). **The CTO checks its revisit triggers at each phase close:** a Claude Code or Claude Desktop release advertising the tasks extension; an `@modelcontextprotocol/*` 2.x release with a tasks runtime; the start of Phase 20; user reports that agents don't learn approval outcomes. Due for the CTO's check at the Phase 18 close (18-21 Task 2).

**Board, later:**
- Self-approval per role: ADR-003 §5.2 rule 4 lets the rulebook allow it; 18-11 has only an internal, default-off gate option (`selfApprovalRoles`), and the signed-off rulebook has no field. Exposing it loosens security (18-11).
- Whether a tool's `deadLetter.overrideRole` must also differ from every approver role and every other tool's dead-letter role; 18-12 enforces only "not the tool's own dead-letter role" (18-12).
- ~~A public `handle.metrics()` for the operator counters~~ Done in Phase 19 (`handle.metrics()` is public, Q9 (a)); the remaining counters are Phase 20's Q6 (18-15, D-18-51).
- After an MRTR approval the model never sees the hold, and in RC-3 told the user prod "wasn't held": option, a short line in the result of a call that ran after approval (18-20).
- Lowercase variable names (`http_proxy`, `no_proxy`) can't be listed in a proxy upstream's `env` under `[A-Z_][A-Z0-9_]*`; documented; take to the board if users need them (18-18).

**Nits (fix when next touched):**
- `dispatchReserved`: a dispatch that throws synchronously leaves the abort listener on the caller's signal (a once-listener, collected with the signal) (18-09).
- Front-of-line runs (`enter(person, { front: true })`) are LIFO among themselves (18-11). ~~The sweep's `copy_died` and a live copy's timeout write can both settle one execution as uncertain (two `hold.uncertain` events)~~ fixed by the Phase 19 duty review (I-2, M-1) for that case. **Still open:** a late tool error after `handler_timeout` (outcome `uncertain`, `late: true`) passes I-2's early return and raises a second `hold.uncertain` event (found by the independent review of 2026-12-11; plan 20-08).
- 18-14's internal `webhookSubscriber` default name still includes the URL path; serve passes an origin-only default (18-15).
- `readPrivateTokenFile`'s error texts say "the developer approver's token file" when the CLI reads a verified approver token; add a label argument (18-16).
- ~~`TargetRule.each`'s TSDoc in `src/rulebook/types.ts` said "more than 256 elements"~~ Fixed in 18-21 review round 1: it says 130 (`MAX_TARGET_ELEMENTS`, R1-C-10).

### Decisions

All notes below tagged "For plan 17-21" were placed in the CHANGELOG upgrade notes, the README, the docs or the package READMEs by 17-21 (see `17-21-SUMMARY.md`), unless marked otherwise.

Decisions are logged in the PROJECT.md "Key Decisions" table; `LABELS.md` explains every decision label (D1–D9) and ID family.

**Phase 17 latency decisions (board, 2026-12-07):**

- Latency method (board, 2026-12-07, "Sounder test, then decide"): ADR-002 line 1 is judged with a process per run, 15 paired repetitions with alternating order, and the Hodges–Lehmann estimate's exact 95% CI; PASS only if the CI's upper bound is within the limit. Limits unchanged. Run 3's 2.324 ms came from wrap cells in the same process; an independent review (agy, external round 1 of 3) partly agreed and recommended this method
- Wrap-mode latency (board, 2026-12-07): document wrap mode's overhead (about 1.2 ms at N=1), set no budget, keep going; revisit if users report it

**Phase 17 decisions (2026-12-07), from 17-21:**

- RSA key bounds in `checkKeyForAlg` (board): RS256/PS256 keys 2048–8192 bits; public exponent odd, 3 ≤ e < 2^32
- CI keeps SDK 1.x client coverage as `sdk1-client-compat` (CTO; the SDK 1.0.0 floor is a merge gate)
- `docs/index.md` is the MkDocs landing page; `docs/docs.md` is a byte-for-byte copy of README.md, checked in CI (CTO)
- Scope limits for principals and the custom resolver bound: Phase 20 (ADR-004 revision). `TenantMode`, `PersonSource`, `IssuerMetadata`: export on demand, not breaking (CTO)

**v2.0 decisions that shape Phase 17 onward (board, 2026-11-30 and 2026-12-05):**

- D4, the SDK and protocol target: the client test bar was not met (only Claude Code speaks protocol 2026-07-28), so option (a) applies: ship on SDK 2.x serving both protocol eras, keep v1.1.x with 6 months of security fixes
- `call_tool` joins `search_tools` and `declare_intent` as the standard surface, because clients only let the model call listed tools
- D8, where state lives, revised: every copy of a deployment on one machine shares one journal, with an OS write lock per batch
- D5, deployment shape: build mode first; wrap mode rebuilt as an in-process proxy
- Node 22.13 or later for every use
- Approved holds run on approval at most once; unknown outcomes become dead letters an operator settles
- Enforce mode requires a separate OS user; otherwise watch mode
- [Phase 17-01]: SDK 2.x dependency change approved as `approve-defaults` (D-17-02, D-17-39; board 2026-12-05, PR #7): `@modelcontextprotocol/server ^2.4.0` required peer, `node ^2.1.2` and `client ^2.4.0` optional peers, SDK 1.x kept as a dev dependency only; the six D-17-39 defaults bind later plans (see `17-01-SUMMARY.md`)
- One company per deployment; approvers scoped to the caller's tenant
- The same person is recognised by a configured stable person claim (red-team finding RT-03)
- Latency budget per machine: 1 ms + 2 × fsync_p99; default evidence profile `facts`

**Historical (v1.x), kept for reference:**

- [Roadmap]: Handler replacement over proxy pattern — use `setRequestHandler()` to intercept tools/list and tools/call (superseded in v2.0 by D5)
- [Roadmap]: Keyword search only for v1 — semantic search deferred to v1.1
- v1.0: Import Tool type from @modelcontextprotocol/sdk/types.js for NodeNext resolution
- v1.0: Export tokenize() and STOP_WORDS from index-builder for reuse by search module
- v1.0: MCPackEngine is internal — not exported from package entry point
- v1.0: Handler capture via _requestHandlers Map with defensive check and clear error
- v1.0: Fallback to config.tools when original handler throws or returns empty
- v1.0: MCPackHandlerContext required on handler — handlers always receive context
- v1.0: Throw on empty tools replaces console.warn — empty is developer mistake
- v1.0: Config snapshot at setup prevents external mutation after mcpack() call
- v1.0: Harness uses npx tsx for direct TS execution, separate from vitest
- v1.0: Copy README.md to docs/index.md (not symlink) for CI and MkDocs compatibility
- DEC-BOARD-01 to DEC-BOARD-05 (2026-04-25): v1.1 = Search & Observability; v1.2 = Partner Hub (superseded); semantic search in v1.1; zero-dependency core; adapter packages for model and auth dependencies
- v1.1: `EmbeddingProvider = (texts: string[]) => Promise<number[][]>`; adapter at `packages/mcpack-embeddings/` with `@huggingface/transformers ^4.0.0`; adapter does not re-export core types

### Pending Todos

- ~~Board question: audit the SDK peers~~ Decided (board, 2026-12-07): CI fails on critical advisories in the full tree (SDK peers included); high stays a warning
- ~~Before PR #1 merges to `main` (the docs site deploys from `main`): the landing page shows the 2.0 API while `npm i @llvs/mcpack` still installs 1.1.x; reconcile, or merge only at the 2.0 release~~ Decided (board, 2026-12-07, option 2): the docs site deploys only on a published GitHub release
- Board: merge PR #3 (Phase 18) after the CTO's push and green CI (18-21 Task 2); present the board-visible items in `18-PHASE-GATE.md`
- CTO: `18-21-SUMMARY.md` after Task 2 (the plan's output). (The ROADMAP's Phase 18 plan boxes and Progress row, and the Phase 17 requirement boxes that `17-PHASE-GATE.md` records as met, were updated in 18-21 review round 1; the Phase 17 items it doesn't record are listed in `REQUIREMENTS.md`'s notes.)
- Plan Phase 19 (sealed policy, shared journal and evidence), taking in the Phase 18 open items above
- Phase 22: ~~bump packages/mcpack-embeddings' peer range to 2.0 and its Node floor~~ Done 2026-12-28 (#47): 1.2.0 works beside MCPack 1.1.x and 2.0, not published yet; CHANGELOG link definitions; the migration guide notes that class-instance tools must declare `readonly [key: string]: unknown`

- ~~Plan Phase 18 (gate pipeline and declared plans), taking in the 17-20 findings~~ Done: planned 2026-12-07, executed 2026-12-07 to 2026-12-09
- ~~Plan 17-15~~ Done 2026-12-07: PASS on the second run (see `17-15-SUMMARY.md`)
- ~~Wrap-mode latency cells in the harness (board, 2026-12-07)~~ Done: measured in their own process (`npm run latency:wrap`); 1.177 ms at N=1 and 1.535 ms at N=32 added p99, reported not judged; board: document, no budget
- ~~QA: re-verify the W3-M1 and W3-L1 fixes, and run wave 4 QA (17-07, 17-09)~~ Done: wave 4 QA passed and confirmed both fixes closed; its three LOW findings (W4-L1, W4-L2, W4-L3) are fixed and merged.
- ~~QA: run wave 5 QA (17-10, 17-11, 17-12)~~ Done: wave 5 QA passed; its two LOW findings (W5-L1, W5-L2) are fixed in 17-13.
- ~~QA: run wave 6 QA (17-13)~~ Done: wave 6 QA passed; its LOW finding W6-L1 is fixed in 17-14.
- ~~QA: run wave 7 QA (17-14, 17-16)~~ Done 2026-12-07: request changes; W7-H1 and W7-M2 fixed and merged, W7-M1 and W7-L1 open
- ~~Plan 17-21: the SDK-1 CI jobs and the `--omit=dev` audit need rework for SDK 2.x peers~~ Done in 17-21 (see `17-21-SUMMARY.md`, A1)
- ~~Before Phase 19 planning: board confirmation of D9~~ Done: `PLAYBOOK.md` records D7 and D9 confirmed by the board on 2026-12-05.

### Blockers/Concerns

- ~~v1.1.1 (PR #4) is unmerged~~ Resolved: PR #4 merged 2026-12-06 (ed3f123); plan 17-01 checked the gate (D-17-01).
- The SDK 2.x packages are Apache-2.0, not MIT as the 2026-12-05 checkpoint brief said (SDK 1.x is MIT). The board accepted Apache-2.0 on 2026-12-06.
- ~~D7 and D9 have no recorded board vote~~ Resolved: `PLAYBOOK.md` records D7 (stay on TypeScript) and D9 (enforce mode refuses when evidence can't be written; watch-only records a gap) confirmed by the board on 2026-12-05.
- No committed config typechecks `test/` (`tsconfig.json` covers only `src/`). Plan 17-21 (CI) should add one. A throwaway strict check after wave 3 (2026-12-06) found 22 errors with `src/` and `test/` included: `core.test.ts` 14, `analytics-integration.test.ts` 4, `semantic-index-build.test.ts` 1, and 3 in `packages/mcpack-embeddings/src/minilm.ts`, which a harness imports. With the embeddings package's `src/` and `test/` also included it is 23; `packages/mcpack-oidc` adds none. All of them predate wave 3. (This line said 26 before; the 4 `test/roles.test.ts` errors in that count are gone.) After 17-10, the 3 embeddings-package errors remain, through the import in `test/harness/intent-benchmark.ts`; `17-10-SUMMARY.md` gives an option. After wave 7 the same throwaway check finds only those 3 errors (the embeddings package's dependencies are not installed); `test/` has none, and the `perf-bench.ts` `handleToolsList` error is gone. For plan 17-21.
- `npm audit --omit=dev` doesn't cover the SDK peer packages, because they are also dev dependencies (found in 17-01). For plan 17-21.
- ~~Four test files assert exact `console.warn` counts that will change in 17-23: `build`, `wrap`, `hybrid-ranking` and `semantic-index-build`.~~ Closed: 17-23 needed no warn-count changes.
- QA L-4: the exported RoleConfig type changed shape (v1.1.1 code that reads role lists no longer compiles); 17-21's upgrade notes must cover it. ~~17-23 must make the runtime accept what the type allows.~~ Done: wave 3 QA confirmed both entry points accept the v2 `{ inherits, tools }` format and `allowAll: true`.
- Retrospective lessons carry forward: verify SDK conventions up front; audit peer dependencies against actual imports; close each milestone when it ships.

Carried forward from the wave 3 review (CTO, 2026-12-06):

- ~~17-05 puts no byte limit on a hop's `iss`, the tenant label, the person value, `clientId` or allowlisted claim values; only the 16 KiB token cap bounds them. For plan 17-12.~~ Done in 17-12 (QA W3-L2): each is capped at 256 bytes, and an over-limit value refuses the token.
- ~~The identity exports are not in `src/index.ts` yet (`FrozenIssuer` is already exported from `src/identity/config.ts`, because declaration emit needs it). Since 17-12 they include `createRoleMapping`, `createIdentityRuntime`, the static helpers and their types. For plan 17-13.~~ Done in 17-13: the package entry exports the identity types (`IdentityConfig`, `TrustedIssuerConfig`, `StaticPrincipalConfig`, `RoleMappingRule`); the identity factories stay internal.
- ~~The OIDC verifier factory must check every option when it is built (throw at startup), with upper bounds on clock skew and RSA key size. For plan 17-09.~~ Done in 17-09.
- ~~`keyFor` failures must log their own diagnostics, because `verifyJws` drops the error. For plan 17-09.~~ Done in 17-09.
- ~~`verifyJws` refuses a token with no `typ`, so identity providers that omit `typ` won't work; the package README must say so. For plan 17-09.~~ Done in 17-09.
- CI has no job for `packages/mcpack-oidc` (it needs the root `npm ci` first), and nothing typechecks the package's `test/`. For plan 17-21.
- The HTTP edge has no aggregate body cap: each authenticated caller can hold up to `maxBodyBytes` until `requestTimeoutMs` (8, 32, 128 and 512 MB at 2, 8, 32 and 128 stalled clients). Per-caller body budgets for authenticated callers belong to Phase 18 (admission limits under a flood, FL-1/FL-2); operators should put a connection limit in front, and the docs must say so.
- ~~HTTP edge follow-ups, for plan 17-16: the protected-resource metadata document has no CORS and `OPTIONS` gets 405; answer `Expect: 100-continue` only after authentication (Node's `checkContinue` event); a 413 still destroys the connection at once, so a client mid-upload may not see it (consider lingering, as for the other refusals).~~ Done in 17-16: CORS with a fixed preflight on the metadata document, 100 Continue sent only after authentication (servers from `createHttpServer`), and a lingering 413.
- HTTP edge design notes: early refusals (401, 403, 404, 405, 415) half-close and discard input for at most 2 s per connection, buffering nothing; this relies on Node's HTTP server calling `socket.destroySoon()`, and tests catch a change. The `Origin` check is hostname-based (the SDK's `validateOriginHeader`).
- QA, HTTP edge: one unreproduced run (128 authenticated stalled clients, client heap capped at 1 GiB) reported 17 answers of 400 and 18 bytes more than sent; four reruns were exact. Try to reproduce it with client and server in separate processes, and add a randomized chunking property test of `readLimitedBody`. Also test a pipelined second request during the linger window, and many lingering connections at once.
- ~~A `defaultRole` named like an `Object.prototype` member gets a warning, not a refusal. For plan 17-12.~~ Done in 17-12: `validateStaticConfig` in `src/identity/static.ts` refuses it and checks the static configuration's byte limits. 17-13 wired it into build mode and deleted the `src/build.ts` warning; 17-14 wired it into wrap mode and deleted the `src/wrap.ts` warning.
- `validateRoleConfig` in `src/roles.ts` is no longer called by any `src/` code, only by its own tests: remove it or fold its tests into the v2 path. For plan 17-21 (17-13 left it, because `src/roles.ts` was not in its files).
- A 17-23 test pins that leaving the options out throws; it is the only guard against the removed fallback coming back.

Carried forward from the wave 4 review and the wave 3 QA fixes (CTO, 2026-12-06):

- ~~QA W3-H1 (open): under heavy memory pressure on macOS, a few connections in fresh processes received duplicated 64 KiB blocks of their own earlier data at the socket layer, before any MCPack code ran (no cross-connection data). Investigation continuing against plain Node net/http servers.~~ Closed: not an MCPack defect. It was sending-side duplication on macOS under memory pressure (the Node client only); a plain `node:net` server reproduced it, and a Python client got 0 in 24 runs. A report upstream needs the board's approval.
- W3-M1: a closing connection ignores up to 8 more requests, then is destroyed. A request pipelined in the same write after an async 401 from a slow `authenticate` is still processed (standard HTTP/1.1, as Node's own close does); the docs must say so. For plan 17-21.
- ~~W3-L1: `src/roles.ts:330` copies role lists with `Array.from(value)`, which reads sparse slots through `Object.prototype`, so pollution before startup could add a tool name (low). For plan 17-13 or 17-21, with the `validateRoleConfig` cleanup.~~ Done as QA W4-L1: role list slots are read as own properties, so a hole is refused at startup.
- 17-07 now validates `session.ttl` when the engine is built (0, negative, NaN and Infinity throw; v1.1 accepted them silently). For plan 17-21's upgrade notes.
- ~~With duplicate tool names the engine uses the first definition; startup should refuse duplicates. For plans 17-13 (build mode) and 17-14 (wrap snapshot). The 17-11 gate uses the last definition for both its index and its handler, so until then the two disagree.~~ Done in 17-13: `createMCPackServer` and `assemble` refuse duplicate names at startup; 17-14 gives wrap mode the same refusal through `assemble`.
- A 17-07 re-fetch by name records no analytics event (accepted as is).
- 17-09: `checkKeyForAlg` in `jws.ts` has no upper bound on the RSA modulus (the 8192-bit cap applies only at JWKS import) and no bound on the RSA exponent. For plan 17-21.
- `packages/mcpack-oidc`'s vitest config leaves `src/index.ts`, which now holds `createOidcVerifier`, out of coverage. For plan 17-21, with the package CI job.
- The OIDC README must state the stale-key policy: keys are never served past `maxKeyAgeMs` (default 10 min), so a JWKS outage longer than that refuses every token from that issuer; operators can raise it to 24 h. For plan 17-21's docs.
- An optional warm-up fetch when the OIDC verifier is created (a wrong `jwksUri` first shows at the first request) is not planned; revisit if operators ask.

Carried forward from wave 4 QA and the wave 5 review (CTO, 2026-12-06):

- OIDC discovery accepts an https `jwks_uri` on a private, link-local or loopback host (the issuer must already be trusted). Decision: no blocking in v2.0; the README must tell operators they can pin `jwksUri`. For plan 17-21's docs.
- ~~Some tests still use the engine's legacy search path after 17-10: `handleToolsList` callers in `test/harness/perf-bench.ts`, `test/semantic-index-build.test.ts` and a legacy block in `test/core.test.ts`, plus the wrap-mode blocks in `test/analytics-integration.test.ts`. Port them before the method is deleted. For plan 17-14 (17-13 ported the build-mode analytics tests only).~~ Done: 17-14 ported the analytics wrap blocks and `semantic-index-build`, removed the `core.test.ts` legacy blocks and deleted the method; 17-15 ported `perf-bench.ts`.
- `test/harness/perf-bench.ts` keeps the v1.1 workload (one handle per engine sweep) so results stay comparable; a cold first run fails the 5 s index-build check only because of the model download (accepted as is, 17-10).
- ~~The gate and the engine take the role snapshot separately (`GateOptions.roles`). Both must get the same snapshot, or search and calls disagree. For plans 17-13 and 17-14.~~ Done in 17-13: `assemble` gives one snapshot to both.
- ~~The gate refuses every call when there is no principal, even with `allowAll`. Build mode and stdio must always supply the static (implicit) principal by default, or v1.1-style setups break. For plans 17-13 and 17-14.~~ Done in 17-13: stdio serves the static principal, or a built-in local principal with no role under `allowAll`; roles with neither a static principal nor `defaultRole` make `serveStdio` refuse.
- ~~The gate never calls `server.projectCallToolResult`, which the SDK asks for when a result carries `structuredContent`. Decide and wire it for build handlers and wrap mode. For plans 17-13 and 17-14.~~ Done in 17-13: the gate projects every `tools/call` result for the connection's era.
- The gate drops a top-level `__proto__` argument key (as the SDK's direct path does) and passes nested ones as data. Refusing prototype keys belongs to Phase 18's raw-byte scan (R-16).
- ~~17-13 should assemble the identity layer in the order `17-12-SUMMARY.md` gives: gate mode, identity snapshot, the static config validated against the roles, the role mapping, then the identity runtime, whose `authenticate` goes to the HTTP edge. For plan 17-13.~~ Done in 17-13 (`assemble` in `src/serve.ts`).
- An empty `defaultRole` is refused since 17-13 wired in the static config (v1 read it as "no role"), and a build tool without a handler function is refused at startup (v1.1 failed on each call). For plan 17-21's upgrade notes.
- ~~`test/wrap.test.ts` uses `a@b.com`, a real domain, as test data; switch to `a@example.com`. For plan 17-21, or 17-14 if it touches that file. (`test/build.test.ts` was switched in 17-13.)~~ Done in 17-14.
- LOW, open: a principal's scopes have no size or count limit, and a custom resolver is not bounded by the 16 KiB token cap. Decide at the ADR-004 revision (Phase 20) or in plan 17-21.
- The static config's `userKey` may be up to 1024 bytes (17-12), the one identity value over 256, because it may mirror a verified person key. Record it at the ADR-004 revision (Phase 20).

Carried forward from wave 5 QA and the 17-13 review (CTO, 2026-12-06):

- Wave 5 QA confirmed W4-L1, W4-L2 and W4-L3 closed. W4-L3's corrected worst case: the old reader used about 68 MB extra for a 256 KiB body; the fixed one uses about 10 MB at the full 1 MiB cap (closed by the wave 4 fix round).
- QA W5-L1 (the gate accepted a null principal: fail-open if the wiring passed on `resolve()`'s null) and W5-L2 (a backend error whose `message` getter throws leaked the secondary error's text): fixed in 17-13, in the 17-11 gate and backend.
- ~~QA O1: a result with invalid content items becomes an SDK `-32602` validator error (about 3.4 KB, none of the handler's values). The preferred direction is for MCPack to check the shape and return `Tool "<name>" failed: ...` with `isError`. Decide for build and wrapped results in plan 17-14.~~ Done in 17-14: in both modes an invalid result becomes `Tool "<name>" failed: the tool returned an invalid result`.
- ~~Wrap mode must get the same result projection, stdio identity rules and duplicate-name refusal through `assemble`. For plan 17-14.~~ Done in 17-14.
- Docs: `handle.destroy()` does not close open stdio connections or HTTP listeners; stdio serves only the static principal (custom resolvers are HTTP-only); stdio refuses to serve with roles but no static principal or `defaultRole`; a handler's own `Error` message reaches the client by design (v1.1.1 behaviour). For plan 17-21's docs.
- `TenantMode`, `PersonSource` and `IssuerMetadata` are not exported (they are reachable through `IdentityConfig`). Revisit in plan 17-21 if users need them; adding them later is not breaking.

Carried forward from wave 6 QA and the 17-14 and 17-16 reviews (CTO, 2026-12-06):

- Wave 6 QA confirmed W5-L1 and W5-L2 closed; real clients passed 14 of 14 over stdio and 10 of 10 over HTTP, across three client kinds.
- QA W6-L1 (unknown top-level config keys were accepted silently) and `serveStdio({ input: null })` falling back to stdin: fixed in 17-14. The upgrade notes must say both are now refused. For plan 17-21's upgrade notes.
- Docs still show removed APIs: `packages/mcpack-embeddings/README.md` shows `const handle = await mcpack(server, ...)`, and `docs/analytics.md` and `docs/semantic-search.md` name `SessionRegistry` and `handleToolsList`. For plan 17-21's docs.
- Wrap-mode upgrade notes: a listed, allowed tool the wrapped server can't call now answers `Tool "<name>" failed: Method not found` (v1.1: `Unknown tool`); `SearchToolResponse.session_id` is removed; SDK 1.x servers are unsupported for wrap (documented, not refused); `mcpack()` refuses a non-server with a new message. For plan 17-21's upgrade notes.
- Wrap configs refuse `name` and `version` (they come from the wrapped server and would be ignored). For plan 17-21's upgrade notes.
- Non-object `structuredContent` in wrap mode (CTO decision: don't pin the inner era): a wrapped `McpServer` returns it as `{ result: ... }` to every client kind; only a wrapped low-level `Server` refuses it (its own SDK does, as for any 2025-era client), which gives the fixed tool error. The only difference from build mode is that a 2026-07-28 client sees `{ result }` instead of the raw value. Pinning needs an API change (`mcpack` taking a factory), so not in v2.0. For plan 17-21's docs.
- Wrap mode detects QA O1 by the SDK's "-32602 Invalid tools/call result" wording, pinned by a test (17-14 decision 2). Revisit on every SDK upgrade.
- A deployment that mounts `edge.listener` on its own HTTP server keeps Node's automatic 100 Continue (a helper is possible later), and refused connections can be held for up to 2 s (the linger). For plan 17-21's docs.
- The FU-02 server is ready for the board: `npx tsx test/harness/fu02-server.ts`, ports 3916 and 3917, with passphrase rules; `--self-test` is loopback-only. The two-service public split (`--role as` and `--role mcp` over https) is untested until a real deployment. For plan 17-20.

Carried forward from wave 7 QA and the 17-15 profiling (CTO, 2026-12-07):

- The CORS change on the protected-resource metadata document (17-16: `Access-Control-Allow-Origin: *` and a fixed preflight, only on that document) was approved by the board on 2026-12-07.
- W7-H1 (fixed): the FU-02 passphrase form's CSP `form-action 'self'` made Chromium block the redirect after the POST and burn the one-time passphrase. The CSP now lists `'self'` plus the validated redirect_uri's origin; an origin that could inject a directive gets the bad redirect_uri error. Checked in Chromium; Firefox not checked.
- W7-M2 (fixed): test intervals measured with `Date.now()` broke on a host whose wall clock steps back (about 2.9 s every ~32 s under WSL2). Every test interval now uses `performance.now()`.
- W7-M1 (fixed: `src/backend.ts` passes the gate's signal and adds no timeout of MCPack's own; confirmed 2026-12-11): wrap mode caps calls at 60 s (the inner client's default request timeout) and does not forward cancellation; v1.1 had neither limit. Direction: pass the gate's signal through and let the caller's timeout govern; document it for 17-21.
- LOW, open (found in 20-08, 2026-12-11): a run on approval's transport failure is recorded as `tool_error`, not `lost_reply`: `toBackend` turns any backend rejection into a tool error, so after `uncertain` it takes §4.3 (a)'s path (an `uncertain` record, the error text stored as the result) instead of being dropped. Same outcome (`uncertain`); only `errorClass` and one extra record differ. Pre-existing. Decide at 20-16 (fix, or carry to Phase 21).
- LOW, open (found in 20-15a, 2026-12-11): the journal's torn-tail repair allows exactly 4 MiB (`src/journal/recover.ts:62`, `:592`), while the board's accepted errata reads "4 MiB" as one maximum batch, 44 bytes more. So a torn final batch of the largest size is refused (fails closed: startup stops for an operator) where it could be repaired. Decide at 20-16: a one-line fix to one maximum batch, or record the stricter figure.
- Revisit trigger (20-06): on a 2026-07-28 instance, the MRTR prompt decision reads the request's own envelope revision, which equals what the SDK binds while 2026-07-28 is the only modern revision. Revisit when an `@modelcontextprotocol/*` 2.x release adds another modern revision.
- For 20-15b (`docs/contracts.md`, found in wave 2): §4.3 (b)'s result guard is "the hold's latest execution" (no `tombstoneUntil` applies only to (a)'s `uncertain` case); §7's held-call sentence holds for any principal, not only a large one (20-07a measures the practical limits); `docs/approvals.md` says `hold.uncertain` is at most once per execution; open item 3's `validate.ts:665` is a rolling-cap ID; Appendix B gains the reserved-prefix rulebook check.
- For 20-15b (found in wave 3): the store checks' doc text says a store that never answers takes about 2.5 minutes to report (each call gets core's 10 s); §2.4's "a `v` it doesn't know" is built as a whole number from 1 (`checkpoint.ts`), and the file store hands such a line to startup unchecked; `docs/approvals.md`'s receiver rules say to keep one `seen` map and never delete signature entries (20-07b's removal floor); `verifyHoldWebhook`'s floor survives clearing the map. 20-11a added two operator texts, [DOCUMENTED] (CTO decision; not signed text): `MCPack: at shutdown, <step> failed (<message>); the shutdown went on.` and `MCPack: handle.destroy() was called; this copy starts no approver listener.` (`createApproverListener()` after `destroy()` refuses). List both in `docs/contracts.md` and the stopping-a-copy docs. 20-11a also ends a sink write's wait as soon as it is aborted (a sink ignoring its signal holds no stop) and waits for approval decisions in flight at step 2.
- For 20-16 (found in wave 3): the hold estimate in `src/holds/admit.ts` writes roles as 64 plain characters (179 bytes of slack covers escaped roles, measured); `principalKeyBytes` shadows `issuerBytes` for tokens (an issuer within a few tens of bytes of 2,048 passes, but every token from it fails the key limit; known limit); CI latency on 0ef46d0 read about 0.3 ms higher at N=1 than Phase 19's CI figures (the next runs read 1.31 and 1.61 ms: runner noise; the judged run decides).
- BOARD DECIDED 2026-12-11: D-20-10 closes as "key check only" (no Stripe scenario planned). Earlier note, kept for the record (20-13b): D-20-10's Stripe scenario can't be built as decided. Stripe's MCP server no longer has a refund tool whose arguments name the amount; refunds go through the general `stripe_api_write` with free-form `parameters`, Stripe holds refunds for its own approval by default for agent keys, and from 2027-01-11 accepts only agent API keys and OAuth. Built: the test-mode key check (15 cases) and the runbook section; a valid test key exits 2 with "not in this release". CTO recommendation: move the redesigned scenario to Phase 22 (hold `stripe_api_write` on `/stripe_api_operation_id` = `PostRefunds`, `denyIf` `/livemode`, checked against a live `tools/list` with the board's test key); the counting upstream stays the CI proof (REQ-v2-e2e-example names the Stripe flow an optional manual check). If unanswered, present at 20-16's checkpoint.
- For 20-16 (20-13b): the example's `canonicalise` (`examples/e2e/ledger.ts`) still turns a `Date` or `Map` into `{}`; core refuses them. Fix with any review fixes, or record.
- For 20-15b (20-15c): the code writes 179 core rule IDs and 11 fact names (§8.6 lists 9: add `hold.request_too_large`, `operatorKey`); the vocabulary test checks every frozen list; seven reserved prefixes have no ID yet (`call`, `mcpack`, `response`, `run`, `schema`, `tool` until the rename, `watch`). CTO approved four renames before the 2.0.0 freeze: `plan.unknown_or_other_principal` → `plan.handle_not_string`, `role.unknown_tool` → `tool.unknown`, `caller.check_failed` → `caller.check_unavailable`, `dead_letter.expired` → `dead_letter.retention_ended`.
- 20-15c audit findings: (1) duplicate `hold.request_unreadable` in `rulesFired`: fixed in 20-15c; (2) `hold.switch` never written, the key switch marks a running hold `uncertain` with no evidence record: 20-FIX-1; (3) a wrap/proxy call past its timeout may be recorded `quota.completed_late` at once (MCPack's abort result taken as the tool's answer): 20-FIX-2, reproduce first; (4) IDs with no writing path in 2.0 (`raw_scan.hook`, `quota.operator_release`, the reconcile family, `quota.*_error`, `rules.no_entry`): for 20-16, keep listed or mark reserved.
- For 20-16 board item 7 (20-15b): v1 carries code wording beyond the signed draft, accepted by the CTO as describing Phase 20 code, for the board at close-out: `whenActive` resolves for an active listener before an already-aborted signal is looked at; `formatReport` prints a heading line; `checkEvidenceSink` stops a run stalled past 3 × `sinkTimeoutMs`; `sampleEvidenceRecords` takes a count from 1 to 1,000,000; the full list is in `20-15b-SUMMARY.md`. The contracts test now also holds [PUBLIC, STABLE] declarations outside `src/contracts.ts` (marked blocks).
- Independent phase review (D-20-21), round 1 on 134c4c8: fresh Claude (0 blocker, 4 major, 12 minor, 9 nit) and Gemini Neon (2 blocker, 7 major, 4 minor, 1 nit); reports in the local review archive. Round-1 fixes merged: 20-RV-1 (example auditor), 20-RV-2 (core), 20-RV-3 (conformance). Round-2 fixes in progress: 20-RV-4 (shutdown blockers: `settlesBy` with an infinite deadline, step order under a spent bound), 20-RV-5 (core), 20-RV-6 (conformance, the file sink, M1), 20-RV-7 (example).
- Independent review round 2 on dca5997: fresh Claude (round 1: 21 of 25 fixed, 3 partly, 1 by decision; new 0 blocker, 1 major, 4 minor, 5 nit) and Gemini Neon (round 1: 10 of 14 fixed, 4 partly; new 0 blocker, 3 major, 3 minor, 1 nit). Both found the same major: two file-sink instances writing the same batch at once store it twice, and I4 never overlaps writes. CTO decision: I4 overlaps writes; the file sink serialises instances within a process; across processes it relies on the drain's lock, with one residual case (a local write hung past the journal's close bound at shutdown) documented in §15.1 and the known limits; a cross-process file-sink lock is Phase 22 carry. Round-2 fixes: 20-RV-8 (sink, suite), 20-RV-9 (example), 20-RV-10 (shutdown and duties), 20-RV-11 (store checks), 20-RV-12 (plan admission). One review round remains under the 3-round cap.
- BOARD DECIDED 2026-12-12 (D-20-20): the judged runs on 7c4f97c (Node 22.23.3, idle board machine) passed all four gated cells (Gp′ 1.149 / 14.401 ms against 1.5 / 20; G0′ 0.699 / 0.525 against 1 / 2) and three of four durable cells; Gp′d at N=32 had HL 20.002 ms (Phase 19: 20.723) but a 95% upper bound of 39.2 ms against 32.12 ms (F = 6.0602 ms), from two of 15 repetitions with disk-flush stalls (flush p99 54 and 145 ms; the other 13 at 12.6–15.2 ms). The board accepted the run; performance work on the durable path goes to a future phase.
- Review round 3 (Gemini only, to save usage at the board's request 2026-12-12): of its 7 round-2 findings, 5 fixed, 1 partly (B2 per batch and R3, by decision), 1 not (#6, `policyHash` against the manifest: Phase 22); new: 1 minor, fixed in 20-RV-13 (shutdown's quiet waits for checkpoint appends). Review closed at the 3-round cap.
- BOARD DECIDED 2026-12-11: evidence sink rule 3 is tightened: idempotence holds against what the storage holds now, across instances open at the same time (review finding M1). The suite's idempotence check opens two instances at once; MCPack's file sink is fixed to meet it (20-RV-6).
- Phase 21 carry (20-RV-1, CTO decision): within a hold, `held`/`approval`/`completed`/`uncertain` carry the hold's content hash (tool and arguments) as `argHash`, while the run's `authorized` carries the call's argument hash (arguments alone). Both fit the signed shape; choosing one changes stored values, so Phase 21 decides it before the 2.0.0 freeze. v1 §9.1 documents both (20-RV-7).
- For the board at close-out (20-RV-7): v1 §0.4 says Phase 21 may change only the parts it lists. Settling `argHash`'s input (the Phase 21 carry above) needs the board to add it to that list when accepting v1 (CTO recommendation), or to accept today's two forms as final.
- Phase 22 carry (20-RV-7): `mcpack manifest check --json` could print the normalised rulebook's `policyHash`, so an auditor can tie every record to the reviewed manifest.
- Phase 22 carry (20-RV-5): the manifest loader's error names the raw `JSON.parse` message, which can quote the operator's own file (documented text); a wrapped server whose `tools/call` result is a string may not answer until the handler timeout (unverified).
- For the board at close-out, v1 wording added in review round 2 (describing the code, beyond the signed draft): §14.4 rows for I4, I5, S1–S3, B1, D1, C1, C4, R3, R4, X3, X4, V1, V2 say what each stricter check does (20-RV-6); §9.4 rule 3's tightened wording (board-approved); §15.1 one sentence on a sink write that never settles, safe by rule 3 (20-RV-4, CTO decision to keep the signed bound); §15.2 `manifestToolPins` refusals and §2.3's operator line naming a long issuer (20-RV-5).
- Phase 22 carry (20-RV-9): the example can't check the idempotency key across attempts or tie the execution ID to a record without a dead-letter re-dispatch in the example or the execution ID in the hold's view; a deterministic "durable before acting" check needs an fsync shim under the gate.
- 20-16 follow-up decisions (CTO, 2026-12-11; recorded in 20-PHASE-GATE.md at close):
  - run on approval's transport failure recorded as `tool_error`: fixed in Phase 20 as 20-FIX-3 (`lost_reply`, existing values only);
  - torn-tail repair allows exactly 4 MiB, not one maximum batch (44 bytes more): fails closed; Phase 22 carry (hardening), CHANGELOG known limit;
  - `admit.ts` hold estimate writes roles as 64 plain characters: accepted as is (179 bytes of slack measured and pinned by a test);
  - `principalKeyBytes` shadows `issuerBytes` for tokens: CHANGELOG known limit; Phase 22 carry (a startup check on configured issuers);
  - a sealed principal failing the check on read logs no operator line (`hold.request_unreadable` is the record): accepted for 2.0;
  - listener metrics after close: fixed in 20-11a;
  - rule IDs with no writing path in 2.0: kept in the catalogue (20-15c);
  - the example's `canonicalise` and `Date`/`Map`: fix with the review fixes, else record;
  - a build handler wrapping the abort reason in its own error counts as answering (20-FIX-2): accepted, documented;
  - `duties-review.multi.ts` I-4 (T2b) failed once under load locally (passed 12/12 alone; CI green): watch in 20-16's local gate.
- Phase 22 carry (20-FIX-1, CTO decision): a deployment-key switch closes a pending call hold (`closed`) and a pending plan hold (`expired`) with no closing record and no event; `closed` has no evidence phase, so a record needs a format change. Nothing ran; the `held` record stays. CHANGELOG known limit.
- 20-15c corrected `docs/evidence.md`'s D9 sentence: after `JournalFailedError` the `journal.failed` record is lost (the journal rejects every commit), not written.
- W7-L1 (open; Phase 22, per Phase 20's Q8): bad config shapes (`mcpack(server, null)`, malformed fallback tools, `createMCPackServer(null)`) give raw TypeErrors instead of `MCPack: ...` messages. Fails closed.
- QA observation: a wrapped result with no `content` key is accepted (the SDK defaults it to `[]`) and passes extra keys through; build mode turns the same value into JSON text. For 17-21's docs.
- 17-18 notes: the guards parse `src/` with the TypeScript compiler; IE-2 allows exactly one name, `WRAP_CLIENT_INFO` in `src/backend.ts` (sent by MCPack's inner wrap client, never read). The `_meta` canary tests use SDK 2.x clients only (the 17-17 client helper cannot send `_meta`). The IG-9 test wraps `createHttpEdge`'s `factory` and `importNode` options, so renaming them needs a one-line test change.
- 17-17 notes: `server/discover` works only as a 2026-07-28 request (with `_meta`, and over HTTP with the `MCP-Protocol-Version` and `Mcp-Method` headers), which is SDK behaviour; 2026-07-28 tool results carry a `_meta` with the server's name and version (the wrapped server's in wrap mode). For 17-18 and 17-21.
- 17-15 profiling: per-request ES256 verification plus token parsing is about 60% of MCPack's added CPU (about 100 µs per call), which queues at N=32; the N=1 tail is young-generation GC pauses tipping past 1% of calls. Off-thread verification measured worse. The harness's G0′ N=1 p99 runs higher than in a fresh process, probably from sharing one process with the L2 and W1c runs (not confirmed).
- `packages/mcpack-oidc` has no lockfile, so `npm ci` cannot run in it; its tests run on the root install. For plan 17-21's CI job.

Carried forward from the 17-15 fix and its QA (CTO, 2026-12-07):

- The N=1 margin is thin (0.952 ms against 1 ms; 5 of 5 paired repetitions under 1 ms). A slower server CPU could tip it; the remaining N=1 cost is mostly GC-pause tail, not verification. Watch it when Phase 18/19 add per-call work.
- The harness reuses one token, so nearly every call is a cache hit; a new token's first call pays full verification (about 0.06 ms p50, 0.14 ms p99).
- L2 (loopback HTTP, reported) still shows about 13 ms added p99 at N=32: the full Node edge over sockets.
- QA-1715-M1 (open, medium, performance): the cache's oldest-first eviction gets slower near large `maxEntries` (about 14 µs per insert and about 2 ms spikes at 65,536). Fix with batch eviction or a ring buffer. Default 1,024 is unaffected.
- QA-1715-L1 (noted, no change): a token with a trusted `iss` and an unknown `kid` can force a key-set refetch, which empties the cache, at most once per `minRefetchIntervalMs` (30 s) per issuer.
- QA-1715-I2: fetch-face handlers now see a Request with no body (as on the Node face). For plan 17-21's changelog.
- The `verifiedTokenCache` option (on by default, `false` to disable) is new public API in `packages/mcpack-oidc`. For plan 17-21's docs and upgrade notes.

### Quick Tasks Completed

| # | Description | Date | Commit | Directory |
|---|-------------|------|--------|-----------|
| 261130-wcu | v1.1.1 hygiene patch (H1 harness cold sessions, H2 SDK floor 1.0.0, H3 CI, version 1.1.1; unpublished) | 2026-11-30 | cf1fb07..8f99ae0 (branch `fix/v1.1.1-hygiene`) | removed 2026-12-06 (planning-files rule) |

### Backlog & Roadmap

- **Phase 999.1:** CI/CD pipeline, delivered by v1.1.1 (PR #4): CI runs on every PR.
- **Phase 999.2 (backlog):** MCP Inspector demo asset; listed under v2.x in `ROADMAP.md`.

## Session Continuity

Last session: 2026-12-12
Stopped at: Phase 20 merged to `main` (PR #9) at the board's approval; PR #8 closed as carried by #9
Resume file: None

**Next action when resuming (Phase 21):** plan Phase 21 from ROADMAP Phase 21 and `20-PHASE-GATE.md`'s "Phase 21 carry list" (`sameUserCheckReady`; the `argHash` decision), planned by hand in the usual `.planning/phases/21-…/` layout (no GSD commands; board, 2026-12-11); run like Phases 19 and 20 (D-20-01).

**Earlier (Phase 20, done 2026-12-12):** the board's approval of the phase-gate record and items 1 to 7 (ADR-004 v1 among them), the Stripe sentence removed from REQ-v2-e2e-example, PR #8 closed as carried by PR #9, and the squash merge of PR #9 (18b0466).

**Earlier (Phase 19, done 2026-12-11):** the final CI run on the PR (all 12 jobs green on 36e27c3), the board's merge (PR #4, b444e33), CI on `main` (all 12 jobs green on 824d5eb), and `soak.yml` dispatched once on `main` (T-S1 PASS; board, item 13).

**Earlier (Phase 18):** the CTO runs the private-content check, pushes, and updates draft PR #3; CI on all jobs (including `latency` and `ph2-timing`) is recorded in `18-PHASE-GATE.md` "CI run"; the board reviews the board-visible items and approves the merge to `main`. Then plan Phase 19.

Earlier (Phase 17):

**Next action when resuming:** board decides on merging PR #1 to `main`; then Phase 18. Landing-page/npm mismatch decided (board, 2026-12-07, option 2): the docs site deploys only when a GitHub release is published (or by manual run), so it stays on 1.1.x until 2.0.0 is released. Publishing 2.0.0 must include a GitHub release so the site updates. 17-20's four findings (clients may skip tools/list; MRTR approvals invisible to the model; MRTR form needs a toggle; vague searches return nothing) are in 17-20-SUMMARY for Phases 18–20. Merging PR #1 to `main` needs the board.
