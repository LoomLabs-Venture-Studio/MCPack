---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 05
subsystem: auth
tags: [identity, principal, oidc, tenant-namespaces, person-key, delegation, startup-validation, typescript]

# Dependency graph
requires:
  - phase: 17-02
    provides: "src/contracts.ts (Principal, VerifiedToken, PersonResolver, IdentityResolver, DelegationHop, PERSISTED_LIMITS); describeValue and isPrototypeMemberName from src/roles.ts"
  - phase: 17-03
    provides: "test/support/identity-kit.ts (TestIssuer, mintPairwise, actChain, toVerifiedToken, decodeJwt, AUDIENCE_MCP, AUDIENCE_APPROVER) and test/support/canary.ts (deepContains, newCanary)"
provides:
  - "src/identity/config.ts: TenantMode, PersonSource, TrustedIssuerConfig, IssuerMetadata, StaticPrincipalConfig, IdentityConfig, FrozenIssuer, IdentitySnapshot, snapshotIdentityConfig, resolveGateMode"
  - "src/identity/principal.ts: mapVerifiedToken(token, endpoint, identity) -> Promise<Principal | null>"
  - "test/identity-mapping.test.ts: IM-1 to IM-8, the FU-18 regressions, the RT-19 audience tests and the mode tests (204 tests)"
