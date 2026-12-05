# ADR-004: Interface contracts, v0

**Status:** Proposed. D6 requires the board's **explicit sign-off** on this ADR. Revised 2026-12-01 after the QA review (F-1, F-3, F-5, F-6, F-10, F-13, F-14, L-10, L-14). Revised 2026-12-04: hashes name their method (board-approved); switches made one-way and pinned to seq after QA review. The open decisions are listed at the end.
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (approved 2026-11-30), which fixes the public `Principal` type; ADR-001 (state); ADR-003 (plan binding)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR carries R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-12, R-16, R-17 and R-19 into types.
**Change policy:** v0 is expected to change **once**, in Phase 20, based on Phases 17–19. It is frozen after Phase 21, once the last hook (responses) is in. Adapter authors can build against v0 now.
**Compile check:** the code block below is identical to `spike/src/contracts-v0.ts`. That file passes `tsc --strict` in the spike package (`npm run typecheck`), and `spike/check-contracts.ts` verifies the two match.
**What the compile check does not show (QA L-10):**
- `npm run typecheck` covers only the contracts file.
- The contracts are type-checked but **not exercised.** The prototype uses other shapes: a synchronous `get`, `Hold.argsHash`, an approver string, no stored request, and execution on the agent's retry instead of on approval.
- The prototype still writes untagged hashes: bare base64url values with no method or key name, and a literal `genesis` as the first `prev`. Nothing exercises the format in decision 9.
- The rest of the prototype has strict-mode type errors.
- Phase 17 is the first code written against these contracts.

## What the contracts cover

