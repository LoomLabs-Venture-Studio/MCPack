---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 09
subsystem: auth
tags: [oidc, jwks, discovery, oauth, bearer-token, node-fetch, single-flight, sibling-package]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-06)
    provides: "verifyJws, checkKeyForAlg, JwsAlgorithm, IssuerVerifyConfig, the RFC 7515 typ matching, the fixed refusal texts"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-03)
    provides: "startIssuerServer (loopback discovery + JWKS with counters, delay, outage and override switches), TestIssuer.rotate/retire/mint"
provides:
  - "JwksCache (src/jwks.ts): single flight, minimum refetch interval (also after failures), maximum key age (never serves stale keys), hardened fetch, key filtering, one diagnostic line per failed refresh"
  - "fetchJson / isAllowedUrl (src/jwks.ts): the shared hardened fetch and URL rule"
  - "fetchIssuerMetadata / DiscoveryError (src/discovery.ts): OIDC discovery with exact issuer equality"
  - "createOidcVerifier (src/index.ts): option validation with bounds at creation, discovery per issuer, OidcVerifier { verifyAccessToken, metadata (read-only Map), fetchCounts }"
  - "README: usage with createMCPackServer's identity option, options table with bounds, typ rules, Entra ID note, rules, error texts, diagnostics, AuthInfo contract for third-party verifiers"
affects: [17-12, 17-13, 17-15, 17-16, 17-17, 17-18, 17-21, 17-22]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Single flight plus a minimum interval started by every fetch attempt (success or failure)"
    - "Hard timeout = AbortSignal.timeout on the fetch and body, raced against a deadline promise so it holds even when fetch ignores the signal"
    - "Every option validated and copied at creation; a bad one throws 'MCPack: createOidcVerifier <option> must be …'"
    - "Diagnostics name only configured values, a failure class and a fixed outcome; never response content, tokens or claims"
    - "Read-only Map subclass (set/delete/clear throw) so the result still passes core's instanceof Map check"

key-files:
  created:
    - packages/mcpack-oidc/src/jwks.ts
    - packages/mcpack-oidc/src/discovery.ts
    - packages/mcpack-oidc/test/jwks.test.ts
    - packages/mcpack-oidc/test/discovery.test.ts
    - packages/mcpack-oidc/test/verifier.test.ts
  modified:
    - packages/mcpack-oidc/src/index.ts
    - packages/mcpack-oidc/README.md

key-decisions:
  - "Bounds at creation: clock skew 0-300 s, RSA modulus at most 8192 bits (at JWKS import), timeout 100 ms-30 s, refetch interval 1 s-24 h and at most the key age, key age 1 s-24 h, response 1 KiB-1 MiB, token 1-64 KiB"
  - "Keys past the maximum age are never served, even when the refresh fails (fail closed during a long JWKS outage)"
  - "A failed fetch starts the refetch interval too, so an outage can't become a storm"
  - "JWKs with private members, kty other than EC/RSA/OKP, use other than sig, or key_ops without verify are dropped; a kid with two fitting keys is ambiguous and refused"
  - "A discovery issuer mismatch always rejects creation, even with a configured jwksUri"
  - "Unknown option names are refused"

patterns-established:
  - "Adapter fetch tests use the kit's loopback server for real HTTP behaviour and an injected fetch returning crafted Responses for byte-level cases"
  - "Mutation check per guarded rule (23 mutations recorded below)"

requirements-completed: [REQ-v2-oidc-adapter, FU-19]

# Metrics
duration: 14min
completed: 2026-12-06
---

# Phase 17 Plan 09: JWKS cache, OIDC discovery and createOidcVerifier Summary

**`@llvs/mcpack-oidc` is complete. `createOidcVerifier` checks every option against fixed bounds at creation and throws at startup. It runs OIDC discovery once per issuer, with exact issuer equality, and verifies tokens through `verifyJws` with one key cache per issuer. 50 concurrent unknown kids cause exactly one JWKS fetch. Keys past their maximum age are never served. Every discovery and JWKS fetch is HTTPS-only, refuses redirects, has a hard timeout covering the body and a size cap, and requires JSON. Each failed refresh logs one line with only fixed facts. 352 package tests pass at 100% statements, and 23 deliberate breakages are each caught.**

## Performance

- **Duration:** about 14 min
- **Started:** 2026-12-06T16:28Z
- **Completed:** 2026-12-06T16:42Z
- **Tasks:** 2 of 2
- **Files:** 5 created, 2 modified (all under `packages/mcpack-oidc/`)

