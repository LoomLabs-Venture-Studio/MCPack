---
phase: 19-sealed-policy-shared-journal-evidence
plan: 11
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
requirements: [REQ-v2-analytics-view]
---
# 19-11 Summary: the analytics view over evidence

`getAnalytics()`'s calls and denials now come from evidence records (D-19-33; REQ-v2-analytics-view; board Q6a). A `completed` caller record with outcome `allow` is a call; a `denied` record naming a tool is a denial, with the tool as recorded (a keyed hash for a name the gate doesn't serve) and the record's `role`. Searches and misses stay in the engine's in-memory `AnalyticsStore`; query text never reaches evidence. The view takes the records the gate's one store commits, once the store reports them written, and has a seam (`applyJournal`) for the records another copy wrote, as catch-up reads them; 19-08 wires it, so calls and denials are per copy until then. A call is an allowed, completed call whether or not the tool reported an error, with or without a journal, which reverses 1.1's WR-02 counting. The public shape and role scoping are unchanged; every behaviour change is in the CHANGELOG upgrade notes.

## Commits (branch `feature/19-11-analytics-view`, from `feat/19-sealed-journal` at 4479c5c)

| Commit | What |
|---|---|
| `0c03ab9` feat(19-11) | `src/evidence/analytics-view.ts`; `AnalyticsStore.snapshot`'s `usage` argument; `MCPackEngine.analyticsView`; the gate wraps its store with the view and loses its direct call and denial writes |
| `4815742` test(19-11) | `test/analytics-view.test.ts` (AN-1 to AN-4, the mapping, the bound, the store wrapper); `test/analytics-integration.test.ts` |
| `c5f44b8` docs(19-11) | `docs/analytics.md`; the CHANGELOG upgrade notes |
| `443900d` refactor(19-11) | the CTO's request: the dead no-hook branch of the hold-admission watch, removed |
| `8f4832e` merge | `feat/19-sealed-journal` at 268591c (19-10, the wider `check:invisible`, the 19-07 coverage follow-up, the IH-4 timing fix), a normal merge commit, no conflicts |
| `5582e06` docs(19-11) | this summary, first version |
| `8d8b5ac` test(19-11) | CTO-approved: the expectation changes in four test files outside `files_modified` (deviation 1), byte for byte as reviewed |
| `c1019d2` docs(19-11) | CTO review: per copy until 19-08; the WR-02 reversal said plainly (CHANGELOG, `docs/analytics.md`) |
| `8907def` merge | `feat/19-sealed-journal` at 02df001 (19-09: sinks, the drain, D9; the `check:invisible` exit-code fix), a normal merge commit; `test/wrap.test.ts` changed on both sides and merged without conflict |
| (this) docs(19-11) | this summary, with the CTO review |

## What changed

**`src/evidence/analytics-view.ts`** (new)
- `usageEventOf(record)`: the mapping (19-RESEARCH §8), with 19-05's conventions:
  - `completed` with outcome `allow` is a `call`, whatever the tool answered: evidence keeps no result status, so a handler that threw or answered `isError` made a completed call. `completed` with outcome `deny` (a failed `sideEffects: 'none'` call, an approved run refused at run time, an operator release) is no call.
  - `denied` is a `denial`, except three records that refuse no use of a tool: a check-back (`hold.check_back`; nothing ran), a malformed `call_tool` (`call_tool.shape`; no tool named) and a raw-scan refusal (`tool: null`; refused before it parsed). Every other refusal of a named tool counts: role, unknown name, plan, quota, hard rule, arguments, risk engine, hold admission, clock, journal (D9).
  - Nothing else is an event: `authorized`, `held`, `uncertain`, `expired`, `approval` and `dead_letter` (where `tool: ''` appears, for an attempt on an unknown hold), `plan` (a refused `declare_intent` is a `plan` record with outcome `deny`), and gate records.
  - `role` is the record's, `''` for `null` (v1.1's `role ?? ''`); `ts` is the record's gate time.
  - An event copies `tool`, `role` and `ts` only: never the pseudonym, the argument hash, facts, arguments, or decision, plan or hold IDs. Truncated facts are never read.
