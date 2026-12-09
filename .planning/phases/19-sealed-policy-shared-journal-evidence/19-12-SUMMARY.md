---
phase: 19-sealed-policy-shared-journal-evidence
plan: 12
status: complete; every gate passes in one chain. FL-3's line is a CTO decision (it passed 6 of 8 runs; below)
requirements: [R-20]
---
# 19-12 Summary: single duties across copies

Five jobs now run in one copy of a deployment at a time: the approver listener, hold-event delivery, the evidence drain (with its checkpoints), the expiry sweep and compaction. Each has a duty lock, a heartbeat file touched every second and an epoch in state. A copy that gets the lock writes the next epoch and starts the work. When the lock is held but its heartbeat is over 15 s old, another copy takes over by epoch, and gets the lock once the paused copy lets it go. Holders catch up every 5 s and give a duty up on a newer epoch. Work they commit carries the epoch record's version, so a copy that lost the duty can't commit as its holder.

Claude Desktop's two instances now share one approver socket. `createApproverListener()` resolves in every copy and one copy listens (`active`). The default socket is the deployment's (§6.4), and `mcpack-approve --journal` finds it. An approval through either copy works for a hold made in either. Hold-event delivery tails the journal instead of scanning the outbox. Approver reads, check-backs and `search_tools` catch up first, and a copy superseded by a higher generation refuses them and gives up its duties.

R-20 (single duties); ADR-001 §4.7 items 2, 8 and 10, §7 T-M2, T-M6, T-M10; ADR-003 §5.8 FL-3; ADR-004 decisions 10 ("Several copies") and 11; D-19-21, D-19-22, D-19-23; carry C1, C2, C3, C8, C12 (FL-3); the 19-08, 19-09 and 19-13 carry lines for 19-12; TM-57, RT-12, RT-15, TM-62.

## Commits (branch `feature/19-12-duties`, from `feat/19-sealed-journal` at 1c2c43a)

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
| (this) docs | this summary |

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
| `flood.multi.ts` | FL-3 | ~7 s | Below |

Every multi test has at least 30 s (T-M6 has 120 s); the liveness tests in process use injected clocks.

`test/support/copy-runner.ts` gains child ops and options (deviation 1): `metricsAll`, `listen`, `listener`, `unlisten`, `callOp`, `reads`, `decideTimed`, `floodStart`, `floodStop`; `deploymentId`, `events` (file subscribers, a webhook), `developerApprover`, `exitDelayMs`, `admission`. The existing ops and defaults are unchanged.

## FL-3 (a CTO decision)

**As written** (ADR-003 §5.8): with FL-2's flood through two copies, approver decisions' p99 stays within twice the unloaded p99.

**The test:**
- The flood is `tip` past its deployment-wide rolling cap: every flooded call is refused, and its `denied` record is durable first (Q2 (a)). Four calls are in flight per copy, in both copies.
- 60 decisions are timed unloaded, then 60 under the flood, in copy A (`decideTimed`, `approvals.decide`).
- The assertion is the ADR's line.

**This machine** (WSL2, Node 22.23.3, 19-14 running alongside):

| Run | Unloaded p50 / p99 | Loaded p50 / p99 | Line (2 × p99) | Result |
|---|---|---|---|---|
| 1 (alone) | 6.15 / 9.10 ms | 11.46 / 18.21 ms | 18.20 ms | fail, by 0.01 ms |
| 2 (alone) | 6.21 / 7.35 ms | 11.35 / 16.86 ms | 14.69 ms | fail |
| 6 more: once alone, and in each chain's Task 2 verify and full `test:multi` | not printed (vitest hides a passing test's output) | | | pass |

**FL-3 as written passed 6 of 8 runs**, among them all three in the final chain.

**What drives it** (two variant runs, not committed):
- Decisions timed in copy B, which holds neither the drain nor the events duty: p99 8.9 → 19.3 ms.
- The flood in the other copy only: p50 6.2 → 13.4 ms, p99 9.4 → 23.3 ms.

So the cost is cross-copy. A decision's batch waits for the other copy's flush under the shared write lock, about one extra fsync, and an unloaded decision here is itself about one fsync. Priority inside one copy (RT-15's ordering) can't remove a wait for another copy's flush in progress. The line is borderline by construction on an fsync-bound disk, as MC-5's original line was in 19-08 (D-19-43, D-19-45). Nothing starves: every decision completes, and the loaded p50 is about 1.8–2.2× the unloaded p50.

**Options:**
- **(a)** Keep the ADR line (flaky here; likely stable on CI's 0.19 ms fsync).
- **(b)** Re-specify as MC-5 was: assert no starvation and an absolute ceiling (for example p99 under unloaded p99 + 2 × fsync_p99, or the 2 s durable-wait timeout), and report the ratio for 19-16's two-copy cell.
- **(c)** Judge the line on linux-ci only.

**My recommendation: (b), with the ratio reported.** I have left the ADR line in the test.

## The gates (Node 22.23.3, one `&&` chain)

**Final chain:** the tree at `f26f73a`, Node 22.23.3, one `&&` chain, **exit 0**. No step was rerun: ph2-timing and the latency quick run passed on their first run, with 19-14 running beside them.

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
| `journal-multi` | 4 new suites (7 tests) | about 52 s locally in the final chain: `duties` with `events` 37 s (T-M6 alone about 35 s, 15 s of it the liveness timeout by design), `approver-duty` with `flood` 15 s. The whole `test:multi` took 1 min 44 s. On a runner, expect about 1 min more for `journal-multi` |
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
7. **The duties register `metrics().duties`** with all five names. A duty this copy never registered (the listener without `createApproverListener()`; events without `holdEvents`) reports `{ held: false, epoch: 0, takeovers: 0 }`.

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

## Carry items

- **19-15 (compaction):**
  - the duty's work goes in `journalIo.compaction`;
  - `outboxRetention` gives the acknowledged floor; the backlog bound needs each event's scope;
  - delivered events leave the outbox only when compaction drops them (C3's pruning);
  - compaction must keep `mcpack/duty/*` and `outbox-cursor/*`.
- **19-16:**
  - FL-3's numbers (above) are a two-copy data point beside MC-5's;
  - the authority reads' catch-up (one `stat` per `search_tools`, check-back and approver read when nothing is new);
  - every copy's drain now catches up once a second.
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
- **86. ADR-003 §5.8 FL-3:** measured under the shared journal (above); its line pending the CTO's decision.

## What the CTO must decide

1. **FL-3's line** (options above; I recommend (b)).
2. **The two files outside `files_modified`** (deviation 1).
3. **Deviation 3's rule** (local sink and checkpoints need the drain lock) and deviation 4 (extend under the drain lock).
