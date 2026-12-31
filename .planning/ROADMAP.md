# Roadmap: MCPack

## Milestones

- ✅ **v1.0 MCPack** — Phases 1-5 (shipped 2026-03-23)
- ✅ **v1.1 Search & Observability** — Phases 6-10 (shipped 2026-04-27)
- ⛔ **v1.2 Partner Hub** — Phases 11-15 (never started; superseded by v2.0 on 2026-11-30)
- 🚧 **v2.0 Secure MCP Gate** — Phases 16-22 (in progress; Phase 16 complete)

A v1.1.1 hygiene and security patch (harness method, SDK floor, CI, role-resolution fix) runs outside the milestones as a GSD quick task on PR #4.

## Phases

<details>
<summary>✅ v1.0 MCPack (Phases 1-5) — SHIPPED 2026-03-23</summary>

- [x] Phase 1: Foundation and Leaf Modules (2/2 plans) — completed 2026-03-20
- [x] Phase 2: Core Engine and Wrap Mode (2/2 plans) — completed 2026-03-20
- [x] Phase 3: Build Mode (2/2 plans) — completed 2026-03-21
- [x] Phase 4: Testing and Integration Harness (2/2 plans) — completed 2026-03-22
- [x] Phase 5: Documentation and Release Prep (2/2 plans) — completed 2026-03-22
- [x] Phase 5.1: Landing Page (inserted) — completed 2026-03-22

Planning files for this milestone were removed on 2026-12-06 under the planning-files rule (board decision).

</details>

<details>
<summary>✅ v1.1 Search & Observability (Phases 6-10) — SHIPPED 2026-04-27</summary>

- [x] Phase 6: EmbeddingProvider Interface + Adapter Scaffold (2/2 plans) — completed 2026-04-26
- [x] Phase 7: Semantic Index Build Pipeline (2/2 plans) — completed 2026-04-26
- [x] Phase 8: Hybrid Ranking Query Path (2/2 plans) — completed 2026-04-27
- [x] Phase 9: Tool Usage Analytics (2/2 plans) — completed 2026-04-27
- [x] Phase 10: Harness, Coverage, Docs, npm Publish (3/3 plans) — completed 2026-04-27

Planning files for this milestone were removed on 2026-12-06 under the planning-files rule (board decision).

</details>

<details>
<summary>⛔ v1.2 Partner Hub (Phases 11-15) — SUPERSEDED 2026-11-30</summary>

Never started. The board decided on 2026-11-30 that v2.0 is a secure MCP gate and replaces v1.2 (decision D1). Phase 11 (multi-source) moved to v2.x, Phase 12 (role resolver) into Phase 17, Phase 13 (HTTP transport) into Phase 17 as Streamable HTTP, Phase 14 (Google resolver) became the generic OIDC adapter in Phase 17, and Phase 15 (release) became Phase 22. Planning files for this milestone were removed on 2026-12-06 under the planning-files rule (board decision).

</details>

### 🚧 v2.0 Secure MCP Gate (In Progress)

**Milestone Goal:** ship `@llvs/mcpack@2.0.0`, a gate for MCP tool calls that verifies every caller, holds agents to declared plans, decides each call deterministically against a sealed rulebook (allow, deny, or hold for a person), keeps a durable evidence record of every decision, and works when a client starts several copies of the server.

**Sources:** `ROADMAP-v2-DRAFT.md` (the board-reviewed draft) and the design the board accepted on 2026-12-05 in `phases/16-sdk2-identity-spike/`: ADR-001 (session identity and state), ADR-002 (SDK target, deployment modes, latency budget), ADR-003 (plan binding, holds, approvals), ADR-004 (interface contracts v0), the threat model and the spike report. Where an ADR changed the draft, the ADR wins; the changes are listed at the end of this milestone section. Every label is explained in plain words where it first appears, and `LABELS.md` lists them all.

**Phase numbering:** Phases continue from 16. The numbers 17 to 22 are the ones the accepted ADRs use when they assign work and tests, so they are fixed.

