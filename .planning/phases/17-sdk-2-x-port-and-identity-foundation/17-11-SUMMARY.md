---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 11
subsystem: gate
tags: [gate, call-tool, rbac, opaque-denial, sdk-2x, ct-1, ct-2, ct-3, ct-4, r-11, typescript]

# Dependency graph
requires:
  - phase: 17-07
    provides: "engine.searchToolDefinition, engine.searchTools(args, { role, owner, implicitHandle }), engine.mintSessionHandle"
  - phase: 17-02
    provides: "isToolAllowed and the v2 role snapshot; RESERVED_TOOLS, Principal and CallToolArguments in src/contracts.ts"
provides:
  - "src/gate.ts: createGate, CALL_TOOL_DEFINITION, CALL_TOOL_SHAPE_ERROR, parseCallToolArguments, assertNoReservedToolNames, toSdkTools"
  - "src/backend.ts: GateHandlerContext, ToolBackend, BuildToolDefinition, createBuildBackend, normalizeResult, toolFailure"
  - "test/support/gate-harness.ts: connectGate (with lastResultJson for byte-level checks) and testPrincipal"
  - "CT-1 to CT-4 proven at the gate, through a real SDK 2.x client"
affects: [17-13, 17-14, 17-17, 17-19]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "One routing function (callTool) behind the tools/call handler; one callPath for direct and call_tool calls; one deny() site"
    - "Arguments reach the backend as a structuredClone copy, without a top-level __proto__ key"
    - "Parity tests compare parsed results, the bytes the server sent, events without timestamps and handler payloads"

key-files:
  created:
    - src/gate.ts
    - src/backend.ts
    - test/support/gate-harness.ts
    - test/gate.test.ts
    - test/call-tool.test.ts
  modified: []

key-decisions:
  - "The gate drops a top-level __proto__ key from the argument copy, because the SDK drops it from a direct call's arguments but not from call_tool's inner arguments"
  - "No principal: every tools/call is refused with Unknown tool, search_tools included, even with allowAll"
  - "A role mapping that throws or returns a non-string gives no role (fail closed)"
  - "Gate.callTool takes an optional fifth argument { implicitHandle } so it is exactly what the tools/call handler runs"
  - "createBuildBackend: the last duplicate wins for both handler and indexed definition; a tool without a handler function is refused at startup"

patterns-established:
  - "Mutation checks scripted against src/gate.ts with a guaranteed restore; equivalent mutants named with the evidence"

requirements-completed: [R-11, REQ-v2-engine-once, REQ-v2-build-mode-first, REQ-v2-no-token-passthrough, REQ-v2-schema-delivery]

# Metrics
duration: 19min
completed: 2026-12-06
---

# Phase 17 Plan 11: The transport-agnostic gate Summary

**MCPack now has a gate that serves the standard surface (`search_tools` and `call_tool`) on a fresh low-level SDK 2.x `Server` per connection.**
- **One call path.** Every tool call, direct or through `call_tool`, goes through one `callPath` with one refusal condition, and gets exactly `Unknown tool: <name>`.
- **Byte-identical answers.** A refused name gives the same bytes on the wire and the same analytics event whether it is hidden, unknown, reserved or outside the snapshot, and whichever way it was called.
- **Handlers get only what the gate gives them.** Build handlers receive a structured clone of the arguments and a frozen four-key context. No token, `AuthInfo`, session ID or request `_meta` reaches them.
- **CT-4 found a real parity break, now fixed.** The SDK drops a top-level `__proto__` argument key from a direct call but not from `call_tool`'s inner arguments.

## Performance

- **Duration:** about 19 min
- **Started:** 2026-12-06T20:41:38Z
- **Completed:** 2026-12-06T21:00:31Z
- **Tasks:** 3 of 3
- **Files:** 5 created, 0 modified

## Accomplishments

