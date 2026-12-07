# Phase 17: SDK 2.x port and identity foundation - Context

**Gathered:** 2026-12-05
**Status:** Ready for planning
**Source:** PRD express path. The "PRD" is the CTO's A5 brief together with the design the board accepted on 2026-12-05 (ADR-001 to ADR-004, the threat model, the spike report). No `/gsd-discuss-phase` session ran: the board already decided every open design question, so everything below marked as a decision is locked.

**How to read the labels.** Decisions in this file are numbered **D-17-01** onward. They are Phase 17's planning decisions, *not* the board's product decisions D1 to D9 (`.planning/LABELS.md` §1 lists those). Other labels are explained where they first appear: **R-n** is a security requirement from the threat model (`16-THREAT-MODEL.md` §3); **TM-nn** is a threat in that model (§2); **RT-nn** is a design gap found by the red teams (`spike/redteam/CONSOLIDATED-FINDINGS.md` §2); **P-nn** is a red-team finding that affected only the throwaway prototype (same file, §3); **FU-nn** is a Phase 17 follow-up (`REQUIREMENTS.md` §3).

<domain>
## Phase Boundary

**Goal (ROADMAP.md):** MCPack runs on MCP SDK 2.x for both protocol eras, and two callers on one HTTP endpoint are separate, verified principals that each see only their own role's tools.

**In scope:**
- The SDK 2.x port of build mode (first) and wrap mode (as an in-process proxy), serving protocol 2026-07-28 clients and 2025-era clients (those that open with the older `initialize` handshake) over stdio and Streamable HTTP.
- The standard tool surface's `search_tools` and `call_tool`, with `call_tool` gated exactly like a direct call.
- MCPack's own ingress edge: it reads the raw bytes itself on both transports, with byte limits and `Host`/`Origin` checks.
- Caller identity: the identity hook (`IdentityResolver`), the verified-token shape (`VerifiedToken`), the verified caller (`Principal`), the person-key hook (`PersonResolver`), the role mapping (`RoleMapping`), the static resolver, and an OIDC/JWKS token-verifier adapter package.
- The stable person claim (red-team finding RT-03), tenant namespaces (RT-24), one-audience tokens (RT-19), the 2025-era identity guarantees (ADR-001 §1a), and the approver-identity groundwork Phase 18 needs.
- Principal-bound session handles, opt-in schema elision, `search_tools` detail levels.
- The v2 role-resolution rules (security requirement R-36).
- Re-measuring the non-durable latency on protocol 2026-07-28; the real-client follow-ups FU-01 to FU-05.

**Not in scope (other phases):** `declare_intent` and plans, the decision pipeline's plan and engine stages, holds, the approver API listener, the developer approver, hold events, dead letters, the raw-byte scan rules (Phase 18); the durable journal, keys and hash agility, evidence records (Phase 19); watch-only mode and the separate-OS-user check (Phase 21).

**Requirements this phase owns (29):** REQ-v2-sdk2-both-eras, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-wrap-as-proxy, REQ-v2-runtime-floor, REQ-v2-ingress-edge, REQ-v2-schema-delivery, REQ-v2-search-detail-levels, REQ-v2-v1-compat, REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-oidc-adapter, REQ-v2-tenant-namespaces, REQ-v2-role-mapping, REQ-v2-no-token-passthrough, REQ-v2-approver-identity-groundwork, REQ-v2-latency-remeasure; R-1, R-8, R-11, R-21, R-36; FU-01, FU-02, FU-03, FU-04, FU-05, FU-18, FU-19.

</domain>

<decisions>
## Implementation Decisions

