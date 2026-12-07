/**
 * MCPack v2 interface contracts, v0 (ADR-004). Types plus a few constants (hash methods, reserved names and limits); no other runtime code.
 * Expected to change once in Phase 20, frozen after Phase 21.
 * Threat model requirements: R-2, R-5, R-6, R-7, R-8, R-9, R-10, R-11, R-12, R-16, R-17, R-19, R-20, R-22, R-24, R-25, R-26, R-27, R-28, R-30, R-31, R-33, R-34, R-35 (16-THREAT-MODEL.md).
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
 * The nonce is a fresh random 96 bits from a CSPRNG, never a counter; at most 2^32 seals per key, on one counter per key, reserved before sealing. The associated data
 * is a purpose label ('request' | 'result'), the hold ID and the content hash. `keyId` follows the KeyedDigest rule.
 * The type checks only the method prefix.
 */
export type SealedBlob = `aes256gcm:${string}:${string}`;

/** A hash setting: the method, and the content and principal key IDs, used for every new hash (ADR-004 decision 9). Each key ID matches [A-Za-z0-9_-]{1,32}, checked at runtime. */
export interface HashSetting {
  readonly alg: HashAlg;
  readonly contentKeyId: string;
  readonly principalKeyId: string;
}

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
  /** Canonical tenant: the issuer's configured tenant namespace, alone or as `<namespace>/<tenant claim>`; never a raw label compared across issuers (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and plan budgets key on this. */
  readonly budgetKey: string;
  /**
   * The person key (board decision on red team RT-03): issuer + the stable person claim the deployment configures for that
   * issuer (for example Entra `oid`), or a PersonResolver's answer. Never a pairwise or per-app `sub` alone. Rule AR's
   * self-approval check and per-person rolling caps and admission limits key on it, so a new clientId resets nothing.
   */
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
 * the agent-facing MCP endpoint or the approver API (ADR-004 decision 10); the token must carry exactly one audience,
 * and it must be that endpoint's, so a caller's MCP token, or one valid for both, is refused at the approver API. The static resolver refuses HTTP unless
 * explicitly enabled, and refuses the approver API unless the developer approver is explicitly enabled.
 */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/**
 * Optional hook (board decision on red team RT-03): the stable person identifier for a verified token when no single claim
 * gives it, for example from a directory lookup. Undefined refuses the token in enforce mode. Carries a version string in
 * the configuration fingerprint (ADR-001 §4.7 item 10).
 */
export type PersonResolver = (token: VerifiedToken, issuer: string) => string | undefined | Promise<string | undefined>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

/**
 * Optional caller-status hook (ADR-003 §5.4 check 3). A held call runs on approval without a fresh caller token, so a
 * deployment can configure this to ask its identity system whether the caller is still active and still entitled to this tool
 * (board decision on red team RT-14: it receives the tool and the stored role). The gate calls it before
 * running a held call, with the principal as verified when the hold was created (never the approver), outside the write
 * lock. `false` refuses the run for good ('caller_inactive'). A throw, or no answer before `signal` aborts at the configured
 * timeout (default 5 s), refuses that decision ('caller_check_unavailable') with no grant, and the hold stays pending for a
 * retry (fail closed). One answer is reused for up to 30 s across conflict retries of the same decision. Recorded as
 * evidence either way. Not called on the direct call path, where the token is verified.
 */
export type CallerStatusCheck = (principal: Principal, call: { readonly tool: string; readonly role: string | undefined }, signal: AbortSignal) => Promise<boolean>;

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
  readonly targets: Readonly<Record<string, readonly string[]>>;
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
  /** For a tool whose rulebook entry names a target argument: the canonical target as a keyed hash, and the amount already charged to it, for this person and tool, in the threshold window (ADR-003 §3a). */
  readonly target?: { readonly hash: KeyedDigest; readonly chargedInWindow: number };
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
 * Scoring adapter. Core runs the role check, static hard rules, plan checks
 * and argument-dependent hard rules first (ADR-003 §1), calls the engine only
 * for a call that passed them, then maps the result to an outcome. Core enforces the invariants:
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

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized, with control, BiDi and invisible format characters escaped. Only values longer than their TruncatedFact form are replaced, longest first, never a mandatory fact such as the target; if they still don't fit, the call is denied, not held. A HoldStatement binds a truncated fact by its keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