- [x] **Phase 16: SDK 2.x and identity spike** - The 11 open questions answered with evidence; four ADRs, the threat model and the spike report accepted by the board (completed 2026-12-05)
- [x] **Phase 17: SDK 2.x port and identity foundation** - MCPack on SDK 2.x for both protocol eras; callers verified through one identity hook; `call_tool` in the standard surface; principal-bound handles (merged to `main` 2026-12-07, PR #1)
- [x] **Phase 18: Gate pipeline and declared plans** - Every call decided by one pipeline; `declare_intent` plans with budgets and targets; holds that run on approval at most once; approver API, hold events and dead letters (complete pending board merge, 2026-12-09) (merged to `main` 2026-12-09, PR #3)
- [x] **Phase 19: Sealed policy, shared journal and evidence** - Sealed rulebook; the durable journal shared by every server copy; evidence records, sinks and checkpoints; the durable latency budget met (merged to `main` 2026-12-11, PR #4)
- [x] **Phase 20: Adapter conformance and end-to-end example** - Anyone can prove their own engine and sink behave; a credential-free end-to-end example in CI; ADR-004 revised once (merged to `main` 2026-12-12, PR #9)
- [x] **Phase 21A: Separate-user enforcement, watch mode and `_meta`** - Enforce mode only with a separate OS user (else watch, one mode per deployment); watch-only mode; `_meta` forwarded under rules (merged to `main` 2026-12-23, PR #12; the release guard's last switch waits for the judged latency runs)
- [x] **Phase 21B: Remote tool servers** - Proxy mode to a remote MCP server over HTTPS; a tool server that runs as its own OS user, without the gate's keys or journal
- [ ] **Phase 21C: Response hook, sessions and cross-tool rules** - Responses can only raise risk; per-person sessions; data labels and rules on them; the four guarantees; ADR-004 frozen for 2.0.0
- [ ] **Phase 21D: Several tool servers behind one gate** - One MCPack in front of any number of MCP servers and tools written in code; before the freeze of ADR-004
- [ ] **Phase 22: Hardening, docs and the 2.0.0 release** - Threat-model audit and fuzzing, docs and migration guide, board checkpoint, publish 2.0.0

## Phase Details

### Phase 16: SDK 2.x and identity spike
**Goal**: Answer the open questions before anyone writes a plan, and get the design accepted.
**Depends on**: Board decisions D1–D4, D6 and D8 of 2026-11-30 (v2 is a gate; core boundary; evolve this repo; SDK target; identity verified, never issued; where state lives)
**Requirements**: REQ-v2-design-accepted, FU-17
**Success Criteria** (what was TRUE at completion):
  1. Each of the 11 questions (Q1 to Q11) is answered with a code spike, a test or a cited source (`16-SPIKE-REPORT.md` §1)
  2. Client and plan-declaration tests ran on real clients against pass thresholds committed before testing (`16-THRESHOLDS.md`)
  3. The threat model was written before ADR-003 and ADR-004 (64 threats TM-01 to TM-73; 36 security requirements R-1 to R-36)
  4. Three independent red teams attacked the design; all 28 design gaps they found (RT-01 to RT-28) are fixed in the ADRs
  5. The board accepted ADR-001 to ADR-004, the threat model and the spike report on 2026-12-05
**Plans**: spike (run with `/gsd-spike`; outputs in the phase folder, no PLAN.md files)

### Phase 17: SDK 2.x port and identity foundation
**Goal**: MCPack runs on SDK 2.x for both protocol eras, and two callers on one HTTP endpoint are separate, verified principals that each see only their own role's tools.
**Depends on**: Phase 16 (accepted design); board approval of the dependency changes (SDK 2.x peer dependency, and any dependency of the OIDC adapter package)
**Requirements**: REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-wrap-as-proxy, REQ-v2-runtime-floor, REQ-v2-ingress-edge, REQ-v2-schema-delivery, REQ-v2-search-detail-levels, REQ-v2-v1-compat, REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-oidc-adapter, REQ-v2-tenant-namespaces, REQ-v2-role-mapping, REQ-v2-no-token-passthrough, REQ-v2-approver-identity-groundwork, REQ-v2-latency-remeasure, R-1, R-8, R-11, R-21, R-36, FU-01, FU-02, FU-03, FU-04, FU-05, FU-18, FU-19
**Success Criteria** (what must be TRUE):
  1. Two principals with different roles on one endpoint each get their own role's `search_tools` results and call outcomes, on protocol 2026-07-28 and on 2025-era clients, over stdio and Streamable HTTP; a handle minted for one principal is refused for the other exactly like an unknown handle; two clients sharing one principal each get schemas delivered correctly (security requirements R-1, "no state keyed by transport session", and R-21, "identity in both eras").
  2. An HTTP integration test with a local test issuer and generated tokens (never recorded real ones) refuses with 401: wrong audience, a token naming several audiences (red-team finding RT-19), expired, `alg: none`, HMAC key confusion, another issuer, a retired key, a string `nbf`, a non-URL `aud`, a delegation chain over 8 hops, a missing person claim, and an empty or missing tenant claim; it accepts key rotation and delegation; a refreshed token keeps the same budget key and person key (R-8, "what a principal carries"; FU-18, FU-19).
  3. Startup refuses: the static resolver over HTTP unless explicitly enabled (and always in enforce mode); a trusted issuer with neither a person claim nor a hook in enforce mode; `sub` named as the person claim for an issuer that offers only pairwise subjects; role configurations that tests RR-1 to RR-4 forbid (R-36, "role resolution").
  4. `call_tool` is gated exactly like a direct call: tests CT-1 to CT-4 pass (R-11, "`call_tool` in the standard surface").
  5. v1.1 behavioural tests pass with only import and SDK-shape changes and the documented v2 changes, and the re-measured non-durable decision path on protocol 2026-07-28 adds at most 1 ms p99 at 1 concurrent call and 2 ms at 32 over bare SDK 2.x (ADR-002 line 1).
  6. The real-client follow-ups are run or explicitly waived: Claude Desktop over HTTP through a short-lived public deployment (FU-01), OAuth renewal on real clients (FU-02), MRTR and a Cursor stdio chat (FU-03, FU-04, optional), and the default tool surface is decided (FU-05).
**Plans:** 23 plans in 10 waves (plan checker passed on iteration 2, 2026-12-05). Plans marked ⏸ stop for a person: the board, or the CTO.

Plans:
**Wave 1**
- [x] 17-01-PLAN.md — (wave 1) ⏸ Open Phase 17 safely: confirm the starting point, then get the board's approval for the dependency change, then make it

**Wave 2** *(blocked on Wave 1 completion)*
- [x] 17-02-PLAN.md — (wave 2) Lay the two foundations every later plan uses: the identity contracts exactly as the board accepted them, and the v2 role rules
- [x] 17-03-PLAN.md — (wave 2) Build the test identity kit that every identity test in Phases 17 and 18 uses
- [x] 17-04-PLAN.md — (wave 2) Build MCPack's own byte readers: the shared ingress pieces, the HTTP body reader, and the stdio transport the SDK's `serveStdio` will use

**Wave 3** *(blocked on Wave 2 completion)*
- [x] 17-05-PLAN.md — (wave 3) Turn a verified token into a verified caller, and validate the identity configuration at startup
- [x] 17-06-PLAN.md — (wave 3) Create the OIDC adapter package and its JWS verification core
- [x] 17-08-PLAN.md — (wave 3) Build MCPack's HTTP ingress edge in front of the SDK's per-request handler
- [x] 17-23-PLAN.md — (wave 3) Wire the v2 role rules from 17-02 into both v1.1.1 entry points and update the v1.1 tests whose behaviour deliberately changes

**Wave 4** *(blocked on Wave 3 completion)*
- [x] 17-07-PLAN.md — (wave 4) Evolve the engine for v2 schema delivery: principal-bound handles, opt-in elision, detail levels and strict `search_tools` arguments
- [x] 17-09-PLAN.md — (wave 4) Finish the OIDC adapter: the JWKS key cache, OIDC discovery and the public `createOidcVerifier` factory

**Wave 5** *(blocked on Wave 4 completion)*
- [x] 17-10-PLAN.md — (wave 5) Port the hidden callers of the engine's legacy search API (flagged in `17-PATTERNS.md`) to the v2 search path, so the legacy path can be deleted when wrap mode is ported
- [x] 17-11-PLAN.md — (wave 5) Build the transport-agnostic gate: the standard tool surface, `call_tool`, the single call path with its opaque denial, and the build-mode backend
- [x] 17-12-PLAN.md — (wave 5) Finish the identity layer: the configured role mapping, the static resolver, and the identity hook (`authenticate`) that serves both the agent endpoint and the approver endpoint

**Wave 6** *(blocked on Wave 5 completion)*
- [x] 17-13-PLAN.md — (wave 6) Port build mode (`createMCPackServer`) to SDK 2.x by assembling the pieces built so far: roles, identity, engine, gate, the stdio transport and the HTTP edge

**Wave 7** *(blocked on Wave 6 completion)*
- [x] 17-14-PLAN.md — (wave 7) Rebuild wrap mode as an in-process proxy on public SDK interfaces, then delete the legacy v1 session path
- [x] 17-15-PLAN.md — (wave 7) Re-measure the non-durable decision path on protocol 2026-07-28 and record it against the accepted latency budget
- [x] 17-16-PLAN.md — (wave 7) Prove the identity rules end to end over HTTP, and build the OAuth renewal precursor and the server the board uses for FU-02

**Wave 8** *(blocked on Wave 7 completion)*
- [x] 17-17-PLAN.md — (wave 8) Prove roadmap success criterion 1 end to end: two principals, separate roles, both protocol eras, both transports, both modes
- [x] 17-19-PLAN.md — (wave 8) ⏸ Measure the token cost of the two candidate default tool surfaces, get the CTO's decision, and apply it
- [x] 17-20-PLAN.md — (wave 8) Prepare and run the board-operated real-client follow-ups, and record the results in the phase folder

**Wave 9** *(blocked on Wave 8 completion)*
- [x] 17-18-PLAN.md — (wave 9) Lock in two invariants with tests that fail loudly if a later change breaks them: the token never passes the edge, and the code uses only public SDK interfaces with peers equal to imports
- [x] 17-21-PLAN.md — (wave 9) Keep CI meaningful for the SDK 2.x code, record Phase 17's breaking changes as upgrade notes, and correct the docs where they show removed APIs

**Wave 10** *(blocked on Wave 9 completion)*
- [x] 17-22-PLAN.md — (wave 10) ⏸ Close Phase 17: run the full gate locally, hand over to the CTO for the private-content check, the push and the draft PR, then watch CI on the exact Node floor and record it

**Cross-cutting constraints:**
- Each task's commit typechecks and leaves the suite green

### Phase 18: Gate pipeline and declared plans
**Goal**: Every `tools/call` goes through one deterministic decision pipeline; tools that need a plan run only inside an approved one; calls above the caps are held for a person and, once approved, run by the gate itself, at most once.
**Depends on**: Phase 17
**Requirements**: REQ-v2-decision-pipeline, REQ-v2-risk-engine, REQ-v2-declare-intent, REQ-v2-rolling-caps, REQ-v2-forward-canonical, REQ-v2-direct-call-reconcile, REQ-v2-proxy-upstreams, REQ-v2-mrtr-optional, REQ-v2-dev-approver, REQ-v2-latency-cpu-ci, R-2, R-4, R-5, R-6, R-7, R-9, R-15, R-16, R-22, R-23, R-24, R-25, R-26, R-27, R-28, R-31, R-32, R-35, FU-06, FU-09, FU-10, FU-11, FU-12, FU-13, FU-16
**Success Criteria** (what must be TRUE):
  1. With the same principal, arguments, policy hash, engine version, budget state and clock, the outcome and rules fired are always the same (property test); a tool that needs a plan refuses calls without an approved one; calls over a plan's count, amount, time window or targets are denied or held; a plan above the automatic caps is never approved automatically, and no response reveals a cap (plan-hint tests PH-1 to PH-5, split-action tests SP-1 to SP-4, plan-target tests PT-1 to PT-3).
  2. 100 concurrent calls against a plan with budget for 10 give exactly 10 allowed calls and 10 effects at a counting test upstream; plans each under the automatic cap can't together pass the per-person cap; an upstream timeout after the upstream succeeded leaves the budget charged.
  3. Type-confusion and raw-input cases (string numbers, NaN, negatives, oversized integers, duplicate keys including escaped ones, prototype keys, unknown keys, excess nesting, oversized bodies) are refused before any bounds check on stdio and HTTP (ADR-003 test 7, ingress test AV-4, FU-06), and the payload forwarded upstream is exactly the validated canonical form.
  4. Approvals follow the approver rule (tests AP-1 to AP-16); an approved hold runs at most once, started by the gate, with every plan check and the current rules re-run (hold tests H-1 to H-12, run-on-approval tests RA-1 to RA-13 in their single-copy form); the agent's check-back never runs or charges anything (CB-1 to CB-6); uncertain runs become dead letters that only an operator settles or re-dispatches (RD-1 to RD-16).
  5. The approver view shows the target in full with invisible characters escaped (VW-1 to VW-3, FU-09); hold events reach only their scoped subscribers and signed deliveries can't be replayed (EV-1, EV-2); admission limits hold under a flood (FL-1, FL-2).
  6. CI checks the non-durable decision path against ADR-002 line 1 on protocol 2026-07-28, and core still has zero runtime dependencies.
**Plans:** 22 plans in 14 waves (planned 2026-12-07; revised after the plan check and the board's rulebook sign-off the same day). Plans marked ⏸ stop for a person: the board, or the CTO.

Plans:
**Wave 1**
- [x] 18-01-PLAN.md — (wave 1) Raw-byte scan and canonical arguments on stdio and HTTP
- [x] 18-02-PLAN.md — (wave 1) `StateStore` contract, in-memory store (tests only in enforce mode), same-batch evidence and outbox records
- [x] 18-03-PLAN.md — (wave 1) Deployment keys: config fields, key-file helper, pluggable `KeyProvider`
- [x] 18-04-PLAN.md — (wave 1) ⏸ Board sign-off of the `rulebook` shape (done 2026-12-07)

**Wave 2**
- [x] 18-05-PLAN.md — (wave 2) Sealing, keyed digests, `requestState` codec, display escaping and mixed-script flag
- [x] 18-22-PLAN.md — (wave 2) Keys in the config, async startup (`createMCPackServer` returns a Promise), end-to-end key refusal

**Wave 3**
- [x] 18-06-PLAN.md — (wave 3) Rulebook validation and policy hash; `RiskEngine` with a rule-only reference engine

**Wave 4**
- [x] 18-07-PLAN.md — (wave 4) The decision pipeline, stages 1–7; startup refusal of reserved arguments

**Wave 5**
- [x] 18-08-PLAN.md — (wave 5) `declare_intent` (listed and via `call_tool`), plans, caps, targets, admission; PH-2 timing job

**Wave 6**
- [x] 18-09-PLAN.md — (wave 6) Atomic quota reservations, rolling caps, cumulative thresholds, direct-call reconcile

**Wave 7**
- [x] 18-10-PLAN.md — (wave 7) Holds, `HeldResult` and the agent's check-back
- [x] 18-19-PLAN.md — (wave 7) ⏸ Latency CI (ungated and plan-gated) and zero-deps CI check; a miss stops for the board

**Wave 8**
- [x] 18-11-PLAN.md — (wave 8) Run on approval: rule AR, `ApprovalQueue`, `CallerStatusCheck`

**Wave 9**
- [x] 18-12-PLAN.md — (wave 9) Dead letters: settle, re-dispatch, override role, `ProofVerifier`
- [x] 18-14-PLAN.md — (wave 9) Hold events: outbox delivery, scoped subscribers, signed webhooks
- [x] 18-17-PLAN.md — (wave 9) Optional MRTR hold prompt (one Accept)

**Wave 10**
- [x] 18-13-PLAN.md — (wave 10) Approver API listener (Unix socket, POSIX-only) and `HoldView`

**Wave 11**
- [x] 18-15-PLAN.md — (wave 11) Approval-connector interface, helper and reference webhook connector

**Wave 12**
- [x] 18-16-PLAN.md — (wave 12) Developer CLI approver `mcpack-approve` (`src/bin`, published as `dist/bin`)
- [x] 18-18-PLAN.md — (wave 12) Proxy mode, one stdio upstream (PATH plus listed env vars only)

**Wave 13**
- [x] 18-20-PLAN.md — (wave 13) ⏸ Board-operated real-client re-run (deploy/email scenario): declare, hold, approve on Claude Code and Desktop

**Wave 14**
- [x] 18-21-PLAN.md — (wave 14) ⏸ Close Phase 18: local gate, latency re-measure, release guard, board-visible items, CI, phase-gate record

### Phase 19: Sealed policy, shared journal and evidence
**Goal**: Every decision can be proven later; state and evidence survive crashes, restarts and several server copies; a slow or failed sink never blocks a call; and the durable path meets the latency budget.
**Depends on**: Phase 18 (decision D9, what happens when evidence can't be written, was confirmed by the board on 2026-12-05)
**Requirements**: REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest, REQ-v2-evidence-failure, REQ-v2-analytics-view, REQ-v2-latency-durable-ci, R-3, R-10, R-12, R-13, R-14, R-17, R-18, R-19, R-20, R-29, R-30, R-33, FU-07, FU-08
**Success Criteria** (what must be TRUE):
  1. The lock-handoff latency test (ADR-001 T-M9) runs first and decides between a shared journal with a per-batch lock and thin relays to one gate process; then 2 and 6 copies of one deployment share plans, holds, grants, budgets, caps and the evidence chain (T-M1 to T-M7, T-M10), and Claude Desktop and Cursor work without a per-copy launcher (T-M8).
  2. After `kill -9` and a torn final write, every decision that took effect has its record; a torn tail is quarantined; any other damage refuses startup and presents both recovery options (T-C1 to T-C5); a restart doesn't restore spent budget or used approvals, and Phase 18's restart and cross-copy tests pass on the file store (H-6, T-R1, RA-1, RA-4, RA-5, RA-12(b), FL-3, AP-10).
  3. With the sink down, decisions continue until the buffer limit; at the limit and on a disk write failure, enforce mode and watch-only mode behave as decision D9 says; replay after a crash doesn't duplicate acknowledged records; a mismatched policy hash stops startup.
  4. Records hold keyed hashes and only what the evidence profile allows (`facts` by default; byte scan RA-9 per profile); with a checkpoint store, a rolled-back or rewritten journal is refused (T-C4, T-C6, T-J1, T-J3); hash switches are one-way (T-S3, T-M5); sizes stay bounded (T-S1, T-S2); time never goes backwards (T-T1, T-T2, FU-07); compaction waits for acknowledgement (FU-08).
  5. The gate's added p99 latency, including the durable write, stays within 1 ms + 2 × fsync_p99 at 32 concurrent calls on the Phase 16 benchmark, checked in CI on Linux storage with a two-copy cell; the gate measures fsync at startup and warns above the configured ceiling.
**Note** (board decision, 2026-12-06): evidence records name the upstream server for every forwarded call, even when there is only one, so v2.1's multi-server support doesn't change the record format.
**Note** (board decision D-19-44, 2026-12-09): copies of one deployment share one machine in 2.0; copies on several machines (a cluster mode) are the first item after 2.0.
**Plans**: 18 plans in 8 waves (`19-PLAN-OUTLINE.md`); record in `19-PHASE-GATE.md`

Plans:
**Wave 1**
- [x] 19-01-PLAN.md — (wave 1) ⏸ T-M9 lock-handoff decision test (board Q10: option (1) with I-worker, D-19-45)
- [x] 19-02-PLAN.md — (wave 1) ⏸ Board sign-off of the format and configuration draft (done 2026-12-09)
- [x] 19-03-PLAN.md — (wave 1) Journal I/O layer: FileOps and the failed state, directory rules, filesystem checks, fsync probe, lock module

**Wave 2**
- [x] 19-04-PLAN.md — (wave 2) Journal format, both hash chains, recovery and damage refusal
- [x] 19-05-PLAN.md — (wave 2) Evidence records: the union, the profile, a record for every decision
- [x] 19-06-PLAN.md — (wave 2) Sealed manifest, generation and configuration fingerprint

**Wave 3**
- [x] 19-07-PLAN.md — (wave 3) File store for one copy, group commit, durable wait, `handle.metrics()`
- [x] 19-10-PLAN.md — (wave 3) Operator CLI `mcpack`

**Wave 4**
- [x] 19-08-PLAN.md — (wave 4) Several copies of one deployment on one journal
- [x] 19-09-PLAN.md — (wave 4) Evidence sinks, the buffer and D9
- [x] 19-11-PLAN.md — (wave 4) Analytics as a view over evidence

**Wave 5**
- [x] 19-12-PLAN.md — (wave 5) Single duties across copies (listener, events, drain, sweep, compaction)
- [x] 19-13-PLAN.md — (wave 5) Checkpoints and tamper detection
- [x] 19-14-PLAN.md — (wave 5) Gate time across copies, and FU-07 (`mcpack journal clock-reset`)

**Wave 6**
- [x] 19-15-PLAN.md — (wave 6) Compaction, size caps, key and method switches

**Wave 7**
- [x] 19-16-PLAN.md — (wave 7) ⏸ Durable latency in CI with a two-copy cell; the board's judged run (PASS, 2026-12-10)
- [x] 19-17-PLAN.md — (wave 7) ⏸ Board-operated real-client re-run: Claude Desktop's two copies sharing one journal (5 PASS, 1 waived)

**Wave 8**
- [x] 19-18-PLAN.md — (wave 8) ⏸ Close Phase 19: phase-gate record, docs and upgrade notes, release guard, board checkpoint (decisions 2026-12-10/11), CI — complete; merged to `main` 2026-12-11 (PR #4)

Fixes merged into the phase branch, outside the numbered plans: FIX-evidence-shape, FIX-surrogates, FIX-identity-surrogates, FIX-invisible-check, FIX-noplan-latency, FIX-mc5-fairness, FIX-iv14 (each with a `19-FIX-*-SUMMARY.md`).

### Phase 20: Adapter conformance and end-to-end example
**Goal**: Anyone can plug in their own engine and sink and prove they behave, and the whole flow is shown end to end without credentials.
**Depends on**: Phase 19
**Requirements**: REQ-v2-conformance-suite, REQ-v2-e2e-example, REQ-v2-adr004-v1
**Success Criteria** (what must be TRUE):
  1. The reference engine, the reference file sink and the reference checkpoint store pass the conformance suite (determinism, fail-closed, record ordering, idempotent acknowledgement, buffer draining, compare-and-append with read-back).
  2. The end-to-end example passes in CI: a plan is declared, an over-limit call is held, approved through the approver API, run by the gate exactly once (one effect at the counting upstream), returned to the agent's check-back, and the evidence chain verifies.
  3. ADR-004 v1 is published, revised once from Phases 17–19.
**Plans**: 16 plans (20-01 to 20-16; several split into a, b and c) in 5 waves (`20-PLAN-OUTLINE.md`), plus 3 fixes and 13 review fixes; record in `20-PHASE-GATE.md`

**Wave 1**
- [x] 20-01 (`20-CONTRACTS-DRAFT.md`) — (wave 1) ⏸ Contracts draft, independently reviewed in two rounds and signed by the board (2026-12-11)
- [x] 20-02-PLAN.md — (wave 1) Duty and drain fixes: exact fence re-read, the sweep stop's bound, `epochCurrent`, `readSink`
- [x] 20-03-PLAN.md — (wave 1) One canonicaliser (RFC 8785); no hash changed
- [x] 20-04-PLAN.md — (wave 1) Checkpoint and compaction restart residuals

**Wave 2**
- [x] 20-05a-PLAN.md — (wave 2) The risk-engine contract in core: one output check, reserved rule IDs
- [x] 20-05b-PLAN.md — (wave 2) `@llvs/mcpack/conformance`: the package and the engine checks
- [x] 20-06-PLAN.md — (wave 2) Ingress refusal texts, the `id` echo, the served revision for the MRTR guard
- [x] 20-07a-PLAN.md — (wave 2) The identity limits and one principal check
- [x] 20-07b-PLAN.md — (wave 2) The other principal entry points and the webhook verifier's removal floor
- [x] 20-08-PLAN.md — (wave 2) Evidence order (`approval` before `authorized`) and results after uncertain or a settlement
- [x] 20-15a-PLAN.md — (wave 2) ADR-001, ADR-002 and ADR-003 revisions and Appendix C (docs only)

**Wave 3**
- [x] 20-09a-PLAN.md — (wave 3) The evidence-sink checks and `sampleEvidenceRecords`
- [x] 20-09b-PLAN.md — (wave 3) The checkpoint-store checks and the reference store's refusals
- [x] 20-10-PLAN.md — (wave 3) Two metrics fields, the compaction duty's refused fences, D9 counted by the gate
- [x] 20-11a-PLAN.md — (wave 3) `handle.destroy()` returns a promise and stops a copy in order
- [x] 20-11b-PLAN.md — (wave 3) `createApproverClient({ journal })` and `listener.whenActive`
- [x] 20-12a-PLAN.md — (wave 3) `mcpack manifest pins` and `manifestToolPins`
- [x] 20-12b-PLAN.md — (wave 3) `mcpack keys init`, `readFileSinkRecords` and the sink script

**Wave 4**
- [x] 20-13a-PLAN.md — (wave 4) The credential-free end-to-end example (`npm run example:e2e`)
- [x] 20-13b-PLAN.md — (wave 4) The `e2e-example` CI job, the walkthrough, the Stripe key check, `tsx` pinned
- [x] 20-14a-PLAN.md — (wave 4) `Principal.budgetKey` renamed `quotaKey`
- [x] 20-14b-PLAN.md — (wave 4) The contract move into `src/contracts.ts`
- [x] 20-14c — (wave 4) The journal's `canonicalJson` alias removed

**Wave 5**
- [x] 20-15c-PLAN.md — (wave 5) The evidence vocabulary (`docs/evidence-rules.md`)
- [x] 20-15b-PLAN.md — (wave 5) ADR-004 v1 (`docs/contracts.md`), with Appendices A and B
- [x] 20-16-PLAN.md — (wave 5) ⏸ Close Phase 20: phase-gate record, judged latency (board accepted 2026-12-12), CI run 48942553614 (14 of 14 green), board checkpoint — complete; merged to `main` 2026-12-12 (PR #9)

Fixes merged into the phase branch, outside the numbered plans:
- [x] 20-FIX-1 — a key switch records the runs it closes (`hold.switch`)
- [x] 20-FIX-2 — MCPack's own abort is never recorded as the tool's answer
- [x] 20-FIX-3 — a lost connection is no answer (`lost_reply`)

Independent-review fixes (D-20-21), three rounds:
- [x] 20-RV-1 — the example's auditor fails when what it proves breaks
- [x] 20-RV-2 — four core findings (plan records, principal limits, wording)
- [x] 20-RV-3 — conformance holes found by the review
- [x] 20-RV-4 — shutdown blockers
- [x] 20-RV-5 — core findings from the second review
- [x] 20-RV-6 — sink rule 3 (idempotence), the file sink and the suite
- [x] 20-RV-7 — what each `argHash` covers, and the auditor's remaining gaps
- [x] 20-RV-8 — the file sink and the sink checks
- [x] 20-RV-9 — the example's evidence-before-acting claim, `_meta` values, the guard, CI steps
- [x] 20-RV-10 — the shutdown and duty path
- [x] 20-RV-11 — the store checks
- [x] 20-RV-12 — plan admission's record-size checks
- [x] 20-RV-13 — shutdown's `quiet` waits for checkpoint appends (merged at `7c4f97c`)

### Phase 21A: Separate-user enforcement, watch mode and `_meta`
**Goal**: A deployment can run the gate without blocking anything, enforce mode is available only where the agent can't act as the gate's OS user, and `_meta` reaches upstreams under rules.
**Depends on**: Phase 20
**Requirements**: REQ-v2-watch-mode, R-34, FU-14, FU-15
**Board decisions** (2026-12-14): Phase 21 split into 21A and 21B after three review rounds of one combined contracts draft; multi-step approvals (two engines holding one call for different approvers) deferred to 2.1, refused in 2.0. Board answers Q1 to Q7, Q12 and Q14 (`21-CONTEXT.md`) apply here.
**Success Criteria** (what must be TRUE):
  1. Watch-only mode runs the end-to-end example with a full evidence trail and zero calls blocked on risk; role-denied calls are still denied; forwarded calls match a gate-off run byte for byte (within the documented `_meta` and key-limit scope), tested separately from the watch-mode verdicts.
  2. The enforce-mode startup check works: with a separate OS user owning the journal, keys, configuration and upstream credentials, and a fixed launcher, the gate enforces; otherwise it runs in watch mode and says so in the log, a metric and its writer record (ADR-001 T-J2, T-J4 to T-J6); one effective mode per deployment and generation; the docs name the approval channel for another device or account and the `sudo` condition (FU-14, FU-15).
  3. Caller `_meta` follows the board's Q7 design: progress relayed, tracing keys forwarded, other keys allow-listed per tool in enforce and passed through in watch, reserved keys stripped, results cleaned.
**Carry from Phase 19** (the board's release-guard decision, 2026-12-10; `19-PHASE-GATE.md` "Release guard decision"): once the separate-OS-user start-up check of success criterion 2 is built and tested, set `package.json` `mcpack.sameUserCheckReady` to `true`, with the board's OK (after the macOS live run; the WSL run isn't required, board 2026-12-22), and change `test/release-guard.test.ts`'s case for the repository in the same commit. Until then the release guard refuses to publish.
**Plans**: TBD

### Phase 21B: Remote tool servers
**Goal**: MCPack can stand in front of a remote MCP server over HTTPS, and a tool server can run as its own OS user, unable to reach the gate's keys or journal.
**Depends on**: Phase 21A
**Requirements**: REQ-v2-http-upstreams, REQ-v2-upstream-user
**Split** (board, 2026-12-26): the former Phase 21B is now 21B (this) and 21C (the response hook, sessions, cross-tool rules and the freeze). Each has its own contracts draft, signed by the board before code. Both ship in 2.0.0. Records written before that date say "21B" for either part.
**HTTP upstreams** (board, 2026-12-16): the lead item of 21B's contracts draft. Proxy mode connects to a remote MCP server at a fixed URL over the MCP HTTP transport (hosted servers, a server in a container or on another machine), not only to a local stdio program. The draft settles: HTTPS only and no redirects; the URL in root's config; the upstream credential (a token or API key sent in a header) held in the gate's private files, sent only to that URL, never logged and never seen by the agent; the `upstream` enforce check for a URL upstream (the URL and the credential file's owner and mode; no program checks); at-most-once runs against a server MCPack can't make deduplicate (a dropped connection is an uncertain run for the operator, as today); `mcpack manifest pins` from a URL; and a local HTTPS test server so the example and CI cover it without real credentials. OAuth sign-in flows with a consent screen are a later step. Deferred to 2.1 in Phase 18 (18-18); moved into 2.0 by the board.
**A separate user for the tool server** (board, 2026-12-22): the tool server can run as its own OS user, without access to the gate's keys or journal. Today a stdio upstream is spawned as the gate's own user, so a compromised or misled tool server can reach both. The contracts draft settles it together with HTTP upstreams (a server started separately under its own user and reached by URL is one way) and says what a stdio upstream gets.
**Success Criteria** (what must be TRUE):
  1. A proxy deployment fronts a remote MCP server over HTTPS in watch and enforce mode, with the credential never reaching the agent, an evidence record, or a log; the example and CI run it against a local HTTPS test server.
  2. A documented deployment runs the tool server as its own OS user, and a CI test shows that user can't read the gate's keys or read or write its journal.
**Plans**: TBD

### Phase 21C: Response hook, sessions and cross-tool rules
**Goal**: Responses can raise the risk of a person's session, a rule can act on what a person's agents have already read, the four guarantees are proven, and ADR-004 is final for 2.0.0.
**Depends on**: Phase 21B
**Requirements**: REQ-v2-response-hook, REQ-v2-invariant-properties, REQ-v2-adr004-freeze (REQ-v2-cross-tool-rules moved to 2.1: board, 2026-12-28)
**Board decisions**: answers Q8 to Q11 and Q13 (`21-CONTEXT.md`) apply here; its own contracts draft and review rounds. If its draft doesn't converge, moving cross-tool fingerprinting to 2.1 is the fallback (board's call then). **Signed 2026-12-28** (`21C-CONTRACTS-DRAFT.md`): recognising copied data moves to 2.1; no agent field now; an answer waits at most 10 seconds for the disk when a detector is on, then it is withheld.
**Agent identity review** (board, 2026-12-16): before ADR-004 is frozen, 21C's contracts draft answers whether `Principal` and the evidence records need an agent field, apart from the person (`userKey`) and quota (`quotaKey`) keys, for agents with their own identity (Anthropic's Workload Authorization Grant and agent identity tokens). Changes of shape land before the freeze; additions can wait for 2.x. Input: `.planning/AGENT-IDENTITY-SPIKE.md`.
**Success Criteria** (what must be TRUE):
  1. Property tests pass for the four invariants: scores never decrease, floors hold, hard rules dominate, a session's reach never shrinks.
  2. The cross-agent data-flow tests pass: grouped agents are caught, the ungrouped gap is shown and documented.
  3. ADR-004 is final for 2.0.0.
**Plans**: 13 PRs, `21C-CONTRACTS-DRAFT.md` §11; PRs 1 to 12 are merged (2026-12-30). PR 13, the freeze, follows Phase 21D's live run

### Phase 21D: Several tool servers behind one gate
**Goal**: One MCPack is the gateway for any number of MCP servers, local and remote, and for tools the operator writes in code.
**Depends on**: Phase 21B
**Requirements**: REQ-v2-several-servers
**Decision** (the user, 2026-12-30): in 2.0, not in 2.1. Not several MCPacks: every copy of a deployment stays on one machine. Built-in connections to web APIs and databases without an MCP server aren't part of 2.0; the design says how the package leaves room for them.
**Success Criteria** (what must be TRUE): set with the design, which the user approved on 2026-12-30 (`21D-DESIGN.md`).
**Plans**: the design's build plan, eleven PRs, the last one a live run:
- [x] 1a: what an ID and a name may be; a strict stdio tool list (#104)
- [x] 1b: a tool server's tools carry its name (#107)
- [x] 2a: approvals bound to the tool servers of their own tools (#108)
- [x] 2b: what a rulebook change blocks; dead letters (#109)
- [x] 3: a call to a gone stdio server is never sent; metrics for each server (#105)
- [x] 4a: the operator's confirmation, on the record (#103)
- [x] 4b: enforce mode's limits for several servers, open refusal lists (#106)
- [x] 5: several tool servers inside one gate (#111)
- [x] 6: your own tools beside them; the public entry takes several servers (#112)
- [x] 7: `'<id>.*'` in roles; an example with three sources (#113)
- [ ] 8: the live run and its fixes, then the freeze

### Phase 22: Hardening, docs and the 2.0.0 release
**Goal**: The release is audited, documented and published.
**Depends on**: Phases 21C and 21D
**Requirements**: REQ-v2-threat-audit, REQ-v2-perf-verify, REQ-v2-docs, REQ-v2-migration-guide, REQ-v2-core-zero-deps, REQ-v2-v11-maintenance, REQ-v2-publish
**Success Criteria** (what must be TRUE):
  1. The threat model is updated from Phases 17–21 and the `/gsd-secure-phase` audit passes; the gate's inputs (tool calls, `declare_intent`, the approver API, raw ingress) are fuzzed.
  2. The release candidate meets the latency budget on Linux CI storage and on the reference machine, on protocol 2026-07-28.
  3. The README leads with control; the docs and the v1 → v2 migration guide cover every breaking change and every documented limit; the v1.1.x maintenance policy is published.
  4. After the board checkpoint, `@llvs/mcpack@2.0.0` and the open-source adapter packages are published, with core at zero runtime dependencies.
  5. A busy-server test of the whole gate (board, 2026-12-26) says how many calls a second one machine carries, and what callers see beyond that. For at least an hour: calls that keep arriving at a set rate, also when the gate falls behind; tools that are slow and that fail; direct calls, refusals and holds with approvals; two copies on one journal; a stdio and an HTTPS tool server. It passes if nothing accepted is lost, no call is sent twice, usage and evidence add up at the end, memory and the journal stay within bounds, and past the limit callers get a clear refusal, not a hang. The figures go in the docs with the machine they were measured on. The speed test in CI doesn't answer this: it asks whether MCPack itself got slower.
**Open-source security hygiene** (board, 2026-12-14; the repository stays public, MIT):
  - `SECURITY.md` with private vulnerability reporting through GitHub security advisories: a vulnerability in a released version is fixed before it is described in public, never first in an open issue, plan or state file.
  - A publishing rule for the public repository, written into the docs and the contributor guidance: design reviews of unbuilt work may be public; a known, unfixed hole in a released version stays out of `.planning/` and other public files until patched; deployment material (real rulebooks, manifests, keys, custom risk engines and detectors) never enters the repository.
  - `package.json` gains its `license` field (`MIT`), so npm and GitHub show the license.
**Agent identity in the docs** (board, 2026-12-16): how to serve agents with their own identity (a Workload Authorization Grant exchanged at the operator's authorization server, or a self-hosted agent identity token) with 2.0's configuration: the person claim or a person resolver, and what each choice means for quotas and self-approval. Input: `.planning/AGENT-IDENTITY-SPIKE.md`.
**Plans**: TBD

### Board inputs on the critical path

| Needed by | Input |
|---|---|
| Phase 17 execution | Approval of the dependency changes (SDK 2.x peer dependency; any dependency of the OIDC adapter package) |
| Phase 17, FU-01 and FU-02 | The board's Railway project for a short-lived public deployment, and the board's machine for Claude Desktop and OAuth sign-in |
| Phase 19 planning | ~~Confirmation of D9~~ Done: the board confirmed D9 on 2026-12-05 (recorded in `PLAYBOOK.md`) |
| Phase 19, if the write-path changes can't close the gap | A board decision on a looser measured budget (ADR-002 §3); not assumed |
| Phase 22 | Board checkpoint before publishing |

D7 (stay on TypeScript) was also confirmed by the board on 2026-12-05 (recorded in `PLAYBOOK.md`).

### Where the accepted ADRs changed the draft

| Draft said | Accepted design says | Where |
|---|---|---|
| D4 provisional: target SDK 2.x if two clients pass on protocol 2026-07-28 | Bar not met (only Claude Code speaks 2026-07-28). Option (a): ship on SDK 2.x serving **both** protocol eras; v1.1.x kept with 6 months of security fixes | ADR-002 §1, §4 |
| `tools/list` returns `search_tools` (and `declare_intent`) | Standard surface is `search_tools`, `declare_intent` **and `call_tool`**, because clients only call listed tools | ADR-002 §1 |
| D8: one process per deployment, single-writer lock | Several copies of one deployment share one journal, OS write lock per batch; in-memory store test-only in enforce mode | ADR-001 §4.7 |
| D5 open; keep wrap mode only if cheap | Build mode first; wrap mode kept, rebuilt as an in-process proxy | ADR-002 §2 |
| Node 18 or later (v1.1) | Node 22.13 or later for every use | ADR-002 §1, §4 |
| The agent's retry with an approval executes the held call | The gate runs an approved call itself, at most once; the agent only checks back; uncertain runs become dead letters (7 days) settled by an operator | ADR-003 §5.4, §5.10 |
| Approvals are single-use grants | Plus an approver API with its own audience, the approver role enforced, no self-approval by default, hold events, an opaque attestation; the approval screen is outside MCPack | ADR-003 §5.2; ADR-004 decisions 10–12 |
| Raw arguments off by default, minimum facts as configured | Evidence profiles; `facts` is the default, `raw` an explicit opt-in | ADR-004 decisions 7, 14 |
| Latency budget set by Phase 16 | Per machine: 1 ms + 2 × fsync_p99 on the deployment's own storage, measured at startup | ADR-002 §3, §4 |
| Watch-only mode is a rollout choice | Also the forced mode when the gate doesn't run as a separate OS user | ADR-001 §4.8 |
| Tenant from the token | One company per deployment; tenants compared within a per-issuer namespace; approvers tenant-scoped | ADR-003 §5.2 |
| `budgetKey` for self-approval and caps | A person key from a configured stable person claim | ADR-001 §1 |
| Phase 18: durable budgets and a restart test; Phase 19: evidence buffer | The durable journal holds state and evidence together; Phase 19 builds it for several copies, so Phase 18's restart and cross-copy tests are proven in Phase 19 | ADR-001 §4.2, §4.7; ADR-004 consequences |

### v2.x — Later (not scheduled)

- **One gate in front of many servers** (from v1.2 Phase 11; the v2.1 headline by the board's decision of 2026-12-06): **moved into 2.0 on 2026-12-30**, see Phase 21D
- **Optional gateway package** (`@llvs/mcpack-gateway`)
- **Starting without a tool server that is down** (promised by the user, 2026-12-30): first after 2.0. The cluster mode is also recorded as the first item after 2.0 (D-19-44); the order of the two isn't decided
- **Two of the same tool server** (two GitHubs, say), as a future option (asked for by the user, 2026-12-30)
- **The fuzz job on pushes to `main` too:** it runs on pull requests only, so two PRs that merge one after the other can break its self-test on `main` unseen
- **Shared state store across machines** (D8's later adapter)
- **Several companies in one deployment**
- **Slack approval connector**, after the v2.0 core
- **Secure journal storage beyond local and attached disks**
- **Usage review and exploit testing of the plan recovery hints**, before v2.1
- **Monitoring of record sizes, shortened facts and `record_too_large` refusals**, beyond the v2.0 metrics
- **Optional background recording for low-risk calls**, only if the latency budget needs it
- **Personal-data placeholders**, **loop and runaway protection**, **evidence export / audit endpoint**
- **MCP Inspector demo asset** (backlog 999.2)

## Progress

**Execution Order:** 16 → 17 → 18 → 19 → 20 → 21 → 22

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1–5.1 | v1.0 | 10/10 | Complete | 2026-03-22 |
| 6–10 | v1.1 | 11/11 | Complete | 2026-04-27 |
| 11–15 | v1.2 | — | Superseded | - |
| 16. SDK 2.x and identity spike | v2.0 | spike | Complete | 2026-12-05 |
| 17. SDK 2.x port and identity foundation | v2.0 | 23/23 | Complete; merged to `main` (PR #1) | 2026-12-07 |
| 18. Gate pipeline and declared plans | v2.0 | 22/22 | Complete; merged to `main` (PR #3) | 2026-12-09 |
| 19. Sealed policy, shared journal and evidence | v2.0 | 18/18 | Complete; merged to `main` (PR #4) | 2026-12-11 |
| 20. Adapter conformance and end-to-end example | v2.0 | 16/16 | Complete; merged to `main` (PR #9) | 2026-12-12 |
| 21A. Separate-user enforcement, watch mode and `_meta` | v2.0 | 39/39 | Complete; merged to `main` (PR #12) | 2026-12-23 |
| 21B. Remote tool servers | v2.0 | 14/14 PRs | Complete; merged to `main` | 2026-12-29 |
| 21C. Response hook, sessions and cross-tool rules | v2.0 | 12/13 PRs | Sessions are switched on; the freeze follows 21D's live run | - |
| 21D. Several tool servers behind one gate | v2.0 | 10/11 PRs | In `main`; the live run is left | - |
| 22. Hardening, docs and the 2.0.0 release | v2.0 | 0/TBD | Not started | - |

## Backlog

### Phase 999.1: CI/CD Pipeline (DELIVERED)

**Goal:** GitHub Actions workflow for automated quality gates on pull requests — lint, typecheck, vitest
**Requirements:** TBD
**Plans:** 0 plans
**Delivered by v1.1.1:** the hygiene patch's H3 item (CI on every PR: typecheck, tests with a 99% statement coverage floor, `npm audit`), merged in PR #4. No separate phase was run.

### Phase 999.2: MCP Inspector Integration / Demo Asset (BACKLOG)

**Goal:** Make MCPack's value prop tangible via the official `@modelcontextprotocol/inspector` — interactive proof that a `mcpack()`-wrapped server returns exactly `search_tools` on `tools/list`, with session-gated schema delivery visible live.

**Rationale (logged 2026-04-27):**
- Phase 10 board check raised this — Inspector wasn't used in v1.0/v1.1 verification (scripted vitest + Stripe harness covered the wire surface). But Inspector adds a different KIND of value: tangible, demonstrable, screencast-able.
- Library users who don't yet trust MCPack ("does wrap mode actually preserve passthrough?") get a 30-second answer when they spin up Inspector against a wrapped server.
- Onboarding asset for the docs site — a screencast/gif of Inspector connecting to a `mcpack()`-wrapped server makes the 80%+ token reduction concrete.
- Possible v1.2 board-demo prop: connect Inspector to the freshly-published artifact before flipping the `latest` tag.

**Note (2026-12-05):** v2.0 changes `tools/list` to three standard tools, so a walkthrough should show v2's surface. Listed under v2.x above.

**Candidate scopes (one or more — promote individually):**
- **999.2a — Docs walkthrough page:** new `docs/inspector-walkthrough.md` with step-by-step screenshots: install Inspector, run `npx @modelcontextprotocol/inspector npx tsx test/harness/wrapped-server.ts` (or similar), point at the dropdown to confirm one tool listed, click `search_tools`, query "create customer", see role-filtered results live. Cross-links from main docs.
- **999.2b — Demo asset (screencast/gif):** ~30-second screen recording embedded in README "See it in action" section. Asset hosted in `docs/assets/`. Captures: connecting → tools/list shows one tool → query → schema-on-demand response → second query for already-loaded tool returns reference-only (`loaded: true`).
- **999.2c — Bundled demo server:** small `examples/inspector-demo.ts` that wraps a synthetic 28-tool fixture (or shells out to `@stripe/mcp` if STRIPE_SECRET_KEY present) — single command for new users to try MCPack with Inspector without writing wrapper code first.
- **999.2d — Pre-publish smoke gate:** add Inspector-based smoke test to Phase 10's pre-publish checklist for v1.2+ — operator visually confirms `tools/list` returns one tool against the published artifact before flipping `latest`.

**Out of scope:**
- Forking or modifying Inspector itself. We use it as-is; it's already MCP-spec-compliant.
- Replacing scripted harness/benchmark tests with Inspector-driven manual checks. Automation stays primary.

**Requirements:** TBD (depends on which scope(s) get promoted)

**Plans:** 0 plans

Plans:
- [ ] TBD (promote with /gsd:review-backlog when ready; recommended after v1.1 ships and we have real users to interview about onboarding pain)
