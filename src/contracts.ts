/**
 * MCPack v2 contracts: the types adapter authors implement and read, in one file. It is the source of truth for the
 * types of ADR-004 v1, the adapter contracts published in docs/contracts.md: every declaration here appears there word for
 * word, JSDoc included, and test/contracts.test.ts fails if the two drift, or if a declaration here is declared
 * anywhere else in `src/`. The identity types, the standard surface, the persisted limits and the reserved rule lists
 * sit beside the adapter interfaces (`RiskEngine`, `EvidenceSink`, `CheckpointStore`, `Checkpoint`) and the hash
 * and evidence types they use; `src/engine/risk-engine.ts`, `src/evidence/sink.ts` and `src/state/store.ts`
 * re-export those.
 * Types, `as const` constants and number constants only; no runtime logic and no imports.
 * Any change here is an ADR-004 change: docs/contracts.md changes with it.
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
  /** Canonical tenant: the issuer's configured tenant namespace, alone or as `<namespace>/<tenant claim>`; never a raw label compared across issuers. */
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */
  readonly quotaKey: string;
  /**
   * The person key: issuer + the stable person claim the deployment configures for that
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
 * the agent-facing MCP endpoint or the approver API (docs/contracts.md §7); the token must carry exactly one audience,
 * and it must be that endpoint's, so a caller's MCP token, or one valid for both, is refused at the approver API. The static resolver refuses HTTP unless
 * explicitly enabled, and refuses the approver API unless the developer approver is explicitly enabled.
 */
export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

/**
 * Optional hook: the stable person identifier for a verified token when no single claim
 * gives it, for example from a directory lookup. Undefined refuses the token in enforce mode. Carries a version string in
 * the configuration fingerprint.
 */
export type PersonResolver = (token: VerifiedToken, issuer: string) => string | undefined | Promise<string | undefined>;

/** Authorization contract: verified principal -> role. Configured, not coded, in the default implementation. */
export type RoleMapping = (principal: Principal) => string | undefined;

// ── Decisions ────────────────────────────────────────────────────────────────

export type GateMode = 'enforce' | 'watch';

// ── Standard surface and persisted limits (ADR-004 decision 5) ───────────────

/**
 * Arguments of the `call_tool` tool (standard surface, docs/contracts.md §4.1). Unknown keys are rejected.
 * The inner call runs through the same pipeline as a direct tools/call of `name`. A `name` the
 * caller's role can't see, an unknown name, or a reserved tool name gets `Unknown tool: <name>`,
 * the same text and result shape as a direct call. Reserved arguments go inside `arguments`.
 */
