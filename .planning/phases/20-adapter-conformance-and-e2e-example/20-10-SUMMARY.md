---
phase: 20-adapter-conformance-and-e2e-example
plan: 20-10
draft: §9 (20-CONTRACTS-DRAFT.md, signed 2026-12-11)
carry: 12, 28 (and 20-02 deviation 5)
status: complete (awaiting CTO review)
---

# 20-10 Summary: two metrics fields, the compaction duty's refused fences, D9 counted by the gate

Branch `plan/20-10-metrics`, from `feat/20-conformance-e2e` (`045e3eb`), rebased on its head `f064827` (20-05a, 20-05b and 20-11b merged since). **20-07b hadn't merged when this finished**, so this is not yet rebased on it. The rebase had one conflict, in `CHANGELOG.md`: 20-11b's Phase 20 bullets and this plan's were both added at the end of the section; both are kept, 20-11b's first. Not pushed.

## Commits

| Commit | What |
|---|---|
| `7b30bee` | test(20-10): Task 1's tests (carry 28), failing on the base: the compaction duty doesn't report |
| `1ca7419` | feat(20-10): Task 1 (the compaction duty reports a settle commit or a compaction refused on its fence) |
| `d0a2e38` | test(20-10): Task 2's tests (§9's two fields, `metrics()` after `destroy()`, carry 12), failing: the fields don't exist |
| `1df8404` | feat(20-10): Task 2 (the two fields; the gate counts every D9 refusal; CHANGELOG, `docs/journal.md`) |
| (this file) | docs(20-10): summary |

## 1. What changed and why

### Carry 28: the compaction duty reports its refused fences (`src/journal/compaction.ts`)

Before: 20-02 wired the drain, the sweep and hold-event delivery to `DutyHandle.fenceRefused`, but not compaction (20-02 deviation 5). After another copy's compaction, a compaction holder's fenced commits were refused until its next beat or retry renewed the fence, and nothing counted them.

Now the compaction duty reports the same way the other duties do. The duty already gets its `DutyHandle` in `start(handle)`, so the wiring is all in `createCompactionDuty`; `src/serve.ts` needed nothing for it.
- **Settling the kept file.** `settleKept`'s three commits (kept cleared, deleted-sealed time, the next one) go through a new local helper, `fencedCommit`. It commits, and when `refusedOnFence(fence, result)` is true it calls `held.fenceRefused(fence)`. A refusal on another key (`version:mcpack/compaction`: another copy settled the kept file first) isn't reported.
- **The compaction itself.** `store.compact({ fence })` checks the fence under the write lock and returns `{ done: false, reason: 'lost_duty' }` when the duty's record is under another version. That outcome is now reported with the same fence. `kept_waiting` and `nothing` aren't.
- **Nothing else changes.** When compaction runs, what it commits and what it skips are as before; a refused settle or compaction still waits for the next look. The duty's re-read (carry 27) does the rest: this copy's claim under a new version renews the fence and counts; another copy's claim gives the duty up at once (the existing lost line) and counts.
- `DutyHandle.fenceRefusals`'s comment now says all four fenced duties report, and the listener stays 0.

### Draft §9: two `metrics()` fields (`src/metrics.ts`, `src/journal/duties.ts`, `src/serve.ts`, `src/gate.ts`)

- **`clock.recordsLost`**, with the draft's comment word for word. `serve.ts`'s clock section adds `recordsLost: c.recordsLost` from `gate.clockMetrics()`, which has counted it since 19-14. `ClockMetrics.recordsLost`'s comment loses "Internal …, not in §8's `metrics().clock`".
- **`duties.<name>.fenceRefusals`**, with the draft's comment word for word. `Duties.metrics()` adds `slot?.fenceRefusals ?? 0` (each slot is the `DutyHandle`). Its return type is now a named interface, `DutyMetrics`, in `duties.ts`.
- **`v` stays 1.** The key-path test compares every path of a full snapshot with Phase 19's list plus the six new paths (one clock field, five duty fields).
- **After `destroy()`.** `metrics()` already read after `destroy()` and the journal's close; a test now holds it to that (same key paths, last values, the duties released, deep frozen). The `MCPackMetrics` comment says so. 20-11a extends `destroy()`.

### Carry 12: the gate counts every D9 refusal (`src/gate.ts`, `src/serve.ts`, `src/evidence/buffer.ts`)

Before: the gate counted `journal.failed` and `journal.durable_timeout`; the evidence buffer counted its own `evidence.buffer_full` and `journal.disk_low` in a private counter; and `serve.ts` added the two.

