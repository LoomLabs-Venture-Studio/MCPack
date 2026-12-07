---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 12
subsystem: auth
tags: [identity, rbac, role-mapping, static-principal, oauth, bearer, approver, oidc, typescript]

# Dependency graph
requires:
  - phase: 17-05
    provides: "IdentitySnapshot, StaticPrincipalConfig, resolveGateMode (src/identity/config.ts); mapVerifiedToken (src/identity/principal.ts)"
  - phase: 17-09
    provides: "createOidcVerifier (packages/mcpack-oidc), used by the IA tests over the kit's loopback issuer server"
  - phase: 17-02
    provides: "isPrototypeMemberName, describeValue, the v2 RoleConfig snapshot (src/roles.ts); PERSISTED_LIMITS (src/contracts.ts)"
  - phase: 17-03
    provides: "test identity kit: startIssuerServer, TestIssuer (mint, mintPairwise, rotate, retire), actChain, toVerifiedToken, both audiences"
provides:
  - "src/identity/role-mapping.ts: RoleMappingRule, createRoleMapping (configured rules, first match wins, default deny)"
  - "src/identity/static.ts: createStaticPrincipal, staticConfigFromDefaultRole, assertStaticAllowed, validateStaticConfig"
  - "src/identity/resolver.ts: IdentityRuntime, createIdentityRuntime (resolve, authenticate, resourceMetadataUrl, staticPrincipal, staticRole)"
  - "QA W3-L2: 256-byte limits on hop iss, tenant label, person value (claim or resolver), clientId and allowlisted claim values"
  - "test/identity-static.test.ts (SR-1 to SR-6), test/identity-approver.test.ts (IA-1 to IA-6), IM-9 and W3-L2 tests in test/identity-mapping.test.ts"
affects: [17-13, 17-14, 17-16, 17-21, phase-18]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Every authenticate failure becomes MCPack's own OAuthError(InvalidToken, 'The access token is invalid.'): always 401, never 500, never the failure's text"
    - "resolve enforces R-21 and the static-principal rules around any resolver, custom ones included"
    - "Configured role-mapping rules are snapshotted, place verified principals only, and read principal fields as own properties"
    - "Root coverage measures the root src/ only; sibling packages keep their own coverage gates"

key-files:
  created:
    - src/identity/role-mapping.ts
    - src/identity/static.ts
    - src/identity/resolver.ts
    - test/identity-static.test.ts
    - test/identity-approver.test.ts
  modified:
    - src/identity/principal.ts
    - test/identity-mapping.test.ts
    - vitest.config.ts

key-decisions:
  - "W3-L2: every identity string in a principal is capped at PERSISTED_LIMITS.subjectBytes (256 bytes); no value class needed more"
  - "Static userKey is capped at 1024 bytes, the one value given more than 256, because it may mirror a verified person key (JSON of an issuer URL and a 256-byte person value)"
  - "A defaultRole that is not an own role or names an Object.prototype member is refused in static.ts only; build.ts and wrap.ts keep their fail-closed warning until 17-13 and 17-14 wire validateStaticConfig (lead decision)"
  - "authenticate accepts only a frozen principal with the required fields from any resolver; a static principal is refused over HTTP and at the approver endpoint even from a custom resolver"
  - "vitest.config.ts excludes packages/** from root coverage (lead-approved planning gap)"

patterns-established:
  - "Test names: IM-9: (mapping), SR-n: (static), IA-n: (approver), R-21:, W3-L2: for -t filters"
  - "Refusals start with 'MCPack: ' and quote names with JSON.stringify; runtime refusals are one fixed OAuthError text"

requirements-completed: [REQ-v2-identity-hook, REQ-v2-static-resolver, REQ-v2-role-mapping, REQ-v2-approver-identity-groundwork, R-21]

# Metrics
duration: 25min
completed: 2026-12-06
---

# Phase 17 Plan 12: Role mapping, static resolver and the identity hook Summary

