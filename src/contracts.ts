/**
 * MCPack v2 identity contracts: the identity slice of the accepted interface contracts, ADR-004 v0
 * (`.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md`, section "Contracts (v0)").
 * Every declaration below is copied word for word from that block (D-17-12); test/contracts.test.ts fails if one drifts.
 * Types plus `as const` constants only; no runtime logic.
 * Any change here is an ADR-004 change, due at its one planned revision in Phase 20. The Phase 20 additions
 * (`RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS`) come from the signed contracts draft (§2.1 rule 8) and join
 * ADR-004 v1's block when it is written, as does `Principal.quotaKey`, renamed from v0's field (§8.1).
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

/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. `RESERVED_ARGS` are reserved on every tool, gated or not; a tool schema that declares one stops startup (ADR-003 §2). */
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
 * Over-long fact values become TruncatedFact. Engine output over the rule or score caps is an engine error (fail closed);
 * a deeper delegation chain or a longer subject refuses the token; a longer role name is a configuration error.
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