Now:
- The gate's `D9_REFUSALS` set reads both `D9_RULES` (`src/pipeline/reserve.ts`) and the buffer's `D9_CAUSE_RULES` (`src/evidence/buffer.ts`). No rule name is copied by hand.
- `serve.ts`'s decisions section is `() => gate.decisionMetrics()`, as it is.
- The buffer's `#refusedD9` counter and its `refusedD9` getter are gone; nothing else read them.
- **The total is unchanged.** The buffer's verdict is asked only through `PipelineHooks.journal`, and the gate runs the pipeline at one place (`gate.ts` `callTool`). A refusing verdict ends that call's pipeline with a `deny` carrying the verdict's rule, at most once per call. The watch branch allows the call, so neither count moves. Every existing `refusedD9` assertion (`test/d9.test.ts` five scenarios, `test/file-store.test.ts`, `test/no-evidence.test.ts`, `test/multi-copy/d9-faults.multi.ts`) passes unchanged.

### Docs

- `CHANGELOG.md`, "Upgrade notes (2.0.0 in progress)", Phase 20: one bullet for the two additive fields (`v` stays 1), and that compaction now reports and renews at once.
- `docs/journal.md`: the `metrics().duties` line gains `fenceRefusals`; the clock-alarm paragraph gains one sentence on `metrics().clock.recordsLost`.

## 2. Tests added or changed

`test/compaction.test.ts`, new describe "carry 28 (20-10): the compaction duty reports a commit refused on its fence" (two file stores sharing one lock set; a stub `DutyHandle` that records reports):
- "settling the kept file: a commit refused on the fence … is reported once, with that fence; the kept file waits; under the renewed fence it settles, reporting nothing"
- "a settle commit refused on another key (another copy settled the kept file between the read and the commit) is not reported" (a guard: passes on the base too)
- "the compaction itself: refused on the fence (lost_duty) is reported once, with that fence; kept_waiting and nothing are not; under the renewed fence it compacts"

`test/duties.test.ts`:
- "a duty's fence across another copy's compaction (NEW-1)", with real duties:
  - "carry 28 (20-10): the compaction duty reports its compaction refused on a fence another copy's compaction restated: the fence is renewed at once and counted, the warning logged once; its next look compacts"
  - "carry 28 (20-10): the compaction duty reports its settle commit refused because another copy claimed the duty: the re-read gives the duty up at once, before any retry, and counts it"
- "served copies with duties": "§9 (20-10): metrics().duties counts each duty's refused fences …" Copy A hands drain, sweep, events and compaction to copy B, which also runs the approver listener. A's store compacts while B's evidence waits for a gated sink, so a kept file waits and B reads every duty record restated. B's drain, sweep and delivery each report, then B's compaction look reports once and the next one settles. Asserts drain, sweep and events ≥ 1 (their loops run on their own and may report a stale fence twice before the re-read lands), compaction exactly 1, listener 0, every duty still held, no takeovers.
- Two exact `toEqual` duty-metrics assertions (DU-1; register/unregister) gain `fenceRefusals: 0`.

`test/metrics.test.ts`:
- FS-12's clock keys gain `recordsLost`; the decisions test checks each duty's keys; the registry test's clock provider gains `recordsLost: 0`.
- New describe "§9 (20-10): clock.recordsLost and each duty's fenceRefusals; metrics() after destroy(); D9 counted by the gate":
  - "§9: v stays 1, and the key paths are Phase 19's with the two additions only"
  - "§9: clock.recordsLost counts the clock records the store refused twice …": `fsync` fails (EIO fault) and the wall clock steps back 60 s, then forward; the raised and the cleared record are each refused twice. `metrics().clock.recordsLost === 2`, equal to `gate.clockMetrics().recordsLost`.
  - "§5.1, §9: metrics() still reads after destroy() and the journal's close, with the last values"
  - "carry 12: the evidence buffer's D9 refusals … are the gate's own count, which metrics() reports as it is": disk nearly full (one refusal, `journal.disk_low` alert line) and a 1-byte buffer with the sink down (three refusals, `evidence.buffer_full` alert line); `gate.decisionMetrics()` counts them, and `metrics().decisions` equals it.

`test/d9.test.ts`: the buffer verdict test no longer reads the removed getter; its title says the gate counts.

## 3. Acceptance criteria and evidence

**Task 1:**
- Failing first (`7b30bee` against the base; these runs were before the rebase, as `f421167`): compaction.test.ts 2 failed (reports `[]`), the "another key" guard passed; duties.test.ts 2 failed (the fence not renewed; `[true, true, 0, 0]` for `[false, false, 0, 1]`).
- After `1ca7419` (then `9bb343d`): `typecheck`, `typecheck:test` green; `vitest test/compaction.test.ts test/duties.test.ts` 147/147. Existing compaction and duty tests pass unchanged.

**Task 2:**
- Failing first (`d0a2e38` (then `9d8c4eb`) against Task 1's source): metrics.test.ts 6 failed (the clock key list, each duty's keys, key paths 99 for 105, `recordsLost` missing twice, the gate's `refusedD9` 0 for 1), 2 passed; the served duties test failed at `fenceRefusals` (`undefined` for 1) after its setup ran. `typecheck:test` failed with 7 errors (the fields don't exist), as the commit says.
- recordsLost: 2 after two refused records. Each duty's `fenceRefusals` read for sweep, drain, events and compaction; listener 0. `metrics()` reads after `destroy()`. `decisions.refusedD9` in the d9 scenarios equals the base's. `serve.ts` no longer adds. `v` is 1. Key paths: Phase 19's plus six.
- Before the rebase (on `045e3eb`): `test:coverage` 98 files, 4,376 tests, statements 99.5%; `test:multi` 18 files, 65 passed, 1 skipped, 140.6 s; `check:invisible` 594 files clean.