## Accomplishments

- **`JwksCache` (Task 1)**
  - **No refetch storm (TM-05, P-19).** Concurrent misses share one in-flight fetch. Every fetch, successful or failed, starts `minRefetchIntervalMs`, during which an unknown `kid` is refused without fetching.
  - **No stale keys.** Keys loaded more than `maxAgeMs` ago are never served. A stale key set refreshes under the same gate, and if that refresh fails the token is refused.
  - **Key filtering.** A JWK is kept only if all of these hold:
    - it has a non-empty `kid` and `kty` EC, RSA or OKP (never `oct`);
    - it has no private members (`d`, `p`, `q`, `dp`, `dq`, `qi`, `oth`, `k`);
    - `use` is absent or `sig`, `key_ops` (if present) includes `verify`, and `alg` (if present) is allowlisted;
    - Node can import it, and any RSA modulus is at most 8192 bits;
    - `checkKeyForAlg` passes for an allowed algorithm.
    At lookup, the JWK's `alg` must also match the token's, and a `kid` with two fitting keys is refused as ambiguous.
  - **`fetchJson`**, shared with discovery:
    - `redirect: 'error'`, plus a check of `response.redirected` for an injected fetch that follows redirects anyway;
    - a hard timeout: `AbortSignal.timeout` on the fetch and the body, raced against a deadline, so it holds even when `fetch` ignores the signal;
    - status 200 only, a JSON media type (`application/json` or `application/*+json`), a `Content-Length` check before reading, a byte cap while streaming, strict UTF-8 and JSON.
  - **`keyFor` never throws.** Each failed refresh logs one `console.warn` line naming the configured issuer, the failure class and the fetch outcome (a fixed text, possibly with a status, a size or a time).
