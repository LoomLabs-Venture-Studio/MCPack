# Phase 19: durable latency in CI, with a two-copy cell (LD, plan 19-16)

The durable path's latency, measured by the board's method, in CI on every pull request and push to `main`, and on the board's machine. This file records the method and the runs.

**Result (2026-12-10):** the board's judged durable run on its machine **passes** all four blocking cells, on 66638ac (the benchmark's no-signal client and the 100 MiB compaction trigger merged), with no invalid cell and no refused call ("The board's judged run", below; its report is kept in `19-16-reports/board-machine.json`). CI run 48572487318 on the same commit passes them against the CI limits. The run of the night before, on c69053a, failed both N=32 cells and starved the idle copy; the benchmark's own client caused it, and that run is superseded.

**Decisions this follows:**
- **Q4 (a), D-19-08 (board, 2026-12-09).** Each Phase 18 limit plus 2 × fsync_p99. No plan: 1 ms + 2F at N=1, 2 ms + 2F at N=32. With a plan: 1.5 ms + 2F and 20 ms + 2F. Judged on the board's machine (Node 22.23.3, idle), F measured there. CI: the runners' ceilings (50 ms without a plan, 150 ms with one) + 2F of the runner. macOS reported.
- **D-19-45 (board, 2026-12-09).** Copies share the journal with I-worker's wait. Single-copy limits are unchanged. The cost with two busy copies is measured here as a reported cell, **not judged**, and documented.
- **ADR-002 §3** steps 1–3 (at least 1,000 fsync samples, full-length cells), "Several copies", decisions 4 and 6; D-18-47 and D-18-48 (the Phase 18 limits and ceilings, unchanged).

## Method

**Harness:** `npx tsx test/harness/latency-v2.ts --durable [--quick] [--reps N] [--limits board|ci] [--dir D] [--no-copies] [--stub-beyond-limit-ms N]`. Files: `latency-v2.ts` (the orchestrator), `latency-v2-run.ts` (one run per process), `latency-variants.ts` (G0′d), `latency-gated.ts` (Gp′d; the durable limits and verdicts), `latency-copies.ts` (the run order, the copies cells), `fsync-reference.ts`. Tests: `test/latency-durable.test.ts` (LD-1 to LD-4, T-M9).

**Variants**, at L1 (in process), on protocol 2026-07-28, every run its own process. The benchmark's client is the SDK's own `Client` and transport through two public seams that compose no abort signal per request (`client-transport.ts`; board decision 2026-12-10, after an independent review; `HARNESS-CLIENT-NOSIGNAL.md`). Only the client transport changed; the requests are the SDK's. Runs before 66638ac used the SDK's transport as it is.
- **B1′:** bare SDK 2.x, as in Phase 18.
- **G0′d:** G0′ with a journal (`config.journal`), a manifest and deployment keys. A role-only deployment with a journal keeps evidence (D-19-04), so each W1 call's `authorized` record is durable before dispatch and its `completed` record rides a later flush.
- **Gp′d:** Gp′ with a journal instead of the test store. Its rulebook is sealed in the manifest, as enforce mode requires outside tests. Each Wg call's reservation (plan usage, cumulative window, rolling cap, operation record, `authorized` evidence) is one durable commit before dispatch.

Both are built through `createMCPackServer`'s own path (assemble, startAssembled, servingSurface), with the product's defaults: the startup fsync probe, a 2,000 ms durable-wait timeout, the default evidence sink, and the file store's default write lock, I-worker. Each run's journal is a fresh folder in the session's directory, removed after the run. The only seam a judged run sets is `JournalIo.flushStamps`, with two comparisons per flush, to keep the longest flush and lock wait for a failed run's report (CTO decision 3).

**Session**, per repetition and N (1 and 32): B1′, G0′d, Gp′d and the two-copy cell on even repetitions, the reverse on odd ones; 15 repetitions; 2,000 warm-up and 20,000 measured calls per run. In repetitions 0, 3, 6, 9 and 12, the one-busy-one-idle cell.

