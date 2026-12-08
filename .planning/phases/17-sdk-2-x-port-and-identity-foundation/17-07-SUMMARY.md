---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 07
subsystem: engine
tags: [handles, session-handle, schema-delivery, search-tools, detail-levels, strict-arguments, r-1, ih-1, ih-2, ih-3, ih-4, ih-5, ih-6, ih-7, ih-8, typescript]

# Dependency graph
requires:
  - phase: 17-02
    provides: "v2 role rules and own-property role resolution (resolveRoleAccess)"
  - phase: 17-23
    provides: "both entry points on the v2 role rules, so the legacy suites run against them"
provides:
  - "src/handles.ts: HandleStore<T> (ses_ now; pln_/hold_ in Phase 18) with owner-bound lookups, sliding TTL, unref'd sweep, per-owner LRU cap (64), global LRU cap on unpinned handles (maxTotal, 100,000), pinned handles, injected clock; SESSION_HANDLE_PREFIX"
  - "MCPackEngine.searchTools(args, ctx): strict arguments, ctx role, opt-in elision behind principal-bound handles, detail levels, re-fetch by name"
  - "MCPackEngine.searchToolDefinition (public, frozen), mintSessionHandle, releaseSessionHandle; exported SEARCH_ARGS_ERROR"
  - "ToolDefinition (structural tool type both SDKs satisfy) and SearchContext in src/types.ts"
  - "Legacy handleSearchTools / markToolLoaded / handleToolsList unchanged in output, marked @deprecated"
affects: [17-10, 17-11, 17-13, 17-14]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Owner-bound handle lookup: unknown, expired, foreign and non-string handles all answer undefined; a foreign lookup mutates nothing"
    - "Per-owner LRU via a recency-ordered Map of at most 64 entries (get moves the handle to the end; eviction takes the first entry)"
    - "Global LRU via an intrusive doubly linked list over the records (a large recency-ordered Map is not O(1) in V8: deleted entries stay as holes until rehash)"
    - "Strict tool arguments: Reflect.ownKeys + own data descriptors into a Map, one fixed error text"
    - "whenReady(value, next): one code path for the sync keyword branch and the async hybrid branch"

key-files:
  created:
    - src/handles.ts
    - test/handles.test.ts
  modified:
    - src/core.ts
    - src/types.ts
    - src/index-builder.ts
    - src/semantic-index-builder.ts
    - test/core.test.ts

key-decisions:
  - "Global cap on unpinned handles added at CTO request: maxTotal, default 100,000, global LRU eviction; about 41 MB at the cap with empty delivered sets"
  - "Pinned handles count toward neither cap and are never evicted"
  - "session.ttl is validated at engine construction (fail closed); 0, negative, NaN, Infinity and non-numbers now throw, also through build and wrap mode"
  - "tools together with detail names or descriptions is refused; limit with tools is accepted and ignored"
  - "A re-fetch records no analytics event"
  - "SearchContext lives in src/types.ts (internal section)"

patterns-established:
  - "Engine-level IH-2 check: mask the fresh handle, then compare response texts byte for byte"
  - "Sweep and lazy-expiry tests rewind the injected clock to prove a record was deleted, not merely expired"

requirements-completed: [REQ-v2-schema-delivery, REQ-v2-search-detail-levels, R-1]

# Metrics
duration: 17 min, plus about 10 min for the global cap at CTO request
completed: 2026-12-06
---

# Phase 17 Plan 07: Engine v2 search path with principal-bound handles Summary

**`search_tools` now has a v2 engine path, `MCPackEngine.searchTools(args, ctx)`. It validates arguments strictly against one fixed error and takes the role from the gate's context. Schemas are elided only behind a `ses_` handle bound to the caller's budget key. Results come at three detail levels, plus an explicit re-fetch by name in which hidden and unknown names look the same. The new `HandleStore<T>` holds the handles: 192-bit handles, sliding TTL, a per-owner LRU cap of 64, a store-wide LRU cap of 100,000 (added at CTO request), an unref'd sweep and pinned handles for stdio.**
- The legacy v1.1 path (`handleSearchTools`, `markToolLoaded`, `handleToolsList`) keeps its output exactly, so `src/build.ts` and `src/wrap.ts` are untouched and still on SDK 1.x.
- The engine and both index builders no longer import an SDK; they use the structural `ToolDefinition`.

## Status

