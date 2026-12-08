---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 10
subsystem: testing
tags: [port, search-tools, harness, cold-measurement, schema-delivery, req-v2-v1-compat, typescript]

# Dependency graph
requires:
  - phase: 17-07
    provides: "MCPackEngine.searchTools(args, ctx), mintSessionHandle, SearchContext"
provides:
  - "The engine-level suites (hybrid-ranking, semantic-index-build, index-builder) on engine.searchTools"
  - "measureColdQueries(engine, queries, { limit, role? }) on the v2 search path: cold = no session handle"
  - "perf-bench, intent-benchmark and stripe-harness on engine.searchTools; Tool type from @modelcontextprotocol/server"
  - "No caller of handleSearchTools or markToolLoaded left in the eight ported files"
affects: [17-13, 17-14, 17-21]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Mechanical port: config.defaultRole becomes ctx.role; a session ID becomes no handle, or one minted handle where a test needs {loaded: true} or a session echo"
    - "Cold measurement means 'no session handle passed', checked by a recording stub"

key-files:
  created: []
  modified:
    - test/hybrid-ranking.test.ts
    - test/semantic-index-build.test.ts
    - test/index-builder.test.ts
    - test/harness-session.test.ts
    - test/harness/session-measure.ts
    - test/harness/perf-bench.ts
    - test/harness/intent-benchmark.ts
    - test/harness/stripe-harness.ts
    - test/harness-measurement.test.ts

key-decisions:
  - "perf-bench keeps v1.1's workload: one session handle per engine sweep, so its numbers stay comparable with v1.1 reports"
  - "Cold measurement passes no handle and uses one fixed owner; the helper gains an optional role"
  - "handleToolsList stays in perf-bench.ts and semantic-index-build.test.ts (outside this plan's search-API scope); flagged for 17-14"
  - "The embeddings-adapter strict-typecheck errors are left; no cleaner import path exists yet"
  - "test/harness-measurement.test.ts edited (2 lines) with the lead's approval: a planning gap"

patterns-established:
  - "Harness helpers take Pick<MCPackEngine, 'searchTools'>, so tests can pass a recording stub"

requirements-completed: [REQ-v2-v1-compat]

# Metrics
duration: about 10 min of work, plus the wait for the lead's answer on harness-measurement.test.ts
completed: 2026-12-06
---

# Phase 17 Plan 10: Legacy search callers ported to the v2 search path Summary

**The engine-level suites and the harnesses now call `engine.searchTools(args, { role, owner })` instead of the legacy `handleSearchTools(args, sessionId)`, and import `Tool` from `@modelcontextprotocol/server`.**
- None of the eight files in the plan calls `handleSearchTools` or `markToolLoaded` any more.
- The cold measurement behind the Stripe harness now means "no session handle passed". It still throws when a result arrives without a schema.
- Every assertion is kept. Each deliberate change is listed below.

## Status

| Part | State |
|---|---|
| Task 1: engine-level suites (`hybrid-ranking`, `semantic-index-build`, `index-builder`) | Done (`76328ca`) |
| Task 2: harness scripts, `test/harness-session.test.ts`, and the approved 2-line edit to `test/harness-measurement.test.ts` | Done (`b91de18`) |

## Performance

- **Started:** 2026-12-06T20:41:20Z
- **Completed:** 2026-12-06T20:53Z
- **Tasks:** 2 of 2
- **Files modified:** 9 (the plan's 8, plus `test/harness-measurement.test.ts` with the lead's approval)

## Accomplishments

- **Engine-level suites on the v2 path.**
  - The role a test configured as `config.defaultRole` is passed as `ctx.role`, and `defaultRole` is dropped from those configs.
  - No session handle by default (D-17-24).
  - The four tests that relied on `{loaded: true}` across calls, or on the response naming its session, mint one handle and pass it as `session_handle`.
  - The three suites keep 57 tests: 31, 17 and 9.
- **Cold measurement (H1 carried into v2).** `measureColdQueries(engine, queries, { limit, role? })` calls `searchTools` with no handle and a fixed owner, so the engine keeps no per-caller state (D-17-24). Both guards stay: an elided result (no schema) throws "session state carried over", and an `isError` result throws "search_tools failed". `coldSessionId`, the `sessionPrefix` option and the `sessionId` field are gone, because v2 has no session concept here.
- **Harness scripts.**
  - `perf-bench.ts` runs each engine's sweep under one minted handle, matching v1.1's one session per sweep.
  - `intent-benchmark.ts` passes no handle; it uses names only, and elision never changes names.
  - `stripe-harness.ts` changes only its `Tool` import and the method text. Its SDK 1.x `Client` and `StdioClientTransport`, which talk to the third-party Stripe MCP, stay.
  - Report formats and file names are unchanged.