**F, the session's fsync_p99:** `fsync-reference.ts` (19-01): one writer, an 800-byte positional append and Node's `fs.fsync` per sample, at least 1,000 samples after 50 discarded. One reference before the session and one after, in the session's directory. F is the median of their p99s, the mean of the two, as ADR-002 §3 ("the median of 10 measurements taken before and after the session") and T-M9 §7 took it. Both references are in the output.

**Verdict:** the board method (17-LT, 18-LC). d_i = p99(variant, rep i) − p99(B1′, rep i); the Hodges–Lehmann estimate; the exact Wilcoxon 95% CI (n = 15: [W_(26), W_(95)] of 120). PASS only if the CI's upper bound is within the limit. G0′d and Gp′d both block: a FAIL of either exits 1.

**Limits** (LD-1; `durableLimit`). The Phase 18 profiles are unchanged; 2F is added at run time:

| Variant | Profile | N=1 | N=32 |
|---|---|---|---|
| G0′d (no plan) | `board` | 1 ms + 2F | 2 ms + 2F |
| Gp′d (plan) | `board` | 1.5 ms + 2F | 20 ms + 2F |
| G0′d | `ci` | 50 ms + 2F | 50 ms + 2F |
| Gp′d | `ci` | 150 ms + 2F | 150 ms + 2F |

**What can't give a judged verdict** (LD-2): a `--quick` run (F-15), a reference with fewer than 1,000 samples, or a missing reference. The verdict then reads "not judged" and never PASS, and a full run in that state exits 1. A CI bound past its limit still exits 1, even in a quick run.

**A run the gate refuses for a slow disk** (CTO decision, Option B, 2026-12-10). A durable run in which the gate refuses a call because its records weren't durable within the 2,000 ms durable-wait timeout (D9 `slow`, `journal.durable_timeout`) is the environment's. Only a refusal the run's own journal counts as a durable-wait timeout qualifies.
- **The run:** it stops at that call. Its child closes the journal, so a stalled flush can land, and prints the journal on one line: flushes, flush p99 and maximum, longest lock wait, durable-wait p99, durable timeouts, and the refused call with its time. It exits with code 4.
- **The cell:** it becomes **invalid: environment**, never PASS and never a latency FAIL, since an infrastructure refusal is not a latency sample. Its row and an `invalid: environment: …` line carry the details. The session finishes the other cells and keeps their data.
- **The exit code:** 1 if any cell FAILs, or a full run can't be judged; otherwise 4 when there are invalid cells. Either way the job is red, as it would be today; Option B only adds the reason.
- **No redo:** a refused run is never rerun. Option A, a redo, would change how the board method treats failed runs, and was not approved.
- **Other cells:** if G0′d's cell at an N is invalid, the two-copy cell there skips its "minus one copy" comparison. A refused copies run or probe run is reported and never changes the exit code.
- **Any other failure** of a durable run also prints its journal line, and aborts the session as before. A session directory on tmpfs, ramfs, 9p (WSL2's Windows drives), overlayfs, NFS, SMB, CIFS, FUSE, Ceph or AFS is refused before any run (19-01's `statfs` list; Linux only). The report records the filesystem's type, never the path.

