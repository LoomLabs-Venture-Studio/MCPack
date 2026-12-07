# Phase 17: SDK 2.x port and identity foundation - Pattern Map

**Mapped:** 2026-12-05
**Files analyzed:** 63 rows (new, modified and removed files; a few related files share a row)
**Analogs found:** 57 / 63

## How to read this file

**Where the code comes from.**
- `v1.1.1:<path>` means the file as it is on the `origin/fix/v1.1.1-hygiene` branch (PR #4, the v1.1.1 patch). Phase 17 starts from `main` after that branch merges (D-17-01), so line numbers for `src/roles.ts`, `src/build.ts`, `src/wrap.ts`, `src/core.ts`, `test/build.test.ts`, `test/wrap.test.ts`, `test/roles.test.ts`, `test/core.test.ts`, `test/harness/stripe-harness.ts`, `test/harness/session-measure.ts`, `test/harness-session.test.ts`, `vitest.config.ts`, `package.json` and `.github/workflows/ci.yml` refer to that branch. Read them with `git show origin/fix/v1.1.1-hygiene:<path>`.
- A plain path (for example `src/session.ts`, `src/types.ts`, `packages/mcpack-embeddings/...`) is unchanged by v1.1.1, so the current tree is accurate.
- `spike/<path>` means `.planning/phases/16-sdk2-identity-spike/spike/<path>`: the throwaway Phase 16 prototype on SDK 2.4.0. It is a reference, not the design. Its known defects are listed under "Do not copy" in each section and in "Spike defects" at the end.

**Labels.** D-17-nn are Phase 17's own locked planning decisions (in `17-CONTEXT.md`). P-nn labels are red-team findings that affected only the Phase 16 prototype: P-05 (no `Host`/`Origin` check on the HTTP listener), P-12 (lax `search_tools` argument checks), P-18 (identity-mapping defects: a deep delegation chain silently truncated, a non-string `sub` coerced, missing and empty tenants colliding) and P-19 (verifier defects: a JWKS refetch storm, a string `nbf` skipped, a non-URL audience throwing a raw `TypeError`). FU-nn are Phase 17 follow-ups; FU-18 and FU-19 are the regression tests for P-18 and P-19. Board product decisions used here: D3 (evolve this repository rather than start again), D5 (build mode first, wrap mode rebuilt as an in-process proxy) and D6 (MCPack verifies callers and never issues identity). Other labels (threat-model requirements R-n, threats TM-nn, red-team design gaps RT-nn) are explained in plain words where they first appear here. Test IDs (IV, IM, IE, IH, IA, SR, IG, LT, CT, RR) are listed in `17-RESEARCH.md` "Validation Architecture".

## File Classification

| # | New/Modified File | Role | Data Flow | Closest Analog | Match Quality |
|---|---|---|---|---|---|
| 1 | `src/contracts.ts` (new) | model (types + constants) | none (static) | `spike/src/contracts-v0.ts` | exact |
| 2 | `src/types.ts` (modify) | model (public config/result types) | none | `src/types.ts` (itself) | exact (evolve) |
| 3 | `src/index.ts` (modify) | barrel / public entry | none | `src/index.ts` (itself) | exact (evolve) |
| 4 | `src/roles.ts` (modify) | utility (validation + resolution) | transform | `v1.1.1:src/roles.ts` (itself) | exact (evolve) |
| 5 | `src/core.ts` (modify) | service (engine) | request-response | `v1.1.1:src/core.ts` (itself) | exact (evolve) |
| 6 | `src/handles.ts` (new) | store | CRUD, in memory, sliding TTL | `src/session.ts` | role-match |
| 7 | `src/session.ts` (remove) | store | CRUD | replaced by `src/handles.ts` | n/a |
| 8 | `src/gate.ts` (new) | controller (policy + per-request server factory) | request-response | `v1.1.1:src/build.ts` L99–204; `spike/src/gate.ts` | role-match |
| 9 | `src/backend.ts` (new) | adapter (dispatch to user tools) | request-response | `v1.1.1:src/build.ts` L22–37, L78–97; `v1.1.1:src/wrap.ts` L35–73; `spike/q06-wrap-cost.ts` L62–78 | role-match |
| 10 | `src/build.ts` (modify) | entry / factory | request-response | `v1.1.1:src/build.ts` (itself) | exact (evolve) |
| 11 | `src/wrap.ts` (rewrite) | entry / in-process proxy | request-response | `v1.1.1:src/wrap.ts`; `spike/q06-wrap-cost.ts` L62–78 | role-match |
| 12 | `src/identity/config.ts` (new) | config validator | transform (startup) | `v1.1.1:src/roles.ts` L57–143, L187–195 | role-match |
| 13 | `src/identity/principal.ts` (new) | transform (token to principal) | transform | `spike/src/identity.ts` L29–56 | exact role, defective prototype |
| 14 | `src/identity/resolver.ts` (new) | middleware (auth hook) | request-response | `spike/q02-auth-flow.ts` L45–55; `spike/src/test-server.ts` L180–190 | role-match |
| 15 | `src/identity/static.ts` (new) | provider (static principal) | none | `spike/src/identity.ts` L58–61; `spike/src/test-server.ts` L162–172 | role-match |
| 16 | `src/identity/role-mapping.ts` (new) | rule engine | transform | `v1.1.1:src/roles.ts` (null-prototype, own-property lookups); `spike/src/identity.ts` L63–64 (type only) | partial |
| 17 | `src/transport/ingress.ts` (new) | utility (byte-limited reader, scan hook, fixed errors) | streaming | none; the spike's unbounded readers are the anti-pattern | none |
| 18 | `src/transport/http-edge.ts` (new) | middleware / HTTP edge | request-response | `spike/src/test-server.ts` L173–200; `spike/q02-auth-flow.ts` L40–59 | role-match (prototype has defects) |
| 19 | `src/transport/stdio.ts` (new) | transport (SDK `Transport`) | streaming | none in repo; spike used the SDK's own stdio transport, which is forbidden here | none |
| 20 | `src/index-builder.ts`, `src/semantic-index-builder.ts` (modify) | utility | transform | themselves (line 1 import swap) | exact |
| 21 | `src/analytics-store.ts` (keep) | service | event-driven | `v1.1.1:src/analytics-store.ts` (itself) | exact (check call sites only) |
| 22 | `packages/mcpack-oidc/package.json` (new) | config | none | `packages/mcpack-embeddings/package.json` | exact |
| 23 | `packages/mcpack-oidc/tsconfig.json` (new) | config | none | `packages/mcpack-embeddings/tsconfig.json` | exact |
| 24 | `packages/mcpack-oidc/vitest.config.ts` (new) | config | none | `v1.1.1:vitest.config.ts` | exact |
| 25 | `packages/mcpack-oidc/src/index.ts` (new) | barrel + async factory | none | `packages/mcpack-embeddings/src/index.ts`, `src/minilm.ts` L43–74 | exact |
| 26 | `packages/mcpack-oidc/src/jws.ts` (new) | service (token verifier) | request-response | `spike/src/local-oauth.ts` L80–128 (`JwksVerifier`) | role-match (has P-19 defects) |
| 27 | `packages/mcpack-oidc/src/jwks.ts` (new) | service (key cache, network fetch) | request-response (fetch) + cache | `spike/src/local-oauth.ts` L87–100 | role-match (has P-19 defects) |
| 28 | `packages/mcpack-oidc/src/discovery.ts` (new) | service (OIDC discovery fetch) | request-response (fetch) | `spike/src/local-as.ts` L68–77 (server side of the same document) | partial |
| 29 | `packages/mcpack-oidc/test/*.test.ts` (new) | test | none | `packages/mcpack-embeddings/test/minilm.test.ts` | role-match |
| 30 | `packages/mcpack-oidc/{README.md,LICENSE,.gitignore}` (new) | docs / config | none | same files in `packages/mcpack-embeddings/` | exact |
| 31 | `test/support/identity-kit.ts` (new) | test fixture | none | `spike/src/local-oauth.ts` L20–64 (`TestIssuer`); `spike/src/local-as.ts` L68–78 | exact (extend) |
| 32 | `test/support/canary.ts` (new) | test fixture | none | none | none |
| 33 | `test/support/clients.ts` (new) | test fixture (4-way client matrix) | request-response | `spike/q02-auth-flow.ts` L61–74, L98–107 | exact |
| 34 | `test/support/line-transport.ts` (new) | test fixture | streaming | none | none |
| 35 | `test/support/gate-harness.ts` (new) | test fixture (public-API driver) | request-response | `spike/q06-wrap-cost.ts` L80–94; replaces `v1.1.1:test/build.test.ts` L13–31 and `v1.1.1:test/wrap.test.ts` L62–80 | role-match |
| 36 | `test/harness/local-as-server.ts` (new) | harness (test authorization server) | request-response | `spike/src/local-as.ts` | exact (move + changes) |
| 37 | `test/harness/latency-v2.ts` (new) | harness (benchmark) | batch | `spike/bench/latency-bench.ts` | exact (port) |
| 38 | `test/harness/surface-cost.ts` (new) | harness (token-cost measurement) | batch | `v1.1.1:test/harness/stripe-harness.ts`; `test/harness/perf-bench.ts` L99–147; `v1.1.1:test/harness/session-measure.ts` | role-match |
| 39 | `test/harness/{stripe-harness,session-measure,perf-bench,intent-benchmark}.ts` (modify) | harness | batch | themselves | exact (engine API change) |
| 40 | `test/eras.test.ts` (new) | test (integration, both eras) | request-response | `spike/q02-auth-flow.ts` L61–110 | role-match |
| 41 | `test/guards.test.ts` (new) | test (static source scans) | file-I/O | `spike/check-contracts.ts` L6–16 | partial |
| 42 | `test/http-edge.test.ts` (new) | test (integration) | request-response | `spike/q02-auth-flow.ts` L56–59, L76–83 | partial |
| 43 | `test/stdio-edge.test.ts` (new) | test (integration) | streaming | none (no stdio stream test in repo) | partial (vitest style only) |
| 44 | `test/handles.test.ts` (new) | test (unit) | none | `test/session.test.ts` L1–51 | role-match |
| 45 | `test/identity-http.test.ts` (new) | test (integration) | request-response | `spike/q02-auth-flow.ts` L76–110 | role-match |
| 46 | `test/identity-static.test.ts` (new) | test (unit, startup refusals) | none | `v1.1.1:test/build.test.ts` L604–631 | partial |
| 47 | `test/identity-mapping.test.ts` (new) | test (unit) | none | `v1.1.1:test/roles.test.ts` L172–231 (`it.each` over bad names) | partial |
| 48 | `test/passthrough.test.ts` (new) | test (integration, canary) | request-response | none | none |
| 49 | `test/identity-approver.test.ts` (new) | test (unit) | none | `spike/q02-auth-flow.ts` L110 (wrong-audience case) | partial |
| 50 | `test/call-tool.test.ts` (new) | test (unit + seeded generator) | request-response | `v1.1.1:test/wrap.test.ts` L699–730 | role-match |
| 51 | `test/oauth-renewal.test.ts` (new) | test (integration) | request-response | `spike/q05-oauth-renewal.ts` L30–58 | role-match |
| 52 | `test/roles.test.ts` (extend) | test | none | `v1.1.1:test/roles.test.ts` (itself) | exact |
| 53 | `test/core.test.ts` (port + extend) | test | none | `v1.1.1:test/core.test.ts` (itself) | exact |
| 54 | `test/build.test.ts` (port) | test | request-response | `v1.1.1:test/build.test.ts` (itself) | exact (helpers replaced) |
| 55 | `test/wrap.test.ts` (rewrite) | test | request-response | `v1.1.1:test/wrap.test.ts` (itself) | role-match |
| 56 | `test/analytics-integration.test.ts`, `test/harness-session.test.ts` (port) | test | request-response | themselves | exact |
| 57 | `test/session.test.ts` (fold into handles test) | test | none | itself | exact |
| 58 | `package.json` (root, after D-17-02 board approval) | config | none | `v1.1.1:package.json` (itself) | exact |
| 59 | `.nvmrc` (new) | config | none | none | none (one line) |
| 60 | `.github/workflows/ci.yml` (modify) | config (CI) | batch | `v1.1.1:.github/workflows/ci.yml` (itself) | exact |
| 61 | `vitest.config.ts` (root) | config | none | `v1.1.1:vitest.config.ts` (itself) | exact (probably unchanged) |
| 62 | `CHANGELOG.md` (2.0.0 entry + migration guide) | docs | none | `v1.1.1:CHANGELOG.md` "1.1.1" entry and its upgrade note | exact |
| 63 | `README.md`, `docs/docs.md`, `docs/index.md` (modify) | docs | none | themselves | exact |

---

## Pattern Assignments

"Item N" in the text below refers to the numbered sections in this part of the file, not to the row numbers of the classification table.

### 1. `src/contracts.ts` (model, static)

**Analog:** `spike/src/contracts-v0.ts`. This spike file is the text that ADR-004 (the accepted interface-contracts document) embeds verbatim (`spike/check-contracts.ts` keeps them identical), so Phase 17 copies the identity slice from it exactly (D-17-12: "the contracts are ADR-004 v0, as written").

**Copy these declarations verbatim** (lines 45–124 and 621–638 of the spike file):
```typescript
/** One hop of an RFC 8693 `act` delegation chain, nearest actor first. */
export interface DelegationHop {
  readonly subject: string;
  readonly issuer?: string;
}

/** The verified caller. Built from a verified token (HTTP) or configured (stdio, tests). */
export interface Principal {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  readonly subject: string;
  readonly clientId?: string;
  readonly tenant?: string;
  readonly delegation: readonly DelegationHop[];
  readonly scopes: readonly string[];
  readonly budgetKey: string;
  readonly userKey: string;
  readonly tokenExpiresAt?: number;
  readonly claims?: Readonly<Record<string, string | number | boolean>>;
}

export interface VerifiedToken {
  readonly token: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly expiresAt?: number;
  readonly resource?: URL;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export type IdentityResolver = (input: {
  readonly transport: 'stdio' | 'http';
  readonly endpoint: 'mcp' | 'approver';
  readonly token?: VerifiedToken;
}) => Principal | null | Promise<Principal | null>;

export type PersonResolver = (token: VerifiedToken, issuer: string) => string | undefined | Promise<string | undefined>;
export type RoleMapping = (principal: Principal) => string | undefined;
export type GateMode = 'enforce' | 'watch';

export interface CallToolArguments {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}
export const RESERVED_TOOLS = ['search_tools', 'declare_intent', 'call_tool'] as const;
export const PERSISTED_LIMITS = { /* … */ delegationHops: 8, subjectBytes: 256, roleBytes: 64 } as const;
```
Keep the JSDoc comments from the spike file (they carry the person-key rule from RT-03, the red-team gap where a pairwise or per-app `sub` broke "same person", and the one-audience rule). Leave out `CallerStatusCheck` (Phase 18, D-17-12) and everything after "Decisions" except `GateMode`, `CallToolArguments`, `RESERVED_TOOLS` and `PERSISTED_LIMITS`. Copy `PERSISTED_LIMITS` whole, or only the three keys Phase 17 uses; any edit to a type is an ADR-004 change (Phase 20), so do not "improve" names or optionality.

**Project conventions to apply:** file header JSDoc like the spike's (lines 1–5); `// ── Section ──` dividers; types only plus `as const` constants, no runtime logic.

---

### 2. `src/types.ts` (model, modify)

**Analog:** itself (`src/types.ts`, unchanged by v1.1.1).

**Import block to replace** (lines 1–2):
```typescript
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
```
becomes `import type { Tool } from '@modelcontextprotocol/server';` (the `Server` import goes away with `MCPackServer.server`) plus `import type { Principal, GateMode } from './contracts.js';`.

**Types that change** (all breaking, all listed for the migration guide; research Q4):
- `MCPackHandlerContext` (lines 61–65) `{ toolName; sessionId; role }` becomes `{ toolName: string; principal: Principal; role: string | undefined; signal: AbortSignal }`. No `sessionId` (security requirement R-1 from the threat model: no state keyed by a transport session), never the token (D-17-19).
- `MCPackServer` (lines 156–159) `{ server: Server; handle }` becomes `{ handle; serveStdio(opts?); createHttpListener(opts) }`; `mcpack()` returns the same shape.
- `SearchToolResponse` (lines 98–103): `session_id: string` becomes optional `session_handle?: string`.
- `MCPackConfig` (lines 24–46) gains `identity`, `roleMapping`, `allowAll`, `mode?: GateMode`, `http`, `stdio`, `search`; `defaultRole` stays only as stdio shorthand for the static principal's role.
- `RoleConfig` (lines 77–79) becomes a union of the v1 list format and the v2 `{ inherits?: string[]; tools: string[] | '*' }` format.
- `Session` (lines 263–270, internal) is replaced by the handle record type in `src/handles.ts`. `SessionConfig` (lines 91–93, `ttl`) can stay as the handle TTL setting.

**JSDoc convention to copy** (lines 6–19 style): every public type has a block comment with `@since`; use `@since v2.0 (Phase 17)` for new members.

---

### 3. `src/index.ts` (barrel, modify)

**Analog:** itself, lines 1–23:
```typescript
export { mcpack } from './wrap.js';
export { createMCPackServer } from './build.js';

export type {
  MCPackConfig,
  // …
  // NEW Phase 9 — additive analytics types (REQ-v11-analytics-api):
  AnalyticsEvent,
  AnalyticsByRoleSummary,
  AnalyticsSnapshot,
  AnalyticsOptions,
} from './types.js';
```
Add a second `export type { Principal, VerifiedToken, IdentityResolver, PersonResolver, RoleMapping, DelegationHop, CallToolArguments, GateMode } from './contracts.js';` with a `// NEW Phase 17 — ADR-004 identity contracts (D-17-12)` comment, and drop `SessionConfig`/`MCPackServer` changes per item 2. `src/index.ts` is excluded from coverage (`v1.1.1:vitest.config.ts` line 9), so keep it to re-exports only; any helper logic belongs in a covered module.

---

### 4. `src/roles.ts` (utility, transform; evolve, don't rewrite)

**Analog:** `v1.1.1:src/roles.ts` (itself). D3 is the board decision to evolve this repository rather than start again (keep engine, search, roles and analytics; replace the transport layer), so the v1.1.1 functions stay and gain the v2 format.

**Snapshot pattern to reuse for the v2 format** (lines 65–102): copy into a null-prototype object, validate the copy, freeze it.
```typescript
export function snapshotRoleConfig(
  roles: RoleConfig | undefined,
  toolNames: readonly string[],
): RoleConfig | undefined {
  if (roles === undefined) return undefined;
  if (!isRoleConfigObject(roles)) { /* throw 'MCPack: config.roles must be an object …' */ }
  const copy: RoleConfig = Object.create(null);
  for (const name of Object.keys(roles)) {
    const value: unknown = roles[name];
    if (value === '*') { copy[name] = '*'; continue; }
    if (!Array.isArray(value)) { throw roleValueError(name, describeValue(value)); }
    const list: unknown[] = Array.from(value); // sparse slots become undefined
    const bad = list.findIndex((item) => typeof item !== 'string');
    if (bad !== -1) { throw roleValueError(name, `an array whose entry ${bad} is ${describeValue(list[bad])}`); }
    copy[name] = Object.freeze(list) as string[];
  }
  Object.freeze(copy);
  validateRoleConfig(copy, toolNames);
  return copy;
}
```

**Own-property lookup** (lines 214–216, 229) — apply the same to `inherits` and tool sets:
```typescript
const definition = Object.hasOwn(roles, role) ? roles[role] : undefined;
// …
if (Object.hasOwn(roles, item)) { /* role reference → recurse */ }
```

**Refusal message style** (lines 131–140): `MCPack: <quoted names> … . <why> . <what to do>.` with `JSON.stringify(name)` for every name.

**What v2 adds** (from `17-RESEARCH.md` "What v1.1.1 already ships for R-36"; R-36 is the threat-model requirement for role resolution, tests RR-1 to RR-4):
- v2 format `{ inherits, tools }`; v1 lists converted at startup (with a deprecation `console.warn`).
- Startup refusal of every `Object.getOwnPropertyNames(Object.prototype)` name plus `__proto__` and `prototype` as role, tool, `inherits` entry or role-mapping target (v1.1.1 only avoids the crash; `v1.1.1:test/roles.test.ts` lines 172–231 show they are currently accepted).
- Omitted or empty roles refused in enforce mode unless `allowAll: true`; `allowAll` together with roles refused. Today lines 22–25 and 45 still treat `roles === undefined` as "all tools visible"; that branch must become reachable only through `allowAll`.
- Unknown `inherits` entry and cycles refused at startup (DFS). Today lines 210–212 silently tolerate cycles with a visited set; keep that as a run-time backstop.
- Role names at most `PERSISTED_LIMITS.roleBytes` (64) bytes.

**Keep:** `warnNearCollisions` (lines 156–178), `describeValue` (lines 188–195), `isToolAllowed`'s tool-named-like-a-role denial (lines 47–49). `resolveRoleAccess(role, roles, index)` and `isToolAllowed(tool, role, roles)` keep their signatures because `v1.1.1:src/analytics-store.ts` lines 204, 255 and 280 call them (see item 20).

---

### 5. `src/core.ts` (service, request-response; evolve)

**Analog:** `v1.1.1:src/core.ts` (itself).

**Imports** (lines 1–23): swap line 1 to `import type { Tool } from '@modelcontextprotocol/server';` and line 15 `import { SessionRegistry, STDIO_SESSION_ID } from './session.js';` to the handle store from `./handles.js`.

**Search tool definition** (lines 69–87) — extend, keep the description text:
```typescript
this.searchToolDefinition = {
  name: 'search_tools',
  description: 'Search available tools by capability. Returns matching tool schemas ranked by relevance. …',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural language description of what you want to do' },
      limit: { type: 'number', description: 'Maximum number of results to return' },
    },
    required: ['query'],
  },
};
```
Add `detail` (`'names' | 'descriptions' | 'full'`, default `'full'`), `session_handle`, `tools` (explicit re-fetch) and `additionalProperties: false` (research Pattern 7).

**`handleToolsList`** (lines 110–112) returns `[this.searchToolDefinition, CALL_TOOL_DEFINITION]` for every caller (D-17-08); `declare_intent` is reserved, not listed.

**`handleSearchTools`** (lines 180–215) — the core change:
```typescript
handleSearchTools(
  args: Record<string, unknown>,
  sessionId: string | undefined,
): ToolCallResult | Promise<ToolCallResult> {
  if (!args.query || typeof args.query !== 'string') {
    return errorResult('search_tools requires a "query" string parameter');
  }
  const sid = sessionId ?? STDIO_SESSION_ID;
  const role = this.config.defaultRole;
  const session = this.sessions.getOrCreate(sid, role ?? '');
  const maxResults = this.config.index?.maxResults ?? 10;
  const requested = typeof args.limit === 'number' && !Number.isNaN(args.limit) ? Math.floor(args.limit) : 5;
  const limit = Math.min(Math.max(requested, 1), maxResults);
  if (this.hasVectors()) return this.runHybridQuery(args.query, role, limit, session);
  const matches = this.scoreAndRankKeywordWithRoleAfter(args.query, role, limit);
  return this.buildSearchResponse(args.query, matches, role, session);
}
```
Changes: the second parameter becomes a per-call context `{ role, owner (budgetKey), implicitHandle? }` supplied by the gate; `this.config.defaultRole` (line 191) disappears; strict argument validation (unknown keys refused with one fixed error; this closes prototype finding P-12, the prototype's lax `search_tools` argument check) goes before step 3; no handle means no state is created (D-17-24). Keep the clamp and the sync-return path for the no-vectors branch (lines 169–177 explain why callers rely on it).

**Elision block to move behind a handle** (lines 268–274):
```typescript
const results: SearchResult[] = matches.map((entry) => {
  const loaded = session.loadedTools.has(entry.name);
  if (!loaded) session.loadedTools.add(entry.name);
  return loaded
    ? { name: entry.name, loaded: true }
    : { name: entry.name, loaded: false, schema: entry.schema };
});
```
Only runs when a handle resolves for this owner and `detail === 'full'`; otherwise every result carries its schema (or name/description only for the lighter detail levels). Line 310 `session_id: session.id` becomes `session_handle` (only when elision is in use).

**Remove** `markToolLoaded` (lines 334–339) and its call in build mode (`v1.1.1:src/build.ts` line 182): a direct call no longer marks a schema delivered (D-17-24, test IH-5).

**Keep unchanged:** analytics emission (lines 287–302), `getAnalytics` (lines 359–361), hybrid path (lines 382–528), rank-then-filter (lines 548–559), semantic build (lines 580–620), the warn-once logging rule (lines 405–411).

---

### 6. `src/handles.ts` (store, in-memory CRUD with sliding TTL)

**Analog:** `src/session.ts` (replaced by this file).

**Constants and timer pattern** (lines 5–9, 27–32):
```typescript
const DEFAULT_TTL = 7200000; // 2 hours
const CLEANUP_INTERVAL = 900000; // 15 minutes

constructor(config?: SessionConfig) {
  this.ttl = config?.ttl ?? DEFAULT_TTL;
  this.sessions = new Map();
  this.timer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL);
  this.timer.unref(); // CRITICAL: don't block Node.js process exit
}
```

**Sliding TTL with lazy expiry** (lines 43–69) and periodic sweep (lines 91–98): keep both. `destroy()` (lines 75–78) and `size` (lines 83–85) keep `MCPackHandle.destroy()`/`stats()` working.

**What changes** (research Pattern 6; D-17-23):
- Keys are server-minted: `${prefix}${randomBytes(24).toString('base64url')}` with prefix `ses_` (Phase 18 reuses the class for `pln_`/`hold_`). Never `Math.random` or UUID slices.
- Every record stores `owner` (the principal's `budgetKey`); `get(handle, owner)` returns `undefined` for unknown, expired **and** foreign handles alike (test IH-2: another principal's handle answered exactly like an unknown one).
- Cap live handles per owner (for example 64), evicting the oldest.
- Inject `now()` (Pitfall 8 in research); `Date.now()` calls at lines 48, 53, 64–65, 92 become `this.now()`.
- `STDIO_SESSION_ID = '__stdio__'` (line 6) goes away; stdio's implicit session is one handle minted per connection.

---

### 7. `src/gate.ts` (controller, request-response)

**Analogs:** the `tools/call` handler in `v1.1.1:src/build.ts` (lines 110–204) for the denial and analytics shape; `spike/src/gate.ts` for the `call_tool` schema, its argument parse and the per-request factory.

**Denial branch to copy** (`v1.1.1:src/build.ts` lines 123–137):
```typescript
if (!isToolAllowed(name, defaultRole, roles)) {
  engine.analytics.record({
    type: 'denial',
    tool: name,
    role: defaultRole ?? '',
    ts: Date.now(),
  });
  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
}
```
v1.1.1 has two separate denial branches (role check at lines 123–137, missing dispatch entry at lines 139–155). The gate collapses them into one check so every refusal is byte-identical (research Pattern 3):
`RESERVED_TOOLS.includes(name) || !snapshot.has(name) || !isToolAllowed(name, role, roles)` then the same analytics event and the same `Unknown tool: <name>` result. `role` now comes from `RoleMapping(principal)`, not `defaultRole`.

**`call_tool` schema** (`spike/src/gate.ts` lines 98–108) — copy:
```typescript
const CALL_TOOL = {
  name: 'call_tool',
  description: 'Call a tool that you found with search_tools. Pass the tool name and an arguments object that matches the schema search_tools returned.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['name', 'arguments'],
    properties: {
      name: { type: 'string', description: 'Tool name returned by search_tools' },
      arguments: { type: 'object', description: 'Arguments for that tool, matching its schema from search_tools' },
    },
  },
};
```

**`call_tool` argument parse** (`spike/src/gate.ts` lines 243–249):
```typescript
if (name === 'call_tool' && this.opts.surface === 'call-tool') {
  const inner = rawArgs.name, innerArgs = rawArgs.arguments;
  const extra = Object.keys(rawArgs).filter((k) => k !== 'name' && k !== 'arguments');
  if (typeof inner !== 'string' || inner === 'call_tool' || extra.length || (innerArgs !== undefined && (typeof innerArgs !== 'object' || innerArgs === null || Array.isArray(innerArgs)))) {
    return text('call_tool requires {"name": string, "arguments": object}.', true);
  }
  return this.call(p, inner, (innerArgs ?? {}) as Record<string, unknown>, ctx);
}
```
**Do not copy as is:** it refuses only `call_tool` as the inner name; an inner `search_tools` or `declare_intent` is routed to search and plans (lines 241–242). D-17-09 (and R-11, the threat-model requirement that `call_tool` is gated exactly like a direct call; threats TM-21 and TM-51, `call_tool` used as a bypass or as an oracle) requires every reserved inner name to fall into the same `Unknown tool` branch. Keep the one fixed shape error for malformed arguments.

**Per-request factory** (`spike/src/gate.ts` lines 399–417):
```typescript
factory(resolvePrincipal: (ctx: ServerContext) => Principal | null) {
  return (fctx?: { era?: string }) => {
    const s = new Server({ name: 'mcpack-phase16-gate', version: '0.0.0' }, { capabilities: { tools: {} }, /* … */ } as any);
    s.setRequestHandler('tools/list', async (_r: any, ctx: ServerContext) => { /* … */ return this.listTools(resolvePrincipal(ctx) ?? undefined); });
    s.setRequestHandler('tools/call', async (req: any, ctx: ServerContext) => {
      const p = resolvePrincipal(ctx);
      if (!p) return text('Unauthorized', true);
      return this.call(p, req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, ctx);
    });
    return s;
  };
}
```
Copy the shape: everything heavy is built once in the constructor (D-17-05; spike Q3 measured about 2.4 s per call when the engine is built inside the factory), the factory only does `new Server(...)` and two `setRequestHandler('method', …)` calls (method strings, not SDK 1.x schemas). **Do not copy:** the `as any` casts, the `requestState` codec (Phase 18), the logging of `clientInfo`/`Mcp-Protocol-Version` (lines 404–407; identity must never come from handshake data, R-21 and threat TM-58), and the `'Unauthorized'` text (an HTTP request without a principal never reaches the factory: the edge already answered 401). Take the principal from the token-free `AuthInfo` (`ctx.authInfo.extra['mcpack/principal']`, research Pattern 1/2) or the per-connection static principal.

**Low-level `Server` is required:** keep the v1.1.1 note (`v1.1.1:src/build.ts` lines 16–18) updated: `McpServer` answers unknown names with its own error text, which breaks the opaque denial.

---

### 8. `src/backend.ts` (adapter, request-response)

**Build backend analogs** — dispatch map (`v1.1.1:src/build.ts` lines 78–93):
```typescript
const dispatch = new Map<string, (args: Record<string, unknown>, ctx: MCPackHandlerContext) => Promise<unknown>>();
for (const tool of config.tools) {
  if (dispatch.has(tool.name)) {
    console.warn(`MCPack: duplicate tool name "${tool.name}" in config.tools. Last definition wins.`);
  }
  dispatch.set(tool.name, tool.handler);
}
```
`normalizeResult` (lines 22–37) moves here unchanged. Handler invocation, clean-error detection and the failure text (lines 157–203):
```typescript
try {
  const ctx: MCPackHandlerContext = { toolName: name, sessionId: sid, role: defaultRole };
  const result = await handler(args, ctx);
  const normalized = normalizeResult(result);
  const isCleanError = normalized && typeof normalized === 'object' && (normalized as { isError?: unknown }).isError === true;
  if (!isCleanError) {
    engine.markToolLoaded(name, sessionId);   // REMOVE (D-17-24)
    engine.analytics.record({ type: 'call', tool: name, role: defaultRole ?? '', ts: Date.now() });
  }
  return normalized;
} catch (err: any) {
  return { content: [{ type: 'text', text: `Tool "${name}" failed: ${err.message ?? 'Unknown error'}` }], isError: true };
}
```
New context: `{ toolName, principal, role, signal }` (item 2). The handler never receives `AuthInfo` or the token (D-17-19, threat TM-02 token passthrough).

**Wrap backend analog** (`spike/q06-wrap-cost.ts` lines 62–78):
```typescript
const [a, b] = InMemoryTransport.createLinkedPair();
await m.connect(a);
const inner = new Client({ name: 'mcpack-inner', version: '0' });
await inner.connect(b);
const { tools } = await inner.listTools();
// …
return (await inner.callTool({ name: req.params.name, arguments: req.params.arguments })) as any;
```
Changes: read tools page by page with `inner.listTools({ cursor })` (item 10), forward `inner.callTool({ name, arguments: structuredClone(args) })` and return the result unchanged; never pass the outer `_meta` or any auth (D-17-19). Load `@modelcontextprotocol/client` with a dynamic `import()` so it can stay an optional peer (D-17-39 question 1).

---

### 9. `src/build.ts` (entry/factory, evolve)

**Analog:** `v1.1.1:src/build.ts` (itself).

**Keep, in order** (lines 50–97): `config.name`/`config.version` required (lines 52–57); empty tools throw (lines 58–62, a project rule); `snapshotRoleConfig` once (line 68); dispatch map (lines 78–93, moves to `backend.ts`); strip handlers and build the engine once (lines 96–97). Add at startup: refuse a user tool named `search_tools`, `call_tool` or `declare_intent` (D-17-08, test IE-11); validate and snapshot the identity config (item 11).

**Replace** lines 1–6 (SDK 1.x imports) with `import { Server } from '@modelcontextprotocol/server';` and `import type { Tool } from '@modelcontextprotocol/server';`; lines 99–204 (one `Server` with schema-keyed handlers) with `createGate(...)` plus the factory; lines 206–219 return `{ handle, serveStdio, createHttpListener }` (research Pattern 1):
```typescript
export function createMCPackServer(config: MCPackServerConfig): MCPackApp {
  const gate = createGate(config, buildBackend(config.tools));       // engine + roles + identity + handles, once
  const factory = (principalOf: (ctx: McpRequestContext) => Principal | undefined): McpServerFactory =>
    (ctx) => gate.newServer(principalOf(ctx));
  return {
    handle: gate.handle,
    serveStdio: (opts) => serveGateStdio(gate, factory(() => gate.staticPrincipal()), opts),
    createHttpListener: (opts) => createHttpEdge(gate, factory((ctx) => principalFromAuthInfo(ctx.authInfo)), opts),
  };
}
```
Keep the `handle` object (lines 208–218: `destroy`, `stats`, `getAnalytics`) and its comment about analytics never being on the wire.

**`defaultRole` warning to turn into a refusal** (lines 71–76): today an undefined `defaultRole` warns "Sessions will see no tools"; in v2 a role named by the static principal or a role-mapping rule that doesn't exist refuses startup (test IM-9).

---

### 10. `src/wrap.ts` (entry/in-process proxy, rewrite)

**Analog:** `v1.1.1:src/wrap.ts` plus `spike/q06-wrap-cost.ts` lines 62–78 (item 8).

**Paging loop to keep** (lines 21–22, 35–73): `MAX_TOOL_LIST_PAGES = 1000`, de-duplicate names on later pages, stop on a repeated or empty cursor, page-1 failure returns `[]`, a later failure throws with the cause:
```typescript
for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
  let result: any;
  try {
    result = await listHandler({ method: 'tools/list', params: cursor === undefined ? {} : { cursor } }, fakeExtra);
    for (const tool of result?.tools ?? []) {
      if (page > 0 && names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
  } catch (err: unknown) {
    if (page === 0) return [];
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(`MCPack: tools/list page ${page + 1} failed: ${cause}`, { cause: err });
  }
  const next: unknown = result?.nextCursor;
  if (typeof next !== 'string' || next === '' || seenCursors.has(next)) break;
  seenCursors.add(next);
  cursor = next;
}
```
Replace `listHandler(...)`/`fakeExtra` with `inner.listTools(cursor === undefined ? {} : { cursor })` (the per-page form; research Q3 says the no-cursor form aggregates and fills the client cache).

**Keep:** the `config.tools` fallback and the "no tools found" throw (lines 114–121); the role snapshot (lines 123–128).

**Remove:** `(server as any)._requestHandlers` (lines 93–101) and `server.setRequestHandler(...)` on the user's server (lines 137–219). D5 is the board's deployment decision (build mode first; wrap mode rebuilt as an in-process proxy on public SDK interfaces only); test IE-6 scans `src/` for `_requestHandlers`.

**New behaviour (D-17-36):** freeze the listed tools as the startup snapshot; the gate refuses any other name with `Unknown tool` before forwarding, even for a `*` role, and ignores `notifications/tools/list_changed`. The existing v1.1.1 test for tools served without being listed (`v1.1.1:test/wrap.test.ts` lines 699–730 and 750–779) is the behavioural ancestor of test IE-7.

---

### 11. `src/identity/config.ts` (config validator, startup)

**Analog:** the role snapshot and refusal style in `v1.1.1:src/roles.ts` (lines 57–143, 187–195). Same pattern: copy own keys into null-prototype objects, validate, freeze, throw `MCPack: …` errors at setup (never warn), and describe bad values with `describeValue`:
```typescript
function describeValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'function') return 'a function';
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  return `${typeof value} ${String(value)}`;
}
```
Move `describeValue` to a small shared module (or export it from `roles.ts`) rather than copying it twice.

**Rules this file enforces** (D-17-15, D-17-16, test IM-8): every trusted issuer named with its issuer URL, a namespace matching `/^[A-Za-z0-9_-]{1,32}$/`, a tenant mode (`single` or `{ claim }`), a person claim or a `PersonResolver` with a version string, `publicSubjects` flag, and one audience per endpoint (`mcp`, `approver`). Refuse: duplicate issuer; neither person claim nor resolver; `sub` as the person claim unless `publicSubjects: true` and the discovery metadata lists `public` (unreachable discovery fails closed); a bad namespace. `mode` defaults to `'enforce'`; `'watch'` is refused as not yet available (test SR-6).

**Config snapshot is a kept project pattern:** the v1.1.1 tests "ignores config changes after setup" (`v1.1.1:test/build.test.ts` lines 632–705) are the template for an identity-config mutation test.

---

### 12. `src/identity/principal.ts` (transform: `VerifiedToken` to `Principal`)

**Analog:** `spike/src/identity.ts` lines 29–56 — the right place and shape, with known defects (prototype finding P-18: a deep `act` chain was silently truncated, a non-string `sub` was coerced to a string, and missing or empty tenants collided).
```typescript
function actChain(act: unknown): DelegationHop[] {
  const out: DelegationHop[] = [];
  let cur: any = act;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8; depth++) {       // P-18: truncates at 8
    if (typeof cur.sub === 'string') out.push({ subject: cur.sub, ...(typeof cur.iss === 'string' ? { issuer: cur.iss } : {}) });
    cur = cur.act;
  }
  return out;
}

export function principalFromAuthInfo(a: AuthInfo): Principal {
  const x = (a.extra ?? {}) as Record<string, unknown>;
  const issuer = String(x.iss ?? '');                                                 // P-18: coerces
  const subject = String(x.sub ?? '');                                                // P-18: coerces
  if (!issuer || !subject) throw new Error('verified token lacks iss/sub');
  const tenant = typeof x.tenant === 'string' ? x.tenant : undefined;                 // P-18: no namespace, '' allowed
  return {
    kind: 'verified', issuer, subject, clientId: a.clientId || undefined, tenant,
    delegation: actChain(x.act), scopes: [...a.scopes],
    budgetKey: JSON.stringify([issuer, tenant ?? '', subject, a.clientId ?? '']),   // keep: no jti/exp
    tokenExpiresAt: a.expiresAt,
  };
}
```
**Copy:** the `budgetKey` construction `JSON.stringify([issuer, tenant, subject, clientId])` (never `jti` or `exp`, so a refreshed token keeps it; threat TM-04 is budget or person identity drifting on refresh), `clientId: a.clientId || undefined`, `scopes` copied.
**Replace with research Pattern 5** (`17-RESEARCH.md` lines 549–580): `sub` must be a string of at most 256 bytes, never coerced; `act` parsed nearest-first, more than 8 hops or a hop subject over 256 bytes **refuses** the token; an issuer-less hop stays issuer-less; canonical tenant `namespace` or `namespace/claim` (RT-24, the red-team gap where tenant labels from two identity providers could match), missing or empty tenant claim refuses; `userKey` from the issuer plus the configured person claim or `PersonResolver` answer (RT-03, the red-team gap where a per-app `sub` breaks "same person"; a resolver that returns `undefined` or throws refuses, D-17-39 question 4); `claims` only for allowlisted names; second audience check against `extra.aud` (RT-19, multi-audience tokens refused). Return `Object.freeze(...)` with frozen `scopes` and `delegation`.

---

### 13. `src/identity/resolver.ts` (middleware/auth hook, request-response)

**Analog:** `spike/q02-auth-flow.ts` lines 45–55:
```typescript
const http = createServer(async (req: any, res: any) => {
  try {
    req.auth = await verifyBearerToken(req.headers.authorization, { verifier, expectedResource: resourceUrl, resourceMetadataUrl: metadataUrl });
  } catch (err) {
    const r = bearerAuthChallengeResponse(err, { resourceMetadataUrl: metadataUrl });
    res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
    res.end(await r.text());
    return;
  }
  nodeHandler(req, res);
});
```
and the same in `spike/src/test-server.ts` lines 180–190. Turn it into `authenticate(endpoint: 'mcp' | 'approver', authorizationHeader)`: `verifyBearerToken(header, { verifier, expectedResource: audienceFor(endpoint), resourceMetadataUrl })` then `mapToken` (item 12). This one function serves the agent endpoint and, in tests, the approver endpoint (D-17-21; tests IA-1 to IA-6 call it directly).

**Error handling rule** (research Pitfall 6): `bearerAuthChallengeResponse` answers **500** for anything that isn't the SDK's own `OAuthError` class. So catch every failure (verifier throw, mapping refusal, `PersonResolver` throw) and build the 401 from MCPack's own `new OAuthError(OAuthErrorCode.InvalidToken, <fixed text>)`; fixed texts never contain claim values. **Do not copy** `req.auth = …` on the real request (the edge passes a token-free copy instead; item 17).

---

### 14. `src/identity/static.ts` (provider)

**Analog:** `spike/src/identity.ts` lines 58–61 and the refusal in `spike/src/test-server.ts` lines 167–172:
```typescript
export function staticPrincipal(subject: string): Principal {
  return { kind: 'static', issuer: 'static', subject, delegation: [], scopes: [], budgetKey: JSON.stringify(['static', '', subject, '']) };
}
```
```typescript
if (!useLocalAuth && !values['static-principal-over-http']) {
  log({ event: 'refused_start', reason: 'static principal over HTTP needs --static-principal-over-http' });
  console.error('Refusing to start: the static principal is not allowed over HTTP without --static-principal-over-http (or use --auth local).');
  process.exit(2);
}
```
**Changes (D-17-18, D-17-20):** the configuration gives the whole principal (issuer label, subject, tenant, person key `userKey`, role); validate it like item 11; refuse HTTP always in Phase 17 (enforce mode refuses it even when explicitly enabled; threat TM-03 is the static principal used over HTTP); refuse `endpoint: 'approver'`. Refusals are startup `throw new Error('MCPack: …')`, not `process.exit` (library code). Freeze the principal.

---

### 15. `src/identity/role-mapping.ts` (rule engine, transform)

**Analog (type only):** `spike/src/identity.ts` lines 63–64: `export type RoleMapping = (p: Principal) => string | undefined;` with the comment "Config, not code, in the real build". The prototype always returned one role (`spike/src/test-server.ts` line 121, `roleFor: () => 'operator'`).

**Lookup discipline to copy:** own-property checks into null-prototype maps, as in `v1.1.1:src/roles.ts` line 216 (`Object.hasOwn(roles, role) ? roles[role] : undefined`). Claims used in rules are read from `principal.claims` (already allowlisted) with `Object.hasOwn`.

**Config shape** (from `17-RESEARCH.md` "Role config, v2 format"):
```typescript
roleMapping: [
  { when: { issuer: 'https://idp.example.test', scopesAll: ['mcp:finance'] }, role: 'finance' },
  { when: { issuer: 'https://idp.example.test' }, role: 'support' },
], // no match → no tools
```
First match wins; no match returns `undefined`, which `resolveRoleAccess` already maps to "nothing visible" (`v1.1.1:src/roles.ts` line 29). Unknown target role or a prototype-member name as target refuses startup (test IM-9). Snapshot and freeze the rules at setup.

---

### 16. `src/transport/ingress.ts` (utility, streaming) — no analog

There is no byte-limited reader in the repo or the spike. The spike's readers are the pattern **not** to copy (unbounded, and the second one swallows bad JSON):
- `spike/src/test-server.ts` lines 191–195: `for await (const c of req) chunks.push(c)` with no limit, then `try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }`. Passing `parsedBody: undefined` makes the SDK read and parse the body itself (research Pitfall 10).
- `spike/src/local-as.ts` lines 47–52: same unbounded read.

Use `17-RESEARCH.md` Q2 and Pattern 2 instead: a reader that refuses `Content-Length > limit` at once (413), otherwise counts bytes while reading and stops at the limit (413, `Connection: close`, `req.destroy()`; Pitfall 9); default limit `DEFAULT_MAX_REQUEST_BODY_SIZE` (4 MiB) from `@modelcontextprotocol/server`. Export the scan hook type both edges call before parsing (no-op default in Phase 17; the rules arrive in Phase 18):
```typescript
type IngressScan = (raw: Uint8Array, transport: 'http' | 'stdio') => { ok: true } | { ok: false };
```
and the fixed JSON-RPC error bodies (`-32700` parse error, `-32600` invalid request, `id: null`), which never echo input.

---

### 17. `src/transport/http-edge.ts` (middleware/edge, request-response)

**Analog:** `spike/src/test-server.ts` lines 173–200 (and `spike/q02-auth-flow.ts` lines 40–59):
```typescript
const handler = createMcpHandler(gate.factory(/* … */) as any);
const node = toNodeHandler(handler);
const http = createServer(async (req: any, res: any) => {
  if (auth && (await auth.handle(req, res))) return;
  if (auth) {
    try {
      req.auth = await verifyBearerToken(req.headers.authorization, { verifier: auth.verifier, expectedResource: new URL(resource), resourceMetadataUrl: auth.metadataUrl });
    } catch (err) {
      const r = bearerAuthChallengeResponse(err, { resourceMetadataUrl: auth.metadataUrl });
      res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
      res.end(await r.text());
      return;
    }
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  // …
  node(req, res, parsed);
});
```
**Copy:** `toNodeHandler(createMcpHandler(factory))` built once (default `legacy: 'stateless'`, D-17-04); writing a fetch `Response` back with `res.writeHead(r.status, Object.fromEntries(r.headers.entries())); res.end(await r.text());`; the PRM URL from `getOAuthProtectedResourceMetadataUrl(resourceUrl)` (`spike/q02-auth-flow.ts` line 59).

**Do not copy:** no `Host`/`Origin` check (prototype finding P-05; threat TM-09 is DNS rebinding of a local listener); unbounded body read; the real `req` handed to the SDK with its `Authorization` header and `req.auth.token` (threat TM-02); `parsed = undefined` on bad JSON; JSON arrays accepted (`msgs = Array.isArray(parsed) …`, line 196; batches must get the fixed `-32600`, research Pitfall 13); the authorization server living on the same origin (`auth.handle`, line 179; D6 is the board decision that MCPack verifies callers and never issues identity, so the test AS moves to its own server, item 30).

**Design to follow:** `17-RESEARCH.md` Pattern 2 (lines 485–507): Host/Origin with `validateHostHeader`/`validateOriginHeader` and MCPack's own fixed 403 body (the SDK's `…Response` helpers echo the header value); PRM document on `GET` (RFC 9728, D-17-37), 405 with `Allow: POST` for other methods, 404 for unknown paths; byte-limited read (item 16); scan hook; `JSON.parse`; `authenticate('mcp', …)` (item 13); then a duck-typed request `{ method: 'POST', url, headers: <copy without authorization>, auth: <token-free AuthInfo with extra['mcpack/principal']>, [Symbol.asyncIterator]() { throw … } }` passed as `node(edgeReq, res, parsed)` (D-17-34). Split it so an "edge core" takes `(request: Request, parsedBody)` and the Node shell only adds the body reader; the latency harness (item 31) calls the core in-process. Load `@modelcontextprotocol/node` with a dynamic `import()` (optional peer; inject the importer so the missing-package error is covered, research Pitfall 11). Set `server.requestTimeout`/`headersTimeout` when MCPack creates the server.

---

### 18. `src/transport/stdio.ts` (transport, streaming) — no analog

The spike only ever called `serveStdio(factory)` with the SDK's own transport (`spike/src/test-server.ts` lines 163–165; `spike/q01-session-id.ts` lines 65–66):
```typescript
const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
await serveStdio(gate.factory(() => operator) as any);
```
That transport closes the connection when a message passes its buffer, which ADR-003 test AV-4 (input robustness: an oversized message must not take the connection down) forbids, so `{ transport }` is required (D-17-35). Copy only the dynamic import of the `/stdio` subpath. Implement `MCPackStdioTransport` from `17-RESEARCH.md` Pattern 4 (lines 524–547): split on `0x0A` at the `Buffer` level, enforce the per-message limit while accumulating, write one fixed error with `id: null` and skip to the next newline, strip `\r`, skip empty lines, `parseJSONRPCMessage(JSON.parse(line))`, `send` via `serializeMessage`. Diagnostics go to stderr only (`console.warn`); nothing but JSON-RPC on stdout.

---

### 19. `src/index-builder.ts`, `src/semantic-index-builder.ts` (import swap)

Line 1 of each: `import type { Tool } from '@modelcontextprotocol/sdk/types.js';` becomes `import type { Tool } from '@modelcontextprotocol/server';`. Required by test IE-9 (the peer list must equal the SDK packages `src/` imports). No other change (D3).

---

### 20. `src/analytics-store.ts` (keep)

No new pattern. Check the three role call sites still compile and mean the same with the v2 role format: `isToolAllowed(event.tool, role, rolesConfig)` (v1.1.1 lines 204, 255; 202, 253 in the current tree) and `resolveRoleAccess(role, rolesConfig, index)` (v1.1.1 line 280). Either keep `roles.ts` returning the resolved structure these accept, or update these three lines in the same commit. v1.1.1 already made `byRole` null-prototype (diff at line 138).

---

### 21. `packages/mcpack-oidc/package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`, `README.md`

**Analog:** `packages/mcpack-embeddings/package.json` lines 1–54. Copy fields 1–40 changing name (`@llvs/mcpack-oidc`), description, `homepage`/`repository.directory` (`packages/mcpack-oidc`), `engines.node` (`>=22.13.0`):
```json
{
  "name": "@llvs/mcpack-embeddings",
  "type": "module",
  "main": "dist/index.js",
  "types": "dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist", "LICENSE", "README.md"],
  "scripts": {
    "build": "tsc",
    "typecheck": "tsc --noEmit",
    "test": "vitest run --reporter=verbose",
    "test:watch": "vitest",
    "test:coverage": "vitest run --coverage",
    "prepublishOnly": "npm run typecheck && npm run build && npm test"
  },
  "peerDependencies": { "@llvs/mcpack": "^1.1.0" },
  "dependencies": { "@huggingface/transformers": "^4.0.0" }
}
```
Differences: **no `dependencies` block** (D-17-13; only after board approval, D-17-02); peer `@modelcontextprotocol/server ^2.4.0` so `OAuthError` is the same class the edge checks with `instanceof` (research Q5, Pitfall 6); dev dependencies as lines 47–53 plus `@modelcontextprotocol/server`. Whether to also peer `@llvs/mcpack` (for the `VerifiedToken` type) is a planning choice; the SDK's `AuthInfo` is assignable to it, so the adapter can return `AuthInfo` without it. Note the CI comment at `v1.1.1:.github/workflows/ci.yml` lines 107–113 about npm 10.9 crashing on the `@llvs/mcpack → sdk → zod` peer chain.

`tsconfig.json`: copy `packages/mcpack-embeddings/tsconfig.json` lines 1–19 unchanged. `.gitignore`: copy (`node_modules/`, `dist/`, `*.log`) and add `coverage/`. `LICENSE`, `README.md`: same structure as the embeddings package.

---

### 22. `packages/mcpack-oidc/vitest.config.ts`

**Analog:** `v1.1.1:vitest.config.ts` lines 1–16:
```typescript
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      thresholds: { statements: 99 },
    },
  },
});
```
Its own config is required so vitest doesn't pick up the root one from a parent directory (`v1.1.1:.github/workflows/ci.yml` lines 97–105 explain the problem the embeddings job works around; research Pitfall 11).

---

### 23. `packages/mcpack-oidc/src/index.ts` (barrel + async factory)

**Analog:** `packages/mcpack-embeddings/src/index.ts` lines 1–2 and the async factory in `src/minilm.ts` lines 43–74:
```typescript
export { createMiniLMProvider } from './minilm.js';
export type { MiniLMOptions } from './minilm.js';
```
```typescript
export async function createMiniLMProvider(opts: MiniLMOptions = {}): Promise<EmbeddingProvider> {
  const modelName = opts.model ?? DEFAULT_MODEL;
  let extractor: FeatureExtractionPipeline | undefined;          // closure-scoped state, not module scope
  // …
  return provider;
}
```
Same shape for `createOidcVerifier({ issuers, algorithms?, clockSkewSeconds?, fetch?, now? }): Promise<OAuthTokenVerifier & { metadata }>` (research Q6): an async factory that fetches discovery once, keeps all state in the closure or the returned object (no module-scope caches, so tests don't leak into each other), and accepts injected `fetch` and `now` for tests. JSDoc with `@since` like `minilm.ts` lines 4–8, 25–42.

---

### 24. `packages/mcpack-oidc/src/jws.ts` (verifier)

**Analog:** `spike/src/local-oauth.ts` lines 80–128 (`JwksVerifier.verifyAccessToken`):
```typescript
async verifyAccessToken(token: string): Promise<AuthInfo> {
  const invalid = (why: string) => new OAuthError(OAuthErrorCode.InvalidToken, why);
  const parts = token.split('.');
  if (parts.length !== 3) throw invalid('malformed token');
  let header: any; let payload: any;
  try { header = fromB64uJson(parts[0]!); payload = fromB64uJson(parts[1]!); } catch { throw invalid('malformed token'); }
  if (header.alg !== 'ES256') throw invalid('unsupported alg');
  if (typeof header.kid !== 'string') throw invalid('missing kid');
  const key = await this.keyFor(header.kid);
  if (!key) throw invalid('unknown signing key');
  const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2]!, 'base64url'));
  if (!ok) throw invalid('bad signature');
  // … iss, exp, nbf, aud …
  return {
    token,
    clientId: String(payload.client_id ?? payload.azp ?? ''),
    scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
    expiresAt: payload.exp,
    resource: typeof aud === 'string' ? new URL(aud) : undefined,
    extra: { iss: payload.iss, sub: payload.sub, act: payload.act, tenant: payload.tenant, jti: payload.jti },
  };
}
```
**Copy:** the `invalid()` helper throwing `OAuthError(OAuthErrorCode.InvalidToken, <fixed text>)`; `verify(... { dsaEncoding: 'ieee-p1363' } ...)` for ES*; the `AuthInfo` return shape with `extra` carrying `iss`, `sub`, `act` and the tenant claim (D-17-13).

**Do not copy (prototype finding P-19, the prototype verifier's defects, plus D-17-38):**
- line 16 `Buffer.from(s, 'base64url')` without a character check (Node drops invalid characters) — check each segment against `/^[A-Za-z0-9_-]+$/` first, cap total length;
- line 118 `if (typeof payload.nbf === 'number' && …)` skips a string `nbf` — refuse any non-number `nbf` (test IV-8);
- line 119 `Array.isArray(payload.aud) ? payload.aud[0] : payload.aud` accepts a multi-audience token — refuse unless exactly one string (RT-19; test IV-9);
- line 125 `new URL(aud)` throws a raw `TypeError` for a non-URL `aud` — use `URL.canParse` and refuse with `invalid(...)`;
- no curve/key-type/signature-length binding per algorithm, no `crit`/`typ` checks, no allowlist beyond `ES256`.
Follow the checklist table in `17-RESEARCH.md` Q5 (lines 287–301); `extra` also carries the raw `aud` and the frozen payload as `claims`.

---

### 25. `packages/mcpack-oidc/src/jwks.ts` (key cache)

**Analog:** `spike/src/local-oauth.ts` lines 87–100:
```typescript
private async refresh(): Promise<void> {
  const set = await this.opts.fetchJwks();
  this.fetchCount++;
  this.lastFetch = Date.now();
  this.cache = new Map(set.keys.filter((k) => k.alg === 'ES256').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
}

private async keyFor(kid: string): Promise<KeyObject | undefined> {
  if (!this.cache.has(kid)) {
    const minGap = (this.opts.minRefetchIntervalSeconds ?? 0) * 1000;
    if (this.lastFetch === 0 || Date.now() - this.lastFetch >= minGap) await this.refresh();
  }
  return this.cache.get(kid);
}
```
**Copy:** `createPublicKey({ key: jwk, format: 'jwk' })`, the `fetchCount` counter (tests assert on it), the injected fetch function.
**Do not copy:** concurrent misses each start a fetch (P-19: the prototype made 50 fetches under 50 concurrent misses; threat TM-05 is a JWKS refetch storm), `minRefetchIntervalSeconds` default 0, no max age, `Date.now()` instead of an injected clock. Use the single-flight version in `17-RESEARCH.md` "Single-flight JWKS refresh" (lines 713–731): one shared `Promise`, refuse an unknown `kid` within the interval without fetching, max age so retired keys disappear, `redirect: 'error'`, `AbortSignal.timeout`, response size cap, HTTPS only (explicit `allowInsecureLocalhost` for tests), drop `oct` keys and keys whose `use`/`alg` don't match; never fetch `jku`/`x5u`.

---

### 26. `packages/mcpack-oidc/src/discovery.ts`

**Partial analog (the document it reads):** `spike/src/local-as.ts` lines 68–77:
```typescript
if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration')) {
  json(res, 200, {
    issuer: issuer.issuer, authorization_endpoint: `${opts.origin}/authorize`, token_endpoint: `${opts.origin}/token`,
    registration_endpoint: `${opts.origin}/register`, jwks_uri: `${opts.origin}/jwks`, scopes_supported: ['mcp'],
    // …
  });
  return true;
}
```
Fetch `<issuer>/.well-known/openid-configuration` with the same fetch hardening as item 25, require `issuer` equality, read `jwks_uri` and `subject_types_supported`, and expose `metadata: Map<issuer, { subjectTypesSupported?: string[] }>` for core's startup check (research Q6). The spike's document lacks `subject_types_supported`, so the test kit's discovery server must add it (item 27).

---

### 27. `test/support/identity-kit.ts` (test fixture)

**Analog:** `spike/src/local-oauth.ts` lines 10–64 (`TestIssuer`):
```typescript
import { generateKeyPairSync, createPublicKey, sign, verify, randomUUID } from 'node:crypto';
// …
const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class TestIssuer {
  readonly issuer: string;
  private keys = new Map<string, { priv: KeyObject; jwk: Jwk }>();
  activeKid = '';
  constructor(issuer = 'https://issuer.test.invalid') { this.issuer = issuer; this.rotate(); }
  rotate(): string {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = `k-${randomUUID().slice(0, 8)}`;
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid, alg: 'ES256', use: 'sig' } as Jwk;
    this.keys.set(kid, { priv: privateKey, jwk });
    this.activeKid = kid;
    return kid;
  }
  retire(kid: string): void { this.keys.delete(kid); }
  jwks(): { keys: Jwk[] } { return { keys: [...this.keys.values()].map((k) => k.jwk) }; }
  mint(claims: Record<string, unknown>, opts: { ttlSeconds?: number; kid?: string; header?: Record<string, unknown> } = {}): string {
    // header { alg: 'ES256', typ: 'at+jwt', kid }, payload { iss, iat, nbf, exp, jti, ...claims }, sign ieee-p1363
  }
  forge(alg: 'none' | 'HS256', claims: Record<string, unknown>): string { /* … */ }
}
```
Copy it whole (`.invalid` issuer host, in-memory keys, nothing recorded). Extend per `17-RESEARCH.md` Q7 (lines 316–327): RS256 and a wrong-curve key (P-384 advertised as ES256); minting with `aud` as string / one-element array / multi-element array / non-URL; string `nbf`; 8- and 9-hop `act` chains; non-string `sub`; missing/empty tenant claim; a pairwise issuer (same person, two clients, different `sub`, same `oid`); two issuers in different namespaces with the same tenant label; tokens for both audiences and for both at once; HS256 signed with the public key bytes (key confusion, test IV-4). Add a loopback JWKS + discovery server on `127.0.0.1:0` with a fetch counter, configurable `subject_types_supported` and an "unreachable" switch, modelled on `spike/src/local-as.ts` lines 46 (`json` helper), 68–78 (discovery and `/jwks` routes). Its exported API is a Phase 18 contract (test IA-6): keep it stable and documented.

`test/support/canary.ts` (no analog): a helper that mints a token whose claims carry a unique random string, plus a deep scan helper that asserts the string never appears in a received object (test IE-8). Can live inside the identity kit.

---

### 28. `test/support/clients.ts` (4-way client matrix)

**Analog:** `spike/q02-auth-flow.ts` lines 61–74 (SDK 2.x modern client with a bearer token) and 98–107 (SDK 1.x client):
```typescript
const modern = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as any;

async function whoami(name: string, token: string | null, opts: any = modern): Promise<void> {
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const client = new Client({ name, version: '1' }, opts);
  await client.connect(new StreamableHTTPClientTransport(resourceUrl, { requestInit: { headers } }));
  const r: any = await client.callTool({ name: 'whoami', arguments: {} });
  // …
}
```
```typescript
const c = new V1Client({ name: 'v1', version: '1' });
await c.connect(new V1Http(resourceUrl, { requestInit: { headers: { Authorization: `Bearer ${bob}` } } }));
```
In the repo the SDK 1.x client is a normal dev dependency, so import it directly (`@modelcontextprotocol/sdk/client/index.js`, `.../client/streamableHttp.js`) instead of `createRequire` (spike lines 99–101). Export factories for the four kinds: SDK 2.x pinned `2026-07-28`, SDK 2.x default (legacy), SDK 1.x over HTTP, and the same three over stdio via `test/support/line-transport.ts`. Every helper asserts the era with `client.getNegotiatedProtocolVersion()` (`'2026-07-28'` vs `'2025-11-25'`) so a silent fallback fails the test (QA finding F-7 was exactly such a silent fallback in the Phase 16 benchmark). Drop the `as any` on options.

`test/support/line-transport.ts` (no analog): about 20 lines; a client-side `Transport` writing newline-delimited JSON to a `PassThrough` and reading the other end (research Q7). Used with `MCPackStdioTransport` so stdio tests run in-process and count toward coverage.

---

### 29. `test/support/gate-harness.ts` (public-API driver for the ported v1.1 suites)

**Replaces** the private-internals helpers in `v1.1.1:test/build.test.ts` lines 13–31 and `v1.1.1:test/wrap.test.ts` lines 62–80:
```typescript
function makeExtra(sessionId?: string) {
  return { signal: new AbortController().signal, requestId: 1, ...(sessionId !== undefined ? { sessionId } : {}), /* … */ };
}
function getHandler(server: any, method: string): RawHandler {
  const handler = (server as any)._requestHandlers?.get(method);
  if (!handler) throw new Error(`No handler for ${method}`);
  return handler;
}
```
**Analog for the replacement:** `spike/q06-wrap-cost.ts` lines 80–94:
```typescript
async function measure(label: string, server: McpServer | Server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (server as any).connect(a);
  const c = new Client({ name: label, version: '0' });
  await c.connect(b);
  // … c.callTool({ name, arguments }) / c.listTools()
  await c.close();
}
```
Expose `connect(app, { principal })` returning `{ listTools(), callTool(name, args), search(args), close() }`, built on the internal factory with a fixed principal, so each v1.1 assertion becomes `await h.callTool('search_tools', {...})` instead of `getHandler(server, 'tools/call')(…, makeExtra('session-1'))`. Keep the v1.1.1 `makeConfig(overrides)` helper (`v1.1.1:test/build.test.ts` lines 72–79) and `MOCK_TOOLS` fixtures (lines 33–70; `v1.1.1:test/wrap.test.ts` lines 13–41). Note: `InMemoryTransport` plus a hand-built server never negotiates 2026-07-28 (no `server/discover`), so this harness is for behaviour tests only; era tests use item 28.

---

### 30. `test/harness/local-as-server.ts` (test authorization server)

**Analog:** `spike/src/local-as.ts` (move, research Q7). Copy: registration (lines 79–88), authorize with PKCE S256 and `iss` in the redirect (lines 89–107), token endpoint with refresh rotation and family revocation on reuse (lines 108–132), event logging through `opts.log`, `isLoopback` (line 32), `randomBytes(...).toString('base64url')` IDs.

**Changes:** run as its own `node:http` server on its own origin (MCPack never hosts an authorization server; D6); drop the PRM route (lines 64–67; MCPack's edge serves PRM now, item 17); mint the configured person claim (for example `oid`) in `mintTokens` (line 54) and add `subject_types_supported` to the discovery document (lines 69–75); add the one-time passphrase on `/authorize` for public FU-02 runs (D-17-39 question 6; FU-02 is the board-run OAuth renewal check on real clients); use the identity kit's issuer instead of `new TestIssuer(...)`/`JwksVerifier` (lines 35–36).

---

### 31. `test/harness/latency-v2.ts` (benchmark, batch)

**Analog:** `spike/bench/latency-bench.ts`. Copy:
- closed-loop runner (lines 150–171) and `median` (line 189);
- `describeScratch` (lines 193–203), which never writes an absolute local path into results (keep the comment; the path rule is a phase requirement);
- ES256 verify timing (lines 211–219), now against the adapter from item 23 and the identity kit;
- the interleaved rep × concurrency × variant loop (lines 221–234) and the cell/acceptance summary (lines 246–261), keeping only `line1_nonDurable` (pass: added p99 ≤ 1 ms at N=1 and ≤ 2 ms at N=32);
- `BENCH_TOOL`/`NOOP_TEXT` (lines 55–56) and `w1Args` (`spike/src/corpus.ts` lines 66–69); `buildSyntheticTools` exists in both `spike/src/corpus.ts` line 16 and `test/harness/perf-bench.ts` lines 113–134 (not exported there) — extract one shared module rather than a third copy.

**Do not copy:** `sdk2Client` (lines 63–75), which drives a hand-built `Server` over `InMemoryTransport` and silently falls back to the 2025 era (QA finding F-7). Use `StreamableHTTPClientTransport` with a custom `fetch` into the edge core (`17-RESEARCH.md` "In-process 2026-07-28 client", lines 702–711), assert `getNegotiatedProtocolVersion() === '2026-07-28'` for every run and abort otherwise. Drop the fsync, journal and durable variants (Phase 19), the `--quick` acceptance path for the phase gate, the root `dist/` imports (lines 47–52; import from `../../src/` like `v1.1.1:test/harness/stripe-harness.ts` lines 14–16), and the `MCPACK_BENCH_DIR` env var unless the board approves it (project rule on env vars). Write the JSON next to the harness, as `test/harness/perf-bench.ts` lines 82–83 do, and add the file name to `.gitignore` like the existing report files.

---

### 32. `test/harness/surface-cost.ts` (token-cost measurement, batch)

**Analogs:**
- character-count method and its disclaimer, `v1.1.1:test/harness/stripe-harness.ts` lines 83–84 and 155–167:
```typescript
const DISCLAIMER_NOTE =
  'Numbers represent character counts of serialized JSON payloads, not actual LLM tokens. Estimated tokens use chars/4 approximation.';
// …
const estimatedTokensVanilla = Math.ceil(vanillaChars / 4);
const estimatedTokensMcpack = Math.ceil(mcpackChars / 4);
```
- the 50-tool corpus, `test/harness/perf-bench.ts` lines 99–134, and its queries, lines 136–147;
- the live Stripe corpus through an SDK client over stdio, `v1.1.1:test/harness/stripe-harness.ts` lines 11–13 and 70–76 (exit cleanly when `STRIPE_SECRET_KEY` is unset);
- cold measurement per query, `v1.1.1:test/harness/session-measure.ts` lines 42–80 (fresh state per query; throws if a result arrives without a schema).

Measure both surfaces through the real gate in-process (item 29 or item 31's edge core), per corpus × role, per detail level, plus the break-even (research Q9). Output JSON and a short recommendation for the CTO checkpoint (FU-05, the follow-up that decides the default tool surface); do not commit third-party schemas.

---

### 33. Existing harnesses (`stripe-harness.ts`, `session-measure.ts`, `perf-bench.ts`, `intent-benchmark.ts`)

They call `engine.handleSearchTools({ query, limit }, sessionId)` (`v1.1.1:test/harness/stripe-harness.ts` line 148 calls `measureColdQueries`, which calls it at `v1.1.1:test/harness/session-measure.ts` line 52; `test/harness/perf-bench.ts` line 175; `test/harness/intent-benchmark.ts` line 124) and import `Tool` from `@modelcontextprotocol/sdk/types.js`. Update them in the same commit that changes `core.ts`'s signature (item 5); with elision opt-in, the cold-session guard in `session-measure.ts` lines 63–68 becomes "no handle passed", and `test/harness-session.test.ts` is ported with it.

---

### 34. Test files

**Common test conventions** (from `v1.1.1:test/build.test.ts`, `v1.1.1:test/roles.test.ts`, `test/session.test.ts`): `import { describe, it, expect, afterEach, vi } from 'vitest';` then relative `../src/<module>.js` imports and `import type` for types; a `// ─── Test Helpers ───` block; `afterEach` that calls `handle.destroy()`; `vi.spyOn(console, 'warn').mockImplementation(() => {})` for warnings; test IDs in test names so `-t` filters work (v1.1.1 uses `'(ROLE-01)'` and `'N1: …'`; Phase 17 uses `'IM-3: …'`, `'FU-18: …'`, `'CT-1: …'`).

| Test file | Copy from | Concrete pattern |
|---|---|---|
| `test/roles.test.ts` (extend RR-1..RR-4) | `v1.1.1:test/roles.test.ts` lines 1–18 (imports, `makeIndex`), 172–231 (`it.each(PROTO_NAMES)`), 499–547 (warning capture) | Change the "is a tool name, not an inherited Object.prototype member" cases (lines 186–196) from "accepted" to "startup refused" (RR-2); run every RR case on the v2 format and on converted v1 input |
| `test/handles.test.ts` (IH-1, IH-2, IH-6) | `test/session.test.ts` lines 1–51 | `vi.useFakeTimers()` in `beforeEach`, `registry.destroy(); vi.useRealTimers()` in `afterEach`, `vi.advanceTimersByTime(...)` past the TTL; prefer the injected `now()` over fake timers |
| `test/core.test.ts` (port; IH-3..IH-5, IH-7, IH-8) | `v1.1.1:test/core.test.ts` lines 33–220 | Keep each assertion; change `handleSearchTools(args, 'session-1')`/`STDIO_SESSION_ID` cases (lines 153–182) to the handle context; drop `markToolLoaded` tests and list them as documented v2 changes |
| `test/build.test.ts` (port) | `v1.1.1:test/build.test.ts` | Replace `getHandler`/`makeExtra` with item 29; keep `makeConfig`, `MOCK_TOOLS`, every refusal test (lines 492–749); `expect(response.session_id).toBe('session-1')` (line 131) becomes a documented change |
| `test/wrap.test.ts` (rewrite) | `v1.1.1:test/wrap.test.ts` lines 550–698 (paging), 699–779 (late/unlisted tools) | The user server becomes an SDK 2.x `Server` or `McpServer`; `createPagedServer` (lines 560–572) keeps its `vi.fn` list spy; the "N1: page 2 failed" assertions stay; drop "`_requestHandlers` not found"; add IE-7 (tool registered after wrapping → `Unknown tool` even for `*`) |
| `test/analytics-integration.test.ts`, `test/harness-session.test.ts` | themselves | Swap lines 71 and 79 (`_requestHandlers.get(...)`) for item 29; WR-02 regression (line 186) keeps "clean error emits no call event", the "does NOT markToolLoaded" half becomes moot |
| `test/call-tool.test.ts` (CT-1..CT-4) | `v1.1.1:test/wrap.test.ts` lines 707–729 | Assert `denied.isError === true`, `denied.content[0].text === 'Unknown tool: <name>'` and `handle.getAnalytics().denials.map((d) => d.tool)` for the direct path and the `call_tool` path, with `toEqual` on the whole result object. CT-4's generator: a small seeded PRNG written in the test (adding `fast-check` needs board approval) |
| `test/identity-mapping.test.ts` (IM-1..IM-9, FU-18) | `v1.1.1:test/roles.test.ts` lines 172–184 (`it.each`) | `it.each` over bad `sub` values, `act` depths, tenant claims; tokens from item 27; a deep-scan helper for "raw token absent from the principal" (IM-7) |
| `test/identity-static.test.ts` (SR-1..SR-6) | `v1.1.1:test/build.test.ts` lines 604–631 | `expect(() => createMCPackServer(makeConfig({...}))).toThrow('MCPack: …')`, including the "throws before the embedding provider is called" form (lines 611–618) to prove refusal happens before any work |
| `test/identity-http.test.ts` (IV-14, IE-3, IA-2) | `spike/q02-auth-flow.ts` lines 76–83 (`rawStatus`) | Raw `fetch` POST of `server/discover`, `initialize`, `tools/list` without a token; assert `r.status === 401` and `r.headers.get('www-authenticate')` contains `error="invalid_token"` and the PRM URL; then GET the PRM URL |
| `test/http-edge.test.ts` (IG-1..IG-6, IG-9) | `spike/q02-auth-flow.ts` lines 56–59 (listen on `127.0.0.1:0`, derive URLs) | Real loopback `node:http` server in the test process (coverage counts); a request stream that throws if iterated proves the SDK reads nothing (IG-3); chunked 64 MiB body → 413 with a stated memory bound (IG-2) |
| `test/stdio-edge.test.ts` (IG-7, IG-8) | no stream-test analog | `PassThrough` pairs into `MCPackStdioTransport`; write an oversized line, then a valid one; assert one `id: null` error then a normal answer; split a multi-byte character across chunks |
| `test/eras.test.ts` (IE-1..IE-5, IE-10, IE-11) | `spike/q02-auth-flow.ts` lines 86–90 (`Promise.all([whoami(alice), whoami(bob)])`) | Two principals with different roles, concurrently, four ways (stdio and HTTP × 2026-07-28 and 2025-era), build and wrap mode; IE-5 counts engine/index construction with a `vi.spyOn` on the index builder |
| `test/passthrough.test.ts` (IE-8, IG-9) | none | Canary token (item 27); capture what the build handler, the wrapped server's handler (`ctx`, request, `_meta`) and an upstream stub receive; deep-scan for the canary |
| `test/identity-approver.test.ts` (IA-1..IA-6) | `spike/q02-auth-flow.ts` line 110 (wrong-audience mint) | Call `authenticate('approver', 'Bearer …')` directly; agent token refused there, approver token refused at `'mcp'`, both-audience token refused at both |
| `test/oauth-renewal.test.ts` (FU-02 precursor) | `spike/q05-oauth-renewal.ts` lines 30–58 | In-memory `OAuthClientProvider` whose `redirectToAuthorization` follows the redirect with `fetch(authUrl, { redirect: 'manual' })`; `transport.finishAuth(callback)`; call, let the token expire, call again; assert one `/authorize` and ≥ 1 refresh grant. Replace the spawned child process (line 23) with in-process servers and the wall-clock wait (line 61) with a short TTL or injected clock |
| `test/guards.test.ts` (IE-2 scan, IE-6, IE-9) | `spike/check-contracts.ts` lines 6–16 | `readFileSync` over `src/**/*.ts` and assert no `_requestHandlers`, `core-internal`, `sessionId`, `Mcp-Session-Id`, `clientInfo`; compare `package.json` `peerDependencies` keys with the `@modelcontextprotocol/*` specifiers imported under `src/`; `engines.node === '>=22.13.0'`. Optionally the same contracts-vs-ADR check for `src/contracts.ts` |
| `packages/mcpack-oidc/test/*.test.ts` (IV-1..IV-13, IV-15, FU-19) | `packages/mcpack-embeddings/test/minilm.test.ts` lines 1–35 | `import { createOidcVerifier } from '../src/index.js'`; a "factory contract" block first; the identity kit via a relative path (`../../../test/support/identity-kit.js`), as `v1.1.1:test/harness/stripe-harness.ts` line 122 reaches into `packages/` |

---

### 35. `package.json` (root; only after the D-17-02 board checkpoint)

**Analog:** `v1.1.1:package.json` (itself). Lines to change:
```json
"engines": { "node": ">=18.0.0" },
"peerDependencies": { "@modelcontextprotocol/sdk": "^1.0.0" },
"devDependencies": {
  "@modelcontextprotocol/sdk": "^1.27.1",
  "@types/node": "^25.5.0",
  "zod": "^4.6.7"
}
```
(lines 19–21, 33–35, 36–44) become `engines.node ">=22.13.0"`; peers `@modelcontextprotocol/server ^2.4.0` (required), `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/client ^2.4.0` with `peerDependenciesMeta: { "...": { "optional": true } }` (D-17-39 question 1, defaults unless the board changes them); dev dependencies gain the three SDK 2.x packages and keep `@modelcontextprotocol/sdk ^1.27.1` for 2025-era client tests. Keep `scripts` (lines 22–32); a `latency` script running `npx tsx test/harness/latency-v2.ts` follows the `harness`/`perf-bench` pattern (lines 28–30). Commit the lockfile with this change only.

`.nvmrc` (no analog): one line, `22.13.0` (research Pitfall 2).

---

### 36. `.github/workflows/ci.yml`

**Analog:** `v1.1.1:.github/workflows/ci.yml` (itself).
- `core` job (lines 21–51): add a Node matrix `['22.13.0', '22']` (research Pitfalls 2–3); keep typecheck, `test:coverage`, the blocking `npm audit --omit=dev --audit-level=high` (lines 41–45; check what it covers once peers exist, Pitfall 12) and the non-blocking full audit (lines 47–51).
- `sdk-compat` job (lines 53–82): keep the structure (`npm install --no-save --no-audit --no-fund <pkg>@<version>`, then typecheck and test) but swap `@modelcontextprotocol/sdk` 1.0.0/1.x for `@modelcontextprotocol/server` `2.4.0`/`2` (and the matching `client`/`node`).
- new `oidc` job: copy the `embeddings` job (lines 84–123) with `working-directory: packages/mcpack-oidc`; with its own `vitest.config.ts` the "install root dev dependencies" step (lines 97–105) should no longer be needed, and it runs `npm run test:coverage`.
- Keep `permissions: contents: read`, the concurrency group and "uses no secrets" (lines 3–5, 13–18).

---

### 37. `CHANGELOG.md`, `README.md`, `docs/docs.md`, `docs/index.md`

**Analog:** the `[1.1.1]` entry in `v1.1.1:CHANGELOG.md` (Keep a Changelog format; a short summary paragraph, then `### Security`, then a bold "**Upgrade note: read before updating.**" list, then "Setup errors and how to fix them"). The 2.0.0 entry and migration guide list every breaking change from item 2 and research Pitfall 1 (surface `search_tools` + `call_tool`; default deny; opt-in elision; `session_id` → `session_handle`; direct calls no longer mark a schema loaded; `MCPackServer.server` removed; Node 22.13; SDK 2.x peers), plus the documented limits: late wrap tools refused, wrapped servers' elicitation/sampling/progress not forwarded, `InMemoryTransport` described by the SDK as for testing, Entra v2 tokens need an App ID URI audience (D-17-39 question 2). No publish in Phase 17. `docs/index.md` mirrors the README (project rule).

---

## Shared Patterns

### Opaque denial with one analytics event
**Source:** `v1.1.1:src/build.ts` lines 123–137 (excerpt in item 7).
**Apply to:** `src/gate.ts` (direct `tools/call` and `call_tool`), the wrap snapshot check, any future refusal of a tool name.
Every refusal of a tool name returns exactly `{ content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }` and records one `{ type: 'denial', tool, role: role ?? '', ts }`. Never a different text for "hidden", "unknown", "reserved" or "not in snapshot" (the project's deliberately opaque denial).

### Startup refusal: copy, validate, freeze, throw
**Source:** `v1.1.1:src/roles.ts` lines 65–143, 181–195; tests `v1.1.1:test/build.test.ts` lines 604–705.
**Apply to:** `src/roles.ts` (v2 format), `src/identity/config.ts`, `src/identity/static.ts`, `src/identity/role-mapping.ts`, reserved-name check in `src/build.ts`/`src/wrap.ts`.
Own enumerable keys only, into `Object.create(null)`; every list copied and frozen; validation on the copy; `throw new Error('MCPack: … ')` at setup naming the offending value with `JSON.stringify`/`describeValue`; refusal happens before any expensive work (embedding provider not called). External mutation after setup has no effect.

### Own-property lookups
**Source:** `v1.1.1:src/roles.ts` lines 214–216, 229; `v1.1.1:src/analytics-store.ts` line 138 (null-prototype `byRole`).
**Apply to:** every name → value map built from configuration or claims (roles, inherits, issuers, role-mapping rules, allowlisted claims, handle store keys if a plain object is ever used).

### Handler failure and clean-error results
**Source:** `v1.1.1:src/build.ts` lines 22–37 (`normalizeResult`), 177–180 (clean error), 193–203 (`Tool "x" failed: …`).
**Apply to:** `src/backend.ts` build backend. A clean `isError: true` result emits no `call` event.

### Logging
**Source:** `v1.1.1:src/core.ts` lines 100–103, 405–411; `v1.1.1:src/roles.ts` lines 172–176.
**Apply to:** all new modules.
`console.warn('MCPack: …')` only (stderr; stdout is reserved for JSON-RPC on stdio); warn once per instance where repeated failures are possible; never log tool names in RBAC-sensitive paths, query text, tokens, claim values or header values.

### Imports and module conventions
**Source:** `v1.1.1:src/build.ts` lines 1–14; `src/types.ts` lines 1–2; research "Project Constraints".
**Apply to:** every new `.ts` file.
Relative imports end in `.js`; type-only imports use `import type` (`verbatimModuleSyntax`); SDK 2.x imports come from `@modelcontextprotocol/server` (and `/stdio`), with `@modelcontextprotocol/node` and `@modelcontextprotocol/client` loaded by dynamic `import()` behind an injectable importer; section dividers `// ─── Name ───`; JSDoc on exported symbols with `@since v2.0 (Phase 17)`; timers `.unref()` (`src/session.ts` line 31).

### Token never past the edge
**Source:** research Pattern 2 (lines 485–507) and Pitfall 5; the spike shows the opposite (`spike/src/test-server.ts` lines 182, 198: real `req` with `Authorization` and `req.auth.token` handed to the SDK).
**Apply to:** `src/transport/http-edge.ts`, `src/backend.ts` (wrap: no `_meta`, no auth on the inner client), `src/gate.ts` (handler context), tests IE-8/IG-9.

### Identity only from the token or the static principal
**Source:** D-17-17; spike anti-pattern `spike/src/gate.ts` lines 404–407 (reads `clientInfo` and protocol headers).
**Apply to:** `src/gate.ts`, both edges, `test/guards.test.ts` source scan. Never read `ctx.sessionId`, `Mcp-Session-Id`, `clientInfo` or `initialize` params for anything (R-21; R-1).

### No absolute paths in harness output
**Source:** `spike/bench/latency-bench.ts` lines 193–203 (`describeScratch`).
**Apply to:** `test/harness/latency-v2.ts`, `test/harness/surface-cost.ts`, any recorded result file in the phase folder.

### Optional dependency by dynamic import
**Source:** `v1.1.1:test/harness/stripe-harness.ts` lines 113–123 (adapter loaded with `await import(...)` so the main path runs without it).
**Apply to:** `@modelcontextprotocol/node` in the HTTP edge and `@modelcontextprotocol/client` in wrap mode, with a clear `MCPack: … requires <package>` error, and an injectable importer so the error path is covered.

## No Analog Found

| File | Role | Data Flow | Reason / what to use instead |
|---|---|---|---|
| `src/transport/ingress.ts` | utility | streaming | No bounded reader anywhere; spike readers are unbounded. Use `17-RESEARCH.md` Q2, Pattern 2, Pitfalls 9–10 |
| `src/transport/stdio.ts` | transport | streaming | The spike used the SDK's own stdio transport, which closes on oversize (forbidden by D-17-35). Use `17-RESEARCH.md` Pattern 4 |
| `test/support/canary.ts` | test fixture | none | New concept (IE-8). Small helper in or next to the identity kit |
| `test/support/line-transport.ts` | test fixture | streaming | No stdio test transport exists. `17-RESEARCH.md` Q7 describes it (about 20 lines) |
| `test/passthrough.test.ts` | test | request-response | No earlier canary test. Built from items 27–29 |
| `.nvmrc` | config | none | One line: `22.13.0` |

## Spike defects (do not carry into Phase 17)

| Spike location | Defect | Phase 17 rule |
|---|---|---|
| `spike/src/identity.ts` lines 29–37 | `act` chain silently truncated at 8 hops (P-18) | Refuse more than 8 hops or a hop subject over 256 bytes (IM-3) |
| `spike/src/identity.ts` lines 41–42 | `String(x.sub)` coerces a non-string `sub` (P-18) | Refuse non-string `sub` (IM-2) |
| `spike/src/identity.ts` lines 44, 53 | Tenant un-namespaced; missing and empty tenants collide (P-18) | Canonical `namespace[/claim]`; missing/empty claim refused (IM-6) |
| `spike/src/identity.ts` lines 12–27 | No `userKey` (person key) | `userKey` from person claim or `PersonResolver` (RT-03) |
| `spike/src/local-oauth.ts` lines 94–100 | Concurrent unknown-`kid` misses each fetch; interval default 0 (P-19, TM-05) | Single flight + minimum interval + max age (IV-10, IV-11) |
| `spike/src/local-oauth.ts` line 118 | String `nbf` skipped (P-19) | Refuse non-number `nbf` (IV-8) |
| `spike/src/local-oauth.ts` line 119 | First of several audiences accepted (RT-19) | Exactly one audience (IV-9) |
| `spike/src/local-oauth.ts` line 125 | `new URL(aud)` throws a raw `TypeError` (P-19) | `URL.canParse`, refuse as `invalid_token` (IV-9) |
| `spike/src/local-oauth.ts` lines 16, 108–112 | No base64url character check; no curve/length binding | D-17-38 checks (IV-5, IV-12) |
| `spike/src/test-server.ts` lines 173–200 | No Host/Origin (P-05); unbounded body; raw request with token to SDK; bad JSON → `parsedBody: undefined`; batches accepted; AS on the same origin | Item 17 design |
| `spike/src/test-server.ts` lines 163–165 | `serveStdio(factory)` with the SDK's own transport | `serveStdio(factory, { transport })` (D-17-35) |
| `spike/src/gate.ts` lines 241–249 | `call_tool` lets inner `search_tools`/`declare_intent` through | All reserved inner names → `Unknown tool` (CT-3) |
| `spike/src/gate.ts` lines 182–183 | `search_tools` limit has no lower bound, unknown keys accepted (P-12) | v1.1.1 clamp + strict arguments (IH-8) |
| `spike/bench/latency-bench.ts` lines 63–75 | In-memory client silently falls back to the 2025 era (F-7) | Fetch-face client, era asserted per run (LT-3) |

## Metadata

**Analog search scope:** `src/`, `test/`, `test/harness/`, `packages/mcpack-embeddings/` (current tree); `src/`, `test/`, `test/harness/`, `vitest.config.ts`, `package.json`, `.github/workflows/ci.yml`, `CHANGELOG.md` on `origin/fix/v1.1.1-hygiene`; `.planning/phases/16-sdk2-identity-spike/spike/` (`src/identity.ts`, `src/local-oauth.ts`, `src/local-as.ts`, `src/test-server.ts`, `src/gate.ts`, `src/contracts-v0.ts`, `src/corpus.ts`, `q02-auth-flow.ts`, `q05-oauth-renewal.ts`, `q06-wrap-cost.ts`, `bench/latency-bench.ts`, `check-contracts.ts`).
**Files scanned:** about 40.
**Pattern extraction date:** 2026-12-05.