- **New guards in `test/harness-session.test.ts`.**
  - A recording stub shows the helper passes no `session_handle` and no `implicitHandle`, and passes `role` through.
  - A roles test shows the `role` option filters what is measured.
  - A hybrid test shows the helper works on the async path the Stripe harness's hybrid block uses.

## Test count and coverage

| | Before (base `55eff20`) | After (`b91de18`) |
|---|---|---|
| `test/hybrid-ranking.test.ts` | 31 | 31 |
| `test/semantic-index-build.test.ts` | 17 | 17 |
| `test/index-builder.test.ts` | 9 | 9 |
| `test/harness-session.test.ts` | 5 | 8 (+3 new guards) |
| `test/harness-measurement.test.ts` | 16 | 16 |
| Full suite | 1,430 tests, 22 files | **1,433 tests, 22 files** |
| Statements | 99.94% (1,689/1,690) | **99.94% (1,689/1,690)** (no `src/` change) |

- `npm run typecheck && npm run build && npm run test:coverage` exits 0.
- The one uncovered statement is still `src/wrap.ts:41`.

## Task Commits

1. **Task 1: engine-level suites.** `76328ca` (test). Files: `test/hybrid-ranking.test.ts`, `test/semantic-index-build.test.ts`, `test/index-builder.test.ts`.
2. **Task 2: harness scripts and harness tests.** `b91de18` (test). Files: `test/harness/session-measure.ts`, `test/harness/perf-bench.ts`, `test/harness/intent-benchmark.ts`, `test/harness/stripe-harness.ts`, `test/harness-session.test.ts`, `test/harness-measurement.test.ts`.

**Plan metadata:** the `docs(17-10)` commit that adds this summary. `STATE.md`, `ROADMAP.md` and `REQUIREMENTS.md` are left to the integrator.

## Files Created/Modified

- `test/hybrid-ranking.test.ts`:
  - All 40 calls ported to `searchTools` with `CTX` or `RESTRICTED` (40 `handleSearchTools(` calls before, 40 `searchTools(` calls after).
  - Four tests mint one handle.
  - `parseSearchResponse` now types `loaded` as optional and `session_handle` in place of `session_id`.
  - The tool fixture types `inputSchema.properties` as SDK 2.x does (JSON values).
- `test/semantic-index-build.test.ts`: 4 calls ported. The build-pending fallback test asserts its synchronous return. Fixture typing changed as above.
- `test/index-builder.test.ts`: the `Tool` import only.
- `test/harness/session-measure.ts`: the cold helper on `searchTools`, plus `COLD_QUERY_OWNER`.
- `test/harness-session.test.ts`: ported to the helper, plus 3 new tests.
- `test/harness/perf-bench.ts`: one minted handle per sweep, the `Tool` import, and a note in the method comment.
- `test/harness/intent-benchmark.ts`: no handle, the `Tool` import, and the two per-engine session IDs removed.
- `test/harness/stripe-harness.ts`: the `Tool` import, the method text, two `measureColdQueries` calls without `sessionPrefix`, and comments.
- `test/harness-measurement.test.ts`: **a planning gap.** This file uses the helper's API but is not in the plan's `files_modified`. With the lead's approval, exactly two lines are removed:
  - line 56, `    sessionId: \`s-${query}\`,` (the `scoreQueries` fixture);
  - line 153, `      sessionPrefix: 'e2e',` (the end-to-end call).

  No assertion changed. Its SDK 1.x `Tool` import stays for 17-14's sweep.

## Documented v2 changes

Every test that called the legacy API is on `searchTools`. The rows below list each test whose name, input or assertion changed beyond that call swap. Rule D-17-24 is "elision is opt-in behind a session handle"; "ctx role" is 17-07's `SearchContext` (the role comes from the gate, never `config.defaultRole`).