**Self-test** (LD-4, in the core job's test suite; CTO decisions 3 and 4). It runs in process on a **stubbed journal**: the journal file's `fsync` is only the stub, never a real disk flush, on tmpfs where there is one. No disk stall can reach it.
- **G0′d:** six paired repetitions of B1′ and G0′d (150 measured calls at N=1, alternating order), with every journal `fsync` of G0′d waiting the limit plus 3 ms (F = 0.5 ms, so 5 ms). G0′d's verdict must FAIL, and the exit code must be 1.
- **Gp′d:** the same stub wiring (`durableDeployment`) makes every Gp′d call wait at least the stub's delay, through the journal. A Gp′d miss alone exits 1.
- The stub delays only the journal file's `fsync`, not the startup probe's or the directory's.
- `--stub-beyond-limit-ms N` still drives the same stub end to end through the harness, for checks by hand. Above 2,000 ms it shows Option B end to end: the refused G0′d runs give invalid cells, and the harness exits 4.

**The spawned run in the tests** (LD-3, T-M9; CTO decision 5). One quick durable run, `npx tsx test/harness/latency-v2.ts --durable --quick`, spawned alone, never beside another spawn of that file.
- **The skip:** if it exits 4 with an `invalid: environment` line (a refusal its journal confirmed), LD-3 and T-M9 skip with that reason. Nothing else skips.
- **Any other failure** shows the exit status, the signal, any spawn error, and the whole stdout and stderr tails.
- **`npx` stays:** tsx isn't installed locally (it isn't a dependency), so `node --import tsx` from `node_modules` would need tsx as a new dev dependency, the board's call. Serializing the spawns and capturing everything was chosen instead.

