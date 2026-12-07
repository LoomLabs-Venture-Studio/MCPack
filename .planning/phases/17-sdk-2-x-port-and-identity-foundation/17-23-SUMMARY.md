---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 23
subsystem: auth
tags: [rbac, roles, entry-points, adr-004, r-36, rr-1, rr-2, rr-3, rr-4, typescript]

# Dependency graph
requires:
  - phase: 17-02
    provides: "snapshotRoleConfig(roles, toolNames, { mode, allowAll }) with the v2 role rules (RR-1 to RR-4); MCPackConfig.allowAll"
provides:
  - "createMCPackServer and mcpack enforce the v2 role rules at startup in enforce mode"
  - "Both entry points accept at runtime what RoleConfig allows: the v2 { inherits, tools } format and allowAll (QA L-4)"
  - "snapshotRoleConfig's options are required; the v1.1.1 fallback is gone"
  - "allowAll: true no longer skips the RR-2 tool-name check"
  - "Entry-point tests for L-4 and RR-1 to RR-4 in build and wrap mode"
affects: [17-12, 17-13, 17-14, 17-21]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Entry points pass { mode: 'enforce', allowAll: config.allowAll === true }; only the boolean true turns allowAll on"
    - "Wrap-mode refusal tests assert both original handlers are still in place (expectRefused helper)"

key-files:
  created: []
  modified:
    - src/build.ts
    - src/wrap.ts
    - src/roles.ts
    - test/build.test.ts
    - test/wrap.test.ts
    - test/roles.test.ts

key-decisions:
  - "allowAll: true still refuses a tool named like an Object.prototype member (RR-2 has no allowAll exception); approved by the lead"
  - "allowAll counts only when it is exactly true; 'true', 1 and {} leave omitted roles refused; approved by the lead"
  - "defaultRole named like an Object.prototype member keeps its v1.1.1 behaviour (warn, no tools); deferred to 17-12 by the lead"
  - "validateRoleConfig stays as a standalone helper with its tests; roleValueError, used only by the fallback, is deleted"

patterns-established:
  - "Each changed v1.1 test keeps its original assertion under allowAll: true and adds the refusal next to it"

requirements-completed: [R-36, REQ-v2-v1-compat]

# Metrics
duration: about 7 min of work before the approval wait, plus the final step after it
completed: 2026-12-06
---

# Phase 17 Plan 23: v2 role rules wired into both entry points Summary

**`createMCPackServer` and `mcpack` now pass `{ mode: 'enforce', allowAll: config.allowAll === true }` to `snapshotRoleConfig`. Both entry points therefore refuse at startup every configuration RR-1 to RR-4 forbid, and accept the v2 `{ inherits, tools }` format and `allowAll: true` that the exported `RoleConfig` type already allowed (QA L-4).**
- `snapshotRoleConfig`'s options are now required, and the v1.1.1 fallback is deleted, so no path skips the v2 rules.
- Wiring the options exposed a gap, which is fixed: `allowAll: true` skipped the RR-2 tool-name check.

## Status

| Part | State |
|---|---|
| Task 1: build mode passes the role options; build-mode tests updated | Done (`3260c80`) |
| Task 2: wrap mode passes the role options; wrap-mode tests updated; RR-2 under `allowAll` | Done (`750de70`) |
| Task 2: `snapshotRoleConfig` options required, v1.1.1 fallback deleted, `test/roles.test.ts` updated | Done (`1b65762`), after the lead approved editing `test/roles.test.ts` |

## Performance

- **Started:** 2026-12-06T07:19:21Z
- **First part completed:** 2026-12-06T07:26:22Z (Tasks 1 and 2 without the fallback deletion, which waited for approval)
- **Completed:** 2026-12-06T15:05:32Z (the fallback deletion and this summary, after the approval)
- **Tasks:** 2 of 2
- **Files modified:** 6 (`src/build.ts`, `src/wrap.ts`, `src/roles.ts`, `test/build.test.ts`, `test/wrap.test.ts`, `test/roles.test.ts`)

## Accomplishments