| Contract | Purpose | Implemented by |
|---|---|---|
| `Principal`, `VerifiedToken`, `IdentityResolver`, `RoleMapping` | The verified caller, and the authorization contract from token to role (D6) | Core maps the token; adapters verify it (OIDC/JWKS) |
| `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `RuleHit` | Scoring adapter interface and the decision type | Core ships a rule-only reference engine; adapters ship real engines |
| `CallToolArguments` | Arguments of `call_tool`, part of the standard surface (ADR-002 §1) | Core |
| `PlanRequest`, `Plan`, `PlanResult`, `Hold`, `HoldStatus`, `HoldRefusal`, `ApprovalGrant`, `HeldResult`, `HoldStatusResult`, `ApprovalQueue` | Plans, holds, single-use approvals, run on approval and the agent's check-back (ADR-003 §5) | Core |
| `EvidenceRecord`, `EvidenceSink` | Evidence record format and sink interface (Phase 19) | Core ships the durable buffer and a reference file sink; adapters ship real sinks |
| `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport` | Durable state with atomic compare-and-set batches, shared by every copy of a deployment (D8 as revised 2026-12-05, ADR-001 §4.7) | Core ships memory and file stores; an adapter for copies on several machines comes later |
| `HASH_ALGS`, `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` | Persisted hashes and sealed data that name their method, and their key if keyed (R-19) | Core |

## Decisions in the contracts

1. **`Principal` is the public identity type** (D6, R-8).
   - It carries issuer, subject, client ID, tenant, the `act` delegation chain, scopes, a stable `budgetKey` and a user-level `userKey`.
   - It never carries the raw token. Extra claims appear only when the deployment allowlists them.
   - MCPack only maps a `VerifiedToken` to a `Principal`. Verification is the adapter's job, and issuing identity is nobody's job inside MCPack.
2. **`VerifiedToken` mirrors the SDK's `AuthInfo`.** An `OAuthTokenVerifier` written for SDK 2.x plugs in unchanged. The issuer, subject, `act` and tenant claims travel in `extra`, as in the spike's `JwksVerifier` (`q02`).
3. **The engine never has the last word on safety.**
   - Core runs hard rules and plan checks before the engine.
   - A `critical` rule never maps to `allow`.
   - If the engine throws or times out, core fails closed (configurable).
   - `evaluateResponse` can only raise scores.
   - `RuleHit.detail` goes to evidence only (R-9).
4. **The wire stays narrow** (R-9).
   - The wire types are `PlanResult`, `HeldResult`, `HoldStatusResult`, the fixed `PLAN_REQUIRED` text, the fixed plan-check recovery hints proposed in ADR-003 §1 (pending board decision), the fixed hold texts (ADR-003 §5.1, §5.5), and generic refusals carrying a `decisionId`.
   - Role denials stay `Unknown tool: X`, including for the inner name of `call_tool`.
   - Nothing else about rules or scores reaches the caller.
5. **Reserved names** (R-7).
   - Tools: `search_tools`, `declare_intent`, `call_tool`. These three are the standard surface that `tools/list` returns to every caller (board decision 2026-12-05; ADR-002 §1).
   - `call_tool`'s arguments are `CallToolArguments`. Its inner name gets the same role check as a direct call; a hidden, unknown or reserved inner name gets `Unknown tool: <name>`, the same text and result shape as a direct call (R-11).
   - Arguments: `plan_handle`, `hold_id`. A call that carries `hold_id` is a check-back and never runs anything (ADR-003 §5.5).
   - A tool schema that declares a reserved argument stops startup. The gate strips reserved arguments before forwarding.
   - **Forbidden argument keys** (`FORBIDDEN_ARG_KEYS`: `__proto__`, `constructor`, `prototype`) are rejected outright, on top of the own-property schema check and null-prototype parsing (R-16). The prototype's `k in props` check (`gate.ts:264`) accepted inherited names (QA F-10).
   - **Persisted limits** (`PERSISTED_LIMITS`): tool names 128 bytes, goal 500 characters, 16 KiB per record, 4 MiB per batch (ADR-001 §4.6, QA F-6); a held call's request and result 8 KiB each before sealing (ADR-003 §5.3, §5.4).
6. **Holds and approvals bind to content** (R-6), **and an approved call runs once, started by the gate** (board decision 2026-12-05; ADR-003 §5).
   - `Hold.contentHash` is a **keyed hash (HMAC with the deployment key)** of the canonical `{tool, args}` with reserved arguments removed, written as a `KeyedDigest` (decision 9). v0 originally said plain SHA-256; QA brute-forced an unkeyed hold hash back to invoice and amount in about 52 ms (F-13).
   - `Hold.planId` is the plan the hold belongs to. The run on approval re-checks that plan and charges only it; nothing the agent sends picks the plan or starts the run (ADR-003 §5.4, F-5).
   - `Hold.approverRole` is set when the hold is created. A call that would have no approver role is denied, not held.
   - **The stored request.** The canonical request a hold will run is stored as a `SealedBlob` (AES-256-GCM under the deployment request key, `aes256gcm:<keyId>:…`), bound to the hold by its associated data, checked against `contentHash` before use, and deleted when the hold is final. A stored result is sealed the same way and kept for the result retention period (ADR-003 §5.3–§5.5). Where they live in the `StateStore` is internal to core.
   - **`HoldStatus`** follows ADR-003 §5: a hold leaves `pending` exactly once, by CAS, which is what makes the run happen at most once across copies. `HoldRefusal` names why an approved call didn't run.
   - Hold expiry is capped at the plan's expiry.
   - **`ApprovalGrant`** is bound to approver, principal, hold, keyed content hash, plan and policy. It is recorded and used up in the same batch that starts the run or refuses it, so it has no separate expiry and can't be used again, across restarts and copies.
   - **`HeldResult` and `HoldStatusResult`** are what the agent sees: held, or approved and running, with `expires_at`; then the stored result, or a fixed status text. A check-back never runs anything.
   - `ApprovalQueue` is an operator-side API on the MCPack handle and is never exposed over MCP, like `getAnalytics` in v1.1.
7. **Evidence** (R-10).
   - Records carry keyed argument hashes, and raw arguments only by opt-in.
   - `principalKey` is pseudonymous: a keyed hash, not the raw subject (QA L-14).
   - The chain links each record to the previous one (`prev` and `hash`).
   - Records distinguish `authorized` from `completed` and `uncertain`, and `gap` records carry a lower-bound count (D9). An `expired` record notes a hold that nobody decided in time.
   - Sinks acknowledge by sequence number and must be idempotent, because a replay after a crash can resend acknowledged records.
   - `checkpoint` is optional on the sink, and the docs must say that tamper evidence exists only if the checkpoint store is one the operator can't rewrite.
8. **`StateStore` is asynchronous**, unlike the spike's synchronous `get`, so a shared-store adapter fits the same contract.
   - `commit` is an atomic compare-and-set batch that resolves once durable. With `durable: false` (post-dispatch records only), the batch is queued in order and becomes durable with the next batch.
   - **Several copies of a deployment share one store** (board decision 2026-12-05; ADR-001 §4.7). Each `commit` takes the OS write lock for that batch, catches up on other copies' batches, and checks `expect` against that head. `get` may be one catch-up behind; `get(key, {fresh: true})` catches up first. A stale read can only make a later `commit` conflict.
   - `open` takes the shared presence lock, then the write lock to recover: it validates the journal, repairs only a defined torn tail (quarantined, reported in `tornTailBytes` and `quarantineFile`) and rejects every other kind of damage (ADR-001 §4.5, F-3). It writes this copy's `writer` record (`RecoveryReport.epoch` is the writer number, which replaced the pid-based `lockTakenOverFromStalePid`, QA F-1) and releases the write lock.
   - A short write or an `fsync` error puts the copy's store in a failed state in which every commit rejects (F-2).
   - `sharing` says which copies may share a store, replacing `shared: boolean`: `'process'` for the memory store (one copy; enforce mode uses it only in tests), `'host'` for the file store (every copy on one machine with a local filesystem), `'cluster'` for a later shared-store adapter across machines.
9. **Hashes name their method** (R-19, board-approved 2026-12-04).
   - **Format.** Every persisted hash is a string that names the method that produced it. A later switch to a stronger hash then needs no record-format change and no migration.
     - Unkeyed (`Digest`): `<alg>:<hex>`, for example `sha384:9f2c…`. The chain's `prev` and `hash`, the checkpoint `head` and every `policyHash` use it.
     - Keyed (`KeyedDigest`, an HMAC with a deployment key): `hmac-<alg>:<keyId>:<hex>`, for example `hmac-sha384:k2:51ab…`. The evidence `principalKey` uses the principal key. `argHash`, both `contentHash` fields, plan-handle hashes and hashed tool names use the content key (ADR-001 §5).
     - `alg` is one of `sha256`, `sha384` or `sha512` (`HASH_ALGS`). Hex is lowercase. `keyId` names the key and must match `[A-Za-z0-9_-]{1,32}`, checked at runtime. It is never the key, and it is never derived from the key.
     - A plan is stored under the state key `plan:${KeyedDigest}`, the keyed hash of its handle (ADR-001 §2).
     - An over-long or unknown tool name is stored in `EvidenceRecord.tool` as a keyed hash under the content key, with the name's byte length in `toolBytes` (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons.
   - **The method name is part of the hashed bytes.** A record's own `hash` covers every tagged string in the record, and `prev` carries its own tag. So a label can't be swapped without breaking the chain.
   - **One active setting at a time.** The deployment has exactly one *active* method, with one content key and one principal key, used for every new hash. Older methods and keys are *verify-only*. They are accepted only to verify records up to and including the checkpoint that switched away from them, and in the `prev` of the record right after that checkpoint. A verify-only tag on any later record is rejected.
   - **The method for each seq is computed, not read from the tag.** It comes from the `nextHash` of the deployment's first record, or of the restatement that opens a compaction snapshot, plus each later `nextHash` checkpoint. A verifier rejects any record whose tags don't match the method computed for its seq. The only exception is `prev`, which carries the previous record's tag.
   - **How a switch is recorded.** A `checkpoint` record announces the switch in its `nextHash` field (method, content key ID and principal key ID), and the sink's `checkpoint` call carries the same field, so the outside store records the switch too. The announcing checkpoint is hashed under the **old** method. The next record's `prev` is that hash, still carrying the old tag, and that record's own `hash` uses the new method.
   - **Switches happen only at startup, and count only once the sink has acknowledged them.**
     - The gate starts with the new configuration and runs the startup switch batch in this order:
       1. Write the closing records, if any (see below), hashed under the old method.
       2. Write the announcing checkpoint, also under the old method.
       3. Send the checkpoint to the sink and wait for the acknowledgement.
       4. Serve calls.
     - Nothing is written between the checkpoint and the acknowledgement. The acknowledgement puts the switch in the store the operator can't rewrite.
     - If the acknowledgement never comes, the gate doesn't start. It fails closed, as it does when the local head is behind the sink's last checkpoint (ADR-001 §4.5).
     - An announcement the sink hasn't acknowledged is re-sent at every start. Until it is acknowledged, the configuration can't name any other target, because that would be a downgrade or a different switch. The operator has to fix the sink.
     - A verifier given the sink's checkpoints trusts their `nextHash` history over the local journal's.
     - **With several copies** (ADR-001 §4.7 item 10), the switching copy must be alone: it takes the presence lock exclusively, or refuses to start while other copies run. So nothing is written between the checkpoint and the acknowledgement. A running copy that finds a `nextHash` different from its own setting stops writing and exits; a copy started later with the old setting refuses to start.
   - **A sink without `checkpoint` can still switch.** The switch takes effect locally at startup, and the gate logs a startup warning that the switch isn't anchored outside. Without checkpoints there is no tamper evidence anyway (decision 7). The one-way rule still applies.
   - **Switches are one-way.** `nextHash` may name only the same or a stronger method (`sha256` → `sha384` → `sha512`), with any key change allowed. A retired key ID is never reused or made active again. The gate refuses to start with a configuration that would move to a weaker method.
   - **Key rotation follows the same rules.** A key change is a switch, and retired keys are verify-only.
   - **Items made under the old method or content key are closed at the switch, so no old tag appears after it.**
     - Only when the method or the content key changes: in step 1 of the startup switch batch, the gate closes every live hold and plan made under the old method or content key. A pending hold becomes `closed` and its stored request is deleted. A hold found `executing` becomes `uncertain`, not `closed`, because its call may have run (ADR-003 §5.4). A change to the principal key alone closes nothing. The closing records refer to the closed items **by ID only** and carry no old hashes.
     - The closing record for a plan is filed under the plan's ID, not under its `plan:` key. The old `plan:${KeyedDigest}` entry is left in place but can't be reached, because lookups use only the active method and key. The next compaction drops it.
     - Closed items must be redone. A plan closed this way gets the normal "declare a new plan" refusal. Plan handles are looked up only under the active method and key. Nothing is re-hashed.
     - The next compaction drops the closed items and never rewrites them (ADR-001 §4.6). Grants tied to those holds are dropped too: a closed hold can't run, so there is nothing to replay.
   - **Fail closed.** The gate and any verifier reject a hash whose method or key is neither active nor verify-only for its seq. They never fall back to another method or key, and they never treat two hashes with different methods as equal.
   - **Start of the chain.** An all-zero `prev` is allowed only on the deployment's very first record: the method name, a colon, then zeros as long as that method's hex output (96 zeros for `sha384`, 64 for `sha256`, 128 for `sha512`). That first record is a `checkpoint` whose `nextHash` states the starting setting. After compaction (ADR-001 §4.6), the snapshot's first record links to the head of the journal it replaces, not to zero.
   - **Compaction restates the active setting.** The first record of every compaction snapshot is a `checkpoint` record whose `nextHash` restates the active setting (method, content key ID and principal key ID). It is a restatement, not a switch, and the one-way rule allows it because nothing changes. The method for every record after it is computed from that restatement.
   - **Every setting goes to the sink, and startup compares them.**
     - The first checkpoint, every switch announcement and every compaction restatement are all sent to the sink as checkpoints. With a checkpoint-capable sink, the sink therefore always holds at least one setting.
     - At startup, the gate first re-sends any checkpoint carrying `nextHash` that the sink hasn't acknowledged (a first checkpoint, an announcement or a restatement) and waits for the acknowledgement. Only then does it compare the latest `nextHash` in the local journal with the latest `nextHash` the sink has acknowledged. If the re-send fails or the two differ, the gate refuses to start.
     - This applies only when the sink keeps checkpoints. Without one, decision 7's limit applies.
   - **Default method: SHA-384** (HMAC-SHA-384 for keyed hashes). SHA-384 meets the US government's post-quantum guidance for hashes (CNSA 2.0). The difference from SHA-256 is negligible at these record sizes (16 KiB or less), whether or not the CPU has SHA-256 instructions. Nothing is built yet, so changing the default now is free. A deployment may still choose SHA-256 and switch up later.
   - `EvidenceRecord.v` stays `0`, because the format changes before anyone has built against it.

## Contracts (v0)

```ts
/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-12, R-16, R-17, R-19 (16-THREAT-MODEL.md).
 */

