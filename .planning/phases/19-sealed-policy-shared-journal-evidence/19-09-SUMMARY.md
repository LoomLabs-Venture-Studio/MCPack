---
phase: 19-sealed-policy-shared-journal-evidence
plan: 09
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
requirements: [REQ-v2-evidence-failure, R-10]
---
# 19-09 Summary: evidence sinks, the buffer and D9

Every evidence record now leaves the journal for a sink. Without `config.evidence.sink`, the reference file sink writes rotated, fsynced JSON-lines files under `<journal.dir>/evidence` (D-19-24, §6.3). A drain reads the evidence after the position the sink last acknowledged, sends it in batches of at most 1 MiB, and records the new position as a compare-and-set on `mcpack/sink`; after a crash it sends again from there, and the sink skips what it holds. The **buffer** is the evidence the sink hasn't acknowledged. While the sink is down, decisions go on and the buffer grows. At its limit, under 64 MiB free, or once the journal has failed, records that start something are refused: enforce mode answers gated calls with the generic refusal, logs §11.2's line once a minute, and sets `refusedD9` and `atLimit`. Refusals and `gap` records still go in through the reserve, and nothing the journal accepted is dropped (D9; D-19-25). The approver API answers `503 {"error":"journal_unavailable"}` and the hold stays pending. D9's watch branch is built behind an internal option and tested.

REQ-v2-evidence-failure; R-10; D9 (board, 2026-12-05); D-19-24, D-19-25; ADR-001 §4.4, §4.6, §7 T-D1; ADR-004 decision 7, `EvidenceSink`; 19-FORMAT-DRAFT (signed off 2026-12-09) §3, §6.1, §6.3, §8, §10, §11.2; carry items from 19-04 (export `verifyEvidenceChain`), 19-05 (the refusal flood), 19-07 (two durable waits, the §11.2 line, the unused `serve.ts` getters).

## Commits (branch `feature/19-09-sinks-d9`, from `feat/19-sealed-journal` at 4479c5c)

| Commit | What |
|---|---|
| (fast-forward) | `feat/19-sealed-journal` at d23aee9 (19-10, the wider invisible-character check, the 19-07 coverage follow-up), before any 19-09 commit (CTO note) |
| `38684b4` feat(19-09) | the sink contract, `config.evidence`, the reference file sink |
| `a010708` feat(19-09) | the drain, the buffer and D9, wired into serving; the §10 exports; the three getters removed |
| `5939a81` test(19-09) | SK-1 … SK-4, the file sink, the drain, `config.evidence` |
| `efe93f5` test(19-09) | D9-1 … D9-4; T-D1 in real processes |
| `b604f93` ci(19-09) | `journal-multi` mounts a 32 MiB ext4 for T-D1 |
| `21f4e91` docs(19-09) | `docs/evidence.md` |
| `bfb4f39` merge | `feat/19-sealed-journal` at 268591c (the IH-4 session-test fixes), a normal merge commit |
| `f7d8bf6` test(19-09) | SK-3 waits for every completion before comparing (a race in my own test) |
| `d6ca049` docs(19-09) | this summary, first version |
| `bf676b2` test(19-09) | the three forced expectation changes outside `files_modified`, approved by the CTO |
| `0b4bb0c` merge | `feat/19-sealed-journal` at f7dd486 (the invisible-check exit fix), a normal merge commit |
| `559631e` feat(19-09) | approval connectors retry `journal_unavailable` (CTO review item 2) |
| `5e04845` test(19-09) | the connector test |
| `0c7d6e4` feat(19-09) | the gate's store keeps its `open` and `close` forwarders (CTO review item 7) |
| `6982250` test(19-09) | the forwarders covered |
| `545bae8` test(19-09) | the cascade test's `notAfter` margin (CTO review item 8) |
| `df6c21c` docs(19-09) | `docs/evidence.md`: the client and connectors under D9 |
| (this) docs(19-09) | this summary, with the CTO review |

The three test files outside `files_modified` that the plan forces were reported uncommitted first and committed after the CTO approved them (`bf676b2`); see "Tests".

## What was built

**`src/evidence/sink.ts`** (ADR-004; §6.1, §10)
- `EvidenceSink`, `CheckpointStore`, `Checkpoint` exactly as ADR-004 gives them. `ackedThroughSeq` is documented as an `evidenceSeq` (D-19-24), along with what the drain sends (at most 1 MiB, contiguous after the recorded position) and what counts as a failure.
- `readEvidenceConfig`: `config.evidence` with §6.1's defaults and ranges. It is refused without `config.journal` (`EVIDENCE_NEEDS_JOURNAL`), and refused for unknown keys, out-of-range numbers and a sink without `name`, `write` and `close`, or with a malformed `checkpoints`. Each sink field is read once into a frozen adapter, as Phase 18 does for hold-event subscribers.

