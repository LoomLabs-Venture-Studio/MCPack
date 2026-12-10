---
phase: 19-sealed-policy-shared-journal-evidence
plan: 16
status: Task 1 complete; Task 2 at its checkpoint (the CI rows need a push; the board-machine quick check needs an idle machine)
requirements:
  - REQ-v2-latency-durable-ci
---

# 19-16 Summary: durable latency in CI, with a two-copy cell

## Outcome

- **The durable path is measured by the board's method and blocks in CI.** `latency-v2.ts --durable` runs B1′, G0′d and Gp′d through the file store at N=1 and N=32: process per run, alternating order, 15 paired repetitions, full-length runs, against each Phase 18 limit plus 2 × the session's fsync_p99 (Q4 (a), D-19-08). The CI `latency` job runs it with `--limits ci` after the unchanged gated step.
- **The two-copy and one-busy-one-idle cells are reported, never judged** (D-19-45). They carry T-M9's CI confirmation, the holder's hold for 19-08's worker-side `fsync` idea, and, in a separate instrumented run, 19-08's miss catch-up.
- **Task 2 is at its checkpoint.** No CI run exists yet, because 19-16 pushes nothing. The board-machine "quick check" (a full board-profile pass, about 2 hours here) needs an idle machine. Nothing was judged locally: every local run was `--quick`, beside other engineers' work.
- **No limit, statistic or judged method changed.** `stats.ts`, `BOARD_LIMITS`, `CI_LIMITS`, the default, wrap and gated modes and their children behave as before. No `src/` change, no dependency, no environment variable.

## What was built