- **Both entry points apply the v2 rules.** Each passes the options in enforce mode, the only mode in Phase 17 (D-17-20). A refusal happens before any work: before the engine, the index or the embedding provider in build mode, and before either handler is replaced in wrap mode.
- **QA L-4 closed for the runtime.** `RoleConfig` allows `{ inherits, tools }` entries and `MCPackConfig` has `allowAll`. Before this plan, both entry points threw on a v2 entry (the v1.1.1 path accepted only `'*'` or a list) and ignored `allowAll`. Now both accept them, and tests through each entry point show it.
- **No v1.1.1 path left.** `snapshotRoleConfig(roles, toolNames, options)` requires `options` and always applies the v2 rules. The no-options branch is deleted, along with `roleValueError`, which only that branch used. A JavaScript caller that leaves `options` out gets an error; there is no silent fallback, and a test pins this.
- **RR-2 under `allowAll`.** `snapshotRoleConfigV2` returned `undefined` for `allowAll: true` before its tool-name check. So a server that listed `toString`, or a build config with a `__proto__` tool, started when `allowAll` was set. Both `allowAll` accept paths now run the same check first (`allowEveryTool` → `refusePrototypeToolNames`).
- **v1.1 tests updated only where the v2 rules change the result.** All 74 are in the table below.

## Test count and coverage

| | Before (base `d1525c3`) | After `750de70` | After (`1b65762`) |
|---|---|---|---|
| Test files | 19 | 19 | 19 |
| Tests | 792 | 824 | **825** |
| Statements | 99.88% (882/883) | 99.88% (885/886) | **99.88% (861/862)** |
| `src/roles.ts` / `src/build.ts` statements | 100% / 100% | 100% / 100% | 100% / 100% |
| `src/wrap.ts` statements | 98.57% | 98.57% | 98.57% |

- **Tests:** +16 build, +16 wrap and +1 roles. In the roles file, the `viewer = {}` case moved out of an `it.each` into its own test, so its count did not change; the +1 is "a caller that leaves options out gets an error, never a fallback".
- **Statements:** the total falls from 886 to 862 because the deleted fallback's statements are gone.
- `npm run typecheck && npm run build && npm run test:coverage` exits 0.
- The one uncovered statement is still the existing `src/wrap.ts:41` (`fakeExtra.sendRequest`), which this plan did not touch.

## Task Commits

1. **Task 1: build mode passes the role options; build-mode tests updated.** `3260c80` (fix). Files: `src/build.ts`, `test/build.test.ts`.
2. **Task 2a: wrap mode passes the role options; `allowAll` keeps the RR-2 tool check.** `750de70` (fix). Files: `src/wrap.ts`, `src/roles.ts`, `test/wrap.test.ts`, `test/build.test.ts` (the two `allowAll` RR-2 cases, which test the `roles.ts` fix).
3. **Task 2b: `snapshotRoleConfig` options required; v1.1.1 fallback removed.** `1b65762` (fix). Files: `src/roles.ts`, `test/roles.test.ts`.

**Plan metadata:** `e2e7387` (the first version of this summary) and the `docs(17-23)` commit that updates it. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Files Created/Modified

- `src/build.ts`: `snapshotRoleConfig(config.roles, toolNames, { mode: 'enforce', allowAll: config.allowAll === true })`, with a comment saying why.
- `src/wrap.ts`: the same call in `mcpack()`, still before the engine starts and before the handlers are replaced.
- `src/roles.ts`:
  - `snapshotRoleConfig` takes a required `options: RoleSnapshotOptions` and calls the v2 path. The `if (options !== undefined)` dispatch, the v1.1.1 body under it and `roleValueError` are deleted.
  - New `allowEveryTool` and `refusePrototypeToolNames`. The second is the existing RR-2 tool-name loop, moved out unchanged.
  - Doc comments updated: `RoleSnapshotOptions`, `snapshotRoleConfig`, `validateRoleConfig` ("a standalone helper; snapshotRoleConfig no longer calls it"), and `resolveRoleAccess`'s pointer from `validateRoleConfig` to `snapshotRoleConfig`.
- `test/build.test.ts`, `test/wrap.test.ts`, `test/roles.test.ts`: the changes in the next table, plus a new `describe` block in each of the first two, "applies the v2 role rules" (16 tests each), and one new test in `test/roles.test.ts`.

## Documented v2 changes

Every existing v1.1 test whose configuration or expectation changed. No assertion was deleted without a v2 replacement. `git diff --numstat d1525c3 HEAD` shows more insertions than deletions in every test file: `build.test.ts` +175/−38, `wrap.test.ts` +188/−19, `roles.test.ts` +68/−44.

