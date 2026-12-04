# ADR-004: Interface contracts, v0

**Status:** Proposed. D6 requires the board's **explicit sign-off** on this ADR. Revised 2026-12-01 after the QA review (F-1, F-3, F-5, F-6, F-10, F-13, F-14, L-10, L-14). Revised 2026-12-04: hashes name their method (board-approved). The open decisions are listed at the end.
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (approved 2026-11-30), which fixes the public `Principal` type; ADR-001 (state); ADR-003 (plan binding)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR carries R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-12, R-16, R-17 and R-19 into types.
**Change policy:** v0 is expected to change **once**, in Phase 20, based on Phases 17–19. It is frozen after Phase 21, once the last hook (responses) is in. Adapter authors can build against v0 now.
**Compile check:** the code block below is identical to `spike/src/contracts-v0.ts`. That file passes `tsc --strict` in the spike package (`npm run typecheck`), and `spike/check-contracts.ts` verifies the two match.
**What the compile check does not show (QA L-10):**
- `npm run typecheck` covers only the contracts file.
- The contracts are type-checked but **not exercised.** The prototype uses other shapes: a synchronous `get`, `Hold.argsHash`, an approver string, and no grant expiry.
- The prototype still writes untagged hashes: bare base64url values with no method or key name, and a literal `genesis` as the first `prev`. Nothing exercises the format in decision 9.
- The rest of the prototype has strict-mode type errors.
- Phase 17 is the first code written against these contracts.

## What the contracts cover

