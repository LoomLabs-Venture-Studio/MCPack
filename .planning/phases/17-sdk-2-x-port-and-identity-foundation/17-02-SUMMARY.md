---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 02
subsystem: auth
tags: [rbac, roles, identity-contracts, adr-004, r-36, typescript]

# Dependency graph
requires:
  - phase: 17-01
    provides: "SDK 2.x peers and the Node 22.13 floor; the v1.1.1 baseline (403 tests, 99.82% statements)"
  - phase: 16-sdk2-identity-spike
    provides: "Accepted ADR-004 v0 contracts block and decision 13 (v2 role rules)"
provides:
  - "src/contracts.ts: the ADR-004 v0 identity slice, word for word, guarded by a drift test"
  - "Package-entry type exports: Principal, VerifiedToken, IdentityResolver, PersonResolver, RoleMapping, DelegationHop, CallToolArguments, GateMode"
  - "v2 role format { inherits, tools } with v1 list conversion and one deprecation warning"
  - "snapshotRoleConfig(roles, toolNames, { mode, allowAll }) enforcing RR-1 to RR-4 and the 64-byte role-name limit"
  - "Exports for later validators: PROTOTYPE_MEMBER_NAMES, isPrototypeMemberName, describeValue, RoleSnapshotOptions"
  - "MCPackConfig.allowAll (typed and documented, not yet wired into the entry points)"
affects: [17-05, 17-12, 17-13, 17-14, 17-21, 17-23]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Contract drift test: parse src and the ADR block with the TypeScript compiler API and compare each declaration, JSDoc included"
    - "Optional options argument selects the v2 rules; omitted means v1.1.1 behaviour, until 17-23 makes it required"
    - "Snapshot entries are always normalised to a frozen { inherits, tools } (inherits [] when absent)"

key-files:
  created:
    - src/contracts.ts
    - test/contracts.test.ts
  modified:
    - src/index.ts
    - src/roles.ts
    - src/types.ts
    - test/roles.test.ts

key-decisions:
  - "Every gate mode gets the enforce-mode RR-3 rule until Phase 21 defines watch mode (fail closed; D-17-20)"
  - "'*' converts to { inherits: [], tools: '*' } without the deprecation warning; only v1 lists warn"
  - "A v2 tools entry that names a role is refused at startup (ADR-004 decision 13: a name used both as a role and as a tool)"
  - "A v2 entry with an unknown key, no tools, or a wrongly shaped tools or inherits is refused at startup"
  - "The deprecation warning prints only when the snapshot succeeds"

patterns-established:
  - "RR-n tests run with it.each over the v2 format and converted v1 input"
  - "Startup refusals quote every name with JSON.stringify and start with 'MCPack: '"

requirements-completed: [R-36, REQ-v2-v1-compat]

# Metrics
duration: 9min
completed: 2026-12-06
---

# Phase 17 Plan 02: ADR-004 identity contracts and the v2 role rules Summary

**MCPack now carries the ADR-004 v0 identity contracts word for word, with a test that fails on any drift, and exports them from the package entry. Roles can be written as `{ inherits, tools }`. With the new `{ mode, allowAll }` options, `snapshotRoleConfig` converts v1 lists and refuses at startup every configuration RR-1 to RR-4 forbid. Without the options it behaves exactly as in v1.1.1, so `build.ts` and `wrap.ts` are unchanged and the whole suite stays green.**

## Performance

- **Duration:** about 9 min
- **Started:** 2026-12-06T06:04:35Z
- **Completed:** 2026-12-06T06:13:11Z
- **Tasks:** 2 of 2
- **Files modified:** 6 (2 created, 4 modified)

## Accomplishments