/** Arguments of the `declare_intent` tool. Unknown keys are rejected. */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly max_calls?: number;
  readonly max_amount?: number;
  readonly expires_in_seconds?: number;
  /** Per tool, the target values the plan may act on (ADR-003 §3a; board decision on red team RT-05). Required for tools the rulebook marks sensitive. At most PERSISTED_LIMITS.planTargets per tool, each at most targetBytes. Canonicalised by the rulebook's rule for the tool's target argument before they are stored or compared. */
  readonly targets?: Readonly<Record<string, readonly string[]>>;
}

export type PlanStatus = 'pending' | 'approved' | 'closed';

export interface Plan {
  readonly id: string;
  readonly principalKey: string;
  readonly tools: readonly string[];
  readonly limits: Required<Limits>;
  readonly used: Required<Limits>;
  /** Per tool, the canonical targets the plan may act on; a tool absent here isn't narrowed by target. Kept in clear, like the goal, for approvers (ADR-003 §3a). */
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly status: PlanStatus;
  readonly policyHash: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Untrusted. Shown to approvers labelled as the agent's own words. Never used in a decision. */
  readonly goal: string;
  readonly holdId?: string;
}

/** What `declare_intent` returns on the wire. The automatic-approval caps are secret (ADR-003 §3; board decision on red team RT-08): an approved plan echoes only the limits and targets the agent requested, never a cap value. */
export type PlanResult =
  | { readonly status: 'approved'; readonly plan_handle: string; readonly tools: readonly string[]; readonly max_calls?: number; readonly max_amount?: number; readonly targets?: Readonly<Record<string, readonly string[]>>; readonly expires_at: string }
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

/** Why a run's outcome is unknown. Coarse on purpose, never upstream text: the handler timed out, the reply was lost, the executing copy died, a hash-method switch found it running, or a tool whose errors the rulebook doesn't declare effect-free returned an error (ADR-003 §5.4). */
export type ExecutionErrorClass = 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch' | 'tool_error';

/** One run of a call hold: the first run on approval (attempt 1) or an operator's re-dispatch (ADR-003 §5.4, §5.10). Each has its own budget reservation. */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  /** When its reservation was charged: the rolling-cap windows it counts in, and the only ones a release or re-charge of it touches (red team RT-13). */
  readonly chargedAt: number;
  /** Past this with no outcome recorded, the execution becomes 'uncertain'. */
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  /** Present when the outcome is or was 'uncertain'. */
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
}

/** Why an approved call did not run (ADR-003 §5.4). 'rules_changed': the current rules or the engine now say no, or now hold the call for other rules or another approver role (check 7; board decision on red team RT-14, QA NEW-M6); the agent and the approver are told. A caller-status hook that says no gives 'caller_inactive'. */
export type HoldRefusal = 'request_unreadable' | 'caller_inactive' | 'plan_expired' | 'policy_changed' | 'tool_not_available' | 'over_limits' | 'rules_changed';