| Contract | Purpose | Implemented by |
|---|---|---|
| `Principal`, `VerifiedToken`, `IdentityResolver`, `RoleMapping` | The verified caller, and the authorization contract from token to role (D6) | Core maps the token; adapters verify it (OIDC/JWKS) |
| `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `RuleHit` | Scoring adapter interface and the decision type | Core ships a rule-only reference engine; adapters ship real engines |
| `PlanRequest`, `Plan`, `PlanResult`, `Hold`, `ApprovalGrant`, `HeldResult`, `ApprovalQueue` | Plans, holds and single-use approvals (ADR-003) | Core |
| `EvidenceRecord`, `EvidenceSink` | Evidence record format and sink interface (Phase 19) | Core ships the durable buffer and a reference file sink; adapters ship real sinks |
| `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport` | Durable state with atomic compare-and-set batches (D8, ADR-001) | Core ships memory and file stores; a shared-store adapter comes later |
| `HASH_ALGS`, `HashAlg`, `Digest`, `KeyedDigest` | Persisted hashes that name their method, and their key if keyed (R-19) | Core |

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
   - The wire types are `PlanResult`, `HeldResult`, the fixed `PLAN_REQUIRED` text, the fixed plan-check recovery hints proposed in ADR-003 §1 (pending board decision), and generic refusals carrying a `decisionId`.
   - Role denials stay `Unknown tool: X`.
   - Nothing else about rules or scores reaches the caller.
5. **Reserved names** (R-7).
   - Tools: `search_tools`, `declare_intent`, `call_tool`. `call_tool` was added after the spike found that Claude Code can only call tools listed in `tools/list`; see ADR-002.
   - Arguments: `plan_handle`, `hold_id`.
   - A tool schema that declares a reserved argument stops startup. The gate strips reserved arguments before forwarding.
   - **Forbidden argument keys** (`FORBIDDEN_ARG_KEYS`: `__proto__`, `constructor`, `prototype`) are rejected outright, on top of the own-property schema check and null-prototype parsing (R-16). The prototype's `k in props` check (`gate.ts:264`) accepted inherited names (QA F-10).
   - **Persisted limits** (`PERSISTED_LIMITS`): tool names 128 bytes, goal 500 characters, 16 KiB per record, 4 MiB per batch (ADR-001 §4.6, QA F-6).
6. **Holds and approvals bind to content** (R-6).
   - `Hold.contentHash` is a **keyed hash (HMAC with the deployment key)** of the canonical `{tool, args}` with reserved arguments removed, written as a `KeyedDigest` (decision 9). v0 originally said plain SHA-256; QA brute-forced an unkeyed hold hash back to invoice and amount in about 52 ms (F-13).
   - `Hold.planId` is the plan the hold belongs to. Release requires the caller's valid `plan_handle` for that plan and charges only that plan (ADR-003 §5, F-5).
   - Hold and grant expiry are capped at the plan's expiry.
   - `ApprovalGrant` is bound to approver, principal, hold, keyed content hash, plan, policy and expiry, and stays used across restarts.
   - `ApprovalQueue` is an operator-side API on the MCPack handle and is never exposed over MCP, like `getAnalytics` in v1.1.
7. **Evidence** (R-10).
   - Records carry keyed argument hashes, and raw arguments only by opt-in.
   - `principalKey` is pseudonymous: a keyed hash, not the raw subject (QA L-14).
   - The chain links each record to the previous one (`prev` and `hash`).
   - Records distinguish `authorized` from `completed` and `uncertain`, and `gap` records carry a lower-bound count (D9).
   - Sinks acknowledge by sequence number and must be idempotent, because a replay after a crash can resend acknowledged records.
   - `checkpoint` is optional on the sink, and the docs must say that tamper evidence exists only if the checkpoint store is one the operator can't rewrite.
8. **`StateStore` is asynchronous**, unlike the spike's synchronous `get`, so a shared-store adapter fits the same contract.
   - `commit` is an atomic compare-and-set batch that resolves once durable. With `durable: false` (post-dispatch records only), the batch is queued in order and becomes durable with the next batch.
   - `open` takes the single-writer OS advisory lock, bumps the fencing epoch (`RecoveryReport.epoch`, replacing the pid-based `lockTakenOverFromStalePid`, QA F-1) and recovers. It repairs only a defined torn tail (quarantined, reported in `tornTailBytes` and `quarantineFile`) and rejects every other kind of damage (ADR-001 §4.5, F-3).
   - A short write or an `fsync` error puts the store in a failed state in which every commit rejects (F-2).
   - `shared: false` marks every v2.0 store.
9. **Hashes name their method** (R-19, board-approved 2026-12-04).
   - **Format.** Every persisted hash is a string that names the method that produced it. A later switch to a stronger hash then needs no record-format change and no migration.
     - Unkeyed (`Digest`): `<alg>:<hex>`, for example `sha384:9f2c…`. The chain's `prev` and `hash`, the checkpoint `head` and every `policyHash` use it.
     - Keyed (`KeyedDigest`, an HMAC with a deployment key): `hmac-<alg>:<keyId>:<hex>`, for example `hmac-sha384:k2:51ab…`. `argHash`, the evidence `principalKey`, both `contentHash` fields and stored plan-handle hashes (ADR-001 §2) use it.
     - `alg` is one of `sha256`, `sha384` or `sha512` (`HASH_ALGS`). Hex is lowercase. `keyId` matches `[A-Za-z0-9_-]{1,32}` and names the key. It is never the key, and it is never derived from the key.
     - An over-long or unknown tool name is stored in `EvidenceRecord.tool` as a keyed hash, with the name's byte length in `toolBytes` (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons.
   - **The method name is part of the hashed bytes.** A record's own `hash` covers every tagged string in the record, and `prev` carries its own tag. So a label can't be swapped without breaking the chain.
   - **Start of the chain.** The first record's `prev` is the all-zero hash for the chain's method: the method name, a colon, then zeros as long as that method's hex output (96 zeros for `sha384`, 64 for `sha256`, 128 for `sha512`).
   - **Fail closed.** The gate and any verifier reject a hash whose method isn't on the deployment's allowlist. They never fall back to another method, and they never treat two hashes with different methods as equal.
   - **Switching method is a configuration change.** A `checkpoint` record announces the switch in its `nextHash` field (method and key), and the sink's `checkpoint` call carries the same field, so the outside store records the switch too. Records after that checkpoint use the new method and key. Old records keep their own tags. They are verified with the method they name, as long as that method stays on the allowlist.
   - **Live holds, grants and plans created before a switch** are matched by recomputing with the method and key they name. If that method or key is no longer allowed, the hold, grant or plan is refused and must be redone. It is never silently re-hashed.
   - **Plan-handle lookup after a switch.** A plan is found by the hash of its handle, so there is no stored tag to read first. The gate looks the handle up under the current method and key. If that misses, it tries each other method and key still on the allowlist, newest first. The allowlist is small (at most 3 methods times the retained keys), so the cost is bounded. A handle that would match only under a method or key that has been removed is refused, and the caller must declare a new plan.
   - **Key rotation works the same way.** `keyId` names the key. Retired keys are kept for verification only.
   - **Default method: SHA-384** (HMAC-SHA-384 for keyed hashes). SHA-384 meets the US government's post-quantum guidance for hashes (CNSA 2.0). The difference from SHA-256 is negligible at these record sizes (16 KiB or less), whether or not the CPU has SHA-256 instructions. Nothing is built yet, so changing the default now is free. SHA-256 stays on the allowlist.
   - `EvidenceRecord.v` stays `0`, because the format changes before anyone has built against it.

## Contracts (v0)

```ts
/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-12, R-16, R-17, R-19 (16-THREAT-MODEL.md).
 */

// ── Hashes (R-19: every persisted hash names its method) ─────────────────────

/** Hash methods a deployment may put on its allowlist. Default sha384; sha256 stays accepted (ADR-004 decision 9). */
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

export type HoldStatus = 'pending' | 'approved' | 'used' | 'denied' | 'expired';