| Part | State |
|---|---|
| Task 1: `HandleStore` and IH-1, IH-2, IH-6 | Done (`499d9f2`) |
| Task 2: engine v2 search path, `ToolDefinition`, ported `test/core.test.ts`, IH-2 to IH-5, IH-7, IH-8 | Done (`6780f36`) |
| CTO addition: global cap on unpinned handles (review decision 1) | Done (`db5a61f`) |

## Performance

- **Started:** 2026-12-06T16:23:34Z
- **Completed:** 2026-12-06T16:40:23Z (Tasks 1 and 2); the global cap was added after the CTO review and finished at about 16:52Z
- **Tasks:** 2 of 2
- **Files:** 2 created (`src/handles.ts`, `test/handles.test.ts`), 5 modified (`src/core.ts`, `src/types.ts`, `src/index-builder.ts`, `src/semantic-index-builder.ts`, `test/core.test.ts`)

## Accomplishments

- **Principal-bound handles (D-17-23, R-1, TM-07).** A handle is `ses_` plus `randomBytes(24)` in base64url, which is 192 bits in 32 characters. `get(handle, owner)` answers `undefined` for unknown, expired, foreign and non-string handles alike. A foreign lookup changes nothing: no TTL refresh, no recency change and no deletion, even when the record is expired.
- **Bounded per owner and in total (T-17-07-04).**
  - Each owner can hold up to 64 unpinned handles. Minting the 65th evicts that owner's least recently used one.
  - The whole store holds at most `maxTotal` unpinned handles (default 100,000, added at CTO request). Minting past it evicts the least recently used unpinned handle of any owner.
  - Both evictions are O(1). The store-wide order is a doubly linked list through the records, and each owner's order is a `Map` of at most 64 entries.
  - The TTL slides (default 2 h), expired handles are deleted lazily on the owner's lookup, and a sweep runs every 15 minutes on an unref'd timer.