**The identity layer is complete.**
- **Role mapping.** A configured role mapping places verified callers by issuer, tenant, subject, scopes and allowlisted claims. The first matching rule wins, and a caller no rule places gets no tools.
- **Static resolver.** The static principal comes wholly from configuration, with its tenant form, byte limits and role validated. It is refused at the approver endpoint and over HTTP in enforce mode.
- **The identity hook.** `authenticate(endpoint, header)` serves both the agent and approver endpoints, each with its own audience. Every refusal is one fixed 401 `OAuthError`.
- **QA W3-L2.** The token mapping now caps every identity value at 256 bytes.

**Tests and mutation checks.**
- 187 new tests, including real end-to-end verification through `createOidcVerifier`.
- Each check I broke on purpose failed a test, except one that a second check elsewhere in the code also catches.

## Performance

- **Duration:** about 25 min
- **Started:** 2026-12-06T20:41:35Z
- **Completed:** 2026-12-06T21:06Z
- **Tasks:** 2 of 2, plus two carried items (W3-L2 limits, the coverage-config gap)
- **Files:** 5 created, 3 modified

## Accomplishments

- **`createRoleMapping` (IM-9, D-17-27).**
  - **Matching.** Rules match on `issuer`, the canonical `tenant`, `subject`, `scopesAll`, `scopesAny`, and allowlisted `claims`. Claims are compared by exact equality, type included. The first match wins, and no match gives no role.
  - **Startup refusals:**
    - an unknown target role, or an `Object.prototype` member name as a target (RR-2);
    - a claim condition on a claim outside the allowlist;
    - unknown keys;
    - empty `scopesAll`, `scopesAny` or `claims`, which look like restrictions but restrict nothing;
    - a rule without `when` (write `when: {}` to match everyone);
    - any mapping when roles are absent (`allowAll`).
  - **Snapshot.** Rules are copied and frozen at startup, so changing them later has no effect.
  - **A `RoleMapping` function** is used as given. If it throws, or returns something other than a configured role, the caller gets no role, with one warning per kind of failure.
- **The static resolver (SR-1 to SR-6, D-17-18).**
  - **`createStaticPrincipal`** builds a frozen principal: `kind: 'static'`, no delegation, scopes or claims. `budgetKey` is built from issuer, tenant, subject and client ID.
  - **`assertStaticAllowed`** refuses the static principal at the approver endpoint on any transport (SR-4). Over HTTP it refuses it without `allowStaticOverHttp: true` (SR-2), and in enforce mode even with it (SR-3).
  - **`validateStaticConfig`** checks every field, the canonical tenant form, the byte limits, and the role (SR-5).
  - **`staticConfigFromDefaultRole`** gives the v1 stdio shorthand. It refuses `Object.prototype` member names, empty or non-string roles, and roles over 64 bytes.
- **The identity hook (IA-1 to IA-6, D-17-21, D-17-22).**
  - **`authenticate`** calls `verifyBearerToken` with `expectedResource` set to the endpoint's own resource, then resolves the token. Any failure becomes `OAuthError(InvalidToken, 'The access token is invalid.')`.
  - **`resolve`** refuses HTTP without a token (R-21), even with a custom resolver. It requires a frozen principal with the required fields, and applies the static-principal rules to any resolver's answer.
  - **`resourceMetadataUrl`** gives each endpoint's RFC 9728 URL.
- **QA W3-L2 (carried item 1).** Each of these is capped at 256 UTF-8 bytes: a hop's `iss`, the tenant label, the person value (claim or PersonResolver answer), `clientId`, and allowlisted claim values. An over-limit value refuses the token. An over-limit allowlisted claim is never dropped or cut short. An over-limit resolver answer gets the usual one-line resolver warning, without the answer. Allowlisted claims are now checked before the resolver runs.

## Test count and coverage

