# Phase 19: durable latency in CI, with a two-copy cell (LD, plan 19-16)

The durable path's latency, measured by the board's method, in CI on every pull request and push to `main`, and on the board's machine. This file records the method and the runs. The judged run on the board's machine belongs to 19-18; 19-16 records the CI verdicts and one board-machine pass, the "quick check".

**Decisions this follows:**
- **Q4 (a), D-19-08 (board, 2026-12-09).** Each Phase 18 limit plus 2 × fsync_p99. No plan: 1 ms + 2F at N=1, 2 ms + 2F at N=32. With a plan: 1.5 ms + 2F and 20 ms + 2F. Judged on the board's machine (Node 22.23.3, idle), F measured there. CI: the runners' ceilings (50 ms without a plan, 150 ms with one) + 2F of the runner. macOS reported.
- **D-19-45 (board, 2026-12-09).** Copies share the journal with I-worker's wait. Single-copy limits are unchanged. The cost with two busy copies is measured here as a reported cell, **not judged**, and documented.
- **ADR-002 §3** steps 1–3 (at least 1,000 fsync samples, full-length cells), "Several copies", decisions 4 and 6; D-18-47 and D-18-48 (the Phase 18 limits and ceilings, unchanged).

## Method

**Harness:** `npx tsx test/harness/latency-v2.ts --durable [--quick] [--reps N] [--limits board|ci] [--dir D] [--no-copies] [--stub-beyond-limit-ms N]`. Files: `latency-v2.ts` (the orchestrator), `latency-v2-run.ts` (one run per process), `latency-variants.ts` (G0′d), `latency-gated.ts` (Gp′d; the durable limits and verdicts), `latency-copies.ts` (the run order, the copies cells), `fsync-reference.ts`. Tests: `test/latency-durable.test.ts` (LD-1 to LD-4, T-M9).

**Variants**, at L1 (in process), on protocol 2026-07-28, every run its own process:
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

The next CI run's rows go here, in this form:

| Variant | Profile | N | F (ms) | Limit (ms) | HL (ms) | 95% CI (ms) | Verdict |
|---|---|---|---|---|---|---|---|

| Cell | Profile | N | F (ms) | One-copy line (ms) | Two copies − B1′, HL [95% CI] (ms) | Two copies − one copy, HL [95% CI] (ms) | Lock wait p99, HL [95% CI] (ms) | Handoff p99, HL [95% CI] (ms) | ½F (ms) | Hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|

| Cell | Profile | Rep | One copy: 100 ms caller p99 (ms) | Idle copy: p99 (ms) | Added (ms) | Idle lock wait p50 / p99 (ms) | Overtakes p99 / max | Longest idle call (ms) | Holder’s hold p50 / p99 (ms) | Refused calls | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|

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

## Quick check on the board's machine

Pending (Task 2's checkpoint): one full board-profile pass, `--durable --reps 15 --limits board`, Node 22.23.3, on the WSL2 ext4 disk, under the judged-run marker on an idle machine. Not the judged run, which is 19-18's.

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
