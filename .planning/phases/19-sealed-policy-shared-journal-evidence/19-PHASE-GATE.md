# Phase 19: Phase Gate Record

**Date:** 2026-12-10. **Branch:** `plan/19-18-closeout`, cut from `feat/19-sealed-journal` at `aa8714a`. **Node:** 22.23.3. **Plan:** 19-18 Task 1, and Task 2's release-guard work after the board decided item 9 (2026-12-10; "Release guard decision" below). The push, the PR, CI, the board's merge approval and `STATE.md` remain.

**What Phase 19 delivered.** Enforce mode with a rulebook or a risk engine now keeps its state and evidence in a durable, hash-chained journal (`journal.dir`), shared by every copy of a deployment on one machine, with the rulebook sealed in a manifest pinned by its hash. Every decision's evidence record is on disk before the decision takes effect (board Q2 (a)); a sink receives it off the call path; D9 refuses gated calls when evidence can't be written; checkpoints detect a rolled-back or rewritten journal; compaction and key switches keep both chains continuous; the gate's clock survives restarts and copies. Phase 18's in-memory store stays for MCPack's own tests.

**Nothing in 19-18 changes `src/`.** Task 1 changed docs, planning files, `mkdocs.yml` (the nav) and `scripts/release-guard.mjs` (its exit code only). Task 2 changed `package.json`'s two switches, the guard and its test, as the board decided (D-19-36, Board-visible item 9).

## Local gate commands

