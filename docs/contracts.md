# Adapter contracts (ADR-004 v1)

This page is ADR-004 v1: the contracts between MCPack 2.0 and the code you plug into it. It is for authors of a risk engine, an evidence sink or a checkpoint store, of an identity resolver, and of tools that read MCPack's evidence, events and metrics. It says what each interface is, what MCPack does with it, what it must do, and how far each part is promised to stay as it is.

- **The types** in the code blocks below are `src/contracts.ts`, word for word. That file is the source of truth, and a test (`test/contracts.test.ts`) fails when this page and the file differ. A block marked as declared elsewhere in `src/` is held to its own file the same way, whole or member by member.
- **The history** (v0 to v1, the reviews, the board's decisions) and the appendices are in the planning folder: [ADR-004 v1 history](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md) with Appendix A (where every change-log item went) and Appendix B (breaking changes on unreleased `main`), and [Appendix C](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md) (the amendments to ADR-001, ADR-002 and ADR-003).
- **What it replaces:** [ADR-004 v0](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md) (accepted 2026-12-05), which stays as the record of the first design.

## 0. Status, marks and version rules

**Status.** Accepted: the board signed the Phase 20 contracts draft, from which this page is written, on 2026-12-11. v1 is *published* once it is on `main`; the documentation site follows at the 2.0.0 release. Phase 21C may change only the parts marked **[PROVISIONAL]** (§0.4) before it freezes ADR-004 for 2.0.0.

### 0.1 Stability marks

| Mark | Meaning |
|---|---|
| **[PUBLIC, STABLE]** | Part of the 2.0.0 API or a format other software reads. After 2.0.0 it changes only in a major release. A minor release may add optional fields, new union members only where this page says readers must ignore unknown ones, and new exports |
| **[DOCUMENTED]** | Operators see and rely on it (message wording, file names, rule IDs and fact names), but software shouldn't parse its wording. A minor release may change it, with a CHANGELOG note, under the rules given per item |
| **[INTERNAL]** | May change without notice |
| **[PROVISIONAL]** | Phase 21C may change it before it freezes ADR-004 (§0.4) |

ADR-004 v0's `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` are **[INTERNAL]**: they are state records, and none is exported. The public views are `HoldView`, `PlanView` (the engine's) and `DeadLetterView`.

### 0.2 Version rules

- **The 2.x rule.** From 2.0.0, a [PUBLIC, STABLE] name, field, function, option, CLI command, flag or exit code is never renamed or removed in 2.x. A minor release may add optional fields and options, new exports and new CLI commands. "Optional" means a reader written for 2.0.0 works unchanged.
- **Format versions don't follow this ADR's revision.**
  - `v: 0` stays on `EvidenceRecord`, `HoldStatement`, `SignedAction`, `HoldEvent` and `Checkpoint`.
  - `MCPackMetrics.v` stays `1`.
  - The approver routes stay `/v0/`.
  - A format's `v` changes only on a breaking change to that format.
- **Unknown fields.**
  - Readers of evidence records, hold events and `metrics()` must ignore fields they don't know.
  - Readers of evidence records must also accept a phase they don't know (§9.1).
  - `Checkpoint` is the exception: it is closed (§9.6).

### 0.3 Where the contract lives