affects: [17-09, 17-12, 17-13, 17-14, 17-16, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Identity configuration snapshot: own keys only, unknown keys refused, copied and frozen; the issuer table is a read-only Map subclass"
    - "Token mapping returns null to refuse; nothing is coerced or truncated, and only own properties of claims are read"
    - "A PersonResolver runs last, after every other check, inside try/catch; failures log one fixed line with configuration names only"

key-files:
  created:
    - src/identity/config.ts
    - src/identity/principal.ts
    - test/identity-mapping.test.ts
  modified: []

key-decisions:
  - "Unknown keys are refused at every level of the identity configuration (fail closed on typos such as publicSubject)"
  - "Issuer URLs get the same rule as endpoint audiences: absolute https, http only on localhost, 127.0.0.1 or [::1], no query, fragment or credentials; strings are kept unchanged and compared exactly"
  - "When operator metadata and verifier metadata both describe an issuer, every source must list public; a pairwise-only answer from either refuses sub as the person claim"
  - "Empty sub, empty hop sub and empty hop iss refuse the token, like non-string values"
  - "A token.resource that is present must equal the endpoint's resource, on top of the extra.aud check"
  - "The PersonResolver warning names the resolver version and the issuer's namespace only, never the issuer URL (iss is a claim), a claim value or the error text"

patterns-established:
  - "IM-n test names (IM-8 for configuration, mode: for the gate mode, RT-19: for the second audience check); FU-18 and T-S2 tags in test names for -t filters"
  - "Configuration refusals start with 'MCPack: ', name the field path (identity.issuers[1].namespace) and quote names and values with JSON.stringify or describeValue"

requirements-completed: [R-8, REQ-v2-tenant-namespaces, FU-18]

# Metrics
duration: 15min
completed: 2026-12-06
---

# Phase 17 Plan 05: Token to principal mapping and identity configuration Summary

**MCPack can now turn a verified token into a frozen `Principal` and validate the identity configuration at startup. `snapshotIdentityConfig` refuses every unsafe issuer setup: a duplicate issuer, a bad namespace, no person source, an unversioned resolver, `sub` as the person claim for a pairwise or unconfirmed issuer, bad or shared audiences, and the `'watch'` mode. `mapVerifiedToken` builds the canonical tenant, the budget key and the person key. It refuses (never coerces or truncates) a bad `sub`, a deep or malformed delegation chain, a missing or empty tenant, a missing person, a multi-audience token and an unknown issuer. 204 new tests cover it, and all 27 deliberate breaks of the code were caught.**

## Performance

- **Duration:** about 15 min
- **Started:** 2026-12-06T07:16:01Z
- **Completed:** 2026-12-06T07:31Z
- **Tasks:** 2 of 2
- **Files:** 3 created (`src/identity/config.ts` 583 lines, `src/identity/principal.ts` 203 lines, `test/identity-mapping.test.ts` 1031 lines); none modified

## Accomplishments

- **Startup refusals (IM-8, D-17-15, D-17-16).** `snapshotIdentityConfig(input, { mode })` refuses:
  - a duplicate issuer;
  - a namespace outside `/^[A-Za-z0-9_-]{1,32}$/`;
  - a missing or malformed tenant mode, including `{ claim: '' }`;
  - no person source, or a `{ resolver }` without a non-empty `version`;
  - `person: { claim: 'sub' }`, unless `publicSubjects: true` and every metadata source for that issuer lists `public`. No metadata (discovery unreachable) refuses. So does a pairwise-only list, or a missing or malformed `subjectTypesSupported`.
  - `resources.mcp` or `resources.approver` that is not https (http only on loopback), and one resource for both endpoints;
  - unknown keys, wrongly typed values, and `'watch'` mode.
- **The snapshot is frozen.** Every nested object is frozen. The issuer table is a `Map` subclass whose `set`, `delete` and `clear` throw. Changing the input after the call changes nothing, and keys inherited through a prototype are ignored. `authorizationServers` defaults to the trusted issuer URLs in config order. With no configuration, the snapshot trusts no issuer.
- **`resolveGateMode`.** `undefined` and `'enforce'` give `'enforce'`. `'watch'` throws "watch-only mode is not available yet". Every other value throws.
- **Token to principal (IM-1 to IM-7, D-17-14).** `mapVerifiedToken` checks, in this order:
  1. exact issuer lookup;
  2. second audience check (RT-19);
  3. `sub` (a non-empty string of at most 256 bytes);
  4. the `act` chain (at most 8 hops; refused, never truncated);
  5. the token fields;
  6. the canonical tenant;
  7. the person value, from the claim or the resolver (the resolver runs last).

  It then builds `budgetKey = JSON.stringify([issuer, tenant, subject, clientId])` and `userKey = JSON.stringify([issuer, person])`. Neither uses `jti` or `exp`. It copies only allowlisted string, number and boolean claims into a frozen object with no prototype. It freezes the principal, `scopes`, `delegation` and each hop.

## Test count and coverage

| | Before (base `d1525c3`) | After (`ee73098`) |
|---|---|---|
| Test files | 19 | 20 |
| Tests | 792 | 996 (+204 in `test/identity-mapping.test.ts`) |
| Statements | 99.88% (882/883) | **99.91% (1169/1170)** |
| `src/identity/*.ts` | n/a | 100% statements (287/287), 100% branches (257/257) |

The one uncovered statement is still the existing one in `src/wrap.ts` (69/70), which this plan did not touch.

## Task Commits

1. **Task 1: Identity configuration snapshot and startup refusals (IM-8, mode)**: `b737560` (feat). Files: `src/identity/config.ts`, `test/identity-mapping.test.ts`.
2. **Task 2: VerifiedToken → Principal (IM-1 to IM-7, FU-18)**: `ee73098` (feat). Files: `src/identity/principal.ts`, `test/identity-mapping.test.ts`.

**Plan metadata:** the `docs(17-05)` commit that adds this summary. All commits are on the local branch `feat/17-05` and have not been pushed. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Files Created/Modified

- `src/identity/config.ts`: the identity configuration types, `snapshotIdentityConfig` and `resolveGateMode`. It imports `describeValue` and `isPrototypeMemberName` from `src/roles.ts`, and `OAuthTokenVerifier` (type only) from `@modelcontextprotocol/server`.
- `src/identity/principal.ts`: `mapVerifiedToken`. It imports `PERSISTED_LIMITS` and the contract types from `src/contracts.ts`.
- `test/identity-mapping.test.ts`:
  - `IM-8:` tests (configuration refusals and snapshot shape) and `mode:` tests;
  - `IM-1:` to `IM-7:` tests;
  - `RT-19:` tests for the second audience check and the issuer lookup.

  Every token is minted per run with the 17-03 kit (`toVerifiedToken`, `actChain`, `mintPairwise` with `decodeJwt`). No token is recorded.

## Acceptance criteria (re-run after the last task commit)

| Criterion | Result |
|---|---|
| T1: `-t "IM-8"` passes, one test per refusal in the behavior block | PASS: 104 tests. The behavior block's refusals each have a test: duplicate issuer, namespace, person missing, resolver without version, `sub` without `publicSubjects`, `sub` with missing metadata, pairwise-only list, empty tenant claim, `mcp` and `approver` URLs, and `mcp` equal to `approver`. Extra refusals are listed under Decisions. |
| T1: both exports found by grep | PASS (`config.ts` lines 148 and 174) |
| T1 verify: `npm run typecheck && npx vitest run … -t "IM-8\|mode"` | PASS (118 tests at the Task 1 commit) |
| T2: `-t "FU-18"` runs at least 3 tests (IM-2, IM-3, IM-6) | PASS: 37 tests. The IM-2 subject, IM-3 delegation and IM-6 tenant cases; the describe names carry the tag. |
| T2: `-t "IM-"` covers IM-1 to IM-8 | PASS: 174 tests (IM-1 12, IM-2 8, IM-3 18, IM-4 1, IM-5 15, IM-6 11, IM-7 5, IM-8 104) |
| T2: `grep -n "String(" src/identity/principal.ts` finds no coercion | PASS (no match at all) |
| T2: `npm run test:coverage` at least 99%, both files covered | PASS (99.91%; both files 100%) |
| Plan verification: whole file green, including `-t FU-18` | PASS (204/204) |

## Other checks the lead asked for

- **`npm run typecheck && npm run build && npm run test:coverage`**: pass. 996/996 tests, 99.91% statements. `dist/identity/` holds `config.js` and `principal.js` with their declarations.
- **CI "core vs SDK floor 1.0.0" recipe** (`npm ci`; `npm install --no-save @modelcontextprotocol/sdk@1.0.0`; typecheck; `npm test`):
  - The installed SDK was confirmed as 1.0.0.
  - Typecheck is clean, and **996/996 tests pass** in 20 files.
  - Restored afterwards with `git checkout package-lock.json && npm ci`. The SDK is back at 1.32.2 from the lockfile, and the lockfile has no diff.
- **Strict typecheck of the new test file**: 0 errors. It used a throwaway tsconfig in the scratchpad, not committed. That config extends the root one (`strict`, `verbatimModuleSyntax`, `NodeNext`) and includes `test/identity-mapping.test.ts`, `src/**` and `test/support/*`. `--listFiles` confirmed the test file was in the program.
- **Private-names check**: `grep -ciF -f …/private-terms.txt` printed 0 for `src/identity/config.ts`, `src/identity/principal.ts`, `test/identity-mapping.test.ts`, this summary, and all three commit messages.
- **No absolute local paths** in any committed file (a grep for user, home and temporary directory prefixes finds no match).

## The key tests can fail (mutation check)

For each row, one break was applied to the committed source and `test/identity-mapping.test.ts` was run. The file was then restored, and `git status` was clean afterwards. All 27 breaks were caught:

| Break | Tests failing |
|---|---|
| P1 `sub` coerced with `String()` (the P-18 defect) | 6 (IM-2) |
| P2 `act` chain truncated at 8 hops instead of refused (P-18, T-S2) | 2 (IM-3 9 hops; IM-5 resolver order) |
| P3 subject byte limit off | 2 (IM-2, IM-3) |
| P4 issuer-less hop given `issuer: ''` | 3 (IM-1, IM-3) |
| P5 empty tenant claim accepted (P-18) | 1 (IM-6) |
| P6 tenant not namespaced (RT-24) | 5 (IM-1, IM-6) |
| P7 `budgetKey` includes `jti` (TM-04) | 3 (IM-1, IM-4) |
| P8 `userKey` from `sub` (RT-03) | 5 (IM-1, IM-5) |
| P9 any matching audience accepted (RT-19) | 2 (RT-19) |
| P10 failing resolver falls back to a value | 2 (IM-5) |
| P11 every claim copied (no allowlist) | 5 (IM-1, IM-7) |
| P12 resolver error text logged | 2 (IM-5) |
| P13 missing person claim falls back to `sub` | 5 (IM-5) |
| P14 unknown issuer mapped with a default config | 1 (RT-19) |
| C1 duplicate issuer accepted | 1 (IM-8) |
| C2 namespace pattern loosened | 7 (IM-8) |
| C3 `sub` as the person claim never checked | 11 (IM-8) |
| C4 missing discovery metadata accepted | 1 (IM-8) |
| C5 pairwise-only metadata accepted | 3 (IM-8) |
| C6 resolver without version accepted | 3 (IM-8) |
| C7 `'watch'` accepted | 2 (mode) |
| C8 issuer map writable | 1 (IM-8 frozen) |
| C9 claims allowlist not copied | 2 (IM-8 frozen, mutation-after-call) |
| C10 one resource for both endpoints accepted | 2 (IM-8) |
| C11 plain-http resources accepted | 3 (IM-8) |
| C12 inherited configuration keys read | 1 (IM-8) |
| C13 empty claim names accepted | 5 (IM-8) |

## Decisions Made

See also `key-decisions` in the frontmatter.

### Decisions for CTO review

Each item is a place where the plan left a choice open. Each takes the fail-closed option.

1. **Unknown keys are refused** at every level: `identity`, each issuer, `tenant`, `person`, `resources` and `static`. So a typo such as `publicSubject` or `resouces` stops startup instead of being ignored. This matches the v2 role entries (17-02). A later plan that adds a configuration key must add it to the key list in `config.ts`.
2. **Only own properties are read**, in configuration objects and in claims. A key inherited through a prototype configures nothing, so a polluted `Object.prototype.publicSubjects` has no effect. One exception: the verifier's `verifyAccessToken` and `metadata` are read normally, because a verifier is a live object whose members may sit on its class prototype (17-09's `OidcVerifier`).
3. **Issuer URLs get the same rule as endpoint audiences.** The plan gave the rule only for resources. The rule:
   - printable ASCII with no spaces;
   - absolute `https:`, or `http:` only on `localhost`, `127.0.0.1` or `[::1]` (other `127.x` addresses are refused);
   - no query, fragment or credentials.

   This also applies to `authorizationServers` entries. Strings are stored unchanged and compared exactly (IV-6: a trailing slash is a different issuer). The check that `mcp` and `approver` differ compares normalised `href`s, so two spellings of one URL are refused.