- `src/contracts.ts` holds `DelegationHop`, `Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `GateMode`, `CallToolArguments`, `RESERVED_TOOLS` and `PERSISTED_LIMITS`. Each one was extracted from the spike file by line range, not retyped. `CallerStatusCheck` is left out (Phase 18).
- `test/contracts.test.ts` fails if a declaration drifts from the ADR (a field, an optionality, a JSDoc edit or a dropped JSDoc). It also fails if the slice gains or loses a declaration, or holds anything but types and `as const` constants.
- The v2 role rules (ADR-004 decision 13, D-17-26) are in `src/roles.ts`. The changes are additions: the v1.1.1 code path is kept as the no-options branch.
- `resolveRoleAccess` and `isToolAllowed` keep their signatures, so the `analytics-store.ts` call sites are unchanged. Both functions resolve either entry form with own-property lookups.

## Test count and coverage

| | Before (base `41daac6`) | After (`4e2f8be`) |
|---|---|---|
| Test files | 15 | 16 |
| Tests | 403 | 622 (+15 contracts, +204 roles) |
| Statements | 99.82% (557/558) | **99.85% (688/689)** |
| `src/roles.ts` statements | 100% | 100% |

`npm run typecheck && npm run build && npm run test:coverage` passes. The one uncovered statement is the existing `src/wrap.ts:41`, which this plan did not touch.

## Task Commits

1. **Task 1: ADR-004 identity contracts and public type exports**: `be7352d` (feat). Files: `src/contracts.ts`, `test/contracts.test.ts`, `src/index.ts`.
2. **Task 2: v2 role format and startup refusals (RR-1 to RR-4)**: `4e2f8be` (feat). Files: `src/roles.ts`, `src/types.ts`, `test/roles.test.ts`.

**Plan metadata:** the `docs(17-02)` commit that adds this summary. `STATE.md` and `ROADMAP.md` are left to the integrator (parallel wave).

## Files Created/Modified

- `src/contracts.ts`: the identity slice of ADR-004 v0, with a header saying any change is an ADR-004 change due in Phase 20.
- `test/contracts.test.ts`: the drift test. It uses the TypeScript compiler API (already a dev dependency) to find each declaration in both texts, from its own JSDoc to its end. It then checks two things: that the declaration appears in the normalised ADR block, and that it equals the ADR's declaration of the same name. It also checks the constants.
- `src/index.ts`: a second `export type { … } from './contracts.js'` under `// Phase 17 — ADR-004 identity contracts (D-17-12)`.
- `src/types.ts`: `RoleConfig = Record<string, RoleEntry>`, `RoleEntry = readonly string[] | '*' | RoleEntryV2`, `RoleEntryV2 { inherits?; tools }`, and `MCPackConfig.allowAll?: boolean` (`@since v2.0 (Phase 17)`).
- `src/roles.ts`:
  - `snapshotRoleConfig(roles, toolNames, options?)` and the exported `RoleSnapshotOptions`.
  - The v2 branch: refusals, conversion, cycle detection (DFS), and freezing.
  - `PROTOTYPE_MEMBER_NAMES`, `isPrototypeMemberName` and `describeValue` are now exported.
  - `getAllowedTools` resolves v2 entries. A v2 `tools` entry is never read as a role, and the visited-set backstop stays.
  - The overlap check moved into an internal `refuseOverlap`, shared by `validateRoleConfig` (whose behaviour and messages are unchanged) and the v2 branch.
- `test/roles.test.ts`: `describe('v2 role rules')` with `RR-1:` to `RR-4:` cases run over both formats, plus tests for the byte limit, v1 conversion, the frozen snapshot, entry shapes and the pinned no-options behaviour. Four existing cases that treated prototype names as accepted now assert a startup refusal under the v2 rules, and still assert that resolution never throws.

## Acceptance criteria (re-run after the last commit)

| Criterion | Result |
|---|---|
| `grep -c "CallerStatusCheck" src/contracts.ts` is 0 | PASS (0) |
| `npx vitest run test/contracts.test.ts` passes | PASS (15/15) |
| Making `Principal.subject` optional makes it fail | PASS: 1 failed, "Principal is word for word the ADR-004 declaration"; reverted |
| A dropped JSDoc fails it too (extra check) | PASS: the `RoleMapping` case fails; reverted |
| `dist/index.d.ts` has all eight type names | PASS |
| `-t "RR-1"` … `-t "RR-4"` each run tests on both formats | PASS: RR-1 9, RR-2 131, RR-3 12, RR-4 12 tests. Each filter includes v1 cases (RR-1 4, RR-2 65, RR-3 1, RR-4 6) |
| `grep` finds the three exports in `src/roles.ts` | PASS (lines 30, 42, 194) |
| `npx vitest run test/analytics-store.test.ts` passes | PASS (26/26) |
| `npm run test:coverage` at least 99% statements, `build.ts` and `wrap.ts` untouched | PASS (99.85%; `git diff 41daac6 -- src/build.ts src/wrap.ts` is empty) |