| File | Change |
|---|---|
| `test/harness/latency-v2.ts` | `--durable` mode (`durableMain`): the session directory and its `statfs` refusal; fsync references before and after; process-per-run singles, copies runs and the instrumented probe runs; verdicts; the JSON report (path-guarded); rows for 19-LD-latency.md; summary lines. Options: `--durable`, `--dir D`, `--no-copies`, `--stub-beyond-limit-ms N`; `--reps` and `--limits` now also with `--durable`. `runChild` takes an optional kill timeout and hands durable mode the raw child output, read with its own checks. |
| `test/harness/latency-v2-run.ts` | The durable child (G0′d, or Gp′d through a dynamic import, so the other modes' children load nothing new); the clock drift per run (opt-in with `clock: true`; on for every durable run); the miss catch-up probe (wraps `fs.statSync` through `syncBuiltinESMExports`, counts and times the journal's `stat` calls by caller from the stack). |
| `test/harness/latency-variants.ts` | G0′d (`makeDurableNoPlan`), through `createMCPackServer`'s own path; the shared durable pieces (manifest writer, random keys and their text form, LD-4's slow-`fsync` `RawFs`, the journal seams); `RunClock`; `DurableRunSpec`. |
| `test/harness/latency-gated.ts` | Gp′d (`makeGatedDurable`: the rulebook sealed in the manifest); the plan declaration factored into `declarePlan`, which Gp′ and Gp′d share (Gp′'s `call` closure is unchanged); durable limits, judgeability, verdicts and exit code; LD-4's stub delay. |
| `test/harness/latency-copies.ts` | New. The session's run order; the copy child (warm, measure and stop over stdin, like 19-01's copies; flush stamps on `process.hrtime`); the two-process orchestration; the analysis with 19-01's handoff and overtake definitions; the two cells' summaries; the directory refusal; the refused-call check. |
| `test/harness/fsync-reference.ts` | `QUICK_REFERENCE_SAMPLES` (200) and `sessionFsyncP99` (the median of the references' p99s). The measurement itself is unchanged. |
| `test/latency-durable.test.ts` | New: LD-1 to LD-4 and T-M9 (16 tests). |
| `.github/workflows/ci.yml` | `latency` job: one more step, `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits ci`, and its comment. |
| `19-LD-latency.md` | New: the method, the limits, the cells, the CI table (pending its first run), the quick check (pending), and the D-19-45 note on Task 2's verify. |

**How the variants are built.** G0′d and Gp′d are G0′ and Gp′ with `config.journal` (a fresh folder per run), a manifest and fresh deployment keys. Everything else is the product's defaults: the startup fsync probe, the 2,000 ms durable-wait timeout, the default evidence sink, and the default write lock, I-worker. They go through `assemble`, `startAssembled` and `servingSurface`, exactly what `createMCPackServer` does, so LD-4's stub and the copies' flush stamps can use `JournalIo`, which tests already use. Judged runs set no seam at all.

## Tests (LD-1 to LD-4, T-M9)

- **LD-1:** the limit is the Phase 18 limit plus 2F for every variant, N and profile (and Q4's worked example: F = 2 ms gives 6 and 24 ms at N=32). The verdict uses the CI upper bound, both variants block, and F is the median of the references.
- **LD-2:** a quick run, fewer than 1,000 samples, or a missing reference is "not judged" and never PASS; a full run in that state exits 1. Directories on tmpfs, 9p, overlayfs, NFS and CIFS are refused (injected `statfs`), and end to end the harness refuses `--dir /dev/shm` before any run.
- **LD-3:** the run order; two processes' flushes on one clock (lock wait, hold, handoff, overtakes); the two-copy and one-busy-one-idle summaries; refused calls; and a spawned quick run that starts two copies on one journal (two writer numbers) and reports lock wait and added p99.
- **LD-4:** a spawned `--quick --reps 6 --no-copies --stub-beyond-limit-ms 3 --limits board` run exits 1, with N=1 FAIL for both variants.
- **T-M9:** the two-copy cell reports lock-wait p99 and handoff against ½F with I-worker.

## CI numbers per cell

**Pending: no CI run yet.** The branch isn't pushed. The first run's rows go into `19-LD-latency.md`, and Task 2's verify reads them.

**CI time.** These are estimates, to be confirmed by the first run.
- **`latency` job:** about 11 min today. The durable step adds about 20–30 min on `ubuntu-24.04`, from this machine's quick runs scaled by the runner's fsync (19-01: F = 0.188 ms):
  - per repetition, about 15 s each for G0′d and Gp′d at N=1, under 10 s at N=32, and about 20 s for the two copies' runs;
  - five one-busy-one-idle pairs at about 35 s a run;
  - four probe runs.
  
  The job stays well under its 90-minute timeout. Its structure, runner and the workflow's concurrency group are unchanged.
- **`core` job:** `test/latency-durable.test.ts` spawns two harness runs in parallel, about 2–4 min on a runner. Here, beside other engineers' loads, the file took 775 s: LD-4's twelve stubbed N=1 runs wait about 25 ms per `fsync` on this disk.

## Two-copy and one-busy-one-idle numbers (reported)

**CI and board-machine numbers: pending.** Local `--quick` runs only (one repetition, 1,000 calls, 200-sample references, beside other engineers' loads; F about 8–10 ms on this WSL2 ext4 disk; they don't count):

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

- **19-01 (T-M9 in CI).** The two-copy cell reports the p99 lock wait (v1's quantity) and handoff (v2's) against ½F, with I-worker, per N, with HL and CI over 15 repetitions. Locally the handoff stays well under ½F (0.4–3.1 ms), and the whole lock wait is over it, as T-M9 v1 found. The CI numbers will show linux-ci, where ½F is about 0.09 ms.
- **19-07 (plan-gated N=32 borderline).** Gp′d − B1′ at N=32 is judged in every durable session. In three local quick runs it was 24–32 ms against board lines of 36.6–66.1 ms (F 8–23 ms), one repetition each, with other loads running: not evidence. The line moves with F, which on this disk varied about 3× between sessions under load. 19-18's judged run decides; the quick check is the next look.
- **19-08:**
  - **MC-5 baseline:** the one-busy-one-idle cell is MC-5's form through the latency harness, with WB's starvation rules reported per repetition.
  - **The worker-side `fsync` idea:** the holder's hold is reported against F. Locally, hold p99 was 1.3–1.9 × F in two quick runs (two-copy N=32, busy holder), and 0.76 × F in a third whose F was inflated by other loads. All are well below MC-5's 3× (47–51 against 13–17 ms). If CI shows a similar ratio on its fast disk (F = 0.19 ms, where the event loop dominates), the idea has room there; on this disk it would save at most about 0.3–0.9 × F per contended hold. **Recommendation:** decide in Phase 20 from the CI and quick-check ratios. Nothing here needs it sooner.
  - **The miss catch-up** (instrumented runs, local):
    - G0′d makes no read that misses (0 to 0.001 `get` stats per call);
    - Gp′d makes 4 per call, at 2.6–4.2 µs p50 and 15 µs p99 each, about 13–21 µs per call;
    - every flush adds 2 journal `stat`s (before and under the lock) and 1 of the quarantine folder.
    
    Against Gp′d's ms-scale p99 the miss catch-up is negligible here; CI will give the runner's figure, where a call costs well under 1 ms.
- **19-12 (FL-3 watch item).** FL-3 isn't in this harness. It runs in `journal-multi` under D-19-46, and nothing here changes it.
- **19-13 (no-plan N=32 with checkpoints).** Checkpoints run in every durable run (the default sink and its timers), so G0′d N=32 is measured with them in CI and in the quick check.
- **FIX-noplan.** G0′ (role-only, no journal) is unchanged and still runs in the gated step. G0′d is the role-only deployment that opts into evidence with a journal (D-19-04).

## Deviations

1. **The two-copy cell is reported, never judged** (D-19-45), where the plan's text and Task 2's verify judge it against the one-copy line. Its rows read "reported (D-19-45): within / over the one-copy line", never PASS or FAIL, so Task 2's two-copy greps won't match. Task 2's acceptance allows "a board decision recorded in 19-LD-latency.md", and the file records it.
2. **LD-4's stub** adds the run's limit plus 3 ms to every journal `fsync`, not a flat 3 ms. On this disk a flat 3 ms can't exceed a board limit of 1 ms + 2 × 8–10 ms, so the self-test would pass here and fail only in CI. The stub's delay comes from the session's first reference.
3. **F's rule:** the median of the before and after references (their mean), following ADR-002 §3 and T-M9 §7. The plan names both references but no rule. **For the CTO to confirm.**
4. **The one-busy-one-idle cell runs in repetitions 0, 3, 6, 9 and 12**, with T-M9's registered 300 calls at 100 ms, to bound CI time (each run lasts 30 s or more). With five repetitions its added p99 has an HL estimate and no CI.
5. **The copies cells use G0′d (W1)**, as T-M9's WA and WB did. A plan-gated two-copy cell would also measure cross-copy conflicts on shared caps (19-01's WD: 2–95 ms), and isn't run.
6. **Refused calls in the copies cells** (a durable wait past 2,000 ms, D-19-11) are counted, reported and kept in the samples rather than fatal, so a stall under contention (19-17: 2.8 s in CI) can't turn a reported cell into a gate. A refusal the journal's `durableTimeouts` doesn't account for still aborts the session. In judged single-copy runs, any refusal aborts the run, as in every other mode.
7. **The miss catch-up probe** wraps `fs.statSync` in the instrumented child instead of a `src/` seam, and runs after the repetitions, never paired. A stub run (LD-4) skips it.
8. **`--no-copies`** was added so LD-4's self-test doesn't spend minutes on reported cells.
9. **"Write the first CI run into 19-LD-latency.md"** waits for a push.
10. **Commit types follow the brief** (`test`, `ci`, `docs`); the plan said `feat` and `test`.

## For the CTO, and the board

- **The checkpoint (Task 2).** Two things need you:
  - **CI verdict rows:** a push of this branch, or of the phase branch after merging it, starts the `latency` job. If a judged durable cell misses, I stop and report the numbers.
  - **The board-machine quick check:** `--durable --reps 15 --limits board` on Node 22.23.3, under `~/wt/.mcpack-judged-run`, with the machine idle and load under 1.5. About 2 hours here. When should it run? Other engineers are active.
- **F's rule** (deviation 3) and **LD-4's stub** (deviation 2) are method choices for the durable mode, made in code and stated in `19-LD-latency.md`. Neither changes a Phase 18 limit or the statistic.
- **The `core` job's time.** If the 2–4 minutes LD-4 and LD-3 add there are too many, LD-4 could stub only G0′d (halving it).

## ADR change log (D-19-37; for the phase gate, not edited here)

- **ADR-002 §3 step 3, as built:**
  - CI measures fsync_p99 on its runner as the median of two 1,000-sample references, one before and one after the session, in the session's directory;
  - durable cells are full length;
  - the check is Q4 (a): each Phase 18 limit plus 2F, against the runners' ceilings in CI and the judged limits on the board's machine;
  - a quick run or a short reference never gives a judged verdict.
- **ADR-002 §3 "Several copies":** the two-copy cell is in the CI latency job, reported and not judged (D-19-45). It shows the cost of the second busy copy, both copies against B1′ beside the one-copy line, and T-M9's lock-wait and handoff against ½F.

## Gates

**The final chain:** Node 22.23.3, one `&&` chain, after merging ae98ede. It ran 02:03–02:35 UTC, printed `GATES-OK` and exited 0. Nothing was rerun: ph2-timing and the latency quick run passed on their first try, with the F-1 fix and the MC-5 work running beside them.

| Gate | Result |
|---|---|
| The plan's verify (typecheck, `typecheck:test`, build, `vitest run test/latency-durable.test.ts`, coverage, oidc, `--durable --quick`, the `--durable` grep in ci.yml, the LD-1 … LD-4 and T-M9 greps) | pass; the LD file 16 of 16 |
| `npm run test:coverage` | 94 files, **4,027 tests passed, 99.52% statements** (14,446 / 14,515) |
| oidc `test:coverage` | 416 passed, 100% statements (unchanged) |
| `latency-v2.ts --durable --quick` | exit 0, not judged (quick); numbers above |
| `cmp README.md docs/docs.md`; `npm run check:invisible` | pass |
| `npm run test:multi` | 13 files, 43 passed, 1 skipped (T-D1's full volume: no loop mount here) |
| `npx tsx test/harness/ph2-timing.ts` | PASS (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged. Gp′ − B1′ HL: N=1 0.804 ms, N=32 27.1 ms. G0′ − B1′: 0.253 ms, 1.299 ms |

An earlier full chain, at 75ae27e before ae98ede and the refused-calls change, also passed whole (01:17–01:48 UTC: 4,026 tests, 99.51%).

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

This summary is the last commit.