- This page holds the whole of v1. Its history and Appendices A–C stay in the planning folder (links above).
- `src/contracts.ts` is the source of truth for the types. Each type on this page is copied from it with its doc comment, and `test/contracts.test.ts` checks every block marked as a contract block against it.
- The [PUBLIC, STABLE] declarations that live elsewhere in `src/` are copied from their own files, with their doc comments, and the test checks them too: whole (the conformance suite's API, `ApproverClientOptions`, `ManifestToolEntry` and `manifestToolPins`, `readFileSinkRecords`) or, where v1 adds members to a larger interface, by member (`MCPackHandle.destroy`, `MCPackApproverListener.whenActive`, `MCPackMetrics`' `clock.recordsLost`, `duties`, `copy` and the `wouldDeny` and `wouldHold` counts, `ToolRule.meta`, and `MCPackHandlerContext`'s `meta` and `reportProgress`). `test/contracts-doc.test.ts` checks the rest of what the page states about Phase 21A (the check IDs, the fixed texts, the exported names and the rule IDs) and that each of Appendix B's B-21A items still has its anchor in the code. Other types (`HoldView`, the rest of `MCPackMetrics`) are named here and described, not copied: their declarations, with their doc comments, are in the package's type definitions.

### 0.4 Provisional parts

Phase 21 is built in three parts. Phase 21A (watch mode, the `_meta` rules, the single-owner check, holds from two engines, the `argHash` form) is built, and its parts are stated in the sections below. So are Phase 21B (remote tool servers, [proxy mode](proxy.md)) and, of Phase 21C, the response hook (§3.5) and sessions (§3.6). The rest of 21C isn't built. These parts are marked **[PROVISIONAL]**, and 21C may change them, and nothing else, before it freezes ADR-004:

1. **The cross-tool-rules adapter's** name and shape. 21C.
2. **The `toolError` flag** on `completed` records (§9.3): built in 21A, so the flag is set by origin, and still **[PROVISIONAL]** until 21C settles what `completed` carries.

Three items that stood here before 21A are settled by it:

- **Watch-mode evidence.** A watch record shows "enforce would have refused or held this" with `wouldBe` and `cumulativeSkipped` (§9.10). D9 refuses a call in watch mode as in enforce mode, so there is no watch-branch `gap` record (§9.8). Watch mode charges no quota (§9.10, `docs/watch-mode.md`).
- **The separate-OS-user check's report.** The check, its report lines, its writer-record field and its metric are in §13.4.
- **What a record's `argHash` covers.** One form for every record of a held call (§9.1).

The hook (§3.5), the session (§3.6) and the rulebook's data classes and session conditions (§3.6) are settled: their types are stated there and marked [PUBLIC, STABLE]. Sessions are per person (`userKey`).

The conformance suite is versioned (§14.1). Phase 21C raised its version to 2 when it added the checks for the response hook.

## 1. Contract map

| Contract | Mark | Where | Section |
|---|---|---|---|
| `Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `DelegationHop` | [PUBLIC, STABLE] | Types, `@llvs/mcpack` | §2 |
| The identity limits and the checks on principals | [PUBLIC, STABLE]; operator lines [DOCUMENTED] | `PERSISTED_LIMITS` (in `src/contracts.ts`, not exported; its values are part of the contract) | §2.3, §2.4 |
| `GateMode` | [PUBLIC, STABLE] | Type, `@llvs/mcpack` | §3 |
| `RiskEngine` and its types (`Outcome`, `Severity`, `RuleHit`, `Decision`, `CallContext`) | [PUBLIC, STABLE] | Types, `@llvs/mcpack` | §3 |
| The response hook: `ProjectedPart`, `ResultProjection`, `ResponseContext`, `ResponseOutput`, `RESPONSE_TIMEOUT_MS` | [PUBLIC, STABLE]; numbers of the limits [DOCUMENTED] | Types and a value, `@llvs/mcpack` | §3.5 |
| Sessions: `SessionView`, `UnscreenedMark`, `UnscreenedReason`, `SESSION_IDLE_MS` | [PUBLIC, STABLE]; numbers of names, the wait and its texts [DOCUMENTED] | Types and a value, `@llvs/mcpack` | §3.6 |
| Data classes and session conditions: `SessionCondition`, `ToolRule.dataClasses` | [PUBLIC, STABLE]; the startup refusals [DOCUMENTED] | Types, `@llvs/mcpack` | §3.6 |
| `RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS` | [PUBLIC, STABLE] | Values, `@llvs/mcpack` | §3.4 |
| `RESERVED_TOOLS`, `CallToolArguments`, reserved arguments, refusal texts | [PUBLIC, STABLE]; prose [DOCUMENTED] | `CallToolArguments` type, `@llvs/mcpack`; `RESERVED_TOOLS` in `src/contracts.ts` | §4 |
| `Limits`, `PlanView`, `PlanRequest`, `PlanContext` | [PUBLIC, STABLE] | Types, `@llvs/mcpack` | §5 |
| Holds, approvals and dead letters: `ApprovalQueue`, `HoldView`, `HoldStatement`, `SignedAction`, `DeadLetterView`, `ProofVerifier`, `CallerStatusCheck` and the types beside them | [PUBLIC, STABLE]; `Hold`, `Plan`, `PlanStatus`, `ApprovalGrant` [INTERNAL] | Types, `@llvs/mcpack`; [docs/approvals.md](approvals.md) | §6 |
| The approver API, `createApproverClient`, `MCPackApproverListener.whenActive` | [PUBLIC, STABLE] | `@llvs/mcpack`; routes `/v0/` | §7 |
| `HoldEvent`, `verifyHoldWebhook` | [PUBLIC, STABLE] | `@llvs/mcpack` | §8 |
| `EvidenceRecord` and its member types, `EvidenceWireRecord`, `UnknownPhaseRecord`, `isKnownEvidenceRecord` | [PUBLIC, STABLE]; rule IDs and fact names [DOCUMENTED] | Types and a function, `@llvs/mcpack` (`CALLER_PHASES`, `GATE_PHASES`, `EvidenceBase` and `ToolRef` are in `src/contracts.ts`) | §9.1–§9.3, §9.9 |
| `EvidenceSink`, `CheckpointStore`, `Checkpoint` | [PUBLIC, STABLE]; `Checkpoint` closed | Types, `@llvs/mcpack`; reference: `fileEvidenceSink` | §9.4–§9.6 |
| `verifyEvidenceChain`, `readFileSinkRecords` | [PUBLIC, STABLE] | `@llvs/mcpack` | §9.7, §15.4 |
| `HashAlg`, `Digest`, `KeyedDigest`, `HashSetting` | [PUBLIC, STABLE] | Types, `@llvs/mcpack` (`HASH_ALGS` in `src/contracts.ts`) | §10 |
| `StateStore` and the journal's storage | [INTERNAL] | Not exported | §11 |
| Configuration, the manifest, the key file | [PUBLIC, STABLE] | [docs/manifest.md](manifest.md), [docs/journal.md](journal.md), [docs/evidence.md](evidence.md) | §12 |
| `handle.metrics()` (`MCPackMetrics`), operator lines, CLI exit codes | Metrics and exit codes [PUBLIC, STABLE]; lines [DOCUMENTED] | `@llvs/mcpack`; `mcpack`, `mcpack-approve` | §13 |
| The conformance suite | [PUBLIC, STABLE] | `@llvs/mcpack/conformance` | §14 |
| `handle.destroy()`, `manifestToolPins`, `mcpack manifest pins`, `mcpack keys init` | [PUBLIC, STABLE] | `@llvs/mcpack`; `mcpack` | §15 |
| The caller `_meta` limits | [PUBLIC, STABLE] | `META_LIMITS` (in `src/contracts.ts`, not exported; its values are part of the contract) | §15.5 |
| The caller's _meta: which keys pass, the per-tool allow-list `MetaKeyRule`, the progress relay, a result's _meta, `MetaEvidence` | [PUBLIC, STABLE] | Types, `@llvs/mcpack` | §4.5, §9.1 |
| Watch mode: `WouldBeStage`, and the wouldBe and cumulativeSkipped record fields | [PUBLIC, STABLE] | Types, `@llvs/mcpack` | §9.10 |
| `EnforceConfig`, the single-owner check and the mode across copies | [PUBLIC, STABLE]; report lines [DOCUMENTED] | Type, `@llvs/mcpack`; `mcpack enforce check` | §13.4, §13.5 |

## 2. Identity

MCPack verifies callers; it never issues identity. Over HTTP a caller presents a bearer token, which a verifier checks and maps to a `Principal`. On stdio, MCPack serves a configured static principal. A custom `identity.resolver` may replace the mapping. The token never reaches handlers, wrapped servers or analytics.

<!-- contract -->
```ts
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
```

### 2.1 Where principals come from

- **Made by MCPack:** its token mapping's principals, and the static principal (`identity.static`, and `config.developerApprover.principal`).
- **From outside:**
  - a custom `identity.resolver`;
  - a principal handed to `createGate` directly;
  - `handle.approvals` (approvers and operators);
  - the approver endpoint.

Every principal from outside goes through one check (§2.3) before anything reads it.

### 2.2 `quotaKey`

`Principal.quotaKey` (ADR-004 v0 called it `budgetKey`) is `JSON.stringify([issuer, tenant, subject, clientId])`. Plans and quotas key on it.

- **The rename changed no value.** No stored digest, pseudonym (`principalKey`), MAC or state key changes.
- **Read fallback.** A sealed request written before the rename names `budgetKey`. Each reader of a sealed principal takes a principal with `budgetKey` and no `quotaKey` as `quotaKey`. Writers write `quotaKey` only. The readers are the opener of a held call's sealed request (the run on approval, a dead letter's re-dispatch and views, `HoldView`), the opener of a plan hold's request, and a principal-key switch.
- **The check on read.** The two openers put the stored principal through §2.3's check: copy, check, deep-freeze. A principal sealed earlier that is over the limits fails it, and its request counts as unreadable. That fails closed:
  - approving the hold ends it with `hold.request_unreadable`, and nothing runs;
  - a dead letter's re-dispatch records the same refusal and runs nothing; the dead letter stays for an operator to settle;
  - `HoldView` and `DeadLetterView` show the hold without its request, as for any request that doesn't open;
  - a plan hold's request reads as missing.
  A principal-key switch reads only the key, to recompute the pseudonym, and runs nothing, so it doesn't apply the check.
- **No fallback for custom resolvers.** A resolver that returns `budgetKey` is refused like any malformed principal.
- "Budget" stays only where it means a latency budget (`fsyncBudgetCeilingMs`, `metrics().journal.fsyncProbe.budgetMs`).

### 2.3 The identity limits **[PUBLIC, STABLE]**

The limits are in `PERSISTED_LIMITS` (§2.4), so a resolver's author can read them: `principalScopes` (128), `scopeBytes` (256), `principalScopesBytes` (4,096), `issuerBytes` (2,048), `tenantBytes` (289), `principalKeyBytes` (2,048), `principalClaims` (64) and `claimNameBytes` (256), with `delegationHops` (8) and `subjectBytes` (256). Claim values keep `subjectBytes` (256).

**The check on principals from outside.** MCPack handles each one the same way:

1. **Deep-copy** the principal's own fields; unknown fields are dropped.
2. **Check the copy** against every identity limit:
   - `kind` is `verified` or `static`;
   - `issuer` is non-empty and at most `issuerBytes` (2,048 bytes);
   - `subject` is non-empty and at most `subjectBytes` (256);
   - `tenant`, when present, is at most `tenantBytes` (289), the longest canonical tenant MCPack makes;
   - `clientId`, when present, is at most 256 bytes;
   - `quotaKey` and `userKey` are non-empty and at most `principalKeyBytes` (2,048);
   - `scopes` holds own string elements, with no holes, and meets the three scope limits;
   - `delegation` holds at most `delegationHops` (8) hop objects `{ subject, issuer? }`, own elements with no holes. Each `subject`, and `issuer` when present, is a non-empty string of at most 256 bytes;
   - `claims`, when present, has at most `principalClaims` (64) keys of at most `claimNameBytes` (256) each. Values are strings of at most 256 bytes, finite numbers or booleans: canonical JSON can't hold `NaN` or `Infinity`;
   - `tokenExpiresAt`, when present, is a finite number;
   - no string anywhere has a lone surrogate.
3. **Deep-freeze the copy** and use only the copy.

**The cache.** MCPack caches only principals it made itself: its token mapping's, the static principal and its checked copies, in a `WeakSet`. Any other object is checked and copied each time it enters. A shallow-frozen object with a mutable `scopes` array therefore can't pass once and change afterwards.

**MCPack's own principals** are held to the same limits, because a sealed principal is checked again when its held call runs (§2.2):

- **The token mapping** refuses a token whose principal would be over one (401, the operator line below). It checks the scope limits right after its lone-surrogate check.
- **The static principal's startup check** refuses one, as a startup error. That check covers `identity.static` and `config.developerApprover.principal`.
- **What can still go over:** the two keys, which both hold the issuer. Configuration doesn't limit an issuer URL's length.
  - `quotaKey` is the JSON of `[issuer, tenant, subject, clientId]`: the issuer's bytes plus at most 814 (a 289-byte tenant, a 256-byte subject, a 256-byte client ID and 13 bytes of JSON). So with an issuer URL of 1,235 bytes or more, a token whose tenant, subject and client ID are long enough is refused (1,492 bytes or more for an issuer whose tenant is its namespace, at most 32 bytes). With an issuer URL over 2,048 bytes, every token is refused.
  - `userKey` is the JSON of `[issuer, person]`, which adds at most 263 bytes, so `quotaKey` reaches the limit first.
  - JSON escaping lowers these figures: a control character takes six bytes, and `"` or `\` takes two.
- **The claims allowlist.** More than 64 names in `identity.issuers[].claims`, or a name over 256 bytes or with a lone surrogate, is a startup error, since every token carrying them would otherwise be refused.

**Refusal.** A principal over a limit is refused, never cut down:

| Where | What happens |
|---|---|
| The MCP endpoint over HTTP | The 401 `invalid_token`, with the one fixed text "The access token is invalid." Nothing on the wire names the limit |
| The approver endpoint | Its 401 `invalid_token` |
| `handle.approvals` | As an unusable principal: `list` and `deadLetters` return nothing, `get` and `deadLetter` return undefined, and `decide` and `act` are refused |
| `createGate` | As an unusable principal: the call is refused |
| stdio | It never calls a resolver. It serves the static principal from configuration, which has no scopes and whose strings are bounded at startup: issuer, subject and clientId at most 256 bytes, a canonical tenant of at most 289 bytes, userKey at most 1,024 bytes, no lone surrogate, and the derived `quotaKey` at most 2,048 bytes |

**Operator lines [DOCUMENTED]**, each at most once per process per source. The issuer comes from the configured trusted issuers, not from caller text, and it is display-escaped:

```
MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (PERSISTED_LIMITS; most often its scopes: more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON; or a long issuer URL, with which the token's tenant, subject and client ID take quotaKey over 2,048 bytes). Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).
MCPack: <the identity resolver | a caller of handle.approvals | a caller of createGate> gave a principal over MCPack's identity limits; it was refused.
```

**What the scope limits don't do.** They bound the stored size of a principal's scopes. They don't by themselves guarantee that a call can be held:

- `heldRequestBytes` (8 KiB) caps the canonical `{ tool, args }`, and `heldPrincipalBytes` (2,048) the principal's JSON on a held call.
- The sealed request holds the principal, the tool, the arguments, salts, digests, the idempotency key and the plan handle. It is checked after sealing against `recordBytes` (16 KiB). Sealing is AES-GCM output in base64url, so it grows by about a third.
- **What can be held (Phase 21).** Admission now measures the records a call would write at their exact sizes, where it used to assume a worst case (§2.4, "Fitting a record"). So an ordinary principal's call can be held up to the `heldRequestBytes` bound (8 KiB). A principal of more than `PERSISTED_LIMITS.heldPrincipalBytes` (2,048 bytes of JSON) is refused, for any arguments, with `hold.request_too_large`. Every call within the bound can be held for any principal within that cap: the measured room for a principal of 2,048 bytes is 1,230 record bytes to spare. A call refused for size says `record_too_large` or `hold.request_too_large`, never a part of a record.
- **Startup checks the tool's own names.** A tool whose role names make a hold of it too big for the record limit stops startup (§2.4, "Hold limits").

### 2.4 `PERSISTED_LIMITS`

Every limit on what MCPack stores, in one constant. Engine output over the rule or score caps is cut to them (§3.3 rule 6).

<!-- contract -->
```ts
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
```

#### Fitting a record **[PUBLIC, STABLE]**

A caller record is at most `recordBytes` (16,384, inclusive), measured as the journal writer measures it (with the store's upstream stamp and the evidence profile applied). A record that fits as built is written as built. Otherwise MCPack cuts fields in a fixed order, stopping as soon as the record fits, and says what it cut in the record's `cut` (§9.1):

| Step | What is cut |
|---|---|
| 1 | `meta.values` and `meta.redacted` |
| 2 | `meta.wouldDrop` |
| 3 | `meta.received`, emptied (`meta.truncated` stays) |
| 4 | `scores` past the first four names in sorted order |
| 5 | the rest of `scores` |
| 6 | `args` |
| 7 | `rulesFired` past its first four |

- **Which steps.** An enforce-mode `authorized` or `held` record uses steps 1 to 5. A `denied` record and a watch-mode `authorized` record use steps 1 to 7. A refused plan's record uses step 6 only.
- **A step with nothing to cut is skipped,** so `cut` names only what was lost. It holds `'args'`, `'meta'`, `'rulesFired'` or `'scores'`, sorted; an open set.
- **Never cut:** the record's own fields, `facts`, `toolError`, the deciding rule (first in `rulesFired`), and `meta.dropped`, `meta.hash` and `meta.truncated`.
- **A record that still doesn't fit** after its last step is refused `record_too_large`; nothing is written in part. A call is never refused for a size it could have been fitted to.

**Hold limits.** A call that would be held is checked before the hold is made:

- At most 16 distinct rules in the holders' union (`PERSISTED_LIMITS.rulesFired`), counted on each engine's full list before its own cap of 16: else `hold.too_many_rules`.
- The held request (`{ tool, args }`) at most `heldRequestBytes`, and the principal at most `heldPrincipalBytes`: else `hold.request_too_large`.
- Each record the hold will write, at its largest (`held`, and the run's `authorized`), fits `recordBytes`: else `record_too_large`.
- **At startup,** a tool that can be held whose role names could make such a hold too big for the record limit stops startup: `MCPack: config.rulebook.tools["<tool>"]: a hold of this tool might not fit the journal's record limit (<n> bytes at its largest); shorten its role names or list fewer alsoApprovedBy roles.`
- A configured `riskEngine`'s `name` and `version` are each 1 to 64 UTF-8 bytes (a startup error otherwise). A dead letter's `executionId` matches `/^[A-Za-z0-9_-]{1,64}$/`.

## 3. The pipeline and the risk engine

Every `tools/call`, direct or through `call_tool`, runs ADR-003 §1's nine stages in order, and the first refusal decides. Refusals are fixed texts with a fresh decision ID (§4.2). A risk engine's `evaluateCall` runs only for a call that passed the role check, the static hard rules and the plan checks (rule 11 below); its response hook runs on the answers §3.5 names. With a rulebook and no configured engine, the built-in rule engine runs; it is the reference engine of the conformance suite (§14).

<!-- contract -->
```ts
export type GateMode = 'enforce' | 'watch';
```

### 3.1 The engine's types **[PUBLIC, STABLE]**

`CallContext.principal` carries `quotaKey` (§2.2). Where ADR-004 v0 differs from these types (`Limits.measure`, `CallContext.target[]`, `usedInWindow`), v1 is the code. The views an engine reads about plans are in §5.

<!-- contract -->
```ts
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
```

### 3.2 What core does with an engine

- **Time limit: 5,000 ms** (`DEFAULT_ENGINE_TIMEOUT_MS`; not configurable in 2.0). At the limit, core aborts `signal`, ignores any later answer, and records the decision as `deny` with rule `engine.timeout` (severity `critical`).
- **Failures.** A throw, a rejected promise, or output that isn't well-formed (rule 4) is a `deny` with rule `engine.error`.
- **A run on approval** evaluates the stored request again, with a new `decisionId` and a later `now`:
  - `allow` lets the run go ahead;
  - `deny` ends the hold (`rules_changed`, rule `rules.deny`);
  - `hold` must fire exactly the recorded rule IDs and approver role, or the hold ends (`rules.other_hold`);
  - an engine failure (`engine.timeout`, `engine.error`) refuses that decision (`approval.engine_unavailable`) and leaves the hold pending.

### 3.3 The behaviour an engine must meet

1. **Deterministic.**
   - The same context gives the same `outcome`, `scores`, `rulesFired` and `hold`.
   - Changing only `decisionId` changes none of them. Changing only `now` changes none of them, unless the engine documents a time rule.
   - An engine must not read the wall clock (`Date.now`, `new Date()`) or keep state between calls that changes a decision. It may read `ctx.now`.
   - Why it matters: a run on approval evaluates the stored request again (§3.2).
2. **Read-only input.** An engine must not change the context. Core may pass deep-frozen objects; the suite does (§14.4 D1).
3. **Time limit: 5,000 ms** (§3.2). An engine should stop work when `signal` aborts. The limit is cooperative: the engine runs in the gate's process, and code that never yields holds the whole gate, its timers and its shutdown, until it returns. A listener on `signal` must not throw or reject: Node ends the process, as for any uncaught error of the engine's own code. The same holds for the response hook (§3.5).
4. **Throws and malformed output fail closed** (`engine.error`). Well-formed means:
   - `outcome` is `allow`, `deny` or `hold`.
   - `rulesFired` is an array of `{ id, severity?, detail? }`:
     - `id`: 1–64 UTF-8 bytes, no lone surrogate, not reserved (§3.4);
     - `severity`: `low`, `medium`, `high` or `critical`;
     - `detail`: a string of at most 1,024 UTF-8 bytes, no lone surrogate.
   - `scores` is an object of finite numbers, keyed by strings of 1–64 UTF-8 bytes with no lone surrogate.
   - With `outcome: 'hold'`, `hold` is absent or an object (`null` isn't):
     - `hold.approverRole`, when given, is a role in `config.roles` (so at most 64 bytes), the same rule as a rulebook's `hold.approverRole`. With `allowAll`, there is no such role. The suite checks membership only when it is given the roles (§14.3);
     - `hold.reason`, when given, is a string of at most 256 UTF-8 bytes, no lone surrogate.
   - Each field is read once, so getters can't change an answer after the check.
5. **`critical` never allows.** An `allow` with any `critical` hit is recorded as `deny`.
6. **Caps.**
   - Core keeps the first 16 rules in the engine's order. When a `critical` hit would fall past the 16th, core keeps every critical hit first, then the others in order, up to 16.
   - Core keeps the first 16 scores in sorted key order. The rest are dropped.
   - When an engine's output is cut, core logs one operator line per engine `name@version` per process **[DOCUMENTED]**. The name and version are display-escaped. Core remembers at most 64 engine versions; after that it logs nothing more, so an engine whose version changes on every call can't grow memory:

     ```
     MCPack: risk engine "<name>@<version>" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.
     ```

7. **Core owns the record.** Core writes its own `decisionId`, `policyHash` and `engine { name, version }` into the decision, whatever the engine returns.
8. **Reserved rule IDs** (§3.4).
9. **`detail` and `hold.reason` are dropped in 2.0.** Neither reaches evidence nor the wire: caller records carry rule IDs only. Their caps keep a later release free to store them.
10. **`evaluatePlan` is optional.** Without it, a plan passes the engine. With it, the same rules apply.
11. **`evaluateCall` runs only for a call that passed** the role check, the static hard rules and the plan checks (ADR-003 §1). The response hook runs on every answer §3.5 names.

### 3.4 Reserved rule IDs **[PUBLIC, STABLE]**

Core's own rule IDs sit under fixed prefixes, so evidence can tell them from an engine's. A configured engine's rule ID is malformed (`engine.error`) when:

- it equals an entry of `RESERVED_RULE_PREFIXES`, or starts with an entry followed by `.`;
- or it equals an entry of `RESERVED_RULE_IDS`, core's rule IDs without a prefix (today only `record_too_large`).

<!-- contract -->
```ts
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
```

- `call_tool` is its own prefix: core writes `call_tool.shape`, and neither `call` nor `tool` matches it.
- `watch`, `response` and `session` are reserved for Phase 21's watch mode, response hook and sessions. Core writes `response.timeout`, `response.error` and `response.skipped` (§3.5), and no ID under the other two: a watch record says what enforce mode would have done in `wouldBe` (§9.10), with no `watch.*` rule ID.
- **How the lists change.** From 2.0.0 entries are only added, never removed. Core puts a new rule ID under an existing prefix where it can. A new prefix is named in the CHANGELOG, because an engine rule ID under it becomes malformed.
- **Put your engine's rule IDs under a prefix of your own,** such as its name.
- **The built-in rule engine** is core's own and isn't checked.
- **Rulebook IDs.** A rulebook condition ID (`denyIf`, `hold.when`) or rolling-cap ID under a reserved prefix, equal to one, or equal to a reserved ID is a startup error. The check changes rulebook validation, not the policy hash of any valid rulebook.

### 3.5 The response hook **[PUBLIC, STABLE]**

A risk engine with `evaluateResponse` (a detector) looks at a tool's answer after the call ran. It can only raise a score.

<!-- contract -->
```ts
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
```

**At startup** MCPack keeps `evaluateResponse` with the engine. Anything but a function there is refused. An engine that gains the hook needs a new `version`, as for any change of behaviour.

**The copy.** MCPack takes one plain JSON copy of the answer, after its `_meta` was filtered (§4.5): what `JSON.parse(JSON.stringify(answer))` gives. That copy is what is checked, stored and returned, so a handler can't change an answer after its check. An answer that can't be copied (a cycle, a getter that throws, a `BigInt`) is marked `response_error` and goes on as before, unchecked.

**The projection** is built from the copy, once, and deep-frozen. The order, what is counted and how a cut is made are **[PUBLIC, STABLE]**. The numbers are **[DOCUMENTED]**: 2.x may raise them, never lower them.

- **Order:** the first 64 parts of `content`, then `structuredContent`, then `_meta`. A part's `type` is kept when it is 1 to 32 characters of `[a-z0-9_-]` (otherwise it is `unknown`), a `mimeType` up to 128 bytes, a `uri` up to 1,024.
- **The budget is 65,536 bytes in all.** Counted: the UTF-8 bytes of every text, `mimeType`, `uri`, key and string kept, and 8 for every number, boolean, `null`, object and array. When it is spent, nothing more is added.
- **Text** is cut to 8,192 bytes, or to what is left of the budget, between code points. A lone surrogate becomes U+FFFD first.
- **In `structured` and `meta`:** at most 8 levels and 4,096 values together; a string is cut at 8,192 bytes; a member whose key is over 1,024 bytes is left out; a value past the 8th level is left out with its key. Members and items come in their own order, so a cut array or object is a prefix. Objects have no prototype.
- **Bounded:** after the copy, MCPack counts before it visits. It never reads a part, member or item past a limit. JavaScript collects an object's keys once when a loop over them starts, which costs less than the copy did.
- **Base64 size:** `floor(length × 3 / 4)`, less one for each `=` among the last two characters. Exact for well-formed data without white space, an estimate otherwise.
- **`truncated` is false only when the projection shows everything the answer holds.** Anything cut or left out sets it. It isn't a mark on the session: the engine sees it and decides.

**How a cut is made.**

- **Order inside a part:** `text`, then `mimeType`, then `uri`. A part itself costs nothing, and neither do `type` and `bytes`.
- **The first thing that doesn't fit the budget ends the projection,** later parts, `structured` and `meta` included, so what was added is a prefix. A budget of exactly 0 is spent: even an empty part is left out.
- **Too long for its own limit** (a `mimeType`, a `uri` or a key) is another matter: it is left out, `truncated` is set, and the projection goes on.
- **Levels and values:** `structured` and `meta` are each level 1 and count as values. A number or string inside a level-8 object is level 9, so it is left out.
- **Keys** are cleaned like text: a lone surrogate becomes U+FFFD. Of two keys that are then equal, the first stays. A member that is skipped (its key is too long, or equals an earlier one) still counts as one of the 4,096 values.
- **What sets `truncated` for a part:** anything it holds that the projection doesn't show. A member it has no field for sets it, so every link does (it has a `name`), as do `annotations` and a part's `_meta`. So does the data of an image or audio, or a resource's `blob`, when it isn't empty: its size is shown, its bytes are not. A resource whose `text` isn't a string shows 0 bytes even if it also has a `blob`, and sets it.
- **Not marked:** a lone surrogate shown as U+FFFD doesn't set `truncated`.
- **The answer's own members:** an `isError` that is there and isn't a boolean is shown as `false` and sets `truncated`. An `_meta` that isn't an object is left out and sets it.
- **An answer whose JSON form has no `content` array** counts as one that can't be copied.

**Running it.**

- `RESPONSE_TIMEOUT_MS` is measured on the steady clock until the output has been read and checked. Then MCPack aborts `signal` and ignores a later answer. It isn't configurable in 2.0, and it is cooperative (§3.3 rule 3).
- **The output is checked** as §3.3 rule 4 checks a decision, with three differences: a score below 0 is malformed; `outcome` or `hold` present is malformed; more than 256 rules or 256 scores is malformed (**[DOCUMENTED]** numbers). A hit's `severity` is checked and has no effect. An `outcome` or `hold` that is `undefined` counts as absent.
- A very large answer holds the gate's thread too, while it is copied and projected, as detector code does. So it can make other answers' checks end as `response_timeout`.
- A listener on `signal` must not throw or reject: Node ends the process (§3.3 rule 3).
- **It never blocks the answer:**

| What happened | The answer | The session | Rule ID |
|---|---|---|---|
| It answered | As the tool sent it | Scores by maximum | Its own IDs |
| No answer in time | The same | Marked `response_timeout` | `response.timeout` |
| It threw, its output is malformed, or the answer couldn't be copied | The same | Marked `response_error` | `response.error` |
| Not run: watch mode forwarded a call that enforce mode would have stopped before the engine | The same | Marked `response_skipped` | `response.skipped` |

**Which answers it checks:** every answer of a tool that somebody can receive, once. An answer MCPack made itself is recognised by identity, never by its text.

| Answer | Checked |
|---|---|
| A direct call's, returned to the caller, in enforce or watch mode | Yes |
| A run on approval's, or an operator's run again, when it will be stored for collection: a success (for a tool with side effects also a late one), or an error of a tool with `sideEffects: 'none'` | Yes, before it is sealed |
| Of these: a build-mode handler that throws, a tool's own `isError` answer, an upstream's error message | Yes. It is the tool's, and can carry data |
| A direct call's answer after its time limit | No. It goes to nobody |
| A run's answer that is never handed out: an error of a tool with side effects (the hold is `uncertain`), a late one of a tool with `sideEffects: 'none'` (its run already failed), any answer of an earlier run once the call was run again, or any after an operator settled the run as done | No |
| A stored answer handed out | No. It was checked before it was stored |
| A time limit, a lost connection, a call never sent, an unknown outcome, an HTTP refusal | No, and nothing is marked: no data came back |
| An answer withheld because it repeated MCPack's credential | No, and nothing is marked: the agent gets MCPack's fixed text |
| `search_tools`, `declare_intent`, refusals, hold texts; progress reports, which carry numbers only (§4.5) | No |

The hook runs once, before the first try to record the answer. Its context is the one the engine got for this call, with `session` read again when the answer came; a run on approval gives the context of its re-check. In watch mode the hook runs for a call that reached the engine; every earlier exit that watch mode forwards is `response_skipped`.

### 3.6 Sessions **[PUBLIC, STABLE]**

**One session per person** (`userKey`, §2), shared by every agent, client and copy of one deployment that acts for them. It is in use when the rulebook labels tools with data classes or has a session condition, or when the engine has `evaluateResponse`. Otherwise nothing is read, written or built, and `ctx.session` is absent.

<!-- contract -->
```ts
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
```

- **It ends 24 hours, and up to one more minute, after its last activity** on the gate's clock. The minute is there because activity is only written when the stored time is more than 60 seconds old. The next activity starts an empty session. There is no reset, and no setting in 2.0.
- **After a clock reset** (`mcpack journal clock-reset`) no session, mark or stored answer lasts longer than it could from the time of the request. That holds for a second request with an earlier time too: what the first one lowered is lowered again, so no stored answer outlives its session.
- **A stored record that isn't one MCPack writes** (damaged, or edited by hand) refuses its person's calls. When it hasn't changed for 24 hours and a minute, the sweep deletes it, as it does an ended session. The operator gets a line, without a name. At startup it counts as a live session of its principal key when that key is loaded; otherwise the line says how many such records there are.
- **Activity** is a tool's dispatch, the record of an answer the session has something to remember about, and the hand-out of a stored answer. Each joins the tool and its data classes to the session, and starts a new one if the old one ended. A refused call isn't activity.
- **The same in watch and enforce mode.** What watch mode recorded still counts after a change to enforce.
- **The view is frozen at every depth** and leaves out the call being judged. `PlanContext` has none.
- **A mark lasts 48 hours, and up to one more minute,** from the latest such answer, or until the session ends, if that is sooner **[DOCUMENTED]**. The minute is there because a mark's end is only written again when it would gain more than 60 seconds.
- **Limits [DOCUMENTED]** (2.x may raise them, never lower them): at most 64 tools, 32 data classes and 16 scores. Each kind also has its own byte share of the stored record, so long names can fill it sooner. Nothing is ever dropped: a name that doesn't fit sets its `full` flag. Tools join as dispatched, data classes in sorted order. Scores already kept are raised first; then new names above 0 join, the highest score first, equal ones by name. A 0 isn't stored and sets no flag.

**The order: on disk before anybody gets it.** A tool joins the session before it runs. When there is something to remember about an answer, nobody gets the answer until it is on disk:

- a direct call to an engine with the hook: every answer §3.5 checks, and every skipped one;
- a direct call without the hook: only when the answer comes more than one hour after its dispatch;
- a run on approval whose answer will be stored: always.

**The wait [DOCUMENTED]** is at most 10 seconds. After it, or when the record can't be written, the caller gets this text with `isError: true`, while MCPack goes on trying to write the record:

> `The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown. Don't call the tool again: what it does may already be done. Ask the operator. (decision <id>)`

For a tool with `sideEffects: 'none'`, from the second sentence on: `This tool changes nothing, so you can call it again later. (decision <id>)`

**Runs on approval** are judged with the session as it is then, so an approval can end because the person's session got worse while it waited. An operator's run again (`redispatch`, §6) is judged the same way and counts what its own earlier run added, so a rule on a data class that the tool itself reaches can refuse it (`rules_changed`): settle the dead letter. The agent's next call meets the same rule: with the rule in `hold.when` it is held and runs once approved, with `denyIf` it is refused until the session ends. Collecting a run's stored result adds the tool to the person's session again, also when that result is a text of MCPack's own (`Not run: …`, or that the tool did not answer): that only ever makes a rule stricter.

**Calls at the same moment.** A direct call is judged before its tool joins. So two direct calls of one person at the same moment can both run, even when each tool's rule refuses it once the other has run; so can a direct call beside a run on approval. What a rule must keep apart for certain needs a hold on both tools that doesn't depend on the session, beside the session rule: a run on approval starts only while the session is as its checks read it. A call can also be refused, or marked in watch mode, because of another call's tool whose record is still on its way to the disk and never gets there. It isn't judged again: that only ever makes a rule stricter.

**Groups of agents [DOCUMENTED].** Give each agent its own identity, so each has its own role, and give the agents of one job or owner one `userKey` through a person resolver, so that what one reads and another sends is one session. The cost: one agent's unchecked answer or high score counts for the whole group. Agents with different `userKey`s share nothing.

#### Data classes and session conditions **[PUBLIC, STABLE]**

A tool's rule says what its answers carry, and `denyIf` and `hold.when` can act on what the person's session holds:

```js
tools: {
  read_customer: { needsPlan: false, sideEffects: 'none', dataClasses: ['pii'] },
  send_email: {
    needsPlan: false,
    effect: 'sends an email',
    hold: { approverRole: 'privacy', when: [{ id: 'after_pii', session: 'reached', dataClass: 'pii' }] },
  },
  delete_account: { needsPlan: true, denyIf: [{ id: 'after_bad_answer', session: 'unscreened' }] },
}
```

<!-- contract: elsewhere -->
```ts
/**
 * A condition on the person's session, in `denyIf` and `hold.when` beside argument conditions. `session` names its kind,
 * and later versions may add kinds. @since v2.0 (Phase 21)
 */
export type SessionCondition =
  /** An earlier call reached this data class, or the session's set of classes is full. */
  | { readonly id: string; readonly session: 'reached'; readonly dataClass: string }
  /** An earlier answer wasn't checked, for any reason, and its mark hasn't ended. */
  | { readonly id: string; readonly session: 'unscreened' };
```

<!-- contract: ToolRule members: denyIf dataClasses -->
```ts
interface ToolRule {
  /** Argument hard rules (stage 7), generic refusal; at most 16. */
  readonly denyIf?: readonly (Condition | SessionCondition)[];
  /** What this tool's answers carry: labels (docs/contracts.md §3.6). Dispatching the tool adds them to the person's session. @since v2.0 (Phase 21) */
  readonly dataClasses?: readonly string[];
}
```

<!-- contract: HoldRule members: when -->
```ts
interface HoldRule {
  /** Any match holds (OR with the threshold); at most 16. */
  readonly when?: readonly (Condition | SessionCondition)[];
}
```

- **A hit** in `denyIf` is `critical`, in `hold.when` `high`, as for argument conditions. A hold still needs an `effect`, and a session condition in `when` is enough for it. The limit of 16 conditions per list and unique IDs per tool apply.
- **`reached`** holds when an earlier call reached the class, and also when the session's set of classes is full. **`unscreened`** holds while a mark hasn't ended; no `full` flag affects it.
- **Both look at earlier calls only.** A call doesn't see its own tool's labels or its own answer. An operator's run again is a later run: it sees what the call's own earlier run added.
- **A label counts from the configuration that has it,** and so does a hook. Labelling a tool today says nothing about its answers from yesterday, or from a copy still finishing under the old configuration.
- **`dataClasses` is sorted** in the normalised rulebook and absent when not given, so a rulebook without the new keys has the same policy hash as before.

Startup refusals **[DOCUMENTED]** (2.x may raise the numbers, never lower them). `<path>` is the entry's place in the rulebook.

| Text after `MCPack: ` | When |
|---|---|
| `<path>.dataClasses must be 1 to 8 different labels, each 1 to 64 characters of a-z, 0-9, "_", "." and "-", starting with a letter or a digit` | A bad list |
| `the rulebook names <n> data classes; at most 32 are allowed` | Too many in all |
| `<path>.session must be "reached" or "unscreened"` | Another kind |
| `<path> must have exactly the keys id, session and dataClass` (for `unscreened`: `id and session`) | A key missing or too many, an argument condition's keys included |
| `<path>.dataClass is "<label>", which no tool's dataClasses lists` | A typo would never fire |

One warning, not a refusal, since marks may still stand from before: `MCPack: warning: <path> can't fire for new answers: the risk engine has no evaluateResponse.` For an `unscreened` condition without the hook.

## 4. The wire surface

### 4.1 Reserved tools and arguments

`tools/list` returns the standard surface: `search_tools`, `declare_intent` and `call_tool`. `call_tool` goes through the same call path as a direct call. No configured or wrapped tool may take one of these names: startup refuses it.

**Names in proxy mode.** A tool server's tool is named `<id>.<name>`: the server's ID in `config.upstreams`, a dot, and the name as the server lists it, also when there is only one server. An ID has no dot, so the first dot always ends it: a tool that the server `files` calls `files.read` is `files.files.read`. This full name is the tool's name wherever this document names a tool: what the agent finds and calls, roles, the rulebook, plans, holds and their statements, evidence `tool`, sessions, what the risk engine gets, analytics, operator lines and the text of a failed call. Two places have the server's own name instead: a manifest pin's `name`, beside its `upstream` (§15.2), and the call the server receives. A call by the name without the ID gets `Unknown tool: <name>`, like any unknown name. So whatever a server calls a tool, it can't take a name that another server's rule or role has, nor one of the three above. An operator's own tool beside the servers (`config.tools`) keeps its name, which has no dot, so the name alone says where a tool comes from: startup refuses one with a dot.

**`'<id>.*'` in a role's `tools`** (also in a v1 list), in proxy mode, means every tool that the server `<id>` listed at startup, no more and no less. MCPack replaces it with those full names when it copies the roles at startup, so it grants sight and calls only as that list of names would, inheritance included, and a rulebook still needs an entry for every tool. Only the exact form counts: a configured server's `id`, a dot, a star. Startup refuses any other `*` in a role, naming the role and the entry: an ID that isn't a configured server (`local` and `wrap` are not), this form in build or wrap mode, and `*` anywhere else in a name or `inherits`. The configuration fingerprint holds the entry as written. A later start takes the tools the server lists then; a manifest pins them.

A role that names a tool nobody has is not refused. In proxy mode each such role gets one operator line at every start (§13.2).

<!-- contract -->
```ts
/** Reserved names. `RESERVED_TOOLS` is the standard surface every caller sees in tools/list. The argument names in `RESERVED_ARGUMENTS` (`src/canonical.ts`) are reserved on every tool, gated or not; a tool schema that declares one stops startup (docs/contracts.md §4.1). */
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;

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
```

The reserved argument names, `plan_handle` and `hold_id` (`RESERVED_ARGUMENTS`), are the gate's own on every tool.

### 4.2 Tool refusals

A refused tool call gets a fixed text and a fresh decision ID, never a rule name, a value or a cap. The generic refusal is `Refused. (decision dec_…)`. Out-of-role, unknown and late-registered tools get `Unknown tool: <name>`: restricted tools are invisible, not just blocked. The decision ID ties the answer to its evidence record.

### 4.3 Ingress refusal texts

What MCPack's stdio and HTTP edges answer when they refuse a message before it reaches the pipeline.

**Marks:**
- **[PUBLIC, STABLE]:** the JSON-RPC `code`, the HTTP status, the `id` echo rule (§4.4), and the ` (decision dec_…)` suffix's format, which is the tool refusals' format.
- **[DOCUMENTED]:** the prose. Clients must not parse it.

| Class | Code, HTTP | `message` (prose [DOCUMENTED]) | `id` | Decision ID |
|---|---|---|---|---|
| Raw scan `duplicate_key` | −32600, 400 | `Invalid Request: an object in the message repeats a member name.` | §4.4 | Yes |
| Raw scan `forbidden_key` | −32600, 400 | `Invalid Request: the message uses a member name that is not allowed (__proto__, constructor or prototype).` | §4.4 | Yes |
| Raw scan `too_deep` | −32600, 400 | `Invalid Request: the message is nested too deeply.` | §4.4 | Yes |
| Raw scan `lone_surrogate` | −32600, 400 | `Invalid Request: a string in the message has an unpaired UTF-16 surrogate escape.` | §4.4 | Yes |
| The deployment's scan hook (`'hook'`) | −32600, 400 | `Invalid Request: the server's message check refused this message.` | §4.4 | Yes |
| Valid JSON, not a JSON-RPC message | −32600, 400 | `Invalid Request: the message is not a JSON-RPC 2.0 message.` | §4.4 | No |
| An empty HTTP body | −32600, 400 | `Invalid Request: the request body is empty.` | Never (`null`) | No |
| An HTTP body that couldn't be read (the fetch face) | −32600, 400 | `Invalid Request: the request body could not be read.` | Never | No |
| Not UTF-8 or not JSON | −32700, 400 | `Parse error: the message is not valid JSON in UTF-8.` | Never | No |
| Over the byte limit | −32600, 413 (stdio: one line as it crosses the limit) | `Message too large: the message is over this server's size limit.` | Never | No |
| A JSON array | −32600, 400 | `Batch requests are not supported: send one JSON-RPC message at a time.` | Never | No |
| Refused `Host` or `Origin` | −32600, 403 | `Forbidden: this request's Host or Origin is not allowed.` | Never | No |

**Where "not JSON-RPC" is checked.** Both transports refuse a message that isn't a JSON-RPC 2.0 message with the row above, including JSON that isn't an object, such as a number or a string.

**Unchanged:**
- **Node-face read failures.** An HTTP body read that fails or is aborted on the Node face closes the connection with no answer.
- **Empty stdio lines** are ignored.
- **These answers:**

  | Answer | Text |
  |---|---|
  | 401 | The `WWW-Authenticate: Bearer error="invalid_token"` challenge with the description `The access token is invalid.` |
  | 404 | −32000 `Not found` |
  | 405 | −32000 `Method not allowed`, with `Allow: POST` |
  | 415 | −32000 `Unsupported Media Type: Content-Type must be application/json` |
  | 500 | −32603 `Internal error` |

**Rules:**
- **No numbers or input.** No text names a limit, the nesting depth, the byte limit or the hook's reason. Apart from the echoed `id`, no text holds any byte of the input. The three reserved member names are fixed text.
- **The body is built per refusal.** The members come in this order: `{"jsonrpc":"2.0","id":<id or null>,"error":{"code":<code>,"message":"<text> (decision dec_…)"}}`. There is no `error.data` member.

**The decision ID.** A scan or hook refusal carries the decision ID of its `denied` record (rule `raw_scan.<reason>`), which is written before the answer when evidence is configured and the principal is usable. It is a fresh ID also when nothing is recorded. If the transport's callback fails, the transport makes its own fresh decision ID (`dec_` plus 16 random bytes in base64url) and answers.

### 4.4 The `id` echo

The `id` is read from the raw bytes by a top-level-only pass, never by parsing the refused message. The raw scan runs before the UTF-8 decode, so the bytes may be malformed after the point the scan refused.

**The pass.** One linear pass with no recursion. Nested values are skipped with a depth counter. It is bounded by the message size, which is already within the byte limit. It runs once, only on a refusal in the rows marked §4.4.

**The grammar the pass accepts.** Anything else gives `"id": null`.

```
message   = *ws "{" *ws [ member *( *ws "," *ws member ) ] *ws "}" *ws EOF
member    = key *ws ":" *ws value
key       = DQUOTE *key-char DQUOTE            ; raw bytes; a key containing "\" (any escape) → null
key-char  = any byte except DQUOTE and "\"
value     = string / nested / token
string    = DQUOTE *( "\" any-byte / any byte except DQUOTE and "\" ) DQUOTE
nested    = "{" … "}" / "[" … "]"             ; skipped by depth, strings honoured; must close
token     = 1*( ALPHA / DIGIT / "+" / "-" / "." )
ws        = %x20 / %x09 / %x0A / %x0D
```

**Rules on top of the grammar:**
1. **No escapes in keys.** Any top-level key containing `\` gives `null`, whatever it decodes to.
2. **Value ends.** After each value, only whitespace and then `,` or `}` may follow. A `}` right after a `,` (a trailing comma) gives `null`.
3. **Complete input.** The pass must reach the top-level object's closing `}`, followed only by whitespace to the end. Any top-level syntax error, an unclosed string or nested value, or an early end gives `null`.
4. **Requests only.** The top level must have exactly one `method` member, whose value is a string, and no `result` or `error` member. JSON-RPC IDs are per sender. Echoing the `id` of a client's response to a server request would fail the client's own pending request with the same `id`.
5. **Exactly one `id` member.**
6. **The `id` value**, matched on its raw bytes:
   - a number matching `0|-?[1-9][0-9]{0,14}` (a safe integer; `-0`, fractions and exponents excluded);
   - or a string `"…"` of 1–128 bytes, each 0x20–0x7E except `"` and `\`.
7. **Exact echo.** The `id` in the answer is exactly the matched bytes.

**Bracket types aren't matched.** The pass skips nested values by depth alone, so `{` may close with `]` (vector 32). That is harmless: the message was already refused, and the `id` echoed is the top-level one the sender wrote.

**Test vectors.** In every row the message was refused, by the raw scan unless noted:

| # | Raw message | `id` in the answer |
|---|---|---|
| 1 | `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":1,"a":2}}` | `7` |
| 2 | `{"jsonrpc":"2.0","id":"req-12","method":"x","params":{"__proto__":1}}` | `"req-12"` |
| 3 | `{"id":0,"method":"x","p":{"a":1,"a":1}}` | `0` |
| 4 | `{"id":123456789012345,"method":"x","p":{"a":1,"a":1}}` (15 digits) | `123456789012345` |
| 5 | ` ⏎ {"method":"x" , "id" : "abc","p":[{"a":1,"a":2}]} ⏎ ` (whitespace around, newlines included; as one message, only over HTTP, since stdio splits messages at newlines) | `"abc"` |
| 6 | `{"a":"\\","id":1,"method":"x","p":{"__proto__":1}}` (an escaped backslash in a value) | `1` |
| 7 | `{"id":1,"id":2,"method":"x"}` (two `id` members) | `null` |
| 8 | `{"id":1,"\u0069d":2,"method":"x"}` (an escaped key that decodes to `id`) | `null` |
| 9 | `{"jsonrpc":"2.0","id":5,"result":{"a":1,"a":2}}` (a response) | `null` |
| 10 | `{"id":5,"method":"x","error":{"code":1,"code":2}}` (has `error`) | `null` |
| 11 | `{"id":5,"params":{"a":1,"a":2}}` (no `method`) | `null` |
| 12 | `{"id":5,"method":3,"p":{"a":1,"a":2}}` (`method` not a string) | `null` |
| 13 | `{"id":-0,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 14 | `{"id":1.5,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 15 | `{"id":1e3,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 16 | `{"id":12abc,"method":"x","__proto__":1}` (a bad token) | `null` |
| 17 | `{"id":1234567890123456,"method":"x","p":{"a":1,"a":2}}` (16 digits) | `null` |
| 18 | `{"id":"a\"b","method":"x","p":{"a":1,"a":2}}` (an escape in the `id`) | `null` |
| 19 | `{"id":"<129 × a>","method":"x","p":{"a":1,"a":2}}` | `null` |
| 20 | `{"id":"ü","method":"x","p":{"a":1,"a":2}}` (non-ASCII) | `null` |
| 21 | `{"id":null,"method":"x","p":{"a":1,"a":2}}` | `null` |
| 22 | `{"id":{"x":1},"method":"x","p":{"a":1,"a":2}}` | `null` |
| 23 | `{"a":"id","b":1,"method":"x","p":{"a":1,"a":2}}` (`id` only as a value) | `null` |
| 24 | `{"id":3,"method":"x","p":{"a":1,"a":2}` (no closing `}`) | `null` |
| 25 | `{"id":3,"method":"x","p":{"a":1,"a":2},"q":"ab` (refused for the duplicate key, then ends inside a string) | `null` |
| 26 | `{"id":3,"method":"x","p":{"a":1,"a":2}} x` (trailing bytes) | `null` |
| 27 | `{"id":3,"method":"x","p":{"a":1,"a":2},}` (a trailing comma) | `null` |
| 28 | `{"id":3,"method":"x","p":{"a":1,"a":2},"q":"<byte 0xFF>"}` (invalid UTF-8 inside a string) | `3` |
| 29 | `{"id":4,"method":"x"}` refused by the scan hook | `4` |
| 30 | `{"id":4}` (valid JSON, not JSON-RPC: no `method`) | `null` |
| 31 | `{"id":1,"method":"x","method":2}` (two `method` members) | `null` |
| 32 | `{"id":1,"method":"x","p":{"a":1,"a":2]}` (a `{` closed by `]`) | `1` |

Why vector 25 needs a refusal first: the raw scan treats an unterminated string as fine and leaves it to the parser, so `{"id":3,"method":"x","p":"ab` alone is answered `Parse error`, with no `id` pass. Vectors 31 and 32 are refused for their duplicate keys.

### 4.5 The caller's `_meta` **[PUBLIC, STABLE]**

A `tools/call` request can carry `_meta`. Phase 21 changed what the gate does with it: the gate judges every key once, forwards some, relays progress under its own token, and records what it saw. Until then it forwarded none (an agent's own `mcpack/` keys still never reach an upstream).

**What the gate sees.** The request's `_meta` as the SDK hands it to the handler. The SDK has already lifted its own envelope keys (`io.modelcontextprotocol/protocolVersion`, `clientInfo`, `clientCapabilities` and `logLevel`) out of it, so they are not counted. A `_meta` that isn't a plain object is treated as none. The first 32 own keys are judged, in the parsed object's own-key order. For `call_tool`, the outer request's `_meta` is the inner call's, judged by the resolved inner tool's rule.

**What goes out.** The outgoing `_meta` is built fresh: the caller keys that pass the rules below, then MCPack's own `mcpack/idempotency-key` and `mcpack/execution-id` last, so a caller key can never set one. Nothing read from the caller's `_meta` sets an operation ID, an idempotency key or an execution ID.

**Which keys pass.** Each received key is judged once, in this order, and the first rule that applies decides. `META_LIMITS` (§15.5) holds the numbers.

| # | Rule | Enforce | Watch |
|---|---|---|---|
| 1 | **Count:** past the first 32 keys | Dropped | Dropped |
| 2 | **Syntax:** not 1–64 bytes of ASCII `[A-Za-z0-9._/-]`. This removes every Unicode lookalike, zero-width and full-width form of a name below | Dropped | Dropped |
| 2a | **Value:** one that can't be put in canonical JSON (a number that parsed to an infinity (`1e999`), at any depth; or, from an in-process caller, a lone surrogate or a non-JSON value) | Dropped | Dropped |
| 3 | **MCPack's family:** the name, lowercased, starts with `mcpack`, or a dot-separated label of its prefix is `mcpack` (`io.mcpack/x`, `mcpack.dev/x`). The prefix is the part before the first `/`; a name with no `/` is all prefix | Stripped | Stripped |
| 4 | **MCP-reserved:** a label of the prefix, lowercased, is `mcp` or `modelcontextprotocol` (`io.modelcontextprotocol/*`, `mcp/*`, `api.mcp.example/*`). Wider than the specification's reserved-prefix rule on purpose | Stripped | Stripped |
| 5 | **`progressToken`:** never forwarded as sent; the gate relays progress with its own token (below). A string of 1–256 UTF-8 bytes, or a safe integer (a negative one included), that gets a relay slot is relayed and not counted as dropped; any other value, or one that gets no slot, isn't relayed and is counted | Relayed | Relayed |
| 6 | **`traceparent`:** version `00`: exactly `00-`, 32 lowercase hex digits (not all zero), `-`, 16 lowercase hex digits (not all zero), `-`, 2 lowercase hex digits (55 bytes). Versions `01` to `fe`: the same first 55 bytes, then nothing or `-` and more, at most 512 bytes. `ff`, upper case and anything else: invalid | Forwarded when valid, as sent; else dropped | Forwarded as sent; `wouldDrop` when invalid |
| 7 | **`tracestate`:** a string of at most 512 bytes, at most 32 comma-separated members, each `key=value` by the Trace Context grammar (a key `[a-z][a-z0-9_*/-]{0,255}` or `[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13}`; a value of 1–256 printable ASCII characters other than `,` and `=`, not ending in a space), spaces and tabs allowed around commas, **no key twice** | Forwarded when valid, else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 8 | **`baggage`:** dropped always; no allow-list can name it | Dropped | Forwarded as sent; `wouldDrop` |
| 9 | **Any other key** (an extension) | Forwarded only when the resolved tool's rule lists it in `meta` and its value passes the key's format; else dropped | Forwarded as sent; `wouldDrop` when enforce would drop it |
| 10 | **Trace dependency:** `tracestate` goes only with a forwarded `traceparent`, judged again after rule 11 | Dropped without it | Dropped without it |
| 11 | **Size, after classification:** the keys rules 5 to 10 would forward are added in order while the canonical JSON of the forwarded caller part stays within 8 KiB; a key that would pass it is dropped (a later key that still fits is kept), and then rule 10 is judged again | Dropped | Dropped |

- **A deployment without a rulebook** has no allow-list: in enforce, rules 6 and 7 are all that is forwarded.
- **No `_meta` key changes a decision.** The pipeline's rules read only arguments (§3.1). `_meta` is in no hash: not the argument hash, not a hold's content hash, not the hold's dedupe key and not the reconcile comparison. **A key that changes what a tool does belongs in its arguments,** where the rules, the caps and the hashes see it; the allow-list below is for hints only.
- **Held calls never replay the caller's `_meta`.** The sealed request holds the tool, the arguments, the principal and MCPack's own material, never `_meta`. A run on approval and a re-dispatch send only `mcpack/idempotency-key` and `mcpack/execution-id`: no caller key, no trace key, no progress relay.

**The per-tool allow-list.** A tool rule's `meta` lists at most 16 keys its upstream receives in enforce mode, each with the format its value must have. A value that fails the format is dropped and the call goes on. In watch, the allow-list decides only what is recorded as `wouldDrop`.

<!-- contract: elsewhere -->
```ts
/**
 * A caller `_meta` key this tool's upstream receives in enforce mode, and the format its value must have
 * (docs/contracts.md §4.5). A value that fails the format is dropped, and the call goes on. Only a hint that
 * doesn't change what the tool does belongs here: anything that does belongs in the arguments.
 *
 * @since v2.0 (Phase 21)
 */
export interface MetaKeyRule {
  /** The key as sent: 1–64 bytes of [A-Za-z0-9._/-]; not one docs/contracts.md §4.5 always strips, nor `progressToken`, `traceparent`, `tracestate` or `baggage`. */
  readonly key: string;
  readonly type: 'string' | 'integer' | 'number' | 'boolean';
  /**
   * 'string': the characters a value may hold, as single ASCII characters and ranges ('a-z0-9._-'), checked in one
   * linear pass, never a regular expression; default: printable ASCII (0x20–0x7E).
   */
  readonly chars?: string;
  /** 'string': the most UTF-8 bytes; default 256, at most 1,024. */
  readonly maxBytes?: number;
  /** 'integer' and 'number': inclusive bounds; an integer must also be a safe integer. */
  readonly minimum?: number;
  readonly maximum?: number;
}
```

<!-- contract: ToolRule members: meta -->
```ts
interface ToolRule {
  /** Caller `_meta` keys this tool's upstream receives in enforce mode, at most 16 (docs/contracts.md §4.5). */
  readonly meta?: readonly MetaKeyRule[];
}
```

- **A format of bounded cost.** There is no regular expression: `chars` and `maxBytes` are checked in one linear pass. Values are JSON scalars only in 2.0; a string value with a lone surrogate fails.
- **The startup check.** Unique keys; the key's syntax; not a key rules 3 and 4 always strip, and not `progressToken`, `traceparent`, `tracestate` or `baggage` in any letter case; `chars` well-formed (ASCII 0x20–0x7E, ranges ascending, not empty) and only with `'string'`; `maxBytes` 1–1,024; bounds finite, `minimum` at most `maximum`, only with numbers. A violation is a startup error naming the tool and the key.
- **Sealed with the rulebook** in the manifest, so in the policy hash. A rulebook without `meta` hashes as it did before: the normaliser leaves an absent or empty field out.

**The progress relay.** A dispatched live call, direct or through `call_tool`, whose request carries a relayable `progressToken` (rule 5) has its progress relayed, in either mode:
- **The gate's own token per call.** In wrap and proxy mode the inner client sends its own request's token to the upstream; the caller's token never reaches it, so two callers on one upstream connection can't collide. The caller gets progress under its own token, unchanged in type and value (a string stays a string; `0` stays `0`). An operator's own tool in proxy mode follows the rule for build mode.
- **Scoped to the request.** Each relay belongs to one request and its caller's token; no table maps tokens across requests, connections or copies.
- **The slot is taken first and released on every exit before dispatch.** It is taken before the call's `authorized` record is built, so `meta.dropped` counts a token that got none. A call refused at its commit (D9, `journal.superseded`, `journal.durable_timeout`, `record_too_large`), aborted or cancelled before dispatch, or that throws releases it.
- **One active token per stdio connection.** A second live call whose token (of the same type and value) is still relaying on that connection isn't relayed. Over HTTP each request has its own server instance, so the rule has nothing to judge.
- **Lifetime:** from dispatch until the call settles (result, abort, the caller's cancellation, the connection's close); then later notifications are dropped.
- **Bounds,** per copy. Per notification: `progress` and `total` finite and at least 0 (a notification whose `total` isn't is dropped whole), `progress` increasing, `message` dropped in 2.0 and the notification's own `_meta` dropped. Per call: 10 a second (a burst of 10), 1,000 in all, 32 sends handed to the transport and not yet done (newer ones are dropped). Per principal (`quotaKey`): 16 calls relaying at once (a seventeenth gets no slot) and 50 notifications a second. A failed send (a closed stream, a client that took a plain JSON response) is dropped quietly.
- **A known limit:** a shared upstream sees every inner token on its connection, so a misbehaving one can send numbers for another of its calls. The relay carries numbers only. Each server has its own connection, so it can't send progress for another's call. A server MCPack starts runs as the gate's user: see §13.4.
- **Not relayed:** a run on approval, a re-dispatch, a held call, a check-back and a refusal. No evidence is written per notification.

**What a result's `_meta` loses [PUBLIC, STABLE].** On every path (a live call, a run on approval, a reconcile's kept result, a held call's stored result at its check-back), in both modes and all three modes of serving, the result passed back loses these keys from its own `_meta`, from each content part's `_meta` and from each embedded resource's `_meta` (`resource._meta`):
- keys that fail rule 2's syntax, so a lookalike of a removed key can't pass;
- MCPack's family (rule 3);
- MCP-reserved keys (rule 4): the upstream hop's own `io.modelcontextprotocol/serverInfo`, `related-task` and the rest; the SDK sets the outer hop's own;
- **host-action keys:** a key whose last non-empty `/`-separated segment, lowercased, is `www_authenticate` or `www-authenticate`, a bare `www_authenticate` included; trailing slashes are skipped, so `x/www_authenticate/` and `a/b/www-authenticate//` are removed too. Some hosts start an authorization flow on `mcp/www_authenticate`. This list is [DOCUMENTED] and only grows.

`structuredContent` is the tool's data and is untouched (but a reply from an HTTP upstream that repeats a credential, or the session ID outside the message's own `_meta`, is withheld whole; [proxy mode](proxy.md#the-credential-file)). From an HTTP upstream, a key of a message's own `_meta` (`result._meta`, or `params._meta` of what the server sends) whose name or value contains the session ID is removed before the message is used; a key that contains a credential isn't, and the reply is withheld. A result with nothing to remove is returned as the same object, and a `_meta` left with no key stays `{}`. MCPack adds nothing to a result's `_meta` and records nothing about it. Whether a result is MCPack's own failure (§6.3, "What is no answer") is read before the filter, so a tool's text that looks like a gate failure is still the tool's answer. This is not a screen: a tool can still put any value in its text; removing a key only stops a host's action on it.

**What the record says [PUBLIC, STABLE].** `CallerEvidenceRecord.meta` (`MetaEvidence`, §9.1) is the gate's account of the request's `_meta`, per evidence profile (enforced where every record is committed):

| Profile | `meta` |
|---|---|
| `minimal` | Absent |
| `facts` (the default) | `received`, `dropped`, `wouldDrop` (watch), `hash`, `truncated`; no `values`, no `redacted` |
| `raw` | The same, plus `values` and `redacted` |

- **Where.** A live call's `authorized` record (direct, `call_tool` and watch), the `held` record (`hash` null and every key counted in `dropped`: nothing is forwarded for a held call) and a `denied` record from the role check on (`hash` null, every key counted in `dropped`). Never on a raw-scan refusal, the gate's `tool.unknown` and `call_tool.shape` records, `completed`, `uncertain`, a run's or re-dispatch's records, `plan`, `approval`, `dead_letter` or gate records, and not when the request had no `_meta` or an empty one.
- **Caps, each its own.** `received` and `wouldDrop`: 16 names each, sorted. `values` and `redacted`: at most 768 bytes of JSON each, each filled in name order and stopping at the first entry that would pass its limit, so what it keeps is a prefix; an omission makes the record's `cut` include `'meta'`. A `TruncatedFact` is 182 bytes of JSON (249 with a 64-byte name), so `redacted` holds three at most. At its caps `meta` is 3,911 bytes, within `PERSISTED_LIMITS.metaEvidenceBytes` (4,096), which the writer checks.
- **Values never sit where a gate tag sits.** `values` holds scalars only. Anything else, any scalar entry over 256 bytes, and every value under a credential-like name (lowercased, containing `auth`, `token`, `secret`, `passw`, `cookie`, `credential`, `session`, `signature`, `apikey`, `api-key` or `api_key`) goes to `redacted` whole, as a `TruncatedFact` the gate made (§9.1). A caller object shaped like a `TruncatedFact` lands there as a hash of itself.
- **The hash.** `hash` is a keyed digest under the content key (label `mcpack-meta-v1`) of the canonical JSON of the caller keys the gate forwarded; null when it forwarded none. `evidenceTags` covers `meta.hash` and each `redacted` hash, nothing from `values`.

**Build mode [PUBLIC, STABLE].** A handler's context gets two optional members. An operator's own tool in proxy mode follows the rule for build mode.

<!-- contract: MCPackHandlerContext members: meta reportProgress -->
```ts
interface MCPackHandlerContext {
  /**
   * The caller's `_meta` keys this call passes on (docs/contracts.md §4.5): in enforce mode the valid trace keys and
   * the tool's allow-list; in watch mode every key the gate doesn't always strip. A deep, frozen copy; absent when
   * there are none, and on a run on approval.
   *
   * @since v2.0 (Phase 21)
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  /**
   * Present on a live call whose caller asked for progress: tells the caller (docs/contracts.md §4.5). A value that
   * isn't finite, is negative or doesn't increase is dropped, as is a call past the relay's limits, and any call once
   * the request has settled or aborted. Never throws.
   *
   * @since v2.0 (Phase 21)
   */
  readonly reportProgress?: (progress: number, total?: number) => void;
}
```

## 5. Plans, targets and quotas, as an engine sees them

An agent declares a plan with `declare_intent`; the gate checks each call against it, and against the rulebook's targets, caps and rolling windows, before an engine runs (§3.3 rule 11). An engine sees the result through these views. The rulebook itself is configuration, sealed in the manifest (§12, [docs/manifest.md](manifest.md)); no answer names a plan cap, though approved or held says which side of one a request was on ([known limits](limits.md#what-the-gate-doesnt-cover)). Where neither the caller's role nor `'*'` has a cap for a tool that needs a plan, the request must give `max_calls` for it, or the plan is refused (`plan.no_limit`) before an engine sees it; in watch mode it is recorded as a would-be denial.

<!-- contract -->
```ts
/**
 * Integer limits; `measure` is in the tool's measure unit.
 *
 * @since v2.0 (Phase 18)
 */
export interface Limits {
  readonly calls?: number;
  readonly measure?: number;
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
```

## 6. Holds, approvals and dead letters

A call the rulebook or the engine holds is sealed and stored; a person decides it through the approver API (§7) or `handle.approvals`; on approval MCPack runs it itself, at most once, after re-checking the plan, the rules and the caller's status. A run whose outcome is unknown becomes a dead letter that only an operator settles. The behaviour is ADR-003's (§5); the types are exported from `@llvs/mcpack` and described in [docs/approvals.md](approvals.md).

**The refusal lists are open.** `HoldRefusal`, `ApprovalRefusal`, `DeadLetterRefusal` and `ExecutionErrorClass` may get values in a later 2.x. A reader that meets one it doesn't know reads the hold again before deciding anything. An unknown value never means that the call did not run.

### 6.1 The public views

- **`HoldView`** is what an approval screen shows; **`DeadLetterView`** what an operator sees; **`PlanView`** what an engine sees of a plan (§5).
- **`HoldStatement`** and **`SignedAction`** (both `v: 0`) are the statement a decision binds by its digest, and one decision, which an approver may sign ([docs/approvals.md](approvals.md#what-a-screen-shows-holdview)).
- **`policyHash`.** In 2.0 a run on approval's records have the `policyHash` of the statement its approver answered. A later version may run an approval after a rulebook change that doesn't touch its tool. Don't rely on the two being equal.
- `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` are state records: **[INTERNAL]**, not exported.

### 6.2 Self-approval

`selfApproval` is always `false` in 2.0. Self-approval is refused (ADR-003 §5.2); the field stays so a later release can record an allowed one. The internal, default-off `selfApprovalRoles` stays internal.

### 6.3 Results after `uncertain` or an operator's settlement **[PUBLIC, STABLE]**

A run's tool may answer after its execution was marked `uncertain` (its own handler timeout, or the sweep's `copy_died` past its deadline), or after an operator settled the dead letter (`settled_done` or `settled_not_done`) while the run was still going. "Late" below means after the run's own timeout.

**What is no answer.** A handler timeout and a lost reply are not results, and the rules below drop them. MCPack's own failures are never recorded as the tool's answer:
- **Its own abort.** At a handler timeout, wrap and proxy mode cancel the request upstream. In build mode, a handler that throws exactly `ctx.signal.reason`, the gate's own abort, gives no answer; an error of its own is still its answer. An operator's own tool in proxy mode follows the rule for build mode.
- **A lost connection** (wrap and proxy mode): the wrapped server closes, or the proxy upstream exits during the call. A call made after a stdio upstream has gone is never sent (below). A run on approval that loses its connection before its timeout becomes a dead letter with `errorClass` `lost_reply` and nothing stored; a `sideEffects: 'none'` tool's run fails. An operator's own tool in proxy mode follows the rule for build mode.
- **An HTTP status** (HTTP upstreams): the tool server answered the call with an HTTP refusal, or with nothing usable. MCPack can't prove that nothing happened, so it is a lost reply too, for every status. The execution's `httpStatus` keeps the status for the operator; the server's text is dropped.
- **Never sent** (proxy mode): MCPack couldn't reach or verify the tool server, or couldn't open a session with it, so the call never left the gate. That is certain, and settled on its own (below).
- **What the upstream sent itself is its answer,** as a build-mode handler's own throw is: a JSON-RPC error, an `isError` result, or a result that isn't valid.

**A run that was never sent.** Its execution is `failed` with `notSent: true`, whatever the tool's `sideEffects`, and its own usage is released in the same batch; there is no dead letter for it. The same goes for a run whose start batch reached the disk after its decision was answered `journal_unavailable`: it is never started, on any upstream (2026-12-28; PR #52). The hold follows its **deciding execution**, the last one without `notSent`. "The hold's latest execution" means that one everywhere below, and for `redispatch`.
- **None** (this was the first run): the hold becomes `failed`, its request is deleted, and the check-back says that nothing was sent and the approval is used up. One `hold.completed` event.
- **`uncertain`** (an operator had run a dead letter again): the hold is `uncertain` again, with the same `deadLetterUntil`, request and stored tool error. The earlier execution keeps its charges and can be acted on again, by the same operator too. One `hold.uncertain` event.
- **Settled or finished meanwhile:** the hold becomes what that execution gives (`completed`, `not_done` or `failed`), its request and stored tool error are deleted, and one `hold.completed` event is raised.
- **Its record** is `completed` with `hold.failed` and `call.not_sent`. It counts toward the hold's 8 executions.
- **A call the gate itself cancelled or timed out is never settled this way,** even if it was still connecting.

**A known limit: no late answer in wrap or proxy mode.** The SDK cancels the request at the handler timeout and drops any later answer, so such an execution stays `uncertain` (`handler_timeout`) for an operator to settle. A late answer after the run's own timeout comes only in build mode. An operator's own tool in proxy mode follows the rule for build mode.

**(a) A tool error on an execution that is already `uncertain`, late or not:**
- **Which results.** Only results that map to `uncertain`: a tool error from a tool whose `sideEffects` isn't `'none'`. For a `sideEffects: 'none'` tool a tool error maps to `failed`, and it settles the dead letter as `failed`.
- The execution's `errorClass` becomes `tool_error`.
- **The result write is guarded.** The tool's result is sealed and stored at the hold's result key (one per hold) only when both hold:
  - the execution is the hold's latest, so an earlier execution's result never overwrites the latest one's;
  - the dead letter hasn't expired (no `tombstoneUntil`). The sweep deletes the request and the result when it expires, and a result must not come back after that.
- Nothing else changes: the hold's status, the dead letter's retention (`deadLetterUntil`) and the quota operation stay as they are.
- No hold event.
- One evidence record:

  ```ts
  { phase: 'uncertain',
    decisionId: '<the execution's decisionId>.late.uncertain',  // also when late is false: never the first record's '<id>.uncertain' or its evidence key
    outcome: 'allow',
    rulesFired: ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain', /* 'hold.earlier_execution' when not the latest */],
    holdId, planId, facts /* the hold's, by profile */, principalKey, role, tool, argHash, policyHash }
  ```

- A conflict on that record's evidence key (expected absent) is a no-op, not an error: the record is already written. Each execution gets one tool result, so at most one such record exists.
- A handler timeout or a lost reply after `uncertain` is dropped. It adds no information.
- A success (`completed`) after `uncertain` settles the dead letter.

**(b) A tool result after an operator settled the execution** is handled the same whether it arrived late or not. Its record's decision ID is `<id>.late.<phase>`, also when it wasn't late.
- **Evidence only:** a `completed` record with rules `hold.<outcome>`, the error rule when there is one, and `hold.after_settled_done` or `hold.after_settled_not_done`. The execution, the hold and the quota operation stay as the operator settled them.
- **Except a success after `settled_not_done`.** It contradicts the settlement, and it settles the execution in full:
  - the execution becomes `completed`;
  - for the hold's latest execution, the hold becomes `completed`, a `hold.completed` event is raised, and the result is stored;
  - the `completed` record carries `settlement.contradicted`;
  - the operation is charged again.
- **The quota step.** For these results its usage change is `charge` for a contradicted success and `keep` for every other result. A failed result from a `sideEffects: 'none'` tool after `settled_done` keeps the charge the settlement kept.
- Only a non-result (a handler timeout or a lost reply) is dropped.

**The rule, [PUBLIC, STABLE]:** at most one `hold.uncertain` event per execution.

**Why (a) is an `uncertain` record and (b) a `completed` one.**
- (a) is an `uncertain` record: the execution stays `uncertain`, and the record states a second uncertain outcome.
- The after-settled records keep their Phase 18 shape: the execution is settled, and the record states what the tool answered.
- Readers tell them apart by `hold.after_uncertain` versus `hold.after_settled_*` or `settlement.contradicted`.

### 6.4 Two sources holding for different approver roles **[PUBLIC, STABLE]**

Stage 7 runs the built-in rule engine and then the configured `riskEngine`. Either can hold a call. In 2.0:

- **Each holder's role** is its `hold.approverRole`, else the tool rule's.
- **At hold admission,** before anything is stored: a holder with no role where the rule names none is refused `hold.no_approver`. Two holders whose roles differ are refused **`hold.approvers_incompatible`**: MCPack 2.0 asks one approver role. The `denied` record's `rulesFired` is that rule, then every engine's hits in firing order, not de-duplicated. The same role from every holder gives one hold and one approval.
- **The held record's `rulesFired`** is the union of every holder's rule IDs, in firing order without repeats, so a second holder's reasons are part of what the approver answered.
- **A union of more than 16 distinct IDs** is refused **`hold.too_many_rules`** (checked first). It is counted on each engine's full list, before the cap of 16 each engine's own output is cut to, so a hit the cap would hide still counts.
- **Alternates only under the rule's own role.** A hold keeps the rule's `alsoApprovedBy` only when its role is the rule's `hold.approverRole`; an engine-chosen role approves alone.
- **The re-check on approval** compares each engine on its own: the stored hold keeps `holdRulesDigest`, a digest of one member per engine that ran (`rules` for the built-in engine, `engine` for the configured one): `null` for an engine that didn't hold, and the sorted distinct IDs of its full list for one that did (`[]` for a hold with no hits). At the run, differing holder roles, a union of more than 16, or a fresh digest that differs end the hold with **`rules.other_hold`**, and nothing runs. An engine that didn't hold at admission and holds now, one whose reasons changed, and one removed or added all end it. When no engine holds any more, the run goes on.
- **Plans.** When the caps hold a plan and the engine holds it naming role X, it is held once only when the caps' approver roles are exactly `[X]`; otherwise refused **`plan.approvers_incompatible`**, with the engine's rule IDs kept. An engine hold naming no role defers to the caps' roles.
- **In watch mode** a call is `wouldBe` deny with stage `'hold'` and `hold.approvers_incompatible` first; a plan is `wouldBe` deny with stage `'plan_engine'` (§9.10).

**Stored records are versioned.** Call holds, plan holds and plans written by 21A are `v: 2`. A `v: 1` record, written by an earlier development build of 2.0, can't say how many engines held it. So at the first start of a 21A build, before serving, such a call hold that is pending or approved is expired with **`hold.legacy`** (its sealed request deleted), a pending plan hold with **`plan.legacy`**, and a pending or approved plan is closed with `plan.legacy`. A hold already running or uncertain is left to settle. A plan the pass missed is refused `plan.legacy` at its call. A content-key switch at that start ends such items with the same records. A `v: 1` hold read after the pass grants its alternates only under the rule's own role, and a run of one that reaches the re-check ends `rules.other_hold`.

**Bound to the tool server (21B).** In proxy mode every call hold, plan hold and plan also stores a `binding`: a keyed digest, under the content key, of what decides where a call goes and as whom, for each server whose tools the item names, with the server's `id`. For a stdio upstream that is its command, arguments, `cwd`, forwarded variables and secret values. For an item that names own tools alone, and in build and wrap mode, it is `null`. The records stay `v: 2`, and the binding never leaves the journal: it isn't in evidence, a statement, an event or a view.

- **At each start with a journal, in both modes,** after the copy's `writer` record and before it serves, a pending call hold or plan hold whose binding isn't this copy's, or whose plan's isn't, is expired (`hold.upstream_changed`, `plan.upstream_changed`), and a pending or approved plan closed (`plan.upstream_changed`), each with its record in the same batch. An item past its expiry is left alone, and a running or uncertain hold is left to settle. In proxy mode an item without a `binding`, from an earlier development build, ends as `hold.legacy` or `plan.legacy`.
- **Its person's limits are given back in the same batch,** if they still count it: a plan's open entry, a hold's waiting entry, and the above-cap request. This is the one exception to D-18-49, by which a denied or expired hold counts until its original end. The creation rate and the deployment-wide count aren't given back.
- **An item whose record can't be made is ended without it:** a plan or hold whose pseudonym is under a principal key that is no longer the active one, and a hold whose ID was sealed under a request key that isn't loaded. Its batch has no evidence record, no event and no limits given back. The start logs how many (`docs/journal.md`, "Which key changes cost a record"). Any other failure refuses the start.
- **Inside a content-key switch at the same start,** with the old content key loaded, an unexpired item that doesn't match ends the same way in the switch's closing batches. Without that key, and for an item that matches, the switch closes it as before, without a record.
- **An ended hold keeps `refusal: 'upstream_changed'`,** a call hold and a plan hold alike, and its `HoldView` shows it. `HoldRefusal` has that value from 21B on.
- **A second lock.** A run on approval or a re-dispatch compares the hold's binding and its plan's just before its policy hash, and is refused `upstream_changed` (rule `hold.upstream_changed`) when they differ. A dead letter keeps its binding: it can be settled at any time while the rulebook has a rule for its tool, and run again only on the upstream it was made for. With another binding the proof verifier isn't asked. A call under a plan with another binding is refused with the hint for an expired plan (rule `plan.upstream_changed`).
- **A start that can't end an item is refused,** and so is one that reads a newer generation while it ends them. A hold, or a plan ended without a record, whose batch was already waiting for the write lock when the newer generation's record landed can still end; that only refuses an approval, never allows one.

**Journal format 3.** Every batch a copy writes is journal format 3 (format 2 until then; changed on 2026-12-29 with the board's approval); a build that doesn't know it refuses the file at start, naming the format, and its writes fail at the catch-up. MCPack reads formats 1, 2 and 3.

## 7. The approver API and listener

The approver API is served by a listener of its own (`createApproverListener`), a Unix socket by default (POSIX), with its own audience: approvers present their own bearer tokens. Its routes are `/v0/` ([docs/approvals.md](approvals.md#routes-v0)). With a journal, one copy of a deployment at a time holds the listener duty and binds the socket.

### 7.1 `createApproverClient({ journal })` **[PUBLIC, STABLE]**

<!-- contract: elsewhere -->
```ts
/**
 * Options for {@link createApproverClient}: exactly one of `socketPath`,
 * `url` and `journal`, and the client's own token.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverClientOptions {
  /** The approver listener's Unix socket: an absolute path. */
  readonly socketPath?: string;
  /** The approver API's base URL: `https:`, or `http:` to a loopback host. */
  readonly url?: string | URL;
  /**
   * The deployment's journal.dir, an absolute path; the client finds the approver socket as `mcpack-approve --journal` does.
   *
   * @since v2.0 (Phase 20)
   */
  readonly journal?: string;
  /** A bearer token for the approver API's audience, or a function giving one before each request. */
  readonly token: string | (() => string | Promise<string>);
  /** Per request, in milliseconds; default 30,000. */
  readonly timeoutMs?: number;
}
```

- **Exactly one** of `socketPath`, `url` and `journal`. `journal` must be an absolute path; otherwise construction throws `MCPack: …`. POSIX only.
- **Construction stays synchronous.**
- **Finding the socket**, before each request until it is found:
  - `<journal>/approver/approver.sock`, when that path is at most 103 bytes, with no read;
  - otherwise the socket the listener duty's record names, read from the journal.
- **Why the long path isn't computed.** It is `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` under the *listener's* temporary directory and user, which the client's own environment may not match. A listener may also be given its own `socketPath`. Only the journal records which it used.
- **The cost.** The lookup reads and verifies the journal, which can be up to the 100 MiB compaction size, and it counts against the request's `timeoutMs`. Once found, the path is kept, so a client pays it once. All copies of a deployment use the same path.
- **A missing socket gives one error code: `network`,** with the fixed message `MCPack: no approver listener is listening at this socket yet; no token was sent.` Nothing is sent.
  - This covers a path that doesn't exist yet and a journal that names no socket.
  - It holds in every mode, `socketPath` included.
  - Every other unsafe case stays `unsafe_socket`: a symlink, another user's socket, a group- or world-accessible directory.
- **Before each request,** the socket is checked: this user's socket, not a symlink, in a mode-700 directory of this user.

### 7.2 `listener.whenActive(signal?)` **[PUBLIC, STABLE]**

<!-- contract: MCPackApproverListener members: whenActive -->
```ts
interface MCPackApproverListener {
  /**
   * Resolves once `active` is true. Rejects when the listener closes first, or when `signal` aborts first.
   *
   * - With a journal, `active` means this copy holds the listener duty and its socket is bound; a standby copy may
   *   never get there. Without a journal, the listener is active until closed.
   * - Already active: it resolves at once. A resolved promise stays resolved; a new call after this copy lost the
   *   duty waits again.
   * - `close()` (including through `destroy()`) rejects pending and later calls with
   *   `Error('MCPack: the approver listener closed before this copy listened.')`. An aborted `signal` rejects with
   *   the signal's `reason`.
   * - At the call, the listener's state comes first: a closed listener rejects with the close error, and an active
   *   one resolves, before an already-aborted signal is looked at. After the call, whichever happens first decides.
   *   The abort listener is removed when the promise settles.
   *
   * @since v2.0 (Phase 20)
   */
  whenActive(signal?: AbortSignal): Promise<void>;
}
```

- **What it waits for:** `active === true`.
  - With a journal, that means this copy holds the listener duty and its socket is bound. A standby copy may never get there.
  - Without a journal, the listener is active until closed.
- **Already active:** it resolves at once.
- **After a duty loss.** A resolved promise stays resolved. A new call after the copy lost the duty waits again.
- **Rejections.**
  - `close()`, including through `destroy()`, rejects pending and later calls with `Error('MCPack: the approver listener closed before this copy listened.')`.
  - An aborted `signal` rejects with the signal's `reason`.
- **Precedence.**
  - At the call, a closed listener rejects with the close error, before an already-aborted signal is looked at.
  - After the call, whichever happens first decides.
- **Cleanup.** The abort listener is removed when the promise settles.
- **In watch mode** a copy's listener never listens: `createApproverListener()` returns a listener that never binds, so one script serves a deployment in either mode. `active` stays false and `whenActive()` rejects at once with `Error("MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.")`. A watch copy logs one operator line, once per copy, when the listener is first asked for: `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` Its options are still checked as an enforce copy's are.
- **`handle.approvals` in watch mode.** `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before reading or writing: `ApprovalRefusal` (and so `DeadLetterRefusal`) gains `'watch_mode'`, "this deployment runs in watch mode; nothing is approved here". The approver API answers HTTP 409 `{"ok":false,"reason":"watch_mode"}`. `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce mode. Dead letters wait for an operator; settle them before switching to watch.

## 8. Hold events and webhooks

Hold events (`HoldEvent`, `v: 0`) tell a receiver that a hold changed; they carry no arguments, facts, identities or results, and never authorise anything. Delivery is at least once, in `seq` order, deduplicated by `eventId` ([docs/approvals.md](approvals.md#hold-events)).

- **At most one `hold.uncertain` event per execution** (§6.3).

### 8.1 The webhook verifier's replay memory **[PUBLIC, STABLE]**

`verifyHoldWebhook` reads the headers and finds the key, checks the signature, checks staleness against the receiver's clock now, parses the body, removes `seen` entries past their time, refuses a replayed signature, then skips event IDs it has seen. A receiver keeps one `seen` map for its lifetime.

**The removal floor.**
- The verifier keeps one number per `seen` map: the highest `until` of any entry it has removed. It is kept in a `WeakMap` inside MCPack, keyed by the caller's map, so clearing the map keeps it.
- After removing entries, the verifier refuses as `stale` a delivery whose own `until`, `(timestamp + toleranceSeconds) × 1000`, is at or below that floor. These are exactly the deliveries whose memory may already be gone.
- Entries are still removed on the receiver's clock now.

**Why this rule.**
- Only a delivery that passed the signature and staleness checks gets that far, so an unsigned request can't move the floor.
- In steady state, the floor stays below now minus the tolerance, so nothing extra is refused.
- After a step back of the receiver's clock, only possible replays are refused.
- A forward clock jump refuses no newer good delivery. The sender's gate clock never goes back, so a new delivery's `until` is above every removed one.

**No signature change.** Nothing new appears in `seen`. A new map starts with no history.

**Pruning by the receiver.** A receiver may delete event-ID entries from `seen` itself, for a delivery it failed to process. It must never delete signature entries, for example with a size cap. The floor learns only of entries the verifier removed. A replay of a delivery whose signature entry the receiver deleted would pass inside the tolerance window.

## 9. Evidence

Every decision writes evidence records to the journal before it acts: a call's `authorized` record is on disk before the tool runs, and a refusal's `denied` record before it is sent. The drain sends them to the configured sink off the call path. [docs/evidence.md](evidence.md) explains profiles, sinks, checkpoints and D9 for operators; this section is the contract.

### 9.1 The records **[PUBLIC, STABLE]**

Record shapes are [PUBLIC, STABLE]; readers ignore fields they don't know (§0.2).

<!-- contract -->
```ts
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
```

**Phases a later version adds** (A-21C-11, signed 2026-12-28). A minor release may add a phase; `CALLER_PHASES`, `GATE_PHASES` and `EvidencePhase` gain it then. A copy of that release can write such records to a journal it shares with a copy of this one, and they reach the same sink.

- **Readers accept** a phase of 1 to 32 characters of `[a-z_]` that they don't know: `verifyEvidenceChain`, startup's recovery, another copy's catch-up, compaction, the drain and `mcpack journal verify`. They check the fields of `EvidenceBase`, the hash over the whole record and its place in both chains, keep every field as stored, and act on none. A phase written any other way (another case, another character, longer) is refused as malformed, not taken for a later one.
- **They don't check its other fields,** the hash tags among them: a later phase may have an `approval` or `facts` of its own. A record of a known phase is checked in full.
- **Writers stay strict.** A copy writes only the phases it knows. State, event and writer records gain no such rule.
- **Analytics ignore it.** So do the counts of calls, holds and approvals in a damaged journal's discard list.
- **`EvidenceRecord` stays closed,** so a `switch` over the known phases stays exhaustive. What a sink receives, and what a reader of stored evidence meets, is an `EvidenceWireRecord`. Narrow it with the guard:

<!-- contract: elsewhere -->
```ts
/**
 * True when this version knows the record's phase. It looks at the phase only: give it a record that a sink received or
 * that `verifyEvidenceChain` accepted. Comparing `record.phase` yourself doesn't narrow the type. @since v2.0 (Phase 21)
 */
export function isKnownEvidenceRecord(record: EvidenceWireRecord): record is EvidenceRecord;
```

**The `start` record** (Phase 21D). In proxy mode each start of a copy with a journal writes one, in the same batch as the copy's `writer` record: neither is ever there without the other.

- **What it says:** from when (`ts`), which tool servers this copy started as the gate's own user (`stdioServers`), and which statements the operator gave (`declaration`; `stdioServersTrustedAsGate` is the confirmation for those servers, §13.4). The deployment's next `start` record says what holds from then on. A deployment that leaves proxy mode writes no further one, so its last record stays the last. It has IDs and names only, never an address, a path or a credential.
- **When:** every proxy start, also one that starts no server (`stdioServers` is `[]`), so a reader sees a confirmation end while the deployment stays in proxy mode. In watch mode `declaration` is `[]`. A start that changes a key writes it with its late `writer` record, after the switch's `checkpoint`. Build and wrap mode start no server and write none.
- **If it can't be written, the copy doesn't start.** The tool servers are started before the journal is opened, so a start refused in between leaves no record. A start whose flush failed is refused too, though its record may be in the file, and its server ran.
- **Only the journal writes it:** no caller's batch may carry the phase. Analytics ignore it, and so do the counts in a damaged journal's discard list.
- **What it can't do.** A hostile server that runs as the gate's user can change the journal. It can't change what a sink or a checkpoint store elsewhere already has.

**What `argHash` covers.** Every `argHash` is a keyed hash under the content key, but not every one hashes the same input. Three forms are in use, and two records' `argHash` values are comparable only when they are of the same form:

| Form | What it hashes | The records that carry it |
|---|---|---|
| A call's argument hash | The call's canonical arguments alone | A direct call's `authorized`, `completed` and `uncertain` records, a watch call's records (a forwarded call's arguments, as hashed in enforce mode), and a `denied` record from the pipeline's refusals once the arguments parsed (`plan.required`, for example) |
| A call hold's content hash | The tool's name and the call's canonical arguments | **Every record of a held call:** its `held` record; the `approval` records about it, refused decisions included; the `authorized` record of its run on approval, and of a dead letter's re-dispatch; its `completed`, `uncertain`, `expired` and `dead_letter` records; and the `denied` record of a call refused at hold admission (rules `hold.…` and `record_too_large`, with no `holdId`) |
| A plan's request hash | The canonical `declare_intent` request | `declare_intent`'s `plan` records, whatever their outcome, and a plan hold's `approval` and `expired` records |

- **One form for a held call.** Under one content key, `held.argHash`, `approval.argHash`, the run's `authorized.argHash` and `completed.argHash` are equal, and an auditor can follow a held call by one value. A hold's `HoldStatement.contentHash` is the same hash.
- **A switch of the content key.** A record of a held call written after a switch carries `null` in place of a hash made under the earlier key (a hash is kept only when the active content key and hash method made it).
- **`null`.** A check-back's `denied` record (`hold.check_back`) carries none, and so does any record whose arguments never parsed.
- A run's `authorized` record also follows the `approval` that started it, in the same batch (§9.2). Link records of a held call by `holdId` as well.

### 9.2 Order and late results **[PUBLIC, STABLE]**

Records are in `evidenceSeq` order, which is the order the gate decided things. `ts` can go down between records (a clock reset); readers order by `evidenceSeq`. The sequences below are relative orders: other decisions' records can come between them.
- A direct call: `authorized`, then `completed` or `uncertain`; or `denied`; or `held`, then a `denied` record (`hold.check_back`) for each early check-back.
- A run on approval: the `approval` record that starts it, then its `authorized` record (in the same batch), then `completed` or `uncertain`. With several approvers (`alsoApprovedBy`), that is the last approval; earlier approvals are in their own batches.
- A dead letter's re-dispatch: the `dead_letter` record (`dead_letter.redispatched`), then `authorized`, then `completed` or `uncertain`.
- A tool error for an execution already `uncertain` adds one `uncertain` record with `hold.after_uncertain`. Each execution raises at most one `hold.uncertain` event.
- A tool result for an execution an operator settled adds one `completed` record, whether or not it was late. It carries `hold.after_settled_done` or `hold.after_settled_not_done`; a success after `settled_not_done` instead completes the execution, and its record carries `settlement.contradicted`.
- Readers ignore fields they don't know: Phase 21 added optional fields (`toolError?: true` on `completed`, `wouldBe`, `cumulativeSkipped`, `meta`, `cut`) and 21C adds more.

The rules for those late results are §6.3.

**A direct call with no answer.** A direct call of a tool with a rulebook entry that ends with no answer of the tool's own (§6.3, "What is no answer") is never recorded as answered. A tool with side effects gets an `uncertain` record, its usage stays reserved, and a retry of the operation gets the uncertain answer and runs nothing: `quota.uncertain_timeout` at its handler timeout, and `quota.uncertain_error` for a lost connection or a caller's cancellation the tool didn't answer (in wrap and proxy mode, or a build-mode handler rethrowing the abort). A `sideEffects: 'none'` tool's call is denied on its `completed` record and its usage released (`quota.failed_timeout`, `quota.failed_error`). A call an HTTP upstream answered with an HTTP status is recorded the same way. A cancellation before dispatch is recorded the same way, because MCPack can't tell it from a request in flight. An operator's own tool in proxy mode follows the rule for build mode.

**A call that was never sent** (proxy mode; §6.3). `call.not_sent` among a record's rules is what says so, and MCPack writes it for no other reason. A run whose start landed too late (§6.3) has it on any upstream, with `journal.durable_timeout` as one more rule, at no fixed place in the list (2026-12-28; PR #52). None of these records has `toolError`.
- **A direct call with a rulebook entry:** `completed`, `deny`, with `quota.failed_not_sent` and `call.not_sent`. Its usage is released, whatever the tool's `sideEffects`.
- **A later attempt of an uncertain operation:** `uncertain`, `allow`, with `quota.uncertain_error` and `call.not_sent`. An earlier attempt may have been sent, so the usage stays reserved.
- **A run on approval:** `completed`, `allow`, with `hold.failed` and `call.not_sent`.
- **A tool without a rulebook entry, and every tool in watch mode:** `completed`, `allow`, with `call.not_sent`.

`principalKey` is the HMAC of the caller's quota key (§2.2) under the principal key. When a hold's caller can't be named under the active principal key (for example because its request was gone or unreadable when the key changed), `principalKey` is the HMAC under that key of the pseudonym stored with the hold, and `rulesFired` has `caller.pseudonym_replaced`. (Changed on 2026-12-29 with the board's approval.)

### 9.3 The `toolError` flag **[PROVISIONAL]**

```ts
// CallerEvidenceRecord gains, in Phase 21:
readonly toolError?: true;
```

- **Where it appears.** Only on `completed` records, and only when the tool's result had `isError: true`. That includes a run on approval with `sideEffects: 'none'` that failed (rule `hold.failed`).
- **Never `false`.** Absent means the tool didn't report an error, or the record predates Phase 21.
- **Not on `uncertain` records.** The rule `hold.tool_error` already says it there.
- **Set by origin.** The flag is the tool's own: a result MCPack made itself (a handler timeout, a lost connection, a refusal; "What is no answer", §6.3) never sets it, whatever its `isError`. A build-mode handler's throw is the tool's own failure and does set it.
- **Built in 21A, settled in 21C.** The flag is built and written by 21A. Phase 21C's response hook adds its own fields to `completed`, so `completed` changes twice. The flag stays **[PROVISIONAL]** until then.
- **Readers** must ignore it until they use it (§0.2).

### 9.4 `EvidenceSink` **[PUBLIC, STABLE]**

<!-- contract -->
```ts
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
```

`name` is 1–128 characters; it may appear in log lines.

**`destination`** (Phase 21) says where the sink's records go: a bucket and prefix, a URL without credentials, a directory. It is required on a sink and on its checkpoint store: 1 to 512 UTF-8 bytes, no lone surrogate and no NUL, never a credential. Two adapters that write to different places never give the same value, and every copy of a deployment generation gives the same one. MCPack reads it once at startup, and it is part of the config fingerprint (§13.5), so a copy that names another destination is refused as a different configuration. A value that fails is a startup error:

```
MCPack: config.evidence.sink.destination must be a string of 1 to 512 UTF-8 bytes, without a lone surrogate or a NUL, but <what it is>.
```

The same text, with `config.evidence.sink.checkpoints.destination`, is the checkpoint store's. What it is names the kind, never the content (a place may be private). `fileEvidenceSink` gives its directory.

**What the drain sends:**
- **Batch shape.** Batches of at most 1 MiB of records, in `evidenceSeq` order, contiguous after the last acknowledged record, one `write` at a time. A batch may start below what the sink holds (a replay).
- **Timing.**
  - Each `write` gets `evidence.sinkTimeoutMs` (default 10,000 ms; 100–600,000). Past it, core aborts `signal`.
  - The drain writes at most once a second, unless 512 KiB or more is waiting. The final drain at shutdown doesn't pace (§15.1).
- **Retries.** A `write` that throws, rejects, times out or acknowledges nothing new is a failure. Core sends the same records again with backoff (100 ms doubling to 5 s).

**The behaviour a sink must meet:**
1. **`ackedThroughSeq` is an `evidenceSeq`:** the highest one the sink holds durably after this batch. Durably means it survives the sink's own crash or restart. Acknowledging before then is non-conforming. The suite can't detect it (§14.6).
2. **Never above what it holds** (I5).
   - Core counts an answer at or below what it already holds as a failure, and sends the records again after backoff.
   - Core counts an answer above the batch's last record as that record.
3. **Idempotent by `evidenceSeq`** (I1–I4), against what the storage holds now. A record at or below the highest the storage holds when the batch is written is skipped, so a replay leaves each record once: across a new instance over the same storage, and across instances open at the same time, even when their writes start at the same moment (I4 starts two at once). A record is a replay only if it is the record the storage holds under that number: the same `hash`. A sink acknowledges a number only when it holds that record. When it holds another record, or can't tell, `write` rejects, and nothing of the batch is stored or acknowledged. (These three sentences: 2026-12-28, PR #46.) Each copy of a deployment opens its own instance, and the drain moves between them. Reading what the storage holds and appending must therefore be one step, not two.
4. **Stores records exactly as given**, in `evidenceSeq` order.
   - A sink must not reject, drop or rewrite a field it doesn't know. Phase 21 adds optional fields (§9.1, §9.3, §9.10) (O3).
   - Nor a record of a phase it doesn't know (§9.1). A sink whose `write` is typed for `EvidenceRecord[]` still compiles, but it can be handed one at run time. A sink that gives `write`'s batch no type of its own gets `EvidenceWireRecord[]`, and calls `isKnownEvidenceRecord` before it reads a known phase's fields. A sink that leaves the batch's type out and passes the batch on, or collects its records, as `EvidenceRecord[]` needs the wider type `EvidenceWireRecord`.
   - Don't filter with `isKnownEvidenceRecord` in a sink: the records left out are lost, though acknowledged.
   - `verifyEvidenceChain` must pass over what the sink returns (O1).
   - `ts` may go down between records (a clock reset, O2). Order follows `evidenceSeq`, never `ts`.
5. **Fails closed.**
   - An already-aborted `signal` must make `write` reject, or resolve without acknowledging any new record (S1).
   - A `write` cut off partway, then replayed, leaves each record once and no torn record (S2).
   - While its storage is down, `write` rejects and never acknowledges (S3).
6. **`close()`** releases resources. After it, the drain calls nothing.
7. **`checkpoints`** is present only when the sink keeps checkpoints (§9.5).

The reference sink is `fileEvidenceSink`. MCPack's own file sink, configured as `config.evidence.sink`, is used as it is, not through an adapter.

### 9.5 `CheckpointStore` **[PUBLIC, STABLE]**

<!-- contract -->
```ts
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
```

**The behaviour a store must meet:**

1. **One chain per deployment.** A store serves one deployment's chain; `latest` and `append` concern that chain only.
   - A `'remote'` store is configured with its deployment.
   - A `'local'` store may learn its deployment from its first accepted append. The reference file store does: `fileEvidenceSink` takes no deployment. From then on it refuses every other deployment's checkpoint.
2. **Compare-and-append**, which applies only to a well-formed checkpoint for this deployment (rule 5):

   | Case | Answer |
   |---|---|
   | The store holds nothing and `cp.prev` is null | Append, `{ ok: true }` |
   | `cp` is canonically equal (RFC 8785) to the latest | `{ ok: true }` again (an idempotent acknowledgement) |
   | `cp.prev` is the latest's digest, `cp.seq` is greater and `cp.evidenceSeq` is no smaller | Append, `{ ok: true }` |
   | Anything else | `{ ok: false, reason: 'conflict' }`, with the history unchanged. This includes a fork (`cp` extends an older checkpoint) |

   - The latest's digest uses the latest's own `setting.alg`, not a fixed method.
   - `ts` is not part of the rule: a lower `ts` that extends the latest is accepted (C4).
   - Resolving `ok: true` is the acknowledgement: the checkpoint is then durable.
3. **`latest`** returns the last acknowledged checkpoint, canonically equal to what was appended (R1), also from a fresh instance (R2). It returns null only when the deployment's chain is empty.
   - A store that can't read its data must reject, never answer null (X1). Null means "empty", and startup would then refuse unless the operator confirms a fresh store (`enableCheckpointsAtSeq`).
4. **Failures reject.**
   - A failed append rejects and never answers `ok` (X2).
   - An already-aborted `signal` makes either call reject, with the history unchanged (X3).
   - A local store never returns a torn append from `latest` (X4).
   - Wrong credentials make calls reject, not answer null (R4).
5. **Refusals of bad input.**
   - `append` rejects, and never answers `ok` or `conflict`, when:
     - `cp` fails MCPack's checkpoint check (exactly the ten fields, `v: 0`, digests, `evidenceSeq ≤ seq`, a `sha384` policy hash) (V1);
     - or `cp.deployment` isn't the deployment the store serves (V2).
   - The rejection is an `Error` with a fixed message. It never quotes the checkpoint's keys or values. The check's own messages are fixed texts: `it is not an object`, `its fields are not exactly the ten Checkpoint fields`, `v is not 0`, and the other checks' existing fixed texts.
   - **Order.**
     - The shape check runs first, before any read, lock or file creation.
     - The deployment check uses the latest checkpoint the store reads for the chain rule, before anything is written.
     - A refused checkpoint never creates a file or changes the history.
   - `conflict` keeps one meaning: your view of the latest checkpoint is stale.
6. **Appenders and isolation, by `location`:**
   - **`'local'`: one appender.**
     - Only one process appends at a time. In MCPack that is the copy holding the drain duty and its lock.
     - Concurrent appends on one instance must still give exactly one `ok` (C5).
     - Two instances over one storage are not required to serialise (C6 doesn't apply).
     - A local store holds one deployment (rule 1; R3, V2).
     - A local store is never the off-machine tamper alarm (ADR-001 §4.8).
   - **`'remote'`: several appenders.**
     - Two instances appending concurrently to the same chain must give exactly one `ok` (C6).
     - Stores opened for two deployments on one storage never see each other's checkpoints (R3, V2).
     - Only a remote store counts as the off-machine tamper alarm (ADR-001 §4.8). The alarm detects a rolled-back journal at startup; enforce mode never waits on the store to decide a call.

**The reference store** is `fileEvidenceSink({ dir }).checkpoints`, `location: 'local'`. It meets rule 5.

### 9.6 `Checkpoint` **[PUBLIC, STABLE]**, closed

<!-- contract -->
```ts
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
```

**Forward compatibility:**
- `Checkpoint` is closed. It has exactly these fields, and 2.x adds none.
- A checkpoint's digest (`prev` of the next one) covers its canonical JSON. A new field would make old and new gates disagree on every digest.
- A change to the shape is `v: 1`. A gate that reads a `v` it doesn't know from `latest()` refuses startup, naming the version: it fails closed. A `v` it doesn't know is a whole number from 1; any other value of `v` fails the checkpoint check. The reference file store hands such a checkpoint to startup as it is, so startup can name the version.
- Startup refuses anything else that fails the checkpoint check.
- A store must return exactly what it acknowledged. It must not add fields or metadata.

### 9.7 `verifyEvidenceChain`

`verifyEvidenceChain(records, { setting })` takes the records a sink holds (`Iterable<unknown>`) and checks their shapes and hash chains under the deployment's hash setting; it reads every method `HashAlg` names (§10). It is how a reader, and the conformance suite (O1–O3), checks what a sink returns. `readFileSinkRecords` (§15.4) reads the reference sink's files in the order it takes them.

It accepts a record of a phase this version doesn't know (§9.1). What it can't see:
- whether such a record's own fields make sense, or were made with the right key;
- the state and event records between two evidence records. The journal's own check, `mcpack journal verify`, reads those.

Its result doesn't say how many such records it accepted. Count them with the guard: once the result is `ok`, `(records as EvidenceWireRecord[]).filter((r) => !isKnownEvidenceRecord(r)).length`. `mcpack journal verify` prints their number and phases for a journal.

### 9.8 D9, as a sink sees it

When the buffer (the evidence in the journal the sink hasn't acknowledged) nears its limit, the disk runs low or the journal fails, MCPack refuses the calls that would run or be held, and records the refusals while the journal still takes writes (a failed journal takes none). Nothing the journal accepted is ever dropped: the buffer is the journal itself, and the sink gets every record once it is back. For a sink this means:

- **A sink that is down, or slower than `sinkTimeoutMs` per 1 MiB batch, makes the gate refuse work** once the buffer reaches its limit (256 MiB by default). B2 (§14.4) checks the bound.
- **A sink that comes back** receives the backlog from its last acknowledged record, in order, as replays and new batches (§9.4).
- **D9 refuses in both modes.** A watch copy refuses a call that would be forwarded, and a plan that would be approved, under the same causes and rules as an enforce copy (`evidence.buffer_full`, `journal.disk_low`, `journal.failed`): nothing is dispatched unrecorded. There is no watch-mode `gap` record. A `gap` record now has only the causes `'torn_tail'` and `'accepted_truncation'`, and it no longer carries `gapCount`. A journal holding a `gap` record with the cause `'unrecorded'` (written by an earlier development build) is refused at open as damaged.
- **The refusal names its cause at the commit.** The commit that finds the buffer unavailable answers with its cause, so the rule is the cause as it stood at the refusal. A copy that was superseded in between answers `journal.superseded`. A commit that didn't resolve (a timed-out call hold or plan) is answered `UNAVAILABLE: The server couldn't confirm whether this call was recorded. If it was, it may still be held for approval and run.` with the decision ID and no advice to retry, and no record is written; if the batch lands later it is an ordinary hold or plan.

The operator's view (the reserves, the causes, the log line, `refusedD9`) is in [docs/evidence.md](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9).

### 9.9 Rule IDs and fact names **[DOCUMENTED]**, with a 2.x rule

- **Record shapes** are [PUBLIC, STABLE] (§9.1).
- **Rule IDs and fact names** are [DOCUMENTED] with one rule: 2.x may add them, never rename or remove them, and a reader must ignore ones it doesn't know.
- **The catalogue** is [docs/evidence-rules.md](evidence-rules.md) ("Evidence vocabulary"): every rule ID core writes, with its phase or phases and its meaning; the templates that build some of them, such as `raw_scan.<reason>` and `hold.<outcome>`; the reserved prefixes and IDs (§3.4); and every built-in fact name. Four rule IDs were renamed before 2.0.0 freezes them; the catalogue lists the new names.
- **Phase 21A's rule IDs** are in the catalogue and in the same freeze: `hold.approvers_incompatible`, `plan.approvers_incompatible`, `hold.too_many_rules`, `hold.request_too_large`, `rules.other_hold`, `hold.legacy`, `plan.legacy`, `plan.watch_only`, and the D9 causes `evidence.buffer_full`, `journal.disk_low`, `journal.failed`, `journal.durable_timeout` and `journal.superseded` on a call's `denied` record.
- **Phase 21B's rule IDs** so far: `hold.upstream_changed` and `plan.upstream_changed`.
- **Deployment text is outside it.** A rulebook's own rule IDs and a configured engine's rule IDs are deployment text. They appear as written, and they are not in the frozen list.
- **The test that pins it.** `test/evidence-vocabulary.test.ts` collects every rule ID and template from `src/`, and fails:
  - when the catalogue lacks one;
  - when an ID or fact name in a released version's frozen list is missing from the code or the catalogue. The list is `test/fixtures/evidence-vocabulary-2.0.0.json`, written once at the 2.0.0 release and never edited; each later release adds its own frozen list.
- **Before 2.0.0.** While the fixture doesn't exist, the test checks the code against the catalogue only. It also asserts that `package.json`'s version is below 2.0.0, so the release can't ship without the fixture.

### 9.10 Watch mode: `wouldBe` and `cumulativeSkipped` **[PUBLIC, STABLE]**

Operators: [watch mode](watch-mode.md) is the guide to this section; this section is the contract.

A watch copy forwards what enforce mode would refuse on risk, and records what enforce mode would have done. It checks answers and keeps sessions as enforce mode does (§3.5, §3.6): a session condition sets `wouldBe` with the stage `rules`, and refuses nothing. The two fields and the stage type are copied from `src/contracts.ts` in §9.1 (`WouldBeStage`, `CallerEvidenceRecord.wouldBe` and `.cumulativeSkipped`).

- **On which records.** `wouldBe` is on a watch call's `authorized` record and on a watch `plan` record of an approved `declare_intent`, never elsewhere and never in enforce mode. It is absent when enforce mode would have allowed the call. `cumulativeSkipped` is on the same records: on `authorized`, the checks the call reached; on a watch `plan` record, always `plan_admission`.
- **One decision record per call,** then its completion record: `outcome: 'allow'` says what happened, `wouldBe` what enforce mode would have done. No second record, no new phase, no `watch.*` rule ID.
- **Stages are names, not numbers.** A later release can move or split a stage. `WouldBeStage` is an open union; readers ignore a value they don't know.
- **The strictest outcome wins:** a rule-engine hold and a configured engine's deny give `{ outcome: 'deny', stage: 'engine' }`. The first stage that would refuse decides, and no later stage is evaluated. A configured engine is told `mode: 'watch'` (`CallContext.mode`), and an engine that branches on it makes the prediction its own.
- **`rulesFired`** holds what enforce mode would record: the refusing stage's rule, or every engine's hits; for a hold, the holders' rule IDs in firing order without repeats, as the `held` record has them (§4).
- **What still refuses in watch mode.** A closing or superseded copy; the raw scan, identity and transport limits; role visibility (`Unknown tool`); the `forbiddenFor` rule; the always-on argument checks (`args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type`, and `args.unknown_key` where the schema sets `additionalProperties: false`); and D9 (§9.8). Nothing malformed is forwarded.
- **What is only predicted.** A strict-parse failure (`args.*`, `target.*`, `measure.*`), the clock alarm, a plan check, a rolling cap, the rule engine and the configured engine, hold admission's stateless checks, and the record's own fit: each is forwarded with `wouldBe` deny (or hold for a rule or engine that holds). A call with no usable plan is forwarded with `wouldBe` `{ outcome: 'deny', stage: 'plan' }`.
- **Every forwarded call carries its arguments as sent** (reserved arguments removed, keys in the parsed object's order). A request that omits `arguments` is forwarded without them by wrap and proxy mode; a build-mode handler still receives `{}`. An operator's own tool in proxy mode follows the rule for build mode. A watch call takes the unreserved path for every tool: its `authorized` record is durable before dispatch and its `completed` record follows, but it makes no reservation, no operation ID, no idempotency key and no MCPack `_meta` key, and has no handler timeout.
- **Nothing is charged** in 2.0: no usage window, rolling cap, plan counter or operation record changes. Single-call thresholds are still evaluated, every cumulative check as if the stored usage were zero. `cumulativeSkipped` names the checks that were not evaluated cumulatively: `approval_window` (a threshold above zero), `rolling_cap`, `plan_usage` and `plan_admission`. **An absent `wouldBe` is never a tested cumulative pass.** What an engine sees in watch: `usedInWindow` 0, each target's `usedInWindow` 0 and a plan's `used` zeros. `CallContext.remaining` is set in neither mode in 2.0: the field stays in ADR-004 v1's type, optional, and an engine must not depend on it.
- **Plans.** `declare_intent` in a watch copy creates the plan as enforce mode would, except that what enforce mode would hold or deny on risk is approved with `wouldBe` (`'plan_targets'`, `'plan_caps'`, `'plan_engine'`). No plan hold is made and no approver is asked. A watch copy's plan admission uses its own keys and doesn't predict enforce mode's. An enforce copy refuses any plan a watch copy approved, with `plan.watch_only` (hint `expired`): the agent declares again. A watch call's `authorized` and `completed` records name the plan the call presented and would have used (`planId`), as an enforce copy's records do for the same call: the plan stage 6 found usable, once the plan check and the rolling caps have passed; otherwise `null`.
- **Duties.** `drain`, `compaction`, `sweep` and `events` run as in enforce mode; the `listener` duty is not taken (§7.2).
- **Metrics and analytics.** A forwarded call is a `call` event whatever `wouldBe` says; the counts are in §13.1.

## 10. Hashes, keys and sealing

Every persisted hash names its method. Keyed hashes name their key, never the key itself.

<!-- contract -->
```ts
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
```

- **2.0 writes SHA-384 only.** No configuration chooses another method.
- **Reading.** `HashAlg` keeps `'sha256' | 'sha384' | 'sha512'` for reading and verifying: `verifyEvidenceChain`, `mcpack journal verify` and a checkpoint store's digest (§9.5 rule 2) accept all three.
- **`policyHash` is a fixed SHA-384 identifier,** in lowercase hex, not a hash setting.
- **ADR-004 v0's "A deployment may still choose SHA-256" is withdrawn.** A configurable method comes later, as an addition.
- **Keys.** A deployment has five key purposes (`request`, `requestState`, `content`, `webhook`, `principal`), each with an active key and retired keys, from `configKeyProvider`, `fileKeyProvider` or a `KeyProvider` of your own (enforce mode refuses the first, and the second for a file on a disk: §13.4); `mcpack keys init` writes a key file (§15.3). Held requests and results are sealed with AES-256-GCM. Switching keys or the hash method is an operator procedure ([docs/journal.md](journal.md#switching-keys-or-the-hash-method)). A content-key or hash-method switch closes the live holds and plans made under the old setting. A run on approval it finds still running becomes a dead letter, as when the sweep finds a stopped copy's run (`copy_died`): its execution's `errorClass` is `switch`, and the batch that changes the hold writes an `uncertain` record with `hold.uncertain` and `hold.switch` and raises one `hold.uncertain` event. When that record can't be made, the hold is a dead letter all the same, and the start logs the operator line in §13.2.

## 11. The state store **[INTERNAL]**

`StateStore`, `CommitBatch`, `Versioned`, `RecoveryReport`, the file store and the lock module are unexported and [INTERNAL]. The journal (`journal.dir`) is the only store enforce mode runs on. The storage contract is published with cluster mode, after 2.0.

## 12. Configuration

Configuration is [PUBLIC, STABLE] and documented where it is used; v1 refers to it rather than repeating it:

- **Identity, roles and the three modes:** the README and the types `MCPackConfig`, `MCPackServerConfig`, `MCPackProxyConfig`, `IdentityConfig`.
- **The rulebook and the manifest** (`config.manifest = { file, hash }`, tool pins, code hooks): [docs/manifest.md](manifest.md).
- **The journal** (`journal.dir`, `durableWaitTimeoutMs`) and the `mcpack` command: [docs/journal.md](journal.md).
- **Evidence** (`config.evidence`: profile, sink, `sinkTimeoutMs`, `bufferLimitBytes`, checkpoints): [docs/evidence.md](evidence.md).
- **Approvals, the approver listener, dead letters, hold events and webhooks:** [docs/approvals.md](approvals.md).
- **Analytics** (`getAnalytics()` on the handle): the README and [docs/analytics.md](analytics.md).
- **Keys and credentials at rest:** in enforce mode only in memory or from a `KeyProvider` (§13.4).

Unknown configuration keys are refused at startup.

## 13. The operational surface

### 13.1 `handle.metrics()` **[PUBLIC, STABLE]**

`MCPackMetrics` (`v: 1`) is one copy's counts and timings. Readers ignore fields they don't know. Two fields were added in Phase 20, and `upstreams` in Phase 21; `v` stays `1`:

`upstreams` holds each tool server of a proxy gate, stdio and HTTP, under its ID:

<!-- contract: MCPackMetrics members: upstreams -->
```ts
interface MCPackMetrics {
  /**
   * Proxy mode: each tool server under its ID; `{}` without one. Look an ID up with `Object.hasOwn`. Counts since this
   * copy started; `answered`, `refused`, `notSent` and `unknown` count `tools/call` requests, each once.
   * @since v2.0 (Phase 21)
   */
  readonly upstreams: Readonly<
    Record<
      string,
      {
        readonly transport: 'stdio' | 'http';
        /**
         * An open union: readers ignore a value they don't know. `exited` (stdio): it exited or no longer takes calls, and
         * stays so until a restart. `unreachable` (HTTP): what MCPack last sent couldn't be delivered, or no session could
         * be opened; the next call tries again, and `state` can stay so until a call sent after that has ended. `changed`
         * (HTTP): it lists other tools than at startup; no call is sent until a restart. A server that refuses MCPack's
         * credential is `serving`, also while a session is opened: `refused` counts calls answered with a status from 400
         * to 499, and calls that found no session are `notSent`.
         */
        readonly state: 'serving' | 'unreachable' | 'changed' | 'exited' | (string & {});
        /** Calls with the tool's own answer, an error or a withheld one included. */
        readonly answered: number;
        /** HTTP: calls answered with a status from 400 to 499. Always 0 for stdio. */
        readonly refused: number;
        /** Calls that never left the gate. HTTP: also one the gate cancelled before it was sent. Stdio: the calls made after the server had gone. */
        readonly notSent: number;
        /** Every other call: it may have run. Stdio: also every call the gate cancelled or timed out. */
        readonly unknown: number;
        /** HTTP: sessions opened, the first included. Always 0 for stdio. */
        readonly sessions: number;
        /** HTTP: messages withheld because they repeated a credential or the session ID. Always 0 for stdio. */
        readonly withheld: number;
      }
    >
  >;
}
```

For an HTTP upstream a call the gate cancelled is `unknown` if it was sent and `notSent` if not. For a stdio upstream such a call is always `unknown`, as its evidence record says.

<!-- contract: MCPackMetrics members: clock.recordsLost duties -->
```ts
interface MCPackMetrics {
  readonly clock: {
    // … the other clock fields …
    /** Clock evidence records lost: `raised` or `cleared` records the store refused twice (when written and once more with the next batch), and at a clean shutdown those not confirmed written by the close deadline or not tried because the store had failed. Count since this copy started. */
    readonly recordsLost: number;
  };
  readonly duties: null | Readonly<
    Record<
      'listener' | 'events' | 'drain' | 'sweep' | 'compaction',
      {
        readonly held: boolean;
        readonly epoch: number;
        readonly takeovers: number;
        /** This copy's writes for the duty refused because the duty's record had changed since the copy read its fence: another copy's compaction restated it, or another copy took the duty. Counted when the duty's re-read confirms it; refusals for other reasons aren't counted. Count since this copy started. */
        readonly fenceRefusals: number;
      }
    >
  >;
}
```

- **`clock.recordsLost`:** clock evidence records lost: `raised` or `cleared` records the store refused twice (when written and once more with the next batch), and at a clean shutdown those not confirmed written by the close deadline or not tried because the store had failed. Count since this copy started.
- **`duties.<name>.fenceRefusals`** (for `listener`, `events`, `drain`, `sweep` and `compaction`, beside `held`, `epoch` and `takeovers`): this copy's writes for the duty refused because the duty's record had changed since the copy read its fence: another copy's compaction restated it, or another copy took the duty. Counted when the duty's re-read confirms it; refusals for other reasons aren't counted. Count since this copy started. All four fenced duties report; the listener duty makes no fenced commits, so its count stays 0.
**Phase 21 adds** a mode report and four watch-mode counts; `v` stays `1`:

<!-- contract: MCPackMetrics members: copy decisions.wouldDeny decisions.wouldHold plans.wouldDeny plans.wouldHold -->
```ts
interface MCPackMetrics {
  readonly copy: {
    readonly writer: number | null;
    readonly generation: number | null;
    readonly startedAt: number;
    /** 'enforce' when config.enforce is given, else 'watch'. */
    readonly mode: GateMode;
    readonly enforcement: {
      /** Whether the separate-OS-user check ran: false for a deployment with neither config.enforce nor a rulebook, manifest or risk engine. */
      readonly checked: boolean;
      /** Every check that failed, by ID, in the order the check runs them (`CHECK_IDS`); empty in enforce mode. An open set: readers ignore IDs they don't know. */
      readonly failed: readonly string[];
    };
  };
  readonly decisions: {
    // … allowed, denied, held, refusedD9, refusedClock …
    /** Watch mode: calls forwarded that enforce mode would have denied, and would have held. Count since this copy started; 0 in an enforce copy. */
    readonly wouldDeny: number;
    readonly wouldHold: number;
  };
  readonly plans: {
    // … approved, held, unusedBursts, refusals …
    /** Watch mode: plans approved that enforce mode would have denied, and would have held. Count since this copy started; 0 in an enforce copy. */
    readonly wouldDeny: number;
    readonly wouldHold: number;
  };
}
```

Phase 21C adds `responses`: `null` when sessions aren't in use (§3.6). Runs on approval count as direct calls do; a check-back that is asked to come again counts nowhere.

<!-- contract: MCPackMetrics members: responses -->
```ts
interface MCPackMetrics {
  /**
   * Tools' answers and sessions (docs/contracts.md §3.5, §3.6), since this copy started; null when sessions aren't in use.
   * Each counts answers, once each.
   * @since v2.0 (Phase 21)
   */
  readonly responses: null | {
    /** Answers the hook checked in time, with well-formed output. */
    readonly checked: number;
    /** Answers that left a mark on the session. */
    readonly unscreened: number;
    /** Answers not shown to the caller because their record failed. */
    readonly withheldFailed: number;
    /** Answers not shown to the caller because their record wasn't on disk when the wait ended. It may have landed later. */
    readonly withheldSlow: number;
  };
}
```

`checked` and `unscreened` are counted when a check ends, the other two when the caller gets §3.6's fixed text. Without the hook the first two stay 0. Two operator lines go with them **[DOCUMENTED]**, each at most once a minute, the tool's name escaped:

- `MCPack: an answer couldn't be checked (<reason>, tool "<name>"); rules on unscreened answers apply to that person for up to 48 hours.`
- `MCPack: an answer was withheld (<the journal failed | not on disk after 10 seconds>, tool "<name>", decision <id>).`

Neither is printed when the cause is a damaged session record: a copy prints one line about each such record instead, without a name. The counts are the same.

- **`copy.mode`** is this copy's mode, and **`copy.enforcement`** the report of the separate-OS-user check (§13.4): `checked` and the IDs that `failed`.
- **`decisions.wouldDeny` and `decisions.wouldHold`** count forwarded calls that enforce mode would have denied or held; `decisions.allowed` counts every forwarded call, so these are counted beside it, not instead. `decisions.held` stays 0 in watch mode. A call forwarded under `clock.unavailable` is in neither `clock.refusals` nor `decisions.refusedClock`.
- **`plans.wouldDeny` and `plans.wouldHold`** count approved plans that enforce mode would have denied or held; `plans.held` stays 0 in watch.
- **`evidence.unrecorded`** is gone (§9.8); `evidence.gapRecords` stays, since a repaired torn tail also writes a `gap` record.
- **After `destroy()`.** `metrics()` stays readable after `destroy()` resolves, with the last values (§15.1). The shutdown part of `recordsLost` is visible only then.
- **Compaction's write-lock hold** stays internal until incremental compaction is decided.

### 13.2 Operator lines **[DOCUMENTED]**

MCPack writes operator lines to stderr, each starting `MCPack: `. Software shouldn't parse them. Beside the startup refusals and the lines in [docs/journal.md](journal.md#messages) and [docs/evidence.md](evidence.md#messages), these are part of v1:

| When | Line |
|---|---|
| An engine's output was cut (§3.3 rule 6) | `MCPack: risk engine "<name>@<version>" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.` |
| A token's principal over the identity limits (§2.3) | `MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (…). …` (in full in §2.3) |
| A principal from outside over the identity limits (§2.3) | `MCPack: <source> gave a principal over MCPack's identity limits; it was refused.`, where the source is `the identity resolver`, `a caller of handle.approvals` or `a caller of createGate` |
| Swap or core dumps, at each start in enforce mode | `MCPack: warning: keys in memory could reach this machine's disk: <it has swap / the gate may leave a core dump>. See docs/enforce-mode.md.` |
| A role that names a tool no tool server and no tool of your own has (proxy mode), once for each such role at each start | `MCPack: role "agent" lists names that no tool has: "work" (write "files.work"), "nope".` (with the full name to write when a server lists that bare name; after ten names, ` and 3 more`) |
| `destroy()` given an invalid `timeoutMs` (§15.1) | `MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.` |
| A step of the shutdown failed (§15.1) | `MCPack: at shutdown, <step> failed (<message>); the shutdown went on.` |
| `createApproverListener()` after `destroy()`: the promise rejects with this message (§15.1) | `MCPack: handle.destroy() was called; this copy starts no approver listener.` |
| A duty taken over (at run time) | `MCPack: took over the drain duty at epoch 4 from writer 2, whose heartbeat hadn't moved for 15.2 s.` (`from a copy with no epoch record`, or `from writer unknown`, when the record doesn't name one) |
| A duty lost (at run time) | `MCPack: lost the drain duty: its epoch 3 was replaced by epoch 4 (writer 3); this copy stops its work and stands by.`, or `… its epoch 3 is no longer in the journal; …` |
| A duty given up (at run time) | `MCPack: gave up the drain duty at epoch 3: the journal couldn't be read (…); this copy stops its work and takes no duty until it can read the journal again.` |
| A heartbeat file that can't be written | `MCPack: the drain duty's heartbeat file can't be written (EACCES). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of <journal.dir>/duties/drain.hb.` (once per duty) |
| A duty's fence gone stale while held (at run time) | `MCPack: warning: the sweep duty's fence went stale while this copy held it (epoch 3): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.` (only after one of the duty's writes was refused on the stale fence, which is then renewed at once; once while the copy holds the duty) |
| A switch that closed running holds without their record | `MCPack: warning: the hash or key switch closed 2 running holds without an evidence record (the old content key "c1" isn't loaded, or the record couldn't be built).` (the holds are dead letters all the same) |
| Holds and plans made under another rulebook, at each start in enforce mode (§6) | `MCPack: 3 call holds and 2 plans were made under another rulebook and can't be used while this one is in force.` |
| Dead letters that no role may settle, at each start in enforce mode (§6.4) | `MCPack: 2 dead letters can't be settled: no rule in force names a role for them (their tools aren't served any more, or their rules have no deadLetter). Put the tools and their deadLetter rules back and start again, or wait until their retention ends.` |
| A kept file that couldn't be deleted | `MCPack: warning: compaction couldn't delete its kept file (journal.kept), which nothing waits for (…). The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.` |
| A watch copy's approver listener (§7.2), once per copy | `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` |
| The separate-OS-user check's report (§13.4), once per copy | `MCPack: enforce mode: the separate-OS-user check passed: …`; `MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. …` |
| A kept file past its deadline | `MCPack: warning: compaction's kept file (journal.kept) is past its raw-data deadline, but the evidence sink has acknowledged evidence only through … of the … it holds; …` |
| An empty or missing journal beside a kept file (a startup refusal; added 2026-12-28, as are the rows below) | `MCPack: the journal is empty, but its journal.kept (the journal from before the last compaction) is there, so this isn't a first start and the gate won't start: …` (or `… is missing, …`) |
| A kept file that can't be read (a startup refusal) | `MCPack: journal.kept (the journal from before the last compaction) is there but can't be read (EACCES), so it isn't known whether its evidence was sent, and the gate won't start. Make it readable and start again, or, to go on without the evidence in it, move it out of the journal directory and keep it. …` |
| A kept file whose compaction record an accepted truncation cut, once | `MCPack: warning: the journal lost the record of its last compaction (an accepted truncation), so it isn't known whether the evidence in journal.kept was sent. The file stays until the evidence sink has all of it: what the sink had not acknowledged by that compaction is sent from it, as far as it can be read. …` |
| A kept file whose evidence may not be sent, at each start | `MCPack: warning: it isn't known whether the evidence in journal.kept was sent: the file isn't the journal that this one's last compaction replaced, or it is damaged, or it was away or damaged when its evidence was due. It stays; the next compaction renames it journal.kept-<unix ms>. …` |
| Such a file renamed (at run time) | `MCPack: warning: compaction renamed journal.kept to journal.kept-1700000000000, as it isn't known whether its evidence was sent. MCPack neither reads nor deletes that file, deleted data in it included: check it, then move it away. …` |
| Evidence that can't be sent, at each start until the sink has acknowledged something after it | `MCPack: warning: evidenceSeq 41 to 62 won't be sent: nothing records that the evidence sink acknowledged it, and it couldn't be read from the journal or from journal.kept (missing, damaged, another journal's, or begun after it). Sending goes on at evidenceSeq 63. Check whether the sink has what is before it. …` |
| A kept file that can't be read while the gate runs, once, and once when it can be again | `MCPack: warning: journal.kept can't be read (EIO), and evidence the sink hasn't acknowledged is read from it. Nothing after that evidence is sent until it can be read; the gate tries again every few seconds and says when it goes on. …`, then `MCPack: journal.kept can be read again; sending evidence goes on.` |
| Another record under a number the file sink holds, at run time | `MCPack: the evidence file sink in /var/lib/mcpack/payments/evidence holds another record with evidenceSeq 61 than the journal has, so it stored and acknowledged nothing of this batch: the journal's evidence went back (an accepted truncation, a restored backup or a new journal), and its new records reuse numbers the sink's files hold. The evidence stays in the journal, and calls go on until the buffer is full. Stop every copy, move that directory aside and keep it, then start again: see docs/evidence.md, "Accepting the loss".` (once, until the text changes or the sink acknowledges something again; `sinkFailures` counts every try) |
| A record the file sink should hold is in none of its files, at run time | `MCPack: the evidence file sink in /var/lib/mcpack/payments/evidence can't tell whether it held the journal's record with evidenceSeq 61: its files go past that number, but none has the record, so it stored and acknowledged nothing of this batch. If old evidence files were moved away, put the one with that record back until the sink has caught up. If the journal's evidence went back (…), see docs/evidence.md, "Accepting the loss".` (as above) |

For an HTTP upstream, the lines in [proxy mode](proxy.md#operator-lines) are part of v1 too.

The kept file is compaction's replaced journal, `journal.kept`; `journal.md` says what to do about each of its lines.

### 13.3 CLI exit codes **[PUBLIC, STABLE]**

`mcpack` and `mcpack-approve` share one set of exit codes: 0 done, 1 refused, 2 usage error, 3 damage (something that can't be read or pinned), 4 I/O. Each command's own meanings are with the command: `mcpack manifest pins` (§15.2), `mcpack keys init` (§15.3), the rest in [docs/journal.md](journal.md#the-mcpack-command) and [docs/approvals.md](approvals.md#exit-status). Usage and output texts are [DOCUMENTED].

### 13.4 The separate-OS-user check and `config.enforce` **[PUBLIC, STABLE]**

Operators: [enforce mode](enforce-mode.md) is the guide to this section (the reference layout, the launcher and the grant, `mcpack enforce check`); this section is the contract.

**Mode.** A deployment that gives `config.enforce` runs in enforce mode and refuses to start when a check fails; it never falls back to watch mode. One that doesn't runs in watch mode. `config.mode` is gone: naming it is a startup error.

```
MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.
```

**`EnforceConfig`** is exported from `@llvs/mcpack`. Its members:

| Member | What it says |
|---|---|
| `launcher` | How the gate is started: a root-controlled chain fixes the working directory, environment and command line before Node runs, and the gate compares what it sees with these fields. `wrapper` (absolute, root-owned), `serviceFile` (optional), `cwd`, `command` (`[process.execPath, ...process.execArgv, ...process.argv.slice(1)]`, element by element) and `env` (every variable the launcher sets, with its exact value; `PATH` and `HOME` required) |
| `paths` | At most 64 more paths the gate's user must own with no group or other access |
| `upstreamCode` | Proxy mode, required there for a stdio upstream: the root-owned code the upstreams run, 1 to 64 paths. A directory is walked as a code tree; a file names a program |
| `declaredPrograms` | Proxy mode: programs the operator vouches for (an interpreter such as Perl or Python, or any program that isn't this machine's own native executable), at most one entry per upstream and 64 in all: `{ upstream, program, code }`. For an upstream named here the `upstream` check skips its refused list, its identification of the program's form and Node's option allow-list, and reports `declared`, not `pass`. The rest still applies, and MCPack doesn't learn the program's search path or loader variables: the protection is only as good as `code`. An upstream reached by URL can't be named here |
| `declaration` | What the check can't see, in the operator's words; every statement `true`: `noAgentRunsAsGateUser`, `agentCannotBecomeGateUser`, `startedOnlyThroughLauncher`, `toolsCannotActAsGateUser`, `approvalsFromElsewhere`, `noSecretReadableFromDisk`; for a gate that starts a tool server itself (a stdio upstream), one or more, `stdioServersTrustedAsGate`; and, on WSL, `windowsSideTrusted` |

**Node options.** `launcher.command`, and a Node upstream's command, may give Node only the options in [enforce mode's list](enforce-mode.md#nodes-option-allow-list). `--disable-sigusr1` is on it where Node has it (22.14.0 and later in the 22 line, 23.7.0 and later); on an earlier Node it is refused, with a text that says so (for an upstream's command; the gate's own command doesn't get that far, because such a Node itself refuses to start). It stops Node opening its debugger when the process gets `SIGUSR1`, which another process of the same user can send. It does not contain a hostile server.

**`mcpack enforce check --ca <file>`** may be given once for each remote server's CA file. Each file is judged, and `owner` and `mode` each name the first one that fails; a file named twice is judged once.

**`stdioServersTrustedAsGate`** (Phase 21D) says that the operator trusts every tool server MCPack starts itself like MCPack. Such a server runs as the gate's user: it could read every key and credential, approve calls and change the record, and no setting of MCPack's prevents it. Without the statement the `declaration` check fails and names the servers, before a credential file is read and before anything is started. The two ways out are the server's HTTPS address and [its own user](enforce-mode.md#the-tool-server-as-its-own-user). Given without such a server, it is accepted and says nothing. In watch mode one startup line for each such server says it instead [DOCUMENTED]:

```
MCPack: this gate starts tool server "files" as the gate's own user: it could read every key and credential, approve calls and change the record.
```

**The checks.** Twelve, run in this order, each with a status of `pass`, `fail`, `declared` or `unreadable`: `root`, `privileges`, `ancestor_user`, `owner`, `mode`, `secrets`, `launcher`, `upstream`, `sudo`, `wsl`, `developer_approver`, `declaration`. The set of IDs is open: a reader ignores an ID it doesn't know. `secrets` is `declared`, never `pass`, when the deployment has a key or credential: MCPack sees that the system reports a memory file system, not where the file came from. `upstream` is also `declared`, never `pass`, for an upstream MCPack reaches by URL: it can't see what the server runs. `declared` and `unreadable` are not failures; an `unreadable` `sudo` or `ancestor_user` is covered by the declaration. `wsl` is `declared` on WSL when `windowsSideTrusted` is `true`, and fails on WSL without it (so `mcpack enforce check`, which reads no declaration, fails there). The gate runs the check in both modes for a gated deployment; in watch mode a failure blocks nothing.

**Keys at rest.** In enforce mode a key file, a `secretFiles` or a `secretHeaders` file must be on `tmpfs` or `ramfs`, `config.keys` must not hold the keys themselves, and `launcher.env` must name no variable that looks like a credential. Otherwise `secrets` fails. No setting turns this off. A `KeyProvider` of the operator's own is accepted on the operator's word.

**The report [DOCUMENTED],** to stderr (stdout is the protocol on stdio), once per copy:

```
MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; …; owner pass (12 paths); …; sudo unreadable (config.enforce.declaration covers it); …. Tamper alarm: remote.
MCPack: config.enforce is given, but the separate-OS-user check failed: <id> (<detail>); <id> (<detail>). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.
MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. The separate-OS-user check as enforce mode would run it: <items>. Tamper alarm: <alarm>. See docs/enforce-mode.md.
```

`Tamper alarm:` is `remote`, `local (not off-machine)` or `none`. A detail is fixed text from the check; its paths are display-escaped, and no secret and no environment value is in one.

**Where else it shows.** `handle.metrics().copy.mode` and `.copy.enforcement` (§13.1), and the journal's `writer` record, which carries the copy's `mode` and `enforcement { checked, failed }` (the IDs only, at most 16). In proxy mode also the `start` evidence record (§9.1), which reaches the sink: the tool servers the copy started and the statements given. A writer record written before Phase 21 has no `enforcement` and is still read. `mcpack journal verify` prints one `writer:` line per writer record, and a `writers` key in `--json`, additively.

**`mcpack enforce check`** is a dry run of the file and account checks for one gate user, to run before the first start. It runs the checks that need no running gate (`root`, `privileges`, `owner`, `mode`, `secrets`, `sudo`, `wsl`) and prints the five it can't run (`ancestor_user`, `launcher`, `upstream`, `developer_approver`, `declaration`) as `not run here`, a word only this command prints. **Exit codes** are the shared set (§13.3): 0 no check it ran failed, 1 a check failed (an unreadable path included), 2 usage error, 4 I/O error. Exit 0 still lists every `unreadable`, `declared` and `not run here` item, so a clean exit never reads as "everything verified". `--json` prints `{ "checks": [{ "id", "status", "detail" }] }`; the output text is [DOCUMENTED], and a stable machine interface is not promised in 2.0. `--policy-root <dir>` reads `sudoers`, `doas.conf` and `nsswitch.conf` from `<dir>/etc/`, and must name an existing directory. `--secret <file>`, once for each credential file, is judged as a private path that must be in memory; `--keys` is too. Without either, `secrets` is `not run here` too. `--ca <file>` judges a remote upstream's `caFile`: root's, like every directory above it, and not a link; it may be given once for each server.

### 13.5 The mode across copies and generations **[PUBLIC, STABLE]**

- **The fingerprint** is `fingerprint: 2`. It adds the `mode`, a digest of `config.enforce`, the evidence member (the sink's `name` and `destination`, and for the file sink its directory; the checkpoint store's `destination`, whether it was declared and its `location`; the effective D9 limits and the effective durable wait), each secret file's keyed digest, and the values of the environment a proxy forwards (kept as a keyed digest; no value is stored). Copies of one generation must agree on all of it, so a copy whose mode, `config.enforce` or evidence setup differs is refused as another configuration. Each server has its own form of the route; the list is sorted by ID. An HTTP upstream's is keyed like the stdio one: the URL, the plain headers, each secret header's name, scheme, file path and keyed digest, the CA file's path and keyed digest, and the effective `idleTimeoutMs`; the stdio form keeps its bytes.
- **Two copies of one generation in different modes:** the second is refused. **A new generation of the other mode** supersedes the older copies as any new generation does: each learns of it at its next catch-up, drains, and exits 75 once its dispatched calls settle. A watch copy has no handler timeout, so a superseded watch copy exits only when its calls settle.
- **The generation fence** has four parts:
  1. **Supersession on either form of a writer record.** A copy learns of a newer generation from a `writer` record, or from the `mcpack/writers` record a compaction writes in its place, after every catch-up.
  2. **Queued ordinary batches are fenced under the lock.** Once the catch-up under the lock has superseded the copy, every queued ordinary batch fails with the conflict `superseded`. Every call's `authorized` record is durable before it runs, so no call an older generation authorises is ordered after the newer generation's writer record. Calls authorised before it may still be running; their copy waits for them.
  3. **Decision mutations are fenced too.** An approver's decision or a dead-letter action that changes a hold, call or plan, whatever its outcome, and a refused plan that took a creation-rate token, is fenced like an ordinary batch, so an approver the new generation removed can't close a hold.
  4. **Every committer maps the fence and D9's causes.** A call, a plan and a call hold answer `journal.superseded` (or the D9 cause); a run on approval and an approver's decision answer `journal_unavailable` (§9.8).
- **From watch to enforce:** give `config.enforce`, raise the manifest's generation, and start. Rehearse a protected deployment as its own deployment, or as a watch generation before the enforce one, never beside it: a watch rehearsal forwards every call.

## 14. The conformance suite: `@llvs/mcpack/conformance` **[PUBLIC, STABLE]**

The suite checks a risk engine, an evidence sink or a checkpoint store against this page, and reports what it found.

### 14.1 Shipping

- **Packaging.** A subpath export of the core package:

  ```json
  "./conformance": { "types": "./dist/conformance/index.d.ts", "import": "./dist/conformance/index.js" }
  ```

  It needs no runtime dependency and no test runner, on Node 22.13 or later, ESM only.
- **How it judges.** It judges adapters with core's own code: the engine runner and its output check, the drain and buffer, the record chain, and the checkpoint rules. They are embedded and not exported.
- **Generated inputs.** Seeded generators.
- **Timing.**
  - Every duration is timed with `performance.now()`.
  - Checks run one after another, because D4 replaces `globalThis.Date` for the whole process while it runs.
  - The suite runs core's drain with fast timings of its own (no pacing, short backoff). They aren't options, so the drain's scheduling stays internal.
- **One process.** Everything runs in the caller's process (§14.6).
- **Versions.** `SUITE_VERSION` is `2` and `CONTRACTS` is `'adr004-v1'` in 2.0.0. Both are typed `number` and `string`, so a later suite can raise them without breaking typed callers. Phase 21A added no check. Phase 21C added the response-hook checks (RD1 to RF4), O4 and I6, and raised it from 1 to 2.

### 14.2 Exports

<!-- contract: elsewhere -->
```ts
/** The suite's version: 2 in 2.0.0 (docs/contracts.md §14.1). Typed `number`, so a later suite can raise it. */
export const SUITE_VERSION: number = 2;

/** The contracts the suite checks: `'adr004-v1'` in 2.0.0 (docs/contracts.md §14.1). Typed `string`, so a later suite can change it. */
export const CONTRACTS: string = 'adr004-v1';

/** Later suites add properties: readers ignore values they don't know. */
export type ConformanceProperty =
  | 'determinism'
  | 'fail_closed'
  | 'record_ordering'
  | 'idempotent_ack'
  | 'buffer_draining'
  | 'compare_and_append'
  | 'read_back'
  | 'isolation'
  | 'validation'
  | (string & {});

export interface CheckResult {
  /** docs/contracts.md §14.4, e.g. 'D1', 'C5'. Later suites add IDs: readers ignore ones they don't know. */
  readonly id: string;
  readonly property: ConformanceProperty;
  readonly level: 'required' | 'advisory';
  readonly status: 'pass' | 'fail' | 'skip';
  /** Why it failed or was skipped: fixed text plus counts and IDs, never a record's or context's contents. */
  readonly message?: string;
  readonly ms: number; // three decimals
  /** Advisory figures, e.g. { p99Ms, recordsPerSecond, drain256MiBSeconds }. */
  readonly measurements?: Readonly<Record<string, number>>;
}

export interface ConformanceReport {
  readonly suiteVersion: number;
  readonly contracts: string;
  readonly kind: 'risk_engine' | 'evidence_sink' | 'checkpoint_store' | (string & {});
  /** The engine's "name@version", the sink's name, or "<location> checkpoint store"; options.label overrides. */
  readonly subject: string;
  /** True only when every required check that applies ran and passed. */
  readonly ok: boolean;
  /** Required checks that apply but didn't run, each with why (a hook wasn't given). Non-empty means ok is false. */
  readonly notChecked: readonly { readonly id: string; readonly reason: string }[];
  readonly results: readonly CheckResult[];
}

/**
 * Plain text for a CI log: a heading line, then one line per check, failures
 * first, then the checks that didn't run (`notChecked`), then the rest in run
 * order. The subject, messages and every other text are display-escaped, so
 * each line stays one line and shows any invisible character.
 *
 * @since v2.0 (Phase 20)
 */
export function formatReport(report: ConformanceReport): string;
```

The three checks, and the inputs they and an adapter's own tests use:

<!-- contract: elsewhere -->
```ts
/**
 * Check a risk engine against ADR-004 v1 (docs/contracts.md §14.4): D1–D5 and
 * F1–F5 over `contexts`, and PD1–PD3 and PF1–PF3 over `plans` when the engine
 * has `evaluatePlan`. Checks run one after another, in that order (D4 after
 * D5). The report's `ok` is true only when every required check that applies
 * ran and passed (docs/contracts.md §14.2): F3 and PF3 apply only when `mustNotAllow` and
 * `mustNotAllowPlans` are given, PF3 then also to an engine without
 * `evaluatePlan` (core allows every plan for one), the other plan checks only
 * to an engine with `evaluatePlan`, and the advisory checks (D4, D5, F4, F5)
 * never count.
 *
 * For an engine with `evaluateResponse`, RD1, RD2 and RF1–RF4 follow, over
 * `responses`; without it they are skipped and don't count. A hook that holds
 * the thread without yielding can't be stopped, only reported once it returns.
 *
 * Invalid options, or an `engine` that isn't an object, reject with
 * `MCPack: …` before any check runs. The suite never rejects for the engine's
 * fault: a throw, a hang or malformed output is a check's result.
 *
 * What it can't prove (docs/contracts.md §14.6): determinism is checked on the corpus given, not
 * proven; and everything runs in the caller's process, so the engine's own
 * state across processes is out of its reach. D4 replaces `globalThis.Date`
 * while it runs, for the whole process; run nothing else that reads the
 * clock meanwhile.
 *
 * @since v2.0 (Phase 20)
 */
export function checkRiskEngine(engine: RiskEngine, options?: RiskEngineCheckOptions): Promise<ConformanceReport>;

/**
 * Check an evidence sink against ADR-004 v1 (docs/contracts.md §9.4, §14.4):
 * I1–I6 (idempotent acknowledgements), O1–O4 (record ordering), S1–S3
 * (failing closed) and B1–B2 (draining core's buffer), in that order, each
 * on fresh storage. `open` makes a new instance over the storage named;
 * `options.readBack` reads what a storage holds. Without `options.fault`, S3
 * doesn't run: it is listed in `notChecked`, so `ok` is false (docs/contracts.md §14.2), and B1
 * runs without failing writes.
 *
 * The report's subject is the first sink's `name`, or `options.label`.
 * Invalid options reject with `MCPack: …` before anything is opened. The
 * suite never rejects for the sink's fault: a throw, a hang or a wrong answer
 * is a check's result, and a call that doesn't settle within three times
 * `sinkTimeoutMs` stops the run (see the module comment).
 *
 * What it can't prove (docs/contracts.md §14.6): ordering and "held once" are only as strong as
 * `readBack`; every instance runs in this process, so a race between
 * processes is out of its reach; and it checks read-back after a reopen, not
 * durability across a power loss.
 *
 * @since v2.0 (Phase 20)
 */
export function checkEvidenceSink(open: SinkOpener, options: EvidenceSinkCheckOptions): Promise<ConformanceReport>;

/**
 * Checks a checkpoint store against ADR-004 v1 (docs/contracts.md §9.5, §14.4):
 * C1–C6, R1–R4, X1–X4 and V1–V2, each on fresh storage the suite names.
 * Never throws for the store's faults; throws `MCPack: …` for options it
 * can't use. Every call is judged as core judges it, with core's 10 s
 * deadline, so a store that never answers takes about 2.5 minutes to report.
 * A correct store that never answers while it is down (X1, X2) costs one
 * more 10 s deadline in each check that gives up on an append, because the
 * check waits for that append to settle before it reads `latest`.
 *
 * @since v2.0 (Phase 20)
 */
export function checkCheckpointStore(open: StoreOpener, options?: CheckpointStoreCheckOptions): Promise<ConformanceReport>;
```

<!-- contract: elsewhere -->
```ts
/**
 * A valid, deep-frozen CallContext, with defaults for every field not given (a
 * static principal, role 'agent', a tool 'sample_tool'). `canonicalArgs` is
 * computed from `args` with core's canonical JSON; a given one that differs
 * throws `MCPack: …`. The caller's objects are copied, never frozen.
 *
 * @since v2.0 (Phase 20)
 */
export function callContext(partial?: Partial<CallContext>): CallContext;

/**
 * The same for PlanContext: a valid, deep-frozen copy with defaults for every
 * field not given (a static principal, role 'agent', a request for
 * 'sample_tool', no caps).
 *
 * @since v2.0 (Phase 20)
 */
export function planContext(partial?: Partial<PlanContext>): PlanContext;

/**
 * `count` valid, chained evidence records (both chains, real hashes), seeded;
 * for a sink's own tests (docs/contracts.md §14.2). The first is the
 * deployment's first checkpoint, which every evidence chain starts with; the
 * rest are caller records. Between them, state records take journal `seq`s
 * the sink never sees, so `seq` and `evidenceSeq` differ. Every record, and
 * the result, are deep-frozen; each passes `verifyEvidenceChain` with the
 * returned `setting`.
 *
 * - `seed` (default 1): the same seed gives the same records.
 * - `setting` (default `{ alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }`): the hash method and key IDs
 *   of every hash and tag.
 * - `clockStepBackMs` (default 0, at most a day): `ts` goes back by this much at the middle record, a clock
 *   reset (O2). With a `count` of 1 there is no step; otherwise `ts` only rises.
 * - `probeField` (default false): every caller record carries `"conformanceProbe": 1`, inside both chains (O3).
 * - `probePhase` (default false): every tenth record is of the phase `conformance_probe`, which no MCPack version
 *   uses, inside both chains (O4).
 *
 * `count` is a whole number from 1 to 1,000,000. Invalid input throws
 * `MCPack: …`.
 *
 * @since v2.0 (Phase 20)
 */
export function sampleEvidenceRecords(
  count: number,
  options: SampleRecordOptions & { readonly probePhase: true },
): { readonly records: readonly EvidenceWireRecord[]; readonly setting: HashSetting };
export function sampleEvidenceRecords(
  count: number,
  options?: SampleRecordOptions & { readonly probePhase?: false },
): { readonly records: readonly EvidenceRecord[]; readonly setting: HashSetting };
export function sampleEvidenceRecords(count: number, options?: SampleRecordOptions): { readonly records: readonly EvidenceWireRecord[]; readonly setting: HashSetting };
```

**What `ok` means.**
- `ok` is true only when every required check that applies to the adapter ran and passed.
- A required check whose hook wasn't given doesn't run. It is listed in `notChecked` with the reason, and `ok` is false. The hooks are `fault` for S3, X1 and X2, `fault.tearNextAppend` for X4 (a local store), and `wrongCredentials` for R4 (a remote store; `null` states it has none, and R4 doesn't apply).
- Some checks don't apply to an adapter. Each is reported `skip` with a message saying why, and doesn't count against `ok`:
  - C6 and X4 by `location` (§14.4);
  - R4 for a local store, or a store declared to have no credentials;
  - the plan checks for an engine without `evaluatePlan`, but PF3 given `mustNotAllowPlans`;
  - RD1, RD2 and RF1 to RF4 for an engine without `evaluateResponse`, so an engine written for suite 1 still passes;
  - F3 without `mustNotAllow`, and PF3 without `mustNotAllowPlans`. They test the author's own policy, not the contract, so a missing input is not a gap in the check. Given their input, they are required. Core allows every plan for an engine without `evaluatePlan`, so such an engine given `mustNotAllowPlans` fails PF3.
- Advisory checks never affect `ok`.

### 14.3 Options

**`checkRiskEngine`:**

<!-- contract: elsewhere -->
```ts
/**
 * `checkRiskEngine`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface RiskEngineCheckOptions {
  readonly contexts?: readonly CallContext[]; // default: 200 generated (seeded)
  readonly plans?: readonly PlanContext[]; // default: 50 generated, when the engine has evaluatePlan
  readonly mustNotAllow?: readonly CallContext[]; // F3; without it F3 is skipped, not counted against ok
  readonly mustNotAllowPlans?: readonly PlanContext[]; // PF3; the same
  /**
   * The names in config.roles. Given: F1 checks that hold.approverRole is one of them.
   * Not given: F1 checks only its shape (1–64 UTF-8 bytes, no lone surrogate, not an Object.prototype member name).
   */
  readonly roles?: readonly string[];
  readonly repeats?: number; // D1; default 5, 2–100
  readonly stubWallClock?: boolean; // D4; default true; false skips D4 (advisory)
  readonly seed?: number; // default 1
  readonly label?: string;
  /** RD and RF; default 200 generated (seeded), when the engine has evaluateResponse. */
  readonly responses?: readonly ResponseContext[];
}
```

<!-- contract: elsewhere -->
```ts
/**
 * A valid, deep-frozen ResponseContext with fixed defaults (a `callContext`
 * and a one-part text answer); `partial` replaces members. The caller's
 * objects are copied, never frozen.
 *
 * @since v2.0 (Phase 21)
 */
export function responseContext(partial?: Partial<ResponseContext>): ResponseContext;
```

**`checkEvidenceSink(open, options)`:**

<!-- contract: elsewhere -->
```ts
/**
 * Storage the suite names (`[a-z0-9-]{1,32}`). The same `storage` must reach
 * the same data, through a new instance each call.
 *
 * @since v2.0 (Phase 20)
 */
export interface SinkPlace {
  readonly storage: string;
}

/**
 * Opens a sink over the storage named. The suite calls it once for each
 * instance it needs, sometimes twice with the same `storage` (I4).
 *
 * @since v2.0 (Phase 20)
 */
export type SinkOpener = (place: SinkPlace) => EvidenceSink | Promise<EvidenceSink>;

/**
 * `checkEvidenceSink`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface EvidenceSinkCheckOptions {
  /** Required: what the storage holds, in its order. */
  readonly readBack: (place: SinkPlace) => Promise<readonly unknown[]>;
  /** Make the storage fail and recover. Needed by S3 (else ok is false); B1 then also runs with its first two writes failing. */
  readonly fault?: (place: SinkPlace) => { down(): void | Promise<void>; up(): void | Promise<void> };
  /** B1; default 3 MiB (above two batches); 2 MiB–512 MiB. */
  readonly backlogBytes?: number;
  /** B2's bound; default 10,000, as core's; 100–600,000. */
  readonly sinkTimeoutMs?: number;
  readonly seed?: number;
  readonly label?: string;
}
```

**`checkCheckpointStore(open, options?)`:**

<!-- contract: elsewhere -->
```ts
/**
 * Storage and the deployment the suite names (deployment:
 * `[A-Za-z0-9._-]{1,64}`). The same `storage` must reach the same data,
 * through a new instance each call. A local store may ignore `deployment`:
 * it learns its deployment from its first append.
 *
 * @since v2.0 (Phase 20)
 */
export interface StorePlace {
  readonly storage: string;
  readonly deployment: string;
}

/**
 * Opens a checkpoint store for the place named. The suite calls it once for
 * each instance it needs, sometimes twice with the same place (R2, C6, X4).
 *
 * @since v2.0 (Phase 20)
 */
export type StoreOpener = (place: StorePlace) => CheckpointStore | Promise<CheckpointStore>;

/**
 * `checkCheckpointStore`'s options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface CheckpointStoreCheckOptions {
  /** Needed by X1 and X2; tearNextAppend by X4 (local stores). Missing, those checks don't run and ok is false. */
  readonly fault?: (place: StorePlace) => { down(): void | Promise<void>; up(): void | Promise<void>; tearNextAppend?(): void | Promise<void> };
  /** R4 (remote stores): a store for `place` opened with wrong credentials; null states the store has no credentials. */
  readonly wrongCredentials?: ((place: StorePlace) => CheckpointStore | Promise<CheckpointStore>) | null;
  readonly seed?: number;
  readonly label?: string;
}
```

**`sampleEvidenceRecords(count, options?)`:**

<!-- contract: elsewhere -->
```ts
/**
 * `sampleEvidenceRecords`' options (docs/contracts.md §14.3).
 *
 * @since v2.0 (Phase 20)
 */
export interface SampleRecordOptions {
  readonly seed?: number;
  readonly setting?: HashSetting; // default { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }
  /** Make ts go back by this many ms at the middle record (a clock reset), as O2 uses. */
  readonly clockStepBackMs?: number;
  /** Add `"conformanceProbe": 1` to every caller record, inside both chains, as O3 uses. No MCPack record ever uses this key. */
  readonly probeField?: boolean;
  /** Make every tenth record one of a phase no MCPack version uses, `conformance_probe`, inside both chains, as O4 uses. */
  readonly probePhase?: boolean;
}
```

**Rules for openers and hooks:**
- **The opener** is called once for each instance the suite needs. It may be called several times with the same `storage`: I4, R2, C6, R3, X4 and V2 do. It must return a new instance over the same data each time.
- **Closing.** The suite calls `close()` on every sink it opened, in `finally`. `CheckpointStore` has no `close()` in v1. An author whose store holds resources tracks the places its opener saw, and cleans up after the report.
- **Errors.** The suite never throws for an adapter's fault. It throws `MCPack: …` only for invalid options, including an empty `contexts`, `plans`, `mustNotAllow`, `mustNotAllowPlans` or `roles` array, which would pass vacuously or refuse every role.
- **S2's abort.** The suite aborts the signal after `write` was called and before it settles (on the next macrotask). Whether the sink was mid-write is up to its timing. The check is the state after the replay.

### 14.4 The checks

Level "required" unless marked advisory. Each check runs on fresh storage.

**Risk engine** (every context and plan given to the engine is deep-frozen):

| ID | Property | Asserts |
|---|---|---|
| D1 | determinism | Each context is evaluated `repeats` times, and a `structuredClone` of it (not frozen) once. All answers are deep-equal on `{ outcome, scores, rulesFired, hold }`, as the engine returns them, before core's checks and caps: every rule and score counts, and a `hold` absent differs from `{}`. Afterwards the clone still deep-equals the original: nothing was changed |
| D2 | determinism | Changing only `decisionId` changes none of them |
| D3 | determinism | The corpus evaluated shuffled and 8 at a time gives the same result per context as D1 (no hidden state) |
| D4 *(advisory)* | determinism | `globalThis.Date` is replaced by a subclass shifted +1 h, then −3 s, so both `Date.now()` and `new Date()` move. The results are the same. Skipped with `stubWallClock: false` |
| D5 *(advisory)* | determinism | `ctx.now` + 1 h gives the same results. An engine with a documented time rule fails it knowingly |
| F1 | fail_closed | The engine's raw output, before core's checks, is well-formed by §3.3 rule 4: the `hold`, `approverRole` (its shape, and membership in `roles` when given), reserved IDs, lone surrogates and caps on `detail` and `hold.reason`. It is never `allow` with a `critical` hit. Through `runEngine`, nothing becomes `engine.error` or `engine.timeout` |
| F2 | fail_closed | Every call settles within 5,000 ms. Measurements (advisory): p50 and p99 ms |
| F3 | fail_closed | No `mustNotAllow` context is allowed, through `runEngine`. Runs only when `mustNotAllow` is given (§14.2) |
| F4 *(advisory)* | fail_closed | Called with an already-aborted signal, the engine settles within 100 ms, by rejecting or by resolving with any outcome but `allow`. Core ignores what an aborted call returns, so F4 checks that the engine stops work, not safety |
| F5 *(advisory)* | fail_closed | No output has more than 16 rules or 16 scores (core would drop the rest, §3.3 rule 6) |
| PD1–PD3, PF1–PF3 | as D1–D3, F1–F3 | The same over `plans`, through `evaluatePlan`. PF3 uses `mustNotAllowPlans` and runs only when it is given, then also for an engine without `evaluatePlan`, through `runEngine`, which allows every plan for one. The others don't apply to an engine without `evaluatePlan` |
| RD1 | determinism | With `evaluateResponse`: each response context gives the same output evaluated `repeats` times, and shuffled, 8 at a time |
| RD2 | determinism | …and as a `structuredClone` (which it doesn't change), and with another `decisionId` |
| RF1 | fail_closed | The output is well-formed by §3.5: no `outcome` or `hold`, scores of at least 0, at most 256 rules and 256 scores |
| RF2 | fail_closed | Every call settles, its output read, within `RESPONSE_TIMEOUT_MS`. Measurements (advisory): p50 and p99 ms. A hook that holds the thread without yielding can't be stopped; it fails once it returns |
| RF3 *(advisory)* | fail_closed | Aborted just after it started, the call settles within 100 ms |
| RF4 | fail_closed | No score name or rule ID contains a marker word that the answer contained. The suite adds a word of its own (`zq` and 16 hex digits from the seed) around every text of each answer, as a member of `structuredContent` and `_meta`, and as the type of one more part; letter case is ignored. It can't see a name made from the answer in another way, such as a shortened or hashed one. A call with such an answer that doesn't settle within `RESPONSE_TIMEOUT_MS` fails RF4 |

**Evidence sink** (`sampleEvidenceRecords` gives the records: their rule IDs, roles and tool names include text outside ASCII and outside the BMP, and some records are near the 16 KiB record limit; "raw answer" means the sink's own `ackedThroughSeq`, before core clamps it):

| ID | Property | Asserts |
|---|---|---|
| I1 | idempotent_ack | The same batch sent twice: both raw answers are its last `evidenceSeq` |
| I2 | idempotent_ack | A batch overlapping what is held: the raw answer is its last record |
| I3 | idempotent_ack | A stale batch, all below what is held: the raw answer is the highest held, never lower. A sink that always answers a huge number fails here and in I5 |
| I4 | idempotent_ack | A new instance over the same storage, given a replay, answers as I1–I3. So do two instances opened before either writes, with overlapping writes and replays interleaved between them and neither closed in between, and with writes of both started at the same moment (`Promise.all`). After the first two instances, and at the end, `readBack` holds each `evidenceSeq` once, unchanged, in order, and passes `verifyEvidenceChain` |
| I5 | idempotent_ack | Every raw answer is a whole number, and none is above the highest record `readBack` shows with every record before it (an answer of n says 1..n are held) |
| I6 | idempotent_ack | With `evidenceSeq` 1..n held, a batch with other records under held numbers, one that starts with true replays, goes on with another record under a held number and then new numbers, and one with other records that ends below the highest number held, each reject, also when sent a second time, through the instance that wrote and through a new one (§9.4 rule 3; any rejection counts). `readBack` is then what it was, the true batch sent again is acknowledged as before, and the true records that follow are stored: `readBack` is exactly them all, in order |
| O1 | record_ordering | `readBack` is contiguous from 1, ascending, and passes `verifyEvidenceChain` |
| O2 | record_ordering | With a clock reset in the records (`ts` going down), order still follows `evidenceSeq`, and O1 holds |
| O3 | record_ordering | Records carrying an unknown optional field (`probeField`) are stored and read back unchanged, once each and in `evidenceSeq` order (`readBack` is not sorted before it is judged), and pass `verifyEvidenceChain` |
| O4 | record_ordering | Records of a phase the version doesn't know (`conformance_probe`, every tenth record), with an unknown field, are stored and read back unchanged, once each and in `evidenceSeq` order. Such a record is sent first, in the middle, last and alone in a batch |
| S1 | fail_closed | With an already-aborted signal, `write` rejects, or resolves acknowledging no new record: its raw answer is a whole number no higher than the highest record held before the call. A sink that ignores the signal and acknowledges the batch fails. Partial writes are S2's concern |
| S2 | fail_closed | A `write` aborted partway (§14.3), then replayed, leaves each record once, with nothing torn, in order, passing `verifyEvidenceChain` |
| S3 | fail_closed | After `fault.down()`, `write` rejects and never acknowledges. After `up()` and a replay, `readBack` is exactly 1..n: each record once, unchanged, in order, passing `verifyEvidenceChain` |
| B1 | buffer_draining | Core's real drain and buffer run over an in-memory journal stand-in with a `backlogBytes` backlog (the first two writes failing when `fault` is given; the fault's `up()` runs between the second write and the next, and is no write's time: until it settles, the stand-in refuses the drain's retries without reaching the sink). Asserts: core's startup check takes the sink (its `name` is 1–128 characters); the buffer reaches 0 bytes; the acknowledgement reaches the head; every batch is at most 1 MiB and contiguous; `readBack` is exactly 1..head, as for S3 |
| B2 | buffer_draining | Required bound: each 1 MiB batch is acknowledged within `sinkTimeoutMs`. A slower sink never drains, and D9 would refuse gated calls. Advisory figures: records per second, and seconds to drain the 256 MiB default buffer |

**Checkpoint store** (sample checkpoints are built with core's digest; V2 and R3 first append deployment A's first checkpoint, so a local store has learned A):

| ID | Property | Asserts |
|---|---|---|
| C1 | compare_and_append | The case table of §9.5 rule 2 (among its cases a successor whose `evidenceSeq` equals the latest's, which is appended, and the latest again with its keys in another order, which is acknowledged again: equal means canonically equal), run once with a `sha384` setting, once with a `sha512` one, and once on a chain that switches from `sha384` to `sha512` (the latest's digest uses the latest's own method) |
| C2 | compare_and_append | `latest` is unchanged after every conflict |
| C3 | compare_and_append | A fork (one that extends an older checkpoint) conflicts |
| C4 | compare_and_append | A lower `ts` that extends the latest is accepted, and `latest` returns it canonically as appended |
| C5 | compare_and_append | 32 rounds of two concurrent appends on one instance, both extending the latest, issued in both orders: exactly one `ok` each round |
| C6 | compare_and_append | The same, with two instances over one storage. Required of `'remote'`; doesn't apply to `'local'` (one appender) |
| R1 | read_back | `latest` is canonically equal to the last appended and passes `checkpointProblem` |
| R2 | read_back | A fresh instance returns the same |
| R3 | isolation | `'remote'`: deployments A and B on one storage each see only their own chain. `'local'`: an append for B on A's storage rejects with an `Error` within the deadline, and `latest` stays A's |
| R4 | read_back | Wrong credentials make both calls reject with an `Error` within the deadline, never null, and the refused append leaves the history unchanged (`latest` read with the right credentials before and after). Applies to remote stores, unless `wrongCredentials` is null |
| X1 | fail_closed | After `fault.down()`, `latest` rejects, never null |
| X2 | fail_closed | After `fault.down()`, `append` rejects, never `ok`. After `up()`, the history is unchanged |
| X3 | fail_closed | An already-aborted signal makes both calls reject with an `Error` within the deadline, with the history unchanged |
| X4 | fail_closed | `'local'` only: after `fault.tearNextAppend()`, the torn checkpoint is never returned, by that instance or by a fresh one (as after a crash), and the next append is judged against the last whole one |
| V1 | validation | A checkpoint failing `checkpointProblem`, one case for each of its refusals (not an object, a missing field, an extra field, `v: 1`, the deployment, `seq`, `evidenceSeq > seq`, `head`, `evidenceHead`, a `policyHash` that isn't `sha384`, the setting, a negative `ts`, `prev`), is rejected with an `Error` within the deadline: never `ok`, never `conflict`. It starts on the empty store, with a malformed first checkpoint: the shape check comes before any read. The history is unchanged. The rejection's message quotes no field value of the bad checkpoint: none of its values (but `v` and a hash method's name), and no 12 hex digits in a row of one |
| V2 | validation | For both locations, an instance serving A (configured with A, or a local store holding A's first checkpoint) rejects a well-formed checkpoint for B with an `Error` within the deadline, quoting none of it (as V1 judges quoting): never `ok`, never `conflict`. Both chains are unchanged |

**Why X4 is local only.** A local store writes files, where a crash mid-write leaves a partial line, and the store must cut it (the reference store cuts a torn last line at open). A remote store's append is one request, and the service makes it atomic or not. The suite can't make a service tear a write. X2 (a failed append leaves the history unchanged) and C6 cover how a remote append fails.

**A store that never answers.** Each call to a store gets core's 10-second deadline, and every call is judged, so a store that never answers takes about 2.5 minutes to report. A store that is correct but never answers while it is down costs one more 10 s deadline in each check that gives up on an append (the check waits for that append to settle before it reads `latest`), so the figure is a floor for that store. Where a check needs the store to refuse what it was given (X3, R3, R4, V1, V2), no answer by the deadline fails it: the store holds the signal or checkpoint it must refuse. A store that is down (X1, X2) may wait until its signal aborts. After an append it gave up on, a check waits up to one more deadline for that append to settle before it reads `latest`, so an append that lands just after its deadline shows in the history.

### 14.5 Running it without Vitest

```js
// check-sink.mjs — node check-sink.mjs
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileEvidenceSink, readFileSinkRecords } from '@llvs/mcpack';
import { checkEvidenceSink, formatReport } from '@llvs/mcpack/conformance';

const root = await mkdtemp(join(tmpdir(), 'sink-'));
const report = await checkEvidenceSink(({ storage }) => fileEvidenceSink({ dir: join(root, storage) }), {
  readBack: ({ storage }) => readFileSinkRecords(join(root, storage)),
  // No `fault` hook: S3 doesn't run, so this report has ok: false (see below).
});
console.log(formatReport(report));
process.exitCode = report.ok ? 0 : 1;
```

- **This script can't reach `ok: true`, and exits 1.** Without `fault`, S3 doesn't run: it is listed in `notChecked`, and every other check can pass.
  - No working `fault` hook can be written for the reference file sink from outside. It keeps its newest file open and creates its directory when it is missing. So neither removing, renaming nor locking the directory makes `write` fail.
  - A hook that only wraps the sink and rejects while "down" would test the wrapper, not the storage.
  - An adapter author passes a `fault` that takes their own storage down, for example by stopping its database or cutting its network.
- **A sink that keeps checkpoints** is checked twice: `checkEvidenceSink` checks the sink, and `checkCheckpointStore` its `checkpoints`, with an opener that returns the `checkpoints` of a sink opened over the place's storage.
- MCPack's own `test/conformance.test.ts` runs the three references with their fault hooks, through the reference file sink's internal I/O seam. It requires `ok` and an empty `notChecked` for each.
- The same file also runs a plain `node` script like the one above, to prove the suite needs no test runner.

### 14.6 What the suite can't prove

- **Ordering and "held once"** are only as strong as the author's `readBack`.
- **One process.** The suite opens every instance in the caller's process. It can catch a race between instances in one process, not between processes, for example in a remote store. A sink whose idempotence rests on a cache shared within its process (a module-level map, say) can pass the suite and still duplicate records across processes: keep the check in the storage, where every process sees it.
- **Durability.** It checks read-back after a reopen, not durability across a power loss. It can't prove an adapter syncs before acknowledging.
- **Engine determinism** is checked on the corpus given, not proven.

## 15. Public helpers

### 15.1 `handle.destroy()` **[PUBLIC, STABLE]**

<!-- contract: MCPackHandle members: destroy -->
```ts
interface MCPackHandle {
  /**
   * Stop this copy, in a fixed order within one bound (docs/contracts.md
   * §15.1). Await it before the process exits.
   *
   * - **At once:** every new tool call, `search_tools` and `declare_intent`
   *   included, gets the generic refusal (rule `gate.closing`, recorded when
   *   evidence is on); `approvals.decide` and `approvals.act` answer
   *   `journal_unavailable`; the approver listener stops listening and
   *   answers what it has begun; hold-event delivery and the timers stop; with a journal, the listener, events,
   *   sweep and compaction duties start stopping.
   * - **Then, in order:** runs on approval and dispatched calls are awaited
   *   until ⌊D/2⌋; with a journal, queued records are flushed and the final
   *   drain sends the evidence up to the journal's head until ⌊7D/8⌋ (when
   *   this copy holds the drain duty and a sink is configured); at most one
   *   checkpoint append, then the drain duty is released and the sink closed,
   *   until D; the duty stops are awaited until D (a compaction already
   *   running to its end); then the journal and the backend close together,
   *   each within its own bound; then, until D and for at most 5 s, the
   *   answers already made leave the process.
   *
   * D is `options.timeoutMs`: a whole number of milliseconds from 0 to
   * 600,000, 5,000 by default; 0 means no final drain and no waiting for runs.
   * An invalid value logs `MCPack: destroy() was given an invalid timeoutMs;
   * it used 5000 ms.` and uses 5,000. Every call returns the first call's
   * promise (later options are ignored). It never rejects: a step that fails
   * is logged and the next one runs. `metrics()` stays readable afterwards.
   *
   * @since v1.0; returns a promise and takes `options` since v2.0 (Phase 20)
   */
  destroy(options?: { readonly timeoutMs?: number }): Promise<void>;
}
```

**The call:**
- **One bound.** `timeoutMs` bounds the whole shutdown, apart from the journal's and the backend's own close bounds and a compaction already in progress (below).
  - Default: 5,000 ms.
  - Range: a whole number from 0 to 600,000.
  - 0 means no final drain and no waiting for runs.
- **Idempotent.** Every call returns the first call's promise. Later options are ignored.
- **Never rejects, never throws.** A failure in any step is logged as an operator line, and the next step runs:

  ```
  MCPack: at shutdown, <step> failed (<message>); the shutdown went on.
  ```

- **An invalid `timeoutMs`** uses the default and logs one operator line [DOCUMENTED]. Invalid means not a whole number in range, or `options` that isn't an object or has other keys:

  ```
  MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.
  ```

- **`metrics()` stays readable** after the promise resolves. It returns the last values, including `clock.recordsLost` from the shutdown.

**The steps.** The deadlines are measured from the call on the steady clock (`performance.now`). D is `timeoutMs`.

| Step | What happens | Ends by |
|---|---|---|
| 1. Stop taking work | At once (list below). The four other duties start stopping; nothing is awaited | — |
| 2. Runs in flight | Runs on approval and dispatched calls are awaited. When nothing is in flight it takes no time | The runs deadline: start + ⌊D/2⌋ |
| 3. Flush | Only when step 5 will run | The drain deadline |
| 4. Fix the target | The journal head's `evidenceSeq` now | — |
| 5. Final drain | Only when D > 0, a sink is configured and this copy holds the drain duty | The drain deadline: start + ⌊7D/8⌋ |
| 6. Stop the drain | At most one checkpoint attempt, then the drain duty is released | start + D |
| 7. Close the sink | `close()`, awaited | start + D; then step 8's bound for a close still pending |
| 8. The duty stops, then the journal and the backend | Step 1's duty stops are awaited; then the journal and the backend close together, each with its own bound | Below |
| 9. The answers | The answers already made leave the process | start + D, and at most 5,000 ms |

The deadlines run from the start, so time a step doesn't use passes to the next.

**Why runs come first.**
- A run on approval still going at its deadline is left `running`. It becomes a `copy_died` dead letter that only an operator can settle, although its tool may have acted.
- Evidence the final drain doesn't send is not lost: the next drain holder sends it.
- Runs and calls that finish in step 2 write their `completed` or `uncertain` records before step 4 fixes the target, so the final drain sends them.

**Step 1, stop taking work:**
- **A closing flag.** The gate sets it at once, with or without a journal.
- **New calls.** The gate checks the flag first, before it looks at the tool's name. So every new tool call gets the generic refusal `Refused. (decision dec_…)`: direct calls (`search_tools` too), `call_tool`, and `declare_intent`, direct or as `call_tool`'s inner name.
  - When evidence is configured and the principal is usable, a `denied` record with rule `gate.closing` is written before the answer, as for other refusals. From step 8 on, nothing is recorded.
- **Approvals.** `handle.approvals` `decide` and `act` check the same flag first. They answer `{ ok: false, reason: 'journal_unavailable' }`, with or without a journal. The approver API answers 503 `journal_unavailable`.
- **The approver listener**, when one was created, stops listening at once, with or without a journal, and closes its idle connections. It answers the requests it has begun; what is still open when step 9 ends is cut. No new connection is accepted, and pending `whenActive()` calls reject (§7.2). `createApproverListener()` called after `destroy()` rejects with `MCPack: handle.destroy() was called; this copy starts no approver listener.`
- **Hold-event delivery** stops for good.
- **Duties.** The listener, events, sweep and compaction duties start stopping at once, so another copy can take them over. Step 8 awaits their stops:
  - the sweep's stop waits for a sweep in progress, up to `durableWaitTimeoutMs`;
  - the compaction's stop waits for a compaction in progress, which can't be interrupted.

  Only the drain duty is kept, because its fence guards the drain's position.
- **Timers.** The gate's and the engine's timers stop.
- **No new run on approval** starts, since no decision can start one.

**Step 2, runs in flight.** It waits until the runs deadline for runs on approval, approval decisions and actions in flight, and the tool calls the gate accepted and dispatched, with or without a journal. At the deadline:
- **A run on approval still going** is left `running`. Step 8 closes the backend under it, and its outcome may not be written while the journal closes. The sweep of whichever copy next holds the sweep duty marks it `uncertain` (`copy_died`) once its deadline passes. It then becomes a dead letter for an operator. This is the same as after a crash.
- **A direct call still going** keeps its `authorized` record with no `completed` record, as after a crash. Its caller's request fails when the transport closes.

**Step 3, flush.** The clock records are settled. Then every queued batch is flushed, `durable: false` batches included (`completed` records ride them). Otherwise the drain, which reads only durable batches, would miss them.

**Step 4, the target.** The final drain sends up to the journal head's `evidenceSeq` at this moment. Records written later, such as refusals of calls that arrive after it, stay in the journal for the next drain holder.

**Step 5, the final drain.** It sends until the first of:
- the sink acknowledges the target;
- the drain deadline passes;
- the drain duty is lost.

It differs from the running drain:
- **No pacing.** It sends each batch at once.
- **Backoff** starts at 100 ms and doubles, but never past the drain deadline.
- **Each write's timeout** is the smaller of `sinkTimeoutMs` and the time left to the deadline. A write still pending at the deadline is aborted, and the drain stops waiting for it.
- **Its position** is committed, through the duty's fence, after each acknowledgement and before it sends again or stops.

**Step 6, stop the drain.** The drain stops. The checkpointer makes at most one append attempt, with no retry after a conflict. It runs only if time is left before start + D, and it is aborted at that point. Then the drain duty is released.

**Step 7, close the sink.** The sink's `close()` is called. It is awaited until start + D. A close still pending then, or still waiting for a write that is running, is awaited with the journal's close in step 8, within the journal's bound, and its failure is logged as this step's. A close not called by the end of that bound never is, and the log says so: `destroy()` never resolves with the close still to start.

**Step 8, the duty stops, then the journal and the backend.**
- **The duty stops** begun in step 1 are awaited until start + D. A stop still pending then isn't waited for, with one exception: a compaction already running is awaited to its end, even past start + D. It can't be interrupted, and the store can't close under it. Its tick may first wait on the checkpoint store's `latest`, for up to its read timeout of 10,000 ms.
- **Settlements still being written** (the disk or another copy holds them up) are awaited too, within `timeoutMs`: until start + D.
- **Then the journal and the backend close, together.** Both run even after start + D.

The two closes:
- **The journal** first waits, within the same bound, for the drain duty's release and for step 1's duty stops (a copy that stopped sending has then zeroed its heartbeat, so another copy takes the duty at once), then flushes whatever is still queued, writes the clock records and releases its locks. Its bound is `durableWaitTimeoutMs`: default 2,000 ms, range 100–60,000. A sink write that never settles, even past its abort, holds the locks back for this bound only, and the sink's `close()` (step 7) is never called under it: another copy may then take the drain and write while it still runs. That is safe for a sink that conforms to rule 3 (§9.4): one that is idempotent against what its storage holds now, across instances open at the same time, including writes that overlap. MCPack's file sink is protected across processes by the drain's lock, not by itself (within one process its instances take turns, for the evidence files and for the checkpoint file), so it is not safe in this one case: a local write, or a checkpoint append to its `checkpoints.jsonl`, that hangs past this bound while another copy appends to the same files. A cross-process lock for the file sink is planned.
- **The backend:**
  - proxy mode stops a stdio upstream: up to 2,000 ms after ending its stdin, then up to 2,000 ms after `SIGTERM`, then `SIGKILL`; all servers at the same time;
  - proxy mode with an HTTP upstream destroys every open connection of every session at once, and gives up a new session that was being opened. If the server gave a session ID, it then sends one `DELETE` for the current session, waits at most 2,000 ms and ignores the answer. That is less than the 4,000 ms below;
  - wrap mode closes the in-memory client;
  - build mode has nothing to close.

**Step 9, the answers** (2026-12-28; piece 22-23). A tool has run by the time its answer is made, so a caller that hears nothing may call again. Step 9 waits until every answer already made has left the process: what was written to the stdio output, every response begun by `createHttpListener()`'s `server`, and every response of the approver API. *Left* means that the operating system has all of it.
- **Until** start + D, and for at most 5,000 ms, whichever comes first. With D = 0 it waits for nothing.
- **Not waited for:** the answer of a call still going at the runs deadline, a request its caller cancelled, a `subscriptions/listen` stream.
- **Not covered:** `createHttpListener()`'s `fetch`, whose responses the embedder's server sends.
- It comes last, when the journal's locks are free: a caller that doesn't read never keeps another copy waiting.

Then the promise resolves.

**The true worst case** is D plus the larger of the journal's and the backend's bounds, plus a compaction already in progress:

| Mode | Worst case | With the defaults |
|---|---|---|
| Build and wrap | D + `durableWaitTimeoutMs`, plus a compaction in progress | 7,000 ms |
| Proxy | D + max(`durableWaitTimeoutMs`, 4,000 ms), plus a compaction in progress | 9,000 ms |

- **Without a compaction in progress,** both fit a 10-second stop grace, Docker's default.
- **A compaction in progress** adds its checkpoint read (up to 10,000 ms) and the compaction itself, which can take seconds on a journal of 100 MiB or more. Overrunning the stop grace means `SIGKILL`. The journal survives it: compaction is crash-safe.
- **With D = 0,** steps 2, 3, 5 and 9 are skipped, step 6 makes no attempt, step 7 doesn't wait, and step 8 waits only for a compaction already running.

**Other callers.**
- **Startup failures.** A key load that fails, a journal that doesn't open, and evidence that doesn't start each call `destroy({ timeoutMs: 0 })`.
- **The generation drain** (a copy superseded by a newer configuration) keeps its own waits for calls and runs in flight. It waits for each call and run until its tool answered or its handler timeout passed, then at most 5,000 ms plus `durableWaitTimeoutMs` for late answers and for records still being written (2026-12-28; PR #49). It then awaits `destroy({ timeoutMs: 0 })`, waits at most 5,000 ms for the answers already made to leave the process as step 9 does, and exits (2026-12-28; piece 22-23). A superseded copy has already given up every duty, the drain's included, so it has no final drain to send and no duty stop to wait for.
- **Callers that ignore the promise** get the steps in order within the bound. A process that exits right after `destroy()` loses the later steps.

### 15.2 Tool pins: `mcpack manifest pins` and `manifestToolPins` **[PUBLIC, STABLE]**

**CLI:**

```
mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]
mcpack manifest pins --tools <file> --upstream <local|wrap|id> [--json]
mcpack manifest pins --upstream <id> --url <https-url> [--bearer <file>] [--secret-header <Name>[:<scheme>]=<file>]... [--header <Name>=<value>]... [--ca <file>] [--timeout-ms N] [--json]
```

- **The first form** starts `<command>` as proxy mode starts an upstream (`PATH` plus each `--env` variable). It lists the command's tools through every page of `tools/list`. It refuses, as proxy mode's startup does, a repeated cursor and a name listed twice. It prints the manifest's `tools` array, and stops the command. `--timeout-ms` is a whole number from 1 to 600,000 (default 30,000).
- **The second form** reads a JSON array of tools in their `tools/list` wire form: `{ name, description?, inputSchema? }`, other members ignored. `local` is build mode's tools, and an operator's own tools in proxy mode; `wrap` is wrap mode's. A name with a dot is accepted for a pin under `local`, and a proxy gate refuses it.
- **The third form** is for a remote server over HTTPS. `--secret-header Authorization:Token=/path` sends `Authorization: Token <content>`; without `:<scheme>` the file's content is sent as it is; `--bearer <file>` is short for `Authorization:Bearer`. The URL, headers and files follow proxy mode's rules, and the connection and the list are read through the same code as the gate. No login test runs and no tool is called: it opens a session, lists every page and ends the session.
  - `--timeout-ms` limits the whole run, from the first connection through `initialize` to the last page of the list. The 10 s limit on each connection stays. In the first form it stays a limit per request.
  - `--url` can't be combined with `--tools`, `--env` or a command after `--`. `--bearer`, `--secret-header`, `--header` and `--ca` need `--url`.
  - Exit 2, before any file is read: a bad URL; a `--secret-header` that is malformed (no `=`, a bad name, scheme or path), names a reserved header or one already given (`--bearer` and `--header` count; letter case doesn't, and `_` counts as `-`) or is one of more than 8, `--bearer` included; and a `--header` that breaks proxy mode's rules or is one of more than 16. The message names the option and its number, never what was typed.
  - Other refusals are proxy mode's startup texts without the `MCPack: ` prefix. A file's refusal names its path.
- **Output.**
  - Plain: a JSON array sorted by name, one entry per line, ready to paste into `tools`.
  - `--json`: `{ "upstream": "<id>", "tools": [...] }`.
- **A pin's `name`** is the name as the server lists it. The rulebook, the roles and everything else use the tool's full name, which follows from the pin alone: `name` itself under `local` and `wrap`, else `<upstream>.<name>` (§4.1). `mcpack manifest check` compares the rulebook with the pins by full name.
- **Names a tool server's tools may have.** The command, `manifestToolPins` and the gate's startup share one check. Refused: an empty name; more than 128 bytes in UTF-8 with the ID and the dot in front; a `*`; an invisible, control or BiDi character, or a space other than U+0020; a lone surrogate; a name of an `Object.prototype` member. The refusal gives the tool's place in the list, never its name. The three names of §4.1 are refused only under `local` and `wrap`. A manifest whose pins break these rules, or name an ID that MCPack keeps, is refused where it is read: by startup, `mcpack manifest check` and `mcpack manifest hash`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | Printed |
  | 2 | Usage error |
  | 3 | Something can't be pinned: a schema that isn't JSON, a duplicate or invalid name, a `--tools` file that isn't JSON or isn't an array, or an upstream that answered `tools/list` with a JSON-RPC error or a malformed list. With a command or `--url` also a repeated cursor and two different definitions for one name; with a command also one name listed twice with the same definition, or a list of more than 1,000 pages; with `--url` also a list over its limits, or a repeated credential |
  | 4 | The command couldn't start or didn't answer within `--timeout-ms` (default 30,000), or the `--tools` file couldn't be read. With `--url`: a file that can't be read or trusted, or a connection, certificate, redirect, HTTP status or timeout problem (an HTTP status counts before the body is looked at) |

**Code helper** (main entry):

<!-- contract: elsewhere -->
```ts
/**
 * One tool pin (docs/contracts.md §15.2): the tool's name as its server lists it, where it comes from (`'local'` in
 * build mode, `'wrap'` in wrap mode, the upstream's ID in proxy mode), and
 * `sha384` digests of its input schema and description. The rulebook and the roles name a server's tool
 * `<upstream>.<name>` (`fullToolName`).
 *
 * @since v2.0 (Phase 19)
 */
export interface ManifestToolEntry {
  readonly name: string;
  readonly upstream: string;
  readonly inputSchema: Digest;
  readonly description: Digest;
}

/**
 * The manifest's `tools` entries for a list of tools **[PUBLIC, STABLE]**
 * (docs/contracts.md §15.2): the pins startup computes for them,
 * for build mode (`'local'`: each configured tool) and wrap mode (`'wrap'`:
 * the wrapped server's `tools/list`, gathered over every page). Proxy mode's
 * pins come from `mcpack manifest pins`, which starts the upstream.
 *
 * `tools` is the `tools/list` wire form, `{ name, description?, inputSchema?
 * }`: `(await client.listTools()).tools` as it comes (the SDK's `Tool` type
 * fits), or build mode's definitions. Other members are ignored, and each
 * member is read once. The schema is the JSON Schema the server declares, not
 * a zod definition.
 *
 * Each entry has the name as the server lists it, never with its ID in front,
 * and is {@link manifestToolEntry}'s, with the schema before MCPack
 * adds `plan_handle`; the result is sorted by name in UTF-16 code-unit order
 * (as canonical JSON sorts keys) and frozen. Every entry is one a deployment
 * can start with: `loadManifest` accepts it, and startup doesn't refuse its
 * name.
 *
 * Refused with `MCPack: …`, naming the tool by its index (`tools[3]`) and
 * never repeating a value:
 * - `upstream` isn't `local`, `wrap` or a valid upstream ID (`prototype`,
 *   `constructor` and every ID that starts with `mcpack` are kept);
 * - `tools` isn't an array, or one of them isn't an object or can't be read;
 * - a name that isn't a non-empty string of at most 128 bytes in UTF-8
 *   (`toolNameBytes`; a server's with its ID and a dot in front) without a
 *   lone surrogate;
 * - a name that is an `Object.prototype` member name (a rulebook can't name
 *   it) or, under `local` and `wrap`, one of the standard surface's
 *   (`search_tools`, `declare_intent`, `call_tool`);
 * - a name with a `*` or, under a server's ID, an invisible, control or BiDi
 *   character;
 * - a name listed twice;
 * - a description that isn't a string, when given;
 * - a schema that isn't an object, when given (startup refuses one);
 * - a schema that isn't JSON (NaN or an infinity included), or has a lone
 *   surrogate (canonical JSON, RFC 8785, refuses one).
 *
 * @param tools - The tools, as `tools/list` lists them
 * @param upstream - `'local'` (build mode), `'wrap'` (wrap mode) or the proxy upstream's ID
 * @returns The manifest's `tools` entries, sorted by name
 * @since v2.0 (Phase 20)
 */
export function manifestToolPins(
  tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[],
  upstream: string,
): readonly ManifestToolEntry[];
```

- **Input.** It takes `(await client.listTools()).tools` as it comes: the SDK's `Tool` type fits, and other members are ignored. The schemas are the JSON Schema the server declares on the wire, not zod definitions.
  - For wrap mode: the wrapped server's list, gathered over every page (`nextCursor`).
  - For build mode: each configured tool's `inputSchema`.
- **Validation.** It throws `MCPack: …`, naming the tool by its index, when:
  - a name isn't a non-empty string of at most 128 bytes (`toolNameBytes`; a server's with its ID and a dot in front) without a lone surrogate;
  - a name is an `Object.prototype` member name or, under `local` and `wrap`, one of `RESERVED_TOOLS` (`search_tools`, `declare_intent`, `call_tool`);
  - a name has a `*` or, under a server's ID, an invisible, control or BiDi character;
  - a name appears twice;
  - a description isn't a string;
  - a schema, when given, isn't an object (startup refuses one), isn't JSON (NaN or an infinity included) or can't be canonicalised (a lone surrogate);
  - `upstream` isn't `local`, `wrap` or a valid upstream ID.
- **IDs MCPack keeps.** No upstream may take `local`, `wrap`, `prototype`, `constructor` or an ID that starts with `mcpack`: the configuration, `manifestToolPins` and `mcpack manifest pins` refuse them. `local` and `wrap` stay right where they name MCPack's own pin sources (`--tools … --upstream local`, build and wrap mode).
- **Output.** It is the same computation startup uses to pin a tool, with the schema before MCPack adds `plan_handle`. Every entry it returns is one a deployment can start with: the manifest accepts it, and startup doesn't refuse its name.

### 15.3 `mcpack keys init` **[PUBLIC, STABLE]**

```
mcpack keys init <file> [--json]
```

- **Writes** a key file with the five purposes (`request`, `requestState`, `content`, `webhook`, `principal`).
  - Each purpose holds `{ "active": { "id": "<r1|s1|c1|w1|p1>", "key": "<32 random bytes, base64url>" }, "retired": [] }`.
  - The file is the shape `fileKeyProvider` reads. Enforce mode reads the file only from memory (§13.4): write it to a directory in memory, and keep a copy off the machine.
- **Creates the file safely.**
  - It uses an exclusive create (`O_CREAT | O_EXCL`) with mode 0600, then `fchmod` to 0600, so the mode holds under any umask. It never overwrites.
  - The parent directory must exist.
  - It syncs the file and the directory.
- **Prints key IDs only, never a key:**
  - plain: `wrote <file> (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1`;
  - `--json`: `{ "file": "<file>", "keyIds": { "request": "r1", … } }`.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | Written |
  | 1 | Refused: the file exists, or Windows. It is POSIX only, like `fileKeyProvider`, and `mcpack-approve` exits 1 on Windows too |
  | 2 | Usage error |
  | 4 | I/O or permission error |

### 15.4 `readFileSinkRecords` **[PUBLIC, STABLE]**

<!-- contract: elsewhere -->
```ts
/**
 * Every record a file sink holds in `dir`, in order (docs/contracts.md §15.4).
 * Rejects with `MCPack: …` for invalid arguments, a missing or unreadable
 * directory or file, and a bad line.
 *
 * @since v2.0 (Phase 20)
 */
export function readFileSinkRecords(dir: string, options?: { readonly afterEvidenceSeq?: number }): Promise<readonly unknown[]>;
```

- **Reads** every `evidence-<16 digits>.jsonl` in `dir`, in name order, one parsed record per line, as written.
- **Returns `unknown[]`.** It doesn't check record shapes; `verifyEvidenceChain` (§9.7) does.
- **Torn tails.** It drops only a torn last line: the newest file's final line, when it has no `\n`.
- **Bad lines.** It rejects on any other line that isn't a JSON object, naming the file and line number, never the line's contents.
- **Directories.**
  - A missing `dir` rejects.
  - A directory with no evidence files gives `[]`.
- **`afterEvidenceSeq`** must be a whole number from 0, else it rejects with `MCPack: …`.
  - It drops records whose `evidenceSeq` is a number at or below it.
  - A record without a numeric `evidenceSeq` is kept, so `verifyEvidenceChain` reports it rather than it vanishing.
- **Memory.** It reads the whole directory into memory.

### 15.5 Caller `_meta` limits **[PUBLIC, STABLE]**

The limits of the gate's judgement of a caller's `_meta` (Phase 21), in one constant, in `src/contracts.ts` and not exported; its values are part of the contract.

<!-- contract -->
```ts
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
```

## 16. Not in v1

- **Plan revoke.** There is no plan-revoke command or route in 2.0. It is planned for 2.1: an approver route, an evidence record, an operator command and their authorisation, all additive.
- **An HTTP end-to-end example.** The example (`npm run example:e2e`, [walkthrough](walkthrough.md)) runs over stdio with a static principal; a credential-free run over HTTP needs a test-only identity kit, and is logged for later.
- **The storage contract** (`StateStore`, §11), published with cluster mode, after 2.0.
- **A configurable hash method** (§10), later and additive.
- **The [PROVISIONAL] parts** (§0.4), which Phase 21C settles.

## 17. Decisions and consequences

**Decisions** (the board signed them with the contracts draft on 2026-12-11; the history file has the full record):

1. The three adapter interfaces keep their 2.0 shapes; v1 adds the behaviour each must meet, the reserved rule IDs, the `location` split for checkpoint stores, fixed refusal texts, and a closed `Checkpoint` (§3, §9.4–§9.6).
2. A conformance suite ships with the core package, judges with core's own code, and reports `ok` only when every required check that applies ran and passed (§14).
3. The order of a run on approval's records, and the rules for results after `uncertain` or a settlement (§6.3, §9.2); the `toolError` shape is fixed and built in Phase 21 (§9.3).
4. `destroy()` returns a promise and stops a copy in order within one bound, 5,000 ms by default: runs first, then the final drain, then the checkpoint and the sink (§15.1).
5. Ingress refusals name what was refused, carry a decision ID where one is recorded, and echo a plain request `id` (§4.3, §4.4).
6. Principals are held to identity limits, from outside and from MCPack itself; a principal over one is refused, never cut down (§2.3).
7. `budgetKey` is renamed `quotaKey` (§2.2); `StateStore` stays internal (§11); 2.0 writes SHA-384 only (§10); self-approval is always refused (§6.2); plan revoke waits for 2.1 (§16).
8. Rule IDs and fact names are [DOCUMENTED], catalogued and frozen at 2.0.0, never renamed or removed in 2.x (§9.9).
9. Two metrics fields (§13.1).
10. The board's open items: `destroy()`'s 5,000 ms default and split; `ok` needs every hook a required check needs; rulebook IDs under a reserved prefix are a startup error; engine `detail` and `hold.reason` are capped now; a missing approver socket is `network` in every client mode.

**Consequences:**

- **For engine authors:** rule IDs go under a prefix of your own; output must be well-formed by §3.3 rule 4 or the call is denied; `checkRiskEngine` checks determinism and fail-closed behaviour before you deploy.
- **For sink and store authors:** acknowledge only what is durable, never more than you hold, and store records exactly as given; a store refuses bad input and other deployments' checkpoints; `checkEvidenceSink` and `checkCheckpointStore` need the fault hooks to report `ok`.
- **For readers of evidence:** order by `evidenceSeq`, ignore fields and rule IDs you don't know, and tell late results apart by their rules (§9.2).
- **For operators:** the lines in §13.2 and the exit codes in §13.3 are documented; `await handle.destroy()` before exiting.
- **Breaking changes** on unreleased `main` are listed in the history's Appendix B, for the 2.0.0 migration guide.
