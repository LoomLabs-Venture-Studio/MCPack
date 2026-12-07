---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 16
subsystem: auth
tags: [http, oauth, oidc, bearer-token, cors, expect-100-continue, refresh-token, pkce, integration-test, fu-02]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-13)
    provides: "createMCPackServer on SDK 2.x with createHttpListener and the identity option"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-09)
    provides: "createOidcVerifier (discovery, JWKS cache, injected clock)"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-08)
    provides: "the HTTP edge, its early-answer linger and the W3-M1 guard; review follow-ups assigned here"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-03)
    provides: "the test identity kit (startIssuerServer, TestIssuer, actChain)"
provides:
  - "HTTP edge: CORS on the protected resource metadata document (GET with Access-Control-Allow-Origin *, fixed OPTIONS preflight)"
  - "HTTP edge: Expect: 100-continue answered only after authentication (checkContinue)"
  - "HTTP edge: 413 uses the lingering close; a mid-read 413 keeps the request paused"
  - "test/identity-http.test.ts: roadmap success criterion 2 over real HTTP (IV-14, IE-3, IA-2, FU-18, FU-19, RT-19)"
  - "test/harness/local-as-server.ts: startLocalAuthServer, a separate local OAuth authorization server with an optional one-time passphrase"
  - "test/oauth-renewal.test.ts: the FU-02 precursor (SDK 2.x client renews without a second authorize) and local AS tests"
  - "test/harness/fu02-server.ts: the board's FU-02 server, one command, with --self-test"
