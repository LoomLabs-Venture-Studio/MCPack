---
phase: 21-response-hook-and-watch-only-mode
plan: 20
requirements: REQ-v2-watch-mode, FU-14
draft: 2.6, 2.8, 2.9 (last bullet), A-5, A-14, B-21A-13, B-21A-14
---

# 21A-20: duties, the approver listener, approvals, the clock alarm, analytics and metrics in watch

## Commits (branch `plan/21a-20-watch-duties`, on `84701fb`)

| Commit | What |
|---|---|
| `5e4c0fa` | feat: a watch copy's listener never listens; `decide` and `act` answer `watch_mode` (HTTP 409); tests that served the approver endpoint from a watch copy moved |
| `287c991` | feat: `metrics().decisions` and `plans` gain `wouldDeny` and `wouldHold`; CHANGELOG line |
| `82790ee` | test: `test/watch-duties.test.ts` (13 tests) |
| (next) | test: the multi-copy listener tests enforce, with a named socket where the path is long |
| (last) | docs: this summary |

## What changed

- **Listener (draft 2.6).** `startWatchApproverListener` in `src/approver/listener.ts`: options checked as enforce's are (`readListenerOptions`), nothing bound, created or read (no socket, no directory, no token file); `active` false; `whenActive()` rejects at once with the signed text; `close()` resolves. `address` is where an enforce copy would listen. `servingSurface.createApproverListener` takes this branch in watch (no listener duty, no `ONE_APPROVER_LISTENER` for a second call), logs `WATCH_LISTENER_LINE` once per copy, and registers `metrics().approverListener` as `{ active: false }`.
- **Approvals.** `guardWatch` in `src/serve.ts` is the outermost queue guard in watch: `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before the other guards, the gate or the store; reads pass through. `ApprovalRefusal` (so `DeadLetterRefusal`) gains `'watch_mode'`; `REFUSAL_STATUS.watch_mode` is 409; `refusalAnswer` needed no change.
- **Metrics (2.8).** `DecisionMetrics` and `PlanMetrics` gain the counters; `PipelineOutcome` carries `wouldBe` on a watch allow so the gate counts it; the plan store counts at the approval of a would-be-held or would-be-denied plan. `decisions.held` and `plans.held` stay 0 in watch. Analytics needed no change (pinned by tests).
- **Clock (2.6).** No code: 17a already forwards a would-be `clock` call without counting. Pinned: raised, cleared and recorded in watch as in enforce, sweeps pause, a plan is refused (and counted in `clock.refusals`, as enforce counts it), the call is in neither `clock.refusals` nor `decisions.refusedClock`.
- **2.9.** Pinned over a real journal: an enforce generation's usage window, rolling cap and plan `used` are neither read by a decision (a get-spy) nor changed (state compared), and the live plan is checked alone.

## Decisions (each on the draft section named)

1. `guardWatch` answers before the closing and draining guards (2.6 "before reading or writing"): a closing watch copy says `watch_mode`, not `journal_unavailable`.
2. The watch listener validates options but reads no developer token file; a bad one is no startup error in watch (2.6: nothing is read). The developer approver is now reachable only through `startApproverListener` (AP-12's token tests moved there).
3. The operator line is logged once per copy, at the first `createApproverListener()`; the draft says "once" without saying when.
4. `wouldDeny` and `wouldHold` are counted beside `allowed` and `approved`, not instead (2.8: "`allowed` counts forwarded calls").
5. `watch_mode` for a plan hold is asserted (CTO note from 21A-19): `watch-duties.test.ts` WD-3 and `approver-api.test.ts` decide a call hold, a plan hold, a dead letter and an unknown hold.
6. No `mcpack-approve` hint for `watch_mode`: the CLI talks to a listener a watch copy never opens.

## Board checkpoint

Not fired. The documented callers of `whenActive()` are `docs/approvals.md` (already `.catch(() => undefined)`) and `docs/walkthrough.md`, which describes the example. Only `examples/e2e/gate.ts` awaits it uncaught.

## `npm run example:e2e`

Result changed, still red: **4 passing** (was 6), failing at `search_tools "refund an invoice"` (was `issue_refund ... without a plan`). The gate exits at start because `listener.whenActive()` rejects. Moved to 21A-24b: the `gate ready` check, `search_tools`, and everything after (the example awaits the listener; 24b makes the watch run print the watch line and wait on `metrics().copy.mode === 'watch'`).

## New tests fail at `84701fb`

17 tests fail at the base `src/` with the changed test files copied in: **10 new tests** (watch-duties 7; approver-api 3) and 7 changed assertions (metrics 3, no-evidence 2, CN-2, AP-12). 6 new watch-duties tests pass at the base on purpose (they pin behaviour 17a/19 already built: duties held, the daily compaction, the sink drain, the analytics events, enforce's listener).

## Files changed outside `files_modified`

- `src/gate.ts`, `src/pipeline/stages.ts`, `src/plans/plan-store.ts`: where the counts are taken (no other place knows `wouldBe` for an allow).
- `docs/approvals.md`: 409 row and a "watch copy never listens" bullet. `CHANGELOG.md`: one line under "Phase 21 (in progress)".
- `test/identity-http.test.ts`: its approver endpoint is now an enforcing copy's (a watch copy's never listens). `test/no-evidence.test.ts`: the two new members.
- `test/multi-copy/destroy.multi.ts` (child enforces with a separate approver), `test/multi-copy/approver-duty.multi.ts` (long-path cases name their socket, since enforce refuses the temp-directory fallback and watch binds nothing; one watch pin added).
- Not touched: `src/types.ts`, `src/index.ts`, `src/approvals/queue.ts`, `src/approvals/dead-letter.ts`, `test/approval.test.ts`, `test/dead-letter.test.ts`, `test/analytics-view.test.ts` (nothing to change; the guard sits above the queue).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| build, typecheck, typecheck:test | clean |
| check:invisible (after staging) | 853 files clean |
| test:coverage | 137 files, 6,705 tests pass; statements 99.39% |
| test:multi | 24 files, 90 passed, 1 skipped (the ext4 case, CI's mount) |
| rc18, rc19 self-checks | 90 and 83 passed, 0 failed |
| ph2-timing | PASS |
| journal-soak --quick | PASS (100,000 calls, 1 compaction, 101.5 MiB of 132.0) |
| example:e2e | red as above |
| private-terms grep, every changed file | 0 |
