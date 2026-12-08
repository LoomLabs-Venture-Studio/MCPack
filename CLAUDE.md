# MCPack — Project Context

## What This Is
MCPack is a TypeScript library (`@llvs/mcpack`) that gives MCP servers identity-verified, role-based access to their tools, with lazy, queryable tool discovery. It verifies the caller (a bearer token over HTTP, a configured static principal on stdio), maps the caller to a role, and checks every call against it. Instead of dumping every tool schema on connect, `tools/list` returns `search_tools` and `call_tool`; `search_tools` returns only the schemas the caller's role permits, ranked by relevance. Ships in two modes: **wrap** (put MCPack in front of an existing SDK 2.x server in one call) and **build** (construct a new server with RBAC built in). v1.0 shipped to npm on 2026-03-23 and v1.1 on 2026-04-27; v2.0 ("Secure MCP Gate": declared plans, a sealed rulebook, evidence records) is in progress on Phases 16 to 22, and its first phase (17, SDK 2.x port and identity foundation) merged to `main` on 2026-12-07 but is not yet released (npm still serves 1.1.1). Token-reduction figures and their dates are in the README; the v1.0 80.7% Stripe figure can't be reproduced (Stripe replaced that tool surface).

**Site:** https://loomlabs-venture-studio.github.io/MCPack/
**Repo:** LoomLabs-Venture-Studio/MCPack
**Revenue:** Pre-revenue OSS library. Monetization potential flagged in PROJECT.md; public-facing assets (README, docs site, landing page) optimized for visual impact.

## Stack
- **Language:** TypeScript (strict, `verbatimModuleSyntax`, `NodeNext` modules, ES2022 target)
- **Runtime:** Node.js >= 22.13 (`.nvmrc` pins 22.13.0), ESM only (`"type": "module"`)
- **Peer dependencies (MCP SDK 2.x):** `@modelcontextprotocol/server ^2.4.0` required; `@modelcontextprotocol/node ^2.1.2` (HTTP serving) and `@modelcontextprotocol/client ^2.4.0` (wrap mode) optional. No runtime dependencies. SDK 1.x is no longer a peer (it stays a dev dependency for cross-version client tests).
- **Sibling packages:** `packages/mcpack-embeddings` (MiniLM `EmbeddingProvider`, published 1.1.0) and `packages/mcpack-oidc` (OIDC/JWKS bearer-token verifier, unreleased, no runtime dependencies)
- **Testing:** Vitest 4.x with v8 coverage (99% statement floor in `vitest.config.ts`); harnesses via `npx tsx` (Stripe token reduction, latency, surface cost)
- **Docs:** MkDocs Material, deployed to GitHub Pages by `.github/workflows/docs.yml` when a GitHub release is published (or manual dispatch), not on push to `main`
- **CI (`.github/workflows/ci.yml`, PRs and pushes to `main`, 8 jobs):** core on Node 22.13.0 and 22 (`cmp README.md docs/docs.md`, typecheck, typecheck:test, build, coverage, `npm audit`); core vs SDK 2.x floor and latest 2.x; SDK 1.x clients (1.0.0 and latest 1.x) vs core; `packages/mcpack-oidc` typecheck, typecheck:test, coverage; `packages/mcpack-embeddings`
- **Package Manager:** npm (package-lock.json committed). `bun` available locally but the project ships via npm.
- **Hosting:** npm registry (`@llvs/mcpack`) + GitHub Pages for docs. No application server — library only.

## Architecture
```
src/
├── index.ts                 # public entry: mcpack(), createMCPackServer() (both async), public types
├── wrap.ts                  # wrap mode: in-process proxy (SDK client → in-memory transport → user's server)
├── build.ts                 # build mode: validate config, build the tool backend
├── serve.ts                 # shared assembly: config checks, role + identity snapshots, serveStdio / createHttpListener
├── backend.ts               # tool backends: build handlers, or the wrapped server's tools/call
├── gate.ts                  # per-connection SDK Server: tools/list, the single call path, call_tool parity
├── core.ts                  # MCPackEngine: index, search, session handles, analytics
├── handles.ts               # principal-bound `ses_` session handles (opt-in schema elision)
├── roles.ts                 # role snapshot and v2 role rules ({ inherits, tools }, v1 lists converted)
├── index-builder.ts         # tool → ToolIndexEntry (tokenize + STOP_WORDS)
├── search.ts                # 5-tier weighted keyword scoring
├── semantic-index-builder.ts, hybrid-scoring.ts   # opt-in semantic ranking (v1.1)
├── analytics-store.ts       # in-memory bounded analytics events (v1.1)
├── contracts.ts             # ADR-004 identity contracts (Principal, IdentityResolver, …)
├── types.ts                 # shared and public types
├── identity/                # config snapshot, token → principal, resolver hook, role mapping, static principal
└── transport/               # HTTP edge, stdio transport, ingress byte checks, auth info

packages/mcpack-embeddings/  # @llvs/mcpack-embeddings
packages/mcpack-oidc/        # @llvs/mcpack-oidc
test/                        # 35 test files, 2,178 tests (2026-12-07); support/ and harness/
spec/mcpack-spec-v1.md       # v1 protocol + architecture reference (predates 2.0)
docs/                        # MkDocs site: index.md is the landing page; docs.md is a byte-for-byte copy of README.md (CI runs `cmp`; the docs deploy re-copies it), so README links to repo files are absolute GitHub URLs
.planning/                   # GSD artifacts (phases, plans, ADRs in phases/16-…, state, retro)
```

