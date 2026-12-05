/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27, R-28 (16-THREAT-MODEL.md).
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
 * Used for a held call's stored request and its stored result (ADR-003 §5.3), under the deployment request key.
 * The nonce is a fresh random 96 bits from a CSPRNG, never a counter; at most 2^32 seals per key. The associated data
 * is a purpose label ('request' | 'result'), the hold ID and the content hash. `keyId` follows the KeyedDigest rule.
 * The type checks only the method prefix.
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

/**
 * Transport-boundary hook, for callers and approvers alike. Return null to refuse. `endpoint` names the listener:
 * the agent-facing MCP endpoint or the approver API (ADR-004 decision 10); the token's audience must be that
 * endpoint's, so a caller's MCP token is refused at the approver API. The static resolver refuses HTTP unless
 * explicitly enabled, and refuses the approver API unless the developer approver is explicitly enabled.
 */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

/**
 * Optional caller-status hook (ADR-003 §5.4 check 3). A held call runs on approval without a fresh caller token, so a
 * deployment can configure this to ask its identity system whether the caller is still active. The gate calls it before
 * running a held call, with the principal as verified when the hold was created (never the approver), outside the write
 * lock. `false` refuses the run for good ('caller_inactive'). A throw, or no answer before `signal` aborts at the configured
 * timeout (default 5 s), refuses that decision ('caller_check_unavailable') with no grant, and the hold stays pending for a
 * retry (fail closed). One answer is reused for up to 30 s across conflict retries of the same decision. Recorded as
 * evidence either way. Not called on the direct call path, where the token is verified.
 */
export type CallerStatusCheck = (principal: Principal, signal: AbortSignal) => Promise<boolean>;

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

/** A fact value too long to keep the facts under PERSISTED_LIMITS.factsBytes: stored as a keyed hash (content key) of the value plus its UTF-8 byte length, the same way as an over-long tool name (ADR-001 §4.6). */
export interface TruncatedFact {
  readonly truncated: true;
  readonly hash: KeyedDigest;
  readonly bytes: number;
}

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized. Values that would exceed it become TruncatedFact, longest first; a HoldStatement then binds the keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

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
 * A hold leaves 'pending' only once, by CAS (ADR-003 §5), so a call hold runs at most once automatically. 'approved' is
 * used by plan holds only. A call hold runs on approval: pending -> executing -> completed | failed | uncertain, or
 * pending -> refused | denied | expired | closed. An 'uncertain' hold is a dead letter (ADR-003 §5.10): it changes only
 * through a late result of its latest execution, or an explicit operator action: settle as done (-> completed), settle
 * as not done (-> not_done), or re-dispatch (-> executing, under a new execution). Nothing re-runs it automatically.
 */
export type HoldStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';

/** Why a run's outcome is unknown. Coarse on purpose, never upstream text: the handler timed out, the reply was lost, the executing copy died, or a hash-method switch found it running. */
export type ExecutionErrorClass = 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch';

/** One run of a call hold: the first run on approval (attempt 1) or an operator's re-dispatch (ADR-003 §5.4, §5.10). Each has its own budget reservation. */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  /** Past this with no outcome recorded, the execution becomes 'uncertain'. */
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  /** Present when the outcome is or was 'uncertain'. */
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
}

/** Why an approved call did not run (ADR-003 §5.4). */
export type HoldRefusal = 'request_unreadable' | 'caller_inactive' | 'plan_expired' | 'policy_changed' | 'tool_not_available' | 'over_limits';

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
  /** The caller's tenant, as verified when the hold was created. An approver must be in the same tenant; v2.0 serves one company per deployment, and cross-tenant approver roles are out of scope (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Facts;
  /** Every run of a call hold, oldest first; the hold's status follows the last one (ADR-003 §5.10). */
  readonly executions?: readonly ExecutionRecord[];
  /** While the hold is a dead letter: when its sealed request is deleted if no operator settles it (dead-letter retention, default 7 days). */
  readonly deadLetterUntil?: number;
  /** Present when status is 'refused'. */
  readonly refusal?: HoldRefusal;
  /** When the hold reached a final status. A stored result is kept for the result retention period after this; the hold then stays as a minimal tombstone until the later of that and its plan's expiry plus a margin (ADR-003 §5.5). */
  readonly finishedAt?: number;
}