**`src/evidence/file-sink.ts`** (`fileEvidenceSink`, §6.3; §1)
- One record per line in `evidence-<first evidenceSeq, 16 digits>.jsonl`. Lines are the records' canonical JSON: they are read back from the journal's canonical frames.
- A file is closed before the next line would pass `maxFileBytes` (default 64 MiB); a line longer than that gets its own file. A file is written and fsynced before the next one opens, and the directory is fsynced when a file is created. The acknowledgement comes after that.
- Idempotent by `evidenceSeq`: it skips what it holds. At open, a torn last line (written, never acknowledged) is cut.
- A batch that doesn't continue what the sink holds starts a new file, so the break shows; this only happens when files were removed by hand.
- The directory is 0700, files 0600, and one sink call runs at a time.
- `checkpoints`: `location: 'local'`, `checkpoints.jsonl`, with ADR-004's compare-and-append (`prev` digest, `seq` greater, `evidenceSeq` no smaller, an equal checkpoint acknowledged again). Nothing appends to it yet (19-13).
- `createFileEvidenceSink(options, io)` is the internal seam SK-4 uses to see each `fsync` before the acknowledgement.

**`src/evidence/drain.ts`** (ADR-001 §4.4)
- **Position:** `mcpack/sink` = `{ v: 0, evidenceSeq, seq }` **[INTERNAL]**, the last acknowledged record and its journal `seq`, where reading resumes. It belongs to the deployment, not to a sink.
- **Reading:** `readAfter` from the cursor, in pages of 1,024, yielding between pages. Each evidence record is measured into the buffer as it is read, so the buffer is known while the sink is down. A commit wakes the drain once, 100 ms later (coalesced); a 1 s poll catches what no commit announced, such as a startup gap.
- **Sending:** the records right after the position, up to 1 MiB. Measured records beyond that are read again from the journal after the window is acknowledged. Each write is aborted past `sinkTimeoutMs`.
  - A write that throws, rejects, times out, or acknowledges nothing new is a failure, retried with backoff (100 ms doubling to 5 s).
  - The acknowledgement never moves back and never past the batch's last record.
- **Pacing** (a latency choice; see "Per-call cost"): at most one sink write a second, unless half a batch (512 KiB) or more is waiting.
- **Recording:** a compare-and-set on `mcpack/sink`. It is state alone, so the reserve takes it, and it is written `durable: false` so it rides the next flush; a crash before it lands only means a replay. A position already at or past the new one is adopted. The records leave the buffer only once the position is recorded.
- **After a restart:** the stored position, then everything after it.

**`src/evidence/buffer.ts`** (D9; ADR-001 §4.6; §8, §11.2)
- **The meter:** the sum, over every evidence record after the acknowledged `evidenceSeq`, of its canonical JSON's UTF-8 length. These are exactly the file sink's line bytes, without the line end.
- **D9's state:**
  - the buffer is within 1 MiB of `bufferLimitBytes`;
  - free space is under 64 MiB, read through the journal's `FileOps.statfs` at most once a second, in the background (the first reading is awaited at startup);
  - or the journal has failed, made sticky when a commit rejects with `JournalFailedError`.