**Shared changes:**
- **Rows marked "allowAll".** The test relied on omitted roles meaning "no RBAC". Under RR-3 that config is now refused, so the test passes `allowAll: true` and keeps every assertion. In build mode `makeConfig()` becomes `makeConfig({ allowAll: true })`; in wrap mode `mcpack(server)` becomes `mcpack(server, { allowAll: true })`.
- **Rows marked "ENFORCE only".** The test called `snapshotRoleConfig` without options. It now passes `ENFORCE` (`{ mode: 'enforce' }`, as both entry points do), and its expectations are unchanged: the v2 path gives the same result and the same message text.

### Build and wrap mode (Tasks 1 and 2a)

| # | File | Test | Before | After | Rule |
|---|---|---|---|---|---|
| 1 | build | returns MCPackServer with server and handle properties | `makeConfig()` | allowAll | RR-3 |
| 2 | build | tools/list returns exactly one tool named search_tools | `makeConfig()` | allowAll | RR-3 |
| 3 | build | tools/call with search_tools returns search results | `makeConfig()` | allowAll | RR-3 |
| 4 | build | tools/call routes to correct handler by tool name | `makeConfig()` | allowAll | RR-3 |
| 5 | build | handler receives MCPackHandlerContext with toolName, sessionId, role | `makeConfig({ tools, defaultRole: 'admin' })` | allowAll added | RR-3 |
| 6 | build | string return from handler becomes text content | `makeConfig()` | allowAll | RR-3 |
| 7 | build | object return from handler becomes JSON.stringify text content | `makeConfig()` | allowAll | RR-3 |
| 8 | build | ToolCallResult-shaped return passes through as-is | `makeConfig()` | allowAll | RR-3 |
| 9 | build | null/undefined return from handler becomes empty text content | `makeConfig({ tools })` | allowAll added | RR-3 |
| 10 | build | unknown tool returns isError true with "Unknown tool: {name}" | `makeConfig()` | allowAll | RR-3 |
| 11 | build | handler throwing returns isError true with Tool failed message | `makeConfig({ tools })` | allowAll added | RR-3 |
| 12 | build | duplicate tool names warn and last definition wins | `makeConfig({ tools })` | allowAll added | RR-3 |
| 13 | build | successful tools/call marks tool as loaded in session | `makeConfig()` | allowAll | RR-3 |
| 14 | build | stats() returns correct session and tool counts | `makeConfig()` | allowAll | RR-3 |
| 15 | build | destroy() cleans up session registry | `makeConfig()` | allowAll | RR-3 |
| 16 | build | session ID falls back to \_\_stdio\_\_ when absent from extra | `makeConfig({ tools })` | allowAll added | RR-3 |
| 17 | build | "a tool named like an Object.prototype member is granted as a tool when listed in a role", now "RR-2: … is refused at startup, even when a role lists it" | A `toString` tool listed by `reader` is callable; `delete_account` is denied | `createMCPackServer` throws `MCPack: "toString" is used as a tool name, but it is the name of an Object.prototype member, which MCPack refuses. Rename the tool.` | RR-2 |
| 18 | build | "omitting roles still runs without RBAC", now "RR-3: omitting roles is refused at startup; with allowAll: true it runs without RBAC" | No roles: `delete_account` returns `deleted` | No roles: throws `MCPack: config.roles is missing, so no caller could see any tool.` With `allowAll: true`: `deleted` | RR-3 |
| 19 | build | "an explicit roles: undefined still runs without RBAC", now "RR-3: an explicit roles: undefined is refused at startup; with allowAll: true it runs without RBAC" | `roles: undefined`: `deleted` | `roles: undefined`: throws the same message. Plus `allowAll: true`: `deleted` | RR-3 |
| 20 | build | throws at setup for a string role value (describe renamed to "…not '\*', a list or { inherits, tools }") | `must be '*' or an array of tool and role names, but it is the string "so".` | `must be '*', an array of tool and role names, or { inherits, tools }, but it is the string "so".` (still refused) | v2 format (D-17-26) |
| 21 | wrap | returns MCPackHandle with destroy() and stats() methods | `mcpack(server)` | allowAll | RR-3 |
| 22 | wrap | tools/list returns exactly one tool named search_tools | `mcpack(server)` | allowAll | RR-3 |
| 23 | wrap | tools/call with search_tools invokes engine and returns SearchToolResponse JSON | `mcpack(server)` | allowAll | RR-3 |
| 24 | wrap | tools/call with non-search_tools forwards to original handler | `mcpack(server)` | allowAll | RR-3 |
| 25 | wrap | "all tools/call pass through when no roles configured", now "RR-3: no roles is refused at setup; with allowAll: true all tools/call pass through" | No roles: `delete_account` forwarded (`original:delete_account`) | No roles: rejects `MCPack: config.roles is missing, …` and leaves `tools/call` untouched. With `allowAll: true`: forwarded as before | RR-3 |
| 26 | wrap | falls back to config.tools when original tools/list throws | `{ tools: MOCK_TOOLS }` | allowAll added | RR-3 |
| 27 | wrap | stats() returns correct session and tool counts | `mcpack(server)` | allowAll | RR-3 |
| 28 | wrap | destroy() cleans up session registry | `mcpack(server)` | allowAll | RR-3 |
| 29 | wrap | session ID falls back to STDIO_SESSION_ID when absent from extra | `mcpack(server)` | allowAll | RR-3 |
| 30 | wrap | includes tool name in error message when original handler throws | `mcpack(server)` | allowAll | RR-3 |
| 31 | wrap | returns Unknown tool error when no original call handler exists | `mcpack(server)` | allowAll | RR-3 |
| 32 | wrap | rejects at setup for a string role value (describe renamed as in row 20) | v1 wording | v2 wording as in row 20 (still refused) | v2 format (D-17-26) |
| 33 | wrap | follows nextCursor so tools on later pages are indexed | `mcpack(server)` | allowAll | RR-3 |
| 34 | wrap | stops when a server ignoring the cursor repeats it, without duplicating tools | `mcpack(server)` | allowAll | RR-3 |
| 35 | wrap | stops after 1000 pages for a server that never stops paginating | `mcpack(server)` | allowAll | RR-3 |
| 36 | wrap | config.tools is still used when page 1 fails | `{ tools: MOCK_TOOLS }` | allowAll added | RR-3 |
| 37 | wrap | config.tools is still used when the server lists no tools on any page | `{ tools: MOCK_TOOLS }` | allowAll added | RR-3 |