## Key Patterns
- **Wrap mode is an in-process proxy.** MCPack connects the user's SDK 2.x server to an in-memory transport and calls it through an SDK client. Public SDK interfaces only (no private `_requestHandlers`). The tool list is a startup snapshot: tools registered later are refused, even for `'*'`.
- **Two modes, one assembly.** `wrap.ts` and `build.ts` both go through `assemble` in `serve.ts`: one engine and one role snapshot per process, a fresh SDK `Server` per stdio connection or HTTP request. Both return `{ handle, serveStdio, createHttpListener }`.
- **Verified caller, then role.** HTTP callers present bearer tokens checked by `identity.verifier`; `roleMapping` turns the verified principal into a role. stdio serves a static principal. The token never reaches handlers, wrapped servers or analytics.
- **Default deny.** No `roles` (or `roles: {}`) is refused unless `allowAll: true`; `allowAll` with roles is refused as ambiguous; a caller with no role sees no tools.
- **Standard surface.** `tools/list` returns `search_tools` and `call_tool`; `call_tool` goes through the same call path as a direct call.
- **Deliberately opaque denial.** Out-of-role, unknown and late-registered names get `"Unknown tool: {name}"`; restricted tools are invisible, not just blocked.
- **Opt-in schema elision.** `{loaded: true}` references only under a principal-bound `ses_` handle (`session_handle`), or stdio's implicit per-connection session. In-memory only.
- **Fail at startup.** Config is snapshotted and validated once; anything unsafe or unknown throws `MCPack: …` before serving (unknown keys, role overlaps, duplicate tool names, missing handlers).
- **Handlers always receive `MCPackHandlerContext`** `{ toolName, principal, role, signal }` — no session ID, never a token.

## People
- **Org:** LoomLabs Venture Studio (GitHub: LoomLabs-Venture-Studio)
- **Board:** approves merges, env vars, new deps, schema changes
- Delivered via GSD-driven phases (v1.0: phases 1–5; v1.1: 6–10; v2.0: 16–22). All decisions logged in `.planning/PROJECT.md` "Key Decisions" table; Phase 17's in `17-CONTEXT.md`.

## Build Commands
```bash
npm ci                       # install deps (Node 22.13+; `nvm use`)
npm run build                # tsc → dist/
npm run typecheck            # tsc --noEmit
npm run typecheck:test       # tsc -p tsconfig.test.json (typechecks tests)
npm test                     # vitest run --reporter=verbose
npm run test:coverage        # vitest + v8 coverage
npm run test:watch           # vitest watch
npm run harness              # npx tsx test/harness/stripe-harness.ts (needs STRIPE_SECRET_KEY)
npm run latency              # gate latency harness, build mode (test/harness/latency-v2.ts)
npm run latency:wrap         # same harness, wrap mode
npm --prefix packages/mcpack-oidc run typecheck        # also typecheck:test, test, test:coverage
```
No separate lint step — TypeScript `strict` + `verbatimModuleSyntax` is the lint layer.

## Git Rules
- Feature branches from `main`
- One commit per logical change
- Format: `type(scope): description` — scope commonly `(NN-NN)` or `(phase-NN)` for GSD-driven work, or `(harness)`, `(docs)`, etc.
- Draft PRs. Board approval to merge to `main`.
- Never force push `main` or shared branches.

## Known Issues
- Open items and follow-ups live in `.planning/STATE.md` ("Accumulated Context"); read it before starting work.
- **v2.0 in progress.** Phase 17 merged (PR #1, `dfae37b`, CI green); `main` carries 2.0 code while npm serves 1.1.1, and `package.json` stays at 1.1.1 until the release. Breaking changes and known limits: CHANGELOG "Upgrade notes (2.0.0 in progress)".
- **Next: Phase 18** (gate pipeline and declared plans), not yet planned.
- 17-20 findings: (1) clients may skip `tools/list` (cached lists), so nothing may depend on it being called; (2) MRTR approvals are invisible to the model, so MCPack's audit log is the record; (3) Claude Code's MRTR form needs a required boolean toggled before Accept; (4) vague searches ("list available tools") return nothing.
- Docs deploy only on a published GitHub release: publishing 2.0.0 must include one.
- `npm audit --omit=dev` does not cover the SDK peers (they are also dev dependencies).
- Lessons from the retros: check MCP SDK conventions upfront; audit peer deps against actual imports before a release; close each milestone when it ships.

## Environment Variables
Runtime: **none required** by the library itself.
Harness: `STRIPE_SECRET_KEY` (passed through to spawned Stripe MCP process).
Docs deploy: `GITHUB_TOKEN` (provided by GitHub Actions).

Do NOT create, modify, or expose env vars without documenting in the PR and getting board approval.
