# Phase 19: Plan outline (draft)

**Date:** 2026-12-09
**Status:** The board decided Q1–Q9 on 2026-12-09 (Q10 waits for T-M9). The PLAN.md files `19-01-PLAN.md` … `19-18-PLAN.md` are written and are authoritative: where a plan's files, tests or dependencies differ from §2 below, the plan wins. §4 and §7 are updated to match the plans; `19-PLAN-CHECK.md` records the check.
**Reads with:** `19-RESEARCH.md` (the why), `19-CONTEXT.md` (decisions D-19-nn, open questions Qn).
**Sizes:** S ≈ 1 engineer-day, M ≈ 2–3, L ≈ 4–6. ⏸ marks a plan that stops for a person: the CTO, or the board.
**File paths** are proposals (layout is at Claude's discretion: 19-CONTEXT "Claude's Discretion").

---

## 1. Waves

| Wave | Plans | Parallel engineers | Gate to the next wave |
|---|---|---|---|
| **1** | **19-01 ⏸ T-M9 lock-handoff decision test** (L); 19-02 ⏸ board sign-off of the format and config draft (S); 19-03 journal I/O layer (M) | 3 | 19-01's result recorded (and the board's decision if it failed); 19-02 signed |
| 2 | 19-04 journal format, chains and recovery (L); 19-05 evidence records (M); 19-06 sealed manifest and fingerprint (M) | 3 | — |
| 3 | 19-07 file store, one copy (L); 19-10 operator CLI `mcpack` (M) | 2 | — |
| 4 | 19-08 several copies (L); 19-09 evidence buffer, sinks and D9 (L); 19-11 analytics view (S) | 3 | 19-08 needs 19-01's decision |
| 5 | 19-12 single duties across copies (L); 19-13 checkpoints and tamper detection (M); 19-14 gate time across copies and FU-07 (S) | 3 | — |
| 6 | 19-15 compaction, size caps, key and method switches (L) | 1 | — |
| 7 | 19-16 ⏸ durable latency in CI (M); 19-17 ⏸ real-client re-run (M) | 2 | 19-16 needs Q4 |
| 8 | 19-18 ⏸ close Phase 19 (M) | 1 | Board |

18 plans in 8 waves. Critical path: 19-01 → 19-08 → 19-12 → 19-15 → 19-16 → 19-18, with 19-02 → 19-04 → 19-07 feeding 19-08.

---

## 2. Plans

*Summary only. Moved while writing the PLAN.md files: the lock module (try-locks, RT-17 rules, self-check) to 19-03; the `LD_PRELOAD` fsync shim and T-D2 to 19-08; T-D1 to 19-09 only; `mcpack journal clock-reset` from 19-10 to 19-14; `handle.metrics()` created in 19-07, with sections registered by 19-09, 19-12 and 19-15; the multi-process suite (`npm run test:multi`, `journal-multi` CI job) created in 19-07. D-19-34 was done in Phase 18 as D-18-52, so no Phase 19 plan changes the store guard. See §7 for test ownership.*

### Wave 1

**19-01 ⏸ T-M9: lock-handoff latency decides (i) or (ii)** (L)
- **Goal:** settle ADR-001 §8 decision 5 before the file store is built. The decision rule is pre-registered in this plan, before any run (RESEARCH §4.6).
- **Creates:**
  - `test/harness/lock-handoff/` (`writer.ts`: the minimal ordered-queue group-commit writer that seeds 19-03 and 19-07; `strategies.ts`: I-poll, I-spin, I-bell, I-worker; `relay.ts`: variant II; `copy.ts`; `run.ts`; `report.ts`)
  - `test/harness/fsync-reference.ts` (≥ 1,000 samples)
  - `test/lock-handoff-stats.test.ts` (the decision rule and statistics, in process)
  - `.github/workflows/lock-handoff.yml` (`workflow_dispatch`; `ubuntu-24.04` and macOS)
  - `19-TM9-lock-handoff.md` (pre-registration, then results)
- **Covers:** T-M9; D-19-01, D-19-02 (strategy choice); informs REQ-v2-latency-durable-ci, R-12, D-19-09 (workload WD).
- **Depends on:** nothing (Phase 18 base).
- **Stops for:** the CTO, who records the result. The board decides Q10 if no strategy without a new dependency passes.
- **Runs:** Linux CI and the board machine (required); macOS once (reported). The board machine run is idle, on Node 22.23.3.

**19-02 ⏸ Board sign-off: format and configuration draft** (S)
- **Goal:** fix every data-format and public-API commitment before code depends on it, as 18-04 did for the rulebook.
- **Creates:** `19-FORMAT-DRAFT.md`, written by the CTO after the board's answers:
  - journal format v1: batch header (magic, version, writer number, first `seq`, record count, length, header time), CRC choice, JSON record encoding, two-level record hash;
  - the `EvidenceRecord` union (caller and gate records, `role` per Q6, tool-less `denied`);
  - manifest v1 (per Q3);
  - config keys `journal`, `evidence`, `manifest`; version strings for code hooks;
  - the `principal` key purpose (per Q6);
  - the `StateStore` additions of D-19-16;
  - plus a sign-off record.
