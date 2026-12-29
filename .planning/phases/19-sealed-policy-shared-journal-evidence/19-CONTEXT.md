# Phase 19: Sealed policy, shared journal and evidence - Context

**Gathered:** 2026-12-09
**Status:** CTO-reviewed. The board decided Q1–Q9 on 2026-12-09 (all as recommended); Q10 waits for T-M9's data. Next: the format and configuration draft (D-19-03), signed off with the board-visible items (including the `mcpack` bin and the new public exports) in plan 19-02, then the PLAN.md files.
**Source:** `19-RESEARCH.md` (this folder), the accepted Phase 16 design (ADR-001 to ADR-004, threat model, thresholds), Phase 18's code at 65e0cbd, and its record (`18-CONTEXT.md`, `18-CARRY.md`, `18-CLOCK-SUMMARY.md`, `18-20-SUMMARY.md`, `18-LC-latency.md`, `18-21-PLAN.md`, and 18-21's in-progress `18-PHASE-GATE.md`).

**How to read the labels.** Decisions here are **D-19-01** onward. D-18-nn are Phase 18's (`18-CONTEXT.md`). R-n, TM-nn, RT-nn and FU-n are as in `REQUIREMENTS.md`. Test IDs from the ADRs (T-*, H-*, RA-*, AP-*, FL-*, RD-*) are cited as they are. Proposed Phase 19 test families: **JR** journal format and recovery, **FS** file store, **MC** several copies, **DU** duties, **EVD** evidence records, **SK** sinks, **D9** evidence failure, **CK** checkpoints, **CP** compaction and switches, **SL** sealing and manifest, **AN** analytics, **LD** durable latency. Status values: **PROPOSED (CTO)**, a technical choice the CTO can accept; **BOARD**, a choice the board must make (open questions below).

<domain>
## Phase Boundary

**Goal (ROADMAP.md):** every decision can be proven later; state and evidence survive crashes, restarts and several server copies; a slow or failed sink never blocks a call; and the durable path meets the latency budget.

**In scope:**
- T-M9 first: the lock-handoff test that decides between a shared journal with a per-batch lock and thin relays (ADR-001 §8 decision 5).
- The file store: an append-only journal of state and evidence, shared by every copy on one machine. Write lock per batch, catch-up, recovery with torn-tail repair, refusal on any other damage with both recovery options, group commit with deferred completion records, durable-wait timeout.
- Several copies: presence, write and duty locks; configuration generation and fingerprint; single duties (approver listener, hold-event delivery, evidence drain, expiry sweep, compaction).
- Evidence: both chains, keyed hashes, the evidence profile, the record union, a record for every decision, sinks and the durable buffer, D9, checkpoints and rollback detection, compaction and `alarm_gap`, hash and key switches.
- The sealed rulebook and the deployment manifest; policy-hash refusal at startup.
- The v1.1 analytics API as a view over evidence.
- Durable latency in CI (two-copy cell, fsync measured in CI) and the startup fsync measurement.
- The operator CLI (`mcpack journal …`, `mcpack manifest …`).
- Phase 18's restart and cross-copy deferrals: H-6, RA-4, AP-10, RA-12(b), FL-3, plus RA-1's cross-copy part and RD-7, RD-8, RD-10 and RA-13's restart, two-copy and compaction forms.
- FU-07, FU-08.

**Not in scope:**
- Public watch-only mode, the response hook, the separate-OS-user check (T-J2, T-J4 … T-J6) and the ADR-004 freeze (Phase 21). Phase 19 builds D9's watch branch internally only (D-19-25).
- The conformance suite, the end-to-end example and the ADR-004 v1 revision (Phase 20).
- Copies on several machines (`sharing: 'cluster'`), several upstreams (v2.1), remote checkpoint-store adapters (adapters, later), Cedar (mentioned only in the roadmap draft), and the Windows approver listener (D-18-11).

**Requirements this phase owns (19):** REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest, REQ-v2-evidence-failure, REQ-v2-analytics-view, REQ-v2-latency-durable-ci; R-3, R-10, R-12, R-13, R-14, R-17, R-18, R-19, R-20, R-29, R-30, R-33; FU-07, FU-08.

</domain>

<decisions>
## Implementation Decisions (draft)

