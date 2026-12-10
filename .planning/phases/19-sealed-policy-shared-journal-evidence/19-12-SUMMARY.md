---
phase: 19-sealed-policy-shared-journal-evidence
plan: 12
status: complete, CTO-reviewed 2026-12-09 (see "CTO decisions"); merged with `feat/19-sealed-journal` at fb27975; the timing audit's startup race fixed; every gate passed in one chain at `8044b60`; FL-3 per the board's D-19-46 (passed 8 of 8 full runs); two 19-08 fault tests failed once each under 19-15's load (reported). Not pushed
requirements: [R-20]
---
# 19-12 Summary: single duties across copies

Five jobs now run in one copy of a deployment at a time: the approver listener, hold-event delivery, the evidence drain (with its checkpoints), the expiry sweep and compaction. Each has a duty lock, a heartbeat file touched every second and an epoch in state. A copy that gets the lock writes the next epoch and starts the work. When the lock is held but its heartbeat is over 15 s old, another copy takes over by epoch, and gets the lock once the paused copy lets it go. Holders catch up every 5 s and give a duty up on a newer epoch. Work they commit carries the epoch record's version, so a copy that lost the duty can't commit as its holder.

Claude Desktop's two instances now share one approver socket. `createApproverListener()` resolves in every copy and one copy listens (`active`). The default socket is the deployment's (§6.4), and `mcpack-approve --journal` finds it. An approval through either copy works for a hold made in either. Hold-event delivery tails the journal instead of scanning the outbox. Approver reads, check-backs and `search_tools` catch up first, and a copy superseded by a higher generation refuses them and gives up its duties.

R-20 (single duties); ADR-001 §4.7 items 2, 8 and 10, §7 T-M2, T-M6, T-M10; ADR-003 §5.8 FL-3; ADR-004 decisions 10 ("Several copies") and 11; D-19-21, D-19-22, D-19-23; carry C1, C2, C3, C8, C12 (FL-3); the 19-08, 19-09 and 19-13 carry lines for 19-12; TM-57, RT-12, RT-15, TM-62.

## Commits (branch `feature/19-12-duties`, from `feat/19-sealed-journal` at 1c2c43a; merged with it at fb27975)

| Commit | What |
|---|---|
| `93aa2ff` feat | `src/journal/duties.ts`: duty locks, heartbeats, epochs, takeover, fences |
| `b2bc088` feat | delivery's journal tail, fence, `suspend`, `outboxRetention`; the drain as a duty; the sweep gated by its duty; authority reads in the gate |
| `ec2da1d` feat | the approver listener as a duty; the §6.4 socket rule; `mcpack-approve --journal`; `MCPackApproverListener.active` |
| `c26eef5` feat | `serve.ts`: the duties wired into the assembly |
| `27f333b` test | `test/duties.test.ts` (DU-1, DU-2, DU-3, DU-5 and the rest in process); 19-08's T-M5 read expectation |
| `2d78328` test | four multi-copy suites; `copy-runner.ts` additions |
| `f229b8d` docs | `docs/approvals.md` |
| `be66e3d` fix | the drain catches up on standby only (a cascade test in `file-store.test.ts` failed once with every copy catching up); startup's extend tries the drain lock once (it waited 2 s beside a running copy); 19-08's T-M5 catches B up before its last call |
| `f26f73a` test | the copy runner's `approve` op asks a draining copy for its decision (19-08's T-M5 upgrade read the hold first, which a draining copy now refuses) |
| `c9216f7` docs | this summary, first version |
| `77cb62d` test | FL-3 to the CTO's line: two copies, 2 × unloaded p99 + 1 × fsync_p99; one copy, 2×; 200 decisions per phase |
| `52c7951` docs | `docs/evidence.md` "Several copies": a stopped drain holder delays the local file sink |
| `e0cb8c0` docs | this summary with the CTO decisions |
| `c1b1b1e` docs | FL-3's sample-size disclosure; the one-copy watch item |
| `3bd1b90` merge | `feat/19-sealed-journal` at fb27975 (the timing-test fixes, 19-14), `--no-ff`; conflicts in `serve.ts`, `catch-up.test.ts` and `copy-runner.ts`, both sides kept |
| `ede1282` fix | a starting copy reads the sink position once, for its buffer and its drain (the timing audit's startup race), and its test |
| `8044b60` test | the race test's free space: `2 ** 40`, not `1 << 40` (a 32-bit shift, 256 bytes, which D9's disk reserve refused) |
| `2df44fc` docs | this summary after the merge (committed with a placeholder and without the gates: an edit script failed) |
| `7e352d1` docs | the summary's gates after the merge, and the status |
| `e21cf98` test | FL-3 noise control: alone after the other suites (`vitest.multi.config.ts` projects), phases interleaved ABBA 4 × 50 |
| `8c28c3b` docs | the summary: FL-3's noise control and its 8 full runs; the one-copy line back with the CTO |
| `e160db4` test | FL-3 to the board's D-19-46: completion, none over 2,000 ms, p99 under 250 ms; the ratio reported |
| (this) docs | the summary: FL-3 rewritten around D-19-46, the earlier disclosures kept, the carry to Phase 20/22 |

## What was built

**`src/journal/duties.ts`** (new)
- **Five duties**, in `metrics().duties` order: `listener`, `events`, `drain`, `sweep`, `compaction`. Each uses the lock module's `duty-<name>` lock, the heartbeat file `duties/<name>.hb` and the state key `mcpack/duty/<name>` **[INTERNAL]**: `{ v: 0, epoch, writer, at }`, plus `socket` for the listener.
- **Timings** (§6.1, not configurable): heartbeat 1 s (`utimes`, never `fsync`ed), liveness 15 s, retry 5 s. Tests inject them, with the heartbeat I/O and the wall clock.
- **Acquisition:** `tryExclusive`, catch up, then write the next epoch by compare-and-set. If the compare-and-set fails, the lock is released again. The heartbeat is touched before the epoch is written, so a copy looking at it then sees a live holder.
- **Takeover:** the lock is busy and the heartbeat is over 15 s old. The copy reads the epoch record **before** it looks at the heartbeat, then writes against that record's version, so of two copies taking over at once only one wins. A takeover holder runs without the lock and tries it at every heartbeat.
- **Losing a duty:** every retry interval a holder catches up and reads the epoch. That is 19-08's carry ("duty holders poll"): an idle holder also notices a higher generation. On a newer epoch it stops the work, then releases the lock. A journal in the failed state gives every duty up and takes none.
- **Clean stop:** the duty stays held while its work stops, so the last steps are the holder's (the drain's shutdown checkpoint). The heartbeat is then set back to the epoch start, so a standby doesn't wait 15 s behind a lock a paused copy holds. A lost duty doesn't touch the heartbeat: it is the new holder's.
- **The fence:** `DutyHandle.fence()` returns `{ 'mcpack/duty/<name>': version }` for a commit's `expect`, or null when the duty isn't held.
- `resign()` (a higher generation started) stops every duty and takes none again. `unregister()` releases one duty (the listener's `close()`).

**Hold-event delivery** (`src/events/delivery.ts`; D-19-23; carry C3)
- **The tail:** with the journal, each poll catches up, then reads only the records after its position (`readAfter`, in pages of 1,024). It never scans `outbox/`, across restarts too: the position is the lowest stored one. The in-memory store (no journal) still scans, as in Phase 18. `HoldEvent.seq` is now each event's own journal seq, so one batch's events no longer share a seq.
- **The fence:** position commits carry the events duty's fence. Without the duty, no position is stored (counted in `cursorFailures`).
- **`suspend()`:** this copy lost the duty. Timers stop, deliveries in flight are aborted and queues dropped. The next `start()` reads the stored positions again. Counters persist.
- **`outboxRetention(store, names)`**, for 19-15's compaction: the lowest position the configured subscribers acknowledged. Subscribers no longer configured are ignored. The backlog bound (events outside a subscriber's bounded backlog) needs each event's scope, which compaction reads with the hold records it keeps; it is 19-15's to apply.

