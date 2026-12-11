---
phase: 20-adapter-conformance-and-e2e-example
plan: 20-02
decision: D-20-18
carry: 22, 24 (R-4), 27, 29; room for 28
status: complete (awaiting CTO review)
---

# 20-02 Summary: duty and drain fixes

Branch `plan/20-02-duties`, from `feat/20-conformance-e2e` (`9e35513`; its `src/` is `1d5a611`'s). Not pushed.

## Commits

| Commit | What |
|---|---|
| `27c542b` | test(20-02): Task 1's tests (carry 27, 24 R-4, 29), each failing on the base |
| `7347945` | fix(20-02): Task 1 (the re-read on a refused fence, the exact warning, `epochCurrent` by writer, the sweep stop's bound) |
| `d06e027` | test(20-02): Task 2's tests (carry 22 a and b, the webhook name), each failing on the base |
| `fe2af11` | fix(20-02): Task 2 (`readSink` returns the file sink as it is, the reopen retried, the webhook name) |
| `1c1eb27` | test(20-02): two tests for the re-read's guard paths (coverage; they need the fix to exist) |
| (this file) | docs(20-02): summary |

## 1. What changed and why

### Carry 27: a refused fence is re-read at once (`src/journal/duties.ts`)

Before: a holder renewed its fence only at its next beat or retry. The "fence went stale" warning was inferred from fences handed out, so it could appear with no refusal at all.

Now:
- **`DutyHandle.fenceRefused(fence)`.** A duty's work calls it when a commit made with `fence` was refused on the fence's key. The new exported helper `refusedOnFence(fence, result)` makes that check. The duty then re-reads its epoch record as its next operation, from what the copy has already read: the refused commit caught up on the restated journal first, so no catch-up is needed.
  - The record is this copy's claim (epoch and writer) under a new version: the fence is renewed.
  - It is another copy's claim: the duty is given up at once, with the existing lost line.
  - It is still under the refused fence's version: the fence didn't cause the refusal (a batch it shared the key with failed, the writer's cascade). Nothing changes.
  - The record can't be read: nothing changes. The next retry handles it, as before.
- **Fire and forget.** `fenceRefused` returns `void`. Giving the duty up stops its work, and the work's stop may wait for the caller that reported, so the caller must not wait for the re-read.
- **Which reports count.** A report is ignored when the duty isn't held, or when it names a version this claim's fence never named. Each slot keeps the set of versions its claim's fence has named, so a late report of an earlier claim's fence can't touch the current claim.
- **Ordering.** The re-read runs as a fourth slot operation, `busy: 'refused'`. It waits for whatever is running (it uses `after()`, as a stop does). A retry waits for it the same way it waits for a beat (DU-6). A beat skips its turn while it runs.
- **The warning is exact.** `dutyFenceLine` is logged only from the re-read: a reported refusal whose re-read found this copy's record under another version than the refused fence's. It is logged once per claim, as before. `renew()` at beats and retries is now silent, and `fence()` no longer marks anything. The line's text is unchanged.
- **Counter for 20-10 (carry 28).** `DutyHandle.fenceRefusals` counts the reports the re-read put down to the fence (stale, or lost to another claim). It is internal and not in `metrics()`.

**The reporters:**
- the sweep: `SweepOptions.fenceRefused` in `src/holds/hold-store.ts`, called where the sweep's commit helper already marked itself lost on a fence-key refusal. It reaches the duty through `GateOptions.sweepFenceRefused` (`src/gate.ts`) and `SweepDuty.fenceRefused` (`src/serve.ts`). The sweep still stops for that round; the next round carries the renewed fence.
- the drain (`src/evidence/drain.ts`): `DrainDuty.fenceRefused?`, called on a refused position commit. It is also called when adopting a late landing finds the fence, read fresh, no longer current.
- hold-event delivery (`src/events/delivery.ts`): option `fenceRefused`, called after a position commit refused on the fence key. A refusal on the position's own key isn't reported.
- the remote checkpoint fence (`fencedCheckpoints`, `src/serve.ts`): called when the fence read fresh is no longer current.
- the served wiring (`src/serve.ts`): passes each duty's handle `fenceRefused` to the reporters above.

### Carry 24, R-4: `epochCurrent` compares epoch and writer

`epochCurrent` (N-1's check before a clean stop sets the heartbeat to 0) now uses `ours()`, as `retry()` and the beat do. `ours` moved above it.

### Carry 29, R-1: the sweep stop's bound keeps the process alive

`createSweepDuty`'s stop no longer `unref()`s its bound timer, which is cleared right after the race anyway. Before, a shutdown with the sweep stalled on a promise that holds no handle let Node exit with the stop unsettled. The new multi test shows the child exiting before it answered.

### Carry 22 (a): `readSink` returns MCPack's own file sink as it is (`src/evidence/sink.ts`)

A value for which `fileSinkReopen` finds a reopen is a reference file sink, recognised by identity: the module-private `WeakMap` in `file-sink.ts`. `readSink` returns it unchanged; it is frozen already. A user's sink, including an object with a file sink's fields copied, is still validated and wrapped as before.
- `configuredFileSinkReopen` is gone: the `JournalSetup.evidence` field, its computation in `assemble` and its fallback in `startEvidence`. `startEvidence` uses `fileSinkReopen(sink)` alone.
- `grep -rn configuredFileSinkReopen src/` finds nothing.
- `sink.ts` now imports `fileSinkReopen` from `file-sink.ts`. There is no runtime cycle: `file-sink.ts` and `checkpoint.ts` import only types from `sink.ts`.

### Carry 22 (b), R-4: a failed reopen is retried (`src/evidence/drain.ts`)

`send()` sets `wasSending = true` only after `await options.beforeSending?.()` succeeds. If the reopen throws, the pump's catch backs off as before, and the next send calls `beforeSending` again.

### Nit (STATE.md): the webhook subscriber's default name (`src/events/webhook.ts`)

`webhookSubscriber`'s default name is now `webhook <origin>`, never the path, as `serve.ts` already passes and as `docs/approvals.md` and the CHANGELOG already say. The option's doc comment now says why: a path may carry a secret, and the name reaches stored positions and status.

## 2. Tests added or changed

`test/duties.test.ts`:
- describe "a duty's fence across another copy's compaction (NEW-1)":
  - new: "carry 27: refusedOnFence: a refused commit whose conflict names one of the fence's keys"
  - new: "carry 27: a fenced commit refused on its fence key and reported renews the fence within one event-loop turn, with no beat, no retry and no catch-up; one warning" (two real file stores, real compaction, duty timers off; one `setImmediate` after the report; a `catchUp` spy not called)
  - new: "carry 27: the warning is exact: fences handed out before a restatement with no refusal renew silently; a refusal the fence didn't cause changes nothing; one refusal episode reported twice logs once"
  - new: "carry 27: a refusal whose re-read finds another copy's claim gives the duty up at once, before any retry; a report while not held, or of an earlier claim's fence, does nothing"
  - new: "carry 27: one operation per duty: a refusal reported while a beat runs is re-read after it; a retry that lands while the re-read runs waits for it, then runs"
  - new (coverage, `1c1eb27`): "carry 27: a re-read that can't read the record changes nothing; the next retry acts on the journal as before"
  - new (coverage, `1c1eb27`): "carry 27: a re-read waiting behind a beat while the duty is unregistered does nothing"
  - new: "carry 24 (R-4): epochCurrent compares epoch and writer: a holder whose epoch the journal shows under another writer leaves the heartbeat alone at its clean stop"
  - changed (see Deviations): the three NEW-1 tests that expected a warning without a reported refusal
- "hold-event delivery tails the journal (D-19-23)": new "carry 27: a position commit refused on the duty's fence key is reported, and the next attempt carries the renewed fence; a refusal on the position's own key is not reported"
- "the evidence drain as a duty (19-09 carry)": new "carry 27: a position commit refused on the duty's fence key is reported to the duty, and the next attempt goes through with the renewed fence; a late landing adopted under a stale fence is reported too"
- "checkpoints go with the drain duty (19-13 carry)": new "carry 27: a remote append refused because the fence read fresh is no longer current reports the refusal to the duty; a null fence reports nothing"
- "served copies with duties":
  - new: "carry 27: the sweep duty passes a refusal the gate's sweep reports on to the duty it holds; before it holds one, nothing"
  - new: "carry 27: duties split across two served copies; one compacts; the other's drain, sweep and hold-event delivery report their refused commits and go on at once, with no beat or retry (timers off); one warning per duty" (30 s timeout, in process)

`test/multi-copy/duties-review.multi.ts` (the child gains ops `fencedReported` and `shutdown`, and configs `heartbeatMs`/`retryMs`/`livenessMs` and `stalledSweepMs`):
- new: "carry 27: duties split across two copies, beats and retries a minute apart; one compacts; each refused commit the other reports renews that duty's fence at once, so its next commit goes through; one warning per duty"
- new: "carry 29 (R-1): a clean shutdown while the sweep waits on a promise no handle keeps alive: the sweep duty's stop settles at its bound, and the copy then exits normally" (bound 1,500 ms; asserts the stop took at least the bound and the exit was `{ code: 0, signal: null }`)

`test/evidence-sink.test.ts`:
- new: "carry 22 (b): a reopen that fails once is tried again before the next send, so the file sink reads its files again and the drain delivers every record once" (on the base, the second send skips the reopen and record 3 is written twice)
- new describe "carry 22 (a): a configured fileEvidenceSink is served as it is (20-02)":
  - "carry 22 (a): readEvidenceConfig returns the reference file sink itself, so the drain finds its reopen; and a copy that regains the drain duty reopens it with no reopen kept beside it"
  - "carry 22 (a): only the reference file sink is read as it is: an object with its fields copied is a sink of the user's, read into an adapter"
- changed (see Deviations): one line of "I-5: its internal reopen reads the files again with the same options and I/O; only a reference file sink has one"

`test/hold-events.test.ts`: the webhook test is renamed "…; names itself by origin only, never the path (20-02)". Its expected default name is now `webhook https://example.com`, and a second URL with a port and a path is checked.

`test/approver-api.test.ts`, `test/duties.test.ts`: the `DutyHandle` stand-ins gain `fenceRefusals: 0` and `fenceRefused: () => undefined`, so they typecheck.

## 3. Acceptance criteria and evidence

**Task 1:**
- Each new test failed on the base, then passed after the fix.
  - Run against the unmodified source: 14 failures in `test/duties.test.ts`.
    - `TypeError: hs.fenceRefused is not a function` and the like where the method is missing.
    - R-4: `expected [ false, +0 ] to deeply equal [ false, 1001000 ]` (the old check reset the new claim's heartbeat).
    - The changed NEW-1 tests: `expected [ Array(1) ] to deeply equal []` (the inferred line).
    - The served test timed out.
  - In the multi suite: carry 27 failed with `refusedOnFence is not a function`; carry 29 failed with `copy-runner: the child exited (0) before answering`.
  - After `7347945`: `test/duties.test.ts` 77/77 passed; the two multi tests passed (516 ms and 1,737 ms).
- Renewal within one event-loop turn, no beat: the in-process test runs with duty timers off, waits one `setImmediate` after the report, and finds the fence renewed with no `catchUp` call. The multi test sets heartbeat and retry to 60 s, waits one `setImmediate` inside the child, and gets `[false, true]` for each duty.
- Exactly once per refusal episode, never without one:
  - fences handed out, then a restatement, a beat and a retry: no line;
  - a refusal the fence didn't cause: no line;
  - two reports of one episode: one line;
  - a new claim may log again;
  - the served and multi tests: one line per duty.
- `epochCurrent` with the same epoch and another writer: the heartbeat is not reset at the clean stop (the R-4 test).
- Shutdown with a stalled sweep and nothing else open: the stop settles at its bound and the child exits 0 (the carry 29 multi test).
- Task 1 verify (`typecheck`, `typecheck:test`, `build`, `vitest test/duties.test.ts`, `test:multi -- duties-review.multi.ts duties.multi.ts`): all green. Duties 77/77 at that point, 79/79 with `1c1eb27`; multi 13/13.

**Task 2:**
- Each new test failed on the base, then passed after the fix. The run against the unmodified source gave 5 failures:
  - `expected 'webhook https://example.com/hook' to be 'webhook https://example.com'`;
  - `expected 1 to be 2` (reopen calls);
  - two identity failures (`expected { name: 'file', … } to be { name: 'file', … }`);
  - the changed I-5 line, `expected undefined to be [Function]`.
  - After `fe2af11`: 64/64 in the two files.
- `grep -rn configuredFileSinkReopen src/`: no output (exit 1).
- The served I-5 tests ("I-5 (configured sink)", "I-5 (default sink)") and T3d pass unchanged.
- Task 2 verify:
  - `typecheck`, `typecheck:test` and `build`: green.
  - `vitest test/evidence-sink.test.ts test/hold-events.test.ts`: 64/64.
  - `test:multi -- evidence-review.multi.ts`: 3/3.
  - `test:coverage`: 96 files, 4,206 tests, statements 99.49%.
  - `check:invisible`: 582 files clean.

**At the end** (after `1c1eb27`):
- focused files: 143/143;
- full `npm run test:multi`, once: 17 files, 64 passed, 1 skipped, 113.65 s. The skip is T-D1 (full volume): there is no `/mnt/mcpack-d9` here, and CI's journal-multi job mounts it. No test failed, so nothing was rerun;
- `src/journal/duties.ts` coverage: 100% statements, branches and lines.

## 4. Deviations

1. **Three NEW-1 tests changed.** The plan asked for the existing duty suites to pass unchanged, but also for the inferred warning to be gone. These tests asserted exactly that inferred line, so they couldn't pass both ways:
   - "NEW-1: duties split across two copies; one compacts; …": the warning assertion `[FENCE_LINE]` is now `[]`, and the title says "a refusal nobody reported logs nothing (carry 27)". The renewal at the retry is still asserted.
   - "NEW-1: a commit refused for a stale fence has read the restated journal, so the holder's next beat renews the fence without a catch-up": `[FENCE_LINE]` is now `[]`. The renewal without a catch-up is still asserted.
   - "NEW-1: the warning is logged once per claim: …": hand-outs plus restatements are replaced by real commits refused on the fence and reported. The test still checks once per claim, and again after a new claim.

   Every other DU, I-* and NEW-1 test, `duties.multi.ts` and `duties-review.multi.ts`, including its NEW-1 multi test (`warnings ≤ 3`), pass unchanged.
2. **One I-5 line changed.** "I-5: its internal reopen reads the files again …" asserted that the configured sink's adapter has no reopen (`toBeUndefined()`). That is the behaviour carry 22 (a) removes, so it now asserts `toBe(reopen)`. The served I-5 tests named in the acceptance ("no duplicate lines with the reopen") are unchanged.
3. **Files outside `files_modified`:**
   - `src/holds/hold-store.ts`: the sweep's commit helper lives there, and it is the only place that sees a sweep commit refused on the fence. It gets the `SweepOptions.fenceRefused` option and one call.
   - `test/approver-api.test.ts`: its `DutyHandle` stand-in gains the two new members, so it typechecks.
   - `test/hold-events.test.ts`: it holds the webhook default-name test.
4. **Files in `files_modified` not touched:**
   - `src/evidence/checkpoint.ts`: the checkpoint fence is `fencedCheckpoints` in `src/serve.ts`, so that is where it reports.
   - `test/multi-copy/evidence-review.multi.ts`: carry 22's change is in-process identity, which no child can observe. T3d already covers a configured file sink across real copies and passes unchanged.
5. **Compaction duty not wired as a reporter.** The compacting copy keeps its own old versions as aliases (CP-1), so its fence doesn't go stale from its own compaction. If another copy compacts while this copy holds compaction (only after a handover), its fenced commits still renew at the next beat or retry, as before. They aren't reported.
6. **Not fail-first: `1c1eb27`'s two tests.** They cover the new re-read's guard paths (an unreadable record; a duty unregistered while the re-read waits). On the base they fail only because the method doesn't exist.
7. **Docs follow-up (asked by the CTO after review).** A `docs(20-02)` commit brings the out-of-date docs from §5 in line with the code: `CHANGELOG.md` (the known-limits bullet, and the Phase 19 bullet "A duty holder's claim survives another copy's compaction", which said the same), `docs/journal.md` (the duty paragraph, the note after the line, and the operator-messages table), and the `fileSinkReopen` comment in `src/evidence/file-sink.ts`. `README.md` and `docs/docs.md` are untouched.

## 5. For the CTO

- **Docs now stale (not in this plan's files; I didn't edit them).** They describe the inferred warning:
  - `CHANGELOG.md` line 228 ("The fence warning is inferred …");
  - `docs/journal.md` line 202 ("The line is inferred from fences handed out … can appear without any refusal");
  - `docs/journal.md` line 280 (the table cell "inferred from fences handed out, so it can appear without any refusal").

  Suggested text: "Logged only when one of the duty's commits was refused on the stale fence (the copy re-reads its record at once and renews the fence); once while the copy holds the duty." Whoever edits these also needs the README / `docs/docs.md` `cmp` rule in mind if the README is touched (it isn't here).
- **Stale comment in `src/evidence/file-sink.ts`.** The `fileSinkReopen` doc says "Only `src/serve.ts` calls it"; `src/evidence/sink.ts` now does too, to recognise the sink. It is a one-line comment in a file outside this plan.
- **The operator line's meaning narrowed; its text didn't.** `dutyFenceLine` is **[DOCUMENTED]**. It now appears only after an actual reported refusal, where before it could also appear after a mere hand-out. That is the narrowing D-20-18 asks for. No signed format (`19-FORMAT-DRAFT.md`) changed.

## 6. ADR change-log entries (for the ADR-004 v1 revision; carry 26)

Proposed for the operator-messages section and the duty contract, numbered by the phase gate:
- **The duty operator lines in ADR-004** (carry 26): the takeover, lost, gave-up, heartbeat and fence lines, and the kept-file line. The fence line's text is unchanged; its meaning is now exact. "Logged once per claim when a commit the duty's work made was refused on a stale fence (the epoch record restated under a new version by another copy's compaction); the fence is renewed at once. Never logged without such a refusal." (20-02, D-20-18; replaces 19-FIX-duties A's "inferred from fences handed out".)
- **`DutyHandle.fenceRefused(fence)`** [INTERNAL]: the duty contract's re-read on a refused fence. The duty's own claim under a new version renews the fence; another claim gives the duty up. It runs as the duty's next operation and never blocks the caller. `refusedOnFence(fence, result)` is the test every fenced caller uses.
- **`DutyHandle.fenceRefusals`** [INTERNAL]: the per-duty count of reported refusals put down to the fence. 20-10 decides whether it becomes a `metrics()` field (carry 28, board review item 11).
- **N-1's clean-stop check** compares epoch and writer (Gemini R-4).
- **The sweep duty's stop bound** keeps the process alive until it settles (Gemini R-1).
- **`config.evidence.sink`:** MCPack's own `fileEvidenceSink` is used as it is, not through an adapter; a user's sink is still read field by field into a frozen adapter (carry 22). The drain retries a failed reopen before its next send.
- **`webhookSubscriber`'s default name** is `webhook <origin>` (internal; matches the documented `config.holdEvents` default).
