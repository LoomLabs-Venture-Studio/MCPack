# Requirements: MCPack v2.0 Secure MCP Gate

**Defined:** 2026-12-05 (task A5, `/gsd-new-milestone`)
**Core Value:** Every tool call an agent makes through MCPack is decided against who is calling, what the agent declared it would do, and a sealed rulebook, and every decision can be proven afterwards.
**Sources:** `.planning/ROADMAP-v2-DRAFT.md` (the board-reviewed roadmap draft) and the design the board accepted on 2026-12-05 in `.planning/phases/16-sdk2-identity-spike/`: the four design records ADR-001 to ADR-004, the threat model `16-THREAT-MODEL.md`, the spike report `16-SPIKE-REPORT.md` and the red-team consolidation `spike/redteam/CONSOLIDATED-FINDINGS.md`. Where an ADR changed the draft, the ADR wins.
**Earlier milestones:** planning files for v1.0 and v1.1 were removed on 2026-12-06 under the planning-files rule (board decision).

**Three kinds of requirement, each mapped to exactly one phase:**
1. **Product requirements** (`REQ-v2-…`): what v2.0 builds and ships.
2. **Security requirements R-1 to R-36**: the requirements the threat model places on the design (`16-THREAT-MODEL.md` §3). Each names the threats it answers; a threat is a numbered row `TM-nn` in the threat model's §2.
3. **Phase 17 follow-ups FU-01 to FU-19**: the open items the spike report lists in §7 (FU-01 to FU-17), plus the two prototype findings the red-team consolidation assigns to Phase 17's tests (FU-18, FU-19).

Two more label families appear below: **RT-nn** is one of the 28 design gaps the red teams found on 2026-12-05 (all fixed in the ADRs), and **LOW-x** is a low-severity finding from a QA round on the ADRs.

A phase "owns" a requirement when it builds it and its tests prove it. Where the threat model names two owning phases, the reason for the choice is in the Traceability notes. Labels are explained where they first appear; `LABELS.md` lists all of them.

---

## 1. Product requirements (REQ-v2-…)

### Phase 16: SDK 2.x and identity spike (complete)

- [x] **REQ-v2-design-accepted**: The 11 spike questions are answered with evidence, and the board accepts ADR-001 (session identity and state), ADR-002 (SDK target, modes and latency budget), ADR-003 (plan binding) and ADR-004 (interface contracts v0), with the threat model written before ADR-003 and ADR-004. *Done 2026-12-05.*

### Phase 17: SDK 2.x port and identity foundation

Ticked on 2026-12-09 (plan 18-21) only where `phases/17-sdk-2-x-port-and-identity-foundation/17-PHASE-GATE.md` records them as met: named in a success criterion that the record maps to passing tests, recorded as a passing gate or verdict, or a follow-up recorded PASS or decided. The record maps success criteria, not requirement IDs, so the product requirements left unticked here have no line of their own in it; see the notes at the end. Phase 17 merged to `main` on 2026-12-07.