- **Ordinary batches** (`isOrdinaryBatch`) write a record that lets a call run or holds it: `authorized`, `held`, and `plan`, `approval` or `dead_letter` with outcome `allow` or `hold`. The gate's commits go through `EvidenceBuffer.commit`. It refuses an ordinary batch while D9 lasts (conflict `evidence_unavailable`), logs a durable wait that timed out as "disk too slow", marks the failed state, and wakes the drain.
- **`verdict()`** (the pipeline's question): undefined, or `{ rule, watch }`. Rules are `evidence.buffer_full`, `journal.disk_low` and `journal.failed`. It counts enforce refusals other than `journal.failed` (the gate counts that one), and the watch branch's unrecorded decisions.
- **§11.2's line:** at most once a minute per cause, on stderr (`console.error`). Causes: buffer at its limit, disk nearly full, journal failed, disk too slow.
- **The watch branch's `gap`:** once ordinary batches can be written again (checked on each verdict, after each acknowledgement, and on the poll), one record `{ phase: 'gap', cause: 'unrecorded', gapCount }` for every decision dispatched unrecorded since the last one.
- **`guardApprovals`:** while D9 lasts, `decide` and `act` answer `{ ok: false, reason: 'journal_unavailable' }` before the queue reads or writes anything. So does a decision the store refused once D9 started, or that met a failed journal. Reads pass through.
- **`metrics()`:** §8's `evidence` section, field by field.

**`src/pipeline/stages.ts`**: `PipelineHooks.journal`, asked once by a call that got past stage 7, on the direct path (P1-5), before stage 9's reservation, and before stage 8's admission.
- Enforce: the generic refusal under the rule, at stage 9, or stage 8 for a would-be hold. Nothing is reserved, held or dispatched.
- Watch: dispatched with nothing reserved and nothing recorded.
- A call refused earlier is never asked; its refusal is recorded through the reserve.

**`src/serve.ts`** (additive and sectioned; 19-08 rebases on it)
- `'evidence'` joins `CONFIG_KEYS`. `readEvidenceConfig` runs right after the journal requirement, and the buffer exists from assembly on.
- The forwarding store commits through `buffer.commit`. The pipeline gets `hooks: { journal: () => buffer.verdict() }` through `GateOptions.hooks`, so `gate.ts` is unchanged. `handle.approvals` and the approver listener's queue go through `guardApprovals`.
- `decisions.refusedD9` adds the buffer's own refusals, because `D9_RULES` (`reserve.ts`) and the gate's counter (`gate.ts`) aren't in this plan's files.
- `startEvidence`, after the journal opens and before serving:
  1. the sink (configured, else the file sink);
  2. the buffer's position and first `statfs`;
  3. the drain's measurement of everything after the position, then the drain;
  4. the `evidence` metrics section, with a startup torn-tail gap counted.
- A failure there destroys the gate and the engine and closes the journal, as an `openJournal` failure does. `closeJournal` stops the drain and closes the sink before the store.
- Internal `evidenceIo` seams (tests): free space, the buffer limit without its floor, the reserves, watch, the log, the drain's timings, and the SK-1 crash point.
- **The three unused getters are gone:** `JournalSetup.probe`, and the forwarding store's `open` and `close`. `StateStore` declares `open` and `close` and nothing calls them on the gate's store, so the store is built as `Omit<StateStore, 'open' | 'close'>` and asserted to `StateStore` (deviation 13).

**`src/approvals/rule-ar.ts`, `src/approver/routes.ts`**: `ApprovalRefusal` (and so `DeadLetterRefusal`) gains `'journal_unavailable'`. `REFUSAL_STATUS` maps it to 503, and the route answers §11.2's fixed body `{"error":"journal_unavailable"}` (`ANSWERS.journalUnavailable`).

**`src/types.ts`, `src/index.ts`**: `MCPackConfig.evidence` and `EvidenceConfig`. §10's exports: `fileEvidenceSink`, `verifyEvidenceChain`, and the evidence and sink types (Public API below). `memoryCheckpointStore` is not exported (board); a test pins that.

**`docs/evidence.md`**: how evidence travels, the configuration, the file sink and retention, writing a sink, the buffer and D9 (enforce behaviour, the approver API, the log line, the refusal flood, the two waits), the metrics, watch mode (later), and the messages.

**`.github/workflows/ci.yml`**: `journal-multi` mounts a 32 MiB ext4 (`truncate`, `mkfs.ext4 -m 0`, `mount -o loop` through sudo) at `/mnt/mcpack-d9` before `npm run test:multi`. The RLIMIT case needs nothing in the workflow.

## Tests

- **`test/evidence-sink.test.ts`** (33 tests, about 3 s):
  - **SK-1 (file sink):** a restart after every acknowledgement "crashed" before it was recorded. The drain sends everything again, and the sink holds each `evidenceSeq` once, 1 … head.
  - **SK-1 (fake sink):** after a crash between the sink's write and the record, the restarted copy sends only `evidenceSeq`s past the recorded position, starting right after it.
  - **SK-2:** a throw, a timeout (100 ms; the subject is the timeout, the signal is aborted), a lower acknowledgement, a non-number, and one past the batch. Four failures retried; the position, sampled every 2 ms, never goes back.
  - **SK-3:** the sink down; 20 calls all run; `bufferBytes` equals the canonical JSON bytes of the journal's evidence after the position, compared once every completion has landed.
  - **SK-4:**
    - rotation at `maxFileBytes`, with each file named by its first record and no file past the limit unless one line is;
    - every record verifies with `verifyEvidenceChain`;
    - the directory is 0700;
    - with a recording I/O: each file written and fsynced, and the directory fsynced, before the acknowledgement.
  - **The file sink:** idempotence across a reopen; a torn line cut; an empty newest file; a file that is one torn line; a non-continuing batch; damaged newest files refused; a failed write retried from a fresh open; an aborted signal; directory fsync `EINVAL` skipped, other errors not; a handle that fails to close; option refusals; the checkpoint store's compare-and-append.
  - **The drain (stand-in store):** 1 MiB batches and the refill past the window; partial acknowledgements and `notify`; an adopted position, refused and failing records; read failures and `JournalFailedError`; stopping with a write in flight and during the acknowledgement; pacing; pages and a stale stored `seq`; a refill meeting unmeasured records.
  - **`config.evidence`:** every refusal with its text; the adapter; startup refusals; a failed `statfs` at startup; the default directory; the startup gap count; a sink whose `close` fails; the §10 exports.
- **`test/d9.test.ts`** (17 tests, about 2 s):
  - **D9-1:** with the sink down, every call made below the reserve runs, and the first refusal comes only at the reserve (checked against the meter before every call, after each completion landed).
  - **D9-2:**
    - the generic refusal (`Refused. (decision dec_…)`) with no dispatch;
    - exactly one log line for two refusals;
    - `refusedD9` 2, `denied` 2, `atLimit` true;
    - each refusal's `denied` record in the journal with rule `evidence.buffer_full`;
    - after the sink comes back, the sink holds exactly 1 … head (nothing accepted dropped) and calls run again.
  - **D9-2's other causes:** under 64 MiB free (`journal.disk_low`, its line, its record); a failed write (`journal.failed`, counted once per refusal, one line); a stalled `fsync` past a 100 ms durable wait ("disk too slow").
  - **D9-3:** at the limit the watch branch dispatches 5 calls with no `authorized` record, counts them as `unrecorded`, and logs the watch line. Once the sink is back, exactly one `gap` record, `cause: 'unrecorded'`, `gapCount` 5 (≥ the 5 calls), `gapRecords` 1. No second gap after later calls.
  - **D9-4:** a pending hold; at the limit, `handle.approvals.decide` answers `journal_unavailable`. The route answers `503 {"error":"journal_unavailable"}`, a dead-letter action 503, and the hold stays pending. After the sink is back, the decision goes through.
  - **Units:** the reserve's classification table; `buffer.commit` (refused, admitted, timeout, failure); the meter (order, forward-only, compaction); `statfs` pacing and an unreadable reading; the log's pacing per cause; the verdict's counting; the gap write's conditions and failures; `guardApprovals`; the pipeline's question on the direct path, before stage 9 and before stage 8, enforce and watch, and never for a call refused earlier.
- **`test/multi-copy/d9-faults.multi.ts`** (2 tests, `npm run test:multi`):
  - **T-D1 (RLIMIT_FSIZE):** the child runs under `bash -c 'ulimit -f 96 && exec node …'` with a `SIGXFSZ` handler. Calls run until a write fails (`EFBIG`); the failing call and 5 more are refused with the generic refusal, with no effect after the failing write; the journal is `failed`, `atLimit` true, `refusedD9` ≥ 6. After a restart without the limit, the torn batch's `gap` is recorded; the rolling-cap usage and the `authorized` records equal the calls that ran; a call runs again and counts.
  - **T-D1 (full volume):** on a 32 MiB ext4 at `/mnt/mcpack-d9`. With the real 64 MiB reserve, every call is refused with `journal.disk_low` and its refusal recorded. With the reserve set to 0 (internal), calls run, the volume is filled, the first refusal comes from `ENOSPC`, and nothing runs after. After a restart, the usage counts only what ran. Skipped elsewhere, with the reason printed. **Validated locally** on a temporary loop mount made the way the CI step makes it (removed afterwards): both cases passed 3 times.

**Changed expectations outside `files_modified`** (3 files; approved by the CTO, committed as `bf676b2`):
- `test/serve.test.ts`, `test/wrap.test.ts`: the accepted-key lists gain `"evidence"`. §6.1's `evidence` key forces it: `CONFIG_KEYS` has to list every `MCPackConfig` key (11 tests).
- `test/approver-api.test.ts` CN-2: `journal_unavailable: 503` in the pinned status table. Without it `typecheck:test` fails: the table is typed `Record<DeadLetterRefusal, number>`. Also, for that one reason, the body is §11.2's `{ error: 'journal_unavailable' }` instead of the queue's answer (2 tests).

## Gates (Node 22.23.3, on the merged tree with the three-file patch applied; after the CTO review: "CTO review" below)

| Gate | Result |
|---|---|
| Plan verify command, Task 1 (run whole) | **exit 0** |
| Plan verify command, Task 2 (run whole) | **exit 0** |
| `npm run test:coverage` | 84 files, **3,762 tests**, **99.85% statements (11,533 / 11,550)**. Base after the 19-07 coverage follow-up: 99.82% (10,461 / 10,479). The 17 uncovered statements are all from before 19-09 (the base had 18; one was a removed getter); `src/evidence/*` is at 100% |
| oidc `test:coverage` | 416 passed, 100% (581 / 581), unchanged |
| `npm run test:multi` | 2 files, 6 passed, 1 skipped (the full volume, locally), 18 s |
| `typecheck`, `typecheck:test`, `build` | pass |
| `npm run check:invisible` | 496 files clean; a code-point scan of every touched file finds only visible characters |
| `cmp README.md docs/docs.md` | equal |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats of 1,000 calls per class) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (numbers below) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| Workflow | `ci.yml` parses (python yaml); actionlint (docker `rhysd/actionlint`) clean |
| Privacy grep (tracked files and commit messages), absolute paths | no hits |