export interface Hold {
  readonly id: string;
  readonly kind: 'call' | 'plan';
  readonly principalKey: string;
  readonly tool: string;
  /** Keyed hash, with the deployment key, of the canonical {tool, args} (reserved arguments stripped). Keyed, so low-entropy arguments can't be recovered from the journal (QA F-13). A dead letter carried across a hash or key switch keeps the tag it was made under, as do its policyHash and truncated facts (ADR-004 decision 9). */
  readonly contentHash: KeyedDigest;
  /** The plan this hold belongs to. The run on approval re-checks this plan and charges it only; nothing the agent sends picks the plan (ADR-003 §5.4, QA F-5). */
  readonly planId: string;
  readonly status: HoldStatus;
  readonly policyHash: Digest;
  /** Role whose members may approve (ADR-003 §5.2): Decision.hold.approverRole, else the rulebook default. With neither, the call is denied instead of held. */
  readonly approverRole: string;
  /** Digest of the hold's HoldStatement, persisted at creation so the hold can be settled after its sealed request is deleted (ADR-003 §5.10; QA LOW-7). */
  readonly statementDigest: Digest;
  /**
   * Keyed hashes (principal key) of the caller's identifiers, persisted so the self-approval and self-action checks still
   * work after the sealed request is deleted (ADR-003 §5.2 rule 4, §5.10; QA LOW-7): the person key, own issuer and sub,
   * client ID, and each delegation hop as issuer and subject, plus the subject alone for a hop without an issuer.
   */
  readonly callerKeys: { readonly person: KeyedDigest; readonly subject: KeyedDigest; readonly client?: KeyedDigest; readonly hops: readonly { readonly hop: KeyedDigest; readonly subjectOnly?: KeyedDigest }[] };
  /** The rule IDs that fired for the decision that held the call (hard rules and engine alike). A run-time re-check `hold` passes only with exactly these rules and approverRole (ADR-003 §5.4 check 7; QA NEW-M6). */
  readonly holdRules: readonly string[];
  /** The caller's canonical tenant (namespace-qualified), as verified when the hold was created. An approver must be in the same tenant; v2.0 serves one company per deployment, and cross-tenant approver roles are out of scope (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly createdAt: number;
  /** Set by the server and never later than the plan's expiry. */
  readonly expiresAt: number;
  /** Facts the gate computed for the approver (amount, target, limits). Never the agent's description. */
  readonly facts: Facts;
  /** Every run of a call hold, oldest first, at most PERSISTED_LIMITS.attempts; the hold's status follows the last one (ADR-003 §5.10). */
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
  /** 'settle_not_done' only: the operator's reference to upstream proof that the attempt had no effect; same format as resultRef. */
  readonly proofRef?: string;
  /** 'settle_not_done' with a proofRef: whether the tool's ProofVerifier confirmed it (QA NEW-M5). Only a confirmed proofRef counts as proof. */
  readonly proofVerified?: boolean;
  /** True for 'settle_not_done' without a confirmed proofRef: an override by the rulebook's override role, with `reason` (ADR-003 §5.10; board decision on red team RT-13). */
  readonly override?: boolean;
  /** The operator's written reason for an override, at most PERSISTED_LIMITS.overrideReasonChars, invisible characters escaped. */
  readonly reason?: string;
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it (ADR-004 decision 10). */
  readonly approverKind: 'verified' | 'static';
  /** True only when the rulebook allowed self-approval for this approver role and approver and caller overlapped. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
  /** Digest, in the active method, of the RFC 8785 canonical JSON of the SignedAction the gate built from this decision or action. An attestation that signs it binds exactly this decision (ADR-004 decision 12). */
  readonly actionDigest: Digest;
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

/** Who asked, as verified when the hold was created. Raw identity; the raw-data retention setting applies. */
export interface Requester {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  readonly subject: string;
  readonly clientId?: string;
  readonly delegation: readonly DelegationHop[];
}

/**
 * What an approver reviews and may sign. `statementDigest` is the Digest, in the active method, of its RFC 8785
 * canonical JSON. It covers everything shown that can't change while the hold is pending, including who asked and
 * the plan's scope. Only gate-computed values; the agent's own words and the plan's changing usage are shown in
 * HoldView but not covered.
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
  /** The caller's canonical tenant (ADR-003 §5.2 rule 2); null when the caller has none, and then no approver matches the hold. */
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
  /**
   * Binds who asked (red team RT-09). The Digest, in the active method, of the RFC 8785 canonical JSON of
   * `{ salt: HoldView.requesterSalt, requester: HoldView.requester }`. Salted for the same reason as `requestDigest`:
   * raw identities are guessable, and the salt is kept only inside the sealed request and deleted with it.
   */
  readonly requesterDigest: Digest;
  /** The scope of the hold's plan, which can't change while the hold is pending (red team RT-09). For a plan hold, this is what approving grants. */
  readonly planScope: { readonly tools: readonly string[]; readonly limits: Required<Limits>; readonly targets: Readonly<Record<string, readonly string[]>>; readonly expiresAt: number };
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** One hold as an approver sees it. Lists show only holds in the approver's tenant that the approver's roles may decide (ADR-003 §5.2 rules 2–3). */
export interface HoldView {
  readonly statement: HoldStatement;
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created. Present while the hold is pending. Raw identity; the raw-data retention setting applies. */
  readonly requester?: Requester;
  /** Base64url of at least 128 random bits from a CSPRNG, made when the hold is created. Present with `requester`, so approvers and verifiers can recompute `statement.requesterDigest`. Persisted only inside the sealed request, and deleted with it. */
  readonly requesterSalt?: string;
  /** Exactly what will run: canonical arguments, reserved arguments removed. Present only while the hold is pending, and absent when the deployment shows facts only, which it can't for a tool with a target (ADR-004 decision 10). For a dead letter, only DeadLetterView shows it, to the dead-letter role. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  /** Present with `request`: the same request as JSON text with every control, BiDi and invisible format character written as a visible escape. What an approval screen renders; `request` is for recomputing `requestDigest`. */
  readonly requestDisplay?: string;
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

/**
 * What an approval service signs when it wants proof of the decision itself, not only of the statement (red team
 * RT-09; ADR-004 decision 12). The gate builds the same object from each decision or dead-letter action and records
 * its digest as ApprovalEvidence.actionDigest, so a signature over it verifies for exactly one decision. MCPack never
 * verifies the signature.
 */
export interface SignedAction {
  readonly v: 0;
  /** HoldStatement.resource: the approver API's resource identifier, which names the deployment. */
  readonly resource: string;
  readonly holdId: string;
  readonly statementDigest: Digest;
  readonly action: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on. */
  readonly executionId?: string;
  /** 'settle_done' only: as in DeadLetterAction. */
  readonly resultRef?: string;
  /** The hold's expiresAt for 'approve' and 'deny'; its deadLetterUntil for a dead-letter action. */
  readonly notAfter: number;
}

/** Why a decision was not recorded. A hold outside the approver's tenant or roles reads as 'not_found'. 'request_key_unavailable': this copy lacks the key the request was sealed under. 'caller_check_unavailable': the caller-status hook failed or timed out; 'engine_unavailable': the engine's re-evaluation at run time failed or timed out (ADR-003 §5.4). In these, no grant is recorded and the hold stays pending. 'record_too_large': a record the decision would write exceeds recordBytes; the hold-time check makes this a defensive refusal only (ADR-004 decision 12). */
export type ApprovalRefusal = 'not_found' | 'self_approval' | 'already_decided' | 'stale_statement' | 'expired' | 'attestation_invalid' | 'attestation_too_large' | 'record_too_large' | 'request_key_unavailable' | 'caller_check_unavailable' | 'engine_unavailable';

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
  /** Absent once the dead-letter retention has ended, when it can no longer be rebuilt; `statementDigest` is still there. */
  readonly statement?: HoldStatement;
  /** Persisted on the hold (Hold.statementDigest), so an action can carry it after the retention ends (QA LOW-7). */
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked and their role, as verified when the hold was created: the Requester fields only, never the whole Principal or a token. Absent once the dead-letter retention has ended (QA LOW-7). */
  readonly caller?: Requester;
  readonly role?: string;
  readonly plan: PlanView;
  /** The canonical request the hold runs and its digest salt. Absent once the dead-letter retention has ended. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  readonly requestSalt?: string;
  /** With `caller`, recomputes `statement.requesterDigest`. Absent once the dead-letter retention has ended. */
  readonly requesterSalt?: string;
  readonly executions: readonly ExecutionRecord[];
  readonly deadLetterUntil: number;
  /** The same on every run of the hold: `mcpack-idk2-` + base64url of 128 random bits made when the hold was created, kept inside the sealed request (ADR-003 §5.4). Never shown to the agent, in events or in evidence; only here. Absent once the dead-letter retention has ended, with the request. Runs carry it in the handler context or the forwarded request's `_meta`, never in arguments. */
  readonly idempotencyKey?: string;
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
  /** 'settle_not_done' only: upstream proof the attempt had no effect. It counts only if the tool's ProofVerifier confirms it; otherwise the action is an override, and the operator needs the override role and a `reason` (QA NEW-M5). */
  readonly proofRef?: string;
  /** Required for an override; at most PERSISTED_LIMITS.overrideReasonChars. */
  readonly reason?: string;
  /** As in ApprovalDecisionRequest. */
  readonly attestation?: string;
}

/** Why a dead-letter action was not recorded. 'stale_execution': it names an execution that is not the one it may act on. 'request_deleted': a re-dispatch after the dead-letter retention ended. 'attempt_limit': a re-dispatch when the hold already has PERSISTED_LIMITS.attempts executions. 'override_required': a settle as not done without proofRef, by an operator without the override role or without a valid reason. */
export type DeadLetterRefusal = ApprovalRefusal | 'stale_execution' | 'request_deleted' | 'attempt_limit' | 'override_required';

/** `ok: true` means the action was recorded. A re-dispatch reports the new execution, or `refusal` if a check failed; the hold then stays 'uncertain'. */
export type DeadLetterActionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly newExecutionId?: string; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: DeadLetterRefusal };

