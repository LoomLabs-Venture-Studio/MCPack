# Phase 19: T-M9, the lock-handoff decision test (plan 19-01)

**Status:** Pre-registered on 2026-12-09, before any measured run. Results are filled in by 19-01 Task 3.
**Change rule:** nothing under "Pre-registered" changes once the first measured run has started. A changed rule, workload, variant or statistic would be a new test with its own registration, and it would not count for this decision.
**Decides:** ADR-001 §8 decision 5. The choice is between (i), a shared journal with an OS write lock taken per batch, and (ii), thin relays to one gate process.
**Sources:** ADR-001 §4.3, §4.7 items 1 and 11, §7 T-M9, §8 decisions 1 and 5; ADR-002 §3; 16-THRESHOLDS §4; 19-RESEARCH §4; D-19-01, D-19-02, D-19-10, D-19-11, D-19-13, D-19-40.
**Harness:**
- `test/harness/lock-handoff/`: `run.ts` runs the matrix; `copy.ts` is one copy; `relay.ts` is variant II; `writer.ts`, `strategies.ts` and `rule.ts`.
- `test/harness/fsync-reference.ts`: the fsync reference.
- Unit tests TM9-1 to TM9-5: `test/lock-handoff.test.ts`.
- Linux CI and macOS sessions: `.github/workflows/lock-handoff.yml`, manual dispatch only.

## Pre-registered

### 1. The question and the pass line