**Flaky tests outside my files, under full-suite load.** Two tests failed in some full runs and passed every run on their own. Neither file is in this plan; proposed fixes:
- **`test/file-store.test.ts`, "a batch that fails at the flush reruns stages 6 to 9"** (19-07): failed in 2 of 10 full runs, passed 6 of 6 alone.
  - Cause: `notAfter: started.gate.now() + 1`, a 1 ms margin. The gate clock is `Date.now()`-based, so the batch is refused at queue time whenever the millisecond ticks inside `commitQueued`'s synchronous checks.
  - Knock-on: the assertion then throws before the test opens its `fsync` latch, so the cleanup hook times out on the blocked flush.
  - Fix: a margin of tens of milliseconds, with the latch held past it.
- **`test/check-invisible-chars.test.ts`, "refuses all 260 variation selectors …"** (merged from the phase branch): failed in 2 of 10 full runs, passed 4 of 4 alone.
  - Cause: stderr came back cut after 171 hit lines, without the summary. The script writes its hits with `console.error` and then calls `process.exit(1)`, which can drop output still queued on the pipe.
  - Fix: `process.exitCode = 1` and return, instead of `process.exit(1)`.

## Per-call cost (A/B against the base)

**On a call's path** nothing new waits.
- With a journal, each gated call adds `buffer.verdict()` (a few comparisons; `statfs` at most once a second, never awaited) and one promise hop in `buffer.commit`.
- Without a journal (the in-memory path) the only change is `hooks.journal?.()`, which is undefined.

