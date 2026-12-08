---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 06
subsystem: auth
tags: [oidc, jwks, jws, jwt, node-crypto, oauth, bearer-token, sibling-package]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-01)
    provides: "Board ruling on dependencies (server ^2.4.0 peer; the adapter gets no runtime dependency, jose not approved); Node 22.13 floor; SDK 2.x dev packages in the root node_modules"
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-03)
    provides: "test/support/identity-kit.ts (TestIssuer mint/forge/signSegments, actChain, decodeJwt, AUDIENCE_*) and test/support/canary.ts (newCanary)"
provides:
  - "packages/mcpack-oidc: @llvs/mcpack-oidc 2.0.0-dev.0 scaffold (no dependencies; peer @modelcontextprotocol/server ^2.4.0; own vitest config with a 99% statement floor)"
  - "verifyJws(token, opts): Promise<AuthInfo> with the D-17-13 / D-17-38 rules"
  - "checkKeyForAlg(key, alg): key type, curve and size bound to ES256/ES384/RS256/PS256/EdDSA"
  - "Types JwsAlgorithm, IssuerVerifyConfig, JwsVerifyOptions"
  - "test/jws.test.ts: 158 tests covering IV-1..IV-9 and IV-12, FU-19 (string nbf, non-URL aud), RT-19 (multi-audience)"
affects: [17-09, 17-05, 17-12, 17-16, 17-18, 17-21, 17-22]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Every refusal throws OAuthError(invalid_token) with a text from a fixed set; an outer catch turns any unexpected error into the same clean refusal"
    - "Each comparison accepts only when it is positively true, so NaN or a wrong type refuses"
    - "Claims and header members are read as own properties only"
    - "Strict decoding before trust: base64url alphabet + canonical round trip, fatal UTF-8, JSON object"
    - "Options that could weaken a check (skew, size cap, clock, list shapes) are validated on every call and refuse when invalid"

key-files:
  created:
    - packages/mcpack-oidc/package.json
    - packages/mcpack-oidc/tsconfig.json
    - packages/mcpack-oidc/vitest.config.ts
    - packages/mcpack-oidc/.gitignore
    - packages/mcpack-oidc/LICENSE
    - packages/mcpack-oidc/README.md
    - packages/mcpack-oidc/src/index.ts
    - packages/mcpack-oidc/src/jws.ts
    - packages/mcpack-oidc/test/jws.test.ts
  modified: []

key-decisions:
  - "Refusal texts: malformed token, unsupported algorithm, unsupported token type, untrusted issuer, unknown signing key, signing key does not fit the algorithm, invalid signature, token expired, token not yet valid, invalid claims, invalid audience, token verification failed"
  - "alg must be in both the fixed supported set and the configured list, so listing none or HS256 in the configuration has no effect"
  - "Base64url must be canonical (re-encodes to the same text), not only within the alphabet"
  - "typ is compared as an RFC 7515 media type (application/ implied when there is no '/', ASCII case ignored, otherwise exact); a missing or non-string typ is refused (CTO review fix)"
  - "iat beyond the skew in the future is refused (token not yet valid)"
  - "The first configured clientId/scope claim present must have the right type, otherwise the token is refused (no fall-through)"
  - "RS256 requires an 'rsa' key; RSA-PSS keys are accepted for PS256 only. Private KeyObjects are refused"
  - "Invalid verifier options and unexpected errors refuse with 'token verification failed' (401), never a raw error (500)"

patterns-established:
  - "Adapter tests import the identity kit by relative path (../../../test/support/identity-kit.js) and inject now(); no wall-clock dependence"
  - "Mutation check: each guarded rule is broken on purpose and its tests must fail (32 mutations recorded below)"

requirements-completed: [REQ-v2-oidc-adapter, FU-19]

# Metrics
duration: 19min
completed: 2026-12-06
---

# Phase 17 Plan 06: OIDC adapter package and JWS verification core Summary