| # | File | Test | Before | After | Rule |
|---|---|---|---|---|---|
| 1 | hybrid-ranking | role-filtered tools never appear in hybrid output regardless of score | role from `defaultRole: 'restricted'` | `ctx.role: 'restricted'`; `defaultRole` dropped; assertions unchanged | ctx role |
| 2 | hybrid-ranking | rank reflects FULL tool surface but output is role-filtered | same as row 1 | same as row 1 | ctx role |
| 3 | hybrid-ranking | total_available reflects role-allowed surface count, NOT full surface | same as row 1 | same as row 1 | ctx role |
| 4 | hybrid-ranking | CR-01: with >10 keyword matches where top-10 are role-blocked, … | same as row 1 | same as row 1 | ctx role |
| 5 | hybrid-ranking | hybrid path: tool missing from semanticIndex Map scores semantic 0 | `expect(response.session_id).toBe('sess-defensive-1')` | mints a handle, passes it, `expect(response.session_handle).toBe(handle)` | D-17-24 |
| 6 | hybrid-ranking | WR-01: query vector with different dimension … does NOT propagate error | `expect(response.session_id).toBe('sess-wr01-1')` | same as row 5 | D-17-24 |
| 7 | hybrid-ranking | first call loads schemas …; second call returns {loaded: true} — hybrid path | one session ID in both calls | one minted handle in both calls; assertions unchanged | D-17-24 |
| 8 | hybrid-ranking | first call loads schemas; second call returns {loaded: true} — keyword fallback path | one session ID in both calls | same as row 7 | D-17-24 |
| 9 | hybrid-ranking | (describe) query-path routing | `handleSearchTools — query-path routing` | `searchTools — query-path routing` (name only) | — |
| 10 | semantic-index-build | handleSearchTools() falls back to keyword scoring when build is in flight | name as shown; no check of the sync return it relied on | renamed `searchTools() …`; also throws if the result is a Promise; the original assertion is kept | — |
| 11 | semantic-index-build | handleSearchTools during build-pending state emits NO warnings | name as shown | renamed `searchTools during …`; assertion unchanged | — |
| 12 | harness-session | control: a shared session elides schemas delivered by an earlier query | one session ID `'shared'` | renamed "… shared session handle …"; one minted handle; assertions unchanged | D-17-24 |
| 13 | harness-session | measures every query in its own session, so no schema is elided | `sessionId` per query equals `coldSessionId('h', i)`, IDs unique, `engine.stats().sessions` is 2 | renamed "… with no session handle, so no schema is elided and no state is created"; `results.map(r => r.query)` equals the queries; `engine.stats().sessions` is **0**; the per-query character checks against a fresh engine are unchanged | D-17-24 |
| 14 | harness-session | repeating the same query yields identical cold measurements | options `{ limit: 5, sessionPrefix: 'repeat' }` | `{ limit: 5 }`; assertions unchanged | D-17-24 |
| 15 | harness-session | throws when a result arrives without a schema (session state carried over) | stub implements `handleSearchTools`; options with `sessionPrefix` | stub implements `searchTools`; `{ limit: 5 }`; assertion unchanged | D-17-24 |
| 16 | harness-session | throws when search_tools returns an error | options with `sessionPrefix`; the empty query got the v1.1 error text | `{ limit: 5 }`; the empty query gets `SEARCH_ARGS_ERROR`; still matches `/search_tools failed/` | D-17-25 |
| 17 | harness-measurement | scoreQueries fixture `m(...)` | builds `sessionId` | field removed (it no longer exists) | D-17-24 |
| 18 | harness-measurement | a query that matches no tool becomes a miss, measured cold | options with `sessionPrefix: 'e2e'` | `{ limit: 5 }`; assertions unchanged | D-17-24 |

Harness changes that are not tests:
- `stripe-harness.ts`: the report's `measurement.method` text was "Each query runs through MCPackEngine.handleSearchTools in its own fresh session (cold)…". It is now "Each query runs through MCPackEngine.searchTools with no session handle (cold)…". The field and format are unchanged.
- `session-measure.ts`: the error text "cold-session measurement for … session state carried over" becomes "cold measurement for … session state carried over". The phrase tests match is kept.
- `perf-bench.ts`: the sweeps used session IDs `'perf-keyword'` and `'perf-hybrid'`; each now uses one minted handle. The report fields are unchanged.
- `intent-benchmark.ts`: the per-engine session IDs are gone and no handle is passed. The report is unchanged.

## Acceptance criteria

| Criterion | Result |
|---|---|
| T1: the three suites pass with the same number of tests as before | PASS: 31, 17 and 9 before and after (57) |
| T1: `grep -n "handleSearchTools\|markToolLoaded"` over the three files prints nothing | PASS (the verify grep also includes `@modelcontextprotocol/sdk/types`: nothing) |
| T2: the same grep over all eight files prints nothing | PASS |
| T2: `npx tsx test/harness/stripe-harness.ts` without `STRIPE_SECRET_KEY` exits 0 | PASS ("Skipping Stripe MCP harness") |
| T2: `npm run perf-bench` run once by hand after the port, completed, wrote `test/harness/perf-bench-report.json` (gitignored) | PASS: run three times; see "What could and couldn't run" |
| T2: `npm test` passes in full | PASS: 1,433 tests |
| Plan verification: no legacy calls in the eight files; `npm test` green | PASS |

