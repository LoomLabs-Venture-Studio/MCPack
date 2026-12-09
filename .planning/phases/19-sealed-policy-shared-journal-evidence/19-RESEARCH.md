# Phase 19: Research (sealed policy, shared journal and evidence)

**Date:** 2026-12-09
**Status:** Draft for CTO review. Not board-reviewed.
**Base:** `feat/18-gate-pipeline` at 65e0cbd. Phase 18 is closing; 18-21 is in progress on its own branch (its `18-PHASE-GATE.md` was read, not edited).
**Inputs:** `ROADMAP.md` Phase 19 (and 20–22); `REQUIREMENTS.md` (Phase 19 rows, R-3 … R-33, FU-07, FU-08); `STATE.md`; `PLAYBOOK.md`; ADR-001 to ADR-004, `16-THREAT-MODEL.md`, `16-THRESHOLDS.md`; Phase 18 code (`src/state/*`, `src/keys/*`, `src/rulebook/*`, `src/serve.ts`, `src/gate.ts`, `src/pipeline/stages.ts`, `src/events/delivery.ts`, `test/support/store-contract.ts`) and record (`18-CONTEXT.md`, `18-CARRY.md`, `18-CLOCK-SUMMARY.md`, `18-20-SUMMARY.md`, `18-LC-latency.md`, `18-21-PLAN.md`, `18-13/14/15-SUMMARY.md`, `18-RC-real-clients.md`).
**Conventions:** *(inference)* marks a claim I reasoned to but did not read in a source. Paths are repository-relative. Test IDs are the ADRs' (T-*, H-*, RA-*, AP-*, FL-*, RD-*) or Phase 18's (SS-*). New Phase 19 families are proposed in `19-PLAN-OUTLINE.md`.

---

## 0. Summary

