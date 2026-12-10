---
phase: 19-sealed-policy-shared-journal-evidence
plan: 14
status: complete, CTO-reviewed 2026-12-09 (decisions applied; see "CTO review")
requirements: [R-33, FU-07]
---
# 19-14 Summary: the gate's time across copies, and recovery from a forward clock step

Across copies the gate's time never goes backwards. Every copy observes every batch header time, at recovery and in catch-up, and a writer stamps a header only after catching up under the lock, so header times never decrease. A batch waiting at the write lock across its plan's expiry is refused by `notAfter`, and a call at exactly `expiresAt` counts as expired. A copy more than 5 s ahead puts the others in the clock alarm, and the docs state the 5 s time-sync requirement. A clock-alarm record whose write fails is written again once, with the next batch, then counted.

A forward clock step is now repaired in minutes (FU-07, board Q8 (a)). With every copy stopped, `mcpack journal clock-reset` records a request. The next copy to start then:
1. expires everything that had expired at the old high-water mark;
2. writes the `clock` reset record and marks the request processed, in one batch;
3. runs on the system clock again.

Every other copy resets where it reads the record. Two copies starting at once process the request exactly once.

R-33; FU-07; board Q8 (a); D-18-51 carry (C4); D-19-18, D-19-19; ADR-001 §4.4; ADR-001 §7 T-T1, T-T2; 19-FORMAT-DRAFT §2.1, §2.3, §3.4, §9 (signed off, unchanged); 19-10's carry (`withCopiesStopped`, `readChain`, `appendOfflineBatch`, writer 0, `COMMANDS`, `MCPACK_USAGE`, the docs' table).

## Commits (branch `feature/19-14-clock`, from `feat/19-sealed-journal` at 1c2c43a)

| Commit | What |
|---|---|
| `b113282` feat | `GateClock.reset(to)`; the file store applies a clock reset record at recovery, in catch-up and when its own batch holding one lands; the request key and shape |
| `5c38052` feat | the clock-alarm record's one retry (D-19-18); `Gate.expireAtMark` and `expirePlansAtReset` (the expiry at the old mark); two existing test files' expectations (below) |
| `e9971b2` feat | `mcpack journal clock-reset`; `readChain`'s mark and `offlineTime`, used by accept-truncation too; BIN-4's three usage messages |
| `abb72f0` feat | `serve.ts`: `applyClockReset` at startup; the journal clock's injectable system clock (`journalIo.wall`) |
| `d3892f0` test | T-T1, T-T2, CL-1, CL-4 with real processes (`clock.multi.ts`; `copy-runner.ts` gains an injected clock) |
| `19e9188` test | FU-07, CL-2, CL-3, CL-4 in process (`clock-reset.test.ts`) |
| `117ee36` docs | `docs/journal.md`: within 5 s, the alarm, recovering from a clock jump, the command |
| `149ba53` docs | this summary, first version |
| After the CTO review: | |
| `52eb5e0` feat | the first start after a reset lists what the jump left open (decision 2); the reset refusal names the command, the cause and the next step (decision 4) |
| `f68cdd4` test | the jump warning, `openCreatedAfter`, and the refusal's causes |
| `dd1c72c` docs | `docs/journal.md`: the limit stated plainly, the warning, the refusal |
| (this) docs | this summary, with the CTO review |

## What was built

**`src/state/memory-store.ts`**
- **`GateClock.reset(to)`**: lowers the high-water mark to `to` (floored), then reads the system clock. The gate's time is the system clock again, never below `to`. It is the one way the gate's time goes down, used only for a `clock` reset record.

**`src/journal/file-store.ts`**
- **A reset is applied wherever the store meets a reset record** (`clockResetIn`):
  - at recovery and in catch-up (`applyOthers`), after `observe(header.time)`, as before for every batch;
  - when this copy's own batch holding one lands (`done`). The writer calls `done` before it stamps its next batch, so no later batch of this copy carries the old mark.
- **`CLOCK_RESET_KEY`** (`mcpack/clock-reset`), **`ClockResetRequest`** `{ v: 1, requestedAt, highWater, processed: null | { at, decisionId } }` **[INTERNAL]**, and `isPendingClockReset`.
- The module comment documents the time across copies.