## Mutation check (key tests can fail)

Each mutation was applied, the tests run, then the file restored (`git checkout` for `src/core.ts`; a byte compare against a backup for the helper). The `src/core.ts` mutations check that the ported suites still guard the engine. They were never committed.

| # | Mutation | Run against | Tests failed |
|---|---|---|---|
| T1M1 | `searchTools` ignores `ctx.role` | the three Task 1 suites | 4: the two hybrid role-filter tests, total_available, CR-01 |
| T1M2 | Hybrid path drops the role filter | the three Task 1 suites | 2: both hybrid role-filter tests |
| T1M3 | Keyword path drops the role filter | the three Task 1 suites | 1: CR-01 |
| T1M4 | No `{loaded: true}` under a handle | the three Task 1 suites | 2: both "second call returns {loaded: true}" tests |
| T1M5 | Response doesn't echo the handle | the three Task 1 suites | 2: the semantic-0 fallback test and WR-01 (rows 5 and 6) |
| H1 | Cold helper's "no schema" guard removed | harness-session, harness-measurement | 1: "throws when a result arrives without a schema" |
| H2 | Cold helper passes a handle (`session_handle: 'new'`) | harness-session, harness-measurement | 2: "… no state is created", the recording-stub test |
| H3 | Cold helper drops the role | harness-session, harness-measurement | 2: the recording-stub test, "the role option filters what is measured" |
| H4 | Cold helper's error check removed | harness-session, harness-measurement | 1: "throws when search_tools returns an error" |

## Other checks

- **SDK floor (as CI runs it):** `npm ci && npm install --no-save @modelcontextprotocol/sdk@1.0.0 && npm run typecheck && npm test` passed: typecheck clean, 1,432 passed and 1 skipped. The skipped test is IG-3's SDK 1.x HTTP client case, as expected. Restored with `git checkout package-lock.json && npm ci`; the lockfile has no diff (SDK back to 1.32.2).
- **Strict test-file typecheck** (a throwaway tsconfig, not committed: strict, `verbatimModuleSyntax`, NodeNext):

  | Files | Before | After |
  |---|---|---|
  | The plan's eight files | 4 errors: 3 in `packages/mcpack-embeddings/src/minilm.ts`, reached through the harnesses' dynamic import, and `semantic-index-build.test.ts:230` (the sync/async union) | 3: the same adapter errors; the `semantic-index-build` error is gone |
  | `test/harness-measurement.test.ts` | 0 | 0 (2 excess-property errors with the new helper API before the approved edit) |

  - The import swap to SDK 2.x's `Tool` added two fixture errors (`properties: Record<string, object>` isn't a JSON value). They were fixed in the same commit by typing the fixture parameter as `NonNullable<Tool['inputSchema']['properties']>`.
  - The comparison was run without the adapter's dependencies installed. With them installed, the 3 adapter errors disappear on their own.
- **Flakes:** none seen.

## What could and couldn't run

- **Could run:**
  - every vitest suite;
  - `stripe-harness.ts` and `intent-benchmark.ts` without a key: both exit 0 after loading their imports;
  - `perf-bench.ts`, three times.
- **`perf-bench` runs.** No credentials are needed. It needs the optional embeddings adapter's dependencies, which were not installed anywhere on the machine. I installed them into `packages/mcpack-embeddings/node_modules` (gitignored, `--no-package-lock`). The MiniLM model was downloaded into that folder's cache on the first run. Afterwards I moved the folder out of the worktree to the scratchpad, so the worktree is as it was.

  | Run | index_build_ms (gate 6d ≤ 5,000) | keyword p99 | hybrid p99 | p99 delta (gate 6c ≤ 50) | Overall |
  |---|---|---|---|---|---|
  | 1 (cold: includes the model download) | 6,010.7: FAIL | 0.136 ms | 6.138 ms | 6.002 ms: PASS | FAIL (the script exits 1 by design) |
  | 2 (warm) | 131.1: PASS | 0.269 ms | 2.370 ms | 2.101 ms: PASS | PASS, exit 0 |
  | 3 (warm) | 136.8: PASS | 0.255 ms | 2.690 ms | 2.435 ms: PASS | PASS, exit 0 |

  Vector memory was 76,800 bytes and the tools/list delta about 0 ms in every run. The report was written each time.
