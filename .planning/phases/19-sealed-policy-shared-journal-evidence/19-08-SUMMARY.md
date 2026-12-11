---
phase: 19-sealed-policy-shared-journal-evidence
plan: 08
status: complete (CTO review 2 applied: MC-5 re-specified and passing; every gate passes in one chain)
requirements: [R-12, R-20]
---
# 19-08 Summary: several copies of one deployment share one journal

Every copy of a deployment on one machine now opens the same journal. A flush catches up on the batches other copies wrote first: without the lock for the backlog, then under it for what was written meanwhile. It validates them as recovery does, repairs a dead writer's torn tail, checks its queued batches against them, and then appends. The write lock waits with **I-worker**, the strategy 19-01's T-M9 chose (D-19-45): a worker thread owns the copy's one connection to the lock file. Fresh reads catch up without the lock and never repair, and a read that misses catches up too. A cross-copy conflict fails the stale batch and the later queued batches that share its keys, and their callers retry. Catch-up can put a copy in the failed state: damage other than a torn tail, a batch under its own writer number, a shrunk file, a changed hash setting, or an unreadable journal. A copy that reads a higher configuration generation drains and exits.

Real processes show it:
- 2 and 6 copies spend exactly one plan's quota and one rolling cap;
- one approval wins, and the run on approval and the direct call race for a plan's last unit correctly;
- two operators make one re-dispatch, and a late result lands right;
- a dead writer's torn tail is repaired, a stopped holder is survived, a forged line is refused, and a failed `fsync` fails closed.

T-L1 ran 200 trials for each of a clean start, `SIGKILL` and separate pid namespaces (Docker).

**MC-5, re-specified by the CTO** to the board's decisions (D-19-43, D-19-45), passes. An idle copy beside a saturated one is never starved by WB's rules (p99 overtakes ≤ 1, no wait over 2,000 ms), and it completes every call. Its waits are reported as 19-16's two-copy baseline. A copy writing alone never yields.

**A gap record a crash lost** (a copy cut a torn tail and died before writing its gap) is now written by the next copy to write.

ADR-001 §4.3, §4.4, §4.5 "With several copies", §4.7 items 1–7, 9 and 10, §4.8, §7, §8 decisions 1 and 5; ADR-003 §5.2 AP-10, §5.8 RA-1 and RA-12, §5.10 RD-7; ADR-004 decision 8; D-19-01, D-19-02, D-19-09, D-19-17, D-19-43 … D-19-45; R-12, R-20; Phase 18 deferrals AP-10 (two copies) and RA-1 (cross-copy).

## Commits (branch `feature/19-08-multi-copy`, from `feat/19-sealed-journal` at 402f0c6)