export interface CallToolArguments {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. The argument names in `RESERVED_ARGUMENTS` (`src/canonical.ts`) are reserved on every tool, gated or not; a tool schema that declares one stops startup (docs/contracts.md §4.1). */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;

/**
 * Prefixes of MCPack's own rule IDs (docs/contracts.md §3.4), so evidence can tell core's rules from an engine's
 * or a rulebook's. A configured engine's rule ID that equals an entry, or starts with an entry followed by `.`, is
 * malformed (`engine.error`); a rulebook rule ID under one is a startup error. Until 2.0.0 the rule-ID catalogue's audit
 * may add or remove entries. From 2.0.0 entries are only added, never removed, and a new one is named in the CHANGELOG.
 */
export const RESERVED_RULE_PREFIXES = Object.freeze(['approval', 'args', 'call', 'call_tool', 'caller', 'clock', 'dead_letter', 'engine', 'evidence', 'gate', 'hold', 'journal', 'mcpack', 'measure', 'plan', 'quota', 'raw_scan', 'response', 'role', 'rules', 'run', 'schema', 'session', 'settlement', 'target', 'tool', 'watch'] as const);

/**
 * MCPack's own rule IDs without a prefix (docs/contracts.md §3.4). A configured engine's rule ID equal to one is
 * malformed (`engine.error`); a rulebook rule ID equal to one is a startup error. Changes as RESERVED_RULE_PREFIXES does.
 */
export const RESERVED_RULE_IDS = Object.freeze(['record_too_large'] as const);

/**
 * Caps on what the gate persists. A held call's request and result are capped before sealing:
 * a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is cut to them, critical rules
 * kept first, with one operator line per engine name and version (docs/contracts.md §3.3 rule 6); a rule ID or score key
 * over ruleIdBytes is malformed output, an engine error (docs/contracts.md §3.3 rule 4). A longer role name is a configuration error.
 * The identity limits, delegationHops, subjectBytes and the keys from principalScopes on (docs/contracts.md §2.3),
 * bound every principal, MCPack's own and those from outside: one over a limit is refused, never cut down. A token's
 * or a resolver's gets 401 invalid_token, one given to createGate or handle.approvals is unusable, and a configured
 * static or developer-approver principal stops startup.
 * Hold admission measures the `held` record as it will be written and the run's `authorized` record at its largest, each
 * at its exact size (docs/contracts.md §2.3, §2.4 "Fitting a record"); a call where either wouldn't fit recordBytes is
 * denied record_too_large, never held on an assumed worst case.
 * A call hold's principal is at most heldPrincipalBytes of JSON, else the call is denied hold.request_too_large (docs/contracts.md §2.3).
 */
export const PERSISTED_LIMITS = {
  toolNameBytes: 128, goalChars: 500, recordBytes: 16 * 1024, batchBytes: 4 * 1024 * 1024, heldRequestBytes: 8 * 1024, heldResultBytes: 8 * 1024, attestationBytes: 4 * 1024, resultRefBytes: 256, factsBytes: 1024, attempts: 8, planTargets: 10, targetBytes: 128, overrideReasonChars: 500, rulesFired: 16, ruleIdBytes: 64, scores: 16, delegationHops: 8, subjectBytes: 256, roleBytes: 64,
  principalScopes: 128,          // scopes per principal
  scopeBytes: 256,               // UTF-8 bytes per scope
  principalScopesBytes: 4096,    // UTF-8 bytes of JSON.stringify(scopes): the stored size, brackets, quotes, commas and escapes included
  issuerBytes: 2048,             // UTF-8 bytes of issuer (a configured URL)
  tenantBytes: 289,              // UTF-8 bytes of tenant: a 32-byte namespace, "/" and a 256-byte label (TENANT_BYTES, src/identity/static.ts)
  principalKeyBytes: 2048,       // UTF-8 bytes of quotaKey, and of userKey
  principalClaims: 64,           // keys in claims
  claimNameBytes: 256,           // UTF-8 bytes per claims key
  heldPrincipalBytes: 2048,      // UTF-8 bytes of JSON.stringify(principal) on a call hold; a larger principal is refused hold.request_too_large (@since v2.0, Phase 21)
  metaEvidenceBytes: 4096,       // UTF-8 bytes of JSON.stringify(meta) on a caller record, 3,911 at its caps; the writer refuses a larger one as a writer bug (@since v2.0, Phase 21)
} as const;

// ── Hashes (R-19: every persisted hash names its method) ──────────────────────

/** Hash methods, weakest first. 2.0 writes sha384 only, and no configuration chooses another; all three are read and verified (verifyEvidenceChain, `mcpack journal verify`, a checkpoint store's digest; docs/contracts.md §10). A switch may only stay on the same method or move to a stronger one. */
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

/** A hash setting: the method, and the content and principal key IDs, used for every new hash. Each key ID matches [A-Za-z0-9_-]{1,32}, checked at runtime. */
export interface HashSetting {
  readonly alg: HashAlg;
  readonly contentKeyId: string;
  readonly principalKeyId: string;
}

// ── The risk engine (ADR-004 decision 3; contracts draft §2.1) ──────────────────

/** @since v2.0 (Phase 18) */
export type Outcome = 'allow' | 'deny' | 'hold';
/** @since v2.0 (Phase 18) */
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/**
 * A rule that fired. `detail` is written to evidence only, never to the wire.
 *
 * @since v2.0 (Phase 18)
 */
export interface RuleHit {
  readonly id: string;
  readonly severity?: Severity;
  readonly detail?: string;
}

/**
 * Integer limits; `measure` is in the tool's measure unit.
 *
 * @since v2.0 (Phase 18)
 */
export interface Limits {
  readonly calls?: number;
  readonly measure?: number;
}

/** @since v2.0 (Phase 18) */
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

/**
 * Read-only view of the plan a call runs under; limits and usage per tool.
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanView {
  readonly id: string;
  readonly tools: readonly string[];
  readonly limits: Readonly<Record<string, Required<Limits>>>;
  readonly used: Readonly<Record<string, Required<Limits>>>;
  /** Canonical targets per tool; a composite target is its canonical JSON array. */
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly expiresAt: number;
}