### Starting point and gates
- **D-17-01:** Phase 17 code starts from `main` **after PR #4 (the v1.1.1 patch, branch `fix/v1.1.1-hygiene`) has merged**. That patch rewrites `src/roles.ts`, `src/wrap.ts`, `src/build.ts` and `src/core.ts`, adds CI (`.github/workflows/ci.yml`) and many tests. Phase 17 builds on that code, not on the pre-patch `main`. If PR #4 hasn't merged when execution starts, the executor stops and asks the CTO.
- **D-17-02:** Changing the peer dependency from `@modelcontextprotocol/sdk ^1` to the SDK 2.x packages, and any runtime dependency of the new adapter package, needs **board approval before the change is made** (project rule: no new dependencies without board approval). The plan carries a blocking checkpoint for it, with the exact packages, versions and reasons. **Approved by the board 2026-12-05:** `@modelcontextprotocol/server ^2.4.0` as a required peer; `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/client ^2.4.0` as optional peers (D-17-39 item 1). The checkpoint still confirms the exact versions at the time of the change, and still waits for PR #4 to merge.
- **D-17-03:** Every existing quality gate stays: `npm run typecheck`, `npm run build`, `npm test`, statement coverage at or above 99%, core with zero runtime dependencies (the SDK as a peer only), no recorded real tokens in tests, no private names in this public repository.

