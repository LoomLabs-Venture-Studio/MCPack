---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 18
subsystem: testing
tags: [no-token-passthrough, canary, static-guards, peer-dependencies, runtime-floor, public-sdk-interfaces, handshake-identity, build-mode, wrap-mode, stdio, streamable-http]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-17)
    provides: "test/support/clients.ts: CLIENT_KINDS, connectHttp, connectStdio, assertEra, SDK1_HTTP_AVAILABLE"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-14)
    provides: "mcpack(server, config) on SDK 2.x, an in-process proxy with no auth on the inner client"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-08)
    provides: "the HTTP edge's token-free hand-off (REDACTED_TOKEN, PRINCIPAL_KEY, no Authorization header)"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-03)
    provides: "test/support/canary.ts (newCanary, deepContains) and the identity kit"
provides:
  - "test/guards.test.ts: IE-2 (source scan), IE-6 and IE-9 as static guards over src/ and package.json, 11 tests"
  - "test/passthrough.test.ts: IE-8 and IG-9 end to end at every receiver past the edge, 32 tests"
affects: [17-21, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Source guards parse src/ with the TypeScript compiler (already a dev dependency), so comments are never read and every finding names src/<file>:<line>"
    - "Each static guard has a self-check test that runs the same scanner on an inline source, so a scanner that stops matching fails in CI"
    - "Receivers past the edge are deep-scanned for the raw token, the bearer value, each JWS segment and a canary"

key-files:
  created:
    - test/guards.test.ts
    - test/passthrough.test.ts
  modified: []

key-decisions:
  - "Guards use the TypeScript parser instead of regex comment stripping: string literals, template pieces and import specifiers are exact, and `MCPack: …` error messages can be exempted without exempting interpolated code"
  - "IE-2 folds case and `_`/`-`, so CLIENT_INFO_META_KEY and mcp-session-id match too, and also catches getClientVersion (the SDK accessor for clientInfo); one exact allowance: WRAP_CLIENT_INFO in src/backend.ts, which MCPack's inner wrap client sends and nothing reads"
  - "IG-9 end to end spies on the SDK through vi.mock of createHttpEdge, wrapping the real factory and the real Node adapter (importNode); the edge's own checks are unchanged"

patterns-established:
  - "Two canary placements per token: a custom claim that is not allowlisted (must reach nothing) and sub (must reach nothing but the verified principal)"

requirements-completed: [REQ-v2-no-token-passthrough, REQ-v2-runtime-floor, REQ-v2-build-mode-first, R-21, R-1]

# Metrics
duration: 35min
completed: 2026-12-07
---

# Phase 17 Plan 18: Token never past the edge, and public SDK interfaces only Summary

**Two invariants are now enforced by tests that fail loudly. First, the caller's token never passes the edge. A canary in the token, and the token itself, reach nothing past it: not a build handler, not the wrapped server, not an upstream, and not the SDK. This holds in build and wrap mode, over HTTP and stdio, for every client kind. Second, `src/` uses only public SDK interfaces, reads no handshake identity, and its peer dependencies equal what it imports, on a Node 22.13 floor. Every guard was seen failing on a deliberately bad line. No product defect was found.**

## Performance

- **Duration:** about 35 min
- **Started:** 2026-12-07T07:25Z
- **Completed:** 2026-12-07T08:00Z
- **Tasks:** 2 of 2
- **Files:** 2 created, 0 modified (plus this summary)

## Accomplishments

### Task 1: `test/guards.test.ts` (11 tests, about 15 ms)

Every `.ts` file under `src/` (25 files) is parsed with `ts.createSourceFile`. The parser yields:
- every identifier;
- every string or template piece;
- every import specifier: static, `import type`, `export … from`, `import(…)` and `import('…')` types.

Comments, JSDoc included, are trivia and never visited. Each finding is reported as `src/<file>:<line>: …`, and the test asserts the list is empty, so a failure prints the offending lines.

| Test | What it proves |
|---|---|
| **the scan covers the whole source tree** | At least 20 files, including `gate.ts`, `backend.ts`, `serve.ts`, `transport/http-edge.ts` and `identity/resolver.ts`. Every file yields tokens, and at least 10 SDK imports are found, so an empty scan can't pass. |
| **IE-2 (scan)** | No identifier or non-message string under `src/` contains `sessionId`, `Mcp-Session-Id` or `clientInfo`. Matching folds case and removes `_` and `-`, so `mcp-session-id`, `CLIENT_INFO_META_KEY` and `io.modelcontextprotocol/clientInfo` all count. `getClientVersion`, the SDK accessor that returns `clientInfo`, also counts.<br>• **Exempt:** string pieces of an `MCPack: …` error message (a literal, a template or a `+` chain starting `MCPack:`). Code interpolated into the message is still checked.<br>• **One exact allowance:** the identifier `WRAP_CLIENT_INFO` in `src/backend.ts`. This is the name and version MCPack's inner wrap client sends; nothing reads it. |
| **IE-2 (scan) self-check** | On an inline source, a comment and JSDoc mention, a lone `MCPack:` message, a templated one and a `+` one are all ignored. These are caught, each with its line: `ctx.sessionId`, `get('Mcp-Session-Id')`, `['mcp-session-id']`, a destructured `clientInfo`, `getClientVersion()`, `CLIENT_INFO_META_KEY`, and code interpolated into a message. The allowance holds only for that one name in that one file. |
| **IE-6** | No identifier or string under `src/`, error messages included, contains `_requestHandlers` or `core-internal`. |
| **IE-6** (exports) | Every `@modelcontextprotocol/*` specifier is a subpath that the installed package's `exports` map lists. `_`-prefixed subpaths such as `./_shims` are refused. |
| **IE-6 self-check** | On an inline source, `(server as any)._requestHandlers`, a `core-internal` import and `server['_requestHandlers']` are caught; a comment is not. A deep `…/server/dist/index.mjs` import is refused. |
| **IE-9** engines | `engines.node === '>=22.13.0'`. |
| **IE-9** peers | These checks hold:<br>• the set of `peerDependencies` names equals the set of `@modelcontextprotocol/<pkg>` names imported under `src/`, with subpaths normalised;<br>• `peerDependenciesMeta` marks optional exactly the packages loaded by dynamic `import()` (`client`, `node`);<br>• no optional peer is imported statically at run time (`import type` is fine);<br>• the current peer set is pinned (`client`, `node`, `server`), so any change is deliberate. |
| **IE-9** SDK 1.x | `@modelcontextprotocol/sdk` is not imported anywhere under `src/`. |
| **IE-9** undeclared | Every bare specifier under `src/` is a `node:` builtin or a declared package, and `dependencies` stays empty. An `import()` with a computed specifier is refused because it can't be checked. |
| **IE-9 self-check** | Drift in each direction is reported with its file and line:<br>• an import with no peer, and a peer with no import;<br>• a dynamic import that is not marked optional, and an optional peer that is never loaded dynamically;<br>• a static run-time import of an optional peer;<br>• an SDK 1.x import, a `left-pad` import and a computed `import(name)`. |

### Task 2: `test/passthrough.test.ts` (32 tests, about 0.4 s)

**Setup:**
- One kit issuer, with person claim `oid` and **no claim allowlist**, and one OIDC verifier.
- One loopback upstream stub (`node:http` on `127.0.0.1:0`) that records method, URL, raw headers and body.
- Per mode, two apps, both `allowAll`:
  - an HTTP app (`identity.resources.mcp = AUDIENCE_MCP`, `createHttpListener({ allowedHosts: ['127.0.0.1'] })`);
  - a stdio app (no identity, so stdio serves MCPack's built-in local static principal).
- **Build mode:** one tool, `probe`. Its handler records `(args, ctx)` and calls the upstream with `Authorization: Bearer upstream-static-credential-example` (the deployment's own credential) and a body built from `ctx.toolName`, `ctx.role` and `args`.
- **Wrap mode:** an SDK 2.x `McpServer` with the same `probe`. Its handler records `ctx` and calls the upstream the same way. Its `connect` is wrapped, so every JSON-RPC message the wrapped server receives is recorded with its transport `extra`.

**The scan.** Each token is minted per run in one of two ways:
- with a fresh canary in a custom claim `x_canary`;
- with the canary as `sub`.

Each receiver is deep-scanned (`deepContains`) for the raw token, `Bearer <token>`, the JWS header, payload and signature segments, and the canary.

| Test | What it proves |
|---|---|
| **IE-8, HTTP** (12: 2 modes × 3 kinds × 2 placements) | `probe` runs twice: directly, and through `call_tool`.<br>**Build mode:**<br>• the handler's `ctx` is frozen, with exactly `principal`, `role`, `signal` and `toolName`;<br>• the principal is `verified` with the token's subject, and has no copied claims;<br>• `args` equals what was sent;<br>• no token part appears in `args` or `ctx`;<br>• with the canary in the custom claim, the canary appears nowhere;<br>• with the canary as `sub`, it appears in the principal and nowhere else.<br>**Wrap mode:**<br>• the wrapped server received exactly two `tools/call` for `probe`;<br>• no token part and no canary appear in its messages, transport `extra` or tool `ctx`;<br>• `ctx.http` and `extra.authInfo` are undefined;<br>• neither `REDACTED_TOKEN`, `mcpack/principal` nor `Bearer` appears;<br>• the forwarded `note` argument does appear, which shows the scan is live.<br>**Upstream, both modes:** exactly one `Authorization` header, equal to the static credential, and no token part, canary or redaction marker. |
| **IE-8, `_meta`** (8: 2 modes × 2 SDK 2.x kinds × HTTP/stdio) | A raw SDK 2.x client (era asserted with `assertEra`) sends `_meta: { canary, authorization: 'Bearer <token>' }` on HTTP, or `_meta: { canary }` on stdio, on a direct call and on a `call_tool` call. Neither the canary nor any token part reaches the build handler, the wrapped server or the upstream. In wrap mode, every forwarded `tools/call` has no `params._meta`, and the tool `ctx.mcpReq._meta` is undefined. |
| **IE-8, stdio** (6: 2 modes × 3 kinds) | Over the static principal path:<br>• the build handler's principal is `static`, with no `tokenExpiresAt`;<br>• its `ctx` has exactly the four keys;<br>• no `REDACTED_TOKEN`, `mcpack/principal` or `Bearer` reaches any receiver;<br>• the upstream sees only the static credential. |
| **IG-9 (e2e)** (6: 2 modes × 3 kinds) | A `vi.mock` of `createHttpEdge` wraps the real `factory` and the real Node adapter (`importNode`). Over a whole run (handshake plus two calls), these hold:<br>• every SDK factory `ctx` has `authInfo.token === REDACTED_TOKEN`;<br>• `requestInfo.headers.get('authorization') === null`;<br>• `principalFromAuthInfo(ctx.authInfo).subject` is the caller;<br>• every request handed to the adapter has no `authorization` header and `auth.token === REDACTED_TOKEN`.<br>A deep scan finds the person key (`person-alice`), which shows it reaches the principal. It finds no token part, no canary and no `Bearer`. |

The SDK 1.x HTTP cells (4 IE-8 and 2 IG-9) skip themselves when `SDK1_HTTP_AVAILABLE` is false (CI's 1.0.0 floor).

## Task Commits

1. **Task 1: static guards** - `63b276c` (test). File: `test/guards.test.ts`.
2. **Task 2: canary passthrough suite** - `7f525b1` (test). File: `test/passthrough.test.ts`.

**Plan metadata:** this summary is in the `docs(17-18)` commit. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Verification

| Check | Result |
|---|---|
| `npx vitest run test/guards.test.ts -t "IE-2\|IE-6\|IE-9"` | 10 passed, 1 skipped (the coverage test, which has no prefix). Prefixes `IE-2 (scan)`, `IE-6` and `IE-9` are all present |
| `npx vitest run test/passthrough.test.ts -t "IE-8"` | 26 passed (build handler, upstream stub and wrapped server receivers) |
| `npx vitest run test/passthrough.test.ts -t "IG-9"` | 6 passed |
| `npx vitest run test/passthrough.test.ts test/guards.test.ts` | 43 passed, stable over 3 runs (about 0.4 s of tests) |
| `npm run typecheck` | pass |
| `npm run build` | pass |
| `npm run test:coverage` | 32 files, **2013 tests** (1970 + 43), all pass; **statements 99.9% (2142/2144)**, branches 99.26%, functions 99.41%, lines 100% |
| CI floor 1.0.0 recipe (`npm install --no-save @modelcontextprotocol/sdk@1.0.0`, typecheck, `npm test`) | typecheck pass; **1997 passed, 16 skipped**. The skips are the earlier 10 plus this plan's 6 SDK 1.x HTTP cells. Restored with `npm ci` (SDK 1.32.2 again); `package.json` and `package-lock.json` unchanged |
| Strict typecheck of the changed test files (scratch tsconfig with the project's compiler options, `types: ["node"]`, files `test/guards.test.ts` and `test/passthrough.test.ts` and what they import) | 0 errors |
| Privacy: the private-terms list and the absolute-path pattern, over `git ls-files` and both commit messages | 0 hits |

### Mutation checks

Task 1 asks for each guard to be seen failing on a deliberately bad line. Each mutation was applied to `src/` or `package.json`, `test/guards.test.ts` was run, and the files were restored with `git checkout` (`git status` clean afterwards). The final run was on the committed HEAD.

| Mutation | Failing tests |
|---|---|
| `src/gate.ts`: `(globalThis as any)._requestHandlers` | IE-6 (1) |
| `src/gate.ts`: `import type … from '@modelcontextprotocol/core-internal'` | IE-6 (2: name, export path), IE-9 (2: peers, undeclared) |
| `src/serve.ts`: `'@modelcontextprotocol/server/dist/stdio.mjs'` instead of `/stdio` | IE-6 (1: export path) |
| `src/gate.ts`: reads `x.sessionId` | IE-2 (scan) (1) |
| `src/transport/http-edge.ts`: `headers.get('mcp-session-id')` | IE-2 (scan) (1) |
| `src/serve.ts`: `s.getClientVersion()` | IE-2 (scan) (1) |
| `src/gate.ts`: reads `p.clientInfo` | IE-2 (scan) (1) |
| `package.json`: `engines.node` `>=18` | IE-9 (1) |
| `package.json`: `@modelcontextprotocol/node` no longer optional | IE-9 (1) |
| `package.json`: an extra peer `@modelcontextprotocol/express` | IE-9 (1) |
| `src/transport/http-edge.ts`: the dynamic `import('@modelcontextprotocol/node')` removed | IE-9 (1: peer never imported) |
| `src/types.ts`: `import type … from '@modelcontextprotocol/sdk/types.js'` | IE-9 (3: peers, SDK 1.x, undeclared) |
| `src/backend.ts`: `import { Client }` (run time) instead of `import type` | IE-9 (1: optional peer imported statically) |

The plan asks for no mutations in Task 2. These show the suite can fail; each was restored afterwards.

| Mutation | Failing tests |
|---|---|
| `src/transport/http-edge.ts`: `delete headers.authorization` removed (the header reaches the SDK) | 6, all IG-9 (e2e) |
| `src/transport/http-edge.ts`: the `Authorization` value copied into `AuthInfo.extra` | 6, all IG-9 (e2e) |
| `src/backend.ts`: the wrap backend forwards `_meta: { principal }` to the wrapped server | 7 IE-8:<br>• the 3 wrap HTTP cases with the canary as `sub`;<br>• the 4 wrap `_meta` cases (`params._meta` present) |
| `src/gate.ts`: the request `_meta` passed into a direct call's arguments | 8 IE-8 (build: `args` differs, or `_meta` canary present) |

## Decisions Made

- **TypeScript parser, not regex stripping.** The plan suggests simple `//` and `/* … */` stripping. Parsing with the TypeScript compiler, which `test/contracts.test.ts` already imports, is exact:
  - a `//` inside a URL string is not taken for a comment;
  - template pieces and `+` chains are tracked, so only the literal parts of an `MCPack: …` message are exempt;
  - import kinds (static, type-only, dynamic) come from the syntax tree.
  No dependency was added.
- **IE-2 matching.** Matching folds case and removes `_` and `-`, so the 2026-07-28 `_meta` key constant `CLIENT_INFO_META_KEY` and every spelling of the session header are caught. The SDK's `getClientVersion()` returns `clientInfo`, so it is caught too. The allowance list is per file and per exact identifier; it has one entry, explained in the test.
- **IG-9 end to end through a spy edge.** `serve.ts` builds its factory privately. The test therefore mocks `../src/transport/http-edge.js` (the IE-5 pattern from 17-17) and calls the real `createHttpEdge` with the real factory and the real `@modelcontextprotocol/node` adapter, each wrapped to record what it receives.

## Deviations from Plan

**1. [Improvement] Parser-based scanning.** See Decisions. The test names, the rules and the `file:line` reporting follow the plan.

**2. [Additive] Extra guards beyond the behaviour list:**
- IE-6 checks that SDK imports use only exported subpaths (the "public interfaces only" half of D-17-06);
- IE-9 refuses a static run-time import of an optional peer, a computed `import()`, and any undeclared bare import;
- IE-9 pins the current peer set;
- a coverage test makes sure the scan is not empty.

**3. [Additive] Permanent self-checks.** Each guard has a self-check test on inline sources, so the evidence that it can fail stays in CI. The mutation tables above are the one-off proof the plan asked for.

**4. [Additive] Wider IE-8 matrix.** The plan asks for `connectHttp('sdk2-modern', …)` plus one SDK 1.x case. The suite runs all three kinds in both modes with both canary placements. The upstream stub is also called from the wrapped server, not only from the build handler.

**5. [Necessary] `_meta` cases use SDK 2.x clients only.** `ConnectedClient.call` from 17-17 cannot send `_meta`. The `_meta` tests therefore use raw SDK 2.x clients, with the era asserted through the exported `assertEra`. The SDK 1.x kind is covered by the HTTP and stdio token tests, without `_meta`. Adding `_meta` to `test/support/clients.ts` was out of this plan's file scope.

**6. [Observation] Two shapes differ from the plan's wording; neither is a defect:**
- **`principal.claims`.** With no allowlisted claims, the verified principal's `claims` is `{}`, not absent. The test asserts it is empty.
- **`authInfo` on the wrapped side.** The SDK's `InMemoryTransport` always passes the wrapped server an `extra` that has an `authInfo` key, set to `undefined`. The plan's "`authInfo` absent" is asserted as `extra.authInfo === undefined` for every inbound message, plus a deep scan for `REDACTED_TOKEN`, `mcpack/principal` and `Bearer`.

**7. [Process] A helper name matched the private-terms list.** Two identifiers in the first draft of `test/guards.test.ts` matched an entry: a helper's name, and the TypeScript `SyntaxKind` member for the `import` keyword. The helper was renamed to `subpathOf`, and the keyword check now uses `ts.tokenToString(kind) === 'import'`. This was found by the privacy grep before the commit.

**8. [Process] TDD.** Both tasks test behaviour that already existed, so there was no RED run against the product. The mutation tables show that each test group can fail.

**9. [Process] Shell.** `. "$HOME/.nvm/nvm.sh" && nvm use 22.23.3`, as instructed, instead of the plan's `nvm use 22`.

**Total deviations:** 9. **Impact:** none on the plan's contracts. Every behaviour in both task blocks is tested under the plan's test-name prefixes.

## Issues Encountered

No product defect was found. Notes for 17-21 and Phase 18:

- **The IG-9 end-to-end spy depends on two option names.** It wraps `createHttpEdge`'s `factory` and `importNode` options. `src/transport/http-edge.ts` is being changed on another branch. If either option is renamed or removed there, this suite needs a matching one-line change.
- **The IE-2 allowance.** `WRAP_CLIENT_INFO` in `src/backend.ts` is the only allowance. A future rename there needs the allowance updated, and the guard fails until it is, which is intended.
- **`claims` and `authInfo` shapes** (Deviation 6) are worth one line in 17-21's docs if they describe what a handler or wrapped server receives.
- **CI.** Both files run in the existing `npm test` and `sdk-compat` jobs with no workflow change. `test/` is still not covered by `npm run typecheck`. Plan 17-21 owns that; both files pass a strict scratch typecheck.

## User Setup Required

None.

## Next Phase Readiness

- **17-21 (CI and docs):** the guards are ready to run as they are. If 17-21 adds a `test/` tsconfig, both files already pass strict mode.
- **Phase 18:** a new identity or transport feature can reuse the passthrough fixture (two canary placements, the upstream stub, the wrapped-server inbound recorder, and the IG-9 spy edge) to show it leaks nothing.

## Self-Check: PASSED

- Both files in `files_modified` exist. `git diff --name-only d4959e4..HEAD` lists only them and this summary.
- Commits `63b276c` and `7f525b1` are on the local branch `feat/17-18`, which is not pushed.
- Every acceptance criterion of Tasks 1 and 2 was re-run on the final HEAD, and all pass (table above).
- Plan-level verification: `npx vitest run test/guards.test.ts test/passthrough.test.ts` is green, and so is the full suite with coverage at 99.9% statements.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-07*