| | Before (base `55eff20`) | After (`bf560df`) |
|---|---|---|
| Test files | 22 | 24 |
| Tests | 1430 | 1617 (+187) |
| Statements | 99.94% (1689/1690) | **99.94% (1959/1960)** |
| `src/identity/*.ts` | 100% (config, principal) | 100% statements (all five files), 99.8% branches |

Where the 187 new tests are:
- `test/identity-mapping.test.ts`: +58 (49 IM-9, 9 W3-L2);
- `test/identity-static.test.ts`: 86 (new);
- `test/identity-approver.test.ts`: 43 (new).

The one uncovered statement is the existing one in `src/wrap.ts`. The one uncovered identity branch is the unreachable non-enforce path in `assertStaticAllowed`.

## Task Commits

1. **Carried item 1, QA W3-L2: cap every identity value at 256 bytes**: `1aa08ff` (fix). Files: `src/identity/principal.ts`, `test/identity-mapping.test.ts`.
2. **Task 1: role mapping and the static resolver (IM-9, SR-1 to SR-6)**: `06beb12` (feat). Files: `src/identity/role-mapping.ts`, `src/identity/static.ts`, `test/identity-mapping.test.ts`, `test/identity-static.test.ts`.
3. **Coverage-config gap: exclude sibling packages from root coverage**: `8e12e89` (test). File: `vitest.config.ts`. Lead-approved. It sits ahead of Task 2, so every commit passes the gates; on its own it passes with 1574 tests and 99.94%.
4. **Task 2: the identity hook for both endpoints (IA-1 to IA-6)**: `bf560df` (feat). Files: `src/identity/resolver.ts`, `test/identity-approver.test.ts`.

**Plan metadata:** the `docs(17-12)` commit that adds this summary. Everything is on the local branch `feat/17-12` and has not been pushed. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Acceptance criteria (re-run after the last task commit)

| Criterion | Result |
|---|---|
| T1 verify: `npm run typecheck && npx vitest run test/identity-mapping.test.ts test/identity-static.test.ts` | PASS (284 + 86) |
| T1: `-t "IM-9"` passes | PASS (49) |
| T1: `-t "SR-"` covers SR-1 to SR-6 | PASS (86): SR-1 4, SR-2 1, SR-3 2, SR-4 11, SR-5 69, SR-6 2 |
| T2: `-t "IA-"` covers IA-1 to IA-6 | PASS (14): IA-1 2, IA-2 2, IA-3 1 (plus the 2 IA-2 tests in the shared describe), IA-4 5, IA-5 2, IA-6 2 |
| T2: `npm run test:coverage` at least 99% with `src/identity/*.ts` covered | PASS (99.94%; identity 100% statements) |
| T2: `grep -n "clientInfo\|sessionId\|initialize" src/identity/resolver.ts` finds nothing outside comments | PASS (no match at all) |
| Plan verification: the three identity test files green | PASS (413/413) |

## Other gates the lead asked for

- **Root gates:** `npm run typecheck && npm run build && npm run test:coverage` is green. `dist/identity/` has all five modules.
- **Floor 1.0.0 recipe:**
  - SDK 1.0.0 confirmed installed; typecheck clean.
  - `npm test`: 1616 passed, 1 skipped. The skip is the expected one, 17-08's `IG-3` SDK 1.x HTTP-client test.
  - Restored with `git checkout package-lock.json && npm ci`: SDK back at 1.32.2, lockfile unchanged.
- **Strict throwaway typecheck** (scratchpad tsconfig, not committed):
  - The three identity test files, `src/**` and the kit: 0 errors. `--listFiles` confirmed they were in the program.
  - All of `src/**` and `test/**`: exactly the 22 known errors recorded in STATE, none new and none in this plan's files. They are 14 in `core.test.ts`, 4 in `analytics-integration.test.ts`, 1 in `semantic-index-build.test.ts`, and 3 in the embeddings package's `minilm.ts`.
