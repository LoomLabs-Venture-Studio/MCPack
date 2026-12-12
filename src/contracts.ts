/**
 * MCPack v2 contracts: the types adapter authors implement and read, in one file. The signed Phase 20 contracts draft
 * (§1.2) keeps this file the source of truth for the types. It holds the identity slice of the accepted interface
 * contracts, ADR-004 v0 (`.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md`, section
 * "Contracts (v0)"), copied word for word from that block (D-17-12), and, since 20-14b, the adapter interfaces of the
 * draft's §2 (`RiskEngine`, `EvidenceSink`, `CheckpointStore`, `Checkpoint`) with the hash and evidence types they use,
 * moved here word for word from `src/engine/risk-engine.ts`, `src/evidence/sink.ts` and `src/state/store.ts`, which
 * re-export them. test/contracts.test.ts fails if a declaration drifts, or if one is declared anywhere else in `src/`.
 * Types plus `as const` constants only; no runtime logic and no imports.
 * Any change here is an ADR-004 change. The Phase 20 additions (`RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS`) come
 * from the signed contracts draft (§2.1 rule 8), and `Principal.quotaKey` is renamed from v0's field (§8.1); they and
 * the moved declarations join ADR-004 v1's block when it is written (20-15b).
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
  /** Canonical tenant: the issuer's configured tenant namespace, alone or as `<namespace>/<tenant claim>`; never a raw label compared across issuers (ADR-003 §5.2 rule 2). */
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  /** Stable across token refresh: issuer, tenant, subject, clientId. Plans and quotas key on this. */
  readonly quotaKey: string;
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

// ── Decisions ────────────────────────────────────────────────────────────────

export type GateMode = 'enforce' | 'watch';

// ── Standard surface and persisted limits (ADR-004 decision 5) ───────────────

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

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. The argument names in `RESERVED_ARGUMENTS` (`src/canonical.ts`) are reserved on every tool, gated or not; a tool schema that declares one stops startup (ADR-003 §2). */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;

/**
 * Prefixes of MCPack's own rule IDs (ADR-004 v1, risk engine rule 8), so evidence can tell core's rules from an engine's
 * or a rulebook's. A configured engine's rule ID that equals an entry, or starts with an entry followed by `.`, is
 * malformed (`engine.error`); a rulebook rule ID under one is a startup error. Until 2.0.0 the rule-ID catalogue's audit
 * may add or remove entries. From 2.0.0 entries are only added, never removed, and a new one is named in the CHANGELOG.
 */
export const RESERVED_RULE_PREFIXES = Object.freeze(['approval', 'args', 'call', 'call_tool', 'caller', 'clock', 'dead_letter', 'engine', 'evidence', 'gate', 'hold', 'journal', 'mcpack', 'measure', 'plan', 'quota', 'raw_scan', 'response', 'role', 'rules', 'run', 'schema', 'settlement', 'target', 'tool', 'watch'] as const);

/**
 * MCPack's own rule IDs without a prefix (ADR-004 v1, risk engine rule 8). A configured engine's rule ID equal to one is
 * malformed (`engine.error`); a rulebook rule ID equal to one is a startup error. Changes as RESERVED_RULE_PREFIXES does.
 */
export const RESERVED_RULE_IDS = Object.freeze(['record_too_large'] as const);

/**
 * Caps on what the gate persists (ADR-001 §4.6, QA F-6). A held call's request and result are capped before sealing
 * (ADR-003 §5.3, §5.4): a larger request is denied, not held; a larger result is stored cut short and marked truncated.
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is cut to them, critical rules
 * kept first, with one operator line per engine name and version (ADR-004 v1, risk engine rule 6); a rule ID or score key
 * over ruleIdBytes is malformed output, an engine error (rule 4). A longer role name is a configuration error.
 * The identity limits, delegationHops, subjectBytes and the keys from principalScopes on (contracts draft §7, 20-07a),
 * bound every principal, MCPack's own and those from outside: one over a limit is refused, never cut down. A token's
 * or a resolver's gets 401 invalid_token, one given to createGate or handle.approvals is unusable, and a configured
 * static or developer-approver principal stops startup.
 * A call whose worst-case 'authorized' record wouldn't fit recordBytes is denied at hold time (ADR-004 decision 12).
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
} as const;

// ── Hashes (R-19: every persisted hash names its method) ──────────────────────

/** Hash methods, weakest first. 2.0 writes sha384 only, and no configuration chooses another; all three are read and verified (verifyEvidenceChain, `mcpack journal verify`, a checkpoint store's digest; contracts draft §8.3). A switch may only stay on the same method or move to a stronger one (ADR-004 decision 9). */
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

