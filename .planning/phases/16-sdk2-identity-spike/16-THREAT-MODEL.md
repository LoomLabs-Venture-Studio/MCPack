# Phase 16: Threat model for the gate, `declare_intent`, approvals and the evidence path

**Status:** Draft for board review (Phase 16, question 11). Written before ADR-003 and ADR-004; both ADRs cite the IDs below.
**Date:** 2026-11-30
**Scope:** MCPack v2 as described in `.planning/ROADMAP-v2-DRAFT.md` §2–§4 and Phases 17–21, with the decisions approved on 2026-11-30 (D1–D4, D6, D8). Phase 22 revisits this document and audits it with `/gsd-secure-phase`.
**Evidence key:** a threat marked *tested* has a spike result under `spike/results/`. *Design* means the mitigation is specified but not yet exercised.

---

## 1. What the gate protects, and from whom

### 1.1 Assets

| Asset | Why it matters |
|---|---|
| Upstream actions | Payments, deletes, outbound messages. These are what an attacker wants to cause. |
| Budgets and caps | Plan budgets, per-principal rolling caps, reservations. Refilling them is the same as removing them. |
| Plans and plan handles | A plan handle is a capability: whoever presents it, as the right principal, can spend the plan. |
| Holds and approvals | An approval turns a held call into an effect. Reusing an approval or tampering with it is a direct path to harm. |
| Evidence records | They prove what was decided and why. Their integrity and completeness are the audit product. |
| Rulebook and policy hash | They define what is allowed. Swapping the rulebook changes every decision. |
| Deployment secrets | The argument-hash key, the `requestState` HMAC key, the admin or approver credentials, and upstream credentials. |
| Principal mapping | Token claims mapped to a role and a budget identity. A wrong mapping gives a caller another caller's power. |

### 1.2 Actors

| Actor | Trust |
|---|---|
| Agent (model plus client) | **Not trusted.** It can be prompt-injected before or after it declares a plan. Its stated goal is never trusted. |
| User the agent acts for | Trusted to authenticate through the identity provider. Not trusted to approve their own held calls unless the rulebook allows it. |
| Approver | Trusted for the holds they approve, after their own identity is verified. |
| Operator who runs the gate | Trusted for availability and configuration. **Not** trusted for evidence integrity: tamper evidence depends on checkpoints the operator can't rewrite. |
| Another principal or tenant on the same endpoint | Hostile toward the first principal's state. |
| Network attacker | Hostile. Can replay, forge or redirect requests, and attack a localhost listener through DNS rebinding. |
| Code in a code-execution sandbox | As trusted as the agent that wrote it (that is, not trusted). |
| Upstream server | Trusted to perform the action. Its *responses* are untrusted input to the agent (Phase 21). |

### 1.3 Trust boundaries

```
 agent/client ──(1)── HTTP edge: token verification ──(2)── gate pipeline ──(4)── upstream tool handlers
                         │                                     │      │
                         │                                     │      └──(5)── state store + evidence journal (disk)
 approver ─────(3)── approver channel (separately verified) ───┘                  │
                                                                                  └──(6)── evidence sink / checkpoint store
```

(1) The wire: untrusted input, including `_meta`, arguments, `requestState` and `inputResponses`. (2) The verified `AuthInfo` handed to the gate (SDK `ctx.http.authInfo`). (3) The approval path, which is separate from the agent's channel. (4) What the gate forwards: the validated, canonical payload and the gate's own upstream credentials, never the caller's token. (5) The local durable store, which the operator controls. (6) The sink, where tamper evidence comes from.

### 1.4 Assumptions

- **A1.** MCPack verifies callers and never issues identity (D6). Token issuance, consent and credential storage belong to the deployment's identity provider.
- **A2.** One gate process per deployment (D8). Running several instances needs a shared-store adapter, which comes later.
- **A3.** The gate covers only calls that pass through it (roadmap §2). Direct access to the upstream, or actions a handler takes internally, are outside it.
- **A4.** Local filesystem with honest flush semantics. On macOS, Node's `fs.fsync` issues `F_FULLFSYNC` (measured: `spike/bench/fsync-raw.c` and `fsync-node.ts`). On Linux, ext4/xfs `fsync` on a device that honors cache flushes. Network filesystems are not supported for the journal.

