---
phase: 19-sealed-policy-shared-journal-evidence
plan: 07
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
requirements: [R-33]
---
# 19-07 Summary: the file store for one copy

The gate now keeps its state and evidence in the durable journal. A deployment with a rulebook or a risk engine needs `journal.dir` (board Q1 (b)), and startup opens it in 19-03's order: the filesystem check, the directory, the locks and their self-check, the fsync probe. Recovery follows (19-04), restoring the gate clock's high-water mark. Then the generation and fingerprint check, then the `writer` record. One writer per copy groups batches into one `fsync` per flush, decisions first. A person's turn ends when the batch is queued, not when it is durable (D-19-09). A call whose records aren't on disk within `journal.durableWaitTimeoutMs` gets the generic refusal (D-19-11). `handle.metrics()` returns the §8 snapshot (board Q9 (a)). Restarts and `kill -9` restore no spent quota and no used approval, in real processes.

ADR-001 §4.1–§4.5, §4.7 item 10; ADR-002 §3 steps 1–2; ADR-004 decision 8; board Q1 (b), Q2 (a), Q7 (a), Q9 (a); D-19-09, D-19-10, D-19-11, D-19-15 … D-19-18; carry C4, C8 (unchanged: the sweep moves in 19-12), C11, C12; Phase 18 deferrals H-6 (T-R1), RA-4, RA-12(b). One copy: catch-up, the wait strategy and the cross-copy cascade are 19-08's.

## Commits (branch `feature/19-07-file-store`, from `feat/19-sealed-journal` at ba0f383)

| Commit | What |
|---|---|
| `6aff3a0` merge | `feat/19-sealed-journal` at 3ef1e4e (the ph2-timing fixture fix), a normal merge commit |
| `9fe20e6` feat(19-07) | the writer and the file store (Task 1), with their tests |
| `df33224` feat(19-07) | startup wiring, the turn, the durable wait, `handle.metrics()`, `docs/journal.md` (Task 2) |
| `4d1aeca` test(19-07) | FS-4, FS-7 … FS-12, T-M10 and the served journal |
| `6ee720b` ci(19-07) | `npm run test:multi`, `vitest.multi.config.ts`, the `journal-multi` job |
| `f4bb155` test(19-07) | the restart and crash forms in real processes (Task 3) |
| `8995861` merge | `feat/19-sealed-journal` at 3d8a31f (the lone-surrogate fixes), a normal merge commit, no conflicts |
| `d4100ab` docs(19-07) | this summary, first version |
| `23eb015` test(19-07) | the six-file expectation changes outside `files_modified`, approved by the CTO (the patch byte for byte) |
| (this) docs(19-07) | this summary, with the CTO review |

Six test files outside `files_modified` needed expectation changes the plan itself forces. Reported first, they were committed after the CTO approved them (`23eb015`); see "CTO review".

## What was built