**The evidence drain** (`src/evidence/drain.ts`; the 19-09 carry)
- **Every copy keeps its meter.** It measures the evidence it reads into its own D9 buffer. On standby, each poll (once a second) catches up and adopts the position the holder recorded, so each copy's buffer is the deployment's and D9 refuses alike everywhere. The sender catches up through its own writes and its duty's retry (every 5 s). A lone copy's flushes are as before 19-12, because a catch-up in progress holds back the start of a flush.
- **Only the holder sends**, with the fence in the `mcpack/sink` compare-and-set. `dutyStarted()` rereads the stored position, and `dutyStopped()` aborts a write in flight.
- **`writeNeedsLock` and `beforeSending`:** below.

**The sweep** (`src/gate.ts`; carry C8): the per-gate timer sweeps only in the sweep duty's holder; the other copies' ticks do nothing (DU-5). Only one copy scans and sorts the hold keys.

**Compaction:** the duty is acquired and reported like the others; its work is the `journalIo.compaction` hook, for 19-15. Default: none.

**Authority reads** (ADR-001 §4.7 items 2 and 10; RT-12; T-M10)
- **Where:** the gate's `search_tools` and check-back, through an internal `authorityRead` hook; the approver queue's `list`, `get`, `deadLetters` and `deadLetter` in `serve.ts`.
- **What they do:** each catches up first. A copy that then knows a higher generation refuses the read: the generic refusal for `search_tools` and the check-back; `SUPERSEDED_READ`, which the routes answer as 503 `unavailable`, for the approver reads. Catching up is also what starts the drain (19-08), which now resigns every duty at once.
- **Why the check-back must catch up:** it read its hold non-fresh first, so a stale hit could answer "HELD" for a hold another copy had already completed.

**The approver listener** (`src/approver/listener.ts`; D-19-22; §6.4; carry C1, C2)
- **Two modes, one request handler:** `startApproverListener` (no journal) is Phase 18's, unchanged, plus `active` (true until `close()`). `startApproverListenerDuty` is the duty mode.
- **Duty mode:** it validates the options, the socket directory (0700) and the developer token as before, registers the listener duty and resolves at once. It binds only while it holds the duty.
- **Binding:** a file at the path gets a health request (`GET /v1/health`; any HTTP answer means alive). A connection refused means a leftover, which is replaced. No answer within 2 s means a paused holder, which is replaced only because the duty was taken (the liveness timeout passed). A live socket is left alone and retried at the next heartbeat. Anything else at the path is logged once and left alone.
- **Temp name, then rename:** the holder listens on a temporary name in the same 0700 directory and renames it into place. Node removes a Unix socket's own path when its server closes, so an old holder closing late never removes the new holder's socket. Every heartbeat the holder checks that the path is still its inode, and binds again if not.
- **The socket rule** (§6.4): `journalApproverSocketPath(dir, deploymentId, env)`.
- **One listener per copy** with a journal (`ONE_APPROVER_LISTENER`).

**`mcpack-approve --journal <dir>`** (`src/approver/cli.ts`)
- When `<dir>/approver/approver.sock` fits 103 bytes, that path.
- Otherwise the journal doesn't name the deployment, so the CLI reads the socket path the listener duty recorded in `mcpack/duty/listener` from the journal's complete batches (`inspectJournal`, read-only). With none recorded, it exits 1.
- `--journal` with `--socket` or `--url` is a usage error. Phase 18's `--socket`/`--url` text is unchanged.

**`src/serve.ts`** (small, in functions of its own; nothing near the startup clock)
- **`startDuties`** starts this copy's duties after evidence and hold events exist: the drain with its checkpoints, the sweep, hold events when configured, and compaction's hook. A lone copy holds them all when `startAssembled` resolves. It registers §8 `duties`.
- **`startApproverDuty`** registers the listener duty and §8 `approverListener`.
- **`closeJournal`** stops the duties first.
- **`startDrain`** resigns the duties first.
- **The approver queue's reads** go through `authorityRead`.
- **`JournalSetup.duties()`** is a seam for tests.

**Checkpoints and the reference file sink** (the 19-13 carry; deviation 3)
- **`fencedCheckpoints`:** the checkpointer appends only while this copy holds the drain duty, and to a `local` store (`checkpoints.jsonl`) only with the duty's lock. Appends in flight are tracked, and the duty is released only once they settled. A paused holder keeps its lock, so no two processes ever append to one local store.
- **Startup's extend** runs only under the drain duty's lock (`extendAsDrainHolder`, one try, no wait). When another copy holds the duty, its holder keeps the store and this copy uses the latest it read.
- **The reference file sink** is wrapped (`reopeningFileSink`) and reopened each time this copy starts sending, since it keeps its highest `evidenceSeq` in memory. Its writes also need the drain lock (`writeNeedsLock`). Configured sinks keep the ADR's rule (idempotent by `evidenceSeq`; the duty suffices).

## Tests