**Mutation check** (not required, run to show the RR tests have teeth). Each of eight one-line breaks to `src/roles.ts` makes the roles suite fail:

| Break | Tests that fail |
|---|---|
| No cycle check | 7 |
| No prototype-name check on tool names | 27 |
| `allowAll` with roles accepted | 2 |
| v1 entries never become `inherits` | 8 |
| Unknown parent accepted | 1 |
| v2 `tools` entry read as a role | 1 |
| Byte limit off | 3 |
| Empty roles accepted | 2 |

## Decisions Made

- **Watch mode gets the enforce rules for now.** Phase 17 implements only enforce mode (D-17-20), and 17-13's `resolveGateMode` validates the mode. So `snapshotRoleConfig` applies the RR-3 refusal for every `options.mode`, which fails closed. Phase 21 decides watch-mode role handling. A test pins this.
- **`'*'` does not warn.** The required warning text names "the v1 list format", and `'*'` is not a list and is not ambiguous. It is converted to `{ inherits: [], tools: '*' }` silently.
- **Extra startup refusals within "validates".** None of these is listed in the behavior block; each one keeps the v2 format unambiguous:
  - A v2 `tools` entry that names a role. ADR-004 decision 13 refuses "a name used both as a role and as a tool", and such an entry would grant nothing anyway, because `isToolAllowed` denies role-named tools. The message tells the user to move it to `inherits`.
  - A v2 entry with an unknown key (for example a misspelt `inherit`).
  - A v2 entry with no `tools`.
  - A `tools` or `inherits` value of the wrong shape.
  - An explicit `inherits: undefined` is accepted, as if it were left out, which matches the optional type.
- **Snapshot shape.** Every snapshot entry has an `inherits` array (`[]` when absent), so 17-12 and 17-13 can rely on it.
- **The deprecation warning prints only after the snapshot succeeds,** so a refused configuration shows only its error.
- **The overlap message is the v1.1.1 text in both paths.** It still mentions "a role list entry", which stays accurate because v1 lists are still accepted input.

## Deviations from Plan

None that change the plan's deliverables. Implementation notes:

**1. [Implementation choice] The drift test is stricter than the plan's containment check**
- **Found during:** Task 1
- **Issue:** The plan's check is only that each declaration appears in the ADR block. That check would still pass if a declaration's JSDoc were deleted, because the bare `export interface …` text is still in the ADR.
- **Fix:** The test also compares each declaration with the ADR's declaration of the same name, after normalising whitespace. Both texts are parsed with the TypeScript compiler API, which is already a dev dependency, so no new dependency was added.
- **Files modified:** `test/contracts.test.ts`
- **Committed in:** `be7352d`

**2. [Implementation choice] A section divider that is not in the spike**
- **Found during:** Task 1
- **Issue:** In the spike, `CallToolArguments`, `RESERVED_TOOLS` and `PERSISTED_LIMITS` sit under the "Hold events" divider, which does not describe them.
- **Fix:** They now sit under `// ── Standard surface and persisted limits (ADR-004 decision 5) ──`. The identity and "Decisions" dividers are copied as they are. Dividers are not declarations, so the drift test does not compare them.
- **Committed in:** `be7352d`

---

**Total deviations:** 0 against the deliverables (2 implementation notes)
**Impact on plan:** None. Every acceptance criterion passes.

## Issues Encountered

- **Private-names check, first run.** `test/contracts.test.ts` matched one private term (count 1). The match was a case-insensitive substring inside the name of the TypeScript `SyntaxKind` member for the `export` keyword. The test now checks the modifier's text (`modifier.getText() === 'export'`) instead. Final counts are 0 for all six changed files.
- A post-commit `graphify` hook rebuilds `graphify-out/`. That folder is in `.gitignore`, so nothing extra was staged.

## Private-names check