- **Flakiness:** the approver suite runs real loopback HTTP. Three runs gave 43/43 in about 250 ms each. `--reporter=hanging-process` found no open handles.
- **Private names:** `grep -ciF -f …/private-terms.txt` is 0 for every changed file, this summary, and all five commit messages. No absolute local paths appear in committed files.

## Mutation checks

Each break was applied alone to the committed source, the relevant test files were run, and the file was restored (verified by checksum).

**W3-L2: 10 of 10 caught.**
- Each of the five limits removed: 1 or 2 failing tests each.
- An over-limit claim dropped instead of refused: 2.
- The limit raised to 1024: 9.
- Characters counted instead of bytes: 8.
- The resolver run before the claims check: 1.

**Task 1: 31 of 31 caught.**
- Role mapping (16 breaks): an unknown target, a prototype target, a claim outside the allowlist, an unknown `when` key, empty scopes, empty claims, last match wins, rules placing static principals, `scopesAll` read as any, loose claim equality, scopes not copied, function answers unchecked, a function throw propagating, rules accepted with `allowAll`, the issuer read through the prototype, and a rule without `when`.
- Static resolver (15 breaks): SR-2, SR-3 and SR-4 each removed; an undefined role accepted; a prototype role accepted; the tenant form unchecked; the subject, `userKey`, role, `clientId` and issuer limits each raised; unknown keys accepted; inherited fields read; the principal left unfrozen; an empty `defaultRole` accepted.
- The rule-without-`when` break first survived: the next check still refused the rule, with a different message. I tightened that test to the specific message, and the break is now caught.

**Task 2: 15 of 16 caught.**
- Breaks caught:
  - HTTP without a token reaching the resolver (R-21);
  - static-principal checks removed;
  - unfrozen, wrong-kind or incomplete resolver answers accepted;
  - the failure passed on as is (9 failing tests);
  - no `expectedResource`;
  - the approver endpoint checked against the mcp audience;
  - a resolver throw propagating from `resolve`;
  - `opts.staticConfig` ignored;
  - the runtime left unfrozen;
  - a null resolution returned instead of refused;
  - an inherited token read;
  - the custom resolver ignored;
  - an unknown endpoint passed to the resolver.
- The no-`expectedResource` break, the resolver-throw break and the unknown-endpoint break each first survived and needed a new test. The core mapping's second audience check, and the default resolver's own endpoint check, were already refusing those cases.
- **Survivor T14 (layered, kept):** if the default resolver offered the static principal at the approver endpoint, `resolve` still refuses it through `assertStaticAllowed`. The outcome is the same, so no test can tell the difference. This is intended defence in depth.

## Decisions Made

### Decisions for CTO review

Each takes the fail-closed option where the plan or the carried items left a choice open.

**W3-L2 limits (carried item 1)**
1. **One limit, 256 bytes, for all five value classes** (`PERSISTED_LIMITS.subjectBytes`). No contract field was added. None of the classes needed more:
   - person claims such as Entra `oid` (36) or an email (at most 254 ASCII);
   - tenant IDs;
   - client IDs, including URL-shaped client IDs, which are normally well under 256;
   - hop issuers (issuer URLs).
2. **An over-limit allowlisted claim refuses the token**, as the lead asked; it is never dropped. A non-allowlisted claim is never read, so its size doesn't matter.
3. **An over-limit PersonResolver answer** gets the resolver warning, with the fixed text "gave a person key over 256 bytes" and without the answer. That is the same log rule as the other resolver failures.
4. **Allowlisted claims are now checked before the PersonResolver runs**, so the resolver still sees only tokens that passed every other check.

**Static configuration (carried items 2 and 3, SR-5)**

5. **`defaultRole` (lead decision).** A `defaultRole` that is not an own role, or that names an `Object.prototype` member, is refused in `static.ts` only, by `validateStaticConfig` and `staticConfigFromDefaultRole`. Prototype member names are refused even under `allowAll`.
   - `build.ts:77-79` and `wrap.ts:138-139` keep their warning until 17-13 and 17-14 wire in `validateStaticConfig` and delete it. The interim warning fails closed, because such a role sees no tools.
   - The 17-13 and 17-14 briefs should say so.