/** A hash setting: the method, and the content and principal key IDs, used for every new hash (ADR-004 decision 9). Each key ID matches [A-Za-z0-9_-]{1,32}, checked at runtime. */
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
 * Read-only view of the plan a call runs under; limits and usage per tool (G1).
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
  readonly remaining?: { readonly plan?: Limits; readonly principal?: Limits };
  /** One entry per canonical target (per element for an `each` target): its keyed hash and this person's usage of it in the hold window. */
  readonly target?: readonly { readonly hash: KeyedDigest; readonly usedInWindow: number }[];
  /** For a tool without a target: this person's usage of the tool in the hold window (G8). */
  readonly usedInWindow?: number;
  readonly policyHash: Digest;
  readonly mode: GateMode;
  readonly now: number;
}

/**
 * A `declare_intent` request: limits per tool (G1); a composite target is a
 * `string[]`, one per part (D-18-35).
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
 * and argument-dependent hard rules first (ADR-003 §1), calls the engine only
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
  /** Phase 21 (v0 placeholder, expected to change): response detectors may only raise a score. */
  evaluateResponse?(
    ctx: CallContext & { readonly result: unknown },
    signal: AbortSignal,
  ):
    | { readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }
    | Promise<{ readonly scores: Readonly<Record<string, number>>; readonly rulesFired: readonly RuleHit[] }>;
}

// ── Facts and approvals in evidence ─────────────────────────────────────────

/** A fact value too long to keep the facts under PERSISTED_LIMITS.factsBytes: stored as a keyed hash (content key) of the value plus its UTF-8 byte length, the same way as an over-long tool name (ADR-001 §4.6). */
export interface TruncatedFact {
  readonly truncated: true;
  readonly hash: KeyedDigest;
  readonly bytes: number;
}

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized, with control, BiDi and invisible format characters escaped. Only values longer than their TruncatedFact form are replaced, longest first, never a mandatory fact such as the target; if they still don't fit, the call is denied, not held. A HoldStatement binds a truncated fact by its keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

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
  /** `selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
  /** Digest, in the active method, of the RFC 8785 canonical JSON of the SignedAction the gate built from this decision or action. An attestation that signs it binds exactly this decision (ADR-004 decision 12). */
  readonly actionDigest: Digest;
  /** Opaque, copied unchanged from the decision; never parsed or verified by MCPack; base64url only, at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes (ADR-004 decision 12). */
  readonly attestation?: string;
}

// ── Evidence (19-FORMAT-DRAFT §3, signed off 2026-12-09) ─────────────────────

/** Phases of a caller record: a decision about someone's request (19-FORMAT-DRAFT §3.2). */
export const CALLER_PHASES = ['authorized', 'completed', 'denied', 'held', 'uncertain', 'expired', 'plan', 'approval', 'dead_letter'] as const;
export type CallerEvidencePhase = typeof CALLER_PHASES[number];

/** Phases of a gate record: about the gate, with no caller (19-FORMAT-DRAFT §3.4; D-19-41). */
export const GATE_PHASES = ['checkpoint', 'gap', 'alarm_gap', 'clock'] as const;
export type GateEvidencePhase = typeof GATE_PHASES[number];

/** Both lists, 13 values. `'clock'` was a Phase 18 addition (D-18-51). */
export type EvidencePhase = CallerEvidencePhase | GateEvidencePhase;

/**
 * What a `'clock'` evidence record carries (D-18-51; 19-FORMAT-DRAFT §3.4): the gate's clock alarm raised (the system
 * clock more than 5 s behind the gate's high-water mark) or cleared (within 5 s again), or an operator's reset (board
 * Q8, 19-14). Times are whole milliseconds since the epoch.
 */