| Commit | What |
|---|---|
| `80b64b5` feat | catch-up, fresh reads, the cross-copy cascade and fairness behind a wait-strategy seam (`catch-up.ts`, `file-store.ts`, `writer.ts`, `wait.ts` interim, `locks.ts` Electron fix) |
| `db613eb` feat | `serve.ts`: the generation drain, analytics across copies, the presence wait |
| `384c028` test | MC-1 … MC-4 and the rest in process (`test/catch-up.test.ts`) |
| `3080cd6` test | `copy-runner.ts`, `fsync-eio.c`, the five multi-copy suites |
| `8d7fbd3` test | CI: the shim build, `node:22`, `journal-macos` |
| `990571a` docs | analytics calls and denials cover every copy (19-11 carry) |
| `053c0c3` fix | CTO review: the stopped copy's line names it; a replaced file never trips the failed state; macos-15 |
| `51c5b63` fix | first runs: a string literal, the prepend check, a read that misses catches up; tests |
| `89584a6` feat | the write lock waits with I-worker (D-19-45) |
| `c4e20a5` merge | `feat/19-sealed-journal` at 6637829 (19-01, D-19-45), `--no-ff`, no conflicts |
| `d561b74` fix | I-worker in real copies: the loop stays alive while it waits or closes; the WAL check runs under the lock |
| `6ce835a` fix | copies starting at once both finish the startup fsync probe (**outside 19-08's files**; CTO-accepted in review 2) |
| `e34916e` fix | a flush releases right after `fsync`, catches up before the lock, and yields when another copy is active |
| `619a4b8` docs | this summary, first version (MC-5 failing as written) |
| `af4c483` fix | CTO review 2: a lost gap record is written under the lock; the yield window on the gate clock; a lone copy never yields; flush stamps |
| `b476e88` test | MC-5 re-specified (CTO; D-19-43, D-19-45): no starvation and progress asserted, waits reported |
| (this) docs | this summary, after CTO review 2 |

## What was built

**`src/journal/catch-up.ts`** (new): a `JournalCursor`, which holds the descriptor, the file's device and inode, the offset read and the verified chain.
- **`catchUpLocked`**, under the write lock:
  - one `stat` of the journal path; the same identity and size mean nothing to read, and that `stat` is the whole uncontended cost;
  - otherwise 19-04's `recover` with `resume`: full validation, a dead writer's torn tail quarantined and cut, and its `gap` returned to be written first;
  - any other damage is a `CatchUpError`.
- **`catchUpFresh`**, without the lock: complete, valid batches only. It stops at a missing or unreadable header, a short payload or a payload failing its checksum, since another copy may be writing that batch. It never repairs. A batch with valid checksums that the chain refuses is damage.
- **A replaced file** (a new inode, from compaction's rename in 19-15): the path is reopened, the view rebuilt from the new file's start, and the old descriptor closed.
- **A file shorter than what this copy read** is damage (`JOURNAL_SHRANK`).

**`src/journal/file-store.ts`**
- **Each flush:**
  - `beforeLock`: a fresh catch-up of the backlog;
  - then the lock;
  - then `beforeWrite`: the catch-up under the lock. It applies other copies' batches as recovery does (`applyRecorded`, `noteBatch`, `clock.observe`), then the setting check, then re-validation;
  - then the writer takes the queue.
- **Re-validation** (D-19-09): each live queued batch's `expect` on a touched key is checked again, against the last write queued before it, or else the durable view with its aliases; after a replaced file, every key. Stale batches go to `writer.crossCopy`. They answer `version:<key>` and count as `conflicts.crossCopy`.
- **The failed state from catch-up:** a `JournalFailedError` (op `write`) with the code `JOURNAL_DAMAGED`, `JOURNAL_SHRANK`, `OWN_WRITER`, `SETTING_CHANGED` or `JOURNAL_UNREADABLE`, so a gated call gets D9's `journal.failed`. One operator line, naming the copy: `MCPack: this copy (writer N, pid P) stopped writing the journal and refuses gated calls until it restarts: <what it found>`.
- **The own-writer check (T-J3)** and the analytics feed apply only to batches after the head this copy already knew. A rebuilt file re-reads this copy's own batches, which are neither foreign nor new.
- **Generations:** a `writer` record with a higher generation is reported once per higher value (`onSuperseded`, `supersededBy`). A `writer` record naming this copy's number is `OWN_WRITER`.
- **Fresh reads:**
  - `get(key, { fresh: true })`, `scan(prefix, { fresh: true })` and `catchUp()`;
  - they are serialised with the locked catch-up, a queued one is shared, and a read waits for a locked catch-up in progress;
  - nothing is read while this copy writes (no other copy can append then);
  - the fast path is one synchronous `stat`.
- **A plain `get` that misses catches up first** (CTO-accepted as the general fix). A stale hit only makes a later commit conflict, but a stale miss refused: stage 6 refused a plan another copy had just approved. Cost: one synchronous `stat` per miss when nothing is new.
- **The trusted read path** for `readAfter` and evidence `get` (19-09 carry): the batch checksum is checked again, then UTF-8, `JSON.parse` and the envelope check (`v`, `kind`, an evidence record object). The frames are this journal's own, which this process wrote or validated when it read them. Measured on 855-byte evidence frames: **9.19 µs per record with full `decodeRecord`, 1.26 µs trusted (−86%)**.
- **`onCaughtUp`** feeds the analytics view; **`onGap`** counts a gap written by catch-up.
- **`OTHERS_ACTIVE_MS`** (5 s, on the gate clock) is the second fairness signal. A copy that has never caught up on another copy's batch is alone and never yields.
- **A gap record a crash lost** (CTO review 2, item 4). A copy that cut a dead writer's torn tail into quarantine and died before writing the `gap` left the journal ending where the cut was. Under the lock, after catch-up, a copy now `stat`s the quarantine folder (one synchronous `stat` a flush). Only when its modification time changed does it list the folder, through 19-07's `lostGap`. A `torn-<head + 1>-*.bin` with the journal ending at `head` gets its `gap` written first in this copy's batch. A tail this catch-up repaired itself has its own gap and isn't checked again. A listing error costs no write (looked at again next flush). This closes 19-07's residual (19-04's double fault with several copies).
- **`flushStamps`** (internal; `journalIo.flushStamps` in `serve.ts`; the writer observer's `stamped`): each flush's moments (ready to wait, lock taken, lock released), for MC-5's overtakes.
- **The write lock** is made at `open` (I-worker starts its thread then), closed again by a refused open (so a retried open makes its own), and awaited at `close`. `close` waits for a busy lock no longer than `closeTimeoutMs` (default: the durable-wait timeout). This settles the 19-07 carry "drain/close can wait forever".

**`src/journal/writer.ts`**
- The lock goes through `WriteLock`, and the descriptor, offset and chain through the shared cursor. 19-07's form (`fd`, `offset`, `chain`, `locks`) still works and polls in process.
- **The flush order:** `beforeLock`, the fairness yield, acquire, `beforeWrite`, take, seal, append, `fsync`. The lock is then released **before the batch's callers resume**, which is 19-01's order (release, then resolve). Before this, their continuations (dispatching 32 tools) ran ahead of the release and lengthened every hold.
- **Fairness:** a copy that wants the lock again right after releasing it waits one handoff window first, when its last acquisition met a busy try or catch-up applied another copy's batch in the last 5 s. With I-worker, a busy copy's own tries rarely meet a busy lock, so they alone can't tell it that an idle copy waits.
- `crossCopy(stale)`: the stale batches and the **later** queued batches that share a key with a failed one, each `version:<key>` with `crossCopy: true`. Earlier batches are never failed (MC-2 checks it).
- `failFrom(error)`: the failed state from a fresh read. Everything queued fails, and the copy takes the write lock and keeps it.
- An acquisition that throws (the worker failed) is the failed state. `drain({ timeoutMs })` gives up what a busy lock keeps from the disk.
- A writer-side refusal with nothing prepended no longer fails the copy; the first runs found this.

**`src/journal/wait.ts`**: I-worker (below), `inProcessWriteLock` for injected providers, `waitForLock` (the presence lock at startup) and `yieldHandoff`.

**`src/journal/locks.ts`**
- **`handOver('write')`:** the lock module gives the write lock file to the worker once and never opens it again. `tryExclusive`/`tryShared('write')` throw, `held` is null, `release` does nothing. It is refused while the module holds the lock, a second time, and after close. RT-17 rule 1 holds.
- **The Electron self-check fix** (19-03 carry, CTO decision 5): `probeChildEnv` gives the child `ELECTRON_RUN_AS_NODE=1` when `process.versions.electron` is set. Tested with stubbed versions, and the probe still answers.

**`src/serve.ts`**
- **The generation drain** (ADR-001 §4.7 item 10, T-M5):
  - §11.2's line once;
  - new gated calls get the generic refusal with the rule `journal.superseded` (the `journal` verdict hook);
  - the forwarding store refuses ordinary batches, which covers `declare_intent` and an approved run not yet started;
  - `decide`/`act` answer `journal_unavailable`, while dead-letter reads pass through;
  - the copy finishes the tool calls it dispatched (counted through the backend) and every run's outcome (`gate.runsIdle()`), destroys the handle, closes the journal and exits `75`;
  - `journalIo.exit` and `drainPollMs` are internal seams.
- **Presence** through `waitForLock`. **Analytics:** `onCaughtUp` feeds `engine.analyticsView.applyJournal` (19-11 carry). **The gap count:** catch-up's repaired tails count in `metrics().evidence.gapRecords`.

**`src/journal/fsync-probe.ts`** (19-03's file, **outside this plan's files**): the probe ignores `ENOENT` when it removes its scratch file. Two copies starting at once (MC-5's start; Claude Desktop starts two) share `fsync-probe.tmp`; one removed it first, and the other refused to start. A per-copy name would change the signed layout, so it keeps the name. A separate commit, `6ce835a`, **CTO-accepted** in review 2.

**Docs** (19-11 carry): `docs/analytics.md` and the CHANGELOG upgrade note now say calls and denials cover every copy, from the copy's start, as of its last catch-up. They no longer say "per copy, for now".

## The wait strategy: I-worker (D-19-45)

Source: 19-01's harness, `test/harness/lock-handoff/strategies.ts` (`WorkerLock`, `WORKER_SOURCE`), merged at 55e40b8. Board decision Q10 option (1) with I-worker, D-19-45.

**As the harness has it:**
- a worker thread owns the copy's one connection, `busy_timeout = 0`;
- `BEGIN EXCLUSIVE`, and on `SQLITE_BUSY` an `Atomics.wait` sleep of 50–100 µs, uniform;
- the main thread asks through one shared `Int32Array` (request, state, attempts) and waits with `Atomics.waitAsync`, so its event loop never blocks;
- release is a request the worker carries out (`COMMIT`), and an acquisition waits for it, never overwriting it.

**Added for the `WriteLock` interface, and for what real copies showed:**
- **Abandoning** (a signal, a deadline, close): a `CANCEL` request (compare-and-swap from `ACQUIRE`). A lock the worker took meanwhile is given back.
- **The worker clears a request only by compare-and-swap, never a `CLOSE`.** `close()` right after `release()` hung otherwise: the worker's `NONE` overwrote the `CLOSE`. CK-1 found it, and a regression test (20 release-then-close cycles) hangs on the old code.
- **References:** the worker is unreferenced except while an acquisition or a close waits on it. `Atomics.waitAsync` holds no reference, so a copy waiting at startup with nothing else to do exited ("unsettled top-level await"), which six copies starting at once showed. An unreferenced close had hidden the real error.
- **WAL and table** (RT-17 rule 2): checked and made in the worker's first exclusive transaction, where reading the schema can't be busy. At open it failed with `SQLITE_BUSY` while another copy held the lock.
- **Contended** (the fairness signal): the worker's attempt count is over 1.
- **Handoff window:** 0.2 ms (two of the worker's longest sleeps), spun on `setImmediate`.
- **The busy code** is the lock module's (`(errcode & 0xff) === 5`).
- **A worker error** fails every later acquisition, and the writer enters the failed state.

**Injected providers** (in-process tests, D-19-35) can't be handed to a worker: `inProcessWriteLock` polls them every millisecond. 19-07's direct writer form uses it too.

**RT-17 tested:**
- the main thread can't open the handed-over file;
- a second handover, or a handover while held, is refused;
- on Linux, `/proc/self/fd` shows exactly one descriptor of `write.lock` while the worker holds it;
- another process is blocked, and the other lock files are the module's as before;
- after `close` another process takes it.

## Tests

**In process: `test/catch-up.test.ts`** (33 tests). Several copies are file stores on one directory with shared `FileOps` and a lock table.
- **MC-1:** a stale hit passes at queue time, conflicts at the flush (`crossCopy` 1, `version` 0) and lands on retry. Versions agree across copies.
- **MC-2:** a stale batch fails, and so do the later ones that read it or share its keys (through `k1` and then `k2`); an earlier batch sharing a key and an independent one land; they retry.
- **MC-3:** a fresh read sees another copy's write, and a plain hit may be behind. A torn tail is untouched by fresh reads (size the same, nothing quarantined), then repaired by the next writer under the lock, gap first.
- **MC-4:** a replaced file is reloaded before the next write, fresh and under the lock, and a queued batch is checked again against the rebuilt view.
- **A replaced file never trips the failed state** (CTO item 2): three rounds, under the lock with a batch queued against the copy's own write and in a fresh read. No failed state, no log line, no generation report, and no record counted twice in analytics.
- **The failed state:**
  - T-J1 in process: fresh, under the lock, and at recovery;
  - T-J3 in process;
  - a `writer` record claiming the copy's number;
  - a shrunk file, fresh and under the lock;
  - a changed setting;
  - an unreadable journal, fresh and under the lock, with a fresh read waiting on the failing catch-up;
  - a damaged replacement file;
  - failing while the flush waits for the lock;
  - `onQueued` on a failed store;
  - the default log.
- **A lone copy never yields** (CTO review 2, item 3), with a 300 ms window: its back-to-back flushes take the lock again within 100 ms of releasing it; once another copy wrote within `OTHERS_ACTIVE_MS`, each back-to-back flush yields ≥ 250 ms. **A lost gap record** is written by the next copy to write, once, gap first.
- Generations reported once (and never without a generation); the fresh reader's stop conditions; a queued fresh read finding nothing; outbox and deleted keys re-validated; the trusted read's envelope refusals; close bounded; the trusted read equals a full decode; the fairness yield.
- **I-worker:** RT-17; busy, timeout, abort, give-back, contended; close mid-wait; close right after release (×20); WAL refused; a store over real lock files. Also the in-process lock, `waitForLock`, `yieldHandoff`, the Electron environment, and four concurrent startup probes.
- **Two served copies:** analytics across copies, and a gap counted in a served copy. T-M5 in process: refusals and `journal_unavailable`, dead-letter reads passing through, a still higher generation starting no second drain, exit after the run in flight.

**Real processes: `test/support/copy-runner.ts`** (built `dist/`).
- **Copies:** a counting upstream; `pay` under a plan; `tip` under the rolling cap `tip.cap`; `refund` held by a per-call condition (amount over 99) with a dead-letter role; kill, hang and late points; `SIGKILL`/`SIGSTOP`/`SIGCONT`.
- **Lock helpers:** T-L1 trials through the file store with real locks (I-worker), held locks, a torn tail, a forged line, a batch under another writer's number.

| Suite | Tests | Result (local, Node 22.23.3) |
|---|---|---|
| `exclusion` | T-L1 clean start, `SIGKILL`, containers (200 trials each); the RT-17 pitfalls; T-L2; T-L3 | all pass; 1m18s without the container case, the container case 37 s (6 `node:22` containers) |
| `shared-quota` | T-M1 (2 copies, 6 copies); MC-5 (re-specified) | all pass |
| `approvals` | AP-10, RA-1 (cross-copy), RD-7 (two copies), MC-6 | all pass |
| `generations` | T-M5 upgrade drain, rollback, flapping | all pass |
| `faults` | T-M3, T-M7, T-J1 (hold, plan), T-J3 and its residual, T-D2 (the shim) | all pass |
| `npm run test:multi` (all 7 files) | 30 | 29 passed, 1 skipped (19-09's T-D1 full volume: no loop mount here); 2m04s |

Notes:
- **AP-10:** the loser records an `approval` record with outcome `deny`, rule `approval.already_decided`. One record allows.
- **RA-1:** the test holds the write lock in a helper while both copies queue against one plan version, then releases it. Whoever writes second conflicts. Across up to 10 trials it checks that exactly one spends the unit, and at least one trial has B refused `over_limits`.
- **T-J3's residual** is recorded as a test: a forged new `writer` record (generation `null`) is accepted by every copy, as ADR-001 §8 decision 11 says.

## MC-5

**Re-specified by the CTO (review 2, item 1).** As the plan wrote it, MC-5 was WB's v1 bound: the idle copy's p99 lock wait within one fsync_p99. The board has since decided that the two-busy-copies cost is measured and reported, not judged (D-19-45), and that whole-wait measures aren't the test (D-19-43). MC-5 now:
- **asserts no starvation**, by WB's pre-registered rules (19-TM9 §9): p99 overtakes ≤ 1 (the busy copy's acquisitions while an idle flush waited, T-M9 §6, from both copies' flush stamps, floor-index percentiles as §8), and no wait, and no call, over 2,000 ms;
- **asserts progress**: the idle copy's 100 calls, one every 100 ms, all complete;
- **reports, not asserts**, the idle copy's median and p99 wait, the holder's p50 and p99 hold, and fsync_p99 (the idle copy's startup probe), printed in the test output.

**This machine's numbers** (the board machine, WSL2 ext4, 8 CPUs, Node 22.23.3), the baseline for 19-16's reported two-copy cell:

| Run | Idle flushes | Idle wait p50 / p99 / max | Overtakes p99 / max | Longest idle call | Holder's hold p50 / p99 (flushes) | fsync p99 (probe) |
|---|---|---|---|---|---|---|
| final chain, Task 2's suites | 203 | 4.76 / 37.98 / 54.24 ms | 1 / 1 | 163.8 ms | 11.08 / 47.05 ms (699) | 15.19 ms (52 samples) |
| final chain, all of `test:multi` | 202 | 4.42 / 65.23 / 87.23 ms | 1 / 1 | 133.5 ms | 10.31 / 47.99 ms (718) | 16.57 ms (51 samples) |
| a run before the chain | 203 | 4.47 / 41.27 / 743.03 ms | 1 / 1 | 762.4 ms | 10.08 / 48.09 ms (759) | 13.10 ms (56 samples) |

**What the numbers say:**
- **The idle copy is never starved.** It is overtaken at most once, in every run.
- **Its p99 wait is the holder's hold.** A saturated copy runs 32 concurrent calls back to back, so its event loop is CPU-bound, and each await inside a hold (catch-up, the append, `fsync`'s callback) waits behind that JS. Hold p99 is about 3× fsync p99.
- **One run had a single 743 ms wait.** The others' maximum was under 90 ms; I have no cause for that one (a GC pause or a scheduling stall on the busy copy are guesses). It is within WB's 2,000 ms line.
- **Under the plan's original line** (whole wait ≤ fsync_p99) MC-5 failed every run: 34–73 ms against 13–19 ms.
- From one earlier run with flush stamps: the handoff (busy copy's release to the idle copy's acquisition, n = 149) was 0.25 ms at p50, and 27.7 ms at p99, which is the one-overtake case and includes the overtaking hold.
- **History:** before the fairness fixes (`e34916e`), the idle copy's p99 wait was 61 ms. Releasing before the callers resume took the busy copy's hold p99 from 43 to 30 ms in that run.

## The gates (Node 22.23.3, the tree at b476e88, one `&&` chain)

One chain, in this order: Task 1's verify; typecheck, `typecheck:test`, build, `cmp`, `check:invisible`; coverage; oidc; ph2-timing; rc18; the latency quick run; Task 2's verify; `npm run test:multi`. **Exit 0** (21:22–21:29 UTC). The ph2-timing and latency steps passed on their first run; no rerun was needed.

| Gate | Result |
|---|---|
| Task 1 verify (typecheck, `typecheck:test`, build, `vitest run test/catch-up.test.ts`, coverage, oidc, the MC-1 … MC-4 greps) | pass; `catch-up` 33 tests |
| `npm run test:coverage` (run twice, by Task 1's and Task 2's verify) | 89 files, **3,912 tests passed, 99.66% statements** (12,700 / 12,743) |
| oidc `test:coverage` | 416 passed, 100% statements, unchanged |
| `cmp README.md docs/docs.md`; `check:invisible` | pass; 530 files clean |
| `npx tsx test/harness/ph2-timing.ts` | PASS (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (not judged). Gp′ − B1′ HL: N=1 0.53 ms, N=32 22.4 ms. G0′ − B1′: 0.107 ms, −0.221 ms. It runs on the memory store, so it doesn't see the journal |
| Task 2 verify (typecheck, `typecheck:test`, build, `test:multi` on the five suites, coverage, oidc, the `journal-macos`/`fsync-eio` and T-L1 … MC-6, AP-10, RA-1, RD-7 greps) | pass; the five suites 23/23 in 2m05s |
| `npm run test:multi` (all 7 files) | 29 passed, 1 skipped (19-09's T-D1 full volume: no loop mount here), 2m04s |
| Privacy grep (tracked files and every commit message), absolute paths, code points | no hits |

**Coverage of the changed files:** `catch-up.ts` 92.8%, `file-store.ts` 98.9%, `writer.ts` 96.7%, `wait.ts` 98.0%, `locks.ts` 99.1%, `fsync-probe.ts` 100%, `serve.ts` 99.1% statements. The rest are defensive or child-process paths:
- a catch-up error that isn't damage, reached through the locked path now that the catch-up before the lock usually meets it first;
- the I-worker abandon race;
- `process.exit`'s default seam;
- the backend `close` passthrough.

**Not run here:** the CI jobs themselves. Nothing is pushed.

## CI time added

| Job | Change | Time |
|---|---|---|
| `journal-multi` | 5 new suites; the shim build (about 1 s); `docker pull node:22` (about 20–40 s on a runner); timeout 20 → 40 min | `test:multi` took 2m04s here (it was about 14 s plus 19-09's D9 suite before), so the job should typically run **about 3–5 min** on `ubuntu-24.04`: faster disks, 4 vCPUs. The first CI runs will show the real figure |
| `journal-macos` | new, `macos-15` (GitHub refused `macos-14`, as 19-01 found), runs in parallel | about 1.5 min install and build plus `exclusion` and `shared-quota` (T-L1's 400 non-container trials, T-M1, MC-5, about 15 s of load): **about 4–7 min**, estimated |

Both jobs are in the existing workflow's concurrency group, on the existing runner types.

## Deviations from the plan, and why

1. **`version:<key>` instead of `cross_copy`** for cross-copy conflicts (**CTO-accepted**). Every retry path (`reserve.ts`, `queue.ts`, `dead-letter.ts`, `plan-store.ts`, `admit.ts`) retries only on `version:*`. The CTO's conditions hold:
   - the cascade fails only later queued batches touching an overlapping key;
   - nothing outside changes but `conflicts.crossCopy`: the same retries, refusal texts and evidence as same-copy conflicts.
2. **A plain `get` that misses catches up** (**CTO-accepted** as the general fix). A behaviour change: one synchronous `stat` per miss when nothing is new. 19-16 judges its cost.
3. **The catch-up before the lock, and the release before the callers resume** (`e34916e`; **CTO-accepted**). Neither is in the plan's text. Both came from MC-5's measurements, and both keep ADR-001 §4.4: the lock is still held through `fsync`, and catch-up under the lock still covers everything written up to the append.
4. **The fairness yield's second signal** ("another copy active in the last 5 s", on the gate clock; **CTO-accepted on condition that a lone copy never yields**, which a test now shows). The plan names the doorbell or a busy try. I-worker has no doorbell, and a busy copy's tries rarely meet a busy lock, so with a busy try alone the idle copy was overtaken repeatedly (p99 wait 61 ms).
5. **`journal-macos` on `macos-15`**, not `macos-14`, which GitHub refused (19-01, 410f587).
6. **T-L1's containers:** six `node:22` containers, one worker each, instead of two containers. Each worker has its own pid namespace, which is a stricter form of the same test.
7. **`src/journal/fsync-probe.ts` changed** (19-03's file): concurrent startup probes. A separate commit, `6ce835a`, **CTO-accepted**: the filename is unchanged, so the signed layout is untouched, and Desktop's two copies need it.
8. **MC-5 re-specified** (**CTO decision**). The plan's whole-wait line (the idle copy's p99 wait ≤ fsync_p99) is v1's WB bound. The board has since decided that the two-busy-copies cost is reported, not judged (D-19-45), and that whole-wait measures aren't the test (D-19-43). MC-5 now asserts WB's no-starvation rules and progress, and reports the waits (above). Under the old line it failed every run.
9. **A copy that fails in a fresh read takes the write lock and keeps it** (**CTO-accepted**, fail closed). With the catch-up before the lock, damage is usually found there, before the lock; the copy then takes it.

## Carry items, resolved

- **The cheaper read path** (19-09): the trusted decode, −86% per record (9.19 → 1.26 µs). 19-16 measures the drain's p99 effect.
- **The Electron self-check fix** (19-03, 19-07): done and tested (`probeChildEnv`).
- **Analytics catch-up** (19-11): wired (`onCaughtUp` → `applyJournal`), tested with two served copies; the docs are updated.
- **Must writers 1 and up have `writer` records?** No (**CTO-accepted**). A forger can add one anyway (T-J3's residual), and compaction drops older copies' records. **This closes the evidence-shape carry item.**
- **19-07's 19-08 carry:**
  - catch-up before `#write` stamps, through `applyRecorded`, with the queued overlay on top: done;
  - the three plain retries (the writer, `lockForStartup`, `takePresence`) now go through `wait.ts`;
  - `drain`/`close` are bounded;
  - fresh reads are real;
  - T-M10's running form is the drain;
  - **the lost-gap check, with several copies:** closed in `af4c483` (CTO review 2, item 4). The next copy to write finds quarantined bytes with no matching `gap` record and writes it; tested in process.

## CTO decisions recorded

1. **The conflict code:** accepted as deviation 1, with its conditions (held, above).
2. **The failed state from a fresh read:** accepted, fail closed. Added: the replaced-file test, the copy named in the stderr line, and the carry line for 19-15 below.
3. **Exit 75 and `journal.superseded`:** accepted. Only the fixed refusal texts reach the wire. Listed under board-visible additions.
4. **No `writer` record required for writers 1 and up:** accepted. Closes the evidence-shape carry item.
5. **The I-bell doorbell:** not needed; I-worker was chosen.
6. **I-worker keeps RT-17's one-connection rule:** done (`handOver`), and tested.
7. **CI:** `macos-15`, and `journal-multi`'s typical duration (above).
8. **D-19-45:** I-worker as in 19-01's harness. Single-copy limits unchanged; the two-copy cost is measured and reported in 19-16, not judged.
9. **The miss catch-up and the RA-1 test fix** (a per-call hold condition): accepted.

**Review 2:**
1. **MC-5 re-specified** to the board's decisions: it asserts no starvation (WB's pre-registered rules: p99 overtakes ≤ 1, no wait over 2,000 ms) and progress (every idle call completes), and reports the idle copy's p99 and median wait, the holder's p99 hold and fsync_p99 as 19-16's baseline. Recorded as deviation 8.
2. **`6ce835a` accepted**: the filename is unchanged, so the signed layout is untouched; Desktop's two copies need it.
3. **The three measured choices accepted** (release right after `fsync`, the catch-up before the lock, the second fairness signal), on one condition: a lone copy never yields. The test is "a lone copy never yields; once another copy wrote within OTHERS_ACTIVE_MS (gate clock), back-to-back flushes yield one window" in `test/catch-up.test.ts`. The 5 s window is measured on the gate clock.
4. **The lost gap record:** fixed in 19-08's files (`file-store.ts`), not carried. A copy taking the lock finds quarantined bytes with no matching `gap` record and writes it, once; tested.
5. **New carry for 19-16** (Phase 20 if not needed sooner): append, `fsync` and release in the worker (below).

## Board-visible additions (for 19-18)

- **Process exit code 75** (EX_TEMPFAIL) for a copy that drained after a higher generation started, so a supervisor restarts it with the current configuration.
- **A new refusal rule, `journal.superseded`**, in the `denied` records of a draining copy. The agent sees the generic refusal.
- **A new operator line** **[DOCUMENTED]**: `MCPack: this copy (writer N, pid P) stopped writing the journal and refuses gated calls until it restarts: …`. §11.2's drain line is the signed one, `drainingLine`.
- **A worker thread per copy with a journal** (I-worker, D-19-45): the write lock's connection lives there.

## Carry items

- **19-15:**
  - **A legitimate hash-method or key switch must never trip "changed hash setting"** (`SETTING_CHANGED` in catch-up; CTO item 2). Today catch-up refuses any setting change under a running copy, as ADR-001 §4.7 item 10 says for a copy that isn't alone.
  - The snapshot rebuild path exists: a new inode is reopened, the view rebuilt, and queued `expect`s re-validated. Versions a snapshot restates under new seqs will fail queued batches once, by design.
  - The lost-gap check watches `quarantine/`'s modification time; compaction's own files there (if any) only cost one listing.
- **19-16 (Phase 20 for the worker idea if not needed sooner):**
  - **A two-copy cell (WA- and WB-like) with I-worker on linux-ci and the board machine, reported, not judged (D-19-45).** MC-5's numbers above are this machine's baseline.
  - **Append, `fsync` and release in the worker** (CTO review 2, item 5).
    - *The idea:* the holder's p99 hold (47–51 ms beside a 13–17 ms fsync p99 here) comes from its busy event loop: each await in the hold, and the release after `fsync`, waits behind the copy's JS. If the worker that owns the lock's connection also did the positional write and the `fsync` on the journal descriptor, and released right after, a hold would be catch-up + write + `fsync`, independent of the main loop. The main thread would hand it the sealed batch bytes and the offset, and learn the outcome through the shared memory it already uses.
    - *Expected gain:* hold p99 close to fsync p99 plus the write (here about 15–20 ms instead of about 48 ms), and the idle copy's p99 wait with it; nothing for a lone copy.
    - *Risk:* catch-up still runs on the main thread under the lock (validation and the view), so a busy loop still delays the start of the hold. Moving catch-up too means moving the view or its validation off the main thread, which is a larger change. Also: two threads touching the journal descriptor (the main thread reads, the worker writes), the failed state (an `fsync` error in the worker must stop the copy, keeping the lock), and the store's done callbacks ordering.
  - Under saturation, a copy's hold is 3–4× its fsync p99 (MC-5's numbers): the event loop is CPU-bound and every await in the hold waits behind it.
  - Catch-up validation is about 9 µs per record of another copy's writes (full `decodeRecord` inside `acceptBatch`), now mostly before the lock.
  - The miss catch-up's `stat`. The trusted read's effect on the drain.
- **19-12:**
  - duty holders should `catchUp()` at least once per retry interval (ADR-001 §4.7 item 8 "Duty holders poll"), so an idle duty holder notices a higher generation;
  - the drain stops no duties today, since there are none yet.
- **19-18:**
  - `docs/journal.md` needs several copies (the lock, catch-up, the failed state and its line, the drain and exit 75, fairness);
  - D-19-44's one-machine wording;
  - `journal.superseded` and exit 75 in the upgrade notes;
  - the new operator line.
- **Phase 20 (ADR-004 / ADR-001 change log; D-19-37: no ADR edited):** the items below.

## ADR change-log items (D-19-37)

Numbering continues after 19-13's 71 (the phase gate renumbers the known collisions).

- **72. ADR-001 §4.7 item 2, as built:**
  - catch-up under the lock through `recover`'s resume, preceded by a fresh catch-up of the backlog;
  - fresh reads read complete, valid batches only and never repair;
  - **a read that misses catches up too**;
  - fresh reads skip while this copy writes.
- **73. ADR-001 §4.4 write path:** the lock is released right after `fsync`, before the batch's callers resume; ADR-002 §3 step order.
- **74. D-19-09's cross-copy cascade:** reported as `version:<key>`, counted as `conflicts.crossCopy`; only later queued batches sharing a key fail.
- **75. ADR-001 §4.4/§4.8, the failed state from catch-up:** codes `JOURNAL_DAMAGED`, `JOURNAL_SHRANK`, `OWN_WRITER`, `SETTING_CHANGED`, `JOURNAL_UNREADABLE`. A copy that finds it without the lock takes the lock and keeps it. The own-writer check applies only past the head the copy knew.
- **76. ADR-001 §4.3 "No blocking wait" / §4.7 item 11:** I-worker (D-19-45). The write lock's connection lives in a worker thread (`handOver`); a 0.2 ms fairness window when a busy try was met or another copy was active in the last 5 s on the gate clock; a lone copy never yields.
- **77. ADR-001 §4.7 item 10, the drain:** exit 75, rule `journal.superseded`, `journal_unavailable` for decisions, reads pass through.
- **78. ADR-001 §4.5:** concurrent startup probes share `fsync-probe.tmp`; a probe ignores `ENOENT` when it removes the file.
- **79. ADR-001 §4.5 / 19-04's double fault with several copies:** a copy taking the write lock writes the `gap` record of quarantined bytes the journal has none for (the journal ends right before `torn-<head + 1>-*.bin`).
- **80. ADR-001 §7 T-M9 / WB applied to MC-5:** an idle copy beside a saturated one is judged by overtakes (p99 ≤ 1) and a 2,000 ms ceiling, not by its whole wait (D-19-43, D-19-45).

## What the CTO must decide

Nothing open from 19-08's side: review 2 settled MC-5, `6ce835a`, the measured choices and the lost gap. For the phase gate:
- the ADR change-log numbering collisions (19-07, 19-10; 19-08 continues at 72);
- whether 19-16 or Phase 20 takes the worker-side append, `fsync` and release (above).
