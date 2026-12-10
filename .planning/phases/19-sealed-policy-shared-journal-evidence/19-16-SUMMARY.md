---
phase: 19-sealed-policy-shared-journal-evidence
plan: 16
status: complete. Task 1 with the CTO's decisions, including Option B after the first CI run; Task 2 done 2026-12-10, the board's judged durable run passing on 66638ac and CI run 48572487318 green; the STOP (durable misses at N=32, idle-copy starvation) closed
requirements:
  - REQ-v2-latency-durable-ci
---

# 19-16 Summary: durable latency in CI, with a two-copy cell

## Outcome

- **The durable path is measured by the board's method and blocks in CI.** `latency-v2.ts --durable` runs B1′, G0′d and Gp′d through the file store at N=1 and N=32: process per run, alternating order, 15 paired repetitions, full-length runs, against each Phase 18 limit plus 2 × the session's fsync_p99 (Q4 (a), D-19-08). The CI `latency` job runs it with `--limits ci` after the unchanged gated step.
- **The two-copy and one-busy-one-idle cells are reported, never judged** (D-19-45). They carry T-M9's CI confirmation, the holder's hold for 19-08's worker-side `fsync` idea, and, in a separate instrumented run, 19-08's miss catch-up.
- **The board's judged durable run passes** (2026-12-10, on 66638ac, Node 22.23.3, the board's machine): all four blocking cells PASS, no cell invalid, no call refused. G0′d − B1′: N=1 HL 8.872 ms (95% CI upper 8.939, limit 15.489), N=32 12.579 ms (upper 13.037, limit 16.489). Gp′d − B1′: N=1 9.071 ms (upper 9.468, limit 15.989), N=32 20.723 ms (upper 21.351, limit 34.489). F = 7.2443 ms. **CI run 48572487318** on the same commit: all 12 jobs green, every durable cell PASS against the CI limits (F = 0.3552 ms). Details and every row: `19-LD-latency.md`; the board's report: `19-16-reports/board-machine.json`.
- **The run of the night before, on c69053a, failed** both N=32 cells and starved the idle copy. That was the STOP, closed below. Nothing was judged locally: every local run was `--quick`, beside other engineers' work.
- **No limit, statistic or judged method changed.** `stats.ts`, `BOARD_LIMITS`, `CI_LIMITS`, the default, wrap and gated modes and their children behave as before. No `src/` change, no dependency, no environment variable.

## What was built