No existing build or wrap test relied on a v1 inheritance cycle, so there is no RR-4 row there. The new tests cover RR-4 in both formats.

### `test/roles.test.ts`: the 37 tests that called `snapshotRoleConfig` without options (Task 2b)

| # | Test | Before | After | Reason |
|---|---|---|---|---|
| 38 | "returns undefined for an omitted roles config", now "… only with allowAll: true; without it, refuses" | No options: `undefined` | `{ mode: 'enforce', allowAll: true }`: `undefined`. `ENFORCE` without `allowAll`: throws `MCPack: config.roles is missing, so no caller could see any tool.` | RR-3 |
| 39 | returns a frozen, prototype-free deep copy | The copy equals the v1 source; `copy.viewer` is a frozen array, not the shared one; pushing to it throws `TypeError` | `ENFORCE`. The copy equals the converted entries `{ viewer: { inherits: [], tools: ['toolA'] }, editor: { inherits: ['viewer'], tools: ['toolB'] }, admin: { inherits: [], tools: '*' } }`. Prototype `null`, map and `viewer` entry frozen as before. `viewer.tools` is not the shared array, and pushing to it throws `TypeError` | v1 lists are converted (D-17-26) |
| 40 | is not affected by later changes to the source | `copy.viewer` and `copy.support` equal `['toolA']` | `ENFORCE`. Both equal `{ inherits: [], tools: ['toolA'] }`; keys and the `toolB` denial unchanged | v1 lists are converted |
| 41 | copies own keys only | No options | ENFORCE only | — |
| 42 | "an own "__proto__" role is refused at startup by the v2 rules; the v1.1.1 copy still resolves it", now "…; resolution reads it as an own key only" | v2: refused. No options: the copy has an own `__proto__`, and `child` resolves `toolA` without throwing | v2 refusal unchanged. The own-key and resolution assertions (`Object.hasOwn`, no throw, `true`) now run on the raw config, because the snapshot refuses it and returns no copy | RR-2 (lead condition 4) |
| 43 | validates the copy | No options: `{}` and `{ toolA: '*' }` refused | ENFORCE only (same messages: v2 starts with the same text) | — |
| 44–53 | `snapshotRoleConfig refuses roles = %s` for `null`, `false`, `0`, `''`, `true`, `1`, `'admin'`, `[]`, `['admin']`, a function | `MCPack: config.roles must be an object of role definitions, or left out entirely to run without RBAC` | `ENFORCE`: `MCPack: config.roles must be an object of role definitions, but it is ` (still refused) | The v2 wording drops "or left out entirely to run without RBAC", which RR-3 made untrue |
| 54 | explains how a YAML roles key can load as null | No options | ENFORCE only (same text) | — |
| 55 | describes the value it refused | No options | ENFORCE only (same described values) | — |
| 56 | "roles = undefined still means no RBAC", now "roles = undefined means no RBAC only with allowAll: true; without it, the snapshot refuses it" | No options: `undefined`; resolution with `undefined` sees every tool | `ENFORCE` throws `MCPack: config.roles is missing`. `allowAll: true` gives `undefined`. The resolution assertions are unchanged | RR-3 (lead condition 2) |
| 57 | refuses a string role value that would be read character by character (describe renamed to "role values must be '\*', an array of strings or { inherits, tools }") | `must be '*' or an array of tool and role names, but it is the string "so".` | `ENFORCE`: `must be '*', an array of tool and role names, or { inherits, tools }, but it is the string "so".` | v2 format wording |
| 58–66 | `refuses viewer = %s` for `''`, `'all'`, `null`, `undefined`, `1`, `true`, `['toolA', 1]`, `['toolA', null]`, `[, 'toolA']` | `must be '*' or an array of tool and role names, but it is <value>.` | `ENFORCE`: `must be '*', an array of tool and role names, or { inherits, tools }, but it is <value>.` (same described value) | v2 format wording |
| 67 | `refuses viewer = {}`, moved out of the table into "refuses viewer = {}, which v2 reads as an { inherits, tools } entry without tools" | `must be '*' or an array …, but it is an object.` | `ENFORCE`: `MCPack: role "viewer" has no tools. Set tools to '*', to an array of tool names, or to [] for a role that only inherits.` (still refused) | v2 reads an object as an entry, which needs `tools` (D-17-26) |
| 68–71 | `accepts viewer = %s` for `'*'`, `[]`, `['toolA']`, `['admin', 'toolA']` | No options: accepted | ENFORCE only (still accepted) | — |
| 72 | 17-02's pin "accepts what the v2 rules refuse, returns v1 lists and prints no deprecation warning" (describe "snapshotRoleConfig without options keeps the v1.1.1 behaviour (until 17-23)"), now "refuses what the v1.1.1 path accepted, and converts v1 lists with the deprecation warning" (describe "snapshotRoleConfig has no v1.1.1 path any more (17-23)") | No options: omitted roles give `undefined`; the cycle `{ a: ['b'], b: ['a'] }` is accepted; a `"constructor"` role is accepted; no warning | `ENFORCE`: omitted roles refused (RR-3), the cycle refused naming `"a" -> "b" -> "a"` (RR-4), the `"constructor"` role refused (RR-2), no warning for the refused snapshots; a v1 list is converted with exactly one warning | The fallback is deleted |
| 73–74 | "L-1 (v1, no options): a 3,000-level / 100,000-level chain resolves, as both entry points use it today", now "L-1 (v1): a 3,000-level / 100,000-level chain resolves through the ENFORCE snapshot and on the raw v1 config" | No-options snapshot of the v1 chain resolves to `EXPECTED`; so does the raw v1 config | `ENFORCE` snapshot of the v1 chain resolves to the same `EXPECTED`; the raw-config assertion is kept | The fallback is deleted (lead condition 3) |