4. **Two metadata sources must agree.** If `identity.issuerMetadata` and `identity.verifier.metadata` both have an entry for a `sub` issuer, every entry must list `public`. A pairwise-only answer from either one refuses. The operator cannot override what discovery said.
5. **`person` with both `claim` and `resolver` is refused** as ambiguous.
6. **Claim names that are `Object.prototype` members are refused** at startup (tenant claim, person claim, allowlist), using `isPrototypeMemberName`. Duplicate allowlist names are dropped silently.
7. **`publicSubjects` and `allowStaticOverHttp` must be booleans** if present. `'true'`, `1` and other values are refused, never read as truthy.
8. **Empty strings refuse the token** where the plan listed only wrong types: an empty `sub`, an empty hop `sub` and an empty hop `iss` all refuse.
9. **`token.resource`, when present, must equal the endpoint's resource** (normalised `href`), in addition to the plan's `extra.aud` check. A token without `resource` is judged on `extra.aud` alone. This catches a verifier whose `resource` and `aud` disagree.
10. **Malformed `AuthInfo` fields refuse the token.** `clientId` must be a string, `scopes` an array of strings, and `expiresAt` absent or a finite number. A bug in a third-party verifier therefore gives 401, not a principal with odd fields.
11. **The person claim must be a non-empty string.** A number is refused, as the plan says. Tenant claim numbers are refused too, as the plan says.
12. **PersonResolver warnings** are one line per refused token, with one of two fixed texts: "threw" or "gave no person key". The line names only the resolver's `version` and the issuer's namespace. It leaves out the issuer URL, because `iss` is itself a claim and the plan asks for no claim values. It also leaves out the error text, which could contain claim values. If per-token warnings are too noisy under load, a warn-once-per-issuer rule is an easy change.
13. **The PersonResolver is called last**, after the issuer, audience, subject, delegation, token-field and tenant checks. User code therefore never sees a token MCPack would refuse anyway. A test pins this.
14. **`Principal.claims` is always present**: a frozen object with no prototype, empty when nothing is allowlisted. Role mapping (17-12) can read it with `Object.hasOwn` without an `undefined` check.
15. **An endpoint name other than `'mcp'` or `'approver'`** returns null. **An endpoint with no configured resource** refuses every token there.
16. **The snapshot is frozen at run time, not only in its type.** The issuer table is a `Map` subclass that throws on `set`, `delete` and `clear`. `verifier` and `resolver` are kept by reference and not frozen, because they are the caller's live objects.
17. **Static principal**: as the plan says, this plan checks only shapes: non-empty strings, an optional non-empty `clientId`, and no unknown keys. Tenant form, byte limits and role existence are left to 17-12's `validateStaticConfig` (SR-5).
18. **`snapshotIdentityConfig(undefined)`** returns an empty snapshot that trusts no issuer, rather than throwing. A stdio-only build can then pass no identity section. 17-13 decides what HTTP serving needs.

