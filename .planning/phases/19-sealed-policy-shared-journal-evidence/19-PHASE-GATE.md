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
| T-S1 | 19-15 | `test/harness/journal-soak.ts`: `--quick` in CI `journal-multi`; `--reopen-2gib` (2,113.9 MiB reopened in 16.3 s, 19-15); `--full` (10 M calls) in `soak.yml` | PASS: the quick soak (CI) and the 2 GiB reopen (19-15). **The 10 M soak: PASS** on `main` (b444e33), dispatched right after the merge on 2026-12-11 (run 48802570413, about 25 min): 10,000,000 calls in 1,406 s, 100 compactions, largest journal 102.2 MiB (bound 132 MiB), largest snapshot 0.9 MiB (bound 2 MiB), resident memory growth 99.3 MiB (bound 256 MiB); the 2 GiB reopen on the runner took 23.6 s (2,113.9 MiB, peak memory 65.8 MiB above before the open). It runs weekly from now on |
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

## Duty review (19-FIX-duties)

**Why.** F-1 (two copies starting at once both claimed a duty; fixed in `b3b8508` and `9a0e606`) went to the board as security fix (2) (board review list, item 8). Before accepting it, the board had the whole duty mechanism reviewed independently at `b9091b0` (Task 2's guard merged), against four claims the CTO put to the reviewers:

| Claim | What was claimed | What the reviews found |
|---|---|---|
| C1 | Two copies starting at once never both hold a duty | **Partly.** It held when a copy's first round of work is quick (Gemini: 0 overlaps in 20 rounds of 2 to 4 fresh copies and 10 rounds after a clean stop; Claude: 0 in 6 scaled rounds of 3 copies). Broken by a slow first round (I-3), a freed lock (I-4), an unwritable heartbeat (I-8), the startup extend (I-9) and wall-clock steps (I-6). Gemini's "busy-lock storm" (T1c) needs an outside process holding the lock files every 20 ms, which nothing in a deployment does (Claude) |
| C2 | A paused holder is taken over in about 20 s; a killed one's duty moves in about 5 s | **Partly.** A killed holder: 4.71 to 4.75 s in 5 trials. A paused one: 19.0 s normally, but 21.7 s after a −2.6 s wall-clock step (the board machine's cadence) and 33.5 s after −15 s, and a +20 s step during a 6 s stall caused a spurious takeover (I-6); a third copy could take every duty from a live takeover holder (I-4) |
| C3 | Overlapping holders, in the short window of a takeover, can't cause a meaningful double effect | **Doesn't hold.** Four double effects or losses: the kept file (I-1), the sweep's second `uncertain` record (I-2), a configured file sink's duplicate lines (I-5), the listener removing another copy's socket (I-7). Audited and sound (Claude): held calls (CAS before dispatch), dead-letter re-dispatch, compaction itself, delivery cursors and the drain position, local checkpoint appends, the offline tools. Detection is enough only once I-1, I-2 and I-5 are fixed |
| C4 | Visibility: (a) log every takeover; (b) a `journal verify` check of the epoch history for overlaps | **(a) adopt; (b) reject as proposed** (both reviewers): epoch records can't tell a takeover from a clean handover, compaction drops their history, and a takeover is normal recovery, not damage. Replaced by informational `verify` output with a `cause` field (Phase 20 carry) |

**The reviewers and what each did:**
- **Gemini 4 Neon** reviewed the duties at `b9091b0` with its own multi-process harness (simultaneous starts, liveness, clock edges, double effects) and found **I-1 to I-10**. It then reviewed the CTO's proposed fixes (stage 2): it rejected I-4's fix as proposed, asked for changes to the others, and added the `resign()` timer leak (folded into I-3), the drain's `wasSending` ordering, a claim's `durable_timeout` leaving a phantom epoch record, and the clean-stop 0's interplay with I-6. Its suite was rerun on engineer A's build (below).
- **A fresh Claude reviewer** reran Gemini's tests, wrote its own (a two-process listener race, deterministic in-process duty scenarios, scaled multi-process checks), prototyped the fixes behind environment switches, **rejected the I-4 fix** (it conflicts with F-1's touch at lock time: as written a killed holder's duty never moves, done carefully it moves in about 17 s, not 5) and proposed the "watch" that was built, corrected several fixes, and found what both had missed: M-1 (I-2 needs no overlap: one process is enough) and **N-1 to N-3** (its M-2 to M-4). It also corrected the first review's evidence: T3c's 27 of 30 was inflated (9 to 11 of 40 in a real two-process race), T1c needs an outside process.
- **Codex** started a third review and was stopped three times by OpenAI's safety filter. Before stopping, it confirmed I-1, I-2, I-5, I-6 and I-7.
- **The CTO** wrote the proposed fixes, which went to both fix reviewers before any code. **The board approved fixing everything in Phase 19** (2026-12-10). Four engineers (A to D) built the fixes on their own branches, each issue reproduced first and each fix with a test that fails on `b9091b0`; all four are merged into `feat/19-sealed-journal` at `0a5710d`. Their summaries: `19-FIX-duties-A-SUMMARY.md` to `19-FIX-duties-D-SUMMARY.md`.

**The findings and their fixes:**