// ── Hashes and sealed data (R-19: every persisted hash names its method) ─────

/** Hash methods, weakest first. A switch may only stay on the same method or move to a stronger one (ADR-004 decision 9). Default sha384; sha256 can still be chosen. */
export const HASH_ALGS = ['sha256', 'sha384', 'sha512'] as const;
export type HashAlg = typeof HASH_ALGS[number];

/**
 * Unkeyed hash that names its method: `<alg>:<lowercase hex>`, for example `sha384:9f2c…`.
 * Used for chain links, checkpoint heads and policy hashes. The type checks only the method prefix.
 */
export type Digest = `${HashAlg}:${string}`;

/**
 * Keyed hash (HMAC with a deployment key) that names its method and key: `hmac-<alg>:<keyId>:<lowercase hex>`,
 * for example `hmac-sha384:k2:51ab…`. `keyId` matches [A-Za-z0-9_-]{1,32} and names the key; it is never the key
 * or derived from it. The type checks only the method prefix.
 */
export type KeyedDigest = `hmac-${HashAlg}:${string}:${string}`;

/**
 * Data sealed at rest that names its method and key: `aes256gcm:<keyId>:<base64url of nonce, ciphertext and tag>`.
 * Used for a held call's stored request and its stored result (ADR-003 §5.3), under the deployment request key,
 * with the hold ID and content hash as associated data. `keyId` follows the KeyedDigest rule. The type checks only the method prefix.
 */