### Port and tool surface (ADR-002 §1–§2, decision D5 on deployment shape)
- **D-17-04:** **Both protocol eras from day one.** HTTP: `createMcpHandler(factory)` with the default `legacy: 'stateless'`, adapted to `node:http` (the SDK's Node adapter, `toNodeHandler`, as the spike used). stdio: `serveStdio(factory)`, which negotiates per connection. The SDK's sessionful 2025 transport is not used; if a deployment ever turns it on, its session ID is never used for identity or state.
- **D-17-05:** **The engine is built once per process**, at module scope, and the per-request server factory closes over it. No request builds an engine or an index (spike Q3: an engine inside the factory costs about 2.4 s per call or never gets its semantic index).
- **D-17-06:** **Build mode first, then wrap mode** (D5, the deployment-shape decision). Build mode (`createMCPackServer`) uses public SDK interfaces only. Wrap mode (`mcpack(server, config)`) is rebuilt as an in-process proxy: MCPack's server → an SDK client → an in-memory transport → the user's server. No private SDK internals (`_requestHandlers` now lives in an unpublished SDK package). Tools the user registers after wrapping are invisible (fails closed); the docs say so.
- **D-17-07:** **Runtime floor:** `engines.node` becomes `>=22.13.0`; the peer dependency becomes the SDK 2.x packages the code actually imports (to be confirmed by research against SDK 2.4.0, after D-17-02's approval). This is a 2.0.0 breaking change.
- **D-17-08:** **Tool surface in Phase 17:** `tools/list` returns `search_tools` and `call_tool` for every caller. `declare_intent` is **reserved** from Phase 17 on (refused as a `call_tool` inner name, refused in user tool schemas at startup) and is **listed from Phase 18**, when plans exist. The released 2.0.0 lists all three (ADR-002 §1).
- **D-17-09:** **`call_tool` is gated exactly like a direct call** (R-11, "`call_tool` in the standard surface"; threats TM-21 and TM-51). It takes `{name, arguments}` (`CallToolArguments`, ADR-004). The inner call goes through the same path as a direct `tools/call` for `name`: identity, then the role check, then dispatch. An inner name outside the caller's role, an unknown name, or a reserved tool name (`search_tools`, `declare_intent`, `call_tool`) gets `Unknown tool: <name>` with the same text and result shape as a direct call. Malformed `call_tool` arguments (no `name`, `arguments` not an object, extra keys) get one fixed error about `call_tool`'s own shape. A direct `tools/call` of a role-visible tool keeps working through the same path. Until evidence records exist (Phase 19), "the same `denied` evidence" in test CT-1 means the same v1.1 analytics denial event for both paths.

### Ingress edge (ADR-003 §5a's Phase 17 part)
- **D-17-10:** **MCPack reads the raw bytes on both transports.** HTTP: MCPack's own `node:http` edge reads the body with a byte limit enforced while reading (default 4 MiB, the SDK's own; a `Content-Length` above it gets 413 at once, before any parsing). stdio: MCPack owns the stdin reader (newline-delimited JSON-RPC, a byte limit per message enforced while reading; an oversized message gets one fixed JSON-RPC error with a null ID, the reader skips to the next newline, and the process carries on). The SDK only ever parses bytes MCPack has read. Research settles the hand-off against SDK 2.4.0 (a re-readable body or the SDK's pre-parsed-body input; ADR-003 §5a leaves this to Phase 17). The reader exposes one hook where Phase 18's scan (duplicate keys, prototype keys, nesting depth; R-16) plugs in; Phase 17 doesn't implement the scan rules.
- **D-17-11:** **`Host` and `Origin` are validated on HTTP** in front of the handler (threat TM-09, DNS rebinding; prototype finding P-05), using the SDK's helpers where they exist.

### Identity (ADR-001 §1, §1a; ADR-004 decisions 1–2; R-8, R-21)
- **D-17-12:** **The contracts are ADR-004 v0, as written.** Phase 17 implements `Principal`, `VerifiedToken`, `IdentityResolver` (input `{transport, endpoint, token}`), `PersonResolver`, `RoleMapping` and `DelegationHop`, and exports the public ones from the package entry. `CallerStatusCheck` is Phase 18's (it is used only by run-on-approval). Any change to these types is an ADR-004 change, which waits for its one planned revision in Phase 20.
- **D-17-13:** **Token verification lives in a sibling adapter package**, `packages/mcpack-oidc` (proposed name `@llvs/mcpack-oidc`), following the `packages/mcpack-embeddings` pattern. It implements the SDK's `OAuthTokenVerifier` shape and returns a `VerifiedToken` whose `extra` carries `iss`, `sub`, `act` and the tenant claim (as the spike's `JwksVerifier` did). It uses Node's built-in `crypto` and `fetch` and has **no runtime dependency** unless the board approves one (D-17-02). Its rules:
  - an algorithm allowlist (asymmetric only, configurable; `none` and HMAC algorithms never accepted, so no HMAC key confusion);
  - key lookup by `kid`; an unknown `kid` triggers at most one refetch per interval, with concurrent misses sharing one fetch (no refetch storm, threat TM-05, prototype finding P-19);
  - exact issuer match; `exp` and `nbf` must be numbers (a string `nbf` is refused, never skipped, P-19), checked with a configured clock skew;
  - **exactly one audience, and it must be the endpoint's own resource** (RFC 8707). A token whose `aud` lists several values is refused even if one matches (RT-19, threat TM-01). A non-URL `aud` is refused cleanly, never as a raw `TypeError` (P-19);
  - every refusal is HTTP 401 with `WWW-Authenticate: Bearer error="invalid_token" … resource_metadata="…"`.
- **D-17-14:** **Core maps a `VerifiedToken` to a `Principal`** (MCPack verifies callers and never issues identity: decision D6):
  - `issuer` from the verified `iss`; `subject` must be a string (a non-string `sub` refuses the token, never coerced, P-18); `clientId`; `scopes`;
  - `delegation` only from the verified `act` claim, nearest actor first, at most **8 hops with subjects of at most 256 bytes; a deeper chain refuses the token**, never truncates it (P-18; ADR-001 T-S2). A hop that has no issuer keeps `issuer` absent: Phase 18's self-approval rule needs to know it was missing (ADR-003 §5.2, QA finding M6);
  - `budgetKey` from issuer, tenant, subject and client ID, never `jti` or `exp`, so a refreshed token keeps it (threat TM-04);
  - `userKey`, the **person key**: the issuer plus the value of the **stable person claim** configured for that issuer (for example Entra `oid`), or a `PersonResolver`'s answer (RT-03; ADR-001 §1). A pairwise or per-app `sub` alone never qualifies;
  - `tenant`, the **canonical tenant** (D-17-16);
  - `claims` only for claims the deployment allowlists; the raw token never enters the principal.
- **D-17-15:** **The identity configuration names every trusted issuer**, with: its issuer URL; its tenant namespace and how it names tenants (D-17-16); its person claim, or a `PersonResolver` (with a version string); whether it issues public subject identifiers to every client (only then may `sub` be its person claim); and the audience (resource URL) of each endpoint. **Startup refuses:** a trusted issuer with neither a person claim nor a hook (Phase 17 runs everything as enforce mode, D-17-20); `sub` named as the person claim for an issuer whose discovery document lists only `pairwise` subject types. **Request time refuses (401, at both endpoints):** a token that lacks its issuer's person claim.
- **D-17-16:** **Tenant namespaces** (RT-24; ADR-003 §5.2 rule 2). Every trusted issuer has an operator-chosen namespace ID matching `[A-Za-z0-9_-]{1,32}`, and says whether it names tenants by a claim or is single-tenant. `Principal.tenant` is the namespace alone for a single-tenant issuer, otherwise `<namespace>/<claim value>`. Two issuers may share a namespace; a label is never compared across namespaces. A token from an issuer that names tenants by a claim, but whose claim is missing or empty, is refused (401). A static principal takes its tenant from configuration. The default resolver never produces a principal without a tenant. v2.0 serves one company per deployment, but tenants are still verified and recorded.
- **D-17-17:** **Identity comes only from the token or the static principal, in both eras** (R-21, "identity in both protocol eras"; threat TM-58; ADR-001 §1a). Never from `initialize`, `clientInfo`, or an `Mcp-Session-Id` header; the stateless fallback mints no session ID. HTTP verifies the bearer token on every request in both eras.
- **D-17-18:** **The static resolver** serves stdio and tests: the configuration gives the whole principal (issuer label, subject, tenant, person key, role). It **refuses HTTP** unless explicitly enabled, and is **refused over HTTP in enforce mode even when enabled** (threat TM-03). It **refuses the approver endpoint** in Phase 17; Phase 18 adds the developer-approver opt-in.
- **D-17-19:** **No token passthrough** (threat TM-02). The caller's token never reaches a user's handler, the wrapped server or an upstream: build-mode handlers receive the `Principal`, never the token; the wrap proxy's in-memory client carries no authorization; MCPack never copies the token into `_meta` or a header.
- **D-17-20:** **Mode in Phase 17.** The gate-mode setting (`GateMode`, ADR-004) exists with `'enforce'` as the default and only implemented value; `'watch'` arrives in Phase 21 with the separate-OS-user startup check (R-34). Every rule written "in enforce mode" applies in Phase 17 builds. The "static resolver over HTTP, explicitly enabled, in watch mode" path is tested in Phase 21.

### Approver-identity groundwork for Phase 18
- **D-17-21:** **The identity hook already serves the approver endpoint** (`endpoint: 'approver'`), with that endpoint's own audience. A caller's agent-endpoint token is refused there, an approver-audience token is refused at the agent endpoint, and a token listing both audiences is refused at both (the identity half of ADR-003 test AP-6). Phase 17 does **not** build the approver API listener; tests call the resolver directly.
- **D-17-22:** **Approver principals carry what Phase 18's approver rule compares:** the person key, the canonical tenant, the client ID, the issuer and subject, and the delegation chain with issuer-less hops left issuer-less (D-17-14). Phase 17 also leaves a **reusable test identity kit** for Phase 18: a local test issuer with in-memory keys and a local JWKS, token minting for both audiences, a pairwise-subject issuer, two issuers in different namespaces, and key rotation. No recorded real tokens.

### Handles and schema delivery (ADR-001 §2–§3; R-1)
- **D-17-23:** **Principal-bound handles** (R-1, "no state keyed by transport session"). Phase 17 introduces the handle module and the session handle `ses_`: at least 128 bits from a cryptographically secure generator, checked against the caller's principal (`budgetKey`) on every use; another principal's handle gets exactly the same answer as an unknown one. Session handles live in memory with a sliding TTL (default 2 h); losing one only means schemas are sent again. Phase 18 reuses the module for `pln_` and `hold_` handles. (Stored as an opaque ID that is useless without the principal; keyed hashes at rest arrive with the deployment keys in Phase 19.)
- **D-17-24:** **Schema elision is opt-in** (ADR-001 §3). By default `search_tools` returns full schemas and keeps no per-caller state. With a session handle, `{loaded: true}` applies to that handle only, and a schema counts as delivered only when `search_tools` returned it; a direct call no longer marks it loaded (fixes `build.ts:179`). On stdio an implicit single session may stay, because each copy has one client.
- **D-17-25:** **`search_tools` detail levels:** names only; names and descriptions; full schemas; plus an explicit way to fetch a full schema again. Arguments are strictly validated (unknown keys refused, limit bounded), fixing prototype finding P-12's `search_tools` part.

### Roles (ADR-004 decision 13; R-36)
- **D-17-26:** **The v2 role format separates inheritance from tools:** a role has `inherits` (role names) and `tools` (tool names or `*`). Names are looked up as own properties in null-prototype maps. **Startup refuses:** a name used both as a role and a tool; any `Object.prototype` member name as a role, tool or parent; an unknown parent; an inheritance cycle; and, in enforce mode, an empty role set without an explicit `allowAll: true`. Tests RR-1 to RR-4. If v1.1.1 (D-17-01) already ships part of this for v1, Phase 17 reuses it and adds the v2 format.
- **D-17-27:** **`RoleMapping` replaces v1's single static `defaultRole` for verified callers.** The default implementation is configured, not coded: rules on issuer, tenant, subject, scopes and allowlisted claims give a role name. A principal no rule places gets **no tools** (default deny). The static principal names its role in its configuration.

### Measurement (ADR-002 §3, QA finding F-7)
- **D-17-28:** **Re-measure the non-durable path on protocol 2026-07-28** through `createMcpHandler`'s per-request factory, with the Phase 16 benchmark's workload W1 (a gated `tools/call` to a no-op tool, 161-byte arguments), closed loop at 1, 8, 32 and 128 concurrent calls, 5 interleaved repetitions, against bare SDK 2.x. Include ES256 token verification. Pass line (ADR-002 line 1): at most 1 ms added p99 at 1 concurrent call and 2 ms at 32. The script lives under `test/harness/`, writes no absolute paths, and records the protocol era of every run. The CI check is Phase 18's.

### Real-client follow-ups
- **D-17-29:** **FU-01, Claude Desktop over HTTP,** runs as the board decided: a short-lived public deployment in the board's Railway project, with the static principal, torn down afterwards, using the **Phase 16 spike test server** (the client test scenario written for decision D4, the SDK-target decision, needs holds, which Phase 18 builds) and `spike/clients/BOARD-RUNBOOK.md`. It is a board-operated checkpoint; the results go into this phase folder.
- **D-17-30:** **FU-02, OAuth renewal on real clients,** runs against **Phase 17's own HTTP endpoint** with the OIDC adapter and a local test authorization server (the spike's `src/local-as.ts` is the reference): after the access token expires, the client gets a new one without a second sign-in and the next call succeeds (`16-THRESHOLDS.md` §2.4). Board-operated on the board's machine (Claude Code opens a browser), and on Claude Desktop through the same public deployment if FU-01's is up.
- **D-17-31:** **FU-03 (MRTR on real clients) and FU-04 (a Cursor `call_tool` chat over stdio) are optional.** They run with the Phase 16 harness if board time allows; otherwise the phase summary records an explicit waiver with its reason.
- **D-17-32:** **FU-05, the default tool surface.** Phase 17 measures the token cost of also listing each caller's role-visible tools next to `call_tool`, against the `call_tool`-only surface, on the 50-tool corpus and the 28-tool Stripe corpus, and writes a recommendation. The choice is a CTO checkpoint. Until it is made, the surface is `call_tool`-only. If listing is adopted, it is an opt-in setting that never replaces `call_tool` and varies the list only by authorization, never by connection (SEP-2567).
- **D-17-33:** **FU-18 and FU-19 are regression tests** in the identity-mapping and verifier suites (D-17-14, D-17-13).