**`@llvs/mcpack-oidc` now exists as a sibling package with no runtime dependencies. Its `verifyJws` refuses `alg: none`, HMAC key confusion, wrong-curve and weak keys, wrong-length signatures, non-canonical base64url, another issuer, expired tokens, a string `nbf`, multi-audience and non-URL audiences, each with `OAuthError(invalid_token)` and a fixed message. 158 tests pass at 100% statement coverage, and 32 deliberate code breakages are each caught. After the CTO review, `typ` is compared as an RFC 7515 media type.**

## Performance

- **Duration:** about 19 min
- **Started:** 2026-12-06T07:16Z
- **Completed:** 2026-12-06T07:35Z
- **Tasks:** 2 of 2
- **Files:** 9 created, none modified (all under `packages/mcpack-oidc/`)

## Accomplishments

- **Package scaffold (Task 1).**
  - `@llvs/mcpack-oidc` `2.0.0-dev.0`, `engines.node >=22.13.0`, and the same scripts as the embeddings package.
  - `@modelcontextprotocol/server ^2.4.0` is its only peer dependency, so a refusal is the same `OAuthError` class the core edge checks. There is no `dependencies` block.
  - Dev dependencies are the root's tool versions (`@types/node ^25.5.0`, `@vitest/coverage-v8 ^4.1.0`, `typescript ~5.8.3`, `vitest ^4.1.0`) plus the server peer.
  - Its own `vitest.config.ts` keeps vitest from loading the root config, with a 99% statement floor.
  - `tsconfig.json` and `LICENSE` are copied unchanged. The README lists every D-17-13 / D-17-38 rule.
- **`verifyJws` (Task 2).** It follows the research Q5 checklist in the plan's order:
  1. Size cap.
  2. Three segments, each strict, canonical base64url.
  3. Header: a strict UTF-8 JSON object; an allowlisted asymmetric `alg`; a non-empty string `kid`; no `crit`. `jku`, `x5u`, `jwk` and `x5c` are never read.
  4. Payload: a JSON object.
  5. Exact `iss` among the trusted issuers, then `typ` in that issuer's list, compared as an RFC 7515 media type.
  6. `keyFor(iss, kid, alg)`, then `checkKeyForAlg`, then the exact signature length, then `crypto.verify`: P1363 ECDSA, PKCS#1 v1.5, PSS with a 32-byte salt, and Ed25519.
  7. Numeric `exp` (required), `nbf` and `iat`, checked against the injected clock with the skew.
  8. Exactly one audience: a URL (`URL.canParse` before `new URL`) that the issuer's configuration lists.
- **The `AuthInfo` contract** matches plan 17-06's interface block and the kit's `toVerifiedToken`:
  - `token`, `clientId` (first of `clientIdClaims`, else `''`), `scopes` (a space-separated string or an array of strings), `expiresAt` (`exp`) and `resource` (`new URL(aud)`);
  - `extra`: `{ iss, sub, act, aud (raw), tenant (only when tenantClaim is configured), claims (a frozen shallow copy) }`.

## Task Commits

1. **Task 1: Package scaffold for @llvs/mcpack-oidc** - `41e22d3` (feat)
   - Files: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `LICENSE`, `README.md`, `src/index.ts`
2. **Task 2: verifyJws with the D-17-13 / D-17-38 rules** - `01594c6` (feat)
   - Files: `src/jws.ts`, `src/index.ts`, `test/jws.test.ts`

3. **CTO review fix: compare `typ` as an RFC 7515 media type** - `c9d468e` (fix)
   - Files: `src/jws.ts`, `test/jws.test.ts`, `README.md`

**Plan metadata:** `1813ac4` adds this summary, and the `docs(17-06)` commit after `c9d468e` updates it for the review. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are not touched (the CTO integrates).

## Files Created

All paths are under `packages/mcpack-oidc/`.
- `package.json`: the manifest described above.
- `tsconfig.json`, `LICENSE`: copies of the embeddings package's files.
- `vitest.config.ts`: tests in `test/**/*.test.ts`; v8 coverage of `src/**/*.ts`, excluding `src/index.ts`; statements 99.
- `.gitignore`: `node_modules/`, `dist/`, `coverage/`, `*.log`.
- `README.md`: purpose, "Unreleased (Phase 17)" status, install line, and the rules.
- `src/index.ts`: re-exports `verifyJws`, `checkKeyForAlg` and the types `JwsAlgorithm`, `IssuerVerifyConfig`, `JwsVerifyOptions`.
- `src/jws.ts` (400 lines): the verifier.
- `test/jws.test.ts` (1131 lines): 158 tests.