export type SealedBlob = `aes256gcm:${string}:${string}`;

// ── Identity (D6: MCPack verifies callers, never issues identity) ────────────

/** One hop of an RFC 8693 `act` delegation chain, nearest actor first. */
export interface DelegationHop {
  readonly subject: string;
  readonly issuer?: string;
}

/** The verified caller. Built from a verified token (HTTP) or configured (stdio, tests). */
export interface Principal {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  /** Token subject: the user, or the service for client-credentials tokens. */
  readonly subject: string;
  /** OAuth client the token was issued to (the agent or client application). */
  readonly clientId?: string;
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and plan budgets key on this. */
  readonly budgetKey: string;
  /** Issuer + subject. Per-principal rolling caps can key on this so a new clientId does not reset them. */
  readonly userKey: string;
  /** Seconds since epoch. */
  readonly tokenExpiresAt?: number;
  /** Extra claims the deployment allowlisted for role mapping. Never the raw token. */
  readonly claims?: Readonly<Record<string, string | number | boolean>>;
}

/** What a token verifier hands to MCPack. Same shape as the SDK's AuthInfo; `extra` carries iss/sub/act/tenant. */
export interface VerifiedToken {
  readonly token: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt?: number;
  readonly resource?: URL;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** Transport-boundary hook. Return null to refuse the caller. The static resolver refuses HTTP unless explicitly enabled. */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

// ── Decisions ────────────────────────────────────────────────────────────────

export type Outcome = 'allow' | 'deny' | 'hold';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type GateMode = 'enforce' | 'watch';

/** A rule that fired. `detail` is written to evidence only, never to the wire. */
export interface RuleHit {
  readonly id: string;
  readonly severity?: Severity;
  readonly detail?: string;
}

/** Integer limits. `amount` is in integer minor units. */
export interface Limits {
  readonly calls?: number;
  readonly amount?: number;
}

export interface Decision {
  readonly outcome: Outcome;
  readonly decisionId: string;
  readonly policyHash: Digest;
  readonly engine: { readonly name: string; readonly version: string };
  readonly scores: Readonly<Record<string, number>>;
  readonly rulesFired: readonly RuleHit[];
  /** Present when outcome is 'hold'. */
  readonly hold?: { readonly reason: string; readonly approverRole?: string };
}

/** Read-only view of the plan a call runs under. */
export interface PlanView {
  readonly id: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  readonly expiresAt: number;
}

/** Everything an engine may look at for one tools/call. Arguments are already strictly validated and canonical: own schema keys only, null-prototype objects, no forbidden or duplicate keys. */
export interface CallContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView;
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

export interface PlanContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly request: PlanRequest;
  /** Automatic-approval caps from the rulebook for the requested tools. */
  readonly caps: Required<Limits>;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * Scoring adapter. Core runs hard rules and plan checks first, calls the
 * engine, then maps the result to an outcome. Core enforces the invariants:
 * a 'critical' rule never maps to allow; engine error or timeout fails
 * closed (configurable); the engine can't widen what hard rules or the plan deny.
 * Must be deterministic for identical inputs (Phase 18 property test).
 */
export interface RiskEngine {
  readonly name: string;
  readonly version: string;
  evaluateCall(ctx: CallContext, signal: AbortSignal): Decision | Promise<Decision>;
  evaluatePlan?(ctx: PlanContext, signal: AbortSignal): Decision | Promise<Decision>;
  /** Phase 21 (v0 placeholder, expected to change): response detectors may only raise a score. */
  evaluateResponse?(ctx: CallContext & { readonly result: unknown }, signal: AbortSignal): { readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] } | Promise<{ readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }>;
}