6. **`staticConfigFromDefaultRole` also refuses an empty `defaultRole`.** In v1, an empty string meant "no role". This takes effect when 17-13 wires it in, and 17-21's upgrade notes should mention it.
7. **Static byte limits.**
   - The issuer label, subject, tenant label and `clientId` are capped at 256 bytes.
   - The role is capped at 64 bytes (`roleBytes`).
   - **`userKey` is capped at 1024 bytes (a new number, proposed here).** A static person key may mirror a verified one, which is the JSON of an issuer URL and a person value of up to 256 bytes. 1024 leaves room for both, with some JSON escaping.
8. **Tenant form:** a namespace matching `/^[A-Za-z0-9_-]{1,32}$/`, optionally followed by `/` and a label of 1 to 256 bytes. The label may contain `/`, as verified labels can.
9. **`createStaticPrincipal` validates the shape itself.** It does not rely on its caller having done so. The principal carries a frozen, empty `claims`, as verified principals do.
10. **Only an own `allowStaticOverHttp` that is exactly `true` enables** static over HTTP. The approver-endpoint refusal is checked before the transport.

**Role mapping**

11. **Configured rules place verified principals only.** A static principal gets its role from configuration (`staticRole`). A `RoleMapping` function is passed every principal, as given.
12. **`when` is required.** A catch-all must be written as `when: {}`. Empty `scopesAll`, `scopesAny` and `claims` are refused, because they read as restrictions but restrict nothing.
13. **A mapping with no roles (`allowAll`) is refused at startup.** Every caller already sees every tool, so the operator's mapping would silently do nothing.
14. **Function mapping answers.**
    - A throw gives no role, with one warning per mapping.
    - An answer that is neither `undefined` nor a configured role also gives no role, with one warning per mapping.
    - `undefined` is a legitimate "no role" answer and gives no warning.
    - No warning contains principal or claim values.
15. **`allowlistedClaims` must be a `Set`.** A claim condition naming an `Object.prototype` member is refused. Principal fields, scope slots and claims are read as own properties, as in W3-L1.

**The identity hook**

16. **What `authenticate` accepts from any resolver (custom included):** a frozen principal of kind `'verified'` or `'static'`, with non-empty `issuer`, `subject`, `budgetKey` and `userKey`, and array `delegation` and `scopes`. A static principal is refused over HTTP (enforce mode) and at the approver endpoint, even when a custom resolver returns one.
17. **R-21 is enforced in `resolve` before any resolver runs.** HTTP without a token is null, and a custom resolver is never asked. Unknown transports and endpoints are refused before any resolver too.
18. **`resolve` never rejects.** A resolver that throws gives null, as the `IdentityResolver` contract ("return null to refuse") implies.
19. **`opts.staticConfig` wins over `identity.static`** when both are given.
20. **`authenticate` logs nothing and never passes on the failure's text.** The verifier and PersonResolver keep their own diagnostics.
21. **Token expiry is checked twice:** by the verifier, with its own clock, and by the SDK's `verifyBearerToken`, with the wall clock. The IA-6 test therefore mints tokens on real time and advances only the verifier's injected clock.

**Planning gap (lead-approved)**

22. **Root coverage now excludes `packages/**`** (`vitest.config.ts`, commit `8e12e89`).
    - **Why:** the plan has the IA tests import `createOidcVerifier` from `packages/mcpack-oidc/src`, the first root test to load a sibling package. The root include `src/**/*.ts` then also counted the adapter's files, and root coverage fell to 95.12%.
    - **Effect:** root coverage measures the root `src/` again, and each package keeps its own gate.
    - **Caveat:** the `mcpack-oidc` package's coverage gate is not enforced in CI until plan 17-21 adds its CI job.

### Open points