`grep -ciF -f …/private-terms.txt <file>` returned **0** for every changed file: `src/contracts.ts`, `test/contracts.test.ts`, `src/index.ts`, `src/roles.ts`, `src/types.ts`, `test/roles.test.ts`, and this summary.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **Plan 17-23** can wire `{ mode: 'enforce', allowAll: config.allowAll === true }` into `build.ts` and `wrap.ts`, then delete the no-options branch: the `if (options !== undefined)` line plus the v1.1.1 body under it in `snapshotRoleConfig`. Points for 17-23 to watch:
  - Tests that use v1 lists will see the new deprecation warning. Some test files assert exact `console.warn` counts: `build.test.ts` (2), `wrap.test.ts` (5), `hybrid-ranking.test.ts` (10), `semantic-index-build.test.ts` (3).
  - The v2 path also refuses some v1.1.1 test configurations: omitted roles, prototype-named tools, and cycles.
- **Plans 17-05 and 17-12** can import `describeValue` and `isPrototypeMemberName` from `src/roles.ts`. Refusing a role-mapping target that names an `Object.prototype` member is 17-12's job (RR-2 lists "role-mapping target"), and it can use `isPrototypeMemberName`.
- **For 17-21 or 17-23:** `RoleEntry` and `RoleEntryV2` are not exported from the package entry, because the plan did not list them. Users can still write v2 entries as object literals. Exporting `RoleEntryV2` would let them name the type.

## Self-Check: PASSED

- `src/contracts.ts` and `test/contracts.test.ts` exist.
- `git log --oneline --grep="17-02"` lists `be7352d` and `4e2f8be` on the local branch `feat/17-02`, which is not pushed.
- Every acceptance criterion in both tasks was re-run after the last task commit (table above).
- Plan-level verification:
  - `npx vitest run test/contracts.test.ts test/roles.test.ts`: 317/317.
  - `npm run typecheck && npm run build && npm run test:coverage`: 622/622, 99.85% statements.

## QA fix round (2026-12-06)

The QA review of plans 17-01 to 17-04 (PR #9 at `8f35ac7`) accepted this plan, with two LOW findings. L-1 is fixed in `eae9b1a`. L-4 is recorded in `STATE.md` for 17-21 and 17-23.

**L-1: deep inheritance chains.**
- **Finding.** `refuseCycles` and `getAllowedTools` recursed once per inheritance level. Measured at top level: startup accepted up to about 4,687 levels and threw a raw `RangeError` above that. Resolution threw `RangeError` above about 2,343 levels, on the v2 rules and on the v1 path both entry points use today. So a snapshot could accept a chain that every later check threw on.
- **Fix.** Both are now depth-first walks with an explicit stack and a visited set. The cycle check also keeps an on-path set, so a deep chain is checked in linear time. Roles are visited in the same order as before, so the reported cycle and every resolution result are unchanged. No depth limit was added. The unknown-parent check was already a flat loop.
- **After.**
  - 3,000- and 100,000-level chains validate and resolve in both formats. So does a 1,000,000-level chain, which takes about 10 s; that was a one-off probe, not a test.
  - A cycle closing a 100,000-level chain is refused with an `MCPack:` error naming every role on it.
  - Before, all of these threw `RangeError`.
- **Equivalence.**
  - The existing roles tests pass unchanged.
  - A differential run against the `8f35ac7` build (not committed) matched on 20,000 random v1, v2 and mixed configs: 62,329 comparisons, with and without options, on snapshots and on raw configs.
  - It also matched on 30,000 random inheritance graphs: 20,804 identical cycle messages and 9,196 identical resolutions.
- **Tests.** 15 new tests: 14 in `test/roles.test.ts` and 1 in `test/build.test.ts`.
  - 3,000- and 100,000-level chains: accepted and resolved, the no-options v1 path, a closing cycle, and an unknown parent.
  - A 100,000-level chain checked inside an async call that already has 2,000 frames on the stack.
  - A 3,000-level chain through `createMCPackServer`'s async `tools/call` handler.
  - The tests that need more than about 2,343 levels of recursion fail on the old source with `RangeError`. The 3,000-level cycle and unknown-parent checks pass on both, as expected.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
