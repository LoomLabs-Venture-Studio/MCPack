---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-24a
requirements: B-21A-9, A-15; draft 3.7; MT-7
status: complete (awaiting CTO review)
---

# 21A-24a Summary: a result's `_meta` is filtered on every path

Branch `plan/21a-24a-result-meta`, from phase-branch commit `84701fb`. Not pushed.

## Commits

| Commit | What |
|---|---|
| `7ae0034` | feat: `src/meta/result.ts` (new: `filterResultMeta`, `isRemovedResultMetaKey`, `isHostActionMetaKey`, `HOST_ACTION_META_NAMES`), `filteredResult` in `src/backend.ts` (provenance kept) |
| `f3ba631` | feat: the filter on every path: `toBackend` in `src/gate.ts`, the reconcile's kept result in `src/pipeline/reserve.ts`, the check-back's stored result in `src/holds/check-back.ts`; the 21B hook-point comment; CHANGELOG |
| `56e48c5` | test: `test/meta-result.test.ts` (new), ND-8 in `test/no-evidence.test.ts`, two tests in `test/run-on-approval.test.ts`, one in `test/check-back.test.ts`; `--result-file` in `test/support/proxy-upstream.mjs` |
| (this file) | docs: summary |

## Board checkpoint

Did not fire. `isNoAnswer`'s provenance is still kept by object identity: `filteredResult` reads the mark from the original before filtering and adds the filtered copy to the same `WeakSet` (a MCPack-made failure has no `_meta`, so in practice it passes as the same object; both cases are tested). `structuredContent` is never read or copied: a filtered result shares the original's object. No new dependency, environment variable, signed format or D-NN decision. `src/contracts.ts`, `docs/contracts.md` and `docs/evidence-rules.md` are unchanged: the filter writes no rule ID or fact name.

## What changed

- **`src/meta/result.ts` (new).** `filterResultMeta(result)` removes, from the result's `_meta`, each content part's `_meta` and each embedded resource's `_meta` (`part.resource._meta`): keys failing 3.2's syntax (rule 2, `isValidMetaKeySyntax`), MCPack's family and MCP-reserved keys (rules 3 and 4, `isAlwaysStrippedMetaKey`, both from 21b's `src/meta/keys.ts`), and host-action keys: the last `/`-segment, lowercased, is `www_authenticate` or `www-authenticate`, a bare key included. `HOST_ACTION_META_NAMES` is exactly the draft's two names, frozen. Nothing to remove returns the same object; otherwise a shallow copy in which only the affected `_meta` objects, and the parts and resources holding them, are new. The input is never changed.
- **`src/backend.ts`.** `filteredResult(result)`: provenance first, then the filter, then the mark carried to a copy. Nothing else is marked: a tool's text equal to a gate failure's stays the tool's answer.
- **`src/gate.ts`.** `toBackend` returns `filteredResult(result)` inside its `try`. Every backend call passes there: the live dispatch, a call with no settler (a deployment without evidence), the run on approval. The run's result is filtered before the hold store seals it, and an operation's kept result before reserve seals it. Comment: the 21B response hook's projection and fingerprints read this filtered result.
- **`src/pipeline/reserve.ts`.** `openResult` (the reconcile's kept result) returns `filterResultMeta(...)`, so a result kept before Phase 21 is filtered when returned.
- **`src/holds/check-back.ts`.** A `completed` or `failed` hold's stored result is returned through `filterResultMeta`; the header table says so. What is stored is not changed.

## Decisions

- **The provenance wrapper lives in `src/backend.ts`** (draft 3.7 "provenance first"; plan Task 1), where the `NO_ANSWER` set is private; `src/meta/result.ts` stays a pure function with no import of the backend. The two delivery paths call `filterResultMeta` directly: a result parsed from a seal never carries the mark.
- **Filtered inside `toBackend`'s `try`** (draft 3.7 "where in the code"): if reading a build handler's exotic `_meta` throws, the call answers the tool's failure, as any other throw there does.
- **A `_meta` that isn't a plain object** (an array, `null`, a scalar) is left as it is: it names no key a host could act on. **A `_meta` left with no key stays `{}`**, not deleted (the draft removes keys, not members).
- **`part.resource._meta` is filtered on any part whose `resource` is an object**, not only `type: 'resource'` (draft 3.7 names the path).
- **Only own enumerable string keys** are read, as JSON sends them; a `__proto__` key (an own key, as `JSON.parse` makes it) is kept as a key with `defineProperty` and sets no prototype; each value is read once.
- **Upstream `io.modelcontextprotocol/serverInfo` is removed (A-15).** In the 2026 era the outer SDK then stamps the gate's own serverInfo, since the result has none: the client sees the gate's, never the upstream's. Tested in both eras.
- **Unchanged by this plan:** 21b's rule for the caller's keys going to the upstream (21b "For the CTO" 1). The host-action rule here applies to results only, as the draft says.

## Deviations

- **`test/support/proxy-upstream.mjs`** is outside `files_modified`: proxy mode's fixture upstream could not answer a result carrying `_meta`. It gains `--result-file=<file>` (a JSON object from a tool's name to the whole result, read at each call); nothing else changes, and no existing test passes it.
- **`CHANGELOG.md`** is outside `files_modified`; the plan's rules ask for the line. It is under "### Phase 21 (in progress)".
- The plan names the branch `plan/21a-24a-meta-result`; the worktree's branch, as assigned, is `plan/21a-24a-result-meta`.