---

## 2. Threats and mitigations

Columns: **ID**, threat (STRIDE category), mitigation, evidence, and the phase that owns it. "Res." marks residual risk carried forward.

### 2.1 Identity and the HTTP edge

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-01 | Forged or misdirected token: wrong issuer, `alg: none`, HS256 key confusion, wrong audience, expired (S) | Strict verifier: algorithm allowlist, `kid` lookup in the issuer's JWKS, `iss`/`exp`/`nbf` with skew, audience checked through `expectedResource` (RFC 8707). The SDK's `verifyBearerToken` rejects tokens with no expiry. | **tested**: `q02-auth-flow.json`, all six negative cases return 401 with a `resource_metadata` challenge | 17 (adapter) |
| TM-02 | Token passthrough: the gate forwards the caller's token upstream (confused deputy) (E) | Never forward the inbound token. Upstream calls use the gate's own credentials (proxy mode) or none (build mode). The spec says servers "MUST NOT accept or transit any other tokens". | design | 17, 18 |
| TM-03 | Static principal enabled over HTTP by accident, so every HTTP caller becomes the same principal (S, E) | The static resolver refuses to start over HTTP unless explicitly enabled, and enforce mode over HTTP refuses it outright. | **tested**: the test server refuses to start (`src/test-server.ts`) | 17 |
| TM-04 | Budget identity drift: refreshing a token, or switching client, resets budgets (T) | `budgetKey` built from issuer, tenant, subject and client ID only, never `jti` or `exp`. Per-principal rolling caps are **also** keyed by issuer and subject, so a new client ID doesn't reset the user-level caps. | **tested** (refresh keeps the key): `q02` "alice refreshed token". User-level caps: design. | 17, 18 |
| TM-05 | JWKS refetch storm: random `kid` values force a refetch on every request (D) | Cache keys. Refetch on an unknown `kid` at most once per interval. Unknown `kid` → 401. | partial: `JwksVerifier.minRefetchIntervalSeconds` | 17 |
| TM-06 | Spoofed delegation chain (S) | Read the `act` chain only from the verified token. Depth limit (8 in the prototype). Record the chain in evidence. Roles can require or forbid delegation. | **tested** (chain surfaces): `q02` delegated case | 17 |
| TM-07 | Cross-principal replay of a handle (plan, hold, session) (S, E) | Every handle is validated against the caller's principal on every call (SEP-2567: "validate `(handle, auth_context)`"). Handles carry at least 128 bits of entropy and are stored hashed. | **tested**: `q09` replay refused, `q04` bob using alice's hold refused, `q04` M-A6 `requestState` replay refused | 17, 18 |
| TM-08 | Shared session state on stateless HTTP: caller B is told it already holds a schema it never received (I) | No state keyed by transport session. Schema-delivery state is keyed by a server-minted handle bound to the principal (ADR-001). | **tested** (bug reproduced on SDK 2): `q03` `sessionBugOnSdk2.reproduced: true` | 17 |
| TM-09 | DNS rebinding or a cross-origin page reaching a localhost HTTP listener (S) | Host and Origin validation in front of the handler (SDK `hostHeaderValidationResponse`, `originValidationResponse`). | design | 17 |