/**
 * Everything an engine may look at for one tools/call. Arguments are already
 * strictly validated and canonical.
 *
 * @since v2.0 (Phase 18)
 */
export interface CallContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: { readonly name: string; readonly sensitive: boolean; readonly needsPlan: boolean };
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly plan?: PlanView;
  /** Optional in ADR-004 v1. 2.0 sets it in neither mode, so an engine must not depend on it. */
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  /** One entry per canonical target (per element for an `each` target): its keyed hash and this person's usage of it in the hold window. */
  readonly target?: readonly { readonly hash: KeyedDigest; readonly usedInWindow: number }[];
  /** For a tool without a target: this person's usage of the tool in the hold window. */
  readonly usedInWindow?: number;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
  /** The person's session (docs/contracts.md §3.6), without this call. Absent when the deployment uses no sessions. */
  readonly session?: SessionView;
}

/**
 * A `declare_intent` request: limits per tool; a composite target is a
 * `string[]`, one per part.
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanRequest {
  readonly goal: string;
  readonly tools: readonly string[];
  readonly limits?: Readonly<Record<string, { readonly max_calls?: number; readonly max_measure?: number }>>;
  readonly expires_in_seconds?: number;
  readonly targets?: Readonly<Record<string, readonly (string | readonly string[])[]>>;
}

/** @since v2.0 (Phase 18) */
export interface PlanContext {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly request: PlanRequest;
  /** Automatic-approval caps from the rulebook, per requested tool. */
  readonly caps: Readonly<Record<string, Required<Limits>>>;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * Scoring adapter. Core runs the role check, static hard rules, plan checks
 * and argument-dependent hard rules first (docs/contracts.md §3.3 rule 11), calls the engine only
 * for a call that passed them, then maps the result to an outcome. Must be
 * deterministic for identical inputs.
 *
 * @since v2.0 (Phase 18)
 */
export interface RiskEngine {
  readonly name: string;
  readonly version: string;
  evaluateCall(ctx: CallContext, signal: AbortSignal): Decision | Promise<Decision>;
  evaluatePlan?(ctx: PlanContext, signal: AbortSignal): Decision | Promise<Decision>;
  /** Optional. Looks at a tool's answer before it is returned (docs/contracts.md §3.5). It has RESPONSE_TIMEOUT_MS, and never blocks the answer. @since v2.0 (Phase 21) */
  evaluateResponse?(ctx: ResponseContext, signal: AbortSignal): ResponseOutput | Promise<ResponseOutput>;
}

// ── The response hook and sessions (Phase 21C; docs/contracts.md §3.5, §3.6) ────

/** One content part of a tool's answer as a detector sees it: text cut short, binary data described, never copied. @since v2.0 (Phase 21) */
export interface ProjectedPart {
  /** The part's `type`, when it is a short word of [a-z0-9_-] (docs/contracts.md §3.5); otherwise 'unknown'. */
  readonly type: string;
  /** UTF-8 bytes of the whole text; the size of base64 data (docs/contracts.md §3.5); 0 for a link or an unknown type. */
  readonly bytes: number;
  /** A text part's or embedded resource's text, cut between code points when long (docs/contracts.md §3.5). */
  readonly text?: string;
  /** Left out when too long (docs/contracts.md §3.5). */
  readonly mimeType?: string;
  /** A resource's or link's URI; left out when too long (docs/contracts.md §3.5). */
  readonly uri?: string;
}

/** A bounded, frozen copy of a tool's answer (docs/contracts.md §3.5). The answer itself never reaches an engine. @since v2.0 (Phase 21) */
export interface ResultProjection {
  readonly isError: boolean;
  /** The first parts, in order (docs/contracts.md §3.5). */
  readonly parts: readonly ProjectedPart[];
  /** How many parts the answer had. */
  readonly partCount: number;
  /** A copy of `structuredContent`, cut (docs/contracts.md §3.5). */
  readonly structured?: unknown;
  /** The answer's `_meta` as the caller receives it (docs/contracts.md §4.5), cut the same way. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** True when anything was cut or left out. */
  readonly truncated: boolean;
}

/** What `evaluateResponse` is given: the call's context, `session` as it stands now, this call's tool and data classes included, and the projection. @since v2.0 (Phase 21) */
export type ResponseContext = CallContext & { readonly response: ResultProjection };

/** What `evaluateResponse` returns. No outcome: the call already ran. @since v2.0 (Phase 21) */
export interface ResponseOutput {
  /** Finite numbers of at least 0. Each can only raise the session's score of that name. Names are fixed words, never taken from the answer. */
  readonly scores: Readonly<Record<string, number>>;
  /** Rule IDs are fixed words too. */
  readonly rulesFired: readonly RuleHit[];
}

/** How long the hook has, in ms. @since v2.0 (Phase 21) */
export const RESPONSE_TIMEOUT_MS = 1_000;

/** How long a session lasts without activity, in ms. @since v2.0 (Phase 21) */
export const SESSION_IDLE_MS = 86_400_000;

/** Why an earlier answer wasn't checked. An open union: readers ignore a reason they don't know. @since v2.0 (Phase 21) */
export type UnscreenedReason = 'response_timeout' | 'response_error' | 'response_skipped' | (string & {});

/** Answers that weren't checked, for one reason. @since v2.0 (Phase 21) */
export interface UnscreenedMark {
  readonly reason: UnscreenedReason;
  /** Gate time at which this mark ends (docs/contracts.md §3.6). Each reason has its own. */
  readonly until: number;
}

/** The person's session (docs/contracts.md §3.6). Scores and reach only grow until it ends. @since v2.0 (Phase 21) */
export interface SessionView {
  /** Gate time, whole ms. */
  readonly startedAt: number;
  /** Response scores above 0, each the highest seen; a limited number of names (docs/contracts.md §3.6). */
  readonly scores: Readonly<Record<string, number>>;
  /** True once a score above 0 didn't fit: read a missing name as "unknown", not as 0. */
  readonly scoresFull: boolean;
  /** Tools dispatched, sorted; a limited number (docs/contracts.md §3.6). */
  readonly tools: readonly string[];
  /** True once one didn't fit: read a missing tool as "unknown". */
  readonly toolsFull: boolean;
  /** Those tools' data classes, sorted; a limited number (docs/contracts.md §3.6). */
  readonly dataClasses: readonly string[];
  /** True once one didn't fit: read a missing class as "possibly reached". */
  readonly dataClassesFull: boolean;
  /** Marks that haven't ended, sorted by reason. Earlier answers only, never this call. */
  readonly unscreened: readonly UnscreenedMark[];
}

// ── Facts and approvals in evidence ─────────────────────────────────────────

/** A fact value too long to keep the facts under PERSISTED_LIMITS.factsBytes: stored as a keyed hash (content key) of the value plus its UTF-8 byte length, the same way as an over-long tool name. */
export interface TruncatedFact {
  readonly truncated: true;
  readonly hash: KeyedDigest;
  readonly bytes: number;
}

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized, with control, BiDi and invisible format characters escaped. Only values longer than their TruncatedFact form are replaced, longest first, never a mandatory fact such as the target; if they still don't fit, the call is denied, not held. A HoldStatement binds a truncated fact by its keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

/**
 * What the gate records about an approver's decision, or an operator's dead-letter action (docs/contracts.md §6;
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
  /** 'settle_not_done' with a proofRef: whether the tool's ProofVerifier confirmed it. Only a confirmed proofRef counts as proof. */
  readonly proofVerified?: boolean;
  /** True for 'settle_not_done' without a confirmed proofRef: an override by the rulebook's override role, with `reason`. */
  readonly override?: boolean;
  /** The operator's written reason for an override, at most PERSISTED_LIMITS.overrideReasonChars, invisible characters escaped. */
  readonly reason?: string;
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it. */
  readonly approverKind: 'verified' | 'static';
  /** `selfApproval` is always `false` in 2.0. Self-approval is refused (docs/contracts.md §6.2); the field stays so a later release can record an allowed one. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest. */
  readonly statementDigest: Digest;
  /** Digest, in the active method, of the RFC 8785 canonical JSON of the SignedAction the gate built from this decision or action. An attestation that signs it binds exactly this decision. */
  readonly actionDigest: Digest;
  /** Opaque, copied unchanged from the decision; never parsed or verified by MCPack; base64url only, at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes. */
  readonly attestation?: string;
}