| File | Change |
|---|---|
| `test/harness/latency-v2.ts` | `--durable` mode (`durableMain`): the session directory and its `statfs` refusal; fsync references before and after; process-per-run singles, copies runs and the instrumented probe runs; verdicts; the JSON report (path-guarded); rows for 19-LD-latency.md; summary lines. Options: `--durable`, `--dir D`, `--no-copies`, `--stub-beyond-limit-ms N`; `--reps` and `--limits` now also with `--durable`. `runChild` takes an optional kill timeout and hands durable mode the raw child output, read with its own checks. Option B: a durable child that exits 4 (a refusal its journal confirms) makes its cell invalid: environment, and the session goes on; the exit code is 1 for a FAIL, 4 for invalid cells only. |
| `test/harness/latency-v2-run.ts` | The durable child (G0′d, or Gp′d through a dynamic import, so the other modes' children load nothing new); the clock drift per run (opt-in with `clock: true`; on for every durable run); the miss catch-up probe (wraps `fs.statSync` through `syncBuiltinESMExports`, counts and times the journal's `stat` calls by caller from the stack). A failed durable run closes its journal, so a stalled flush can land, and prints the journal on one line. A refusal its journal counts as a durable-wait timeout is reported as JSON, with exit code 4. |
| `test/harness/latency-variants.ts` | G0′d (`makeDurableNoPlan`), through `createMCPackServer`'s own path; the shared durable pieces (manifest writer, random keys and their text form, LD-4's slow-`fsync` `RawFs`, the journal seams); `RunClock`; `DurableRunSpec`. `ENVIRONMENT_EXIT_CODE` (4); the stub delays only the journal file’s `fsync`, and a stubbed journal (LD-4) never touches the disk. |
| `test/harness/latency-gated.ts` | Gp′d (`makeGatedDurable`: the rulebook sealed in the manifest); the plan declaration factored into `declarePlan`, which Gp′ and Gp′d share (Gp′'s `call` closure is unchanged); durable limits, judgeability, verdicts and exit code; LD-4's stub delay. Option B: `InvalidCell`, `judgeDurable`’s `invalid` map, `readEnvironmentRefusal`, `environmentLine`. |
| `test/harness/latency-copies.ts` | New. The session's run order; the copy child (warm, measure and stop over stdin, like 19-01's copies; flush stamps on `process.hrtime`); the two-process orchestration; the analysis with 19-01's handoff and overtake definitions; the two cells' summaries; the directory refusal; the refused-call check. The two-copy cell without its one-copy comparison when G0′d’s cell is invalid. |
| `test/harness/fsync-reference.ts` | `QUICK_REFERENCE_SAMPLES` (200) and `sessionFsyncP99` (the median of the references' p99s). The measurement itself is unchanged. |
| `test/latency-durable.test.ts` | New: LD-1 to LD-4 and T-M9 (21 tests). |
| `.github/workflows/ci.yml` | `latency` job: one more step, `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits ci`, and its comment. |
| `19-LD-latency.md` | New: the method, the limits, the cells, the CI table (pending its first run), the quick check (pending), and the D-19-45 note on Task 2's verify. |

**How the variants are built.** G0′d and Gp′d are G0′ and Gp′ with `config.journal` (a fresh folder per run), a manifest and fresh deployment keys. Everything else is the product's defaults: the startup fsync probe, the 2,000 ms durable-wait timeout, the default evidence sink, and the default write lock, I-worker. They go through `assemble`, `startAssembled` and `servingSurface`, exactly what `createMCPackServer` does, so LD-4's stub and the copies' flush stamps can use `JournalIo`, which tests already use. Judged runs set no seam at all.

## Tests (LD-1 to LD-4, T-M9)

- **LD-1:** the limit is the Phase 18 limit plus 2F for every variant, N and profile (and Q4's worked example: F = 2 ms gives 6 and 24 ms at N=32). The verdict uses the CI upper bound, both variants block, and F is the median of the references.
- **LD-2:** a quick run, fewer than 1,000 samples, or a missing reference is "not judged" and never PASS; a full run in that state exits 1. Directories on tmpfs, 9p, overlayfs, NFS and CIFS are refused (injected `statfs`), and end to end the harness refuses `--dir /dev/shm` before any run.
- **LD-2, Option B:**
  - a refusal the journal counts is read and reported on one line, and one it doesn't count is an error;
  - an invalid cell is never judged or PASS; on its own it exits 4, and beside a FAIL it exits 1;
  - the two-copy cell does without its one-copy comparison when G0′d's cell is invalid.
- **LD-3:** the run order; two processes' flushes on one clock (lock wait, hold, handoff, overtakes); the two-copy and one-busy-one-idle summaries; refused calls; and one spawned quick run, alone, that starts two copies on one journal (two writer numbers) and reports lock wait and added p99. It skips only when the run exits 4 with an `invalid: environment` line. Any other failure shows the exit status, the signal, any spawn error and both output tails.
- **LD-4** (CTO decisions 3 and 4), in process on a stubbed journal (the journal file's `fsync` is only the stub, on tmpfs where there is one):
  - six paired repetitions of B1′ and G0′d, with every journal `fsync` of G0′d waiting the limit plus 3 ms: G0′d's verdict FAILs and the exit code is 1;
  - with the same stub wiring, every Gp′d call waits at least the stub's 25 ms, through the journal;
  - a Gp′d miss alone exits 1 through the same verdict code.
- **T-M9:** the two-copy cell reports lock-wait p99 and handoff against ½F with I-worker.

## The STOP, closed (2026-12-10)

**The STOP:** on the board's machine the durable cells missed at N=32, and the one-busy-one-idle cell starved its idle copy.
- An earlier board durable check missed Gp′d at N=32 (19-15's follow-up found the cause).
- The board's run on c69053a (2026-12-10, 04:47 to 06:46 UTC) failed G0′d N=32 (HL 18.311 ms, CI upper 26.663, limit 16.998) and Gp′d N=32 (HL 84.349 ms, CI upper 124.11, limit 34.998), and starved the idle copy (added p99 HL 1,935.7 ms; 381 idle calls refused for durable-wait timeouts).

**What fixed each part:**
1. **Compaction's hold and the operation records (19-15; merged at c69053a).** The earlier Gp′d N=32 miss came from compaction building and sealing its snapshot under the write lock, restating every ordinary call's operation record of the last 24 hours. The snapshot is now drafted before the lock; settled operation records are deleted when they settle, and expired ones dropped at compaction. The hold went from 616–655 ms to about 22 ms (`19-15-SUMMARY.md`). That took compaction's long hold out of Gp′d's runs and out of what an idle copy waits behind.
2. **The benchmark's client (board decision 2026-12-10, after an independent review; merged at 66638ac).** The misses and the starvation that remained on c69053a came from the benchmark itself. SDK 2.4.0's client composed `AbortSignal.any` with the connection's long-lived signal for every request, and Node's cleanup of those signals froze the measured process for up to about a second at a time. That inflated G0′d and Gp′d's slow N=32 runs. In the copies cells it froze the lock holder while the idle copy waited. The harness client now composes no signal per request, through public SDK seams only, and sends the same requests (`HARNESS-CLIENT-NOSIGNAL.md`).
   - **The local A/B:** G0′d − B1′ at N=32 went from 20.2 to 13.0 ms, and Gp′d − B1′ from 56.9 to 23.6 ms. B1′ moved 0.2 ms; gated G0′ and Gp′ stayed put.
   - **The independent review:** the idle copy's 100 ms caller p99 went from 853.3 to 29.26 ms, and the busy holder's longest hold from 950.9 to 22.5 ms.
3. **The 100 MiB compaction trigger (board decision 2026-12-10; 19-15, merged at 58ab1f4).** Compaction by size now waits for 100 MiB and twice the last snapshot. Under sustained load with a large live state, compaction no longer re-runs at every duty tick, holding the lock each time (19-15's item 5); the review's Stage 2 confirmed that it ends that loop.

**The result on 66638ac:** the judged run passes all four cells; the idle copy is not starved (added p99 HL 5.302 ms, 0 calls refused); CI is green. No board run separated how much of c69053a's starvation each of the three removed. The judged run carries all three.

## CI numbers per cell

**The first CI run, 48464653298 (the phase branch at 9a0e606), gave no verdicts.** It went red in two jobs.
- **`latency`, the durable step:** it aborted on its second run, G0′d N=1 rep 0.
  - 16,019 calls went through at about 1.5 ms each. Then call 16,020 waited more than 2 s for its records to be durable, and the gate refused it (D9 `slow`, "disk too slow"; the product's default 2,000 ms durable-wait timeout, which the harness doesn't change).
  - The fsync reference 30 s earlier: p50 0.30 ms, p99 1.10 ms, maximum 2.42 ms (1,000 samples). The stall was over 800 times that maximum.
  - It was one event. The session stopped at the first, and the run didn't print its journal, so the stall's full length is unknown.
  - For scale, 19-01's linux-ci session (365 runs, about 77 min) never held a flush over 83 ms.
- **`core vs SDK 2.x floor`:** LD-3, T-M9 and LD-4 failed because their spawned runs exited 1. LD-3's run left stderr empty, which is not the latency job's refusal (a refused run prints the session and the D9 line). The cause is unknown: two `npx --yes tsx` starting at once on a fresh runner is one hypothesis. The other three core jobs passed the same file.

**The second CI run, 48467357075 (332a2d8): the same durable stall,** in G0′d N=1 rep 0 at call 17,429 (16,020 before). The CTO's hypothesis was compaction at 64 MiB. Measured locally, it was **refuted**:
- **Bytes per call:** the journal grows 2,022 bytes a call at N=1 (1,979 at N=32), and the evidence sink 1,885. A full G0′d run (22,000 calls) ends at about 44.5 MB of journal and 41.5 MB of sink. Compaction (64 MiB, about 33,200 calls) and sink rotation (64 MiB, about 35,600 calls) never run in a judged durable run. At the stalls, the journal was about 32–35 MB. The "4 KB a call" was journal and sink together; nothing triggers on that sum.
- **What looks like CI's stall here:** under sustained `fsync` load, single disk stalls of 1.0–1.5 s with no product trigger. One flush held the lock 963 ms at about 51 MB while every `fsync` stayed under 16 ms; one `fsync` took 1,386 ms at about 49 MB. No garbage-collection pause exceeded 50 ms (ext4, data=ordered).
- **The CTO's conclusion:** the CI stalls are disk-level, not compaction, and Option B covers them. Both came about 23–25 s into the run, which suggests a runner-disk effect (throttling once a burst allowance runs out, or ext4 flushing its internal journal). That is inference.
- **Compaction at 64 MiB, measured anyway** (N=32, the local disk):
  - It ran at call 35,648 (70.5 MB). The longest lock wait was 1,034 ms, likely its hold, and the slowest call 1.5 s. No call was refused.
  - With every `fsync` 20 ms slower: the slowest call was 1.5 s, with one 1.49 s `fsync`.
  - The sink rotated at the same moment.
  - **On the 19-18 board list (CTO):** a deployment past 64 MiB on a slower disk could see compaction plus a stall pass the 2 s durable wait, and calls refused. MC-5's option B (build the snapshot before taking the lock) is the likely fix.
- **The same run, SDK 1.x floor job:**
  - `catch-up.test.ts`, "I-worker: a write lock file in WAL mode is refused", got "its worker failed" instead of the WAL reason. **It's an ordering race, not a gap.** The worker posts its error text as a message, then sets the shared state to ERROR; the main thread wakes on the state, and if the message hasn't arrived it throws the generic text. The lock is refused either way; only the reason is lost. The fix in `src/journal/wait.ts` (19-08's) is assigned to its owner by the CTO.
  - LD-3, T-M9 and LD-4 failed silently again in two jobs, with the old test file (two spawns at once). This branch's version (one spawn, full diagnostics) wasn't on the phase branch yet.

**CI run 48572487318 (66638ac): all 12 jobs green, every durable cell PASS** against the CI limits (F = 0.3552 ms). G0′d − B1′: N=1 HL 1.622 ms (CI upper 1.849), N=32 11.096 ms (upper 11.623), limit 50.71. Gp′d − B1′: N=1 2.044 ms (upper 2.271), N=32 22.508 ms (upper 23.583), limit 150.71. No cell invalid, no call refused. The rows are in `19-LD-latency.md`, where Task 2's verify reads them.

**CI time.** These are estimates, to be confirmed by the first run.
- **`latency` job:** about 11 min today. The durable step adds about 20–30 min on `ubuntu-24.04`, from this machine's quick runs scaled by the runner's fsync (19-01: F = 0.188 ms):
  - per repetition, about 15 s each for G0′d and Gp′d at N=1, under 10 s at N=32, and about 20 s for the two copies' runs;
  - five one-busy-one-idle pairs at about 35 s a run;
  - four probe runs.
  
  The job stays well under its 90-minute timeout. Its structure, runner and the workflow's concurrency group are unchanged.
- **`core` job:** `test/latency-durable.test.ts` now spawns one harness run, and LD-4 runs in process. Here the file took **78 s** (03:57 UTC, an idle machine). It took 354 s with a spawned LD-4 stub run, and 775 s when that run stubbed both variants. On a runner, expect about a minute.

## Two-copy and one-busy-one-idle numbers (reported)

**The judged numbers** (`19-LD-latency.md` has every row):
- **Board machine (F = 7.2443 ms):** two-copy N=1 sits 0.77 ms over the one-copy line (16.255 against 15.489 ms), N=32 within it (13.546 against 16.489 ms). One-busy-one-idle: added p99 HL 5.302 ms, not starved, 0 calls refused.
- **CI (F = 0.3552 ms):** two-copy within the one-copy line at both N (3.113 and 13.265 ms against 50.71). One-busy-one-idle: added p99 HL 23.281 ms, not starved, 0 calls refused.

The local `--quick` runs before them (one repetition, 1,000 calls, 200-sample references, beside other engineers' loads; F about 8–10 ms on this WSL2 ext4 disk; they don't count):

| Quantity | N=1 | N=32 |
|---|---|---|
| two copies − one copy (G0′d), p99 | 7.4 / 15.0 ms | 3.4 / −2.7 ms |
| two copies − B1′, p99; one-copy line | 15.7 / 26.2 ms; 17.6 / 21.6 ms | 20.3 / 16.6 ms; 18.6 / 22.6 ms |
| lock-wait p99 (v1); ½F | 8.9 / 13.6 ms; 4.1 / 5.2 ms | 9.7 / 6.5 ms |
| handoff p99 (v2) | 0.48 / 0.44 ms | 0.93 / 3.12 ms |
| holders' hold p99 | 9.8 / 15.1 ms | 15.5 / 13.0 ms |

One-busy-one-idle (rep 0, two runs):
- the idle copy's p99 was 35 and 28 ms, beside 75 and 32 ms for the same caller in one busy copy;
- p99 overtakes were 1, the longest idle call 35 ms, and no call was refused;
- the holder's hold p99 was 14–15 ms.

A third quick run (the final gate chain, with heavier loads beside it) had F = 23 ms; its references were 16.3 and 29.8 ms, inflated by the loads. One idle-copy call there took 678 ms (the p99 of 20 calls is their longest), 651 ms over the one-copy caller's 26 ms. Its flushes' lock-wait p99 was 17.6 ms and overtakes p99 1, so the stall wasn't the lock. Nothing was refused, and it is within WB's 2,000 ms line. It is of a kind with MC-5's single unexplained 743 ms wait; these long single waits are what the reported cell is for.

## Carry answers

- **19-01 (T-M9 in CI).** The two-copy cell reports the p99 lock wait (v1's quantity) and handoff (v2's) against ½F, with I-worker, per N, with HL and CI over 15 repetitions. **Board machine:** the handoff is within ½F (0.553 and 0.919 ms against 3.622 ms) and the whole lock wait over it (8.317 and 6.938 ms), as T-M9 v1 found. **CI** (½F = 0.178 ms): both are over it (lock wait 1.691 and 7.209 ms, handoff 1.577 and 3.988 ms); on that fast disk a flush's own event-loop work outweighs the `fsync`.
- **19-07 (plan-gated N=32 borderline).** Gp′d − B1′ at N=32 is judged in every durable session. **The board's judged run:** HL 20.723 ms, CI upper 21.351, against 34.489 ms (F = 7.2443): PASS, 13.1 ms of margin. The tightest judged cell is G0′d N=32 instead, with 3.45 ms (CI upper 13.037 against 16.489).
- **19-08:**
  - **MC-5 baseline:** the one-busy-one-idle cell is MC-5's form through the latency harness, with WB's starvation rules reported per repetition.
  - **The worker-side `fsync` idea:** the holder's hold is reported against F. **Board machine:** two-copy N=32 hold p99 10.448 ms, 1.44 × F. **CI:** 8.451 ms, 23.8 × F, and the busy holder's 6.522 ms, 18.4 × F. The idea takes the part of a hold past the `fsync`, the holding copy's event loop, off the hold. On CI's fast disk that part is nearly the whole hold, so it would save up to about 8.1 ms per contended hold there (8.451 − 0.3552); on the board's disk up to about 3.2 ms (10.448 − 7.2443, 0.44 × F). **Recommendation:** decide in Phase 20, together with the journal's encoding CPU (carry items, below). Nothing here needs it sooner.
  - **The miss catch-up** (instrumented runs, local):
    - G0′d makes no read that misses (0 to 0.001 `get` stats per call);
    - Gp′d makes 4 per call, at 2.6–4.2 µs p50 and 15 µs p99 each, about 13–21 µs per call;
    - every flush adds 2 journal `stat`s (before and under the lock) and 1 of the quarantine folder.
    
    Against Gp′d's ms-scale p99 the miss catch-up is negligible here; CI will give the runner's figure, where a call costs well under 1 ms.
- **19-12 (FL-3 watch item).** FL-3 isn't in this harness. It runs in `journal-multi` under D-19-46, and nothing here changes it.
- **19-13 (no-plan N=32 with checkpoints).** Checkpoints run in every durable run (the default sink and its timers), so G0′d N=32 is measured with them in CI and in the quick check.
- **FIX-noplan.** G0′ (role-only, no journal) is unchanged and still runs in the gated step. G0′d is the role-only deployment that opts into evidence with a journal (D-19-04).

## Carry items (for later phases)

- **CI's event-loop readings (`eldMaxMs`, reported, never judged).** CI run 48572487318: no durable run stalled. G0′d read 13.1–18.3 ms at N=1 and 21.4–33.0 ms at N=32; Gp′d 12.6–22.2 ms and **35.3–53.7 ms**. B1′ takes no sample (at L1 it never yields). The board machine's highest was 38.5 ms (Gp′d N=32). The monitor ticks every 10 ms, so Gp′d at N=32 holds the event loop for up to about 44 ms at a time on CI. Watch the field in CI: a stall now stands far above these readings (the old client's stalls read 470–840 ms).
- **Journal encoding CPU, a Phase 20/22 optimisation target.** With a zero-cost `fsync`, G0′d still adds about **7 ms** of p99 over B1′ at N=32 (12.93 against 5.92 ms; the independent review, Stage 1). That is the journal's synchronous work per wave of 32 calls: canonical encoding, validation, SHA-384 and HMAC, and the garbage it makes (`src/journal/format.ts`, `file-store.ts`, `chain.ts`, `reserve.ts`). It is the cell with the least margin on the board's machine: G0′d N=32, 3.45 ms under 2 ms + 2F. Cheaper encoding, or moving it off the event loop, would widen that, and it bears on 19-08's worker-side `fsync` idea above.

## CTO decisions (2026-12-10)

1. **The two-copy rows are reported, never PASS** (D-19-45): accepted. D-19-45 is the board decision Task 2's acceptance allows, and `19-LD-latency.md` records it.
2. **F as the median of the references before and after the session:** accepted. It follows ADR-002 §3 and T-M9.
3. **LD-4's stub at the run's limit plus 3 ms:** accepted, on G0′d only, provided the self-test still shows a miss is caught on both variants' path. Gp′d's harness path differs only in its builder, `makeGatedDurable`; the stub wiring (`durableDeployment`) and the verdict path are the same code. So Gp′d keeps a minimal check in process: the stub reaches every Gp′d call, and a Gp′d miss alone exits 1. The test file went from 775 s to 354 s here.
4. **Refused calls in the copies cells are counted, not fatal:** accepted. The count is in each copies run's line, a "Refused calls" column in both copies tables, the summary lines, the report and `19-LD-latency.md`. An unexplained refusal still aborts.
5. **The one-busy-one-idle cell at five repetitions:** accepted.
6. **After CI run 48464653298:**
   - **Option B, approved:** a durable run the gate refuses for a durable wait past the timeout, which its journal confirms, makes its cell **invalid: environment**. The cell is never PASS and never a latency FAIL. The session finishes the other cells, and the job exits non-zero: 4 when that is the only problem, 1 beside a FAIL. No board decision was needed, since it loosens nothing.
   - **Option A, a redo, was not approved:** it would change how the board method treats failed runs. If Option B shows stalls are frequent, the CTO takes Option A to the board with the data.
   - **Option D:** the CTO's next push reruns CI.
   - **Failed runs print their journal:** flushes, flush p99 and maximum, longest lock wait, durable-wait p99, durable timeouts, and the refused call with its time.
   - **LD-4** runs in process on a stubbed journal.
   - **LD-3 and T-M9** run one spawned run, alone. They skip only on a journal-confirmed refusal, and show everything otherwise.

## Deviations

1. **The two-copy cell is reported, never judged** (D-19-45; CTO decision 1), where the plan's text and Task 2's verify judge it against the one-copy line. Its rows read "reported (D-19-45): within / over the one-copy line", never PASS or FAIL, so Task 2's two-copy greps won't match. Task 2's acceptance allows "a board decision recorded in 19-LD-latency.md", and the file records it.
2. **LD-4's stub** adds the run's limit plus 3 ms to every journal `fsync` of G0′d, not a flat 3 ms (CTO decision 3). On this disk a flat 3 ms can't exceed a board limit of 1 ms + 2 × 8–10 ms, so the self-test would pass here and fail only in CI. The stub's delay comes from the session's first reference. Gp′d is checked in process.
3. **F's rule:** the median of the before and after references (their mean), following ADR-002 §3 and T-M9 §7 (CTO decision 2). The plan names both references but no rule.
4. **The one-busy-one-idle cell runs in repetitions 0, 3, 6, 9 and 12** (CTO decision 5), with T-M9's registered 300 calls at 100 ms, to bound CI time (each run lasts 30 s or more). With five repetitions its added p99 has an HL estimate and no CI.
5. **The copies cells use G0′d (W1)**, as T-M9's WA and WB did. A plan-gated two-copy cell would also measure cross-copy conflicts on shared caps (19-01's WD: 2–95 ms), and isn't run.
6. **Refused calls in the copies cells** (a durable wait past 2,000 ms, D-19-11; CTO decision 4) are counted, reported and kept in the samples rather than fatal, so a stall under contention (19-17: 2.8 s in CI) can't turn a reported cell into a gate. A refusal the journal's `durableTimeouts` doesn't account for still aborts the session. In judged single-copy runs, any refusal aborts the run, as in every other mode.
7. **The miss catch-up probe** wraps `fs.statSync` in the instrumented child instead of a `src/` seam, and runs after the repetitions, never paired. A stub run (LD-4) skips it.
8. **`--no-copies`** was added so LD-4's self-test doesn't spend minutes on reported cells.
9. **"Write the first CI run into 19-LD-latency.md"** waited for the CTO's push; run 48572487318's rows are recorded there.
10. **Commit types follow the brief** (`test`, `ci`, `docs`); the plan said `feat` and `test`.
11. **`npx` stays for the spawned run.** The CTO suggested `node --import tsx` from the local `node_modules`, but tsx isn't installed locally (it isn't a dependency). Adding it as a dev dependency is the board's call, so the spawns run one at a time and capture everything instead. If the floor job's silent exit returns, its cause will show.
12. **Judged durable runs set one seam:** `JournalIo.flushStamps`, keeping the longest flush and lock wait with two comparisons per flush. A failed run reports them (CTO decision 6). Before, judged runs set no seam.
13. **The stub delays only the journal file's `fsync`**, not the startup probe's or the directory's. That is "every durable commit" exactly, and it keeps a stub over 2 s from slowing each startup by a minute. It's the same technique 19-17's copy runner uses.

## For the CTO, and the board

**Task 2 is done.** The CTO pushed the phase branch, and CI run 48572487318 on 66638ac passed every job. The board ran its judged durable run on its machine on the same commit, under the judged-run marker, and it passed. Both are recorded in `19-LD-latency.md`, and the board's report is kept in `19-16-reports/board-machine.json`. The run on c69053a, which failed, is recorded there as superseded, with its cause.

**Later work for 19-16, outside `feature/19-16-latency`:** two prepared branches for the board's choice of benchmark client. `prep/19-harness-client-process` (option a, the client in its own process; not adopted, kept for the record). `prep/19-harness-client-nosignal` (the no-signal client, adopted by the board and merged at 66638ac, with the independent review's changes and the T-M9 rounding fix). This summary's last update and the records above are `docs(19-16)` commits on `feat/19-sealed-journal` after 66638ac.

## ADR change log (D-19-37; for the phase gate, not edited here)

- **ADR-002 §3 step 3, as built:**
  - CI measures fsync_p99 on its runner as the median of two 1,000-sample references, one before and one after the session, in the session's directory;
  - durable cells are full length;
  - the check is Q4 (a): each Phase 18 limit plus 2F, against the runners' ceilings in CI and the judged limits on the board's machine;
  - a quick run or a short reference never gives a judged verdict.
- **ADR-002 §3 "Several copies":** the two-copy cell is in the CI latency job, reported and not judged (D-19-45). It shows the cost of the second busy copy, both copies against B1′ beside the one-copy line, and T-M9's lock-wait and handoff against ½F.

## Gates

**The final gates, for Option B** (Node 22.23.3, the tree as committed). The board was running real-client cases on this machine, so the chain ran in parts.

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test` | pass |
| `vitest run test/latency-durable.test.ts`, 5 times in a row (04:00–04:06 UTC) | 21 of 21 each time, about 70 s a run |
| `npm run test:coverage` (04:15 UTC) | 94 files, **4,032 tests passed, 99.52% statements** (14,446 / 14,515) |
| `latency-v2.ts --durable --quick` (04:17 UTC) | exit 0; no invalid cell, no refused call; numbers not judged (a quick run) |
| Option B end to end: `--durable --quick --no-copies --stub-beyond-limit-ms 2500` | exit 4; G0′d N=1 and N=32 invalid: environment, each with its journal line; Gp′d judged as usual |
| `npm run check:invisible`; `cmp README.md docs/docs.md` | 554 files clean; pass |
| Privacy (private terms in tracked files and commit messages), no absolute local paths, code-point scan | clean |

**Earlier chains,** before Option B, each passed whole with no rerun:
- at 75ae27e (01:17–01:48 UTC);
- after merging ae98ede (02:03–02:35 UTC);
- with CTO decisions 3 and 4 (02:44–03:03 UTC). That one included `test:multi` (43 passed, 1 skipped), oidc coverage (416, 100%), ph2-timing PASS, rc18 90/0 and `--gated --quick`. None of those touch the files Option B changed.

**Before each commit:**
- the private-terms check, over every tracked file and over the commit messages;
- no absolute local paths in the plan's files, nor in the harness's output, which is path-guarded;
- a code-point scan of every added line: only the visible typography the harness files already use (box rules, prime, minus, §, ×, ½, µ, ≤, en dash, curly apostrophe), no invisible or BiDi characters;
- nothing under `src/` changed;
- the workflow parses as YAML.

## Commits (`feature/19-16-latency`, not pushed)

| Commit | Change |
|---|---|
| `75ae27e` merge | `feat/19-sealed-journal` at 85b854e (19-15, FL-3 under D-19-46) |
| `3c478f5` merge | `feat/19-sealed-journal` at ae98ede (test-only fixes, 19-17's findings, MC-5) |
| `10a78ea` test | the durable mode, G0′d and Gp′d, the copies cells, the miss catch-up probe |
| `5c2a2bf` test | LD-1 to LD-4 and T-M9 |
| `0e209b3` ci | the durable step in the `latency` job |
| `b9bbce0` docs | `19-LD-latency.md` |
| `f23c943` docs | this summary, first version |
| `07d90d3` test | CTO decisions 3 and 4: LD-4 stubs G0′d only, Gp′d checked in process; refused calls in every copies output |
| `e4d8e5b` docs | `19-LD-latency.md`: the CTO decisions, LD-4 on G0′d, the refused-calls column |

| `a1fe24c` docs | this summary with the CTO's decisions 1 to 5 |
| `516e7b6` test | Option B: a refused durable run makes its cell invalid: environment; failed runs print their journal; LD-4 in process; LD-3 one spawn with full diagnostics |
| `546d756` docs | `19-LD-latency.md`: the two CI stalls, Option B, the compaction measurements |

This summary's update, recording decision 6 and the two CI runs, is the last commit.
