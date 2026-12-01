# ADR-004: Interface contracts, v0

**Status:** Proposed (the board accepts)
**Date:** 2026-12-01
**Phase:** 16, SDK 2.x and identity spike
**Depends on:** D6 (approved 2026-11-30), which fixes the public `Principal` type; ADR-001 (state); ADR-003 (plan binding)
**Threat model:** `16-THREAT-MODEL.md`, written first. This ADR carries R-2, R-5, R-6, R-7, R-8, R-9 and R-10 into types.
**Change policy:** v0 is expected to change **once**, in Phase 20, based on Phases 17–19. It is frozen after Phase 21, once the last hook (responses) is in. Adapter authors can build against v0 now.
**Compile check:** the code block below is identical to `spike/src/contracts-v0.ts`. That file passes `tsc --strict` in the spike package (`npm run typecheck`), and `spike/check-contracts.ts` verifies the two match.

## What the contracts cover

| Contract | Purpose | Implemented by |
|---|---|---|
| `Principal`, `VerifiedToken`, `IdentityResolver`, `RoleMapping` | The verified caller, and the authorization contract from token to role (D6) | Core maps the token; adapters verify it (OIDC/JWKS) |
| `RiskEngine`, `Decision`, `CallContext`, `PlanContext`, `RuleHit` | Scoring adapter interface and the decision type | Core ships a rule-only reference engine; adapters ship real engines |
| `PlanRequest`, `Plan`, `PlanResult`, `Hold`, `ApprovalGrant`, `HeldResult`, `ApprovalQueue` | Plans, holds and single-use approvals (ADR-003) | Core |
| `EvidenceRecord`, `EvidenceSink` | Evidence record format and sink interface (Phase 19) | Core ships the durable buffer and a reference file sink; adapters ship real sinks |
| `StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport` | Durable state with atomic compare-and-set batches (D8, ADR-001) | Core ships memory and file stores; a shared-store adapter comes later |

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
6. **Holds and approvals bind to content** (R-6).
   - `Hold.contentHash` is the SHA-256 of the canonical `{tool, args}` with reserved arguments removed.
   - `ApprovalGrant` is bound to approver, principal, hold, content, plan, policy and a server-set expiry.
   - `ApprovalQueue` is an operator-side API on the MCPack handle and is never exposed over MCP, like `getAnalytics` in v1.1.
7. **Evidence** (R-10).
   - Records carry keyed argument hashes, and raw arguments only by opt-in.
   - The chain links each record to the previous one (`prev` and `hash`).
   - Records distinguish `authorized` from `completed` and `uncertain`, and `gap` records carry a lower-bound count (D9).
   - Sinks acknowledge by sequence number and must be idempotent, because a replay after a crash can resend acknowledged records.
   - `checkpoint` is optional on the sink, and the docs must say that tamper evidence exists only if the checkpoint store is one the operator can't rewrite.
8. **`StateStore` is asynchronous**, unlike the spike's synchronous `get`, so a shared-store adapter fits the same contract.
   - `commit` is an atomic compare-and-set batch that resolves once durable.
   - `open` takes the lock, recovers, and fails on corruption in the middle of the file.
   - `shared: false` marks every v2.0 store.

## Contracts (v0)

```ts
/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus two reserved-name constants; no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10 (16-THREAT-MODEL.md).
 */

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
  readonly policyHash: string;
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

/** Everything an engine may look at for one tools/call. Arguments are already strictly validated and canonical. */
export interface CallContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView;
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  readonly policyHash: string;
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
  readonly policyHash: string;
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
  readonly policyHash: string;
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
  /** SHA-256 of the canonical {tool, args} (reserved arguments stripped). */
  readonly contentHash: string;
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Readonly<Record<string, string | number | boolean>>;
}

/** Single-use grant. Bound to approver, principal, hold, content, plan, policy and a server-set expiry. */
export interface ApprovalGrant {
  readonly holdId: string;
  readonly decision: 'approve' | 'deny';
  readonly approver: Principal;
  readonly principalKey: string;
  readonly contentHash: string;
  readonly planId: string;
  readonly policyHash: string;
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

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'plan' | 'approval' | 'gap' | 'checkpoint';

export interface EvidenceRecord {
  readonly v: 0;
  readonly seq: number;
  readonly ts: number;
  readonly phase: EvidencePhase;
  readonly decisionId: string;
  readonly principalKey: string;
  readonly delegation?: readonly string[];
  readonly tool: string;
  /** HMAC-SHA-256 of the canonical arguments with the deployment key. Null when there are no arguments. */
  readonly argHash: string | null;
  /** Raw arguments, only when the deployment opted in. */
  readonly args?: unknown;
  readonly outcome: Outcome;
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly policyHash: string;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Configured minimal facts (for example amount and the limit it was checked against). */
  readonly facts: Readonly<Record<string, string | number | boolean>> | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  readonly prev: string;
  readonly hash: string;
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
  checkpoint?(cp: { readonly seq: number; readonly head: string; readonly policyHash: string; readonly ts: number }, signal: AbortSignal): Promise<void>;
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
  readonly tornTailBytes: number;
  readonly lockTakenOverFromStalePid?: number;
}

/**
 * Plans, holds, approvals, reservations and rolling-cap counters. `commit`
 * is an atomic compare-and-set batch that resolves only once the batch is
 * durable (unless `durable: false`, used for post-dispatch records). `open`
 * takes the single-writer lock and recovers before the gate accepts calls,
 * and must fail on mid-file corruption. Enforce mode over HTTP refuses a
 * store whose durability is 'memory'.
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