// ── Plans, holds and approvals (ADR-003) ─────────────────────────────────────

/** Arguments of the `declare_intent` tool. Unknown keys are rejected. */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly max_calls?: number;
  readonly max_amount?: number;
  readonly expires_in_seconds?: number;
}

export type PlanStatus = 'pending' | 'approved' | 'closed';

export interface Plan {
  readonly id: string;
  readonly principalKey: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  readonly status: PlanStatus;
  readonly policyHash: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Untrusted. Shown to approvers labelled as the agent's own words. Never used in a decision. */
  readonly goal: string;
  readonly holdId?: string;
}

/** What `declare_intent` returns on the wire. */
export type PlanResult =
  | { readonly status: 'approved'; readonly plan_handle: string; readonly tools: readonly string[]; readonly max_calls: number; readonly max_amount: number; readonly expires_at: string }
  | { readonly status: 'held'; readonly plan_handle: string; readonly hold_id: string; readonly message: string }
  | { readonly status: 'denied'; readonly decision: string };

/**
 * A hold leaves 'pending' exactly once, by CAS (ADR-003 §5). 'approved' is used by plan holds only. A call hold
 * runs on approval: pending -> executing -> completed | failed | uncertain, or pending -> refused | denied |
 * expired | closed. 'uncertain' changes only through a late result from the same execution or an operator action.
 */