export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly principalKey: string;
  readonly tool: string;
  /** Keyed hash, with the deployment key, of the canonical {tool, args} (reserved arguments stripped). Keyed, so low-entropy arguments can't be recovered from the journal (QA F-13). */
  readonly contentHash: KeyedDigest;
  /** The plan this hold belongs to. Release requires the caller's valid plan_handle for this plan and charges this plan only (ADR-003 §5, QA F-5). */
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: Digest;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Readonly<Record<string, string | number | boolean>>;
}

/** Single-use grant. Bound to approver, principal, hold, keyed content hash, plan, policy and a server-set expiry capped at the plan's expiry. Stays used across restarts. */
export interface ApprovalGrant {
  readonly holdId: string;
  readonly decision: 'approve' | 'deny';
  readonly approver: Principal;
  readonly principalKey: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string;
  readonly policyHash: Digest;
  readonly grantedAt: number;
  readonly expiresAt: number;
}

/** What a held call returns on the wire (handle-and-poll baseline). */
export interface HeldResult {
  readonly status: 'held';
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

/** Reserved names. A tool schema that declares a reserved argument name stops startup. */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const RESERVED_ARGS = ['plan_handle', 'hold_id'] as const;
/** Argument keys rejected outright, on top of the own-property schema check and null-prototype parsing (QA F-10). */
export const FORBIDDEN_ARG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/** Caps on caller-controlled data the gate persists (ADR-001 §4.6, QA F-6). */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'plan' | 'approval' | 'gap' | 'checkpoint';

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
  /** Byte length of the original name. Present only when `tool` holds a keyed hash of an over-long or unknown name instead of the name (ADR-001 §4.6). A reader tells a hashed tool name from a real one only by the presence of `toolBytes`, never by the name's text, because tool names may contain colons. */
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
  /** Only on a 'checkpoint' record that announces a hash switch. Records after it use this method and key (ADR-004 decision 9). */
  readonly nextHash?: { readonly alg: HashAlg; readonly keyId: string };
  /** The previous record's `hash`, method name included. The first record uses the all-zero hash for the chain's method: the method name, a colon, then zeros as long as its hex output (96 for sha384). */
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
  /** Checkpoints are where tamper evidence comes from: the store must be one the operator can't rewrite. */
  checkpoint?(cp: { readonly seq: number; readonly head: Digest; readonly policyHash: Digest; readonly ts: number; readonly nextHash?: { readonly alg: HashAlg; readonly keyId: string } }, signal: AbortSignal): Promise<void>;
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
  /** Fencing epoch taken with the single-writer lock (ADR-001 §4.3). Every batch written afterwards carries it. */
  readonly epoch: number;
  /** Bytes of a defined torn tail that were quarantined and truncated; 0 if none. A gap record is written when this is non-zero. */
  readonly tornTailBytes: number;
  /** Where the quarantined bytes were copied, relative to the journal directory. */
  readonly quarantineFile?: string;
}

/**
 * Plans, holds, approvals, reservations and rolling-cap counters. `commit`
 * is an atomic compare-and-set batch that resolves only once the batch is
 * durable (unless `durable: false`, used for post-dispatch records, which are
 * queued in order and become durable with the next batch). `open` takes the
 * single-writer OS advisory lock, bumps the fencing epoch, and recovers
 * before the gate accepts calls. It repairs only a defined torn tail and
 * rejects every other kind of damage (ADR-001 §4.5). A short write or an
 * fsync error puts the store in a failed state in which every commit rejects.
 * Enforce mode over HTTP refuses a store whose durability is 'memory'.
 */
export interface StateStore {
  readonly durability: 'memory' | 'durable';
  /** False for every v2.0 store; a shared-store adapter (v2.x) is the only way to run several instances. */
  readonly shared: boolean;
  open(): Promise<RecoveryReport>;
  get<T>(key: string): Promise<Versioned<T> | undefined>;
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
- Phase 19 implements `EvidenceRecord`, the buffer and `EvidenceSink`, and changes the file store's handling of mid-file corruption to match `StateStore.open`.
- Phase 20 revises this ADR once (to v1). Phase 21 freezes it.

## Open decisions for the board (to accept ADR-004)

1. **Explicit sign-off on `Principal` and `VerifiedToken`**, as D6 requires: MCPack maps a verified token to a principal and never issues identity.
2. **Wire refusal set** (decision 4): include the fixed plan-check recovery hints proposed in ADR-003, which the board decides there. If the board keeps `PLAN_REQUIRED` as the only instructive refusal, those hints are removed from the wire types.
3. **Reserved and forbidden names:** tools `search_tools`, `declare_intent` and `call_tool`; arguments `plan_handle` and `hold_id`; forbidden keys `__proto__`, `constructor` and `prototype`.
4. **Durable-state contract:** `StateStore.open` with an OS-lock fencing epoch and refusal on non-tail damage (`RecoveryReport.epoch`). This ties ADR-004 to ADR-001's lock decision.
5. **Keyed content hashes and pseudonymous principal keys at rest,** in place of unkeyed hashes and raw subjects.
6. **Default hash method SHA-384, with SHA-256 still accepted** (decision 9).