/**
 * Optional, per tool (ADR-003 §5.10; QA NEW-M5): confirms that an operator's proofRef shows a run had no effect upstream,
 * for example by looking up the run's idempotency key at the upstream. Only `true` counts as proof; `false`, a throw, or no
 * answer before `signal` aborts (default 5 s) leaves settling as not done an override. Called outside the write lock.
 */
export type ProofVerifier = (input: { readonly tool: string; readonly proofRef: string; readonly idempotencyKey: string; readonly executionId: string }, signal: AbortSignal) => Promise<boolean>;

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
}

/**
 * Receives hold events from the deployment's single delivery duty. Scoped and isolated (red team RT-25): it gets only
 * events for holds in its scope, through its own cursor and bounded backlog, so a slow subscriber delays only itself.
 * Must deduplicate by eventId. Core ships an in-process callback and a signed webhook.
 */
export interface HoldEventSubscriber {
  readonly name: string;
  /** The tenant, and the approver or dead-letter roles, whose holds it hears about: the filter the approver API applies to lists (ADR-004 decision 10). */
  readonly scope: { readonly tenant: string; readonly roles: readonly string[] };
  /** `missed`: events in its scope dropped from its own backlog since its last delivery; it should then list holds to resynchronise. A delivery may carry no events, only a `missed` count. */
  deliver(delivery: { readonly events: readonly HoldEvent[]; readonly missed: number }, signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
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

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. `RESERVED_ARGS` are reserved on every tool, gated or not; a tool schema that declares one stops startup (ADR-003 §2). */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const RESERVED_ARGS = ['plan_handle', 'hold_id'] as const;
/** Keys rejected outright, at any depth, by MCPack's scan of the raw message before the SDK parses it (ADR-003 §5a), on top of the own-property schema check and null-prototype parsing (QA F-10). */
export const FORBIDDEN_ARG_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
/**
 * Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing
 * (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is an engine error (fail closed);
 * a deeper delegation chain or a longer subject refuses the token; a longer role name is a configuration error.
 * A call whose worst-case 'authorized' record wouldn't fit recordBytes is denied at hold time (ADR-004 decision 12).
 */
export const PERSISTED_LIMITS = { toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024, attestationBytes: 4 * 1024, resultRefBytes: 256, factsBytes: 1024, attempts: 8, planTargets: 10, targetBytes: 128, overrideReasonChars: 500, rulesFired: 16, ruleIdBytes: 64, scores: 16, delegationHops: 8, subjectBytes: 256, roleBytes: 64 } as const;

// ── Evidence (Phase 19) ──────────────────────────────────────────────────────

export type EvidencePhase = 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter' | 'gap' | 'alarm_gap' | 'checkpoint';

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
  /** Raw arguments, only under the 'raw' evidence profile (ADR-004 decision 7). */
  readonly args?: unknown;
  readonly outcome: Outcome;
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly policyHash: Digest;
  readonly engine?: { readonly name: string; readonly version: string };
  /** The facts the deployment's evidence profile discloses (ADR-004 decision 7): null under 'minimal'; the rulebook's declared facts under 'facts' and 'raw', for example the amount and the limit it was checked against. */
  readonly facts: Facts | null;
  /** For 'gap' records: a lower bound on unrecorded decisions (D9). */
  readonly gapCount?: number;
  /** For 'alarm_gap' records: the stretch of journal history the tamper alarm can no longer verify, because compaction's kept file was deleted on schedule while the checkpoint store was unreachable (ADR-001 §4.6, board decision 9). */
  readonly unverifiable?: { readonly fromSeq: number; readonly throughSeq: number };
  /** On 'approval' and 'dead_letter' records, and on the 'authorized' record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
  /** Only on a 'checkpoint' record: the deployment's first record (the starting setting), a switch announcement, or the first record of a compaction snapshot (a restatement of the active setting). Each is appended to the checkpoint store as a Checkpoint whose `setting` is this value; at startup the gate first verifies the journal against the store's latest checkpoint, then re-sends what the store hasn't acknowledged (ADR-001 §4.5; ADR-004 decision 9). Switches happen only at startup: the gate serves no call until the store acknowledges this checkpoint, or, if the sink has no `checkpoints`, logs that the switch isn't anchored outside. `alg` may only stay the same or get stronger. Phase 19 turns this into a discriminated union. */
  readonly nextHash?: HashSetting;
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Evidence-only chain (ADR-001 §4.4): this record's position among evidence records alone, contiguous and never restarted, not even by compaction. */
  readonly evidenceSeq: number;
  /** The `hash` of the previous evidence record, method name included; after a switch it still carries the old tag, as `prev` does. The sink receives only evidence records, so this is the chain it can verify by itself. All-zero only on the deployment's very first record, as for `prev`. */
  readonly evidencePrev: Digest;
  /** Covers every field above, both links and method names included, so a method name can't be swapped without breaking either chain. */
  readonly hash: Digest;
}

/**
 * One checkpoint in the checkpoint store (ADR-001 §4.5, ADR-004 decision 7). The store keeps one chain of checkpoints
 * per deployment: each names the one before it, so the gate can extend the chain only from the latest, which it reads
 * and verifies its journal against at startup before it appends anything.
 */
export interface Checkpoint {
  readonly v: 0;
  /** Deployment ID from configuration. The store keeps one chain per deployment and answers reads only for it. */
  readonly deployment: string;
  /** Journal chain: the sequence number of the last record covered, and that record's `hash`. */
  readonly seq: number;
  readonly head: Digest;
  /** Evidence-only chain: the `evidenceSeq` of the last evidence record covered, and that record's `hash`. */
  readonly evidenceSeq: number;
  readonly evidenceHead: Digest;
  readonly policyHash: Digest;
  /** The setting for every record after `seq`: the new one on a switch announcement, otherwise the active one. Never weaker than the previous checkpoint's (decision 9). */
  readonly setting: HashSetting;
  readonly ts: number;
  /** Digest of the RFC 8785 canonical JSON of the checkpoint this one extends, in the method that checkpoint's `setting` names; null only on the deployment's first checkpoint. */
  readonly prev: Digest | null;
}

/**
 * Where tamper evidence comes from: a store the operator can't rewrite (decision 7). Both calls are authenticated with
 * the sink adapter's own credentials and scoped to one deployment. A store that can only append blindly doesn't qualify.
 */
export interface CheckpointStore {
  /** Where the store keeps checkpoints, as its adapter is configured. Only 'remote' counts as the off-machine tamper alarm (ADR-001 §4.8), which is never a basis for enforce mode; the reference file sink is 'local'. */
  readonly location: 'local' | 'remote';
  /**
   * Compare-and-append. The store accepts `cp` only if `cp.prev` is the digest of its latest checkpoint for the
   * deployment (null when it has none), `cp.seq` is greater than that checkpoint's and `cp.evidenceSeq` no smaller;
   * a `cp` equal to its latest is acknowledged again. Otherwise it answers 'conflict' and keeps its history unchanged.
   * Resolving `ok: true` is the acknowledgement.
   */
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  /** The latest checkpoint the store acknowledged for this deployment, or null. The gate reads it at startup before it appends anything (ADR-001 §4.5). */
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}

/**
 * Where records end up. Core's durable local buffer writes and fsyncs each
 * record before its decision takes effect; sinks drain the buffer
 * asynchronously and acknowledge. A sink must tolerate replays of records it
 * already acknowledged (idempotent by seq). It can verify the evidence-only
 * chain (`evidenceSeq`, `evidencePrev`) of what it holds by itself.
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Present only when the sink keeps checkpoints (decision 7). Without it there is no tamper evidence, and a switch isn't anchored outside. */
  readonly checkpoints?: CheckpointStore;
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
  /** If set, the store refuses the batch (conflict 'notAfter') when the gate's time is at or past this as the batch is appended under the write lock. The gate's time never goes backwards: the larger of the system clock and the highest record timestamp read, plus monotonic time since (ADR-001 §4.4). Same units as the records' `expiresAt`. Every batch that reserves budget, starts a run or activates a plan carries it (ADR-003 §4, §5.4). */
  readonly notAfter?: number;
}

export type CommitResult = { readonly ok: true } | { readonly ok: false; readonly conflict: string };

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Operator-set configuration generation, which only goes up, recorded in this copy's `writer` record. Lower than the journal's highest: `open` refuses. Higher: older copies drain their in-flight runs on approval and exit (ADR-001 §4.7 item 10). */
  readonly configGeneration: number;
  /** Fingerprint of this copy's configuration (generation, policy hash, hash method and key IDs with a key check value per key, request-key IDs, requestState and webhook key IDs, approver rules, and digests of the role mapping, identity configuration and upstream routes; ADR-001 §4.7 item 10), recorded in its `writer` record. The same generation with a different fingerprint: `open` refuses and evicts no one. */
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