### 2.2 `declare_intent` and plans

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-10 | Prompt-injected plan: the agent is steered into declaring a harmful plan (T, E) | A plan can only narrow the rulebook. Automatic approval only within caps; above the caps, a person decides. Trusted targets for sensitive tools. The goal text is never used in a decision and is shown to approvers marked as untrusted. **Res.:** an injection that stays within the caps still runs, and per-principal caps bound the damage. | **tested** (above-cap plans are held): `gate.ts` `plan.above_auto_caps`. Trusted targets: design. | 18 |
| TM-11 | Plan splitting: many small plans, each under the cap (E) | Per-principal rolling-window caps (calls and amount per tool) across all plans. | design (Phase 18 property test) | 18 |
| TM-12 | Plan widening through implicit binding (one active plan per caller, or merged plans) (E) | Explicit `plan_handle` on every gated call (ADR-003). No merging. | **tested**: `q09` `implicit_twoJobs` shows misattribution and widening; explicit binding keeps jobs separate | 18 |
| TM-13 | Plan handle leaks through model context, logs or evidence (I) | The handle is useless without the right principal (TM-07). Stored as a SHA-256 hash. Never written raw to evidence or logs. Short expiry (prototype default 900 s, maximum 3600 s). | **tested** (principal binding): `q09` | 18 |
| TM-14 | Budget race: parallel calls each pass the check (T) | Atomic reservation (compare-and-set on the plan version) before dispatch, then commit or release. | **tested**: `q09` 100 concurrent calls against a budget of 10 → exactly 10 effects; `q07` 15 parallel code-issued calls against a 10-call plan → 10 effects | 18 |
| TM-15 | A restart refills budgets or forgets used approvals (T) | Durable `StateStore`. The reservation is journaled and fsynced before dispatch. Recovery runs before accepting calls (D8). Enforce mode over HTTP refuses the in-memory store. | **tested**: `q10-durability` `kill -9` with 416 effects → 416 used after recovery; `q09` restart keeps `usedCalls: 10` | 18, 19 |
| TM-16 | An uncertain outcome (timeout, lost reply) refunds the budget although the upstream may have acted (T) | The reservation stays charged until it is reconciled or an idempotent retry settles it. An operation ID is journaled with each reservation. | **tested**: `q10` 16 in-flight reservations at `kill -9` stay charged | 18 |
| TM-17 | Argument smuggling: `"1000"` against 1000, NaN, negative numbers, integers beyond the safe range, unknown keys, duplicate JSON keys, path traversal (T) | Strict parse and validation before any bounds check. Forward exactly the validated canonical payload. **Res.:** duplicate keys are invisible after `JSON.parse`, so detecting them needs the raw body at the edge. The prototype doesn't do this yet. | partial: the prototype rejects type mismatches, non-safe or negative amounts and unknown keys | 18 |
| TM-18 | Policy changes while a plan is open (T) | The plan records the policy hash it was approved under. A mismatch ends the plan. | **tested**: `q09` `afterPolicyChange` refused | 18 |
| TM-19 | The instructive refusal or plan errors reveal hidden tools (I) | `PLAN_REQUIRED` only appears for tools the caller can already see. A plan naming a hidden tool gets a generic "Plan denied". Role denials stay `Unknown tool: X`. Risk denials carry only a `decisionId`. | **tested** (prototype paths): `gate.ts` `plan.tool_not_visible` | 18 |
| TM-20 | Reserved argument names (`plan_handle`, `hold_id`) collide with an upstream tool's own parameters, or the gate forwards them upstream (T, I) | The gate strips its reserved arguments before forwarding. ADR-004 namespaces them and refuses to start if a tool schema already uses a reserved name. | partial: the prototype strips them; collision check is design | 18 |
| TM-21 | `call_tool` used as a bypass (E) | The inner call runs through the same pipeline: role check, plan, evidence. Nesting is refused. `tools/list` stays the same for every caller, as the 2026-07-28 revision requires. | **tested**: Claude Code variant runs, decisions logged per inner tool (`results/claude-code-d4.jsonl`) | 17 |