**On the lead's conditions:**
- **Condition 2: omitted roles refused at the function level.**
  - Rows 38, 56 and 72 each assert that `snapshotRoleConfig(undefined, …, ENFORCE)` throws `MCPack: config.roles is missing`.
  - A dedicated function-level test already existed from 17-02: "RR-3: omitted roles are refused", which asserts the full message. So no separate duplicate was added.
- **Condition 3: deep chains.** Both sizes are kept on v1 input under `ENFORCE`, and no test was deleted.
  - The snapshot half of rows 73–74 asserts the same thing as the existing v1 cases of "L-1 (%s): a N-level chain is accepted and resolves to every tool on it".
  - The raw-config half is not covered anywhere else, so the tests are not identical.
- **Condition 5: message strings.** Changed only in rows 44–53, 57, 58–66 and 67, where the v2 path words the refusal differently. The "ENFORCE only" rows keep their strings because the v2 text starts with them.

**New test in `test/roles.test.ts`:** "a caller that leaves options out gets an error, never a fallback". It casts `undefined` to the options type and asserts that both an omitted-roles call and a cyclic config throw. It guards against the fallback coming back (MF1 below).

**Tests deliberately left unchanged:**
- **Tests that reject before the role snapshot** keep `mcpack(server)` with no roles. That covers "no tools found", "`_requestHandlers` not found", the three N1 page-failure tests, N2, and "a failing page 1 still reports that no tools were found". Their error still fires first, because roles are checked after tool discovery.
- **`it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])` for `defaultRole`** (4 cases each in the build and wrap files). `defaultRole` is not part of the role config, so it still warns and sees no tools. The lead deferred this to 17-12.
- **Tests with v1 role lists** pass unchanged. They now print the deprecation warning, which none of them asserts against.
- **`roles.test.ts` tests that never call `snapshotRoleConfig`** are unchanged. That covers `resolveRoleAccess`, `isToolAllowed`, `validateRoleConfig` and the "fail closed if roles = %s reaches them" cases.