/**
 * What the gate records about an approver's decision (ADR-003 §5.2), or an operator's dead-letter action (ADR-003 §5.10;
 * the approver fields then name the operator and the dead-letter role). Carried into the 'approval' or 'dead_letter'
 * evidence record and the 'authorized' record of the run it starts.
 */
export interface ApprovalEvidence {
  readonly decision: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on, and for a re-dispatch the new execution it started. */
  readonly executionId?: string;
  readonly newExecutionId?: string;
  /** 'settle_done' only: an opaque reference from the operator, for example an upstream transaction ID; [A-Za-z0-9._:/-], at most PERSISTED_LIMITS.resultRefBytes. Never verified. */
  readonly resultRef?: string;
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it (ADR-004 decision 10). */
  readonly approverKind: 'verified' | 'static';
  /** True only when the rulebook allowed self-approval for this approver role and approver and caller overlapped. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
  /** Opaque, copied unchanged from the decision; never parsed or verified by MCPack; base64url only, at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes (ADR-004 decision 12). */
  readonly attestation?: string;
}

/** Single-use grant, recorded and used up in the one batch that starts the held call or refuses it (ADR-003 §5.4); for a plan hold, it approves the plan. Bound to approver, principal, hold, keyed content hash, plan and policy. Can't be used again, across restarts and copies. The gate builds it; callers of ApprovalQueue never do. */
export interface ApprovalGrant extends ApprovalEvidence {
  readonly holdId: string;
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
 * 'completed' or 'failed', from the hold's tombstone. `message` is a fixed text per status. A check-back never runs anything.
 */
export interface HoldStatusResult {
  readonly status: 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';
  readonly hold_id: string;
  readonly decision: string;
  readonly message: string;
}

// ── Approver API (wire v0, ADR-004 decision 10; the approval screen is built outside MCPack) ──

/**
 * What an approver reviews and may sign. `statementDigest` is the Digest, in the active method, of its RFC 8785
 * canonical JSON. It covers everything shown that can't change while the hold is pending. Only gate-computed values;
 * the agent's own words and the plan's changing usage are shown in HoldView but not covered.
 */
export interface HoldStatement {
  readonly v: 0;
  /** The approver API's resource identifier (its token audience), which names the deployment. */
  readonly resource: string;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly tool: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string;
  readonly policyHash: Digest;
  readonly approverRole: string;
  /** The caller's tenant; null when the caller has none. */
  readonly tenant: string | null;
  /** Computed by the gate (amount, target, limits). Never the agent's description. A truncated fact is bound by its keyed hash. */
  readonly facts: Facts;
  /**
   * Present exactly when the request is shown, so the statement digest covers the request the approver saw. The Digest,
   * in the active method, of the RFC 8785 canonical JSON of `{ salt: HoldView.requestSalt, request: HoldView.request }`.
   * The salt is random per hold and kept only inside the sealed request, so once that is deleted, nothing in the journal
   * lets low-entropy arguments be guessed from this digest or from the persisted statementDigest (QA F-13).
   */
  readonly requestDigest?: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** One hold as an approver sees it. Lists show only holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3). */
export interface HoldView {
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created. Present while the hold is pending. Raw identity; the raw-data retention setting applies. */
  readonly requester?: { readonly kind: 'verified' | 'static'; readonly issuer: string; readonly subject: string; readonly clientId?: string; readonly delegation: readonly DelegationHop[] };
  /** Exactly what will run: canonical arguments, reserved arguments removed. Present only while the hold is pending, and absent when the deployment shows facts only. For a dead letter, only DeadLetterView shows it, to the dead-letter role. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  /** Base64url of at least 128 random bits from a CSPRNG, made when the hold is created. Present with `request`, so approvers and verifiers can recompute `statement.requestDigest`. Persisted only inside the sealed request, and deleted with it. */
  readonly requestSalt?: string;
  readonly plan: PlanView;
  /** The agent's own words (the plan goal). Untrusted: shown labelled as the agent's, never as a fact, never used in a decision. */
  readonly agentStatement?: string;
  /** True when this approver would be refused as a self-approval (ADR-003 §5.2). */
  readonly selfApproval: boolean;
  readonly decided?: { readonly decision: 'approve' | 'deny'; readonly approverRole: string; readonly at: number };
  readonly refusal?: HoldRefusal;
}

export interface ApprovalDecisionRequest {
  readonly decision: 'approve' | 'deny';
  /** Must equal the hold's current statementDigest: the approver decides on what they reviewed. */
  readonly statementDigest: Digest;
  /** Opaque, for example the approver's own signature over the HoldStatement. Base64url only ([A-Za-z0-9_-], no padding) and at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes; anything else is refused, never cut. Copied unchanged into evidence; never parsed or verified by MCPack (decision 12). */
  readonly attestation?: string;
}

/** Why a decision was not recorded. A hold outside the approver's tenant or roles reads as 'not_found'. 'request_key_unavailable': this copy lacks the key the request was sealed under. 'caller_check_unavailable': the caller-status hook failed or timed out (ADR-003 §5.4). In both, no grant is recorded and the hold stays pending. 'record_too_large': a record the decision would write exceeds recordBytes; the hold-time check makes this a defensive refusal only (ADR-004 decision 12). */
export type ApprovalRefusal = 'not_found' | 'self_approval' | 'already_decided' | 'stale_statement' | 'expired' | 'attestation_invalid' | 'attestation_too_large' | 'record_too_large' | 'request_key_unavailable' | 'caller_check_unavailable';

/** `ok: true` means the decision was recorded. After an approval, `status` is 'executing', or 'refused' with `refusal` if a check at run time failed (ADR-003 §5.4), or 'approved' for a plan hold. */
export type ApprovalDecisionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: ApprovalRefusal };