## Verification

| Check | Result |
|---|---|
| Task 1 verify | `manifest ok`; `npm --prefix packages/mcpack-oidc run typecheck` passes |
| `grep -q "statements: 99" packages/mcpack-oidc/vitest.config.ts` | pass |
| `git check-ignore packages/mcpack-oidc/dist` | pass (once `dist/` exists; see Deviations 3) |
| Package typecheck / build | pass / pass (`dist` exports exactly `checkKeyForAlg`, `verifyJws`) |
| Package tests | **158 passed** (stable over repeated runs) |
| Package coverage (`jws.ts`) | **Statements 100% (156/156)**, Branches 98.63% (144/146), Functions 100% (20/20), Lines 100% (121/121) |
| `-t "FU-19"` | 2 passed (string `nbf`; non-URL `aud`) |
| `-t "RT-19"` | 1 passed (multi-audience) |
| Passing tests per ID | IV-1: 8, IV-2: 22, IV-3: 10, IV-4: 6, IV-5: 17, IV-6: 9, IV-7: 12, IV-8: 11, IV-9: 14, IV-12: 30 (plus 19 `options:` tests) |
| `grep -n "new URL(" src/jws.ts` | one hit, line 381, directly after the `URL.canParse` check on line 380 |
| Strict typecheck of the test file and the kit | clean (scratch tsconfig that extends the package one; nothing committed checks `test/`) |
| Root `npm run typecheck && npm run build && npm run test:coverage` | pass; 19 files, **792 tests**; **statements 99.88% (882/883)**; the root run includes no package test |
| CI "core vs SDK floor 1.0.0" (`npm install --no-save @modelcontextprotocol/sdk@1.0.0`, typecheck, `npm test`) | typecheck pass; **792/792 tests pass**. Restored with `git checkout package-lock.json && npm ci` (0 paths changed; SDK back at 1.32.2) |
| Root `package.json` / `package-lock.json` | **unchanged** (`git diff --quiet origin/feat/17-sdk2-port`). The root has no workspaces and nothing was installed in the package directory |
| Private-terms check | 0 for all 9 files and both commit messages |
| Hard-coded tokens, absolute paths, `console.*` | none |

**Uncovered branches (2):** the `?? {}` and `?? 0` fallbacks for `KeyObject.asymmetricKeyDetails`. Node always fills that in on public asymmetric keys, but its type marks it optional.

### Tests that can fail (mutation check)

Each mutation below broke `src/jws.ts` in a scratch copy of the code. The tests guarding that rule were then run with `-t`, and the file was restored with `git checkout`. Every mutation was confirmed to apply.