| ID | Finding | Found / confirmed by | Fix, as built | Engineer | Tests (fail on `b9091b0`, pass now) |
|---|---|---|---|---|---|
| I-1 (critical) | `journal.kept` was deleted by its name outside the write lock; a copy that paused between settling it and deleting it could, on resuming, delete a newer kept file another copy made: unsent evidence lost, the next start refused | Gemini (T3b); Claude; Codex; both fix reviews: drop the proposed inode check | Deleted only inside `writer.exclusive`, after catch-up, while `mcpack/compaction` still names that compaction with `kept: null`; when nothing waits, deleted before compaction releases the lock; a failed deletion is logged (new line) and retried at the next compaction or start | B | `test/compaction.test.ts` "I-1 …" (8 tests, T3b and its deadline form); `test/multi-copy/compaction-kept.multi.ts` (T3b across real processes, 5 runs) |
| I-2 (high) | The sweep had no epoch fence and re-marked an execution `uncertain`: two records and two `hold.uncertain` events with different `eventId`s; also in one process, when a run's timeout settled after the sweep's `copy_died` (Claude's M-1) | Gemini (T3a); Claude (M-1); Codex | An execution is marked `uncertain` once; every sweep commit carries the sweep duty's fence (one helper for all 8 sites); `hold/` read fresh | C | `test/holds.test.ts` (two sweepers; M-1 twice); `test/multi-copy/sweep-review.multi.ts` (T3a, both orders) |
| I-3 (high; Claude: medium) | Heartbeats started only after a duty's first round of work, so a slow first round let another copy take it over | Gemini (T1d); Claude; Gemini stage 2: `resign()` during the first round leaked a timer | The heartbeat timer starts before the first round; both timers cleared on a resign or stop during it | A | `test/duties.test.ts` I-3 (2); `test/multi-copy/duties-review.multi.ts` I-3 |
| I-4 (high; Claude: medium) | A freed lock (a paused holder resumed or killed) let a third copy take every duty from a live takeover holder | Gemini (T2b); Claude (two in-process paths). **Both rejected the CTO's fix** | Claude's "watch": the copy that gets a freed lock claims at once when the heartbeat is missing, 0, its own, or seen still; otherwise it watches up to two beats and leaves the duty to a holder that beats. A killed holder's duty still moves in about 5 s | A | `test/duties.test.ts` I-4 (3, plus the kill timings); `duties-review.multi.ts` I-4 (T2b, two forms); Gemini's T2b on A's build: no steal, max epoch 2 |
| I-5 (medium-high) | A configured `fileEvidenceSink({ dir })` lacked the default sink's lock and reopen: duplicate lines after a duty came back (T3d) | Gemini; Claude; Codex; Gemini stage 2: register the reopen inside the sink | The sink registers its reopen privately; `assemble` finds a configured one; it is written only under the drain duty's lock and rereads its files before sending | D | `test/evidence-sink.test.ts` I-5 (configured; default as control); `test/multi-copy/evidence-review.multi.ts` T3d |
| I-6 (medium; Claude: low-medium) | Takeover timing used the wall clock: −2.6 s step 21.7 s, −15 s 33.5 s, a spurious takeover after +20 s | Gemini; Claude; Codex | A standby reads the heartbeat every beat and times its stillness on its steady clock; it tries as soon as 15 s have passed; every write moves the heartbeat; a just-started copy waits a full 15 s. A paused holder is taken over about 15 to 16 s after its last beat. No "half a retry" slack (A: it would break the 15 s promise) | A | `test/duties.test.ts` I-6 (6); `duties-review.multi.ts` (−15 s, +20 s scaled); Gemini's clock edges on A's build: 14.76 s, no spurious takeover |
| I-7 (medium; Claude: low) | The listener read its socket's inode after the rename, so in a bind race the loser removed the winner's socket | Gemini (T3c); Claude (9 to 11 of 40); Codex; both: reject renaming the path away to check it | The inode is read before the rename; the remaining check-then-remove race (healed within a beat) and TCP `port: 0` are documented | D | `test/approver-api.test.ts` I-7 (a deterministic race); `evidence-review.multi.ts` (40 races: 13 lost on `b9091b0`, 0 now) |
| I-8 (medium; Claude: low) | An unwritable heartbeat file caused takeover ping-pong | Gemini (T2d); Claude (injected `EACCES`) | A takeover writes the heartbeat first and is abandoned if that fails; logged once per duty (new line); nothing latched, so it recovers | A | `test/duties.test.ts` I-8; `duties-review.multi.ts` I-8 |
| I-9 (medium) | Startup's checkpoint extend held the drain duty's lock without a heartbeat, so a slow extend let another copy take the duty over | Gemini; Claude (by reading) | The extend writes the heartbeat at the lock and every beat until it settles; not reset on release | D | `test/checkpoints.test.ts` I-9; `evidence-review.multi.ts` (a slow extend) |
| I-10 (low) | The drain adopted a position and anchored before checking its fence; remote checkpoint appends weren't fenced | Gemini; Claude (the fence alone is `held`); Gemini stage 2: read the epoch fresh | The fence is read fresh from the journal before adopting a position and before each remote append | D | `test/evidence-sink.test.ts` I-10; `test/checkpoints.test.ts` I-10 |
| N-1 (Claude's M-2) | A clean stop by a copy that had lost a duty reset the live holder's heartbeat to 0, so a standby could claim at once | Claude | A clean stop resets the heartbeat only if the journal's epoch is still its own | A | `test/duties.test.ts` N-1 |
| N-2 (Claude's M-3) | A resumed holder acts as holder until its next retry (up to 5 s); a holder could notice its own pause at once | Claude | Not built: the overlap is harmless once I-1, I-2 and I-5 are fixed (writes refused by the epoch, the sweep stops at its first refusal). Since the DU-6 fix the resumed copy's overdue retry runs at once: the re-test measured the overlap at 7 ms after `SIGCONT` and 102 ms after a 22 s block (was about 5 s). **Phase 20 carry** | — | — |
| N-3 (Claude's M-4) | The sweep duty's stop released its lock while a sweep was still committing | Claude | The duty's stop makes the fence null and waits for the sweep in flight, at most `durableWaitTimeoutMs` | C | `test/holds.test.ts` N-3 (mutation-checked) |
| C4 (a) | No log line on a takeover or a loss | Gemini; Claude | Four operator lines: took over, lost (two forms), gave up (journal unreadable), heartbeat unwritable (A); plus B's kept-file line. Text in the CHANGELOG and `docs/journal.md` | A | `test/duties.test.ts` C4 |
| NEW-1 (Claude's re-test) | Pre-existing, widened by I-2 and I-10: after another copy's compaction restated a duty's record under a new version, the holder's fence named the old version and every commit under it was refused for good. The sweep stopped silently, the drain's position and delivery's cursors stopped being recorded (evidence buffered toward D9's refusals), remote checkpoint appends were blocked. It needs the compacting copy and another duty's holder to be different copies | Claude (re-test, shown on `b9091b0` and on the fixed build; fix prototyped) | A holder's claim is its record's epoch and writer: at each retry (after catch-up) and each beat (from what it has read), a holder that finds its own claim under a new version takes that version for its fence, and logs a warning once per claim (new line, inferred from fences handed out, so it can appear without any refusal: `MCPack: warning: the <duty> duty's fence went stale while this copy held it (epoch <n>): … so commits made with the old fence may have been refused. …`, as reworded in `29a4478`). The same epoch under another writer is another copy's claim: the holder gives the duty up | A | `test/duties.test.ts` (split duties over two file stores with a real compaction; same epoch, another writer; renewal at a beat; a silent renewal; the warning once per claim); `duties-review.multi.ts` (copy A compacts; copy B's sweep, drain and events commit again with unchanged epochs) |
| DU-6 handover (a regression, caught by the full gate) | From `0a5710d`, about 2 in 10 DU-6 runs moved the listener in about 10 s, not within the 7.5 s line, after a probe copy was killed: a standby's retry found the duty busy with a beat (I-3 starts the beat timer first; with I-6 a standby's beat awaits a `stat`) and was skipped, so the duty moved a retry interval late | The CTO's full `test:multi`; traced by engineer C | A retry that finds a beat running waits for it, then runs; a beat still skips when anything runs; stop, resign and unregister wait on the same promise. Killed-holder handover back to 5.03 to 5.04 s | A | `test/duties.test.ts` (two tests that failed before: a standby's retry during a beat; a holder's retry during its work's check); DU-6 20 times under load: 5,026 to 5,042 ms |
| CL-1 (a test, not a regression) | The full `test:multi` failed CL-1 once: since I-2's fresh `hold/` scan, the copy on time reads the ahead copy's batches within about 0.1 s rather than about 4.8 s, so it entered the clock alarm before CL-1's "not yet" check. Reading batches stamped 10 s ahead must raise the alarm: correct behaviour | The CTO's full `test:multi`; engineer C | Test only: CL-1 checks each clock state after an explicit catch-up, not on when the copy happens to read; a second case keeps the original setup | C | `test/multi-copy/clock.multi.ts`, 10 times under load: 6 of 6 each time |

**A pre-existing restart refusal, found and fixed (option b, the CTO's decision).** While testing I-1's deadline path, engineer B found that a restart was refused when the checkpoint store was unreachable past a kept file's raw-data deadline and a later compaction ran before the store came back: startup looked for the store's latest checkpoint inside the newer kept file and consulted `alarm_gap` records only without one. Startup now accepts exactly one `alarm_gap` record in the kept file's verified chain naming exactly the unverifiable stretch, and refuses every other shape (none, two, wider or narrower, only in the current journal, altered), with new reasons in the documented refusal. Two residuals are carried (Phase 20). B also made a settle whose deletion fails log the kept-file line (follow-up 1).

**Results the engineers recorded** (focused runs; the full gate on `feat/19-sealed-journal` is the CTO's):
- Gemini's suite on A's build, against its `b9091b0` figures: a killed holder 4.72 to 4.74 s (was 4.71 to 4.75), 0 takeovers; a paused holder 15.07 s (was 19.08); three copies 14.95 s, nothing stolen (C stole all 5); the −2.6 s clock edge 14.76 s (was 21.74); the +20 s edge no spurious takeover.
- New multi-process files: `duties-review.multi.ts` (9 tests at 1:5 timings), `compaction-kept.multi.ts`, `sweep-review.multi.ts` (2), `evidence-review.multi.ts` (3); `approver-duty.multi.ts` (DU-6, 7.5 s line) and `duties.multi.ts` (T-M6) still pass.
- Write-lock cost of I-1 (B, not judged): the settle's new exclusive section about 5 ms per settled kept file, and about 5 ms added to compaction's hold when nothing waits (one directory `fsync`), once per compaction, not per call. Nothing else is on a call's path.

- After the follow-ups (A §7, §8): `duties-review.multi.ts` 10 of 10 five times; `approver-duty.multi.ts` 4 of 4 five times; the full `test:multi` 17 files, 62 passed and 1 skipped.

**The Claude reviewer's re-test** (`CLAUDE-RETEST.md`, on `cc53068`, the fixes merged; its first reviewer's suites and its own scripts rerun, load average under 2):
- **Every I-* and N-* issue closed**, apart from N-2, not built but in effect about 0.1 s: I-1 (T3b: the kept file survives, evidence readable); I-2 (T3a: 1 record, 1 `eventId`); I-3 (no dual hold, 0 of 3 scaled rounds); I-4 (nothing stolen; killed-holder handover unchanged); I-5 (no duplicates with the reopen); I-6 (−2.6 s edge 14.7 s, −15 s 14.5 s, no spurious takeover); I-7 (0 of 40 two-process races, was 9 to 11); I-8 (epochs 1 to 2, no dual samples, was 1 to 4 and 20); I-9 and I-10 (by reading); M-1, N-1 and N-3 (by reading); the C4 lines captured verbatim.
- **C1 holds** (0 of 20 simultaneous starts, 0 of 10 after a clean stop, 0 dual holds under the artificial lock storm, was 1 of 8); **C2 holds, tighter** (a killed holder 4.73 s; a paused one 14.5 to 15.6 s from the signal; a 10 s block, no takeover).
- **The six departures are sound:** I-4's watch under the lock ("better than my prototype"), I-6 without slack, I-9's heartbeat not reset to 0 ("better than my suggestion"), I-5's lookup on the configured object ("necessary"), N-2 deferred, and DU-6's waiting retry.
- **NEW-1 found** (above), with a one-line fix prototyped and the verdict "merge once NEW-1's fix and its test are in"; A built it with the tests asked for. **NEW-2** (a metric for a sweep stopped by a fence refusal) is carried to Phase 20 with the metrics proposals; **NEW-3** (I-9's own write at startup, a narrow ≤5 s overlap) is documented in `docs/journal.md` and the CHANGELOG's known limits.

**The Claude reviewer's NEW-1 re-check** (`CLAUDE-RETEST.md`, "NEW-1 re-check", on `829f993`, branch `retest2`): **NEW-1 closed** (the sweep marks its hold after another copy's compaction, and a beat alone renews the fence within a second). **Epoch plus writer can't let a copy that lost the duty keep committing:** every fenced commit is checked against the copy's view after its catch-up under the write lock, and the renewal would need the journal to show this copy's epoch and writer while another copy holds the duty, which `claim()`'s compare-and-set, compaction's unchanged restatement, unique writer numbers and the offline tools' exclusive presence rule out; shown directly with a lost copy whose successor's claim was restated (no renewal, no commit, the duty given up). The beat-level renewal is sound; the inferred warning is acceptable once it says "may have been refused" (done, `29a4478`); NEW-2 is covered by that warning. **Verdict: safe to merge.**

**Gemini's re-test** (`RETEST.md`, stage 3, on `0dfa40c`, the final code, branch `retest`; every timing run sequential on a quiet machine, load 0.10 to 0.24): **safe to merge.** Every issue closed: I-1 to I-10, N-1, N-3, NEW-1, DU-6 and the C4 lines; N-2 deferred to Phase 20, as agreed (5 ms overlap and a 106 ms give-up after `SIGCONT`, 102 ms after a block, when the retry is overdue; 5 s at worst); the five departures it examined sound (I-4's watch, I-6 without slack, I-5's lookup, which "caught a real gap" in its own stage-2 prototype, I-9's heartbeat not reset, DU-6's waiting retry). Against `b9091b0`:
- **C1 holds:** 0 dual holds in 38 simultaneous-start rounds (20 fresh, 10 after a clean stop, 8 after a clean stop under an outside lock-busy storm; was 1 of 8 there), and 0 overlap samples with an 18 s slow first round (was 90).
- **C2 holds:** a killed holder's duties moved in 4,728 to 4,730 ms in 5 trials, the socket live by 4,737 ms, 0 takeovers; a paused holder taken over in 14,595 to 15,579 ms in every form, with −2.6 s and −15 s clock steps included (were 21.7 and 33.5 s); a third copy stole 0 of 5 duties (was 5 of 5); a +20 s step during a 6.2 to 6.5 s stall gave 0 spurious takeovers; an unwritable heartbeat gave 0 dual holds and one epoch in 22 s (was 20 dual samples and epochs 1 to 4).
- **C3 holds:** one `uncertain` record and one event (was two of each); the kept file survives the resumed copy and its evidence is readable; the explicit file sink across 3 real processes holds `[1, 2, 3, 4, 5]` with no duplicate; 0 of 12 winners' sockets removed in two-process bind races; a stale drain holder neither adopts nor appends.
- **C4 closed for Phase 19:** the takeover, loss, heartbeat and fence lines are emitted and accurate.
- **Four non-blocking follow-ups (R-1 to R-4)**, carried to Phase 20 (items 21, 22, 24 and 29).

**Both reviewers now say the duty mechanism is safe to merge.**

**What goes back to the board:** security fix (2), F-1, with this section (board review list, items 8 and 14).

## ADR change log for Phase 20 (D-19-37: no ADR was edited)

The Phase 20 revision takes these items. Numbering continues from `18-CONTEXT.md` (1–19). Items 20–32 are `19-CONTEXT.md`'s; 33–98 are as the plan summaries numbered them; **renumbered here:** 19-10's 44–49 are 99–104, 19-11's 53–57 are 105–109, 19-14's 81–86 are 110–115 (they collided with 19-07's, 19-09's and 19-12's); the unnumbered entries of 19-01, 19-05, 19-06, 19-16 and the fixes are 116–131; 19-18's own are 132–135; the duty review's (19-FIX-duties) are 136–139. Each summary has the full text; this list names each item.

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

**19-12 (81–87):** 81. Duties as built (1 s heartbeat, 15 s liveness, 5 s retry, epochs, fencing; F-1's takeover rule: a stale heartbeat seen unchanged twice, about 20 s for a paused holder; since the duty review, about 15 to 16 s on the steady clock, item 136). 82. Local sinks and checkpoint stores need the drain lock. 83. ADR-004 decision 10 as built (health request, rename-into-place, `mcpack-approve --journal`). 84. Delivery tails by `readAfter`; `outboxRetention`. 85. Authority reads catch up first; a superseded copy refuses them. 86. ADR-003 §5.8 FL-3 replaced by D-19-46. 87. The drain's position read once at startup.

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

**19-FIX-duties (136–139):**
136. ADR-001 §4.7 item 8, as fixed: a standby reads the heartbeat every beat and times its stillness on its steady clock (a paused holder taken over about 15 to 16 s after its last beat; a just-started copy waits a full 15 s); heartbeats start at the lock, before the first round; every write moves the heartbeat; a copy that gets a freed lock watches a beating takeover holder for up to two beats and leaves it the duty; a takeover needs its heartbeat written; a clean stop resets the heartbeat only for its own epoch; a retry that finds a beat running waits for it; a holder's claim is its record's epoch and writer, and its fence follows the record's version when another copy's compaction restates it; the takeover, lost, gave-up, heartbeat and fence-renewed lines (I-3, I-4, I-6, I-8, N-1, DU-6, NEW-1, C4 (a)).
137. ADR-001 §4.6: the kept file is deleted only under the write lock, by the compaction the record names with `kept: null`; when nothing waits it is deleted before the lock is released; a restart behind two compactions accepts exactly one `alarm_gap` in the kept file naming the unverifiable stretch (I-1; B's pre-existing fix).
138. ADR-003 §5.10: an execution is marked `uncertain` once, also when its own timeout settles after `copy_died`; the sweep's commits carry the sweep duty's fence, and its stop waits for a sweep in flight (I-2, N-3).
139. ADR-004 `EvidenceSink` and decision 7: a configured `fileEvidenceSink` gets the default sink's lock and reopen; a drain holder reads its epoch fresh before adopting a position or appending to a remote checkpoint store; startup's extend beats under the drain lock (I-5, I-9, I-10). ADR-004 decision 10: the listener reads its socket's inode before the rename; with several copies over TCP, a fixed port (I-7).

## Board-visible items (19-CONTEXT), with status

| # | Item | Status |
|---|---|---|
| 1 | New configuration: `journal`, `evidence`, `manifest` | Signed 2026-12-09 (19-02). Built (19-06, 19-07, 19-09). Added during the run: `evidence.enableCheckpointsAtSeq` (19-13): for the board's review |
| 2 | Inline rulebooks refused in enforce mode | Decided (Q3 (b)). Built (SL-1); CHANGELOG |
| 3 | The `mcpack` bin; `mcpack-approve --journal` | Signed. Built (19-10; `--checkpoints` 19-13; `clock-reset` 19-14; `--journal` 19-12); exit codes 0–4 as `mcpack-approve`'s |
| 4 | New public exports | Signed (with `verifyEvidenceChain`, without `memoryCheckpointStore`). Built: `fileEvidenceSink`, `verifyEvidenceChain` and the types listed in the CHANGELOG ("New exports (Phase 19)"); `MCPackConfig.manifest`, `.journal`, `.evidence`; `MCPackHandle.metrics()`; `MCPackApproverListener.active`; `'journal_unavailable'`. Checked against `git diff 9b4a8af -- src/index.ts src/types.ts` |
| 5 | Approver listener: standby, the per-deployment socket | Signed. Built (19-12); a paused holder is taken over about 15 to 16 s after its last beat (F-1's fix, then the duty review's I-6); the listener binds a temporary name (`.l<pid><n>`) and renames it into place, reading its own inode before the rename (I-7) |
| 6 | Default evidence files under the journal directory | Signed. Built (19-09); deleting old files is the operator's job (documented) |
| 7 | What the gate writes to disk; `node:sqlite`'s ExperimentalWarning | Signed (accepted at 19-02). Built. The layout also holds `journal.restore.tmp`, `journal.compact.tmp`, `journal.kept`, `duties/<name>.hb`, `approver/`, `evidence/`; a worker thread per copy holds the write lock's connection (I-worker) |
| 8 | CI additions | Signed. Built: `journal-multi` (Docker, loop mount with `sudo`, the C shim, the quick soak), `journal-macos`, the durable latency step, `lock-handoff.yml` (manual), `soak.yml` (weekly; not yet run, see the review list) |
| 9 | `mcpack.enforceReady` becomes `true` | **Decided by the board, 2026-12-10: two switches** ("Release guard decision"). `enforceReady: true` on D-19-36's evidence; `sameUserCheckReady: false` (pre-approved 2026-12-09), which Phase 21 sets with the board's OK. Built and tested |
| 10 | Deployment requirements in the docs | **Accepted by the board (2026-12-11).** Done in this plan: a local filesystem (network filesystems, tmpfs and ramfs refused), copies' clocks within 5 s, storage guidance, copies on one machine only (D-19-44), Windows through WSL: `docs/journal.md`, the README, the CHANGELOG |
| 11 | A fifth key, `principal` | Signed. Built (EVD-3); breaks Phase 18 key files (CHANGELOG) |
| 12 | Evidence and journal formats; CRC-32 | Signed. Built; CRC-32 through `zlib.crc32` confirmed on Node 22.13.0. Errata: the torn-tail limit (board review) |
| 13 | `policyHash` in hex | Signed. Built (19-06); CHANGELOG |

## Board decisions (2026-12-10 and 2026-12-11)

The board decided every item of the review list below.

| Item | Decision |
|---|---|
| 1. The release guard (item 9) | Two switches: `enforceReady: true`, `sameUserCheckReady: false` until Phase 21 (2026-12-10; "Release guard decision") |
| 2. This phase-gate record | Accepted |
| 3. The remote branch `feature/19-01-lock-handoff` | Deleted (2026-12-10) |
| 4. Compaction's kept file: "evidence first" | Accepted. Asked how it aligns with an external evidence ledger, the answer was that evidence first keeps the ledger gap-free: no evidence is dropped before the sink has it. Phase 20 carries "carry unconfirmed evidence forward at compaction so the raw-data file can go on time", alongside the evidence-ledger sink work |
| 5. Compaction's size trigger | 100 MiB, and twice the last snapshot, as built |
| 6. The benchmark client | Accepted, with the record |
| 7. Filing the SDK issue | Later. The research found the root cause in Node's own `AbortSignal.any` cleanup (fixed in Node 24.16 and later and 26.1 and later, not in 22.x), which the SDK's per-request signals trigger |
| 8. The security fixes | All accepted: (1), (3), (4) and (5) as built; (2), F-1, through item 14; (6) with descriptive ingress refusals (echoing the request ID and a decision ID) moved to Phase 20 |
| 9. The known limitations | All accepted, both groups (the CHANGELOG's Phase 19 known limits and this list) |
| 10. The public additions made during the run | All accepted |
| 11. The two metrics proposals | Kept internal; decided with the Phase 20 ADR-004 revision, together with a fence-refusal count (Phase 20 carry, item 28) |
| 12. The deployment requirements (board-visible item 10) | Accepted, as documented |
| 13. The 10-million-call soak (T-S1) | Dispatch `soak.yml` once right after the merge to `main`, record it in Phase 20, then weekly |
| 14. The duty review and its fixes, with F-1 | Accepted as built |

**Also recorded:** engineer D's last fix (`19-FIX-duties-D-SUMMARY.md` §7, merged at `14c9389`) is a test fix: CI failed `I-5 (default sink)` once because the test counted evidence before a call's `completed` record had landed (it is written after the call answers, and rides the next flush or the 20 ms idle timer). The I-5 and T3d tests now wait for the evidence they count. A test race found by CI, not a product problem.

## Board review list

Every item the board must accept or decide, the recommendation first.

1. **Item 9, the release guard.** Recommend `enforceReady: true` plus `"sameUserCheckReady": false`, which Phase 21 sets, so no build is published before the separate-OS-user check exists. D-19-36's evidence all passes (above); the second field was pre-approved on 2026-12-09. **Decided 2026-12-10, as recommended** ("Release guard decision").
2. **Accept this phase-gate record**: the success criteria, the 19 requirements, the T-* tests, the closed Phase 18 deferrals and the ADR change log for Phase 20, as above. Recommend accepting; one gap is named in item 13. **Decided: accepted.**
3. **Delete the remote branch `feature/19-01-lock-handoff`** (destructive, so the board's call). Recommend deleting it, then the local branch with `git branch -d`: it was pushed only to start T-M9's CI sessions, it is fully merged into the phase branch, and its reports are kept in `19-01-reports/`. **Decided: deleted (2026-12-10).**
4. **Compaction's kept file and the raw-data deadline.** Recommend confirming "evidence first": a kept file holding evidence the sink hasn't acknowledged outlives the raw-data deadline, with one warning, while D9 still refuses calls at the buffer limit. Board decision 9 covered only an unreachable checkpoint store; the alternative (the snapshot restates unacknowledged evidence so the kept file can always go at the deadline) is more work and could be Phase 20's. **Decided (2026-12-11): accepted.** Asked how it aligns with an external evidence ledger, the answer was that evidence first keeps the ledger gap-free; carrying unconfirmed evidence forward at compaction, so the raw-data file can go on time, is a Phase 20 item (carry list, item 30).
5. **Compaction's size trigger.** Recommend confirming that the board's "100mb" means 100 MiB (104,857,600 bytes), as built: compaction by size at 100 MiB and twice the last snapshot, no floor, no cap (`COMPACTION-TRIGGER.md`). **Confirmed by the board, 2026-12-10: 100 MiB.**
6. **The benchmark client (decided 2026-12-10; for the record).** Recommend accepting the record: the judged durable run used an in-process client that sends without a per-request abort signal, removing an SDK 2.4.0 / Node 22 `AbortSignal.any` cleanup artifact; an independent AI review (Gemini) investigated it on its own, confirmed the cause and judged the change "adopt with changes", and the changes were applied. `--client-transport sdk` stays available for comparison; recommend keeping it. **Decided: accepted, with the record.**
7. **Filing the SDK issue.** Recommend filing the draft in `HARNESS-CLIENT-NOSIGNAL.md` with the MCP TypeScript SDK, after checking it against the latest 2.x release: any long-running 2026-era client pays the stall, and the draft has a self-contained reproduction and names no user. It is an outward-facing step, so the board decides; it is not filed. **The board's answer (2026-12-10): later.** A research note since confirmed the root cause is Node's own `AbortSignal.any` cleanup (fixed in Node 24.16 and later and 26.1 and later, not in 22.x), which the SDK's per-request signals trigger; the draft's reproduction stands, and any filing should name Node's fix.
8. **The security fixes made during the run.** Recommend accepting them:
   - (1) IV-14's R1 and R2 in `packages/mcpack-oidc` (a key's age on two clocks, so a backward wall-clock step can't keep a retired key; a key set's age from its fetch's start; token `exp`, `nbf` and `iat` on a clock that never goes back);
   - (2) F-1 and its residual (two copies starting at once no longer both claim a duty);
   - (3) CL-1 (a clean shutdown no longer drops a clock record it logged);
   - (4) CL-4 (one shared reset time, so a plan expired at the old time can't be paid after a two-copy reset);
   - (5) rule AR after a content-key switch (a caller could act as operator on their own carried dead letter; now refused, fail closed);
   - (6) lone surrogates refused at ingress and in identity strings.

   **Decided: all accepted.** The board's answers (2026-12-10 and 2026-12-11): (1), (3), (4) and (5) accepted. (6) accepted; descriptive ingress refusals, echoing the request ID and a decision ID, move to Phase 20 (carry list). (2), F-1, went to the board again with "Duty review (19-FIX-duties)" and was accepted with item 14.
9. **Known limitations, documented in the CHANGELOG and the docs.** Recommend accepting them for 2.0: **Decided: all accepted, both groups.**
   - copies of one deployment on one machine only (D-19-44);
   - a second busy copy adds up to about one flush to a call's tail (measured; D-19-45);
   - one compaction's lock hold grows with the live state (the 2 s durable wait near 186 MiB of small records on a fast CPU); incremental compaction in Phase 20;
   - an operator can't close an approved plan in 2.0, only deny holds; a plan-revoke command is a Phase 20/22 candidate;
   - plans and holds created during a forward clock jump keep their later expiry after a reset (listed by ID at the reset);
   - `verifyHoldWebhook`'s replay window is about one clock step wide after a backward wall-clock step (events are notifications only; Phase 20);
   - a copy that can't write a duty's heartbeat file takes that duty over from no other copy, and while it holds the duty a copy that can write the file may take it over (the duty review's I-8, logged once per duty); a copy resumed after a pause acts as holder until its next retry, up to 5 s, with its writes refused by the epoch (N-2, Phase 20);
   - `handle.destroy()` returns no promise, and after the last copy stops the sink can trail the journal by a few records;
   - the default local `checkpoints.jsonl` is no tamper alarm and isn't rotated;
   - the hash method can't be configured; a check-back after a principal-key switch reads as unknown (fails closed);
   - approver decisions under a call flood wait behind the flood's flushes (D-19-46's limits hold; a priority lane is a Phase 20/22 item).
10. **Public additions made during the run.** Recommend accepting them as documented: **Decided: all accepted.**
    - the config key `evidence.enableCheckpointsAtSeq` (19-13);
    - the reworded "behind the checkpoint store" refusal (19-13), whose old second option pointed at a command that can't act there;
    - analytics counting a call whose tool reported an error (WR-02 reversed, 19-11);
    - the torn-tail limit errata (the signed "4 MiB" is one maximum batch, 44 bytes more, 19-04);
    - process exit code 75 and the refusal rule `journal.superseded` for a draining copy, and the new operator lines (19-08, 19-12, 19-14);
    - the per-event `HoldEvent.seq` (19-12);
    - writer 0 for offline tools (19-10);
    - the low-disk compaction warning (its text is in the CHANGELOG);
    - dropping expired operation records at compaction (a CTO-proposed addition to D-19-27's drop list).
11. **Two metrics proposals.** Recommend keeping both internal for 2.0 and deciding with the ADR-004 revision in Phase 20: `metrics().clock.recordsLost` (19-14) and compaction's write-lock holds (19-FIX-mc5-fairness D). Each would be a new optional public field. **Decided: kept internal; decided with the Phase 20 ADR-004 revision, together with a fence-refusal count.**
12. **Item 10, the deployment requirements.** Recommend accepting the docs as written (`docs/journal.md`, README, CHANGELOG). **Decided: accepted.**
13. **The 10-million-call soak (T-S1).** Recommend dispatching `soak.yml` once after the merge and recording it in Phase 20: it can't run before, because GitHub registers a workflow only from the default branch. T-S1's quick soak and the 2 GiB reopen pass; the full soak isn't in D-19-36's list. **Decided: dispatch `soak.yml` once right after the merge to `main`, record it in Phase 20, then weekly.**
14. **The duty review and its fixes, with security fix (2), F-1.** **Decided: accepted as built.** **Recommend accepting F-1 and the duty review's fixes as built** ("Duty review (19-FIX-duties)").
    - **Both independent reviewers say safe to merge.** The Claude reviewer's re-test closed every I-* and N-* issue and found the departures sound; its NEW-1 re-check closed NEW-1 and showed that epoch plus writer can't let a copy that lost a duty keep committing. Gemini's re-test of the final code (`0dfa40c`) closed I-1 to I-10, N-1, N-3, NEW-1, DU-6 and the C4 lines, found its five departures sound, and confirmed the numbers: a killed holder's duty moves in about 4.7 s, a paused one is taken over in 14.6 to 15.6 s whatever the wall clock does, a third copy steals 0 of 5 duties, 0 spurious takeovers, 0 of 12 socket races lost, one `uncertain` record and one event.
    - **Codex** confirmed I-1, I-2, I-5, I-6 and I-7 before OpenAI's safety filter stopped it.
    - **Deferred, not blocking:** N-2 (a holder noticing its own pause; about 0.1 s in effect since DU-6, 5 s at worst) and Gemini's four minor follow-ups, all on the Phase 20 carry list.
    - **What the board accepts with it:** two changed documented figures (a paused holder is taken over in about 15 to 16 s, not about 20 s; a just-started copy waits a full 15 s), six new operator lines (in the CHANGELOG), and the known limits listed there (the fence warning is inferred and can appear without any refusal; a narrow startup overlap; a resumed copy's short overlap).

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
| A paused duty holder taken over in about 20 s (F-1) | Docs: `docs/journal.md`, `docs/approvals.md`, `docs/evidence.md`, CHANGELOG; since the duty review, about 15 to 16 s ("Duty review (19-FIX-duties)") |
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
9. **The ADR-004 revision itself** (REQ-v2-adr004-v1), with items 20–139 above, and the two metrics proposals (board review list, item 11).
10. **19-15's remainders:** plan-declaration and approval-queue admission merges after a switch; the check-back's pseudonym comparison after a principal-key switch; old-key truncated facts on carried holds; per-field near-cap warnings; the delivery duty re-reading positions after a reload.
11. **Checkpoints:** `checkpoints.jsonl` rotation; a copy that skips startup's extend doesn't write a given `enableCheckpointsAtSeq` confirmation (19-12 deviation 4); strict validation of a store's `latest` if `Checkpoint` gains optional fields.
12. **Small cleanups:** the stale `AnalyticsEvent` comment in `src/types.ts`; the D9 rule names and count still added in `serve.ts` rather than `D9_RULES` and the gate's counter (19-09 carry); `markDry` without a caller in `src/plans/admission.ts` (19-05); `chain.maxTime`'s name (19-14); the `Date.now` defaults in the plan, hold and quota stores (19-FIX-iv14).
13. **Evidence format questions:** an optional tool-error flag on `completed` evidence (19-11); whether a run on approval's `authorized` record should come after its `approval` record in the chain (19-17 O-3).
14. **Identity and time:** a byte cap on scopes; `isUsablePrincipal` checking lone surrogates for principals handed to `createGate` directly; the session-handle TTL and duty liveness on the wall clock; the SDK's auth-info expiry check (19-FIX-iv14, 19-FIX-identity-surrogates).
15. **Roles-only deployments run no hold sweep** (Phase 18 behaviour; bounded by operation IDs and plans, not calls).
16. **The 10 M soak:** done. Dispatched once right after the merge to `main` and passed (2026-12-11; numbers in the T-S1 row above). It runs weekly from now on; Phase 20 only watches the weekly runs.
17. **The RC19 test server's start-up line** ("another copy holds the listener duty" while its own claim is still running): one line in `test/harness/rc19-server.ts`.
18. **`tsx` as a dev dependency** (19-16 deviation 11: the spawned latency runs use `npx`); a board call if wanted.
19. **N-2, a holder noticing its own pause** (Claude's M-3): the beat timer sees that it fired late (a steady-clock gap above the liveness timeout) and checks the duty's epoch at once. Since the DU-6 fix the overdue retry already does this in effect (about 0.1 s measured); the direct check would make it a rule rather than a timer effect.
20. **C4 (b) as informational `journal verify` output:** an additive `cause?: 'acquire' | 'takeover'` on the duty record, and a `duties` section in `verify` (current epochs, takeovers in the uncompacted journal), exit 0; no overlap inference.
21. **B's two restart residuals, with Gemini's R-2:** a store whose latest checkpoint is exactly the earlier snapshot's replaced head (an empty stretch) is still refused, and Gemini's R-2 shows the matching boundary in `settleKept` (it anchors on `latest >= kept.restatementSeq`, while `checkBeforeJournal` accepts only `latest.seq < keptFrom - 1`), so a store stopped exactly there can see a restart refused after two compactions: treat `latest.seq === replacedHeadSeq` as anchored in `settleKept`, or accept it in `checkBeforeJournal`. And an outage that spans two raw-data deadlines still refuses a restart, because a compaction made while the store is away records no anchor, so its `alarm_gap` starts at seq 1. B's fix: carry the last known anchor into a compaction made while the store is away.
22. **D's remainders:** `readSink` (`src/evidence/sink.ts`) returning MCPack's own file sink as it is, which removes `configuredFileSinkReopen`; moving the drain's `wasSending = true` after `await beforeSending()`, so a reopen that fails once is retried (also Gemini's R-4).
23. **C's remainder:** a tool-error result that lands after `copy_died` recorded as evidence only (an `uncertain` record with no event), so the operator keeps the information; and whether the sweep stop's bound should be fixed rather than `durableWaitTimeoutMs`.
24. **A's unsettled items:** a copy that has never read the heartbeat decides by the wall clock whether to watch a freed lock (a forward step there gives the old ≤5 s overlap); copies in one process share `nodeHeartbeatIo`'s memory of its writes (tests only); the clean-stop 0 under an outside lock-busy storm (T1c) not rerun; a claim's `durable_timeout` can leave a phantom epoch record (Gemini stage 2); the standby's per-beat `stat` can lag behind slow flushes (it only delays a takeover). Also B's `!needsKept` alternative (not linking when nothing waits, saving about 5 ms per compaction). Gemini's R-4: `epochCurrent` (N-1's check) compares the epoch only; using `ours()` (epoch and writer) there, as `retry()` and the beat do, makes the rule uniform. Gemini's R-3: under an outside lock-busy storm right after a clean stop (T1c), 3 of 8 rounds still took a duty over locklessly (0 dual holds, 0 extra claims): log and counter noise, the trade-off for recovering fast from a 0 heartbeat.
25. **Descriptive ingress refusals** (the board, 2026-12-10, with security fix (6)): a raw-scan refusal that says what was refused, echoing the request's JSON-RPC ID and a decision ID.
26. **The duty operator lines in ADR-004's operator messages:** the takeover, lost, gave-up, heartbeat and fence-renewed lines, and the kept-file line, become part of the documented operator messages when ADR-004 is revised.
27. **An exact immediate re-read when a fenced commit is refused** (A's follow-up, NEW-1): a duty handle method that the fenced callers (the sweep's commit helper through `gate.ts` and `serve.ts`, the drain, delivery, the checkpoint fence) call on a refusal on the fence key, so the fence is renewed at once rather than at the next beat; it would also make the warning exact rather than inferred.
28. **A `metrics()` field for fence refusals** (the re-test's NEW-2: a sweep stopped by a fence refusal is counted only in `holds.sweeps`), deferred with the two metrics proposals (board review list, item 11).
29. **Gemini's R-1: `unref()` on the sweep stop's wait timer** (`createSweepDuty`, `src/serve.ts`). If a stalled sweep holds no other handle while everything else has closed at shutdown, Node can exit with the wait unsettled instead of resolving at its bound; the timer is cleared right after the race anyway, so the `unref()` can go.
30. **Carry unconfirmed evidence forward at compaction** (the board, with item 4's "evidence first"): the snapshot restates evidence the sink hasn't acknowledged, so the kept file (the raw data) can go at its deadline on time, alongside the evidence-ledger sink work.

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

## Merge (2026-12-11)

At the board's "merge", Phase 19 was squash-merged to `main` as **b444e33** (PR #4). The PR's final commit (36e27c3) passed all 12 CI jobs, as did `main` after the CLAUDE.md refresh (824d5eb, PR #6). The 10 M soak passed on `main` (T-S1 above). The phase branch `feat/19-sealed-journal` was deleted after the merge; its full history stays on GitHub at `refs/pull/4/head`.