**Port and surface**
- [ ] **REQ-v2-sdk2-both-eras**: A server built with MCPack 2.0 runs on MCP SDK 2.x and serves both protocol 2026-07-28 clients and 2025-era clients (those that open with the older `initialize` handshake), over stdio and Streamable HTTP, including `server/discover`.
- [ ] **REQ-v2-engine-once**: The engine and its search index are built once per process, outside the SDK's per-request server factory, which closes over them; no request rebuilds the engine.
- [ ] **REQ-v2-build-mode-first**: Build mode (`createMCPackServer`) is ported first, as decision D5 (deployment shape) requires, using public SDK interfaces only.
- [ ] **REQ-v2-wrap-as-proxy**: Wrap mode (`mcpack(server, config)`) is rebuilt as an in-process proxy (MCPack server, SDK client, in-memory transport, the user's server) that uses no private SDK internals. Tools registered after wrapping are not visible, and the docs say so.
- [x] **REQ-v2-runtime-floor**: The package requires Node 22.13 or later for every use and peer-depends on the SDK 2.x server package instead of SDK 1.x (a breaking change for 2.0.0; the dependency change needs board approval).
- [ ] **REQ-v2-ingress-edge**: MCPack reads the raw request bytes itself on both transports (its own HTTP body reader and stdin reader), enforces a byte limit while reading (HTTP 413; a fixed JSON-RPC error on stdio, after which the next message is served), validates `Host` and `Origin` on HTTP, and hands the SDK only bytes it has read. The scan rules for duplicate and prototype keys arrive in Phase 18 (R-16); this requirement settles how checked bytes reach the SDK, as ADR-003 §5a asks of Phase 17.
- [ ] **REQ-v2-schema-delivery**: `{loaded: true}` schema elision is opt-in and works only behind a principal-bound session handle; a schema counts as delivered only when `search_tools` returned it (a direct call no longer marks it loaded). Without a handle, `search_tools` returns full schemas.
- [ ] **REQ-v2-search-detail-levels**: `search_tools` offers detail levels (names only; names and descriptions; full schemas) and an explicit way to fetch a full schema again.
- [x] **REQ-v2-v1-compat**: v1.1 behavioural tests pass with only import and SDK-shape changes and the documented v2 changes (the standard tool surface, default deny when gated, opt-in elision); stdio discovery and role behaviour match v1.1.

**Identity**
- [ ] **REQ-v2-identity-hook**: Every request passes through one identity hook (`IdentityResolver`) at the transport boundary, for the agent endpoint and for the approver endpoint, which returns a verified `Principal` or refuses (HTTP 401 with a `WWW-Authenticate` challenge naming the resource metadata).
- [ ] **REQ-v2-static-resolver**: Core ships a static resolver for stdio and tests. It refuses to start over HTTP unless explicitly enabled, never runs over HTTP in enforce mode, and refuses the approver endpoint unless the developer approver is explicitly enabled.
- [ ] **REQ-v2-oidc-adapter**: A sibling adapter package verifies OAuth/OIDC bearer tokens against an issuer's published keys (JWKS): an algorithm allowlist (no `none`, no HMAC confusion), key lookup by `kid` with at most one refetch per interval for unknown keys, issuer, expiry and not-before checks with clock skew and strict claim types, and **exactly one audience, which must be the endpoint's own resource** (RFC 8707). Core gains no runtime dependency.
- [ ] **REQ-v2-tenant-namespaces**: The identity configuration gives every trusted issuer a tenant namespace and says how that issuer names tenants (a claim, or none for a single-tenant issuer). `Principal.tenant` is the canonical tenant (`<namespace>` or `<namespace>/<claim>`); a token whose issuer names tenants by a claim but carries an empty or missing one is refused; a static principal takes its tenant from configuration. (Red-team finding RT-24: tenants must never match across identity providers.)
- [ ] **REQ-v2-role-mapping**: A configured mapping (`RoleMapping`) turns a verified principal (issuer, subject, tenant, scopes, allowlisted claims) into a role, replacing v1's single static `defaultRole`. A principal the mapping doesn't place gets no tools.
- [ ] **REQ-v2-no-token-passthrough**: The caller's token never reaches an upstream server or a user's handler; upstream calls use the deployment's own credentials (spec rule against token passthrough, threat TM-02).
- [ ] **REQ-v2-approver-identity-groundwork**: The identity hook already serves the approver endpoint (`endpoint: 'approver'`) with its own audience, so a caller's agent-endpoint token, or a token valid for both, is refused there; approver principals carry the person key, tenant and delegation chain that Phase 18's approver rule compares. Phase 18 builds the approver API itself.

**Measurement**
- [x] **REQ-v2-latency-remeasure**: The gate's non-durable decision path and the 1 ms CPU term of the latency budget are re-measured on protocol 2026-07-28 through the SDK's per-request handler (the Phase 16 benchmark ran on the 2025-era path, QA finding F-7), and the result is recorded against ADR-002's line 1.

### Phase 18: Gate pipeline and declared plans

All ten met on 2026-12-09, pending the board's merge; test and doc references per requirement in `phases/18-gate-pipeline-and-declared-plans/18-PHASE-GATE.md`.

- [x] **REQ-v2-decision-pipeline**: Every `tools/call`, direct or through `call_tool`, passes the precedence table of ADR-003 §1 in order (raw scan and identity, role, check-back, static hard rules, arguments, plan checks, argument-dependent rules and the engine, hold admission, reservation) and ends in allow, deny or hold.
- [x] **REQ-v2-risk-engine**: Core defines the `RiskEngine` adapter interface and ships a rule-only reference engine. Hard rules sit above the score; a critical rule never maps to allow; an engine error or timeout fails closed (configurable); the engine is never asked about a call an earlier stage refused.
- [x] **REQ-v2-declare-intent**: `declare_intent` joins the standard surface. An agent declares goal, tools, limits, optional targets and expiry; the gate approves it by rule within the automatic caps, holds it for a person above them, or denies it if it names a forbidden tool, and returns a plan handle.
- [x] **REQ-v2-rolling-caps**: Per-person rolling caps (calls and amount per tool over a window) apply across plans, keyed by the person key, so many small plans can't add up past them.
- [x] **REQ-v2-forward-canonical**: The payload forwarded upstream is exactly the validated canonical form, with reserved arguments and caller-sent `mcpack/*` metadata removed.
- [x] **REQ-v2-direct-call-reconcile**: A direct call whose upstream outcome is uncertain (timeout, lost reply, cancellation) stays charged until an idempotent retry with the same operation ID or a recorded operator action resolves it; handlers have a timeout.
- [x] **REQ-v2-proxy-upstreams**: Proxy mode's configuration takes a list of upstream servers (`upstreams: [...]`) from the start; one upstream works since Phase 18. Several in 2.0: REQ-v2-several-servers.
- [ ] **REQ-v2-several-servers** (the user, 2026-12-30; it was the v2.1 headline): one MCPack is the gateway for any number of tool servers behind it, started as a command or reached over HTTPS, and for tools written in code beside them: one tool list, each call to the right server, one server's fault or credential change kept to its own tools. The design is signed before any code.
- [x] **REQ-v2-mrtr-optional**: For 2026-07-28 clients that declare elicitation, a hold may also use the MRTR flow (multi-round-trip request, `InputRequiredResult` with elicitation). Its `requestState` carries only the hold ID, sealed and bound to the principal, and a retry with it behaves exactly as a check-back.
- [x] **REQ-v2-dev-approver**: MCPack ships a developer command-line approver that calls the approver API like any outside service; with a static approver principal it works only over the local channel, only when explicitly enabled, and never for an HTTP deployment in enforce mode, and evidence marks such approvals `static`.
- [x] **REQ-v2-latency-cpu-ci**: CI checks that the gate's non-durable decision path stays within ADR-002's line 1 (≤ 1 ms added p99 at 1 concurrent call, ≤ 2 ms at 32) on protocol 2026-07-28.

### Phase 19: Sealed policy and evidence plumbing

- [x] **REQ-v2-sealed-rulebook**: The rulebook (roles, tool rules, caps, targets, approval thresholds, evidence profile) is loaded by hash; the gate refuses to start on an unsealed or mismatched rulebook, and the configuration fingerprint covers it.
- [x] **REQ-v2-deployment-manifest**: A deployment manifest and authorized-path schemas describe what the deployment may reach.
- [x] **REQ-v2-evidence-failure**: Decision D9 (what happens when evidence can't be written) holds: at the buffer limit or on a disk failure, enforce mode refuses gated calls with a generic refusal and an alert, and never drops an accepted record; watch-only mode carries on and writes a gap record with a lower-bound count; space is reserved for refusal and gap records; a durable-wait timeout turns a stalled device into the D9 refusal.
- [x] **REQ-v2-analytics-view**: v1.1's usage analytics become a view over evidence records; the public analytics API (search, call, denial, miss) keeps working in 2.0, or every change is listed in the migration guide.
- [x] **REQ-v2-latency-durable-ci**: The durable path meets the per-machine latency budget, at most 1 ms + 2 × fsync_p99 added at p99 on the Phase 16 benchmark at 32 concurrent calls, after the write-path changes ADR-002 §3 requires (completion records deferred in sequence order without breaking the chain; the extra wait at 32 concurrent calls removed). CI measures its own fsync_p99 with at least 1,000 samples, uses full-length cells, and includes a two-copy cell.

### Phase 20: Adapter conformance and end-to-end example

- [x] **REQ-v2-conformance-suite**: A conformance suite that any `RiskEngine`, `EvidenceSink` or checkpoint-store adapter can run: determinism, fail-closed behaviour, record ordering, idempotent acknowledgement, buffer draining, and for checkpoint stores compare-and-append and authenticated read-back.
- [x] **REQ-v2-e2e-example**: A credential-free end-to-end example runs in CI against a local test upstream that counts its effects: an agent declares a plan, an over-limit call is held, an approver approves it through the approver API, the gate runs it exactly once, the agent's check-back returns the result, and the evidence chain verifies.
- [x] **REQ-v2-adr004-v1**: ADR-004 is revised once, to v1, from what Phases 17–19 learned, and published for adapter authors.

### Phase 21: Response hook and watch-only mode

- [ ] **REQ-v2-response-hook**: Tool results pass to the engine's response detectors, which can only raise a score; a per-principal session drift score is kept.
- [x] **REQ-v2-watch-mode**: Watch-only mode scores and records everything and blocks nothing on risk; identity and role checks still apply, and the call forwarded upstream is byte-identical to a run with the gate off.
- [ ] **REQ-v2-http-upstreams**: Proxy mode fronts a remote MCP server at a fixed HTTPS URL, in watch and enforce mode; the credential never reaches the agent, an evidence record or a log.
- [ ] **REQ-v2-upstream-user**: A tool server can run as its own OS user, which can't read the gate's keys or read or write its journal.
- [ ] **REQ-v2-cross-tool-rules** (moved to 2.1; board, 2026-12-28): A mechanism for rules about data copied from one tool's result into another tool's arguments; specific detectors are adapters. In 2.0, a label on a tool and a rule on the session hold what follows, without recognising copied data.
- [ ] **REQ-v2-invariant-properties**: Property tests show four invariants: scores never decrease, floors hold, hard rules dominate, and a session's reach (tools and data classes touched) never shrinks.
- [ ] **REQ-v2-adr004-freeze**: ADR-004 is frozen for 2.0.0 once the last hook (responses) is in.

### Phase 22: Hardening, docs and the 2.0.0 release

- [ ] **REQ-v2-threat-audit**: The threat model is updated from Phases 17–21 and audited with `/gsd-secure-phase`; the gate's inputs, including `declare_intent`, the approver API and raw ingress, are fuzzed.
- [ ] **REQ-v2-perf-verify**: The release candidate meets the per-machine latency budget on Linux CI storage and on the reference machine, on protocol 2026-07-28.
- [ ] **REQ-v2-docs**: The README leads with control and puts token savings second. The docs cover: the client compatibility table per client and transport; enforce-mode setup with a separate OS user; storage guidance; what the gate doesn't cover (direct upstream access, sandbox network access); that a plan handle is a capability and the agent's goal text is never trusted; the evidence profiles and their consequences; tamper evidence only with an off-machine checkpoint store.
- [ ] **REQ-v2-migration-guide**: A v1 → v2 migration guide lists every breaking change: Node 22.13, the SDK 2.x peer dependency, the three-tool surface, default deny when gated, opt-in schema elision, role-configuration format, analytics changes.
- [ ] **REQ-v2-core-zero-deps**: `@llvs/mcpack` core has zero runtime dependencies at release (also a blocking gate in every phase).
- [ ] **REQ-v2-v11-maintenance**: The v1.1.x maintenance policy is published: security fixes for 6 months after 2.0.0, extendable by the board.
- [ ] **REQ-v2-publish**: `@llvs/mcpack@2.0.0` and the open-source adapter packages are published after a board checkpoint, as in v1.1's Phase 10.

---

## 2. Security requirements from the threat model (R-1 to R-36)

Text condensed from `16-THREAT-MODEL.md` §3, which is authoritative; the threats each answers are in brackets.

### Owned by Phase 17

- [x] **R-1** *No state keyed by transport session*: per-caller state uses server-minted handles bound to the principal, checked on every call. [TM-07, TM-08]
- [x] **R-8** *What a principal carries*: issuer, subject, client ID, tenant, delegation chain, a stable budget key, and a person key built from a configured stable person claim (never a pairwise or per-app `sub` alone); self-approval and per-person caps use the person key, and enforce mode refuses to run without one. [TM-04, TM-06]
- [x] **R-11** *`call_tool` in the standard surface*: it runs through the same pipeline as a direct call; its inner name gets the same role check and the same `Unknown tool` denial; reserved tools can't be inner calls. [TM-21, TM-51]
- [x] **R-21** *Identity in both protocol eras*: identity comes only from a verified token (HTTP, every request) or the configured static principal (stdio); never from `initialize`, `clientInfo` or a session ID. [TM-58]
- [x] **R-36** *Role resolution*: inheritance separate from tool lists; own-property lookups in null-prototype maps; startup refuses role/tool name overlaps, prototype member names, unknown parents and cycles; enforce mode refuses an empty role set without an explicit allow-all. [TM-19, TM-21, TM-73]

### Owned by Phase 18

All eighteen met on 2026-12-09, pending the board's merge (`18-PHASE-GATE.md`). The restart and two-copy forms of their tests (H-6, RA-4, AP-10, RA-12(b), FL-3, and the cross-copy part of RA-1) are proven in Phase 19 on the file store, as the notes below say.

- [x] **R-2** *Atomic state changes*: budget and approval changes are atomic compare-and-set batches, and the gate acts only once a batch is committed. [TM-14, TM-15, TM-31]
- [x] **R-4** *Explicit plan binding*: every gated call names its plan; no implicit active plan, no merging. [TM-12]
- [x] **R-5** *What a plan records*: principal, tools, limits, policy hash and expiry; a plan only narrows the rulebook. [TM-10, TM-18]
- [x] **R-6** *Holds and single-use approvals*: holds use durable handles; approvals are single-use grants bound to approver, principal, tool, keyed content hash, plan and policy hash, used up in the batch that starts or refuses the run; a hold expires no later than its plan. [TM-30 to TM-38]
- [x] **R-7** *Reserved arguments*: `plan_handle` and `hold_id` are reserved on every tool, stripped before forwarding, and checked against every tool schema at startup. [TM-20]
- [x] **R-9** *What reaches the wire*: generic refusals plus a decision ID; `PLAN_REQUIRED` and the five fixed plan recovery hints under the board's four rules; one precedence table; automatic-approval caps never disclosed. [TM-19]
- [x] **R-15** *Running a held call*: re-runs every plan check and charges the hold's own plan; duplicate holds detected per plan. [TM-36, TM-38]
- [x] **R-16** *Argument parsing*: own-property schema keys only, null-prototype objects; duplicate and prototype keys rejected at any depth by a scan of the raw bytes on stdio and HTTP before the SDK parses the message, with byte and nesting limits. [TM-17]
- [x] **R-22** *Run on approval*: an approved call runs at most once, started by the gate in one batch that re-runs every plan check, re-evaluates the current rules and engine (`rules_changed`), checks the optional caller-status hook, reserves budget and makes evidence durable before dispatch; it runs as the original caller; an `uncertain` outcome is settled by an operator, never re-run automatically. [TM-31, TM-38, TM-60]
- [x] **R-23** *Stored requests and results*: sealed under a deployment request key kept out of the journal, bound to their hold, size-capped, deleted when no longer needed, with seals counted per key and reserved before sealing. [TM-59]
- [x] **R-24** *Check-back*: a call carrying `hold_id` never runs or charges anything; it returns the caller's own hold status or stored result. [TM-61]
- [x] **R-25** *Approver API and who may approve*: its own listener and audience, authenticated through the same identity hook; approvers scoped to the caller's tenant within the issuer's namespace; the hold's approver role enforced; no self-approval unless the rulebook allows it; the decision bound to the statement the approver reviewed; the target always shown in full with invisible characters made visible; one decision per hold. [TM-34, TM-35, TM-62, TM-63, TM-64]
- [x] **R-26** *Hold events*: notifications only, minimal payload, delivered at least once from an outbox written with the state change, scoped and isolated per subscriber, signed over a timestamp and the body with a replay window. [TM-65, TM-66]
- [x] **R-27** *Approver attestation*: optional, opaque, base64url, capped at 4 KiB, carried unchanged into evidence next to the statement digest, never verified or relied on by MCPack. [TM-67]
- [x] **R-28** *Dead letters*: at most once automatically; uncertain runs kept as a dead-letter queue (7 days); re-runs only by explicit operator action, each a separate decision under the approver rules, with its own reservation and the same idempotency key; releasing budget without verified upstream proof only as a recorded override. [TM-16, TM-59, TM-68, TM-69, TM-70]
- [x] **R-31** *MCPack's own upstream metadata*: a hold's idempotency key is 128 random bits never shown to the agent; the `mcpack/` metadata prefix is reserved and caller-sent `mcpack/*` keys are removed from every forwarded call. [TM-68, TM-71]
- [x] **R-32** *Admission limits*: per-user caps on open plans and pending holds, at most 3 above-cap plan requests per user in 24 hours with an alert, a per-user creation rate and a deployment-wide cap; decisions ahead of admissions. [TM-36, TM-57]
- [x] **R-35** *Targets*: each tool's rulebook entry names its target argument, canonicalised before comparison; approval thresholds apply cumulatively per person, tool and target over a window; plans may name targets, required for sensitive tools. [TM-10, TM-11]

### Owned by Phase 19

- [x] **R-3** *Recovery before calls*: only a defined torn tail is repaired (quarantined, then truncated); every other kind of damage stops startup, and the refusal presents both recovery options. [TM-41]
- [x] **R-10** *Evidence*: a record is durable before its decision takes effect; arguments are keyed hashes; the evidence profile declares what may be in clear (`facts` by default); chain and checkpoints sit behind `EvidenceSink`. [TM-40 to TM-45]
- [x] **R-12** *Serialised writers*: an OS advisory lock on the journal for each write batch, released by the kernel on death; lock files in a dedicated directory with one opener each; every copy catches up before it writes; sequence continuity and the chain detect a writer that bypassed the lock; network filesystems refused. [TM-46, TM-55, TM-57]
- [x] **R-13** *Short writes*: every append writes all bytes or the journal fails closed; nothing is acknowledged before all bytes are written and flushed. [TM-40, TM-45]
- [x] **R-14** *Size*: caps on every caller-controlled persisted field and on growing state; per-record and per-batch limits; operational metrics for the caps; streaming recovery; compaction before the first gated release. [TM-49]
- [x] **R-17** *Hashes at rest*: every persisted content hash keyed; principal keys in evidence pseudonymous. [TM-43, TM-44]
- [x] **R-18** *State integrity*: the hash chain covers state records as well as evidence records. [TM-42]
- [x] **R-19** *Hash agility*: every persisted hash names its method and key; unknown methods rejected; switches one-way and pinned to a sequence number. [TM-42, TM-43, TM-44, TM-54]
- [x] **R-20** *Several copies*: plans, holds, approvals, budgets, grants, rolling caps and the evidence chain are shared by every copy of a deployment; single duties held by one copy at a time; copies that would decide differently can't run on one configuration generation. [TM-55, TM-56, TM-57]
- [x] **R-29** *Storage latency visible*: the gate measures fsync latency in the journal directory at startup, logs and reports it, and warns when the budget formula passes a configured ceiling. [TM-47]
- [x] **R-30** *The outside anchor can be checked*: a checkpoint-capable sink offers an authenticated read of its latest checkpoint and a compare-and-append; startup compares before it re-sends; compaction keeps the replaced file until its restatement is acknowledged or the raw-data deadline passes. [TM-41, TM-42, TM-54]
- [x] **R-33** *Time*: every batch that reserves budget, starts a run or activates a plan carries a `notAfter`; expiry checks and timestamps use the gate's time, which never goes backwards. [TM-14, TM-38, TM-60, TM-72]

### Owned by Phase 21

- [x] **R-34** *Enforce mode against a same-user agent*: enforce mode requires a separate OS user for the gate, owning journal, keys, configuration and upstream credentials, which the agent's user can't become; approvals from another device or account; a startup check enforces it, and without it the gate runs in watch mode and says so; off-machine checkpoints are an optional tamper alarm only. [TM-42, TM-64]

---

## 3. Phase 17 follow-ups (FU-01 to FU-19)

The spike report (§4, §7) lists what Phase 16 left open for Phase 17 and later; the red-team consolidation (§3) assigns two prototype findings to Phase 17's tests. Each is mapped to the phase that can close it.

| ID | Follow-up, in plain words | Source | Phase |
|---|---|---|---|
| **FU-01** | Test Claude Desktop over HTTP through a short-lived public deployment in the board's Railway project, with the static principal, torn down afterwards | Report §4, §7; ADR-002 decision 2 | 17 (met 2026-12-07) |
| **FU-02** | OAuth token renewal on real clients: after the access token expires, the client gets a new one without a second sign-in and the next call succeeds | Report §4, §7; thresholds §2.4 | 17 (met 2026-12-07) |
| **FU-03** | MRTR holds on real clients (optional) | Report §4, §7 | 17 (met 2026-12-07) |
| **FU-04** | A `call_tool` chat run over stdio on Cursor (optional) | Report §4, §7 | 17 (waived by the board, 2026-12-07) |
| **FU-05** | Choose the default tool surface: whether to list each caller's role-visible tools in addition to `call_tool` (a question of token cost for clients without their own deferred tool loading) | Report §4, §7; ADR-002 §1 | 17 (met 2026-12-07) |
| **FU-06** | QA LOW-2, on red-team finding RT-18: the raw scan compares keys after JSON unescaping, so `"amount"` duplicates `amount` and `"__proto__"` is `__proto__`; both go into Phase 18's test 7 | Report §7 | 18 (met 2026-12-09) |
| **FU-07** | QA LOW-3, on RT-20: a forward system-clock step is permanent because the gate's time never comes back down; cap how far the gate's time may lead the system clock, or document an operator recovery procedure | Report §7 | 19 (met 2026-12-10) |
| **FU-08** | QA LOW-4, on RT-02: block compaction while a restatement is unacknowledged, so a second compaction can't overwrite the kept file | Report §7 | 19 (met 2026-12-10) |
| **FU-09** | QA LOW-5, on RT-10: escaping invisible characters doesn't catch look-alike letters (a Cyrillic "і" in an invoice ID); consider flagging targets that mix scripts in the approver view | Report §7 | 18 (met 2026-12-09) |
| **FU-10** | QA LOW-6: TM-33 is still labelled "tested" although the gate's own `requestState` codec lacks principal binding; add tests AV-1 to AV-3 and CB-5 (proposed for prototype findings P-07, P-08, P-10, P-11) to an ADR test list | Report §7 | 18 (met 2026-12-09) |
| **FU-11** | QA LOW-A, on RT-04 and RT-13: a re-dispatch is blocked by its own earlier charge in the cumulative window; exclude the hold's own executions from its re-check window | Report §7 | 18 (met 2026-12-09) |
| **FU-12** | QA LOW-B, on RT-08: three refinements a day can narrow a secret cap within minutes to an hour; consider an alert on bursts of unused auto-approved plans | Report §7 | 18 (met 2026-12-09) |
| **FU-13** | QA LOW-C, on RT-14: the run-time re-check compares every fired rule, so a rule that fired without causing the hold also refuses the run; compare only the rules that produced the hold, or document the strictness | Report §7 | 18 (met 2026-12-09) |
| **FU-14** | QA LOW-D, on RT-01: under the separate-OS-user setup, say which channel serves approvals from another device or account (a TLS listener, or a group-accessible socket for a dedicated approver account) | Report §7 | 21 |
| **FU-15** | QA LOW-E, on RT-01: the startup `sudo` check refuses most developer machines; the docs must say the agent's account must not be able to run commands as other users | Report §7 | 21 |
| **FU-16** | QA LOW-F, on RT-08 and RT-15: the limit of 3 above-cap plan requests a day can hit legitimate users; make it a per-role setting and document it | Report §7 | 18 (met 2026-12-09) |
| **FU-17** | QA LOW-G: annotate ADR-001's RT-01 revision note as superseded by decision 11 | Report §7 | 16 (done in A4.2) |
| **FU-18** | Prototype finding P-18: the prototype's identity mapping truncated delegation chains over 8 hops, coerced a non-string `sub`, and let empty and missing tenants collide; Phase 17's identity mapping tests must refuse each | Consolidation §3 | 17 (met 2026-12-07) |
| **FU-19** | Prototype finding P-19: the prototype's key-set verifier allowed a concurrent refetch storm, skipped the check for a string `nbf`, and threw a raw `TypeError` on a non-URL `aud`; Phase 17's verifier tests must cover each | Consolidation §3 | 17 (met 2026-12-07) |

FU-17 is already done; it is listed so the spike report's list maps completely.

---

## Future Requirements (v2.x and later)

Tracked, not in the v2.0 roadmap. From the roadmap draft §5 and the board's list of 2026-12-05.

- **One gate in front of many servers** (from v1.2 Phase 11): moved into 2.0 on 2026-12-30 (REQ-v2-several-servers). What its design leaves out stays here
- **Optional gateway package** (`@llvs/mcpack-gateway`): a CLI that runs several servers behind one endpoint
- **Shared state store across machines** (the later adapter foreseen by decision D8, which governs where state lives)
- **Several companies in one deployment** (cross-tenant deployments)
- **Slack approval connector**, after the v2.0 core
- **Secure journal storage beyond local and attached disks**
- **Usage review and exploit testing of the plan recovery hints**, before v2.1
- **Monitoring of record sizes, shortened facts and `record_too_large` refusals**, beyond the metrics R-14 ships
- **Optional background recording for low-risk calls**, only if the latency budget needs it
- **Personal-data placeholders** inside the gate before data reaches the model
- **Loop and runaway protection** beyond per-person caps
- **Evidence export / audit endpoint**
- **MCP Inspector demo asset** (backlog 999.2)

## Out of Scope

| Feature | Reason |
|---------|--------|
| Issuing identity, an OAuth server, a credential store or an agent registry | Decision D6: MCPack verifies callers and never issues identity |
| The approval screen | Built outside MCPack; MCPack ships the approver API, events and a developer command-line approver |
| A hosted gateway service or admin UI | Not part of 2.0, which is a library |
| HTTP+SSE transport | Deprecated in protocol 2026-07-28 |
| Node below 22.13 and SDK 1.x in 2.0 | v1.1.x serves them, with 6 months of security fixes |
| Enforce mode where the agent can act as the gate's OS user | Can't be made safe; the gate runs in watch mode there |
| Calls that don't pass through MCPack | Outside the gate by construction; documented |
| A default embedding model in core; CommonJS output | Never (adapter pattern; ESM only) |

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-v2-design-accepted | Phase 16 | Complete |
| REQ-v2-sdk2-both-eras | Phase 17 | Pending |
| REQ-v2-engine-once | Phase 17 | Pending |
| REQ-v2-build-mode-first | Phase 17 | Pending |
| REQ-v2-wrap-as-proxy | Phase 17 | Pending |
| REQ-v2-runtime-floor | Phase 17 | Complete |
| REQ-v2-ingress-edge | Phase 17 | Pending |
| REQ-v2-schema-delivery | Phase 17 | Pending |
| REQ-v2-search-detail-levels | Phase 17 | Pending |
| REQ-v2-v1-compat | Phase 17 | Complete |
| REQ-v2-identity-hook | Phase 17 | Pending |
| REQ-v2-static-resolver | Phase 17 | Pending |
| REQ-v2-oidc-adapter | Phase 17 | Pending |
| REQ-v2-tenant-namespaces | Phase 17 | Pending |
| REQ-v2-role-mapping | Phase 17 | Pending |
| REQ-v2-no-token-passthrough | Phase 17 | Pending |
| REQ-v2-approver-identity-groundwork | Phase 17 | Pending |
| REQ-v2-latency-remeasure | Phase 17 | Complete |
| R-1 | Phase 17 | Complete |
| R-8 | Phase 17 | Complete |
| R-11 | Phase 17 | Complete |
| R-21 | Phase 17 | Complete |
| R-36 | Phase 17 | Complete |
| FU-01 | Phase 17 | Complete |
| FU-02 | Phase 17 | Complete |
| FU-03 | Phase 17 | Complete |
| FU-04 | Phase 17 | Waived (board) |
| FU-05 | Phase 17 | Complete |
| FU-18 | Phase 17 | Complete |
| FU-19 | Phase 17 | Complete |
| REQ-v2-decision-pipeline | Phase 18 | Complete |
| REQ-v2-risk-engine | Phase 18 | Complete |
| REQ-v2-declare-intent | Phase 18 | Complete |
| REQ-v2-rolling-caps | Phase 18 | Complete |
| REQ-v2-forward-canonical | Phase 18 | Complete |
| REQ-v2-direct-call-reconcile | Phase 18 | Complete |
| REQ-v2-proxy-upstreams | Phase 18 | Complete |
| REQ-v2-mrtr-optional | Phase 18 | Complete |
| REQ-v2-dev-approver | Phase 18 | Complete |
| REQ-v2-latency-cpu-ci | Phase 18 | Complete |
| R-2 | Phase 18 | Complete |
| R-4 | Phase 18 | Complete |
| R-5 | Phase 18 | Complete |
| R-6 | Phase 18 | Complete |
| R-7 | Phase 18 | Complete |
| R-9 | Phase 18 | Complete |
| R-15 | Phase 18 | Complete |
| R-16 | Phase 18 | Complete |
| R-22 | Phase 18 | Complete |
| R-23 | Phase 18 | Complete |
| R-24 | Phase 18 | Complete |
| R-25 | Phase 18 | Complete |
| R-26 | Phase 18 | Complete |
| R-27 | Phase 18 | Complete |
| R-28 | Phase 18 | Complete |
| R-31 | Phase 18 | Complete |
| R-32 | Phase 18 | Complete |
| R-35 | Phase 18 | Complete |
| FU-06 | Phase 18 | Complete |
| FU-09 | Phase 18 | Complete |
| FU-10 | Phase 18 | Complete |
| FU-11 | Phase 18 | Complete |
| FU-12 | Phase 18 | Complete |
| FU-13 | Phase 18 | Complete |
| FU-16 | Phase 18 | Complete |
| REQ-v2-sealed-rulebook | Phase 19 | Met (board merge pending) |
| REQ-v2-deployment-manifest | Phase 19 | Met (board merge pending) |
| REQ-v2-evidence-failure | Phase 19 | Met (board merge pending) |
| REQ-v2-analytics-view | Phase 19 | Met (board merge pending) |
| REQ-v2-latency-durable-ci | Phase 19 | Met (board merge pending) |
| R-3 | Phase 19 | Met (board merge pending) |
| R-10 | Phase 19 | Met (board merge pending) |
| R-12 | Phase 19 | Met (board merge pending) |
| R-13 | Phase 19 | Met (board merge pending) |
| R-14 | Phase 19 | Met (board merge pending) |
| R-17 | Phase 19 | Met (board merge pending) |
| R-18 | Phase 19 | Met (board merge pending) |
| R-19 | Phase 19 | Met (board merge pending) |
| R-20 | Phase 19 | Met (board merge pending) |
| R-29 | Phase 19 | Met (board merge pending) |
| R-30 | Phase 19 | Met (board merge pending) |
| R-33 | Phase 19 | Met (board merge pending) |
| FU-07 | Phase 19 | Met (board merge pending) |
| FU-08 | Phase 19 | Met (board merge pending) |
| REQ-v2-conformance-suite | Phase 20 | Met (board merge pending) |
| REQ-v2-e2e-example | Phase 20 | Met (board merge pending) |
| REQ-v2-adr004-v1 | Phase 20 | Met (board merge pending) |
| REQ-v2-http-upstreams | Phase 21B | Pending |
| REQ-v2-upstream-user | Phase 21B | Pending |
| REQ-v2-response-hook | Phase 21C | Pending |
| REQ-v2-watch-mode | Phase 21A | Met (merged 2026-12-23, PR #12) |
| REQ-v2-cross-tool-rules | 2.1 | Moved out of 2.0 (board, 2026-12-28) |
| REQ-v2-invariant-properties | Phase 21C | Pending |
| REQ-v2-adr004-freeze | Phase 21C | Pending |
| R-34 | Phase 21A | Met on Linux (merged 2026-12-23, PR #12); macOS deferred, issue #13 |
| FU-14 | Phase 21A | Met (merged 2026-12-23, PR #12) |
| FU-15 | Phase 21A | Met (merged 2026-12-23, PR #12) |
| REQ-v2-threat-audit | Phase 22 | Pending |
| REQ-v2-perf-verify | Phase 22 | Pending |
| REQ-v2-docs | Phase 22 | Pending |
| REQ-v2-migration-guide | Phase 22 | Pending |
| REQ-v2-core-zero-deps | Phase 22 | Pending |
| REQ-v2-v11-maintenance | Phase 22 | Pending |
| REQ-v2-publish | Phase 22 | Pending |
| FU-17 | Phase 16 | Complete |

**Notes on the mapping choices:**
- **R-2, R-23 and R-27** name both Phase 18 and Phase 19 as owners in the threat model. Phase 18 owns them because it writes those state changes, seals and attestations; Phase 19 then proves them durable across restarts and copies on the file store (see the next note).
- **The durable journal sits in Phase 19.** ADR-004's consequences give Phase 19 the file store for several copies, and ADR-001 has its lock-latency test (T-M9) decide that store's design before Phase 19 commits to it. Phase 18 therefore builds the gate on the `StateStore` contract with the in-memory store, and the Phase 18 tests that need restarts or two copies (ADR-003 H-6, RA-1's cross-copy part, RA-4, RA-5, RA-12(b), FL-3, AP-10, and ADR-001 T-R1, T-M1, T-M2) are proven in Phase 19 on the file store. The roadmap draft had Phase 18's restart test and its durable latency check in Phase 18; both move to Phase 19.
- **R-16** (the raw-byte scan) is Phase 18's, as ADR-003 assigns its test 7; Phase 17's REQ-v2-ingress-edge builds the reader the scan plugs into, which ADR-003 §5a also asks Phase 17 to settle.
- **R-33** (time) names Phases 18 and 19. Phase 19 owns it because "the gate's time never goes backwards" is defined by the highest timestamp in the journal; Phase 18 uses a clock interface for expiry.
- **Phase 17 items left unticked (2026-12-09):** REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-wrap-as-proxy, REQ-v2-ingress-edge, REQ-v2-schema-delivery, REQ-v2-search-detail-levels, REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-oidc-adapter, REQ-v2-tenant-namespaces, REQ-v2-role-mapping, REQ-v2-no-token-passthrough and REQ-v2-approver-identity-groundwork. `17-PHASE-GATE.md` names none of them: its success-criterion table cites test files (several cover parts of these, for example criterion 1 both protocol eras and criterion 3 the static resolver), but no line records any of them as met as a whole, so ticking them needs a Phase 17 requirement-to-test mapping first. FU-04 is not ticked because the board waived it (Cursor passed the `call_tool` flow over HTTP in Phase 16), which is not the same as met.
- **R-34** (separate OS user for enforce mode) names Phase 18 as owner through threat TM-64. Phase 21 owns it because the startup check's fallback is watch mode, which Phase 21 builds; Phase 18 still applies TM-64's rules for the developer approver (R-25, REQ-v2-dev-approver).

**Coverage:**
- Product requirements: 48 total, all mapped (14 complete: Phase 16's 1, Phase 17's 3, Phase 18's 10; Phase 19's 5 met, board merge pending)
- Security requirements R-1 to R-36: 36 total, all mapped (Phase 17: 5, Phase 18: 18, Phase 19: 12, Phase 21: 1); Phase 17's 5 and Phase 18's 18 complete; Phase 19's 12 met, board merge pending
- Follow-ups FU-01 to FU-19: 19 total, all mapped (7 complete: FU-17 and Phase 17's FU-01, FU-02, FU-03, FU-05, FU-18, FU-19; FU-04 waived by the board; Phase 18's 7 complete, FU-13 by documenting the strict re-check; Phase 19's FU-07 and FU-08 met, board merge pending)
- Unmapped: 0

---
*Requirements defined: 2026-12-05*
*Last updated: 2026-12-10, Phase 19 close-out (plan 19-18, Task 1): Phase 19's 19 requirements met, pending the board's merge (`19-PHASE-GATE.md`); Phase 18's 35 complete (merged 2026-12-09, PR #3); Phase 17's ticked where `17-PHASE-GATE.md` records them met*