- **Couldn't run:** the live Stripe harness and the live intent benchmark. Both need `STRIPE_SECRET_KEY` and the third-party Stripe MCP, so the Stripe token-reduction figures and recall@5 were not re-measured. The code path those harnesses use for measurement is covered by `test/harness-session.test.ts` (keyword and hybrid) and `test/harness-measurement.test.ts`.

## Decisions for CTO review

1. **perf-bench keeps v1.1's workload.** Each engine's sweep runs under one minted handle, as v1.1 ran it under one session, so later calls return `{loaded: true}` and the numbers stay comparable with v1.1 reports. Gate 6c compares hybrid against keyword under the same treatment, so the choice doesn't bias it. *Alternative:* no handle, which measures the v2 default (full schemas every call, the HTTP path without `session_handle`).
2. **Cold means no handle, under one fixed owner** (`COLD_QUERY_OWNER = 'harness-cold'`), not a fresh owner per query. Without a handle the owner holds no state, so a fresh owner would change nothing. The helper gained an optional `role` for engines with roles; the Stripe harness doesn't use it.
3. **`handleToolsList` callers remain** in `test/harness/perf-bench.ts` (the tools/list no-regression microbench) and `test/semantic-index-build.test.ts` ("handleToolsList() works while build is in flight"). The plan covers `handleSearchTools` and `markToolLoaded` only, and 17-14 deletes `handleToolsList` "if unused". *Recommendation:* 17-14 ports both before the deletion: to the gate's `tools/list` (17-11) if it is merged by then, otherwise to `engine.searchToolDefinition`. The microbench's invariant, that tools/list never waits on the semantic build, holds trivially for a frozen property.
4. **The embeddings-adapter typecheck errors are left as they were.** The port offers no cleaner import path: the adapter has no built `dist` and no workspace link. *Option for 17-21:* give the harnesses' dynamic import a non-literal specifier, so TypeScript stops type-checking the adapter's sources. The module is already typed locally as `AdapterModule`, but this gives up the compile-time check against the real adapter's signature.
5. **A synchronous-return check was added** to the build-pending fallback test in `semantic-index-build`. The test relied on a synchronous result without saying so. The check makes that explicit and clears the file's one strict-typecheck error.

## Deviations from Plan

1. **[Lead-approved] An extra file.** `test/harness-measurement.test.ts` loses two lines (listed above). It uses the helper's API and was missing from `files_modified`: a planning gap.
2. **[Scope] Tests added, none weakened.** There are 3 new tests in `test/harness-session.test.ts` and a synchronous-return check in `test/semantic-index-build.test.ts`.
3. **[Scope] Test names changed** where they named the legacy method (rows 9 to 13).
4. **[Content] The Stripe report's `measurement.method` text** now names `searchTools` and "no session handle"; the format is unchanged.
5. **[Scope] `handleToolsList` not ported.** It is outside the plan's search-API scope; see Decision 3.

**Total deviations:** 5. **Impact:** no `src/` change; every assertion kept or listed.

## Issues Encountered

- The adapter's dependencies were not installed, so `perf-bench` needed a local install (gitignored) and a first-run model download. The cold run failed gate 6d because of the download, and both warm runs passed.
- A local post-commit hook rebuilds `graphify-out/` (gitignored); it never shows up in a commit.

## Remaining legacy callers in test/ (for 17-13 and 17-14)

- `handleSearchTools` / `markToolLoaded`: `test/core.test.ts` (the legacy block, 17-14) and `test/analytics-integration.test.ts` (wrap-mode blocks, 17-13/17-14).
- `handleToolsList`: `test/core.test.ts`, `test/harness/perf-bench.ts`, `test/semantic-index-build.test.ts` (see Decision 3).

## Private-names check

The check printed 0 for all nine changed files, both commit messages, this summary and its commit message. No absolute local paths appear in any committed file.

## User Setup Required

None.

## Next Phase Readiness

- 17-14 can delete `handleSearchTools` and `markToolLoaded` once `test/core.test.ts`'s legacy block and the wrap-mode blocks of `test/analytics-integration.test.ts` are gone. `handleToolsList` needs Decision 3 first.

## Self-Check: PASSED

- `git log --oneline --grep="17-10"` lists `76328ca` and `b91de18`.
- Every acceptance criterion above was re-run after `b91de18`. The plan-level verification passes, the full gates pass, and the floor recipe passes with the lockfile restored.