affects: [17-17, 17-18, 17-20, 17-21, 17-22, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Identity integration tests mint every token at the verifier's injected clock, which only moves forward"
    - "Renewal tests advance one clock shared by the authorization server and the verifier instead of waiting"
    - "Edge refusals are proven against clients still uploading their body (whole-answer counts)"

key-files:
  created:
    - test/identity-http.test.ts
    - test/harness/local-as-server.ts
    - test/oauth-renewal.test.ts
    - test/harness/fu02-server.ts
  modified:
    - src/transport/http-edge.ts
    - test/http-edge.test.ts

key-decisions:
  - "The metadata path answers before the Origin check (Host is still checked first); the document is public"
  - "The CORS preflight is a fixed answer: GET, mcp-protocol-version, max-age 86400; nothing echoed"
  - "100 Continue is sent by the edge only after authenticate, on servers from createHttpServer"
  - "A mid-read 413 keeps the request paused and lingers; the declared-length 413 lingers and lets Node discard, like a 401"
  - "Local AS: tokens only for its one audience; the passphrase works once and locks after 10 wrong tries"
  - "FU-02 server: --self-test is loopback-only, so it can never consume a public deployment's passphrase"

patterns-established:
  - "Two-layer and three-layer mutation checks where defence in depth makes a single-layer break invisible end to end"

requirements-completed: [REQ-v2-identity-hook, R-8, R-21, REQ-v2-oidc-adapter, FU-02, FU-18, FU-19]

# Metrics
duration: 21min
completed: 2026-12-06
---

# Phase 17 Plan 16: HTTP identity end to end, the FU-02 precursor and the board's server Summary

**Roadmap success criterion 2 now holds over real loopback HTTP. Every listed forged or misdirected token (and six more cases) gets 401 with the `invalid_token` challenge naming the resource metadata. Rotation and an 8-hop delegation chain are accepted, and a refreshed token keeps its budget key and person key. An SDK 2.x client signs in once against a separate local authorization server and renews by refresh grant through MCPack's own endpoint. The board's FU-02 server starts with one command and self-checks. The three HTTP edge follow-ups from the 17-08 review are done: metadata CORS, `Expect: 100-continue` after authentication, and a lingering 413 (240 of 240 uploading clients now receive it, against 15 of 240 before).**

## Performance

- **Duration:** about 21 min
- **Started:** 2026-12-06T22:05Z
- **Completed:** 2026-12-06T22:27Z
- **Tasks:** 3 of 3, plus 3 pre-approved HTTP edge follow-ups
- **Files:** 4 created, 2 modified

## Accomplishments

### HTTP edge follow-ups (17-08 review; files pre-approved by the lead)

1. **CORS on the metadata document.**
   - On the metadata path, the `Host` check still runs first. The path is then answered before the `Origin` check, so a browser client on another origin (for example MCP Inspector) can read the public document.
   - `GET` carries `Access-Control-Allow-Origin: *`.
   - `OPTIONS` gets a fixed 204 preflight: methods `GET`, headers `mcp-protocol-version` (the one header the SDK client adds when it discovers metadata), max-age 86400. Nothing from the request is echoed.
   - Other methods get 405 with `Allow: GET, OPTIONS`.
   - Every other path is unchanged: `Origin` is still checked, there are no CORS headers, and `OPTIONS` on the endpoint gets 405.
2. **`Expect: 100-continue`.**
   - `createHttpServer` handles Node's `checkContinue` event, so Node no longer answers `100 Continue` by itself.
   - The edge calls `res.writeContinue()` only after `authenticate` succeeds, just before reading the body.
   - A client without a valid token, or with a request refused before authentication (Host, content type, declared length), gets its answer without ever being asked for its body.
   - A plain `node:http` server running `edge.listener` keeps Node's own behaviour. This is documented and tested.
3. **The 413 lingers.**
   - Both 413s now use the lingering close (FIN after the answer, then destroy when the client closes or after 2 s), and both mark the socket as closing, so the W3-M1 guard still serves no later request on it.
   - A declared `Content-Length` over the limit: Node discards the unread body while the connection lingers, as for a 401.
   - A chunked body that passes the limit mid-read: the request stays paused, so no more bytes reach JavaScript (IG-2's bound), and the linger timer destroys the socket.

### Task 1: `test/identity-http.test.ts` (28 tests)

- **Setup:**
  - one `createMCPackServer` HTTP listener on 127.0.0.1 with a `whoami` tool;
  - `createOidcVerifier` with an injected clock, and two kit issuers: `a` (single tenant, ES256) and `b` (tenant claim `tid`, RS256), both with person claim `oid`;
  - resources `mcp` and `approver`; an untrusted third issuer on the same kit server.
- **IV-14:** each of these gets 401 with `Bearer`, `error="invalid_token"` and `resource_metadata` equal to the listener's metadata URL:
  - no token, wrong audience, two audiences (RT-19), expired, `alg: none`, HS256 keyed with the public key (both issuers), another issuer;
  - string `nbf` and non-URL `aud` (FU-19);
  - a 9-hop `act` chain, a hop subject over 256 bytes, a non-string `sub`, and empty and missing `tid` (FU-18);
  - missing `oid`;
  - a retired key once the key cache passes its maximum age (the clock is advanced).
- **IA-2:** an approver-audience token is refused at the agent endpoint.
- **Accepted:**
  - a rotated-in key (after the refetch interval);
  - an 8-hop chain, nearest actor first, with an issuer-less hop kept issuer-less;
  - a refreshed token (new `jti`, `iat` and `exp`) keeps `budgetKey` and `userKey` (R-8, TM-04);
  - another client of the same person keeps `userKey` and gets its own `budgetKey`.
- **IE-3:** `initialize`, `notifications/initialized`, `server/discover` and `tools/list` without a token each get 401. With a token, both a 2025-era and a 2026-07-28 SDK 2.x client work, and no response carries `Mcp-Session-Id`.
- **The metadata document** lists the resource and both issuers, and carries `Access-Control-Allow-Origin: *`.

### Task 2: `test/harness/local-as-server.ts` and `test/oauth-renewal.test.ts` (20 tests)

- **`startLocalAuthServer`** is moved from the spike:
  - It is its own `node:http` server on its own origin (D6), with no protected resource metadata route. The criterion's grep for `oauth-protected-resource` finds nothing.
  - It signs with a kit `TestIssuer` whose issuer is its origin (or `publicOrigin`).
  - It serves RFC 8414 and OIDC discovery with `subject_types_supported`, and dynamic registration (loopback redirect URIs only, plus `https:` ones when a public origin is set).
  - Authorization uses PKCE S256 with `iss` in the redirect. Tokens are issued only for the configured audience, with `sub`, `client_id`, `scope` and the person claim.
  - Refresh tokens rotate, reusing one revokes its family, and a refresh token works only for its own client.
  - With a passphrase: a minimal escaped HTML form that can't be framed; the right passphrase gets a redirect with a code; a wrong or missing one gets 403; it works once, and 10 wrong tries lock it.
  - Structured events never contain a token, code, refresh token, PKCE verifier or the passphrase. The clock is injectable.
- **FU-02 precursor**, for both a 2026-07-28 and a 2025-era SDK 2.x client, through MCPack's own listener (its URL fixed in advance by probing for a free port):
  - The client is refused with 401, follows the resource metadata to discover the AS, registers, and authorizes (the provider follows the redirect with `redirect: 'manual'`), then calls `finishAuth`.
  - The first call succeeds.
  - The access token expires twice, by moving one clock shared by the AS and the verifier (no wall-clock wait), and both later calls succeed.
  - Asserted: `authorize === 1`, one code grant, two refresh grants, three token saves, and no JWT in the log.

### Task 3: `test/harness/fu02-server.ts`

- **Start:** `npx tsx test/harness/fu02-server.ts`. It starts MCPack's endpoint with the no-op tools `fu02_search_invoices` and `fu02_search_refunds` (role `tester`, namespace `fu02`, person claim `oid`) and the local AS on ports 3916 and 3917.
- **Printed:** the MCP URL to point a client at, the line `claude mcp add --transport http mcpack-fu02 <url>`, the Claude Desktop connector URL, the stop time, and how renewal is scored.
- **Logged:** one JSON line per AS event to stderr, never a token.
- **Options:** all the CLI options in the interfaces block.
- **Safeguards:**
  - a public URL requires a passphrase, generated and printed if not given, which works once;
  - the process exits after `--max-lifetime-minutes` (default 30);
  - no-op tools only.
- **`--self-test`** runs on loopback only. It signs in once, waits past the token lifetime, calls again, and exits 0 only if the call succeeded after a refresh grant with no second authorize. Bad options exit 2 with a message.

## Task Commits

1. **Edge follow-up 1: CORS on the metadata document** - `a0f5691` (feat). Files: `src/transport/http-edge.ts`, `test/http-edge.test.ts`
2. **Edge follow-up 2: `Expect: 100-continue` after authentication** - `55dfcad` (feat). Same files.
3. **Edge follow-up 3: the 413 lingers** - `1a64f6b` (fix). Same files.
4. **Task 1: HTTP identity suite** - `94fa8f3` (test). File: `test/identity-http.test.ts`
5. **Task 2: local authorization server and the FU-02 precursor** - `b38cc28` (test). Files: `test/harness/local-as-server.ts`, `test/oauth-renewal.test.ts`
6. **Task 3: the board's FU-02 server** - `ffc3c12` (test). File: `test/harness/fu02-server.ts`
7. **Provider discovery state (SEP-2352)** - `4261d99` (test). File: `test/oauth-renewal.test.ts` (see Deviations 2)

**Plan metadata:** the `docs(17-16)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Verification

| Check | Result |
|---|---|
| Task 1: `npx vitest run test/identity-http.test.ts` | 28 passed (stable over 4 runs) |
| `-t "IE-3"` | 7 passed (the 4 method cases, initialize with a token, both eras) |
| `-t "FU-18\|FU-19"` | 6 passed (at least 4 required) |
| Every refusal in roadmap success criterion 2 has a passing `SC2:` test asserting 401 and the challenge | yes (12 listed refusals, plus no token, hop size, non-string `sub` and IA-2) |
| Task 2: `npx vitest run test/oauth-renewal.test.ts` | 20 passed; `-t "FU-02"` runs 2 and asserts `authorize === 1`, `tokenRefresh >= 1` (exactly 2) |
| Passphrase tests (wrong, missing, reused, lockout, escaping) | pass |
| `grep -n "oauth-protected-resource" test/harness/local-as-server.ts` | nothing |
| Task 3: `npx tsx test/harness/fu02-server.ts --self-test --access-ttl 2 --max-lifetime-minutes 1` | exit 0 after about 4 s; `{"selfTest":"pass","authorize":1,"tokenCode":1,"tokenRefresh":1}` |
| Self-test stderr and stdout contain `eyJ` | no (the plan's `! grep -q "eyJ"` holds) |
| `--mcp-public-url https://example.invalid/mcp`, no `--passphrase`, `--max-lifetime-minutes 0` | prints a generated passphrase, then exits 0 at once |
| Default command, lifetime 0 | MCP endpoint on 3916, AS on 3917 |
| Usage mistakes (8 kinds) | each exits 2 with a message |
| HTTP edge suite | 205 passed (195 before the follow-ups, plus 10 new) |
| Root `npm run typecheck && npm run build && npm run test:coverage` | pass; 29 files, **1881 tests**; **statements 99.9% (2174/2176)** |
| CI floor 1.0.0 recipe | typecheck pass; **1880 passed, 1 skipped** (the expected IG-3 SDK 1.x HTTP client). Restored with `git checkout package-lock.json && npm ci` |
| Root `package.json` / `package-lock.json` | unchanged against `20d2268` |
| `packages/mcpack-oidc` gate (unchanged package) | 356 passed, statements 100% |
| Strict test-file typecheck (scratch tsconfig over `src`, `test`, the package) | the same 19 errors as at `20d2268` (14 in `test/core.test.ts`, 2 in `test/analytics-integration.test.ts`, 3 in the embeddings source through an import); the sorted error lists are identical, so there are no new errors |
| Privacy: private names, the owner handle, absolute paths | 0 on all 6 changed files, every commit message and every added line |
| Timing-sensitive files rerun (edge, identity, renewal) | 253 of 253, twice, about 10 s each; no flakes |

**`http-edge.ts` coverage:** statements 99.65%, lines 100%. The uncovered bodies are the defensive `.catch(() => res.destroy())` guards on the `request` handler (already there) and the new `checkContinue` handler. Neither can run, because the edge listener never rejects.

### Mutation checks

Each mutation was applied to the source, its tests were run with `-t`, and the source was restored from a backup.

| Area | Mutation | Result |
|---|---|---|
| CORS | no `Access-Control-Allow-Origin` on GET | 5 failed |
| CORS | `OPTIONS` not answered | 2 failed |
| CORS | `Origin` checked before the metadata path | 4 failed |
| CORS | preflight echoes the requested headers | 2 failed |
| CORS | CORS headers on every answer | 6 failed |
| 100-continue | no `checkContinue` listener (Node's automatic 100) | 6 failed |
| 100-continue | 100 sent before `authenticate` | 3 failed |
| 100-continue | 100 never sent | 1 failed |
| 413 | destroy right after the 413 (the old code) | 2 failed (**15 of 240** whole answers) |
| 413 | linger, but resume and discard the body | 3 failed (including IG-2's read bound) |
| 413 | no linger marking (Node's own `destroySoon`) | 2 failed |
| 413 | declared-length 413 destroyed at once | 1 failed |
| SC2 | core: no delegation depth limit | 9-hop test failed |
| SC2 | core: empty tenant label accepted | tenant test failed |
| SC2 | adapter: string `nbf` skipped | FU-19 test failed |
| SC2 | adapter: stale keys served | retired-key test failed |
| SC2 | adapter **and** core take the first of several audiences | RT-19 test failed (each layer alone still refuses) |
| SC2 | resolver `expectedResource` **and** core's two audience checks removed | IA-2 test failed (any one of the three alone still refuses) |
| Local AS | passphrase not single-use / no lockout / wrong passphrase accepted | 1 / 1 / 2 failed |
| Local AS | refresh reuse does not revoke the family | 1 failed |
| Local AS | PKCE verifier not checked | 1 failed |
| Local AS | no `iss` in the redirect | 3 failed (both FU-02 runs too: the SDK checks RFC 9207) |
| Local AS | refresh grant unsupported | both FU-02 runs failed |
| Local AS | access token written to the log | 3 failed |
| Local AS | tokens for any requested resource | 1 failed |

## Decisions Made

See the separate "Decisions for CTO review" message; they are also listed in `key-decisions`.

## Deviations from Plan

**1. [Lead-approved scope] Three HTTP edge follow-ups**
- These touch `src/transport/http-edge.ts` and `test/http-edge.test.ts`, outside the plan's files; the lead pre-approved both.
- One commit each (`a0f5691`, `55dfcad`, `1a64f6b`), each with tests and mutation checks.
- They change two existing assertions: `Allow: GET` on the metadata path is now `GET, OPTIONS`, and a 413 now lingers instead of being destroyed.

**2. [Rule 2] The OAuth providers persist discovery state (SEP-2352)**
- **Found during:** Task 3. The SDK client warned that it could not check that the authorization callback comes from the authorization server it discovered, because the provider kept no discovery state.
- **Fix:** Both in-memory providers now implement `saveDiscoveryState` and `discoveryState`.
  - The FU-02 server's provider got this in the Task 3 commit.
  - The precursor test's provider got it in a separate commit (`4261d99`), because that file belongs to Task 2.
- The warning is gone and the check now runs.

**3. [Additive] `startLocalAuthServer` takes a `now` option**
- Beyond the interface block: an injectable clock for token times and code expiry, so the precursor can expire tokens without waiting.
- The returned object is frozen.

**4. [Additive] Tests beyond the plan's list**
- FU-18 at HTTP level: a hop subject over 256 bytes, and a non-string `sub`.
- "Another client of the same person keeps `userKey` with its own `budgetKey`".
- A second renewal round, and the 2025-era client in the precursor.
- Local AS tests: code expiry, the refresh token bound to its client, lockout and HTML escaping.

**5. [Process] TDD**
- **Edge follow-ups:** the 413 test was run against the old code first and failed with 15 of 240. The CORS and 100-continue tests were written with the code; their mutations show they can fail.
- **Tasks 1 and 2:** they test behaviour that already existed (Task 1), or code ported from the spike before its tests (Task 2). Instead of a RED run, the mutation table above shows each test can fail, including two- and three-layer mutations where defence in depth hides a single-layer break.

**6. [Choice] FU-02 server defaults the plan left open**
- Ports 3916 (MCP) and 3917 (AS); 0 picks free ones.
- Exit codes: 0 for a normal stop or a passed self-test; 1 for a failed self-test or the lifetime ending mid-self-test; 2 for a usage or startup error.
- A passphrase given on the command line must be at least 8 characters.

**7. [Process] Shell**
- Node 22.23.3 via `PATH`, as instructed, instead of the plan's `nvm.sh` line.
- `tsx` is not a dependency. The harness runs through `npx tsx` from the npx cache, like the project's existing harness scripts. Adding it would be a new dependency.

**Total deviations:** 7. **Impact:** no change to the interfaces later plans use. `startLocalAuthServer` only gains an optional option.

## Issues Encountered

- **The two-service split (`--role as` plus `--role mcp` with public https URLs) is not exercised end to end here.** It needs a real public HTTPS deployment. `--role as` alone was started locally; `--role mcp` needs an https `--as-public-url` that it can discover.
- The strict test-file typecheck still has the 19 errors that predate this plan (listed above). They are out of scope; this plan adds none.

## User Setup Required

None for this plan. Plan 17-20 (FU-02, board-operated) uses `test/harness/fu02-server.ts`:
- **Local:** `npx tsx test/harness/fu02-server.ts`, then `claude mcp add --transport http mcpack-fu02 http://127.0.0.1:3916/mcp`.
- **Public:** add `--mcp-public-url` and `--as-public-url` (with `--role` for two services), and keep the printed passphrase for the sign-in page.

## Next Phase Readiness

- **17-17** (success criterion 1, two principals) and **17-18** (passthrough and canary) can reuse the identity-http setup pattern: a shared listener, an injected forward-only clock, tokens minted at it.
- **17-20:** the board's FU-02 server is ready, with a self-check.
- **17-21 (docs):** the README for the edge should mention metadata CORS and `Expect: 100-continue` behaviour.

## Self-Check: PASSED

- All 4 files in `files_modified` exist. The only other changes are the 2 pre-approved edge files (`git diff --name-only 20d2268..HEAD`).
- Commits `a0f5691`, `55dfcad`, `1a64f6b`, `94fa8f3`, `b38cc28`, `ffc3c12` and `4261d99` are on the local branch `feat/17-16`, which is not pushed.
- Every acceptance criterion of Tasks 1 to 3 was re-run on the final HEAD, and all pass (table above).
- Plan-level verification: `npx vitest run test/identity-http.test.ts test/oauth-renewal.test.ts` is green (48 tests), and `fu02-server.ts --self-test` exits 0.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