- ADR-001 T-M9 and §4.7 item 11: a variant passes when the lock wait adds **no more than half of fsync_p99 at p99**. If no variant does, the write lock needs a blocking wait (a native addon, §8 decision 1's alternative), or the board falls back to (ii).
- ADR-002 §3: the durable budget (1 ms + 2 × fsync_p99) applies "with at most one other busy copy". That is WA below; WB is the client pattern seen in the board runs (one chat copy, one mostly idle copy).
- `node:sqlite` has no blocking lock wait, so every variant of (i) waits in JavaScript. Only the wait differs between variants. The writer, the records and the workloads are the same for all of them.

### 2. The writer every variant shares

There is one journal writer (`writer.ts`). It is the seed of 19-07's writer: 19-07 copies it rather than importing it.
- **Queue.** One ordered queue per copy, and at most one flush in flight.
  - A flush starts as soon as a durable entry is queued and no flush is in flight, including the instant the previous flush's `fsync` returns.
  - Deferred entries (`durable: false`) start no flush of their own. They ride the next flush, or a 20 ms idle timer flushes them (D-19-10).
- **Flush steps:**
  1. Flush ready.
  2. Acquire the write lock.
  3. Catch up: `fstat` the journal. If another copy appended, read the new bytes and check every new batch's header checksum, payload checksum and sequence continuity, then take the chain head from the last record.
  4. Assign sequence numbers and chain hashes, using the two-level hash of 19-FORMAT-DRAFT §2.4. The body digest is computed at enqueue, outside the lock.
  5. Write the whole batch at the end offset with one positional write (`fs.writeSync`), retrying a partial write from where it stopped.
  6. `fs.fsync` (asynchronous, on the libuv threadpool, as the gate uses).
  7. Release the lock.
  8. Resolve the batch's durable entries.
- **Under the lock.** While the lock is held, the writer awaits nothing but `fs.fsync` (TM9-4).
- **Format.** Batches use 19-FORMAT-DRAFT §2.1: a 44-byte header with CRC-32 through `zlib.crc32`, and frames with a 4-byte length.
- **W1's records.** These are the Phase 16 W1 call (16-THRESHOLDS §4.2, §4.4). Sizes are body bytes, before the chain fields.

  | Record | Kind | Size | When |
  |---|---|---|---|
  | Reservation | state | ≈ 200 B | Before the tool runs; durable, awaited |
  | Authorized | evidence | ≈ 600 B | Before the tool runs; durable, awaited |
  | Commit | state | ≈ 200 B | When the tool returns; deferred, not awaited |
  | Completed | evidence | ≈ 400 B | When the tool returns; deferred, not awaited |
- **Left out on purpose:**
  - full chain re-verification during catch-up;
  - torn-tail repair;
  - the failed state.

  19-07 builds these. 19-16 confirms T-M9 under the real write path.

### 3. Variants

| ID | Lock and wait |
|---|---|
| **B** | One copy and no lock: no lock database is opened. The baseline for end-to-end latency at the same total concurrency |
| **I-poll** | `BEGIN EXCLUSIVE` with `busy_timeout = 0`. On BUSY, attempt k (k = 1, 2, …) waits `setTimeout(b_k + j)`, where b = 0, 1, 2, 2, 2, … ms and j is 0 or 1 ms, chosen uniformly. Node raises delays below 1 ms to 1 ms and truncates fractions, so finer jitter would have no effect |
| **I-spin** | As I-poll, but each retry runs on `setImmediate` until the wait reaches the session's fsync_p50 (F50, §7). After that it follows I-poll's schedule from its first step |
| **I-bell** | As I-poll, plus a doorbell. After each release, the releasing copy writes one byte at offset 0 of a `doorbell` file in the run directory. The file is outside `locks/` and is never fsynced. Every copy watches the file with `fs.watch`. While a copy waits, a change event makes it try again at once; I-poll's timer schedule keeps running as the fallback, and whichever fires first wins |
| **I-worker** | A worker thread owns the copy's one lock connection. On BUSY it retries after an `Atomics.wait` sleep of 50–100 µs, chosen uniformly. The main thread learns of the acquisition through `Atomics.waitAsync`, so its event loop never blocks. Releasing is a shared-memory request that the worker carries out |
| **II** | A separate gate process holds the write lock for its lifetime (`BEGIN EXCLUSIVE`, never committed) and owns the one writer. The copies are relays: they connect to a Unix socket in a 0700 directory and exchange frames of a 4-byte big-endian length followed by UTF-8 JSON. At L1, a relay's SDK client sends its JSON-RPC messages through the socket to an SDK server in the gate, one server per relay connection. At the commit-loop layer, relays send append requests |

**Rules for every variant of (i):**
- **The lock database.** The lock is `locks/write.lock` (directory mode 0700) in the run directory. The orchestrator creates it before the run, in rollback-journal mode (`journal_mode = DELETE`), with a one-row table (RT-17).
- **One connection.** Each copy opens exactly one connection to the lock database and sets `busy_timeout = 0`. Acquire is `BEGIN EXCLUSIVE`; release is `COMMIT`.
- **Failed attempts.** A failed attempt leaves no lock behind (the self-check confirms this), so the connection stays open between attempts.
- **No busy handler.** SQLite's busy handler is never used.

**Which results count.** Only I-poll, I-spin, I-bell and I-worker, exactly as specified here, count for row 1 of the decision (§9). B is the baseline. II counts only for row 2.

**Simplicity order** (row 1 names the first passing variant in this order): I-poll, I-spin, I-bell, I-worker.

### 4. Layers

- **L1 (judged).** Each copy runs an SDK 2.x client and server in its own process over the SDK's in-memory transport. W1 is a `tools/call` of `bench_noop` with W1's arguments (`test/harness/corpus.ts`). The handler queues the durable pair and awaits it, then queues the deferred pair and returns the no-op text.
- **Commit loop (reported).** Workers queue W1's records straight into the writer, with no SDK. It separates MCP overhead from lock behaviour.

### 5. Workloads

All workloads are closed loop, except copy B in WB.

| ID | Copies × workers | Calls per copy | Baseline (variant B) | Layer | Status |
|---|---|---|---|---|---|
| **WU1** | 1 × 1 | 2,000 warm-up, 5,000 measured | 1 copy × 1, no lock | L1 | Reported |
| **WU2** | 2 × 1 | 2,000 warm-up, 5,000 measured | 1 copy × 2 | L1 | Reported |
| **WA** | 2 × 16 (32 in total) | 2,000 warm-up, 5,000 measured | 1 copy × 32 | L1 judged; commit loop reported | **Judged** |
| **WB** | Copy A: 32 workers. Copy B: one call every 100 ms, open loop | A: 2,000 warm-up. B: 20 warm-up and then 300 measured, which is a 30 s window | 1 copy running both the 32 workers and the 100 ms caller | L1 judged; commit loop reported | **Judged** |
| **WC** | 4 × 8 | 2,000 warm-up, 5,000 measured | 1 copy × 32 | L1 | Reported |
| **WD** | 2 × 16, one person and one plan | 2,000 warm-up, 5,000 measured | 1 copy × 32, one person | L1 | Reported |
| **WD-d** | Baseline only: 1 × 32, one person, turn held until durable (D-18-46) | 2,000 warm-up, 5,000 measured | — | L1 | Reported |

**How a run proceeds:**
1. Every copy warms up.
2. Once every copy has finished its warm-up, all copies start measuring.
3. A copy that finishes its measured calls keeps calling, unmeasured, until every copy has finished. So the load holds for every measured call.
4. In multi-copy runs, a variant's per-run latency pools every copy's measured calls.

**WB in detail:**
- In variant II, copies A and B are two relays.
- **Departure from the plan's measurement rule.** WB's copy B makes 300 measured calls per run, not 5,000. At one call per 100 ms, 5,000 calls would take 500 s per run, about 12 hours per session. Copy A runs throughout the window and typically completes far more than 5,000 calls.

**WD in detail:**
- **The turn.** Each call takes its copy's per-person turn (D-18-46) and reads the plan counter `plan/P` from the copy's view, which includes the copy's own queued entries.
- **The entry.** It queues its records with a compare-and-set on `plan/P`: it expects the value it read and writes that value plus 1.
- **Releasing the turn.** It releases the turn at enqueue (D-19-09) and waits for durability outside the turn.
- **At flush time.** Catch-up applies other copies' writes to `plan/P`. An entry whose expectation fails is refused, along with every later queued entry of that copy, and each refused call reruns from the turn.
- **In variant II,** the turn and the plan live in the gate.
- **WD-d** shows the cost of holding the turn until the entry is durable (D-18-46 as built in Phase 18).

**Run deadline.** A run deadline is 300 s from the start of measuring.
- A run that hasn't finished by then is stopped and recorded as **incomplete**. That is a result, not an error.
- A copy that doesn't report within 60 s after the stop is killed, and the session aborts (§10).

### 6. Quantities

Every time is `process.hrtime.bigint()`. On Linux and macOS this is one system-wide monotonic clock, so times from different copies on one machine compare.

| Quantity | Definition |
|---|---|
| **Lock wait** (primary) | Per flush: from the moment the copy's flush is ready (§2, step 1) to the moment the copy's writer resumes holding the lock. Never measured from a call's start. For I-worker this includes telling the main thread |
| **Hold time** | From the lock being acquired to the copy releasing it (catch-up, append and `fsync`) |
| **Handoff** | For a flush that waited: from the latest release by another copy before this acquisition, to this acquisition |
| **Overtakes** | For a flush of copy X: how many times other copies acquired the lock after X's flush was ready and before X acquired it |
| **Starvation** | Overtakes of the lightly loaded copy (WB's copy B), together with its longest call, while the other copy is saturated |
| **End-to-end added p99** | Per call, from the client's call to its result. The run's p99 minus the paired baseline run's p99, at the same total concurrency |
| **fsync_p99 reference (F)** | §7 |

**Measured flushes:**
- A copy counts every flush that becomes ready between its measurement start and the stop, including flushes triggered by the idle timer.
- Per run, flush quantities pool the counted flushes of all copies, except where a copy is named.

### 7. The fsync reference

`fsync-reference.ts` runs on its own, outside any copy:
- one writer;
- a scratch file in the session directory;
- per sample, an 800-byte positional append, then `fs.fsync` (asynchronous), timed around `fs.fsync` alone;
- 50 warm-up samples, then **1,000 measured samples**.

It runs before the session's first run and again after each repetition: 16 references in a full session, so the first is before the session and the last is after it.
- **F**, the session's fsync_p99, is the median of the 16 reference p99s.
- **F50**, which I-spin uses, is the p50 of the reference taken before the session.

### 8. Statistics: the board's method (17-LT, D-18-10)

- **Runs.** Every run is its own processes, started fresh: its copies, and the gate for II.
- **Repetitions.** Judged cells (WA and WB at L1) get 15 repetitions. Reported cells get 5: the repetitions numbered 0, 3, 6, 9 and 12.
- **Order.** Within each repetition and cell, variants run B, I-poll, I-spin, I-bell, I-worker, II on even repetitions and in reverse on odd ones. Judged cells run WA then WB on even repetitions and WB then WA on odd ones. Reported cells follow the judged cells in their repetitions, with the same alternation.
- **Percentiles.** A run's p50, p99, p99.9 and max are floor-index percentiles: `sorted[min(n − 1, floor(q × n))]`, as in `latency-variants.ts`.
- **The estimate and interval.** The estimate is Hodges–Lehmann: the median of the Walsh averages. The interval is the distribution-free 95% interval with the exact Wilcoxon signed-rank critical value. At n = 15, T = 25, so the interval is [W(26), W(95)] of the 120 sorted Walsh averages (`test/harness/stats.ts`).
- **PASS** only if the interval's upper bound is within the line.
- **One-sample quantities.** Lock wait and overtakes use the same machinery against zero, as `pairedSummary(zeros, x, line)`.

### 9. Verdicts and the decision table

All lines are in milliseconds. F is the session's fsync_p99 on that platform (§7).

**WA, per variant of (i) and platform (L1).** x_i is run i's p99 lock wait, pooling both copies' counted flushes. **PASS** if all 15 runs are complete and the Hodges–Lehmann interval's upper bound of x is at most **F / 2** (half of fsync_p99).

**WB, per variant of (i) and platform (L1).** **PASS** if all 15 runs are complete and both of these hold:
- (a) **Added latency.** d_i = p99 of copy B's 300 measured calls in run i, minus the p99 of the 100 ms caller's 300 measured calls in the paired baseline run, by repetition. The interval's upper bound of d must be at most **1 × F**.
- (b) **No starvation.** y_i is run i's p99 overtake count over copy B's counted flushes. The interval's upper bound of y must be at most **1**. And in every run, copy B's longest measured call must be at most **2,000 ms**, the default durable-wait timeout (D-19-11).

  Overtakes measure starvation directly, and disk tails don't move them. A copy that gets the lock at the first release after it starts waiting is overtaken at most once, because the holder may already be taking the lock again as the waiter arrives.

**A variant passes a platform** when it passes both WA and WB there.

**(ii) against the durable budget (L1, WA, each platform).** d_i = run i's end-to-end p99 for II minus that of B at 1 × 32. II **MEETS** the budget if all 15 runs are complete and the interval's upper bound of d is at most **1 ms + 2 × F**. Otherwise it **MISSES**.

**The decision** (19-RESEARCH §4.6). The required platforms are linux-ci and board-machine.

| Result | Decision |
|---|---|
| Some variant of (i) passes on every required platform | **(i)** with the first such variant in the simplicity order (§3). The CTO records it; the board is informed |
| No variant of (i) passes on every required platform, and II meets the budget on every required platform | **Board decides Q10** (D-19-40): (ii), or (i) with a native blocking-lock addon (a new optional dependency, ADR-001 §8 decision 1). The board's order to consider is (1) accept a measured absolute line, then (2) an optional native addon |
| Neither | **Board decides Q10** per ADR-002 §3: a looser measured budget, which no ADR assumes |

- **Reported only.** WU1, WU2, WC, WD, WD-d, the commit-loop cells, handoff, hold time, the end-to-end added p99 of the variants of (i), and macOS are reported, not judged. WD's result feeds D-19-09.
- **The Decision line.** Results ends with one line that begins `Decision:`.
  - It reads `(i) with <variant>` when row 1 holds.
  - It reads `board (Q10)` otherwise.
  - It is written only once both required platforms have a complete session. The one exception: if one required platform already rules out every variant of (i), row 1 can no longer hold, and the line `board (Q10)` may be written before the other platform's session, with the missing session named.

### 10. Platforms and sessions

| Platform label | Required | Where | Journal directory |
|---|---|---|---|
| `linux-ci` | Yes, judged | GitHub `ubuntu-24.04` runner, Node 22.23.3, through `lock-handoff.yml` | Under `$RUNNER_TEMP` on the runner's root disk; never `/dev/shm` |
| `board-machine` | Yes, judged | The board's WSL2 machine, Node 22.23.3, idle: no vitest or tsx processes, and a 1-minute load average under 1.5 at the start | Under `os.tmpdir()` on the WSL2 ext4 disk; never a Windows drive (`/mnt/…`, 9p) |
| `macos` | Once, reported | GitHub `macos-14` runner, Node 22.23.3, through the same workflow (a physical Mac if one becomes available) | Under `$RUNNER_TEMP` (APFS) |

- **A session** is one full run of the matrix on one platform.
- **Which session counts.** The first complete session on each platform is the one judged. A session doesn't count, and is run again, if it aborts (a harness error, a refused directory, a child crash or a kill) or misses its platform's conditions (Node version, or the board machine's idle check). Every session started is listed in Results, with its cause if it didn't count. Incomplete runs (§5) are results, not aborts.
- **Commits.** Judged sessions run a committed revision with a clean tree, and the report names the commit.
- **Harness fixes.** After this registration, the harness may get fixes that don't change a variant's waiting behaviour, a workload, a quantity, a statistic or a line. Any other change needs a new registration.
- **Quick runs** (`--quick`) never count.

### 11. Refused locations

The harness refuses a session directory whose `fs.statfs` type, on Linux, is one of these:

| Group | Filesystems |
|---|---|
| Memory | tmpfs `0x01021994`, ramfs `0x858458F6` (`fsync` is a no-op there) |
| Virtual | 9p `0x01021997` (WSL2's Windows drives) |
| Container | overlayfs `0x794C7630` (a container's throwaway layer) |
| Network | NFS `0x6969`, SMB `0x517B`, CIFS `0xFF534D42`, SMB2 `0xFE534D42`, FUSE `0x65735546`, Ceph `0x00C36400`, AFS `0x5346414F` |

On macOS, Node's `statfs` gives no Linux magic number. The type number is recorded, nothing is refused by type, and network filesystems stay documented as unsupported (ADR-001 §4.3). The runner's disk is local APFS.

### 12. What every session records

No absolute local path and no host name is written.

**Per session:**
- the date and the platform label;
- `node --version`;
- the OS type and kernel release, and whether it is WSL;
- the CPU model and count, and total memory;
- the git commit and whether the tree is clean;
- the session directory's `statfs` type, as a hex number and a name;
- the load average at the start and end;
- SQLite's version in `node:sqlite`, and whether it was built with `ENABLE_SETLK_TIMEOUT`;
- every fsync reference (n, p50, p99, p99.9, max), F and F50.

**Per run:**
- the workload, layer, variant, repetition and order;
- each copy's call and flush counts;
- latency percentiles;
- the lock-wait, hold, handoff and overtake summaries;
- each copy's CPU use;
- the load average before the run;
- the drift between wall clock and monotonic clock;
- whether the run completed;
- the journal check. After every run, the orchestrator reads the journal: every header and payload checksum, and sequence continuity across copies. It also checks that no two copies' lock holds overlap in time. Any failure aborts the session, because it would mean exclusion broke.

### 13. Result rows

Results gets one row per workload, platform and variant of (i). For WA:

`| WA | <platform> | <variant> | <upper bound of p99 lock wait, ms> | <F / 2, ms> | PASS or FAIL |`

For WB:

`| WB | <platform> | <variant> | <upper bound of B's added p99, ms> | <1 × F, ms> | <upper bound of B's p99 overtakes> | <B's longest call, ms> | PASS or FAIL |`

For (ii):

`| (ii) | <platform> | II | <upper bound of p99(II) − p99(B), ms> | <1 ms + 2 × F> | MEETS or MISSES |`

The pre-registration commit is named at the top of Results.

## Amendment 1: v2 decision rule (board option A, 2026-12-09)

**Registered:** 2026-12-09, after the v1 registration (commit c233345) and before any judged run.
**Board decision:** the board chose option A on 2026-12-09. v1 stays exactly as written above, and its result is reported for every judged run; the decision is made with this v2 rule.
**Change rule:** under v1's change rule, v2 is a new registration. It changes no word of v1.

### A1.1 Why v1 can't decide

- **What v1 measures.** v1's WA quantity is the whole lock wait, from flush-ready to acquisition (§6), against half of fsync_p99.
- **Why that fails every strategy.** With two saturated copies, a copy's next batch is ready microseconds after its own release, just as the other copy begins its hold (catch-up, write, `fsync`). So every flush waits about one whole hold, whatever the wait strategy. Even a perfect blocking lock fails v1's WA, so v1 always ends in "board (Q10)".
- **That wait is already budgeted.** ADR-002 §3: "The budget's 2 × fsync_p99 already allows one such wait".
- **The ADR's line is about what the wait adds.** ADR-001 §4.7 item 11 puts the half-fsync line on what the wait adds on top of that hold: "the sleep can add most of an fsync on top … If the wait adds more than half of fsync_p99 at p99". 19-RESEARCH §4.2 and §4.5, and v1, measured the whole wait instead.

### A1.2 Disclosure: v2 was written after two quick runs

v2 was written after two unofficial quick runs, on the board machine on 2026-12-09, while other worktrees were active. They used `--quick`: one repetition, short runs, never judged.

Here is what they showed for WA (two copies × 16, L1). Each cell gives run 1 and run 2, in ms. "Handoff" there followed v1 §6: from the latest release by another copy.

| Variant | Lock wait p99 | Hold p99 | Handoff p99 | v1 line (F / 2) |
|---|---|---|---|---|
| I-bell | 7.24 and 6.24 | 7.77 and 6.76 | 0.21 and 0.48 | 3.85 and 4.22 |
| I-worker | 7.50 and 7.32 | 7.88 and 7.87 | 0.40 and 0.38 | 3.85 and 4.22 |
| I-poll | 94 and 55 | 7.14 and 7.29 | 0.94 and 0.78, with p99 overtakes of 15 and 12 | 3.85 and 4.22 |
| I-spin | 73 and 51 | 7.98 and 8.48 | 6.42 and 1.30, with p99 overtakes of 12 and 9 | 3.85 and 4.22 |

In short: a handoff of 0.2–0.5 ms for I-bell and I-worker, a v1 line of about 4 ms, and a total wait of about 7 ms. The same quick runs also covered WB and the reported cells.

### A1.3 The v2 measure: handoff delay

- **Which flushes count.** A flush of copy X qualifies when X was waiting while another copy released the lock: at least one release by another copy falls after X's flush became ready and before X acquired.
- **The delay.** X's acquisition, stamped as in §6 (when X's writer resumes holding the lock), minus the first such release. The release is the holder's `releasing` stamp, taken just before it unlocks. Both stamps come from the machine's one monotonic clock (§6).
- **What it excludes.** The hold X found in progress (the holder's flush and `fsync`), which ADR-002's budget covers.
- **What it includes.** Everything after the holder's release: the strategy's reaction time and, when another copy overtakes X, that copy's whole hold. So starvation lengthens the delay.
- **Flushes that don't qualify.** A flush that found the lock free, or saw no other copy release while it waited, has no handoff delay.
- **Per run:** the p99 (floor-index, §8) of the handoff delays.
  - WA pools both copies' counted flushes, as v1's WA does.
  - WB uses copy B's counted flushes (the lightly loaded copy), as v1's WB does.
  - A run in which no counted flush qualifies scores 0, because nothing was added. The count is reported.

### A1.4 Pass line and statistics

- **Same as v1.** The sessions, runs, workloads (WA and WB at L1), 15 repetitions, F (§7) and statistics (§8) are all v1's.
- **WA-v2 and WB-v2,** for each variant of (i) and each platform: PASS if all 15 runs are complete and the Hodges–Lehmann 95% interval's upper bound of the per-run p99 handoff delay is at most **F / 2**, half of fsync_p99.
- **Passing a platform.** A variant passes v2 on a platform when it passes both WA-v2 and WB-v2 there.
- **v1's other WB conditions** (added p99, overtakes, longest call) are reported with v1's result. They are not part of v2.

### A1.5 The decision under v2

- **Row 1.** Selection and tie-break are v1's (§9): (i) with the first variant in the simplicity order (I-poll, I-spin, I-bell, I-worker) that passes v2 on both required platforms (linux-ci, board-machine). The Decision line reads `(i) with <variant>`.
- **If no variant passes:** D-19-40 / Q10 applies as written.
  - **Option 1, pre-authorized.** The board pre-authorized option 1 (accept a measured absolute line) when the handoff p99 is under 1 ms. It applies if a variant's upper bound of the per-run p99 handoff delay is under 1 ms on WA and on WB, on both required platforms, with all runs complete. Then the first such variant in the simplicity order is taken under option 1. The Decision line reads `board (Q10)`, with the pre-authorized decision recorded under it.
  - **Otherwise:** the line reads `board (Q10)`, and the decision stops for the board.
- **macOS** is run once and reported, as in v1.

### A1.6 Reporting

- **Both rules, every session.** Every judged session reports v1's rows (§13) and v2's rows, and v1's decision next to v2's.
- **v2 row format:** `| WA-v2 | <platform> | <variant> | <upper bound of p99 handoff delay, ms> | <F / 2, ms> | PASS or FAIL |`, and the same with `WB-v2`.
- **The harness change.** The change that computes v2 (`rule.ts`, `run.ts`) lands after this amendment and before any judged run. It changes no waiting behaviour, workload or v1 statistic.

### A1.7 The CI sessions

- **A temporary push trigger.** The CI sessions run on a temporary push trigger, scoped to this plan's branch (CTO, 2026-12-09). The reason: GitHub offers `workflow_dispatch` only for a workflow that is on the default branch.
- **Removed before the plan closes.** The trigger is removed in a commit before the plan closes, so the workflow is again manual-dispatch only.

## Results

**Registrations:**
- v1: commit c233345 (2026-12-09).
- Amendment 1 (v2, board option A): commit 8f70501, before any judged run.

**Harness:**
- linux-ci and board-machine ran at commit d100f21, which adds the v2 computation (2577aaf) and the temporary CI trigger.
- macOS ran at 410f587, which differs from d100f21 only in the workflow file (`macos-15`).

**Which rule decides:** v2. v1 is reported alongside it (A1.6).

### Sessions

Every judged session was complete: no run was incomplete or aborted. The board-machine session ran under the CTO's judged-run marker (`~/wt/.mcpack-judged-run`, removed at 19:37:21 UTC).

| Platform | Time (UTC, 2026-12-09) | Node | Commit | Machine | Session directory | Conditions and load | F = fsync_p99, ms (range of the 16 references) | F50 (ms) |
|---|---|---|---|---|---|---|---|---|
| board-machine | 17:10:16–19:37:21 | v22.23.3 | d100f21, clean tree | WSL2 (kernel 6.6.87.2), Intel i7-14700KF, 24 threads | ext4 `0xef53`, the WSL2 virtual disk, under `os.tmpdir()` | Idle check passed: load 0.30 and no other vitest or tsx process. Run under the marker. Load at the end 2.23, the harness's own | 7.793 (6.743–13.322) | 4.468 |
| linux-ci | 17:09:58–18:26 (run 48358130374) | v22.23.3 | d100f21, clean tree | GitHub `ubuntu-24.04`, 4 vCPU Xeon 6975P-C | ext4 `0xef53` under `$RUNNER_TEMP` | Load 1.14 at the start, 1.56 at the end | 0.188 (0.160–0.332) | 0.130 |
| macos | 17:12:11–18:41 (run 48358582847) | v22.23.3 | 410f587, clean tree | GitHub `macos-15`, Apple M1 VM, 3 cores (`macos-14` is no longer offered) | APFS `0x1a`, not checked by type | Load 68.5 at the start (the runner booting), 2.5 at the end | 1.245 (0.815–3.844) | 0.868 |

On the board machine, the monotonic clock ran 10.8% fast against the wall clock (median drift 107,533 ppm per run; D-18-51). Lock wait, handoff and F are all measured on that one clock, so the ratios the rules judge are unaffected (19-RESEARCH §4.8).

### v2 rows (Amendment 1): these decide

| Workload | Platform | Variant | Upper bound, p99 handoff delay (ms) | F / 2 (ms) | Verdict |
|---|---|---|---|---|---|
| WA-v2 | board-machine | I-poll | 256.937 | 3.896 | FAIL |
| WA-v2 | board-machine | I-spin | 203.781 | 3.896 | FAIL |
| WA-v2 | board-machine | I-bell | 3.435 | 3.896 | PASS |
| WA-v2 | board-machine | I-worker | 0.733 | 3.896 | PASS |
| WA-v2 | linux-ci | I-poll | 29.931 | 0.094 | FAIL |
| WA-v2 | linux-ci | I-spin | 26.239 | 0.094 | FAIL |
| WA-v2 | linux-ci | I-bell | 3.753 | 0.094 | FAIL |
| WA-v2 | linux-ci | I-worker | 2.968 | 0.094 | FAIL |
| WA-v2 | macos | I-poll | 77.213 | 0.622 | FAIL |
| WA-v2 | macos | I-spin | 62.647 | 0.622 | FAIL |
| WA-v2 | macos | I-bell | 7.467 | 0.622 | FAIL |
| WA-v2 | macos | I-worker | 9.047 | 0.622 | FAIL |
| WB-v2 | board-machine | I-poll | 148.698 | 3.896 | FAIL |
| WB-v2 | board-machine | I-spin | 112.451 | 3.896 | FAIL |
| WB-v2 | board-machine | I-bell | 8.031 | 3.896 | FAIL |
| WB-v2 | board-machine | I-worker | 3.784 | 3.896 | PASS |
| WB-v2 | linux-ci | I-poll | 21.993 | 0.094 | FAIL |
| WB-v2 | linux-ci | I-spin | 22.153 | 0.094 | FAIL |
| WB-v2 | linux-ci | I-bell | 1.263 | 0.094 | FAIL |
| WB-v2 | linux-ci | I-worker | 1.460 | 0.094 | FAIL |
| WB-v2 | macos | I-poll | 75.460 | 0.622 | FAIL |
| WB-v2 | macos | I-spin | 59.154 | 0.622 | FAIL |
| WB-v2 | macos | I-bell | 4.957 | 0.622 | FAIL |
| WB-v2 | macos | I-worker | 7.391 | 0.622 | FAIL |

### v1 rows (registration §13): reported

| Workload | Platform | Variant | Upper bound, p99 lock wait (ms) | F / 2 (ms) | Verdict |
|---|---|---|---|---|---|
| WA | board-machine | I-poll | 110.743 | 3.896 | FAIL |
| WA | board-machine | I-spin | 115.268 | 3.896 | FAIL |
| WA | board-machine | I-bell | 11.771 | 3.896 | FAIL |
| WA | board-machine | I-worker | 10.226 | 3.896 | FAIL |
| WA | linux-ci | I-poll | 18.619 | 0.094 | FAIL |
| WA | linux-ci | I-spin | 17.289 | 0.094 | FAIL |
| WA | linux-ci | I-bell | 5.129 | 0.094 | FAIL |
| WA | linux-ci | I-worker | 5.310 | 0.094 | FAIL |
| WA | macos | I-poll | 38.747 | 0.622 | FAIL |
| WA | macos | I-spin | 37.222 | 0.622 | FAIL |
| WA | macos | I-bell | 11.041 | 0.622 | FAIL |
| WA | macos | I-worker | 11.110 | 0.622 | FAIL |

| Workload | Platform | Variant | Upper bound, B's added p99 (ms) | 1 × F (ms) | Upper bound, B's p99 overtakes | B's longest call (ms) | Verdict |
|---|---|---|---|---|---|---|---|
| WB | board-machine | I-poll | 402.132 | 7.793 | 22.000 | 1044.289 | FAIL |
| WB | board-machine | I-spin | 266.090 | 7.793 | 16.000 | 1183.433 | FAIL |
| WB | board-machine | I-bell | 497.783 | 7.793 | 1.000 | 1524.354 | FAIL |
| WB | board-machine | I-worker | 200.873 | 7.793 | 1.000 | 919.998 | FAIL |
| WB | linux-ci | I-poll | 22.713 | 0.188 | 12.500 | 50.767 | FAIL |
| WB | linux-ci | I-spin | 22.543 | 0.188 | 12.500 | 39.773 | FAIL |
| WB | linux-ci | I-bell | 5.014 | 0.188 | 0.000 | 14.961 | FAIL |
| WB | linux-ci | I-worker | 4.919 | 0.188 | 1.000 | 12.764 | FAIL |
| WB | macos | I-poll | 76.924 | 1.245 | 35.000 | 260.026 | FAIL |
| WB | macos | I-spin | 299.683 | 1.245 | 24.000 | 1788.752 | FAIL |
| WB | macos | I-bell | 5.306 | 1.245 | 1.000 | 130.028 | FAIL |
| WB | macos | I-worker | 3.334 | 1.245 | 3.000 | 37.466 | FAIL |

| Rule | Platform | Variant | Upper bound, p99(II) − p99(B) at WA (ms) | 1 ms + 2 × F (ms) | Verdict |
|---|---|---|---|---|---|
| (ii) | board-machine | II | 11.489 | 16.585 | MEETS |
| (ii) | linux-ci | II | 1.817 | 1.375 | MISSES |
| (ii) | macos | II | 7.945 | 3.489 | MISSES |

### Estimates (Hodges–Lehmann, with the 95% interval, in ms)

The first two columns are v2's measure, the p99 handoff delay. The last two are the end-to-end added p99 against B, paired by repetition (reported).

| Platform | Variant | WA handoff p99 | WB handoff p99 (copy B) | WA end-to-end added p99 | WB end-to-end added p99 |
|---|---|---|---|---|---|
| board-machine | I-poll | 198.26 [156.33, 256.94] | 138.63 [127.39, 148.70] | 99.93 [91.44, 112.02] | 177.84 [−199.13, 402.13] |
| board-machine | I-spin | 173.66 [154.28, 203.78] | 97.96 [85.81, 112.45] | 100.58 [93.45, 108.25] | 62.22 [−231.42, 266.09] |
| board-machine | I-bell | 2.88 [0.25, 3.44] | 4.89 [3.06, 8.03] | 5.49 [3.94, 7.26] | 54.64 [−317.36, 497.78] |
| board-machine | I-worker | 0.60 [0.50, 0.73] | 1.11 [0.94, 3.78] | 5.04 [3.38, 6.63] | −86.16 [−397.27, 200.87] |
| board-machine | II | — | — | 5.07 [3.35, 11.49] | −90.65 [−393.08, 161.67] |
| linux-ci | I-poll | 25.30 [23.68, 29.93] | 20.38 [19.38, 21.99] | 13.25 [11.80, 14.64] | 21.22 [19.53, 22.71] |
| linux-ci | I-spin | 23.48 [21.55, 26.24] | 20.90 [19.63, 22.15] | 11.91 [11.10, 13.61] | 21.04 [19.36, 22.54] |
| linux-ci | I-bell | 3.44 [3.00, 3.75] | 0.89 [0.32, 1.26] | 1.93 [1.52, 2.55] | 4.43 [3.60, 5.01] |
| linux-ci | I-worker | 2.73 [2.48, 2.97] | 1.08 [0.74, 1.46] | 1.73 [1.06, 2.38] | 4.09 [2.68, 4.92] |
| linux-ci | II | — | — | 1.41 [1.06, 1.82] | 1.24 [−0.19, 1.94] |
| macos | I-poll | 65.13 [56.31, 77.21] | 70.41 [65.93, 75.46] | 31.25 [28.62, 34.05] | 64.99 [56.59, 76.92] |
| macos | I-spin | 56.47 [49.28, 62.65] | 55.71 [51.99, 59.15] | 30.60 [27.77, 32.95] | 60.18 [48.26, 299.68] |
| macos | I-bell | 5.33 [4.14, 7.47] | 3.80 [2.97, 4.96] | 3.88 [1.44, 8.61] | 2.62 [−0.74, 5.31] |
| macos | I-worker | 8.21 [7.30, 9.05] | 6.57 [5.78, 7.39] | 5.37 [4.35, 6.19] | 1.57 [0.06, 3.33] |
| macos | II | — | — | 5.27 [2.26, 7.94] | −0.66 [−3.02, 2.28] |

The board machine's WB intervals are wide because its 30 s windows contain `fsync` stalls of up to about 1.5 s on the WSL2 virtual disk, under the busy copy's write volume. Its v1 WB "longest call" column shows them.

### Sensitivity check: the board machine without repetition 0

**The CTO's decision.** It was made while the board-machine session was running, during repetitions 1–2 (about 17:36–17:40 UTC), before any result was known. The first verdicts were computed at 19:37:21 UTC.

**Why.** My tool activity overlapped repetition 0. Details are in 19-01-SUMMARY.md.

**The rule it set:**
1. Compute the verdict as registered, on all 15 repetitions.
2. Compute it again without the board machine's repetition 0. CI sessions are unaffected and stay as they are.
3. If the verdicts and the chosen variant agree, the registered result stands.
4. If they differ, the whole local session is rerun on a quiet machine, and the rerun decides.

**Result: they agree.**
- Without repetition 0 (14 repetitions, F unchanged; `run.ts --combine … --drop-reps board-machine=0`), every board-machine verdict is the same, under both v1 and v2.
- The v2 bounds that move most: I-worker WB 3.784 → 1.493 ms and WA 0.733 → 0.672 ms; I-bell WA 3.435 → 3.084 ms and WB 8.031 → 8.107 ms.
- Both decisions are unchanged, with no variant chosen. The registered result stands.

### Decision

- **v1 (reported):** board (Q10), row 3. No variant passes WA, which no variant can (A1.1), and (ii) misses its budget on linux-ci (1.817 against 1.375 ms).
- **v2 (deciding):** no variant of (i) passes on both required platforms. I-worker passes on the board machine (WA 0.733, WB 3.784 against 3.896 ms); on linux-ci every variant fails (line 0.094 ms).
- **Q10 option 1 does not apply.** It was pre-authorized only below a 1 ms handoff p99. On linux-ci the best upper bounds are 2.968 ms (I-worker, WA) and 1.263 ms (I-bell, WB).
- **So it stops for the board** (Amendment 1 §A1.5; D-19-40). The board's decision on Q10 is recorded below this line before 19-08 starts.

Decision: board (Q10)