### Open points (not decided here)

- **No size limits beyond `PERSISTED_LIMITS`.** These values have no byte limit: a hop's `iss`, the tenant label, the person value, `clientId` and allowlisted claim values. They are signed by a trusted issuer, and the 17-06 verifier caps a token at 16 KiB, so they are bounded in practice. If Phase 19 persists them, it may want explicit limits.
- **`extra.tenant` is not read.** The tenant comes from `extra.claims[<tenant claim>]`, as the plan says. The adapter's own `tenantClaim` setting (17-06) therefore does not affect core mapping.
- **Package-entry exports are not added.** `src/index.ts` is outside this plan's files. The new types (`IdentityConfig`, `TrustedIssuerConfig`, and the rest) will need exporting when 17-13 wires `identity` into `MCPackConfig`.

## Deviations from Plan

**1. [Additive] `FrozenIssuer` is exported**
- `IdentitySnapshot.issuers` is typed `ReadonlyMap<string, FrozenIssuer>`. Declaration emit fails if that type is not exported (TS4033), so `config.ts` exports it. `TenantMode` and `PersonSource` are exported as the interfaces block lists them.

**2. [Additive] More tests than the behavior block lists**
- **Extra IM-8 tests:** unknown keys, wrong types, issuer URL rules, claim-name rules, prototype keys, the frozen-snapshot and mutation-after-call tests, and the empty snapshot.
- **RT-19 tests** are named `RT-19:`, because the behavior block lists the second audience check apart from IM-1 to IM-7.
- **Extra IM tests:** malformed `AuthInfo` fields, resolver ordering, and inherited claims.