1. **The contract is right; the plumbing is all new.** `StateStore`, `CommitBatch`, `EvidenceRecord` and `RecoveryReport` already match ADR-004 word for word (`src/state/store.ts`). Phase 19 builds the file store, the journal, both chains, recovery, locks, duties, sinks, checkpoints, compaction and the manifest behind them.
2. **T-M9 must run first, and it is harder on fast disks.** Its pass line is relative: lock wait ≤ ½ fsync_p99 (ADR-001 T-M9). `node:sqlite` has no blocking lock wait, and Node timers have 1 ms granularity. So a sleep-and-retry wait passes easily on macOS (`F_FULLFSYNC`, p99 ~6 ms) and may fail on Linux NVMe, where fsync can be well under a millisecond *(inference)*. §4 designs the test with four no-dependency wait strategies against thin relays.
3. **Biggest new risk: the per-person turn spans the disk write.** D-18-46's per-person queue releases a person's turn only after `hooks.reserve` resolves (`src/pipeline/stages.ts`, the `finally` after stage 9). On a durable store that commit waits for `fsync`. So one person's 32 concurrent calls take 32 fsyncs in sequence, with no group commit between them *(inference from the code; not measured)*. The fix is to release the turn when a batch is queued, not when it is durable (§5.6, D-19-09).
4. **No durable latency limit exists for plan-gated calls.** The durable budget (1 ms + 2 × fsync_p99 at N=32) was set on 2026-12-05 for "W1". The board's 2026-12-08 plan-call limit (20 ms at N=32) is non-durable only. And Phase 16's W1 went through plan and budget checks, so it is closer to Phase 18's plan-gated workload than to its "ungated W1" (§12, ADR issue 4). The board must say what Phase 19 judges (open question Q4).
5. **Evidence today is shaped right but incomplete.** Records carry placeholder chain fields (`src/state/records.ts`). Role and stage 1–7 denials write no record, nor do calls of tools with no rule (§6.10). Facts are mostly `null`, and the evidence profile isn't implemented (§6.3).
6. **"Sealed rulebook" and "deployment manifest" are under-specified.** The only concrete source is `18-RULEBOOK-DRAFT.md` ("the same bytes go into the deployment manifest and load by hash"). §7 proposes a manifest file with a pinned hash that also pins the tool schemas the deployment may reach.
7. **Two ADR-004 gaps need a board decision before coding.** The principal (pseudonym) key the ADR names doesn't exist in Phase 18's four key purposes. And a content-key switch would silently reset rolling caps and usage windows (§12, issues 2 and 3).
8. **Zero runtime dependencies holds** if T-M9 passes with a JavaScript wait strategy. The two places a dependency is tempting: a native blocking-lock addon (ADR-001's named fallback) and a CRC32C package (Node core has only CRC-32). Both are avoidable (§10.5).
9. **Watch-only D9 can only be built internally.** Watch mode is refused until Phase 21 (`src/identity/config.ts:148`), but SC3 asks for watch-only D9 behaviour now (§12, roadmap issue R1).

---

## 1. Boundary: what Phase 19 owns, and what it leaves

| Phase | Owns (relevant to this work) | Source |
|---|---|---|
| **19** | File store and journal shared by every copy on one machine; recovery; locks and duties; evidence chain, sinks, buffer and D9; checkpoints; compaction; hash and key switches; sealed rulebook and manifest; analytics view; durable latency in CI; T-M1 … T-M10, T-C*, T-J1, T-J3, T-L*, T-D*, T-S*, T-T*, T-R*; Phase 18's restart and two-copy deferrals | ROADMAP Phase 19; ADR-001 §7, Consequences; 18-PHASE-GATE "Phase 19 deferrals" |
| 20 | Conformance suite (engine, **reference file sink**, **reference checkpoint store**), end-to-end example, **ADR-004 v1 revision** (every change-log item, including Phase 19's) | ROADMAP Phase 20 |
| 21 | Public watch-only mode, response hook, enforce-mode separate-OS-user check (T-J2, T-J4 … T-J6), ADR-004 freeze | ROADMAP Phase 21; REQUIREMENTS R-34 |
| 22 | Threat audit and fuzzing, release-candidate latency, final docs and migration guide, publish | ROADMAP Phase 22 |
| Not in v2.0 | Copies on several machines (`sharing: 'cluster'`), several upstreams (v2.1), Cedar (mentioned only in `ROADMAP-v2-DRAFT.md` §Phase 19; not in any accepted requirement), Windows approver listener (D-18-11) | ROADMAP "v2.x"; REQUIREMENTS "Future" |

---

## 2. What exists vs what Phase 19 must add

### 2.1 Interface by interface

| Interface | Today (Phase 18) | Phase 19 adds |
|---|---|---|
| `StateStore` (`src/state/store.ts`) | Copied word for word from ADR-004 (D-18-14). One implementation: memory (`durability: 'memory'`, `sharing: 'process'`) | A file store: `durability: 'durable'`, `sharing: 'host'` (ADR-004 decision 8) |
| `open()` | Memory store returns `epoch: 1`, `configGeneration: 0` and an all-zero fingerprint (`src/state/memory-store.ts`). **Nothing in `src/` calls `open()`** (grep: only `records.ts` forwards it) | Takes the presence lock (shared, or exclusive for a switch), then the write lock. Runs streaming recovery and torn-tail repair, and refuses on other damage. Writes this copy's `writer` record (writer number, generation, fingerprint), then releases (ADR-001 §4.7 item 5). Must be wired into startup (`startAssembled`, which today returns early when there are no keys: `src/serve.ts` ~L750) |
| `commit(batch, {durable})` | Synchronous CAS on a `Map`; version = one store-wide counter per batch; `notAfter` checked against `createGateClock` | Ordered queue per copy, group commit, write lock per flush, catch-up, CAS against the journal head, all bytes written, `fsync`, then resolve. `durable: false` rides the next flush or a 20 ms idle timer (ADR-001 §4.4; ADR-002 §3 step 1). Failed state on any write or `fsync` error |
| `CommitResult` | `{ok:true}` or `{ok:false, conflict}`; conflict codes are strings (`notAfter`, `version:<key>`, `record_too_large`, `batch_too_large`, `record_invalid`) | `seq` on success, and named conflict codes (18-PHASE-GATE change log item 9: "store-assigned sequence numbers… named conflict codes, the store's gate clock") |
| `Versioned.version` | Store-wide batch counter; never repeats after delete (SS-1) | The journal sequence number of the batch that wrote the key: store-wide, increasing and never reused, across copies and restarts (D-19-17) |
| `get(key, {fresh})` | `fresh` ignored (one copy) | Catch-up without the write lock: reads only complete, valid batches and never repairs (ADR-001 §4.7 item 2) |
| `scan(prefix, {limit})` | Sorted keys of the in-memory map. **No `fresh` option** | Needs `fresh` (or a separate catch-up call). The approver API list (`src/approvals/queue.ts:717`) and the dead-letter list (`src/approvals/dead-letter.ts:536`) are scans that carry authority (ADR-001 §4.7 item 2; §12 issue 6). Also needs a tail read after a `seq` for the outbox and the drain duty (18-14 summary, deviation 3) |
| `GateClock` / `createGateClock` (D-18-51) | System clock in whole milliseconds, never below a high-water mark; a backward step of more than 5 s raises the alarm. **Nothing in `src/` calls `observe()`** (`18-CLOCK-SUMMARY.md`, Phase 19 carry). `gateClockOf` uses a store's own `clock` when it has one (`src/gate.ts:396`) | The file store's clock is `createGateClock` (whole ms, `alarm()`). Recovery and catch-up `observe()` every batch timestamp, so the high-water mark is restored at start and carried across copies |
| Evidence records (`src/state/records.ts`) | `buildEvidenceRecord` sets `seq: 0`, `evidenceSeq: 0`, and `prev`, `evidencePrev` and `hash` to the all-zero sha384 digest (`UNCHAINED`). Stored as state keys `evidence/<decisionId>/<phase>` under `expect: 0` | The journal assigns `seq`, `evidenceSeq`, `prev`, `evidencePrev` and `hash` at write time, under the lock (ADR-001 §4.4). Records leave the state view: they are journal records, with only a small index kept for `expect: 0` (D-19-15) |
| `withUpstreamEvidence` (`records.ts`) | Stamps `upstream` on evidence puts at commit time, before the store sees the batch (proxy mode, 18-18) | The journal hashes after the stamp. That is natural if hashing happens inside `commit`, but needs a test (18-CARRY, from 18-18) |
| `buildClockEvidence` | `'clock'` phase. The caller fields are placeholders: an all-zero `principalKey` under the content key's ID, `tool: ''` | A gate-level record shape with no caller fields (discriminated union; 18-CLOCK-SUMMARY change log (b)) |
| `EvidenceRecord` / `EvidencePhase` | 13 phases (ADR-004's 12 plus `'clock'`). `upstream?` and `clock?` added. `toolBytes` and `nextHash` are optional fields, not unions | The discriminated unions ADR-004 asks Phase 19 for (Consequences: "turns `toolBytes` … and `nextHash` … into discriminated unions"), plus gate-level records (§6.9) |
| `HoldEvent.seq` | The store version of the batch that wrote the outbox entry; the stored entry keeps `seq: 0` (18-14 summary, item 1) | The journal `seq` |
| Hold-event delivery (`src/events/delivery.ts:460`) | Scans the whole `outbox/` every poll. Positions at `outbox-cursor/<name>`. **The outbox is never pruned.** One duty per process | Tail read by `seq`, pruning, and the delivery duty under a duty lock (§5.2) |
| Approver listener (`src/approver/listener.ts`; 18-13) | Default socket `<os tmpdir>/mcpack-<uid>/approver.sock`. A second process at the same path is refused ("another process is listening"; 18-13 summary, item 13) | A listener duty lock, standby copies and takeover (§5.1) |
| Expiry sweep (`src/gate.ts`) | A timer in every gate (60 s). The memory-store sweep scans and sorts every key (18-CARRY) | The sweep duty (ADR-001 §4.7 item 8), over the file store's index |
| Keys (`src/keys/provider.ts`) | Four purposes: `request`, `requestState`, `content`, `webhook`. Key check values. Retired content keys refused (D-18-43). **No principal key**: principals are pseudonymised under the content key (`src/plans/plan-store.ts:388`) | Multi-key lookup across a content-key switch (D-18-43), and possibly a fifth purpose, `principal` (§12, issue 2; Q6) |
| Rulebook (`src/rulebook/validate.ts`) | Inline `config.rulebook`, normalised. `policyHash = sha384:<base64url>` over its canonical JSON (L785). No evidence profile | Loaded by hash from a manifest, refused when unsealed or mismatched (§7). Hex digest (§12, issue 1) |
| `assemble` / store guard (`src/serve.ts:322`, `src/state/test-only.ts`) | Default store is `createMemoryStateStore()` (`serve.ts:401`). The guard refuses enforce + rulebook + memory store. A risk engine without a rulebook passes the guard and holds calls in memory (18-PHASE-GATE, "Notes for the CTO") | The journal from config, and a wider guard (D-19-34) |
| Pipeline (`src/pipeline/stages.ts`) | One person's turn covers stages 6–9, **including the reservation commit** (D-18-46). Tools with no rule and no engine dispatch with no record (P1-5) | Turn released when the batch is queued (D-19-09). Records for every decision (Q2) |
| Analytics (`src/analytics-store.ts`, `src/gate.ts:593/609`) | In memory, per process. Events `search`, `call`, `denial`, `miss`, with role and the raw tool name or query | A view over evidence records for calls and denials (§8) |
| Release guard (18-21 branch: `scripts/release-guard.mjs`) | `package.json` `"mcpack": { "enforceReady": false }` refuses `prepublishOnly` (18-PHASE-GATE "Release guard"; not yet on this base) | Flip to `true` in Phase 19's close-out, only on proof (D-19-36) |

### 2.2 What the durable store must satisfy

| Property | Source | Contract test today | File-store form |
|---|---|---|---|
| Atomic batch: every `expect` checked, then every `put` applied, or nothing | ADR-004 decision 8 | SS-1, SS-4 | Plus: a batch is valid on disk only as a whole (CRC over the payload; T-C1) |
| `expect` versions; `0` means absent; versions never repeat | `store.ts`; ADR-004 | SS-1 | Across copies and restarts (T-M1, T-R2) |
| `notAfter` against the gate's time when appended under the write lock | ADR-004 decision 8; D-18-51 | SS-2 | A batch held at the lock across its plan's expiry is refused (T-T1) |
| 16 KiB per record, 4 MiB per batch, refused before queuing | ADR-001 §4.6 | SS-6 | Same, plus framing limits and a switch's closing records in bounded batches (T-S3) |
| Concurrent CAS: exactly the successful increments count | `store-contract.ts` | SS-5 | Two and six copies (T-M1) |
| Evidence and outbox in the same batch as the state change | D-18-08 | SS-4 | Chained; `seq` and `evidenceSeq` assigned under the lock |
| `durable: false` queued in order, made durable by the next batch | ADR-001 §4.1, §4.4 | Only "returns frozen copies" | On disk in order under concurrent load with upstream jitter; the chain verifies (ADR-002 §3 step 1's required test, QA repro `n2-lazy-chain`) |
| Resolves only once durable; all bytes or fail closed | ADR-001 §4.4; R-13 | None | T-D1, T-D2 |
| A stale read can only cause a conflict | ADR-001 §4.7 item 2 | n/a | T-M2 (fresh check-back through copy B) |
| Recovery: torn tail repaired, other damage refuses | ADR-001 §4.5; R-3 | None | T-C1 … T-C5 |
| Frozen copies; `close()` | `memory-store.ts` | Yes | Same; `close()` also releases the presence lock |

---

## 3. Success criteria broken into checks

Plan numbers are from `19-PLAN-OUTLINE.md`.

### SC1: T-M9 first; 2 and 6 copies share everything; real clients work

| Check | IDs | Where |
|---|---|---|
| Lock-handoff latency decides (i) or (ii) before the file store is built | T-M9 | 19-01 (`test/harness/lock-handoff/`); confirmed in CI by 19-16 |
| 2 and 6 copies: one plan with quota 10 and one rolling cap give exactly 10 effects; the journal verifies | T-M1, RA-1 (cross-copy part) | 19-08 (`test/multi-copy/shared-quota.test.ts`) |
| Hold made via A, approved via B's API, runs once; check-back via A gets the result; same call to A and B makes one hold; a fresh check-back via B finds it | T-M2 | 19-08 (dedupe, fresh read); 19-12 (B serves the API as the listener duty) |
| A copy `kill -9`'d mid-batch: the next writer quarantines the tail and writes a `gap` record | T-M3 | 19-08 |
| Compaction while others write; they reload | T-M4 | 19-15 |
| Switch with another copy running is refused; generations: upgrade drains, rollback refuses, no flapping | T-M5 | 19-08 (generations), 19-15 (switch) |
| Duty holder killed, or `SIGSTOP`'d: another copy takes the duty within the liveness timeout | T-M6 | 19-12 |
| Write-lock holder `SIGSTOP`'d: gated calls refused after the durable-wait timeout; `SIGCONT` recovers | T-M7 | 19-08 |
| Stale configuration on reads; fingerprint covers role mapping, identity, routes, hook versions and key check values | T-M10 | 19-06 (fingerprint unit), 19-08/19-12 (live) |
| Claude Desktop and Cursor, no per-copy launcher; one budget | T-M8 | 19-17 (board-operated) |

### SC2: crash safety and Phase 18's restart and cross-copy tests

| Check | IDs | Where |
|---|---|---|
| Every decision that took effect has its record after `kill -9` and a torn final write | RA-5 (records durable before dispatch), T-C1, T-M3 | 19-07, 19-04, 19-08 |
| Torn tail quarantined, then truncated, then a `gap` record | T-C1 | 19-04 |
| Mid-file corruption, CRLF conversion and NUL region refuse startup; the message lists the discard list and both commands; the accept command refuses on a digest mismatch | T-C2, T-C3, T-C5 | 19-04 (detection, message), 19-10 (`mcpack journal …` commands) |
| A restart restores no spent quota and no used approval | T-R1 (= H-6), T-R2 | 19-07 |
| Run on approval across a crash: `uncertain` at the deadline, never re-run | RA-4 | 19-07 |
| `kill -9` after the upstream answers and before the completion batch is durable | RA-12(b) | 19-07 (restart), 19-08 (cross-copy late result) |
| Two approvers through two copies: one decision | AP-10 | 19-08 |
| Admission limits across restarts and decisions under a flood through two copies | FL-3 | 19-12 |
| Dead letters: restarts never re-run (RD-8); two operators through two copies make one execution (RD-7); seal counters across copies and restarts (RA-13) | RD-7, RD-8, RA-13 | 19-07, 19-08, 19-15 |

### SC3: sink down, D9, replay, policy-hash mismatch

| Check | IDs (proposed) | Where |
|---|---|---|
| Sink down: decisions continue until the buffer limit | D9-1 | 19-09 |
| At the limit: enforce gives the generic refusal plus an alert and drops no accepted record; watch branch writes a `gap` record with a lower-bound count | D9-2, D9-3 | 19-09 (watch branch behind an internal mode; §12 R1) |
| Disk write failure (`RLIMIT_FSIZE`, full volume, `fsync` EIO) behaves as D9 | T-D1, T-D2, D9-4 | 19-03 (I/O layer), 19-09 (gate level), 19-08 (two-copy T-D2) |
| A stalled device becomes the D9 refusal after the durable-wait timeout | D9-5 | 19-07 |
| Replay after a crash doesn't duplicate records the sink acknowledged | SK-1 | 19-09 |
| A mismatched policy hash stops startup | SL-2 | 19-06 |

### SC4: hashes, profile, tamper detection, switches, sizes, time, compaction

| Check | IDs | Where |
|---|---|---|
| Keyed hashes at rest; pseudonymous principals; RA-9 byte scan under each profile, after compaction with the kept file deleted, journal and sink | R-17, RA-9 | 19-05, 19-15 |
| Rolled-back or consistently rewritten journal refused against the checkpoint store | T-C4 (a, b, c, e, f), T-C6 | 19-13 |
| Crash between compaction's rename and the restatement's acknowledgement; `alarm_gap` | T-C4 (d) | 19-15 |
| Forged line refused; batch under one's own writer number puts the copy in the failed state | T-J1, T-J3 | 19-04 (recovery), 19-08 (catch-up) |
| Switches one-way, pinned to `seq`, in bounded batches | T-S3, T-M5, R-19 | 19-15 |
| Sizes bounded: >2 GiB journal reopens; 10M-call soak bounded; caller fields capped | T-S1, T-S2 | 19-04 (streaming reopen), 19-15 (soak), 19-05 (caps) |
| Time never goes backwards, on one copy and on all copies; forward-step recovery | T-T1, T-T2, FU-07 | 19-07, 19-14 |
| Compaction waits for the restatement's acknowledgement | FU-08 | 19-15 |

### SC5: durable latency in CI

| Check | Where |
|---|---|
| Added p99 including the durable write ≤ 1 ms + 2 × fsync_p99 at N=32, Phase 16 benchmark, on Linux CI storage | 19-16 (CI), 19-18 (judged run) |
| A two-copy cell | 19-16 |
| fsync_p99 measured by CI with ≥ 1,000 samples; full-length cells | 19-16 (REQ-v2-latency-durable-ci; ADR-002 §3 F-15) |
| The gate measures fsync at startup, logs and reports it, and warns above the configured ceiling | 19-03 (R-29) |

### Requirements to checks

| ID | Concrete check | Plans |
|---|---|---|
| REQ-v2-sealed-rulebook | Unsealed (inline, unpinned) rulebook refused in enforce; pinned-hash mismatch refused; fingerprint includes the manifest hash | 19-06 |
| REQ-v2-deployment-manifest | Manifest validated; authorized tool schemas pinned; drift refused (§7) | 19-06, 19-02 |
| REQ-v2-evidence-failure | D9-1 … D9-5, T-D1, T-D2; reserved space | 19-09, 19-07, 19-03 |
| REQ-v2-analytics-view | `getAnalytics` calls and denials derived from evidence; AN-1 … AN-3 | 19-11 |
| REQ-v2-latency-durable-ci | LD-1 … LD-3 (§9) | 19-01, 19-07, 19-16, 19-18 |
| R-3 | T-C1 … T-C5 | 19-04, 19-10 |
| R-10 | Record durable before effect (RA-5); keyed hashes; profile; chain and checkpoints behind `EvidenceSink` | 19-05, 19-09, 19-13 |
| R-12 | T-L1 … T-L4 (lock pitfalls, containers), network filesystems refused | 19-08, 19-03 |
| R-13 | T-D1 | 19-03, 19-04 |
| R-14 | Caps (T-S2), streaming recovery (T-S1), compaction before release, size metrics | 19-04, 19-05, 19-15 |
| R-17 | Keyed hashes, pseudonyms, RA-9 | 19-05 |
| R-18 | T-I1: altered state record with a valid CRC fails the chain | 19-04 |
| R-19 | Self-describing hashes; unknown methods rejected; one-way, pinned switches | 19-04, 19-15 |
| R-20 | T-M1 … T-M7, T-M10 | 19-06, 19-08, 19-12 |
| R-29 | Startup fsync probe, log, metric, warning | 19-03, 19-16 |
| R-30 | T-C4, T-C6; read before re-send | 19-13, 19-15 |
| R-33 | T-T1, T-T2 | 19-07, 19-14 |
| FU-07 | Operator recovery from a forward clock step (Q8) | 19-14, 19-10 |
| FU-08 | Compaction blocked while a restatement is unacknowledged | 19-15 |

---

## 4. The decision test first: T-M9

### 4.1 What it decides

ADR-001 §8 decision 5 chose (i), a shared journal with an OS write lock per batch, with (ii), thin relays to one gate process, as the fallback; "T-M9 decides between them". Pass line (ADR-001 T-M9; §4.7 item 11): "the lock wait adds no more than half of fsync_p99 at p99". Otherwise: "the write lock needs a blocking wait (a native addon, §8 decision 1's alternative), or the board falls back to (ii)". ADR-002 §3 adds: the budget applies "with at most one other busy copy".

### 4.2 What it measures

| Quantity | Definition |
|---|---|
| **Lock wait** (primary) | Per flush: time from "this copy's flush is ready" to "write lock acquired". Measured with `process.hrtime.bigint()` in the copy |
| Hold time | Lock acquired → released (catch-up, validate, append, `fsync`) |
| Handoff | Release by copy A → acquisition by waiting copy B (both stamp the same clock; one machine) |
| Starvation | Max and p99 wait of a lightly loaded copy while another is saturated |
| End-to-end added p99 | Per call, vs the one-copy baseline, at the same total concurrency |
| fsync_p99 reference | Raw single-writer `fs.fsync` microbenchmark, ≥ 1,000 samples, in the same directory, before and after each session (16-THRESHOLDS §4.4; ADR-002 §3 step 3) |

### 4.3 Variants (one shared writer, so only the wait differs)

All variants use one minimal journal writer: ordered queue, one flush in flight per copy, positional all-bytes write, `fsync`, and W1's record sizes (about 200 B reservation + 600 B authorized, durable; then two deferred records). That writer is the seed of 19-03/19-07, not throwaway code *(proposal)*.

| ID | Wait strategy | Notes |
|---|---|---|
| B | One copy, no lock | Baseline |
| I-poll | `BEGIN EXCLUSIVE` with `busy_timeout = 0`; on BUSY, `setTimeout` backoff 0 → 1 ms → 2 ms, with jitter | The spike's loop slept 20–120 ms (`spike/q10-lock-probe.ts`), far too slow per batch |
| I-spin | As I-poll, but retry on `setImmediate` for up to ~fsync_p50, then timers | Trades CPU for latency |
| I-bell | As I-poll, plus a "doorbell" file outside `locks/`, written (no `fsync`) after each release and watched with `fs.watch` (inotify or kqueue); a waiter retries on the event, with the timer as a fallback | Not in the ADR. Respects RT-17, because nothing opens the lock files |
| I-worker | A worker thread owns the lock connection and retries with `Atomics.wait` micro-sleeps (50–100 µs), so the main event loop never blocks | POSIX locks are per process, so a worker's lock is the process's lock *(inference)*; RT-17's one-opener rule still holds (one connection, in the worker) |
| II | One gate process holds the journal (lifetime lock); the other copies relay framed JSON-RPC over a Unix socket in a 0700 directory | ADR-001 §4.7 option (ii) |

`SQLITE_BUSY` returns at once with `busy_timeout = 0`. Never use SQLite's own busy handler on the main thread: `DatabaseSync` is synchronous, so its sleep would block every call in the copy *(inference from the `node:sqlite` API being synchronous)*.

### 4.4 Workloads (pre-registered before any run)

| ID | Shape | Why |
|---|---|---|
| WU | 1 copy and 2 copies, N=1 each, no contention | Uncontended overhead (ADR: "microseconds") |
| **WA** | 2 copies × 16 workers (32 in total) | The budget's case: one other busy copy (ADR-002 §3) |
| **WB** | Copy A 32 workers; copy B one call every 100 ms | The Desktop pattern (one chat copy, one mostly idle; ADR-001 §4.7 item 11). Tests starvation of B |
| WC | 4 copies × 8 workers | Reported only; each extra busy copy may add one fsync (ADR-002 §3) |
| WD | 2 copies × 16 workers, one person and one plan (Gp′-like) | Cross-copy CAS conflicts together with the per-person turn (§5.6); informs D-19-09 |

Closed loop, full-length cells (2,000 warm-up, 5,000 measured calls per fsync cell; 16-THRESHOLDS §4.5), at layer L1, plus a raw commit-loop layer, so MCP overhead can be told apart from lock behaviour.

### 4.5 Statistics

The board's method (17-LT; D-18-10): one process per run, 15 paired repetitions with alternating order, Hodges–Lehmann estimate, exact Wilcoxon 95% CI, PASS only if the CI upper bound is within the line. The primary statistic is each run's p99 lock wait, against 0.5 × that session's fsync_p99.

### 4.6 Decision rule (to pre-register in 19-01)

| Result | Decision |
|---|---|
| A no-dependency variant (I-poll, I-spin, I-bell or I-worker) passes **WA** (p99 lock-wait CI upper ≤ ½ fsync_p99) **and WB** (B's p99 added latency ≤ 1 × fsync_p99, no starvation), on every required platform | **(i)** with the simplest passing variant. CTO records; board informed |
| No variant passes, but (ii) meets the durable budget at N=32 against the one-copy baseline | **Board decides:** (ii), or (i) with a native blocking-lock addon (a new optional dependency, ADR-001 §8 decision 1) (Q10) |
| Neither | Board, per ADR-002 §3: a looser measured budget, which no ADR assumes |

WC and WD are reported, not judged. WD's result feeds the D-19-09 design.

### 4.7 Platforms

| Platform | Required? | Why | Storage notes |
|---|---|---|---|
| Linux, GitHub `ubuntu-24.04` runner | **Required** | Where CI checks the budget (ADR-002 §3 step 3) | ext4 on a cloud disk *(inference)*. Use a directory in the workspace, never `/dev/shm` |
| Board machine, WSL2, Node 22.23.3 | **Required (judged)** | The judged latency machine since Phase 17 (17-LT; D-18-47) | ext4 inside the WSL2 virtual disk; never a Windows drive mounted over 9p |
| macOS (Apple silicon, APFS) | **Required once** | Phase 16's reference machine (16-THRESHOLDS §4.1); `F_FULLFSYNC` makes the line easy, but a run proves the lock path on Darwin | A GitHub macOS runner is a VM *(inference: flush semantics unknown)*; prefer a physical Mac for the judged run |
| Windows (native) | Not run | No file store planned there (Q7) | — |

### 4.8 Measurement risks

| Risk | Effect | Mitigation |
|---|---|---|
| **fsync on WSL2** goes through the virtual disk to the host file *(inference)* | Flush honesty and latency depend on host caching; numbers aren't bare-metal | Record `statfs` type, host and kernel; treat WSL2 as the judged machine, not as proof of durability |
| **WSL2 clock drift**: the monotonic clock ran fast on WSL2 (18-20 finding 2; D-18-51) | Absolute durations from `hrtime` may be inflated; ratios on one clock are not | Judge the ratio (lock wait / fsync); record wall-vs-monotonic drift per run |
| **9p mounts** (Windows drives under WSL2) | Lock and flush semantics differ | Harness refuses V9FS (`statfs` type 0x01021997) |
| **tmpfs** | `fsync` is a no-op, so fsync_p99 ≈ 0 and the line degenerates | Harness refuses TMPFS (0x01021994) |
| overlayfs (container layer) | Ephemeral; not the deployment's storage | Warn; never judge |
| **CI runners**: noisy neighbours, cloud-disk bursts | p99 instability; F-15 showed quick runs pass or fail at random | Full-length cells, ≥ 1,000 fsync samples, CI ceilings rather than product limits (as D-18-48 did) |
| Fast storage (NVMe fsync ≪ 1 ms) | ½ fsync_p99 may be below Node's 1 ms timer granularity | That is what I-spin, I-bell and I-worker are for |
| CPU saturation (several copies × N workers on 4 vCPUs) | CPU queueing looks like lock wait | Record CPU use; keep load under about 70%; separate lock wait from end-to-end |
| Busy judged machine | Noise | Idle machine, Node 22.23.3, as for the Phase 17/18 judged runs |
| Closed-loop coordinated omission | p99 understated under stalls | Report max and p99.9 too; WB is open-loop |

### 4.9 What T-M9 does not show

Correctness of exclusion (T-L1, ≥ 200 trials, containers), lock pitfalls (RT-17), behaviour on network filesystems, or more than 4 busy copies.

---

## 5. Multi-copy concerns found in Phase 18

### 5.1 The approver listener duty and the default socket

- **Found:** Claude Desktop keeps two instances of one stdio server; on the one default socket the second instance "waited the 5 s and stopped", and the chat saw no tools (18-20 summary, `--private-socket` follow-up; finding 4). Clients that probe the protocol start a short-lived process, then the real one (18-CARRY, from 18-20).
- **Design (ADR-004 decision 10; ADR-001 §4.7 item 8):** the listener is a single duty. The holder binds; others retry every few seconds. A leftover socket is removed only after a connection fails; a paused holder is replaced after a health request times out and the liveness timeout (15 s) passes.
- **Gaps:**
  1. `createApproverListener()` today *fails* when another process listens (18-13 summary, item 13). Under duties it must resolve as **standby** and report whether it is active (D-19-22).
  2. The default path is **per OS user, not per deployment** (`<tmpdir>/mcpack-<uid>/approver.sock`), so two deployments of one user contend for one socket even with duty locks *(inference from the path rule)*. Proposal: a socket inside the deployment's journal directory when the path fits the 103-byte limit, else a per-deployment name under the per-user directory (D-19-22).
  3. The probe-then-real pattern: the probe copy may take the duty and exit at once. The real copy must take over within one retry interval; T-M6 covers that, and 19-17 checks it on real clients.

### 5.2 The hold-event outbox duty and pruning

- **Found:** every poll scans `outbox/` whole (no read-after-version in `StateStore`). The outbox is never pruned, so cost grows with history. Events read after their hold's tombstone reach no one (`unscoped`) (18-14 summary, deviations 1 and 3; 18-CARRY).
- **Phase 19:** (a) a tail read after the last delivered `seq`; (b) the delivery duty under a duty lock with an epoch (ADR-001 §4.7 item 8); (c) pruning: compaction keeps only undelivered events with each subscriber's position and backlog (ADR-001 §4.6 step 1). An event is dropped once every configured subscriber has acknowledged it, or once it falls outside its subscriber's bounded backlog (counted as `missed`, ADR-004 decision 11). Positions of subscribers no longer configured are ignored (D-19-23). (d) Webhook key IDs join the fingerprint (18-CARRY; ADR-001 §4.7 item 10).

### 5.3 The clock high-water mark from the journal; copies within 5 s

- **Rule (D-18-51):** the gate's time is the system clock, never below the high-water mark; more than 5 s behind raises the alarm and refuses time-sensitive actions.
- **Phase 19 carry (`18-CLOCK-SUMMARY.md`):** restore the mark at start by `observe()`-ing the journal's highest time; every store read must `observe`; copies keep clocks within 5 s; the file store's clock implements `alarm()`; decide whether the journal retries the best-effort alarm record.
- **Consequence:** a copy whose clock runs more than 5 s ahead pushes every other copy into the alarm as soon as they read its records. This is a deployment requirement (time sync) and must be documented. A machine whose clock is more than 5 s behind the journal starts in the alarm.
- **Proposal (D-19-18):** each batch header carries the writer's gate time. Under the lock a writer catches up (observing) before it stamps, so header times never decrease across copies, and recovery verifies that.

### 5.4 `observe()` on store reads

Nothing calls it today (`18-CLOCK-SUMMARY.md`; grep finds only the adapter in `src/gate.ts:396`). The file store calls it for every batch read during recovery and catch-up: on the batch header time, which covers state-only batches too. Records from a copy more than 5 s ahead put the reader into the alarm (18-CLOCK-SUMMARY: "a copy more than 5 s ahead puts the others in alarm").

### 5.5 Claude Desktop's two instances

- Two instances of one configured stdio server, both kept running: an older launcher (no chat uses it) and the `LocalMcpServerManager` pool, which serves chats (18-RC-real-clients, RC-2). ADR-001 §4.7 saw the same on Desktop 18.35363.2 and Cursor 3.33.23.
- With per-process memory stores, holds split between instances (18-20 finding 4).
- Phase 19 makes them one deployment: one journal, a shared presence lock, the listener duty held by whichever started first, one budget (T-M8). The real-client re-run (19-17) drops `--private-socket`.
- **Watch:** if the launcher instance holds the listener duty and the client later kills it, takeover must happen within a retry interval. The re-run also checks Desktop's probe-then-real behaviour.

### 5.6 Found while reading the code

| Finding | Where | Consequence |
|---|---|---|
| **The per-person turn spans the reservation commit** | `src/pipeline/stages.ts`: `queue.leave(person)` sits in a `finally` after `await hooks.reserve(...)` (stage 9) | On a durable store, a person's concurrent calls wait for one another's `fsync`: no group commit within one person *(inference)*. Gp′ at N=32 (one person, one plan) would approach 32 × fsync. D-19-09 proposes releasing the turn once the batch is validated and queued, with a cascade on cross-copy conflict; WD in T-M9 measures it |
| The sweep timer runs in every gate | `src/gate.ts` (sweep timer) | Becomes the sweep duty; until then two copies would race (safe by CAS, wasteful) |
| Scans carry authority but can't ask for `fresh` | `queue.ts:717`, `dead-letter.ts:536` | Contract gap (§12, issue 6) |
| `store.open()` is never called | `src/serve.ts` | Startup wiring is new work in 19-07 |
| `startAssembled` returns early without keys | `src/serve.ts` ~L750 | The journal must open even without keys, or keys become mandatory with a journal (every enforce deployment with a rulebook has keys: D-18-23, 18-15 summary item 3) |

---

## 6. Evidence

### 6.1 Record format and the two chains

- **Fields:** ADR-004 `EvidenceRecord`, as copied in `src/state/store.ts`, plus `upstream?` (18-18) and `clock?` (D-18-51).
- **Links:**
  - `prev`: the previous journal record's `hash`, over every record, state and evidence (F-12; R-18).
  - `evidenceSeq` and `evidencePrev`: a contiguous chain over evidence records only, which the sink can verify by itself, and never restarted, not even by compaction (ADR-001 §4.4; RT-02).
  - `hash` covers every field, method tags included (ADR-004 decision 9).
- **First record:** a `checkpoint` whose `nextHash` states the starting setting, with an all-zero `prev` of the method's length (96 hex zeros for sha384). A compaction snapshot links to the replaced head (ADR-004 decision 9).
- **Canonical form:** `Checkpoint.prev` is specified as a digest of RFC 8785 JSON. `src/canonical.ts` sorts keys by UTF-16 code unit with no whitespace, which matches RFC 8785 for the value types evidence uses *(inference; verify numbers and escapes in 19-04)*.
- **Lock hold time:** `seq` and the links are known only under the write lock, so every record's hash is computed there. Per record that is one canonical serialisation plus SHA-384 of about 600 bytes: a few microseconds *(inference)*. To keep the lock short, the format draft can define `hash = H(bodyDigest ‖ seq ‖ prev ‖ evidenceSeq ‖ evidencePrev)`, with `bodyDigest` computed before the lock. That still covers every field. It is a format commitment, so it goes to the 19-02 sign-off (D-19-03).

### 6.2 Keyed hashes

- **What is keyed:** `argHash`, both `contentHash` fields, plan-handle keys, and hashed tool names under the content key; `principalKey` under the principal key (ADR-004 decision 9; ADR-001 §5).
- **Gap:** Phase 18 has no principal key purpose and uses the content key for pseudonyms (`principalDigest`, `src/plans/plan-store.ts:388`; `buildClockEvidence` names the content key's ID). See §12 issue 2 and Q6.
- **Salted digests:** `requestDigest` and `requesterDigest` are salted per hold, with the salt only inside the sealed request (ADR-004 decision 10). RA-9 scans for leaks.

### 6.3 The evidence profile

| Profile | `facts` | `args` | Source |
|---|---|---|---|
| `minimal` | `null` | absent | ADR-004 decision 7 |
| **`facts`** (default) | The rulebook's declared facts, computed by the gate | absent | ADR-004 decision 14 |
| `raw` | Declared facts | Raw arguments (explicit opt-in) | ADR-004 decision 14 |

- **Where it lives:** REQ-v2-sealed-rulebook lists it inside the rulebook; ADR-004 decision 7 puts it in the configuration fingerprint. Either way it must be in what the manifest seals (§7).
- **Gap:** most Phase 18 builders write `facts: null` (for example `plan-store.ts`, `records.ts`) *(inference from grep; to inventory in 19-05)*. Phase 19 fills `facts` per profile from the same fact computation `HoldView` uses (mandatory facts: target, measure with unit, effect; ADR-004 decision 10).
- **Tests:** RA-9 runs per profile, over the journal directory and what the sink received, after compaction with the kept file deleted (ADR-003 RA-9).

### 6.4 The sink interface and buffering

- **Contract:** `EvidenceSink.write(batch, signal) → { ackedThroughSeq }`; idempotent replay; optional `checkpoints`; `close()` (ADR-004).
- **The local buffer is the journal.** Evidence the sink has acknowledged may leave at compaction (ADR-001 §4.6, after step 4).
- **Drain:** the evidence-drain duty reads evidence after the acknowledged position, sends bounded batches, records the acknowledgement in a CAS batch, then appends a checkpoint at most every 5 s and at a clean shutdown (ADR-001 §4.4).
- **Ambiguity:** `ackedThroughSeq` doesn't say whether it is the journal `seq` or `evidenceSeq` (§12 issue 5). Proposal: `evidenceSeq`, the only sequence a sink sees contiguously.
- **Default sink (proposal D-19-24):** without a configured sink, the reference file sink writes rotated, fsynced files under `<journal>/evidence/`. Otherwise unacknowledged evidence could never leave the journal, and the D9 buffer limit would be reached by volume alone. Its checkpoint store is `local`, so it is never a tamper alarm (ADR-001 §4.8 (b)).

### 6.5 D9 behaviour (board-confirmed 2026-12-05; REQ-v2-evidence-failure)

| Condition | Enforce mode | Watch-only mode | Record |
|---|---|---|---|
| Sink down, under the buffer limit | Continue | Continue | Normal |
| At the buffer limit (unacknowledged evidence bytes) | Gated calls get the generic refusal; error log + metric alert; no accepted record dropped | Continue; decisions past the limit go unrecorded and are counted | Refusals use reserved space; watch writes a `gap` record with a lower-bound `gapCount` |
| Disk write failure (short write, `ENOSPC`, `EFBIG`, `EIO`, any `fsync` error) | Failed state: every commit rejects; generic refusal; restart with recovery to leave it (ADR-001 §4.4) | Continue forwarding; count; write the `gap` record once writable (after restart, so the count is a lower bound) | `gap` |
| Stalled device or lock holder (durable wait > timeout) | Generic refusal; the batch may still land; its reservation then stays charged as uncertain (TM-16) | Continue | Late batch is normal; refusals counted |

**Reserved space:** the store refuses ordinary batches when free space (or the buffer) is within a reserve, keeping room for refusal and `gap` records (ADR-001 §4.6 "Space reserved for refusals"). Watch mode is refused until Phase 21 (`resolveGateMode`), so Phase 19 builds and tests the watch branch behind an internal mode (§12 R1).

### 6.6 The checkpoint store and rollback detection

- **Startup order, in every copy:** read `latest()` → compare (not behind on either chain; same hash at `L.seq` and `L.evidenceSeq`; same setting) → only then extend with compare-and-append; on a conflict, read again (ADR-001 §4.5; ADR-004 decision 9, revised for RT-02).
- A read failure refuses startup. A declared store with no checkpoint for a non-empty journal refuses until a one-time confirmation (ADR-001 §4.8 startup check 4, which also applies outside enforce mode).
- **Phase 19 ships** an in-memory reference store for tests (ADR-004 table) and the file sink's local store. The conformance suite is Phase 20; remote stores are adapters.
- **Residual:** records after the latest acknowledged checkpoint are unanchored for up to the interval plus sink lag (threat model §4 item 2).

### 6.7 Compaction and `alarm_gap`

- **Steps** (ADR-001 §4.6): snapshot of the whole state view → `fsync` → hard-link the journal to the kept name → rename → `fsync` the directory → restart from the snapshot (its first record a restatement `checkpoint` linking to the replaced head) → delete the kept file once the store acknowledges the restatement, or at once without a checkpoint-capable sink.
- **During a store outage:** at the raw-data deadline (compaction at least daily, ADR-003 decision 5) the kept file is deleted anyway, and an `alarm_gap` record names the unverifiable stretch (ADR-001 decision 9).
- **FU-08:** a second compaction must not start while a restatement is unacknowledged, or it would overwrite the kept file (REQUIREMENTS FU-07/08 table). Proposal D-19-20: compaction refuses to start while a kept file exists that is not yet past its deadline.
- **Carry:** plan records are never deleted today (18-CARRY, from 18-08), so compaction must drop closed plans (RT-15).

### 6.8 `upstream` stamped before hashing

`withUpstreamEvidence` changes the put values before `store.commit`. If the journal hashes inside `commit` (at write time), the hash covers `upstream`. Test: tampering with `upstream` breaks verification. Board note (2026-12-06, ROADMAP Phase 19): "evidence records name the upstream server for every forwarded call, even when there is only one". Today wrap mode stamps nothing (`store.ts` doc: "Absent in build and wrap mode"). Wrap mode forwards to the wrapped server, so D-19-39 proposes the fixed ID `wrap` *(inference that the board's note covers wrap mode)*.

### 6.9 The `'clock'` phase and gate-level records

`'clock'` is a Phase 18 addition (D-18-51; change-log item 19). Several records have no caller: `clock`, `gap`, `alarm_gap` and `checkpoint`, and Phase 18 fills their caller fields with placeholders. Proposed union, for the 19-02 sign-off:

| Kind | Phases | Has `principalKey`, `tool`, `argHash`, `outcome`, `rulesFired`, `facts` | Extra fields |
|---|---|---|---|
| Caller record | `authorized`, `completed`, `denied`, `held`, `uncertain`, `expired`, `plan`, `approval`, `dead_letter` | Yes; `tool` is a name or a keyed hash with `toolBytes` (union) | `approval?`, `upstream?`, `role?` (Q6) |
| Gate record | `gap`, `alarm_gap`, `checkpoint`, `clock` | No | `gapCount`, `unverifiable`, `nextHash` (checkpoint only, union), `clock` |

Raw-scan refusals (18-CARRY, from 18-07) are caller records with a known principal and **no tool**, because the message wasn't parsed. They need a `tool`-less variant or a reserved marker.

### 6.10 Every decision has a record?

Milestone goal: "keeps a durable evidence record of every decision" (ROADMAP). Phase 18 writes `authorized` only for calls that reserve, and dispatches calls of tools with no rule and no engine with no record (`stages.ts`, P1-5). Its only `denied` writer is hold admission (`src/holds/admit.ts:309`), so role and stage 1–7 refusals have none *(inference from grep of `phase: 'denied'`)*. Phase 19 must close this. Whether **every** allowed call waits for `fsync` before dispatch is a latency and product choice (Q2). ADR-001 §4.1 makes every non-post-dispatch commit durable, so denials written through `commit` are durable as the ADR stands.

---

## 7. The sealed rulebook and the deployment manifest

### 7.1 What the sources say

- REQ-v2-sealed-rulebook: "loaded by hash; the gate refuses to start on an unsealed or mismatched rulebook, and the configuration fingerprint covers it."
- REQ-v2-deployment-manifest: "A deployment manifest and authorized-path schemas describe what the deployment may reach." No ADR defines either term. `ROADMAP-v2-DRAFT.md` §Phase 19 repeats them. `18-RULEBOOK-DRAFT.md` "Hashing now, sealing later": "Phase 19: the same bytes go into the deployment manifest and load by hash; a mismatch refuses startup."
- ADR-004 "What is deliberately not in v0": "Configuration shape (… sealing). This belongs to Phase 19's sealed-rulebook work."
- Red team codex-14 (`spike/redteam-codex/REDTEAM-REPORT.md`) suggests versioning "every security-relevant adapter, issuer mapping, upstream account and key reference in a deployment manifest". ADR-001 §4.7 item 10's fingerprint answered that at runtime.
- Policy hash today: `sha384:<base64url>` of the canonical normalised rulebook (`src/rulebook/validate.ts:785`). A change invalidates plans (`policy_changed`) and re-checks holds (`rules_changed`).

### 7.2 What "authorized-path schemas" could mean *(inference)*

| Reading | What it pins | Value |
|---|---|---|
| A. The rulebook only | Policy | Meets the "loaded by hash" wording |
| **B. A + the tool surface the deployment may reach** | For every tool: upstream ID, name, and digests of its input schema and description | Catches upstream **schema or description drift** (a "rug pull" or tool-poisoning change) at startup in wrap and proxy mode, and code drift between copies in build mode |
| C. B + every fingerprint input written out | Role mapping, identity, routes, key IDs and check values | Duplicates the fingerprint; heavy for operators |

### 7.3 Proposed design (for Q3 and the 19-02 draft)

- **One manifest file** (JSON, `version: 1`): `deployment: { id, generation }`, `rulebook`, `evidence: { profile }`, `tools: [{ upstream, name, inputSchemaDigest, descriptionDigest }]`.
- **Sealed** = the config names the file and its expected hash (`manifest: { file, sha384 }`). The gate canonicalises the file, hashes it, and refuses on a mismatch. `policyHash` stays the hash of the rulebook part, so plans and holds keep their meaning.
- **Unsealed** = an inline `config.rulebook` with no pinned hash: refused in enforce mode outside tests (a breaking change from Phase 18's unreleased API).
- **A new bin `mcpack`** prints and checks the hash (`mcpack manifest hash|check`). ADR-001 §4.5 already names `mcpack journal restore` and `mcpack journal accept-truncation` (D-19-31).
- **Fingerprint** (ADR-001 §4.7 item 10) gains the manifest hash. The generation moves into the manifest, so a policy change and a generation bump are one reviewed edit.

### 7.4 Startup refusals

| Case | Refusal |
|---|---|
| Enforce mode, rulebook without a pin | "unsealed rulebook" (outside tests) |
| File hash ≠ pin | "manifest hash mismatch" (SC3, SL-2) |
| Manifest generation < journal's highest | ADR-001 §4.7 item 10 (lower: refuse) |
| Same generation, different fingerprint (including the manifest hash) | ADR-001 §4.7 item 10 (refuse; evict no one) |
| Wrap or proxy: the upstream's tool list doesn't match `tools` (missing, extra, or a different schema or description digest) | "tool surface drift" (option B) |
| Profile weaker or stronger than the journal's at the same generation | Covered by the fingerprint |

---

## 8. The analytics view

| v1.1 API event (`src/types.ts`) | Source in 2.0 | Change for the migration guide |
|---|---|---|
| `call` (tool, role, ts) | `completed` caller records with outcome allow | Counts completed allowed calls, not "result not `isError`" *(inference: evidence keeps no result status)* |
| `denial` (tool, role, ts) | `denied` records | Over-long or unknown names appear as keyed hashes (`toolBytes`), never raw. This also closes v1.1's WR-06 memory concern (`analytics-store.ts`) |
| `search`, `miss` (query, role, ts) | Stay in the in-memory store; never in evidence | Per copy; query text never persisted (`ROADMAP-v2-DRAFT` §Phase 19) |
| `role` | Needs `role` on evidence records (Q6), or an in-memory side map, which only works per copy | — |

Every copy reads every batch during catch-up, so a copy can build calls and denials for the **whole deployment** from records it wrote or read, bounded as today (10,000 events) *(proposal D-19-33)*. Searches and misses stay per copy.

---

## 9. The durable latency budget and measuring it in CI

- **Budget (ADR-002 §3, decision 4):** the gate may add at most 1 ms + 2 × fsync_p99 to a gated call's p99, on the Phase 16 benchmark (W1, N=32, in-process) against bare SDK 2.x on the same storage. Per machine; with at most one other busy copy.
- **Required write-path changes (ADR-002 §3):**
  1. Defer completion records in queue order (no flush of their own; next batch or a 20 ms idle timer).
  2. Remove the extra wait at N=32 (instrument flush starts against arrivals; start the next flush as soon as the previous `fsync` returns; consider `writeSync` for small batches; one flush in flight).
  3. Re-baseline on Linux CI, on 2026-07-28 through `createMcpHandler`; CI measures its own fsync_p99 with ≥ 1,000 samples and uses full-length cells.
  4. No `F_BARRIERFSYNC` without a board decision.
- **Add for Phase 19:** release the per-person turn at enqueue (§5.6). Without it, step 2 can't close the plan-gated gap *(inference)*.
- **CI form (proposal, needs Q4):** a durable cell for G0′ and Gp′ at N=1 and 32; a two-copy cell (2 × 16 vs 1 × 32); a 1-busy + 1-idle cell. Check `added_p99 ≤ CI_ceiling + 2 × fsync_p99(runner)`. The runners measured 1.5 to 5 times the board machine's CPU numbers (ADR-002 decision 6), so the 1 ms CPU term can't be judged there.
- **Judged run:** board machine, Node 22.23.3, idle, board method, at the 19-18 close.
- **Startup probe (R-29; ADR-002 §3):** a short `fsync` probe on a scratch file in the journal directory. Proposal (D-19-12): at most 64 samples or 500 ms, before serving, so a stdio client's start isn't delayed. A Railway volume at 30 ms per `fsync` would otherwise take seconds (ADR-002 §3 deployment note). Log p50, p99, max and n; set a metric; warn when 1 ms + 2 × p99 exceeds `journal.fsyncBudgetCeilingMs` (default 25 ms, so the 12.9 ms reference passes and the 39–146 ms Railway volume warns).

---

## 10. Platform realities

### 10.1 Locking options

| Option | Released on death | Cross-process | Pitfalls | Reachable from Node core |
|---|---|---|---|---|
| **POSIX `fcntl` record lock via `node:sqlite`** (ADR choice) | Yes (kernel) | Yes, per inode, across pid namespaces on one kernel | Released when the process closes *any* descriptor of the file (RT-17); no shared lock for `SELECT 1` on an empty database (RT-17); non-blocking only (`busy_timeout` sleeps on the calling thread) | `node:sqlite` (Node ≥ 22.13 without a flag; ExperimentalWarning on Node 22: ADR-001 §4.3) |
| `flock(2)` | Yes | Yes (per open file description) | Independent of `fcntl` locks on Linux; emulated over `fcntl` on NFS *(inference)* | No |
| OFD locks (`F_OFD_SETLK`, Linux ≥ 3.15) | Yes | Yes | Linux only; would fix RT-17's close pitfall | No; SQLite's unix VFS doesn't use them *(inference)* |
| Lock file with `O_EXCL` / pid file | **No** (goes stale) | Yes | F-1: 24 of 40 trials with two writers | Yes; rejected |
| Linux abstract Unix socket as a mutex | Yes | Only within one network namespace | Linux only; containers with their own network namespace don't share it, so it fails T-L1's container case *(inference)* | Yes (`net`); rejected |
| Native addon with `F_SETLKW` (blocking) | Yes | Yes | **A new dependency** (optional package) | No; ADR-001 §8 decision 1 fallback |
| Relays (ii) | Lifetime lock in one process | n/a | A process the client doesn't manage; a local socket Node can't authenticate by peer (ADR-001 §4.7) | Yes |

Unknown, to check in 19-01: whether Node's bundled SQLite is built with `SQLITE_ENABLE_SETLK_TIMEOUT`, which would let SQLite wait in `F_SETLKW` *(unknown)*.

### 10.2 fsync and directory fsync

| Platform | `fs.fsync` | Directory fsync | Rename durability | Notes |
|---|---|---|---|---|
| Linux ext4/xfs | `fsync(2)`: data, metadata and a device cache flush on a device that honours flushes (threat model A4) | `fs.open(dir,'r')` + `fs.fsync` works | Needs a directory `fsync` | Write-back error residual: pages may be marked clean after an error (ADR-001 §4.4 "Residual: Linux write-back") |
| macOS APFS | libuv issues `F_FULLFSYNC` (16-THRESHOLDS §4.1; measured p50 3.9 ms, p99 6.4 ms, ADR-001 §4.2) | Opening a directory works; whether `F_FULLFSYNC` on a directory fd is honoured is **unknown** | Directory `fsync` recommended | Whether `fs.fdatasync` also maps to `F_FULLFSYNC` *(inference: yes in libuv; verify)* |
| WSL2 ext4 (virtual disk) | Linux semantics inside the guest; flush through the virtual disk *(inference)* | As Linux | As Linux | The judged latency machine |
| WSL2 Windows-drive mounts (9p) | Unreliable for locks and flushes *(inference)* | — | — | Refuse (`statfs` V9FS) |
| Windows (native) | `FlushFileBuffers` (libuv) *(inference)* | Can't open a directory with `fs.open` | `MoveFileEx` semantics differ | Out of scope pending Q7 |
| tmpfs | No-op | — | — | Not durable; refuse in enforce mode outside tests |

### 10.3 Filesystem detection (`fs.statfs(path).type`, Linux magic numbers)

| Refuse (network or unreliable) | Warn | Accept |
|---|---|---|
| NFS `0x6969`; SMB `0x517B`; CIFS `0xFF534D42`; SMB2 `0xFE534D42`; 9p `0x01021997`; FUSE `0x65735546`; Ceph `0x00C36400`; AFS `0x5346414F`; tmpfs `0x01021994` (enforce) | overlayfs `0x794C7630` (container layer) | ext4 `0xEF53`, xfs `0x58465342`, btrfs `0x9123683E`, zfs `0x2FC12FC1` and anything else local |

Magic numbers are from Linux headers as I recall them *(inference; verify against `linux/magic.h` in 19-03)*. On macOS `statfs` exposes no type name through Node *(inference)*, so network filesystems there are documented as unsupported, as ADR-001 §4.3 allows ("Elsewhere this is documented as unsupported").

### 10.4 Node APIs available without new dependencies (Node ≥ 22.13)

| Need | API | Notes |
|---|---|---|
| OS locks | `node:sqlite` `DatabaseSync` | Synchronous; ExperimentalWarning on Node 22 (stderr; harmless on stdio, where stdout carries the protocol) |
| Positional all-bytes writes | `fs.write`/`fs.writeSync` with position; check bytes written | F-2 |
| Flush | `fs.fsync`, `fs.fdatasync` | `F_FULLFSYNC` on macOS |
| File identity (compaction reload) | `fs.fstat` / `fs.stat` (`dev`, `ino`) | ADR-001 §4.7 item 9 |
| Filesystem type | `fs.statfs` (`type`) | Since Node 18.15 *(inference)* |
| Hard link, rename, truncate | `fs.link`, `fs.rename`, `fs.ftruncate` | Compaction, torn-tail repair |
| Change notification (I-bell) | `fs.watch` | inotify or kqueue |
| Hashes and HMAC | `node:crypto` (sha256/384/512) | Already used (`src/crypto/digest.ts`) |
| Batch checksum | `zlib.crc32` (CRC-32, IEEE polynomial) | Since Node 22.2 *(inference)*; ADR-001 §4.4 says CRC32C, which Node core doesn't have (§12 issue 7) |
| Worker lock owner (I-worker) | `node:worker_threads`, `Atomics.wait` | — |
| Process faults in tests | `child_process`, `process.kill(pid, 'SIGKILL'/'SIGSTOP'/'SIGCONT')`, `process.on('SIGXFSZ')` | `RLIMIT_FSIZE` through a shell `ulimit -f` in the child |

### 10.5 Where a dependency would be tempting (and the no-dependency answer)

| Temptation | Why | Answer |
|---|---|---|
| Native blocking-lock addon | Exact handoff with no polling | Only if T-M9 fails with every JS strategy; a board decision (Q10), and an **optional** package |
| `proper-lockfile`-style packages | Easy locks | Stale-file based: the F-1 failure. No |
| CRC32C package | ADR-001 §4.4 says CRC32C | `zlib.crc32` (CRC-32) or about 30 lines of table-driven JS; CRC only detects torn writes, and the chain gives integrity |
| `better-sqlite3`, or SQLite as the whole store | Transactions for free | `node:sqlite` is built in; a whole-store SQLite is evaluated in §10.6 and not proposed |
| An RFC 8785 package | Checkpoint `prev` | `src/canonical.ts` already canonicalises |
| A metrics library | R-14, R-29 | Plain counters on an internal (or board-approved public) snapshot (Q9) |
| Test tools: Docker (pid namespaces), gcc (an `LD_PRELOAD` fsync-EIO shim), loop mounts | T-L1 containers; T-D2 at the system-call level; `ENOSPC` | CI tools only, not npm dependencies; board-visible (D-19-35) |

### 10.6 SQLite as the whole store (ADR-001 "Alternatives", "worth evaluating in Phase 19")

Not proposed *(paper evaluation)*:

1. `DatabaseSync` is synchronous, so a `COMMIT` with `synchronous=FULL` fsyncs on the event-loop thread and stalls every in-flight call in the copy for the whole fsync (4–6 ms on macOS). Avoiding that needs a worker thread and a cross-thread group-commit protocol.
2. WAL mode's locking differs from the lock design (ADR-001 §4.3 forbids WAL for the lock databases).
3. The two chains, quarantine and the discard-list refusal would still have to be built on top.

Revisit only if the append journal fails T-M9 and the write-path changes (D-19-38).

---

## 11. Risks and unknowns, ranked

| # | Risk | Likelihood / impact | Mitigation | Where |
|---|---|---|---|---|
| 1 | **The per-person turn spans `fsync`**: plan-gated p99 at N=32 approaches 32 × fsync on the durable store | High / high | D-19-09 (release at enqueue, cascade on conflict); WD in T-M9; a Gp′ durable cell | 19-01, 19-07 |
| 2 | **T-M9 fails on fast storage**: ½ fsync_p99 below timer granularity | Medium / high | I-spin, I-bell, I-worker; else Q10 (relays or a native addon) | 19-01 |
| 3 | **No agreed durable limit for plan-gated calls**; reference-machine mismatch (macOS vs WSL2); W1 naming drift | Certain / high | Q4 before 19-16; the board method; record WSL2 drift | 19-16, 19-18 |
| 4 | Content-key switch silently resets rolling caps and windows, or leaves old tags in snapshots (ADR gap) | Medium / high (security) | Q5; T-S3/RD-10-style tests for windows | 19-15 |
| 5 | Scope: about 18 plans, about 70 named tests, multi-process fault injection in CI (Docker, `LD_PRELOAD`, loop mounts, macOS job); CI time and flakiness | High / medium | Injectable `FileOps` for in-process coverage; slow suites in their own jobs; no sleeps (injected clocks, as in Phase 18) | All |
| 6 | Coverage: code exercised only in child processes isn't counted by vitest's v8 coverage *(inference)* | High / medium | Design for in-process tests through injected `FileOps` and `LockProvider`; child processes only for real-kernel properties | 19-03, 19-07, 19-08 |
| 7 | `StateStore` contract gaps (`scan` fresh, `seq`, tail read, evidence as state keys) force interface changes mid-phase | High / medium | Settle them in 19-02; additive and internal; logged for Phase 20 (D-18-14 policy) | 19-02, 19-07 |
| 8 | `node:sqlite` is experimental on Node 22: the API could shift in 22.x minors; warning noise | Low / medium | Pin the behaviour with the startup self-check (ADR-001 §4.3) and a CI matrix on Node 22.13.0 and 22 latest (existing core jobs) | 19-08 |
| 9 | Watch-only D9 is required in SC3 but watch mode is Phase 21 | Certain / low | Internal mode in 19-09; Phase 21 exposes it | 19-09 |
| 10 | Windows-native users (Claude Desktop runs Windows servers natively) get no file store | Certain / medium (adoption) | Q7: WSL guidance; refuse with a clear message | 19-07 |
| 11 | Clock: copies more than 5 s apart put each other in the alarm; a forward step is permanent (FU-07) | Medium / medium | Documented time-sync requirement; Q8 recovery tool | 19-14 |
| 12 | Linux write-back error residual; WSL2 and VHDX flush honesty | Low / high | Documented residual (ADR-001 §4.4); storage guidance | Docs |
| 13 | Stdio start-up time: recovery of a large journal plus the fsync probe before `initialize` | Medium / low | Compaction keeps journals small; probe capped at 500 ms | 19-03, 19-15 |
| 14 | Lock fairness: a saturated copy may re-take the lock before a waiter's retry (starvation) | Medium / medium | WB in T-M9; a yield after release when waiters exist (design in 19-08) | 19-01, 19-08 |

---

## 12. ADR issues found (and requirement or roadmap issues)

No ADR was edited. Each item is a candidate for the Phase 20 revision or a board question.

| # | Issue | Evidence | Proposed handling |
|---|---|---|---|
| 1 | **`policyHash` encoding.** ADR-004 decision 9: `Digest` is `<alg>:<lowercase hex>`. Phase 18 writes `sha384:<base64url>` | `src/rulebook/validate.ts:785–786`; `18-RULEBOOK-DRAFT.md` "Hashing now"; `src/crypto/digest.ts` uses hex | Switch to hex before any chained record carries it (D-19-05) |
| 2 | **No principal key.** ADR-004 decision 9 and `HashSetting.principalKeyId` name a pseudonymous-principal key separate from the content key (ADR-001 §5); Phase 18 has four key purposes and pseudonymises with the content key | `src/keys/provider.ts:31`; `src/plans/plan-store.ts:388`; `records.ts` `buildClockEvidence` | Q6: add a `principal` purpose, or fix `principalKeyId = contentKeyId` and document it |
| 3 | **A content-key switch vs running windows.** ADR-004 decision 9 closes holds and plans at a method or content-key switch, but says nothing about rolling-cap windows, cumulative usage windows, admission counters or the hold dedupe index, which Phase 18 keys under the content key. A switch resets them silently; keeping them puts old tags into post-switch snapshot records, which decision 9 forbids except for listed dead letters | D-18-43 ("rotation would silently reset quotas, caps and plans"); ADR-004 decision 9 "Items made under the old method…"; ADR-001 §4.6 snapshot list | Q5: carry windows under a listed exception until they end (reads merge old and new keys), or reset with a recorded `gap`-like record, or forbid switches while windows are open |
| 4 | **Which workload and machine the durable budget judges.** ADR-002 §3: "1 ms + 2 × fsync_p99 … W1, N=32 … reference machine 12.9 ms". (a) Phase 16's W1 ran through "identity, role, plan and budget checks" with a reservation record per call (16-THRESHOLDS §4.4), so it is closer to Phase 18's Gp′ than to G0′, which 18-LC calls "W1, ungated". (b) The reference machine is an Apple M4 Pro (16-THRESHOLDS §4.1); judged runs since Phase 17 use the board's WSL2 machine. (c) The durable CPU term (1 ms at N=32) is tighter than the non-durable N=32 limit (2 ms, line 1) and decision 6's plan limit (20 ms). No durable limit exists for plan-gated calls | ADR-002 §3, decisions 4 and 6; 16-THRESHOLDS §4.1, §4.4; 18-LC | Q4 |
| 5 | `EvidenceSink.write` returns `ackedThroughSeq` without saying journal `seq` or `evidenceSeq` | ADR-004 contracts; decision 7 ("acknowledge by sequence number") | Use `evidenceSeq` (D-19-24); log for Phase 20 |
| 6 | `StateStore.scan` has no `fresh` option, but ADR-001 §4.7 item 2 requires a catch-up before approver API lists and dead-letter views, which are scans | ADR-004 `StateStore`; `queue.ts:717`, `dead-letter.ts:536` | Add `fresh` to `scan` (additive; D-19-16) |
| 7 | ADR-001 §4.4 specifies CRC32C; Node core provides only CRC-32 (`zlib.crc32`) *(inference)* | ADR-001 §4.4 framing | Journal format v1 in 19-02: CRC-32 (`zlib`), or JS CRC32C |
| 8 | ADR-001 §4.4 RT-20's gate time (monotonic carry) is superseded by D-18-51 | 18-CONTEXT D-18-51; change-log item 19 | Already logged for Phase 20; Phase 19 implements D-18-51 across copies |
| 9 | The default approver socket is per OS user, while the listener is a duty per deployment, so two deployments of one user contend | 18-13 summary item 1; ADR-004 decision 10 "Several copies" | Per-deployment default (D-19-22) |
| 10 | ADR-001 §4.1 allows `durable: false` only for post-dispatch records; the `'clock'` record is "best effort, fire and forget" | 18-CLOCK-SUMMARY "Write" | Consistent if the write is a normal durable commit that nobody awaits; Phase 19 decides on a retry (D-19-18) |
| 11 | T-M9's relative line (½ fsync_p99) is very strict on fast disks and trivial on slow ones | ADR-001 T-M9 | Not an inconsistency; 19-01 judges on Linux CI and the board machine, and reports macOS |

**Requirement and roadmap issues**

| # | Issue | Proposed handling |
|---|---|---|
| R1 | SC3 requires watch-only D9 behaviour in Phase 19; watch mode is refused until Phase 21 (`src/identity/config.ts:148`; ROADMAP Phase 21) | Build and test the watch branch behind an internal mode in 19-09; Phase 21 exposes it |
| R2 | REQ-v2-deployment-manifest ("authorized-path schemas") is defined nowhere in the accepted design | Q3 fixes its meaning |
| R3 | REQ-v2-sealed-rulebook puts the evidence profile inside the rulebook; ADR-004 decision 7 treats it as a deployment setting in the fingerprint | Both hold if the manifest seals both (§7.3) |
| R4 | The draft roadmap's "Cedar evaluation lives in a sibling adapter" isn't in any accepted requirement | Out of scope; note in the CONTEXT boundary |
| R5 | ROADMAP's Phase 18 checkboxes and Progress table are stale (18-PHASE-GATE "Notes for the CTO") | 18-21's business |

---

## 13. Sources read

- `.planning/ROADMAP.md` (Phases 18–22; board inputs; ADR changes), `.planning/REQUIREMENTS.md` (§1 Phase 19, §2 R-*, §3 FU table), `.planning/STATE.md`, `PLAYBOOK.md` (Sprint 2; D7 and D9 confirmed 2026-12-05), `.planning/ROADMAP-v2-DRAFT.md` §Phase 19.
- ADR-001 (all), ADR-002 §3–§4, ADR-003 §1, §5.2–§5.10 and the decisions, ADR-004 decisions 1–16 and the evidence, state and checkpoint contracts, `16-THREAT-MODEL.md` §1.4, §2.4, §3, §4, `16-THRESHOLDS.md` §4.
- Phase 18: `18-CONTEXT.md`, `18-CARRY.md`, `18-CLOCK-SUMMARY.md`, `18-20-SUMMARY.md`, `18-RC-real-clients.md`, `18-LC-latency.md`, `18-21-PLAN.md`, `18-13-SUMMARY.md`, `18-14-SUMMARY.md`, `18-15-SUMMARY.md`, `18-RULEBOOK-DRAFT.md`, and 18-21's in-progress `18-PHASE-GATE.md` (read only).
- Code: `src/state/{store,memory-store,records,test-only}.ts`, `src/keys/provider.ts`, `src/rulebook/validate.ts`, `src/serve.ts`, `src/gate.ts`, `src/pipeline/stages.ts`, `src/plans/plan-store.ts`, `src/holds/admit.ts`, `src/events/delivery.ts`, `src/analytics-store.ts`, `src/types.ts`, `src/crypto/digest.ts`, `src/canonical.ts`, `src/identity/config.ts`; `test/support/store-contract.ts`, `test/state-store.test.ts`; `spike/q10-lock-probe.ts`; `.github/workflows/ci.yml`.