- **Covers:** D-19-03, D-19-16, D-19-41; the shape for REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest, R-19.
- **Depends on:** the board's answers to Q1–Q9.
- **Stops for:** the board.

**19-03 Journal I/O layer** (M)
- **Goal:** the format-independent bottom layer:
  - an injectable `FileOps` (all-bytes positional writes, `fsync`, failed state, no `fsync` retry);
  - directory creation with mode 0700 and directory `fsync`;
  - filesystem checks by `statfs`;
  - the startup fsync probe and warning.
- **Creates:** `src/journal/fileops.ts`, `src/journal/fs-check.ts`, `src/journal/fsync-probe.ts`, `src/journal/dir.ts`; `test/support/fault-fs.ts` (short writes, zero-byte writes, `ENOSPC`, `EFBIG`, `EIO`, `fsync` errors); `test/journal-io.test.ts`.
- **Covers:** R-13, R-29, R-12 (network filesystems refused), T-D1 and T-D2 (in-process forms), TM-40, TM-45, TM-47; D-19-12, D-19-13.
- **Depends on:** nothing.
- **Autonomous.**

### Wave 2

**19-04 Journal format, both chains, recovery and damage refusal** (L)
- **Goal:** read and write the signed-off format:
  - one hash chain over every record, plus the evidence-only chain;
  - the hash setting computed per `seq`;
  - streaming recovery;
  - torn-tail quarantine and truncation with a `gap` record;
  - refusal on any other damage, with the damaged location, the discard list and its digest, and both commands in the message;
  - an offline verifier library.
- **Creates:** `src/journal/format.ts`, `src/journal/chain.ts`, `src/journal/recover.ts`, `src/evidence/verify.ts`; `test/support/journal-builder.ts` (crafts valid and damaged journals); `test/journal-format.test.ts`, `test/journal-recovery.test.ts`; a 2 GiB reopen case in the slow job.
- **Covers:** T-C1, T-C2, T-C3, T-C5 (message), T-K1 (journal records), T-I1, T-J1 (recovery form), T-L4 (detection), T-S1 (2 GiB reopen); R-3, R-18, R-19 (verifier: unknown methods rejected, tags checked against the computed setting); TM-41, TM-42; JR-1 … JR-n.
- **Depends on:** 19-02, 19-03.
- **Autonomous.**

**19-05 Evidence records: union, profile, a record for every decision** (M)
- **Goal:**
  - the record union from 19-02;
  - `facts` filled per evidence profile from the same facts `HoldView` computes;
  - `denied` records for stage 1–7 refusals, role refusals and raw-scan refusals;
  - records for allowed calls per Q2;
  - `role` (Q6);
  - wrap mode stamps `upstream: 'wrap'`;
  - gate-level records with no caller fields;
  - the persisted-field caps finished.
- **Changes:** `src/state/store.ts`, `src/state/records.ts`, `src/pipeline/stages.ts`, `src/gate.ts` (role denials), `src/transport/{ingress,stdio,http-edge}.ts` (raw-scan refusal callback), `src/plans/plan-store.ts`, `src/holds/*.ts`, `src/approvals/*.ts` (facts), `src/wrap.ts`.
- **Creates:** `src/evidence/profile.ts`; `test/evidence-records.test.ts`, `test/evidence-profile.test.ts` (RA-9, journal half, all three profiles).
- **Covers:** R-10 (record content), R-17, R-14 (T-S2 complete), RA-9; carry C5, C6, C15; D-19-06, D-19-29, D-19-39, D-19-41; EVD-1 … EVD-n.
- **Depends on:** 19-02.
- **Autonomous.**

**19-06 Sealed manifest, generation and fingerprint** (M)
- **Goal:**
  - load the manifest, check its pinned hash, and refuse an unsealed or mismatched rulebook;
  - check the tool surface against the pinned schema and description digests (Q3 (b));
  - deployment ID and generation;
  - the configuration fingerprint of ADR-001 §4.7 item 10, plus the manifest hash and webhook key IDs;
  - `policyHash` in hex.
- **Creates:** `src/manifest/manifest.ts`, `src/manifest/fingerprint.ts`; `test/manifest.test.ts` (SL-1 unsealed refused, SL-2 hash mismatch, SL-3 tool drift in wrap and proxy mode, SL-4 policy hash in records); `test/fingerprint.test.ts` (T-M10 unit: role mapping, identity, route, hook version, key behind the same ID); `docs/manifest.md`.
- **Changes:** `src/serve.ts`, `src/types.ts`, `src/index.ts`, `src/rulebook/validate.ts` (hex, D-19-05), `src/wrap.ts`, `src/proxy.ts`.
- **Covers:** REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest, R-20 (fingerprint), T-M10 (unit); carry C3 (webhook key IDs); D-19-05, D-19-07.
- **Depends on:** 19-02.
- **Autonomous.**

### Wave 3

**19-07 File store, one copy** (L)
- **Goal:** `StateStore` over the journal for a single copy, with the startup wiring:
  - the in-memory view; versions as `seq` (D-19-17); CAS; `notAfter` on `createGateClock`, observed from recovery (D-19-18);
  - `get` and `scan` with `fresh`, and a tail read (D-19-16);
  - evidence and outbox records as journal records (D-19-15);
  - the ordered queue, group commit and deferred records (D-19-10); the durable-wait timeout (D-19-11);
  - the per-person turn released at enqueue (D-19-09; an internal two-phase commit: queued, then durable);
  - the writer record with generation and fingerprint; `store.open()` in `startAssembled`;
  - the wider store guard (D-19-34); `journal` config (Q1).