// ── Evidence (19-FORMAT-DRAFT §3, signed off 2026-12-09) ─────────────────────

/** Phases of a caller record: a decision about someone's request. */
export const CALLER_PHASES = ['authorized', 'completed', 'denied', 'held', 'uncertain', 'expired', 'plan', 'approval', 'dead_letter'] as const;
export type CallerEvidencePhase = typeof CALLER_PHASES[number];

/** Phases of a gate record: about the gate, with no caller. */
export const GATE_PHASES = ['checkpoint', 'gap', 'alarm_gap', 'clock', 'start'] as const;
export type GateEvidencePhase = typeof GATE_PHASES[number];

/** Both lists, 14 values. `'clock'` was a Phase 18 addition, `'start'` a Phase 21 one. */
export type EvidencePhase = CallerEvidencePhase | GateEvidencePhase;

/**
 * What a `'clock'` evidence record carries: the gate's clock alarm raised (the system
 * clock more than 5 s behind the gate's high-water mark) or cleared (within 5 s again), or an operator's reset.
 * Times are whole milliseconds since the epoch.
 */
export interface ClockEvidence {
  readonly event: 'raised' | 'cleared' | 'reset';
  /**
   * The system clock's reading. For `'reset'`: the time every
   * copy's clock drops to, the system clock but never earlier than the reset
   * request's time, so no earlier than any expiry the reset moved.
   */
  readonly wall: number;
  /** The gate's high-water mark: the gate's time, which held there. Also the record's `ts`. */
  readonly highWater: number;
  /** `highWater - wall`: how far the system clock was behind; 0 when it had caught up. */
  readonly stepMs: number;
  /** `'reset'` only: the plans and holds expired at the old high-water mark before the reset. */
  readonly expiredAtReset?: number;
}