- `createAnalyticsView(max = 10_000)`: a ring of the last 10,000 calls and denials, O(1) per event, clamped like `AnalyticsStore`.
  - `observe(store)` wraps a `StateStore`. A batch with no event goes to the store untouched (the same batch and options objects). For a batch with one, the view attaches one reaction to the store's own promise (the caller still awaits that promise) and adds the events when it resolves `ok`, or, for a durable batch that missed its durable wait, when `onLate` reports it landed; once either way. A conflict, a refusal or a rejection adds nothing. The gate clock is kept.
  - `applyJournal(records)`: journal records another copy wrote, as catch-up reads them; non-evidence records are skipped.
  - `events()`, `size`, `clear()`.

**`src/analytics-store.ts`**: `snapshot(rolesConfig, index, options?, usage = [])`. The `usage` events join the store's own for the arrays, the role filter, `summary.byRole`, `topTools` and `deadTools`, exactly as if recorded. `record()` still takes all four types. The WR-06 note now says tool names are bounded (at most 128 bytes or a hash) and query text is not.

**`src/core.ts`**: `MCPackEngine.analyticsView`, created with the engine; `getAnalytics()` passes its events to the snapshot. `analytics` holds searches and misses.

**`src/gate.ts`**: the gate's store is `engine.analyticsView.observe(withEvidenceProfile(observed, profile))`, so every module that commits evidence through it feeds the view. `deny()` no longer records an event and `toBackend` no longer records calls. Comments updated.