**Warning counts (lead's item 1).** No exact `console.warn` count needed changing.
- `build.test.ts` and `wrap.test.ts` check warnings with `toHaveBeenCalledWith`. Their only `toHaveBeenCalledTimes` calls count the tools/list spy.
- `hybrid-ranking.test.ts` and `semantic-index-build.test.ts` construct `MCPackEngine` directly and never reach `snapshotRoleConfig`. Both pass unchanged and were not edited.
- `test/analytics-integration.test.ts` (in the plan's list) also needed no change.

## New tests in the build and wrap files

Each file has a new `describe` block, "applies the v2 role rules at startup" (build) or "… at setup" (wrap), with 16 tests per file:

| Test | Build | Wrap |
|---|---|---|
| L-4: v2 `{ inherits, tools }` accepted and resolved (search, allowed call, denied call), no deprecation warning | 1 | 1 |
| L-4: `allowAll: true` without roles; every tool visible and callable | 1 | 1 |
| v1 lists: exactly one deprecation warning, with the exact text and count | 1 | 1 |
| RR-3: `allowAll` set to `'true'`, `1` or `{}` still refuses omitted roles | 3 | 3 |
| RR-3: `allowAll: true` with roles refused, before the embedding provider is called | 1 | 1 |
| RR-3: empty roles with a `defaultRole` refused | | 1 |
| RR-1: a v2 `tools` entry naming a role refused | 1 | 1 |
| RR-2: a prototype-named tool with `allowAll: true` (build: roles omitted and `{}`; wrap: a server listing `toString`, with roles and with `allowAll`) | 2 | 1 |
| RR-2: prototype name as a role name, an `inherits` entry, a v2 `tools` entry | 3 | 3 |
| RR-4: a cycle refused, in v2 and in v1 format | 2 | 2 |
| RR-4: an unknown parent refused | 1 | 1 |

Every wrap-mode refusal test also checks that both original handlers are still in place.

## Acceptance criteria (re-run after `1b65762`)

| Criterion | Result |
|---|---|
| T1: `grep -n "allowAll" src/build.ts` finds the option | PASS (line 72) |
| T1: `npx vitest run test/build.test.ts test/analytics-integration.test.ts` passes | PASS (82/82) |
| T1: each changed build test has a row; no test file has only deletions | PASS (rows 1–20; +175/−38) |
| T2: `grep -n "allowAll" src/wrap.ts` finds the option | PASS (line 131) |
| T2: `grep -n "options?:" src/roles.ts` finds no optional options on `snapshotRoleConfig` | PASS (0 hits) |
| T2: `npx vitest run test/roles.test.ts -t "RR-"` passes | PASS (178 passed) |
| T2: `npm run test:coverage` at or above 99% statements | PASS (99.88%, 861/862) |
| T2: the table covers every changed test in both tasks | PASS (rows 1–74) |
| Plan verification: `npm run typecheck && npm run build && npm run test:coverage` | PASS (exit 0, 825/825) |
| Truth: both entry points enforce the v2 rules in enforce mode; RR-1 to RR-4 hold through them | PASS |
| Truth: `snapshotRoleConfig`'s options are required; the fallback is gone | PASS |
| Truth: every changed v1.1 test is listed with its reason; no assertion deleted without a replacement | PASS |
| Truth: each task's commit leaves the suite green | PASS (`3260c80`: 806/806; `750de70`: 824/824; `1b65762`: 825/825) |

## Mutation check (key tests can fail)

Each break was applied, the listed suites were run, and the file was restored from a backup. The restored files pass.

**Round 1: entry points** (`3260c80` and `750de70`; `build.test.ts` and `wrap.test.ts`):

| Break | Tests that fail |
|---|---|
| M1: `build.ts` passes no options (back to the v1.1.1 path) | 19 |
| M2: `build.ts` uses `Boolean(config.allowAll)` instead of `=== true` | 3 (the RR-3 `'true'` / `1` / `{}` cases) |
| M3: `wrap.ts` passes no options | 16 |
| M4: `wrap.ts` uses `Boolean(config.allowAll)` | 3 |
| M5: `allowEveryTool` skips `refusePrototypeToolNames` | 3 (both build `allowAll` RR-2 cases and the wrap `toString` case) |

**Round 2: the deleted-fallback area** (`1b65762`; `roles.test.ts`, `build.test.ts` and `wrap.test.ts`, 435 tests). The restored file passes 435/435.

| Break | Tests that fail |
|---|---|
| MF1: the v1.1.1 fallback restored verbatim (`src/roles.ts` as of `750de70`) | 1 ("a caller that leaves options out gets an error, never a fallback") |
| MF2: a missing options object silently means `allowAll: true` | 1 (same test) |
| MF3: omitted roles accepted without `allowAll` (the old no-RBAC default) | 15 (including rows 38, 56 and 72 and the entry-point RR-3 tests) |
| MF4: v1 lists kept as lists, not converted (the v1.1.1 snapshot shape) | 58 (including rows 39, 40, 72, 73 and 74) |
| MF5: an empty object `{}` accepted as a role | 1 (row 67) |

MF1 shows that only the new guard test catches a restored fallback. Every other test passes options, so the fallback could not affect them. That is why the guard test was added.

## Other checks (re-run after `1b65762`)

- **CI's "core vs SDK floor 1.0.0".** Ran `npm install --no-save @modelcontextprotocol/sdk@1.0.0`, then typecheck (0 errors) and `npm test` (825/825 pass). Restored with `git checkout package-lock.json && npm ci`; the SDK is back to 1.32.2 and the tree is clean. It also passed after `750de70` (824/824).
- **Test-file typecheck with a throwaway tsconfig, not committed.**
  - The config extends the root tsconfig with `noEmit`, `rootDir` set to the repository and `typeRoots` set to its `node_modules/@types`. It includes `src`, `test`, `packages/*/src` and `packages/*/test`.
  - It was run on this branch and on a clean detached checkout of `origin/feat/17-sdk2-port`.
  - Both report 23 errors, the same set apart from line numbers: `core.test.ts` 14, `analytics-integration.test.ts` 4, `semantic-index-build.test.ts` 1, and 4 in the embeddings package. The lead counted 22; this include list picks up one more pre-existing error in the embeddings package.
  - `build.test.ts`, `wrap.test.ts` and `roles.test.ts` have 0 errors, so no call without options is left. No new errors.

## Decisions for CTO review

1. **RR-2 holds under `allowAll: true`. This changes 17-02 behaviour in `src/roles.ts`; approved by the lead.**
   - ADR-004 decision 13 and RR-2 refuse a tool named like an `Object.prototype` member, with no `allowAll` exception.
   - **Before:** `allowAll: true` returned before the tool-name loop, so such a tool was accepted.
   - **After:** it is refused. Fail closed.
   - The other refusals keep their order. It is in Task 2's commit `750de70`.
2. **`allowAll` counts only when it is exactly `true`.** Approved by the lead. Tests pin that `'true'`, `1` and `{}` still refuse omitted roles.
3. **A `defaultRole` named like a prototype member is not refused at startup.** It still warns and sees no tools, which already fails closed. The lead deferred this to 17-12.
4. **`validateRoleConfig` stays, `roleValueError` goes.**
   - After the fallback deletion, no code under `src/` calls `validateRoleConfig`. It stays as an exported standalone helper with its tests, so no assertion disappears, and its doc comment says so.
   - `roleValueError` had no other caller and is deleted.
   - Whether to remove `validateRoleConfig` and its tests later is open.
5. **Describe titles renamed** to match the v2 behaviour: two in the build and wrap files, and three in `roles.test.ts` ("roles must be an object; only allowAll: true means "no RBAC"", "role values must be '\*', an array of strings or { inherits, tools }", "snapshotRoleConfig has no v1.1.1 path any more (17-23)").
6. **The deprecation warning is not silenced in tests that use v1 lists** but don't check warnings. It prints to stderr during the run.
7. **No runtime guard for a missing `options`.** TypeScript requires it, and `snapshotRoleConfig` is not exported from the package entry. A JavaScript caller that leaves it out gets a `TypeError` at startup, which fails closed; a test pins that it throws.

## Deviations from Plan

**1. [Rule 2 - Missing critical] `allowAll: true` skipped the RR-2 tool-name check**
- **Found during:** Task 2. The new wrap test with a server listing `toString` and `allowAll: true` resolved instead of rejecting.
- **Issue:** `snapshotRoleConfigV2` returned `undefined` for `allowAll` before checking tool names.
- **Fix:** Both `allowAll` accept paths run `refusePrototypeToolNames` first.
- **Files modified:** `src/roles.ts`, plus tests in `test/build.test.ts` and `test/wrap.test.ts`.
- **Verification:** M5 makes 3 tests fail. `test/roles.test.ts` needed no change for it.
- **Committed in:** `750de70`

**2. [Scope gap, approved] `test/roles.test.ts` is not in the plan's `files_modified`**
- **Found during:** Task 2. Making `options` required broke 37 tests that called `snapshotRoleConfig` without options.
- **Resolution:** Execution stopped at that step and asked the lead. The lead approved editing the file, under six conditions, all met above. The work was split into `750de70` (before approval) and `1b65762` (after).

---

**Total deviations:** 1 auto-fixed (missing critical), 1 approved scope gap.
**Impact on plan:** None on the deliverables. Every acceptance criterion and must-have truth passes.

## Issues Encountered

- A post-commit `graphify` hook rebuilds `graphify-out/`. The folder is in `.gitignore`, so nothing extra was staged.
- **For 17-21 (docs).** Examples that call `mcpack` without roles now fail at startup: the README quick-start example (`README.md` line 35) and both examples in `docs/semantic-search.md` (lines 45 and 70). The upgrade notes should say "define roles or set `allowAll: true`". Examples with v1 lists now print the deprecation warning. `mcpack`'s JSDoc still calls `config` "optional"; in effect it now needs `roles` or `allowAll`.

## Private-names check

`grep -ciF -f …/private-terms.txt <file>` returned **0** for `src/build.ts`, `src/wrap.ts`, `src/roles.ts`, `test/build.test.ts`, `test/wrap.test.ts`, `test/roles.test.ts`, all five commit messages and this summary. No absolute local paths in any committed file.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-13 and 17-14** (the ports) can rely on both entry points already applying the v2 rules, with no fallback left. They replace the hard-coded `mode: 'enforce'` with `config.mode` once `resolveGateMode` exists.
- **17-12** owns the RR-2 refusal of role-mapping targets and the `defaultRole` question (decision 3).
- **17-21** has the docs notes above.

## Self-Check: PASSED

- `git log --oneline --grep="17-23"` lists `3260c80`, `750de70`, `e2e7387` and `1b65762` on the local branch `feat/17-23` (not pushed); the summary update follows them.
- Every acceptance criterion and must-have truth was re-run after `1b65762` (table above).
- Plan-level verification `npm run typecheck && npm run build && npm run test:coverage`: exit 0, 825/825, 99.88% statements.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