/**
 * What a `'start'` evidence record carries: a proxy gate's copy started, which tool servers MCPack started itself,
 * and what the operator confirmed. It holds until the deployment's next `'start'` record. IDs and names only: no
 * address, path or credential.
 */
export interface StartEvidence {
  readonly mode: GateMode;
  /** The manifest's `deployment.generation`; null without a manifest. */
  readonly generation: number | null;
  /** The IDs of the tool servers this copy started, which run as the gate's own user, sorted; empty when it started none. */
  readonly stdioServers: readonly string[];
  /**
   * The statements of `config.enforce.declaration` the operator gave as `true`, sorted; empty in watch mode.
   * `stdioServersTrustedAsGate` is the confirmation for `stdioServers`. An open set: readers ignore a name they
   * don't know.
   */
  readonly declaration: readonly string[];
}

/** Fields every evidence record has. */
export interface EvidenceBase {
  readonly v: 0;
  /** Journal sequence number. */
  readonly seq: number;
  /** The gate's time, whole ms since the epoch. */
  readonly ts: number;
  readonly phase: EvidencePhase;
  /** `dec_…` for calls; a plan, hold, `clk_`, `gap_`, `cp_` or `wr_` ID for others. */
  readonly decisionId: string;
  /** The rulebook in force. */
  readonly policyHash: Digest;
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Evidence-only chain: this record's position among evidence records alone, contiguous and never restarted, not even by compaction. */
  readonly evidenceSeq: number;
  /** The `hash` of the previous evidence record, method name included; after a switch it still carries the old tag, as `prev` does. The sink receives only evidence records, so this is the chain it can verify by itself. All-zero only on the deployment's very first record, as for `prev`. */
  readonly evidencePrev: Digest;
  /** Covers every field, both links and method names included, so a method name can't be swapped without breaking either chain. */
  readonly hash: Digest;
}

/**
 * How a caller record names the tool. A reader tells a hashed name from a real one only by
 * `toolBytes`, never by the name's text, because tool names may contain colons.
 *
 * - the name itself, at most `PERSISTED_LIMITS.toolNameBytes` (128) UTF-8 bytes;
 * - an over-long or unknown name: its keyed hash under the content key, and its UTF-8 byte length;
 * - `null`, only on a `denied` record: a message refused before it was parsed (the raw scan, docs/contracts.md §4.3),
 *   or a call refused because the copy is closing (`gate.closing`, docs/contracts.md §15.1), before its name is read.
 */
export type ToolRef =
  | { readonly tool: string; readonly toolBytes?: never }
  | { readonly tool: KeyedDigest; readonly toolBytes: number }
  | { readonly tool: null; readonly toolBytes?: never; readonly phase: 'denied' };

/**
 * Where enforce mode would have refused or held a call or plan (docs/contracts.md §9.10). An open union: readers
 * ignore a value they don't know.
 *
 * @since v2.0 (Phase 21)
 */
export type WouldBeStage =
  | 'arguments' | 'clock' | 'plan' | 'rolling_cap' | 'rules' | 'engine' | 'hold' | 'record'   // calls
  | 'plan_targets' | 'plan_caps' | 'plan_engine'                                               // declare_intent
  | (string & {});