### Refinements from research (2026-12-05, `17-RESEARCH.md`)
These sharpen the decisions above with runtime evidence against SDK 2.4.0; none reverses one.
- **D-17-34:** **The HTTP hand-off** (refines D-17-10 and D-17-19). MCPack's `node:http` edge reads and parses the body itself and passes the parsed value as `parsedBody` to `toNodeHandler(handler)(request, response, parsedBody)`; the SDK then never reads the request body, in either era (verified: zero reads). Before the hand-off the edge **removes the `Authorization` header** and gives the SDK a **token-free `AuthInfo`**: `token` replaced by a fixed marker, the frozen `Principal` in `extra['mcpack/principal']`. Nothing past the edge holds the raw token.
- **D-17-35:** **stdio uses MCPack's own transport** (refines D-17-10). `serveStdio(factory, { transport })` takes MCPack's line reader. This is required, not optional: the SDK's own stdio transport closes the connection when a message passes its buffer, which is the oversized-message failure ADR-003's test AV-4 forbids.
- **D-17-36:** **Late tools in wrap mode are refused by the gate** (refines D-17-06). Through the in-memory client a tool registered after wrapping *is* listed and callable, so "invisible" holds only because the gate refuses any name that isn't in its startup snapshot, before forwarding, even for a `*` role.
- **D-17-37:** **The HTTP edge serves the OAuth Protected Resource Metadata document** (RFC 9728, required by the MCP authorization spec) for each endpoint, and the 401 challenge's `resource_metadata` points to it. The edge also answers `GET`/`DELETE` with 405, unknown paths with 404, malformed JSON with a fixed `-32700`, and a JSON-RPC batch with a fixed `-32600`.
- **D-17-38:** **Verifier hardening beyond Node's defaults** (refines D-17-13). Node's base64url decoder silently drops invalid characters, and Node doesn't tie an EC key's curve to the algorithm. The verifier therefore checks segment characters strictly, ties curve and key type to the algorithm, checks signature length per algorithm, ignores symmetric (`oct`) keys, and never fetches `jku` or `x5u`. It stays dependency-free (D-17-13): `jose` would not remove the custom rules, because its audience check accepts a token if any one audience matches.
- **D-17-39:** **Questions for the board checkpoint of D-17-02**, each with the default that applies unless the board changes it: **All six defaults below were accepted by the board on 2026-12-05.**
  1. *Peers:* `@modelcontextprotocol/server ^2.4.0` required; `@modelcontextprotocol/node ^2.1.2` (its own version line; loads `hono`) and `@modelcontextprotocol/client ^2.4.0` declared as **optional** peers, loaded only for HTTP and for wrap mode, so a stdio build-mode user installs only `server`. `@modelcontextprotocol/core` is not a peer. Every SDK 2.x package declares `engines.node >=20`; MCPack's own floor is 22.13.
  2. *Microsoft Entra ID v2 access tokens* carry the API's client ID (not a URL) as their audience, so D-17-13's rule refuses them. Default: keep the rule (ADR-004 as accepted); document how an Entra deployment configures an App ID URI audience. Changing the rule would be an ADR-004 change, due at its one revision in Phase 20.
  3. *In-memory transport for wrap mode:* the SDK docs describe it as for testing and development; ADR-002 accepted it after measuring it. Default: keep it, with the docs saying so.
  4. *A failing `PersonResolver`* refuses the token (401, fail closed) rather than answering 503. Default: 401 with a log line.
  5. *stdio's implicit session* is on by default (one client per copy), configurable; HTTP elision only with a `ses_` handle.
  6. *FU-02 on a public deployment:* the spike's test authorization server approves anyone automatically. Default safeguards: no-op test tools only, a deployment that lives minutes, and a one-time passphrase on the test server's authorize step; torn down after the run.