- **`scopes` has no size or count limit.** W3-L2 did not list it. The verifier's 16 KiB token cap bounds scopes from real tokens, but not those from a custom resolver. Phase 18 stores principals in hold records (16 KiB `recordBytes`).
- **Item 4 (IA-6 exports).** IA-6 asserts the kit's Phase 18 export list in the test. `src/index.ts` was not touched; 17-13 owns the package-entry exports for the identity modules: `createRoleMapping`, `createIdentityRuntime`, the static helpers and their types.

## Deviations from Plan

**1. [Carried item, lead-assigned] QA W3-L2 limits in `src/identity/principal.ts`.** This file is outside the plan's `files_modified`, and the lead pre-approved it. The work is in its own commit (`1aa08ff`).

**2. [Blocking, lead-approved] `vitest.config.ts` coverage exclude.** This file is outside the plan's `files_modified`. Without the change, the plan's own IA tests broke the 99% gate. It is in its own commit (`8e12e89`). See decision 22.

**3. [Additive] More tests than the behavior blocks list.**
- **Additional suites:** R-21 tests, custom-resolver tests and runtime-shape tests.
- **Tests added to kill surviving mutations:** a custom-resolver audience test, a test that a resolver throw gives null, and an unknown-endpoint test.
- **IM-9 and SR-5:** shape and limit refusals.

**4. [Process] One commit per task.** Tests were written first in every part. RED was observed each time: 7 W3-L2 failures, and missing-module failures for Task 1 and Task 2.

**Total deviations:** 4 (2 lead-approved scope extensions, 1 additive, 1 process). **Impact:** none on the interfaces block. Every name and signature exists as specified.

## Issues Encountered

- **Two test bugs while writing IM-9:**
  - one test deleted a property from an object it had already frozen;
  - one test passed `undefined` into a parameter with a default, so the default applied instead.

  Both were fixed in the tests; neither touched the implementation.
- **A post-commit `graphify` hook** rebuilds `graphify-out/`, which is gitignored. Nothing extra was staged.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-13** can assemble the identity pieces in this order:
  1. `resolveGateMode(config.mode)`;
  2. `snapshotIdentityConfig`;
  3. static config: `identity.static ?? staticConfigFromDefaultRole(config.defaultRole)`, then `validateStaticConfig(static, roles)`;
  4. `createRoleMapping(config.roleMapping, { roles, allowlistedClaims })`, where `allowlistedClaims` is the union of each issuer's `claims` in the snapshot;
  5. `createIdentityRuntime(identity, { mode, staticConfig })`.

  Then `createHttpEdge({ authenticate: runtime.authenticate, … })` and `roleOf = p => p.kind === 'static' ? runtime.staticRole : roleMapping(p)`. It should also delete the `defaultRole` warning in `build.ts` and export the identity modules from `src/index.ts`.
- **17-14** should wire `validateStaticConfig` into wrap mode and delete the warning in `wrap.ts`.
- **17-21:**
  - add the `mcpack-oidc` CI job (its coverage gate is not enforced until then);
  - add the upgrade notes on the empty-`defaultRole` refusal;
  - add the committed test typecheck (the 22 known errors).
- **Phase 18:**
  - `authenticate('approver', header)` is ready for the approver listener;
  - approver principals carry the person key, the canonical tenant, `clientId`, issuer, subject, and the delegation chain with issuer-less hops left issuer-less (IA-1, IA-5);
  - the kit's export list is pinned by IA-6.

## Self-Check: PASSED

- `src/identity/role-mapping.ts`, `src/identity/static.ts`, `src/identity/resolver.ts`, `test/identity-static.test.ts` and `test/identity-approver.test.ts` exist.
- `git log --oneline 55eff20..HEAD` lists `1aa08ff`, `06beb12`, `8e12e89` and `bf560df` on `feat/17-12`.
- Every acceptance criterion of both tasks was re-run after the last task commit (table above).
- The plan-level verification passes: 413/413 across the three identity test files, and coverage is 99.94%.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