/**
 * What a caller record says about the request's `_meta` (docs/contracts.md §4.5), as the evidence profile allows:
 * absent under 'minimal', and when the request had no `_meta` or an empty one.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaEvidence {
  /** The names received among the first 32 that pass docs/contracts.md §4.5's key syntax, sorted, at most 16. Emptied, never removed, to fit the record (`cut`). */
  readonly received: readonly string[];
  /** Received keys the gate didn't forward: past the count, invalid, stripped, not allowed, over the size, a progress token it couldn't relay, or on a decision that forwards nothing (a hold, a refusal). A relayed progress token isn't counted. */
  readonly dropped: number;
  /** Watch mode: names the gate forwarded that enforce mode would have dropped, sorted, at most 16. */
  readonly wouldDrop?: readonly string[];
  /** Keyed hash (content key, label `mcpack-meta-v1`) of the canonical JSON of the caller keys the gate forwarded; null when it forwarded none. */
  readonly hash: KeyedDigest | null;
  /** 'raw' profile only: the forwarded keys whose values are scalars, by name, as forwarded; never a credential-like name's. At most 768 bytes of JSON, in name order; the rest omitted, marked by `cut` (docs/contracts.md §4.5). */
  readonly values?: Readonly<Record<string, string | number | boolean | null>>;
  /** 'raw' profile only: the forwarded keys whose value is an object or an array, whose name looks like a credential, or whose scalar entry would pass 256 bytes: the gate's own TruncatedFact of the value's canonical JSON. At most 768 bytes of JSON, in name order; the rest omitted, marked by `cut` (docs/contracts.md §4.5). */
  readonly redacted?: Readonly<Record<string, TruncatedFact>>;
  /** True when more than 16 names were received, or would be dropped. Never removed to fit the record: it stays when `received` is emptied (docs/contracts.md §2.4). A cut to fit the record is the record's `cut` (docs/contracts.md §9.1). */
  readonly truncated?: true;
}