**Off the call's path**, on the same event loop and disk:
- **The drain's reads:** reading the journal back costs about **50 µs of CPU per no-plan call** (measured: `readAfter` over 960 calls' records, 47–54 ms CPU). Each frame is decoded with full validation: UTF-8, JSON, duplicate keys, a canonical re-serialisation and the shape. Plan-gated calls write more records and cost more.
- **The sink's writes:** one write and `fsync` a second.

**Through the file store** (a scratch script, not committed: one person, plan-gated `pay` and no-plan `ping`; 300 sequential calls, then 40 bursts of 32; base `dist/` at the phase branch vs this branch, alternating; ms, p50 / p99):

| Run | plan N=1 | plan N=32 | no plan N=1 | no plan N=32 | `flushP99Ms` |
|---|---|---|---|---|---|
| base | 5.51 / 7.58–7.89 | 16.61–17.08 / 20.10–21.01 | 5.50–5.51 / 7.82–8.91 | 8.80–9.57 / 10.98–12.29 | 9.2–10.1 |
| branch | 5.51–5.53 / 7.95–8.73 | 16.57–17.04 / 22.47–23.21 | 5.50 / 7.78–8.77 | 8.74–9.60 / 12.75–16.97 | 9.8–10.2 |

- **p50s are unchanged.** p99 rises about 0.4–1 ms at N=1 plan-gated and about 1.5–3 ms at N=32. Over six pairs (the earlier post-pacing set included), plan-gated N=32 p99 had a median of about 21.5 ms on the base and 23 ms on the branch. The board's Q4 line here is about 34 ms (19-07).
- **Before pacing**, with a sink write after every 100 ms coalesce, N=1 p99 was about 2 ms higher and `flushP99Ms` about 1 ms higher: the sink's `fsync` was meeting the journal's group commit. Pacing to one write a second brought that down.
- **What's left** is mostly the read-back decode. A trusted read path for the drain would cut it: the journal's own durable frames don't need re-validating. That path is in the file store (19-08's file); carried to 19-08 and 19-16.

**The quick harness** (`latency-v2 --gated --quick`, the test memory store, no journal; n=1, not judged), alternating with the phase branch's tip:
- base Gp′ − B1′ N=1 0.27, 0.32, 0.27 ms; N=32 23.0, 24.6, 23.4 ms;
- branch N=1 0.41, 0.39, 0.36 ms; N=32 22.7, 28.9, 22.2 ms.

They overlap at this n; my code isn't on this path.

## Deviations and choices for the CTO