| Mutation (what the code was changed to do) | `-t` | Result |
|---|---|---|
| Accept HS256, HMAC keyed with the key's SPKI PEM (classic confusion) | IV-4 | 2 failed (HS256 with ES256 and RS256 public keys) |
| Accept `alg: none` with any signature | IV-3 | 1 failed |
| Ignore the configured algorithm allowlist | IV-2 | 5 failed |
| Take the first of several audiences (prototype P-19/RT-19 defect) | RT-19 | 1 failed |
| Drop `URL.canParse` (the outer catch still makes it a refusal, but with the wrong text) | FU-19 | 1 failed |
| Drop `URL.canParse` and the outer catch (raw `TypeError`) | FU-19 | 1 failed |
| Skip a non-number `nbf` (prototype defect) | FU-19 | 1 failed |
| No curve binding for ES256 | IV-5 | 2 failed |
| No 2048-bit RSA floor | IV-5 | 2 failed |
| No signature-length check | IV-5 | 1 failed (see Deviations 4) |
| Accept private KeyObjects | IV-5 | 2 failed |
| No base64url alphabet or canonical check | IV-12 | 3 failed |
| No canonical check only | IV-12 | 1 failed |
| No `exp` check | IV-7 | 4 failed |
| Normalize a trailing slash on the issuer | IV-6 | 2 failed |
| Ignore `typ` | IV-12 | 1 failed |
| `typ`: exact match again (no normalisation) | typ | 2 failed |
| `typ`: no implied `application/` | typ | 1 failed |
| `typ`: no case folding | typ | 2 failed |
| `typ`: Unicode `toLowerCase` instead of ASCII-only | typ | 1 failed (Kelvin sign) |
| `typ`: trim whitespace | typ | 1 failed |
| `typ`: strip parameters | typ | 2 failed |
| `typ`: normalise the token's value but not the configured entries | typ | 8 failed |
| Ignore `crit` | IV-12 | 1 failed |
| Fetch a `jku` URL | IV-12 | 1 failed |
| No size cap | IV-12 | 1 failed |
| Prototype (non-own) claim lookups | IV-1 | 1 failed |
| Scope claim falls through and filters non-strings (as the kit does) | options | 1 failed |
| Allow `iat` in the future | IV-8 | 1 failed |
| Let a `keyFor` error and internal errors propagate raw | options | 2 failed |
| Put the token's `sub` into a refusal message | IV-7 | 4 failed |

## Decisions for CTO review

Each item is a place where the plan left a choice open, and each was decided fail-closed.

1. **Canonical base64url.** Each segment must re-encode to exactly the same text, not only use the alphabet. Node ignores stray trailing bits and a dangling `length % 4 === 1` character, so without this check one token has several valid spellings. A test shows that a signature with stray bits decodes to the same bytes and would otherwise verify.
2. **Strict UTF-8 and no BOM** in the header and payload (`TextDecoder` with `fatal: true` and `ignoreBOM: true`). Otherwise an invalid byte would silently become U+FFFD.
3. **Changed in the CTO review.** `typ` is now compared as an RFC 7515 media type (§4.1.9). The token's value and each configured entry get `application/` prepended when they have no `/`, and ASCII letters are lowercased (RFC 6838 §4.2). The results are then compared exactly. A missing or non-string `typ` is still refused. Nothing is trimmed and parameters are kept, so `at+jwt; x=y` matches only an entry configured that way. With the 17-09 default `['at+jwt', 'JWT']`, `application/at+jwt`, `AT+JWT` and `jwt` are accepted. The original choice (exact and case-sensitive) refused valid RFC 9068 tokens. See Deviations 9.
4. **`iat` in the future beyond the skew is refused** (`token not yet valid`). The plan required only that `iat` be a number. PyJWT behaves the same way.
5. **Empty `kid` refused**, and **`crit` refused whatever its value**, including `[]`.
6. **Audience matching is an exact string match** against the issuer's list, with no URL normalization. A trailing slash, a different case, a `#fragment` or a leading space is refused. `URL.canParse` accepts any absolute URL (`urn:` too); the configured list is what limits the scheme.
7. **The client-ID and scope claims don't fall through.** The first configured claim that is present must have the right type, or the token is refused (`invalid claims`):
   - a string for the client ID;
   - for scopes, a string or an array whose items are all strings.
   Otherwise `scope: 42, scp: 'admin'` would grant `admin`. The kit's `toVerifiedToken` skips such claims, and non-string array items, instead of refusing. The two agree on every well-formed token, so 17-05 is unaffected.