/** A decision about someone's request. */
export type CallerEvidenceRecord = EvidenceBase & {
  readonly phase: CallerEvidencePhase;
  /** Pseudonymous: HMAC of the caller's quota key under the principal key, `hmac-sha384:<principal key ID>:<hex>`. When a hold's caller can't be named under the active principal key (for example because its request was gone or unreadable when the key changed), `principalKey` is the HMAC under that key of the pseudonym stored with the hold, and `rulesFired` has `caller.pseudonym_replaced` (docs/contracts.md §9.2; changed on 2026-12-29 with the board's approval). */
  readonly principalKey: KeyedDigest;
  /** The caller's role when decided, at most `PERSISTED_LIMITS.roleBytes` (64) bytes; null = no role. On `approval` and `dead_letter` records, the role of the hold's caller as stored with the hold; the approver's is `approval.approverRole`. */
  readonly role: string | null;
  readonly delegation?: readonly string[];
  /** Keyed hash under the content key. A direct or watch call's records: the hash of the canonical arguments. A held call's records, its run's `authorized` included: the hold's content hash (the tool's name and the canonical arguments), or null once the active content key isn't the one that made it. A plan's: its request hash. Null when there are none, or they never parsed. */
  readonly argHash: KeyedDigest | null;
  /** The arguments, only under the `'raw'` evidence profile. */
  readonly args?: unknown;
  readonly outcome: Outcome;
  /** At most 16 rule IDs of at most 64 bytes. */
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Proxy mode: the upstream's configured ID; wrap mode: `'wrap'`; absent in build mode, for an operator's own tool, for a server that is no longer configured or for a tool its server no longer lists, and on records about no upstream tool (a plan's `declare_intent`, a hashed name). Added when the record is committed. */
  readonly upstream?: string;
  /** The facts the evidence profile discloses: null under `'minimal'`; the rulebook's declared facts under `'facts'` and `'raw'`, or null on a record with none to give (a refusal before the arguments parsed, a plan). */
  readonly facts: Facts | null;
  /** On `approval` and `dead_letter` records, and on the `authorized` record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged. */
  readonly approval?: ApprovalEvidence;
  /** [PROVISIONAL] (docs/contracts.md §0.4), expected to be settled when 21C freezes the record: on a `completed` record only, `true` when the tool's own result was an error (`isError`). Never set for a failure MCPack made itself, never `false`, never on `uncertain`. */
  readonly toolError?: true;
  /**
   * The request's `_meta` as the gate judged it (docs/contracts.md §4.5): on `authorized`, `held` and `denied` records
   * of a parsed request.
   *
   * @since v2.0 (Phase 21)
   */
  readonly meta?: MetaEvidence;
  /**
   * The fields this record lost to a byte limit, sorted: the record's (docs/contracts.md §2.4) or `meta`'s own
   * (docs/contracts.md §4.5). 'args', 'meta' (any of its names or values), 'rulesFired' (past the first 4 to fit the
   * record, or past 16), 'scores' (some or all). Absent when nothing was cut. An open set: readers ignore a value they
   * don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cut?: readonly ('args' | 'meta' | 'rulesFired' | 'scores' | (string & {}))[];
  /**
   * Watch mode only (docs/contracts.md §9.10): what enforce mode would have done with this call or plan, when it
   * would have denied or held it. Absent when enforce mode would have allowed it.
   *
   * @since v2.0 (Phase 21)
   */
  readonly wouldBe?: { readonly outcome: 'deny' | 'hold'; readonly stage: WouldBeStage };
  /**
   * Watch mode only (docs/contracts.md §9.10): enforce mode's cumulative checks that this decision evaluated for this
   * call or plan alone, because watch mode charges no quota and simulates no admission. Sorted; absent when none
   * applied. An open set of values: readers ignore one they don't know.
   *
   * @since v2.0 (Phase 21)
   */
  readonly cumulativeSkipped?: readonly ('approval_window' | 'plan_usage' | 'rolling_cap' | 'plan_admission' | (string & {}))[];
} & ToolRef;

/** A gate record: about the gate, with no caller, tool, arguments, outcome or rules. */
export type GateEvidenceRecord = EvidenceBase &
  (
    | {
        /** The deployment's first record, a hash or key switch (startup only), or the first record of a compaction snapshot; also appended to the checkpoint store. */
        readonly phase: 'checkpoint';
        readonly reason: 'first' | 'switch' | 'restatement';
        readonly nextHash: HashSetting;
      }
    | {
        /** A torn tail repaired or an operator-accepted truncation. */
        readonly phase: 'gap';
        readonly cause: 'torn_tail' | 'accepted_truncation';
        readonly lastGoodSeq?: number;
        readonly discardedBytes?: number;
        readonly discarded?: { readonly fromSeq: number; readonly throughSeq: number };
        readonly quarantineFile?: string;
      }
    | {
        /** Compaction's kept file was deleted at the raw-data deadline while the checkpoint store was unreachable. */
        readonly phase: 'alarm_gap';
        readonly unverifiable: { readonly fromSeq: number; readonly throughSeq: number };
      }
    | {
        /** The clock alarm changed, or an operator's reset. */
        readonly phase: 'clock';
        readonly clock: ClockEvidence;
      }
    | {
        /** Proxy mode: a copy started. In one batch with the copy's `writer` record in the journal, whose `writerId` is the `decisionId`. */
        readonly phase: 'start';
        readonly start: StartEvidence;
      }
  );

/** Every evidence record this version knows: a caller record or a gate record. Sinks receive these objects exactly, and those of a later version's phases (`EvidenceWireRecord`). */
export type EvidenceRecord = CallerEvidenceRecord | GateEvidenceRecord;

/** A stored record of a phase this version doesn't know: only its base fields are typed. @since v2.0 (Phase 21) */
export type UnknownPhaseRecord = Omit<EvidenceBase, 'phase'> & { readonly phase: string } & { readonly [field: string]: unknown };

/** What a sink, or a reader of stored evidence, may meet. @since v2.0 (Phase 21) */
export type EvidenceWireRecord = EvidenceRecord | UnknownPhaseRecord;

// ── Evidence sinks and checkpoints (contracts draft §2.2 to §2.4) ─────────────

/**
 * One checkpoint in the checkpoint store (docs/contracts.md §9.5).
 * The store keeps one chain of checkpoints per deployment: each names the one
 * before it, so the gate can extend the chain only from the latest, which it
 * reads and verifies its journal against at startup before it appends
 * anything.
 *
 * @since v2.0 (Phase 19)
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
  /** The setting for every record after `seq`: the new one on a switch announcement, otherwise the active one. Never weaker than the previous checkpoint's. */
  readonly setting: HashSetting;
  readonly ts: number;
  /** Digest of the RFC 8785 canonical JSON of the checkpoint this one extends, in the method that checkpoint's `setting` names; null only on the deployment's first checkpoint. */
  readonly prev: Digest | null;
}