1. **Three test files outside `files_modified`** need the expectation changes above, all forced by the plan (`config.evidence`; `'journal_unavailable'` and §11.2's body). Approved by the CTO and committed (`bf676b2`).
2. **§11.2's body against Phase 18's refusal convention.** §10 makes `journal_unavailable` a refusal value; §11.2 pins the wire text `503 {"error":"journal_unavailable"}`. Both signed texts are followed:
   - the queue (`handle.approvals`) answers `{ ok: false, reason: 'journal_unavailable' }`;
   - the HTTP route answers §11.2's fixed body.

   Consequence: `createApproverClient` reported it as `http_error` (status 503), since `'journal_unavailable'` wasn't in its error list. **Resolved in the CTO review (item 2):** the client now answers that 503 as the refusal, and connectors retry it.
3. **What the reserve takes.** The plan says refusals and `gap` records. Built: everything except an ordinary batch, one that writes a record letting a call run or holding it. That adds:
   - `completed` and `uncertain`: a call that already ran must not lose its outcome;
   - `expired`, which closes a hold;
   - gate records (`clock`);
   - batches of state alone, without which the drain's acknowledgement could never shrink the buffer.

   None of these grows with new decisions under D9.
4. **New rule IDs and the count.**
   - `evidence.buffer_full` and `journal.disk_low` name D9 refusals in `denied` records; `journal.failed` is 19-07's.
   - A would-be hold is refused at stage 8.
   - `refusedD9` adds the buffer's count in `serve.ts`, because `D9_RULES` is in `reserve.ts` and the counter in `gate.ts`, neither in my files.
   - The store-level backstop (`evidence_unavailable`, only on a race between the pipeline's question and the commit) shows as `quota.store_refused` or `plan.store_refused`.
   - Carry: add both rules and the backstop's code to `D9_RULES`, then drop the `serve.ts` addition.
5. **§11.2's line, as built:** once a minute **per cause**, not once overall. Plus a fourth cause, `disk nearly full` (§11.2 lists three, but the 64 MiB reserve is its own case), and the watch branch's variant, `calls continue unrecorded`. These are [DOCUMENTED] additions.
6. **`atLimit`** is true while ordinary batches are refused (buffer, disk or failed), not after a single durable timeout. A slow disk shows in `journal.durableTimeouts` and the log.
7. **`journal_unavailable` only when nothing was written.** That covers the buffer, the disk and a failed journal. A decision whose durable wait timed out keeps the queue's 503 `unavailable`, because it may still land and the hold may not stay pending. A D9 answer comes before the queue validates anything: under D9 a malformed decision gets 503, not 400, and an unknown hold 503, not 404, which leaks nothing. A D9 503 is not recorded as a refused approval attempt.
8. **Two durable waits kept** (19-07 deviation 12). A slow-disk refusal waits for its reservation, then for its own `denied` record, up to twice `durableWaitTimeoutMs`: Q2 (a) records every refusal before answering. Documented in `docs/evidence.md`. The §11.2 line is now emitted (19-07 carry).
9. **`sinkTimeoutMs` range 100–600,000** (§6.1 gives none), and `config.evidence` without a journal refused (`EVIDENCE_NEEDS_JOURNAL`). These and the `config.evidence.*` texts are new [DOCUMENTED] messages.
10. **The drain's timings:** a 100 ms coalesce after a commit, a 1 s poll, backoff 100 ms to 5 s, and at most one sink write a second unless 512 KiB waits (the latency trade above). Evidence reaches the sink within about a second.
11. **The buffer trails the journal** by up to the drain's next read (about 100 ms plus the read). A burst in that time can take it past the soft threshold into the reserve; nothing is dropped.
12. **A failed `statfs` at startup refuses startup**, because the first free-space reading is awaited so D9 is known before the first call. Later failures keep the last reading.
13. **Withdrawn in the CTO review (item 7):** the forwarding store's `open` and `close` had been removed by a typed assertion; they are kept and covered by a test instead. Only `JournalSetup.probe` is removed.
14. **The watch branch charges no quota.** It dispatches with no reservation, as well as no record; a would-be hold is dispatched too. It is internal (`evidenceIo.watch`) until Phase 21.
15. **The file sink's checkpoint store already does ADR-004's compare-and-append**, because a blind append "doesn't count" (ADR-004 decision 7). 19-13 owns the gate's side and may refine it.
16. **A batch that doesn't continue what the file sink holds starts a new file rather than being refused**, so a hand-removed file never blocks the gate. The break shows in the file names and in `verifyEvidenceChain`.
17. **T-D1's completion:** the failing write may carry the last call's `completed` record (written after it ran, `durable: false`). After the restart that call has its `authorized` record and its usage counted, but no completion. The test allows `ran` or `ran − 1` completions; usage and `authorized` must equal `ran`.
18. **The refusal flood** (19-05 carry): no change. Documented: refusals still fill the buffer under D9, into the reserve and then the disk, until the journal fails.
19. **Exports beyond §10's list:** `EvidenceChainOptions`, `EvidenceChainResult` and `EvidenceChainProblem` (19-04 carry: they become [PUBLIC, STABLE] with `verifyEvidenceChain`). `Outcome` was already exported (the risk engine's, the same union).

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-07's items 44–52 (19-10's 44–49 collide within that range; renumber at the phase gate).

- **53. ADR-004 `EvidenceSink`, as built:** batches of at most 1 MiB, in `evidenceSeq` order, contiguous after the recorded position. A write that throws, rejects, times out (`sinkTimeoutMs`, the signal aborted) or acknowledges nothing new is a failure, retried with backoff. An acknowledgement never moves back and counts at most to the batch's last record. (Item 22 covers `ackedThroughSeq` as an `evidenceSeq`.)
- **54. ADR-001 §4.4 "drain", as built:**
  - the position `mcpack/sink` = `{ v, evidenceSeq, seq }`, one per deployment, compare-and-set, `durable: false` (a lost position is a replay);
  - the records leave the buffer once the position is recorded;
  - the drain measures the buffer as it reads;
  - sink writes are paced to one a second unless half a batch waits.
- **55. ADR-001 §4.6 "reserved space" / D-19-25, as built:**
  - the buffer's measure is each unacknowledged record's canonical JSON bytes;
  - an ordinary batch writes a record that lets a call run or holds it (`authorized`, `held`; `plan`, `approval`, `dead_letter` with `allow` or `hold`);
  - the reserve takes everything else.
- **56. D9 in enforce mode, as built:**
  - the pipeline asks once, before stage 8 or 9;
  - rules `evidence.buffer_full`, `journal.disk_low` and `journal.failed`, all counted in `decisions.refusedD9`;
  - `evidence.atLimit` means ordinary batches are refused now.
