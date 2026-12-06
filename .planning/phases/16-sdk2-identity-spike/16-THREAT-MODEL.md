# Phase 16: Threat model for the gate, `declare_intent`, approvals and the evidence path

**Status:** Draft for board review (Phase 16, question 11).
- First written before ADR-003 and ADR-004 (commit `0ec2b11`); both ADRs cite the IDs below.
- **Revised 2026-12-01 after QA review** (`spike` QA findings F-1 to F-16 and L-1 to L-15):
  - evidence labels corrected to match what was actually executed
  - two threats added (TM-38, TM-49)
  - requirements R-12 to R-18 added
- **Board decisions on every open decision (2026-12-05):** recorded in each ADR's Decisions section. Those that change this model: plan recovery hints under four rules (TM-19, R-9); one company per deployment, with no cross-tenant approver roles in v2.0 (TM-63); operational metrics for the size caps (R-14); startup `fsync` measurement and storage guidance (TM-47, R-29); damaged-journal refusals that present both recovery options (TM-41). Still open: the latency budget, and Q8 on a second client.
- **Dead letters (board decision 2026-12-05):** at most once automatically; uncertain runs are kept as a dead-letter queue; re-runs only by explicit operator action (TM-59, TM-60, TM-68 to TM-70, R-28).
- **Revised 2026-12-05 for the board's decisions that day:** several server copies (TM-55 to TM-57, R-20), `call_tool` in the standard surface (TM-21, TM-51, R-11), identity for 2025-era clients (TM-58, R-21), run on approval with stored requests and the agent's check-back (TM-59 to TM-61, R-22 to R-24), and the approver API, the approver rule, hold events and approver attestation (TM-62 to TM-67, R-25 to R-27). Every new row is labelled design unless a spike run exercised it.
**Date:** 2026-11-30, revised 2026-12-01 and 2026-12-05
**Scope:** MCPack v2 as described in `.planning/ROADMAP-v2-DRAFT.md` §2–§4 and Phases 17–21, with the decisions approved on 2026-11-30 (D1–D4, D6, D8) and on 2026-12-05 (D4's outcome, `call_tool`, several server copies, approvals). Phase 22 revisits this document and audits it with `/gsd-secure-phase`, starting from the evidence labels below.

**Evidence labels** (the Evidence column):
- **tested**: a spike script exercised the mitigation, and QA's reruns agree.
- **partial**: only part of the mitigation was exercised. The column says which part.
- **contradicted**: a QA repro shows the prototype does not provide the mitigation. The ADRs state the correct design and the test Phases 17–19 must pass.
- **code reference only**: the prototype contains the code, but no test executed it.
- **design**: specified, not built.

---

## 1. What the gate protects, and from whom

### 1.1 Assets

| Asset | Why it matters |
|---|---|
| Upstream actions | Payments, deletes and outbound messages: what an attacker wants to cause |
| Budgets and caps | Plan budgets, per-principal rolling caps and reservations. Refilling them is the same as removing them |
| Plans and plan handles | A plan handle is a capability: whoever presents it as the right principal can spend the plan |
| Holds and approvals | An approval turns a held call into an effect; reusing or tampering with one is a direct path to harm |
| Stored requests and results | Since 2026-12-05 the gate keeps the exact request a hold will run, and what it returned, sealed. They hold raw arguments and results. An `uncertain` run's request is kept longer, as a dead letter (up to 7 days by default) |
| Evidence records | They prove what was decided and why; their integrity and completeness are the audit product |
| Durable state | The journal records that hold budgets, holds and approvals, shared by every copy of a deployment. Corrupting or rolling them back refills budgets and revives approvals |
| Rulebook and policy hash | They define what is allowed; swapping the rulebook changes every decision |
| Deployment secrets | The argument-hash key, the `requestState` HMAC key, the request key that seals stored requests and results, the webhook key, the admin or approver credentials, and upstream credentials |
| Principal mapping | Token claims mapped to a role and a budget identity. A wrong mapping gives a caller someone else's power |

### 1.2 Actors

| Actor | Trust |
|---|---|
| Agent (model plus client) | **Not trusted.** It can be prompt-injected before or after declaring, and its stated goal is never trusted |
| User the agent acts for | Trusted to authenticate through the identity provider. Not trusted to approve their own held calls unless the rulebook allows it |
| Approver | Trusted for the holds their role may decide, once their own identity is verified. Not trusted to approve their own held calls unless the rulebook allows it (ADR-003 §5.2) |
| External approval service (built outside MCPack) | Trusted to show holds faithfully and to send each approver's decision with that approver's own token. It has no approval authority of its own |
| Hold-event receiver | Receives notifications only; trusted with nothing. A forged or replayed event can't approve anything |
| Operator who runs the gate | Trusted for availability and configuration. **Not** trusted for evidence integrity: tamper evidence depends on checkpoints the operator can't rewrite |
| Other principal or tenant on the same endpoint | Hostile toward the first principal's state |
| Network attacker | Hostile: can replay, forge, redirect, or reach a localhost listener through DNS rebinding |
| Code in a code-execution sandbox | As trusted as the agent that wrote it, which is not at all |
| Upstream server | Trusted to perform the action; its *responses* are untrusted input to the agent (Phase 21) |
| Another copy of the gate (started by the client, an overlapping deploy, a crash loop) | Legitimate since 2026-12-05: clients start several copies (Claude Desktop at least two). Copies share the journal and must take the write lock for every batch. A copy that writes without it (an unsupported filesystem, a bug) breaks every budget and approval guarantee |

### 1.3 Trust boundaries

```
 agent/client ──(1)── HTTP edge: token verification ──(2)── gate pipeline ──(4)── upstream tool handlers
                         │                                     │      │
                         │                                     │      └──(5)── state store + evidence journal (disk), shared by copies, one batch at a time
 approver ─────(3)── approver API: own listener and audience ──┘                  │
   ▲                                                                              └──(6)── evidence sink / checkpoint store
   └──────────(7)── hold events (notification only) ── from the gate
```

1. **The wire.** Untrusted input: `_meta`, arguments, `requestState`, `inputResponses`, raw JSON (duplicate keys, prototype keys).
2. **Verified `AuthInfo`** handed to the gate.
3. **The approval path:** the approver API, a separate listener with its own token audience, verified by the same identity hook as callers (ADR-004 decision 10).
4. **What the gate forwards.** The validated canonical payload with the gate's own upstream credentials, never the caller's token.
5. **The local durable store.** Controlled by the operator, written by the deployment's copies one batch at a time, under the write lock (ADR-001 §4.7).
6. **The sink**, where tamper evidence comes from.
7. **Hold events**, outbound notifications to subscribers. They carry no authority and minimal data (ADR-004 decision 11).

### 1.4 Assumptions

- **A1.** MCPack verifies callers and never issues identity (D6).
- **A2.** Several copies of one deployment on one machine share one journal, one write batch at a time (D8 as revised 2026-12-05; ADR-001 §4.7). Copies on several machines need a shared-store adapter, which comes later.
- **A3.** The gate covers only calls that pass through it (roadmap §2).
- **A4.** **A local filesystem whose flushes are honest, shared by every process that might open the journal on one kernel.**
  - On macOS, Node's `fs.fsync` issues `F_FULLFSYNC` (measured: `spike/results/fsync-*.txt`).
  - On Linux, ext4 or xfs `fsync` on a device that honors cache flushes.
  - Network filesystems are not supported for the journal: advisory locks and flush semantics are not reliable there (ADR-001).

---

## 2. Threats and mitigations

### 2.1 Identity and the HTTP edge

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-01 | Forged or misdirected token: wrong issuer, `alg: none`, HS256 key confusion, wrong audience, expired (S) | Strict verifier: algorithm allowlist, JWKS `kid` lookup, `iss`/`exp`/`nbf` with skew, audience through `expectedResource` (RFC 8707) | **tested**: `q02-auth-flow.json`, all negative cases return 401 with a `resource_metadata` challenge | 17 (adapter) |
| TM-02 | Token passthrough: the gate forwards the caller's token upstream (E) | Never forward the inbound token; upstream calls use the gate's own credentials (spec: servers "MUST NOT accept or transit any other tokens") | design | 17, 18 |
| TM-03 | Static principal enabled over HTTP by accident (S, E) | Static resolver refuses to start over HTTP unless explicitly enabled; enforce mode over HTTP refuses it outright | **code reference only**: `src/test-server.ts` refuses without `--static-principal-over-http`, but every HTTP run passed that flag, so the refusal never ran | 17 |
| TM-04 | Budget identity drift: a token refresh or a new client resets budgets (T) | `budgetKey` built from issuer, tenant, subject and client ID, never `jti` or `exp`; user-level rolling caps keyed by issuer and subject | **tested** (refresh keeps the key): `q02`. User-level caps: design | 17, 18 |
| TM-05 | JWKS refetch storm: random `kid` values force a refetch per request (D) | Cache keys; refetch on an unknown `kid` at most once per interval | **code reference only**: `JwksVerifier.minRefetchIntervalSeconds`, not exercised | 17 |
| TM-06 | Spoofed delegation chain (S) | Read `act` only from the verified token; depth limit; record the chain in evidence | **tested** (chain surfaces): `q02` | 17 |
| TM-07 | Cross-principal replay of a plan, hold or session handle (S, E) | Every handle validated against the caller's principal on every call (SEP-2567); at least 128 bits of entropy; stored hashed | **tested** (principal binding): `q09` replay, `q04` M-B and M-A6. Note: prototype hold IDs carry about 44 bits (QA L-5); ADR-001 requires 128 | 17, 18 |
| TM-08 | Shared session state on stateless HTTP leaks schema-delivery state (I) | No state keyed by transport session; principal-bound handles (ADR-001) | **tested** (bug reproduced on SDK 2): `q03`. Fix: design | 17 |
| TM-09 | DNS rebinding or a cross-origin page reaches a localhost listener (S) | Host and Origin validation in front of the handler (SDK helpers) | design | 17 |
| TM-58 | **New (2026-12-05):** a 2025-era client is identified more weakly than a 2026-07-28 client, or MCPack takes identity from handshake data (`initialize`, `clientInfo`, `Mcp-Session-Id`) (S) | Identity comes only from the bearer token on every HTTP request or from the configured static principal on stdio, in both eras; the stateless fallback mints no session ID; handshake data is never used for identity (ADR-001 §1a) | **partial**: tokens on the 2025-era path shown with SDK clients (`q02`); no session ID on the stateless fallback (`q01`). Real 2025-era clients ran with a static principal only (board runs); real clients with tokens not run | 17 |

### 2.2 `declare_intent` and plans

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-10 | Prompt-injected plan (T, E) | A plan only narrows the rulebook; automatic approval only within caps, a person above them; trusted targets; goal text never used in decisions. **Res.:** an injection within the caps still runs | **code reference only**: `gate.ts` `plan.above_auto_caps`; no test declared an above-cap plan | 18 |
| TM-11 | Plan splitting: many small plans under the cap (E) | Per-principal rolling caps across plans | design | 18 |
| TM-12 | Plan widening through implicit binding (E) | Explicit `plan_handle` on every gated call; no merging (ADR-003) | **tested**: `q09` | 18 |
| TM-13 | Plan handle leaks through context, logs or evidence (I) | Useless without the right principal; stored as a keyed hash that names its method (ADR-001 §2, ADR-004); never written raw to evidence or logs; short expiry | **partial**: principal binding tested (`q09`); expiry is a code reference; keyed handle hash: design only; prototype stores an unkeyed, untagged hash (`gate.ts:215,288`) | 18 |
| TM-14 | Budget race: parallel calls each pass the check (T) | Atomic CAS reservation before dispatch, then commit (or reconcile) | **tested** (reservation): `q09` 100 calls against a budget of 10 give exactly 10 effects; `q07`. The reconcile/release path is not built (QA L-13) | 18 |
| TM-15 | A restart refills budgets or forgets used approvals or decided holds (T) | Durable `StateStore`; reservation journaled and fsynced before dispatch; recovery before accepting calls (D8) | **contradicted**: holds for a `kill -9` (`q10-durability`), but QA repros show refills after a short write (F-2) and after mid-file corruption (F-3); used approvals across a restart are untested (F-8) | 18, 19 |
| TM-16 | An uncertain outcome refunds a budget the upstream may have spent (T) | Reservation stays charged until reconciled; operation ID journaled. For a held call, only an operator's explicit settlement releases or commits an execution's reservation (ADR-003 §5.10) | **tested**: `q10` in-flight reservations at `kill -9` stay charged. Reconciliation: design | 18 |
| TM-17 | Argument smuggling: `"1000"` vs 1000, NaN, negatives, unsafe integers, unknown keys, **prototype keys** (`__proto__`, `constructor`), **duplicate JSON keys**, path traversal (T) | Strict validation on **own** schema properties only, into null-prototype objects; reject reserved prototype names; reject duplicate keys from the raw body; forward exactly the validated canonical payload | **partial**: type, safe-integer and sign checks tested (QA confirmed); unknown-key check **contradicted** by QA repro F-10 (inherited names pass `k in props`); duplicate keys undetected (F-16) | 18 |
| TM-18 | Policy changes while a plan is open (T) | Plan records its policy hash; mismatch ends the plan | **tested**: `q09` | 18 |
| TM-19 | Instructive refusals or plan errors reveal hidden tools, other principals' handles, or plan and rulebook values (I) | `PLAN_REQUIRED` only for visible tools; a plan naming a hidden tool gets "Plan denied"; role denials stay `Unknown tool`. The plan recovery hints (board decision 2026-12-05) follow four rules: only for visible tools; only about the caller's own plan, with another principal's handle indistinguishable from a nonexistent one in text, timing class and anything returned; rulebook and engine refusals stay generic; fixed text with no numbers or identifiers (ADR-003 §1, tests PH-1 to PH-4). Usage review and exploit testing before v2.1 | **code reference only**: `gate.ts` `plan.tool_not_visible`; no test declared a hidden tool | 18 |
| TM-20 | Reserved arguments collide with upstream parameters, or reach the upstream (T, I) | Strip before forwarding; refuse to start on a collision | **partial**: stripping confirmed by QA; collision check is design | 18 |
| TM-21 | `call_tool` used as a bypass, or to tell hidden tools from absent ones (E, I) | `call_tool` is part of the standard surface (2026-12-05). The inner call runs through the same pipeline as a direct call; the inner name gets the same role check and the same `Unknown tool: <name>` text and result shape; reserved tools can't be inner calls, so no nesting (ADR-002 §1, tests CT-1–CT-4) | **partial**: inner calls are decided per inner tool on Claude Code, Claude Desktop and Cursor (decision lines name `refund_payment`). The role check on the inner name is a code reference only (`gate.ts` `callInner`), and the prototype still routes `search_tools` and `declare_intent` as inner names | 17 |

### 2.3 Holds and approvals

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-30 | Self-approval through forged MRTR `inputResponses` (S, E) | Approval only through the approver API, with the approver's own verified identity (ADR-004 decision 10) | **tested**: `q04` M-A4 | 18 |
| TM-31 | Approval replayed or used twice, so a held call runs twice (E) | Single use: the hold leaves `pending` once, by CAS, in the batch that starts the run; a check-back never runs anything; decided holds survive restarts (ADR-003 §5.4, §5.5; revised 2026-12-05) | **contradicted**: replay refused within one process (`q04` M-B, smoke S4). Across a restart it is untested (F-8), and QA repros revive used approvals after mid-file corruption (F-3) and after a short write (F-2) | 18, 19 |
| TM-32 | Bait and switch: approve one call, run another (T) | Hold bound to principal, tool, keyed canonical-argument hash, **plan**, policy hash and expiry; at run time the stored request must open and match the content hash (ADR-003 §5.3) | **partial**: only the different-principal case ran (`q04` M-B); modified content, another hold and expiry never exercised (F-8). Binding to the plan **contradicted** by QA repro F-5 | 18 |
| TM-33 | Tampered or cross-principal `requestState` (T, S) | HMAC codec with principal binding; durable `hold_id` is the source of truth | **tested**: `q04` M-A5, M-A6 | 18 |
| TM-34 | Approver impersonation or weak approver channel (S) | Approver authenticates to the approver API with their own verified token, through the same identity hook as callers; the hold's `approverRole` is enforced; no self-approval by default (ADR-003 §5.2, ADR-004 decision 10) | design | 18 |
| TM-35 | Approvers misled by the agent's description (T) | `HoldView` shows gate-computed facts and the exact request that will run; the agent's goal text sits in its own field labelled as the agent's; the decision must carry the digest of the statement the approver reviewed, which covers what the approver was shown, including a digest of the displayed request (`requestDigest`), salted per hold so that the persisted statement digest doesn't reopen F-13 (RA-9); the plan's changing usage and the agent's words are shown but not covered (ADR-004 decision 10) | design | 18, 20 |
| TM-36 | Flooding the hold queue (D) | Identical held calls dedupe **per plan**; cap on pending holds per principal; holds expire | **partial**: dedupe exists, but its key omits the plan (F-5) | 18 |
| TM-37 | State-only MRTR gives up before a person can approve (D) | Handle-and-poll baseline; MRTR optional | **tested**: `q04` M-A1, M-A3, M-A7 | 18 |
| TM-38 | **New (F-5):** a held call run outside its plan: after the plan expired, with a garbage or missing `plan_handle`, or charged to another plan's budget (E) | When the gate runs an approved call, it re-runs every plan check against the hold's own plan: plan approved and unexpired, policy unchanged, tool visible and in the plan, budget charged to the hold's plan. Nothing the agent sends picks the plan or starts the run (ADR-003 §5.4, revised 2026-12-05) | **contradicted**: QA repros `n6-misc` item 3 and `n8-hold-plan` dispatch 6 h after plan expiry, with `pln_garbage`, and charge plan A for plan B's call | 18 |
| TM-59 | **New (2026-12-05):** a stored request or result is read from the journal or a backup, moved to another hold, or kept too long, including now as a dead letter, which may outlive its plan (I, T) | Sealed with AES-256-GCM under a request key from deployment configuration, never in the journal; a random 96-bit nonce per seal and a seal limit per key; associated data binds it to its purpose (request or result), the hold ID and the content hash; the content hash is recomputed before the run; deleted when the hold is final (results after their retention) and removed from disk at the next compaction; size-capped; the old key destroyed after rotation, once nothing sealed under it remains (ADR-003 §5.3). **Dead letters** keep the sealed request only until an operator settles them or the dead-letter retention ends (default 7 days, under the raw-data setting), then delete it (test RD-9); their request is shown only to the dead-letter role, in its tenant, and never in events; a retired request key is kept until its last dead letter is gone (ADR-003 §5.10) | design | 18, 19 |
| TM-60 | **New (2026-12-05):** a call run on approval, outside the agent's turn, runs twice, runs after the hold or plan expired, the policy changed or the caller was revoked, or runs with the approver's authority (E, T) | One CAS batch moves the hold from `pending` to `executing`, reserves the budget and writes the `approval` and `authorized` evidence before dispatch; every plan check re-runs; an optional caller-status hook (`CallerStatusCheck`), when configured, is checked before the run and fails closed: `false` refuses the run (`caller_inactive`); an error or timeout refuses the decision (`caller_check_unavailable`), records the failure and leaves the hold pending; the call runs as the original caller with the gate's own upstream credentials, and the approver is recorded beside them; an `uncertain` outcome is never re-run automatically: it is kept as a dead letter, and re-runs only by explicit operator action (ADR-003 §5.10). **Residual, only without the hook:** a caller revoked after the hold was created can still have the call run if it is approved before the hold expires, bounded by the hold's expiry (ADR-003 §5.4, tests H-8 to H-11) | design (the hook and its fail-closed path are specified, not built) | 18 |
| TM-61 | **New (2026-12-05):** the agent's check-back re-runs a held call, or reads another principal's outcome (E, I) | A call with `hold_id` only reads: it never dispatches and never charges; the hold must belong to the caller and the tool; any other arguments must match the content hash; another principal's hold gets the unknown-hold answer (ADR-003 §5.5) | design | 18 |
| TM-62 | **New (2026-12-05):** the approver API is reached or abused: an agent's MCP token used there; a cross-origin page or DNS rebinding against a loopback listener; holds enumerated; or **port or socket squatting**: a local process takes the approver API's port or socket path first, to collect approver tokens, show fake holds, or keep every copy from listening (S, E, I, D) | Own listener, never a path on the MCP endpoint; a Unix socket in a 0700 directory by default (a named pipe on Windows), which the command-line approver checks (owner, type, directory mode) before it sends a token; loopback TCP only on opt-in, where squatting can't be ruled out and the docs say so; TLS beyond loopback; its own token audience, so MCP tokens are refused; bearer tokens only, no cookies; Host and Origin validated on TCP; holds outside the approver's tenant or roles read as `not_found`; hold IDs carry at least 128 bits (ADR-004 decision 10) | design | 18 |
| TM-63 | **New (2026-12-05):** self-approval through the approver API: the caller, or the agent acting for them, approves their own held call, including through a second OAuth client or a delegation chain; or an approver from another tenant decides a hold (E) | Rule AR: approver and caller compared by user (issuer and subject) across both delegation chains; a delegation hop without an issuer takes its token's issuer, and an ambiguous comparison is refused; the same OAuth client on both sides counts as self-approval; refused unless the rulebook allows self-approval for that role, and then recorded (ADR-003 §5.2, tests AP-3 to AP-5). The approver's tenant must equal the caller's; v2.0 serves one company per deployment and has no cross-tenant approver roles (a rulebook naming one is refused); a hold in another tenant reads as `not_found` in lists, lookups and decisions (rule 2, AP-15) | design | 18 |
| TM-64 | **New (2026-12-05; widened after QA M5):** any approver credential stored on the same machine as an agent that can run commands as the same OS user is reachable by that agent, which then approves its own holds. That covers the developer approver's token file, an approver's cached OAuth tokens, and an approval service's own credentials (E) | Keep approver credentials off machines where agents run commands as the same user; the static developer approver only over the local channel, only when explicitly enabled, never for an HTTP deployment in enforce mode; approvals marked `static` in evidence; docs say so. The socket's permissions don't help against a same-user agent. **Residual:** on such a machine nothing in MCPack stops a shell-capable agent from using a credential it can read | design | 18 |
| TM-65 | **New (2026-12-05):** hold events are spoofed or replayed, taken as approvals, or leak data through the webhook (S, E, I) | Events carry no authority: nothing accepts them or changes state because of them; minimal payload (IDs, type, status, role); webhook deliveries signed; idempotent event IDs (ADR-004 decision 11) | design | 18 |
| TM-66 | **New (2026-12-05):** hold events are lost or duplicated, so an approval screen shows a stale queue (D, R) | Outbox written in the same batch as the state change; at-least-once delivery with retries; stable event IDs; `missed` count after an overflow; the approver API is the source of truth (ADR-004 decision 11) | design | 18 |
| TM-67 | **New (2026-12-05):** the approver attestation is oversized, carries personal data or log-injection text into evidence, or is taken as something MCPack verified (D, I, R) | Base64url only and at most 4 KiB of UTF-8, refused otherwise, never cut; sized so it fits under the record limit in all three records that carry it (grant, `approval`, `authorized`), and each record is measured before queuing; stored as an opaque JSON string, covered by the chain, never parsed, verified or sent to the agent; the statement digest recorded beside it so others can check it; docs say MCPack doesn't vouch for it (ADR-004 decision 12) | design | 18, 19 |
| TM-68 | **New (2026-12-05, dead letters):** an operator's re-dispatch double-spends: the budget is charged once for two real effects, or the upstream applies the call twice because the first attempt did take effect (E, T) | Each execution reserves its own charge, with a room check in the plan budget and rolling caps; the earlier uncertain execution stays charged until an operator settles it, and settling as not done releases only that execution; one CAS on the hold and the named execution, so a re-dispatch starts once; never automatic; the same idempotency key on every run lets an upstream that supports it deduplicate. **Residual:** an upstream that ignores the key can apply the call twice; the operator decides with the execution history in view (ADR-003 §5.4, §5.10; tests RD-6, RD-11) | design | 18 |
| TM-69 | **New (2026-12-05, dead letters):** an operator re-dispatches a different request than the one approved, re-runs someone else's or another tenant's hold, or repeats a re-dispatch (E, T) | A dead-letter action carries no request or arguments (unknown keys rejected); a re-dispatch runs only the stored sealed request, checked against the content hash, and re-runs §5.4's checks; the action is bound to the current statement digest and the latest uncertain execution; the approver rules apply with a dead-letter role: verified, tenant-scoped, no self-action by default, first decision wins; each re-dispatch is a separate decision (ADR-003 §5.10; tests RD-2, RD-5, RD-7, RD-8) | design | 18 |
| TM-70 | **New (2026-12-05, dead letters):** the dead-letter view exposes canonical requests and callers' identities to the wrong reader (I) | Served only to the dead-letter role, in the operator's tenant, through the approver API's own listener and audience; never in events (`hold.uncertain` has no request body); kept only for the dead-letter retention (ADR-003 §5.10; ADR-004 decision 10; tests RD-1, RD-2) | design | 18 |

### 2.4 Evidence path and durable state

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-40 | A crash or I/O error loses the record of a decision that took effect (R) | Append and fsync **all bytes** before dispatch; a short write is retried to completion or the journal fails closed | **contradicted**: holds for `kill -9` (`q10`), but a short write on a full disk is acknowledged and the gate dispatches (QA repro F-2) | 19 |
| TM-41 | Torn writes or on-disk corruption (T) | Batch framing with length and CRC; a defined torn tail is quarantined and truncated; **any other damage stops startup** (ADR-001 §4.4), and the refusal presents both recovery options, restore from backup or accept the listed truncation, with the discard list and the exact command for each (board decision 2026-12-05; ADR-001 §4.5, T-C5) | **contradicted**: the prototype truncates mid-file corruption silently, enabling a double spend and approval reuse (QA repro F-3; `q10-durability` shows the truncation) | 19 |
| TM-42 | The operator rewrites or truncates the chain consistently, or edits state records (T, R) | Hash chain over **every** journal record (state and evidence), with checkpoints to a store the operator can't rewrite; recovery checks the head against the last checkpoint | **partial**: the evidence chain verifies (`q09`, `q10`), but state records are outside it (F-12), and tail loss is undetectable without a checkpoint | 19 |
| TM-43 | Personal data in evidence and state (I) | Keyed HMAC for every persisted content hash; raw arguments opt-in; pseudonymous principal keys in evidence; minimal facts | **code reference only** (keyed argument hash in `evidence.ts`). **Contradicted** for the shared journal: hold content hashes are unkeyed SHA-256 and were brute-forced in about 52 ms (F-13); evidence embeds the raw subject (L-14) | 19 |
| TM-44 | Guessing low-entropy arguments from a hash (I) | Keyed hashes; key outside the journal and rotated. The approver statement's `requestDigest`, the one unkeyed digest that covers arguments, is salted per hold with at least 128 random bits kept only inside the sealed request, so the persisted `statementDigest` can't be checked against guesses (ADR-004 decision 10; byte-scan test ADR-003 RA-9; QA NEW-M1). A dead letter keeps the salt sealed for its retention and deletes it with the request (RD-9) | design | 19 |
| TM-45 | Buffer full or disk failure (D, R) | D9: enforce fails closed with a generic refusal and no dispatch; watch-only records a gap | **contradicted**: the committed test only sets a failure flag (`injectFailure`); a real short write under a file-size limit dispatches and is acknowledged (F-2) | 19 |
| TM-46 | Two writers on one journal write at the same time: copies, an overlapping deploy, a crash loop, containers in separate pid namespaces, the same file reached by two paths (T) | OS advisory write lock on the journal, taken for each batch and released by the kernel on death; sequence continuity and the chain detect a writer that bypassed it (ADR-001 §4.3, revised 2026-12-05; until then the lock was held for the process lifetime with a fencing epoch) | **contradicted** for the prototype: the pid lock file admits two writers (QA repro F-1: 24 of 40 trials with a stale lock; `q10-lock-probe`: 13 of 40 stale, 5 of 40 fresh). The replacement design (an OS lock through `node:sqlite` with a retry loop) gave 0 of 40 trials with two writers and 0 of 40 with none in both scenarios. A symlink opener was refused, and the lock was released on `kill -9` (`q10-lock-probe`, one pid namespace). Separate pid namespaces, and the lock taken per batch: design | 19 |
| TM-47 | Platform flush semantics give false durability, or slow shared storage makes durable writes too slow to keep (R, D) | Use `fs.fsync` (`F_FULLFSYNC` on macOS); document Linux and virtual-disk requirements. The gate measures `fsync` latency at startup, logs and reports it, and warns when the budget formula exceeds a configured ceiling; the docs recommend local NVMe with power-loss protection or provisioned low-latency disks and warn on shared or virtualised volumes (ADR-002 §3, board decision 2026-12-05) | **tested** (macOS): `fsync-raw.c` against `fsync-node.ts`. Railway volume measured (`fsync-railway.txt`: p99 19–73 ms). Startup measurement: design | 19 |
| TM-48 | Deployment secrets stored next to the data they protect (I) | Keys from deployment configuration, never in the journal | design | 19 |
| TM-49 | **New (F-6):** callers push the journal to a size it can't be reopened at (2 GiB `readFileSync` limit), e.g. with megabyte tool names on denied calls (D) | Cap every caller-controlled persisted field (tool name 128 bytes, goal 500 chars, per-record and per-batch limits); streaming recovery; compaction before the first gated release | **contradicted**: QA showed unbounded tool names persisted (10 MB from 10 calls) and the 2 GiB ceiling | 19 |
| TM-54 | Hash downgrade or relabel: a later record, hold or grant tagged with a weaker or retired method or key, or a forged switch-back checkpoint (T) | One-way switches, and a retired key ID is never reused or made active again; method computed per seq from `nextHash` checkpoints; a switch takes effect only after the sink acknowledges it, at startup; old-method holds, grants and plans closed at the switch (ADR-004 decision 9). Without a checkpoint-capable sink, a switch-back is still invalid under the one-way rule and a verifier rejects it, but the whole journal could be rewritten consistently. That is the same limit decision 7 states for any deployment without checkpoints. | design | 19 |
| TM-55 | **New (2026-12-05):** copies of one deployment split or lose state: each keeps its own budgets or holds, two copies both pass one budget check, or both run one approved call (T, E) | One shared journal; every batch under the write lock after catching up; CAS checked against the head under the lock; hold transitions and grants are CAS; the memory store is tests-only in enforce mode; state per copy rejected (ADR-001 §4.7) | **design**. The client behaviour is measured: Claude Desktop starts at least two copies, and the lifetime lock refused the one serving chats (`board-desktop-d4.jsonl`). The per-copy workaround used in the board runs is the rejected option (iii) | 19 |
| TM-56 | **New (2026-12-05):** a copy writes under a stale setting after a hash-method switch, keeps deciding under an older configuration (policy, keys, approver rules), rolls the configuration back by starting with an old one, or appends to a journal file that compaction replaced (T) | A switch runs only when the switching copy is alone (exclusive presence lock, never upgraded from shared); a running copy that sees a different `nextHash` stops writing; each `writer` record carries an operator-set configuration generation, which only goes up, and a fingerprint: a copy with a lower generation refuses to start (no rollback by a stale start), the same generation with a different fingerprint refuses to start and evicts no one (no flapping), and a higher generation makes older copies stop deciding approvals and taking new gated calls, drain their runs on approval, and exit (QA NEW-M2); an unknown request-key ID leaves the hold pending; every copy checks the journal file's identity under the write lock and reloads after compaction (ADR-001 §4.7 items 9 and 10) | design | 19 |
| TM-57 | **New (2026-12-05):** a copy paused or stuck while holding the write lock blocks every copy's writes (D) | The lock is held only for append and `fsync`, never across upstream, network or sink waits; a copy whose `fsync` failed keeps it on purpose, so the deployment fails closed (ADR-001 §4.4); the durable-wait timeout refuses gated calls instead of hanging (D9); the kernel releases the lock on death (ADR-001 §4.7 item 7) | design | 19 |

### 2.5 Protocol and client behavior

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-50 | 2025-era clients bypass protections that depend on 2026-07-28 features (E) | Every gate mechanism uses ordinary tool arguments and bearer tokens; MRTR optional | **tested**: `smoke-gate.json`; `q02` legacy clients. Real clients: Claude Desktop (stdio) and Cursor (HTTP), both on the 2025 era, were refused without a plan, allowed with one, and held over the cap, with one upstream effect per refund (`board-*-d4.jsonl`) | 17 |
| TM-51 | A client that only calls listed tools pushes deployments to list every tool (I) | `call_tool` in the standard surface (board decision 2026-12-05); listing role-visible tools as well is optional (SEP-2567 allows variation by authorization) | **tested**: Claude Code and Claude Desktop can't call unlisted tools; with `call_tool`, the D4 scenario passed on Claude Code (2026-07-28), Claude Desktop (stdio) and Cursor (HTTP) (2025 era) | 17 |
| TM-52 | Code-execution sandboxes with network or upstream credentials bypass the gate (E) | Out of scope (A3); documented | **tested** (all code-issued calls seen): `q07` | docs |
| TM-53 | Injection through tool responses (T) | Phase 21 response hook; detectors only raise a score | out of scope here | 21 |

### 2.6 Evidence summary

| Label | Count | IDs |
|---|---|---|
| tested | 16 | TM-01, 04, 06, 07, 08, 12, 14, 16, 18, 30, 33, 37, 47, 50, 51, 52 |
| partial | 8 | TM-13, 17, 20, 21, 32, 36, 42, 58 |
| contradicted (QA repro) | 9 | TM-15, 31, 38, 40, 41, 43*, 45, 46, 49 |
| code reference only | 4 | TM-03, 05, 10, 19 |
| design or out of scope | 24 | TM-02, 09, 11, 34, 35, 44, 48, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70 |
| **Total** | **61** | |

\* TM-43 is a code reference for the keyed argument hash and is contradicted for the shared journal; it is counted once, as contradicted.

Before the QA review, 30 entries were labelled "tested". 13 of them have been relabelled: TM-03, 10, 13, 15, 19, 31, 32, 40, 41, 42, 43, 45 and 46. On 2026-12-05 TM-21 moved from tested to partial, because its mitigation now includes the role check on `call_tool`'s inner name, which no test has exercised.

---

## 3. Requirements this model places on the ADRs

| Req | Requirement | Threats | ADR |
|---|---|---|---|
| R-1 | No state keyed by transport session; per-caller state uses server-minted handles bound to the principal, checked on every call | TM-07, TM-08 | ADR-001 |
| R-2 | `StateStore` operations for budgets and approvals are atomic compare-and-set batches, durable before the gate acts on them | TM-14, TM-15, TM-31 | ADR-001, ADR-004 |
| R-3 | Recovery runs before calls are accepted. Only a **defined torn tail** is repaired (quarantined, then truncated); every other kind of damage stops startup | TM-41 | ADR-001 |
| R-4 | Plan binding is explicit per call; no implicit active plan, no merging | TM-12 | ADR-003 |
| R-5 | A plan records principal, tools, limits, policy hash and expiry, and only narrows the rulebook | TM-10, TM-18 | ADR-003, ADR-004 |
| R-6 | Holds use durable handles; approvals are single-use grants bound to approver, principal, tool, keyed content hash, plan and policy hash, recorded and used up in the batch that starts the run or refuses it; hold expiry no later than the plan's | TM-30–TM-38 | ADR-003, ADR-004 |
| R-7 | Reserved gate arguments are namespaced, stripped before forwarding, and checked against tool schemas at startup | TM-20 | ADR-003, ADR-004 |
| R-8 | `Principal` carries issuer, subject, client ID, tenant, delegation chain and a stable budget key; caps can be keyed at user level | TM-04, TM-06 | ADR-001, ADR-004 |
| R-9 | Wire refusals are generic plus a `decisionId`. The instructive refusals are `PLAN_REQUIRED` and, by board decision of 2026-12-05, a fixed set of plan recovery hints under four rules: visible tools only; the caller's own plan only, with another principal's handle indistinguishable from a nonexistent one; rulebook and engine refusals generic; fixed text, no numbers or identifiers. Rule and score details stay off the wire | TM-19 | ADR-003, ADR-004 |
| R-10 | An evidence record is durable before its decision takes effect; arguments are keyed hashes; chain and checkpoints sit behind `EvidenceSink` | TM-40–TM-45 | ADR-004 |
| R-11 | `call_tool` is part of the standard surface and runs through the same pipeline as a direct call; its inner name gets the same role check and the same `Unknown tool` denial; reserved tools can't be inner calls | TM-21, TM-51 | ADR-002, ADR-004 |
| R-12 | **Serialised writers** (revised 2026-12-05): an OS advisory lock on the journal, taken for each write batch and released by the kernel on death; every copy catches up and validates before it writes; sequence continuity and the chain detect a writer that bypassed the lock; network filesystems refused | TM-46, TM-55, TM-57 | ADR-001, ADR-004 |
| R-13 | **Short writes:** every append writes all bytes (retrying partial writes) or the journal fails closed; no acknowledgement before all bytes are written and fsynced | TM-40, TM-45 | ADR-001 |
| R-14 | **Size:** caps on every caller-controlled persisted field (including facts at 1 KiB, with over-long values stored as keyed hashes; fired rules, scores, delegation chains and role names), per-record and per-batch limits, a hold-time check that a held call's worst-case record fits, operational metrics for the caps (shortened facts, `record_too_large` refusals, record-size distribution, a warning near the caps), streaming recovery with no whole-file read, compaction before the first gated release | TM-49 | ADR-001 |
| R-15 | **Running a held call** (on approval, since 2026-12-05) re-runs every plan check and charges the hold's own plan; dedupe per plan | TM-38, TM-36 | ADR-003 |
| R-16 | **Argument parsing:** own-property schema keys only, null-prototype objects, prototype names rejected, duplicate keys rejected from the raw body | TM-17 | ADR-003, ADR-004 |
| R-17 | **Hashes and identifiers at rest:** every persisted content hash keyed; principal keys in evidence pseudonymous | TM-43, TM-44 | ADR-001, ADR-004 |
| R-18 | **State integrity:** the hash chain covers state records as well as evidence records | TM-42 | ADR-001 |
| R-19 | **Hash agility:** every persisted hash names its method (and key, if keyed); unknown methods are rejected; switching needs no record-format change; switches are one-way and pinned to seq | TM-42, TM-43, TM-44, TM-54 | ADR-001, ADR-004 |
| R-20 | **Several copies** (2026-12-05): plans, holds, approvals, budgets, single-use grants, rolling caps and the evidence chain are shared by every copy of a deployment; single duties are held by one copy at a time; a hash-method switch runs only when a copy is alone; the memory store is tests-only in enforce mode | TM-55, TM-56, TM-57 | ADR-001, ADR-004 |
| R-21 | **Identity in both eras** (2026-12-05): identity comes only from a verified token (HTTP, every request) or the configured static principal (stdio); never from `initialize`, `clientInfo` or a session ID | TM-58 | ADR-001 |
| R-22 | **Run on approval** (2026-12-05): an approved call hold runs at most once, started by the gate in one CAS batch that re-runs every plan check, checks the optional caller-status hook when configured (failing closed), reserves the budget and makes the evidence durable before dispatch; it runs as the original caller; an `uncertain` outcome is settled by an operator, never re-run automatically | TM-31, TM-38, TM-60 | ADR-003, ADR-004 |
| R-23 | **Stored requests and results** are sealed under a deployment request key kept out of the journal, bound to their hold, size-capped, and deleted when no longer needed | TM-59 | ADR-001, ADR-003 |
| R-24 | **Check-back:** a call that carries `hold_id` never runs anything and never charges anything; it returns the caller's own hold status or stored result | TM-61 | ADR-003, ADR-004 |
| R-25 | **Approver API and who may approve:** a separate listener with its own audience, authenticated through the same identity hook as callers; approvers scoped to the caller's tenant; the hold's approver role enforced; no self-approval unless the rulebook allows it; the decision bound to the statement the approver reviewed; one decision per hold | TM-34, TM-35, TM-62, TM-63, TM-64 | ADR-003, ADR-004 |
| R-26 | **Hold events** are notifications only, with a minimal payload, delivered at least once from an outbox written with the state change, with stable IDs and signed webhooks | TM-65, TM-66 | ADR-004 |
| R-27 | **Approver attestation** is optional, opaque, base64url and capped by its UTF-8 size, carried unchanged into evidence next to the statement digest, and never verified or relied on by MCPack | TM-67 | ADR-004 |
| R-28 | **Dead letters** (2026-12-05): at most once automatically; uncertain runs are kept as a dead-letter queue with what an external queue needs, for a bounded retention; re-runs only by explicit operator action, each a separate decision under the approver rules with a dead-letter role, with its own reservation and the same idempotency key, running only the stored request | TM-16, TM-59, TM-68, TM-69, TM-70 | ADR-003, ADR-004 |
| R-29 | **Storage latency is visible** (board decision 2026-12-05): the gate measures `fsync` latency in the journal directory at startup, logs it, reports it as a metric, and warns when the budget formula exceeds a configured ceiling; the docs give storage guidance | TM-47 | ADR-001, ADR-002 |

## 4. Residual risks carried forward

1. An injection within the caps still causes effects up to the caps (TM-10).
2. Tamper evidence is only as strong as the checkpoint store (TM-42); the reference file sink gives none.
3. The OS lock assumes one kernel and a local filesystem (TM-46, A4). Deployments that share a journal over a network filesystem are unsupported and must be refused where detectable.
4. Approver-channel security depends on the deployment's identity setup (TM-34). Any approver credential kept on a machine where an agent runs commands as the same OS user, including the developer approver's static token, lets that agent approve its own holds (TM-64). Loopback TCP, when opted in, can be squatted (TM-62).
5. Durability depends on honest device flushes (A4, TM-47).
6. Lock liveness: with many processes starting at the same instant, the OS lock can leave none of them holding it on the first try. Acquisition retries with jitter until a deadline (ADR-001 §4.3); a supervisor restart covers the rest.
7. With several copies, one copy paused while it holds the write lock stalls every copy's writes until the durable-wait timeout refuses calls (TM-57).
8. A held call runs on approval without a fresh caller token. Where the deployment configures the optional caller-status hook, a revoked caller's call is refused (fail closed). Where it doesn't, a caller whose access was revoked after the hold was created can still have the call run if it is approved before the hold expires; the hold's expiry bounds this (TM-60; ADR-003 decision 6, CTO default accepted 2026-12-05).
9. In a stdio deployment the approver API is up only while the client runs a copy of the server; holds can expire while the client is closed.
10. MCPack carries the approver attestation but never verifies it; its value depends on whoever checks it later (TM-67).
11. A re-dispatched dead letter can repeat an effect the first attempt already had, if the upstream ignores the idempotency key. MCPack never re-dispatches by itself; the operator decides (TM-68).
