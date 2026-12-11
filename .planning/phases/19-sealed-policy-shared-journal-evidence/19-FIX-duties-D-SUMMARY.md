---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-duties-D
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-duties-D Summary: evidence shipping, checkpoints and the approver socket (I-5, I-7, I-9, I-10)

Engineer D's part of the board-approved duty fixes (2026-12-10):
- a configured `fileEvidenceSink` gets the default sink's two-copy protection (I-5);
- a stale drain holder neither adopts a later position nor appends a checkpoint (I-10);
- startup's checkpoint extend writes the drain duty's heartbeat while it holds the duty's lock (I-9);
- the approver listener records its own socket's inode, read before the rename (I-7).

Commits on `fix/19-duties-d` (from b9091b0), not pushed:
- `f55d035` fix(19-FIX-duties): I-5: a configured fileEvidenceSink gets the default sink's two-copy protection
- `5b443ee` fix(19-FIX-duties): I-10: a stale drain holder neither adopts a later position nor appends a checkpoint
- `b95681d` fix(19-FIX-duties): I-9: startup's extend writes the drain duty's heartbeat while it holds the lock
- `0c93c63` fix(19-FIX-duties): I-7: the listener records its own socket's inode, read before the rename
- `22cf243` test(19-FIX-duties): I-5, I-7, I-9 across real copies (T3d, a slow startup extend, a socket bind race)
- `2b65d25` merge of `feat/19-sealed-journal` (e34f7f6, engineer C's sweep fixes), as the coordinator asked. There were no conflicts. C's `serve.ts` changes and mine sit side by side:
  - C's: the gate's `sweepFence`, `JournalSlot.sweepDuty`, `createSweepDuty` placed right after `fencedCheckpoints`, and the sweep's registration;
  - mine: the file sink's reopen, the remote checkpoint fence and the extend's heartbeat.
- this summary

Files changed:
- source: `src/evidence/file-sink.ts`, `src/evidence/drain.ts`, `src/serve.ts` (evidence sink, drain, checkpoint and extend sections only), `src/approver/listener.ts`;
- tests: `test/evidence-sink.test.ts`, `test/checkpoints.test.ts`, `test/approver-api.test.ts`, and the new `test/multi-copy/evidence-review.multi.ts`.

I didn't touch `src/journal/duties.ts`. The extend uses its `heartbeatFile`, `nodeHeartbeatIo`, `DUTY_HEARTBEAT_MS` and the `HeartbeatIo` type.

## 1. The fixes

**I-5: a configured `fileEvidenceSink({ dir })`** (`file-sink.ts`, `serve.ts`).
- **Registering the reopen.** `createFileEvidenceSink` stores its reopen in a module-private `WeakMap` keyed by the sink object. The reopen is `serial(closeCurrent)`: a close queued in turn with the writes, after which the next write prepares again (newest file, torn tail, `held`).
  - The frozen public object has the same four keys and no symbol.
  - `fileSinkReopen(sink)` looks the reopen up. It is internal: `index.ts` exports only `fileEvidenceSink` and its options type.
- **The adapter problem.** `serve.ts` treats any sink it finds there as a file sink: `writeNeedsLock: true`, and `beforeSending` set to the reopen. But `readEvidenceConfig` wraps a configured sink in a frozen adapter, and the adapter isn't in the map. So `assemble` looks up the configured object (`config.evidence.sink`) right after `readEvidenceConfig`, and keeps that reopen in `JournalSetup.evidence.configuredFileSinkReopen`.
  - `startEvidence` uses `fileSinkReopen(sink) ?? configuredFileSinkReopen`: the default sink is found directly, a configured one through `assemble`.
- **Cleanup.** `reopeningFileSink`, `ReopeningSink`, `REOPENING` and `isReopening` are gone. The default sink is a plain `fileEvidenceSink`. A reopen keeps `dir`, `maxFileBytes` and a test `io`.

**I-10: a stale drain holder** (`drain.ts`, `serve.ts`).
- **`fenceCurrent(store, fence)`** (`drain.ts`). It reads each key the fence names with `{ fresh: true }` (a catch-up first) and compares versions. `DrainStore.get` now takes `{ fresh }`; the file store's `get` already did.
- **`record()`.**
  - It checks the fence first. A null fence means no record and no adoption. Before, such a copy adopted a late landing.
  - It then reads the position. A position at or past its own is adopted only when `fenceCurrent` holds; otherwise it returns `false`, so `checkpoints.acked()` isn't called.
  - With no duty (one copy), the fence is `{}` and nothing is read.
- **`fencedCheckpoints`.** Before each append to a non-local store, it reads the fence fresh. A null or stale fence rejects with "the drain duty has moved to another copy (a newer epoch)". That text is internal: the checkpointer counts it in `checkpointFailures` and logs nothing.
  - A `local` store stays fenced by the duty's lock, with no read.
  - The slot type gains an optional `store`. A slot without one, and a handle without `fence()`, skip the read, so the minimal mocks in `test/duties.test.ts` work unchanged.

**I-9: startup's extend** (`serve.ts`, `extendAsDrainHolder`, now exported for tests only).
- **The heartbeat.** `duties/drain.hb` is written in the step that takes `duty-drain`, then on an unref'd interval every heartbeat until the extend settles. It goes through the duties' seams: `journal.io.duties` heartbeat io, `wallNow` and `heartbeatMs`, defaulting to `nodeHeartbeatIo`, `Date.now` and `DUTY_HEARTBEAT_MS`, with the path from `heartbeatFile`.
- **Failures.** A write that throws or rejects is ignored. `Promise.resolve(touch(...))` absorbs any return type, so a change to `touch`'s return value in engineer A's I-8 work doesn't break it.
- **Release.** The timer is cleared in `finally` before `locks.release('duty-drain')`, also when the extend throws. The heartbeat isn't set back to 0 on release.

**I-7: the listener's inode** (`listener.ts`).
- `bindOnce` now reads `lstat(temp)` before `rename(temp, path)`.
- `unbind()` keeps `stillOurs()` and `rm`. A comment documents the remaining check-then-remove race, and why renaming the path away to check it was rejected.
- The TCP branch has a comment on `port: 0`. **With TCP `port: 0`, two copies that hold the listener duty at the same moment (a takeover's overlap) each listen, on two live ports. A fixed port is the supported setup for several copies.**

## 2. Tests: failed on b9091b0, pass after

Every row's test was written and run against b9091b0 code before its fix. The multi file was run against a b9091b0 build of `dist/`; I put b9091b0's `src/` in the working tree, built, ran, then restored and rebuilt.

| Test | On b9091b0 | After |
|---|---|---|
| `evidence-sink`: I-5 (configured sink). A copy loses the drain duty, another copy's sink appends what followed, the duty comes back | sink files `[1..6, 3, 4, 5, 6, 7]` (T3d's duplicates) | `[1..7]`, chain verifies |
| `evidence-sink`: I-5 (default sink), same scenario | passed (control) | passes |
| `evidence-sink`: I-10. Another copy takes the duty and records a position past this copy's while its write is out | `checkpoints.acked` called with `[3]` by the stale holder | not called while stale; adopted and anchored once the fence is current; a null fence adopts nothing |
| `checkpoints`: I-10. A remote store's append by a copy whose epoch was overtaken | append resolved `{ ok: true }` | rejected; fence read fresh; local store and bare slots unchanged |
| `checkpoints`: I-9 through `startAssembled`, with startup's checkpoint append held | no heartbeat at all while the extend held the lock | written at the lock (wall 1,000,000) and again at the next wall time; no write after startup; never 0 |
| `approver-api`: I-7, a deterministic race in one process (both bind, the first rename lands, the second lands over it, then the first goes on) | the loser's stop removed the winner's live socket | the winner's socket stays and answers `alive` |
| multi, T3d (I-5) | `4` and `5` written twice | no duplicates; all records once, in order, verified |
| multi, I-9 | the drain heartbeat never moved during the extend (`expected 0 to be greater than 0`) | it moves; neither copy counts a takeover; exactly one holds the drain duty |
| multi, I-7: two processes, 40 bind races | the winner's socket removed in **13 of 40** trials | 0 of 40 (both bound in most trials; the test requires at least 10) |

Added with the fixes. These use the new internals, so they couldn't run on b9091b0:
- `fileSinkReopen`:
  - it rereads the files with the same `maxFileBytes` and `io`;
  - it returns undefined for other sinks, for `readEvidenceConfig`'s adapter and for non-objects;
  - the public object has no symbol and the same keys.
- `extendAsDrainHolder` directly:
  - no store means no lock;
  - a busy lock means no heartbeat;
  - a slow extend beats until it settles, then nothing after the release;
  - a throwing or rejecting write is ignored;
  - a failing extend still stops the timer and releases the lock.

## 3. Results (Node 22.23.3)

- `typecheck`, `typecheck:test` and `build` pass, before and after the merge.
- Focused suites after the merge: 290 passed in `evidence-sink`, `checkpoints`, `approver-api`, `duties`, `holds`, `no-evidence`, `d9`, `compaction`, `switch` and `metrics`.
- `npm run test:multi -- test/multi-copy/evidence-review.multi.ts`: 3 passed, three runs before the merge and one after.
  - Timings: T3d 5.7 to 10.8 s, I-9 about 9.7 s, I-7 about 6.2 s.
  - After the merge I ran it together with C's `sweep-review.multi.ts`: 5 of 5 passed.
- **Coverage.** I ran `evidence-sink`, `checkpoints`, `approver-api` and `duties` with coverage limited to my four source files, after the merge, and compared the result against my diff (b9091b0 to 22cf243, line-mapped through the merge). No uncovered statement, branch or function is on a changed line. I did not run the full `test:coverage`.
- **Privacy.** The grep over tracked files and commit messages finds 0. Added lines contain no home-directory, Windows-mount or nvm paths.

## 4. Where I departed from the reviewers' recommendations

1. **I-5: the lookup has to happen on the configured object, not on `journal.evidence.config.sink`.** `readEvidenceConfig` returns a frozen adapter, so the reviewers' `WeakMap` lookup in `serve.ts` would never match a configured sink. Gemini's prototype has this gap: it looks up the adapter. I look the configured object up in `assemble`, right after `readEvidenceConfig`, so `config.evidence.sink` is read once more at assembly.
   - **A cleaner alternative for the CTO.** `readSink` in `src/evidence/sink.ts` could return MCPack's own file sink as it is: it is already frozen, and its fields are fixed. That file isn't in my list, so I didn't change it. It would remove `configuredFileSinkReopen`.
   - `fileSinkReopen` takes `unknown` for this lookup.
2. **I-10: the fence check moved before the position read** (Gemini's order). As a result, a copy whose fence is null no longer adopts a late landing. The fresh read is best effort: the file store's `catchUp` returns at once while this copy's own writer is mid-write. A remote store's compare-and-append is still the backstop.
3. **I-9: the heartbeat is not set back to 0 on release.** This follows the brief and Gemini. Claude's review asked for a reset to 0, so that a claimer under an I-4 fix doesn't wait. The extend's timer runs even with `journalIo.duties.timers: false`. It is a one-off startup step, cleared in `finally`.
4. **I-7: the in-process test lives in `test/approver-api.test.ts`.** The listener-duty tests are in `test/duties.test.ts`, which is engineer A's file.
   - In one process, two listeners would pick the same temporary name (Claude's T3c note). So the test lets one listener bind and stop once first, to advance its counter.
   - The rename spy makes the race deterministic.
5. **The multi file starts its own small children** (a copy with a chosen sink, and a bare listener duty holder). It imports `CopyProcess` and `DIST` from `test/support/copy-runner.ts` and leaves that file untouched. The copy runner has no evidence-sink option, and its children are shared by other engineers' tests.
6. **Not fixed: Gemini's stage-2 item 2** (`drain.ts` sets `wasSending` before `await beforeSending()`, so a reopen that rejects once is never retried). The file sink's reopen can't reject: `closeCurrent` swallows close errors. `beforeSending` is an internal option used only for that reopen. So this can't strand a stale `held` today. Fixing it means moving the assignment after the await.

## 5. Doc text needed (for the CTO's CHANGELOG and docs; no new operator log line)

- **Evidence sinks, several copies:** "A sink configured as `config.evidence.sink = fileEvidenceSink({ dir })` now gets the same multi-copy protection as the default sink. Only the drain duty's holder writes it, and only while it holds the duty's lock. It reads its files again before it starts sending, so a copy that regains the drain duty never writes a line another copy already wrote. A custom sink must still be idempotent by `evidenceSeq`: during a takeover's short overlap, a batch can be sent twice."
- **Checkpoints, several copies:** "A copy that has lost the drain duty but hasn't noticed yet no longer appends to a remote checkpoint store, and no longer adopts or anchors a position another copy recorded. Before each such step it reads the duty's epoch fresh from the journal. A local checkpoint store (`checkpoints.jsonl`) is still guarded by the drain duty's lock."
- **Startup's checkpoint extend:** "While startup extends the checkpoint store under the drain duty's lock, the copy keeps that duty's heartbeat, every second. A slow checkpoint store at startup no longer lets another copy take the drain duty over."
- **Approver listener, several copies:** "When two copies bind the approver socket at the same moment, the one whose socket was replaced no longer removes the other's socket when it stops. A narrower race remains: another copy renaming its socket into place between the check and the removal. It costs that copy its socket until its next heartbeat (at most about 1 s), when it binds again. Over loopback TCP, use a fixed `port` with several copies. With `port: 0`, two copies holding the listener duty at the same moment (a takeover's overlap) each listen, on two different ports."

## 6. Not settled

- **The `sink.ts` alternative for I-5** (§4.1): the CTO's call.
- **Interplay with engineer A's `duties.ts` changes is untested here**; A's work isn't merged into this branch.
  - The I-9 heartbeat stays fresh for up to the liveness timeout after the extend releases the lock. Under an I-4 "watch for movement" claim, a copy that takes the lock in that window may wait up to two beats before claiming. That is accepted by keeping the heartbeat un-reset.
  - The T3d multi test relies on the resumed copy sending before its next retry (it uses a 30 s retry and 5 s send pacing). If A adds stall detection (M-3), the resumed copy may give the duty up before sending. The test still passes, since it asserts no duplicates and a complete, verified chain, but it then covers less of I-5.
- **`fenceCurrent` on the drain's late-landing path** adds one fresh read (normally one `stat`) only on that rare path, and one before each remote checkpoint append (at most once per checkpoint interval). Neither is on a call's path.

## 7. Follow-up (2026-12-11): the I-5 test's CI failure at 08986fa

**What happened.** CI failed `I-5 (default sink)` with `expected [1..7] to deeply equal [1..6]`.

**Cause: a test race, not a product problem.**
- Each `ping` writes two evidence records: `authorized`, made durable before the tool runs, and `completed`, committed after the answer with `durable: false` (`src/pipeline/reserve.ts`: "without waiting for fsync").
- A `durable: false` batch rides the next durable flush, or the writer's idle timer flushes it after `IDLE_FLUSH_MS` (20 ms, `src/journal/writer.ts`). So the third ping's `completed` record (7) becomes readable about 20 ms after the call returned.
- The test took `head` from `measured()`, then read the journal again for the "other copy's" write. When record 7 landed between the two, the other sink wrote 1 to 7 while the test expected `[1..6]`.

**Evidence.**
- An instrumented run showed the journal at `1..6` (the last one `authorized`) right after `measured()`, then `7: completed/ping` later.
- With a 30 ms wait inserted after `measured()`, the old test failed every time (3 of 3, both sinks) with CI's exact message, at the same assertion. Under CPU load alone, it never failed (30 of 30).

**The fix (test only).** A helper `measuredThrough(started, count)` waits until the journal holds `count` evidence records and the drain has read them: the startup checkpoint plus two per ping. The test waits for 3, then for 7, and keeps its exact lists.
- With 30 ms and 100 ms waits inserted at the same points, it passes.
- With the configured sink's reopen removed from `serve.ts`, it still fails with `[1..7, 4, 5, 6, 7]`, so it still proves the property.
- The multi T3d test's last check made the same kind of assumption. It now asserts the property: records contiguous from 1, at least as many as B had read, and the chain verifies.

**Results.** `test/evidence-sink.test.ts` passed 30 of 30 idle and 30 of 30 under load (7 busy cores, load average about 8). Focused suites: 333 passed. Multi file: 3 of 3. Typecheck and build pass.
