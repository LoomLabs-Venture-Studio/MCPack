---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-fix1
requirements: the 21A-16b summary, section 5 item 1 (a startup content-key switch can't run over real OS locks); ADR-001 §7 T-M5 (switch form) over real locks; 21A-16b's switch form of the legacy pass
status: complete (awaiting CTO review)
board_checkpoint: did not fire (no change to the journal's format, the switch's records or any Phase 19 or 21A decision; the fix is in the lock module's in-process bookkeeping)
---

# 21A-fix1 Summary: a startup key switch over the file store's OS locks

Branch `fix/21a-switch-lock-handover`, from `feat/21a-enforce-watch-meta` (`6dbf94c`). Not pushed.

**The bug.** A served copy started with a new content key (c1 to c2, c1 retired) over a journal written under c1 died with `MCPack: internal: the write lock was already handed over.` (`src/journal/locks.ts`), so an operator who rotated a key couldn't start the gate, and Phase 19's T-M5 switch form had never run over real locks. It predates Phase 21.

## Commits

| Commit | What |
|---|---|
| `202aed9` | test: the reproduction, `test/multi-copy/switch.multi.ts` (3 tests) and the copy runner's support; fails before the fix |
| `dd8c999` | fix: the hand-over ends when the worker's thread exits (`handBack`); 3 in-process tests ride with it (they call `handBack`, so `typecheck:test` needs it); CHANGELOG line |
| `637a6cd` | test: the switch form of the legacy pass over real locks (`legacy.multi.ts`, header updated) |
| this file | docs: summary |

## 1. The cause, as proven

- `openJournal` (`src/serve.ts`) opens a file store. Recovery finds the journal under another hash setting, so `open` throws `SwitchNeededError` before it writes anything.
- The refused open's `finally` (`file-store.ts`) releases the write lock and closes the store's own I-worker write lock: the worker thread exits and its connection closes with it. The store drops the lock "so a later open makes its own".
- The lock files never forgot the first hand-over. `openJournalLocks` keeps a `handed` set, and nothing removed `'write'` from it, so `handOver('write')` could run once per lock set for the process's life.
- The store the switch opens next (`open({ switching: true })`, or a plain `open()` when another copy switched first) calls `createWriteLock`, then `handOver('write')`, which throws. The same happens when the same store is opened again, which the file store's own comment says is allowed.
- In-process tests inject `memoryLocks` or `lockTable`, which have no `handOver`, so they took the in-process strategy and never met the guard.

Proof:
- The four new multi-process tests fail at `6dbf94c` (`src/` set back, tests kept) with exactly that message: 3 in `switch.multi.ts`, 1 in `legacy.multi.ts`.
- The three new in-process tests fail there too: two with the message, and one because `handBack` doesn't exist.
- The store-level test shows the bug is in the store and lock layers, not in `serve.ts`: one store refused with `SwitchNeededError` can't be opened again over the real lock files.
- Every setting change takes this path (content key, principal key, method), on both the `exclusive` and the `switched` branch of `takePresenceForSwitch`.

The switch itself is right over real locks. Once the hand-over is fixed, it closes what it should, writes its records, anchors its checkpoint, and `mcpack journal verify` is clean, with no divergence from `checkpoints.jsonl`.

## 2. The fix

At the lowest layer that's correct: the lock files' bookkeeping of the hand-over.

- `src/journal/locks.ts`: `JournalLocks.handBack('write')` ends a hand-over. It is refused when the file isn't handed over, and does nothing after `close`. `handOver` is unchanged and is still refused while the file is handed over.
- `src/journal/wait.ts`: `WorkerWriteLock` calls `handBack` from its worker's `exit` event, before `close()` resolves. `createWriteLock` wires it to the lock files.
- `src/journal/file-store.ts`: one comment. `serve.ts`, `switch.ts`, the journal format, and the switch's batches and records are unchanged.

## 3. Why it's safe for the lock

- **One opener at a time (RT-17 rule 1).** `handBack` runs only in the Worker's `exit` event. Node emits it on the parent after the thread has finished and its environment has been torn down, which closes the thread's `DatabaseSync` connection.
  - I checked this directly. After `exit`, this process has no descriptor of the file (`/proc/self/fd`), and a child process takes the lock exclusively.
  - That holds for an orderly close and for a worker that failed and returned without `db.close()` (the WAL-mode refusal).
  - Until `exit`, `handOver` throws. So a second worker, and a second connection, can't exist while the first lives. That is tested at the lock layer, and at the store layer (a second store on the same lock files while the first store's worker lives is refused `already handed over`).
- **No lock carried across.** The refused open releases the lock before it closes the worker, as before. The worker's `CLOSE` path rolls back whatever it holds, so the first worker holds nothing when it exits.
- **No worker leaks.** The refused open awaits the worker's exit. The tests count descriptors after each step: 1 while a store is open, 0 after a refused open or a close.
- **The failed state is kept.** A startup write failure (`keeps`) keeps its worker and its lock, so the file stays handed over, and a later open on the same lock files is refused rather than racing it.
- **The guard still catches a real double hand-over.** The existing test (`catch-up.test.ts`, "I-worker (D-19-45)") still asserts `already handed over` while a worker lives, and the new tests assert it too.

**Observation, not changed.** When `createWriteLock` itself throws in `open` (only a real double hand-over), the `finally` calls `lockOf()` again and throws the same error. The store is then left in `opening`. Nothing is left at the OS level, since no worker was made, and only an internal bug can reach this. I left it.

## 4. Tests

- `test/multi-copy/switch.multi.ts` (new, real processes, the built package):
  - **A copy restarted with c2, c1 retired, at generation 2** (keys are in the fingerprint).
    - The c1 copy left a pending call hold, a pending plan hold, two plans and a run in flight, and was killed.
    - The switch reports `closed: 5`, `unrecorded: 0`, `legacyUnrecorded: 0`.
    - The call hold is `closed` and its sealed request deleted; the plan hold is `expired`; the plans are `closed`.
    - The run is `uncertain`, with one `uncertain` record (`hold.uncertain`, `hold.switch`) and a `hold.uncertain` event.
    - Nothing runs. The copy serves a call and a new plan, and stays in state `ok`.
    - `mcpack journal verify --json --checkpoints <file sink's checkpoints.jsonl>` exits 0: `damage` and `tail` are null, `divergence` is null, and the settings are `c1 first`, then `c2 switch`.
    - A c1 copy at generation 3 is refused ("retired by an earlier switch") and writes nothing.
  - **A c2 copy while a c1 copy runs** is refused (`SWITCH_NEEDS_ALONE`, `switchWaitMs` 300). The running copy goes on under c1. Once it stops, the switch runs and the copy serves.
  - **Two c2 copies started at once.** Exactly one reports a switch, both serve, neither is in the failed state, and verify is clean. Which path the other copy took (the busy retry that reads the new setting, or a normal start after the switch) can't be steered from outside; both are T-M5's outcomes.
- `test/multi-copy/legacy.multi.ts` (+1; header updated). A Phase 20 copy (`a58cc87`) writes `v: 1` state, with a run in flight, and is killed. Then a 21A copy starts with c2.
  - Each `v: 1` item ends once inside the switch: `hold.legacy` twice, `plan.legacy` three times, and their `hold.expired` events.
  - The run is a dead letter with its `hold.switch` record. `closed` is 6, and `unrecorded` and `legacyUnrecorded` are 0.
  - No pass line is printed (the pass after the switch ends nothing). An approver's decision is refused, and nothing runs.
  - A restart ends nothing more and runs no switch. `mcpack journal verify` is clean.
- `test/catch-up.test.ts` (+1, real lock files). The hand-over lasts until the worker's thread exits.
  - A second worker is refused while one lives, held or not.
  - After a close or a failure (WAL), the next worker takes the file, with one descriptor at a time.
  - `handBack` with nothing handed over is refused, and does nothing after `close`.
- `test/switch.test.ts` (+2):
  - Through `serve.ts`, with no injected locks, a served copy restarted with c2 switches and serves.
  - At store level over `openJournalLocks`: a store refused with `SwitchNeededError` leaves no descriptor, and the lock is free. The same store opens again with `switching` and switches. A second store while its worker lives is refused. Descriptors go 1, then 0.
- `test/support/copy-runner.ts`: `CopyTweak.contentKey: 'c2'`, `CopyOptions.switchWaitMs`, the `switched` op, key `c2`, and `journalVerify` (the built `mcpack journal verify`).

## 5. For the CTO

1. The fix is in `locks.ts` and `wait.ts` only, with no format, record or decision change. The board checkpoint did not fire.
2. **`git stash` is shared by every worktree of this repository.** I used `git stash push -- src` to prove the tests fail on the old code and popped it at once. 21A-11's stash (`stash@{0}`, "21A-11 feature (split)") was there and is untouched. Engineers in parallel worktrees should prove "fails before" with a temporary worktree instead.
3. The observation in section 3, if you want it closed.

## 6. Gates (Node 22.23.3, this worktree)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean (and `typecheck:test` clean at `202aed9` alone, in a temporary worktree) |
| `npm run check:invisible` | 802 files clean (read) |
| `npm run test:coverage` | 123 files, 6,056 tests pass; statements **99.41%** (20,179 of 20,297), branches 97.91%; no timeouts |
| `npm run test:multi` (after build) | 23 files, 86 passed, 1 skipped (T-D1 full volume: no loop-mounted ext4), as before plus the 4 new |
| New multi-process tests, three runs in a row | `switch.multi.ts` and `legacy.multi.ts`: 6 of 6 each run |
| Fails before the fix | the 4 new multi-process tests and the 3 new in-process tests fail with `src/` at `6dbf94c` |
| `npm run example:e2e` | 31 PASS (30 checks and the total), 0 FAIL |
| `rc19-self-check` | 83 passed, 0 failed |
| `journal-soak.ts --quick` | PASS (100,000 calls, 1 compaction, largest journal 101.4 MiB of 132.0) |
| Private-terms grep, every changed file | 0 |
