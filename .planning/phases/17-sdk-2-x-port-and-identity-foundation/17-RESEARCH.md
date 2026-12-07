# Phase 17: SDK 2.x port and identity foundation - Research

**Researched:** 2026-12-05
**Domain:** MCP SDK 2.x serving (both protocol eras), HTTP and stdio ingress, OAuth/OIDC bearer-token verification, caller identity and role mapping, principal-bound handles
**Confidence:** HIGH for the SDK seams (read from SDK 2.4.0 source and confirmed by runtime probes); MEDIUM-HIGH for the verifier and identity design; MEDIUM for the measurement plans (method is clear, numbers don't exist yet)

**How to read the labels.** Every label is explained in plain words where it is first used in this document's own text; the "Label key" section below lists the ones used most, and `.planning/LABELS.md` lists all of them. The User Constraints block is copied verbatim from `17-CONTEXT.md`, which explains its own labels.

<user_constraints>
## User Constraints (from CONTEXT.md)

### Locked Decisions

#### Starting point and gates
- **D-17-01:** Phase 17 code starts from `main` **after PR #4 (the v1.1.1 patch, branch `fix/v1.1.1-hygiene`) has merged**. That patch rewrites `src/roles.ts`, `src/wrap.ts`, `src/build.ts` and `src/core.ts`, adds CI (`.github/workflows/ci.yml`) and many tests. Phase 17 builds on that code, not on the pre-patch `main`. If PR #4 hasn't merged when execution starts, the executor stops and asks the CTO.
- **D-17-02:** Changing the peer dependency from `@modelcontextprotocol/sdk ^1` to the SDK 2.x packages, and any runtime dependency of the new adapter package, needs **board approval before the change is made** (project rule: no new dependencies without board approval). The plan carries a blocking checkpoint for it, with the exact packages, versions and reasons.
- **D-17-03:** Every existing quality gate stays: `npm run typecheck`, `npm run build`, `npm test`, statement coverage at or above 99%, core with zero runtime dependencies (the SDK as a peer only), no recorded real tokens in tests, no private names in this public repository.

#### Port and tool surface (ADR-002 §1–§2, decision D5 on deployment shape)
- **D-17-04:** **Both protocol eras from day one.** HTTP: `createMcpHandler(factory)` with the default `legacy: 'stateless'`, adapted to `node:http` (the SDK's Node adapter, `toNodeHandler`, as the spike used). stdio: `serveStdio(factory)`, which negotiates per connection. The SDK's sessionful 2025 transport is not used; if a deployment ever turns it on, its session ID is never used for identity or state.
- **D-17-05:** **The engine is built once per process**, at module scope, and the per-request server factory closes over it. No request builds an engine or an index (spike Q3: an engine inside the factory costs about 2.4 s per call or never gets its semantic index).
- **D-17-06:** **Build mode first, then wrap mode** (D5, the deployment-shape decision). Build mode (`createMCPackServer`) uses public SDK interfaces only. Wrap mode (`mcpack(server, config)`) is rebuilt as an in-process proxy: MCPack's server → an SDK client → an in-memory transport → the user's server. No private SDK internals (`_requestHandlers` now lives in an unpublished SDK package). Tools the user registers after wrapping are invisible (fails closed); the docs say so.
- **D-17-07:** **Runtime floor:** `engines.node` becomes `>=22.13.0`; the peer dependency becomes the SDK 2.x packages the code actually imports (to be confirmed by research against SDK 2.4.0, after D-17-02's approval). This is a 2.0.0 breaking change.
- **D-17-08:** **Tool surface in Phase 17:** `tools/list` returns `search_tools` and `call_tool` for every caller. `declare_intent` is **reserved** from Phase 17 on (refused as a `call_tool` inner name, refused in user tool schemas at startup) and is **listed from Phase 18**, when plans exist. The released 2.0.0 lists all three (ADR-002 §1).
- **D-17-09:** **`call_tool` is gated exactly like a direct call** (R-11, "`call_tool` in the standard surface"; threats TM-21 and TM-51). It takes `{name, arguments}` (`CallToolArguments`, ADR-004). The inner call goes through the same path as a direct `tools/call` for `name`: identity, then the role check, then dispatch. An inner name outside the caller's role, an unknown name, or a reserved tool name (`search_tools`, `declare_intent`, `call_tool`) gets `Unknown tool: <name>` with the same text and result shape as a direct call. Malformed `call_tool` arguments (no `name`, `arguments` not an object, extra keys) get one fixed error about `call_tool`'s own shape. A direct `tools/call` of a role-visible tool keeps working through the same path. Until evidence records exist (Phase 19), "the same `denied` evidence" in test CT-1 means the same v1.1 analytics denial event for both paths.

#### Ingress edge (ADR-003 §5a's Phase 17 part)
- **D-17-10:** **MCPack reads the raw bytes on both transports.** HTTP: MCPack's own `node:http` edge reads the body with a byte limit enforced while reading (default 4 MiB, the SDK's own; a `Content-Length` above it gets 413 at once, before any parsing). stdio: MCPack owns the stdin reader (newline-delimited JSON-RPC, a byte limit per message enforced while reading; an oversized message gets one fixed JSON-RPC error with a null ID, the reader skips to the next newline, and the process carries on). The SDK only ever parses bytes MCPack has read. Research settles the hand-off against SDK 2.4.0 (a re-readable body or the SDK's pre-parsed-body input; ADR-003 §5a leaves this to Phase 17). The reader exposes one hook where Phase 18's scan (duplicate keys, prototype keys, nesting depth; R-16) plugs in; Phase 17 doesn't implement the scan rules.
- **D-17-11:** **`Host` and `Origin` are validated on HTTP** in front of the handler (threat TM-09, DNS rebinding; prototype finding P-05), using the SDK's helpers where they exist.

#### Identity (ADR-001 §1, §1a; ADR-004 decisions 1–2; R-8, R-21)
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

#### Approver-identity groundwork for Phase 18
- **D-17-21:** **The identity hook already serves the approver endpoint** (`endpoint: 'approver'`), with that endpoint's own audience. A caller's agent-endpoint token is refused there, an approver-audience token is refused at the agent endpoint, and a token listing both audiences is refused at both (the identity half of ADR-003 test AP-6). Phase 17 does **not** build the approver API listener; tests call the resolver directly.
- **D-17-22:** **Approver principals carry what Phase 18's approver rule compares:** the person key, the canonical tenant, the client ID, the issuer and subject, and the delegation chain with issuer-less hops left issuer-less (D-17-14). Phase 17 also leaves a **reusable test identity kit** for Phase 18: a local test issuer with in-memory keys and a local JWKS, token minting for both audiences, a pairwise-subject issuer, two issuers in different namespaces, and key rotation. No recorded real tokens.

#### Handles and schema delivery (ADR-001 §2–§3; R-1)
- **D-17-23:** **Principal-bound handles** (R-1, "no state keyed by transport session"). Phase 17 introduces the handle module and the session handle `ses_`: at least 128 bits from a cryptographically secure generator, checked against the caller's principal (`budgetKey`) on every use; another principal's handle gets exactly the same answer as an unknown one. Session handles live in memory with a sliding TTL (default 2 h); losing one only means schemas are sent again. Phase 18 reuses the module for `pln_` and `hold_` handles. (Stored as an opaque ID that is useless without the principal; keyed hashes at rest arrive with the deployment keys in Phase 19.)
- **D-17-24:** **Schema elision is opt-in** (ADR-001 §3). By default `search_tools` returns full schemas and keeps no per-caller state. With a session handle, `{loaded: true}` applies to that handle only, and a schema counts as delivered only when `search_tools` returned it; a direct call no longer marks it loaded (fixes `build.ts:179`). On stdio an implicit single session may stay, because each copy has one client.
- **D-17-25:** **`search_tools` detail levels:** names only; names and descriptions; full schemas; plus an explicit way to fetch a full schema again. Arguments are strictly validated (unknown keys refused, limit bounded), fixing prototype finding P-12's `search_tools` part.

#### Roles (ADR-004 decision 13; R-36)
- **D-17-26:** **The v2 role format separates inheritance from tools:** a role has `inherits` (role names) and `tools` (tool names or `*`). Names are looked up as own properties in null-prototype maps. **Startup refuses:** a name used both as a role and a tool; any `Object.prototype` member name as a role, tool or parent; an unknown parent; an inheritance cycle; and, in enforce mode, an empty role set without an explicit `allowAll: true`. Tests RR-1 to RR-4. If v1.1.1 (D-17-01) already ships part of this for v1, Phase 17 reuses it and adds the v2 format.
- **D-17-27:** **`RoleMapping` replaces v1's single static `defaultRole` for verified callers.** The default implementation is configured, not coded: rules on issuer, tenant, subject, scopes and allowlisted claims give a role name. A principal no rule places gets **no tools** (default deny). The static principal names its role in its configuration.

#### Measurement (ADR-002 §3, QA finding F-7)
- **D-17-28:** **Re-measure the non-durable path on protocol 2026-07-28** through `createMcpHandler`'s per-request factory, with the Phase 16 benchmark's workload W1 (a gated `tools/call` to a no-op tool, 161-byte arguments), closed loop at 1, 8, 32 and 128 concurrent calls, 5 interleaved repetitions, against bare SDK 2.x. Include ES256 token verification. Pass line (ADR-002 line 1): at most 1 ms added p99 at 1 concurrent call and 2 ms at 32. The script lives under `test/harness/`, writes no absolute paths, and records the protocol era of every run. The CI check is Phase 18's.

#### Real-client follow-ups
- **D-17-29:** **FU-01, Claude Desktop over HTTP,** runs as the board decided: a short-lived public deployment in the board's Railway project, with the static principal, torn down afterwards, using the **Phase 16 spike test server** (the client test scenario written for decision D4, the SDK-target decision, needs holds, which Phase 18 builds) and `spike/clients/BOARD-RUNBOOK.md`. It is a board-operated checkpoint; the results go into this phase folder.
- **D-17-30:** **FU-02, OAuth renewal on real clients,** runs against **Phase 17's own HTTP endpoint** with the OIDC adapter and a local test authorization server (the spike's `src/local-as.ts` is the reference): after the access token expires, the client gets a new one without a second sign-in and the next call succeeds (`16-THRESHOLDS.md` §2.4). Board-operated on the board's machine (Claude Code opens a browser), and on Claude Desktop through the same public deployment if FU-01's is up.
- **D-17-31:** **FU-03 (MRTR on real clients) and FU-04 (a Cursor `call_tool` chat over stdio) are optional.** They run with the Phase 16 harness if board time allows; otherwise the phase summary records an explicit waiver with its reason.
- **D-17-32:** **FU-05, the default tool surface.** Phase 17 measures the token cost of also listing each caller's role-visible tools next to `call_tool`, against the `call_tool`-only surface, on the 50-tool corpus and the 28-tool Stripe corpus, and writes a recommendation. The choice is a CTO checkpoint. Until it is made, the surface is `call_tool`-only. If listing is adopted, it is an opt-in setting that never replaces `call_tool` and varies the list only by authorization, never by connection (SEP-2567).
- **D-17-33:** **FU-18 and FU-19 are regression tests** in the identity-mapping and verifier suites (D-17-14, D-17-13).

### Claude's Discretion
- Module layout for the new code (for example `src/identity/`, `src/transport/`, `src/handles.ts`), as long as the engine stays transport-agnostic and `core.ts`, `search.ts`, `roles.ts` and `analytics-store.ts` are evolved, not rewritten (decision D3, "evolve this repo").
- Exact configuration key names and the shape of the identity configuration object, consistent with ADR-004's types.
- How the wrap proxy shares the build-mode request path.
- The plan split and wave order, provided build mode precedes wrap mode, identity types precede their users, and the board checkpoint (D-17-02) precedes any `package.json` dependency change.
- Test file organisation and the test identity kit's layout.

### Deferred Ideas (OUT OF SCOPE)
- Listing `declare_intent` in `tools/list`, plans, budgets, holds, the approver API listener and the developer approver — Phase 18
- The raw-byte scan rules (duplicate keys, prototype keys, nesting depth) — Phase 18 (R-16)
- `CallerStatusCheck` — Phase 18
- Keyed handle hashes, deployment keys, hash agility, the durable journal — Phase 19
- Watch-only mode and the separate-OS-user check — Phase 21
- Several companies in one deployment — v2.x
</user_constraints>

<phase_requirements>
## Phase Requirements

| ID | Description (plain words) | Research support |
|----|---------------------------|------------------|
| REQ-v2-sdk2-both-eras | A server built with MCPack 2.0 runs on SDK 2.x and serves 2026-07-28 clients and 2025-era (`initialize`-handshake) clients, over stdio and Streamable HTTP, including `server/discover` | Q1, Q2: `createMcpHandler` + `toNodeHandler` and `serveStdio({transport})` verified for a pinned 2026-07-28 SDK 2.x client, a legacy SDK 2.x client and an SDK 1.27.1 client (probes exp1, exp2, exp4); `server/discover` is installed by the SDK on modern instances |
| REQ-v2-engine-once | Engine and index built once per process, outside the per-request factory | Pattern 1; spike q03 evidence; test IE-5 |
| REQ-v2-build-mode-first | Build mode ported first, public SDK interfaces only | Q4: low-level `Server` + `setRequestHandler('tools/list' / 'tools/call')`; plan order |
| REQ-v2-wrap-as-proxy | Wrap mode rebuilt as an in-process proxy with no private SDK internals; late tools invisible, documented | Q3: probe exp3 shows the inner client CAN call late tools, so the gate must check its startup snapshot |
| REQ-v2-runtime-floor | Node 22.13+; peer dependency on SDK 2.x packages actually imported (board approval) | Q1 package table; Standard Stack; Environment Availability |
| REQ-v2-ingress-edge | MCPack reads raw bytes on both transports, byte limits, Host/Origin, SDK only gets bytes MCPack read | Q2: `parsedBody` seam (SDK reads 0 body bytes, verified); stdio custom `Transport`; SDK's own stdio transport closes on oversize (so MCPack must own it) |
| REQ-v2-schema-delivery | `{loaded: true}` elision opt-in, behind a principal-bound session handle; delivered only when `search_tools` returned it | Pattern 6 (handle store); D-17-24; tests IH-2..IH-6 |
| REQ-v2-search-detail-levels | `search_tools` detail levels and explicit re-fetch | Pattern 7 (argument shape); tests IH-7, IH-8 |
| REQ-v2-v1-compat | v1.1 behavioural tests pass with only import and SDK-shape changes and documented v2 changes | Pitfall 1 (inventory of v1.1.1 tests that break and why); test IE-10 |
| REQ-v2-identity-hook | One identity hook at the transport boundary for agent and approver endpoints; 401 with `WWW-Authenticate` naming resource metadata | Q1 (`verifyBearerToken`, `bearerAuthChallengeResponse`); MCP spec requires RFC 9728 metadata, so the edge must also serve it |
| REQ-v2-static-resolver | Static resolver for stdio and tests; refuses HTTP (always, in Phase 17's enforce-only build) and the approver endpoint | D-17-18/20 analysis; tests SR-1..SR-6 |
| REQ-v2-oidc-adapter | Sibling adapter verifying JWTs against JWKS with the listed rules; core gains no runtime dependency | Q5 (zero-dependency is realistic; Node checks verified by probe), Q6 (discovery) |
| REQ-v2-tenant-namespaces | Per-issuer tenant namespace; canonical tenant; empty/missing tenant claim refused | Pattern 5; tests IM-6 |
| REQ-v2-role-mapping | Configured `RoleMapping` replaces `defaultRole`; unplaced principal gets no tools | Pattern 5; tests IM-9 |
| REQ-v2-no-token-passthrough | Caller's token never reaches handlers, the wrapped server or upstream | Probe exp1/exp4 (token redacted and `Authorization` stripped before the SDK), exp3 (wrapped server sees no auth); canary test IE-8 |
| REQ-v2-approver-identity-groundwork | Identity hook serves the approver endpoint with its own audience; approver principals carry person key, tenant, delegation | Pattern 5 (`authenticate(endpoint, header)`); tests IA-1..IA-6 |
| REQ-v2-latency-remeasure | Re-measure the non-durable path on 2026-07-28 through the per-request handler | Q8: in-process client with a custom `fetch` reaches `createMcpHandler` on 2026-07-28 (verified, `getNegotiatedProtocolVersion()` = `2026-07-28`); tests LT-1..LT-3 |
| R-1 | No state keyed by transport session: per-caller state uses server-minted handles bound to the principal | Pattern 6; probes show `ctx.sessionId` is null in every era (also spike q01) |
| R-8 | What a principal carries (issuer, subject, client, tenant, delegation, budget key, person key) | Pattern 5; tests IM-1..IM-8 |
| R-11 | `call_tool` runs through the same path as a direct call, same role check, same `Unknown tool` denial, reserved names refused | Pattern 3; tests CT-1..CT-4 |
| R-21 | Identity only from a verified token (HTTP, every request) or the static principal (stdio), never from `initialize`, `clientInfo` or a session ID | Edge design (Pattern 2); tests IE-2, IE-3 |
| R-36 | Role resolution: inheritance separate from tools, own-property lookups, startup refusals | "What v1.1.1 already ships" table; tests RR-1..RR-4 |
| FU-01 | Claude Desktop over HTTP through a short-lived public deployment (board-run, spike server) | Board checkpoint; Open Question 5 |
| FU-02 | OAuth renewal on real clients against Phase 17's own endpoint | Q7 (local AS as a separate local server; it must emit the person claim); board checkpoint |
| FU-03 | MRTR holds on real clients (optional) | Board checkpoint or recorded waiver |
| FU-04 | A `call_tool` chat over stdio on Cursor (optional) | Board checkpoint or recorded waiver |
| FU-05 | Decide the default tool surface by token cost | Q9 measurement plan; CTO checkpoint |
| FU-18 | Prototype finding P-18 regressions: deep `act` chain truncated, non-string `sub` coerced, empty/missing tenants colliding | Tests IM-2, IM-3, IM-6 |
| FU-19 | Prototype finding P-19 regressions: JWKS refetch storm, string `nbf` skipped, non-URL `aud` raw `TypeError` | Tests IV-8, IV-9, IV-10 |
</phase_requirements>

## Label key

| Label | Plain meaning |
|---|---|
| D-17-nn | Phase 17's locked planning decisions (above) |
| D4, D5, D6, D8 | Board product decisions: D4 the SDK/protocol target; D5 build mode first and wrap as a proxy; D6 MCPack verifies callers and never issues identity; D8 where state lives |
| R-n | A security requirement from the threat model (`16-THREAT-MODEL.md` §3), e.g. R-1 "no state keyed by transport session" |
| TM-nn | A threat in the threat model (§2), e.g. TM-02 token passthrough, TM-05 JWKS refetch storm, TM-09 DNS rebinding |
| RT-nn | A design gap the red teams found, e.g. RT-03 pairwise `sub` breaks "same person", RT-19 multi-audience tokens, RT-24 tenant labels colliding across identity providers |
| P-nn | A red-team finding that affected only the throwaway prototype, e.g. P-18 identity-mapping defects, P-19 verifier defects |
| F-7 | QA finding: the Phase 16 benchmark silently ran on the 2025-era path, not 2026-07-28 |
| FU-nn | A Phase 17 follow-up (`REQUIREMENTS.md` §3) |
| CT, RR, AP, AV, T-S2 | Test IDs from the ADRs: `call_tool` tests, role-resolution tests, approver tests, input-robustness tests, the delegation-depth size test |
| IV, IM, IE, IH, IA, SR, IG, LT | Phase 17's own test IDs: verifier, mapping, both eras, handles, approver identity, static resolver, ingress, latency |
| q01, q02, q03, q06 | Phase 16 spike scripts (`spike/q0N-*.ts`) |
| exp1–exp5 | Runtime probes run for this research in the session scratchpad against the spike's installed SDK 2.4.0 (read-only); described where cited |

## Project Constraints (from CLAUDE.md and PLAYBOOK.md)

- **Language and modules:** TypeScript strict, `verbatimModuleSyntax`, `module`/`moduleResolution` `NodeNext`, target ES2022, ESM only. Relative imports carry `.js`; type-only imports use `import type`. No separate lint step.
- **Package manager:** npm with `package-lock.json` committed (bun exists locally, but the project ships via npm).
- **Quality gates after every change:** `npm run typecheck`, `npm run build`, `npm test`; `npm run test:coverage` when touching search/index/roles/session/core/wrap/build; statement coverage never below 99%.
- **Security gates:** no secrets committed; no new peer or runtime dependency without board approval; never leak restricted tools' existence through error messages (opaque `Unknown tool: <name>`).
- **Public API:** any change to `src/index.ts` exports or public types in `src/types.ts` is a breaking-change review point.
- **Patterns to keep:** two modes, one engine; deliberately opaque denial; config snapshot at setup (external mutation after setup has no effect); handlers always receive a context; empty tools array throws.
- **Git:** feature branch from `main`, one commit per logical change, `type(scope): description` (scope `(17-NN)` for plans), draft PRs, board approval to merge, never force-push shared branches.
- **Environment variables:** none required by the library; do not add env vars without documenting them and board approval.
- **Development protocol:** read target files completely, find all callers in `src/` and `test/`, check `.planning/` for prior decisions; rollback protocol is stash, verify clean, report, don't retry the same approach.
- **Public repository:** name no private product, partner or client anywhere; the CTO runs the private-content check before any push.

## Summary

SDK 2.4.0 gives MCPack every seam this phase needs through public exports, and the two open hand-off questions are now settled with runtime evidence. **HTTP:** MCPack's own `node:http` edge reads the body (with the byte limit enforced while reading), parses it, and passes the parsed value as `parsedBody` to `toNodeHandler(handler)(edgeRequest, res, parsedBody)`; `createMcpHandler` then never reads the request body on either era. A probe that handed the SDK a body stream which throws if read recorded zero reads across a pinned 2026-07-28 SDK 2.x client, a legacy SDK 2.x client and an SDK 1.27.1 client, while a control without `parsedBody` read the body four times [VERIFIED: probes exp1, exp1c, exp1d, exp4]. **stdio:** `serveStdio(factory, { transport })` accepts any object implementing the SDK `Transport` interface, so MCPack supplies its own stdin reader; the SDK's own `StdioServerTransport` emits an error and **closes the connection** when a message passes its 10 MB buffer, which is exactly the AV-4 failure, so owning the reader is required, not optional [VERIFIED: SDK source `server/dist/stdio.mjs` lines 46–54, `src-DdvbAHrR.mjs` ReadBuffer; probe exp2].

Identity reaches the SDK only as pass-through `authInfo`; the factory (`ctx.authInfo`) and handlers (`ctx.http.authInfo`) receive the same object in both eras. MCPack should verify and map at the edge, then hand the SDK a **token-free** `AuthInfo` (`token` replaced by a fixed marker, `extra['mcpack/principal']` holding the frozen `Principal`) and a request whose `Authorization` header has been removed, so nothing past the edge ever holds the raw token [VERIFIED: probes exp1, exp4]. Wrap mode works as an in-process proxy over `InMemoryTransport` and an SDK `Client`, and the wrapped server sees no `authInfo`, no HTTP request and no `_meta` [VERIFIED: probe exp3]; but a tool registered after wrapping **is** listed and callable through the inner client, so "late tools are invisible" holds only if the gate checks its own startup snapshot before forwarding [VERIFIED: probe exp3].

A zero-dependency OIDC/JWKS verifier on `node:crypto` and `fetch` is realistic (the spike's core is about 50 lines) and safe if it closes the gaps Node leaves open: Node's base64url decoder silently drops invalid characters, and an EC key of the wrong curve verifies a "sha256" signature, so the verifier must check segment characters, curve and signature length per algorithm [VERIFIED: Node 22.23.3 probe]. `jose` would not remove the custom work: its audience check accepts a token if **any** audience matches, so RT-19's exactly-one-audience rule is MCPack code either way [CITED: github.com/panva/jose `src/lib/jwt_claims_set.ts`].

**Primary recommendation:** Build a single transport-agnostic "gate" (engine + identity + roles + handles + `call_tool`) behind two thin backends (build-mode dispatch map, wrap-mode inner client) and two MCPack-owned edges (HTTP via `parsedBody` into `toNodeHandler`, stdio via a custom `Transport` into `serveStdio`); keep the OIDC verifier dependency-free per D-17-13; and put the D-17-02 board checkpoint first, naming `@modelcontextprotocol/server ^2.4.0`, `@modelcontextprotocol/node ^2.1.2` (note: its own version line) and `@modelcontextprotocol/client ^2.4.0`.

## Architectural Responsibility Map

MCPack is a library, so the "tiers" here are layers inside the host process.

| Capability | Primary tier | Secondary tier | Rationale |
|---|---|---|---|
| Raw byte reading, byte limits, `Host`/`Origin`, method/path, scan hook | Ingress edge (MCPack `src/transport/`) | — | ADR-003 §5a: the SDK must only parse bytes MCPack read; ADR-003 §1 stage 1 |
| Bearer token verification (signature, `iss`, `exp`/`nbf`, one audience, JWKS) | Adapter package `@llvs/mcpack-oidc` | Edge (calls `verifyBearerToken` with the endpoint's `expectedResource`) | D-17-13; D6 (verify, never issue) |
| `VerifiedToken` → `Principal`, tenant, person key, delegation | Core identity (`src/identity/`) | — | D-17-14/15/16; ADR-004 decision 1 |
| Static principal for stdio and tests | Core identity | — | D-17-18 |
| Principal → role | Core identity (`RoleMapping`) | Roles module (role exists) | D-17-27 |
| Era negotiation, JSON-RPC framing, `server/discover`, per-request instances | SDK 2.x (`createMcpHandler`, `serveStdio`) | — | D-17-04; MCPack must not reimplement |
| Role check, `call_tool`, opaque denial, dispatch | Gate (`src/gate.ts`), using `roles.ts` | Backend (build dispatch / wrap client) | R-11; "two modes, one engine" |
| Search, ranking, detail levels, elision | Engine (`core.ts`, `search.ts`) | Handle store | D-17-24/25; engine stays transport-agnostic |
| Principal-bound handles (`ses_` now; `pln_`/`hold_` in Phase 18) | Handle module (`src/handles.ts`) | — | R-1; D-17-23 |
| Calling the user's tools | Build backend (handler map) / Wrap backend (SDK `Client` over `InMemoryTransport`) | — | D-17-06 |
| OAuth Protected Resource Metadata document | Ingress edge | — | MCP 2026-07-28 authorization: servers MUST implement RFC 9728 |

## Answers to the planning questions

Each answer says where the evidence comes from and how confident it is. SDK paths are under `…/spike/node_modules/@modelcontextprotocol/` in the board worktree (read only).

### Q1. SDK 2.4.0 entry points, signatures and packages

| Need | Export (package) | Signature / behaviour | Evidence |
|---|---|---|---|
| HTTP serving | `createMcpHandler` (`@modelcontextprotocol/server`) | `createMcpHandler(factory: McpServerFactory, options?: { legacy?: 'stateless' \| 'reject'; onerror?; responseMode?: 'auto'\|'sse'\|'json'; bus?; maxSubscriptions?; keepAliveMs?; maxRequestBodySize? /* default 4194304 */ }): McpHttpHandler` → `{ fetch(request, options?: { authInfo?: AuthInfo; parsedBody?: unknown }), close(), notify, bus }`. Default `legacy` is `'stateless'`. "The entry is deliberately validation-free" (no Host/Origin) and "performs no token verification" | `server/dist/createMcpHandler-DzlXH0KL.d.mts` L216–L493 [VERIFIED] |
| Factory | `McpServerFactory`, `McpRequestContext` | `(ctx: { era: 'legacy' \| 'modern'; authInfo?: AuthInfo; requestInfo?: Request }) => McpServer \| Server \| Promise<…>`; called once per HTTP request, and by `serveStdio` once per connection plus once for a `server/discover` probe that may be discarded | same file L230–L263 [VERIFIED] |
| Node adapter | `toNodeHandler` (`@modelcontextprotocol/node`) | `toNodeHandler(handler: { fetch(request, options?) }, opts?: { onerror?; maxRequestBodySize? }) → (req: NodeIncomingMessageLike, res, parsedBody?) => Promise<void>`. Forwards `req.auth` as `authInfo`; with `parsedBody`, nothing is read from `req` | `node/dist/index.d.mts` L197–L287, `node/dist/index.mjs` L294–L415 [VERIFIED] |
| stdio | `serveStdio` (`@modelcontextprotocol/server/stdio`) | `serveStdio(factory, options?: { legacy?: 'serve' \| 'reject'; transport?: Transport; onerror?; maxSubscriptions? }): { close(): Promise<void> }` | `server/dist/stdio.d.mts` L7–L66 [VERIFIED] |
| Token verification | `verifyBearerToken` (server) | `verifyBearerToken(authorizationHeader, { verifier, expectedResource?: URL, resourceMetadataUrl?, requiredScopes? }): Promise<AuthInfo>`; compares `authInfo.resource` with `expectedResource` as strings ignoring a fragment and one trailing slash; refuses missing `expiresAt` and `expiresAt < now` (no skew); throws `OAuthError` | `server/dist/mcp-oHn3ureC.mjs` L342–L359 [VERIFIED] |
| Fetch-shaped gate | `requireBearerAuth` (server) | `requireBearerAuth(options) → (request: Request) => Promise<AuthInfo \| Response>` (takes only the first comma-separated `Authorization` value) | same file L414–L431 [VERIFIED] |
| 401/403 answer | `bearerAuthChallengeResponse` (server) | `bearerAuthChallengeResponse(error, { requiredScopes?, resourceMetadataUrl? }): Response`; `OAuthError(InvalidToken)` → 401 with `WWW-Authenticate: Bearer error="invalid_token", error_description="<error.message>", resource_metadata="…"`; **a non-`OAuthError` → 500** (uses `instanceof`) | same file L370–L395 [VERIFIED] |
| Verifier shape | `OAuthTokenVerifier` (type) | `{ verifyAccessToken(token: string): Promise<AuthInfo> }` | `server/dist/index.d.mts` L63–L78 [VERIFIED] |
| AuthInfo | `AuthInfo` (type) | `{ token: string; clientId: string; scopes: string[]; expiresAt?: number; resource?: URL; resourceMetadataUrl?: string; extra?: Record<string, unknown> }` — ADR-004's `VerifiedToken` is the readonly mirror; `AuthInfo` is assignable to it | `server/dist/mcp-BCJHyo7l.d.mts` L774–L814 [VERIFIED] |
| How auth reaches code | — | HTTP modern: `factory({ era:'modern', authInfo, requestInfo })` and `PerRequestHTTPServerTransport.handleMessage(msg, { request, authInfo })` → handler `ctx.http.authInfo`, `ctx.http.req` (the original `Request`, **including `Authorization`**). Legacy: `factory({ era:'legacy', authInfo, requestInfo })` and `transport.handleRequest(request, { authInfo, parsedBody })`. Same object reaches factory and handler (probe: `sameObject: true`). stdio never sets `authInfo` | `server/dist/index.mjs` L852–L1287; types L2111–L2265 [VERIFIED; probe exp1] |
| `server/discover` | (automatic) | The HTTP entry calls the package-internal `installModernOnlyHandlers` on modern instances; `serveStdio` handles the probe. "Hand-constructed instances are unaffected … keep answering -32601" — this is why the Phase 16 bench over `InMemoryTransport` fell back to 2025 (F-7) | `server/dist/mcp-oHn3ureC.mjs` `installModernOnlyHandlers` [VERIFIED] |
| Host/Origin (web) | `validateHostHeader`, `validateOriginHeader`, `hostHeaderValidationResponse`, `originValidationResponse`, `localhostAllowedHostnames`, `localhostAllowedOrigins` (server) | Host: port-agnostic allowlist, missing Host fails. Origin: **missing/empty passes** (non-browser clients), `null` and unparseable fail, `<scheme>://*` entries for extension schemes. The `…Response` helpers answer 403 with a JSON-RPC error that **echoes the header value** in `message` | `server/dist/index.mjs` L1306–L1460 [VERIFIED] |
| Host/Origin (Node) | `hostHeaderValidation`, `localhostHostValidation`, `originValidation`, `localhostOriginValidation` (node) | `(allowed) → (req, res) => boolean`, writes the 403 itself | `node/dist/index.d.mts` L4–L60 [VERIFIED] |
| Other helpers used | `getOAuthProtectedResourceMetadataUrl`, `InMemoryTransport`, `OAuthError`, `OAuthErrorCode`, `parseJSONRPCMessage`, `serializeMessage`, `DEFAULT_MAX_REQUEST_BODY_SIZE`, `Server`; types `Tool`, `CallToolResult`, `ServerContext`, `Transport`, `JSONRPCMessage` (server); `Client`, `StreamableHTTPClientTransport` (client) | — | `server/dist/index.d.mts` L810 export list [VERIFIED] |

**Packages Phase 17 imports, for the D-17-02 checkpoint** [VERIFIED: `npm view` on 2026-12-05 and installed `package.json` files]:

| Package | Range to request | Why MCPack imports it | `engines.node` | Its own runtime deps (installed by the user, not by MCPack) |
|---|---|---|---|---|
| `@modelcontextprotocol/server` | `^2.4.0` (required peer) | `Server`, `createMcpHandler`, `serveStdio` (`/stdio` subpath), `verifyBearerToken`, `bearerAuthChallengeResponse`, Host/Origin validators, `InMemoryTransport`, `OAuthError`, types | `>=20` | `zod ^4.2.0`, `@modelcontextprotocol/core 2.4.0` |
| `@modelcontextprotocol/node` | `^2.1.2` (peer; **its own version line**, latest is 2.1.2, released with server 2.4.0 on 2026-10-23) | `toNodeHandler` (D-17-04) | `>=20` | `hono ^4.11.4`, `@hono/node-server ^1.19.9 \|\| ^2.1.3` (loaded at module import, `node/dist/index.mjs` L2) |
| `@modelcontextprotocol/client` | `^2.4.0` (peer, wrap mode only) | `Client` for the in-process proxy (D-17-06) | `>=20` | `jose`, `cross-spawn`, `eventsource`, `eventsource-parser`, `pkce-challenge`, `zod`, `core` |
| `@modelcontextprotocol/core` | not a peer | `server` re-exports every type MCPack needs | `>=20` | `zod` |

Recommendation for the checkpoint: make `server` a required peer, and `node` and `client` **optional peers** (`peerDependenciesMeta.optional`) loaded with a dynamic `import()` only when HTTP serving or wrap mode is used, with a clear error naming the missing package. A stdio build-mode user then installs only `server`. Floors stay at the tested 2.4.0 / 2.1.2; earlier 2.x versions were never exercised. Dev dependencies: the same three packages plus the existing `@modelcontextprotocol/sdk ^1.27.1`, which stays as the SDK 1.x client for 2025-era tests (registry latest 1.32.2). The adapter package peer-depends on `@modelcontextprotocol/server ^2.4.0` and has no runtime dependency. **Confidence: HIGH** (signatures from `.d.mts` and implementation, typechecked with TypeScript 5.8.3 under the repo's tsconfig settings in the scratchpad).

### Q2. The ingress hand-off (D-17-10)

**HTTP — use the SDK's pre-parsed-body input.** MCPack's `node:http` handler:
1. validates `Host` and `Origin` with `validateHostHeader` / `validateOriginHeader` and answers its own fixed 403 (don't use the `…Response` helpers, which reflect the header value);
2. answers non-`POST` with 405 (`Allow: POST`; the 2026-07-28 spec says GET/DELETE get 405, and the SDK's stateless legacy leg does the same), unknown paths with 404, and serves the RFC 9728 metadata document on `GET`;
3. refuses `Content-Length > limit` with 413 at once, otherwise reads the stream counting bytes and stops at the limit with 413 + `Connection: close` + `req.destroy()`;
4. passes the raw bytes to the scan hook (no-op in Phase 17), then `JSON.parse`s them (fixed 400 `-32700` on failure);
5. verifies the bearer token and resolves the principal (401 challenge on failure);
6. calls `toNodeHandler(handler)(edgeRequest, res, parsed)` where `edgeRequest` is a duck-typed `NodeIncomingMessageLike`: `{ method: 'POST', url, headers: <copy without authorization>, auth: <token-free AuthInfo>, [Symbol.asyncIterator]: <throws> }`.

Why this is sound: with `parsedBody` set, `toWebRequest` never iterates the request (it serialises `parsedBody` into the `Request` body), `classifyEntryRequest` uses `parsedBody` instead of `readRequestBody`, and the stateless legacy leg's `handlePostRequest` uses `options.parsedBody` instead of reading [VERIFIED: `node/dist/index.mjs` L383–L414; `server/dist/index.mjs` L953–L993, L502–L514, L1238–L1272]. Probe exp4 ran this exact edge over loopback HTTP with a request stream that throws if iterated: SDK 2.x modern, SDK 2.x legacy and SDK 1.27.1 clients all succeeded; handlers saw `authorization: null` in `ctx.http.req`; 413 was returned for both a `Content-Length` body and a chunked body; 403 for a foreign `Origin`; 405 for GET [VERIFIED: probe exp4]. The re-readable-body alternative is worse: the SDK would then `JSON.parse` the bytes itself, which is exactly what ADR-003 §5a wants to avoid.

Important detail: if MCPack ever passes `parsedBody: undefined` for a POST, the SDK falls back to reading and parsing the body itself (`classifyEntryRequest`). The edge must therefore never forward a POST without a parsed body, and must refuse empty bodies itself.

**stdio — MCPack provides its own `Transport` to `serveStdio`.** `serveStdio` takes `options.transport` and "owns the transport: it starts it, receives every inbound message, and closes it" [VERIFIED: `stdio.d.mts` L20–L27]. MCPack's `MCPackStdioTransport(stdin, stdout, { maxMessageBytes, scanHook })` implements `start/send/close/onmessage/onclose/onerror`, splits on `0x0A` at the `Buffer` level (so multi-byte characters split across chunks are safe), enforces the per-message limit while accumulating, writes one fixed JSON-RPC error with `id: null` for an oversized message and discards until the next newline, then calls `parseJSONRPCMessage(JSON.parse(line))` and `onmessage(message)`. The SDK never touches stdin. Probe exp2 drove `serveStdio` with such a transport over `PassThrough` streams: pinned 2026-07-28, `auto` and legacy SDK 2.x clients and an SDK 1.27.1 client all completed `tools/call`, and an oversized first line got the fixed error while the connection carried on [VERIFIED: probe exp2]. The SDK's own `StdioServerTransport` must not be used: on overflow its `ReadBuffer` throws and the transport closes, and it silently skips unparseable lines without an answer [VERIFIED: `stdio.mjs` L46–L54, `src-DdvbAHrR.mjs` ReadBuffer].

**The scan hook:** one function type both edges call with the raw message bytes before parsing, e.g. `type IngressScan = (raw: Uint8Array, transport: 'http' | 'stdio') => { ok: true } | { ok: false }`; on `ok: false` the edge answers the fixed `-32600` error. Phase 17 ships a no-op default and a test that a supplied hook sees every message's bytes on both transports (IG-8). **Confidence: HIGH.**

### Q3. Wrap mode as an in-process proxy (D-17-06)

Public-API recipe [VERIFIED: spike q06; probe exp3]:
1. `const [toUser, toGate] = InMemoryTransport.createLinkedPair(); await userServer.connect(toUser);`
2. `const inner = new Client({ name: 'mcpack-wrap', version }); await inner.connect(toGate);` — default (legacy) negotiation is fine in-process.
3. Read the user's tools page by page with `inner.listTools({ cursor })` and keep v1.1.1's `MAX_TOOL_LIST_PAGES` and repeated-cursor checks. Prefer the per-page form: called without a cursor, `listTools()` aggregates (capped at 64 pages by default) and writes the client's response cache, which then drives output-schema validation inside `callTool` [CITED: `client/dist/client-BTIWJvaF.d.mts` L1084–L1110].
4. Freeze the list as the **snapshot**; build the engine and role snapshot from it once.
5. The gate's backend forwards an allowed call as `inner.callTool({ name, arguments: structuredClone(args) })` and returns the result unchanged (`isError`, `structuredContent` included).

What happens with tools registered later: the user's `McpServer` sends `notifications/tools/list_changed`, and the inner client **can** list and call the new tool (probe: `lateCallableThroughInnerClient: "late ran"`). The v1.1 role check alone would forward it whenever the caller's role is `*`. The gate must therefore refuse any name not in the startup snapshot with the same `Unknown tool: <name>` (and ignore `list_changed`); that is what makes D-17-6's "fails closed" true. Test IE-7 covers it with a `*` role.

Keeping the token out (D-17-19): the inner `Client` sends no `authInfo` (`InMemoryTransport.send(message, { authInfo })` is only populated by a caller that passes it), and the user's handler saw `ctx.http` undefined and no `_meta` [VERIFIED: probe exp3: `userSawAuthInfo: null`, `userSawReq: null`, `userMeta: null`]. MCPack must never pass `_meta` from the outer request into `inner.callTool`.

Other behaviours the plan and docs must state:
- `InMemoryTransport` is documented by the SDK as "Intended for testing and development. For production in-process connections, use `StreamableHTTPClientTransport` against a local server URL" [CITED: `mcp-BCJHyo7l.d.mts` `InMemoryTransport` doc]. It works (and ADR-002 accepted it), but the board should know the SDK's wording. It delivers messages by reference; pass a `structuredClone` of the arguments (the probe's `McpServer` copied them, but a low-level `Server` may not).
- Server-to-client requests from the wrapped server (elicitation, sampling, roots) and its progress/log notifications are not forwarded to the outer client in Phase 17; document it.
- The user's server is connected to MCPack's in-memory transport, so the user no longer connects it to stdio or HTTP; `mcpack()` must return the serving functions (Q4). Wrapping an SDK 1.x server is unsupported (v1.1.x serves those users, ADR-002 §1).
**Confidence: HIGH** for the mechanics; MEDIUM for client output-validation details with low-level `Server` backends (covered by a test).

### Q4. Build mode on SDK 2.x

Mapping of v1.1.1's `createMCPackServer` (`src/build.ts` on `origin/fix/v1.1.1-hygiene`):

| v1.1.1 step | SDK 2.x form |
|---|---|
| validate config, snapshot roles, build dispatch map, strip handlers, build engine | unchanged, at module scope inside `createMCPackServer` (D-17-05) |
| `new Server(...)` once; `server.setRequestHandler(ListToolsRequestSchema, …)`, `(CallToolRequestSchema, …)` | per request inside the factory: `new Server({ name, version }, { capabilities: { tools: {} } })`, `s.setRequestHandler('tools/list', …)`, `s.setRequestHandler('tools/call', (req, ctx) => …)` (method strings, not schemas) [VERIFIED: `mcp-BCJHyo7l.d.mts` L2540; typecheck probe] |
| `extra.sessionId` | gone (null in every era); principal from `ctx.authInfo.extra['mcpack/principal']` (HTTP) or the per-connection static principal (stdio) |
| return `{ server, handle }`; user calls `server.connect(transport)` | return `{ handle, serveStdio(opts?), createHttpListener(opts) }` — there is no single server instance any more |

`Server` is still marked `@deprecated` ("Only use `Server` for advanced use cases") but is the right choice: `McpServer` dispatches only registered tools and answers unknown names with its own error text, which breaks the opaque `Unknown tool` contract and `call_tool` parity [VERIFIED: `mcp-BCJHyo7l.d.mts` L2935–L2941].

Minimal public-API changes (all breaking, all for the migration guide; a PLAYBOOK review point):
- `MCPackServer` loses `server`; gains `serveStdio()` and `createHttpListener()`. `mcpack()` returns the same shape (wrap and build share one serving surface).
- `MCPackHandlerContext` becomes `{ toolName: string; principal: Principal; role: string | undefined; signal: AbortSignal }`. Drop `sessionId`: a transport session no longer exists, and offering one invites handlers to key state on it, which R-1 forbids. Never include the token (D-17-19). ADR-004 leaves the full build-mode context to Phase 18 (`idempotencyKey`, `executionId`, `attempt`), so Phase 17 adds only `principal` and `signal`.
- Config gains `identity`, `roleMapping`, `allowAll`, `mode`, `http`, `stdio`, `search`; `defaultRole` stays only as shorthand for the static principal's role on stdio when no explicit identity config is given (refused together with one), so v1.1 stdio tests keep working.
- `SearchToolResponse.session_id` is replaced by an optional `session_handle` (only when elision is in use).
- Exports gain `Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `DelegationHop`, `CallToolArguments`, `GateMode` (D-17-12).
**Confidence: HIGH** for the SDK mapping; the API shape is a recommendation (discretion).

### Q5. JWKS verification with only `node:crypto` and `fetch`

It is realistic and, with the checks below, safe. Recommendation: **build it dependency-free, as D-17-13 already decides**, and mention `jose` at the D-17-02 checkpoint only as a fallback. Reasons:
1. The surface is small and fully specified: JWS compact serialization, asymmetric algorithms from an allowlist, a JWKS cache. The spike's verifier is about 50 lines; a hardened one is roughly 300.
2. The rules that matter most are MCPack-specific and need custom code even with `jose`: `jose`'s `checkAudiencePresence` accepts a token when any audience matches (`audOption.some(aud => audPayload.includes(aud))`), so RT-19's exactly-one rule must be written anyway; the person-claim, tenant-namespace and delegation rules live in core regardless [CITED: github.com/panva/jose `src/lib/jwt_claims_set.ts`].
3. The verifier is pluggable (`OAuthTokenVerifier`): a deployment can supply its own, so the shipped one is a reference that must be correct, not the only option.
4. Every rule gets an IV test from the identity kit, which forges each attack token locally.
`jose` (6.3.0, MIT, zero dependencies, and already in the SDK client's dependency tree) would contribute strict base64url handling, `crit` handling, key-type checks, `nbf`-must-be-a-number, and a remote JWKS cache with a 30 s cooldown, 10 min max age and 5 s timeout [CITED: github.com/panva/jose docs `RemoteJWKSetOptions`]. If the board prefers it, it goes in the adapter's `dependencies` only; core is unaffected.

Checklist for the zero-dependency verifier (each is an IV test):

| Concern | Rule | Why / evidence |
|---|---|---|
| Token shape | Exactly 3 segments; each matches `^[A-Za-z0-9_-]+$` (signature may not be empty); total length cap (e.g. 16 KiB) | Node's `Buffer.from(s, 'base64url')` silently drops invalid characters and accepts padding [VERIFIED: probe: `"ab$c!d"` decodes like `"abcd"`] |
| Header | JSON object; `alg` in the configured allowlist (default `ES256`, `RS256`; optionally `ES384`, `PS256`, `EdDSA`); refuse `none` and any `HS*`; `kid` a string; refuse any `crit`; ignore `jku`, `x5u`, `jwk`, `x5c` (never fetch from token-supplied URLs); `typ` in a per-issuer allowlist (default `at+jwt` and `JWT`) | RFC 8725 §3.1, §3.10, §3.11 [CITED: rfc-editor.org/rfc/rfc8725]; Entra issues `typ: "JWT"` [CITED: learn.microsoft.com access-token-claims-reference] |
| Key import | `createPublicKey({ key: jwk, format: 'jwk' })`; drop JWKs with `kty: 'oct'`, with `use` other than `sig`, or with an `alg` different from the header's | `oct` is refused by `createPublicKey` anyway [VERIFIED: probe] |
| Key/alg binding | `ES256` ⇒ `asymmetricKeyType === 'ec'` and `namedCurve === 'prime256v1'` and signature length 64; `ES384` ⇒ `secp384r1`, 96; `RS256`/`PS256` ⇒ `rsa`/`rsa-pss` with `modulusLength >= 2048`; `EdDSA` ⇒ `ed25519` | A P-384 key verifies a "sha256" signature in Node, so the curve is not implied by the hash [VERIFIED: probe] |
| Signature | `verify('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, sig)` for ES*; `verify('sha256', input, key, sig)` for RS256; `{ key, padding: RSA_PKCS1_PSS_PADDING, saltLength: 32 }` for PS256; `verify(null, input, key, sig)` for EdDSA | A P1363 signature checked in DER mode returns `false` [VERIFIED: probe] |
| Claims | `iss` exact string match; `exp` a finite number, `exp + skew > now`; `nbf` absent or a finite number with `nbf - skew <= now` (a string is refused, FU-19); `iat` a number if present; payload must be a JSON object | D-17-13; JSON.parse keeps the last of duplicate claim names, which RFC 7519 permits |
| Audience | `aud` a string, or an array of exactly one string; `URL.canParse(aud)` else refuse with `OAuthError(InvalidToken)` (never a raw `TypeError`, FU-19); set `AuthInfo.resource = new URL(aud)`; also put the raw `aud` into `extra.aud` so core can double-check | D-17-13, RT-19; `URL.canParse` exists in Node 22 [VERIFIED: probe] |
| JWKS fetch | `jwks_uri` from configuration or OIDC discovery; HTTPS only (an explicit `allowInsecureLocalhost` for tests); `redirect: 'error'`; `AbortSignal.timeout`; response size cap; JSON check | RFC 8725 §3.10; `fetch` and `AbortSignal.timeout` are built in [VERIFIED: probe] |
| Unknown `kid` | Single flight: one shared `Promise` for concurrent misses; at most one refetch per `minRefetchInterval` (e.g. 30 s); within the interval, refuse without fetching; cache max age (e.g. 10 min) so retired keys disappear; inject `now()` and `fetch` for tests | TM-05, P-19 (the prototype made 50 fetches under 50 concurrent misses) |
| Errors | Throw `OAuthError(OAuthErrorCode.InvalidToken, <fixed text>)` from the adapter (so it also works with the plain SDK helpers); fixed texts never contain claim values; MCPack's edge maps **any** verifier throw to 401 itself | `bearerAuthChallengeResponse` returns 500 for anything that isn't the same `OAuthError` class [VERIFIED: source]; a second copy of the SDK in the adapter would break `instanceof`, hence the peer dependency |
| `extra` | `{ iss, sub, act, aud, tenant: payload[tenantClaim], claims: <frozen payload> }`; `clientId` from `client_id` or `azp` (per-issuer list); scopes from `scope` (space string) or `scp` (string or array) | ADR-004 decision 2; Entra v2 uses `azp` and `scp` [CITED: Microsoft access-token claims reference] |

The 401 challenge comes from `bearerAuthChallengeResponse(new OAuthError(InvalidToken, text), { resourceMetadataUrl })`, which produces `WWW-Authenticate: Bearer error="invalid_token", error_description="…", resource_metadata="…"` [VERIFIED: source]. The MCP 2026-07-28 authorization spec says servers MUST implement RFC 9728 Protected Resource Metadata [CITED: modelcontextprotocol.io/specification/2026-07-28/basic/authorization], so the edge must also **serve** the document at `getOAuthProtectedResourceMetadataUrl(resource)` (`{ resource, authorization_servers: [issuer…], bearer_methods_supported: ['header'], scopes_supported? }`) without authentication. Real clients (FU-02) discover the authorization server from it. **Confidence: HIGH** for the Node facts, MEDIUM-HIGH for the overall safety claim (it depends on the IV tests being complete).

### Q6. OIDC discovery and the "pairwise only" startup check (D-17-15)

`subject_types_supported` comes from the OpenID Provider Metadata document at `<issuer>/.well-known/openid-configuration`, where it is REQUIRED, with values `pairwise` and `public`; the `issuer` in the document MUST be identical to the issuer URL used to fetch it [CITED: openid.net/specs/openid-connect-discovery-1_0.html §3, §4]. RFC 8414 (OAuth authorization-server metadata) has no such field. Entra ID publishes `subject_types_supported: ["pairwise"]` [VERIFIED: fetched login.microsoftonline.com/common/v2.0/.well-known/openid-configuration], which is why `oid` is the example person claim.

Recommended startup check:
1. The adapter's async factory (`createOidcVerifier({ issuers })`) fetches each issuer's discovery document once (it needs `jwks_uri` anyway unless configured), checks `issuer` equality, and exposes `metadata: Map<issuer, { subjectTypesSupported?: string[] }>`.
2. Core's identity setup receives that metadata (or operator-supplied metadata for a third-party verifier) and refuses to start when an issuer's person claim is `sub` and **any** of these holds: the operator didn't declare `publicSubjects: true`; the metadata is missing, unreachable or lacks `subject_types_supported`; or the list doesn't contain `public`.
3. **Unreachable discovery fails closed** for issuers that name `sub` as the person claim: startup refuses with the issuer named. This costs little availability, because without discovery MCPack usually can't get the JWKS either. For issuers with a non-`sub` person claim (e.g. `oid`), discovery is only needed for `jwks_uri`; if `jwks_uri` is configured explicitly the gate can start, and unknown keys are fetched later.
4. The test kit's discovery server must publish `subject_types_supported` (the spike's `local-as.ts` doesn't, so `sub` as the person claim would be refused against it; FU-02 should mint an explicit person claim such as `oid`, or add the field).
**Confidence: HIGH** for the spec facts; the startup policy is a recommendation consistent with D-17-15.

### Q7. Test identity kit and side-by-side SDK clients

Layout: `test/support/identity-kit.ts` (test-only, never in `dist`), reused by Phase 18 and imported by the adapter's tests through a relative path (the Stripe harness already imports `../../packages/mcpack-embeddings/src/index.js` the same way). Port the spike's `TestIssuer` (in-memory `generateKeyPairSync('ec', { namedCurve: 'P-256' })`, local JWKS, `mint`, `forge('none' | 'HS256')`, `rotate`, `retire`) and add:
- RSA keys (RS256) and a wrong-curve key (P-384 advertised as ES256);
- minting with `aud` as a string, a one-element array, a multi-element array, a non-URL string; `nbf` as a string; deep `act` chains (8 and 9 hops); non-string `sub`; missing/empty tenant claims;
- a **pairwise issuer** (same person, two clients, different `sub`, same `oid`), and **two issuers in different namespaces** emitting the same tenant label;
- a real loopback JWKS + discovery server (`node:http` on `127.0.0.1:0`) with a fetch counter, configurable `subject_types_supported`, and a switch to go unreachable, so single flight and the refetch interval are tested through real `fetch`;
- tokens for both audiences (`mcp` and `approver`), and a token naming both;
- a canary helper (a token whose claims contain a unique string) for IE-8;
- the local authorization server from `spike/src/local-as.ts`, moved to `test/harness/local-as-server.ts` as a **separate** local server (its own origin, so MCPack's metadata document points to it and MCPack never hosts an authorization server, D6), minting the configured person claim.

No recorded tokens: everything is minted per test run from in-memory keys.

SDK 1.x and 2.x side by side: yes. The package names differ (`@modelcontextprotocol/sdk` vs `@modelcontextprotocol/server|client|node`), so both install without aliases; SDK 1.x needs `zod ^3.25 || ^4.0` and 2.x `zod ^4.2.0`, both satisfied by the repo's `zod ^4.6.7` dev dependency [VERIFIED: `npm view`; v1.1.1 `package.json`]. All probes in this research drove SDK 1.27.1 and 2.4.0 clients in one process. Drive them in vitest like this:
- **HTTP:** a real `node:http` server on `127.0.0.1:0` (counts toward coverage, same process); clients `new Client(…, { versionNegotiation: { mode: { pin: '2026-07-28' } } })` (modern), `new Client(…)` (default legacy), and the SDK 1.x `Client` with its `StreamableHTTPClientTransport`; tokens through `requestInit.headers`.
- **stdio:** `PassThrough` stream pairs into `MCPackStdioTransport`, and a ~20-line test `LineClientTransport` (newline JSON over the other ends) that both SDKs accept structurally (probe exp2). No child processes, so coverage counts; optionally one spawned-process smoke test.
- Assert the era with `client.getNegotiatedProtocolVersion()` (`'2026-07-28'` vs `'2025-11-25'`) [VERIFIED: probe exp5].
The CI `sdk-compat` job (which swaps SDK 1.0.0 and latest 1.x into core) loses its meaning; replace it with an SDK 2.x floor/latest matrix. **Confidence: HIGH.**

### Q8. Latency re-measure on 2026-07-28 (D-17-28)

The transport that makes 2026-07-28 real in-process is **`createMcpHandler`'s fetch face driven by an SDK 2.x client whose `StreamableHTTPClientTransport` is given a custom `fetch`**: `new StreamableHTTPClientTransport(url, { fetch: (u, init) => edge(new Request(u, init)) })`. No socket is opened, but every call goes through classification, `server/discover`, the per-request factory and `PerRequestHTTPServerTransport`. Probe exp5 confirmed `getNegotiatedProtocolVersion()` is `2026-07-28` this way (and `2025-11-25` for a default client) [VERIFIED: probe exp5]. `InMemoryTransport` + a hand-built `Server` cannot do this (F-7: no `server/discover` on hand-constructed instances).

Port of `spike/bench/latency-bench.ts` → `test/harness/latency-v2.ts` (run with `npx tsx`, like the other harness scripts):
- **B1′ (floor):** bare SDK 2.x `createMcpHandler` with a factory returning a low-level `Server` that lists `bench_noop` and answers `tools/call` with the ~50-byte text.
- **G0′ (MCPack):** `createMCPackServer` with the 50-tool corpus plus `bench_noop`, a role that sees it, the OIDC adapter against the identity kit's issuer (ES256; JWKS warmed once), driven through MCPack's edge **core** (the code after the Node body read: Host/Origin, JSON parse, `verifyBearerToken`, identity, role mapping, `toNodeHandler`'s fetch face). Structure the edge so this core takes `(request: Request, parsedBody)` and the Node front only adds the body reader; the bench then calls the core in-process.
- W1 = direct `tools/call` of `bench_noop` with the spike's 161-byte `w1Args` (also run W1c through `call_tool` for context); 2,000 warm-up, 20,000 measured; N = 1, 8, 32, 128; 5 repetitions interleaved; cell value = median of the run p99s; added p99 = G0′ − B1′.
- Assert `getNegotiatedProtocolVersion() === '2026-07-28'` for every run and record it; abort the whole report if any run is not modern (fixes F-7's silent fallback).
- Output JSON with no absolute paths (reuse `describeScratch`), Node version, SDK versions, era per run; report ES256 verify p50/p99 separately.
- Context cell L2: the same pair over a loopback `node:http` server through the full Node edge (reported, not judged, as `16-THRESHOLDS.md` §4.3 does for L2).
Pass line: added p99 ≤ 1 ms at N=1 and ≤ 2 ms at N=32. **Confidence: HIGH** that the method measures the right path; the numbers themselves are unknown (Phase 16 measured +0.016/+0.231 ms on the legacy path, plus ES256 p99 0.159 ms).

### Q9. FU-05: token cost of listing role-visible tools vs `call_tool` only

The harness measures characters of serialized JSON payloads and estimates tokens as chars/4 (`test/harness/stripe-harness.ts`, labelled as an estimate) [VERIFIED: v1.1.1 source]. Plan for `test/harness/surface-cost.ts`:
- **Corpora:** the 50-tool synthetic corpus (`buildSyntheticTools` in `test/harness/perf-bench.ts`, copied in the spike's `corpus.ts`), no key needed; the 28-tool Stripe corpus, read live from the Stripe MCP with `STRIPE_SECRET_KEY` the way `stripe-harness.ts` does (board/CTO-run; don't commit third-party schemas without checking their licence).
- **Roles:** all tools; a narrow role (about 5–10 tools); a mid role.
- **Measures per corpus × role:** (a) `tools/list` payload for the `call_tool`-only surface (`search_tools` + `call_tool`); (b) `tools/list` for the listed surface (+ role-visible tools, full schemas); (c) a "deferred-loading client" estimate for (b) = names + descriptions only (clients such as Claude Code load schemas on demand); (d) per-task discovery cost on the `call_tool` surface: the 10-query cold-session aggregate of `search_tools` responses at each detail level (names / descriptions / full); (e) break-even: how many `search_tools` calls the listed surface saves before (b) − (a) is repaid.
- Run both surfaces through the real gate (in-process, as in Q8) so the payloads are what clients see.
- Output: JSON + a short recommendation file in the phase folder for the CTO checkpoint.
**Confidence: MEDIUM** (chars/4 is an approximation; no tokenizer dependency is added).

### Q10. Risks and pitfalls specific to this port

See "Common Pitfalls" below; the biggest ones: (1) every v1.1.1 test that calls `(server as any)._requestHandlers` or imports `@modelcontextprotocol/sdk` must move to a public-API test harness; (2) the local shell defaults to Node 20.18.0, below the floor; (3) late tools in wrap mode; (4) the SDK's Host/Origin helpers reflect header values; (5) `@types/node ^25` lets code use APIs missing on Node 22.13; (6) the token sits in `ctx.http.req` unless the edge strips it; (7) Entra v2 tokens carry a GUID audience that D-17-13 refuses.

## What v1.1.1 already ships for R-36 / RR-1..RR-4 (and what v2 still needs)

Read from `origin/fix/v1.1.1-hygiene:src/roles.ts` [VERIFIED].

| Rule | v1.1.1 (v1 format: `{ role: ['tool' \| 'role', …] \| '*' }`) | v2 still needs |
|---|---|---|
| Separate inheritance from tools | No: one mixed list; an entry naming a role is inheritance | The `{ inherits: [...], tools: [...] \| '*' }` format; keep the v1 format as accepted input converted at startup (unambiguous because overlaps are refused), with a deprecation warning |
| Own-property lookups, null-prototype maps | Yes: `snapshotRoleConfig` copies into `Object.create(null)`, freezes, and `getAllowedTools` uses `Object.hasOwn` | Reuse; apply the same to `inherits` and tool sets |
| RR-1: tool named like a role grants nothing beyond itself; overlap refused | Yes: `validateRoleConfig` refuses exact role/tool name overlap; `isToolAllowed` refuses a tool named like a role; warns on case/NFKC near-collisions | Reuse; RR-1 runs on both formats |
| RR-2: every `Object.prototype` member name refused (role, tool, parent); never crashes | Partly: no crash (own-property lookups), but such names are **accepted**, not refused | Startup refusal for every name in `Object.getOwnPropertyNames(Object.prototype)` plus `__proto__`, `prototype`, as role, tool, `inherits` entry or role-mapping target |
| RR-3: empty roles refused in enforce mode unless `allowAll: true` | Partly: `{}` refused always; **omitted roles mean "all tools visible"** | Omitted or empty roles refused (enforce) unless `allowAll: true`; `allowAll` with roles present refused as ambiguous |
| RR-4: cycle and unknown parent refused | No: cycles tolerated at run time (visited set); an unknown name in a list is read as a tool | In v2 format: unknown `inherits` entry refused; cycles detected at startup (DFS) and refused |
| Value validation | Yes: `'*'` or array of strings | Same per field; role name ≤ 64 bytes (`PERSISTED_LIMITS.roleBytes`) |
| Snapshot at setup | Yes | Reuse |

## Standard Stack

### Core (peer dependencies of `@llvs/mcpack` 2.0, after board approval)
| Library | Version | Purpose | Why standard |
|---|---|---|---|
| `@modelcontextprotocol/server` | ^2.4.0 (latest, 2026-10-23) | Server, both-era HTTP handler, stdio, bearer helpers, Host/Origin validators, `InMemoryTransport` | The official SDK; ADR-002 option (a) |
| `@modelcontextprotocol/node` | ^2.1.2 (latest, 2026-10-23) | `toNodeHandler` | D-17-04; official Node adapter |
| `@modelcontextprotocol/client` | ^2.4.0 | `Client` for wrap mode | D-17-06 |

### Supporting
| Library | Version | Purpose | When to use |
|---|---|---|---|
| `node:crypto`, global `fetch`, `AbortSignal.timeout`, `URL.canParse` | Node ≥ 22.13 | JWS verification, JWKS fetch, handle generation (`randomBytes`) | Adapter and core; no dependency |
| `@modelcontextprotocol/sdk` (dev only) | ^1.27.1 (latest 1.32.2) | SDK 1.x clients for 2025-era tests | Tests only |
| vitest + @vitest/coverage-v8 (dev) | ^4.1.0 | Tests and the 99% floor | Existing |
| typescript (dev) | ~5.8.3 | Typecheck/build; consumes SDK 2.4.0 types cleanly [VERIFIED: scratchpad typecheck] | Existing |

### Alternatives considered
| Instead of | Could use | Tradeoff |
|---|---|---|
| Zero-dependency JOSE in the adapter | `jose` ^6.3.0 | Battle-tested JOSE parsing and JWKS cache; still needs custom audience/`nbf`/person-claim rules; needs board approval (D-17-02) |
| `toNodeHandler` from `@modelcontextprotocol/node` | A ~40-line MCPack `Response` → `ServerResponse` writer on `handler.fetch` | Drops one peer (and `hono` for users); but D-17-04 names `toNodeHandler`, so keep it unless the board says otherwise at the checkpoint |
| `InMemoryTransport` for wrap | `StreamableHTTPClientTransport` against a loopback URL | SDK docs' production advice, but adds a socket and HTTP parsing per call; ADR-002 accepted the in-memory form |

**Installation (only after the D-17-02 checkpoint):**
```bash
npm install --save-dev @modelcontextprotocol/server@^2.4.0 @modelcontextprotocol/node@^2.1.2 @modelcontextprotocol/client@^2.4.0
# then edit package.json: peerDependencies + peerDependenciesMeta, engines.node ">=22.13.0"
```

**Version verification:** `npm view` on 2026-12-05: server 2.4.0, node 2.1.2, client 2.4.0, core 2.4.0, sdk 1.32.2, jose 6.3.0; `dist-tags.latest` for server is 2.4.0.

## Architecture Patterns

### System architecture diagram

```
                         ┌────────────────────────── host process (one per deployment copy) ─────────────────────────┐
 HTTP client ──POST──▶   │ MCPack HTTP edge (node:http)                                                                │
 (2026-07-28 or 2025)    │  Host/Origin ─▶ method/path (405/404, PRM GET) ─▶ byte-limited body read (413)              │
                         │   ─▶ scan hook (no-op in P17) ─▶ JSON.parse (400) ─▶ verifyBearerToken(expectedResource)     │
                         │   ─▶ OIDC adapter.verifyAccessToken ──(JWKS cache, single flight)──▶ issuer JWKS (HTTPS)     │
                         │   ─▶ IdentityResolver(http, 'mcp', VerifiedToken) ─▶ Principal | 401 challenge              │
                         │   ─▶ token-free AuthInfo{extra: principal} + headers w/o Authorization + parsedBody          │
                         │   ─▶ toNodeHandler ─▶ createMcpHandler ──(era?)──┬─ modern: factory(era, authInfo)         │
                         │                                                  └─ legacy stateless: factory(era, authInfo) │
 stdio client ─bytes─▶   │ MCPack stdio transport (owned reader, per-message limit, scan hook, fixed errors)          │
                         │   ─▶ serveStdio(factory, {transport}) ─▶ factory(era) with the static Principal            │
                         │                                                                                             │
                         │ factory (per request / per connection) ─▶ new Server: tools/list, tools/call               │
                         │        │                                                                                    │
                         │        ▼                                                                                    │
                         │ Gate (module scope, built once): RoleMapping(principal) ─▶ role                             │
                         │   tools/list ─▶ [search_tools, call_tool]                                                   │
                         │   search_tools ─▶ Engine (rank → role filter) + HandleStore(ses_, bound to budgetKey)       │
                         │   tools/call | call_tool{name,arguments} ─▶ reserved? snapshot? role? ─▶ Unknown tool       │
                         │                                         └─▶ Backend.call(name, args, ctx)                   │
                         │                        build: handler(args, {toolName, principal, role, signal})            │
                         │                        wrap:  inner Client ─▶ InMemoryTransport ─▶ user's SDK 2.x server     │
                         └─────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Recommended project structure
```
src/
├── index.ts               # public entry: createMCPackServer, mcpack, identity types and helpers
├── types.ts               # public config/result types (evolved)
├── contracts.ts           # ADR-004 v0 slice: Principal, VerifiedToken, IdentityResolver, PersonResolver,
│                          #   RoleMapping, DelegationHop, CallToolArguments, GateMode, RESERVED_TOOLS, PERSISTED_LIMITS
├── core.ts                # MCPackEngine (evolved: principal/role-aware, no session IDs, detail levels)
├── search.ts, index-builder.ts, semantic-index-builder.ts, hybrid-scoring.ts, analytics-store.ts   # kept
├── roles.ts               # evolved: v2 format, v1 conversion, RR-1..RR-4 startup checks
├── handles.ts             # new: HandleStore (ses_ now; pln_/hold_ in Phase 18); replaces session.ts
├── gate.ts                # new: surface, call_tool, role check, snapshot check, server factory
├── backend.ts             # new: ToolBackend interface; build backend; wrap backend
├── build.ts               # createMCPackServer (evolved)
├── wrap.ts                # mcpack() as in-process proxy (rewritten)
├── identity/
│   ├── config.ts          # trusted issuers, namespaces, audiences, startup checks
│   ├── principal.ts       # VerifiedToken → Principal
│   ├── resolver.ts        # default IdentityResolver + authenticate(endpoint, header)
│   ├── static.ts          # static resolver
│   └── role-mapping.ts    # configured RoleMapping
└── transport/
    ├── ingress.ts         # byte-limited reader, scan hook type, fixed error bodies
    ├── http-edge.ts       # node:http edge (+ PRM document)
    └── stdio.ts           # MCPackStdioTransport + serveStdio wiring
packages/mcpack-oidc/      # src/{index,jws,jwks,discovery}.ts, test/, own vitest.config.ts
test/support/              # identity-kit.ts, clients.ts (4-way matrix), line-transport.ts, canary.ts
test/harness/              # latency-v2.ts, surface-cost.ts, local-as-server.ts (+ existing harnesses)
```

### Pattern 1: Engine once, factory per request
**What:** Build the engine, role snapshot, identity config and handle store in `createMCPackServer`; the factory only constructs a `Server` and two handlers that close over them.
```typescript
// Source: spike q03 (engine hoisted: factory p99 0.007 ms) + SDK createMcpHandler docs
export function createMCPackServer(config: MCPackServerConfig): MCPackApp {
  const gate = createGate(config, buildBackend(config.tools));       // engine + roles + identity + handles, once
  const factory = (principalOf: (ctx: McpRequestContext) => Principal | undefined): McpServerFactory =>
    (ctx) => gate.newServer(principalOf(ctx));                       // ~1 µs: new Server + 2 handlers
  return {
    handle: gate.handle,
    serveStdio: (opts) => serveGateStdio(gate, factory(() => gate.staticPrincipal()), opts),
    createHttpListener: (opts) => createHttpEdge(gate, factory((ctx) => principalFromAuthInfo(ctx.authInfo)), opts),
  };
}
```

### Pattern 2: HTTP edge with pre-parsed body and a token-free `AuthInfo`
```typescript
// Source: verified by probe exp4 (SDK 2.4.0, toNodeHandler, parsedBody; three client kinds)
const node = toNodeHandler(createMcpHandler(factory)); // default legacy: 'stateless'
return async (req: IncomingMessage, res: ServerResponse) => {
  if (!validateHostHeader(req.headers.host, allowedHosts).ok ||
      !validateOriginHeader(req.headers.origin, allowedOrigins).ok) return fixed(res, 403);
  if (isMetadataPath(req)) return servePrm(res);                    // RFC 9728, unauthenticated GET
  if (req.method !== 'POST') return fixed(res, 405, { allow: 'POST' });
  const raw = await readLimited(req, res, maxBytes);                 // 413 on Content-Length or while reading
  if (!raw) return;
  if (!scanHook(raw, 'http').ok) return fixed(res, 400, -32600);
  let parsed: unknown; try { parsed = JSON.parse(utf8(raw)); } catch { return fixed(res, 400, -32700); }
  const principal = await authenticate('mcp', req.headers.authorization); // verifyBearerToken + resolver
  if (!principal) return challenge401(res);                          // WWW-Authenticate … resource_metadata
  const { authorization: _drop, ...headers } = req.headers;
  const edgeReq = { method: 'POST', url: req.url, headers,
    auth: { token: REDACTED, clientId: principal.clientId ?? '', scopes: [...principal.scopes],
            expiresAt: principal.tokenExpiresAt, extra: { [PRINCIPAL_KEY]: principal } },
    async *[Symbol.asyncIterator]() { throw new Error('MCPack: SDK must not read the request stream'); } };
  await node(edgeReq, res, parsed);
};
```

### Pattern 3: One call path for `tools/call` and `call_tool`
```typescript
// Source: ADR-002 §1, D-17-09; v1.1.1 build.ts denial/analytics shape
async function callPath(p: Principal, role: string | undefined, name: string, args: unknown, signal: AbortSignal) {
  if (RESERVED_TOOLS.includes(name as never) || !snapshot.has(name) || !isToolAllowed(name, role, roles)) {
    engine.analytics.record({ type: 'denial', tool: name, role: role ?? '', ts: Date.now() });
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };   // identical for every case
  }
  return backend.call(name, args ?? {}, { toolName: name, principal: p, role, signal });
}
// tools/call handler: name === 'search_tools' → search; name === 'call_tool' → parseCallToolArgs() then callPath(inner)
// parseCallToolArgs: exactly {name: string, arguments?: object} (missing arguments → {}), anything else → one fixed error
```
`snapshot` is the build-mode tool set or the wrap-mode startup list; it is what makes late wrap tools fail closed.

### Pattern 4: stdio transport that owns the bytes
```typescript
// Source: verified by probe exp2 (serveStdio + custom Transport; modern, auto, legacy, SDK 1.x clients)
class MCPackStdioTransport implements Transport {
  onmessage?: (m: JSONRPCMessage) => void; onclose?: () => void; onerror?: (e: Error) => void;
  private parts: Buffer[] = []; private size = 0; private skipping = false;
  constructor(private input: Readable, private output: Writable, private max: number, private scan: IngressScan) {}
  async start() { this.input.on('data', (c: Buffer) => this.onData(c)); this.input.on('end', () => void this.close()); }
  private onData(chunk: Buffer) {          // split on 0x0A at the byte level; enforce the limit while accumulating
    let from = 0;
    for (let i = chunk.indexOf(0x0a); i !== -1; i = chunk.indexOf(0x0a, from)) { this.push(chunk.subarray(from, i)); this.endLine(); from = i + 1; }
    this.push(chunk.subarray(from));
  }
  private push(part: Buffer) {
    if (this.skipping || part.length === 0) return;
    if (this.size + part.length > this.max) { this.reset(); this.skipping = true; this.writeFixed(-32600, 'Message too large'); return; }
    this.parts.push(part); this.size += part.length;
  }
  private endLine() { /* if skipping: stop skipping; else: strip \r, skip empty, scan, JSON.parse + parseJSONRPCMessage, onmessage; fixed -32700/-32600 on failure */ }
  async send(m: JSONRPCMessage) { this.output.write(serializeMessage(m)); }
  async close() { this.onclose?.(); }
}
serveStdio(factory, { transport: new MCPackStdioTransport(process.stdin, process.stdout, maxBytes, scan) });
```

### Pattern 5: Token → principal (core)
```typescript
// Source: D-17-14/15/16; spike identity.ts with the P-18 defects fixed
function mapToken(t: VerifiedToken, endpoint: 'mcp' | 'approver'): Principal | null {
  const x = t.extra ?? {}; const iss = x.iss;
  const cfg = typeof iss === 'string' ? issuers.get(iss) : undefined;                        // own-property, exact
  if (!cfg || !sameAudience(t.resource, x.aud, cfg.audiences[endpoint])) return null;      // second audience check
  if (typeof x.sub !== 'string' || byteLen(x.sub) > 256) return null;                       // never coerce (FU-18)
  const delegation = parseAct(x.act);                                                       // ≤ 8 hops, else null
  if (delegation === null) return null;
  const tenant = cfg.tenant === 'single' ? cfg.namespace
    : (typeof x.claims?.[cfg.tenant.claim] === 'string' && x.claims[cfg.tenant.claim] !== '') ? `${cfg.namespace}/${x.claims[cfg.tenant.claim]}` : null;
  if (tenant === null) return null;                                                          // missing/empty → 401
  const person = personValue(cfg, t);                                                        // claim or PersonResolver
  if (person === undefined) return null;                                                     // missing person claim → 401
  return Object.freeze({ kind: 'verified', issuer: iss, subject: x.sub, clientId: t.clientId || undefined, tenant,
    delegation, scopes: Object.freeze([...t.scopes]), tokenExpiresAt: t.expiresAt,
    budgetKey: JSON.stringify([iss, tenant, x.sub, t.clientId ?? '']),                       // never jti/exp
    userKey: JSON.stringify([iss, person]), claims: pickAllowlisted(cfg, x.claims) });
}
function parseAct(act: unknown): DelegationHop[] | null {                                    // nearest actor first
  const hops: DelegationHop[] = []; let cur = act;
  while (cur !== undefined) {
    if (typeof cur !== 'object' || cur === null || Array.isArray(cur)) return null;
    const { sub, iss, act: next } = cur as Record<string, unknown>;
    if (typeof sub !== 'string' || byteLen(sub) > 256 || (iss !== undefined && typeof iss !== 'string')) return null;
    if (hops.push(iss === undefined ? { subject: sub } : { subject: sub, issuer: iss }) > 8) return null; // refuse, never truncate
    cur = next;
  }
  return hops;
}
```
`authenticate(endpoint, authorizationHeader)` = `verifyBearerToken(header, { verifier, expectedResource: audienceFor(endpoint), resourceMetadataUrl })` then `mapToken`. The HTTP edge uses it for `'mcp'`; IA tests call it directly for `'approver'`, and Phase 18's listener will too.

### Pattern 6: Principal-bound handle store
```typescript
// Source: D-17-23; ADR-001 §2
class HandleStore<T> {
  private map = new Map<string, { owner: string; value: T; lastActive: number }>();
  mint(owner: string, value: T): string { const h = `${this.prefix}${randomBytes(24).toString('base64url')}`; /* cap per owner, evict oldest */ this.map.set(h, { owner, value, lastActive: this.now() }); return h; }
  get(handle: unknown, owner: string): T | undefined {     // unknown, expired and foreign all return undefined
    const rec = typeof handle === 'string' ? this.map.get(handle) : undefined;
    if (!rec || rec.owner !== owner || this.now() - rec.lastActive > this.ttl) return undefined;
    rec.lastActive = this.now(); return rec.value;
  }
}
```
Answer for an unknown or foreign `session_handle`: the same as for no handle plus a fresh handle (full schemas, new random `ses_…`). The responses differ only in the random handle (IH-2). Cap live handles per owner (e.g. 64) so a caller can't grow memory without bound.

### Pattern 7: `search_tools` arguments (discretion; strictly validated)
```jsonc
{ "query": "string (required)",
  "limit": "integer, clamped to [1, maxResults] (v1.1.1 behaviour)",
  "detail": "'names' | 'descriptions' | 'full' (default 'full', v1 parity)",
  "session_handle": "'new' | 'ses_…' (optional; opts into {loaded:true} elision)",
  "tools": "string[] (optional; explicit re-fetch of full schemas by name, role-filtered; hidden and unknown names are treated identically)" }
```
Unknown keys or wrong types → one fixed error about `search_tools`'s own shape. A schema counts as delivered only when returned at `detail: 'full'` (or via `tools`) under that handle. stdio keeps an implicit per-connection session (D-17-24 allows it; REQ-v2-v1-compat asks stdio discovery to match v1.1).

### Anti-patterns to avoid
- **Reading `ctx.sessionId`, `Mcp-Session-Id`, `clientInfo` or `initialize` params for anything:** R-21 / R-1. Add a source-scan guard test.
- **Letting the SDK read or parse bytes:** never call the Node handler without `parsedBody` for a POST.
- **Passing the real `req` or `req.auth` with the token to the SDK:** `ctx.http.req` exposes every header to handlers.
- **Building anything per request beyond the `Server` instance:** D-17-05.
- **Relying on `InMemoryTransport`/inner `Client` to hide late tools:** check the snapshot.
- **Using the SDK's `…ValidationResponse` helpers as-is:** they reflect attacker-supplied header values in the 403 body.
- **Trusting `jku`/`x5u` header URLs, or decoding base64url without a character check.**
- **Writing anything to stdout on stdio other than JSON-RPC:** keep `console.warn` (stderr) for diagnostics.

## Don't Hand-Roll

| Problem | Don't build | Use instead | Why |
|---|---|---|---|
| Protocol era negotiation, `server/discover`, envelopes, header/body cross-checks | Your own router or `isLegacyRequest` composition | `createMcpHandler(factory)` (default `legacy: 'stateless'`) and `serveStdio` | The SDK's classification is subtle (`Mcp-Method`/`Mcp-Name` cross-checks, `-32020`, 415/406 cells) |
| JSON-RPC message validation | Your own schema | `parseJSONRPCMessage` | Same schema the SDK uses |
| Response writing with SSE backpressure | A custom writer | `toNodeHandler` (D-17-04) | Handles `drain`, abort on close, SSE streams |
| Bearer header parsing and the 401/403 challenge format | Custom `WWW-Authenticate` strings | `verifyBearerToken` + `bearerAuthChallengeResponse` | Correct quoting/escaping per RFC 6750 |
| Host and Origin parsing | Regexes on header strings | `validateHostHeader` / `validateOriginHeader` (with MCPack's own fixed 403 body) | IPv6 brackets, ports, `null` origin, extension schemes |
| Signature math, key parsing | Any ECDSA/RSA code | `crypto.verify`, `createPublicKey({ format: 'jwk' })` | Only the JOSE plumbing around them is MCPack's |
| Handle randomness | `Math.random`, UUID slices | `crypto.randomBytes(24).toString('base64url')` | ≥128 bits from a CSPRNG (ADR-001 §2; the prototype's 44-bit hold IDs were a defect) |
| PRM URL derivation | String concatenation | `getOAuthProtectedResourceMetadataUrl(resource)` | RFC 9728 path insertion |

**Key insight:** in this phase MCPack's own code should be the policy (who, which role, which bytes, which audience); the SDK already does the protocol mechanics correctly in both eras, and re-implementing them is where era bugs and fallbacks (F-7) come from.

## Runtime State Inventory

The phase is a transport migration of a library, so most categories are empty.

| Category | Items found | Action required |
|---|---|---|
| Stored data | None: v1.1 state (sessions, analytics) is in memory only; the journal arrives in Phase 19 | None |
| Live service config | npm: `@llvs/mcpack` 1.1.0 published (1.1.1 pending); GitHub Pages docs site; GitHub Actions (`ci.yml` from PR #4, `docs.yml`). FU-01/FU-02 public deployments in the board's Railway project (board-owned, short-lived) | No publish in Phase 17 (Phase 22). CI edits: Node matrix with 22.13.0, SDK 2.x floor/latest job replacing the SDK 1.x swap, an adapter job. Railway: board creates and tears down |
| OS-registered state | None | None |
| Secrets / env vars | `STRIPE_SECRET_KEY` (harness only, unchanged); `GITHUB_TOKEN` (docs deploy). No new env var is needed; config goes through code | None (any new env var needs board approval) |
| Build artifacts | `dist/` (rebuilt), `package-lock.json` (changes after the checkpoint), `packages/mcpack-oidc/dist` (new, gitignored) | Rebuild; commit the lockfile with the dependency change only |

## Common Pitfalls

### Pitfall 1: The v1.1.1 test suites are coupled to SDK 1.x internals
**What goes wrong:** about 308 tests in 14 files; `build.test.ts`, `wrap.test.ts` and `analytics-integration.test.ts` call handlers through `(server as any)._requestHandlers` and pass fake `extra` objects with `sessionId`; `wrap.test.ts` and `analytics-integration.test.ts` import SDK 1.x `Server` and request schemas; `core.test.ts`, `harness-session.test.ts` and others call `engine.handleSearchTools(args, sessionId)`, expect `session_id: '__stdio__'`, and expect a direct call to mark a schema loaded [VERIFIED: v1.1.1 test sources].
**Why:** v2 removes `_requestHandlers` access, session IDs and `markToolLoaded`, and `mcpack()` takes an SDK 2.x server.
**How to avoid:** a shared test helper that drives the gate through public APIs (internal factory + `InMemoryTransport` + `Client` for behaviour tests; the 4-way harness for era tests); keep each v1.1 assertion and list every deliberately changed one (surface now `search_tools` + `call_tool`; default deny; opt-in elision; `session_id` → `session_handle`; direct calls no longer mark loaded; the `_requestHandlers not found` test removed) in the plan summary for the migration guide.
**Warning signs:** a ported test deleting assertions instead of updating them.

### Pitfall 2: Local Node is 20.18.0
**What goes wrong:** the default shell Node is v20.18.0, below the 22.13 floor; vitest 4.1's toolchain doesn't run there (PR #4 notes the same) [VERIFIED: `node --version`; a local nvm install has v22.23.3].
**How to avoid:** executors run `nvm use 22.23.3` (or Node 26 from Homebrew); add a `.nvmrc` with `22.13.0`; CI tests on exactly 22.13.0 and on the latest 22.

### Pitfall 3: `@types/node ^25` hides APIs Node 22.13 lacks
**What goes wrong:** code typechecks against Node 25 types but calls something newer than 22.13 and fails at run time on the floor.
**How to avoid:** a CI job on exactly Node 22.13.0 runs the full suite.

### Pitfall 4: Late tools leak through the wrap proxy
See Q3. Test with a `*` role.

### Pitfall 5: The raw token reaches code past the edge
**What goes wrong:** `ctx.http.req` is the original `Request` with `Authorization`, and `ctx.http.authInfo.token` is the raw token, visible to MCPack's handlers and anything they pass it to [VERIFIED: types; probe exp4 shows the header is gone only after stripping].
**How to avoid:** Pattern 2 (strip the header, redact `token`); canary test IE-8 over every receiver.

### Pitfall 6: Verifier errors become 500s
**What goes wrong:** `bearerAuthChallengeResponse` answers 500 for anything not an `OAuthError` of the same module instance; a verifier that throws `Error`, or an adapter with its own nested copy of the SDK, turns refusals into 500s [VERIFIED: source].
**How to avoid:** the adapter peer-depends on `@modelcontextprotocol/server`; MCPack's edge catches every verification failure and builds the 401 from its own `OAuthError` import.

### Pitfall 7: Entra ID v2 access tokens carry a GUID audience
**What goes wrong:** "In v2.0 tokens, this value [`aud`] is always the client ID of the API" (a GUID); v1.0 tokens can carry the resource URI; `typ` is always `JWT`; the client is `azp` (v2) or `appid` (v1); scopes are `scp` [CITED: learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference]. Under D-17-13, a non-URL `aud` is refused, so Entra v2 tokens are refused; and Entra's multi-tenant discovery issuer is a `{tenantid}` template [VERIFIED: fetched discovery document].
**How to avoid:** keep D-17-13 (locked); per-issuer `clientIdClaims`, `scopeClaims` and `typ` allowlists in the adapter; document that Entra deployments need v1-format tokens with an App ID URI equal to the endpoint URL and a tenant-specific issuer; raise it with the CTO (Open Question 1).

### Pitfall 8: JWKS and discovery tests that depend on wall-clock time
**What goes wrong:** flaky refetch-interval and rotation tests; `verifyBearerToken` checks `expiresAt` against `Date.now()` with no skew.
**How to avoid:** inject `now()` and `fetch` into the adapter; mint expired tokens well past the skew.

### Pitfall 9: Body-limit handling that still buffers the attacker's body
**What goes wrong:** answering 413 but continuing to read (or not destroying) a 64 MiB request; AV-4 asks for a memory bound.
**How to avoid:** stop pushing chunks at the limit, send 413 with `Connection: close`, `req.destroy()`; set `server.requestTimeout`/`headersTimeout` when MCPack creates the server (document them otherwise).

### Pitfall 10: `parsedBody: undefined` on a POST
**What goes wrong:** the SDK then reads and parses the body itself (`classifyEntryRequest`), silently breaking D-17-10.
**How to avoid:** the edge refuses empty or unparseable POST bodies itself; IG-3's throwing request stream catches any regression.

### Pitfall 11: Coverage floor with new I/O code
**What goes wrong:** socket errors, aborts, optional-peer import failures and stream edge cases are easy to leave uncovered and drop statements below 99%.
**How to avoid:** inject the importer for optional peers; in-process HTTP (loopback) and `PassThrough` stdio so coverage counts; keep the edge's Node-specific shell thin. The adapter package gets its own `vitest.config.ts` (so it doesn't inherit the root config, which the embeddings CI comment shows vitest picks up from parent directories) and its own coverage job.

### Pitfall 12: CI semantics change silently
**What goes wrong:** the `sdk-compat` job keeps swapping SDK 1.0.0/1.x into a core that no longer imports it; the blocking `npm audit --omit=dev` may start counting peers installed by npm 7+.
**How to avoid:** replace the matrix with `@modelcontextprotocol/server` 2.4.0 and latest 2.x; check what `--omit=dev` covers once peers are declared [ASSUMED: npm's handling of the root package's own peers under `--omit=dev`].

### Pitfall 13: JSON-RPC batches
**What goes wrong:** the legacy SDK leg accepts JSON arrays; batching was removed after 2025-03-26 and 2026-07-28 allows one message per POST [CITED: Streamable HTTP spec "The body of the HTTP POST MUST be a single JSON-RPC request or notification"].
**How to avoid:** refuse arrays at the edge with the fixed `-32600` (simplifies Phase 18's scan; no observed client batches).

## Code Examples

### In-process 2026-07-28 client for the bench and tests
```typescript
// Source: verified by probes exp1/exp5 (SDK 2.4.0)
const client = new Client({ name: 'bench', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
  fetch: (url, init) => edgeCore(new Request(url, init)),       // MCPack edge core or bare handler.fetch
  requestInit: { headers: { authorization: `Bearer ${token}` } },
}));
if (client.getNegotiatedProtocolVersion() !== '2026-07-28') throw new Error('fell back to the 2025 era');
```

### Single-flight JWKS refresh with a minimum interval
```typescript
// Source: D-17-13, TM-05, P-19; design (no third-party code)
private inflight?: Promise<void>; private lastFetchAt = -Infinity;
private async keyFor(kid: string): Promise<KeyObject | undefined> {
  const hit = this.keys.get(kid);
  if (hit && this.now() - this.loadedAt < this.maxAgeMs) return hit;
  if (!this.inflight && this.now() - this.lastFetchAt < this.minRefetchMs) return hit; // no storm: refuse unknown kid
  this.inflight ??= this.refresh().finally(() => { this.inflight = undefined; });     // concurrent misses share one fetch
  try { await this.inflight; } catch { return undefined; }                             // fetch failure → refusal
  return this.keys.get(kid);
}
private async refresh() {
  this.lastFetchAt = this.now();
  const res = await this.fetch(this.jwksUri, { redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
  const set = await readJsonCapped(res, this.maxBytes);
  this.keys = importAllowedKeys(set, this.algorithms); this.loadedAt = this.now();
}
```

### Role config, v2 format
```typescript
roles: {
  support: { tools: ['list_invoices', 'retrieve_invoice'] },
  finance: { inherits: ['support'], tools: ['refund_payment'] },
  admin:   { tools: '*' },
},
roleMapping: [
  { when: { issuer: 'https://idp.example.test', scopesAll: ['mcp:finance'] }, role: 'finance' },
  { when: { issuer: 'https://idp.example.test' }, role: 'support' },
], // no match → no tools
```

## State of the Art

| Old approach | Current approach | When changed | Impact |
|---|---|---|---|
| SDK 1.x `@modelcontextprotocol/sdk`, one `Server`, `setRequestHandler(Schema, …)` | SDK 2.x split packages; per-request factory; `setRequestHandler('method', …)` | SDK 2.0.0, 2026-07-27 | Port of both modes |
| Protocol sessions (`Mcp-Session-Id`), GET SSE stream | Stateless per-request envelope; `server/discover`; GET/DELETE → 405 | MCP 2026-07-28 | No transport session to key state on (R-1) |
| Server-initiated requests on SSE | MRTR `InputRequiredResult` | 2026-07-28 | Optional for holds (Phase 18) |
| Wrap via `_requestHandlers` | In-process proxy over public APIs | ADR-002 D5 | `_requestHandlers` lives in unpublished `core-internal` |

**Deprecated/outdated:** HTTP+SSE transport (deprecated, out of scope); `Server` class carries `@deprecated` in favour of `McpServer` but remains the advanced API MCPack needs; `ctx.mcpReq.elicitInput` / `requestSampling` throw on 2026-07-28 requests.

## Assumptions Log

| # | Claim | Section | Risk if wrong |
|---|---|---|---|
| A1 | npm 7+ behaviour for the root package's own peer dependencies under `npm audit --omit=dev` | Pitfall 12 | The blocking audit could start failing on a `hono` advisory; check in the CI plan |
| A2 | SDK 2.x versions below 2.4.0 lack or differ in the seams used (`parsedBody`, `maxRequestBodySize`), so the floor should be 2.4.0 | Q1 | Too-high floor only costs users who pin older 2.x; nothing breaks |
| A3 | A low-level user `Server` behind the wrap proxy may receive argument objects by reference (hence `structuredClone`) | Q3 | Harmless if wrong (an extra copy) |
| A4 | Claude Code and Cursor send no JSON-RPC batches | Pitfall 13 | A client sending batches would be refused; the 4-way tests and board runs would show it |
| A5 | PersonResolver failures should be 401 (fail closed) rather than 503 | Open Question 4 | Clients might re-authenticate in a loop during a directory outage |

## Open Questions (RESOLVED)

Each question below is settled for planning: questions 1 to 5 carry a default in `17-CONTEXT.md` D-17-39 that the board confirms or changes at plan 17-01's dependency checkpoint, and question 6 is the PR #4 gate in plan 17-01's first task (D-17-01).

1. **Entra ID v2 tokens vs D-17-13's URL audience rule.** **RESOLVED:** default per D-17-39 item 2 (keep the rule, document the App ID URI route); confirmed at the 17-01 board checkpoint.
   - Known: Entra v2 `aud` is always the API's client ID GUID; v1 tokens can carry an App ID URI.
   - Unclear: whether the board expects Entra deployments in v2.0.
   - Recommendation: keep D-17-13; document the v1-token/App-ID-URI configuration; raise it with the CTO now so it isn't discovered in FU-02 or by a user. Changing the rule is an ADR-004 change (Phase 20).
2. **Optional vs required peers for `node` and `client`.** **RESOLVED:** default per D-17-39 item 1 (optional peers, loaded lazily); confirmed at the 17-01 board checkpoint.
   - Recommendation: optional with lazy import (stdio build-mode users install only `server`); decide at the D-17-02 checkpoint.
3. **stdio implicit session on by default?** **RESOLVED:** default per D-17-39 item 5 (on by default, configurable; it lives for the connection); confirmed at the 17-01 board checkpoint.
   - D-17-24 allows it; REQ-v2-v1-compat asks stdio discovery to match v1.1. Recommendation: on by default for stdio, HTTP elision only with a `ses_` handle; make it configurable.
4. **PersonResolver failure status** (401 vs 503). **RESOLVED:** default per D-17-39 item 4 (401, fail closed, with a log line); confirmed at the 17-01 board checkpoint. Recommendation: 401, consistent with "every refusal is 401", plus a log line; confirm with the CTO.
5. **FU-02 on a public deployment.** **RESOLVED:** default safeguards per D-17-39 item 6; confirmed at the 17-01 board checkpoint and applied in plan 17-20. The spike's local authorization server auto-approves one test user; on a public URL anyone who finds it can get a token for the test tools. Recommendation: fake tools only, minutes-long deployment, and a one-time shared passphrase on `/authorize`; board decides.
6. **RESOLVED:** plan 17-01 Task 1 stops execution until PR #4 merges (D-17-01). **PR #4 is still an open draft** (`gh pr view 4`: OPEN, draft, mergeable). D-17-01 blocks execution until it merges; planning can proceed against the branch's code.

## Environment Availability

| Dependency | Required by | Available | Version | Fallback |
|---|---|---|---|---|
| Node ≥ 22.13 | Everything (floor) | ✓ via nvm (default shell is ✗ 20.18.0) | 22.23.3 (nvm), 26.5.0 (Homebrew) | `nvm use 22.23.3` |
| npm | Install, scripts | ✓ | 10.9.9 with Node 22 | — |
| Root `node_modules` in this worktree | Tests | ✗ (not installed) | — | `npm ci` after PR #4 merges and after the checkpoint |
| SDK 2.x packages | Port | ✓ on the registry; ✗ in the lockfile | server 2.4.0, node 2.1.2, client 2.4.0 | Blocked on D-17-02 board approval |
| `@modelcontextprotocol/sdk` 1.x (dev) | 2025-era client tests | ✓ in lockfile | ^1.27.1 | — |
| `tsx` via `npx` | Harness scripts | Fetched on demand by `npx` (network) | — | — |
| `gh` | PR checks | ✓ | 2.102.0 | — |
| `STRIPE_SECRET_KEY` | FU-05 Stripe corpus | Board/CTO only | — | Report the 50-tool corpus; Stripe run by the board |
| Board machine, Claude Desktop, Claude Code, Cursor, Railway project | FU-01..FU-04 | Board-operated | — | Recorded waiver (FU-03, FU-04 only) |

**Missing with no fallback:** board approval of the dependency change (blocks every task that imports SDK 2.x); PR #4 merge (blocks execution start).
**Missing with fallback:** Node 22 in the default shell; `node_modules`.

## Validation Architecture

### Test framework
| Property | Value |
|---|---|
| Framework | vitest ^4.1.0 with @vitest/coverage-v8 (root); a separate vitest config in `packages/mcpack-oidc` |
| Config file | `vitest.config.ts` (root, `test/**/*.test.ts`, coverage `src/**/*.ts` minus `src/index.ts`, statements ≥ 99%); new `packages/mcpack-oidc/vitest.config.ts` |
| Quick run command | `npx vitest run test/<area>` (one area, < 30 s) |
| Full suite command | `npm run typecheck && npm run build && npm run test:coverage && npm --prefix packages/mcpack-oidc run test:coverage` |
| Harness (not CI) | `npx tsx test/harness/latency-v2.ts` (LT), `npx tsx test/harness/surface-cost.ts` (FU-05) |

### Phase 17 test catalogue
**IV — token verifier** (`packages/mcpack-oidc/test/`, plus HTTP integration in `test/`): IV-1 valid ES256 accepted with full `AuthInfo`/`extra`; IV-2 RS256 (and any allowlisted alg) accepted, others refused; IV-3 `alg: none` refused; IV-4 HMAC key confusion (HS256 signed with the public key bytes) refused, `oct` JWKs ignored; IV-5 alg/key mismatch (P-384 key under ES256, RSA under ES256, wrong signature length) refused; IV-6 another issuer, or an issuer differing by a trailing slash, refused; IV-7 expired beyond skew refused, within skew accepted, missing/non-number `exp` refused; IV-8 future `nbf` refused, **string `nbf` refused (FU-19)**; IV-9 wrong audience refused, **several audiences refused even with a match (RT-19)**, one-element array accepted, **non-URL `aud` refused as `invalid_token`, never a `TypeError` (FU-19)**, missing `aud` refused; IV-10 unknown `kid` → one refetch; a second unknown `kid` inside the interval → no fetch; **50 concurrent misses → exactly 1 fetch (FU-19, TM-05)**; IV-11 rotation: new key fetched and accepted; retired key refused after max age; IV-12 malformed tokens (segments, invalid base64url characters, bad JSON, `crit`, oversize; `jku`/`x5u` never fetched); IV-13 JWKS hardening (non-HTTPS, redirect, oversize, timeout, non-JSON) → refusal; IV-14 through MCPack's edge every refusal is 401 with `Bearer error="invalid_token" … resource_metadata="<PRM URL>"` and a fixed description, and the PRM document is served at that URL; IV-15 discovery: issuer mismatch refused, `jwks_uri` used.
**IM — token → principal**: IM-1 fields; IM-2 **non-string `sub` refused, never coerced (FU-18)**, missing or > 256-byte `sub` refused; IM-3 `act` nearest-first, 8 hops accepted, **9 hops refused, never truncated (FU-18; T-S2 delegation-depth part)**, hop subject > 256 bytes refused, issuer-less hop stays issuer-less, malformed `act` refused; IM-4 refreshed token (new `jti`/`iat`/`exp`) → same `budgetKey` and `userKey`; IM-5 person key from the configured claim; two clients of one person at a pairwise issuer → same `userKey`, different `budgetKey` (AP-16 identity part); missing person claim → 401 at both endpoints; `PersonResolver` answer used, `undefined` or throw → refused; IM-6 tenant: single-tenant → namespace, claim → `ns/value`, **missing or empty claim → 401 (FU-18)**, same label from two namespaces → different tenants, two issuers sharing a namespace → same tenant (AP-15 identity part); IM-7 only allowlisted claims; raw token absent from the principal (deep scan); IM-8 startup refusals: no person claim and no hook; `sub` as person claim with pairwise-only discovery, without `publicSubjects`, or with discovery unreachable; bad namespace; duplicate issuer; IM-9 `RoleMapping` rules, first match wins, unmatched → no tools, unknown role name → startup refusal.
**IE — both eras and the port**: IE-1 **two principals with different roles on one endpoint, run 4 ways (stdio and HTTP × 2026-07-28 and 2025-era via SDK 2.x legacy mode and SDK 1.x), in build mode and in wrap mode**: each sees only its role's `search_tools` results and call outcomes (success criterion 1); IE-2 identity never from `clientInfo`/`initialize`/`Mcp-Session-Id` (same token, different `clientInfo` → same principal; forged identical `clientInfo`, different tokens → different principals; no `Mcp-Session-Id` minted; source scan for `sessionId`); IE-3 every HTTP request needs a token (`initialize`, `notifications/initialized`, `server/discover`, `tools/list` without one → 401); IE-4 `server/discover` served on HTTP and stdio; IE-5 engine and index built once across many requests in both eras; IE-6 no private SDK internals (source scan: no `_requestHandlers`, no `core-internal`); IE-7 wrap proxy: paged listing with page cap and cursor-cycle checks, results passed through, **tool registered after wrapping → `Unknown tool` even for a `*` role**; IE-8 **canary: a unique string in the caller's token never reaches a build handler's context, the wrapped server's request/context/`_meta`, or an upstream stub** (D-17-19); IE-9 `engines.node` is `>=22.13.0` and the peer list equals the SDK packages imported by `src/` (static test); IE-10 the ported v1.1 behavioural suites pass with only import/SDK-shape changes and the documented v2 changes; IE-11 `tools/list` is exactly `[search_tools, call_tool]` for every caller including an unmapped one; a user tool named `search_tools`, `call_tool` or `declare_intent` refuses startup.
**CT — `call_tool`** (ADR-002 §1): CT-1 inner name outside the role → `Unknown tool: <name>`, identical text and shape to a direct call, same analytics denial event; CT-2 unknown inner name → same as CT-1; CT-3 `search_tools`, `declare_intent`, `call_tool` as inner name → `Unknown tool`; CT-4 generated calls (seeded generator over roles × visible/hidden/unknown/reserved names × arguments) give the same result, analytics event and handler/upstream payload directly and through `call_tool`; plus malformed `call_tool` arguments → one fixed error.
**RR — roles** (ADR-004 decision 13), run on the v2 format and on converted v1 input: RR-1 role/tool overlap refused, a tool named like a role grants nothing else; RR-2 every `Object.prototype` member name as role, tool or parent refused, never crashes; RR-3 empty or omitted roles refused in enforce mode, accepted with `allowAll: true`; RR-4 cycle and unknown parent refused.
**IH — handles, elision, detail levels**: IH-1 `ses_` handles ≥ 128 bits, unique over 10^5; IH-2 **another principal's handle answered exactly like an unknown one** (byte-identical apart from the fresh random handle); IH-3 no handle → full schemas and no state created; IH-4 with a handle, elision for that handle only; **two clients sharing one principal each get schemas delivered** (success criterion 1); stdio implicit session per connection; IH-5 only `search_tools` at full detail marks a schema delivered; direct `tools/call` and `call_tool` don't (fixes `build.ts:179`, line 182 on the v1.1.1 branch); IH-6 sliding TTL with an injected clock; per-principal cap; IH-7 detail levels and explicit re-fetch; hidden and unknown names indistinguishable; IH-8 strict `search_tools` arguments (P-12 part).
**IA — approver-endpoint identity**: IA-1 approver-audience token → principal with person key, tenant, client ID, issuer, subject, delegation (issuer-less hops kept issuer-less); IA-2 agent-endpoint token refused at the approver endpoint and approver token refused at the agent endpoint (AP-6 identity half); IA-3 a token listing both audiences refused at both (AP-6, RT-19); IA-4 static resolver refused for the approver endpoint; IA-5 missing person claim refused at the approver endpoint (AP-16 identity part); IA-6 the identity kit's exported API (both audiences, pairwise issuer, two namespaces, rotation) is stable for Phase 18.
**SR — static resolver**: SR-1 stdio principal from config (`kind: 'static'`); SR-2 static over HTTP without explicit enable → startup refused; SR-3 static over HTTP with explicit enable in enforce mode → startup refused (TM-03); SR-4 approver endpoint refused; SR-5 config validation (tenant form, role exists, required fields); SR-6 `GateMode` defaults to `'enforce'`, `'watch'` refused at startup as not yet available.
**IG — ingress edge**: IG-1 `Content-Length` over the limit → 413, handler never called (AV-4 ingress part); IG-2 chunked 64 MiB body → 413, reading stops, memory under a bound stated before the run (AV-4); IG-3 the SDK never reads the request stream (it throws if iterated) in all three client kinds; IG-4 `Host` not allowed, missing `Host`, foreign `Origin`, `null` `Origin` → 403 with a fixed body; no `Origin` → allowed (TM-09, P-05 DNS-rebinding test); IG-5 GET/DELETE → 405 with `Allow: POST`, unknown path → 404, PRM GET served; IG-6 malformed JSON → 400 `-32700` and wrong content type → 415, SDK not invoked; JSON array → fixed `-32600`; IG-7 stdio: oversized message → one fixed error with `id: null`, next message served, process alive (AV-4); chunk splits inside multi-byte characters; CRLF; empty lines; invalid JSON → fixed `-32700`; IG-8 a supplied scan hook sees every message's raw bytes on both transports and can refuse; IG-9 `Authorization` stripped and `token` redacted before the SDK.
**LT — latency**: LT-1 W1 at N = 1, 8, 32, 128, 5 interleaved repetitions, MCPack (with ES256 verification and identity) vs bare SDK 2.x through `createMcpHandler`, in-process fetch face; pass: ≤ 1 ms added p99 at N=1 and ≤ 2 ms at N=32; LT-2 loopback HTTP context cells (reported); LT-3 every run asserts and records `2026-07-28`; no absolute paths in output.

### Phase requirements → test map
| Req ID | Behavior | Test type | Automated command | File exists? |
|---|---|---|---|---|
| REQ-v2-sdk2-both-eras | Both eras, stdio and HTTP, `server/discover` | integration | `npx vitest run test/eras.test.ts` (IE-1, IE-3, IE-4) | ❌ Wave 0 |
| REQ-v2-engine-once | Engine/index built once | integration | `npx vitest run test/eras.test.ts -t IE-5` | ❌ |
| REQ-v2-build-mode-first | Build mode on public SDK APIs | integration + source scan | `npx vitest run test/build.test.ts test/guards.test.ts` (IE-6) | ✅ (to port) / ❌ |
| REQ-v2-wrap-as-proxy | Proxy; late tools invisible | integration | `npx vitest run test/wrap.test.ts` (IE-7) | ✅ (to rewrite) |
| REQ-v2-runtime-floor | Node 22.13, peers = imports | static + CI | `npx vitest run test/guards.test.ts -t IE-9`; CI job on Node 22.13.0 | ❌ |
| REQ-v2-ingress-edge | Byte limits, Host/Origin, SDK reads nothing | integration | `npx vitest run test/http-edge.test.ts test/stdio-edge.test.ts` (IG-1..IG-9) | ❌ |
| REQ-v2-schema-delivery | Opt-in elision behind principal-bound handles | unit + integration | `npx vitest run test/handles.test.ts test/core.test.ts` (IH-1..IH-6) | ✅ core (to port) / ❌ handles |
| REQ-v2-search-detail-levels | Detail levels, re-fetch, strict args | unit | `npx vitest run test/core.test.ts -t IH-7` (IH-7, IH-8) | ✅ (to extend) |
| REQ-v2-v1-compat | v1.1 suites pass with documented changes | regression | `npm test` (IE-10) | ✅ |
| REQ-v2-identity-hook | One hook, both endpoints, 401 + challenge | integration | `npx vitest run test/identity-http.test.ts` (IV-14, IE-3, IA-2) | ❌ |
| REQ-v2-static-resolver | Static resolver refusals | unit | `npx vitest run test/identity-static.test.ts` (SR-1..SR-6) | ❌ |
| REQ-v2-oidc-adapter | Verifier rules, zero runtime deps | unit + integration | `npm --prefix packages/mcpack-oidc test` (IV-1..IV-13, IV-15) | ❌ |
| REQ-v2-tenant-namespaces | Canonical tenant, refusals | unit | `npx vitest run test/identity-mapping.test.ts -t IM-6` | ❌ |
| REQ-v2-role-mapping | Configured mapping, default deny | unit + integration | `npx vitest run test/identity-mapping.test.ts -t IM-9` | ❌ |
| REQ-v2-no-token-passthrough | Canary never reaches handlers/wrapped/upstream | integration | `npx vitest run test/passthrough.test.ts` (IE-8, IG-9) | ❌ |
| REQ-v2-approver-identity-groundwork | Approver audience, both-audience refusal, approver principal fields, reusable kit | unit + integration | `npx vitest run test/identity-approver.test.ts` (IA-1..IA-6) | ❌ |
| REQ-v2-latency-remeasure | ≤ 1 ms @1, ≤ 2 ms @32 on 2026-07-28 | benchmark (manual run, recorded) | `npx tsx test/harness/latency-v2.ts` (LT-1..LT-3) | ❌ |
| R-1 | No state keyed by transport session | integration + source scan | `npx vitest run test/handles.test.ts test/guards.test.ts` (IH-2, IH-4, IE-2) | ❌ |
| R-8 | Principal contents, person key, refusals | unit | `npx vitest run test/identity-mapping.test.ts` (IM-1..IM-8) | ❌ |
| R-11 | `call_tool` gated like a direct call | unit + property | `npx vitest run test/call-tool.test.ts` (CT-1..CT-4) | ❌ |
| R-21 | Identity only from token or static principal, both eras | integration | `npx vitest run test/eras.test.ts -t IE-2` (IE-2, IE-3, SR-2) | ❌ |
| R-36 | Role-resolution refusals | unit | `npx vitest run test/roles.test.ts` (RR-1..RR-4) | ✅ (to extend) |
| FU-01 | Claude Desktop over HTTP (board) | manual checkpoint | Results file `17-FU01-desktop-http.md` | ❌ (board) |
| FU-02 | OAuth renewal on real clients (board); SDK-client precursor automated | manual + integration | `npx vitest run test/oauth-renewal.test.ts` (SDK client: expiry → refresh → call, one authorize) + board results file | ❌ |
| FU-03 | MRTR on real clients (optional) | manual or waiver | Results or waiver in the phase summary | ❌ (board) |
| FU-04 | Cursor `call_tool` chat over stdio (optional) | manual or waiver | Results or waiver in the phase summary | ❌ (board) |
| FU-05 | Default surface decided by token cost | harness + CTO checkpoint | `npx tsx test/harness/surface-cost.ts` | ❌ |
| FU-18 | P-18 regressions | unit | `npx vitest run test/identity-mapping.test.ts -t FU-18` (IM-2, IM-3, IM-6) | ❌ |
| FU-19 | P-19 regressions | unit | `npm --prefix packages/mcpack-oidc test -- -t FU-19` (IV-8, IV-9, IV-10) | ❌ |

ADR test IDs covered: CT-1..CT-4 (R-11); RR-1..RR-4 (R-36); AP-6 identity half (IA-2, IA-3); AP-15 identity part (IM-6); AP-16 identity part (IM-5, IM-8, IA-5); AV-4 ingress part (IG-1, IG-2, IG-7); T-S2 delegation-depth part (IM-3).

### Sampling rate
- **Per task commit:** `npm run typecheck` plus the touched area's quick command above (`npx vitest run test/<file>`; for adapter tasks `npm --prefix packages/mcpack-oidc test`). Target under 30 s.
- **Per wave merge:** `npm run typecheck && npm run build && npm run test:coverage` (root, ≥ 99% statements) and `npm --prefix packages/mcpack-oidc run test:coverage`; the 4-way era suite (IE-1) runs here in full.
- **Phase gate (before `/gsd-verify-work`):** full suite green on Node 22.13.0 and latest 22 in CI; `npm audit --omit=dev --audit-level=high`; full-length `npx tsx test/harness/latency-v2.ts` (no `--quick`, F-15) with results recorded; `npx tsx test/harness/surface-cost.ts` with the CTO's FU-05 decision recorded; FU-01/FU-02 results and FU-03/FU-04 results or waivers in the phase folder; the CTO's private-content check.

### Wave 0 gaps
- [ ] Board checkpoint D-17-02 approved and `package.json`/lockfile updated (peers, devDeps, `engines`), `.nvmrc`
- [ ] `test/support/identity-kit.ts` (issuers, JWKS/discovery server, attack-token minting, canary)
- [ ] `test/support/clients.ts` + `line-transport.ts` (4-way client matrix; era assertion via `getNegotiatedProtocolVersion()`)
- [ ] `test/support/gate-harness.ts` (public-API replacement for `_requestHandlers` calls, used by the ported v1.1 suites)
- [ ] `packages/mcpack-oidc/` scaffold with its own `vitest.config.ts`, tsconfig, package.json (peer `@modelcontextprotocol/server`, no `dependencies`)
- [ ] CI: Node 22.13.0 + latest 22 matrix; SDK 2.x floor/latest job; adapter job
- [ ] Test files listed in the map as ❌

## Security Domain

### Applicable ASVS categories
| ASVS category | Applies | Standard control |
|---|---|---|
| V2 Authentication | yes | OAuth 2.1 resource-server verification via `@llvs/mcpack-oidc` (JWKS, allowlisted asymmetric algorithms, exact issuer, one audience); `verifyBearerToken` on every HTTP request |
| V3 Session management | yes | No transport sessions; `ses_` handles from `randomBytes(24)`, bound to `budgetKey`, sliding TTL, foreign = unknown |
| V4 Access control | yes | Default deny: `RoleMapping` with no match → no tools; startup-validated roles (RR-1..RR-4); opaque `Unknown tool`; snapshot check in wrap mode |
| V5 Input validation | yes | Byte limits on both transports, strict `search_tools`/`call_tool` argument shapes, `parseJSONRPCMessage`, scan hook (rules in Phase 18) |
| V6 Cryptography | yes | `node:crypto` `verify`/`createPublicKey`/`randomBytes` only; no hand-rolled primitives; curve and signature-length checks |
| V8 Data protection | yes | Token stripped from headers and redacted in `AuthInfo`; principal carries only allowlisted claims; no token in logs |
| V13 API / web service | yes | Host/Origin validation (403), 405/404/413/415, Protected Resource Metadata, fixed error bodies that echo nothing |
| V14 Configuration | yes | Startup refusals for identity, roles, static-over-HTTP, `watch` mode; config snapshot |

### Known threat patterns for this stack
| Pattern | STRIDE | Standard mitigation |
|---|---|---|
| Forged/misdirected token (`alg: none`, HS256 confusion, wrong `aud`/`iss`, expired) — TM-01 | Spoofing | Algorithm allowlist, key/alg binding, exact issuer, exactly one audience (IV-3..IV-9) |
| Token passthrough to upstream/wrapped server — TM-02 | Elevation | Redacted `AuthInfo`, stripped header, no `_meta` forwarding, canary test (IE-8) |
| Static principal over HTTP — TM-03 | Spoofing | Always refused in Phase 17's enforce-only build (SR-2, SR-3) |
| Budget/person identity drift on refresh or second client — TM-04, RT-03 | Tampering | `budgetKey` without `jti`/`exp`; person key from a stable claim (IM-4, IM-5) |
| JWKS refetch storm — TM-05 | Denial of service | Single flight + minimum interval (IV-10) |
| Spoofed or oversized delegation chain — TM-06 | Spoofing | `act` only from the verified token, 8 hops / 256 bytes, refuse (IM-3) |
| Cross-principal handle replay — TM-07, TM-08 | Spoofing / info disclosure | Principal-bound handles (IH-2) |
| DNS rebinding of a local listener — TM-09 | Spoofing | Host and Origin validation (IG-4) |
| Identity from handshake data — TM-58 | Spoofing | Token or static principal only (IE-2) |
| `call_tool` as a bypass or oracle — TM-21, TM-51 | Elevation / info disclosure | One call path; identical denial (CT-1..CT-4) |
| Role resolution grants more than configured — TM-73 | Elevation | v2 format + startup refusals (RR-1..RR-4) |
| Oversized body or stdio line exhausting memory — RT-18, AV-4 | Denial of service | Limits enforced while reading; reader continues after a stdio refusal (IG-1, IG-2, IG-7) |
| Tenant labels matching across identity providers — RT-24 | Spoofing | Namespaced canonical tenants (IM-6) |

## Sources

### Primary (HIGH confidence)
- SDK 2.4.0 installed sources (read only): `@modelcontextprotocol/server` 2.4.0 (`dist/index.mjs`, `dist/createMcpHandler-DzlXH0KL.d.mts`, `dist/mcp-BCJHyo7l.d.mts`, `dist/mcp-oHn3ureC.mjs`, `dist/stdio.mjs`, `dist/stdio.d.mts`, `dist/src-DdvbAHrR.mjs`), `@modelcontextprotocol/node` 2.1.2 (`dist/index.mjs`, `dist/index.d.mts`), `@modelcontextprotocol/client` 2.4.0 (`dist/client-BTIWJvaF.d.mts`), `@modelcontextprotocol/core` 2.4.0 `package.json`
- Runtime probes exp1–exp5 and a TypeScript 5.8.3 typecheck, run in this session's scratchpad against those installed packages (no installs, nothing written outside the scratchpad)
- npm registry (`npm view`, 2026-12-05): versions, engines, dependencies, release dates
- MCPack sources on `origin/fix/v1.1.1-hygiene` (`src/roles.ts`, `core.ts`, `build.ts`, `wrap.ts`, `types.ts`, `index.ts`, `session.ts`, `package.json`, `.github/workflows/ci.yml`, `vitest.config.ts`, tests)
- Phase 16 spike scripts and ADR-001..ADR-004, the threat model, spike report, thresholds and red-team consolidation (`.planning/phases/16-sdk2-identity-spike/`)
- MCP specification 2026-07-28: authorization (RFC 9728 MUST, audience MUST, no passthrough), Streamable HTTP (Origin 403, GET/DELETE 405, single message per POST) — modelcontextprotocol.io
- OpenID Connect Discovery 1.0 §3–§4 — openid.net
- Entra ID discovery document (login.microsoftonline.com/common/v2.0/.well-known/openid-configuration) and access-token claims reference (learn.microsoft.com)

### Secondary (MEDIUM confidence)
- `jose` source and docs (github.com/panva/jose: `jwt_claims_set.ts`, `RemoteJWKSetOptions`)
- RFC 8725 (JWT Best Current Practices), RFC 9068 (JWT access-token profile) — cited from knowledge of the RFCs, sections named

### Tertiary (LOW confidence)
- npm's treatment of root-package peers under `npm audit --omit=dev` (A1)

## Metadata

**Confidence breakdown:**
- Standard stack: HIGH — registry and installed packages read directly; TypeScript 5.8.3 compatibility checked
- Architecture (seams): HIGH — every hand-off verified by a runtime probe in both eras and with SDK 1.x
- Verifier design: MEDIUM-HIGH — Node behaviours verified; completeness depends on the IV catalogue
- Pitfalls: HIGH for the SDK/test coupling items; MEDIUM for CI/audit behaviour
- Measurement plans (LT, FU-05): MEDIUM — method verified, results pending

**Research date:** 2026-12-05
**Valid until:** 2027-01-05 for the SDK facts (SDK 2.x released monthly through October; re-check `npm view @modelcontextprotocol/server version` before the checkpoint)
