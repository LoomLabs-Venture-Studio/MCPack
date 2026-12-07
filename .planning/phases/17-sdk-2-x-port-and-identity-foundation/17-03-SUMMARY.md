---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 03
subsystem: testing
tags: [identity, jwt, jwks, oidc-discovery, node-crypto, node-http, test-fixture, canary]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-01)
    provides: "Node 22.13 floor and SDK 2.x dev packages on feat/17-sdk2-port (the kit itself needs only node:crypto and node:http)"
  - phase: 16-sdk2-identity-spike
    provides: "spike/src/local-oauth.ts TestIssuer and spike/src/local-as.ts routes (approach copied, P-19 defects not)"
provides:
  - "test/support/identity-kit.ts: TestIssuer (mint, mintPairwise, forge, rotate, retire, jwks, signSegments), actChain, decodeJwt, startIssuerServer (loopback OIDC discovery + JWKS), toVerifiedToken, AUDIENCE_MCP, AUDIENCE_APPROVER, DEFAULT_ISSUER"
  - "test/support/canary.ts: newCanary, deepContains, expectNoCanary (for IE-8)"
  - "test/identity-kit.test.ts: 61 'kit:' self-tests (14 'kit: server')"
affects: [17-05, 17-06, 17-09, 17-12, 17-13, 17-15, 17-16, 17-17, 17-18, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Every test token is minted per run from in-memory keys; the repository holds no token"
    - "Attack tokens come from TestIssuer.forge(kind): one defect per kind, otherwise identical to mint()"
    - "Identity-provider behaviour (discovery, JWKS, outages, bad answers) is simulated over real loopback HTTP, not mocks"
    - "Leak checks scan the received object graph for a canary or the raw token with deepContains"

key-files:
  created:
    - test/support/identity-kit.ts
    - test/support/canary.ts
    - test/identity-kit.test.ts
  modified: []

key-decisions:
  - "jwks() returns { keys: KitJwk[] } (webcrypto.JsonWebKey plus kid, alg, use). @types/node 25's node:crypto has no top-level JsonWebKey export. KitJwk is a subtype of the planned JsonWebKey[], so callers are unaffected."
  - "toVerifiedToken mirrors the 17-06 adapter defaults: clientId from client_id then azp; scopes from scope then scp (string or array); extra.tenant only when tenantClaim is given"
  - "forge('hs256-public-key') keys the HMAC with the SPKI PEM text of the active public key (the classic RS/HS confusion secret)"
  - "forge('invalid-base64url') signs over the raw segments including the '$', so only strict character checking refuses it (Node's decoder silently drops '$')"
  - "forge('jku-header') is signed with the real key, so 'jku ignored' shows up as acceptance with no fetch; opts.header can point jku anywhere"
  - "Requests refused by setUnreachable are not counted; counts() counts requests that reached a route, on arrival"
  - "The 'slow' override never answers at all (not merely after 10 s); close() drops such connections"
  - "deepContains walks breadth-first (shortest path), visits public members before symbol-keyed internals, calls getters, and throws past 250,000 objects instead of passing silently"

patterns-established:
  - "Kit self-tests are named 'kit: …' (server ones 'kit: server …') so -t filters work"
  - "Close every startIssuerServer() in afterEach; close() is idempotent and leaves no open handles"

requirements-completed: [REQ-v2-approver-identity-groundwork, REQ-v2-oidc-adapter]

# Metrics
duration: 17min
completed: 2026-12-06
---

# Phase 17 Plan 03: Test identity kit Summary

**A test-only identity kit built only on `node:crypto` and `node:http`. It provides a `TestIssuer` that mints tokens for both endpoint audiences and forges each of the nine attack kinds, a loopback OIDC discovery and JWKS server with outage switches and bad-response switches, an adapter-shaped `toVerifiedToken`, and a canary scanner. 61 self-tests cover it, and the repository holds no recorded token.**

## Performance

- **Duration:** about 17 min
- **Started:** 2026-12-06T06:01:07Z
- **Completed:** 2026-12-06T06:18Z
- **Tasks:** 2 of 2
- **Files:** 3 created, none modified (all under `test/`)

## Accomplishments

- **Every token shape the verifier, mapping and HTTP tests need, for both audiences:**
  - valid ES256 and RS256;
  - wrong curve (`ES256-on-P384`) and weak RSA (`RS256-weak`, 1024-bit);
  - `alg: none`, and HS256 keyed with the public key;
  - bad and DER signatures, a `$` inside a segment, and two segments;
  - `crit` and `jku` headers, and oversize;
  - multi-audience, non-URL audience, and `aud`/`nbf`/`exp` set to any value or left out;
  - 8- and 9-hop `act` chains, with hops that have no issuer;
  - non-string `sub`, a missing or empty tenant, and a missing person claim.
- **Pairwise issuer (RT-03):** `mintPairwise(person, client)` gives each client a different `sub` (an HMAC with a secret held by the instance) and the same person claim.
- **Same tenant label from two issuers (RT-24):** two issuers emit the same `tid` (`tenant-1`) under different `iss`.
- **Loopback issuer server:**
  - routes per issuer, and counts discovery and JWKS fetches separately;
  - makes `subject_types_supported` configurable, and can change other discovery members for negative tests;
  - can go unreachable, for both new and pooled connections, and can delay its JWKS answers;
  - can override a route to answer with a redirect, an oversize body, non-JSON or never (per issuer and per route);
  - `close()` is idempotent and frees the port.
- **`toVerifiedToken`** returns the `AuthInfo` shape that plan 17-06 pins. `resource` is set only for a single URL audience, and `extra.claims` is a frozen copy of the payload.
- **The canary scanner `deepContains`** reaches inside:
  - nested objects and arrays;
  - Map keys and values, and Set members;
  - the bytes of Buffers, typed arrays and ArrayBuffers (only the bytes inside the view);
  - `Headers`, `URL` and `URLSearchParams`;
  - a `Request`'s headers, through prototype getters;
  - `Error` message, stack and cause;
  - class instances, including their non-enumerable and symbol keys.
  It handles cycles, and it returns the path where it found the needle.

## Exported API (Phase 18 contract, test IA-6)

Runtime exports of `test/support/identity-kit.ts` (exactly these 8): `AUDIENCE_APPROVER`, `AUDIENCE_MCP`, `DEFAULT_ISSUER`, `TestIssuer`, `actChain`, `decodeJwt`, `startIssuerServer`, `toVerifiedToken`.
Type exports: `KitKeyAlg`, `AdvertisedAlg`, `ForgeKind`, `MintOptions`, `PairwiseOptions`, `KitJwk`, `DecodedJwt`, `ActChainOptions`, `ResponseOverride`, `IssuerRoute`, `AddIssuerOptions`, `IssuerServer`, `KitVerifiedToken`, `ToVerifiedTokenOptions`.
Runtime exports of `test/support/canary.ts`: `deepContains`, `expectNoCanary`, `newCanary`.

| Name | Signature / behaviour |
|---|---|
| `AUDIENCE_MCP` | `'https://gate.test.invalid/mcp'` |
| `AUDIENCE_APPROVER` | `'https://gate.test.invalid/approver'` |
| `DEFAULT_ISSUER` | `'https://issuer.test.invalid'` |
| `TestIssuer` | `new TestIssuer({ issuer?, alg?: KitKeyAlg })`; `issuer`, `alg`, `activeKid` (mutable); `rotate({ alg? }): kid`; `retire(kid)`; `jwks(): { keys: KitJwk[] }` (copies, public members only); `mint(claims?, MintOptions?)`; `mintPairwise(person, clientId, { personClaim? = 'oid', ...MintOptions })`; `forge(kind: ForgeKind, claims?, MintOptions?)`; `signSegments(headerSeg, payloadSeg, { kid? })` |
| `mint` defaults | claims `iss, sub 'user-1', client_id 'app-a', scope 'mcp', oid 'person-1', tid 'tenant-1', aud AUDIENCE_MCP, iat, nbf, exp (+300 s), jti`; header `{ alg, typ: 'at+jwt', kid }` |
| `MintOptions` | `aud`, `nbf`, `exp` (any value; these win over the same names in `claims`), `omit` (removes any claim), `kid` (picks the signing key), `header` (applied last; an `undefined` member removes a header field), `nowSeconds`, `ttlSeconds` (may be negative) |
| `KitKeyAlg` | `'ES256' \| 'RS256' \| 'ES256-on-P384' \| 'RS256-weak'` (the last two advertise ES256 / RS256) |
| `ForgeKind` | `alg-none`, `hs256-public-key`, `bad-signature`, `der-signature` (EC keys only), `invalid-base64url`, `two-segments`, `crit-header`, `jku-header`, `oversize` (> 16 KiB) |
| `actChain(depth, { issuerless?, subjectBytes?, issuer? })` | Nested `act`, nearest actor first; hop `i` has `sub: 'agent-<i+1>'` (or exactly `subjectBytes` bytes); `undefined` for depth 0 |
| `decodeJwt(token)` | `{ header, payload, signature: Buffer, signingInput }`; throws unless there are 3 segments |
| `startIssuerServer(): Promise<IssuerServer>` | `origin`; `addIssuer(name, { alg?, subjectTypesSupported? = ['public'], discovery? })`; `counts(name)`; `setUnreachable(on)`; `setJwksDelayMs(ms)`; `setResponseOverride(name, 'redirect' \| 'oversize' \| 'not-json' \| 'slow' \| undefined, route? = 'jwks' \| 'discovery')`; `close()` |
| `toVerifiedToken(issuer, claims?, { clientId?, scopes?, tenantClaim?, ...MintOptions })` | `{ token, clientId, scopes, expiresAt?, resource?, extra: { iss, sub, act, aud, tenant?, claims (frozen) } }` |
| `newCanary()` | `canary_<32 hex>`; unchanged by URL, header or JSON encoding |
| `deepContains(value, needle)` | The path of a shortest occurrence (e.g. `$.http.req.headers.get("authorization")`), or `undefined` |
| `expectNoCanary(value, canary)` | Throws `expectNoCanary: the canary was found at <path>` |

**Recipes for later plans:**
- **17-09 IV-15**, trailing-slash issuer mismatch: `addIssuer('a', { discovery: { issuer: `${origin}/a/` } })`.
- **17-09**, discovery without subject types: `{ discovery: { subject_types_supported: undefined } }`.
- **17-09**, discovery-only failures: `setResponseOverride(name, kind, 'discovery')`.
- **17-06 IV-12**, a non-object or non-JSON payload with a valid signature: `signSegments(...)`.

## Task Commits

1. **Task 1: TestIssuer minting, forging, delegation chains and the canary helper** - `a364ba6` (test)
   - Files: `test/support/identity-kit.ts`, `test/support/canary.ts`, `test/identity-kit.test.ts`
2. **Task 2: Loopback issuer server (discovery + JWKS) and toVerifiedToken** - `e648e39` (test)
   - Files: `test/support/identity-kit.ts`, `test/identity-kit.test.ts`

**Plan metadata:** the `docs(17-03)` commit that adds this summary.

## Files Created/Modified

- `test/support/identity-kit.ts` (692 lines): the kit described above.
- `test/support/canary.ts` (212 lines): canary helpers for IE-8.
- `test/identity-kit.test.ts` (903 lines): 61 `kit:` tests.

## Verification

| Check | Result |
|---|---|
| Baseline before the plan (Node 22.23.3) | 15 files, **403 tests**, statements **99.82%** (557/558) |
| After the plan: `npm run typecheck && npm run build && npm run test:coverage` | pass; 16 files, **464 tests**, statements **99.82%** (557/558). Coverage measures `src/` only, and this plan adds no `src/` code. |
| `npx vitest run test/identity-kit.test.ts -t "kit:"` | 61 passed |
| `npx vitest run test/identity-kit.test.ts -t "kit: server"` | 14 passed: discovery, JWKS, counters, unreachable, delay, each override, 404/405, names, close |
| Hard-coded token grep `eyJ…\.…` over `test/support` and the test file | no match (exit 1) |
| `grep -n "\.invalid" test/support/identity-kit.ts` | `AUDIENCE_MCP`, `AUDIENCE_APPROVER`, `DEFAULT_ISSUER` (plus the attacker `jku` host) |
| Exports | All 6 contract names and the option types are exported (`grep -cE "^export … <name>"` = 1 each) |
| Open handles | `--reporter=hanging-process` reports nothing; the file exits in about 1 s. Stable over 8 consecutive runs. |
| Strict typecheck of the kit and its test | Clean, using a scratch tsconfig that extends the root one (`strict`, `verbatimModuleSyntax`, NodeNext) with `test/support/*.ts` and the test file included |
| Kept out of the package (T-17-03-02) | Nothing in `src/` mentions the kit; `dist/` has no kit file after `npm run build` |
| Private-terms check | 0 for all three files |

## Decisions Made

See `key-decisions` in the frontmatter. In short:
- The kit follows the 17-06 adapter's claim defaults, so mapping tests that use `toVerifiedToken` see what a real verification would return.
- Each forged token has exactly one defect, so a refusal can be attributed to one rule.
- The canary scanner fails loudly when it cannot finish, instead of passing silently.

## Deviations from Plan

**1. [Additive] API beyond the interfaces block**
- The plan allows this ("add more if needed"), and every addition is optional.
- **Additions:**
  - `DEFAULT_ISSUER` and `decodeJwt`;
  - `TestIssuer.alg` and `TestIssuer.signSegments`;
  - the `KitJwk`, `PairwiseOptions`, `ActChainOptions`, `DecodedJwt`, `AddIssuerOptions`, `ResponseOverride`, `IssuerRoute`, `KitVerifiedToken` and `ToVerifiedTokenOptions` types;
  - `AddIssuerOptions.discovery` and an optional third `route` argument on `setResponseOverride`, both for the discovery tests in 17-09 IV-15;
  - `ToVerifiedTokenOptions.tenantClaim`, and the `azp`/`scp` fallbacks in `toVerifiedToken`, for parity with the adapter.
- **Why:** later plans need these, according to their own behaviour lists (17-06 IV-12, 17-09 IV-13/IV-15, 17-05 IM tests).

**2. [Type] `jwks()` returns `{ keys: KitJwk[] }` instead of `{ keys: JsonWebKey[] }`**
- **Issue:** `@types/node` 25 exports no top-level `JsonWebKey` from `node:crypto` (only `webcrypto.JsonWebKey`, which has no `kid`).
- **Fix:** `KitJwk = webcrypto.JsonWebKey & { kid: string; alg: 'ES256' | 'RS256'; use: 'sig' }`. It is a subtype, so code written against `JsonWebKey[]` still compiles.

**3. [Process] One commit per task, not separate RED/GREEN commits**
- The lead's instruction was one commit per plan task in the plan's `test(17-03): …` format.
- Tests were written before the code in both tasks. For Task 2, the RED run was observed: 19 new tests failed before the implementation. For Task 1, the test file was written first, but its first run came after the module existed.

**Total deviations:** 3 (1 additive API, 1 type refinement, 1 commit-granularity note). **Impact:** none on the contract. Every interface-block name and signature is present and works as specified.

## Issues Encountered

- **Node 22 behaviour the scanner has to handle:** `Error.stack` is an own *accessor* property, and `Request#headers` is a *prototype* getter. A scanner that read only data properties would miss a token in either place. `deepContains` therefore calls own getters and prototype getters (in a try/catch). Plan 17-18 depends on this.
- **What `deepContains` cannot see:** closures, `#private` fields, WeakMap/WeakSet/WeakRef contents, and Promise results. 17-18's IE-8 test should capture what a receiver actually gets (arguments, `ctx`, the request, `_meta`), not objects that hide state that way.
- **The kit is not covered by any committed typecheck.** The root `npm run typecheck` (`include: ["src"]`) does not check test files, and neither will the adapter package's copied tsconfig (it excludes `test`). I typechecked the kit with a scratch config, and it is clean. A `tsconfig.test.json` would be a CI change, so this plan leaves it out.
- **Requirements:** `REQ-v2-approver-identity-groundwork` and `REQ-v2-oidc-adapter` are copied into `requirements-completed` as GSD requires. Plan 17-03 delivers only the test-kit part of each, and other plans also own them. `REQUIREMENTS.md`, `STATE.md` and `ROADMAP.md` were not touched, as the lead instructed; the integrator updates them after the wave.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-05** (mapping) can build inputs with `toVerifiedToken` and `actChain`, and check IM-7 with `deepContains`.
- **17-06** (JWS core) can forge every IV-1 to IV-9 and IV-12 case with `mint`, `forge` and `signSegments`.
- **17-09** (JWKS and discovery) has the loopback server with counters, delay, outage and override switches.
- **17-12, 17-16 and 17-18** have both audiences, the pairwise issuer, two namespaces, rotation and the canary.
- **IA-6 (17-12):** this summary lists the exact runtime export list. Assert with `arrayContaining` if more exports may be added later.

## Self-Check: PASSED

- `test/support/identity-kit.ts`, `test/support/canary.ts` and `test/identity-kit.test.ts` exist.
- Commits `a364ba6` and `e648e39` are on `feat/17-03` (`git log --oneline --grep 17-03`).
- Every acceptance criterion in both tasks was re-run after Task 2, and all pass (table above).
- The plan-level verification passes: `npx vitest run test/identity-kit.test.ts` is green, and no hard-coded tokens exist.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