**3. [Process] One commit per task, not separate RED and GREEN commits**
- The lead asked for one commit per plan task.
- Tests were written first in both tasks, and the RED run was observed both times: the suite failed to load because the module did not exist yet.
- The mutation table above is the stronger evidence that the tests have teeth.

**Total deviations:** 3 (2 additive, 1 process). **Impact:** none on the contracts. Every name and signature in the interfaces block exists as specified.

## Issues Encountered

- A post-commit `graphify` hook rebuilds `graphify-out/`, which is gitignored. Nothing extra was staged.
- No file outside `files_modified` was touched. `src/roles.ts` (which 17-23 is changing in parallel) is only imported (`describeValue`, `isPrototypeMemberName`), never edited.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-09** can pass its `OidcVerifier` as `identity.verifier`. `snapshotIdentityConfig` reads `verifier.metadata` (a `Map` of issuer URL to `{ subjectTypesSupported }`) for the pairwise check.
- **17-12** can build `createIdentityRuntime` on `IdentitySnapshot` (`resources[endpoint]`, `verifier`, `resolver`, `static`). Its `defaultResolve` can call `mapVerifiedToken(token, endpoint, identity)`, and `IM-9:` tests can be appended to `test/identity-mapping.test.ts`. The allowlisted claim names per issuer are in `identity.issuers.get(iss).claims`.
- **17-13** can call `resolveGateMode(config.mode)` and `snapshotIdentityConfig(config.identity, { mode })` in `assemble`. It needs to export the identity types from `src/index.ts`.
- **Phase 18 (AP-15, AP-16):** the tenant and person-key identity parts are proven here (IM-5, IM-6).

## Self-Check: PASSED