**`src/journal/writer.ts`** (ADR-001 §4.4; ADR-002 §3 steps 1–2; D-19-10)
- One ordered queue per copy and one flush in flight. The next flush starts as soon as the last `fsync` returns. A flush takes the queue *under* the write lock, so batches queued during the lock wait ride it.
- **One journal batch per flush.** A flush takes as much of the queue as fits one batch (65,535 records, 4 MiB of payload, with an upper bound per record); the rest waits for the next flush. Two batches written before one `fsync` could persist out of order, an invalid batch before a valid one, which ADR-001 §4.5 counts as damage, not a torn tail.
- **Decisions first** (RT-15). A batch decides when it carries an `approval`, `dead_letter` or `expired` evidence record. It moves ahead of queued admissions, but never past a batch it shares a key with (`expect` ∪ `put`), and decisions keep their own order (`decisionsFirst`).
- **`durable: false` batches** start no flush; the next durable flush or a 20 ms idle timer (unref'd) carries them.
- **Under the lock:** stamp the gate's time (D-19-18). Refuse batches whose `notAfter` it reached, and cascade to the queued batches that share a key with them (a `version:<key>` conflict). Then seal (19-04), encode, append, `fsync`, release.
- **A seal or encode refusal** (a record the journal would refuse got past the store's checks) fails only the refused batches and those that read them, found by sealing one at a time; the rest of the flush is written.
- **The failed state:** any write or `fsync` error fails the flush's batches, every queued batch and every later one, and the copy **keeps the write lock** (QA M3).
- `cascade(keys)` is public for 19-08's cross-copy conflicts. The write lock is a plain retry (1 ms) through `LockProvider`, the seam 19-08 replaces.

**`src/journal/file-store.ts`** (`createFileStateStore`; `durability: 'durable'`, `sharing: 'host'`)
- **The copy's view:** the durable view in memory plus this copy's queued writes over it. `get` and `scan` see queued writes (D-19-09). A queued write's version is a provisional negative number, accepted by `expect` while queued and as an alias of its seq after it lands. On disk a key's version is the `seq` of the state record that wrote it (D-19-17), so versions never repeat across a delete, a recreate or a restart (FS-1).
- **Two-phase commit:** `commitQueued(batch)` validates against the view and the queued batches, then queues; `{ queued, durable }`.
  - `commit` keeps the contract: it waits for `durable` (`durable: false` resolves at `queued`) and answers `{ ok: true }`. `seq` is only on `commitQueued`'s results, since the contract suite pins `{ ok: true }`.
  - `commit`'s new `onQueued` option is how the pipeline ends a turn at the queue. `mapEvidence` passes commit options through, so no store wrapper changed.
- **Validation in the memory store's order:**
  - first per record, in put order: no JSON form, a lone surrogate, or a malformed evidence record or event (`record_invalid`), then `record_too_large`;
  - then the batch's sizes (`batch_too_large`), then `notAfter` (the gate clock), then `expect`.
  - The journal's own limits are checked too: at most 65,535 records, and at most 4 MiB of payload with chain fields included.
  - Evidence records and events are checked at queue time as the journal would check them: the shape (on a stand-in envelope), the tags against the hash setting, and the key equal to `evidenceKey(record)` or `outbox/<eventId>`. A seal error at flush would otherwise fail the whole group.
- **Evidence and outbox entries** (D-19-15) are `evidence` and `event` records, indexed by key with their batch and frame (no value in memory), so `expect: 0` refuses a second write, queued or durable.
  - `get` reads the record back from disk and returns it as committed: the builders' chain placeholders, `event.seq` 0. The journal's chain fields are in `readAfter`.
  - They become visible only once durable, so hold-event delivery never sends an event that isn't on disk.
  - Records the journal writes itself (`checkpoint`, `gap`, `alarm_gap`) are not keyed state.
  - A `null` put on these keys is `record_invalid`.
- **`readAfter(seq, { limit })`** (D-19-16): durable records after a seq, with their chain fields, from a per-batch index (offset, first seq, count).
- **The durable wait** (D-19-11):
  - a timer from enqueue to `fsync` (lock wait, write and `fsync`), unref'd;
  - past it, `durable` answers `durable_timeout` and the batch stays queued;
  - if it lands later, `onLate` runs.
- **`open()`**, under the write lock:
  1. create the file durably if missing;
  2. `recover` (19-04), applying each batch to the view and `observe`-ing every header time (the high-water mark, FS-6);
  3. the generation and fingerprint check before anything is appended (T-M10's startup form);
  4. the journal's hash setting must equal this copy's keys (switches are 19-15's);
  5. the startup batch: the deployment's first `checkpoint` (an empty journal), the `gap` of a repaired torn tail, and this copy's `writer` record (§2.3: `ts`, `writer`, `writerId`, `generation`, `fingerprint`, `manifest`, `mode`, `mcpack`, `node`).
  - **19-04's double-fault window is closed:** a clean journal that ends exactly where a `quarantine/torn-<headSeq + 1>-<ms>.bin` was cut gets that tail's lost `gap` record.
  - A refused open releases the write lock; a failed startup write keeps it.
- `journalMetrics()` and `recordMetrics()` feed §8.

**`src/state/store.ts`** (additive, internal; D-19-16)
- `CommitResult.seq?`.
- `ConflictCode` (the journal's named conflicts).
- `CommitOptions` (`durable`, `onQueued`, `onLate`).
- `ScanOptions` (`limit`, `fresh`).
- `TwoPhaseCommit`.
- `commit` and `scan` typed with them.

**The turn** (`src/pipeline/stages.ts`, `src/pipeline/reserve.ts`; D-19-09)
- Stage 9's reservation commits through `commitInTwo` and answers at **queued**, with a `durable` promise on the `Reserved`. The pipeline leaves the person's turn, then waits for `durable` outside it, and dispatches only on `ok`.
- A batch that failed at the flush (`version:*`: it read a batch that never reached the disk) runs stages 6–9 again under the turn, within the same 64 attempts.
- Elsewhere nothing changes: an approved hold's run (`reserveRun`), the reconcile claim and a call with no rule still wait for the disk before dispatch. On the in-memory store both phases settle together, as before.
- **D9 rules:** `durable_timeout` gives `journal.durable_timeout`; the failed state (`JournalFailedError`) gives `journal.failed`. Both answer with the generic refusal, from stage 9, the reconcile claim and a no-rule call. `D9_RULES` is exported for the gate.
- **A late landing:** a direct call's reservation that lands after its durable wait timed out is settled `uncertain`, with its usage kept (TM-16) and an `uncertain` record (rule `journal.durable_timeout`). An operator can release it.

**Startup and serving** (`src/serve.ts`)
- **`config.journal`** (§6.1, validated): an absolute `dir`; `durableWaitTimeoutMs` (100–60,000, default 2,000); `fsyncBudgetCeilingMs` (1–10,000, default 25); `fsyncProbe` (`'startup' | 'off'`). Unknown keys are refused. `'journal'` joins `CONFIG_KEYS`.
- **Order in `assemble`:**
  1. the manifest;
  2. native Windows, refused (Q7 (a)) for a journal and for any gated deployment without an injected store;
  3. the journal requirement: gated, no injected store, no journal gives §11.1's text, `JOURNAL_REQUIRED` (FS-7);
  4. the store guard for an injected store;
  5. sealing;
  6. a journal needs the manifest and the keys.
- **The gate holds a forwarding store** from assembly on. It refuses before the journal opens, then forwards to the file store, and carries the shared gate clock so the gate reads the time recovery restored.
- **`startAssembled`:**
  - the role-only notice: once per process, on stderr (stdout is a stdio server's protocol);
  - the keys and the fingerprint;
  - the journal, in 19-03's order: `checkJournalFilesystem`, `prepareJournalDir`, `openJournalLocks`, the shared presence lock (a plain retry for 10 s), `selfCheck`, then `probeFsync` on the store's own `FileOps`, then `createFileStateStore().open()`;
  - then hold-event delivery, then the metrics providers.
  - A refused journal destroys the gate and the engine and closes the locks, so the same configuration can start again in the process.
- `handle.destroy()` flushes and closes the journal and releases its locks. `Assembled.journal.close()` awaits it.
- **Internal inputs (tests):** `journalIo` (a `RawFs`, tmpfs allowed, a self-check probe, `LockProvider`, the presence wait) and `holdSweepMs`.

**`handle.metrics()`** (`src/metrics.ts`, `src/serve.ts`, `src/gate.ts`; §8 field by field)
- The §8 type `MCPackMetrics`, a registry of section providers, and deep-frozen `structuredClone` snapshots. `SampleWindow` gives p99 over the last 1,024 samples, nearest rank, 0 with none.
- **Registered now:** `copy` (writer number, the manifest's generation, `startedAt` = gate time when the journal opened), `decisions`, `plans`, `holds`, `clock`, `journal` (with the startup probe), `records`, and `holdEvents` when hold events are configured (Phase 18's status, field by field).
- **`null` until their plans register them:** `evidence`, `duties`, `approverListener`.
- **The gate's counts:**
  - every call through the call path once (`denied` includes `refusedD9` and `refusedClock`);
  - stage 8 counted as `held`, or `denied` when hold admission recorded a refusal;
  - truncated fact values in committed caller records;
  - `record_too_large` at hold admission, and at decision (stage 9, and an approver decision refused as `record_too_large`).
  - Record sizes and `nearCap` are measured by the journal (0 without one: nothing is persisted).

**`docs/journal.md`**: what the journal gives, when it is needed, the configuration, the directory, storage guidance (with the WSL note), the refused filesystems, what startup does, generations, the slow and failed disk, and the messages.

**Test infrastructure:**
- `test/support/journal-process.ts` starts a served deployment in a child process (`dist/`, a JSON-lines command channel, a counting upstream that logs what it saw with the durable head, and what it applied). Kill points: `before-effect`, `after-effect`, `hang`.
- `vitest.multi.config.ts`, the `test:multi` script and the `journal-multi` CI job (it builds first).

## Tests

- **`test/file-store.test.ts`** (52 tests):
  - the contract suite **unchanged** on real lock files (`runStoreContract('file store', …)`, SS-1 … SS-6 and the freeze/close test);
  - **FS-1**, a provisional version that commits and lands as its seq;
  - **FS-2**: 32 workers × 6 reservations with deferred completions and upstream jitter; seqs contiguous on disk, `verifyJournal` clean, `evidenceSeq` 385, flushes far below commits;
  - **FS-3**, with `decisionsFirst`;
  - **FS-5**, and refusals of records the journal would refuse;
  - `readAfter`;
  - **FS-6**: a clock 10 s behind starts in the alarm at the journal's highest header time;
  - `notAfter` at append with the cascade; the failed state keeping the lock;
  - the durable timeout and `onLate`;
  - a seal refusal isolated within its flush; the idle flush and `close` draining;
  - `batch_too_large`; waiting for a busy lock;
  - the startup batch and writer numbers; **T-M10** (store form); the setting mismatch;
  - torn-tail repair with its gap; the lost gap;
  - the startup lock timeout; a failed startup write keeping the lock; not open, closed;
  - the writer alone: the cascade, one batch per flush, failed;
  - **served:** **FS-7**, SL-1 through a public entry point with a journal, eight `config.journal` refusals, **FS-9**, **FS-8**, **FS-11**, **T-M10** (startup form, generations 6 and 7, the same configuration restarting in-process), presence and self-check refusals with the probe in metrics, **FS-10**, **FS-4**, a failed journal refusing (D9), and the cascade rerunning stages 6–9.
- **`test/metrics.test.ts`** (4 tests): **FS-12** (§8's field names section by section, deep freezing, units, the `null` sections), decisions counted and no identity, pseudonym, argument, decision or hold ID in a snapshot; the registry; the sample window.
- **`test/multi-copy/restart.multi.ts`** (5 tests, `npm run test:multi`, 13–17 s): **T-R1 (= H-6)** across a clean restart and a `kill -9`; **T-R2**; **RA-5 (file-store form)**: the `approval` and `authorized` records' seqs are at or below the store's durable head when the upstream saw the call; **RA-4**; **RA-12(b)**. Every run since the fixture fix passed (13–17 s each).

**Changed expectations (outside `files_modified`; committed in `23eb015` after the CTO approved them):**
- `test/serve.test.ts`, `test/wrap.test.ts`: the accepted-key lists gain `"journal"` (11 tests).
- `test/manifest.test.ts` SL-1, `test/proxy.test.ts`, `test/rulebook.test.ts`, `test/state-store.test.ts` SS-7 (two tests): a gated deployment without an injected store and without `journal.dir` now gets §11.1's journal requirement, not Phase 18's default-store refusal. The SL-1 test's title said "until the journal arrives (19-07)". An injected memory store is still refused with the old text.
- 16 tests in 6 files.

## Gates (Node 22.23.3, on the merged tree)

The table's runs had the six-file patch applied in the working tree. After it was committed (`23eb015`), `npm run test:coverage` was run again on the clean tree: 79 files, 3,483 tests passed, 99.64% statements (10,400 / 10,437). `npm run check:invisible` passes.

| Gate | Result |
|---|---|
| Plan verify command, Task 1 (run whole) | **exit 0** |
| Plan verify command, Task 2 (run whole) | **exit 0** |
| Plan verify command, Task 3 (run whole) | **exit 0** |
| `npm run test:coverage` | 79 files, 3,483 tests passed; **99.64% statements** (10,400 / 10,437). Baseline at ba0f383: 75 files, 3,350 tests, 99.87%; the merges since added files and tests. `writer.ts` 99.4%, `file-store.ts` 96.9%, `serve.ts` 98.7%, `gate.ts` 99.0%, `reserve.ts` 99.0%, `stages.ts` 99.6% |
| oidc `test:coverage` | 416 passed, 100% (581 / 581), unchanged |
| `npm run test:multi` | 5 passed, 13.7 s |
| `typecheck`, `typecheck:test`, `build` | pass |
| `check:invisible`, `cmp README.md docs/docs.md` | pass |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed (unchanged) |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats of 1,000 calls per class) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (numbers below) |
| Workflow | `ci.yml` parses (python yaml); actionlint (docker `rhysd/actionlint`) clean |
| Privacy grep (tracked files and commit messages), absolute paths | no hits |

### Where the 37 uncovered statements are

None is child-process code: the multi-process tests run `dist/`, which coverage doesn't count, but the source paths they exercise are covered in process.

**12 were uncovered before 19-07**, unchanged (the phase branch at 3d8a31f: 9,545 / 9,557):
- `approver/listener.ts:478` and `transport/http-edge.ts:783`: a handler's rejection destroys the socket;
- `backend.ts:552`: a wrapped server's close failing;
- `gate.ts:458`: a store clock without `alarm`;
- `keys/provider.ts:244`: a byte array described in a refusal;
- `pipeline/reserve.ts:587`, `:728`, `:851`: a target refused in the usage read, a settlement's non-version conflict, a failing deferred `completed` record;
- `pipeline/stages.ts:773`: a check-back's non-plain arguments;
- `plans/admission.ts:208`: `markDry`, which has no caller since 19-05;
- `plans/plan-store.ts:805`, `:872`: an unused-burst refund.

**25 are new in 19-07**, nearly all defensive or limit branches. Whether in-process tests could cover them:

| Where | What | In process? |
|---|---|---|
| `journal/file-store.ts:408`, `:412`, `:418`, `:876` | a durable batch read back that no longer decodes (`get` of an evidence key, `readAfter`) | Yes: corrupt the journal on disk after a write, or a `RawFs` whose `read` returns other bytes |
| `journal/file-store.ts:522` | a batch whose durable wait timed out, then failed | Yes: stall `fsync` past the timeout, then fail it with `EIO` |
| `journal/file-store.ts:717` | `stat` of the journal failing other than `ENOENT` | Yes: `fault.fail('stat', 'EACCES')` |
| `journal/file-store.ts:577`, `:605` | more than 65,535 records, or a payload bound over 4 MiB within the 4 MiB JSON limit | Yes: many small puts (no fault injection needed) |
| `journal/file-store.ts:434`, `:848`, `:852`, `:854` | a queued delete read back; `scan` over outbox keys, with a limit, over a queued delete | Yes: plain tests |
| `journal/file-store.ts:751` | writer numbers exhausted | Yes: a journal built with a writer record numbered 2^32 − 1 (`test/support/journal-builder.ts`) |
| `journal/file-store.ts:231` | `package.json` unreadable (`mcpack: 'unknown'`) | Only by mocking `node:fs`; low value |
| `journal/file-store.ts:645` | the durable-wait timer firing after its batch settled | No: settling clears the timer, so this guard is dead; it can go |
| `journal/writer.ts:380` | every batch of a flush refused at sealing | Yes: a refused batch alone in its flush |
| `gate.ts:732` | a pipeline with no hold-admission hook | Only with an injected hooks object; the gate always has one |
| `gate.ts:744` | `recordTooLargeAtHold` | Yes: a held call whose records don't fit (the `raw` profile with large arguments) |
| `pipeline/reserve.ts:1091` | a reconcile claim refused by D9 | Yes: an uncertain retryable operation reconciled while `fsync` stalls |
| `serve.ts:475` | an injected store together with `config.journal` (internal) | Yes: `assemble` with both |
| `serve.ts:1063` | the forwarding store used before the journal opens | Yes: a call after `assemble`, before `startAssembled` |
| `serve.ts:630`, `:1070`, `:1076` | `JournalSetup.probe()`, and the forwarding store's `open` and `close` | Yes, but nothing calls them; they could go instead |
| `serve.ts:1083` | closing a store that rejects | Hard: `close` already swallows a close error |

About 20 of the 25 are a short in-process test each, most with no fault injection at all. Covering them would bring the total to about 99.84% (17 uncovered). I didn't add them in this round; they fit in a follow-up commit, with the dead guard at `:645` and the unused getters removed.

## The D-19-09 latency observation (quick, not judged)

**One person's 32-call burst costs 3 `fsync`s** through the file store on this machine: the first call's flush, one for the other 31, and the deferred completions on the idle timer. Calls without a plan cost 2 per burst. FS-10 checks it with an injected 3 ms `fsync` (2 `fsync`s for the 32 calls). Before D-19-09 the burst would have needed one `fsync` per call, in series, inside the turn.

**The plan's harness** (`latency-v2.ts --gated --quick`): one repetition per cell (n=1), so the CI is unbounded and nothing is judged. It still runs on the test memory store (no disk). Its numbers move between runs on both trees:

| Run | Gp′ − B1′ N=1 | Gp′ − B1′ N=32 | G0′ − B1′ N=1 | G0′ − B1′ N=32 |
|---|---|---|---|---|
| base 3ef1e4e, two runs | 0.295, 0.228 ms | 22.99, 23.28 ms | 0.154, 0.128 ms | 2.72, 3.88 ms |
| 19-07, two runs | 0.351, 0.392 ms | 25.17, 22.61 ms | 0.260, 0.250 ms | 3.46, 5.06 ms |
| 19-07, final gate run (after the coverage runs) | 0.600 ms | 24.78 ms | 0.516 ms | 3.30 ms |

**No regression on the in-memory path**, checked in-process (built base and branch, alternating, three times each):
- ungated call: 16.5–16.9 µs base, 16.5–17.1 µs branch;
- plan-gated call: 91–94 µs base, 95–98 µs branch (the wrapper and two-phase hops, about 3 µs);
- 32-call bursts: 2.4–2.6 ms wall on both.

**Through the file store** (a scratch script, not committed; this machine, WSL2 ext4; startup probe `fsync` p50 5.4 ms, p99 6.7–7.6 ms; two runs; absolute per-call times, not minus B1′):

| Call | N=1 p50 / p99 | N=32 p50 / p99 (per call, one person) | `fsync`s per 32-call burst |
|---|---|---|---|
| plan-gated | 5.5–5.6 / 7.8–8.9 ms | 19.9–21.6 / 26.1–37.5 ms | 3 (every burst) |
| no plan | 5.5 / 8.0–8.8 ms | 9.4–9.6 / 11.6–12.1 ms | 2 (every burst) |

Store metrics after those runs: `flushP99Ms` 10.8–12.2, `durableWaitP99Ms` 9.5–10.0. By Q4's formula with this machine's F, the plan-gated N=32 line would be 20 + 2 × 7.6 ≈ 35 ms. That is close enough that 19-16's judged run (B1′-paired, 15 repetitions, an idle machine) is what decides it.

## Deviations and choices for the CTO

1. **Six test files outside `files_modified`** needed the expectation changes above; the plan's own requirements force all of them (`journal` on `MCPackConfig`; FS-7). Reported uncommitted, approved by the CTO, committed as `23eb015`.
2. **The Electron self-check fix (19-03 carry, CTO decision 5) is not done.** It is in `probeExclusiveInChild` in `src/journal/locks.ts`, which is in 19-08's files, not mine. The CTO assigned it to 19-08.
3. **A journal needs `config.keys` and `config.manifest`** (decided here; 19-06's keyless-journal question).
   - **Keys:** the journal's first record names the content and principal key IDs (`nextHash`), and its evidence is keyed with them.
   - **Manifest:** the `writer` record carries the generation and manifest hash, and §5.3 says "with a journal, required".
   - So a keyless deployment never has a journal, and the keyless fingerprint's missing route (19-06 deviation 10) never reaches a `writer` record.
4. **Native Windows is refused for any gated deployment without an injected store**, not only with `journal.dir` set: its text (pointing to WSL) is more useful there than "journal.dir is required".
5. **Reads see this copy's queued writes**, with provisional (negative) versions that `expect` also accepts as an alias of the landed seq. D-19-09 needs it: the next call in a person's turn must read what the last one reserved. A queued batch fails only by I/O failure (everything after fails too), by `notAfter` at append, or, from 19-08, by a cross-copy conflict. In each case its dependents fail by the cascade before they dispatch. Evidence and outbox entries are the exception: visible only when durable.
6. **`notAfter` is checked twice**, at queue and at append under the lock (the plan's "checked at append"), with the cascade for a refusal at append.
7. **`commit` still answers `{ ok: true }`**, since the unchanged contract suite pins it. `seq` is on `commitQueued`'s results (D-19-16).
8. **`holdEvents` is registered in `metrics()` now**, not left `null` for 19-12. §8 says a section is `null` only when its feature isn't configured, and Phase 18's status "feeds it unchanged". 19-12 can replace the provider.
9. **A writer bug no longer fails a whole flush:** refused batches are found by sealing one at a time.
10. **New messages beside §11.1** (all `MCPack: …`, for acceptance as **[DOCUMENTED]**):
    - `JOURNAL_NEEDS_MANIFEST`, `JOURNAL_NEEDS_KEYS`;
    - `PRESENCE_BUSY` (an offline command or a switching copy holds the presence lock for 10 s);
    - the setting mismatch (`settingMismatchRefusal`); the startup write-lock timeout (`startupLockRefusal`);
    - the `config.journal.*` validation texts; writer numbers exhausted;
    - `NO_JOURNAL_NOTICE` is the plan's text.
11. **The role-only notice goes to stderr (`console.warn`)**, once per process, since stdout is a stdio server's protocol.
12. **A D9 refusal can take two durable waits:** the reservation's, then the refusal's `denied` record (Q2 (a): recorded before the answer). Carried to 19-09, which owns D9 and its operator log line (§11.2), not emitted here.
13. **`src/metrics.ts` was committed with Task 1**: the file store's measurements use its `SampleWindow`.
14. **RA-5's form:** the counting upstream records the store's durable head (`headSeq` only moves after an `fsync`) when it sees the call; the `approval` and `authorized` records' seqs are at or below it.

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-04's items 37–43.

- **44. ADR-001 §4.4 "One ordered queue per copy", as built:**
  - one journal batch per flush, never two before one `fsync`;
  - the queue is taken under the write lock;
  - decisions first means past queued admissions that share no key (`expect` ∪ `put`), decisions in order; a batch decides when it carries an `approval`, `dead_letter` or `expired` record;
  - `durable: false` rides the next flush or a 20 ms idle timer;
  - a refused batch's dependents fail by a cascade over shared keys.
- **45. ADR-001 §4.1 / ADR-004 `StateStore` (D-19-09, D-19-16):**
  - reads see the copy's queued writes under provisional versions, accepted as aliases once landed;
  - `commit` options gain `onQueued` and `onLate`; `commitQueued` returns `{ queued, durable }`;
  - `CommitResult.seq` is on two-phase results only;
  - `ConflictCode` adds `record_invalid`, `durable_timeout` and `cross_copy` (19-08).
- **46. `CommitBatch.notAfter`** is checked when queued and when appended under the write lock; a refusal at append cascades.
- **47. D-19-15 as built:**
  - evidence and outbox entries are an index of journal records; `get` returns the record as committed;
  - they are visible once durable;
  - `checkpoint`, `gap` and `alarm_gap` are not keyed;
  - a key must equal its record's `evidenceKey` or `outbox/<eventId>`.
- **48. ADR-001 §4.5 / 19-04 deviation 13:** the double-fault window closes at the next start: a clean journal ending exactly before a `quarantine/torn-<headSeq + 1>-*.bin` gets that tail's `gap` record.
- **49. ADR-001 §4.7 item 10 at startup:**
  - compared with the **latest** `writer` record at the highest generation, so a copy started after a key switch is the one to match (19-06 carry);
  - a refused copy appends nothing;
  - the journal's hash setting must equal this copy's keys until 19-15 writes switches.
- **50. ADR-002 §3 "D9 link" / D-19-11:**
  - the durable wait runs from enqueue to `fsync`;
  - `journal.durable_timeout` and `journal.failed` are the rules;
  - a direct call's reservation landing after its timeout is settled `uncertain` (usage kept, an `uncertain` record); a run on approval stays `executing` until the sweep's deadline.
- **51. 19-FORMAT-DRAFT §5.3 / §6.1:**
  - a journal requires the manifest and the keys;
  - native Windows is refused for any gated deployment without an injected store;
  - the role-only notice is on stderr, once per process.
- **52. ADR-001 §4.6 and R-14, the metrics' sources:**
  - record sizes come from the journal;
  - `truncatedFacts` counts `TruncatedFact` values in committed caller records;
  - `recordTooLargeAtHold` counts stage 8; `recordTooLargeAtDecision` counts stage 9 and approver decisions;
  - `decisions` counts tool calls, with `refusedD9` and `refusedClock` inside `denied`.
- **31 (made concrete):** the per-person turn ends at queue; dispatch waits for the disk outside it; a flush-time failure reruns stages 6–9.

## Public API added

- `MCPackConfig.journal?: JournalConfig` and the type `JournalConfig` (exported).
- `MCPackHandle.metrics(): MCPackMetrics` and the type `MCPackMetrics` (exported).
- Behaviour:
  - the journal requirement (§11.1);
  - native Windows refused (Q7 (a));
  - the role-only notice;
  - D9 refusals for a slow or failed journal.
- **Internal only:**
  - the file store and the writer;
  - the store-contract additions;
  - `Assembled.journal` and `.metrics`; `assemble`'s `journalIo` and `holdSweepMs`;
  - `commitInTwo`, `D9_RULES`, `DurableOutcome`;
  - `Gate.decisionMetrics()` and `.recordMetrics()`.

## Carry items

**19-08 (several copies):**
- **Catch-up:**
  - under the write lock before `#write` stamps, seals and checks `notAfter`;
  - catch-up applies other copies' batches to the durable view through `applyRecorded`, with the queued overlay on top;
  - a queued batch whose `expect` no longer matches after catch-up fails as `cross_copy`, then `JournalWriter.cascade(keys)` takes its dependents.
- **The wait strategy** replaces three plain retries: the writer's `#lock` (1 ms), `lockForStartup` (5 ms, 10 s) in the store, and `takePresence` (50 ms, 10 s) in `serve.ts`.
- **`drain`/`close` can wait forever** if another process never releases the write lock; bound it.
- **The lost-gap check assumes one copy.** Another copy may have written seq `headSeq + 1` already; then the check is moot, and catch-up repairs a dead writer's tail under the lock (19-04).
- **`fresh` reads** are a no-op today; the `ScanOptions` and `get` options are in place.
- **The Electron self-check fix (assigned to 19-08 by the CTO).** 19-08 owns `src/journal/locks.ts`. When `process.versions.electron` is set, `probeExclusiveInChild` spawns `process.execPath` with `ELECTRON_RUN_AS_NODE=1` in the child's environment. Test it with a stubbed `process.versions.electron` and spawn environment (19-03 CTO decision 5). Until then the self-check fails closed in an Electron host, such as a Claude Desktop extension's utility process.
- **T-M10's running form:** older generations drain.

**19-09 (sinks, D9):**
- `readAfter(seq, { limit })` is on the file store, reachable as `assembled.journal.store()`.
- Register `evidence` with `assembled.metrics.register('evidence', …)`.
- §11.2's D9 log line isn't emitted yet.
- The second durable wait for a D9 refusal's `denied` record (deviation 12).
- The approver API's `journal_unavailable` (an approver decision under a stalled journal gets the store's refusal today).

**19-10 (the bin):**
- Add `docs/journal.md` to the `mkdocs.yml` nav (not in my files).
- My `package.json` change is one line after `test:coverage`; `docs/journal.md` is new, with sections the bin can extend ("What startup does", "Messages").

**19-11 (exports):** `MCPackMetrics` and `JournalConfig` are exported; the rest of §10 is yours.

**19-16 (latency):**
- **Plan-gated is borderline at N=32 (CTO review).** Through the file store on this machine, plan-gated p99 was 26–37 ms at N=32, with an `fsync` p99 around 7 ms. The board's Q4 line is 20 ms + 2 × fsync_p99, about 34 ms here. 19-16's judged run must measure it properly (B1′-paired, 15 repetitions, an idle machine), and it may need D-19-09 or group-commit tuning: for example, letting the first call of a burst share the next flush instead of taking one alone (3 `fsync`s per burst today), or a shorter path between a batch landing and dispatch.
- The quick numbers above (one person: 3 `fsync`s per 32-call burst).
- `test/support/journal-process.ts` and the scratch method (a `RawFs` counting `fsync`s) are a start for G0′d and Gp′d.
- The two-copy cell needs 19-08.

**Also:**
- **19-12:** `duties` and `approverListener` sections; the sweep timer becomes the sweep duty (it still runs per gate); the hold-event tail can use `readAfter`.
- **19-13:** checkpoints compare with the chain's head (`writer.chain`).
- **19-15:**
  - the setting mismatch refusal becomes the switch;
  - after compaction, rebuild the batch index and the evidence index (reopen);
  - journal-written phases aren't keyed.
- **19-18 (docs, CHANGELOG):** `config.journal`, `handle.metrics()`, the role-only notice, and the D9 refusals in the upgrade notes.

## CTO review (2026-12-09)

1. **The six-file patch: approved.** Committed as one commit, `23eb015`, the expectation changes only, byte for byte; the patch file was then deleted. `npm run test:coverage` passes on the clean tree.
2. **The Electron self-check fix goes to 19-08**, which owns `src/journal/locks.ts`; recorded under its carry items.
3. **A journal requires `config.keys` and `config.manifest`: accepted** (deviation 3).
4. **Native Windows is refused for any gated deployment without an injected store: accepted** (deviation 4).
5. **The `holdEvents` metrics section is registered now: accepted** (deviation 8); 19-12 may replace the provider.
6. **The new startup messages are [DOCUMENTED] additions: accepted** (deviation 10):
   - `JOURNAL_NEEDS_MANIFEST`, `JOURNAL_NEEDS_KEYS`, `PRESENCE_BUSY`;
   - the setting mismatch; the startup write-lock timeout;
   - the `config.journal.*` validation texts; writer numbers exhausted.
7. **Recorded for 19-16:** plan-gated p99 at N=32 through the file store (26–37 ms, `fsync` p99 about 7 ms) is borderline against the Q4 line (about 34 ms here). 19-16's judged run must measure it, and it may need D-19-09 or group-commit tuning (carry items).
8. **Coverage** fell from 99.87% to 99.64%: "Where the 37 uncovered statements are" lists them and says which in-process tests could cover them.

The CTO merges this branch into `feat/19-sealed-journal`; the phase branch isn't merged here again.

## Coverage follow-up (2026-12-09)

Branch `fix/19-07-coverage`, from `feat/19-sealed-journal` at 4479c5c. In-process tests for the coverable statements "Where the 37 uncovered statements are" lists, and the dead guard removed. No behaviour change; every existing test runs unchanged (the new ones are additions).

| Commit | What |
|---|---|
| `177b080` refactor(19-07) | `file-store.ts`: the durable-wait timer's `if (queued.settled) return` removed (dead, below) |
| `fc50431` test(19-07) | `test/file-store-limits.test.ts` (new, 8 tests): the file store's limits and defensive branches, the writer's all-refused flush, the gate's `recordTooLargeAtHold` |
| `1241696` test(19-07) | `test/file-store.test.ts`, 2 tests appended: a reconcile claim refused by D9, the assembly's journal edges |

**Coverage:** **99.64% (10,444 / 10,481) before, 99.82% (10,461 / 10,479) after**; 37 uncovered statements before, 18 after. The total fell by 2 because the removed guard was two statements (its `if`, covered, and its `return`, never run). 80 files, 3,503 tests (3,493 before).

**Covered now (18 of the 25 new in 19-07):**
- `file-store.ts:408`, `:412`, `:418`, `:876`: a durable batch read back after it changed on disk (header magic overwritten, a payload byte flipped, a re-encoded batch whose frame isn't a record), through `get` of an evidence key and `readAfter`;
- `:434`, `:848`, `:852`, `:854`: `get` of a queued delete; `scan` over outbox keys, with a limit, and over a queued delete (`fsync` held by a fault hook);
- `:522`: a batch whose durable wait timed out (50 ms), whose stalled `fsync` then fails with `EIO`: it keeps its `durable_timeout` answer, `onLate` never runs;
- `:717`: `fault.fail('stat', 'EACCES')` stops startup, releases the write lock, and the next `open` starts;
- `:751`: a journal built (`journal-builder.ts`) with writer number 2^32 − 1;
- `:577`, `:605`: 65,536 small records; then `floor(4 MiB / frameBound(64)) + 1` small records, under 4 MiB of JSON but past the payload bound;
- `writer.ts:380`: a writer-side refusal (`mcpack/carried` not a list) alone in its flush: nothing written, the next flush writes;
- `gate.ts:744`: a `createGate` over the memory store; a held call under `heldRequestBytes` whose worst-case `authorized` record won't fit is denied and counted, and one that fits is held;
- `reserve.ts:1091`: a served deployment with `record_payment` made `retryable`; the first attempt misses the durable wait and lands as `uncertain`; the retry with the same operation ID reconciles, and its claim misses the durable wait: `journal.durable_timeout`, no dispatch, `refusedD9` 2;
- `serve.ts:475`: `assemble` with an injected store and `config.journal`;
- `serve.ts:1063`: a call after `assemble`, before `startAssembled`: the forwarding store throws, the call is refused (generic refusal), undispatched.

**Dead code removed: `file-store.ts:645`** (`if (queued.settled) return` in the durable-wait timer). The timer is armed before `writer.enqueue` hands the batch's `done` and `fail` to the writer. Both call `clearTimeout(batch.timer)` before they set `settled`, and Node never runs a cleared timer's callback. The callback runs at most once. So it only runs for an unsettled batch. A one-line comment now says so. `writer.ts` had no dead code (its one uncovered statement, `:380`, is covered now).

**Left uncovered (6 of the 25), and why:**
- `file-store.ts:231` (`package.json` unreadable, `mcpack: 'unknown'`): only by mocking `node:fs` for a fresh module graph; not chased, as agreed.
- `serve.ts:1083` (closing a store that rejects): `close` already swallows a close error; not chased, as agreed.
- `serve.ts:630`, `:1070`, `:1076` (`JournalSetup.probe()`, the forwarding store's `open` and `close`): dead, left for 19-09, which owns `serve.ts` this wave and removes them.
- `gate.ts:732` (a pipeline with no hold-admission hook): dead in practice; the gate always passes one and its hooks can't be injected. `gate.ts` isn't in this follow-up's files; a candidate for whoever next owns it.

The 12 uncovered before 19-07 are unchanged.

| Gate (Node 22.23.3) | Result |
|---|---|
| `typecheck`, `typecheck:test`, `build` | pass |
| `cmp README.md docs/docs.md`, `check:invisible` | pass (230 files) |
| `npm run test:coverage` | 80 files, 3,503 passed; 99.82% (10,461 / 10,479) |
| `npm run test:multi` | 5 passed, 14.2 s |
| oidc `test:coverage` | 416 passed, 100% (581 / 581), unchanged |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats of 1,000 calls per class) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (not judged at n=1) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| Privacy grep (tracked files, commit messages), absolute paths | no hits |

**A flake seen once, not from this change:** the first full coverage run failed `test/serve.test.ts` "IH-4 (stdio): the implicit session outlives the idle TTL…" (a 50 ms session TTL and a 150 ms sleep, on a roles-only build with no journal). It passed 5 of 5 alone and in the next full run. It is a timing test on real time; a candidate for a fake clock (carry).