export type HoldStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'uncertain' | 'refused' | 'denied' | 'expired' | 'closed';

/** Why an approved call did not run (ADR-003 §5.4). */
export type HoldRefusal = 'plan_expired' | 'policy_changed' | 'tool_not_available' | 'over_limits' | 'request_unreadable';

export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly principalKey: string;
  readonly tool: string;
  /** Keyed hash, with the deployment key, of the canonical {tool, args} (reserved arguments stripped). Keyed, so low-entropy arguments can't be recovered from the journal (QA F-13). */
  readonly contentHash: KeyedDigest;
  /** The plan this hold belongs to. The run on approval re-checks this plan and charges it only; nothing the agent sends picks the plan (ADR-003 §5.4, QA F-5). */
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: Digest;
  /** Role whose members may approve (ADR-003 §5.2): Decision.hold.approverRole, else the rulebook default. With neither, the call is denied instead of held. */
  readonly approverRole: string;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Readonly<Record<string, string | number | boolean>>;
  /** Set when a call hold starts running on approval. Past `deadline` with no outcome recorded, the hold becomes 'uncertain'. */
  readonly execution?: { readonly id: string; readonly startedAt: number; readonly deadline: number };
  /** Present when status is 'refused'. */
  readonly refusal?: HoldRefusal;
  /** When the hold reached a final status. A stored result is kept for the result retention period after this. */
  readonly finishedAt?: number;
}

/** Single-use grant, recorded and used up in the one batch that starts the held call or refuses it (ADR-003 §5.4); for a plan hold, it approves the plan. Bound to approver, principal, hold, keyed content hash, plan and policy. Can't be used again, across restarts and copies. */
export interface ApprovalGrant {
  readonly holdId: string;
  readonly decision: 'approve' | 'deny';
  readonly approver: Principal;
  readonly principalKey: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string;
  readonly policyHash: Digest;
  readonly grantedAt: number;
}

/** What a held call returns on the wire, and what a check-back returns while the hold is pending or running (ADR-003 §5.1, §5.5). `message` is a fixed text: held, or approved and running. */
export interface HeldResult {
  readonly status: 'held';
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
  /** ISO 8601: when the hold expires if nobody decides it. */
  readonly expires_at: string;
}

/**
 * What a check-back returns when there is no stored result to return (ADR-003 §5.5). A completed or failed hold
 * returns the stored upstream result itself until the result retention period ends; after that, this with
 * 'completed' or 'failed'. `message` is a fixed text per status. A check-back never runs anything.
 */