8. **`RS256` accepts only `rsa` keys.** The plan's interface allowed "rsa/rsa-pss" for RS256 and PS256. An RSA-PSS key cannot make PKCS#1 v1.5 signatures, so `rsa-pss` is accepted for PS256 only.
9. **Private KeyObjects from `keyFor` are refused** (`key.type` must be `public`).
10. **Exact signature length for RSA** (modulus bytes), and **the PS256 salt is exactly 32 bytes**, never auto-detected.
11. **`alg` must be in both the fixed supported set and the configured list.** A configuration that lists `none` or `HS256` (which the types forbid, but JavaScript callers can do) has no effect.
12. **A `keyFor` that throws gives `unknown signing key`.** The original error is dropped, not attached, so nothing from it can reach a client. 17-09 should log its own JWKS failures.
13. **Invalid options and unexpected errors refuse with `token verification failed`**, which the edge answers with 401, rather than a plain `Error`, which the SDK turns into 500. That covers these cases:
    - a skew that is not a finite number of at least 0;
    - a size cap that is not a positive safe integer;
    - a `now()` that does not return a finite number;
    - `algorithms` or an issuer's lists that are not arrays;
    - a `tenantClaim` that is not a string.
    The other option is 500 for misconfiguration; tell me if you prefer it. `verifyJws` sets no upper bound on the skew or on RSA key size; the 17-09 factory should validate those.
14. **Duplicate JSON member names are not refused.** `JSON.parse` keeps the last one, which RFC 7515 and 7519 allow. The signature covers the raw bytes, so this cannot be abused without the issuer's key.

### CTO review outcome (2026-12-06)

- **Accepted as they are:** decisions 1, 2, 4 to 12, and 14. On 14: RFC 7515 §5.2 and RFC 7519 §4 allow last-wins duplicate keys.
- **Decision 13 accepted for `verifyJws`:** a bad option gives a per-request 401. The CTO is adding a requirement to 17-09: the factory validates every option at construction and throws at startup, with upper bounds on the skew and RSA key size, so a misconfiguration never reaches request time.
- **Decision 3 changed:** `typ` is compared as an RFC 7515 media type (`c9d468e`).

## Deviations from Plan

**1. [Clarification] `OAuthError` has `code`, not `errorCode`**
- **Found during:** Task 2, reading the SDK 2.4.0 types and probing at runtime.
- **Issue:** The plan's behaviour list says "`errorCode` invalid_token". SDK 2.4.0's `OAuthError` exposes `code` (`'invalid_token'`) and has no `errorCode` property.
- **Fix:** Tests assert `error.code === OAuthErrorCode.InvalidToken`.

**2. [Additive] Three refusal texts beyond the plan's example set**
- `unsupported token type` (for `typ`), `signing key does not fit the algorithm` (for `checkKeyForAlg`), and `token verification failed` (for options and unexpected errors).
- The plan's list was "for example". All twelve texts are constants, and the test keeps its own copy of the set so that it checks the code against an independent list.

**3. [Verification note] `git check-ignore packages/mcpack-oidc/dist` needs the directory to exist**
- Git matches a `dist/` pattern only against an existing directory. Before the first build the command exits 1 even though both the root and the package `.gitignore` list `dist/`. After `npm run build` it passes, and it names `packages/mcpack-oidc/.gitignore:2:dist/` as the matching rule.

**4. [Rule 2 - Missing test] The signature-length rule had no test that could fail**
- **Found during:** the mutation check, after the first Task 2 commit.
- **Issue:** Removing the D-17-38 length check left every test green. Node's `crypto.verify` already rejects wrong-length P1363, Ed25519 and RSA signatures, so today the rule only adds defence in depth.
- **Fix:** A pass-through `vi.mock('node:crypto')` spy on `verify` and a new test, "a signature of the wrong length never reaches node:crypto". The test covers ±1 byte for ES256 and RSA, plus a DER signature. With the length check removed, it fails.
- **Commit:** folded into the Task 2 commit (`01594c6`, amended on the unpushed local branch to keep one commit per task). The test count went from 153 to 154.

**5. [Type] `@types/node` 25 types the RSA-PSS key option `saltLength` as a string**
- The test that makes `crypto.verify` throw now sets only `hashAlgorithm` and `mgf1HashAlgorithm` (SHA-512). That is enough to make `verify` throw for PS256.

**6. [Scope] No Entra ID note in the README**
- D-17-39 item 2 binds the Entra documentation to plan 17-21. A draft paragraph was removed, because it would need the v1-token detail to be accurate.