All on Node 22.23.3, in one `&&` chain (D-19-42) that exited 0, started at `bb02086` (this record's first commit). The code under test is the phase branch's at `aa8714a` plus the release-guard change (`a9df37f`); every later commit on this branch is docs or planning. An earlier run of the same test steps at `a9df37f` gave the same counts.

| Command | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm run typecheck:test` | PASS |
| `npm run build` | PASS |
| `npm run test:coverage` | PASS: 96 files, 4,089 tests; statements 99.49% (14,643 / 14,717), branches 97.8%, functions 98.92%, lines 99.76% |
| `npm run test:multi` | PASS: 13 files, 45 passed, 1 skipped (T-D1's full-volume case: it needs the loop-mounted 32 MiB ext4 volume only CI's `journal-multi` job mounts). Docker is present here, so T-L1's container case ran. FL-3 (D-19-46): one copy loaded p99 16.04 ms (ratio 1.77, reported), two copies 16.97 ms (ratio 2.08); the slowest decisions 20.20 and 18.26 ms. MC-5 (reported): overtakes p99 1, longest idle call 144 ms. MC-5c (reported): compaction's hold 37.5 ms. (The earlier run's MC-5 had one 938 ms idle call: a WSL 2 disk stall in the idle copy's own flush, not the lock.) |
| `npm --prefix packages/mcpack-oidc run test:coverage` | PASS: 5 files, 421 tests; statements 100% (601 / 601), branches 99.39% |
| `npm audit --omit=dev --audit-level=high` | PASS: 0 vulnerabilities |
| `node -e "process.exit(Object.keys(require('./package.json').dependencies\|\|{}).length)"` | PASS: core has zero runtime dependencies |
| `cmp README.md docs/docs.md` | PASS: identical |
| `npm run check:invisible` | PASS: 567 files clean |
| `! node scripts/release-guard.mjs` | PASS: the guard still refuses (exit 1, one `MCPack release guard: …` line naming `"enforceReady": false`) |
| `npx tsx test/harness/rc18-self-check.ts` | PASS: 90 passed, 0 failed |
| `npx tsx test/harness/rc19-self-check.ts` | PASS: 83 passed, 0 failed (including `mcpack journal verify` exit 0, with `--checkpoints`) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | Exit 0; a quick run, never judged (n = 1): Gp′ − B1′ 0.468 / 23.008 ms and G0′ − B1′ 0.242 / −0.887 ms at N=1 / N=32, in line with earlier quick runs (Gp′ N=32 22.0 to 25.2 ms in 19-09, 19-11, 19-13) |
| Privacy: the private-terms check over `git ls-files` and over every commit message since `aa8714a`; no absolute local paths in added lines | PASS: 0, 0 and 0 (rerun after the last commit; `19-18-SUMMARY.md`) |

**CI on the code under test.** CI run 48572487318 (the phase branch at `66638ac`, 2026-12-10, pull request): all 12 jobs green, among them `journal-multi` (Docker, the loop-mounted volume for T-D1, the `fsync` EIO shim for T-D2, the quick soak), `journal-macos` (exclusion and shared quotas on APFS, `macos-15`) and `latency` (the gated step and the durable step). Between `66638ac` and `aa8714a` only docs and the board's latency report changed.

The plan's whole Task 1 verify ran inside the chain and passed, ending with the guard's refusal (`! node scripts/release-guard.mjs`). After the last commits (docs and planning only), `cmp`, `check:invisible`, the verify's greps and the guard were run again at the branch head (`19-18-SUMMARY.md`, "Gates").

## Judged latency (board method; Q4 (a), D-19-08)

**Not rerun here** (the CTO's instruction: 2 hours, the board's machine, idle). The board ran it on 2026-12-10, 14:50:15 to 16:44:27 UTC, at `66638ac`, Node 22.23.3, the board's machine (WSL 2, the ext4 disk), under the judged-run marker: `npx tsx test/harness/latency-v2.ts --durable --reps 15 --limits board`, exit 0. F (the session's `fsync` p99, the median of a 1,000-sample reference before and after) = 7.2443 ms. Details and every row: [19-LD-latency.md](19-LD-latency.md), section "Judged run"; the report: `19-16-reports/board-machine.json`.

| Workload | N | HL (ms) | 95% CI (ms) | Limit (ms) | Verdict |
|---|---|---|---|---|---|
| Without a plan, durable (G0′d − B1′) | N=1 | 8.872 | 8.756–8.939 | 15.489 (1 ms + 2F) | PASS |
| Without a plan, durable (G0′d − B1′) | N=32 | 12.579 | 11.927–13.037 | 16.489 (2 ms + 2F) | PASS |
| With a plan, durable (Gp′d − B1′) | N=1 | 9.071 | 8.957–9.468 | 15.989 (1.5 ms + 2F) | PASS |
| With a plan, durable (Gp′d − B1′) | N=32 | 20.723 | 20.178–21.351 | 34.489 (20 ms + 2F) | PASS |

- **No invalid cell, no refused run, no refused call.** The tightest cell is G0′d N=32: 3.45 ms of margin. It is also within the roadmap's original line, 1 ms + 2F (15.489 ms), at 32 calls.
- **The reported cells (D-19-45, never judged):** two copies sat 0.77 ms over the one-copy line at N=1 and within it at N=32; one busy copy and one idle copy: the idle copy's added p99 5.302 ms, not starved, nothing refused; T-M9's handoff within ½F (0.553 and 0.919 ms against 3.622 ms).
- **The run it superseded** (`c69053a`, the night before) failed both N=32 cells and starved the idle copy. Cause: the benchmark's own client (SDK 2.4.0 composes `AbortSignal.any` per request with the connection's signal, and Node's cleanup of those signals froze the measured process). Fixed in the harness only (board decision 2026-12-10, below); also compaction's hold (19-15 follow-up) and the 100 MiB trigger (board decision) landed before the passing run.
- **CI, the same commit:** CI run 48572487318, the durable step against the CI limits (each ceiling + 2F, F = 0.3552 ms): G0′d 1.622 / 11.096 ms, Gp′d 2.044 / 22.508 ms at N=1 / N=32, all PASS against 50.71 / 150.71 ms.
- **The board's machine reads long** (19-FIX-iv14): its wall clock steps back about 2.6 s every 32 s, and the VM's clocks run about 7% fast, so absolute durations read 7–11% long and a judged run there is slightly stricter than its limits.

## Release guard

- **At Task 1:** `package.json` had `"mcpack": { "enforceReady": false }`, and `prepublishOnly` runs `scripts/release-guard.mjs` first, which refused. Task 1's verify asserted it with `! node scripts/release-guard.mjs` (D-19-42).
- **Fixed in this plan (carry item):** the guard wrote its line and then called `process.exit`, which can drop a write still queued on a pipe (the pattern 19-FIX-invisible-check removed from `check-invisible-chars.mjs`). It now decides once, writes one line and sets `process.exitCode` (`a9df37f`). Messages and exit codes are unchanged; `test/release-guard.test.ts` (13 tests) passes unchanged.
- **Task 2:** the board decided item 9 on 2026-12-10 (next section).

## Release guard decision

**The board's decision (2026-12-10): two switches.** `package.json` carries `"mcpack": { "enforceReady": true, "sameUserCheckReady": false }`, and `scripts/release-guard.mjs` lets publishing go on only when both are exactly `true`. The second switch was pre-approved by the board on 2026-12-09 (`19-CONTEXT.md`, Board-visible item 9) and recommended at this checkpoint (board review list, item 1).

- **`enforceReady: true`: the durable path is proven.** D-19-36's evidence all passes ("D-19-36's evidence" below): T-M1 to T-M7, T-M9 (decided under Q10, D-19-45, and confirmed in CI and the judged run), T-M10, T-C1 to T-C6, T-D1, T-D2, D9-1 to D9-4 with the durable-wait timeout, and the durable latency check: the board's judged run on its machine (2026-12-10, `66638ac`, all four cells PASS) and CI run 48572487318.
- **`sameUserCheckReady: false`: publishing stays refused until Phase 21.** ADR-001 decision 11 forbids enforce mode where the agent can act as the gate's OS user, and Phase 21's separate-OS-user start-up check is what enforces that. **Phase 21 sets `sameUserCheckReady` to `true`, with the board's OK, once that check is built and tested**, and changes `test/release-guard.test.ts`'s case for the repository in the same commit (Phase 21 carry list below).
- **The guard.** Both switches must be own properties with the value `true`; a switch that is `false`, missing or not a boolean is refused. The refusal is one line on stderr, naming each switch that isn't ready and what it waits for; exit 1. It sets `process.exitCode` and never calls `process.exit`. For the repository today it prints:

  ```
  MCPack release guard: publishing is refused. mcpack.sameUserCheckReady is false: Phase 21's separate-OS-user start-up check doesn't exist yet (ADR-001 decision 11), so a build could enforce where the agent can act as the gate's OS user. Phase 21 sets it to true, with the board's OK, once that check is built and tested.
  ```

  With `enforceReady` false it adds `mcpack.enforceReady is false: the durable journal isn't proven (D-19-36), so no build may enforce.`; a missing or non-boolean switch reads `… is missing or not a boolean; it must be true, …`. The old "No build before Phase 19 can enforce" text is gone.
- **Tests:** `test/release-guard.test.ts`, 50 tests: every combination of the two switches (each true, false, missing, the string `"true"`, `1` or `null`; only both true publishes, each refusal names exactly the switches that aren't ready); a `__proto__` key; the fail-closed shapes; the repository refused, naming Phase 21, with the guard first in `prepublishOnly`; and no `process.exit` (the source, and an `--import` spy on every run). A trailing `process.exit` in the guard fails 49 of them, and a guard that ignores `sameUserCheckReady` fails 40.
- **Commits, in this order so that no commit has a `package.json` the guard would let through:** `62a8a7a` (the guard), `e395997` (`package.json`), `5c7a36d` (the tests).
- **What it can't stop:** `npm publish --ignore-scripts`. The board's publish checkpoint stays the control.

## Success criteria evidence

| Criterion | Evidence |
|---|---|
| Success criterion 1 (T-M9 decides first; 2 and 6 copies share plans, holds, grants, budgets, caps and the evidence chain; real clients without a per-copy launcher) | **T-M9** ran first (19-01): pre-registered rule, Amendment 1 (D-19-43), no strategy passed v2 on both required platforms, and the board chose option (1) with I-worker (Q10, D-19-45): a shared journal with a per-batch lock, no relays, no addon (`19-TM9-lock-handoff.md`; `test/lock-handoff.test.ts` TM9-1 to TM9-5); confirmed under the real write path in 19-16 (`test/latency-durable.test.ts` T-M9; the two-copy cell in CI run 48572487318 and the judged run). **T-M1** `test/multi-copy/shared-quota.multi.ts` (2 copies and 6 copies); **T-M2** `approver-duty.multi.ts`, `test/duties.test.ts`; **T-M3**, **T-M7** `faults.multi.ts`; **T-M4** `compaction.multi.ts`, `test/compaction.test.ts`; **T-M5** `generations.multi.ts`, `test/switch.test.ts`, `test/catch-up.test.ts`; **T-M6** `duties.multi.ts`, `test/duties.test.ts`; **T-M10** `test/file-store.test.ts`, `test/catch-up.test.ts`, `approver-duty.multi.ts`, `test/fingerprint.test.ts` FP-1 to FP-3. Also MC-1 to MC-6, DU-1 to DU-7. **T-M8** on real clients (19-17, board-operated): RC19-1, RC19-3 to RC19-6 PASS on Claude Desktop (two copies, no launcher or flag) and Claude Code; RC19-2 (Cursor) waived by the board, Cursor not installed. `test/harness/rc19-self-check.ts` |
| Success criterion 2 (after `kill -9` and a torn write every decision that took effect has its record; a torn tail is quarantined; other damage refuses with both options; restarts restore nothing spent; Phase 18's restart and cross-copy tests on the file store) | **T-C1**, **T-C2**, **T-C3**, **T-K1**, **T-L4**, JR-7 `test/journal-recovery.test.ts`; **T-C5** `test/cli-mcpack.test.ts` (the refusal, then `accept-truncation` exactly as printed; `restore`) with BIN-1 to BIN-3; **T-R1 (= H-6)**, **T-R2**, **RA-4**, **RA-5** (file-store form: records durable before the upstream saw the call), **RA-12(b)** `test/multi-copy/restart.multi.ts` (clean restart and `kill -9`); **RA-1** (cross-copy), **AP-10** (two copies), **RD-7**, MC-6 (the cross-copy late result) `approvals.multi.ts`; **FL-3** `flood.multi.ts` (D-19-46); FS-10 (dispatch only after durable) `test/file-store.test.ts`; T-D1 (`RLIMIT_FSIZE`: the quota counts only calls whose records reached the disk) `d9-faults.multi.ts` |
| Success criterion 3 (the sink down until the buffer limit; D9 at the limit and on disk failure; no duplicates on replay; a mismatched policy hash stops startup) | **SK-1** (replay without duplicates, file sink and a fake sink), **SK-2** (idempotence, failures retried, the position never goes back), **SK-3** (sink down, the buffer measured), SK-4 `test/evidence-sink.test.ts`; **D9-1** (decisions continue below the reserve), **D9-2** (enforce: the generic refusal, one log line, `refusedD9`, the `denied` record, nothing accepted dropped; also disk low, a failed write, a stalled `fsync`), **D9-3** (the watch branch, internal until Phase 21: calls run, then one `gap` with a lower-bound count), **D9-4** (approvals `journal_unavailable`, 503) `test/d9.test.ts`; **T-D1** (`RLIMIT_FSIZE`; a full ext4 volume, CI) `d9-faults.multi.ts`; **T-D2** (the `fsync` EIO shim, two copies) `faults.multi.ts`; FS-4 (the durable-wait timeout, D-19-11) `test/file-store.test.ts`. **SL-1** (unsealed rulebook refused), **SL-2** (hash mismatch stops startup), **SL-3** (tool drift), **SL-4** (`policyHash` in records), SL-5, SL-6 `test/manifest.test.ts` |
| Success criterion 4 (keyed hashes and the evidence profile; with a checkpoint store a rolled-back or rewritten journal is refused; one-way switches; bounded sizes; time never backwards; compaction waits for acknowledgement) | **EVD-1** to **EVD-6**, EVD-8 `test/evidence-records.test.ts`; **EVD-7** (each profile; RA-9's journal half) `test/evidence-profile.test.ts`; **RA-9** (full, after compaction with the kept file deleted) `test/compaction.test.ts`; **T-C4** (a), (b), (c), (e), (f) `test/checkpoints.test.ts` with CK-1 to CK-4, (d) `test/compaction.test.ts`; **T-C6** `test/switch.test.ts`; **T-J1**, **T-J3** `test/catch-up.test.ts`, `faults.multi.ts`; **T-S3**, **T-M5** (switch), CP-4 to CP-6 `test/switch.test.ts`; **T-S1** (the quick soak in CI's `journal-multi`; the 2 GiB reopen, 19-15) and **T-S2** `test/evidence-records.test.ts`; **T-T1** `clock.multi.ts`, `test/reservation.test.ts`; **T-T2**, CL-1, CL-4 `clock.multi.ts`; **FU-07**, CL-2 to CL-4 `test/clock-reset.test.ts`; **FU-08**, CP-1 to CP-3, FL-2 (snapshot bound), RA-13 (full), RD-9 `test/compaction.test.ts` |
| Success criterion 5 (the added p99 including the durable write within the budget at 32 calls, checked in CI with a two-copy cell; `fsync` measured at startup with a warning) | LD-1 to LD-4 and T-M9 `test/latency-durable.test.ts`; the CI `latency` job's durable step (`--durable --reps 15 --limits ci`), PASS in CI run 48572487318 with the two-copy cell reported (D-19-45); the judged run on the board's machine, PASS (above). Judged by board decision Q4 (a) (D-19-08): each Phase 18 limit plus 2 × `fsync_p99`; the no-plan N=32 cell also meets the roadmap's literal 1 ms + 2F. Startup measurement and warning: IO-6 `test/journal-io.test.ts`; FS-12 `test/metrics.test.ts` (`metrics().journal.fsyncProbe`) |

## Requirements (19)

| ID | Plan | Evidence |
|---|---|---|
| REQ-v2-sealed-rulebook | 19-06 | `test/manifest.test.ts` SL-1 (inline rulebook refused outside tests; a risk engine needs a manifest), SL-2 (hash mismatch stops startup), SL-4; `test/fingerprint.test.ts` FP-1 to FP-3 (the fingerprint covers the manifest hash, roles, identity, keys, hooks, route); T-M10; `docs/manifest.md` |
| REQ-v2-deployment-manifest | 19-06, 19-10 | `test/manifest.test.ts` SL-3 (tool pins: build, wrap, proxy; drift listed with the entry to paste), SL-5 (code-hook versions), SL-6 (strict parsing); `test/cli-mcpack.test.ts` BIN-5, BIN-6 (`manifest hash`, `manifest check`); `docs/manifest.md` |
| REQ-v2-evidence-failure | 19-09 (19-07 FS-4) | `test/d9.test.ts` D9-1 to D9-4; `d9-faults.multi.ts` T-D1; `faults.multi.ts` T-D2; `test/file-store.test.ts` FS-4 (durable-wait timeout); `docs/evidence.md` (D9) |
| REQ-v2-analytics-view | 19-11 | `test/analytics-view.test.ts` AN-1 to AN-4 (AN-3: records another copy wrote, wired through catch-up in 19-08); `test/no-evidence.test.ts` ND-1 to ND-7 (a roles-only deployment without a journal: no evidence, the same analytics); `docs/analytics.md`; CHANGELOG upgrade notes (every change listed) |
| REQ-v2-latency-durable-ci | 19-16 (judged run recorded here) | `test/latency-durable.test.ts` LD-1 to LD-4, T-M9; the CI `latency` job's durable step (≥ 1,000-sample references, full-length cells, a reported two-copy cell); [19-LD-latency.md](19-LD-latency.md); the judged run above |
| R-3 | 19-04, 19-10 | `test/journal-recovery.test.ts` T-C1 to T-C3, JR-7 (the refusal: location, discard list and digest, both commands); `test/cli-mcpack.test.ts` T-C5, BIN-2 |
| R-10 | 19-05, 19-09, 19-13 | `test/evidence-records.test.ts` EVD-4, EVD-6 (records durable before the refusal is sent and before the tool runs); `restart.multi.ts` RA-5; `test/evidence-profile.test.ts` EVD-7; `test/evidence-sink.test.ts` SK-1 to SK-4; `test/checkpoints.test.ts` T-C4 |
| R-12 | 19-03, 19-08 | `test/journal-locks.test.ts` LK-1 to LK-4 (RT-17's rules, the self-check); `exclusion.multi.ts` T-L1 (200 trials: clean start, `SIGKILL`, containers), T-L2, T-L3; `test/catch-up.test.ts` MC-1 to MC-4 |
| R-13 | 19-03 | `test/journal-io.test.ts` IO-1 to IO-3 (short and zero-byte writes, `ENOSPC`, `EFBIG`, `EIO`, `fsync` never retried, the failed state); T-D1, T-D2 |
| R-14 | 19-05, 19-15 | `test/evidence-records.test.ts` T-S2; `test/evidence-profile.test.ts` EVD-7 (facts bounded); `test/journal-recovery.test.ts` JR-6 (streaming recovery of a 64 MiB journal); `test/compaction.test.ts` CP-1 to CP-3, FL-2; `test/metrics.test.ts` FS-12 (`metrics().records`); T-S1 |
| R-17 | 19-05 | `test/evidence-records.test.ts` EVD-1, EVD-3 (pseudonyms under the `principal` key), T-S2; `test/journal-format.test.ts` JR-3, JR-4 (keyed tags) |
| R-18 | 19-04 | `test/journal-format.test.ts` T-I1 (an altered state record fails at its seq), JR-3, JR-4 |
| R-19 | 19-04, 19-15 | `test/journal-format.test.ts` JR-4 (methods named per tag, unknown methods and weaker ones refused, retired keys), `verifyEvidenceChain` across a method switch; `test/switch.test.ts` T-S3, T-M5, CP-4 to CP-6. Method switches are built and tested at the journal layer; a method can't be configured in 2.0 (19-15 decision 2; Phase 20 carry) |
| R-20 | 19-08, 19-12 | T-M1 to T-M7, T-M10 (above); `test/duties.test.ts` DU-1 to DU-3, DU-5; `duties.multi.ts` T-M6; `events.multi.ts` DU-4; `approver-duty.multi.ts` DU-6, DU-7 |
| R-29 | 19-03 (19-16 in CI) | `test/journal-io.test.ts` IO-6 (the probe: 64 samples or 500 ms, the warning above the ceiling); `test/metrics.test.ts` FS-12; `test/latency-durable.test.ts` LD-1, LD-2 (CI references of at least 1,000 samples) |
| R-30 | 19-13, 19-15 | `test/checkpoints.test.ts` T-C4 (a), (b), (c), (e), (f), CK-1 to CK-4 (read, compare, then extend; the empty declared store); `test/compaction.test.ts` T-C4 (d), CP-2 (the kept file until acknowledged), FU-08; `test/switch.test.ts` T-C6 |
| R-33 | 19-07, 19-14 | `test/file-store.test.ts` FS-6 (the high-water mark restored from the journal), `notAfter` at append; `clock.multi.ts` T-T1, T-T2, CL-1, CL-4; `test/clock-reset.test.ts` FU-07, CL-2 to CL-4; `test/reservation.test.ts` T-T1 |
| FU-07 | 19-14 | `test/clock-reset.test.ts` FU-07 (end to end: the jump, the alarm, `mcpack journal clock-reset`, the reset record, a later copy), CL-3 (refusals); `docs/journal.md` "Recovering from a clock jump" (board Q8 (a)) |
| FU-08 | 19-15 | `test/compaction.test.ts` FU-08 (no compaction while a kept file's restatement is unacknowledged and its raw-data deadline hasn't passed) |

## ADR-001 §7 tests (T-*) and their results

"Local" is this branch's gate on Node 22.23.3 (above); "CI" is CI run 48572487318 on the same code.

| Test | Owner | Where | Result |
|---|---|---|---|
| T-L1 | 19-08 | `exclusion.multi.ts` (200 trials each: clean start, `SIGKILL`, separate pid namespaces in `node:22` containers; RT-17's pitfalls) | PASS (local, with Docker; CI `journal-multi`; `journal-macos` runs the file on APFS) |
| T-L2 | 19-08 | `exclusion.multi.ts` | PASS (local; CI) |
| T-L3 | 19-08 | `exclusion.multi.ts` | PASS (local; CI) |
| T-L4 | 19-04 | `test/journal-recovery.test.ts` (a repeated seq from another writer; a fork) | PASS (local; CI) |
| T-D1 | 19-09 | `d9-faults.multi.ts` (`RLIMIT_FSIZE` with a `SIGXFSZ` handler; a full 32 MiB ext4 volume) | PASS: the `RLIMIT_FSIZE` case local and CI; the full-volume case in CI `journal-multi` only (skipped locally: no loop mount) |
| T-D2 | 19-08 | `faults.multi.ts` (an `LD_PRELOAD` shim makes `fsync` fail with `EIO`) | PASS (local, shim compiled; CI) |
| T-C1 | 19-04 | `test/journal-recovery.test.ts` | PASS (local; CI) |
| T-C2 | 19-04 | `test/journal-recovery.test.ts` | PASS (local; CI) |
| T-C3 | 19-04 | `test/journal-recovery.test.ts` | PASS (local; CI) |
| T-C4 | 19-13 (a, b, c, e, f), 19-15 (d) | `test/checkpoints.test.ts`, `test/compaction.test.ts` | PASS (local; CI) |
| T-C5 | 19-10 | `test/cli-mcpack.test.ts` | PASS (local; CI) |
| T-C6 | 19-15 | `test/switch.test.ts` | PASS (local; CI) |
| T-J1 | 19-08 | `test/catch-up.test.ts`, `faults.multi.ts` | PASS (local; CI) |
| T-J2, T-J4, T-J5, T-J6 | Phase 21 | (the separate-OS-user check) | Not in Phase 19 |
| T-J3 | 19-08 | `test/catch-up.test.ts`, `faults.multi.ts` (and its residual: a forged `writer` record is accepted, as ADR-001 §8 decision 11 says) | PASS (local; CI) |
| T-R1 (= H-6) | 19-07 | `restart.multi.ts` (clean restart and `kill -9`); RC19-5 on a real client | PASS (local; CI; the board's run) |
| T-R2 | 19-07 | `restart.multi.ts` | PASS (local; CI) |
| T-S1 | 19-15 | `test/harness/journal-soak.ts`: `--quick` in CI `journal-multi`; `--reopen-2gib` (2,113.9 MiB reopened in 16.3 s, 19-15); `--full` (10 M calls) in `soak.yml` | PASS: the quick soak (CI) and the 2 GiB reopen (19-15). **The 10 M soak hasn't run:** `soak.yml` is weekly and on dispatch, and GitHub registers a workflow only once it is on the default branch (board review list) |
| T-S2 | 19-05 | `test/evidence-records.test.ts`, `test/evidence-profile.test.ts`, identity tests | PASS (local; CI) |
| T-S3 | 19-15 | `test/switch.test.ts` | PASS (local; CI) |
| T-T1 | 19-14 | `clock.multi.ts` (direct call and a plan hold's approval at `notAfter`), `test/reservation.test.ts` | PASS (local; CI) |
| T-T2 | 19-14 | `clock.multi.ts` | PASS (local; CI) |
| T-K1 | 19-04 | `test/journal-recovery.test.ts` (duplicate keys, plain and escaped) | PASS (local; CI) |
| T-I1 | 19-04 | `test/journal-format.test.ts` | PASS (local; CI) |
| T-M1 | 19-08 | `shared-quota.multi.ts` (2 and 6 copies); RC19-3 on real clients | PASS (local; CI `journal-multi` and `journal-macos`; the board's run) |
| T-M2 | 19-12 | `approver-duty.multi.ts`, `test/duties.test.ts` | PASS (local; CI) |
| T-M3 | 19-08 | `faults.multi.ts` | PASS (local; CI) |
| T-M4 | 19-15 | `compaction.multi.ts` (three processes), `test/compaction.test.ts` | PASS (local; CI) |
| T-M5 | 19-08 (generations), 19-15 (switch) | `generations.multi.ts`, `test/switch.test.ts`, `test/catch-up.test.ts` | PASS (local; CI) |
| T-M6 | 19-12 | `duties.multi.ts` (`SIGKILL`, `SIGSTOP` and `SIGCONT`); RC19-4 on a real client (takeover in 2.1 s) | PASS (local; CI; the board's run) |
| T-M7 | 19-08 | `faults.multi.ts` | PASS (local; CI) |
| T-M8 | 19-17 | the board's real-client run | PASS: RC19-1, RC19-3 to RC19-6; RC19-2 (Cursor) WAIVED by the board |
| T-M9 | 19-01 (decision), 19-16 (CI confirmation) | `test/lock-handoff.test.ts`; `test/latency-durable.test.ts`; the two-copy cell | Decided by the board under Q10 (D-19-45; the v2 rule selected no strategy on both required platforms); confirmed and reported in CI and the judged run (handoff within ½F on the board's machine; over it on CI's fast disk) |
| T-M10 | 19-07 (startup refusal), 19-12 (stale reads) | `test/file-store.test.ts`, `test/catch-up.test.ts`, `approver-duty.multi.ts`, `test/fingerprint.test.ts` | PASS (local; CI) |

## Phase 18 deferrals, closed

| Test | Phase 18 form | Phase 19 form | Result |
|---|---|---|---|
| H-6 | none (a restart test) | a hold and its sealed request survive a clean restart and `kill -9` (`restart.multi.ts`, = T-R1); a full Claude Desktop restart (RC19-5) | PASS |
| RA-4 | none | a run on approval across a crash (`restart.multi.ts`) | PASS |
| AP-10 | single copy | two approvers through two copies: one decision, the loser recorded `approval.already_decided` (`approvals.multi.ts`) | PASS |
| RA-12(b) | RA-12(a) | the restart form (`restart.multi.ts`) and the cross-copy late result (MC-6, `approvals.multi.ts`) | PASS |
| FL-3 | FL-1, FL-2 | approver decisions under a flood, one copy and two copies (`flood.multi.ts`), under the board's D-19-46: every decision completes, none over 2,000 ms, p99 under 250 ms; the ratio reported (1.77 one copy, 2.08 two copies, here) | PASS |

Also proven on the file store: RA-1's cross-copy part and RD-7 (`approvals.multi.ts`); RA-5 (`restart.multi.ts`); RD-8 and RD-10 in full, with their restart, `kill -9`, compaction and key-switch forms (`test/switch.test.ts`); RA-9, RA-13, RD-9 and FL-2's snapshot bound (`test/compaction.test.ts`); EV-1 and EV-2 under two copies (`events.multi.ts`, DU-4); SS-1 to SS-6 (`test/file-store.test.ts`, the contract suite on real lock files).

## D-19-36's evidence (for item 9)

D-19-36: `enforceReady` becomes `true` only when these pass and the board accepts. Every one passes:

| Evidence | Result |
|---|---|
| T-M1, T-M2, T-M3, T-M4, T-M5, T-M6, T-M7 | PASS (above; local and CI) |
| T-M9 | Decided (D-19-45) and confirmed in CI and the judged run |
| T-M10 | PASS |
| T-C1, T-C2, T-C3, T-C4, T-C5, T-C6 | PASS |
| T-D1, T-D2 | PASS (T-D1's full-volume case in CI) |
| D9-1, D9-2, D9-3, D9-4 (`test/d9.test.ts`), with D9-5 the durable-wait timeout (FS-4) | PASS |
| The durable latency check | The board's judged run PASS, all four cells (2026-12-10, `66638ac`); CI run 48572487318 PASS |

What `enforceReady: true` would mean: the durable path is proven. It doesn't mean enforce mode is safe where the agent runs as the gate's OS user (ADR-001 decision 11), which Phase 21's check enforces; hence the second field in item 9.

## Real-client run (19-17, board-operated, 2026-12-10)

From commit `1712461` (19-17's branch with the F-1 fixes), about 04:03–04:35 UTC. Runbook, every row and the logs' notes: [19-RC-real-clients.md](19-RC-real-clients.md); summary: `19-17-SUMMARY.md`.

| Case | Client | Protocol | Copies | Result |
|---|---|---|---|---|
| RC19-1 | Claude Desktop (Windows, server in WSL): a hold made through one copy, approved through the other copy's socket, run once | 2025-11-25 | 2 | PASS |
| RC19-2 | Cursor | n/a | n/a | WAIVED (the board: Cursor isn't installed) |
| RC19-3 | Claude Desktop and Claude Code 2.1.337 on one journal: a plan of 2 and a rolling cap of 2 each refused the third call across clients | 2025-11-25; 2026-07-28 | 3 | PASS |
| RC19-4 | Claude Desktop: the listener's holder killed; another copy listened in 2.1 s (line 7.5 s) | 2025-11-25 | 2 | PASS |
| RC19-5 | Claude Desktop: a hold survives a full client restart and runs once | 2025-11-25 | 4 | PASS |
| RC19-6 | Claude Code 2.1.337 (control) | 2026-07-28 | 1 | PASS |

Each case's check passed: `mcpack journal verify` clean, the sink's evidence chain contiguous and caught up, `role` on every caller record, no hold run twice, and no takeover line (F-1's fixes held on a real client). Observations, each dispositioned below: the check-back's evidence wording (`denied`, `hold.check_back`: documented); the test server's own "another copy holds" start-up line (a harness line, not MCPack's; Phase 20 carry); the `fsync` warning on every start on WSL 2 (documented); WSL 2's clock steps (under 5 s, no alarm); a run on approval's `authorized` record comes before its `approval` record (Phase 20 carry).

## ADR change log for Phase 20 (D-19-37: no ADR was edited)

The Phase 20 revision takes these items. Numbering continues from `18-CONTEXT.md` (1–19). Items 20–32 are `19-CONTEXT.md`'s; 33–98 are as the plan summaries numbered them; **renumbered here:** 19-10's 44–49 are 99–104, 19-11's 53–57 are 105–109, 19-14's 81–86 are 110–115 (they collided with 19-07's, 19-09's and 19-12's); the unnumbered entries of 19-01, 19-05, 19-06, 19-16 and the fixes are 116–131; 19-18's own are 132–135. Each summary has the full text; this list names each item.

**19-CONTEXT (20–32), all implemented:**
20. `StateStore`: `CommitResult.seq`, named conflict codes, `scan(prefix, { fresh })`, a tail read; versions are journal sequence numbers (D-19-16, D-19-17).
21. `EvidenceRecord` as a union of caller and gate records; `toolBytes` and `nextHash` as unions; a tool-less `denied` record; `role`; clock event `reset` (D-19-03, D-19-41).
22. `EvidenceSink.ackedThroughSeq` is an `evidenceSeq` (D-19-24).
23. Key purposes gain `principal`; `HashSetting.principalKeyId` names it (D-19-29).
24. Configuration: `journal`, `evidence`, `manifest`; deployment ID and generation in the manifest; code-hook versions (D-19-03, D-19-07).
25. The approver listener: standby, `active`, per-deployment default socket (D-19-22); decision 10's "Several copies".
26. `policyHash` in hex (D-19-05), with `policyHash(null)` for a risk engine without a rulebook.
27. ADR-001 §4.4: journal format v1 (the 44-byte header, frame limits, RFC 8785 JSON), CRC-32 through `zlib.crc32`, the two-level record hash (D-19-03; 19-03, 19-04).
28. ADR-002: durable limits per Q4 (a) (D-19-08).
29. ADR-004 decision 9: running windows carried at a content-key switch (Q5 (a), D-19-28).
30. ADR-001 §4.4 (gate time): batch-header time, copies within 5 s, forward-step recovery (D-19-18, D-19-19).
31. ADR-001 §4.7 item 8: the per-person turn ends at enqueue; dispatch waits for the disk outside it; a flush-time failure reruns stages 6–9 (D-19-09; 19-07).
32. `HoldEvent.seq` is the journal `seq`, per event (19-12 deviation 5).

**19-03 (33–36):** 33. ADR-001 §4.4 "All bytes or fail closed": any write, directory-`fsync` or `ftruncate` error enters the failed state. 34. ADR-001 §4.3 the SQLite calls (`BEGIN EXCLUSIVE` in default locking mode, the one-row table, `busy_timeout = 0`, no WAL, the connection stays open, the self-check child). 35. ADR-001 §4.3 "Network filesystems": both AFS magics, ramfs with tmpfs, the nearest existing parent, overlayfs warns, macOS not detected. 36. ADR-002 §3 "Startup measurement": the probe's parameters.

**19-04 (37–43):** 37. ADR-004 decision 9 "the method for each seq": the first record's checkpoint and switch rules. 38. `policyHash` is SHA-384 hex whatever the setting. 39. How tags are checked. 40. ADR-001 §4.5 "torn tail": its five conditions, the 4 MiB bound (errata: one maximum batch plus 44 bytes; board review), the CRLF residual. 41. ADR-001 §4.5 the refusal message, the discard list and digest, the commands' real names. 42. Canonical JSON refuses lone surrogates; `undefined` is absent. 43. A lower header time is accepted in a clock-reset batch and the next.

**19-07 (44–52):** 44. One ordered queue per copy as built (decisions first, the idle timer, the cascade). 45. `StateStore` two-phase commit (`onQueued`, `onLate`, `commitQueued`), provisional versions, `ConflictCode` additions. 46. `CommitBatch.notAfter` checked when queued and at append. 47. D-19-15 as built: evidence and outbox entries index journal records. 48. The double-fault window closes at the next start (the lost torn-tail `gap`). 49. ADR-001 §4.7 item 10 at startup: the latest `writer` record at the highest generation. 50. The durable wait (D-19-11): rules `journal.durable_timeout`, `journal.failed`; late landings settled `uncertain`. 51. A journal requires the manifest and keys; native Windows refused; the roles-only notice. 52. The metrics' sources (R-14).

**19-09 (53–62):** 53. `EvidenceSink` as built (1 MiB batches, failures, acknowledgements). 54. The drain's position `mcpack/sink`, pacing. 55. The reserved space and what an ordinary batch is. 56. D9 in enforce mode (the rules, `atLimit`). 57. The operator line, once a minute per cause, with "disk nearly full". 58. `journal_unavailable`. 59. `sinkTimeoutMs`; `evidence` needs `journal`. 60. `fileEvidenceSink` as built. 61. §8 `evidence` metrics' sources. 62. D9's watch branch, for Phase 21.

**19-13 (63–71):** 63. ADR-001 §4.5 checking against the checkpoint store (read before the lock, compare inside open, extend after). 64. Checkpoints anchor both chains (routine and shutdown checkpoints). 65. The empty declared store and `enableCheckpointsAtSeq`, recorded as `mcpack/checkpoints-enabled`. 66. `Checkpoint`/`CheckpointStore` as built (strict validation). 67. The key `evidence.enableCheckpointsAtSeq` (board review). 68. `checkpoints.jsonl`'s format. 69. `journal verify --checkpoints`. 70. §8's checkpoint metrics are per copy. 71. The checkpoint messages, and the "behind the checkpoint store" refusal reworded (board review).

**19-08 (72–80):** 72. Catch-up under the lock, fresh reads, a missing read catches up. 73. The lock released right after `fsync`. 74. The cross-copy cascade (`conflicts.crossCopy`). 75. The failed state from catch-up and its codes; the copy keeps the lock. 76. I-worker (D-19-45), the 0.2 ms fairness window, a lone copy never yields. 77. The drain: exit 75, `journal.superseded`. 78. Concurrent startup probes share `fsync-probe.tmp`. 79. A copy taking the lock writes a lost torn-tail `gap`. 80. MC-5 judged by WB's rules (overtakes, 2,000 ms).

**19-12 (81–87):** 81. Duties as built (1 s heartbeat, 15 s liveness, 5 s retry, epochs, fencing; F-1's takeover rule: a stale heartbeat seen unchanged twice, about 20 s for a paused holder). 82. Local sinks and checkpoint stores need the drain lock. 83. ADR-004 decision 10 as built (health request, rename-into-place, `mcpack-approve --journal`). 84. Delivery tails by `readAfter`; `outboxRetention`. 85. Authority reads catch up first; a superseded copy refuses them. 86. ADR-003 §5.8 FL-3 replaced by D-19-46. 87. The drain's position read once at startup.

**19-15 (88–98):** 88. ADR-001 §4.6 compaction as built (the drop rules, `mcpack/writers`, `mcpack/compaction`, `mcpack/retired`, `journal.compact.tmp`). 89. The kept file waits for the sink too; past the deadline with unsent evidence it is kept (board review); the `alarm_gap` stretch. 90. The kept file compared by rebuilding the snapshot. 91. A reloading copy refuses a replacement that doesn't continue what it read. 92. The startup switch (`SwitchNeededError`, exclusive presence). 93. ADR-004 decision 9 as built (carried IDs, admission counters, rule AR under the hold's key). 94. A method switch can't be configured in 2.0. 95. The near-cap warning. 96. Compaction drafts before the write lock (option B). 97. Operation records deleted at settlement; expired `op/` and orphaned execution records dropped at compaction. 98. D-19-27's size trigger: 100 MiB and twice the snapshot (board decision 2026-12-10).

**19-10, renumbered (99–104; were 44–49):** 99. The command names and options of `mcpack journal verify|restore|accept-truncation`, exit codes 0–4, copies stopped and `--yes`. 100. Accepting a truncation: the `gap` record written and flushed at the cut point before the cut; `--after-seq 0` refused. 101. Restoring a backup: verify the copy, keep the old journal by a hard link, rename; `journal.restore.tmp`. 102. `journal verify`'s `--json` (with `tail`); an incomplete last batch isn't damage. 103. `manifest check` is structural; full validation at startup. 104. Writer 0 is reserved for offline tools, with no `writer` record.

**19-11, renumbered (105–109; were 53–57):** 105. The analytics mapping from records. 106. The view's sources (commits, catch-up). 107. Two bounds of 10,000. 108. REQ-v11-analytics-storage restated. 109. A call counts whether or not the tool reported an error (WR-02 reversed).

**19-14, renumbered (110–115; were 81–86):** 110. Gate time across copies (header times, 5 s, backward steps only). 111. The reset (FU-07) through the journal. 112. `ClockEvidence` for a reset (`wall` at least the request's time, CL-4). 113. The alarm record's retry with the next batch. 114. `clock-reset`'s refusals and writer 0. 115. The reset's limit (plans and holds made during the jump keep their expiry) and its startup refusal.

**Unnumbered entries, numbered here (116–131):**
116. ADR-001 §7 T-M9 and §4.7 item 11: T-M9 measures the handoff delay (Amendment 1) (19-01).
117. ADR-001 §4.3 "No blocking wait": Node's SQLite has no `SETLK_TIMEOUT` (19-01).
118. ADR-001 §4.7 option (ii) and §8 decision 5: decided by Q10, option (1) with I-worker (19-01; D-19-45).
119. Holds store `callerRole` (19-05 (a)).
120. Pseudonyms on plans and holds, `approverKey` and operator keys are under the principal key; a principal switch recomputes them (19-05 (b)).
121. Q2 (a) in code: check-backs recorded `denied`; every `declare_intent` refusal recorded; no-rule tools get `authorized` and `completed`; raw-scan refusals get tool-less records (19-05 (c)).
122. Facts on records that aren't holds are bounded, never refused (19-05 (d)).
123. `ClockEvidence.expiredAtReset` is a number (19-05 (e)).
124. ADR-001 §4.7 item 10: the fingerprint's inputs as built, the route keyed under the content key (19-06).
125. ADR-004 "not in v0": sealing is the manifest; "authorized-path schemas" are the tool pins (19-06).
126. ADR-002 §3 step 3 as built: CI's `fsync_p99` from two 1,000-sample references; full-length cells; Q4 (a); quick runs never judged (19-16).
127. ADR-002 §3 "Several copies": the two-copy cell, reported and not judged (19-16; D-19-45).
128. §3.1's fields required on read and write; caller and gate shape levels; a `writer` record naming writer 0 refused; rule IDs at most 64 bytes (19-FIX-evidence-shape).
129. Roles-only deployments (no journal, rulebook or risk engine) build and write no evidence; analytics take each call and denial from the decision (D-19-04; 19-FIX-noplan-latency).
130. The OIDC adapter: a key set's age from its fetch's start on the larger of the two clocks; the verifier's clock never goes backwards (19-FIX-iv14).
131. Lone UTF-16 surrogates refused at the raw scan, in `canonicalise`, in verified principals (401) and in role-mapping answers (no role) (19-FIX-surrogates, 19-FIX-identity-surrogates).

**19-18 (132–135):**
132. ADR-001 §4.7 terms (D-19-44): copies of one deployment share one machine in 2.0, and the docs say so; copies on several machines (`sharing: 'cluster'`) are the first item after 2.0.
133. ADR-002 §3 method: the benchmark's in-process client sends without a per-request abort signal (board decision 2026-12-10, after an independent review; `HARNESS-CLIENT-NOSIGNAL.md`); judged figures before `66638ac` used the SDK's transport as it is.
134. ADR-001 §4.6: one compaction's lock hold grows with the live state (about 5.9 ms plus 10.7 ms per MiB of small window records on a fast CPU; the 2 s durable wait near 186 MiB); incremental compaction is a Phase 20 item. A skipped compaction for low disk space logs a documented warning.
135. ADR-002 §3: on a fast disk the journal's own encoding CPU dominates (about 7 ms at p99 at N=32 with a zero-cost `fsync`); a Phase 20/22 optimisation target.

## Board-visible items (19-CONTEXT), with status

| # | Item | Status |
|---|---|---|
| 1 | New configuration: `journal`, `evidence`, `manifest` | Signed 2026-12-09 (19-02). Built (19-06, 19-07, 19-09). Added during the run: `evidence.enableCheckpointsAtSeq` (19-13): for the board's review |
| 2 | Inline rulebooks refused in enforce mode | Decided (Q3 (b)). Built (SL-1); CHANGELOG |
| 3 | The `mcpack` bin; `mcpack-approve --journal` | Signed. Built (19-10; `--checkpoints` 19-13; `clock-reset` 19-14; `--journal` 19-12); exit codes 0–4 as `mcpack-approve`'s |
| 4 | New public exports | Signed (with `verifyEvidenceChain`, without `memoryCheckpointStore`). Built: `fileEvidenceSink`, `verifyEvidenceChain` and the types listed in the CHANGELOG ("New exports (Phase 19)"); `MCPackConfig.manifest`, `.journal`, `.evidence`; `MCPackHandle.metrics()`; `MCPackApproverListener.active`; `'journal_unavailable'`. Checked against `git diff 9b4a8af -- src/index.ts src/types.ts` |
| 5 | Approver listener: standby, the per-deployment socket | Signed. Built (19-12); a paused holder is taken over within about 20 s (F-1's fix); the listener binds a temporary name (`.l<pid><n>`) and renames it into place |
| 6 | Default evidence files under the journal directory | Signed. Built (19-09); deleting old files is the operator's job (documented) |
| 7 | What the gate writes to disk; `node:sqlite`'s ExperimentalWarning | Signed (accepted at 19-02). Built. The layout also holds `journal.restore.tmp`, `journal.compact.tmp`, `journal.kept`, `duties/<name>.hb`, `approver/`, `evidence/`; a worker thread per copy holds the write lock's connection (I-worker) |
| 8 | CI additions | Signed. Built: `journal-multi` (Docker, loop mount with `sudo`, the C shim, the quick soak), `journal-macos`, the durable latency step, `lock-handoff.yml` (manual), `soak.yml` (weekly; not yet run, see the review list) |
| 9 | `mcpack.enforceReady` becomes `true` | **Decided by the board, 2026-12-10: two switches** ("Release guard decision"). `enforceReady: true` on D-19-36's evidence; `sameUserCheckReady: false` (pre-approved 2026-12-09), which Phase 21 sets with the board's OK. Built and tested |
| 10 | Deployment requirements in the docs | **Done in this plan, for the board to accept:** a local filesystem (network filesystems, tmpfs and ramfs refused), copies' clocks within 5 s, storage guidance, copies on one machine only (D-19-44), Windows through WSL: `docs/journal.md`, the README, the CHANGELOG |
| 11 | A fifth key, `principal` | Signed. Built (EVD-3); breaks Phase 18 key files (CHANGELOG) |
| 12 | Evidence and journal formats; CRC-32 | Signed. Built; CRC-32 through `zlib.crc32` confirmed on Node 22.13.0. Errata: the torn-tail limit (board review) |
| 13 | `policyHash` in hex | Signed. Built (19-06); CHANGELOG |

## Board review list

Every item the board must accept or decide, the recommendation first.

1. **Item 9, the release guard.** Recommend `enforceReady: true` plus `"sameUserCheckReady": false`, which Phase 21 sets, so no build is published before the separate-OS-user check exists. D-19-36's evidence all passes (above); the second field was pre-approved on 2026-12-09. **Decided 2026-12-10, as recommended** ("Release guard decision").
2. **Accept this phase-gate record**: the success criteria, the 19 requirements, the T-* tests, the closed Phase 18 deferrals and the ADR change log for Phase 20, as above. Recommend accepting; one gap is named in item 13.
3. **Delete the remote branch `feature/19-01-lock-handoff`** (destructive, so the board's call). Recommend deleting it, then the local branch with `git branch -d`: it was pushed only to start T-M9's CI sessions, it is fully merged into the phase branch, and its reports are kept in `19-01-reports/`.
4. **Compaction's kept file and the raw-data deadline.** Recommend confirming "evidence first": a kept file holding evidence the sink hasn't acknowledged outlives the raw-data deadline, with one warning, while D9 still refuses calls at the buffer limit. Board decision 9 covered only an unreachable checkpoint store; the alternative (the snapshot restates unacknowledged evidence so the kept file can always go at the deadline) is more work and could be Phase 20's.
5. **Compaction's size trigger.** Recommend confirming that the board's "100mb" means 100 MiB (104,857,600 bytes), as built: compaction by size at 100 MiB and twice the last snapshot, no floor, no cap (`COMPACTION-TRIGGER.md`).
6. **The benchmark client (decided 2026-12-10; for the record).** Recommend accepting the record: the judged durable run used an in-process client that sends without a per-request abort signal, removing an SDK 2.4.0 / Node 22 `AbortSignal.any` cleanup artifact; an independent AI review (Gemini) investigated it on its own, confirmed the cause and judged the change "adopt with changes", and the changes were applied. `--client-transport sdk` stays available for comparison; recommend keeping it.
7. **Filing the SDK issue.** Recommend filing the draft in `HARNESS-CLIENT-NOSIGNAL.md` with the MCP TypeScript SDK, after checking it against the latest 2.x release: any long-running 2026-era client pays the stall, and the draft has a self-contained reproduction and names no user. It is an outward-facing step, so the board decides; it is not filed.
8. **The security fixes made during the run.** Recommend accepting them: IV-14's R1 and R2 in `packages/mcpack-oidc` (a key's age on two clocks, so a backward wall-clock step can't keep a retired key; a key set's age from its fetch's start; token `exp`, `nbf` and `iat` on a clock that never goes back); F-1 and its residual (two copies starting at once no longer both claim a duty); CL-1 (a clean shutdown no longer drops a clock record it logged); CL-4 (one shared reset time, so a plan expired at the old time can't be paid after a two-copy reset); rule AR after a content-key switch (a caller could act as operator on their own carried dead letter; now refused, fail closed); lone surrogates refused at ingress and in identity strings.
9. **Known limitations, documented in the CHANGELOG and the docs.** Recommend accepting them for 2.0:
   - copies of one deployment on one machine only (D-19-44);
   - a second busy copy adds up to about one flush to a call's tail (measured; D-19-45);
   - one compaction's lock hold grows with the live state (the 2 s durable wait near 186 MiB of small records on a fast CPU); incremental compaction in Phase 20;
   - an operator can't close an approved plan in 2.0, only deny holds; a plan-revoke command is a Phase 20/22 candidate;
   - plans and holds created during a forward clock jump keep their later expiry after a reset (listed by ID at the reset);
   - `verifyHoldWebhook`'s replay window is about one clock step wide after a backward wall-clock step (events are notifications only; Phase 20);
   - a duty holder that can't write its heartbeat file isn't taken over until it stops;
   - `handle.destroy()` returns no promise, and after the last copy stops the sink can trail the journal by a few records;
   - the default local `checkpoints.jsonl` is no tamper alarm and isn't rotated;
   - the hash method can't be configured; a check-back after a principal-key switch reads as unknown (fails closed);
   - approver decisions under a call flood wait behind the flood's flushes (D-19-46's limits hold; a priority lane is a Phase 20/22 item).
10. **Public additions made during the run.** Recommend accepting them as documented:
    - the config key `evidence.enableCheckpointsAtSeq` (19-13);
    - the reworded "behind the checkpoint store" refusal (19-13), whose old second option pointed at a command that can't act there;
    - analytics counting a call whose tool reported an error (WR-02 reversed, 19-11);
    - the torn-tail limit errata (the signed "4 MiB" is one maximum batch, 44 bytes more, 19-04);
    - process exit code 75 and the refusal rule `journal.superseded` for a draining copy, and the new operator lines (19-08, 19-12, 19-14);
    - the per-event `HoldEvent.seq` (19-12);
    - writer 0 for offline tools (19-10);
    - the low-disk compaction warning (its text is in the CHANGELOG);
    - dropping expired operation records at compaction (a CTO-proposed addition to D-19-27's drop list).
11. **Two metrics proposals.** Recommend keeping both internal for 2.0 and deciding with the ADR-004 revision in Phase 20: `metrics().clock.recordsLost` (19-14) and compaction's write-lock holds (19-FIX-mc5-fairness D). Each would be a new optional public field.
12. **Item 10, the deployment requirements.** Recommend accepting the docs as written (`docs/journal.md`, README, CHANGELOG).
13. **The 10-million-call soak (T-S1).** Recommend dispatching `soak.yml` once after the merge and recording it in Phase 20: it can't run before, because GitHub registers a workflow only from the default branch. T-S1's quick soak and the 2 GiB reopen pass; the full soak isn't in D-19-36's list.

## The CTO's carry list during the run: where each item landed

| Carry item (19-PLAN-OUTLINE) | Landed in |
|---|---|
| Board review: `enableCheckpointsAtSeq`, the reworded refusal, analytics counting tool errors, the torn-tail errata | Board review list, item 10; CHANGELOG |
| Delete the remote branch `feature/19-01-lock-handoff` | Board review list, item 3 |
| D-19-44's one-machine limit in `docs/journal.md`, the README and the CHANGELOG | Docs: all three |
| Roles-only analytics wording (`docs/analytics.md` lines 5 and 169; CHANGELOG) | Docs: `docs/analytics.md`, CHANGELOG |
| `docs/manifest.md` cleanup and the mkdocs nav | Docs: `docs/manifest.md`; `mkdocs.yml` nav (manifest, journal, evidence) |
| The stale `AnalyticsEvent` comment in `src/types.ts` | Phase 20 carry (Task 1 changes nothing in `src/`) |
| Generic `canonicalise` startup messages; tool results with lone surrogates not kept for a retry | Docs: CHANGELOG known limits; Phase 20 carry (naming the field) |
| `scripts/release-guard.mjs` uses `process.exit` | Fixed here (`a9df37f`) |
| ADR change-log numbering collisions (19-07/19-10, 19-09/19-11, 19-12/19-14) | This record: renumbered (99–115) |
| 19-08's items: the cheaper read path, the Electron self-check fix, analytics catch-up wiring, writer records for writers ≥ 1 | Resolved in 19-08 (its summary, "Carry items, resolved") |
| 19-16's two-copy cell (D-19-45) | Done in 19-16; reported in CI and the judged run |
| Document the two-copy cost and the WSL 2 tail; exit 75 and `journal.superseded` on the board-visible list | Docs: `docs/journal.md` ("What a second busy copy costs", "Windows through WSL"); board review list, item 10 |
| 19-16's borderline cells (plan-gated N=32; no-plan N=32 with checkpoints) | Settled by the judged run (13.1 and 3.45 ms of margin) |
| The kept file outliving the raw-data deadline | Board review list, item 4 |
| An operator can't close an approved plan | Board review list, item 9; Phase 20 carry |
| A priority lane for approver decisions (D-19-46) | Phase 20 carry |
| Thread the hash method through the gate | Phase 20 carry |
| `handle.destroy()` returns no promise; the sink trailing after the last copy stops; a final drain on close | Docs: `docs/journal.md` ("Stopping a copy"), `docs/evidence.md`, CHANGELOG; Phase 20 carry |
| F-1 and MC-5 in flight before 19-17's run | Fixed (F-1: `b3b8508`, `9a0e606`; MC-5: 19-FIX-mc5-fairness, then 19-15's option B) |
| Compaction's hold under the lock: follow-ups B, C, D | B done (19-15 follow-up: the hold went from about 620 ms to about 22 ms); C (reloading a replaced file before the lock) Phase 20 carry, with incremental compaction (MC-5c here: the other copy's first flush after a compaction held 8 ms); D's public field: board review list, item 11 |
| A paused duty holder taken over in about 20 s (F-1) | Docs: `docs/journal.md`, `docs/approvals.md`, `docs/evidence.md`, CHANGELOG |
| The security fixes | Board review list, item 8 |
| Known limitations (`verifyHoldWebhook`, the heartbeat) | Board review list, item 9; CHANGELOG; Phase 20 carry (the replay window) |
| The WSL 2 board machine's clock | This record ("Judged latency") |
| Phase 20: merge the canonicalisers; a byte cap on scopes; a tool-error flag on `completed` evidence; roles-only deployments run no hold sweep | Phase 20 carry |
| Today's decisions: the benchmark client; the SDK issue; the 100 MiB trigger; the low-disk warning; compaction's lock hold; the journal's encoding CPU | Board review list, items 5 to 7 and 10; CHANGELOG; Phase 20 carry; ADR items 132–135 |

## Phase 20 carry list

1. **Incremental compaction**: write the snapshot in parts, so one compaction's lock hold no longer grows with the live state (the 2 s durable wait near 186 MiB); with it, reload a replaced journal before the lock (19-FIX-mc5 C).
2. **The journal's encoding CPU** (Phase 20 or 22): about 7 ms of p99 at N=32 with a zero-cost `fsync`; cheaper encoding, or work off the event loop; decide with 19-08's worker-side append, `fsync` and release.
3. **A priority lane for approver decisions** under a flood, then revisit FL-3's 2× ratio (D-19-46; Phase 20 or 22).
4. **Thread the hash method through the gate** (`keyedDigest`'s callers and `statement.ts`, about 15 call sites) and test a method switch end to end.
5. **`handle.destroy()` returning a promise**, so a server can wait for the journal to close; and whether a final evidence drain on close is cheap.
6. **A plan-revoke command** for operators (Phase 20 or 22).
7. **`verifyHoldWebhook`'s replay window** after a backward clock step (a high-water mark beside the caller's `seen` map).
8. **One canonicaliser** (`canonicalise` and the journal's `canonicalJson`); with it, startup messages that name the field for a lone surrogate in configuration.
9. **The ADR-004 revision itself** (REQ-v2-adr004-v1), with items 20–135 above, and the two metrics proposals (board review list, item 11).
10. **19-15's remainders:** plan-declaration and approval-queue admission merges after a switch; the check-back's pseudonym comparison after a principal-key switch; old-key truncated facts on carried holds; per-field near-cap warnings; the delivery duty re-reading positions after a reload.
11. **Checkpoints:** `checkpoints.jsonl` rotation; a copy that skips startup's extend doesn't write a given `enableCheckpointsAtSeq` confirmation (19-12 deviation 4); strict validation of a store's `latest` if `Checkpoint` gains optional fields.
12. **Small cleanups:** the stale `AnalyticsEvent` comment in `src/types.ts`; the D9 rule names and count still added in `serve.ts` rather than `D9_RULES` and the gate's counter (19-09 carry); `markDry` without a caller in `src/plans/admission.ts` (19-05); `chain.maxTime`'s name (19-14); the `Date.now` defaults in the plan, hold and quota stores (19-FIX-iv14).
13. **Evidence format questions:** an optional tool-error flag on `completed` evidence (19-11); whether a run on approval's `authorized` record should come after its `approval` record in the chain (19-17 O-3).
14. **Identity and time:** a byte cap on scopes; `isUsablePrincipal` checking lone surrogates for principals handed to `createGate` directly; the session-handle TTL and duty liveness on the wall clock; the SDK's auth-info expiry check (19-FIX-iv14, 19-FIX-identity-surrogates).
15. **Roles-only deployments run no hold sweep** (Phase 18 behaviour; bounded by operation IDs and plans, not calls).
16. **The 10 M soak:** dispatch `soak.yml` once on `main` and record it (board review list, item 13).
17. **The RC19 test server's start-up line** ("another copy holds the listener duty" while its own claim is still running): one line in `test/harness/rc19-server.ts`.
18. **`tsx` as a dev dependency** (19-16 deviation 11: the spawned latency runs use `npx`); a board call if wanted.

## Phase 21 carry list

1. **Set `package.json` `mcpack.sameUserCheckReady` to `true`** once the separate-OS-user start-up check (ADR-001 decision 11; T-J2, T-J4 to T-J6) is built and tested, with the board's OK; in the same commit, change `test/release-guard.test.ts`'s case for the repository (today it expects the refusal naming Phase 21). Until then the release guard refuses to publish ("Release guard decision").
2. D9's watch branch becomes public with watch-only mode; decide whether watch mode charges quotas (19-09).

## Notes for the CTO

- **The judged run was not rerun**, as instructed; it is cited from `19-LD-latency.md` and `19-16-reports/board-machine.json`.
- **`19-LD-latency.md`'s heading.** The plan's verify reads the judged rows from `## Judged run` to the end of the file, and the record's heading was "The board's judged run". It now reads "Judged run: the board's run on its machine (2026-12-10)" (`446453c`); the rows are unchanged, and the superseded run's rows carry no profile column, so the verify reads the right ones.
- **Files outside the plan's list:** `mkdocs.yml` (the nav: manifest, journal, evidence; 19-06 and 19-10 carry), `docs/proxy.md` and `docs/analytics.md` (stale Phase 18 text and the roles-only wording). In `.planning/REQUIREMENTS.md`, Phase 18's 35 rows now read Complete (PR #3 merged 2026-12-09), beside ticking Phase 19's 19.
- **`test/release-guard.test.ts` is unchanged.** Its 13 tests pass against the fixed guard. When Task 2 changes the file for item 9, a test that the guard never calls `process.exit` (as the invisible check's slow-reader test) could join it.
- **Task 2's text changes after the board:** done for `package.json`, `scripts/release-guard.mjs`, `test/release-guard.test.ts`, the CHANGELOG's "Release guard" bullet and the "Release guard decision" section. Still to do after the merge: `STATE.md`, ROADMAP's 19-18 tick and Phase 19's line. `CLAUDE.md` still says the guard blocks publishing "until Phase 19 sets `mcpack.enforceReady: true`"; it is the CTO's file to update.
- **The README example** now seals its rulebook in a manifest with a journal; its manifest passes `mcpack manifest hash` as written (`"tools": []`, so the first start prints the pins, as `docs/manifest.md`'s workflow says).