export interface HoldStatusResult {
  readonly status: 'completed' | 'failed' | 'uncertain' | 'refused' | 'denied' | 'expired' | 'closed';
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
}

/** Operator-side approval API (on the MCPack handle, never on the MCP wire). */
export interface ApprovalQueue {
  pending(filter?: { readonly principalKey?: string; readonly tool?: string }): Promise<readonly Hold[]>;
  /** Resolves false if the hold is not pending, expired, or the content or policy changed. */
  decide(grant: ApprovalGrant): Promise<{ readonly ok: boolean; readonly reason?: string }>;
}

/**
 * Arguments of the `call_tool` tool (standard surface, ADR-002 §1). Unknown keys are rejected.
 * The inner call runs through the same pipeline as a direct tools/call of `name`. A `name` the
 * caller's role can't see, an unknown name, or a reserved tool name gets `Unknown tool: <name>`,
 * the same text and result shape as a direct call. Reserved arguments go inside `arguments`.
 */
export interface CallToolArguments {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. A tool schema that declares a reserved argument name stops startup. */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const RESERVED_ARGS = ['plan_handle', 'hold_id'] as const;
/** Argument keys rejected outright, on top of the own-property schema check and null-prototype parsing (QA F-10). */
export const FORBIDDEN_ARG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/** Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated. */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'gap' | 'checkpoint';

export interface EvidenceRecord {
  readonly v: 0;
  readonly seq: number;
  readonly ts: number;
  readonly phase: EvidencePhase;
  readonly decisionId: string;
  /** Pseudonymous: a keyed hash of the principal's budget key, not the raw subject (QA L-14). */
  readonly principalKey: KeyedDigest;
  readonly delegation?: readonly string[];
  readonly tool: string;
  /** Byte length of the original name. Present only when `tool` holds a keyed hash (content key) of an over-long or unknown name instead of the name (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons. Phase 19 turns this into a discriminated union. */
  readonly toolBytes?: number;
  /** Keyed hash of the canonical arguments with the deployment key. Null when there are no arguments. */
  readonly argHash: KeyedDigest | null;
  /** Raw arguments, only when the deployment opted in. */
  readonly args?: unknown;
  readonly outcome: Outcome;
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly policyHash: Digest;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Configured minimal facts (for example amount and the limit it was checked against). */
  readonly facts: Readonly<Record<string, string | number | boolean>> | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  /** Only on a 'checkpoint' record: the deployment's first record (the starting setting), a switch announcement, or the first record of a compaction snapshot (a restatement of the active setting). All three are sent to the sink; at startup the latest local `nextHash` must equal the latest one the sink acknowledged, when the sink keeps checkpoints (ADR-004 decision 9). Switches happen only at startup: the gate serves no call until the sink acknowledges this checkpoint, or, if the sink has no `checkpoint`, logs that the switch isn't anchored outside. `alg` may only stay the same or get stronger. Each key ID must match [A-Za-z0-9_-]{1,32}, checked at runtime. Phase 19 turns this into a discriminated union. */
  readonly nextHash?: { readonly alg: HashAlg; readonly contentKeyId: string; readonly principalKeyId: string };
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Covers every field above, method names included, so a method name can't be swapped without breaking the chain. */
  readonly hash: Digest;
}

/**
 * Where records end up. Core's durable local buffer writes and fsyncs each
 * record before its decision takes effect; sinks drain the buffer
 * asynchronously and acknowledge. A sink must tolerate replays of records it
 * already acknowledged (idempotent by seq).
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Checkpoints are where tamper evidence comes from: the store must be one the operator can't rewrite. `nextHash` is as on `EvidenceRecord`; at startup the gate serves no call until this call resolves for a switch announcement. Each key ID must match [A-Za-z0-9_-]{1,32}, checked at runtime. */
  checkpoint?(cp: { readonly seq: number; readonly head: Digest; readonly policyHash: Digest; readonly ts: number; readonly nextHash?: { readonly alg: HashAlg; readonly contentKeyId: string; readonly principalKeyId: string } }, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

// ── State (D8, ADR-001) ──────────────────────────────────────────────────────

export interface Versioned<T> {
  readonly version: number;
  readonly value: T;
}

export interface CommitBatch {
  /** key -> expected version (0 means the key must not exist). */
  readonly expect?: Readonly<Record<string, number>>;
  /** key -> new value, or null to delete. */
  readonly put: Readonly<Record<string, unknown | null>>;
}

export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly conflict: string };

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Bytes of a defined torn tail that were quarantined and truncated; 0 if none. A gap record is written when this is non-zero. */
  readonly tornTailBytes: number;
  /** Where the quarantined bytes were copied, relative to the journal directory. */
  readonly quarantineFile?: string;
}