- **`src/gate.ts`.**
  - `createGate` captures the engine, roles, backend and a copy of the tool-name snapshot once (D-17-05). It refuses reserved user tool names, which covers build and wrap mode alike.
  - `newServer(principal, { implicitHandle })` only constructs a `Server` and registers `tools/list` and `tools/call`. The principal is an argument: nothing is read from `initialize`, client info, session IDs or headers (R-21, D-17-17).
  - The `tools/call` handler calls `gate.callTool`, so the programmatic entry and the wire are one function.
  - `search_tools` goes to `engine.searchTools`. `call_tool` is parsed from own data properties only. Every other name goes to `callPath`.
- **`callPath`'s single refusal condition:** no principal, a reserved name, a name outside the snapshot, or `!isToolAllowed(name, role, roles)`. A refusal records one `denial` event and returns `Unknown tool: <name>`, built in exactly one place (`deny`).
  - An allowed call gets a structured clone of its arguments, without a top-level `__proto__` key, and a frozen `{ toolName, principal, role, signal }` context.
  - A result without `isError: true` records one `call` event. A backend that rejects gives `Tool "<name>" failed: …` and no event.
- **`src/backend.ts`.**
  - The contracts 17-13, 17-14, 17-17 and 17-19 build on: `GateHandlerContext`, `ToolBackend` and `BuildToolDefinition`.
  - `createBuildBackend`: a dispatch `Map`; duplicate names keep the v1.1.1 warning; a tool with no handler function is refused.
  - `normalizeResult`, unchanged from v1.1.1, and `toolFailure`, the v1.1.1 failure text. `src/build.ts` is untouched; 17-13 deletes its old copies.
- **Tests run through a real SDK 2.x `Client` over `InMemoryTransport`.**
  - `test/gate.test.ts`: 59 tests.
  - `test/call-tool.test.ts`: 26 tests, including CT-4's 500 + 200 generated cases.
  - Every parity check compares the parsed result (`toEqual`), the result's JSON as the server put it on the transport, every analytics event (without `ts`) and every handler payload.

## Test count and coverage

| | Before (base `55eff20`) | After `0f84947` (Task 1) | After `dd2bfd6` (Task 2) | After `7e27c0f` (Task 3) |
|---|---|---|---|---|
| Test files | 22 | 22 | 23 | **24** |
| Tests | 1430 | 1430 | 1489 | **1515** |
| Statements | 99.94% (1689/1690) | 93.1% (1689/1814), below the floor | 99.61% (1807/1814) | **99.94% (1815/1816)** |

- **New files.** `src/gate.ts` has 100% of statements (99/99), branches (61/61) and functions (18/18). `src/backend.ts` has 100% too (27/27, 23/23, 4/4).
- **Root gates.** `npm run typecheck && npm run build && npm run test:coverage` exits 0 at `7e27c0f`. The one uncovered statement is the base's own, outside this plan.
- **Task 1's commit is below the 99% floor.** The plan puts the tests for `gate.ts` and `backend.ts` in Tasks 2 and 3, so at `0f84947` both files were untested. Typecheck, build and all 1430 tests passed there.

## Task Commits

1. **Task 1: Gate and build backend.** `0f84947` (feat). Files: `src/gate.ts`, `src/backend.ts`.
2. **Task 2: Public-API gate harness and gate tests.** `dd2bfd6` (test). Files: `test/support/gate-harness.ts`, `test/gate.test.ts`.
3. **Task 3: `call_tool` parity suite.** `7e27c0f` (test). Files: `test/call-tool.test.ts`, plus three others.
   - `src/gate.ts`: the `__proto__` parity fix.
   - `test/gate.test.ts`: the matching expectation, and the own-properties test now compares wire bytes.
   - `test/support/gate-harness.ts`: `lastResultJson`.
   - The commit was amended once, locally, to add the wire-byte comparison after mutation M5; it is not pushed.

