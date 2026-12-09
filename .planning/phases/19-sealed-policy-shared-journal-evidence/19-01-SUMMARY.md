---
phase: 19-sealed-policy-shared-journal-evidence
plan: 01
status: complete; stops for the board (Q10, D-19-40)
requirements: []
---

# 19-01 Summary: T-M9, the lock-handoff decision test

## Outcome

**`Decision: board (Q10)`.** 19-08 can't start until the board decides Q10.
- **v2, the deciding rule** (Amendment 1, the board's option A): no wait strategy that needs no dependency passes on both required platforms.
  - I-worker passes on the board machine.
  - Every strategy fails on linux-ci, where the line is half of a 0.188 ms fsync_p99.
- **Q10 option 1 doesn't apply.** It was pre-authorized only for a handoff p99 under 1 ms. On linux-ci the best upper bounds are 2.968 ms (I-worker, WA) and 1.263 ms (I-bell, WB).
- **v1, reported only:** also board (Q10), row 3.
- **Sensitivity check** (the CTO's rule, set before any result): dropping the board machine's disturbed repetition 0 changes no verdict and no decision.

The full record is in `19-TM9-lock-handoff.md`: the rule, Amendment 1, the Results, every row and the estimates.

## The registered rules

**v1:** commit c233345, before any measured run.
- **Variants:** B, I-poll, I-spin, I-bell, I-worker and II.
- **Workloads:** WU1, WU2, WA (2 × 16), WB (32 busy, plus one call every 100 ms), WC (4 × 8), WD and WD-d.
- **Statistics:** 15 paired repetitions; a Hodges–Lehmann estimate with an exact Wilcoxon 95% interval; PASS on the interval's upper bound.
- **Verdict lines:**
  - WA passes when the p99 lock wait, from flush-ready, is at most half of fsync_p99.
  - WB passes when copy B's added p99 is at most 1 × fsync_p99, with no starvation: p99 overtakes at most 1, and no call over 2,000 ms.
- **Decision table:** 19-RESEARCH §4.6.
- **Platforms:** Linux CI and the board machine required; macOS once.

**Amendment 1 (v2):** commit 8f70501, after the first stop and before any judged run.
- **What it measures:** the handoff delay. For each flush whose copy waited through another copy's release, it is the acquisition minus the first such release, so overtaking holds count.
- **Line, statistics and selection:** the same line (half of fsync_p99) on WA and on WB, with v1's statistics, selection and tie-break.
- **Fallback:** D-19-40, with option 1 pre-authorized below 1 ms.
- **Why v1 can't decide:** v1's lock wait includes the other copy's in-flight hold. ADR-002 §3 already budgets that wait, and it fails every strategy, even a perfect lock.
- **Disclosure** (A1.2): v2 was written after two unofficial quick runs. For I-bell and I-worker they showed a handoff of 0.2–0.5 ms, a v1 line of about 4 ms and a total wait of about 7 ms.

## Results

Each cell is the upper bound of the p99 handoff delay in ms, then the verdict. The lines (half of F) are 3.896 ms on the board machine, 0.094 ms on linux-ci and 0.622 ms on macOS.

| Variant | board-machine WA-v2 | board-machine WB-v2 | linux-ci WA-v2 | linux-ci WB-v2 | macos WA-v2 | macos WB-v2 |
|---|---|---|---|---|---|---|
| I-poll | 256.94 FAIL | 148.70 FAIL | 29.93 FAIL | 21.99 FAIL | 77.21 FAIL | 75.46 FAIL |
| I-spin | 203.78 FAIL | 112.45 FAIL | 26.24 FAIL | 22.15 FAIL | 62.65 FAIL | 59.15 FAIL |
| I-bell | 3.44 PASS | 8.03 FAIL | 3.75 FAIL | 1.26 FAIL | 7.47 FAIL | 4.96 FAIL |
| I-worker | 0.73 PASS | 3.78 PASS | 2.97 FAIL | 1.46 FAIL | 9.05 FAIL | 7.39 FAIL |

**v1 (reported):**
- Every variant fails WA and WB on every platform.
- (ii) meets its budget on the board machine (11.49 ≤ 16.59 ms) and misses on linux-ci (1.82 against 1.375 ms) and on macOS (7.95 against 3.49 ms).

**The sessions:**

| Platform | Time (UTC, 2026-12-09) | Where | Commit | F (ms) | Runs |
|---|---|---|---|---|---|
| board-machine | 17:10:16–19:37:21 | WSL2 ext4 virtual disk, Node 22.23.3, under the judged-run marker | d100f21 | 7.793 | 365, none incomplete |
| linux-ci | 17:09–18:26 | run 48358130374 | d100f21 | 0.188 | 365, none incomplete |
| macos | 17:12–18:41 | run 48358582847, `macos-15` | 410f587 | 1.245 | 365, none incomplete |

## For the board: Q10 (D-19-40)

I don't choose between these options. The CTO's recommended order is (1), then (2).

### (1) Accept a measured absolute line

The measured p99 handoff (upper bounds, ms):

| Variant | board-machine WA / WB | linux-ci WA / WB | macos WA / WB |
|---|---|---|---|
| I-worker | 0.73 / 3.78 | 2.97 / 1.46 | 9.05 / 7.39 |
| I-bell | 3.44 / 8.03 | 3.75 / 1.26 | 7.47 / 4.96 |

- **The line it would take:** a line both required platforms meet is about 4 ms (I-worker: 3.78 on the board machine's WB and 2.97 on linux-ci's WA).
- **Against the budget:** on linux-ci that is more than the whole durable budget, 1 ms + 2 × F = 1.375 ms.
- **End to end at WA** (two busy copies against one copy with 32 workers, added p99):
  - linux-ci: I-worker 1.73 [1.06, 2.38] ms and I-bell 1.93 [1.52, 2.55] ms;
  - board machine: about 5 ms, within its 16.6 ms budget.

### (2) An optional native blocking-lock addon

This was not measured. Two caveats:
- **Fairness.** An `fcntl` `F_SETLKW` waiter is woken without FIFO order, so a saturated holder can still take the lock back. Fairness would need its own test.
- **The event loop.** On linux-ci, most of the handoff looks like event-loop delay in the waiting copy (*inference*): a 4-vCPU runner with two copies of 16 workers at L1. I-worker already waits off the main thread and still measures 2.7 ms.

### (3) Thin relays, (ii)

II's end-to-end added p99 at WA, against the one-copy baseline:

| Platform | Added p99 (ms) | Budget, 1 ms + 2 × F (ms) | Result |
|---|---|---|---|
| linux-ci | 1.41 [1.06, 1.82] | 1.375 | Misses, narrowly |
| board-machine | 5.07 [3.35, 11.49] | 16.59 | Meets |
| macos | 5.27 [2.26, 7.94] | 3.49 | Misses |

- **What (ii) avoids:** it has no cross-copy compare-and-set conflicts and no overtakes.
- **What it costs** (ADR-001 §4.7): a long-lived process the client doesn't manage, and a new local socket.
- **Compared with (i):** at WA on linux-ci, the best variants of (i) and (ii) cost about the same end to end, and their intervals overlap.

## How the judged runs were conducted

**The CTO's decisions**, both received between 17:36 and 17:40 UTC, while the board-machine session was in repetitions 1–2 and before any result was known:
- **Keep the machine quiet:** one monitor, re-armed only when it expires.
- **Treat the disturbed repetition 0 by a sensitivity check:**
  1. compute as registered, on all 15 repetitions;
  2. compute again without the board machine's repetition 0;
  3. if the verdicts and the chosen variant agree, the registered result stands;
  4. otherwise rerun the local session, and the rerun decides.
- **When the first verdicts came:** the board-machine session printed them at 19:37:21. The CI sessions finished at 18:26 and 18:41, and I read their verdicts after 19:37.

**Conditions:**
- **Marker:** `~/wt/.mcpack-judged-run` was created before the session and removed at 19:37:21 by a `trap`.
- **Idle check at the start:** 1-minute load 0.30, and no other vitest or tsx process. Node v22.23.3, commit d100f21, clean tree.
- **Load at the end:** 2.23. That is the harness's own copies; every repetition's pre-run median was 1.81–2.13.

**My tool activity that overlapped judged runs.** Run times are reconstructed from the fsync references' wall-clock stamps. Each run's duration is on WSL2's monotonic clock, 10.8% fast, so the times are approximate.

| Time (UTC) | Activity | Runs overlapped |
|---|---|---|
| 17:10:16–17:14 | A grep loop waiting for the start; `gh` status and annotation calls; the workflow edit; a Docker actionlint container for a few seconds at about 17:11; `git commit` and `git push` at 17:11:41; a `gh api` poll every 15 s until about 17:14 | All 12 of repetition 0's judged runs: WA at about 17:10:22–17:10:49, WB at about 17:10:49–17:13:46 |
| 17:14–17:31 | A grep poll of the session log every 10 s, plus a duplicate loop for about 3 minutes | Repetition 0's reported cells |
| 17:31–17:33 | Two log reads, `date` and loadavg, and two `gh api` calls at 17:32:52 | The end of repetition 0's reported cells, and repetition 1's first run, WB II (17:32:34–17:33:04). No verdict uses that run: (ii) is judged on WA, and v2 judges only (i) |
| 17:40–19:37 | Only the monitor's re-arms at each 30-minute expiry (about 17:40, 18:10, 18:41 and 19:11) and its event deliveries | None beyond those re-arms |

**Pre-run loads, and whether the runs stand:**
- Repetition 0's judged runs started at loads of 0.44–1.82 (median 1.19). That is lower than any other repetition's median (1.81–2.13), because the harness's own load was still ramping up.
- The registration has no per-run load exclusion, so the runs stand.
- The sensitivity check agrees: every verdict is unchanged without repetition 0.
  - The v2 bounds that moved most: I-worker WB 3.784 → 1.493 ms and WA 0.733 → 0.672 ms; I-bell WA 3.435 → 3.084 ms.
  - Command: `run.ts --combine … --drop-reps board-machine=0`.
- So the registered result stands, and both computations are in Results.

## Harness

Commits dadce01, 2577aaf and 1ca29a8. Nothing in `src/` changes, and there are no new dependencies.

- **`test/harness/lock-handoff/writer.ts`:** the shared journal writer, the seed of 19-07, which copies it.
  - One ordered queue and one flush in flight.
  - Catch-up checks headers, checksums and sequence continuity.
  - Compare-and-set for WD; the batch format of 19-FORMAT-DRAFT §2.1; the two-level hash.
  - One positional write, then `fsync`. Deferred records ride the next flush or a 20 ms idle timer.
  - W1's four records; the per-person turn and call site; the journal checker.
- **`strategies.ts`:** the `node:sqlite` write lock, with one connection per copy and `busy_timeout = 0`.
  - I-poll, I-spin, I-bell (doorbell file and `fs.watch`) and I-worker (a worker thread with `Atomics.wait`, and `waitAsync` on the main thread).
  - B's absent lock, and II's lifetime lock.
- **`relay.ts`:** variant II. Length-framed JSON over a Unix socket in a 0700 directory, an SDK transport over it, and the commit-loop protocol.
- **`copy.ts`:** one copy, or the gate, as its own process, at L1 or at the commit-loop layer.
- **`run.ts`:** the matrix and the session checks.
  - **The run:** process per run, alternating order, and the fsync references.
  - **Refusals:** `statfs` refusals, and for judged platforms the Node, clean-tree and idle checks.
  - **After every run:** journal, hold-overlap and `busy_timeout` checks.
  - **Output:** a report with no paths; both rules' verdicts and rows.
  - **Options:** `--quick`, `--self-check`, `--combine` and `--drop-reps` (analysis only).
- **`rule.ts`:** v1's verdicts and decision table, plus v2's `judgeHandoff` and `decideV2`.
- **`test/harness/fsync-reference.ts`:** the single-writer fsync reference.
- **`.github/workflows/lock-handoff.yml`:** manual dispatch only, on `ubuntu-24.04` and `macos-15`, with Node 22.23.3. It uploads the report.
- **`test/lock-handoff.test.ts`:** 31 tests, covering TM9-1 to TM9-5 and v2.

## Deviations

1. **The v1 rule couldn't decide** (A1.1). The board chose option A, and Amendment 1 registered v2. v1 is unchanged and reported.
2. **WB copy B made 300 measured calls, not 5,000.** This was registered in v1 §5: 5,000 at 100 ms would take about 12 hours per session.
3. **macOS ran on `macos-15`.** GitHub refused `macos-14` ("The configuration 'macos-14-arm64-us-default' is not supported"). The macOS session ran at 410f587, which differs from d100f21 only in the workflow file. macOS is reported, not judged.
4. **The CI sessions ran on a temporary push trigger** (A1.7, at the CTO's instruction).
   - The branch was pushed twice, at d100f21 and at 410f587, only to start those sessions.
   - 9a6f367 removed the trigger.
   - Nothing after 410f587 is pushed.
5. **One judged-run marker covered all three sessions.** The CI sessions ran in parallel with the local one, on GitHub's runners.
6. **Commit types follow the CTO brief** (`test`, `docs` and `ci`); the plan said `feat` and `test`.
7. **Reports aren't in the repo.** `.gitignore` isn't in `files_modified`, so reports go outside the repo by default.
   - The CI reports are artifacts of runs 48358130374 and 48358582847, kept for 90 days.
   - The board-machine report is on the board machine only.
8. **Task 1's verify no longer passes.** Its "Results is empty" check fails now that results exist, by design (19-PLAN-CHECK note 2). Its structural checks are in the final gate chain.
9. **Docker actionlint and a `git push` ran during repetition 0**, as the conduct table above shows.

## Carry items

- **19-07 (writer):**
  - Copy `writer.ts`.
  - The real catch-up adds full chain verification under the lock, which lengthens holds; 19-16 re-measures.
  - `node:sqlite` in Node 22.23.3 is SQLite 3.51.3, built **without** `ENABLE_SETLK_TIMEOUT`. That answers 19-RESEARCH §10.1: SQLite offers no blocking wait.
  - The board machine's WSL2 disk stalled for up to about 1.5 s under a saturated copy's write volume, close to D-19-11's 2 s durable-wait timeout.
- **19-08 (blocked on Q10).** If (i) is chosen with a JavaScript strategy:
  - I-poll and I-spin starve: handoff p99 of 20–260 ms, and p99 overtakes of 12–35.
  - I-bell and I-worker are the candidates.
  - With four busy copies (WC), both are overtaken heavily: p99 overtakes 10–35, handoff p99 10–218 ms. No variant is fair; a fair handoff (a ticket queue, or yielding after release) is untested and would need its own registration.
- **19-12 and D-19-09 (WD, reported):**
  - Two copies of one person and one plan conflict on compare-and-set about 4,600–14,300 times per run with I-bell and I-worker, adding 2–95 ms at p99. (ii) has none.
  - Holding the turn until durable (WD-d) gives a p99 of 365 ms on the board machine, 17 ms on linux-ci and 46 ms on macOS. Releasing it at enqueue (D-19-09) gives 15, 8 and 10 ms. That supports D-19-09.
- **19-16 (durable latency in CI):**
  - The runner's fsync_p99 is 0.19 ms (kernel 7.0, ext4), so any line in fsync units is tiny there; CPU and event-loop terms dominate.
  - The macOS VM's F is 1.25 ms.
- **Clock:** on the board machine, `hrtime` ran 10.8% fast (D-18-51). Absolute durations from it are inflated about 11%; ratios are not.

## ADR change log (D-19-37; for 19-CONTEXT's list, not edited here)

- **ADR-001 §7 T-M9 and §4.7 item 11; 19-RESEARCH §4.2 and §4.5.** T-M9's quantity is the handoff delay, the wait added beyond the holder's flush (Amendment 1). The whole lock wait from flush-ready includes the in-flight hold that ADR-002 §3 budgets.
- **ADR-001 §4.3, "No blocking wait".** Node's bundled SQLite has no `SETLK_TIMEOUT`, so a blocking wait needs the addon (ADR-001 §8 decision 1).
- **ADR-001 §4.7 option (ii) and §8 decision 5:** pending the board's Q10.

## Commits (`feature/19-01-lock-handoff`)

| Commit | Change |
|---|---|
| c233345 | docs: pre-registration (v1) |
| dadce01 | test: harness and tests |
| 8bf59de | ci: the manual-dispatch workflow |
| 8f70501 | docs: Amendment 1 (v2) |
| 2577aaf | test: v2 in the harness |
| d100f21 | ci: the temporary push trigger |
| 410f587 | ci: `macos-15` |
| 1ca29a8 | test: `--drop-reps` |
| 138914a | docs: results |
| 9a6f367 | ci: trigger removed |

This summary is the last commit.

## Gates

The final chain ran on Node 22.23.3 as one `&&` chain (D-19-42), at 9a6f367. It printed `GATES-OK` and exited 0. It ran these, in order:

1. `cmp README.md docs/docs.md` and `npm run check:invisible`.
2. typecheck, typecheck:test and build.
3. `npx vitest run test/lock-handoff.test.ts`: 31 tests pass.
4. `npm run test:coverage`: 3,111 tests pass, 99.83% statements.
5. The oidc package's coverage: 416 tests, 100% (unchanged).
6. `run.ts --quick --self-check`: OK.
7. The TM9-1 to TM9-5 greps.
8. Task 1's structural checks, with "Amendment 1" also present. Its "Results is empty" check is left out on purpose (deviation 8).
9. Task 3's verify.
10. Zero runtime dependencies.
11. The privacy grep over every tracked file and over the branch's commit messages.
12. No absolute local paths in the plan's files, nothing changed under `src/`, and a clean tree.

The workflow validates with Python's YAML parser and with actionlint (through Docker).

## CTO review and board decision (2026-12-09)

- **Board decision on Q10: option (1), with I-worker (D-19-45).** The board accepted the measured cost rather than a native addon or relays. I-worker is the wait strategy 19-08 implements: it passes v2 on the board machine (0.73 / 3.78 ms), has the best linux-ci WA handoff (2.97 ms) and end-to-end WA cost (1.73 ms), and changes nothing in the signed directory layout (I-bell would add a doorbell file).
- **What the board accepted:** single-copy latency limits are unchanged. When two copies are busy at once, calls cost more than the single-copy budget on fast disks (linux-ci WA about 0.35 ms over 1 + 2 × F; occasional calls beside a saturated copy about 3-5 ms at p99 on linux-ci and macOS). 19-16 measures a two-copy cell and reports it, not judged, and the docs state the expected cost.
- **The CTO's earlier expectation was wrong.** Before the judged runs I told the board v2 should pass comfortably, from this machine's quick runs. The line is relative to the disk's fsync p99, so on linux-ci's fast storage it was 0.094 ms; RESEARCH §11 risk 2 had named this.
- **Repetition 0:** the pre-committed sensitivity rule changed no verdict; the registered result stands.
- **Reports kept in the repo:** `19-01-reports/` holds the three session reports (board machine, linux-ci run 48358130374, macOS run 48358582847), checked for private terms, local paths and non-ASCII before committing. The CI artifacts expire after 90 days; these copies don't.
- **Carry:** 19-16 adds the two-copy cell (WA- and WB-like, I-worker, linux-ci and the board machine; reported). 19-18 documents the two-copy cost and the WSL2 tail seen under WB (single-copy baseline p99 about 95 ms under that load on the board machine).