/**
 * Plans, holds, approvals, reservations and rolling-cap counters, shared by
 * every copy of a deployment (ADR-001 §4.7). `commit` is an atomic
 * compare-and-set batch: it takes the OS write lock for the batch, catches up
 * on other copies' batches, checks `expect` against that head, and resolves
 * only once the batch is durable (unless `durable: false`, used for
 * post-dispatch records, which are queued in order and become durable with
 * the copy's next batch). `open` takes the shared presence lock, then the
 * write lock to recover before the gate accepts calls. It repairs only a
 * defined torn tail and rejects every other kind of damage (ADR-001 §4.5). A
 * short write or an fsync error puts the copy's store in a failed state in
 * which every commit rejects. Enforce mode refuses a store whose sharing is
 * 'process', except in tests.
 */
export interface StateStore {
  readonly durability: 'memory' | 'durable';
  /** Which copies of a deployment may share this store. 'process': one copy only (memory store). 'host': every copy on one machine with a local filesystem (file store). 'cluster': copies on several machines (a later shared-store adapter). */
  readonly sharing: 'process' | 'host' | 'cluster';
  open(): Promise<RecoveryReport>;
  /** May be one catch-up behind other copies; `fresh` catches up first. A stale read can only make a later commit conflict. */
  get<T>(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<T> | undefined>;
  commit(batch: CommitBatch, opts?: { readonly durable?: boolean }): Promise<CommitResult>;
  scan(prefix: string, opts?: { readonly limit?: number }): AsyncIterable<readonly [string, Versioned<unknown>]>;
  close(): Promise<void>;
}
```

## What is deliberately not in v0

- **Configuration shape** (rulebook format, caps, trusted targets, sealing). This belongs to Phase 19's sealed-rulebook work.
- **Rolling-cap counter layout.** It is internal to core and lives behind `StateStore` keys.
- **Proxy-mode upstream configuration** (`upstreams: [...]`). It is config, not an adapter interface (Phase 18).
- **Response detector interfaces** beyond the `evaluateResponse` placeholder (Phase 21).

## Consequences

- Phase 17 implements `Principal`, `IdentityResolver` and `RoleMapping`, and the OIDC adapter targets `VerifiedToken`.
- Phase 18 implements the decision pipeline against `RiskEngine` and the plan and hold types.
- Phase 19 implements `EvidenceRecord`, the buffer and `EvidenceSink`, and changes the file store's handling of mid-file corruption to match `StateStore.open`. It builds the file store for several copies (ADR-001 §4.7).
- Phase 19 turns `toolBytes` (present only with a hashed `tool`) and `nextHash` (only on `checkpoint` records) into discriminated unions.
- Phase 20 revises this ADR once (to v1). Phase 21 freezes it.

## Open decisions for the board (to accept ADR-004)

1. **Explicit sign-off on `Principal` and `VerifiedToken`**, as D6 requires: MCPack maps a verified token to a principal and never issues identity.
2. **Wire refusal set** (decision 4): include the fixed plan-check recovery hints proposed in ADR-003, which the board decides there. If the board keeps `PLAN_REQUIRED` as the only instructive refusal, those hints are removed from the wire types.
3. **Reserved and forbidden names:** arguments `plan_handle` and `hold_id`; forbidden keys `__proto__`, `constructor` and `prototype`. The reserved tools `search_tools`, `declare_intent` and `call_tool` were decided on 2026-12-05 as the standard surface.
4. **Durable-state contract:** `StateStore` shared by every copy of a deployment (`sharing`, `get(…, {fresh})`), `open` with the presence and write locks and refusal on non-tail damage (decision 8). This ties ADR-004 to ADR-001's lock decision and its several-copies design (ADR-001 §8 decisions 1 and 5).
5. **Keyed content hashes and pseudonymous principal keys at rest,** in place of unkeyed hashes and raw subjects.
6. **Default hash method SHA-384; SHA-256 may be chosen as the starting method** (decision 9).