| ID | Decision | Status | Source |
|---|---|---|---|
| D-19-01 | **T-M9 runs first** (plan 19-01) and decides (i) or (ii) by a rule registered before any run (`19-RESEARCH.md` §4.6): (i) if a wait strategy with no new dependency keeps the p99 lock wait at or below half of fsync_p99 with two busy copies, and doesn't starve a mostly idle copy, on Linux CI and the board machine; otherwise the board decides (D-19-40). macOS is run once and reported | PROPOSED (CTO) | ADR-001 §4.7 item 11, T-M9, §8 decisions 1 and 5; ADR-002 §3 |
| D-19-02 | **Lock module** (`src/journal/locks.ts`): `node:sqlite` locks per ADR-001 §4.3 with red team RT-17's three rules. Lock files live in `locks/` (mode 0700); each lock file has exactly one connection per process, owned by the module. Shared locks read a one-row table, in rollback-journal mode. `busy_timeout = 0`, with the retry loop in JavaScript (the strategy T-M9 picks), never SQLite's busy handler on the main thread. A startup self-check runs in a child process | PROPOSED (CTO) | ADR-001 §4.3, §4.7 item 1; RT-17 |
| D-19-03 | **Format and configuration draft** (`19-FORMAT-DRAFT.md`, written by the CTO after the board's answers; signed off in plan 19-02). It covers: journal format v1 (batch header, CRC, JSON records, a two-level record hash that keeps the lock short); the evidence record union (caller records vs gate records; D-19-41); manifest v1; the new config keys `journal`, `evidence` and `manifest`; the deployment ID and generation; version strings for code hooks | BOARD (format and public-API commitment) | ADR-004 Consequences ("Phase 19 turns `toolBytes` … `nextHash` … into discriminated unions"); ADR-004 "not in v0" (configuration shape, sealing) |
| D-19-04 | **Which deployments need a journal** | **Decided (board, 2026-12-09): Q1 (b).** Only deployments with a rulebook or a risk engine need `journal.dir`; role-only deployments run as v1.1 did, say so at startup, and may opt in. | ADR-001 §4.2; D-18-07, D-18-36 |
| D-19-05 | **`policyHash` in lowercase hex** (`sha384:<hex>`, ADR-004 decision 9), changed before any chained record carries it. Today it is base64url (`src/rulebook/validate.ts:786`) | PROPOSED (CTO), conformance to an accepted ADR | RESEARCH §12 issue 1 |
| D-19-06 | **A record for every decision, and what must be on disk before a call runs** | **Decided (board, 2026-12-09): Q2 (a).** Every call's `authorized` record is durable before the tool runs, and every refusal's `denied` record before the refusal is sent (ADR-001 §4.1 as written); background recording for low-risk calls stays a later opt-in. | ROADMAP milestone goal; ADR-001 §4.1 |
| D-19-07 | **How the rulebook is sealed, and what the manifest pins** | **Decided (board, 2026-12-09): Q3 (b).** One manifest file with a pinned hash (deployment ID and generation, rulebook, evidence profile, and every reachable tool with digests of its input schema and description); inline rulebooks are refused in enforce mode; `mcpack manifest hash` updates it. | REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest; `18-RULEBOOK-DRAFT.md` "Hashing now, sealing later" |
| D-19-08 | **Which latency limits the durable path is judged against** | **Decided (board, 2026-12-09): Q4 (a).** Each Phase 18 limit plus 2 × fsync_p99 (no plan 1 ms + 2F / 2 ms + 2F; plan 1.5 ms + 2F / 20 ms + 2F at N=1 / N=32), judged on the board's machine (Node 22.23.3, idle) with F measured there; CI uses the runner ceilings (50 / 150 ms) + 2F of the runner; macOS reported. **Amended for CI only (board, 2026-12-26):** F there is the disk's p99 during each cell's own runs, and a rise in flushes per call fails the job (`PLAYBOOK.md`, Sprint 6). | ADR-002 §3, decisions 4 and 6; RESEARCH §12 issue 4 |
| D-19-09 | **A person's turn ends when the batch is queued, not when it is durable.** Today D-18-46's turn covers stage 9's commit (`src/pipeline/stages.ts`, `queue.leave` in the `finally`). On the file store that would make one person's calls wait for one another's `fsync`. Change: the commit validates against the copy's view, including its own queued batches, and queues the batch. The turn is then released, and the call waits for durability outside the turn, before dispatch as now. A conflict found at flush time, from another copy's batch, fails that batch and every later queued batch of this copy that touched the same keys; their callers rerun stages 6–9. Measured by T-M9's WD workload and 19-16's plan-gated durable cell | PROPOSED (CTO) | RESEARCH §5.6, risk 1 |
| D-19-10 | **Group commit** per ADR-002 §3 steps 1–2: one ordered queue per copy and one flush in flight. `durable: false` records ride the next flush or a 20 ms idle timer. The next flush starts as soon as the last `fsync` returns. Batches that decide (approver decisions, dead-letter actions, the sweep) are queued ahead of admissions (RT-15). The required test is that the chain verifies, with sequence numbers in order on disk, under load with upstream jitter | PROPOSED (CTO), ADR as written | ADR-001 §4.4; ADR-002 §3 |
| D-19-11 | **Durable-wait timeout**: default 2 s, configurable; it covers lock wait, write and `fsync`. Past it the call gets the D9 generic refusal. If the batch lands later, its reservation stays charged as uncertain (TM-16) | PROPOSED (CTO) | ADR-002 §3 "D9 link"; ADR-001 §4.7 item 7; Railway tail up to 0.77 s (ADR-002 §3) |
| D-19-12 | **Startup fsync probe** (R-29): at most 64 samples or 500 ms on a scratch file in the journal directory, before serving. It logs p50, p99, max and n, and records them as metrics. It warns when 1 ms + 2 × p99 exceeds `journal.fsyncBudgetCeilingMs` (default 25 ms). CI measures with at least 1,000 samples (D-19-35) | PROPOSED (CTO) | ADR-002 §3 "Startup measurement"; R-29 |
| D-19-13 | **Filesystem checks** with `fs.statfs` on Linux. Refused: NFS, SMB/CIFS, 9p (the Windows drives WSL mounts), FUSE, Ceph, AFS; tmpfs in enforce mode outside tests. Warned: overlayfs (a container's throwaway layer). macOS: documented as unsupported on network filesystems, not detected | PROPOSED (CTO) | ADR-001 §4.3 "Network filesystems"; RESEARCH §10.3 |
| D-19-14 | **Which platforms get the file store** | **Decided (board, 2026-12-09): Q7 (a).** Linux and macOS (and WSL); on native Windows, enforce mode with a rulebook or risk engine refuses to start and points to WSL. Native Windows is revisited with the named-pipe approver listener. | RESEARCH §10.2; D-18-11 |
| D-19-15 | **Evidence leaves the state view.** The file store turns `withRecords`' `evidence/…` and `outbox/…` puts into journal records (chained, with a `seq`), keeping only a small index so `expect: 0` still refuses a duplicate. No `CommitBatch` change; logged for Phase 20 | PROPOSED (CTO) | `src/state/records.ts`; D-18-08 |
| D-19-16 | **Store contract additions** (additive, internal; logged for Phase 20 per D-18-14): `CommitResult.seq` on success; named conflict codes as a union; `scan(prefix, { fresh })`; a tail read after a `seq` for the outbox and the drain duty | PROPOSED (CTO) | 18-PHASE-GATE change-log item 9; 18-14 summary deviation 3; RESEARCH §12 issue 6 |
| D-19-17 | **Versions are journal sequence numbers**: a key's version is the `seq` of the batch that wrote it, so it never repeats across copies, restarts or compaction | PROPOSED (CTO) | `src/state/memory-store.ts` (no ABA); SS-1 |
| D-19-18 | **Gate time across copies** (D-18-51 carry). Every batch header carries the writer's gate time. A writer catches up, and so observes, under the lock before stamping, so header times never decrease. Recovery and catch-up `observe()` every header, which restores the high-water mark at start. The file store's clock is `createGateClock` (whole milliseconds, `alarm()`). Copies must keep their clocks within 5 s; this is documented as a deployment requirement. A clock-alarm record whose write fails is retried once with the next batch, then counted | PROPOSED (CTO) | `18-CLOCK-SUMMARY.md` "Phase 19 carry"; 18-CARRY |
| D-19-19 | **Recovering from a forward clock step (FU-07)** | **Decided (board, 2026-12-09): Q8 (a).** An operator command, run with every copy stopped (`mcpack journal clock-reset`): it first expires everything already expired at the high-water mark, then records a `clock` reset to the current time. | FU-07; D-18-51 |
| D-19-20 | **FU-08**: compaction refuses to start while a kept file exists whose restatement isn't acknowledged and whose raw-data deadline hasn't passed | PROPOSED (CTO) | FU-08; ADR-001 §4.6 step 4 |
| D-19-21 | **Single duties** as ADR-001 §4.7 item 8: the approver listener, hold-event delivery, the evidence drain with checkpoints, the expiry sweep and compaction. Each has a duty lock, a 1 s heartbeat file in `duties/` (never fsynced), a 15 s liveness timeout and an epoch in state. The gate's per-process sweep timer becomes the sweep duty | PROPOSED (CTO), ADR as written | ADR-001 §4.7 item 8; RT-15 |
| D-19-22 | **The approver listener under duties.** (a) `createApproverListener()` no longer fails when another copy listens: it resolves on standby, reports `active`, and takes over within one retry interval (today a second process is refused: 18-13 summary item 13). (b) The default socket is per deployment: `<journal dir>/approver/approver.sock` when that fits the 103-byte limit, otherwise a per-deployment name under `<tmpdir>/mcpack-<uid>/`. `mcpack-approve` follows the same rule | PROPOSED (CTO), board-visible (behaviour change) | ADR-004 decision 10 "Several copies"; 18-20 finding 4; RESEARCH §5.1 |
| D-19-23 | **Hold-event outbox**: the delivery duty tails the journal after its last `seq` (no full scan). Compaction keeps only events some configured subscriber hasn't acknowledged and that are inside its bounded backlog. Positions of subscribers no longer configured are ignored. Webhook key IDs join the fingerprint | PROPOSED (CTO) | 18-14 summary deviations 1 and 3; 18-CARRY; ADR-001 §4.6 |
| D-19-24 | **Sink acknowledgement and default sink.** `EvidenceSink.write`'s `ackedThroughSeq` is an `evidenceSeq`. Without a configured sink, the reference file sink writes rotated, fsynced files under `<journal dir>/evidence/`; its checkpoint store is `local`, never a tamper alarm. Replays are idempotent by `evidenceSeq` | PROPOSED (CTO), board-visible (default behaviour) | ADR-004 decision 7; RESEARCH §12 issue 5 |
| D-19-25 | **D9 defaults.** The buffer is the evidence in the journal the sink hasn't acknowledged; default limit 256 MiB. Reserved space: ordinary batches are refused when the journal filesystem has under 64 MiB free or the buffer is within 1 MiB of its limit, so refusals and `gap` records still fit. In enforce mode, gated calls get the generic refusal, an error log and a metric. The watch branch (keep going, then write a `gap` record with a lower-bound count) is built behind an internal mode and tested; Phase 21 makes it public | PROPOSED (CTO) | REQ-v2-evidence-failure; D9; RESEARCH §6.5, §12 R1 |
| D-19-26 | **Checkpoints** as written: every 5 s after acknowledged evidence, and at a clean shutdown. Startup reads the store's latest, compares, and only then extends with compare-and-append, rereading on a conflict. Phase 19 ships an in-memory reference store (tests) and the file sink's local store | PROPOSED (CTO), ADR as written | ADR-001 §4.4–§4.5; ADR-004 decisions 7 and 9 |
| D-19-27 | **Compaction triggers**: the journal passes 64 MiB, or an hour has passed since the last compaction while deleted sealed data remains; at least daily (the raw-data deadline). The snapshot holds the whole state view, as ADR-001 §4.6 lists it, plus closed plans dropped (18-CARRY, from 18-08) | PROPOSED (CTO) | ADR-001 §4.6; ADR-003 decision 5 |
| D-19-28 | **What a content-key switch does to running windows** (rolling caps, cumulative usage, admission counters) | **Decided (board, 2026-12-09): Q5 (a).** Carry running windows across a content-key switch: old counters stay until their windows end and reads add old and new; the retired key stays usable for this only until the longest window ends (a second listed exception next to dead letters). | RESEARCH §12 issue 3; D-18-43 |
| D-19-29 | **Two evidence additions:** `role` on caller records, and a separate pseudonym (principal) key | **Decided (board, 2026-12-09): Q6a and Q6b (a).** Every caller record carries the caller's `role` (at most 64 bytes); a fifth key purpose, `principal`, keys pseudonyms (as ADR-004 decision 9 names), decided before the 19-02 format sign-off. | RESEARCH §12 issue 2, §8 |
| D-19-30 | **Where metrics are reported** (fsync probe, record sizes, D9 alerts, duties, clock) | **Decided (board, 2026-12-09): Q9 (a).** A public read-only `handle.metrics()` returning one frozen snapshot (counts and timings only: no tokens, request contents or identities); its shape is designed in 19-02 and frozen with ADR-004 in Phase 21. This also settles Phase 18's open "public `handle.metrics()`" question. | R-14, R-29; 18-CARRY (from 18-15: "a public `handle.metrics()` is an API decision for the board") |
| D-19-31 | **One new bin, `mcpack`**, with `journal verify`, `journal restore`, `journal accept-truncation` (refuses on a discard-list digest mismatch), `journal clock-reset` (if Q8 (a)), `manifest hash` and `manifest check`. It is offline: subcommands that change the journal take the presence lock exclusively, so every copy must be stopped | PROPOSED (CTO), board-visible (new bin) | ADR-001 §4.5 (names `mcpack journal restore` and `… accept-truncation`; "Phase 19 fixes the command names") |
| D-19-32 | **New public exports**: the types `EvidenceRecord` (union), `EvidenceSink`, `CheckpointStore`, `Checkpoint`, `HashSetting`, `Digest` and `KeyedDigest`, and the reference `fileEvidenceSink`. `StateStore` stays internal in 2.0 (no external store adapters before the cluster adapter) | PROPOSED (CTO), board-visible | ADR-004 "What the contracts cover"; ROADMAP Phase 20 SC1 |
| D-19-33 | **Analytics view**: calls and denials come from evidence records the copy wrote or read while catching up, so they cover the whole deployment, bounded to 10,000 events as today. Searches and misses stay in memory per copy; query text never reaches evidence. Changes for the migration guide: over-long or unknown names appear hashed; a "call" is a completed allowed call | PROPOSED (CTO) (needs Q6's `role`) | REQ-v2-analytics-view; RESEARCH §8 |
| D-19-34 | **Wider store guard (done in Phase 18 as D-18-52, 18-21)**: enforce mode with a rulebook **or** a risk engine refuses the in-memory store outside tests | PROPOSED (CTO) | 18-PHASE-GATE "Notes for the CTO" (store-guard scope) |
| D-19-35 | **Test infrastructure, with no npm dependency.** In-process fault injection goes through an injectable `FileOps` and `LockProvider`, so coverage stays at 99% (vitest doesn't count child processes). Real-process tests cover `kill -9`, `SIGSTOP` and `SIGCONT`; `RLIMIT_FSIZE` with a `SIGXFSZ` handler; a small loop-mounted ext4 volume for `ENOSPC` (sudo on CI); an `LD_PRELOAD` shim that makes `fsync` fail with `EIO`, compiled in CI from a test-only C file; Docker for the separate-pid-namespace case (T-L1). New CI jobs: journal faults on Linux, the journal suite on macOS, durable latency with a two-copy cell | PROPOSED (CTO), board-visible (CI changes) | ADR-001 §7 (T-L1, T-D1, T-D2); RESEARCH §10.5 |
| D-19-36 | **Release guard**: the close-out (19-18) sets `package.json` `mcpack.enforceReady` to `true` only when T-M1 … T-M7, T-M9, T-M10, T-C1 … T-C6, T-D1, T-D2, the D9 tests and the durable latency check pass and the board accepts. It means the durable path is proven, not that enforce mode is safe on a same-user machine (Phase 21; see Board-visible item 9) | PROPOSED (CTO) | 18-21 (`scripts/release-guard.mjs`); D-18-07 |
| D-19-37 | **No ADR is edited** (D-18-14 continues). Type and behaviour changes go into the change log below and each plan's summary | PROPOSED (CTO) | D-18-14; ADR-004 change policy |
| D-19-38 | **SQLite as the whole store: not adopted.** `DatabaseSync` is synchronous, so a commit's `fsync` would block the event loop; WAL locking differs from the lock design; and the chains and refusals would still need building. Revisit only if T-M9 and the write-path changes fail | PROPOSED (CTO) | ADR-001 "Alternatives considered"; RESEARCH §10.6 |
| D-19-39 | **Upstream on evidence**: the journal hashes records after `withUpstreamEvidence`'s stamp. Wrap mode stamps the fixed ID `wrap`, so every forwarded call names its upstream (board note, 2026-12-06) | PROPOSED (CTO) | 18-CARRY (from 18-18); ROADMAP Phase 19 note |
| D-19-40 | **If T-M9 fails** with every wait strategy that needs no dependency | **Pre-authorized (board, 2026-12-09): Q10.** If T-M9's pre-registered rule doesn't select (i), the CTO accepts option (1) when the measured lock wait is under 1 ms at p99, and continues with the shared journal; otherwise 19-01 stops for the board. Option (2), a native lock addon, is a new dependency and always goes to the board. | ADR-001 §4.7 item 11, §8 decision 1 |
| D-19-41 | **Gate-level and tool-less records.** `clock`, `gap`, `alarm_gap` and `checkpoint` records carry no caller fields. A raw-scan refusal is a `denied` caller record with the caller and no tool (18-CARRY, from 18-07). Part of the 19-02 draft | PROPOSED (CTO) | 18-CLOCK-SUMMARY change log (b); RESEARCH §6.9 |
| D-19-42 | **Lessons applied.** A plan's verify command must fail when any gate fails (use `! node scripts/release-guard.mjs`, not `…; test $? -ne 0`; 18-PHASE-GATE note). Judged latency runs use Node 22.23.3 on an idle machine. Runbooks give paste-ready commands with real values filled in (18-20 finding 5) | PROPOSED (CTO) | 18-PHASE-GATE "Notes for the CTO"; 18-20 |
| D-19-43 | **T-M9 decision rule, amended (option A).** The pre-registered v1 rule measured the whole lock wait, including the holder's flush and `fsync`, so every variant failed by construction. A v2 rule, registered as Amendment 1 in `19-TM9-lock-handoff.md` before any judged run, measures the handoff delay only (holder's release to the waiting copy's acquisition), against the same line (p99 ≤ ½ fsync_p99). The amendment says openly that it was written after two unofficial quick runs; v1's result is reported alongside. If no variant passes v2, D-19-40 applies | APPROVED (board, 2026-12-09) | 19-TM9-lock-handoff.md; ADR-001 T-M9; D-19-40 |
| D-19-44 | **One machine in 2.0; cluster mode first in 2.x.** Copies of one deployment must share one machine (ADR-001 terms), and the 2.0 docs say so plainly: hosted servers run one copy; copies on several machines split caps, plans and holds, which only a remote checkpoint store detects. Copies on several machines (`sharing: 'cluster'`, a shared database as lock and journal, with its own latency limits from the board) are the first item after 2.0, because hosted MCP servers are commonly run as several copies behind a load balancer | APPROVED (board, 2026-12-09) | ADR-001 §4.7 terms; RESEARCH §1; Deferred Ideas |
| D-19-45 | **Q10: option (1), with I-worker.** T-M9's v2 rule selected no strategy on both required platforms (linux-ci's line is half of a 0.188 ms fsync_p99), and the best linux-ci handoff (2.97 ms) was over D-19-40's 1 ms pre-authorization, so the board decided. Copies share the journal with I-worker's wait (the write lock's connection in a worker thread, RT-17 kept). Single-copy latency limits are unchanged; the cost with two busy copies (linux-ci WA about 0.35 ms over 1 + 2 x fsync_p99; occasional calls beside a saturated copy about 3-5 ms at p99 on linux-ci and macOS) is measured in 19-16 as a reported two-copy cell, not judged, and documented. No native addon, no relays | APPROVED (board, 2026-12-09) | 19-01-SUMMARY; 19-TM9-lock-handoff.md; 19-01-reports/ |
| D-19-46 | **FL-3 (approver decisions under a flood): human-scale limit, ratio reported.** ADR-003's 2x line (loaded p99 within twice the unloaded p99) fails by construction within one copy: an approval waits for the flood's flush in flight and then its own, and the flood keeps the event loop busy (measured 1.8x median, 2.1-2.35x p99; CI journal-multi red). For 2.0, FL-3 asserts that every approval completes, none takes over 2,000 ms, and the p99 under the flood stays under 250 ms; the ratio is printed and reported, not judged, in both the one-copy and two-copy forms. A priority lane for approver decisions is carried to Phase 20 or 22 | APPROVED (board, 2026-12-09) | ADR-003 FL-3; 19-12-SUMMARY |

### Carry-ins from Phase 18

| # | Item | Source | Plan |
|---|---|---|---|
| C1 | Claude Desktop runs two instances of one stdio server. One default approver socket; holds split per process. Needs a shared store and the listener duty lock | 18-20 finding 4; 18-CARRY (from 18-20 RC-2); 18-PHASE-GATE | 19-12, 19-17 |
| C2 | Clients may start a server twice in quick succession (probe, then the real process); the listener duty must hand over | 18-CARRY (from 18-20) | 19-12, 19-17 |
| C3 | The outbox: a full scan every poll, never pruned; one duty per process; the journal must assign `seq`; webhook key IDs in the fingerprint; events read after their hold's tombstone reach no one | 18-14 summary; 18-CARRY | 19-06, 19-07, 19-12 |
| C4 | Clock: restore the high-water mark from the journal; every read `observe`s; copies within 5 s; the file store's clock implements `alarm()` and returns whole milliseconds (`gateClockOf` uses a store's own clock); decide whether to retry the alarm record | 18-CLOCK-SUMMARY "Phase 19 carry"; 18-CARRY (whole-ms fix) | 19-07, 19-14 |
| C5 | `EvidenceRecord.upstream` is stamped at commit; the journal must hash after the stamp | 18-CARRY (from 18-18) | 19-05 |
| C6 | A `denied` evidence record for tool calls refused by the raw scan | 18-CARRY (from 18-07) | 19-05 |
| C7 | Plan records (`plan/`) are never deleted; compaction must cover them | 18-CARRY (from 18-08) | 19-15 |
| C8 | The memory-store sweep scans and sorts every key every 60 s | 18-CARRY | 19-07, 19-12 |
| C9 | RD-10's restart, `kill -9`, compaction and key-switch forms; the two-copy forms of RD-*; `deadLetters()` scans every `hold/` key per page | 18-CARRY (from 18-12) | 19-08, 19-15 |
| C10 | One content key until Phase 19; multi-key lookup after a switch | D-18-43 | 19-15 (with Q5) |
| C11 | Store fields the memory store proved missing: store-assigned `seq`, named conflict codes, the store's gate clock | 18-PHASE-GATE change-log item 9 (from 18-02) | 19-07 |
| C12 | Deferred tests H-6, RA-4, AP-10 (two copies), RA-12(b), FL-3 | 18-21-PLAN; 18-PHASE-GATE "Phase 19 deferrals" | 19-07, 19-08, 19-12 |
| C13 | Store-guard scope: a risk engine without a rulebook holds calls in the memory store | 18-PHASE-GATE "Notes for the CTO" | 19-07 (D-19-34) |
| C14 | Release guard `mcpack.enforceReady: false` (on the 18-21 branch, not yet on this base) | 18-21; 18-PHASE-GATE "Release guard" | 19-18 |
| C15 | ADR-004 change-log item 19 (clock); the union should drop placeholder caller fields on gate-level records | 18-CONTEXT; 18-CLOCK-SUMMARY | 19-02, 19-05 |
| C16 | Metrics are internal (`gate.holdMetrics()`, `planMetrics()`, `holdEventMetrics()`, `clockMetrics()`); a public surface is a board decision | 18-CARRY (from 18-15) | Q9 |

Not carried into Phase 19 (board-later or other phases): self-approval in the rulebook (18-11), a stricter dedicated override role (18-12), MRTR visibility to the model (18-20 RC-3), MCP tasks for holds, vague-search fallback (Phase 20), `getNegotiatedProtocolVersion` (Phase 20).

### ADR-004 (and ADR-001/002) change log for Phase 20 — Phase 19 items (do not edit ADRs now)

Numbering continues from `18-CONTEXT.md` (items 1–19).

20. `StateStore`: `CommitResult.seq`; named conflict codes; `scan(prefix, { fresh })`; a tail read after `seq` (D-19-16). Versions are journal sequence numbers (D-19-17).
21. `EvidenceRecord` as a discriminated union of caller and gate records; `toolBytes` and `nextHash` as unions; a tool-less `denied` record; `role` (if Q6); clock event `reset` (if Q8 (a)) (D-19-03, D-19-41).
22. `EvidenceSink.ackedThroughSeq` is an `evidenceSeq` (D-19-24).
23. Key purposes gain `principal` (if Q6b option (a)); `HashSetting.principalKeyId` names it (D-19-29).
24. Configuration: `journal`, `evidence`, `manifest`; deployment ID and generation in the manifest; version strings for code hooks (D-19-03, D-19-07).
25. The approver listener: standby, `active`, per-deployment default socket (D-19-22); decision 10's "Several copies" paragraph.
26. `policyHash` in hex (D-19-05).
27. ADR-001 §4.4: journal format v1, including the checksum (CRC-32 or CRC32C) and the two-level record hash (D-19-03).
28. ADR-002: durable limits per Q4 (D-19-08).
29. ADR-004 decision 9: running windows at a content-key switch per Q5 (D-19-28).
30. ADR-001 §4.4 (gate time): batch header time, a 5 s clock-agreement requirement between copies, forward-step recovery per Q8 (D-19-18, D-19-19).
31. ADR-001 §4.7 item 8: the per-person turn ends at enqueue (D-19-09) (a note; D-18-46 isn't in the ADR).
32. `HoldEvent.seq` is the journal `seq` (18-14 summary item 1, now real).

### Claude's Discretion
- Module layout under `src/` (suggested: `src/journal/` for I/O, format, recovery, writer, locks, file store, duties and compaction; `src/evidence/` for profile, sinks, the drain, D9, checkpoints and the verifier; `src/manifest/`; `src/bin/mcpack.ts`), provided `records.ts`, `serve.ts` and `gate.ts` evolve rather than being rewritten.
- Internal names that aren't in the public API.

</decisions>

<canonical_refs>
## Canonical References

- `.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md`: §4.1–§4.8 (store, stores, locks, write path, recovery, compaction, several copies, enforce mode), §5 keys, §7 tests, §8 decisions 1–11.
- `ADR-002-sdk-target-modes-latency.md`: §3 (budget, write-path changes, several copies, startup measurement, D9 link), §4 decisions 4 and 6.
- `ADR-003-plan-binding.md`: §5.3 (stored request), §5.5 (tombstones), §5.8 tests (H-6, RA-1, RA-4, RA-5, RA-9, RA-12, RA-13, FL-2, FL-3), §5.10 dead letters (RD-7 … RD-10), decision 5.
- `ADR-004-interface-contracts-v0.md`: decisions 7, 8, 9, 10 ("Several copies"), 11, 14; contracts `EvidenceRecord`, `Checkpoint`, `CheckpointStore`, `EvidenceSink`, `StateStore`, `RecoveryReport`; "What is deliberately not in v0"; Consequences.
- `16-THREAT-MODEL.md`: §1.4 A2, A4; §2.4 TM-40 … TM-49, TM-54 … TM-57; TM-72; §3 R-3 … R-33; §4 residuals 2, 3, 5, 6, 7. `16-THRESHOLDS.md` §4.
- Phase 18: `18-CONTEXT.md` (D-18-07, D-18-08, D-18-14, D-18-43, D-18-46, D-18-47, D-18-48, D-18-51; change log 1–19), `18-CARRY.md`, `18-CLOCK-SUMMARY.md`, `18-20-SUMMARY.md`, `18-RC-real-clients.md`, `18-LC-latency.md`, `18-13/14/15-SUMMARY.md`, `18-RULEBOOK-DRAFT.md`, `18-21-PLAN.md`.
- Code to evolve: `src/state/{store,memory-store,records,test-only}.ts`, `src/serve.ts` (`assemble`, `startAssembled`), `src/gate.ts` (sweep, `gateClockOf`), `src/pipeline/stages.ts` (turn), `src/events/delivery.ts`, `src/approver/listener.ts`, `src/keys/provider.ts`, `src/rulebook/validate.ts`, `src/analytics-store.ts`; test support `test/support/store-contract.ts`; harness `test/harness/latency-v2*.ts`.
- Spike, for reference only: `spike/q10-lock-probe.ts` (lifetime lock; its 20–120 ms retry is not the per-batch design).

</canonical_refs>

<deferred>
## Deferred Ideas

- A file store on native Windows, with the named-pipe approver listener (unless Q7 says otherwise).
- The shared-store adapter for copies on several machines (`sharing: 'cluster'`).
- Remote checkpoint-store adapters (the off-machine tamper alarm), outside core.
- Optional background recording for low-risk calls (ROADMAP v2.x), if Q2 (a) proves too slow somewhere.
- An evidence export or audit endpoint (ROADMAP v2.x).
- OFD locks or a blocking lock through a native addon (only through Q10).
- Direct TLS on the approver listener (18-CARRY, from 18-13).

</deferred>

## Board-visible items

Each needs the board's explicit OK before release. **Items 1–8 and 11–13 were signed off with the format draft on 2026-12-09 (19-02):** checksum CRC-32, `mcpack` exit codes aligned with `mcpack-approve`, `verifyEvidenceChain` added and `memoryCheckpointStore` dropped, the `node:sqlite` warning and the CI additions accepted. Item 9: the second release-guard field `sameUserCheckReady` (false until Phase 21) is **pre-approved by the board (2026-12-09)**, so 19-18 may flip `enforceReady` on the stated evidence while publishing stays blocked. Item 10 (deployment requirements) is presented at 19-18. The Phase 19 PR's merge into `main` stops for the board; plan merges into the phase branch don't. Items 1–8 and 11–13 are signed with the format draft in 19-02; the 19-18 board checkpoint presents the whole list with its status. Updated 2026-12-09 after the board's answers and `19-FORMAT-DRAFT.md`.

1. **New configuration** (`19-FORMAT-DRAFT.md` §6): `journal` (directory, durable-wait timeout 2 s, fsync ceiling 25 ms, probe), `evidence` (sink, buffer limit 256 MiB, checkpoint interval, sink timeout), `manifest` (file and pinned hash). The deployment ID, generation, evidence profile and code-hook versions live in the manifest.
2. **Inline rulebooks refused in enforce mode** outside tests. This is decided (Q3 (b)); it is a breaking change from Phase 18's unreleased API.
3. **The `mcpack` bin** (§9): `journal verify|restore|accept-truncation|clock-reset` and `manifest hash|check`, with stable exit codes. `mcpack-approve` gains `--journal`.
4. **New public exports** (§10): the evidence union and the sink, checkpoint and hash types; `fileEvidenceSink`; `handle.metrics()` (Q9 (a), decided); `MCPackApproverListener.active`; `'journal_unavailable'` in the approval and dead-letter refusals. Two proposed additions are for the board to accept or drop: `verifyEvidenceChain` and `memoryCheckpointStore`.
5. **Approver listener behaviour** (§6.4): standby instead of failing; a per-deployment default socket that `mcpack-approve` follows.
6. **Default evidence files** under the journal directory when no sink is configured (§6.3); deleting old ones is the operator's job.
7. **What the gate writes to disk** (§1): the journal directory and its subdirectories, all owned by the gate's user. `node:sqlite` prints an ExperimentalWarning on Node 22's stderr (ADR-001 §4.3).
8. **CI additions**: Docker, a test-only C shim built with the runner's compiler, sudo loop mounts, a macOS job, a weekly soak job (D-19-35). No npm dependency.
9. **`mcpack.enforceReady` becomes `true`** (D-19-36). This proves the durable path only. Until Phase 21's separate-OS-user check exists, a build from `main` would enforce even where the agent runs as the gate's user, which ADR-001 decision 11 forbids. **Recommendation, for the board at the 19-18 checkpoint:** the release guard also requires `mcpack.sameUserCheckReady`, false until Phase 21 sets it, so no build can be published in between.
10. **Deployment requirements the docs must state**: a local filesystem (network filesystems and tmpfs refused); copies' clocks within 5 s; storage guidance (local NVMe or provisioned low-latency disks; never a container's throwaway filesystem); copies of one deployment on one machine only; native Windows through WSL (Q7 (a)).
11. **A fifth key** (`keys.principal`, Q6b (a)): every deployment with keys must add one. Breaking for Phase 18 key files (unreleased).
12. **Evidence and journal formats** (§2–§3): the journal file format, the two-level record hash other software will verify, the record union with `role`, and the checksum choice (CRC-32 recommended over the ADR's CRC32C).
13. **`policyHash` in hex** (§7): every policy hash changes once, before any release.

## Open questions for the board

**Decided by the board on 2026-12-09:** Q1 (b), Q2 (a), Q3 (b), Q4 (a), Q5 (a), Q6a and Q6b (a), Q7 (a), Q8 (a), Q9 (a), all as recommended below (Q9 after a plain-language explanation of "public read-only"). Q10 is deferred to T-M9's data. The text below is kept as the record of what was asked.

Each has options, a recommendation and its consequences. Q1 to Q5 shape the plans; Q6 to Q9 shape single plans; Q10 arises only if the first test fails.

### Q1. Which deployments need the journal?

**Why it matters.** The journal is a directory on disk that holds budgets, holds and evidence. Example: a team used v1.1 only to hide admin tools from some roles. It has roles but no rulebook, plans or holds. After upgrading to 2.0, must it now configure a journal directory?

| Option | What it means | Consequence |
|---|---|---|
| (a) Every enforce deployment | `journal.dir` required whenever the mode is enforce | Every decision is recorded everywhere; every upgrade gains a required setting, and every call a disk write |
| **(b) Only with a rulebook or a risk engine** | Role-only deployments run as v1.1 did, without evidence, and say so at startup; they may opt in | Smallest upgrade step; "every decision is recorded" holds only where a journal is configured, and the docs say so |
| (c) Every enforce deployment, with a default directory | Without `journal.dir`, use the user's state folder, keyed by deployment ID | No new required setting; a hidden directory nobody chose; stdio servers started by desktop clients have no reliable working directory |

**Recommendation: (b).** Role-only deployments are the v1.1 use case and hold nothing that must survive a restart. Anything that can hold a call or keep a quota needs the journal. Opting in remains possible.

### Q2. What must be on disk before a call runs?

**Why it matters.** Writing a record to disk and waiting for the flush costs time: about 0.2–6 ms on a local SSD, 30 ms or more on a shared cloud volume (ADR-002 §3). Example: a harmless `get_weather` tool marked `needsPlan: false`.

| Option | What it means | Consequence |
|---|---|---|
| **(a) Every call and every refusal** | An `authorized` record is durable before any tool runs; a `denied` record is durable before the refusal is sent. This is ADR-001 §4.1 as written | Every decision provable after a crash; every call pays one group-committed flush |
| (b) Only calls that use or change state | Plan-gated, capped, held and approved runs wait for the disk; other allowed calls and all refusals ride the next flush within 20 ms | Faster harmless calls; a crash can lose up to ~20 ms of those records (shown as a `gap`); this is the ROADMAP's "optional background recording for low-risk calls", made the default |
| (c) As (b), with no record for tools without a rule | Today's Phase 18 behaviour | Not "every decision" |

**Recommendation: (a)** for 2.0, with (b) kept as the later opt-in the roadmap already lists. It matches the milestone's promise and the accepted ADR. Q4's limits measure its cost.

### Q3. How is the rulebook sealed, and what does the manifest pin?

**Why it matters.** "Sealed" means the gate runs exactly the rulebook someone reviewed, and refuses to start on any other. Example: an operator raises `refund_payment`'s automatic cap in code but forgets to tell the reviewers. With a seal, the gate refuses to start until the reviewed file and its hash are updated together, and every evidence record names the reviewed policy hash. A second example: an upstream server quietly changes a tool's description to steer the model ("tool poisoning"). If the manifest pins tool descriptions, the gate refuses to start until someone reviews the change.

| Option | What it means | Consequence |
|---|---|---|
| (a) Pin the rulebook hash only | `config.rulebook` stays inline; config adds the expected `policyHash` | Smallest change; no record of which tools and schemas were reviewed |
| **(b) A manifest file with a pinned hash** | One JSON file: deployment ID and generation, rulebook, evidence profile, and every tool the deployment may reach (upstream, name, and digests of its input schema and description). Config names the file and its expected hash. Inline rulebooks are refused in enforce mode | Catches policy drift and upstream tool drift at startup; operators update one file and one hash per change, and again after each upstream upgrade that changes a tool |
| (c) As (b), without the tool list | Manifest = deployment ID, generation, rulebook, profile | Simpler; upstream drift isn't caught |

**Recommendation: (b).** It gives "authorized-path schemas" a concrete, testable meaning (RESEARCH §7.2) and catches an attack the rest of the gate can't see. `mcpack manifest hash` makes the update one command.

### Q4. Which latency limits does the durable path have to meet?

**Why it matters.** Phase 18 was judged without disk writes: no plan 1 ms (1 call at a time) and 2 ms (32 at once); with a plan 1.5 ms and 20 ms (ADR-002 decision 6). Phase 19 adds the flush. The accepted formula, 1 ms + 2 × the disk's slow-flush time (fsync_p99), was written before the plan limits, for one call type. It doesn't say which call type, which machine, or what CI checks (RESEARCH §12 issue 4). Example: on the board's machine, if fsync_p99 is 2 ms, option (a) below allows 6 ms (no plan) and 24 ms (plan) at 32 concurrent calls; on a shared cloud volume with a 30 ms flush, 62 ms and 80 ms, and the startup warning fires.

| Option | What it means | Consequence |
|---|---|---|
| **(a) Each Phase 18 limit plus 2 × fsync_p99** | No plan: 1 ms + 2F at 1 call, 2 ms + 2F at 32. Plan: 1.5 ms + 2F and 20 ms + 2F. Judged on the board's machine (Node 22.23.3, idle), F measured there. CI: runner ceilings (50 / 150 ms) + 2F of the runner. macOS reported | Every call type is judged on disk; the no-plan 32-call line is 1 ms looser than ADR-002's (2 ms vs 1 ms), matching decision 6 |
| (b) ADR-002's single line only | 1 ms + 2F at 32 calls, no-plan calls only; plan calls reported | Closest to the ADR text; the plan path on disk is never judged |
| (c) 1 ms + 2F for both | Strictest | The plan path almost certainly fails (its CPU part alone is about 15 ms at 32 calls, 18-LC) |

**Recommendation: (a).** It extends the board's own 2026-12-08 method to the disk and judges what users run. The board machine is the judged machine, because Phase 16's reference Mac isn't the machine the board has used since Phase 17.

### Q5. Rotating the content key: what happens to running limits?

**Why it matters.** Rolling caps ("at most 5 deploys a day per person"), cumulative approval windows and admission counters are stored under names derived from the content key. Example: a person has used 4 of 5 daily deploys by noon; at noon the operator rotates the key. Under today's design the morning's counter can't be found under the new key, so the person can deploy 5 more. ADR-004 decision 9 closes plans and holds at a switch but says nothing about these counters.

| Option | What it means | Consequence |
|---|---|---|
| **(a) Carry them** | Old counters stay until their windows end; reads add old and new. The retired key stays usable, for this only, until the longest window ends (a second listed exception next to dead letters) | Limits survive a rotation; more switch logic and tests |
| (b) Reset and record | The switch resets the counters and writes an evidence record saying so | Simple; a rotation gives everyone a fresh allowance, visibly |
| (c) Block | A content-key switch is refused while any window is open | Safe, but can block an urgent rotation for as long as the longest window (days) |

**Recommendation: (a).** A key rotation is a security action; it should never loosen limits as a side effect.

### Q6. Two additions to evidence records

**6a. The caller's role on every record.** Example: an auditor asks "which role allowed this refund?" Today the record has only a pseudonymous person key and the rules that fired. The analytics view also needs the role (D-19-33). **Recommendation: add it** (a role name, at most 64 bytes, not personal data). Without it, analytics would have to stay per copy.

**6b. A separate key for pseudonyms.** ADR-004 decision 9 names a "principal key" that hides who made a call; Phase 18 uses the content key for this. Example: to stop old evidence being linked to new evidence for the same person, an operator rotates the pseudonym key. With a separate key, open plans and holds are untouched; with the shared content key, rotating it closes every open plan and hold.

| Option | Consequence |
|---|---|
| **(a) A fifth key purpose, `principal`** (as the ADR says) | One more key in every deployment's configuration; pseudonyms rotate on their own |
| (b) Keep the content key for both; document that `principalKeyId` equals `contentKeyId` | No new key; rotating pseudonyms means a full content-key switch |

**Recommendation: (a)**, because it matches the accepted design. It must be decided before the record format is signed off (19-02).

### Q7. Which platforms get the file store?

**Why it matters.** Claude Desktop on Windows starts stdio servers as Windows processes. In 18-20 the board ran the server inside WSL. File locking, flushing and renames work differently on native Windows, and Phase 18's approver listener is already POSIX-only (D-18-11).

| Option | Consequence |
|---|---|
| **(a) Linux and macOS** (and WSL); on native Windows, enforce mode with a rulebook refuses to start and points to WSL | Matches the approver listener; Windows users run the server in WSL, as the board did |
| (b) Also native Windows | A Windows CI job, different durability rules, more risk; needed anyway for a Windows approver listener later |
| (c) Linux only | Simplest; drops the macOS users Phase 16 measured on |

**Recommendation: (a).** Revisit native Windows together with the named-pipe listener.

### Q8. Recovering from a forward clock jump (FU-07)

**Why it matters.** The gate's time never goes backwards (D-18-51). Example: a server's clock jumps a day ahead for an hour because of a bad time server. Records written in that hour carry tomorrow's date. After the clock is fixed, every copy holds the gate's time at tomorrow and sits in the clock alarm, refusing plan-gated calls and approvals, for up to a day.

| Option | Consequence |
|---|---|
| **(a) An operator command**, with every copy stopped: `mcpack journal clock-reset` first expires everything already expired at the high mark (so nothing comes back to life), then records a `clock` reset to the current time | A deliberate, recorded fix in minutes; one more tool to secure (gate user only) |
| (b) An automatic cap on how far ahead the gate's time may run | Needs a reference clock; D-18-51 dropped the monotonic clock because it drifted on WSL2 |
| (c) Documentation only | Wait it out, or restore from a backup |

**Recommendation: (a).**

### Q9. Where do metrics go?

**Why it matters.** The design requires several numbers to be "reported as a metric": the startup flush time (R-29), record sizes near their limits (R-14), D9 alerts, the clock alarm and which copy holds each duty. Phase 18 kept them internal until the board decides on a public surface (18-CARRY, from 18-15).

| Option | Consequence |
|---|---|
| **(a) A public read-only `handle.metrics()`** returning one frozen snapshot | One stable API; operators wire it to their monitoring |
| (b) Logs only in 2.0 | No new API; alerts need log scraping |
| (c) A callback in config (`onMetric`) | Push model; more API surface to keep stable |

**Recommendation: (a).**

### Q10. Only if T-M9 fails: what then?

**Why it matters.** The design shares one journal between copies, taking turns through a lock. If waiting for a turn proves too slow with every approach that needs no new dependency, ADR-001 names two ways out.

| Option | Consequence |
|---|---|
| **(1) Accept a measured line**, if the measured wait is small in absolute terms (for example under 1 ms at p99) | The half-fsync rule is strictest exactly where disks are fastest; a small absolute wait may be fine. Needs a board decision under ADR-002 §3 |
| (2) A native blocking-lock addon, as an optional package | A new dependency with per-platform builds; the design stays as accepted |
| (3) Thin relays to one gate process | No dependency; a long-lived process the client doesn't manage and a new local socket (ADR-001 §4.7) |

**Recommendation: (1), then (2).** Decide on T-M9's data; 19-01 stops for the board.

## Risks

1. **The per-person turn spans the disk write** (RESEARCH §5.6). Without D-19-09, plan-gated calls from one person serialise on `fsync`. Measured early (T-M9 WD).
2. **T-M9 on fast disks.** Half of a sub-millisecond fsync is below Node's timer granularity; three alternative strategies are in the test (RESEARCH §4.3).
3. **The latency target is undefined for plan-gated calls on disk** until Q4 is answered; 19-16 can't be written before.
4. **Scale.** About 18 plans and about 70 named tests, many of them multi-process. Coverage needs in-process fault injection (D-19-35).
5. **Phase 19 → 21 gap.** With `enforceReady` true and no same-user check yet, an early publish could enforce where it shouldn't (Board-visible item 9).
6. **Contract churn.** Four additions to `StateStore` and the evidence union land mid-phase; the 19-02 sign-off settles them before code.

---
*Phase: 19-sealed-policy-shared-journal-evidence*