### 2.3 Holds and approvals

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-30 | Self-approval through forged MRTR `inputResponses`, for example a client sending `{approved: true}` (S, E) | Approval comes only from the approver channel, with the approver's identity verified. `inputResponses` are treated only as a "check again" signal. | **tested**: `q04` M-A4, zero effects | 18 |
| TM-31 | Approval replayed or used twice (E) | Single use: compare-and-set from `approved` to `used` in the durable store. | **tested**: `q04` M-B "hold already used"; smoke S4 replay refused | 18 |
| TM-32 | Bait and switch: approve one call, then run another (different amount, target or arguments) under the same hold (T) | The hold is bound to the principal, the tool, a hash of the canonical arguments, the plan, the policy hash and an expiry set by the server. Any change needs a new hold. | **tested**: `q04` M-B (different principal or arguments → "hold not found for this caller and arguments") | 18 |
| TM-33 | Tampered or cross-principal `requestState` (MRTR) (T, S) | HMAC codec (`createRequestStateCodec`) with the binding set to method plus principal. The durable `hold_id` is the source of truth; `requestState` only carries a reference to it. | **tested**: `q04` M-A5 and M-A6 → "Invalid or expired requestState" | 18 |
| TM-34 | Approver impersonation or a weak approver channel (S) | The approver authenticates with their own verified token (D6 applies to approvers too). Optional separation of duties: the approver must differ from the principal's subject. The prototype uses a local admin token, for spike use only. | design | 18 |
| TM-35 | Approvers misled by the agent's description of the action (social engineering) (T) | The approval request shows facts the gate computed (tool, canonical arguments, amount, target, plan limits, principal, delegation chain). The agent's goal text is labelled untrusted. | design | 18, 20 |
| TM-36 | Flooding the hold queue (D) | Identical held calls from the same caller dedupe to one hold. Per-principal cap on pending holds. Holds expire. | partial: the prototype dedupes identical holds | 18 |
| TM-37 | State-only MRTR used for holds: the reference client gives up after about 2.5 s (D, availability) | Holds use handle-and-poll (`hold_id`) as the baseline. MRTR with elicitation is optional, only offered to modern-era clients that declare elicitation. | **tested**: `q04` M-A1 (250 ms pacing, 10 rounds), M-A3 (an impatient user hits `maxRounds`), M-A7 (legacy fallback can't elicit) | 18 |

### 2.4 Evidence path and durable state

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-40 | A crash loses the record of a decision that took effect (R) | The record is appended and fsynced **before** dispatch. Post-dispatch records ("completed") may be lost, and evidence then reads as "authorized, outcome unknown". | **tested**: `q10` `kill -9`, 416 authorized for 416 effects | 19 |
| TM-41 | Torn writes or on-disk corruption (T) | CRC per record. A torn **tail** is truncated automatically. **Corruption in the middle of the file stops startup** and needs an operator decision; it is never silently truncated. | **tested**: `q10` torn tail truncated (41 bytes), mid-file corruption detected. **Gap:** the prototype truncates mid-file corruption; ADR-001 requires refusing to start. | 19 |
| TM-42 | The operator rewrites or truncates the chain consistently (T, R) | Hash chain plus periodic checkpoints (chain head, policy hash) sent to a store the operator can't rewrite. The reference file sink does **not** provide this, and the docs say so. | **tested** (chain verifies): `q09`, `q10`. Checkpoints: design. | 19 |
| TM-43 | Personal data in evidence (I) | Arguments recorded as an HMAC-SHA-256 hash with a per-deployment key. Raw arguments only by explicit opt-in. A configured minimal set of facts per tool. | **tested** (keyed hash): `src/evidence.ts` | 19 |
| TM-44 | Guessing low-entropy arguments (amounts, IDs) from their hash (I) | The hash is keyed. The key is kept outside the journal and rotated. **Res.:** a leaked key makes low-entropy values guessable. | design | 19 |
| TM-45 | Buffer full or disk failure (D, R) | D9: enforce mode fails closed with a generic refusal and no dispatch; watch-only mode records a gap marker. Space is reserved for refusal records. | **tested** (enforce mode, disk failure): `q10` injected failure → refused, 0 effects | 19 |
| TM-46 | Two writers on one journal (overlapping rolling deploy) (T) | Single-writer lock taken before recovery. A live owner → refuse. A dead owner → take over. **Res.:** pid reuse can make a stale lock look alive (this fails safe by refusing). Local filesystems only. | **tested**: `q10` lock refused while the writer is alive, taken over after `kill -9` | 19 |
| TM-47 | Different flush semantics per platform give false durability (R) | Use `fs.fsync`, which issues `F_FULLFSYNC` on macOS (measured p50 3.0 ms against 0.04 ms for plain `fsync(2)`). Document the Linux and virtual-disk requirements. Durability tests run on the benchmark storage. | **tested** (macOS): `bench/fsync-raw.c` against `fsync-node.ts` | 19 |
| TM-48 | Deployment secrets stored next to the data they protect (I) | The argument-hash key and `requestState` key come from deployment configuration and are never written to the journal. | design | 19 |

### 2.5 Protocol and client behavior

| ID | Threat | Mitigation | Evidence | Owner |
|---|---|---|---|---|
| TM-50 | 2025-era clients bypass protections that depend on 2026-07-28 features (E) | Every gate mechanism uses ordinary tool arguments and bearer tokens, which work in both eras. MRTR is optional. | **tested**: `smoke-gate.json` (SDK 2.x in legacy mode and SDK 1.27.1 pass S1/S3/S4 on stdio and HTTP), `q02` legacy clients get `authInfo` | 17 |
| TM-51 | A client that can only call tools listed in `tools/list` can't reach gated tools, which pushes deployments to list every tool and so reveal hidden ones (I) | `call_tool` meta-tool (TM-21). `tools/list` stays the same for every caller. | **tested**: Claude Code on the pre-registered surface could not call `refund_payment`; the variant passes | 17 |
| TM-52 | Code-execution sandboxes with network access or upstream credentials bypass the gate (E) | Out of scope (A3); documented. Within the gate, every code-issued call is still decided individually. | **tested**: `q07` 18 of 18 calls seen | docs |
| TM-53 | Injection through tool responses (T) | Phase 21 response hook; detectors can only raise a score. | out of scope here | 21 |

---

## 3. Requirements this model places on the ADRs

| Req | Requirement | Threats | ADR |
|---|---|---|---|
| R-1 | No state keyed by transport session. Per-caller state uses server-minted handles bound to the principal and checked on every call. | TM-07, TM-08 | ADR-001 |
| R-2 | `StateStore` operations needed for budgets and approvals are atomic compare-and-set batches that are durable before the gate acts on them. | TM-14, TM-15, TM-31 | ADR-001, ADR-004 |
| R-3 | Recovery and the single-writer lock run before calls are accepted. A torn tail is repaired; mid-file corruption stops startup. | TM-41, TM-46 | ADR-001 |
| R-4 | Plan binding is explicit per call (`plan_handle`). No implicit active plan, no plan merging. | TM-12 | ADR-003 |
| R-5 | A plan records its principal, tools, limits, policy hash and expiry. It can only narrow the rulebook. | TM-10, TM-18 | ADR-003, ADR-004 |
| R-6 | Holds use durable handles (`hold_id`) as the baseline. Approvals are single-use grants bound to the approver's identity, principal, tool, canonical argument hash, plan, policy hash and expiry. | TM-30–TM-37 | ADR-003, ADR-004 |
| R-7 | Reserved gate arguments are namespaced, stripped before forwarding, and checked against tool schemas at startup. | TM-20 | ADR-004 |
| R-8 | `Principal` carries issuer, subject, client ID, tenant, delegation chain and a stable budget key. Rolling caps can be keyed at user level. | TM-04, TM-06 | ADR-004 |
| R-9 | Wire refusals are generic plus a `decisionId`. The only instructive refusal is `PLAN_REQUIRED`, and only for visible tools. (Amended after the spike: ADR-003 proposes, for board decision, a small fixed set of recovery hints for plan-check failures on the caller's own plan. Rule and score details stay off the wire.) | TM-19 | ADR-003, ADR-004 |
| R-10 | An evidence record is durable before its decision takes effect. Arguments are keyed hashes. The chain plus checkpoints sit behind the `EvidenceSink` interface. | TM-40–TM-45 | ADR-004 |
| R-11 | A listed `call_tool` meta-tool runs through the same pipeline as a direct call. | TM-21, TM-51 | ADR-002, ADR-004 |

## 4. Residual risks carried forward

1. An injection within the caps still causes effects up to the caps (TM-10). Per-principal caps and trusted targets limit it; nothing removes it.
2. Duplicate-key detection needs the raw request body (TM-17).
3. Tamper evidence is only as strong as the checkpoint store (TM-42). The reference file sink gives none.
4. The lock assumes a local filesystem and can fail safe on pid reuse (TM-46).
5. Approver-channel security depends on the deployment's identity setup (TM-34).
6. Durability depends on honest device flushes (A4, TM-47).