**At the end, rebased on `f064827`** (Node 22.23.3, `1df8404`):
- `typecheck`, `typecheck:test`, `build`: green.
- Focused (the plan's verify files plus `test/compaction.test.ts`): 6 files, 309/309.
- `test:coverage`: 99 files, 4,455 tests, all passed; statements 99.53% (branches 98.05%, functions 98.95%, lines 99.8%). `duties.ts`, `metrics.ts` and `buffer.ts` 100%. `compaction.ts`'s one uncovered branch near the change (line 1187, `written.ok` false on the alarm-gap settle) is the same condition as on the base; `fencedCommit` returns the commit's result unchanged.
- `test:multi` (after the build), once: 18 files, 66 passed, 1 skipped, 133.3 s. The skip is T-D1 (full volume), which asserts `refusedD9: 3` under `journal.disk_low`: there is no `/mnt/mcpack-d9` here, and CI's journal-multi job mounts it. `d9-faults.multi.ts`'s other `refusedD9` assertion (≥ 6) ran and passed. No test failed, so nothing was rerun.
- `check:invisible`: 606 files clean.
- Private terms: `grep -c -i -f ~/mcpack-local/private-terms.txt` on all 13 files in the diff, 0 hits each.

## 4. Deviations

1. **The buffer's rule names stay in `buffer.ts`.** The plan said to move `evidence.buffer_full` and `journal.disk_low` into `D9_RULES`, or into a sibling constant beside it that `D9_REFUSALS` also reads. The buffer must keep reading them for its verdict, and `buffer.ts` importing `reserve.ts` closes an import cycle (`reserve.ts` → `journal/compaction.ts` → `evidence/buffer.ts`). So the gate's `D9_REFUSALS` reads `D9_RULES` and the buffer's existing `D9_CAUSE_RULES`. The intent holds: one set the gate reads, no name copied. `D9_RULES`'s comment points to the other constant and gives the reason.
2. **Files outside the plan's list:**
   - `src/evidence/buffer.ts`: its counter and getter became dead and their comments false once the gate counts, so they're removed and three comments corrected.
   - `test/d9.test.ts`: one assertion read that getter; removed, and the title changed.
3. **A listed file not needed for Task 1:** `src/serve.ts`. The compaction duty gets its handle in `start()`, so the wiring is in `compaction.ts`. `serve.ts` changes in Task 2 only.
4. **Not fail-first:** compaction.test.ts's "another key" test is a guard that refusals for other reasons stay unreported; it passes on the base.
5. **Two existing duty tests changed.** DU-1 and the register/unregister test compare a duty's metrics with `toEqual`, so they gain `fenceRefusals: 0`. The plan asked for existing tests to pass unchanged in Task 1, which they did; this is Task 2's additive field.

## 5. For the CTO

- **The listener's counts reset when it is unregistered.** `Duties.metrics()` reads slots, and `unregister` deletes the slot, so after the approver listener closes, `metrics().duties.listener` reads `{ held: false, epoch: 0, takeovers: 0, fenceRefusals: 0 }`. This predates 20-10 (Phase 19's `takeovers` behaves the same) and doesn't touch `fenceRefusals` in practice (the listener's is always 0). The draft says each count is "since this copy started", which this reading doesn't meet for the listener's `epoch` and `takeovers` once it closes. Not changed here; a candidate for 20-11a, which reworks `destroy()`.
- **The drain, sweep and events counts can exceed 1 per restatement.** Their loops run on their own, and a second write can be refused on the stale fence before the first report's re-read renews it; each refused write counts. The draft's wording ("This copy's writes for the duty refused …") fits. The served test asserts ≥ 1 for those three.
- **No signed text changed.** No record shape, check ID, limit, log line or exit code; `MCPackMetrics.v` is 1.

## 6. ADR change-log entries (for the ADR-004 v1 revision)

- **`metrics().clock.recordsLost`** and **`metrics().duties.<name>.fenceRefusals`** **[PUBLIC]** (draft §9, 20-10): additive; `v` stays 1. `ClockMetrics.recordsLost` and `DutyHandle.fenceRefusals` are no longer internal-only.
- **The compaction duty reports refused fences** (carry 28): its settle commits and the compaction's `lost_duty` go to `DutyHandle.fenceRefused`, as the other duties' commits do (carry 27). All four fenced duties now report; the listener makes no fenced commit.
- **`metrics().decisions` is the gate's count** (carry 12): `refusedD9` counts every D9 rule (`D9_RULES` and `D9_CAUSE_RULES`) in one place; the evidence buffer no longer counts.