- **Discovery (Task 2).** `fetchIssuerMetadata` uses the same hardening. It requires `issuer` to equal the configured issuer exactly (a trailing slash or a case change is a mismatch) and an allowed `jwks_uri`. It returns `subject_types_supported` when that is a string list. One terminating `/` of the issuer is removed before the well-known path is appended.
- **`createOidcVerifier` (Task 2)**
  - Validates and copies every option before any request (the CTO requirement), and refuses unknown option names.
  - Runs discovery per issuer in parallel:
    - a mismatch always rejects creation;
    - another failure with a configured `jwksUri` logs one line and continues without subject-type metadata;
    - without a `jwksUri`, it rejects with a `DiscoveryError` naming the issuer.
  - Builds one cache per issuer and returns a frozen verifier: `verifyAccessToken` (calls `verifyJws`), `metadata` (a read-only `Map` that passes core's `instanceof Map` check), and `fetchCounts()`.
  - Defaults: `typ` `['at+jwt', 'JWT']`, client ID claims `client_id`/`azp`, scope claims `scope`/`scp`, algorithms ES256 and RS256.
- **README (Task 2).** Covers:
  - usage with `createMCPackServer({ identity: { issuers, resources, verifier } })` (the option arrives in 17-13);
  - the options table with defaults and bounds;
  - the CTO-required `typ` section: a token with no `typ` is refused, so identity providers that omit it won't work, and the default list is compared as RFC 7515 media types;
  - the Entra ID note, per D-17-39 item 2 and the plan's wording;
  - the rules, the 12 refusal texts, the diagnostic line, and the `AuthInfo` contract for third-party verifiers, matching what core's mapping reads.

## Task Commits

1. **Task 1: JwksCache with single flight, minimum interval, max age and hardened fetch (IV-10, IV-11, IV-13, FU-19)** - `b408f48` (feat)
   - Files: `src/jwks.ts`, `test/jwks.test.ts`
2. **Task 2: Discovery, createOidcVerifier and README (IV-15, end to end)** - `0214fec` (feat)
   - Files: `src/discovery.ts`, `src/index.ts`, `README.md`, `test/discovery.test.ts`, `test/verifier.test.ts`

**Plan metadata:** the `docs(17-09)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched.

## Files Created/Modified

All under `packages/mcpack-oidc/`:
- `src/jwks.ts` (391 lines): `JwksCache`, `fetchJson`, `isAllowedUrl`, `MAX_RSA_BITS`.
- `src/discovery.ts` (107 lines): `fetchIssuerMetadata`, `DiscoveryError`, `discoveryUrl`.
- `src/index.ts` (431 lines): `createOidcVerifier` and the public types. It still re-exports `verifyJws`, `checkKeyForAlg` and the 17-06 types.
- `README.md` (148 lines).
- `test/jwks.test.ts` (78 tests), `test/discovery.test.ts` (25 tests), `test/verifier.test.ts` (91 tests). `test/jws.test.ts` is unchanged (158 tests).

## Verification

| Check | Result |
|---|---|
| Package typecheck / build | pass / pass. `dist` exports exactly `checkKeyForAlg`, `createOidcVerifier`, `verifyJws` |
| Package tests | **352 passed** (jws 158, jwks 78, discovery 25, verifier 91). Stable over 5 consecutive runs (about 0.9 s each); no flakes seen |
| Package coverage (config: `index.ts` excluded) | **Statements 100% (357/357)**, branches 99.01%, functions 100%, lines 100% |
| Package coverage with `index.ts` included (CLI override) | **Statements 100% (502/502)**; per file: discovery 26/26, index 145/145, jwks 175/175, jws 156/156; branches 99.28% |
| `-t "FU-19"` | **8 passed**: 5 storm tests in jwks, 1 end to end in verifier, and 17-06's string `nbf` and non-URL `aud` |
| Passing tests per ID | IV-10: 5, IV-11: 5, IV-13: 68, IV-15: 32, `verifier:` 84 |
| IV-10 asserts `counts('a').jwks === 1` after 50 concurrent misses | yes (both the same-kid and the random-kid tests, plus the end-to-end test) |
| `grep -n "redirect: 'error'" src/jwks.ts` | line 122 (the fetch option) |
| `grep -n "export async function createOidcVerifier" src/index.ts` | line 357 |
| `grep -n "Entra" README.md` | 3 hits |
| No `dependencies` in the package manifest | pass |
| Strict typecheck of every package test file and the kit | clean (scratch tsconfig; nothing committed checks `test/`) |
| Root `npm run typecheck && npm run build && npm run test:coverage` | pass; 21 files, **1198 tests**; **statements 99.93% (1431/1432)**; no package test in the root run |
| CI "core vs SDK floor 1.0.0" | typecheck pass; **1197 passed, 1 skipped**. The skip is the existing `it.skipIf` in `test/http-edge.test.ts` (17-08's IG-3 SDK 1.x HTTP client, absent in SDK 1.0.0), not this plan. Restored with `git checkout package-lock.json && npm ci` (0 paths changed; SDK 1.32.2 back) |
| Root `package.json` / `package-lock.json` | **unchanged** against `11702ab` |
| Private-terms check | 0 for all 7 changed files and both commit messages (see Deviations 4) |
| Absolute paths, `console.log`, recorded tokens | none |

### Mutation check

Each mutation was applied to `src/` with a script that confirms its target text exists. The tests guarding the rule were then run with `-t`, and `src/` was restored with `git checkout`.

| Mutation | `-t` | Result |
|---|---|---|
| **Refetch limit:** no single flight (each miss starts its own fetch) | FU-19 | 4 failed, including both "50 concurrent → 1 fetch" tests and the end-to-end one |
| **Refetch limit:** no minimum interval | FU-19 | 3 failed |
| **Refetch limit:** interval started only by a successful fetch | FU-19 | 1 failed (outage → storm) |
| **Redirect:** `redirect: 'follow'` | redirect | 3 failed (both real-redirect tests and the fetch-options test; the `response.redirected` check still refused the key) |
| **Redirect:** `follow` and no `response.redirected` check | redirect | 4 failed |
| **Redirect:** no `response.redirected` check | redirect | 1 failed |
| **Size cap:** no streaming cap | size cap | 2 failed |
| **Size cap:** no `Content-Length` check | Content-Length | 1 failed (the body was pulled) |
| **Timeout:** no deadline race | timeout | 2 failed (fetch ignoring the signal; stalled body) |
| **Timeout:** no abort signal on the fetch | timeout | 1 failed |
| **Timeout:** neither | timeout | 5 failed (including the kit's never-answering JWKS and discovery) |
| **Issuer equality:** no check | issuer | 4 failed |
| **Issuer equality:** trailing slash normalised | trailing slash | 1 failed |
| **Issuer equality:** mismatch tolerated when `jwksUri` is configured | names another issuer | 1 failed |
| Serve stale keys when the refresh fails | IV-11 | 1 failed |
| No 8192-bit RSA cap | 8192 | 1 failed |
| Accept JWKs with private members | private key members | 1 failed |
| Accept `use: "enc"` keys | `use "enc"` | 1 failed |
| `http:` allowed on any host | http: | 9 failed |
| Skew bound 3600 instead of 300 | clockSkewSeconds | 1 failed |
| Unknown options ignored | unknown | 1 failed |
| JSON media type not required | IV-13 | 2 failed |
| Ambiguous `kid`: first key wins | ambiguous | 1 failed |

## Decisions for CTO review

1. **Bounds** (the CTO set the clock skew to at most 300 s and the RSA modulus to at most 8192 bits; the rest are mine):
   - `timeoutMs` 100 ms to 30 s (default 5 s). The edge has no timeout of its own while it authenticates (17-08 decision 3), so this caps how long a request can wait for keys. The 100 ms floor stops a typo from failing every fetch.
   - `maxResponseBytes` 1 KiB to 1 MiB (default 64 KiB). Real JWKS and discovery documents are a few KiB; the cap bounds memory per fetch.
   - `maxTokenBytes` 1 to 64 KiB (default 16 KiB). Node's default header limit is 16 KiB anyway.
   - `minRefetchIntervalMs` 1 s to 24 h, and at most `maxKeyAgeMs`. Zero would bring the storm back. An interval longer than the key age would leave gaps where stale keys can't be refreshed.
   - `maxKeyAgeMs` 1 s to 24 h, so a retired key always disappears within a bounded time.
   - **The 8192-bit RSA cap is applied at JWKS import** (`jwks.ts`), because `jws.ts` is outside this plan's files. `checkKeyForAlg` itself still has no upper bound, so `verifyJws` used directly with another `keyFor` is not capped. Adding the cap to `checkKeyForAlg` would be a small follow-up.
   - The RSA public exponent is not bounded. Keys only come from a trusted issuer's key set.
2. **Stale keys are never served, even when the refresh fails.** A JWKS outage longer than `maxKeyAgeMs` (default 10 min) refuses every token from that issuer until the key set is reachable again. jose behaves the same way.
3. **A failed fetch also starts the refetch interval**, so a failing issuer gets at most one fetch per interval.
4. **Key filtering stricter than the plan:**
   - JWKs carrying private members are refused (a published private key means anyone can sign);
   - `kty` is an allowlist (EC, RSA, OKP);
   - `key_ops` must include `verify` when present;
   - a `kid` with two keys that both fit the algorithm is refused as ambiguous.
5. **Response checks:** status 200 only; a JSON media type is required (`application/json` or `application/*+json`, parameters allowed); strict UTF-8; a BOM is refused.
6. **Discovery:**
   - An issuer mismatch always rejects creation, even with a configured `jwksUri`, because it signals an issuer mix-up.
   - A malformed `subject_types_supported` is treated as absent, not as a startup error. Core then refuses `sub` as a person claim for that issuer and allows others.
   - A discovery document without a valid `jwks_uri` counts as a failed discovery, even when `jwksUri` is configured. With a configured `jwksUri` that means a log line and no metadata.
7. **Unknown option names are refused** at both levels (top level and per issuer).
8. **Audiences and issuers:** `https:` (loopback `http:` only with `allowInsecureLocalhost`), with no query, fragment or credentials. This matches core's `checkUrl` for resources.
9. **What is logged:**
   - one line per failed key set refresh, so at most one per `minRefetchIntervalMs` per issuer;
   - one line per discovery fallback at creation;
   - nothing for unknown kids refused inside the interval, because that is attacker-driven and would flood the log;
   - never the `jwks_uri`, which may come from a discovery response.
   The "redirect refused" label depends on undici's error cause mentioning "redirect". If that changes, the log says "request failed" instead; the refusal is the same either way.
10. **Public API kept small:** the package entry exports `createOidcVerifier`, `verifyJws`, `checkKeyForAlg` and the types. `JwksCache`, `fetchJson`, `fetchIssuerMetadata` and `DiscoveryError` are exported from their modules but not from the entry. The plan's contracts name them; later plans use `createOidcVerifier`.
11. **No key set fetch at creation**, as the plan requires. A key set URL that is valid but wrong (for example one that answers 404) therefore shows up only on first use, as `unknown signing key` plus a log line. Option validation can't catch that without making startup depend on the identity provider. An opt-in warm-up at creation would be a small addition if you want it.
12. **`index.ts` now holds the factory, but the package's `vitest.config.ts` (17-06) excludes `index.ts` from coverage.** I measured it separately (100%), because changing the config is outside this plan's files. Either the config's exclusion should be removed, or the factory moved to its own module, in a later plan.

## Deviations from Plan

**1. [CTO requirements] Beyond the plan's text**
- Option validation with bounds at creation; the diagnostic lines; the README's `typ` section; a hard timeout that holds even when `fetch` ignores the signal; no runtime dependencies.
- All are in the Task 2 commit (validation, README) or the Task 1 commit (diagnostics, timeout).

**2. [Additive] API beyond the interfaces block**
- `JwksCacheOptions.issuer`, a label for diagnostics.
- `fetchJson`, `isAllowedUrl`, `MAX_RSA_BITS`, `FetchFailure`, `FetchJsonResult` and `FetchJsonOptions` from `jwks.ts`.
- `DiscoveryError`, `discoveryUrl`, `IssuerMetadata` and `FetchIssuerMetadataOptions` from `discovery.ts`.
- The `OidcIssuerMetadata` type from `index.ts`.
- `fetchIssuerMetadata` takes its options as specified and throws `DiscoveryError` instead of returning partial results.

**3. [Coverage measurement] `index.ts` is excluded by the 17-06 coverage config**
- Measured with `--coverage.exclude` overridden: 145/145 statements (decision 12).

**4. [Private terms] An identifier hit the private-terms list**
- **Found during:** Task 1, before its commit.
- **Issue:** The check matches case-insensitive substrings, and the name of a JWK helper derived from Node's "import a key" step contained a term.
- **Fix:** Renamed the helpers to `toSigningKey` and `readKeySet`. Every file and message now scores 0.

**5. [Process] Task 2 commit message corrected**
- The first message said "96 verifier" tests; the real number is 91.
- I amended the message of that local, unpushed commit (`0a9dc12` → `0214fec`). `git diff 0a9dc12 0214fec` is empty, so no content changed.

**6. [Process] TDD**
- **Task 1:** RED was observed against a stub shaped like the prototype (every miss fetches, no hardening): 51 of 73 tests failed, including all five IV-10 storm tests. The real cache then passed all of them.
- **Verifier tests:** RED was observed: `createOidcVerifier is not a function`.
- **Discovery tests:** written before `discovery.ts`, but their first run came after it existed.
- **Coverage-driven additions:** tests for a body stream that errors, a body aborted by the signal, failing `cancel()` calls, an empty body, and an unnamed cache. These closed the last uncovered statements. Each is a real path.

**7. [Process] Shell**
- Node 22.23.3 via `PATH`, as the lead instructed, instead of the plan's `nvm.sh` line.

**Total deviations:** 7 (1 CTO-requirement set, 1 additive, 1 measurement, 1 private-terms rename, 3 process). **Impact:** none on the contracts later plans use.

## Issues Encountered

- **Nothing committed typechecks `packages/mcpack-oidc/test/`** (carried from 17-06). The three new test files typecheck clean under a strict scratch config.
- **No CI job runs the package yet** (carried from 17-06; likely 17-21).
- The README's usage shows `createMCPackServer({ identity })`, which plan 17-13 adds. The package is marked unreleased.
- **Flakes:** none seen (QA was reported to be load-testing on this machine). The timing tests use 100 to 150 ms timeouts with a 2 s ceiling.
- **Requirements:** `REQ-v2-oidc-adapter` and `FU-19` are copied into `requirements-completed` as GSD requires. With 17-06 and this plan, the adapter and all three FU-19 regressions are in place. `REQUIREMENTS.md` was not touched.

## User Setup Required

None. No external service configuration is required.

## Next Phase Readiness

- **17-12, 17-13, 17-15, 17-16, 17-17, 17-18** can call `createOidcVerifier({ issuers: [{ issuer, audiences }], allowInsecureLocalhost: true, now })` against `startIssuerServer` and pass the result as `identity.verifier`. `verifier.metadata` is a `Map`, so core's `readMetadata` accepts it.
- With an injected `now`, tokens checked through the SDK's `verifyBearerToken` still have their expiry checked against the wall clock (research Pitfall 8). Mint those tokens near real time.
- Bounds that later plans' tests must respect:
  - `timeoutMs` at least 100;
  - `minRefetchIntervalMs` at least 1000;
  - `maxResponseBytes` and `maxTokenBytes` at least 1024.

## Self-Check: PASSED

- All 7 files in `files_modified` exist. No other file changed (`git diff --name-only 11702ab..HEAD`, plus this summary).
- Commits `b408f48` and `0214fec` are on the local branch `feat/17-09`, which is not pushed.
- Every Task 1 and Task 2 acceptance criterion was re-run on the final HEAD, and all pass (table above).
- The plan-level verification passes: `npm --prefix packages/mcpack-oidc run test:coverage` is green, and `-t FU-19` selects 8 tests (at least 3 required).

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