- `src/identity/config.ts`, `src/identity/principal.ts` and `test/identity-mapping.test.ts` exist.
- `git log --oneline --grep="17-05"` lists `b737560` and `ee73098` on `feat/17-05`.
- Every acceptance criterion of both tasks was re-run after the last task commit (table above).
- The plan-level verification passes: `npx vitest run test/identity-mapping.test.ts` is 204/204, including `-t FU-18`, and coverage is 99.91%.

## Addendum: QA fix W3-L1 (2026-12-06)

QA passed this plan with two LOW findings. This addendum fixes **W3-L1**. **W3-L2** (no byte limits on the person value, tenant label and `clientId`) stays with plan 17-12.

**Finding.** `principal.ts` checked `'claim' in source`, which reads through the prototype. With `Object.prototype.claim = 'sub'` set after startup, an issuer configured with a PersonResolver took the person key from `sub` and never called its resolver. `config.ts` had the same check; there it failed closed.

**Fix** (`cf0530d`, branch `fix/17-w3-l1`). Both sites now call the new exported guard `isClaimPersonSource`, an `Object.hasOwn` check. A sweep of both files fixed every other read that could inherit from `Object.prototype`:

| File | Site | Before | Now |
|---|---|---|---|
| `principal.ts` | person-source check | `'claim' in source` | `isClaimPersonSource(source)` |
| `principal.ts` | `token.extra`, `token.resource`, `clientId`, `scopes`, `expiresAt` | plain reads and destructuring | own-property reads; a token that is not an object is refused |
| `principal.ts` | scope slots | `every` skipped holes, then the spread read them through the prototype | each slot must be an own string (`ownStrings`) |
| `principal.ts` | one-element `aud` | `aud[0]` | own read of slot `0` |
| `config.ts` | `sub` person-claim check | `'claim' in person` | `isClaimPersonSource(person)` |
| `config.ts` | `opts.mode` | plain read | own read |
| `config.ts` | verifier `verifyAccessToken` and `metadata` | plain reads | read from the verifier or its class prototypes, never from `Object.prototype` (`member`) |
| `config.ts` | slots of `issuers`, `claims`, `authorizationServers`, `subjectTypesSupported` | `Array.from` and `includes`, which read holes through the prototype | `ownItems`: a hole is `undefined` and refused |

The verifier rule supersedes the exception in decision 2: a verifier's members are still found on a class prototype, but never on `Object.prototype`.

**Tests.** There are 22 `W3-L1:` tests in `test/identity-mapping.test.ts`.
- Each one sets an `Object.prototype` member after startup and restores it in a `finally`. Assertions run after the restore.
- They assert that the resolver is still called, or that the token or the configuration is refused.
- A class-based verifier whose members sit on its own prototype still works.
- Before the fix, 17 of the new tests failed, each because the polluted value was read; the class-based verifier test passed. The 4 non-object-token tests were added after the fix, to cover the new guard.

**Mutation check.** Each old form was put back alone and then restored. All 13 were caught:

| Old form put back | Tests failing |
|---|---|
| `in` at the `principal.ts` person-source check | 2 |
| `in` at the `config.ts` `sub` check | 1 |
| `in` inside the shared guard | 3 |
| plain `token.extra`, `resource`, `clientId`, `scopes`, `expiresAt` (5 separate breaks) | 1 each |
| plain scope slot, plain `aud[0]`, plain `opts.mode` (3 separate breaks) | 1 each |
| verifier members read through `Object.prototype` | 2 |
| `Array.from` for config list slots | 4 |

**Gates.**
- **Root gates:** `npm run typecheck && npm run build && npm run test:coverage` is green.
  - Tests: 1198 → 1220 in 21 files.
  - Statements: 99.93% (1431/1432) → 99.93% (1454/1455).
  - `src/identity/*.ts`: 100% statements and branches.
- **Floor 1.0.0 recipe:** typecheck clean; 1219 passed and 1 skipped. The skip is 17-08's `IG-3` SDK 1.x HTTP-client test, which skips by design on 1.0.0. Restored afterwards with an unchanged lockfile.
- **Strict throwaway typecheck of the test file:** 0 errors.
- **Private-names check:** 0 for all changed files, this addendum and both commit messages.

**Outside this fix.** `src/roles.ts` copies role lists with `Array.from(value)`, which also reads sparse slots through the prototype. It is not in this fix's files, so it is reported to the lead instead.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