// ── Dead letters (uncertain runs, ADR-003 §5.10; wire v0, ADR-004 decision 10) ──

/**
 * One dead letter as an operator with the dead-letter role sees it: everything an external queue needs to re-run it.
 * Served only to that role, in the operator's tenant. Never in events.
 */
export interface DeadLetterView {
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** The caller's principal and role as verified when the hold was created. Never a token. */
  readonly caller: Principal;
  readonly role: string | undefined;
  readonly plan: PlanView;
  /** The canonical request the hold runs and its digest salt. Absent once the dead-letter retention has ended. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  readonly requestSalt?: string;
  readonly executions: readonly ExecutionRecord[];
  readonly deadLetterUntil: number;
  /** The same on every run of the hold (`mcpack-idk1-` + base64url SHA-256 of a fixed label and the hold ID); computed, never stored. Runs carry it in the handler context or the forwarded request's `_meta`, never in arguments (ADR-003 §5.4). */
  readonly idempotencyKey: string;
}

/**
 * An operator's action on a dead letter (ADR-003 §5.10). Unknown keys are rejected: an action never carries a
 * request or arguments; a re-dispatch runs only the stored, sealed request. `executionId` names the execution acted
 * on; a re-dispatch must name the latest one, which must be 'uncertain'.
 */
export interface DeadLetterAction {
  readonly action: 'settle_done' | 'settle_not_done' | 'redispatch';
  readonly executionId: string;
  /** Must equal the hold's current statementDigest. */
  readonly statementDigest: Digest;
  /** 'settle_done' only. See ApprovalEvidence.resultRef. */
  readonly resultRef?: string;
  /** As in ApprovalDecisionRequest. */
  readonly attestation?: string;
}

/** Why a dead-letter action was not recorded. 'stale_execution': it names an execution that is not the one it may act on. 'request_deleted': a re-dispatch after the dead-letter retention ended. */
export type DeadLetterRefusal = ApprovalRefusal | 'stale_execution' | 'request_deleted';