export interface ClockEvidence {
  readonly event: 'raised' | 'cleared' | 'reset';
  /**
   * The system clock's reading. For `'reset'` (19-14, CL-4): the time every
   * copy's clock drops to, the system clock but never earlier than the reset
   * request's time, so no earlier than any expiry the reset moved.
   */
  readonly wall: number;
  /** The gate's high-water mark: the gate's time, which held there. Also the record's `ts`. */
  readonly highWater: number;
  /** `highWater - wall`: how far the system clock was behind; 0 when it had caught up. */
  readonly stepMs: number;
  /** `'reset'` only: the plans and holds expired at the old high-water mark before the reset (19-14). */
  readonly expiredAtReset?: number;
}

/** Fields every evidence record has (19-FORMAT-DRAFT §3.1). */
export interface EvidenceBase {
  readonly v: 0;
  /** Journal sequence number. */
  readonly seq: number;
  /** The gate's time, whole ms since the epoch. */
  readonly ts: number;
  readonly phase: EvidencePhase;
  /** `dec_…` for calls; a plan, hold, `clk_`, `gap_` or `cp_` ID for others. */
  readonly decisionId: string;
  /** The rulebook in force. */
  readonly policyHash: Digest;
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Evidence-only chain (ADR-001 §4.4): this record's position among evidence records alone, contiguous and never restarted, not even by compaction. */
  readonly evidenceSeq: number;
  /** The `hash` of the previous evidence record, method name included; after a switch it still carries the old tag, as `prev` does. The sink receives only evidence records, so this is the chain it can verify by itself. All-zero only on the deployment's very first record, as for `prev`. */
  readonly evidencePrev: Digest;
  /** Covers every field, both links and method names included, so a method name can't be swapped without breaking either chain (19-FORMAT-DRAFT §2.4). */
  readonly hash: Digest;
}

/**
 * How a caller record names the tool (19-FORMAT-DRAFT §3.2). A reader tells a hashed name from a real one only by
 * `toolBytes`, never by the name's text, because tool names may contain colons.
 *
 * - the name itself, at most `PERSISTED_LIMITS.toolNameBytes` (128) UTF-8 bytes;
 * - an over-long or unknown name: its keyed hash under the content key, and its UTF-8 byte length (ADR-001 §4.6);
 * - `null`, only on a `denied` record: a message refused before it was parsed (the raw scan; D-19-41, carry C6).
 */
export type ToolRef =
  | { readonly tool: string; readonly toolBytes?: never }
  | { readonly tool: KeyedDigest; readonly toolBytes: number }
  | { readonly tool: null; readonly toolBytes?: never; readonly phase: 'denied' };

/** A decision about someone's request (19-FORMAT-DRAFT §3.2). */
export type CallerEvidenceRecord = EvidenceBase & {
  readonly phase: CallerEvidencePhase;
  /** Pseudonymous (QA L-14): HMAC of the caller's quota key under the principal key, `hmac-sha384:<principal key ID>:<hex>` (board Q6b; §4). */
  readonly principalKey: KeyedDigest;
  /** The caller's role when decided, at most `PERSISTED_LIMITS.roleBytes` (64) bytes; null = no role (board Q6a). On `approval` and `dead_letter` records, the role of the hold's caller as stored with the hold; the approver's is `approval.approverRole`. */
  readonly role: string | null;
  readonly delegation?: readonly string[];
  /** Keyed hash of the canonical arguments under the content key. Null when there are none, or they never parsed. */
  readonly argHash: KeyedDigest | null;
  /** The arguments, only under the `'raw'` evidence profile (ADR-004 decision 7). */
  readonly args?: unknown;
  readonly outcome: Outcome;
  /** At most 16 rule IDs of at most 64 bytes. */
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Proxy mode: the upstream's configured ID; wrap mode: `'wrap'`; absent in build mode, and on records about no upstream tool (a plan's `declare_intent`, a hashed name). Added when the record is committed (D-19-39). */
  readonly upstream?: string;
  /** The facts the evidence profile discloses (ADR-004 decision 7): null under `'minimal'`; the rulebook's declared facts under `'facts'` and `'raw'`, or null on a record with none to give (a refusal before the arguments parsed, a plan). */
  readonly facts: Facts | null;
  /** On `approval` and `dead_letter` records, and on the `authorized` record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
} & ToolRef;

/** A gate record: about the gate, with no caller, tool, arguments, outcome or rules (19-FORMAT-DRAFT §3.4; D-19-41). */
export type GateEvidenceRecord = EvidenceBase &
  (
    | {
        /** The deployment's first record, a hash or key switch (startup only), or the first record of a compaction snapshot; also appended to the checkpoint store. */
        readonly phase: 'checkpoint';
        readonly reason: 'first' | 'switch' | 'restatement';
        readonly nextHash: HashSetting;
      }
    | {
        /** A torn tail repaired, an operator-accepted truncation, or decisions D9's watch branch couldn't record. */
        readonly phase: 'gap';
        readonly cause: 'torn_tail' | 'accepted_truncation' | 'unrecorded';
        readonly lastGoodSeq?: number;
        readonly discardedBytes?: number;
        readonly discarded?: { readonly fromSeq: number; readonly throughSeq: number };
        readonly quarantineFile?: string;
        /** `'unrecorded'`: a lower bound on unrecorded decisions (D9). */
        readonly gapCount?: number;
      }
    | {
        /** Compaction's kept file was deleted at the raw-data deadline while the checkpoint store was unreachable (ADR-001 §4.6, board decision 9). */
        readonly phase: 'alarm_gap';
        readonly unverifiable: { readonly fromSeq: number; readonly throughSeq: number };
      }
    | {
        /** The clock alarm changed (D-18-51), or an operator's reset (board Q8). */
        readonly phase: 'clock';
        readonly clock: ClockEvidence;
      }
  );