### Claude's Discretion
- Module layout for the new code (for example `src/identity/`, `src/transport/`, `src/handles.ts`), as long as the engine stays transport-agnostic and `core.ts`, `search.ts`, `roles.ts` and `analytics-store.ts` are evolved, not rewritten (decision D3, "evolve this repo").
- Exact configuration key names and the shape of the identity configuration object, consistent with ADR-004's types.
- How the wrap proxy shares the build-mode request path.
- The plan split and wave order, provided build mode precedes wrap mode, identity types precede their users, and the board checkpoint (D-17-02) precedes any `package.json` dependency change.
- Test file organisation and the test identity kit's layout.

</decisions>

<canonical_refs>
## Canonical References

**Downstream agents MUST read these before planning or implementing.**

### Accepted design (Phase 16 folder: `.planning/phases/16-sdk2-identity-spike/`)
- `ADR-001-session-identity-and-state.md` — §1 identity from the verified token, person key, one company per deployment; §1a identity for 2025-era clients; §2 handles; §3 opt-in schema elision; §7 tests T-S2 (delegation depth)
- `ADR-002-sdk-target-modes-latency.md` — §1 SDK 2.x for both eras, the standard surface, `call_tool` and tests CT-1 to CT-4, Node 22.13; §2 build mode first and wrap as proxy; §3 latency limits (F-7 re-measure); §4 decisions
- `ADR-003-plan-binding.md` — §1 precedence table (Phase 17 builds stages 1 and 2); §5.2 rule AR (what Phase 18 compares; tests AP-6, AP-15, AP-16); §5a raw-byte handling and what Phase 17 settles
- `ADR-004-interface-contracts-v0.md` — decisions 1, 2, 5 and 13; the identity contracts (`Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `CallToolArguments`); tests RR-1 to RR-4; `PERSISTED_LIMITS` (delegation 8 hops, subjects 256 bytes, role names 64 bytes)
- `16-THREAT-MODEL.md` — §2.1 threats TM-01 to TM-09 and TM-58; TM-21, TM-51, TM-73; §3 R-1, R-8, R-11, R-21, R-36
- `16-SPIKE-REPORT.md` — §2.1 to §2.6 (Q1–Q6 evidence), §2.10 latency method, §4 and §7 follow-ups
- `16-THRESHOLDS.md` — §2.4 OAuth renewal pass rule; §4 benchmark definition
- `spike/redteam/CONSOLIDATED-FINDINGS.md` — RT-03, RT-19, RT-24 (§2); P-05, P-12, P-14, P-18, P-19 (§3)

### Spike code (reference only; the prototype is not the design)
- `spike/src/identity.ts` — prototype token-to-principal mapping (has the P-18 defects)
- `spike/src/local-oauth.ts`, `spike/src/local-as.ts` — local test issuer and authorization server
- `spike/src/test-server.ts` — prototype HTTP and stdio serving, `call_tool`, static principal flag
- `spike/q01-session-id.ts`, `spike/q02-auth-flow.ts`, `spike/q03-engine-hoist.ts`, `spike/q06-wrap-cost.ts` — SDK 2.x seams as exercised
- `spike/bench/latency-bench.ts` — the Phase 16 benchmark to port
- `spike/clients/BOARD-RUNBOOK.md` — board runs for FU-01 to FU-04

### Planning
- `.planning/ROADMAP.md` — Phase 17 section and success criteria
- `.planning/REQUIREMENTS.md` — the 29 requirements this phase owns
- `.planning/LABELS.md` — every label in plain words

### Current code (on `main` after PR #4, D-17-01)
- `src/core.ts`, `src/search.ts`, `src/roles.ts`, `src/session.ts`, `src/wrap.ts`, `src/build.ts`, `src/types.ts`, `src/index.ts` — to evolve
- `packages/mcpack-embeddings/` — the sibling-package pattern for `packages/mcpack-oidc`
- `.github/workflows/ci.yml` (from PR #4) — CI that Phase 17 must keep green

</canonical_refs>

<specifics>
## Specific Ideas

- Phase 17's own test IDs, used in `17-VALIDATION.md` and the plans: **IV** (token verifier), **IM** (token-to-principal mapping), **IE** (identity in both eras), **IH** (handles), **IA** (approver-endpoint identity), **SR** (static resolver), **IG** (ingress edge), **LT** (latency re-measure). ADR test IDs (CT, RR, AP, AV, T-S2) are cited as they are.
- The two-principal test of success criterion 1 should run the same scenario four ways: stdio and HTTP, each with a 2026-07-28 client and a 2025-era client (SDK 2.x client in legacy mode, and SDK 1.x).
- A canary string inside the caller's token should never appear in anything a handler, the wrapped server or the upstream receives (D-17-19).

</specifics>

<deferred>
## Deferred Ideas

- Listing `declare_intent` in `tools/list`, plans, budgets, holds, the approver API listener and the developer approver — Phase 18
- The raw-byte scan rules (duplicate keys, prototype keys, nesting depth) — Phase 18 (R-16)
- `CallerStatusCheck` — Phase 18
- Keyed handle hashes, deployment keys, hash agility, the durable journal — Phase 19
- Watch-only mode and the separate-OS-user startup check — Phase 21
- Several companies in one deployment — v2.x

</deferred>

---

*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Context gathered: 2026-12-05 via PRD express path (CTO A5 brief and the accepted Phase 16 design)*