**Clock drift:** every run records wall clock against the monotonic clock over its loop (18-20's WSL2 finding), in ppm, outside the measured calls.

### The cells with copies (reported, never judged; D-19-45)

- **two-copy** (T-M9's WA under the real write path). Two copies of one G0′d deployment on one journal, each its own process with N/2 closed-loop workers (16 + 16 at N=32; 1 + 1 at N=1), each measuring 10,000 calls (20,000 pooled) while the other keeps calling. Reported per N:
  - two copies − one copy (G0′d at that N, same repetition): the cost of the second busy copy;
  - two copies − B1′, beside the one-copy line (G0′d's durable limit at that N; ADR-002 §3: the budget allows one other busy copy);
  - **T-M9's CI confirmation**: the p99 lock wait (v1's quantity, acquired − ready) and the p99 handoff delay (v2's, Amendment 1) against ½F, with the wait strategy 19-01 chose (I-worker);
  - the holders' hold (released − acquired: catch-up under the lock, the append and `fsync`).
  
  Flush moments come from the product's `JournalIo.flushStamps` and are converted to `process.hrtime`, the system-wide monotonic clock, so two processes' flushes compare directly. Handoff and overtakes use 19-01's registered definitions (`lock-handoff/run.ts`). Two copies must open two writer numbers, or the session aborts.
- **Refused calls in these cells** (CTO decision 4). A call the gate refuses because its records weren't durable within `journal.durableWaitTimeoutMs` (D-19-11, 2,000 ms) is counted and kept in the samples, since that is what the caller saw. It doesn't stop the session, so a stall under contention (19-17 saw an idle copy wait 2.8 s in CI) is reported, not turned into a gate. The count is in every copies run's line, the copies tables' "Refused calls" column, the summary lines and the report. A refusal the copy's own `durableTimeouts` doesn't account for is an error and aborts the session.
- **one-busy-one-idle** (T-M9's WB, MC-5's form). One copy with 32 busy workers and a caller at one call every 100 ms (20 warm-up, 300 measured), against two copies: one with the 32 workers, one with only the caller. Reported per repetition:
  - the idle copy's added p99;
  - its lock wait (p50, p99);
  - its overtakes (p99, max) and longest call, against WB's starvation rules (p99 overtakes ≤ 1, no call over 2,000 ms);
  - the busy holder's hold (p50, p99).

### 19-08's miss catch-up (reported)

After the repetitions, one instrumented run per durable variant and N wraps `fs.statSync` (through `syncBuiltinESMExports`, no change in `src/`). It counts and times the journal file's `stat` calls during the measured calls, by caller from the stack: `get` (a read that missed, or a fresh read: 19-08's miss catch-up), `beforeLock` and `locked` (each flush's catch-ups), plus the quarantine folder's `stat` per flush. Its latency is never used; the stack capture slows it.

## CI

**Job:** `latency` in `.github/workflows/ci.yml`, `ubuntu-24.04`. After the gated step (unchanged): `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits ci`. The job's structure, runner, timeout (90 min) and the workflow's concurrency group are unchanged.

**First CI run, 48464653298 (the phase branch at 9a0e606): red in two jobs, no verdicts.**
- **`latency`, the durable step:** it aborted on its second run, G0′d N=1 rep 0.
  - 16,019 calls went through at about 1.5 ms each, 23 s into the run. Then call 16,020 waited more than 2 s for its records to be durable, and the gate refused it (D9 `slow`, "disk too slow").
  - The fsync reference 30 s earlier: p50 0.30 ms, p99 1.10 ms, maximum 2.42 ms (1,000 samples). The stall was over 800 times that maximum.
  - It was one event; the session stopped at it, so nothing shows whether more would have followed. The log can't show the stall's full length, since the run exited at the refusal without printing its journal; it does now.
  - For scale, 19-01's linux-ci session (365 runs of `fsync`-ing writers, about 77 min) never held a flush over 83 ms, and no call reached 1 s.
- **`core vs SDK 2.x floor`:** LD-3, T-M9 and LD-4 failed because their spawned runs exited 1. LD-3's run left stderr **empty**, so it failed before the harness printed its first line, or `npx` failed silently.
  - It was not the latency job's refusal: a refused run prints the session and the D9 line.
  - Two `npx --yes tsx` started at once on a fresh runner are one hypothesis, unconfirmed.
  - Later spawns in the same job worked, and the other three core jobs passed the same file.
  - Since then the spawns run one at a time, and a failure shows everything (above).

**Second CI run, 48467357075 (332a2d8): the same stall**, G0′d N=1 rep 0 at call 17,429.
- **Compaction at 64 MiB was refuted as its cause.** The journal grows 2,022 bytes a call and the sink 1,885, so a full G0′d run (22,000 calls) reaches neither 64 MiB trigger: compaction would come at about 33,200 calls and sink rotation at about 35,600. The journal was about 32–35 MB at the stalls.
- **Disk-level stalls of 1.0–1.5 s under sustained `fsync` load** reproduce locally with no product trigger, and with no garbage-collection pause over 50 ms. The CI stalls are disk-level, and Option B covers them (CTO).
- **Compaction itself, at 64 MiB** (local, N=32): call 35,648, 70.5 MB, longest lock wait 1,034 ms, slowest call 1.5 s, no refusal. On the 19-18 board list as an availability risk on slower disks.

**CI run 48572487318 (66638ac, 2026-12-10): all 12 jobs green, and every durable cell PASS** against the CI limits.
- **Runner:** `ubuntu-24.04`, Node 22.23.5, 4 logical cores (Intel Xeon 6975P-C), load 2.04 at the durable step's start; the client transport `harness`.
- **F = 0.3552 ms**, the median of the references' p99s (before 0.5295 ms, after 0.1809 ms; 1,000 samples each).
- **No invalid cell, no refused run, no refused call** in any cell.
- **The gated step**, the same job: Gp′ − B1′ N=1 HL 1.543 ms (95% CI 1.396–1.698), N=32 18.879 ms (18.448–19.287), limit 150 ms, PASS; G0′ − B1′ N=1 1.018 ms (0.929–1.106), N=32 1.963 ms (1.674–2.133), limit 50 ms, PASS.

| Variant | Profile | N | F (ms) | Limit (ms) | HL (ms) | 95% CI (ms) | Verdict |
|---|---|---|---|---|---|---|---|
| G0′d | ci | N=1 | 0.3552 | 50.71 | 1.622 | 1.56–1.849 | PASS |
| G0′d | ci | N=32 | 0.3552 | 50.71 | 11.096 | 10.464–11.623 | PASS |
| Gp′d | ci | N=1 | 0.3552 | 150.71 | 2.044 | 1.996–2.271 | PASS |
| Gp′d | ci | N=32 | 0.3552 | 150.71 | 22.508 | 21.794–23.583 | PASS |

| Cell | Profile | N | F (ms) | One-copy line (ms) | Two copies − B1′, HL [95% CI] (ms) | Two copies − one copy, HL [95% CI] (ms) | Lock wait p99, HL [95% CI] (ms) | Handoff p99, HL [95% CI] (ms) | ½F (ms) | Hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| two-copy | ci | N=1 | 0.3552 | 50.71 | 3.113 [3.063, 3.33] | 1.496 [1.452, 1.544] | 1.691 [1.633, 1.867] | 1.577 [1.425, 1.724] | 0.178 | 0.287 / 1.489 | 0 | reported (D-19-45): within the one-copy line |
| two-copy | ci | N=32 | 0.3552 | 50.71 | 13.265 [12.683, 14.183] | 2.273 [1.442, 3.204] | 7.209 [6.585, 7.666] | 3.988 [3.566, 4.231] | 0.178 | 1.835 / 8.451 | 0 | reported (D-19-45): within the one-copy line |

| Cell | Profile | Rep | One copy: 100 ms caller p99 (ms) | Idle copy: p99 (ms) | Added (ms) | Idle lock wait p50 / p99 (ms) | Overtakes p99 / max | Longest idle call (ms) | Holder’s hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| one-busy-one-idle | ci | 0 | 28.263 | 47.26 | 18.997 | 0.101 / 5.456 | 1 / 1 | 63.662 | 1.554 / 6.169 | 0 | reported (D-19-45) |
| one-busy-one-idle | ci | 3 | 18.094 | 49.947 | 31.853 | 0.126 / 10.711 | 1 / 1 | 56.922 | 1.661 / 8.797 | 0 | reported (D-19-45) |
| one-busy-one-idle | ci | 6 | 19.944 | 36.794 | 16.85 | 0.092 / 8.411 | 1 / 1 | 45.752 | 1.548 / 7.059 | 0 | reported (D-19-45) |
| one-busy-one-idle | ci | 9 | 18.744 | 46.309 | 27.565 | 0.091 / 6.891 | 1 / 1 | 51.111 | 1.541 / 5.533 | 0 | reported (D-19-45) |
| one-busy-one-idle | ci | 12 | 22.462 | 45.676 | 23.214 | 0.097 / 5.469 | 1 / 1 | 56.829 | 1.538 / 6.522 | 0 | reported (D-19-45) |

- **One-busy-one-idle:** the idle copy's added p99 HL is 23.281 ms over the five repetitions; not starved by WB's rules (overtakes p99 at most 1, the longest idle call 63.7 ms); no call refused.
- **T-M9 (reported):** the lock wait and the handoff are both over ½F (0.178 ms) on the runner's fast disk, where a flush's own event-loop work outweighs the `fsync`.
- **The holder's hold** (19-08's worker-side `fsync` idea): two-copy N=32 hold p99 8.451 ms, 23.8 × F; the busy holder's 6.522 ms, 18.4 × F. On a disk this fast nearly all of a hold is the holding copy's event loop, not the `fsync`.
- **Event-loop delay maximum** (`eldMaxMs`, reported, never judged; 10 ms ticks, so about 10–12 ms means no stall): B1′ no sample (its runs never yield at L1); G0′d 13.1–18.3 ms at N=1 and 21.4–33.0 ms at N=32; Gp′d 12.6–22.2 ms at N=1 and **35.3–53.7 ms at N=32**. No run stalled. Gp′d at N=32 keeps the event loop busy for up to about 44 ms at a time: the journal's synchronous work for a wave of 32 calls (a carry item, `19-16-SUMMARY.md`).
- The saved job log ends inside the report's run list (the job's log was cut there); the verdicts, the copies cells, the environment section and every run's progress line are complete.

**CTO decisions (2026-12-10).**
1. The two-copy rows are reported, never PASS (D-19-45). D-19-45 is the board decision Task 2's acceptance allows (below).
2. F is the median of the references before and after the session, as ADR-002 §3 and T-M9 took it.
3. LD-4's stub is the run's limit plus 3 ms, on G0′d only, with Gp′d's path checked in process.
4. Refused calls in the copies cells are counted and shown, not fatal; an unexplained refusal still aborts.
5. The one-busy-one-idle cell runs in five repetitions.
6. **After CI run 48464653298:**
   - Option B: a refused durable run makes its cell invalid: environment, with no redo and no board decision needed, since it loosens nothing.
   - Failed runs print their journal.
   - LD-4 runs in process on a stubbed journal.
   - LD-3 and T-M9 run one spawned run, alone, and skip only on a journal-confirmed refusal.
   - The next push reruns CI (Option D).

**Task 2's verify and D-19-45.** The plan's Task 2 verify expects a `| PASS |` row for `two-copy` at N=1 and N=32, from the plan's text ("the two-copy cell is judged against the same limit as the one-copy N=32 cell"). The board's later D-19-45 makes the two-copy cell reported, not judged. Its rows therefore read "reported (D-19-45): within the one-copy line" or "over the one-copy line", never PASS or FAIL, and they never set the exit code. Task 2's acceptance allows "a board decision recorded in 19-LD-latency.md": D-19-45 is that decision for the two-copy rows. The G0′d and Gp′d rows are judged as the verify expects.

## The board's judged run (board machine, 2026-12-10)

**PASS: all four blocking cells**, exit 0. `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits board`, run by the board on its machine under the judged-run marker.
- **Commit:** 66638ac (`feat/19-sealed-journal`: the benchmark's no-signal client, the 100 MiB compaction trigger, and 19-15's compaction hold and operation records).
- **When:** 2026-12-10, 14:50:15 to 16:44:27 UTC (134 runs, about 1 h 54 min). **Node** 22.23.3; Linux 6.6.87.2 WSL2, Intel i7-14700KF (24 logical), the ext4 disk; load 1.40 at the start.
- **F = 7.2443 ms**, the median of the references' p99s: before 7.2753 ms (p999 9.7094 ms), after 7.2133 ms (1,000 samples each). The after-reference's **p999 was 406.3544 ms**: one disk spike, which a p99 doesn't move.
- **Client transport:** `harness`. **No invalid cell, no refused run, no refused call** in any cell, the copies cells included.
- **The report** (the JSON the harness prints, unchanged; no path, host or user name in it): `19-16-reports/board-machine.json`.

| Variant | Profile | N | F (ms) | Limit (ms) | HL (ms) | 95% CI (ms) | Verdict |
|---|---|---|---|---|---|---|---|
| G0′d | board | N=1 | 7.2443 | 15.489 | 8.872 | 8.756–8.939 | PASS |
| G0′d | board | N=32 | 7.2443 | 16.489 | 12.579 | 11.927–13.037 | PASS |
| Gp′d | board | N=1 | 7.2443 | 15.989 | 9.071 | 8.957–9.468 | PASS |
| Gp′d | board | N=32 | 7.2443 | 34.489 | 20.723 | 20.178–21.351 | PASS |

The tightest cell is G0′d N=32: its CI's upper bound, 13.037 ms, is 3.45 ms under the line (2 ms + 2F).

**The reported cells (D-19-45; never judged):**

| Cell | Profile | N | F (ms) | One-copy line (ms) | Two copies − B1′, HL [95% CI] (ms) | Two copies − one copy, HL [95% CI] (ms) | Lock wait p99, HL [95% CI] (ms) | Handoff p99, HL [95% CI] (ms) | ½F (ms) | Hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| two-copy | board | N=1 | 7.2443 | 15.489 | 16.255 [15.831, 16.327] | 7.412 [6.929, 7.56] | 8.317 [8.103, 8.585] | 0.553 [0.481, 0.613] | 3.622 | 5.087 / 8.396 | 0 | reported (D-19-45): over the one-copy line |
| two-copy | board | N=32 | 7.2443 | 16.489 | 13.546 [12.91, 14.068] | 0.843 [0.471, 1.383] | 6.938 [6.702, 7.266] | 0.919 [0.837, 1.047] | 3.622 | 5.131 / 10.448 | 0 | reported (D-19-45): within the one-copy line |

| Cell | Profile | Rep | One copy: 100 ms caller p99 (ms) | Idle copy: p99 (ms) | Added (ms) | Idle lock wait p50 / p99 (ms) | Overtakes p99 / max | Longest idle call (ms) | Holder’s hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| one-busy-one-idle | board | 0 | 404.38 | 28.44 | -375.94 | 3.561 / 10.843 | 1 / 1 | 29.778 | 6.047 / 11.536 | 0 | reported (D-19-45) |
| one-busy-one-idle | board | 3 | 23.621 | 28.923 | 5.302 | 2.106 / 9.96 | 1 / 1 | 32.101 | 6.074 / 11.651 | 0 | reported (D-19-45) |
| one-busy-one-idle | board | 6 | 24.467 | 29.472 | 5.005 | 1.773 / 9.641 | 1 / 1 | 32.424 | 6.024 / 11.88 | 0 | reported (D-19-45) |
| one-busy-one-idle | board | 9 | 645.426 | 714.409 | 68.983 | 3.002 / 11.618 | 1 / 1 | 912.638 | 6.04 / 12.187 | 0 | reported (D-19-45) |
| one-busy-one-idle | board | 12 | 25.024 | 115.219 | 90.195 | 1.547 / 39.923 | 1 / 1 | 171.55 | 6.07 / 14.415 | 0 | reported (D-19-45) |

- **Two-copy:** at N=1, two copies on one journal sit **0.77 ms over** the one-copy line (16.255 against 15.489 ms; two copies − one copy 7.4 ms, beside a lock-wait p99 of 8.3 ms). At N=32 they are within it (13.546 against 16.489 ms; two copies − one copy 0.84 ms). Every run's two copies opened two writer numbers.
- **One-busy-one-idle:** the idle copy's added p99 HL is **5.302 ms** over the five repetitions; **not starved** by WB's rules (overtakes p99 at most 1, the longest idle call 912.6 ms, under 2,000 ms); **0 calls refused**. Repetitions 0 and 9 caught disk spikes (a one-copy caller p99 of 404 and 645 ms); the idle copy's lock wait stayed at a p99 of 9.6–39.9 ms throughout.
- **T-M9 (reported):** the handoff p99 is within ½F (0.553 and 0.919 ms against 3.622 ms); the whole lock wait is over it (8.3 and 6.9 ms), as T-M9 v1 found. **The holder's hold:** two-copy N=32 hold p99 10.448 ms, 1.44 × F.
- **Event-loop delay maximum** (`eldMaxMs`, reported): B1′ no sample; G0′d 14.9–21.7 ms (N=1) and 21.5–25.1 ms (N=32); Gp′d 14.6–24.3 ms and 30.2–38.5 ms. No run stalled. The slowest single calls (G0′d N=1 up to 963 ms, Gp′d N=1 up to 1,203 ms) came with no event-loop stall, so they were the disk's.
- **Miss catch-up (reported):** G0′d makes no read that misses; Gp′d 4 per call at N=1 (about 18 µs a call) and 3.98 at N=32 (about 8 µs); 2 journal `stat`s a flush.

### Superseded: the run of 2026-12-10 on c69053a (failed)

The board's first judged run, on c69053a, from 04:47:16 to 06:46:25 UTC, Node 22.23.3, load 1.28 at the start, **exited 1**. F = 7.4988 ms (before 7.523 ms, with a p999 of 777 ms; after 7.4746 ms). No invalid cell.

| Variant | N | Limit (ms) | HL (ms) | 95% CI (ms) | Verdict |
|---|---|---|---|---|---|
| G0′d | N=1 | 15.998 | 9.141 | 9.048–10.088 | PASS |
| G0′d | N=32 | 16.998 | 18.311 | 16.069–26.663 | **FAIL** |
| Gp′d | N=1 | 16.498 | 9.781 | 9.301–10.375 | PASS |
| Gp′d | N=32 | 34.998 | 84.349 | 43.816–124.11 | **FAIL** |

The one-busy-one-idle cell **starved the idle copy**: its added p99 HL was 1,935.7 ms, and **381 of its calls were refused** for durable-wait timeouts (reported, never judged). The two-copy cells were over the one-copy line at both N.

**Its cause: the benchmark's own client, not MCPack.** SDK 2.4.0's `StreamableHTTPClientTransport` composes `AbortSignal.any` with the connection's long-lived signal for every request, and Node's cleanup of those signals walks the whole set of dependants for each one collected. In long runs that froze the measured process for up to about a second at a time. That inflated G0′d and Gp′d's slow N=32 runs (slowest calls 0.5–1.4 s in this run), and it stalled the lock holder in the copies cells while the idle copy waited. B1′'s short runs escaped it. Found by 19-08's investigation; the fix is a harness client that composes no signal per request (`HARNESS-CLIENT-NOSIGNAL.md`, board decision 2026-12-10). **Confirmed independently:** an independent review reproduced it and the fix on this machine (G0′d's event-loop delay maximum 839.9 → 13.5 ms at N=32; the idle copy's 100 ms caller p99 853.3 → 29.26 ms in one-busy-one-idle) and judged the fix to remove the artifact equally for B1′ and every variant without distorting variant − B1′. The judged run above, on the fixed client, passes.

## Local smoke runs (not evidence)

`--quick` runs (one repetition, 1,000 measured calls, 200-sample references) check that the harness works. Their numbers don't count (F-15), and the ones below ran while another engineer's CPU-throttled loops ran on this machine.

| Run (UTC, 2026-12-10) | F (ms), before / after | G0′d − B1′ N=1 / N=32 (ms) | Gp′d − B1′ N=1 / N=32 (ms); board line at N=32 | two-copy: lock-wait / handoff p99 at N=32 (ms); ½F | one-busy-one-idle: idle p99 / one-copy p99 (ms) |
|---|---|---|---|---|---|
| 01:00 | 7.71 / 8.86 | 8.35 / 16.93 | 8.47 / 32.03; 36.57 | 9.74 / 0.93; 4.14 | 34.9 / 75.0 |
| 01:44 (first gate chain) | 9.76 / 10.86 | 11.24 / 19.35 | 10.42 / 23.95; 40.62 | 6.49 / 3.12; 5.15 | 27.5 / 32.5 |
| 02:31 (final gate chain) | 16.31 / 29.81 (inflated by other loads) | 13.53 / 16.05 | 15.24 / 30.85; 66.12 | 9.21 / 2.90; 11.53 | 677.5 / 26.4: one call stalled, not on the lock (idle lock-wait p99 17.6 ms, overtakes p99 1, none refused) |
| 02:59 (gate chain after CTO decisions 3 and 4) | 9.80 / 12.05 | 9.35 / 15.41 | 10.45 / 22.04; 41.85 | 11.69 / 4.88; 5.46 | 44.7 / 76.8 |

Every run's two copies opened two writer numbers, and no call was refused.

**Miss catch-up** (19-08), the first three runs:
- G0′d made no read that missed (0 to 0.001 `get` stats per call);
- Gp′d made 4 per call, at 2.6–4.3 µs p50 and 15–17 µs p99 each, about 13–23 µs per call;
- every flush made 2 journal `stat`s and 1 of the quarantine folder.

**Option B, end to end** (2026-12-10, 03:59 UTC): `--durable --quick --no-copies --stub-beyond-limit-ms 2500`. The stub, over the 2,000 ms durable-wait timeout, refused G0′d's first call at both N, and the harness exited 4.
- Each refused run printed its journal: 5 and 36 durable timeouts counted, flush maximum 2,536 and 2,548 ms. The stalled flushes landed while the runs closed.
- The rows read `invalid: environment (…)`, with the one line each.
- Gp′d was judged as usual (not judged, being a quick run).