- **57. 19-FORMAT-DRAFT §11.2, the operator line:** once a minute per cause, and a fourth cause, `disk nearly full`.
- **58. 19-FORMAT-DRAFT §10/§11.2, `journal_unavailable`:** in process, a refusal value; over HTTP, `503 {"error":"journal_unavailable"}`. Only when nothing was read or written (buffer, disk, failed journal); a durable timeout keeps 503 `unavailable`.
- **59. 19-FORMAT-DRAFT §6.1:** `sinkTimeoutMs` 100–600,000; `evidence` needs `journal`.
- **60. 19-FORMAT-DRAFT §6.3, `fileEvidenceSink`, as built:**
  - canonical JSON lines; a file fsynced before the next starts; the directory fsynced on create; files 0600;
  - a torn last line cut at open; a non-continuing batch starts a new file;
  - `checkpoints.jsonl` with ADR-004's compare-and-append.
- **61. 19-FORMAT-DRAFT §8 `evidence`, the sources:**
  - `headEvidenceSeq` is the drain's read position;
  - `gapRecords` counts this copy's (a startup torn-tail gap, the watch branch's);
  - `unrecorded` is the watch branch's;
  - `checkpoints`, `checkpointFailures` and `lastCheckpointSeq` are 0 and null until 19-13.
- **62. D9's watch branch (D-19-25), as built, for Phase 21:**
  - a call that would run or be held is dispatched with no reservation and no record;
  - one `gap` (`cause: 'unrecorded'`, `gapCount` = those calls since the last gap, a lower bound) once ordinary batches can be written again.

## Public API added

- `MCPackConfig.evidence?: EvidenceConfig` and the type `EvidenceConfig` (§6.1).
- `fileEvidenceSink` and `FileEvidenceSinkOptions` (§6.3).
- `verifyEvidenceChain`, `EvidenceChainOptions`, `EvidenceChainResult`, `EvidenceChainProblem` (§10; 19-04).
- Types:
  - `EvidenceSink`, `CheckpointStore`, `Checkpoint`;
  - `EvidenceRecord`, `CallerEvidenceRecord`, `GateEvidenceRecord`, `EvidencePhase`;
  - `Facts`, `TruncatedFact`, `ApprovalEvidence`, `ClockEvidence`, `EvidenceProfile`;
  - `HashSetting`, `HashAlg`, `Digest`, `KeyedDigest`.
- `ApprovalRefusal` and `DeadLetterRefusal` gain `'journal_unavailable'`.
- Behaviour:
  - with a journal, `metrics().evidence` is non-null;
  - evidence files under `<journal.dir>/evidence` by default;
  - D9 refusals, the §11.2 line, the approver API's 503.
- **Internal only:**
  - `EvidenceBuffer`, `isOrdinaryBatch`, `guardApprovals`, `D9_CAUSE_RULES`;
  - the drain;
  - `createFileEvidenceSink` and `FileSinkIo`; `readEvidenceConfig`;
  - `PipelineHooks.journal`; `JournalSetup.evidence`; `assemble`'s `evidenceIo`.

## Carry items

**19-08 (merges after this plan; rebases `src/serve.ts` and `ci.yml`):**
- **My `serve.ts` sections:**
  - the evidence imports, `EvidenceIo` and `JournalSetup.evidence`;
  - in `assemble`, the evidence block after the journal requirement; `journalSlotStore(slot, clock, buffer)`, whose commits go through `buffer.commit`; `createGate`'s `hooks`; `approvals`; and the `decisions` provider;
  - the `JournalSlot` fields; `closeJournal` (drain and sink first); `openJournal`'s `slot.fileOps` and `startupGap`;
  - `startEvidence` and its call in `startAssembled`.
- **`ci.yml`:** one step, "Loop-mounted 32 MiB ext4 …", before "Multi-process journal tests".
- **Catch-up:** the drain reads other copies' evidence through `readAfter`, so the buffer is the deployment's.
- **`readAfter` decodes every frame with full validation**, about 50 µs of CPU per no-plan call in the drain. A trusted read of the journal's own durable frames would cut it (with 19-16).

**19-12 (duties):** `createEvidenceDrain` is per copy. As a duty it needs the epoch to fence the `mcpack/sink` compare-and-set, plus `metrics().duties.drain`.

**19-13 (checkpoints):**
- `journal.evidence.config.checkpointIntervalMs` is resolved, and the §8 checkpoint fields are placeholders in `EvidenceBuffer.metrics()`.
- The startup compare goes before `drain.start()` (which reads the position and then sends).
- The file sink's `checkpoints` already does the compare-and-append.

**19-15 (compaction):** never drop evidence after `mcpack/sink`'s position: it is the buffer. The position's `seq` continues across compaction.

**19-16 (latency):** the drain's background cost above (p99 +1.5–3 ms at N=32 here, p50 unchanged). The quick harness has no journal, so the drain is outside it; the file-store scratch method is described above.

**19-18 (docs, CHANGELOG):**
- `docs/evidence.md` in the `mkdocs.yml` nav (not in my files);
- upgrade notes: `config.evidence`, the default evidence directory, D9 refusals, `journal_unavailable`, the operator line.