**`src/gate.ts`** (outside the plan's files; deviation 1)
- **D-19-18, the alarm record's retry.**
  - A `raised` or `cleared` record whose write fails (a thrown error, or any conflict except `durable_timeout`) waits for the next batch any module commits through the gate's store, and is written again then, once.
  - A record waiting for its retry goes before the next clock record, so the journal keeps the alarm's order.
  - A second failure is counted in **`clockMetrics().recordsLost`**, which is internal: §8's `metrics().clock` is unchanged (decision 1).
  - A durable-wait timeout is no failure (the batch stays queued and lands).
- **`Gate.expireAtMark({ mark, to, guard })`** (internal), the expiry before a reset:
  - the hold sweep's own code runs in a second hold store with `now = mark`, whatever the alarm: the normal `expired` records and `hold.expired` events, and what the sweep deletes at the mark;
  - then `expirePlansAtReset`;
  - every batch of both also expects `guard`, the request's version, so a copy that lost the race writes nothing more.
  - It counts as a sweep in `holdMetrics()`.
- **`changingBatches(store, change)`**: the store wrapper both use; it keeps the gate clock (exported for tests only).
- `gateClockOf` returns a clock without `reset`: the gate never resets its own clock.
- **`Gate.openCreatedAfter(at)`** (internal; CTO decision 2): a read-only pass listing the open plans (approved or pending) and pending holds created after `at` and unexpired then. It returns plan IDs (`plan_…`, never the secret `pln_…` handle) and hold IDs (unsealed with the request key; `(unreadable)` if one doesn't open).

**`src/plans/plan-store.ts`** (outside the plan's files; deviation 1)
- **`expirePlansAtReset(store, { mark, to })`**. Plans expire lazily (`now >= expiresAt`), with no record of their own, so a plan expiring in (`to`, `mark`] would come back to life once the gate's time drops to `to`.
  - Every plan that isn't closed in that range gets `expiresAt: to`.
  - In the admission records, `open[].expiresAt` and `holds[]` instants in the range move to `to`, so a person's open plans and pending holds count as they did at the mark.
  - Each write expects the version read. It returns the plans changed.

**`src/journal/tool.ts`**
- **`mcpack journal clock-reset <dir> [--yes]`** (§9):
  - without `--yes` and with no terminal, it refuses (exit 1) before reading anything;
  - the directory and journal must exist (exit 4); it takes the presence lock exclusively through `withCopiesStopped` (exit 1, `COPY_RUNNING`);
  - `inspectJournal`: damage exits 3; an incomplete last batch exits 1 (start one copy to repair it); an empty journal exits 1;
  - it prints the gate's time (`readChain`'s mark) and the system clock; when the system clock isn't behind, it exits 1 (`NOTHING_TO_RESET`);
  - it asks for confirmation, then `appendOfflineBatch` writes one state record (`mcpack/clock-reset`) under writer 0 at `offlineTime(now, mark)`, the old mark.
  - It is in `COMMANDS`, `GROUPS` (the usage errors list it), `MCPACK_USAGE` and the module comment.
- **`readChain` also returns `mark`**: the gate's high-water mark as a copy restores it (the highest header time, lowered by a reset record to its `wall`).
- **`offlineTime(now, mark)`**. `appendOfflineBatch`'s last argument is now the batch's time: it no longer takes `max(now, chain.maxTime)`, because `chain.maxTime` keeps the pre-reset mark. accept-truncation's gap record and batch use `offlineTime` too (deviation 3).

**`src/serve.ts`** (kept small for 19-12)
- **`applyClockReset(assembled, journal, slot)`**, its own function, called on one line in `startAssembled` right after `openJournal`, inside the same `try`. It reads the request fresh; with none pending it returns. Then:
  1. `mark = clock.now()`; `to` = the system clock, read through the gate clock (`mark − stepMs`);
  2. `gate.expireAtMark({ mark, to, guard })`;
  3. one batch: the `clock` record `{ event: 'reset', wall, highWater: mark, stepMs, expiredAtReset }` (`ts` = the old mark, as `buildClockEvidence` does) and the request marked processed, expecting the request's version. It goes straight to the file store, as 19-13's anchor extension does; gate records pass the evidence profile unchanged;
  4. `ok`: the operator line (`clockResetLine`) through the log seam, default `console.warn`. A version conflict (another copy processed it) and `durable_timeout` (it lands later) continue; any other refusal stops startup.
- After the reset, **`clockJumpWarning`** logs what the jump left open (`openCreatedAfter(wall)`). It gives counts and IDs, at most 20 of each kind, then how many more, and never a plan's goal, limits or handle (CTO decision 2).
- **`clockResetRefusal(dir, failed)`** (CTO decision 4) covers three cause paths: the journal refusing the record, the journal failing while recording it, and the journal failing while expiring at the old time. Each names `mcpack journal clock-reset` and gives the next step, `mcpack journal verify <dir>` (quoted when it isn't one plain shell word). A failure keeps the original error as `cause`.
- It runs before `copy.startedAt` reads the gate's time, so the processing copy never enters the alarm.
- **`JournalIo.wall`** (internal): the journal clock's system clock, for tests. It is one line in `assemble`.

**`docs/journal.md`**
- A new section, "The gate's clock": time across copies; **"Keep the system clocks of every copy within 5 s of each other"**; what the alarm looks like (the lines, the refusals, the metric); a copy ahead; a backward step; the record's retry.
- A new section, "Recovering from a clock jump": the three steps, the reset record, the log line, what the verifier accepts, and what a reset leaves as it was.
- The command table, `--yes`, the exit codes, the startup steps (8 → 9), the gap record's time, and the Status note (`clock-reset` no longer "arrives later").

`src/journal/catch-up.ts` and `src/bin/mcpack.ts` (in the plan's files) needed no change. Catch-up hands every batch to the store's `onBatch`, where the header is observed and a reset applied; the bin is a shim over `runMcpackCli`.

## How a reset moves through the journal

```
… batches stamped up to M (a day ahead)
request    writer 0, time M        state mcpack/clock-reset { processed: null }        (mcpack journal clock-reset)
writer     copy C, time M          C's writer record                                    (C's start: recovery restored M)
expired…   copy C, time M          hold sweep at M: expired records and events; plans moved to `to`
reset      copy C, time M          clock { event: 'reset', wall: W, highWater: M, … } + request processed
…          any copy, time ≥ W      every copy's gate time is the system clock again    (lower than M: allowed only here, §2.1)
```

- **The reset batch carries the old mark** (the writer stamps `clock.now()`, which is still `M`).
- The store lowers the clock as the batch lands, and the next batch may be lower. 19-04's verifier accepts a lower time in a batch holding a reset record and in the batch after it, so this needs no format change.
- The alternative, stamping the reset batch at `W`, needs a writer change (a per-entry header time, sealed alone). It would also lower the clock before the batch is durable: a refused or failed reset would leave a copy on a lower time with no record of it.

## Tests

**`test/clock-reset.test.ts`** (in process, 28 tests after the review; clocks injected)
- `reset(to)`: lowers to `to`, floored; the system clock takes over; time never below `to`; a non-finite `to` only reads the clock.
- **CL-2** (×4), on a memory store refusing clock records:
  - a refused raise is written with the next batch (a tool-less refusal's record), and not before;
  - refused twice, it counts once (`recordsLost` 1), is never written, and a later batch tries nothing more; the clear is written as usual;
  - a raise waiting for its retry goes before the clear;
  - a `durable_timeout` is not retried.
- `changingBatches`: delegation, the clock kept or absent.
- **`expirePlansAtReset`**:
  - in range: approved and pending plans move to `to`;
  - left as they were: closed plans, plans after `mark`, plans at or before `to`, and a conflicting write (not counted);
  - admission `open` and `holds` move; nothing else in the record changes;
  - malformed records don't throw.
- **FU-07**, end to end, with in-process served copies on one journal (lock table, no sweep timer, so only the reset's sweep expires holds):
  - before the jump: plans of 1 h and 6 h, and a held plan (6 h);
  - records a day ahead;
  - after the clock is fixed, A is in the alarm (`CLOCK_UNAVAILABLE`, `clock_unavailable`), and B, started then, is too;
  - both stopped; `clock-reset --yes` exits 0;
  - C starts and logs `clockResetLine(M, W, 3)`. It is not in the alarm, and its time is the system clock;
  - the 6 h plan is expired (`expiresAt` moved to `W`), as are the 1 h plan, the held plan's hold (`expired`) and its plan (never approved);
  - a new plan's call is paid; a new above-cap plan's hold is approved and paid;
  - the journal has one reset record, exactly `{ wall: W, highWater: M, stepMs, expiredAtReset: 3 }`, with `ts` `M`;
  - header times never decrease except at the reset; `verify` exits 0;
  - a later copy restores the lowered mark, writes no second reset, and the request reads processed with the record's decision ID;
  - a second `clock-reset` refuses: nothing to reset.
- **CL-4** (×2):
  - a deterministic race: two running copies in the alarm both find a pending request and run `applyClockReset` at once. One reset record, one log line; both copies on the system clock once caught up; the plan stays expired on both; the journal verifies;
  - two copies starting together after a request: one reset, one `console.warn` line (the default log), neither in the alarm.
- `applyClockReset`:
  - no request, or one already processed, does nothing;
  - `durable_timeout` continues;
  - a refusal, a failure while recording and a failure while expiring each stop startup with the decision-4 text (exact), the failure keeping its cause;
  - the directory is quoted when it isn't one shell word;
  - the reset line's singular, and its step clamped at 0.
- **After the review (decision 2):**
  - FU-07, "what a reset leaves as it was": a plan and a held plan declared during the jump.
    - After the reset, the first start logs the reset line, then the warning: 2 plans and 1 hold, each ID, the step.
    - The warning holds no goal and no handle.
    - The plan keeps its later expiry and is still paid (the documented limit). An approver denies the hold.
  - `openCreatedAfter`: open plans and pending holds created after the time and unexpired then are listed. Not listed: closed plans, plans created at the time, plans expired by then, and decided or older holds. A hold whose ID doesn't open is listed as `(unreadable)`.
  - `clockJumpWarning`: none listed; plans only; holds only; 25 plans (20 listed, "and 5 more"); singular and plural.
- **CL-3** (×3):
  - exit 1 while a child process holds the presence lock (the journal unchanged), then 0 once it is gone;
  - without `--yes`, with no stdin or a pipe: exit 1 before anything is read;
  - on a terminal: "no" and end of input refuse; " yes " goes ahead.
- The command:
  - the exact output; the batch under writer 0 at the old mark holding the request; a second request overwrites;
  - nothing to reset (1), an incomplete last batch (1), damage (3), an empty journal (1), no journal or directory (4);
  - `--help`; `--json` and no operand are usage errors (2).
- After a reset:
  - `readChain`'s mark at each prefix;
  - `clock-reset` compares with and stamps the lowered mark;
  - accept-truncation's gap batch and record carry the system clock's time, not the old mark.

**`test/multi-copy/clock.multi.ts`** (real processes, `npm run test:multi`; each copy's system clock injected through `copy-runner`'s `wallOffsetMs` and `setClock`)
- **T-T1** (×2):
  - A direct call: copy B declares a 60 s plan. Copy A's `pay` call passes stage 6 and waits at the write lock, which a lock helper holds (the stand-in for "copy B holds it", as in 19-08's RA-1). A 500 ms process wait lets the call reach the lock; no clock waits. A's clock is pinned at exactly `expiresAt`, then the lock is released. The answer is the generic refusal; no `pay` reached the upstream; `journal.conflicts.notAfter` +1; the plan record (version, status, expiry) is unchanged; the `denied` record's rule is `plan.expired_at_commit`.
  - A plan hold's approval: the same, with A's `decide` waiting at the lock. `notAfter` +1, and the plan is never approved.
- **T-T2**:
  - two copies at +2 h: the 1 h plan has expired and the sweep expires its hold;
  - both catch up, and their gate times are read;
  - A steps an hour back: in the alarm (`stepMs` ≥ 1 h), with stderr `MCPack: clock alarm: the system clock is … ms behind`; `CLOCK_UNAVAILABLE`; the hold still `expired`; B still answers "expired";
  - B steps back too: in the alarm;
  - both back to +2 h: cleared (stderr), the plan and the hold still expired;
  - the journal: header times never decrease, and every batch and evidence record a copy wrote after the step carries at least that copy's gate time before it; two `raised` and two `cleared` records.
- **CL-1**: the copy on time starts first, then one 10 s ahead. The on-time copy reads the ahead copy's batch and enters the alarm (`stepMs` > 5 s, stderr), then clears once its clock is +10 s. The ahead copy never alarms. The journal holds `raised` then `cleared`.
- **CL-4** (processes): a 1 h plan, then records a day ahead; `clock-reset --yes` (in the test process); two copies started at once. Neither is in the alarm, the plan is expired on both, exactly one `MCPack: clock reset:` line appears across both stderrs, and the journal holds one reset record.

**Changed expectations in existing tests** (deviation 2):
1. `test/approval.test.ts` "its evidence record is best effort …" (D-18-51). Renamed to "… is retried once with the next batch (D-19-18) …". A raise refused once is now written with the next record, before the clear: `['raised', 'cleared']`, where it was `['cleared']`. `recordsLost` is 0.
2. `test/approval.test.ts` (×4) and `test/gate.test.ts` (×1): exact `clockMetrics()` objects gain `recordsLost: 0`.
3. `test/cli-mcpack.test.ts` BIN-4 (×3): the usage messages list `clock-reset`.

The plan's verify greps find T-T1, T-T2, CL-1, CL-2, FU-07, CL-3 and CL-4, and T-T1 in `clock.multi.ts`.

## Gates (Node 22.23.3, the tree at 117ee36, one `&&` chain)

One chain, in this order:
1. Task 1's verify, then Task 2's verify, each whole, in a subshell so its `exit 1` fails the chain;
2. typecheck, `typecheck:test`, build, `cmp README.md docs/docs.md`, `check:invisible`;
3. `test:coverage`, then `test:multi`;
4. oidc `test:coverage`;
5. `ph2-timing`, `rc18-self-check`, `latency-v2 --gated --quick`.

**Exit 0** (22:13–22:19 UTC, the third run). No judged-run marker at any point.

| Gate | Result |
|---|---|
| Task 1 verify | typecheck, `typecheck:test`, build; `test:multi -- clock.multi.ts` 5/5; coverage; oidc; the `within 5 s`, T-T1, T-T2, CL-1, CL-2 and T-T1-in-`clock.multi.ts` greps: pass |
| Task 2 verify | typecheck, `typecheck:test`, build; `vitest run clock-reset.test.ts state-store.test.ts` 53/53; coverage; oidc; the `clock-reset`, FU-07, CL-3 and CL-4 greps: pass |
| `npm run test:coverage` (3 times in the chain) | 90 files, **3,939 tests passed, 99.66% statements** (12,860 / 12,903); lines 99.83%. The new code is covered: the uncovered statements are the base's |
| `npm run test:multi` (all 8 files) | 34 passed, 1 skipped (19-09's T-D1 full volume: no loop mount), 95 s; `clock.multi.ts` 5/5, about 3.5 s |
| oidc `test:coverage` | 416 passed, 100% statements (581 / 581), unchanged |
| `cmp README.md docs/docs.md`; `check:invisible` | pass; 532 files clean |
| `npx tsx test/harness/ph2-timing.ts` | **PASS** (1,000 calls per class, 3 repeats), on its first run |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged (a quick run). Gp′ − B1′ HL: N=1 0.431 ms, N=32 23.72 ms. G0′ − B1′: 0.129 ms, 1.339 ms. 19-08's quick run: 0.53 / 22.4 ms and 0.107 / −0.221 ms |
| Privacy (tracked files and every commit message), absolute paths, code points | no hits; only visible punctuation (`§`, `─`, `…`) beyond ASCII |

**Two earlier runs of the same chain failed**, at the third `test:coverage` of run 1 and the first of run 2. Both times one test in `test/file-store.test.ts` failed: "a batch that fails at the flush reruns stages 6 to 9 (the cascade), and the call goes through" (19-07's, adjusted in 19-09's `545bae8`). Both runs happened while another worktree ran vitest on the same journal suites (`--maxWorkers=4`).
- **Run 1:** `durable_timeout` instead of `notAfter`. The held batch's 2 s durable wait ran out; the test took 3.2 s.
- **Run 2:** the batch was written (`ok`, seq 9) instead of refused. The blocker's flush took it too: `flushTicks()` (20 `setImmediate` ticks) didn't outlast the I-worker's off-thread lock round trip on a busy CPU.

Nothing this plan changed is on that path: the test commits straight to the file store, and this plan adds two synchronous checks there. The test passed 5 times out of 5 alone on this tree, in the earlier coverage runs of each chain, and in the third chain throughout. The failed runs' logs are kept outside the repository. Carry item below.

**After the CTO review** (the tree at `dd1c72c`; the CTO asked for the plan's verify and the changed files, not the full chain):

| Run | Result |
|---|---|
| Task 1 verify (whole) | pass on the second run: `clock.multi.ts` 5/5; coverage **3,944 tests, 99.66% statements (12,901 / 12,944)**; oidc 416, 100% (581 / 581); the greps |
| Task 2 verify (whole) | pass on the third run (22:32–22:41 UTC): `clock-reset.test.ts` and `state-store.test.ts` 58/58; coverage 3,944 passed, 99.66%; oidc unchanged; the greps |
| `cmp README.md docs/docs.md`; `check:invisible` | pass; 533 files clean |
| Privacy, absolute paths, code points | no hits |

Two runs failed, on 19-08's fairness test in `test/catch-up.test.ts` ("a lone copy never yields; once another copy wrote within OTHERS_ACTIVE_MS …"):
- once in Task 1's coverage run, while another worktree ran full coverage and the latency harness;
- once in Task 2's, while 19-12's process-level suites and the timing audit ran (load 7).

The test waits through two of its 300 ms yield windows inside `vi.waitFor`'s 1 s default, so it has about 350 ms of headroom, which an instrumented run on a busy machine can use up. Nothing on its path changed after the review: the test drives a file store directly, while the review changed only `gate.ts` (a read-only method), `serve.ts` (the reset's processing), tests and docs. The same test passed in every coverage run of the full chains, and 5 times out of 5 alone under load. The failed runs' logs are kept outside the repository. Carry item below.

**Per-call cost.** The call path gains:
- one wrapper call per commit through the gate's store (a length check on the waiting clock records);
- one string compare per evidence record when a batch lands;
- a scan of each batch's evidence records for a reset when catch-up applies another copy's batch.

The quick latency run above is in line with 19-08's. 19-16 judges.


## Deviations and choices, for the CTO

1. **Files outside the plan's list.**
   - `src/gate.ts`: the alarm record is written there, so its retry is there. "The sweep at the old mark" needs the gate's hold store and the evidence wrappers, so the gate gains `expireAtMark`.
   - `src/plans/plan-store.ts`: `expirePlansAtReset` lives with the plan records.
   - `test/support/copy-runner.ts`: an injected clock for real copies; additive.
   - Three existing test files: changed expectations (above).
   - Nothing public changed: `Gate`, `ClockMetrics` and `changingBatches` are internal; `serve.ts` maps §8's `metrics().clock` field by field, unchanged.
2. **Changed expectations** in the three test files, listed above.
3. **`appendOfflineBatch`'s time, and accept-truncation's gap time.**
   - Both used `max(now, chain.maxTime)`, and `maxTime` keeps the pre-reset mark. After a reset, an offline batch would have been stamped at the old mark, putting every copy back in the alarm.
   - Both now use `readChain`'s mark (`offlineTime`). Before any reset the result is the same: no T-C5 or accept-truncation expectation changed.
   - 19-04's `chain.maxTime` and the recovery report's `maxTime` keep their meaning ("the highest header time"). Nothing in `src` reads them now; Phase 20 may drop them or rename them.
4. **Steps 2 and 4 of the plan in one batch.** The reset record and "request processed" are committed together, expecting the request's version, so exactly one copy writes a reset (CL-4). Step 3, the lowering, happens as that batch lands.
5. **The expiry runs on a guarded store with `now = mark`.**
   - A second hold store, the gate's own code, so the sweep runs at exactly the old mark rather than "whatever the gate's time reads", and whatever the alarm.
   - Every batch also expects the request's version.
   - Without the guard, a copy that lost the race could expire a hold the winner created after its reset (an expiry within the old mark but after the new time).
6. **Plans "expire" by moving `expiresAt` to the reset's time**; their admission entries move with them.
   - Plans have no expiry record, so the normal records exist only for holds (and plan holds).
   - `expiredAtReset` counts the holds expired plus the plans moved, by the copy that wrote the record. In a race the other copy may have moved some first (CL-4 allows 0 or 1).
7. **`durable_timeout` on the reset batch lets startup continue**: the reset applies when the batch lands. Any other refusal stops startup with a new `MCPack:` message (board-visible).
8. **The CLI's refusals beyond §9's list**, using its codes:
   - nothing to reset: 1 (as accept-truncation's "nothing follows seq n");
   - an empty journal: 1;
   - an incomplete last batch: 1 (it isn't damage; the next start repairs it, and `appendOfflineBatch` would otherwise overwrite it);
   - a damaged journal: 3.
   A second request overwrites the first.
9. **CL-2's "with the next batch"** is the next commit through the gate's store, by any module. The retry is its own `CommitBatch`, queued as that batch is committed, so a refusal of one can't fail the other; the writer usually seals both into one journal batch.
10. **T-T1's lock holder is a lock helper process**, not copy B mid-flush (as RA-1). The plan's "copy B holds it" is read as "another process holds it".

## Known limits

- **Plans and holds created during a jump keep the expiry they were given**, which is later than their requested lifetime by up to the jump. Example: a 1 h plan declared a day ahead lives about 25 h after the reset. The board's Q8 (a) covers only what had already expired.
  - **Accepted for 2.0** (CTO decision 2).
  - Mitigation: the first start after the reset lists them by count and ID. An approver can deny a hold, and denying a plan's hold closes that plan. An approved plan can't be closed by an operator in 2.0.
  - `docs/journal.md` says so plainly.
- **Counters that started during a jump keep counting until the system clock passes them.** These are rolling caps, usage windows, rate buckets (refill is never negative: `Math.max(0, …)`), the deployment admission buckets and above-cap instants. They fail closed. Documented.
- **A reset is offline only**, as signed: every copy stopped. A copy running while another performs a reset (only in CL-4's startup race) applies the record when it catches up.

## Board-visible additions for 19-18

- **`mcpack journal clock-reset <dir> [--yes]`** (signed in §9), and its output **[DOCUMENTED]**:
  - `The gate's time (the journal's high-water mark): <ISO> (<ms>).`
  - `The system clock: <ISO> (<ms>), <n> ms behind.`
  - `The next copy to start expires every plan and hold that had expired by <ISO>, records the reset, and from then on every copy's gate time is the system clock again.`
  - The prompt: `Record the clock reset? Type "yes" to go ahead:`
  - `Recorded: a clock reset request at seq <n> (under the offline tools' writer 0). Start the gate again: the first copy to start performs the reset.`
- **Its refusals** **[DOCUMENTED]**:
  - `the system clock isn't behind the gate's time, so there is nothing to reset; nothing was changed` (1);
  - `the journal is empty, so there is no gate time to reset; nothing was changed` (1);
  - `the journal ends in an incomplete batch (<n> bytes at byte offset <o>), which the next start repairs: start one copy and stop it, then run this again; nothing was changed` (1);
  - `the journal is damaged at byte offset <o>: <description>. Recover it first (mcpack journal verify <dir> prints the options); nothing was changed` (3);
  - and the existing `COPY_RUNNING` and `noConfirmation('clock-reset')`.
- **The operator line when a copy performs a reset** **[DOCUMENTED]**: `MCPack: clock reset: the gate's time was <ISO>, <n> ms ahead of the time it resets to (<ISO>). <n> plans and holds that had expired by then stay expired; the gate's time is the system clock again.` (singular: "1 plan or hold"). Its words changed in the CL-4 fix, from "ahead of the system clock": the time is now at least the request's time (below).
- **The reset record's `wall`** (CL-4 fix, CTO): it is at least the request's time, so every copy's clock drops to a time no earlier than any expiry move. The record's shape is unchanged; only the meaning is refined.
  - The signed `19-FORMAT-DRAFT.md` §3.4 (line 210) lists the field without defining it: `` `clock: { event: 'raised' \| 'cleared' \| 'reset', wall, highWater, stepMs, expiredAtReset? }` ``.
  - The definition "The system clock's reading" was only in `src/state/store.ts`'s `ClockEvidence` comment, which now says so for `'reset'`.
- **A startup refusal** **[DOCUMENTED]** (CTO decision 4): `MCPack: the clock reset requested with mcpack journal clock-reset couldn't be recorded (the journal refused it: <conflict>), so the gate won't start. Check the journal with mcpack journal verify <dir>, then start again.` For a journal failure the middle reads:
  - `couldn't be recorded (the journal failed: <detail>)`;
  - `couldn't be completed (the journal failed while plans and holds were expired at the old time: <detail>)`.
- **The jump warning** **[DOCUMENTED]** (CTO decision 2), logged by the copy that performs a reset when anything created during the jump is still open: `MCPack: warning: 2 plans and 1 hold still open were created during the clock jump (after <ISO>), so they expire later than their lifetime allowed, by up to <n> ms: plans plan_…, plan_…; holds hold_…. An approver can deny a hold that shouldn't stay open (mcpack-approve deny <hold>). Approved plans stay usable until they expire.` It lists at most 20 IDs of each kind, then "and N more", and is singular for one.
- **A documented limitation** (CTO decision 2): plans and holds created during a clock jump keep their later expiry in 2.0 (`docs/journal.md`, "Recovering from a clock jump").
- **A shutdown line** **[DOCUMENTED]** (CL-1 follow-up, below): `MCPack: at shutdown, 1 clock alarm record couldn't be written to the journal (the journal didn't confirm it within 2000 ms).` The cause reads `the journal is in the failed state`, `the journal didn't confirm it|them within <n> ms` or `the journal refused it|them`.
- **Proposal: `metrics().clock.recordsLost`** (CTO decision 1). An optional field, allowed under §8's stability rule ("minor releases may add fields"): the `raised` and `cleared` records the store refused twice. It is internal today (`gate.clockMetrics().recordsLost`), and exposing it needs the board.
- **`--help`** lists the command, and the usage errors name it ("verify, restore, accept-truncation or clock-reset").
- **Docs**: the 5 s time-sync requirement as a deployment requirement; the alarm's lines and refusals; recovering from a clock jump.
- **Behaviour**: after a reset, plans that had expired at the old mark read `expiresAt` = the reset's time.

## Carry items

- **19-12 (merging after this):** `serve.ts` has one added line in `startAssembled` (the `applyClockReset` call after `openJournal`), the function `applyClockReset` and `clockResetLine` (before the evidence section), two lines in `assemble` (`journalIo.wall`) and imports. The reset's expiry runs on the processing copy at startup whoever holds the sweep duty: it is guarded, and every copy was stopped.
- **19-18:**
  - the README and the CHANGELOG upgrade notes: `mcpack journal clock-reset`, and the 5 s time-sync requirement;
  - `docs/journal.md`'s Status note still says several copies and the evidence sink "arrive later" (19-08's carry);
  - the board-visible list above;
  - **the CL-1 note (CTO):** before the follow-up fix, a clock alarm record (`raised` or `cleared`) the gate had already logged could be lost at a clean shutdown, if an earlier clock record was still being written when the journal closed. Phase 18's fire-and-forget write had the same window.
- **19-16:** no latency-relevant change on the call path (see the per-call cost).
- **The fairness test in `test/catch-up.test.ts`** ("a lone copy never yields …", 19-08) is load-sensitive too (Gates, after the CTO review): about 650 ms of designed waiting inside `vi.waitFor`'s 1 s default. It is for the timing audit, if it isn't on its list already; left alone here.
- **The cascade test in `test/file-store.test.ts`** ("a batch that fails at the flush reruns stages 6 to 9", 19-07/19-09): **fixed elsewhere** (CTO decision 5). The timing audit of every timing-dependent file-store test, on another branch, covers it. Left alone here. It is load-sensitive and fails two ways (Gates); the possible fixes noted for that audit:
  - a `durableWaitTimeoutMs` well above the 2 s default, like the D9 tests' explicit values;
  - wait until the blocker's flush has taken its queue (for example, until the held `fsync` is reached) instead of 20 `setImmediate` ticks, which don't cover the I-worker's off-thread lock acquisition.
- **Phase 20:** the items below.

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-08's 80; 19-12 runs in parallel, so renumber at the phase gate.

- **81. ADR-001 §4.4 (gate time; RT-20 rewritten in Phase 20).**
  - Every batch header carries the writer's gate time. Every copy observes every header at recovery and in catch-up, and stamps only after catching up under the lock, so header times never decrease.
  - Copies must keep their clocks within 5 s; a copy ahead puts the others in the alarm.
  - The step is logged for backward steps only (D-18-51); a forward step is repaired with `clock-reset`.
- **82. ADR-001 §4.4/§4.5, the reset (FU-07, Q8 (a)).**
  - The reset batch carries the old mark; a copy lowers its gate clock when it writes or reads the record.
  - The verifier accepts a lower time only in that batch and the next.
  - The request is the state key `mcpack/clock-reset`.
  - The first copy to start expires at the old mark (the hold sweep at `mark`; plans and their admission entries moved to the reset's time), then writes the record and marks the request processed in one batch expecting the request's version.
- **83. ADR-004 `ClockEvidence`:** `wall` is the reset's time: the system clock then, but never earlier than the request's `requestedAt` (CL-4). `highWater` is the old mark and the record's `ts`. `expiredAtReset` counts the holds expired and plans moved by the copy that wrote it. Plans move to `requestedAt`, the one time every copy shares.
- **84. D-19-18, the alarm record's retry:** "with the next batch" means queued when the next batch is committed, as its own batch. A second failure is counted in the internal `recordsLost`; `durable_timeout` is no failure.
- **85. 19-FORMAT-DRAFT §9 `clock-reset`:** its refusals (nothing to reset, an empty journal, an incomplete last batch: 1; damaged: 3), its output, and writer 0. Offline batches carry the gate's time as `readChain` restores it, never below a reset's time. For accept-truncation too.
- **86. ADR-001 §4.5, the reset's limit (CTO decision 2) and refusal (decision 4):**
  - Plans and holds created during a jump keep their later expiry in 2.0; the copy that performs the reset lists the open ones by ID.
  - A reset that can't be completed stops startup, naming the command and `mcpack journal verify`.

## CTO review (2026-12-09)

1. **`recordsLost` stays internal.** Public metrics are a board commitment. Done: it is on the 19-18 list as a proposal, `metrics().clock.recordsLost`, an optional field under §8's stability rule.
2. **Plans and holds created during a jump keep their later expiry: accepted as documented for 2.0.** Capping would change the signed plan record. The mitigation needs no format change and is done as a small read-only pass:
   - the copy that performs the reset logs the open plans and pending holds created during the jump, by count and ID only, never their contents;
   - `docs/journal.md` states the limit plainly, with the warning and what an operator can do;
   - the limitation is on the 19-18 list.
   - **The rule** is "created after the reset's time and still open". This is the same as "an expiry later than the new time plus *its own* lifetime (`expiresAt − createdAt`)". It includes everything the decision's "plus their maximum lifetime" rule lists, because an item's own lifetime is at most the maximum. It needs no rulebook lookup (the maximum differs by role and kind), and it also lists items whose expiry is late but still within the maximum.
   - **Where:** at the first start after the reset, not in `clock-reset`, because hold IDs are sealed under the request key, which the offline command doesn't hold.
   - Not carried to Phase 22.
3. **The deviations: all accepted**:
   - `src/gate.ts`, `src/plans/plan-store.ts` and `test/support/copy-runner.ts`, with no public API change;
   - the changed expectations;
   - the accept-truncation fix;
   - the reset batch carrying the old mark.
4. **The refusal wording: accepted, improved.** It names `mcpack journal clock-reset`, keeps the journal's answer, and gives the next step (`mcpack journal verify <dir>`, then start again). Its words follow the three cause paths. Before, a journal failure surfaced as the bare journal error, without naming the reset.
5. **The flaky cascade test is fixed elsewhere** (the file-store timing audit); left alone here and kept on the carry list as "fixed elsewhere".

The CTO merges after the timing audit lands. If 19-12 merges first, this branch merges the phase branch (`git merge --no-ff`) on request.

## Follow-up: CL-1 at a clean shutdown (branch `fix/19-cl1-cleared`, from `feat/19-sealed-journal` at ba20248)

**What failed.** CL-1 failed once in the CTO's merge gate, beside 19-16's six test processes: `expected [ 'raised' ] to deeply equal [ 'raised', 'cleared' ]`, although the stderr line "clock alarm cleared" had appeared.

**Cause: a real loss at clean shutdown, not a test race.**
- The gate logged the line at once. It wrote the record later, chained behind the previous clock record's write, to keep the alarm's order.
- With `raised` still in `fsync`, the copy's clean shutdown closed the store first. `cleared` then reached a closed store and was refused. It waited for a D-19-18 retry with a next batch that never came, so it was lost.
- Nothing in the close path waited for the gate's chain.
- Only the gate's clock records were exposed: every other evidence write in `src` is awaited by its caller or enqueued in the same turn, so close drains it. Call decisions (Q2) were not affected.

**Reproduction.** `test/clock-reset.test.ts`, "cleared is logged while raised still waits in fsync; the copy then shuts down cleanly …". It holds `fsync`, raises then clears the alarm, starts a clean shutdown, and releases `fsync` once the store reports closed. It failed 3 times out of 3 before the fix with exactly the CTO's assertion, committed red as `e31efad` and reported before fixing.

**Fix** (approved with three conditions):
- **`gate.ts`:** the clock records are written by an ordered queue, one at a time, instead of an opaque promise chain, with the same order and the same D-19-18 retry. The new internal **`Gate.settleClockRecords({ timeoutMs, failed })`** runs at shutdown:
  - every record still waiting, including one waiting for its retry, is handed to the store at once while it is still open, in order, as its last try; the write in flight is waited for;
  - it resolves when each record is written or refused, or when the deadline passes;
  - whatever isn't confirmed written is counted in `clockMetrics().recordsLost` and named (`failed`, `timeout` or `refused`);
  - a clock record decided after shutdown began counts as lost.
- **`serve.ts`:** `closeJournal` calls it right before the store's close, so the store's close drain writes what was handed over. It then waits for the outcome and logs a loss once (`clockRecordsLostLine`, through the log seam, default `console.error`). `JournalSlot.settleClock` is set in `assemble`.
- **Condition 1, bounded.** The wait ends at the store's close deadline: `durableWaitTimeoutMs`, which `closeTimeoutMs` defaults to and `serve.ts` doesn't override. The timer starts at the hand-off and runs beside the store's close, so shutdown gets no longer than before. A stalled `fsync` or a store that never answers can't hold it: past the deadline the records are counted and logged, and the close goes on.
  - **Note (existing, unchanged):** the store's own close drain is bounded for lock waits only. A flush stuck inside `fsync` is still awaited (19-07's bound covers a lock another process holds).
- **Condition 2, off the call path.** Nothing on the call path changed except the existing per-commit retry check, still one length check. The latency quick run is below.
- **Condition 3, failed state.** If the store is in the failed state at close (`journalMetrics().state === 'failed'`), nothing is tried: the records waiting are counted as lost and logged once.
- **`docs/journal.md`** gains one sentence and the line.

**Tests** (`test/clock-reset.test.ts`, 35 tests):
- the reproduction, green: the journal holds `raised` and `cleared`, nothing is counted, nothing is logged;
- gate level:
  - a record waiting for its retry gets it at shutdown and lands;
  - refused again, it is counted (`refused`);
  - the deadline, with fake timers: a write still in flight at 2 s is counted (`timeout`), and the record queued behind it is handed over at once and written. When the stalled write answers later it isn't counted or retried again;
  - the failed state: nothing is tried, and what waits is counted (`failed`);
  - a record decided after shutdown began counts as lost;
- a copy in the failed state at shutdown: the record waiting for its retry isn't tried, is counted, and is logged once on stderr (no log seam);
- the line's wording.

**Gates** (Node 22.23.3, the tree as committed):

| Gate | Result |
|---|---|
| The reproduction | red 3/3 before the fix, green after |
| `test/clock-reset.test.ts` (the fixed tests, 35 each) 20 times under load (4 CPU busy-loops, `clock.multi.ts` running beside it, 19-16's runs) | 20/20, twice (before and after the coverage tests were added) |
| `test/multi-copy/clock.multi.ts` 20 times under load | 19/20 in the first round (CL-4, below), then 20/20 with load average 7 |
| typecheck, `typecheck:test`, build, `cmp README.md docs/docs.md`, `check:invisible` | pass; 551 files clean |
| `npm run test:coverage` | 93 files, **4,024 tests passed, 99.52% statements** (14,530 / 14,599); the new code is covered (the uncovered statements in `gate.ts` and `serve.ts` are older) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged (quick run). Gp′ − B1′ HL: N=1 0.318 ms, N=32 23.92 ms. G0′ − B1′: 0.125 ms, 0.566 ms. In line with 19-14's quick runs |
| Privacy (tracked files and commit messages), absolute paths, code points | no hits |

**Found on the way: CL-4 (processes) failed once, under load** (not this fix's code path; explained and fixed in "Follow-up 2" below). In the first 20-run round, CL-4 failed once: `expected 'done pay' to be 'Refused: this plan has expired …'`. One of two copies started together after a reset paid with a plan that had expired at the old mark, in a test that took 720 ms in total.
- **Hypotheses ruled out:**
  - a durable-wait timeout (it needs 2 s);
  - compaction's daily trigger, which reads the gate's time: duties start only after a copy's own reset;
  - a stale read: stage 9 re-reads the plan fresh and expects its version.
- From 19-14's order (each copy clamps before it writes the reset, through one first-in first-out queue, and every batch is guarded by the request's version), a clamp should always land before any reset record. I haven't found an ordering that breaks it.
- 160 targeted trials with a journal dump on failure, plus the 20-run rerun beside a dumping full-file copy (20 more), didn't reproduce it: once in about 220 runs.
- This fix touches only clock records and the close path, so the failure is unlikely to come from it, but I can't rule that out.
- **It was a plan revival (FU-07).** The cause was a backward step of the system clock between two copies' readings; see "Follow-up 2" below.

**Commits.** `e31efad` test (the reproduction, red); then the fix and these notes as `fix(19-14): …` and `docs(19-14): …`.

## Follow-up 2: CL-4, a backward clock step between two copies' readings (same branch)

**The lead (CTO):** this WSL2 machine's wall clock steps back about 2.6 s every 32 s (532 "Time jumped backwards" lines in the kernel log).

**Cause.**
- Two copies starting at once may both take a reset request (CL-4). X's expiry moves land first and move a plan's expiry to X's own reading of the system clock, `to`. Y's move fails on the plan's version.
- Y then writes the reset record with `wall` = the later of its first reading and its reading at the end.
- If the system clock stepped back between X's reading and Y's, Y's `wall` is below X's move. Every copy's gate time drops to `wall`, so the plan was live again until the system clock passed X's reading: up to the step, about 2.6 s.
- CL-4 pays within milliseconds of the reset. It needs the split (one copy moves, the other resets) and the step in between, which fits about 1 in 200.
- A steady skew between copies, which the 5 s time-sync tolerance allows, does the same.
- **Nothing read `Date.now()` directly:** the plan check, the moves, the sweep and `notAfter` all run on the gate clock. The cause was two system-clock readings by different copies.
- The CTO's first hypothesis (a copy that doesn't perform the reset deciding before the moves land) was ruled out by H1 and H2 (`813c414`).

**Reproduction.**
- `92d5583` (red), `expected 'paid' to be 'Refused: this plan has expired…'`, 3/3. It called X's expiry step directly, with X's reading as `to`, which hard-codes the old choice.
- It is replaced by a test that runs the real `applyClockReset` on both copies:
  - Y's writes are held at the lock;
  - X is held right after its plan move reaches the journal;
  - Y writes the reset;
  - X is released.
- One system clock for both copies, stepped back 2.6 s at each point of the sequence: after the request (the requested-ahead case), before Y takes the reset, between Y and X, between X's move and Y's reset, and after the reset. A no-step forward control is included.
- On the unfixed code it pays at exactly "between X's moves and Y's reset". The other cases refuse the payment and fail only on the new invariants.

**Fix** (`applyClockReset`, approved):
- Expiries move to the request's `requestedAt`, the time `mcpack journal clock-reset` recorded. That is the one time every copy shares, because it is in the journal.
- The reset's `wall` is the later of `requestedAt` and the system clock.
- So every expiry move is at or below every reset time, whichever copy moves and whichever writes the reset, and whatever the clocks do in between.
- The record's shape is unchanged.
- The reset line now reads "ahead of the time it resets to". `docs/journal.md` has the note beside `clock-reset` and in "Recovering from a clock jump".
- FU-07's expectation follows: the 6 h plan now expires at the request's time, `T0 + 2 h`, rather than the copy's reading.

**No false alarm** (CTO condition 2). A copy whose clock is behind the request's time by less than 5 s raises no alarm: its gate time holds at the reset's time until its clock passes it. Every step case asserts that neither copy is in the alarm after the reset and that no new alarm was raised (one each, from the day-ahead journal, before the reset).

**Tests** (`test/clock-reset.test.ts`, 43). All six step and control cases pass:
- neither copy pays;
- neither is in the alarm;
- the gate time is at least the request's time;
- one reset record, whose `wall` is at least the request's time;
- the plan expires at the request's time;
- the journal verifies.

**Gates** (Node 22.23.3, the tree as committed):

| Gate | Result |
|---|---|
| The reproduction (the step "between X's moves and Y's reset") | pays on the unfixed code; refused after the fix; the forward control refused before and after |
| `test/clock-reset.test.ts` (43 each) 20 times under load (4 CPU busy-loops, `clock.multi.ts` beside it) | 20/20 |
| `test/multi-copy/clock.multi.ts` 20 times under the same load | 20/20 |
| typecheck, `typecheck:test`, `cmp README.md docs/docs.md`, `check:invisible` | pass; 551 files clean |
| `npm run test:coverage` | 93 files, **4,032 tests passed, 99.51% statements** (14,528 / 14,599); the uncovered statements in `gate.ts` and `serve.ts` are the older ones |
| Privacy (tracked files and commit messages), absolute paths, code points | no hits |

**Commits** (`fix/19-cl1-cleared`):
- `813c414` test (H1, H2) and `69844d5` test (CL-4's failure diagnostics), both accepted;
- `92d5583` test, the reproduction (red);
- then the fix as `fix(19-14): …` and this section as `docs(19-14): …`.

## What the CTO must decide

Nothing open. One point to confirm with decision 2: the warning's rule is the item's own lifetime, not the configured maximum (above).