- **Creates:** `src/journal/writer.ts`, `src/journal/file-store.ts`; `test/file-store.test.ts` (runs `runStoreContract`; FS-*); `test/file-store-restart.test.ts`; `test/support/journal-process.ts` (child-process runner for `kill -9`).
- **Changes:** `src/state/store.ts`, `src/state/test-only.ts`, `src/serve.ts`, `src/pipeline/stages.ts`, `src/pipeline/reserve.ts`, `src/gate.ts` (`gateClockOf`).
- **Covers:**
  - SS-1 … SS-6 on the file store; T-R1 (= H-6), T-R2, RA-4, RA-5 (durable before dispatch), RA-12(b) (restart form), RD-8 (restarts), T-T1 (durable form);
  - D9-5 (durable-wait timeout); the ordered-deferral test of ADR-002 §3 step 1;
  - R-13, R-33, REQ-v2-latency-durable-ci (write-path steps 1–2);
  - carry C4, C8, C11, C12, C13.
- **Depends on:** 19-04, 19-05, 19-06.
- **Autonomous.**

**19-10 Operator CLI `mcpack`** (M)
- **Goal:** one new bin with:
  - `journal verify`, `journal restore` and `journal accept-truncation`, which refuses when the journal no longer matches the listed discard digest and writes the `gap` record naming the range;
  - `journal clock-reset` (if Q8 (a); it needs 19-14's sweep-at-mark step, so it is finished there);
  - `manifest hash` and `manifest check`.
  - Commands that change the journal take the presence lock exclusively.
- **Creates:** `src/bin/mcpack.ts`, `src/journal/tool.ts`, `src/manifest/cli.ts`; `test/cli-mcpack.test.ts`; `docs/journal.md` (recovery section).
- **Changes:** `package.json` (`bin`).
- **Covers:** T-C5 (commands), R-3 (both recovery options); D-19-31.
- **Depends on:** 19-04, 19-06.
- **Autonomous.**

### Wave 4

**19-08 Several copies** (L; the branch taken depends on 19-01)
- **Goal:** design (i):
  - the write and presence locks with RT-17's rules and the startup self-check; the wait strategy 19-01 chose;
  - catch-up under the lock (CRC, sequence, chain, file identity) and fresh reads; a yield after release when another copy waits (fairness);
  - generations: drain on a higher one; refuse a lower one, or the same one with a different fingerprint;
  - a batch under one's own writer number puts the copy in the failed state; a copy whose `fsync` failed keeps the lock;
  - the cascade of D-19-09 on a cross-copy conflict.
- **Creates:** `src/journal/locks.ts`, `src/journal/catch-up.ts`, `src/journal/wait.ts`; `test/multi-copy/` (`exclusion.test.ts`, `shared-quota.test.ts`, `holds.test.ts`, `generations.test.ts`, `faults.test.ts`); `test/support/copy-runner.ts`.
- **Changes:** `src/journal/file-store.ts`, `src/serve.ts`; `.github/workflows/ci.yml` (`journal-linux` job: Docker for pid namespaces, loop mount, `LD_PRELOAD` shim; D-19-35).
- **Covers:**
  - T-L1 (≥ 200 trials, `SIGKILL`, containers, lock pitfalls), T-L2, T-L3, T-L4 (live);
  - T-M1, T-M2 (dedupe and fresh check-back), T-M3, T-M5 (generations), T-M7, T-M10 (live), T-J1 (catch-up), T-J3, T-D2 (two copies);
  - AP-10 (two copies), RA-1 (cross-copy), RA-12(b) (cross-copy late result), RA-13 (two copies), RD-7 (two operators through two copies);
  - R-12, R-20; TM-46, TM-55, TM-56, TM-57.
- **Depends on:** 19-01, 19-07.
- **Autonomous** if (i) was chosen. For (ii), see §3.

**19-09 Evidence buffer, sinks and D9** (L)
- **Goal:**
  - the `EvidenceSink` interface and the reference file sink (the default when none is configured, D-19-24);
  - the drain (single process here; a duty in 19-12): bounded batches, acknowledgements by `evidenceSeq` recorded in a CAS batch, idempotent replay;
  - D9: buffer accounting, the reserved space, the enforce-mode refusal with alert and metric, the watch branch behind an internal mode (D-19-25), disk failures at gate level.
- **Creates:** `src/evidence/sink.ts`, `src/evidence/file-sink.ts`, `src/evidence/drain.ts`, `src/evidence/buffer.ts`; `test/evidence-sink.test.ts` (SK-1 replay without duplicates, SK-2 idempotence, SK-3 sink down); `test/d9.test.ts` (D9-1 … D9-4; T-D1 through an `RLIMIT_FSIZE` child and a full loop-mounted volume; T-D2 through the `LD_PRELOAD` shim); `docs/evidence.md`.
- **Changes:** `src/pipeline/stages.ts` (D9 refusal), `src/serve.ts` (`evidence` config).
- **Covers:** REQ-v2-evidence-failure, R-10 (sink path), TM-40, TM-45; D-19-24, D-19-25; the sink-down and replay parts of SC3.
- **Depends on:** 19-07.
- **Autonomous.**

**19-11 Analytics view over evidence** (S)
- **Goal:** `getAnalytics` calls and denials from evidence records the copy wrote or read while catching up; searches and misses stay in memory; migration-guide notes (hashed unknown names; a "call" is a completed allowed call).
- **Creates:** `src/evidence/analytics-view.ts`; `test/analytics-view.test.ts` (AN-1 calls and denials, AN-2 role scoping unchanged, AN-3 records written by another writer counted).
- **Changes:** `src/analytics-store.ts`, `src/core.ts`; `docs/analytics.md`; CHANGELOG upgrade-notes entry.
- **Covers:** REQ-v2-analytics-view; D-19-33.
- **Depends on:** 19-05, 19-07.
- **Autonomous.**

### Wave 5

**19-12 Single duties across copies** (L)
- **Goal:**
  - the duty framework: duty locks, 1 s heartbeats, a 15 s liveness timeout, epochs in state, polling duty holders;
  - the approver listener as a duty: standby, takeover, the per-deployment default socket, a health check before removing a socket file, and `mcpack-approve`'s default (D-19-22);
  - hold-event delivery as a duty with a tail read and pruning hooks (D-19-23);
  - the evidence drain as a duty;
  - the expiry sweep as a duty, replacing the per-gate timer.
- **Creates:** `src/journal/duties.ts`; `test/multi-copy/duties.test.ts` (T-M6, with `SIGKILL` and `SIGSTOP`); `test/multi-copy/approver-duty.test.ts` (T-M2's API through copy B; probe-then-real hand-over); `test/multi-copy/events.test.ts` (EV-1 and EV-2 under two copies; outbox pruning); `test/multi-copy/flood.test.ts` (FL-3).
- **Changes:** `src/approver/listener.ts`, `src/approver/cli.ts`, `src/events/delivery.ts`, `src/gate.ts`, `src/evidence/drain.ts`, `src/serve.ts`; `docs/approvals.md`.
- **Covers:** R-20 (single duties), TM-57; carry C1, C2, C3, C8, C12 (FL-3); D-19-21, D-19-22, D-19-23.
- **Depends on:** 19-08, 19-09.
- **Autonomous.**

**19-13 Checkpoints and tamper detection** (M)
- **Goal:**
  - the `CheckpointStore` and `Checkpoint` contract; an in-memory reference store (tests); the file sink's local store;
  - checkpoint appends every 5 s after acknowledged evidence, and at a clean shutdown;
  - at startup: read, compare and only then extend; refusals; the one-time confirmation for an existing journal.
- **Creates:** `src/evidence/checkpoint.ts`; `test/checkpoints.test.ts` (T-C4 (a), (b), (c), (e), (f); T-C6; CK-1 … CK-n).
- **Changes:** `src/journal/file-store.ts`, `src/evidence/drain.ts`; `docs/evidence.md` (tamper evidence and its limits).
- **Covers:** R-30, R-10 (checkpoints), TM-42; D-19-26.
- **Depends on:** 19-09.
- **Autonomous.**

**19-14 Gate time across copies, and FU-07** (S)
- **Goal:**
  - batch-header time observed on catch-up; the high-water mark restored at start; alarm behaviour between copies more than 5 s apart;
  - finish `mcpack journal clock-reset` (Q8 (a)): sweep at the old mark, then record the reset;
  - document the time-sync requirement.
- **Creates:** `test/multi-copy/clock.test.ts` (T-T1 across copies; T-T2 on one copy and on all copies; one copy 10 s ahead raises the alarm in the others); `test/clock-reset.test.ts` (FU-07).
- **Changes:** `src/journal/file-store.ts`, `src/journal/tool.ts`; `docs/journal.md`.
- **Covers:** R-33, FU-07, TM-72; carry C4; D-19-18, D-19-19.
- **Depends on:** 19-08, 19-10.
- **Autonomous.**

### Wave 6

**19-15 Compaction, size caps, key and method switches** (L)
- **Goal:**
  - compaction (D-19-27): snapshot of the whole state view, kept file, restatement, FU-08's block, `alarm_gap` at the raw-data deadline, other copies reloading;
  - startup switches: exclusive presence lock, closing records in bounded batches, the `carried` list;
  - retired content keys accepted, lifting D-18-43; running windows per Q5; the principal key per Q6;
  - size metrics and near-cap warnings (R-14); the 10M-call soak.
- **Creates:** `src/journal/compaction.ts`, `src/journal/switch.ts`; `test/compaction.test.ts` (T-M4, T-C4 (d), FU-08, RA-9 after compaction with the kept file deleted, RA-13 across compaction, FL-2 snapshot bound, RD-9 byte scan); `test/switch.test.ts` (T-S3, T-M5 switch part, RD-10's restart, `kill -9`, compaction and switch forms; R-19 one-way; Q5 windows; CP-1 … CP-n); `test/soak.test.ts` (T-S1 soak, slow job).
- **Changes:** `src/keys/provider.ts`, `src/plans/plan-store.ts` (closed plans dropped), `src/pipeline/reserve.ts`, `src/pipeline/rolling.ts`, `src/holds/hold-store.ts`.
- **Covers:** R-14, R-19, R-30 (kept file), FU-08, TM-49, TM-54, TM-56; carry C7, C9, C10; D-19-20, D-19-27, D-19-28.
- **Depends on:** 19-12, 19-13, 19-14.
- **Autonomous.**

### Wave 7

**19-16 ⏸ Durable latency in CI** (M)
- **Goal:**
  - durable cells: no plan (G0′d) and plan-gated (Gp′d) at N=1 and N=32;
  - a two-copy cell (2 × 16 against 1 × 32) and a one-busy, one-idle cell;
  - the runner's own fsync_p99 (≥ 1,000 samples); full-length cells;
  - checks per Q4 (CI: ceiling + 2 × fsync_p99 of the runner);
  - a quick check of the judged limits on the board machine (the judged run is in 19-18);
  - confirm T-M9's choice under the real write path.
- **Changes:** `test/harness/latency-v2.ts`, `latency-v2-run.ts`, `latency-gated.ts`, `latency-variants.ts`; `.github/workflows/ci.yml` (`latency` job).
- **Creates:** `19-LD-latency.md`.
- **Covers:** REQ-v2-latency-durable-ci, SC5, R-29 (CI part), T-M9 (confirmation); LD-1 (durable no-plan), LD-2 (durable plan-gated), LD-3 (two-copy cell).
- **Depends on:** 19-08, 19-09, 19-15, and Q4.
- **Stops for:** the board if CI misses its ceilings (the bound is never loosened without the board, as D-18-10 said).

**19-17 ⏸ Real-client re-run: Claude Desktop's two copies sharing state** (M), detailed in §5
- **Creates:** `test/harness/rc19-server.ts`, `test/harness/rc19-self-check.ts`, `19-RC-real-clients.md` (runbook with paste-ready commands), `19-17-SUMMARY.md`.
- **Covers:** T-M8; carry C1, C2; H-6 on a real client.
- **Depends on:** 19-12, 19-14, 19-15.
- **Stops for:** the board, who operates it.

### Wave 8

**19-18 ⏸ Close Phase 19** (M), detailed in §6
- **Covers:** every ID in §7 recorded; `mcpack.enforceReady` set to `true` only under D-19-36.
- **Depends on:** all.
- **Stops for:** CTO push and board merge approval.

---

## 3. If T-M9 chooses (ii), thin relays

Only 19-08 and 19-12 change. Everything else (format, recovery, evidence, sinks, checkpoints, compaction, manifest, CLI, analytics) is the same, because a single gate process still needs the same journal.

| Replaced plan | Replacement | What changes |
|---|---|---|
| 19-08 | **19-08R Relay mode** (L) | The gate is elected by a lifetime write lock through `node:sqlite`. Relays carry stdio JSON-RPC over a Unix socket in a 0700 directory, with a relay–gate version check. When the gate dies, a relay takes over; in-flight calls become uncertain. Tests: T-L1 (lifetime lock), T-M1 … T-M3 through relays, failover, T-M7 adapted, T-M10, AP-10, RA-1 |
| 19-12 | **19-12R Duties in the gate** (M) | Duties run in the one gate process, with no duty locks; the listener moves with gate failover; T-M6 becomes a failover test |

The board's choice under Q10 may also be a native blocking-lock addon. Then 19-08 keeps its shape and `src/journal/wait.ts` uses the addon from an optional package, which is a dependency approval.

---

## 4. Parallel work (one engineer per worktree)

Same-wave plans that change the same file merge in the stated order; each plan's `<context>` repeats it.

| Wave | Plans in parallel | Shared files | Merge order |
|---|---|---|---|
| 1 | 19-01, 19-02 (CTO and board), 19-03 | none | any |
| 2 | 19-04, 19-05, 19-06 | `src/serve.ts`, `src/types.ts`, `src/wrap.ts` (19-05, 19-06) | 19-06, then 19-05; 19-04 independent |
| 3 | 19-07, 19-10 | `package.json`, `docs/journal.md` | 19-07, then 19-10 |
| 4 | 19-08, 19-09, 19-11 | `src/serve.ts`, `.github/workflows/ci.yml` (19-08, 19-09) | 19-08, then 19-09, then 19-11 |
| 5 | 19-12, 19-13, 19-14 | `src/evidence/drain.ts` (19-12, 19-13); `src/serve.ts` (all three); `src/journal/file-store.ts` (19-13, 19-14) | 19-13, then 19-14, then 19-12 |
| 6 | 19-15 | — | — |
| 7 | 19-16, 19-17 | none; both use the board machine | RC run first, then 19-16's quick check on an idle machine |
| 8 | 19-18 | — | — |

Each wave ends with a QA pass, as in Phases 17 and 18. Multi-process suites (`test/multi-copy/*.multi.ts`) run through `npm run test:multi` in the `journal-multi` and `journal-macos` CI jobs, not in the coverage job.

---

## 5. Real-client re-run (19-17): Claude Desktop's two copies, now sharing state

**Goal:** T-M8. Claude Desktop and Cursor, with no per-copy launcher and no `--private-socket`, see the tools in chats, share one journal, one budget and one hold queue, and approve through the one default socket held by whichever copy has the listener duty.

**Server:** `rc19-server.ts` is `rc18-server.ts` without `--private-socket`, with:
- a fixed journal directory and manifest;
- the reference file sink;
- `mcpack journal verify` run after each case;
- a log line per copy naming its writer number and whether it holds the listener duty.

**Platform:** as in 18-20, Claude Desktop on Windows starts the server inside WSL (Q7 (a)).

**Pass thresholds (fixed before the run, as `16-THRESHOLDS.md` did):**

| Case | Client | Steps | Pass when |
|---|---|---|---|
| RC19-1 | Claude Desktop (two instances) | Declare a plan; deploy to staging (runs); deploy to prod (held); approve with `mcpack-approve` on the default socket; check back | The tools are present in the chat; one run; the check-back returns the stored result; both instances show writer records in one journal; `journal verify` passes |
| RC19-2 | Cursor (two copies) | As RC19-1 | As RC19-1 |
| RC19-3 | Claude Desktop + Claude Code against **the same journal** (same static principal) | A plan with a quota of 2: one call through Desktop, one through Code, a third through either | The third is refused: one budget across clients and copies (T-M1 on real clients) |
| RC19-4 | Claude Desktop | Kill the instance holding the listener duty (from its writer log line); approve a new hold | Another instance takes the socket within the duty retry interval (T-M6 on a real client); one run |
| RC19-5 | Claude Desktop | Create a hold, quit and restart Desktop, then approve and check back | Runs once; the check-back returns the stored result (H-6 / T-R1 on a real client) |
| RC19-6 | Claude Code (one copy) | As RC19-1 | Control |

Evidence check after each case: the sink file holds a contiguous evidence chain; caller records carry `role` (if Q6a) and, in proxy mode, `upstream`. The runbook gives every command with real values filled in (18-20 finding 5). The board operates it, and the summary records client versions and protocol eras.

---

## 6. Close-out (19-18), like 18-21

1. **Local gate:** typecheck, typecheck:test, build, `test:coverage` ≥ 99%, the OIDC gate, `npm audit`, zero runtime dependencies, `cmp README.md docs/docs.md`, `check:invisible`.
2. **Judged durable latency run** on the board machine (idle, Node 22.23.3, board method, 15 paired repetitions) against the limits of Q4, appended to `19-LD-latency.md`. A FAIL stops for the board.
3. **`19-PHASE-GATE.md`:**
   - SC1–SC5 mapped to passing test IDs; all 19 requirement IDs with test or doc references;
   - every T-* test in §7 with its result; Phase 18's deferrals closed (H-6, RA-4, AP-10, RA-12(b), FL-3);
   - the ADR change log for Phase 20 (19-CONTEXT items 20–32 plus each plan's summary); the real-client run.
4. **Release guard:** set `package.json` `mcpack.enforceReady` to `true` only when D-19-36's list passes and the board accepts. Present Board-visible item 9 (no publish before Phase 21's same-user check).
   - The verify command must fail when any step fails (D-19-42): `… && grep -q 'Phase 19' … && node scripts/release-guard.mjs` now *passes*, so it is asserted directly, not inverted.
5. **Docs and upgrade notes:**
   - `docs/journal.md`: layout, storage guidance, network filesystems and tmpfs refused, time sync within 5 s, recovery commands, Windows through WSL;
   - `docs/evidence.md`: profiles, sinks, D9, tamper evidence limits;
   - `docs/manifest.md`; `docs/approvals.md` (listener duty, per-deployment socket);
   - README and `docs/docs.md` summary; CHANGELOG upgrade notes (new config, inline rulebook refused, `mcpack` bin, analytics changes, `createApproverListener` standby).
6. **Board checkpoint:** the Board-visible items from 19-CONTEXT, each with its status.
7. **CTO:** private-content check, push, draft PR; the executor watches CI (every job, including `journal-linux`, `journal-macos`, `latency`), separates expected red from unexpected red, and records the run. The board approves the merge. Update `STATE.md` and `REQUIREMENTS.md`.

---

## 7. Coverage

Updated to the PLAN.md files. "Owner" means the test or requirement is in that plan's acceptance criteria. Two owners are allowed only with the stated split (`19-PLAN-CHECK.md`). 19-18 records everything in `19-PHASE-GATE.md` but owns nothing.

### 7.1 Requirements (all 19)

| ID | Owner(s) | Split |
|---|---|---|
| REQ-v2-sealed-rulebook | 19-06 | — |
| REQ-v2-deployment-manifest | 19-06 | — |
| REQ-v2-evidence-failure | 19-09 | (19-07's FS-4 builds the durable-wait timeout it relies on) |
| REQ-v2-analytics-view | 19-11 | — |
| REQ-v2-latency-durable-ci | 19-16 | (judged run recorded in 19-18) |
| R-3 | 19-04 | — |
| R-10 | 19-05, 19-09 | record content and profile / sink path and durability before effect |
| R-12 | 19-08 | (lock module built in 19-03) |
| R-13 | 19-03 | — |
| R-14 | 19-05, 19-15 | caller-field caps / compaction, streaming and size metrics |
| R-17 | 19-05 | — |
| R-18 | 19-04 | — |
| R-19 | 19-04, 19-15 | self-describing hashes and verification / one-way switches |
| R-20 | 19-08, 19-12 | shared state across copies / single duties |
| R-29 | 19-03 | (CI part measured in 19-16) |
| R-30 | 19-13, 19-15 | read-compare-extend / kept file until acknowledgement |
| R-33 | 19-07, 19-14 | `notAfter` and high-water mark on the durable store / across copies |
| FU-07 | 19-14 | — |
| FU-08 | 19-15 | — |

### 7.2 ADR-001 §7 tests

| Test | Owner(s) | | Test | Owner(s) |
|---|---|---|---|---|
| T-L1 | 19-08 | | T-R1 (= H-6) | 19-07 |
| T-L2 | 19-08 | | T-R2 | 19-07 |
| T-L3 | 19-08 | | T-S1 | 19-15 |
| T-L4 | 19-04 | | T-S2 | 19-05 |
| T-D1 | 19-09 | | T-S3 | 19-15 |
| T-D2 | 19-08 | | T-T1 | 19-14 |
| T-C1 | 19-04 | | T-T2 | 19-14 |
| T-C2 | 19-04 | | T-K1 | 19-04 |
| T-C3 | 19-04 | | T-I1 | 19-04 |
| T-C4 | 19-13 (a, b, c, e, f), 19-15 (d) | | T-M1 | 19-08 |
| T-C5 | 19-10 | | T-M2 | 19-12 |
| T-C6 | 19-15 | | T-M3 | 19-08 |
| T-J1 | 19-08 | | T-M4 | 19-15 |
| T-J3 | 19-08 | | T-M5 | 19-08 (generations), 19-15 (switch) |
| T-J2, T-J4, T-J5, T-J6 | **Phase 21** | | T-M6 | 19-12 |
| | | | T-M7 | 19-08 |
| | | | T-M8 | 19-17 |
| | | | T-M9 | 19-01 (decision), 19-16 (CI confirmation) |
| | | | T-M10 | 19-07 (startup refusal), 19-12 (stale reads) |

### 7.3 Phase 18 deferrals and ADR-003 restart and two-copy forms

| Test | Owner | Test | Owner |
|---|---|---|---|
| H-6 (= T-R1) | 19-07 (19-17 RC19-5 on a real client) | FL-2 (snapshot bound) | 19-15 |
| RA-1 (cross-copy) | 19-08 | FL-3 | 19-12 |
| RA-4 | 19-07 | RD-7 (two copies) | 19-08 |
| RA-5 (file store) | 19-07 | RD-8 (full) | 19-15 |
| RA-9 (full) | 19-15 (19-05's EVD-7 covers the profiles) | RD-9 | 19-15 |
| RA-12(b) | 19-07 (19-08's MC-6 covers the cross-copy late result) | RD-10 (full) | 19-15 |
| RA-13 (full) | 19-15 | EV-1, EV-2 (two copies) | 19-12 (DU-4) |
| AP-10 (two copies) | 19-08 | SS-1 … SS-6 (file store) | 19-07 |

### 7.4 Board decisions of 2026-12-09

| Decision | Where |
|---|---|
| Q1 (b) journal only with a rulebook or risk engine | 19-07 (FS-7, FS-8) |
| Q2 (a) every call and refusal recorded before it takes effect | 19-05 (EVD-4 … EVD-6), 19-07 (dispatch after `durable`, FS-10) |
| Q3 (b) manifest with a pinned hash, tool pins | 19-06 (SL-1 … SL-6), 19-10 (`manifest hash`, BIN-5) |
| Q4 (a) each Phase 18 limit + 2 × fsync_p99 | 19-16 (LD-1), 19-18 (judged run) |
| Q5 (a) carry running windows | 19-15 (CP-5) |
| Q6a `role` / Q6b `principal` key | 19-05 (EVD-2, EVD-3), 19-11; 19-15 (CP-6) |
| Q7 (a) Linux and macOS; Windows refused | 19-07 (FS-9); 19-08 (`journal-macos`) |
| Q8 (a) operator clock reset | 19-14 (FU-07, CL-3, CL-4) |
| Q9 (a) public `handle.metrics()` | 19-07 (FS-12), sections in 19-09, 19-12, 19-15 |
| Q10 deferred to T-M9 | 19-01 Task 3; 19-08's branch note |

### 7.5 Success criteria

| SC | Plans |
|---|---|
| SC1 | 19-01, 19-08, 19-12, 19-15, 19-17 |
| SC2 | 19-04, 19-07, 19-08, 19-10, 19-12 |
| SC3 | 19-06, 19-07, 19-09 |
| SC4 | 19-04, 19-05, 19-13, 19-14, 19-15 |
| SC5 | 19-03, 19-16, 19-18 |

## CTO carry list during the run (for 19-18)

- Board review at 19-18: `config.evidence.enableCheckpointsAtSeq` (new optional key, 19-13); reworded "behind the checkpoint store" refusal (19-13); analytics counts a call whose tool reported an error (reverses v1.1 WR-02, 19-11); the torn-tail limit errata (signed "4 MiB" vs one maximum batch, +44 bytes, 19-04).
- Board, at 19-18 (destructive, so the board's call): delete the remote branch `feature/19-01-lock-handoff` (pushed only to start the T-M9 CI sessions; fully merged into the phase branch), then `git branch -d` the local one.
- Docs (D-19-44): state the one-machine limit in `docs/journal.md`, the README and the CHANGELOG upgrade notes: copies of one deployment share one machine; a hosted server runs one copy; copies on several machines split caps, plans and holds, and only a remote checkpoint store notices; cluster mode is planned after 2.0.
- Docs: role-only deployments count analytics at the decision with no evidence record (`docs/analytics.md` lines 5 and 169, CHANGELOG line 120; latency fix); `docs/manifest.md` cleanup and the mkdocs nav (19-06, 19-10); the stale `AnalyticsEvent` comment in `src/types.ts` (19-11); generic `canonicalise` startup messages that don't name the field (surrogate fixes); tool results with lone surrogates are dropped from the retry store (surrogate fix).
- Code: `scripts/release-guard.mjs` uses `process.exit` after output (same pattern the invisible check had); ADR change-log numbering collision (19-07 and 19-10 both used 44-49; renumber in the phase gate).
- 19-08: the cheaper read path in the file store (19-09), the Electron self-check fix (19-03, 19-07), analytics catch-up wiring `applyJournal` (19-11), whether writers >= 1 must have `writer` records (evidence-shape fix).
- 19-16 (D-19-45): add a two-copy cell (WA- and WB-like, I-worker, linux-ci and the board machine), reported, not judged; also measure 19-08's miss catch-up (one sync stat per store miss).
- 19-18 (D-19-45): document the two-copy cost (fast disks: about 0.35 ms over the single-copy budget with both copies saturated; occasional calls beside a saturated copy about 3-5 ms at p99) and the WSL2 tail under heavy load; 19-08's exit 75 and `journal.superseded` go on the board-visible list.
- 19-16: plan-gated p99 through the file store at N=32 was 26-37 ms against a ~34 ms Q4 line on this machine (19-07); no-plan p99 at N=32 moved ~2 ms with checkpoints (19-13, possibly noise).
- Board, at 19-18, to confirm: a compaction kept file holding evidence the sink hasn't acknowledged outlives the raw-data deadline (with one warning; D9 still refuses at the buffer limit). Board decision 9 covers only the checkpoint store being down (19-15 decision 3). Alternative: the snapshot restates unacknowledged evidence so the kept file can always go at the deadline.
- Board, at 19-18: in 2.0 an operator can't close an approved plan, only deny holds (19-14); a plan-revoke command is a Phase 20/22 candidate.
- Phase 20/22 (D-19-46): a priority lane for approver decisions under a flood; then revisit FL-3's 2x ratio.
- Phase 20: thread the hash method through the gate (about 15 call sites) so a method switch can be tested end to end (19-15 decision 2).
- 19-18 / Phase 20 (19-17): `handle.destroy()` doesn't return a promise, so a public-API server can't wait for its journal to close; once every copy has stopped, the evidence sink can trail by a few records until a copy runs again (docs; ask whether a final drain on close is cheap).
- Fixes in flight before 19-17's board run: F-1 (two copies starting at once both claim a duty; `src/journal/duties.ts`), MC-5 (an idle copy waited 2.8 s in CI; fairness under CPU contention, under diagnosis).
- Board, at 19-18 (19-FIX-mc5-fairness): compaction holds the write lock about 0.27 s idle and about 1.25 s on a loaded runner, and another copy's next flush then catches up under the lock (about 0.5 s). Follow-ups: B, build the snapshot before taking the lock, with its own latency bound; C, catch up on a replaced journal before taking the lock. Compaction holds are recorded internally (D); adding them to public `metrics()` would be a new field.
- 19-18 docs (F-1 fix, b3b8508): a paused duty holder is taken over within the liveness timeout plus one retry (about 20 s), not 15 s; a dead holder is replaced through its freed lock, unchanged.
- Board, at 19-18 (security fixes this run): IV-14 / R1 and R2 in `packages/mcpack-oidc` (key age on two clocks so a backward wall-clock step can't extend a retired key; key-set age from the fetch's start; token exp/nbf/iat on a never-backwards clock); F-1 and its residual (no duty double claim at simultaneous start); CL-1 (clean shutdown no longer drops a logged clock record); CL-4 (a plan expired at the old time could pay for up to one backward clock step after a two-copy reset; fixed with one shared reset time); rule AR after a key switch (19-15).
- Board, at 19-18 (known limitations): `verifyHoldWebhook` replay window about one clock step wide after a backward wall-clock step (notification-only events; Phase 20); if a duty holder can't write its heartbeat file at all, no copy takes its duty over until it stops.
- Environment (WSL2 board machine): the wall clock steps back about 2.6 s every 32 s and the VM clocks run about 7% fast; judged latency runs here read slightly long (stricter).
- Phase 20: merge the two canonicalisers; byte cap on scopes; optional tool-error flag on `completed` evidence (19-11); role-only deployments run no hold sweep (Phase 18 behaviour).