**Docs**: `docs/analytics.md` rewritten where it described the sources, `call`, `denial`, retention and storage; the API, scoping and dead-tool sections are unchanged. CHANGELOG: one upgrade-notes item with six sub-items (a call is an allowed, completed call whether or not the tool reported an error, reversing 1.1's WR-02 counting; unknown names hashed; what a denial is now and what is not counted; per copy until 19-08, then deployment-wide; two bounds; record times).

## Tests

- `test/analytics-view.test.ts` (26 tests):
  - the mapping, record by record, including every 19-05 convention above, and the privacy of an event's keys;
  - the bound (10,000 by default, wrap order, clamp, `clear`);
  - the wrapper: `ok`, conflicts, refusals, rejections, `durable: false`, `onLate` (once, the caller's own still called), untouched batches without events, forwarding and the clock;
  - **AN-1** (in memory and through the journal): a scripted run's calls and denials equal the evidence records, read from the memory store and from the journal file on disk, record for record (tool, role, ts). The run includes a role denial, an unknown name, a reserved name through `call_tool`, a no-role caller, a no-plan refusal, `isError` results on a `'once'` and a `'none'` tool, a check-back, a malformed `call_tool`, a raw-scan refusal, a refused and an approved `declare_intent`, and a plan-gated call. The excluded records are asserted present.
  - **AN-2**: role-scoped arrays (Pr1, Pr2, Pr4, a hashed name visible only to `'*'`), `denialCount` by actor (WR-01), `callCount` by visibility (DEC-v11-09-02), `topTools`, `deadTools` and the `byRole` keys, on the new source.
  - **AN-3**: copy A writes on a journal and stops; copy B (another file store instance on the same journal) starts with an empty view, gets A's records through `applyJournal` from what it reads, then adds its own; B's calls and denials equal the journal's evidence, once each. The catch-up call itself is simulated (deviation 3).
  - **AN-4**: an unknown name's denial is `hmac-sha384:c1:<96 hex>`, equal to the `denied` records' `tool` (with `toolBytes`); neither the name nor the search query is in any file of the journal directory; the query is only in the in-memory searches and misses. In memory without keys, the name is hashed under the ephemeral key.
- `test/analytics-integration.test.ts`: the three handler-failure tests now expect one call each (the plan's "a call is a completed allowed call"); WR-02's schema-delivery half is unchanged. Two new tests: hashed unknown names in both modes, no denial without a principal.

## Gates, first round (Node 22.23.3, the tree merged at 268591c, the test patch not yet committed but applied; the re-run after the CTO review is in "CTO review")

- The plan's verify command, every part: typecheck, typecheck:test, build, the two named test files, `test:coverage`, the oidc package's coverage, `grep -q analytics CHANGELOG.md`, AN-1 to AN-4 found by the ID grep. All pass.
- `npm run test:coverage`: 83 files, **3,740 tests**, statements **99.84%** (10,996 / 11,013). The new and changed analytics files are fully covered; `gate.ts`'s one uncovered line (574) is the existing `deadLetterMs` callback.
- `npm run test:multi`: 5 passed.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (581 / 581), unchanged.
- `npm run check:invisible` (the widened check): 490 files clean. The code-point scan of every changed line shows only em dashes, section signs and the box-drawing rules the test files already use.
- `cmp README.md docs/docs.md`: equal.
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npx tsx test/harness/latency-v2.ts --gated --quick`: exit 0 (quick, not judged), and exit 0 in all eight A/B runs below.
- `npx tsx test/harness/rc18-self-check.ts`: 90 passed, 0 failed.
- The private-terms grep prints nothing for tracked files (new files included), the test patch, or the commit messages. No absolute local paths.

## Per-call cost

**What the view adds to a call's path:** on each commit through the gate's store, a look at the batch's evidence keys; for a batch with a call or denial, one event object, one reaction on the store's own promise and an `onLate` wrapper. No I/O, no decoding, no extra record. In exchange the gate no longer writes v1.1's events itself (one object each, and an `Array.shift` on a full 10,000-event store). A/B against the base, the phase branch at 268591c, which this branch contains: built `dist/` of each, a scratch script outside the repo (not committed), a fresh process per run, base first in every pair, on an idle machine (no judged-run marker, load under 1).

**The wrapper alone** (one million commits against a store that answers at once, three rounds):

| Batch | Bare store | Through the view | Added |
|---|---|---|---|
| `authorized` + a state key (no event) | 38–45 ns | 78–83 ns | about 37 ns |
| `completed` (one call event) | 38–46 ns | 152–158 ns | about 112 ns |

A plan-gated call commits one of each, so about **0.15 µs per call**.

**Whole calls, in process** (`gate.callTool`, three alternating pairs; the journal five):

| Path | Base | Branch |
|---|---|---|
| Ungated, N=1, mean per call | 17.3–17.6 µs | 16.7–17.6 µs |
| Ungated, 32-call burst, wall p50 / p99 | 445–451 / 1,825–1,934 µs | 447–467 / 1,861–2,052 µs |
| Plan-gated, memory store, N=1 mean | 80–82 µs | 82–84 µs |
| Plan-gated, memory store, 32-call burst wall p50 | 1.82–1.84 ms | 1.80–1.84 ms |
| Plan-gated, **journal** (WSL2 ext4, real `fsync`), N=1 p50 / p99 | 5.53 / 7.74–8.67 ms | 5.52–5.54 / 7.80–8.77 ms |
| Plan-gated, **journal**, N=32 per call p50 / p99 (one person) | 17.8–18.5 / 22.4–27.9 ms | 18.2–18.4 / 22.2–28.7 ms |

No difference beyond the noise; the largest, up to about 10 µs on two of three ungated 32-call bursts, is under 0.3 µs a call.

**The plan's harness** (`latency-v2.ts --gated --quick`, not judged: the CI is unbounded at this n), alternating base and branch:

| Run | Gp′ − B1′ N=1 | Gp′ − B1′ N=32 | G0′ − B1′ N=1 | G0′ − B1′ N=32 |
|---|---|---|---|---|
| base, 1 rep, two runs | 0.354, 0.406 ms | 23.55, 24.18 ms | 0.131, 0.229 ms | 1.25, 1.14 ms |
| 19-11, 1 rep, two runs | 0.479, 0.507 ms | 24.48, 25.00 ms | 0.207, 0.361 ms | 0.04, 2.57 ms |
| base, 5 reps, two runs | 0.380, 0.335 ms | 25.44, 23.45 ms | 0.246, 0.237 ms | 1.65, 1.44 ms |
| 19-11, 5 reps, two runs | 0.420, 0.328 ms | 25.05, 23.48 ms | 0.213, 0.184 ms | 2.82, 2.18 ms |

With five repetitions Gp′ shows no difference. G0′ at N=32 moves by a millisecond or more between runs of one tree (19-07 recorded 2.7 to 5.1 ms on its base and branch), and the in-process ungated bursts above show it isn't the view. The gate run earlier in the session (Gp′ N=32 60.7 ms, G0′ N=32 16.0 ms) was taken while another worktree's coverage and latency runs were active and is not comparable; its only use is the gate's exit 0.

## Deviations and choices for the CTO

1. **Four test files outside `files_modified` needed expectation changes the plan forces** (38 lines added, 29 removed; committed as `8d8b5ac` after the CTO approved them). The plan changes what a call and a denial are, and these tests pin v1.1's meaning:
   - `test/gate.test.ts` (23 tests): handler failures (throw, `isError`, a rejecting backend; W5-L2) are now completed calls; a name outside the snapshot is a hashed denial (IE-7); a request without a usable principal leaves no record, so no denial (W5-L1 ×11, handler-context). Three titles that stated the old meaning are reworded.
   - `test/call-tool.test.ts` (5 tests): CT-2 and CT-3 expect the hashed name; CT-4 compares whole histories of two gates, so both sides now share one content key (`contentKey: () => CONTENT_KEY`) and refused calls count as denials (`cases - declare` events). The parity meaning is unchanged.
   - `test/wrap.test.ts` (3) and `test/wrap-backend.test.ts` (1): failed and invalid results are completed calls; a tool served but not listed at setup is a hashed denial.
2. **Where the records come from: the gate's store, not a journal tail.** The view wraps the store every module commits evidence through, and counts a record when its commit succeeds. A `readAfter` tail would re-read and re-decode every batch from disk on the event loop and need `serve.ts` (the forwarding store the gate holds has no `readAfter`), outside this plan's files. The wrapper's own cost is measured above.
3. **Catch-up needs wiring outside this plan.** 19-08's catch-up doesn't exist in this base, and `src/journal/file-store.ts` and `src/serve.ts` aren't in this plan's files. `engine.analyticsView.applyJournal(records)` is the seam: catch-up passes the records it applied from other writers' batches (it has them decoded already). AN-3 tests the seam with real records another store instance wrote on the same journal, read back by `readAfter`; the call itself is the test's. **Until it's wired, calls and denials are per copy**; the CHANGELOG and `docs/analytics.md` say so, with D-19-33's deployment-wide goal stated as coming with 19-08 (CTO review). Assigned to 19-08.
4. **A copy's view starts empty** (per-process lifetime, as v1.1's events): records recovered at startup are not counted, only records written or caught up after the copy starts. Counting history would make analytics survive restarts (a change the plan's notes don't list) and cost a second read of the journal at startup. **CTO decision:** keep, or count the recovered records too (bounded to the last 10,000).
5. **One semantics with or without a journal.** I read "a deployment without a journal keeps today's in-memory behaviour" as: in memory, per process, empty after a restart. The plan removes the gate's direct writes, so without a journal the view reads the in-memory store's evidence, and the upgrade notes apply to every deployment. The alternative (v1.1 semantics without a journal, the view only with one) would keep every out-of-list test unchanged but make "a call" depend on whether a journal is configured.
6. **Two bounds of 10,000**: calls and denials (the view), searches and misses (`AnalyticsStore`), where 1.1 had one shared bound. Deployment-wide calls from other copies can't evict this copy's searches. Documented and in the CHANGELOG.
7. **What counts, beyond the plan's two lines** (all in the CHANGELOG and docs): every refusal of a named tool is a denial (1.1 counted only role and unknown-name refusals); check-backs, malformed `call_tool` and raw-scan refusals are not; a request without a usable principal is no denial (no caller, no record; 1.1 counted it with role `''`); a failed `sideEffects: 'none'` call is no call.
8. **`durable: false` records** (a no-rule call's `completed`) count when queued, as the store answers them. In the journal's failed state such a record may never reach the disk and stays counted.
9. **The CTO's dead branch (`443900d`).** Confirmed dead for every caller: `serve.ts`, the only production caller, passes no `hooks`, and no test overrides `admitHold` with `undefined`. It was reachable only through an explicit `hooks: { admitHold: undefined }` on the internal option. Removed; that one input, which nothing passes, now keeps the gate's own admission instead of the pipeline's generic refusal. No caller changes behaviour.
10. **Merged 268591c, not d23aee9**: the phase branch had moved one merge further (the IH-4 timing fix) by the time I merged; no conflicts either way.
11. **Outside this plan's files:**
    - the 19-05 and 19-07 carry "export the §10 types from `src/index.ts`": 19-09 exported the §10 set. Checked after the merge: every §10 name and the four analytics types are exported, and the view needs no new public export;
    - `src/types.ts`'s `AnalyticsEvent` doc comment still says a call is "a successful `tools/call`" and a denial "rejected by RBAC or missing handler": carried to 19-18 (CTO review).

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-07's 52. 19-07 and 19-10 both used 44 to 49; the CTO renumbers the clash at 19-18.

- **53. D-19-33 as built, the mapping:** a call is a `completed` caller record with outcome `allow`; a denial is a `denied` caller record naming a tool, except `hold.check_back`, `call_tool.shape` and `tool: null`; the tool as recorded (`ToolRef`), the record's `role` (`null` as `''`) and gate time; no other field reaches the snapshot.
- **54. The view's sources:** the records the gate's one store commits, counted when the commit succeeds or a durable-wait timeout lands later; and the records catch-up reads from other copies (`applyJournal`), wired by 19-08 (per copy until then). Nothing is persisted for analytics; a copy's view starts empty, as 1.1's did.
- **55. Retention:** the last 10,000 calls and denials; separately, the last 10,000 searches and misses (REQ-v11-analytics-storage's bound, now per pair of kinds).
- **56. REQ-v11-analytics-storage restated:** analytics stay in memory and start empty after a restart; search and miss events, and their query text, never reach evidence.
- **57. A call is an allowed, completed decision whether or not the tool reported an error** (CTO review), with or without a journal: 1.1's WR-02 counting (results without `isError` only) is reversed; WR-02's schema-delivery rule is unchanged. A tool-error flag on `completed` evidence would be a format change (Phase 20 carry).

## Public API

- **Shape unchanged:** `MCPackHandle.getAnalytics(options?)`, `AnalyticsSnapshot`, `AnalyticsEvent`, `AnalyticsByRoleSummary`, `AnalyticsOptions`.
- **Behaviour changes** (all in the CHANGELOG upgrade notes): a call is an allowed, completed call whether or not the tool reported an error (WR-02 reversed); unknown and over-long names hashed; denials are every refusal of a named tool, without check-backs, malformed `call_tool`, raw-scan refusals or principal-less requests; per copy until 19-08, then deployment-wide; two bounds; record times.
- **Internal additions:** `src/evidence/analytics-view.ts` (`createAnalyticsView`, `usageEventOf`, `AnalyticsView`, `UsageEvent`, `ANALYTICS_VIEW_MAX_EVENTS`); `MCPackEngine.analyticsView`; `AnalyticsStore.snapshot`'s optional `usage`.

## Carry items

- **19-08 (catch-up; CTO-assigned):** call `engine.analyticsView.applyJournal(records)` with the records catch-up applies from other writers' batches (for example an `onCaughtUp` option of the file store, connected in `serve.ts` as `(records) => assembled.engine.analyticsView.applyJournal(records)`). Never this copy's own batches, which the view already has. Then extend AN-3 with two live copies (MC tests), and change "per copy, for now" in `docs/analytics.md` and the CHANGELOG to deployment-wide.
- **Phase 20:** an optional tool-error flag on `completed` evidence, if failure analytics are wanted. It would be a format change (19-FORMAT-DRAFT §3.2 is signed off).
- **19-16 (latency):** the view's cost on the commit path is measured above; it adds no I/O, no decoding and no record.
- **19-18 (docs):** `src/types.ts`'s `AnalyticsEvent` comment (deviation 11); the ADR change-log renumbering (19-07 and 19-10 both used 44 to 49); `docs/journal.md` (linked from `docs/analytics.md`) in the `mkdocs.yml` nav if it isn't yet.

## CTO review (2026-12-09)

1. **The four-file test patch: approved** and committed as one `test(19-11)` commit, `8d8b5ac`. **One meaning with or without a journal: accepted** (deviation 5): a call is an allowed, completed decision whether or not the tool reported an error. The CHANGELOG and `docs/analytics.md` now say plainly that this reverses 1.1's WR-02 behaviour: a handler returning `isError` counts as a call (`c1019d2`). Phase 20 carry: an optional tool-error flag on `completed` evidence, if failure analytics are wanted (a format change).
2. **The catch-up wiring goes to 19-08** (deviation 3; carry items). Until it lands, the docs and the CHANGELOG say calls and denials are **per copy**, with D-19-33's deployment-wide goal stated as coming with 19-08 (`c1019d2`).
3. **A copy's view starts empty**, as 1.1's did: accepted (deviation 4).
4. **The two 10,000 bounds**: accepted (deviation 6).
5. **The ADR numbering clash** (19-07 and 19-10 both used 44 to 49) is renumbered at 19-18.
6. **`src/index.ts` exports:** 19-09 exported the §10 set; checked after the merge, nothing the view needs is missing (deviation 11). The stale `AnalyticsEvent` comment in `src/types.ts` is carried to 19-18.
7. **Then:** merged `feat/19-sealed-journal` at 02df001 with a normal merge commit (`8907def`); every gate re-run, chained with `&&` (below); the scratch base worktree (outside the repository) was already removed with `git worktree remove`, without `--force` (its `node_modules` symlink deleted first, so it was clean), and `git worktree list` no longer shows it.

**Gates after the review** (Node 22.23.3, the tree merged at 02df001, one chain joined by `&&`, ended by a line written only if every step passed; it was written): the plan's verify command (typecheck, typecheck:test, build, the two named files, `test:coverage`, the oidc coverage, the CHANGELOG grep, the AN-1 to AN-4 ID grep), `test:multi`, `check:invisible`, `cmp README.md docs/docs.md`, `ph2-timing`, `latency-v2.ts --gated --quick`, `rc18-self-check`.

- Named files: 53 tests. `test:coverage`: 85 files, **3,794 tests**, statements **99.86%** (11,608 / 11,624).
- oidc: 416 tests, 100% statements (581 / 581), unchanged.
- `test:multi`: 6 passed, 1 skipped: 19-09's T-D1 full-volume case, which needs the 32 MiB ext4 volume only CI's `journal-multi` job mounts.
- `check:invisible`: 500 files clean. `cmp`: equal.
- `ph2-timing`: PASS (1,000 calls per class per repeat, 3 repeats).
- `latency-v2.ts --gated --quick`: exit 0 (not judged): Gp′ − B1′ 0.211 ms at N=1, 25.24 ms at N=32; G0′ − B1′ 0.194 ms at N=1, 1.43 ms at N=32, within the A/B's ranges above.
- `rc18-self-check`: 90 passed, 0 failed.
- The private-terms grep prints nothing for tracked files or commit messages; no absolute local paths.