/**
 * Where tamper evidence comes from: a store the operator can't rewrite.
 * Both calls are authenticated with the sink adapter's own
 * credentials and scoped to one deployment. A store that can only append
 * blindly doesn't qualify.
 *
 * @since v2.0 (Phase 19)
 */
export interface CheckpointStore {
  /**
   * Where this store keeps its checkpoints, as its adapter is configured: a bucket and prefix, a URL without
   * credentials, a file. Two stores that keep different chains never give the same value. Never a credential.
   * Required: 1 to 512 UTF-8 bytes, no lone surrogate and no NUL. Copies of one deployment generation must agree
   * on it.
   *
   * @since v2.0 (Phase 21)
   */
  readonly destination: string;
  /** Where the store keeps checkpoints, as its adapter is configured. Only 'remote' counts as the off-machine tamper alarm (docs/contracts.md §9.5 rule 6), which is never a basis for enforce mode; the reference file sink is 'local'. */
  readonly location: 'local' | 'remote';
  /**
   * Compare-and-append. The store accepts `cp` only if `cp.prev` is the digest of its latest checkpoint for the
   * deployment (null when it has none), `cp.seq` is greater than that checkpoint's and `cp.evidenceSeq` no smaller;
   * a `cp` equal to its latest is acknowledged again. Otherwise it answers 'conflict' and keeps its history unchanged.
   * Resolving `ok: true` is the acknowledgement.
   */
  append(cp: Checkpoint, signal: AbortSignal): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'conflict' }>;
  /** The latest checkpoint the store acknowledged for this deployment, or null. The gate reads it at startup before it appends anything. */
  latest(signal: AbortSignal): Promise<Checkpoint | null>;
}

/**
 * Where records end up. Core's durable local buffer (the journal) writes and
 * fsyncs each record before its decision takes effect; the drain sends them
 * to the sink asynchronously and records what the sink acknowledged. A sink
 * must tolerate replays of records it already acknowledged (idempotent by
 * `evidenceSeq`). It can verify the evidence-only chain (`evidenceSeq`,
 * `evidencePrev`) of what it holds by itself, with `verifyEvidenceChain`.
 *
 * **`ackedThroughSeq` is an `evidenceSeq`** (docs/contracts.md §9.4 rule 1): the highest one the
 * sink holds durably, after this batch. It never moves back: a lower answer
 * than an earlier one is ignored, and an answer above the batch's last
 * record counts as that record.
 *
 * `write` gets at most 1 MiB of records at a time, in `evidenceSeq` order and
 * contiguous after what the sink acknowledged. A call that takes longer than
 * `evidence.sinkTimeoutMs`, throws or rejects is a failure: the drain aborts
 * `signal` and sends the same records again later, with backoff.
 *
 * A record can be of a phase this version doesn't know, when a later one wrote
 * it to the same journal. Store it as given, like any other
 * (docs/contracts.md §9.4 rule 4); `isKnownEvidenceRecord` tells them apart.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceSink {
  readonly name: string;
  /**
   * Where this sink's records go, as its adapter is configured: a bucket and prefix, a URL without credentials, a
   * directory. Two sinks that write to different places never give the same value. Never a credential. Required:
   * 1 to 512 UTF-8 bytes, no lone surrogate and no NUL. Copies of one deployment generation must agree on it.
   *
   * @since v2.0 (Phase 21)
   */
  readonly destination: string;
  write(batch: readonly EvidenceWireRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Present only when the sink keeps checkpoints. Without it there is no tamper evidence, and a switch isn't anchored outside. */
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}

// ── Caller `_meta` (Phase 21, 21A-21a; docs/contracts.md §15.5) ───────────────

/**
 * Limits on the caller `_meta` the gate judges (docs/contracts.md §4.5). Not exported from the package; its values are
 * part of the contract: at most `keys` keys are judged, in order, and the rest dropped; a key name is 1 to `nameBytes`
 * bytes; the caller keys the gate forwards are at most `forwardedBytes` of canonical JSON; a progress token is at most
 * `progressTokenBytes` UTF-8 bytes.
 *
 * @since v2.0 (Phase 21)
 */
export const META_LIMITS = {
  keys: 32,
  nameBytes: 64,
  forwardedBytes: 8 * 1024,
  progressTokenBytes: 256,
} as const;