**7. [Process] One commit per task, as the lead instructed, not separate RED and GREEN commits**
- The RED runs were observed:
  - before `jws.ts` existed, the suite failed with `ERR_MODULE_NOT_FOUND`;
  - against an accept-everything stub, 150 of 153 tests failed. The 3 that passed check only that a valid token is accepted.
- The first real implementation passed all tests.

**8. [Process] Shell**
- Every command ran on Node 22.23.3 via `PATH`, as the lead instructed, not through the plan's `nvm.sh` line. The effect is the same.

**9. [CTO review] RFC 7515 typ normalisation**
- **Found during:** CTO review of this plan.
- **Issue:** The exact, case-sensitive `typ` match (decision 3 as first made) refused `application/at+jwt`, which RFC 9068 allows, and any letter-case variant. RFC 7515 §4.1.9 requires reading a `typ` without `/` as `application/<typ>`.
- **Fix:** `typMediaType()` normalises both sides as described in decision 3. A configured entry that is not a string never matches and never throws. The README rule is updated.
- **Tests:** four new tests: implied prefix and case; parameters kept verbatim; ASCII-only folding (a Kelvin-sign `K` is refused); non-string configured entries. The refusal list now covers `JWT`, `at+jwt ` (trailing space), ` at+jwt`, `text/at+jwt`, `application/jwt` and `at+jwt; x=y` under `['at+jwt']`. Seven `typ` mutations each fail at least one test (table above). Removing the normalisation fails 2.
- **Committed in:** `c9d468e` (a new commit, not an amend).

**Total deviations:** 9 (1 clarification, 1 additive, 1 verification note, 1 missing test added, 1 type workaround, 1 scope, 2 process, 1 CTO review fix). **Impact:** none on the contract. Every acceptance criterion passes.

## Issues Encountered

- **Nothing committed typechecks `packages/mcpack-oidc/test/`.** The copied tsconfig excludes `test`, the same as the gap 17-03 noted for the kit. The test file and the kit typecheck clean under a scratch config.
- **No CI job runs the new package yet.** Root `npm test` does not include it, and changing CI was out of scope. A job would run root `npm ci` first, because the package resolves vitest, TypeScript and the SDK from the root `node_modules`, and its tests import the kit from the root `test/support/`. 17-21 is the likely owner.
- **Requirements:** `REQ-v2-oidc-adapter` and `FU-19` are copied into `requirements-completed`, as GSD requires. Both are partial: 17-09 adds the JWKS cache (FU-19's refetch-storm part), discovery and the factory. `REQUIREMENTS.md` was not touched.

## User Setup Required

None. No external service configuration is required.

## Next Phase Readiness

- **17-09** builds on `verifyJws` and `checkKeyForAlg`. Its `keyFor` should:
  - drop JWKs whose `alg` differs from the header's or whose `use` is not `sig`, and drop `oct` keys;
  - log its own fetch failures, because `verifyJws` reports them only as `unknown signing key`.
  Per the CTO, the factory must validate every option at construction and throw at startup, with upper bounds on the skew and RSA key size and a size cap (16 KiB per the research). It also sets the default `typ` list (`['at+jwt', 'JWT']`) and the default claim lists.
- **17-05 / 17-12:** on success, `resource` and `expiresAt` are always set. `extra.tenant` is an own key, possibly `undefined`, exactly when `tenantClaim` is configured. `extra.claims` is frozen and shallow; `extra.act` is the raw, unfrozen object.

## Self-Check: PASSED

- All 9 files in `files_modified` exist. No other file changed (`git diff --name-only d1525c3..HEAD`).
- Commits `41e22d3`, `01594c6` and `c9d468e` are on the local branch `feat/17-06`, which is not pushed.
- Every Task 1 and Task 2 acceptance criterion was re-run after the review fix (`c9d468e`), and all pass (table above). The package gates, the root gates and the SDK 1.0.0 floor run were also repeated after the fix: package 158/158; root 792 tests at 99.88% statements; floor 792/792. The root lockfile is unchanged.
- The plan-level verification passes: `npm --prefix packages/mcpack-oidc test` and `run test:coverage` are green, and the manifest has no `dependencies`.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