**In process: `test/duties.test.ts`** (24 tests)
- **DU-1:** one holder per duty; the epoch rises on acquisition and on takeover; the lost holder releases, and the taker gets the lock at a heartbeat; nobody takes over within the liveness timeout.
- **DU-2:** a resumed holder's fenced commit is refused; its retry sees the newer epoch, stops (`lost`) and releases; the heartbeat stays the new holder's.
- **Takeover races, failures and lifecycle:** two takeovers at once (one compare-and-set wins); a failed journal; an unusable lock file; failed heartbeats; a failing work; register, unregister, resign and stop; a claim ending after stop; `nodeHeartbeatIo` on real files.
- **DU-3:** a real file store; a restart resumes at the stored position; `scan('outbox/')` is never called; `outboxRetention`. Also suspend and resume, a missing fence, paging, and malformed events.
- **The drain as a duty:** standby measuring and adopting; sends under the fence; a file sink waits for the lock, then reopens; a write aborted when the duty moves; a fence that is gone.
- **The checkpoint fence:** no duty, takeover without the lock (remote allowed, local not), tracking of appends in flight.
- **The listener duty:** the §6.4 rule; the probe (refused, alive, silent); standby; a leftover replaced; a removed file rebound; a live socket waited for; a foreign file logged once; replaced by another copy's socket; an unusable directory; an unwritable directory; TCP.
- **`mcpack-approve --journal`.**
- **Served copies:** DU-5; authority reads (another copy's hold seen at once; a superseded copy refuses all four reads and resigns); the listener handover and one listener per copy; hold events through the journal; the startup extend skipped when another copy holds the drain duty.

**Changed:** `test/catch-up.test.ts`, 19-08's in-process T-M5.
- A draining copy's dead-letter reads are now refused (`SUPERSEDED_READ`), not passed through: this plan's T-M10 reads form.
- Its last step catches B up explicitly before B's call. It had relied on a catch-up in B arriving within about 300 ms, which happened to hold before 19-12.

**Real processes** (`test/multi-copy/`, `dist/`)

| Suite | Tests | Local time | What |
|---|---|---|---|
| `duties.multi.ts` | T-M6, DU-1 | ~35 s | A holds every duty and is killed: B takes them at its next retry (lock freed). C starts; B is `SIGSTOP`ped while quiet: C takes every duty over by epoch within liveness + retry and rebinds the socket over B's silent one. `SIGCONT`: B gives everything up within a retry interval; C gets the locks at a heartbeat. Holds through A, B, C (one via the socket while B is stopped): one run each. The sink files hold each `evidenceSeq` once, contiguous. `checkpoints.jsonl` reads as one chain. Events deduplicate by `eventId`; every hold's created, decided and completed events are delivered |
| `events.multi.ts` | DU-4 | ~9 s | Two copies; an in-process subscriber per role and a webhook to a local receiver checking with `verifyHoldWebhook`. A's webhook answer is held back, A is killed, and B redelivers from the stored position: the receiver sees `duplicates > 0`, each event accepted once. A captured delivery replayed: `replayed`; its timestamp changed: `bad_signature`. The ops-scoped subscriber hears nothing |
| `approver-duty.multi.ts` | DU-6, DU-7, T-M2, T-M10 | ~15 s | DU-6: two copies at once, one active; the holder closes and the standby is active within 7.5 s (one retry + 2.5 s slack); a probe copy killed hands over the same way. DU-7: both socket paths; `mcpack-approve --journal list` (in process) answers. T-M2: as the plan lists it. T-M10: four reads refused right after generation 2 starts; generation 2 active within 7.5 s; the old copy exits 75 |
| `flood.multi.ts` | FL-3 (two copies, one copy) | ~22 s | Below |

Every multi test has at least 30 s (T-M6 has 120 s); the liveness tests in process use injected clocks.

`test/support/copy-runner.ts` gains child ops and options (deviation 1): `metricsAll`, `listen`, `listener`, `unlisten`, `callOp`, `reads`, `decideTimed`, `floodStart`, `floodStop`; `deploymentId`, `events` (file subscribers, a webhook), `developerApprover`, `exitDelayMs`, `admission`. The existing ops and defaults are unchanged.

## FL-3 (board decision D-19-46)

**What FL-3 asserts** (D-19-46, approved by the board 2026-12-09), in both forms:
- every approver decision completes;
- none takes over 2,000 ms;
- the p99 under the flood stays under 250 ms, a human-scale limit.

**What it reports and doesn't judge:** the ratio of loaded to unloaded p99, the unloaded and loaded p50 and p99, the maximum, fsync_p99 (the deciding copy's startup probe), and the margins against 250 ms and 2,000 ms. Each run prints them (`process.stdout.write`, shown pass or fail). The 2× and 2× + fsync_p99 assertions are gone.