**Others:**
- **`src/pipeline/reserve.ts`:** add `evidence.buffer_full`, `journal.disk_low` and the backstop's `evidence_unavailable` to `D9_RULES` (the gate counts them), then remove `serve.ts`'s `refusedD9` addition.
- **The two flaky tests above:** fixed. The cascade test's margin is in this branch (`545bae8`, CTO review item 8); the checker's exit code was fixed on the phase branch (f7dd486).
- **Phase 21 (watch mode):** the watch branch becomes the mode. Decide whether watch charges quotas (here it doesn't).

## What the CTO must decide

All decided in the CTO review below.


1. Approve and commit the three-file expectation patch (deviation 1).
2. §11.2's HTTP body against the refusal convention, and the approver client's handling (deviation 2).
3. Accept the reserve's scope (deviation 3), the new rule IDs and the interim count in `serve.ts` (deviation 4), the per-cause log line (deviation 5), and `journal_unavailable`'s scope (deviation 7).
4. Accept the per-call cost: p50 unchanged, p99 +0.4–1 ms at N=1 and +1.5–3 ms at N=32 plan-gated, from background work. Or ask for more (a trusted read path in 19-08; a longer send interval).
5. The forwarding store's typed assertion (deviation 13), or keep and test `open`/`close`.
6. Who fixes the two flaky tests outside this plan.

## CTO review (2026-12-09)

**Approved or accepted:**
1. **The three forced test edits** (`test/serve.test.ts`, `test/wrap.test.ts`, `test/approver-api.test.ts` CN-2): committed as one commit, `bf676b2`.
3. **What D9 lets through** (deviation 3): completions, expiries, gate records and state-only writes, beside refusals and `gap` records.
4. **The rule names and the count from `serve.ts`** (deviation 4). Carried: move them to `D9_RULES` (`reserve.ts`) and the gate's counter (`gate.ts`), then drop the `serve.ts` addition.
5. **The log line once a minute per cause, plus "disk nearly full"** (deviation 5): a [DOCUMENTED] addition.
6. **The p99 increase.** The cheaper read path for the drain is carried to 19-08.

**Follow-ups, done:**
- **(2) Approval connectors retry `journal_unavailable`** (`559631e`, `5e04845`; `src/approver/client.ts` and `src/approver/connector.ts` edited for this only).
  - The client's `decide` and `act` answer D9's fixed 503 `{"error":"journal_unavailable"}` as the refusal it stands for, `{ ok: false, reason: 'journal_unavailable' }`, never a generic `http_error`. So a connector's `ctx.decide` sees the same answer as `handle.approvals`, and no new `ApproverClientErrorCode` was needed.
  - The connector's `RETRYABLE` includes it, as `clock_unavailable`.
  - Test (`test/approval-connector.test.ts`, beside the `clock_unavailable` one), end to end over HTTP against a stand-in API answering §11.2's body:
    - `decide` and `act` answer the refusal;
    - the delivery is answered 500;
    - the sender's retry presents the hold again, and it is approved once;
    - a later redelivery decides nothing again.
- **(7) `open` and `close` kept** (`0c7d6e4`, `6982250`). The forwarding store satisfies `StateStore` as it is, with no assertion. `journalSlotStore` and its `JournalSlot` type are exported for tests only. A test covers it: refused before the journal opens; then `open`, `get`, `scan`, `close` and `commit` forwarded, the commit through D9. Only `JournalSetup.probe` (unused, no cast needed) stays removed. Deviation 13 is withdrawn.
- **(8) The cascade test's `notAfter`** (`545bae8`, in `test/file-store.test.ts`). The margin is 250 ms instead of 1 ms, and the test holds the flush until the gate's time has passed `notAfter`. It still checks the same things: the batch is accepted when queued and refused at append with `notAfter`, and the call behind it reruns stages 6–9 and runs once. 5 of 5 under coverage alone, and green in the gate runs below. The `check-invisible-chars` flake was fixed on the phase branch (f7dd486, merged as `0b4bb0c`).
- **Merged:** `feat/19-sealed-journal` at f7dd486, a normal merge commit (`0b4bb0c`).
- **`.scratch/` deleted;** no commit on any branch ever contained it.
- **`docs/evidence.md`:** the client's answer and the connectors' retry (`df6c21c`).

**Gates after the review** (Node 22.23.3; one chain, every command joined with `&&`, **exit 0**):

| Gate | Result |
|---|---|
| Plan verify command, Task 1 (whole) | exit 0 |
| Plan verify command, Task 2 (whole) | exit 0 |
| `npm run test:coverage` (in both) | 84 files, **3,766 tests**, **99.85% statements (11,537 / 11,554)**; the 17 uncovered statements are all from before 19-09 |
| `npm run test:multi` | 2 files, 6 passed, 1 skipped (the full volume, locally) |
| oidc `test:coverage` | 416 passed, 100% (581 / 581) |
| `npm run check:invisible` | 497 files clean |
| `cmp README.md docs/docs.md` | equal |
| `npx tsx test/harness/ph2-timing.ts` | PASS |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (Gp′ − B1′ N=1 0.23 ms, N=32 24.7 ms; G0′ − B1′ N=1 0.03 ms, N=32 2.19 ms; n=1, not judged) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| Privacy grep (tracked files and commit messages), absolute paths | no hits |