**Plan metadata:** the `docs(17-11)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Files Created

- `src/gate.ts` (299 lines): the gate, the `call_tool` definition and shape error, the argument parser, the reserved-name check, and `toSdkTools`, the single cast site from MCPack's structural `ToolDefinition` to the SDK's `Tool`. The SDK exports no `ToolSchema` to validate with instead.
- `src/backend.ts` (134 lines): the backend contracts and the build backend.
- `test/support/gate-harness.ts` (101 lines):
  - `connectGate(gate, principal, { implicitHandle })` returns `{ listTools, callTool, search, lastResultJson, close }`.
  - `testPrincipal(overrides)` builds a frozen static principal whose `budgetKey` follows issuer, tenant, subject and client ID.
- `test/gate.test.ts` (639 lines), with these prefixes: `IE-11:`, `IE-7 (gate):`, `own-properties:`, `IH-5:`, `handler-context:`, `backend:`, `IE-5 (gate):`.
- `test/call-tool.test.ts` (436 lines), with these prefixes: `CT-1:` to `CT-4:` and `call_tool shape:`.

## What the tests prove (the review points)

| Point | Where |
|---|---|
| `call_tool` uses the same role check, snapshot check and reserved check as a direct call; there is no second path | CT-1 (out of role; no role), CT-2, CT-3, CT-4. `IE-7 (gate)`: a name outside the snapshot is refused for `allowAll` and for a `'*'` role, directly and through `call_tool`, and the backend is never called. Mutants M1 and M2 (a second path that skips a check) fail 14 tests each |
| Denials are byte-identical: hidden versus unknown, and direct versus `call_tool` | CT-2: the wire JSON of a hidden and an absent name is identical once the name is masked, and so are their events. CT-1, CT-3, CT-4 and `own-properties`: the parsed result, the server's wire bytes, the events and the payloads are equal both ways. Mutants M4, M5b, M5c, M6 and M6b fail 12 to 24 tests each |
| Tool names are looked up as own properties only | `own-properties`: `__proto__`, `constructor`, `toString`, `hasOwnProperty`, `valueOf` and `prototype` as tool names get `Unknown tool` both ways, under `allowAll` and with roles; as role-mapping answers they grant nothing. CT-4 draws `__proto__`, `constructor`, `toString` and near-miss names. `parseCallToolArguments` ignores inherited and accessor `name` keys. Mutants M7, M8 and M8b fail |
| Arguments reach the backend as a `structuredClone` copy | `handler-context`: the handler's object is not the caller's, nested objects are not shared, and neither side's later change reaches the other, on both paths. Non-object or uncloneable arguments fail before the handler runs. Mutants M9 (by reference) and M10 (shallow copy) fail |
| No `_meta` or auth data reaches a handler | `handler-context`: an `AuthInfo` carrying a canary (`token`, `clientId`, `scopes`, `extra`) rides on every client message, and the request carries a canary `_meta`. A positive control shows the canary does reach a plain SDK handler's context, while the gate's handlers receive no canary and none of the key names `token`, `authInfo`, `sessionId`, `_meta`, `mcpReq` or `http`. The context has exactly four keys and is frozen. Mutants M12, M13, M14 and B1 fail |

## Acceptance criteria

| Criterion | Result |
|---|---|
| T1: `npm run typecheck && npm run build` pass | PASS |
| T1: no `as any`, `sessionId`, `clientInfo` or `McpServer` outside comments in `src/gate.ts` and `src/backend.ts` | PASS (the plan's grep prints nothing) |
| T1: exactly one `Unknown tool: ` site in `src/gate.ts` code | PASS (count 1) |
| T2: `-t "IE-11\|IE-7\|IH-5\|handler-context\|IE-5\|backend"` passes with every prefix present | PASS (47 passed; the 12 `own-properties:` tests are outside the filter. Executed tests per prefix, each `it.each` row counted: IE-11 9, IE-7 (gate) 3, IH-5 2, handler-context 14, IE-5 (gate) 1, backend 18) |
| T2: every branch of `normalizeResult`, the duplicate warning, both failure-text forms and every `callPath` refusal condition is covered | PASS (100% of branches in both files) |
| T2: the harness exports `connectGate` and `testPrincipal` | PASS |
| T3: `-t "CT-1"`, `"CT-2"`, `"CT-3"`, `"CT-4"` each pass; CT-4 runs 500 cases from a fixed seed | PASS (4, 1, 4, 3 tests; 500 cases from `0x17110004`, plus 200 `allowAll` cases from `0x1711a11a`) |
| T3: `npm run test:coverage` at or above 99%, with `gate.ts` and `backend.ts` covered | PASS (99.94%; both files 100%) |
| Truth: `tools/list` is exactly `search_tools` and `call_tool` for every caller, including an unmapped one | PASS (IE-11: mapped, unmapped, `allowAll`, and no principal) |
| Truth: hidden, unknown, reserved and not-in-snapshot names give byte-identical results and the same event, directly and through `call_tool` | PASS |
| Truth: malformed `call_tool` arguments get one fixed error | PASS (10 shapes, plus a call with no arguments at all; nothing is recorded) |
| Truth: user tools named `search_tools`, `call_tool` or `declare_intent` are refused at startup | PASS |
| Truth: build handlers get `{ toolName, principal, role, signal }` and nothing else | PASS |
| Truth: the per-request factory only constructs a `Server` and two handlers; the engine and index are built once | PASS (IE-5: 100 servers, `buildIndex` called once) |

## CT-4 in numbers

- **Roles run.** Seed `0x17110004`, 500 cases. 56 visible, 87 hidden, 315 unknown and 42 reserved (`declare_intent`) names; 56 cases carry a top-level `__proto__` argument key. Principals are drawn from a reader, a writer that inherits the reader, and an unmapped caller.
- **`allowAll` run.** Seed `0x1711a11a`, 200 cases. 69 visible, 113 unknown and 18 reserved names; 21 cases with a `__proto__` key. Here only the snapshot refuses.
- **What each case checks.** An oracle written in the test, not the gate, gives the expected result: `ran <name>: <arguments as delivered>` or `Unknown tool: <name>`. Then the parsed results and the server's bytes must match on both paths.
- **What each run checks at the end.** The whole event history and the whole handler-payload history must match, the payload count must equal the visible count, and there must be one event per case.
- **Names.** The pool is the four tools, `no_such_tool`, `LIST_PAYMENTS`, a trailing-space name, a lookalike Unicode name, the empty string, `__proto__`, `constructor`, `toString` and `declare_intent`.
- **Arguments.** Empty, nested up to depth 3, and Unicode strings, control characters, quotes, large and small numbers, and Unicode and prototype-named keys.
- `search_tools` and `call_tool` are left out of the identity property because called directly they are the surface itself. CT-3 covers them as inner names.

## Mutation check

`src/gate.ts` was changed one mutant at a time, `test/gate.test.ts` and `test/call-tool.test.ts` (85 tests) were run, and the file was restored from an in-memory backup. The restore was verified each time, and the final tree is unchanged. Final run on `7e27c0f`:

| Mutant | Tests that fail |
|---|---|
| M1 `call_tool`'s inner call skips the role and reserved checks (a second path) | 14 |
| M2 `call_tool`'s inner call skips the snapshot check (a second path) | 14 |
| M3 `callPath` drops its reserved-name check, with the startup refusal still on | **0: equivalent** (see below) |
| M3b reserved names neither refused at startup nor in `callPath` | 3 |
| M4 an unknown name gets a slightly different text from a hidden one | 17 |
| M5 `call_tool`'s refusal has its keys in another order | **0: equivalent** (see below) |
| M5b `call_tool`'s refusal carries an extra `_meta` | 24 |
| M5c `call_tool`'s refusal text item carries an extra annotation | 24 |
| M6 `call_tool` records an extra event on a refusal | 12 |
| M6b `call_tool`'s denial event loses the caller's role | 12 |
| M7 the snapshot becomes a plain object looked up with `in` (inherited members pass) | 6 |
| M8 `parseCallToolArguments` reads `name` and `arguments` through the prototype chain | 3 |
| M8b `parseCallToolArguments` accepts extra keys | 3 |
| M9 arguments passed by reference | 2 |
| M10 a shallow copy instead of a structured clone | 2 |
| M11 the top-level `__proto__` key kept in the copy | 4 |
| M12 the request's `_meta` merged into the handler's arguments | 11 |
| M13 the SDK's `authInfo` added to the handler context | 1 |
| M14 the handler context not frozen | 1 |
| M15 `search_tools` without a principal runs with an empty owner | 1 |
| M16 a throwing role mapping not caught | 1 |
| M17 a clean `isError` result still records a call event | 6 |
| M18 the snapshot is the caller's set, not a copy | 1 |
| M19 `newServer` rebuilds the index per server | 1 |
| B1 (`src/backend.ts`) the build backend adds a key to the handler context | 2 |

**Equivalent mutants:**
- **M3.** `createGate` refuses any reserved name in the snapshot, so `RESERVED.has(name)` in `callPath` can only matter for a name that also fails `toolNames.has(name)`. It is defence in depth. M3b removes both checks, and three tests fail.
- **M5.** The SDK server re-serialises every handler result through its own schema before writing it to the transport. A probe shows `{ isError, content: [{ text, type }] }` leaving as `{"content":[{"type":"text","text":…}],"isError":true}`, so a handler's key order never reaches a client. The tests compare the bytes the server sends (`lastResultJson`). Wire-visible differences (M5b, M5c) fail 24 tests each.

## Other checks

- **Floor 1.0.0 (CI recipe).** Ran `npm install --no-save @modelcontextprotocol/sdk@1.0.0`: typecheck 0 errors, then `npm test` gave 1514 passed and 1 skipped. The skip is the expected one: IG-3's SDK 1.x client case in `test/http-edge.test.ts`, which is not this plan's. Restored with `git checkout package-lock.json && npm ci`: the SDK is back to 1.32.2, the server to 2.4.0, and the tree is clean.
- **Strict test-file typecheck (throwaway tsconfig, not committed).** It extends the root strict config over `src`, `test` and `packages/*/{src,test}`, with `typeRoots` set to the repository's own. This branch and a clean checkout of `55eff20` both report 23 errors, the same set apart from line numbers. The new test files have none.
- **Private names.** 0 for every created file, all three commit messages and this summary. No absolute local paths in any committed file.

## Decisions for CTO review

1. **The gate drops a top-level `__proto__` key from the argument copy.** CT-4 found this.
   - The SDK's request parsing drops an own top-level `__proto__` key from `params.arguments`, without touching any prototype.
   - For a direct call those are the tool's arguments. For `call_tool` they are `call_tool`'s own envelope, so the inner arguments kept the key: the same call delivered different arguments depending on the path.
   - `copyArguments` now deletes that one key, so both paths deliver the same arguments.
   - Nested `__proto__` keys are passed on both paths, as data, because the SDK leaves them. A deep-merging handler should know that.
   - Refusing prototype keys outright is the raw-byte scan's job (Phase 18, R-16).
2. **No principal means every `tools/call` is refused** with `Unknown tool: <name>` and a denial event with role `''`. That includes `search_tools`, and it holds even with `allowAll`, which would otherwise show every tool. `tools/list` still returns the surface. The HTTP edge answers 401 before this point, so this is defence in depth.
3. **A role mapping that throws or returns a non-string gives no role**, which fails closed: roles deny, and search shows nothing. With `allowAll` the role does not matter.
4. **`Gate.callTool` takes an optional fifth argument `{ implicitHandle }`.** The plan's signature has four. The extension makes `callTool` exactly what the `tools/call` handler runs, search included.
5. **Arguments that are not a plain object, or cannot be cloned, fail with `Tool "<name>" failed: arguments must be a JSON object`**: no call event, and the backend is not called.
   - This happens after the decision, so a hidden tool still gets `Unknown tool`.
   - It is reachable only through the programmatic `gate.callTool`. The SDK validates wire arguments as an object, and `call_tool`'s parser requires a plain object.
6. **Duplicate build tools: the last definition wins for the indexed definition too, not only the handler.** v1.1.1 indexed every copy, so search could show a schema that did not belong to the handler that runs. The definitions keep the order of each name's first use.
7. **A build tool whose `handler` is not a function is refused at startup**, with `MCPack: tool "<name>" has no handler function.` v1.1.1 failed on each call instead.
8. **Failure text edge cases.** A thrown `null`, or a thrown value whose `message` is not a string, gives `Unknown error`. v1.1.1 crashed on `null` and printed a non-string message as is. Everything else is unchanged.
9. **Wiring guard.** The build backend throws `MCPack: no handler for tool "<name>".` for a name it does not have, and the gate turns any rejection into the failure text. Through the gate this is unreachable, because the snapshot comes from the same definitions.
10. **The harness gained `lastResultJson()`** beyond the planned `GateClient` shape, so byte identity is checked on what the server sends, not on the client's re-parsed copy.
11. **Gate and engine take the role snapshot separately** (`GateOptions.roles`; the engine's config is private). 17-13 and 17-14 must pass the same snapshot to both. If they diverge, search and calls disagree.
12. **`server.projectCallToolResult` is not called.** The SDK asks low-level `tools/call` authors to project results that carry `structuredContent` (SEP-2106: auto-appended text, and the 2025-era wrap). v1.1.1 did not do this either, and text-only results are unaffected. It matters for build handlers that return `structuredContent`, and for wrap mode: for 17-13 and 17-14.
13. **`_meta` inside a tool's `arguments` is user data and is passed on.** Only the request-level `_meta` is excluded.

## Deviations from Plan

**1. [Rule 1 - Bug] `call_tool` delivered a `__proto__` argument key that a direct call does not**
- **Found during:** Task 3 (CT-4's oracle check failed on case 58 of the roles run).
- **Issue:** described in decision 1.
- **Fix:** `copyArguments` deletes an own top-level `__proto__` key. `test/gate.test.ts`'s programmatic `__proto__` test now expects that.
- **Verification:** two dedicated tests, plus both CT-4 runs. Mutant M11 fails 4 tests.
- **Committed in:** `7e27c0f`

**2. [Test strength] Byte comparison moved from the client's parsed result to the server's wire bytes**
- **Found during:** the mutation check (M5 survived).
- **Fix:** the harness records each result's JSON as the server sends it, and the parity tests compare those bytes. M5 turned out to be equivalent (decision above); M5b and M5c show the comparison catches wire-visible differences.
- **Committed in:** `7e27c0f` (amended, local only)

---

**Total deviations:** 1 auto-fixed bug, 1 test strengthening.
**Impact on plan:** None on the deliverables. The bug fix was needed for CT-4 to hold.

## Issues Encountered

- **Two new test-typecheck errors before committing, both fixed.**
  - A literal in the structured-clone test was inferred too narrowly; typing the fixture fixed it.
  - The search-error branch (`toCallToolResult`'s `isError` case) needed a test, added under `IE-11`.
- **The SDK drops `__proto__` keys at the top level of `arguments` only.** Probes confirmed it for a direct call and for `call_tool`; decision 1 covers it.
- A post-commit `graphify` hook rebuilds `graphify-out/`, which is ignored, so nothing extra was staged.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **17-13 (build mode port).**
  - Build `createBuildBackend(config.tools)`, then the engine from its `toolDefinitions` and the role snapshot, then `createGate`.
  - Pass the same snapshot to the engine and the gate, and `new Set(toolDefinitions.map((t) => t.name))` as `toolNames`.
  - Delete the old `normalizeResult` and dispatch code in `src/build.ts`.
  - Decide whether to call `projectCallToolResult` (decision 12).
- **17-14 (wrap mode).** A wrap `ToolBackend` plugs into the same gate. A rejection from the inner client becomes the failure text, and a late tool is refused by the snapshot (IE-7 gate test).
- **17-17 and 17-19.** `connectGate` and `testPrincipal` are ready. `lastResultJson()` gives byte-level comparisons. Era tests still need real clients, because the in-memory harness never negotiates 2026-07-28.

## Self-Check: PASSED

- All five created files exist, and the commits `0f84947`, `dd2bfd6` and `7e27c0f` are on the local branch `feat/17-11` (not pushed).
- Every acceptance criterion and must-have truth was re-run on `7e27c0f` (table above).
- Plan verification `npx vitest run test/gate.test.ts test/call-tool.test.ts`: 85/85. `npm run test:coverage`: 99.94%.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