**Why** (D-19-46): ADR-003's 2× line, loaded p99 within twice the unloaded p99, fails by construction within one copy.
- **The mechanism:** one flush is in flight at a time (D-19-10's group commit), so a decision under the flood waits for the flood's flush in progress and then its own, while the flood keeps the event loop busy.
- **Measured:** a steady 1.8× median ratio, and 2.1–2.35× at p99 in the failing runs. CI's `journal-multi` went red.
- **Two copies add** one other copy's flush under the shared write lock (D-19-45).

**Carried:** a priority lane for approver decisions under a flood, to Phase 20 or 22. Revisit the ratio then.

**The test** (`test/multi-copy/flood.multi.ts`):
- **The flood** is `tip` past its deployment-wide rolling cap. Every flooded call is refused, and its `denied` record is durable first (Q2 (a)). Eight calls are in flight across the copies.
- **The decisions:** 200 per phase in copy A (`decideTimed`, `approvals.decide`), after 5 for warm-up. The phases are interleaved: 4 blocks of 50 each, in ABBA order.
- **It runs alone:** `vitest.multi.config.ts`'s `flood` project runs after every other multi-copy suite.
- **Two copies** also check that every hold event in the journal is delivered or counted in `missed`.

**Results under D-19-46:**

8 consecutive full `npm run test:multi` runs (all 12 files, FL-3 alone at the end; Node 22.23.3). The 19-15 engineer's heavy runs were on the machine: load average 2.5–3.4 on 8 CPUs, against about 1.5 before they started. **FL-3 passed D-19-46 in all 8, in both forms.**

| Run | Two copies: p99 / max (ratio, fsync p99) | One copy: p99 / max (ratio, fsync p99) | Other suites |
|---|---|---|---|
| 1 | 16.93 / 17.99 ms (1.76, 6.51 ms) | 16.83 / 32.94 ms (1.76, 7.45 ms) | T-M7 failed (below) |
| 2 | 18.29 / 21.28 ms (1.92, 8.43 ms) | 16.24 / 17.98 ms (1.71, 6.43 ms) | pass |
| 3 | 18.00 / 18.15 ms (1.86, 7.46 ms) | 15.33 / 24.98 ms (1.72, 9.89 ms) | pass |
| 4 | 16.83 / 19.09 ms (1.97, 6.48 ms) | 15.83 / 20.72 ms (1.48, 7.49 ms) | T-J3 failed (below) |
| 5 | 20.25 / 146.57 ms (2.37, 6.73 ms) | 16.94 / 20.69 ms (1.98, 8.68 ms) | pass |
| 6 | 17.90 / 19.32 ms (1.87, 10.98 ms) | 14.59 / 17.93 ms (1.71, 10.89 ms) | pass |
| 7 | 16.72 / 653.17 ms (1.61, 6.43 ms) | 16.16 / 80.26 ms (1.71, 6.53 ms) | pass |
| 8 | 16.79 / 17.79 ms (1.42, 6.97 ms) | 16.65 / 16.88 ms (1.72, 7.68 ms) | pass |

**Against the limits:**
- **p99 under the flood:** at most 20.25 ms, against 250 ms (a margin of 229.75 ms or more).
- **Maximum:** at most 653.17 ms (run 7, two copies, one decision), against 2,000 ms.
- **Every decision completed.**
- **The ratio (reported):** 1.42–2.37 for two copies, 1.48–1.98 for one copy.

**Two failures outside FL-3**, both in 19-08's `faults.multi.ts`, which neither this change nor 19-12 touched. They had passed in every earlier full run (four gate chains and 8 runs before this) and came up only under 19-15's concurrent load:
- **Run 4, T-J3:** the lock helper's `impersonate` batch was refused `record_invalid`, not written.
  - **Likely cause:** that helper continues the journal with a fresh gate clock (`createGateClock()`) that never sees the journal's batch times. Since 19-14 a batch whose header time is below the previous batch's is refused. That is the latent flake the timing audit fixed for the in-process side writers in `d5ef7c6`; this process-side helper wasn't part of that fix.
  - **Proposed fix**, not made (it is 19-08's test): the helper observes the recovered batches' highest time before writing, as `d5ef7c6` does.
- **Run 1, T-M7:** the holder was stopped once a lock probe in a child process found `write.lock` busy, yet the other copy's call then got the lock within its 500 ms durable wait and ran.
  - **Cause not found.** Nothing in a standby copy takes the write lock while it is idle, and the probe can't tell which process held the lock.
  - **For the timing audit, or 19-08's owner.**

**Duration:** the whole `test:multi` took 121–125 s in these runs.

### Before D-19-46: the lines FL-3 carried, and the disclosures

**The lines, in order:**
1. ADR-003's 2× in both forms.
2. CTO decision 1: two copies 2 × unloaded p99 + 1 × fsync_p99; one copy 2×.
3. D-19-46 (above).

The disclosures below stay as the record of how the test changed and why.

**Why the added term** (the CTO's reasoning): a decision in one copy waits for the other copy's flush under the shared write lock, about one fsync. D-19-45 accepted that as the cost of copies sharing the journal.

**What showed it** (two variant runs at 60 decisions, not committed):
- with the flood only in the other copy, decisions went from p50 6.2 to 13.4 ms, p99 9.4 to 23.3 ms;
- with decisions in the copy holding neither the drain nor the events duty, p99 went from 8.9 to 19.3 ms.

**Under the ADR's 2× line alone** the two-copy form failed 2 of 8 early runs (60 decisions): 18.21 against 18.20 ms, and 16.86 against 14.69 ms. Both pass the CTO's line with any fsync_p99 above 2.2 ms.

**Disclosure: the sample size was raised after seeing failures** (as T-M9's Amendment 1 was disclosed).
- **What happened:** the first 8 runs of the new test used 60 timed decisions per phase. The two-copy form passed the CTO's line 8 of 8 (ratio 1.36–2.30). The one-copy form failed 2 of 8, each time on a single decision that stalled, 205 ms and 476 ms, while that run's p50 stayed about 12 ms. Those look like the WSL2 disk stalls 19-01 recorded under heavy write volume.
- **What I did, having seen that:** I raised the count to 200 per phase. With 60 samples a nearest-rank p99 is the 60th of 60, the slowest decision, so one stall decides the run. With 200 it is the 198th of 200, a real p99, and MC-5 uses 200.
- **It is a sample-size correction, not a looser line.** Both lines then in force, the 2,000 ms starvation ceiling and the flood were unchanged. The last table below is the 8 consecutive runs after the change.
- **Approved by the CTO** (2026-12-09, follow-up to decision 1).

**Disclosure: noise control added after a 0.25 ms margin** (CTO decision, 2026-12-09).
- **What happened:** in the merged tree's full `test:multi` (`8044b60`), FL-3 ran alongside the other suites. Its one-copy form passed by 0.25 ms: 27.60 against 27.85 ms, ratio 1.98.
- **What changed, having seen that:**
  - **FL-3 runs alone.** `vitest.multi.config.ts` now has two projects. `multi` (every other suite) runs as before; `flood` (only `flood.multi.ts`) runs after it with `sequence.groupOrder`, in the same `npm run test:multi`.
  - **The phases are interleaved:** 4 blocks of 50 decisions each, in ABBA order (unloaded, loaded, loaded, unloaded, …), with 500 ms to settle after the flood starts and after it stops. A drift on the machine then falls on both phases alike, as in the board's judged method (paired, alternating order).
- **It is a noise-control change, not a looser line.** 200 decisions per phase, both lines then in force and the 2,000 ms ceiling were unchanged.
- **Results:**

8 consecutive full `npm run test:multi` runs, after the change. All 12 files, with FL-3 alone at the end; Node 22.23.3. The 19-15 engineer's runs were probably on the machine: the load average was 2.1–3.3 on 8 CPUs.

| Run | Two copies: margin (ratio, fsync p99) | One copy: margin | One copy: unloaded / loaded p99 | One copy: p99 ratio | One copy: p50 ratio |
|---|---|---|---|---|---|
| 1 | 9.24 ms (1.75, 6.47 ms) | 2.68 ms | 9.30 / 15.91 ms | 1.71 | 1.81 |
| 2 | 10.67 ms (1.89, 9.68 ms) | **−0.93 ms (fail)** | 7.51 / 15.96 ms | 2.12 | 1.80 |
| 3 | 8.38 ms (1.87, 7.04 ms) | 5.49 ms | 9.82 / 14.15 ms | 1.44 | 1.80 |
| 4 | 10.81 ms (1.88, 9.77 ms) | **−0.64 ms (fail)** | 8.47 / 17.58 ms | 2.08 | 1.81 |
| 5 | 11.42 ms (1.78, 8.57 ms) | 3.13 ms | 9.47 / 15.81 ms | 1.67 | 1.82 |
| 6 | 9.59 ms (1.79, 7.58 ms) | 2.50 ms | 9.60 / 16.69 ms | 1.74 | 1.82 |
| 7 | 21.44 ms (1.80, 19.77 ms) | 4.32 ms | 10.31 / 16.31 ms | 1.58 | 1.81 |
| 8 | 8.23 ms (1.94, 7.67 ms) | 3.88 ms | 9.98 / 16.08 ms | 1.61 | 1.82 |

**The two-copy form** (the CTO's line then) passed 8 of 8, with margins of 8.2–21.4 ms.

**The one-copy form** (ADR-003's 2× line, unchanged) **failed 2 of 8**, by 0.93 and 0.64 ms. Every other suite passed in all 8 runs.

**What the numbers say about the one-copy form:**
- **It is not noise.** The loaded median was 1.80–1.82 × the unloaded median in every run (about 11.2 against 6.2 ms). The p99 ratio moves between 1.44 and 2.12 with how tight the unloaded tail happens to be.
- **The cause:** within one copy one flush is in flight at a time (D-19-10's group commit), so a decision under the flood waits for the flood's flush in progress, then its own. That is about one fsync more, when an unloaded decision is itself about one fsync on this disk.
- **Why the noise control made it fail more:** interleaving took drift and stalls out of the unloaded phase. Its p99 fell from about 10–17 ms (the earlier runs, unloaded first) to 7.5–10.3 ms. The line, 2 × the unloaded p99, lost the room those had given it.
- **The CTO's own gate on 4dd18d1**, before this change, measured the one-copy ratio at 1.35.
- **Not widened**, per the CTO. It went back to the CTO, and the board decided D-19-46 (above).

**Duration:** the whole `test:multi` took 119–123 s in these runs, against 103 s at `8044b60` (+16–20 s). FL-3 now waits for the slowest other suite and then runs about 25 s alone; the load from 19-15's runs may account for part of it.

**8 consecutive runs at 200 decisions, before the noise control** (FL-3 file alone, phases not interleaved; WSL2 ext4, Node 22.23.3, 19-14 running alongside). Both forms passed the lines then in force in every run.

| Run | Two copies: unloaded / loaded p99 | Ratio | fsync p99 | Line | One copy: unloaded / loaded p99 | Ratio | Line (2×) |
|---|---|---|---|---|---|---|---|
| 1 | 10.43 / 19.42 ms | 1.86 | 11.95 ms | 32.80 ms | 11.75 / 16.77 ms | 1.43 | 23.50 ms |
| 2 | 11.70 / 16.80 ms | 1.44 | 14.18 ms | 37.57 ms | 11.82 / 20.05 ms | 1.70 | 23.64 ms |
| 3 | 10.91 / 15.93 ms | 1.46 | 11.58 ms | 33.40 ms | 12.26 / 21.24 ms | 1.73 | 24.52 ms |
| 4 | 12.66 / 15.07 ms | 1.19 | 14.29 ms | 39.62 ms | 16.88 / 19.65 ms | 1.16 | 33.75 ms |
| 5 | 12.72 / 17.85 ms | 1.40 | 34.89 ms | 60.33 ms | 11.91 / 20.00 ms | 1.68 | 23.83 ms |
| 6 | 15.87 / 18.48 ms | 1.16 | 9.65 ms | 41.39 ms | 14.11 / 23.08 ms | 1.64 | 28.22 ms |
| 7 | 11.65 / 17.03 ms | 1.46 | 19.44 ms | 42.74 ms | 12.44 / 23.20 ms | 1.87 | 24.88 ms |
| 8 | 11.85 / 18.26 ms | 1.54 | 9.71 ms | 33.41 ms | 11.83 / 21.03 ms | 1.78 | 23.65 ms |

**Reading the table:**
- **Unloaded p50** was 5.9–7.1 ms in every run; loaded p50 9.1–13.4 ms.
- **The two-copy form** has room: its loaded p99 never passed 19.5 ms against lines of 32.8 ms and up. Its loaded maximum was 54.8 ms.
- **The one-copy form's** margin is thin: 1.7 ms in run 7 and 2.6 ms in run 8.
- **Single stalls** still show in the one-copy form's maximum: 1,295 ms (run 3), 378 ms (run 6), 188 ms (run 8). All are under the 2,000 ms starvation ceiling. A wait over 2 s would also meet the durable-wait timeout (2 s), and the decision would fail.
- **Time:** the file runs in about 22 s.

## After the CTO review: the merge and a startup race

**The merge** (`3bd1b90`): `feat/19-sealed-journal` at fb27975, which carries the timing-test fixes and 19-14, merged with `git merge --no-ff`. Three files conflicted; each keeps both sides:
- **`src/serve.ts`:** `JournalIo` has the duties' test seams (19-12) and the `wall` clock seam (19-14). The startup order is unchanged on both sides: open the journal, 19-14's clock reset, evidence, hold events, the duties.
- **`test/catch-up.test.ts`:** T-M5's last step takes the timing audit's version (B is caught up unless its own reads already did it), which covers mine (`be66e3d`).
- **`test/support/copy-runner.ts`:** both sets of ops (19-12's duties, 19-14's clock) and their docs; one `journalIo` with `flushStamps`, 19-14's `wall` and 19-12's delayed exit.

**The startup race** (found by the timing audit under a throttled CPU; fixed in `ede1282`):
- **The bug:** `startEvidence` read the drain's position (`mcpack/sink`) for the buffer, and `drain.start()` read it again. When another copy's drain acknowledged in between, the starting copy's drain measured from past what its buffer held as acknowledged, and startup failed with `MCPack: internal: evidence N measured after 0`. It hit T-M5's `d.start(2)` in 2 of 2 throttled runs, and it could hit any deployment with several copies.
- **Why the duties didn't remove it:** the second read was in `drain.start()`, which every copy runs for its meter.
- **The fix:** one read. `drain.start(position)` takes the position `startEvidence` read and gave the buffer, and another copy's acknowledgement is adopted later, as on standby. Without an argument, `drain.start()` still reads it, for the drain's own tests.
- **The test** (`test/duties.test.ts`) forces the order and doesn't race:
  - copy A's sink never acknowledges, so no position is stored;
  - inside B's first free-space reading, which comes after B's position read and before its drain starts, A records an acknowledgement of its next-to-last evidence record.
- **Checked against the old code:** with the second read put back, the test fails with `MCPack: internal: evidence 2 measured after 0`, the audit's error. With the fix it passed 3 of 3, and the whole file (25 tests) passed.
- **A slip in the test, fixed in `8044b60`:** its free space was `1 << 40`, which in JavaScript is a 32-bit shift and equals 256 bytes. D9's disk reserve then rightly refused the started copy's last call. It is now `2 ** 40`.

## The gates (Node 22.23.3, one `&&` chain)

**Final chain, after the merge:** the tree at `8044b60` (fb27975 merged, the race fixed), Node 22.23.3, one `&&` chain, **exit 0**. No step was rerun: ph2-timing and the latency quick run passed on their first run. The timing engineer may have been running a throttled loop alongside.

| Gate | Result |
|---|---|
| Task 1 verify | pass. Vitest on `duties`, `hold-events`, `hold-events-served` (83 tests); `test:multi` on `duties`/`events` (2 tests); coverage; oidc; the greps |
| Task 2 verify | pass. Vitest on `approver-api`, `cli-approve` (66 tests); `test:multi` on `approver-duty`/`flood` (6 tests, 22 s); coverage; oidc; the greps |
| typecheck, `typecheck:test`, build, `cmp README.md docs/docs.md`, `check:invisible` | pass; 540 files clean |
| `npm run test:coverage` (three times) | 91 files, **3,969 tests**, **99.66% statements** each time |
| `npm run test:multi` (all 12 files) | 42 passed, 1 skipped (19-09's T-D1 full volume: no loop mount here), 1 min 43 s |
| oidc `test:coverage` | 416 passed, 100% statements, unchanged |
| ph2-timing | PASS (1,000 calls per class, 3 repeats) |
| rc18 self-check | 90 passed, 0 failed |
| `latency-v2 --gated --quick` | exit 0, not judged. Gp′ − B1′ HL: N=1 0.162 ms, N=32 26.1 ms; G0′ − B1′: N=1 0.039 ms, N=32 6.13 ms |
| Privacy grep (tracked files, every commit message since 1c2c43a), absolute local paths, code points | no hits |

**FL-3 in this chain:**
- **Task 2 verify:** two copies, ratio 1.65, loaded p99 21.01 ms against a line of 33.00 ms (fsync p99 7.48 ms). One copy, ratio 1.77, loaded p99 18.85 ms against 21.35 ms.
- **Full `test:multi`**, which ran FL-3 alongside the other suites: two copies, ratio 1.66, loaded p99 30.32 ms against 56.07 ms (fsync p99 19.48 ms). **One copy, ratio 1.98, loaded p99 27.60 ms against 27.85 ms: a pass by 0.25 ms.** This is the watch item in practice.
- **MC-5 in the same run** (reported): idle wait p99 40.61 ms; hold p99 43.43 ms; fsync p99 17.52 ms.

**Coverage of the changed files:**
- 100%: `duties.ts`, `delivery.ts`, `cli.ts`.
- `listener.ts` 99.7%, `gate.ts` 99.7%, `serve.ts` 99.3% (716/721), `drain.ts` 99.2%.

**Before the merge**, the chain at `f26f73a` also passed whole (below), as did FL-3's 8 runs at `77cb62d`.


**After the chain:** FL-3's change (the CTO's line, the one-copy form, 200 decisions) touches only `test/multi-copy/flood.multi.ts`. Verified there:
- 8 consecutive runs of that file (table above);
- `typecheck:test`, `check:invisible`, and the privacy and code-point checks;
- the `docs/evidence.md` section is docs only.

The full chain runs again after the merge with `feat/19-sealed-journal` (CTO decision 5).

**Earlier chain, before FL-3's change and the merge:** the tree at `f26f73a`, Node 22.23.3, one `&&` chain, **exit 0**. No step was rerun: ph2-timing and the latency quick run passed on their first run, with 19-14 running beside them.

| Gate | Result |
|---|---|
| Task 1 verify | pass. typecheck, `typecheck:test`, build; vitest on `duties`, `hold-events`, `hold-events-served` (82 tests); `test:multi` on `duties`/`events` (2 tests, 37 s); coverage; oidc; the DU-1 … DU-5, T-M6 greps |
| Task 2 verify | pass. Vitest on `approver-api`, `cli-approve` (66 tests); `test:multi` on `approver-duty`/`flood` (5 tests, 15 s); coverage; oidc; the DU-6, DU-7, T-M2, FL-3 and T-M10 greps |
| typecheck, `typecheck:test`, build, `cmp README.md docs/docs.md`, `check:invisible` | pass; 536 files clean |
| `npm run test:coverage` (three times in the chain) | 90 files, **3,940 tests**, **99.66% statements** each time (19-08: 99.66%) |
| `npm run test:multi` (all 11 files) | 36 passed, 1 skipped (19-09's T-D1 full volume: no loop mount here), 1 min 44 s. MC-5 (reported): idle wait p50 3.23 ms, p99 21.00 ms; overtakes p99 1; hold p99 19.61 ms; fsync p99 22.58 ms |
| oidc `test:coverage` | 416 passed, 100% statements, unchanged |
| `npx tsx test/harness/ph2-timing.ts` | PASS (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged. Gp′ − B1′ HL: N=1 0.389 ms, N=32 23.6 ms; G0′ − B1′: N=1 0.095 ms, N=32 1.77 ms. It runs on the memory store, so the duties don't run in it |
| Privacy grep (tracked files, every commit message since 1c2c43a), absolute local paths, code points | no hits |

**Coverage of the changed files:**
- 100%: `duties.ts` (219/219), `delivery.ts` (301/301), `cli.ts` (194/194).
- `listener.ts` 99.7%, `gate.ts` 99.7%, `serve.ts` 99.3%, `drain.ts` 99.2%.
- What stays uncovered is 19-08's (process-exit seams, the backend close passthrough) plus the drain's catch-up `.catch` on a sender.

**Earlier chains, which stopped:**
1. **At `f229b8d`:** Task 2's coverage run failed `file-store.test.ts`'s cascade test (19-07), which had passed in Task 1's run. Fixed in `be66e3d` (deviation 6).
2. **At `be66e3d`:** the full `test:multi` failed 19-08's T-M5 (generations, upgrade). The copy runner's `approve` op read the hold first, which a draining copy now refuses. Fixed in `f26f73a` (deviation 1).

In those chains, Task 1's verify passed both times. Task 2's verify, the static gates and coverage passed in the second.

## CI time added

| Job | Change | Time |
|---|---|---|
| `journal-multi` | 4 new suites (8 tests) | about 60 s locally: `duties` with `events` 37 s (T-M6 alone about 35 s, 15 s of it the liveness timeout by design), `approver-duty` 8 s, `flood` 22 s (both forms, 200 decisions each). The whole `test:multi` took 1 min 44 s in the final chain, before FL-3's change. On a runner, expect about 1 min more for `journal-multi` |
| core (coverage) | `test/duties.test.ts`, 24 tests | about 8 s |

No new job, dependency, environment variable or runner type.

## Deviations from the plan, and why

1. **Files outside `files_modified`** (test support and one existing test):
   - `test/support/copy-runner.ts`: additive child ops and options for the new suites. One existing op changed: `approve`, on a draining copy's read refusal only, still sends the decision (refused, `journal_unavailable`), so 19-08's T-M5 (generations, upgrade) keeps its assertion (`f26f73a`).
   - `test/catch-up.test.ts`, 19-08's in-process T-M5:
     - two lines: a draining copy's dead-letter reads are now refused, as this plan's T-M10 reads form requires, instead of passing through;
     - one line: B catches up explicitly before its last call. Its standby poll does it once a second, and the test's window is about 300 ms.
2. **The listener binds a temporary name and renames it into place** (not in the plan). Node removes a Unix socket's path when its server closes, so a superseded holder closing after a takeover would otherwise delete the new holder's socket. The holder also rebinds when its file is replaced. The no-journal path is unchanged.
3. **The local file sink and `checkpoints.jsonl` need the drain duty's lock, not only the duty.** A holder that took the duty over from a paused copy measures, records nothing it didn't send, and waits for the lock before writing local files. Remote checkpoint stores and configured sinks follow the ADR (idempotent by `evidenceSeq`, compare-and-append at the store). This resolves the 19-13 carry, where two processes could fork `checkpoints.jsonl`, and closes a gap T-M6 would otherwise hit: a resumed holder's stale file sink appending records another copy had already written. The cost: while a paused copy keeps its lock, the deployment's evidence buffers instead of reaching the local sink (D9 at the limit, fail closed).
4. **Startup's checkpoint extend runs only under the drain duty's lock.** A copy starting while another holds the drain duty skips it and keeps the latest it read, because the holder keeps the store. Two copies starting at once (Desktop) no longer append the first checkpoint side by side. If the confirmation record (`enableCheckpointsAtSeq`) was given to a copy that skips, that copy doesn't write it (carry).
5. **`HoldEvent.seq` per event:** on the journal each event record has its own seq, so one batch's events no longer share one. Phase 18's "never split" rule now holds per seq. This is change-log item 32 made real.
6. **The drain's sender doesn't catch up from its poll** (`be66e3d`). In the first version every copy's drain caught up once a second. In the sending copy that could hold back the start of a flush, and `file-store.test.ts`'s cascade test (19-07) failed once in four coverage runs: its doomed batch joined the blocker's flush. Standby copies still catch up every second; the sender catches up through its writes and its duty's retry (ADR-001 §4.7 item 8: "duty holders poll"), so others' evidence reaches the sink within about 5 s when the holder is idle. Afterwards the cascade test passed 5 of 5 on its own.
7. **FL-3: ADR-003's 2× line replaced by the board's D-19-46.** Both forms assert completion, no decision over 2,000 ms, and a loaded p99 under 250 ms; the ratio is reported. Before it, the CTO's multi-copy line was 2 × unloaded p99 + 1 × fsync_p99.
   - **Sample size:** 200 decisions per phase instead of 60. I raised it after two one-copy failures at 60, each a single stalled decision (205 and 476 ms) with a normal median. With 60 samples "p99" is the slowest decision. It is a sample-size correction, not a looser line (disclosed under FL-3 above; approved by the CTO).
8. **`vitest.multi.config.ts`** (outside `files_modified`, at the CTO's request): two projects, so FL-3 runs alone after the other multi-copy suites (noise control, disclosed under FL-3).
9. **`docs/evidence.md`** (outside `files_modified`, at the CTO's request): "Several copies" under the file sink. A stopped copy holding the drain duty delays the local file sink until it is gone.
10. **The startup race** (the timing audit, after the CTO review): the sink position is read once at startup and handed to the drain (`ede1282`). It is in this plan's files (`serve.ts`, `drain.ts`) and was the CTO's request.
11. **The duties register `metrics().duties`** with all five names. A duty this copy never registered (the listener without `createApproverListener()`; events without `holdEvents`) reports `{ held: false, epoch: 0, takeovers: 0 }`.

## Decisions I made (for the CTO to confirm)

1. **The duty lock wins.** A copy that gets the OS lock becomes holder even if a takeover holder runs; the takeover holder stops at its next retry, fenced meanwhile. The alternative, deferring to a fresh heartbeat, would delay a handover after a killed holder by up to 15 s and break DU-6.
2. **A takeover is counted when the epoch is written**, before the work starts (the listener's start can wait 2 s on a health request).
3. **Superseded reads** throw `SUPERSEDED_READ` from the in-process queue (503 `unavailable` on the API) instead of a new refusal code, to keep `ApprovalQueue`'s read types.
4. **Health request:** `GET /v1/health` (unrouted, so 404 before authentication); 2 s timeout.

## Board-visible additions (for 19-18)

- **`MCPackApproverListener.active`** (§10, signed) and the standby behaviour (§6.4, signed), now real. With a journal, `handle.destroy()` also gives up the listener duty.
- **New messages** **[DOCUMENTED]**:
  - `SUPERSEDED_READ`: "this copy is draining because a higher configuration generation started; it answers no more reads".
  - `ONE_APPROVER_LISTENER`: one listener per copy with a journal.
  - The listener duty's log lines: something other than a socket at the path; the path couldn't be checked; couldn't listen.
  - The duties' log lines: a duty's lock can't be used; a duty couldn't start.
  - `mcpack-approve`: exit 1 "no approver listener has run on this journal yet…"; usage "give --journal, --socket or --url, not more than one".
- **`mcpack-approve --journal`** (§6.4 names it); it reads the journal read-only when the socket path is too long.
- **Files:** `duties/<name>.hb` (signed layout §1); the listener's temporary socket name `.l<pid><n>` in the approver socket's directory, renamed into place at once.
- **Behaviour:**
  - the reference file sink and a local checkpoint store wait for the drain lock after a takeover (deviation 3);
  - a draining copy refuses reads;
  - startup's extend skips when another copy holds the drain duty.
- **`HoldEvent.seq`** is per event on the journal (deviation 5).
- **ADR-003's flood line (FL-3) is replaced by D-19-46** (decided by the board, 2026-12-09): every approval completes, none over 2,000 ms, and the p99 under the flood under 250 ms; the ratio is reported, not judged, in both forms.
- **`docs/evidence.md`:** a stopped copy holding the drain duty delays the local file sink and `checkpoints.jsonl` until it resumes or dies; evidence buffers meanwhile, under D9's limits.

## Carry items

- **19-15 (compaction):**
  - the duty's work goes in `journalIo.compaction`;
  - `outboxRetention` gives the acknowledged floor; the backlog bound needs each event's scope;
  - delivered events leave the outbox only when compaction drops them (C3's pruning);
  - compaction must keep `mcpack/duty/*` and `outbox-cursor/*`.
- **Phase 20 or 22 (D-19-46):** a priority lane for approver decisions under a flood; then revisit FL-3's ratio. Measured so far: a steady 1.8× median ratio within one copy.
- **19-16 and CI:** FL-3 now asserts D-19-46's limits (250 ms p99, 2,000 ms). The thin-margin watch item on the old one-copy 2× line is superseded. 19-16 can take FL-3's printed ratios as a data point.
- **19-16:**
  - FL-3's numbers (above) are a two-copy data point beside MC-5's;
  - the authority reads' catch-up (one `stat` per `search_tools`, check-back and approver read when nothing is new);
  - standby copies' drains catch up once a second (the sender through its writes and its duty's 5 s retry).
- **19-17 (real clients, C1, C2):** Desktop's two instances and the probe-then-real start, on a real client.
- **19-18:**
  - docs: `docs/journal.md` (duties, the heartbeat files, takeover timings), the CHANGELOG (the listener standby, `--journal`, `SUPERSEDED_READ`, per-event `seq`);
  - the board-visible list above.
- **Open:**
  - a copy that skips startup's extend doesn't write a given `enableCheckpointsAtSeq` confirmation (deviation 4);
  - `checkpoints.jsonl` rotation (19-13's carry) is unchanged.

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-08's 80.

- **81. ADR-001 §4.7 item 8, as built:**
  - duty lock, 1 s heartbeat (`utimes`), 15 s liveness, 5 s retry, epoch in `mcpack/duty/<name>`;
  - a takeover reads the epoch before the heartbeat; the OS lock wins over a takeover holder;
  - a clean stop resets the heartbeat; fenced commits; holders catch up every retry.
- **82. ADR-001 §4.7 item 8 / ADR-004 decision 7:** a local evidence sink and a local checkpoint store need the drain duty's lock; a takeover holder without it measures but doesn't write them. Startup's extend runs under the drain lock.
- **83. ADR-004 decision 10 "Several copies", as built:**
  - standby with `active`; health request `GET /v1/health`;
  - temporary socket name renamed into place; rebind when replaced;
  - §6.4's default; `mcpack-approve --journal` reads the recorded socket when the path is too long.
- **84. ADR-004 decision 11 / D-19-23:** delivery tails by `readAfter`; `HoldEvent.seq` per event; `outboxRetention` for compaction.
- **85. ADR-001 §4.7 items 2 and 10:** approver reads, check-backs and `search_tools` catch up first; a superseded copy refuses them (503 / generic refusal) and resigns its duties.
- **87. ADR-001 §4.4 drain, at startup:** one read of the drain's position, for the buffer and the drain. Another copy's acknowledgement during startup is adopted afterwards.
- **86. ADR-003 §5.8 FL-3** (board decision D-19-46):
  - every approval completes, none over 2,000 ms, and the p99 under the flood stays under 250 ms;
  - the ratio to the unloaded p99 is reported, not judged, in the one-copy and two-copy forms;
  - 200 decisions per phase, interleaved, the file run alone;
  - a priority lane for approver decisions (Phase 20/22), then revisit the ratio.

## CTO decisions (2026-12-09)

1. **FL-3: keep a bound, and add the board's accepted cross-copy cost.**
   - **The two-copy line:** loaded p99 ≤ 2 × unloaded p99 + 1 × fsync_p99, with fsync_p99 measured in the same run (the startup probe). The added term is one other copy's flush under the shared write lock, which D-19-45 accepted.
   - **Also asserted:** no starvation (every decision completes, none over 2,000 ms).
   - **Reported:** the ratio and fsync_p99, in the test output and here.
   - **The ADR's 2× line stands where no second copy flushes:** the single-copy form asserts it.
   - **Recorded** as deviation 7, tied to D-19-45, and on the board-visible list as "ADR-003 flood line, multi-copy form".
   - **Done.** Both forms passed 8 consecutive runs at 200 decisions (table above).
   - **Follow-up, approved:** the count went from 60 to 200 after two one-copy failures at 60, each a single stalled decision (205 and 476 ms) with a normal median. With 60 samples "p99" is just the slowest decision, and 200 matches MC-5. Disclosed under FL-3 as a sample-size correction, not a looser line.
   - **Watch item:** the one-copy form's margin is thin. If it fails in CI, it goes back to the CTO; it isn't widened (carry items).
2. **Files outside the list:** `copy-runner.ts`, and the three lines of 19-08's T-M5 in `catch-up.test.ts`. Accepted.
3. **The two rules, both accepted:**
   - **Local sink writes need the drain lock.** A paused holder means evidence buffers until it resumes or dies, under the D9 limits. `docs/evidence.md` now says so (deviation 8).
   - **Rename-into-place socket binding.** The temporary socket name is on the board-visible list.
4. **`be66e3d` and `f26f73a`:** accepted.
   - `be66e3d`: only standby copies run the drain's catch-up, and startup's extend tries once.
   - `f26f73a`: the copy runner's `approve` op.
5. **Merge order:** the timing-test audit first, then 19-14, then 19-12. Then merge `feat/19-sealed-journal` into this branch (`--no-ff`), resolve the `serve.ts` overlap with 19-14, and run the full chain. Not pushed. **Done:** `3bd1b90` (above).
6. **The startup race the timing audit found** (`startEvidence` and `drain.start()` each read the position) belongs in 19-12's files. **Fixed** in `ede1282` with a test that forces another copy's acknowledgement between the reads, checked against the old code (above).
7. **FL-3's 200 decisions approved.** Disclosed as a sample-size correction, not a looser line, with a watch item for 19-16 and CI.
8. **FL-3 noise control** after the 0.25 ms margin: run alone, phases interleaved (ABBA, 4 × 50); lines unchanged.
   - **Done** in `e21cf98`.
   - **The one-copy form then failed 2 of 8 full runs** (by 0.93 and 0.64 ms). Its loaded median is a steady 1.8× the unloaded (one flush in flight within a copy), so its 2× line on p99s is on the edge by construction on this disk.
   - **The board decided D-19-46** (below).
9. **FL-3: board decision D-19-46.** Both forms assert that every approver decision completes, none over 2,000 ms, and the loaded p99 under 250 ms. The ratio, p50s and p99s, fsync_p99 and the margins are reported. The 2× lines are dropped; the noise control stays. A priority lane for approver decisions goes to Phase 20 or 22, then the ratio is revisited. **Done** in `e160db4`; 8 of 8 full runs passed it.