/** `ok: true` means the action was recorded. A re-dispatch reports the new execution, or `refusal` if a check failed; the hold then stays 'uncertain'. */
export type DeadLetterActionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly newExecutionId?: string; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: DeadLetterRefusal };

/**
 * In-process approval and dead-letter contract on the MCPack handle, never exposed over MCP. The approver API
 * (decision 10) and any embedding application are thin adapters over it. `approver` and `operator` are verified
 * Principals from the IdentityResolver with endpoint 'approver'; the gate checks rule AR (ADR-003 §5.2), with the
 * dead-letter role for dead-letter calls, and builds the grant or action record itself.
 */
export interface ApprovalQueue {
  list(approver: Principal, filter?: { readonly status?: HoldStatus; readonly cursor?: string; readonly limit?: number }): Promise<{ readonly holds: readonly HoldView[]; readonly next?: string }>;
  get(approver: Principal, holdId: string): Promise<HoldView | undefined>;
  decide(approver: Principal, holdId: string, request: ApprovalDecisionRequest): Promise<ApprovalDecisionResponse>;
  deadLetters(operator: Principal, filter?: { readonly cursor?: string; readonly limit?: number }): Promise<{ readonly items: readonly DeadLetterView[]; readonly next?: string }>;
  deadLetter(operator: Principal, holdId: string): Promise<DeadLetterView | undefined>;
  act(operator: Principal, holdId: string, action: DeadLetterAction): Promise<DeadLetterActionResponse>;
}

// ── Hold events (notification only, ADR-004 decision 11) ────────────────────

export type HoldEventType = 'hold.created' | 'hold.decided' | 'hold.completed' | 'hold.uncertain' | 'hold.expired';

/**
 * A notification. It carries no authority: nothing in MCPack accepts an event or changes state because of one.
 * Minimal on purpose: no arguments, facts, identities or results; a subscriber that needs them asks the approver API.
 * Delivered at least once, in `seq` order; `eventId` is stable across redeliveries.
 */
export interface HoldEvent {
  readonly v: 0;
  readonly eventId: string;
  readonly type: HoldEventType;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly status: HoldStatus;
  readonly approverRole: string;
  /** Journal sequence number of the state change the event reports. */
  readonly seq: number;
  readonly at: number;
  /** Earlier events dropped because the outbox overflowed; the subscriber should list holds to resynchronise. */
  readonly missed?: number;
}

/** Receives hold events from the deployment's single delivery duty. Must deduplicate by eventId. Core ships an in-process callback and a signed webhook. */
export interface HoldEventSubscriber {
  readonly name: string;
  deliver(events: readonly HoldEvent[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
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
/**
 * Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing
 * (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is an engine error (fail closed);
 * a deeper delegation chain or a longer subject refuses the token; a longer role name is a configuration error.
 * A call whose worst-case 'authorized' record wouldn't fit recordBytes is denied at hold time (ADR-004 decision 12).
 */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024, attestationBytes: 4 * 1024, resultRefBytes: 256, factsBytes: 1024, rulesFired: 16, ruleIdBytes: 64, scores: 16, delegationHops: 8, subjectBytes: 256, roleBytes: 64 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter' | 'gap' | 'checkpoint';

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
  readonly facts: Facts | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  /** On 'approval' and 'dead_letter' records, and on the 'authorized' record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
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
  /** If set, the store refuses the batch (conflict 'notAfter') when its clock is past this time as the batch is appended under the write lock. Same clock and units as the records' `expiresAt`. Re-checks expiry at commit time (ADR-003 §5.4). */
  readonly notAfter?: number;
}

export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly conflict: string };

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Operator-set configuration generation, which only goes up, recorded in this copy's `writer` record. Lower than the journal's highest: `open` refuses. Higher: older copies drain their in-flight runs on approval and exit (ADR-001 §4.7 item 10). */
  readonly configGeneration: number;
  /** Fingerprint of this copy's configuration (generation, policy hash, hash method and key IDs, request-key IDs, requestState and webhook key IDs, approver rules), recorded in its `writer` record. The same generation with a different fingerprint: `open` refuses and evicts no one. */
  readonly configFingerprint: Digest;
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