/** ADR-004's `EvidenceRecord` as the union its Consequences section asks for (19-FORMAT-DRAFT §3). Sinks receive these objects exactly. */
export type EvidenceRecord = CallerEvidenceRecord | GateEvidenceRecord;

// ── Evidence sinks and checkpoints (contracts draft §2.2 to §2.4) ─────────────

/**
 * One checkpoint in the checkpoint store (ADR-001 §4.5, ADR-004 decision 7).
 * The store keeps one chain of checkpoints per deployment: each names the one
 * before it, so the gate can extend the chain only from the latest, which it
 * reads and verifies its journal against at startup before it appends
 * anything (19-13).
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
  /** The setting for every record after `seq`: the new one on a switch announcement, otherwise the active one. Never weaker than the previous checkpoint's (decision 9). */
  readonly setting: HashSetting;
  readonly ts: number;
  /** Digest of the RFC 8785 canonical JSON of the checkpoint this one extends, in the method that checkpoint's `setting` names; null only on the deployment's first checkpoint. */
  readonly prev: Digest | null;
}

/**
 * Where tamper evidence comes from: a store the operator can't rewrite
 * (decision 7). Both calls are authenticated with the sink adapter's own
 * credentials and scoped to one deployment. A store that can only append
 * blindly doesn't qualify.
 *
 * @since v2.0 (Phase 19)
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
 * Where records end up. Core's durable local buffer (the journal) writes and
 * fsyncs each record before its decision takes effect; the drain sends them
 * to the sink asynchronously and records what the sink acknowledged. A sink
 * must tolerate replays of records it already acknowledged (idempotent by
 * `evidenceSeq`). It can verify the evidence-only chain (`evidenceSeq`,
 * `evidencePrev`) of what it holds by itself, with `verifyEvidenceChain`.
 *
 * **`ackedThroughSeq` is an `evidenceSeq`** (D-19-24): the highest one the
 * sink holds durably, after this batch. It never moves back: a lower answer
 * than an earlier one is ignored, and an answer above the batch's last
 * record counts as that record.
 *
 * `write` gets at most 1 MiB of records at a time, in `evidenceSeq` order and
 * contiguous after what the sink acknowledged. A call that takes longer than
 * `evidence.sinkTimeoutMs`, throws or rejects is a failure: the drain aborts
 * `signal` and sends the same records again later, with backoff.
 *
 * @since v2.0 (Phase 19)
 */
export interface EvidenceSink {
  readonly name: string;
  write(batch: readonly EvidenceRecord[], signal: AbortSignal): Promise<{ readonly ackedThroughSeq: number }>;
  /** Present only when the sink keeps checkpoints (decision 7). Without it there is no tamper evidence, and a switch isn't anchored outside. */
  readonly checkpoints?: CheckpointStore;
  close(): Promise<void>;
}