## Not added (reported)

No key found that I think belongs on the host-action list. One reading to confirm: a key ending in `/` (for example `x/www_authenticate/`) has an empty last segment, so it is kept as the rule is written.

## Tests

- **34 new tests.** `test/meta-result.test.ts` 28: 13 unit (each removed class in the three places, order kept; the exact list; identity; only affected objects new; frozen input unchanged; `__proto__`; own keys and getters; provenance of a no-answer failure and of a filtered copy; a tool's gate-like text) and 15 on the paths (build, wrap and proxy mode in watch and enforce: live calls direct and through `call_tool` over stdio in both SDK 2.x eras; a held call's run and its check-back twice; an operation MCPack named and its reconcile; a result kept before the change via a pipeline fixture; a file journal in each mode holding none of the result's `_meta`, kept keys included, chain intact). `test/no-evidence.test.ts` 3 (ND-8: no settler, enforce and watch, nothing built or stored; and through `createMCPackServer`). `test/run-on-approval.test.ts` 2 (the stored run result is already filtered, build and wrap; a run answering a gate-like error with a removed key is the tool's `failed` answer, `toolError` on its `completed` record). `test/check-back.test.ts` 1 (a result sealed unfiltered is returned filtered, three times, the stored blob unchanged; a stored error too).
- **At `84701fb`, all 34 fail** (`src/` exactly at the base: `meta-result.test.ts` can't load its module; the 6 elsewhere fail on their assertions). With only the new module added to the base, 24 fail; the 10 that pass test the pure module itself. Counted in a scratch copy made with `git archive`, then removed. The 15 path tests were also run and seen failing on this branch before the wiring commit.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | pass |
| `npm run check:invisible` (after staging) | 855 files clean (the first scan found raw lookalike characters in the new test; they are now `\u` escapes) |
| `npm run test:coverage` | 137 files, 6,722 tests pass; statements 99.40%, branches 98.05%; `src/meta/result.ts` and `src/holds/check-back.ts` 100% |
| `npm run test:multi` | first run: 1 failure in `compaction-kept.multi.ts` (T3b, a child's "commit refused" in the duty takeover; load average 9 to 10); that file alone passes, and a full rerun passes: 24 files, 90 passed, 1 skipped |
| `rc18-self-check`, `rc19-self-check` | 90 passed, 0 failed; 83 passed, 0 failed |
| `ph2-timing` | PASS (3 repeats) |
| `latency-v2 --gated --quick` | exit 0 both runs, not judged (n = 1, CI unbounded). See below |
| `npm run example:e2e` | fails, unchanged: the same 6 checks pass and "issue_refund inv_1001 2500 cents without a plan: PLAN_REQUIRED" fails (21A-24b) |
| Private-terms grep | 0 on every changed file |

**Latency** (quick, harness client; the machine was not idle, load average 10 to 14). Hodges–Lehmann p99 differences in ms against D-18-47 (with a plan 1.5 / 20, without 1 / 2 at N=1 / 32). The base `84701fb` was run between the two, under the same load:

| Run | With plan N=1 | With plan N=32 | Without plan N=1 | Without plan N=32 |
|---|---|---|---|---|
| 1 | 0.324 | 30.834 | 0.305 | 2.430 |
| base `84701fb` | 0.436 | 31.192 | 0.378 | 1.414 |
| 2 (rerun, CTO decision (d)) | 0.525 | 33.170 | 0.247 | 3.969 |

Rerun p50 / p99 (ms): N=1 B1 0.255 / 1.476, G0 0.394 / 1.723, Gp 0.634 / 2.001; N=32 B1 4.203 / 6.73, G0 6.624 / 10.699, Gp 26.274 / 39.9. The N=32 cells are over their limits on the base too, as in 21A-21b's runs (27.3 and 3.1). The filter itself, timed directly over 10^6 calls: 8 ns on a result without `_meta` (the harness's case), 0.9 µs with kept keys only, 2.0 µs when it removes keys.

**Record sizes:** unchanged. The filter writes nothing; the journal test finds none of a result's `_meta` in the journal's bytes or its evidence records.