- **Pinned handles.** A pinned handle (stdio's implicit session, D-17-39 item 5) is exempt from idle expiry, the sweep and both caps. It still refuses a foreign owner and ends only through `delete`.
- **Opt-in elision (D-17-24, TM-08).**
  - Without `session_handle` and without `ctx.implicitHandle`, every result carries its schema and no per-caller state is created.
  - With a handle, `{loaded: true}` applies to that handle only. Two clients of one principal each get the schemas.
  - Only `detail: 'full'` or a `tools` re-fetch marks a schema delivered. The legacy `markToolLoaded` never touches a handle.
- **Detail levels and re-fetch (D-17-25).**
  - Results are `{ name }` for `names`, `{ name, description }` for `descriptions`, and `{ name, loaded, schema? }` for `full`, the default.
  - `tools: [...]` returns full schemas for the role-visible names among those asked for. It keeps the order asked and drops duplicates.
  - Hidden, unknown and `Object.prototype` names are all left out, so their answers are byte-identical (T-17-07-03).
- **Strict arguments (P-12, T-17-07-05).**
  - Only own data properties are read, into a `Map`, so prototype pollution adds nothing.
  - Unknown keys (including `__proto__`, `constructor`, symbols, non-enumerable keys and accessors), wrong types, a query outside 1..1024 characters, a bad `tools` list, both `query` and `tools`, or neither all get exactly `SEARCH_ARGS_ERROR`. This happens before any handle is minted or any event is recorded.
  - `limit` keeps the v1.1 clamp.
- **Role from the context only.** `searchTools` uses `ctx.role`, never `config.defaultRole`. Ranking (rank, then filter by role) and the `search`/`miss` analytics events are the v1.1 code, shared by both paths. A test compares the v2 path against the legacy path for 18 query and limit pairs.
- **One tool type for both SDKs.** `ToolDefinition` in `src/types.ts` replaces SDK 1.x's `Tool` in `src/core.ts`, `src/index-builder.ts`, `src/semantic-index-builder.ts` and `ToolIndexEntry.schema`. SDK 1.x `Tool` objects pass into the engine, and `{ tools: ToolDefinition[] }` is accepted as SDK 1.x's `tools/list` result, so `npm run typecheck` passes with build and wrap mode unchanged.

## Test count and coverage

| | Before (base `11702ab`) | After Task 2 (`6780f36`) | After the global cap (`db5a61f`) |
|---|---|---|---|
| Test files | 21 | 22 | 22 |
| Tests | 1,198 | 1,378 | **1,391** (+71 in `test/handles.test.ts`, +122 in `test/core.test.ts`) |
| Statements | 99.93% (1,431/1,432) | 99.93% (1,626/1,627) | **99.93% (1,657/1,658)** |
| `src/handles.ts` statements | n/a | 100% (87/87), branches 100% | 100% (118/118), branches 100% |
| `src/core.ts` statements | 100% (118/118) | 100% (226/226) | 100% (226/226) |
| `src/index-builder.ts` / `src/semantic-index-builder.ts` | 100% / 100% | 100% / 100% | 100% / 100% |

- The one uncovered statement is still `src/wrap.ts:41`, which this plan did not touch.
- `core.ts` branch gaps at lines 298 and 941 are the two pre-existing ones (they were lines 101 and 604 at the base).
- `npm run typecheck && npm run build && npm run test:coverage` exits 0.

## Task Commits

1. **Task 1: principal-bound `HandleStore`.** `499d9f2` (feat). Files: `src/handles.ts`, `test/handles.test.ts`.
2. **Task 2: engine v2 search path.** `6780f36` (feat). Files: `src/core.ts`, `src/types.ts`, `src/index-builder.ts`, `src/semantic-index-builder.ts`, `test/core.test.ts`.
3. **CTO addition: global cap on unpinned handles.** `db5a61f` (feat). Files: `src/handles.ts`, `test/handles.test.ts`.

**Plan metadata:** `340d3ec` (the first version of this summary) and the `docs(17-07)` commit that updates it for the global cap. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Files Created/Modified

- `src/handles.ts` (new): `HandleStore<T>`, `HandleStoreOptions`, `SESSION_HANDLE_PREFIX`.
  - Options are validated at construction: prefix `/^[a-z]{3,4}_$/`, positive finite `ttlMs`, positive integer `maxPerOwner` and `maxTotal`, positive integer `sweepIntervalMs` up to 2^31-1, and `now` a function. `mint` refuses an owner that is not a non-empty string.
  - Storage: pinned records in their own `Map`; unpinned records in a lookup `Map`, a store-wide doubly linked recency list (oldest is evicted first), and a per-owner recency `Map`.
- `src/core.ts`:
  - New: `SEARCH_ARGS_ERROR`, `parseSearchArgs` and `parseToolNames`, `searchTools`, `mintSessionHandle`, `releaseSessionHandle`, and the public frozen `searchToolDefinition`.
  - Shared internals for both paths: `rankQuery` and `rankHybrid` (replacing `runHybridQuery`), `deliverResults`, `recordSearch` and `countAllowed`.
  - `handleSearchTools`, `markToolLoaded` and `handleToolsList` are `@deprecated`. The legacy response is built by `buildLegacySearchResponse`, and `handleToolsList` serves the unchanged v1.1 definition from a private field.
  - `stats().sessions` counts live handles plus legacy sessions, and `destroy()` stops both stores.
- `src/types.ts`:
  - New `ToolDefinition` and `SearchContext` in the internal section; `ToolIndexEntry.schema` is now a `ToolDefinition`.
  - `SearchToolResponse.session_id` is optional and marked deprecated; `session_handle` is new.
  - `SearchResult` has an optional `loaded` and a new `description`.
- `src/index-builder.ts`, `src/semantic-index-builder.ts`: `Tool` is replaced by `ToolDefinition` in the import and in the signatures that named it. No logic change.
- `test/handles.test.ts` (new): 71 tests (IH-1, IH-2, IH-6, setup and owner checks).
- `test/core.test.ts`: the 27 v1.1 cases are unchanged and now pin the legacy path. Only the import lines changed and a section comment was added. Below them are the v2 ports and the IH tests (122 new).

## Documented v2 changes

Every v1.1 `test/core.test.ts` case that exercises search has a v2 port. The original stays, unchanged, as the legacy-path test until 17-14 removes that path, so no assertion was deleted. `git diff --numstat` for the file: +880/−3; the 3 deleted lines are the import lines.

| # | v1.1 test | v2 port | What changed | Rule |
|---|---|---|---|---|
| 1 | constructor builds index from Tool[] and creates SessionRegistry | constructor builds index from tool definitions and starts with no session handles | Name only; assertions unchanged | — |
| 2 | handleToolsList() returns exactly one tool named "search_tools" | searchToolDefinition is the v2 search_tools definition | `required` was `['query']`, now absent; adds `detail`, `session_handle`, `tools`, `additionalProperties: false`; the description gains "Pass query, or tools to re-fetch full schemas." The `query`/`limit` assertions are kept | D-17-25 |
| 3 | handleSearchTools() with valid query returns SearchToolResponse with ranked results | searchTools() with valid query … | `session_id` defined → `session_handle` and `session_id` both absent (no handle asked for, no state) | D-17-24 |
| 4 | marks new tools as loaded:false with schema, then loaded:true … on second call | with a session handle, marks new tools … | Opts in with `session_handle: 'new'`, then passes the returned handle (was a transport session ID); assertions unchanged | D-17-24, R-1 |
| 5 | handleSearchTools() with missing query returns error result | searchTools() with missing query … | Error text `search_tools requires a "query" string parameter` → `SEARCH_ARGS_ERROR` | D-17-25 |
| 6 | handleSearchTools() with non-string query returns error result | searchTools() with non-string query … | Same as row 5 | D-17-25 |
| 7 | handleSearchTools() with limit param caps at config.index.maxResults | searchTools() with limit param … | Unchanged | — |
| 8 | handleSearchTools() with roles configured filters results to allowed tools only | searchTools() with roles configured filters results to the tools of ctx.role | Role from `ctx.role: 'viewer'` (was `defaultRole: 'viewer'`); assertions unchanged | 17-07 interfaces |
| 9 | handleSearchTools() with no roles config returns all matching tools | searchTools() with no roles config … | Unchanged | — |
| 10 | destroy() calls session registry destroy | destroy() clears the session handles | The state comes from `session_handle: 'new'` (was session ID `session-1`) | D-17-24 |
| 11 | stats() returns { sessions, tools } | stats() … counting live session handles | Two `'new'` handles from two owners (were session IDs `session-a`/`session-b`); counts unchanged | D-17-24 |
| 12 | markToolLoaded() marks a tool as loaded in the session | none; IH-5 test "the legacy markToolLoaded never touches a session handle" | A direct call no longer marks a schema delivered | D-17-24, IH-5 |
| 13 | markToolLoaded() uses STDIO_SESSION_ID when sessionId is undefined | none; see row 12 | Same as row 12 | D-17-24 |
| 14 | uses STDIO_SESSION_ID when sessionId is undefined | IH-4 "implicitHandle behaves like a passed handle …" | `session_id: '__stdio__'` → `session_handle` is the pinned implicit handle the server minted | D-17-39 item 5 |
| 15 | limit table, `NaN (treated as not given)` → 5 | IH-8 "limit NaN gets exactly the fixed arguments error" | Refused instead of defaulted | D-17-25 |
| 16 | limit table, `'7' (not a number, treated as not given)` → 5 | IH-8 "limit a string gets exactly the fixed arguments error" | Refused instead of defaulted | D-17-25 |
| 17 | limit table, the other 10 rows and "a negative limit never returns more than maxResults" | the v2 limit table | Unchanged | — |

Other v2 changes for the migration guide (not tied to one test):
- **Types:** `SearchResult.loaded` is optional and `SearchResult.description` is new. `SearchToolResponse.session_id` is optional (legacy only) and `session_handle` is new. `ToolIndexEntry.schema` is `ToolDefinition`.
- **`session.ttl` is now validated.** At engine construction, 0, negative, `NaN`, `Infinity`, `null` and non-numbers throw `MCPack: handle ttlMs must be a positive finite number`. This also reaches `createMCPackServer` and `mcpack`; v1.1 accepted them silently. See "Decisions for CTO review" 3.
- **A re-fetch by `tools`** returns full schemas and records no analytics event.
- **The `tools/list` definition** for the v2 path is `searchToolDefinition`. The gate (17-11) serves it. The legacy `handleToolsList` still serves the v1.1 one.

## New tests

- **`test/handles.test.ts` (71).**
  - IH-1 (3): 100,000 unique `ses_` handles of 32 base64url characters; every position uses all 64 symbols over 20,000 handles; a source check for `randomBytes(24)` from `node:crypto` and no `Math.random`.
  - IH-2 (5):
    - a foreign handle answers like an unknown handle, a non-string, `''`, an object or an array;
    - a foreign lookup doesn't refresh the TTL, doesn't change LRU order, and doesn't delete an expired record;
    - `Object.prototype` names work as plain handles and owners.
  - IH-6 (22):
    - TTL: sliding expiry with the exact boundary; the 2 h default; lazy deletion on the owner's lookup.
    - Sweep: the sweep and its 15-minute default.
    - Per-owner cap: the 65th handle evicts the LRU one; a configurable per-owner cap; a deleted handle frees its slot.
    - Global cap (7, added at CTO request): minting past it evicts the least recently used unpinned handle of any owner; the 100,000 default; pinned handles neither count nor get evicted; a foreign or unknown lookup leaves the eviction order alone; an owner-cap eviction frees a global slot; a deleted handle frees a global slot; the order survives deletes at the oldest, middle and newest handles.
    - Lifecycle: `size` counts live records; `delete`; `destroy` clears timer and records; the timer is unref'd.
    - Pinned handles: survive TTL, sweep and cap, refuse a foreign owner, end on delete.
  - Setup and owner checks (41): bad prefix, `ttlMs`, `maxPerOwner`, `maxTotal`, `sweepIntervalMs` or `now` refused; `ses_`, `pln_` and `hold_` accepted; a refused setup starts no timer; an empty or non-string owner is refused; an empty owner never matches.
- **`test/core.test.ts` (122 new).**
  - Ported v1.1 cases (25): 11 v2 ports of the `MCPackEngine` cases, 3 new neighbours (the frozen definition, the legacy definition still served, the mixed `stats()` count), and the 11-test v2 limit block (10 table rows, since `NaN` and `'7'` moved to IH-8, plus "a negative limit never returns more than maxResults").
  - Role, ranking and analytics (4): role from `ctx` (not `defaultRole`); parity with the legacy path for 18 query and limit pairs; events; the hybrid async path with elision.
  - IH tests (93): IH-2 (8), IH-3 (3), IH-4 (10), IH-5 (3), IH-7 (12), IH-8 (57).

## Acceptance criteria

| Criterion | Result |
|---|---|
| T1: `npx vitest run test/handles.test.ts -t "IH-1"`, `-t "IH-2"`, `-t "IH-6"` pass | PASS (3, 5 and 15 tests at Task 1; 3, 5 and 22 after the global cap) |
| T1: `grep -n "Math.random" src/handles.ts` finds nothing; `grep -n "randomBytes(24)" src/handles.ts` finds the mint | PASS (0 hits; 1 hit, in `mint`) |
| T2: `npx vitest run test/core.test.ts -t "IH-"` covers IH-2, IH-3, IH-4, IH-5, IH-7, IH-8 and passes | PASS (93 tests: 8, 3, 10, 3, 12, 57) |
| T2: `grep -c "@modelcontextprotocol"` prints 0 for `src/core.ts`, `src/index-builder.ts`, `src/semantic-index-builder.ts` | PASS (0, 0, 0) |
| T2: `npm run typecheck` passes at both task commits, with `src/build.ts` and `src/wrap.ts` unchanged and on SDK 1.x | PASS (`git diff 11702ab -- src/build.ts src/wrap.ts` is empty) |
| T2: the legacy build and wrap suites pass unchanged; coverage at or above 99% | PASS (325 tests in core, handles, build and wrap; 99.93% statements) |
| T2: `grep -n "config.defaultRole" src/core.ts` only inside the legacy `handleSearchTools` | PASS with a note: the hits are lines 420 and 447 (`handleSearchTools`) and line 673 (the legacy `markToolLoaded`, unchanged since v1.1 and also `@deprecated`). See Deviations 3 |
| Plan verification: `npx vitest run test/handles.test.ts test/core.test.ts` green; full suite and coverage at or above 99% | PASS |

## Mutation check (key tests can fail)

Each mutation was a one-line change to `src/handles.ts` or `src/core.ts`. Each was run against `test/core.test.ts` and `test/handles.test.ts` and then restored; a byte compare with the backup confirmed each restore. Rows 1 to 17 ran against Task 2 (207 tests). Rows G1 to G8 ran against the global cap (219 and 220 tests). The store mutations in rows 1, 2, 3, 9, 10, 14, 15 and 16 were re-run, adapted to the restructured store, and are still caught; see the note under the table.

| # | Mutation | Tests failed | Example failures |
|---|---|---|---|
| 1 | Foreign handle treated as valid (owner check dropped in `get`) | 9 | IH-2 byte-identical answer; IH-2 owner's set untouched; IH-4 foreign implicit handle; store-level IH-2 |
| 2 | Foreign lookup refreshes the TTL (refresh only on foreign lookups) | 1 | IH-2 "a foreign lookup does not refresh the owner's TTL" |
| 2b | Refresh before the owner and expiry checks (broader) | 6 | the IH-2 TTL test, IH-6 sliding TTL and default TTL, IH-4 `session.ttl` |
| 3 | Per-owner cap doesn't evict | 4 | IH-6 65th handle evicts LRU; IH-6 configurable cap; IH-6 pinned vs cap; IH-2 recency |
| 4 | Elision without a handle (per-owner state when no handle is given) | 8 | IH-3 no handle, no state (2 tests); ported "valid query" (no `session_handle`); legacy-parity test |
| 5 | `detail: 'names'` marks a schema delivered | 1 | IH-5 "names or descriptions … marks nothing delivered" |
| 6 | `detail: 'descriptions'` marks a schema delivered | 1 | the same IH-5 test |
| 7 | Unknown argument key accepted (string keys no longer checked against the allowed set) | 8 | IH-8 unknown key, `__proto__`, `constructor`, `toString`, `hasOwnProperty`, non-enumerable key, "echoes nothing", "refused arguments create no state" (symbols are still refused by the separate type check) |
| 8 | Hidden and unknown names answered differently (hidden returned as `{ name }`) | 4 | IH-7 hidden equals unknown; IH-7 visible-only re-fetch; IH-7 cross-role handle; IH-7 unmapped caller |
| 9 | Handle entropy cut to `randomBytes(8)` | 13 | IH-1 (all 3); engine IH-2 byte-identical answer and the 6 "fresh handle" cases; 3 IH-4 handle-shape checks |
| 10 | Pinned handles expire | 5 | IH-6 pinned survives, IH-6 pinned refuses a foreign owner; IH-4 implicit handle, foreign implicit handle, pinned outlives the TTL |
| 11 | Role falls back to `config.defaultRole` | 1 | "the role comes from ctx.role, never config.defaultRole" |
| 12 | Re-fetch doesn't mark delivered | 1 | IH-5 "a tools re-fetch under a handle marks those schemas delivered" |
| 13 | Query bound off by one (1025 accepted) | 1 | IH-8 "query over 1024 characters" |
| 14 | Expiry at `>=` instead of `>` | 2 | IH-6 sliding boundary; IH-6 default TTL |
| 15 | Sweep deletes nothing | 2 | IH-6 sweep; IH-6 default sweep interval |
| 16 | `get` doesn't update LRU order | 1 | IH-6 65th handle evicts LRU |
| 17 | `tools` with `detail: 'names'` accepted | 2 | IH-8 `tools` with `names` / `descriptions` |
| G1 | Global eviction removed | 5 | IH-6 global LRU eviction; 100,000 default; pinned vs global cap; foreign lookup vs eviction order; list integrity |
| G2 | An owner's lookup doesn't refresh the global recency | 1 | IH-6 global LRU eviction |
| G3 | A foreign lookup moves the handle to newest in the global order | 1 | IH-6 "a foreign or unknown lookup does not change which handle the global cap evicts next" |
| G4 | Pinned handles stored as unpinned | 4 | IH-6 pinned vs global cap; IH-6 pinned survives; IH-6 `size`; IH-4 pinned outlives the TTL |
| G5 | Global eviction takes the newest, not the oldest | 4 | the four global-cap eviction tests |
| G6 | Unlinking the oldest record loses the list head | 2 | IH-6 global LRU eviction; list integrity |
| G7 | Unlinking the newest record loses the list tail | 1 | IH-6 list integrity |
| G8 | Unlinking a middle record skips the wrong neighbour | 1 | IH-6 list integrity |

Re-run on the restructured store (same mutations, new code): foreign unpinned handle valid 8 failed, foreign pinned handle valid 2, foreign-only TTL refresh 1, owner cap doesn't evict 4, `>=` expiry 2, sweep does nothing 2, owner LRU not updated 1, `randomBytes(8)` 13.

## Other checks

- **SDK floor (as CI runs it):** `npm ci && npm install --no-save @modelcontextprotocol/sdk@1.0.0 && npm run typecheck && npm test` passed at Task 2 (1,377 passed, 1 skipped) and again after the global cap: typecheck clean, 1,390 passed and 1 skipped. The skipped test is IG-3's SDK 1.x HTTP client case, as expected. Restored with `git checkout package-lock.json && npm ci`; the lockfile has no diff (SDK back to 1.32.2).
- **Strict test-file typecheck** (a throwaway tsconfig, not committed: strict, `verbatimModuleSyntax`, NodeNext) over `test/core.test.ts` and `test/handles.test.ts`:
  - Before: 14 errors, all in `test/core.test.ts`.
  - After: 14 errors, the same ones. They are all in the unchanged v1.1 legacy block, moved 12 lines down by the import edit.
  - `test/handles.test.ts` and all new code in `test/core.test.ts` have 0 errors, also after the global cap.
- **Flakes:** none seen. Every suite passed on every run.

## Memory: bound on handle state

- **Per owner:** at most 64 unpinned handles.
- **In total (added at CTO request):** at most `maxTotal` unpinned handles, default 100,000. Minting past it evicts the least recently used unpinned handle of any owner. Pinned handles are not capped, but only server code mints them, one per stdio connection.
- **Measured at the default cap** (built `dist/handles.js`, `node --expose-gc`, heap after GC, two runs each):

| Load | Live handles | Heap | Per handle | Mint cost |
|---|---|---|---|---|
| 2,000 owners × 64 handles (128,000 minted), empty delivered sets | 100,000 | about 41 MB | about 430 bytes | about 1.3 µs |
| the same with 5 tool names in each set | 100,000 | about 48 MB | about 505 bytes | about 1.45 µs |
| 10,000 owners × 64 handles (640,000 minted, 540,000 evicted), empty sets | 100,000 | about 43 MB | about 450 bytes | about 1.5 µs |
| the same with 5 tool names in each set | 100,000 | about 51 MB | about 535 bytes | about 1.6 µs |

- Before the cap, 10,000 owners × 64 handles took about 227 MB (about 275 MB with 5 names).
- Lookups on a full store, 1,000,000 per round over 3 rounds: about 0.5 µs for an owner's lookup (which moves the handle in both recency orders) and about 0.2 µs for a foreign one.
- **Why a linked list, not a Map.** A store-wide recency-ordered `Map` (delete and re-set on use, evict the first key) was correct but not O(1) in V8. V8 keeps deleted `Map` entries as holes until it rehashes. Taking the first key of a 100,000-entry `Map` whose front keeps being deleted therefore skips tens of thousands of holes. Measured: about 26 to 33 µs per mint under heavy eviction (10,000 owners), against about 2.6 µs without much eviction. The store-wide order is now an intrusive doubly linked list through the records, with a `Map` for lookup only. Each owner's order is still a `Map`, because it holds at most 64 entries and its hole scan stays bounded.
- `size` is still an O(n) scan, about 11 ms at 640,000 handles and less at the 100,000 cap. Only `stats()` calls it; nothing on the request path does.

## Decisions for CTO review

The CTO's answers from the review are in brackets.


1. **Global bound on handle state [added at CTO request].** At first there was no global bound, only the per-owner cap. At the CTO's request `HandleStore` now has `maxTotal` (default 100,000), with global LRU eviction of unpinned handles in O(1) per operation (`db5a61f`). An attacker who holds many identities can therefore evict other principals' handles; that only means schemas are sent again.
2. **Pinned handles count toward neither cap [accepted].** The caps cover unpinned handles only. Counting pinned ones could leave no slot to evict. Pinned handles are minted only by `serveStdio`, never by a caller.
3. **`session.ttl` is validated at engine construction (fail closed).** 0, negative, `NaN`, `Infinity`, `null` and non-numbers throw. The check reaches build and wrap mode, where v1.1 accepted these values (`ttl: 0` expired every session after 1 ms; `NaN` never expired one). *Recommendation:* keep it and list it in the migration guide. [Accepted; the CTO adds it to 17-21's upgrade notes.]
4. **`tools` with `detail: 'names'` or `'descriptions'` is refused**, because a re-fetch always returns full schemas. `detail: 'full'` is allowed. `limit` with `tools` is accepted and ignored, since the `tools` list is already bounded by `maxResults`. *Alternative:* refuse `limit` with `tools` too. [Accepted as is.]
5. **A re-fetch records no analytics event.** It has no query, and a `search` event with an empty query would skew searches and misses. *Recommendation:* add a separate event type later if operators need re-fetch counts. [Accepted.]
6. **`limit: NaN` is refused** (v1.1 treated it as not given), and `±Infinity` is clamped. JSON can carry neither, so this only affects programmatic callers. [Accepted.]
7. **The implicit stdio handle is returned** in `session_handle`. v1.1 returned `session_id: '__stdio__'`. A passed `session_handle` wins over the implicit one, and `'new'` on stdio mints a separate unpinned handle. [Accepted.]
8. **Re-fetch semantics.** Names are deduplicated, in the order asked. The list is 1..`maxResults` names, with no per-name length limit; ingress size limits bound the request. When the index has duplicate names, the first definition is returned. [Accepted for the engine; the CTO carries "refuse duplicate tool names at startup" to 17-13 and 17-14.]
9. **Fail-closed details.** An empty or non-string owner makes `mint` throw: it is a programming error, because the gate always has a budget key. Accessor, symbol and non-enumerable argument keys are refused. `searchToolDefinition` is deep-frozen and advertises `maxItems: maxResults` and `minLength`/`maxLength` for `query`. [Accepted.]
10. **Placement.** `SearchContext` and `ToolDefinition` are in the internal section of `src/types.ts`. Neither is exported from `src/index.ts`, which this plan does not touch; 17-13 makes the public tool type use `ToolDefinition`. [Accepted.]
11. **`size` counts live records** (not expired, or pinned) instead of stored ones, so `stats().sessions` doesn't include expired handles the sweep hasn't reached yet. [Accepted.]

## Deviations from Plan

1. **[Process] One commit per task.** Each task's tests and code were committed together, as the lead asked, not as separate RED and GREEN commits. The RED run happened locally: `test/handles.test.ts` failed before `src/handles.ts` existed.
2. **[Scope] Index builders: more than the import line.** The plan says "import line only", but both files name `Tool` in function signatures (2 in `src/index-builder.ts`, 2 in `src/semantic-index-builder.ts`). Those became `ToolDefinition`, and `buildIndex` takes a `readonly` array. No logic changed.
3. **[Criterion] `config.defaultRole` grep.** The legacy `markToolLoaded`, unchanged since v1.1, also reads `config.defaultRole`. It is `@deprecated` and is deleted with the legacy path in 17-14. I reworded the `searchTools` doc comment so it no longer matches the grep.
4. **[Scope] All 27 v1.1 core cases kept, not "a few".** The plan says to keep a few legacy-path tests. I kept every v1.1 case unchanged, so the legacy output stays pinned exactly until 17-14 deletes that path. The v2 ports sit beside them.
5. **[Rule 2, fail closed] More validation than the plan names.** `HandleStore` also validates `ttlMs`, `maxPerOwner`, `sweepIntervalMs` and `now` (the plan named only the prefix), and `mint` refuses an empty owner. See Decision 3 for the effect through `session.ttl`.
6. **[CTO request] Global cap on unpinned handles** (`maxTotal`), added after the review as its own commit. It goes beyond the plan's per-owner cap.

**Total deviations:** 6 (2 scope, 1 criterion reading, 1 process, 1 added validation, 1 CTO-requested addition). **Impact:** none on behaviour beyond Decision 3; build and wrap mode are untouched.

## Issues Encountered

- A local post-commit hook rebuilds a code graph in `graphify-out/` after each commit. The folder is gitignored, so it never shows up in a commit or in `git status`.

## Private-names check

The check printed 0 for every changed file (`src/handles.ts`, `test/handles.test.ts`, `src/core.ts`, `src/types.ts`, `src/index-builder.ts`, `src/semantic-index-builder.ts`, `test/core.test.ts`), all four commit messages (`499d9f2`, `6780f36`, `340d3ec`, `db5a61f`), this summary and its update's commit message. No absolute local paths appear in any committed file.

## User Setup Required

None.

## Next Phase Readiness

- **17-11 (gate):** call `engine.searchTools(args, { role, owner: principal.budgetKey })` and serve `engine.searchToolDefinition` in `tools/list`, converting to the SDK 2.x `Tool` at that one boundary.
- **17-13 (stdio):** `serveStdio` mints `engine.mintSessionHandle(owner, { pinned: true })` per connection, passes it as `implicitHandle`, and calls `releaseSessionHandle` on close.
- **17-10 / 17-14:** port the remaining callers of the legacy methods, then delete `handleSearchTools`, `markToolLoaded`, `handleToolsList`, `src/session.ts` and the legacy block of `test/core.test.ts`. That block's 14 strict-typecheck errors go with it.
- **Nothing open for the CTO from this plan.** The global handle bound (Decision 1) was added at the CTO's request.

## Self-Check: PASSED

- `src/handles.ts` and `test/handles.test.ts` exist; `git log --oneline --grep="17-07"` lists `499d9f2`, `6780f36`, `340d3ec` and `db5a61f`.
- Every acceptance criterion above was re-run after `6780f36`; the plan-level verification passes.
- After `db5a61f`: `npm run typecheck && npm run build && npm run test:coverage` exits 0 (1,391 tests, 99.93%); the SDK 1.0.0 floor recipe passes with the lockfile restored and no diff; the strict test-file typecheck still shows only the 14 legacy errors.
