---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-duties-A
kind: fix (not a numbered plan)
status: complete (awaiting CTO review)
---

# 19-FIX-duties-A Summary: duty ownership (I-3, I-4, I-6, I-8, N-1, C4)

Engineer A's part of the board-approved duty fixes (2026-12-10). It covers `src/journal/duties.ts`: who holds a duty, when another copy may take it over, and what the operator sees. The fixes share one state machine, so they were designed and landed together.

Commits on `fix/19-duties-a` (from b9091b0), not pushed:
- `8f176f2` fix(19-FIX-duties): duty handover: beats from the start, steady-clock stillness, a freed lock left to a live takeover holder, takeovers need their heartbeat written, a clean stop resets only its own epoch, operator lines (I-3, I-4, I-6, I-8, N-1, C4)
- `deaa2cd` merge: `feat/19-sealed-journal` (engineers C and D)
- `283017f` fix(19-FIX-duties): I-4 with I-9: a heartbeat time this process wrote is its own, so a copy's drain claim after its startup extend doesn't watch
- `332d472` test(19-FIX-duties): duty handovers across real copies at 1:5 timings (C1, C2, I-3, I-4, I-6, I-8)
- `06e39fd` merge: `feat/19-sealed-journal` again (engineer B)
- `30125ea` this summary
- `e02ba60` merge: `feat/19-sealed-journal` (C's CL-1 test fix)
- `540e894` fix(19-FIX-duties): DU-6: a retry that comes while a beat runs on the duty waits for it, so a killed holder's duty isn't held back a whole retry interval
- `3fc30b9` the commit adding section 7
- `d247646` merge: `feat/19-sealed-journal` (cc53068)
- `0298d63` fix(19-FIX-duties): NEW-1: a held duty's fence follows its record when another copy's compaction restates it; a fence refused while held is logged once per claim
- `c151345` test(19-FIX-duties): NEW-1 across real copies: duties split, one copy compacts, the other's sweep, drain and events keep committing under renewed fences
- `df2ece8` the commit adding section 8 (NEW-1)
- `d07b5be` merge: `feat/19-sealed-journal` (2ec8ac8)
- `320d906` test(19-FIX-duties): latency-copies: a copy exits only once its "done" line is handed to the OS (CI's "copy 0 exited with 0 before done")
- the commit adding section 9

Only `src/journal/duties.ts`, `test/duties.test.ts` and the new `test/multi-copy/duties-review.multi.ts` changed. `src/journal/tool.ts` didn't need to change: there is no new record field.

## 1. The fixes

**I-3: heartbeats start with the first round.** `start()` starts the heartbeat timer before `await tick()`; the retry timer still starts after it. If the copy resigned or stopped during the first round, both timers are cleared, so `resign()` racing the first tick no longer leaks `retryTimer` (Gemini's catch).

**I-6: stillness on the steady clock.**
- A standby now reads the heartbeat at every beat. It's a stat only: no lock, no journal.
- It times how long that reading has stayed the same on its steady clock (`performance.now()`, test seam `monoNow`), from the first read that saw it. The file's time only says whether the heartbeat moved; no copy compares it with its own wall clock.
- A takeover needs that reading to have stood still for the liveness timeout (two beats for a clean stop's 0). F-1's safeguards stay as they were: the same (version, heartbeat) pair at an earlier try at least two beats before, one more try of the lock, and the heartbeat unchanged after it.
- A standby tries once as soon as its reading has stood still long enough, instead of waiting for its next retry. A paused holder is therefore taken over about 15 to 16 s after its last beat, whatever the wall clock does.
- **Every write moves the heartbeat.** Each write sets a time later than the copy's last one: the wall clock, or 1 ms past the last write when that clock stands still or stepped back. Without this, a live holder on a frozen or back-stepped wall clock could look still.
- **A standby that has just started has no history.** It waits the full 15 s of its own reading. Before, it could take a long-stale holder over at its second try, about 5 s.

**I-4: a freed lock with a live takeover holder beside it.** I tried the reviewers' "watch" (Claude's alternative, no record field) first, and kept it: it passed all three of the brief's tests (section 3).
- **The decision is made in the step that takes the lock,** using a new optional synchronous reader, `HeartbeatIo.mtimeMsSync`. There is no wait between taking the lock and writing the heartbeat, so F-1's residual holds.
- **The copy claims at once** when the heartbeat is:
  - missing;
  - 0;
  - a time this copy wrote itself;
  - one it has read standing still for two beats of its steady clock;
  - or, if it has never read it, written more than two beats ago by the wall clock.
- **Otherwise it watches.** It holds the lock and writes nothing, and at each beat (and retry) it reads the heartbeat:
  - if it moved, a copy beats without the lock: this copy releases the lock, and the takeover holder takes it at its next beat;
  - if it stays still for two beats, nobody beats: this copy claims.
- **The watch is driven by beats,** so in-process tests drive it without sleeping.
- **A killed holder's duty still moves at the standby's next retry,** after at most two beats of watching.

**I-4 with I-9 (D's startup extend), found after merging D.** D's extend writes `duties/drain.hb` under the drain lock and leaves it fresh. The copy's own drain claim right after the extend then read it as a beat it had never seen, and watched it. With timers that was bounded at two beats. With `timers: false` the watch never ended, and DU-5, T-C4 (a) and both I-5 tests timed out.
- **The fix:** `HeartbeatIo` gains an optional `wrote(path)`. `nodeHeartbeatIo` remembers the time it last set on each file in this process; a journal is opened by one process at a time (RT-17), so those are this copy's own writes. A claim through a freed lock treats that time as its own and claims at once. A time another process wrote is still watched.
- **D's choice not to reset the heartbeat to 0 is the right one here.** A reset would let the copy's own claim steal from a live lockless holder.
- **`nodeHeartbeatIo` now reads whole ms.** In 20,000 trials, 49.8% of written times read back a microsecond off (`…222` read as `…221.999`), which broke exact own-write comparisons. Every time written is a whole ms.

**I-8: an unwritable heartbeat causes no ping-pong.** A takeover writes the heartbeat first and goes ahead only if that write succeeds. A claim through the lock goes ahead regardless, since the lock proves the duty is free. Nothing is latched: each try writes again, so the copy recovers once the disk or permissions heal. Each copy logs a failed write once per duty. A side fix: a failed takeover used to clear the two-look memory, so tries came only every other retry; it is now cleared only on a successful claim.

**N-1 (Claude's M-2): a clean stop resets only its own epoch.** A clean stop (`stopped`, `resigned`, `unregister`) catches up and reads the duty's record. It sets the heartbeat back to 0 only if the journal's epoch is still this copy's. If the record can't be read, it leaves the heartbeat alone.

**C4: operator lines.** They are exported line functions in `duties.ts`, marked **[DOCUMENTED]**; the exact text is in section 5.

## 2. Tests: before and after

**In process (`test/duties.test.ts`).** I ran the new tests on b9091b0's `duties.ts`. All 14 that existed then failed for the intended reason:

| Test | On b9091b0 |
|---|---|
| I-3: a slow first round holds back no beat; the standby takes nothing | failed: touches stayed at 4 (no beat timer) |
| I-3: resigned during the first round leaves no timer | failed: 2 live intervals |
| I-4: paused holder taken over, then killed; third copy started at once | failed: C claimed (epoch 3) |
| I-4: a resumed holder frees its lock; a watching standby leaves the duty | failed: C claimed |
| I-4: a fresh copy after a killed holder watches a recent beat, claims an old one | failed: claimed at once |
| I-6: takeover after 15 s of steady time, −2.6 s / −15 s / +20 s steps (3 tests) | failed: 22 s, 32 s, 12 s |
| I-6: +20 s step during a 6 s stall | failed: spurious takeover |
| I-6: a fresh standby waits the full timeout | failed: took over at 5 s |
| I-6: every beat moves the heartbeat (pinned and back-stepped wall clock) | failed: live holder taken over |
| I-8: unwritable heartbeat left at 0 | failed: ping-pong (A lost, epoch 5, B took over 3 times) |
| N-1: a lost copy's clean stop | failed: heartbeat reset to 0 |
| C4: the takeover, lost and journal-failure lines | failed (no lines) |

Added later, and passing:
- the I-4 kill timings (four phases; these pass on base too: they guard the "about 5 s" line);
- the I-9 interplay;
- `nodeHeartbeatIo`'s rounding and its memory of its own writes;
- edge paths: a watching copy at its retries, an unreadable heartbeat while watching, a write that throws at once, a clean stop with an unreadable journal, the line variants.

**Existing tests changed for the intended behaviour:**
- Two F-1 tests now let B read the heartbeat still for 15 s instead of 5 s (I-6: a fresh standby waits the full timeout).
- The failed-journal test: a takeover with an unwritable heartbeat is now refused and logged once, then goes ahead once the write heals (I-8). Its old step ("a failed touch is ignored; the takeover goes ahead") is gone.

**Coverage.** `src/journal/duties.ts` is at 100% statements and branches from `test/duties.test.ts` alone.

**Multi-process (`test/multi-copy/duties-review.multi.ts`).** Nine tests at 1:5 timings (heartbeat 200 ms, retry 1 s, liveness 3 s); each takes 3.8 to 13.7 s. Each copy is a bare child running `dist/`'s duties over a real journal, real lock files and real heartbeat files, with a wall clock it can step.

| Test | b9091b0's build | Fixed |
|---|---|---|
| C1: three copies at once (fresh, after a clean stop, after all killed) | harness error (the child didn't wait for the presence lock); not rerun on base after that fix | pass |
| I-3: slow first round | fail (overlap on drain, sweep, events) | pass |
| C2: SIGKILL, three trials, within a retry plus two beats | pass | pass |
| C2: SIGSTOP and SIGCONT | fail on the new log lines only (timing passed) | pass |
| I-4 (T2b): third copy started at once | fail (all 5 duties dual-held) | pass |
| I-4 (T2b): third copy already watching | pass (B usually wins the freed lock at its 200 ms beat) | pass |
| I-8 (T2d case 2) | fail (all 5 dual-held) | pass |
| I-6: −15 s (scaled) step during SIGSTOP | fail (6.3 s scaled) | pass |
| I-6: +20 s (scaled) step during a stall of 60% of the timeout | fail (spurious takeover) | pass |

## 3. Results on the merged branch (B, C and D in)

- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- In process, 363 passed, from these 10 files: `duties`, `checkpoints`, `holds`, `evidence-sink`, `approver-api`, `compaction`, `hold-events-served`, `metrics`, `switch` and `catch-up`.
- Multi-process, each file run on its own:

  | File | Result |
  |---|---|
  | `duties-review.multi.ts` | 9 passed |
  | `approver-duty.multi.ts` (DU-6, 7.5 s line) | 4 passed |
  | `duties.multi.ts` (T-M6) | 1 passed |
- **Gemini's suite on this build** (a scratch copy of their harness pointed at this `dist/`; their clone untouched). The base column is their report's b9091b0 figures:

  | Run | b9091b0 | Fixed |
  |---|---|---|
  | T2a: SIGKILL, 5 trials | 4.71 to 4.75 s | 4.72 to 4.74 s, 0 takeovers |
  | T2b: two copies, takeover | 19.08 s | 15.07 s |
  | T2b: three copies | C stole all 5 | 14.95 s takeover; `stolenByC: []`, no dual hold, max epoch 2 |
  | Clock edge 1 (−2.6 s step, worst phase) | 21.74 s | 14.76 s |
  | Clock edge 2 (+20 s step during a 6.2 s stall) | spurious takeover at 5.6 s | no takeover |

**The I-4 decision.** The watch passed all three of the brief's tests, so it stays, with no new record field:
- Gemini's T2b: no third-copy steal;
- a killed lock holder's duty moves in about 5 s (T2a, DU-6, T-M6);
- the existing `test/duties.test.ts`: unchanged, apart from the I-6 and I-8 behaviour changes above.

Gemini's `cause: 'takeover'` wasn't needed.

## 4. Where this departs from the reviewers

1. **I-4: the watch, but not Claude's prototype as written.**
   - The read at lock time goes through the I/O seam (`mtimeMsSync`), not a direct `statSync`.
   - The wall clock decides only for a copy that has never read the heartbeat; a copy that has read it uses its steady-clock readings.
   - The watch is driven by beats, with no sleeping loop.
   - Own writes (this copy's, and this process's through `nodeHeartbeatIo`) are recognised.
2. **I-6: no "half a retry of slack" (Claude).**
   - With per-beat readings, the stillness count starts within a beat of the holder's last write, and a standby tries at the first beat where the reading has stood still for exactly the liveness timeout. That removes the coin flip at 15 s that the slack was for.
   - A slack of half a retry would let a holder stalled for about 12.5 s be taken over, which breaks the 15 s promise.
3. **I-6: the clean-stop 0 is fast-tracked (two beats) for any copy, not only after a `cause: 'takeover'` record** (Gemini). There is no such field.
   - The 0 still has to pass the two-look, re-try and re-check safeguards.
   - A live holder overwrites a stray 0 at its next beat; a test pins that.
   - N-1 means only the epoch's holder writes 0.
4. **Two additions not in the brief, both needed by I-6 and I-4:**
   - every write moves the heartbeat (1 ms past the last write on a frozen or back-stepped clock);
   - `nodeHeartbeatIo` reads whole ms.
5. **A claim through the lock no longer writes the heartbeat a second time just before its commit.** It writes it when it takes the lock and at every beat while claiming. With the "always later" rule, the second write would only have added 1 ms.
6. **I-8: no "replace the file on `EPERM`/`EACCES`"** (Claude's suggestion; not in the brief). Phase 21's same-user check addresses the root cause.
7. **Internal interface additions (none exported from `src/index.ts`):**
   - `HeartbeatIo.mtimeMsSync?` and `HeartbeatIo.wrote?`;
   - `DutiesOptions.monoNow`;
   - `dutyTakeoverLine`, `dutyLostLine`, `dutyHeartbeatLine`.

## 5. Doc text needed

**Operator lines (new, [DOCUMENTED]; for the CHANGELOG and `docs/journal.md`):**
- A copy takes a duty over, every time:
  `MCPack: took over the <duty> duty at epoch <epoch> from writer <writer>, whose heartbeat hadn't moved for <seconds, one decimal> s.`
  - With no epoch record yet: `… from a copy with no epoch record, whose …`.
  - With a record whose writer is null: `… from writer unknown, …`.
- A copy loses a duty to a newer epoch, every time:
  `MCPack: lost the <duty> duty: its epoch <old> was replaced by epoch <new> (writer <writer>); this copy stops its work and stands by.`
  - With no valid record left: `MCPack: lost the <duty> duty: its epoch <old> is no longer in the journal; this copy stops its work and stands by.`
- A copy gives a duty up because the journal can't be read:
  `MCPack: gave up the <duty> duty at epoch <epoch>: the journal couldn't be read (<error message>); this copy stops its work and takes no duty until it can read the journal again.`
- A heartbeat that can't be written, once per duty in a copy:
  `MCPack: the <duty> duty's heartbeat file can't be written (<error code, else message>). Until it can, this copy takes the duty over from no other copy, and while it holds the duty another copy may take it over. Check the owner and permissions of <journal.dir>/duties/<duty>.hb.`

A clean stop, an unregistered duty and a resignation log none of these.

**`docs/journal.md`, "Single duties":**
- Replace the "paused" bullet with: "**A holder that is paused** (stopped, under a debugger, hung) is taken over once its heartbeat has stood still for 15 seconds, timed by the other copy's own steady clock (a wall-clock step neither hastens nor delays it): about 15 to 16 seconds after its last beat. A copy that has just started waits a full 15 seconds of its own before it takes anything over. Its writes as holder are refused from then on, and when it resumes it gives the duty up within 5 seconds. While a paused copy still holds the `drain` duty's lock, no copy writes the local evidence files."
- Replace the "exits or is killed" bullet with: "**A holder that exits or is killed** frees its lock, and another copy takes the duty at its next try: within 5 seconds. If the duty had been taken over from a paused copy, the copy that gets the freed lock first checks whether the takeover holder still beats (up to two seconds) and leaves the duty to it."
- Replace the limit bullet with: "**A heartbeat file a copy can't write** (another OS user's file, a read-only disk) is logged once per duty. That copy takes no duty over until it can write it again; while it holds a duty, a copy that can write the file may take that duty over."
- After "touched every second", add: "The other copies read it every second too."

**CHANGELOG:**
- Line 151: "take over within 5 s of its exit, or about 20 s when it is paused" becomes "or about 15 s when it is paused".
- Line 207 (known limits): replace with the heartbeat-file text above.
- Add to the 2.0 notes:
  - the three log lines;
  - "a copy that has just started waits a full liveness timeout (15 s) before it takes over a paused copy, even one whose heartbeat is long past".

## 6. What I couldn't settle

- **The wall clock still matters in one corner.** A copy that has never read the heartbeat decides whether to watch by the wall clock. That takes a forward step at the moment a freshly started copy takes a freed lock while a lockless takeover holder runs, and then behaviour is the base's (a ≤5 s overlap). A backward step only makes it watch for up to two seconds when it needn't.
- **Copies in one process share `nodeHeartbeatIo`'s memory of its writes.** In-process tests that run several served copies on the real I/O therefore see each other's writes as their own, and don't watch. That's test-only: RT-17 keeps production to one journal opener per process. The in-process I-4 tests use per-copy memory I/O.
- **The clean-stop 0 under an external lock-busy storm (the review's T1c)** wasn't rerun. It needs an outside process hammering the lock files; Claude notes that nothing in a deployment does this.
- **Unchanged:**
  - the ~5 s overlap after SIGCONT (N-2/M-3, Phase 20);
  - Gemini's note that a claim's `durable_timeout` can leave a phantom epoch record;
  - the standby's per-beat read uses the async `fs.promises.stat`, which can lag behind slow fsyncs. A lag only delays a takeover; it never hastens one.

## 7. Follow-up: DU-6's skipped retry (traced by engineer C)

**The regression.** From 0a5710d on, about 2 in 10 DU-6 runs moved the listener in about 10 s against the 7.5 s line, after a probe copy was killed.
- **The cause** (C's §7): `tick()` ran each duty's retry through `exclusive()`, which skips a busy duty.
- **Why the beat was there:** I-3 starts the heartbeat timer before the retry timer, so every fifth beat fires just ahead of a retry.
- **Why it was still running:** with I-6, a standby's beat holds the duty across an async `stat` of the heartbeat. The standby's first retry after the kill was skipped, and the duty moved a retry interval late.
- **The same could hit a holder:** a beat running its work's check (the listener's) could swallow a retry, delaying the epoch check that notices a lost duty.

**The fix: C's first option.** A retry that finds a beat running waits for it, then runs.
- Each duty records what runs on it (`retry`, `beat` or `stop`) and a promise that resolves when it ends.
- A retry that finds a retry or a stop running still leaves it to that one, and a beat that finds anything running still skips its turn.
- Stop, resign and unregister wait on the same promise instead of polling every 5 ms.

**Why not the second option** (a standby's heartbeat read that doesn't hold the duty):
- It would let reads interleave with a retry's look and a claim. That is safe for stillness, since a stale read can only restart the count, but it weakens "one operation per duty at a time".
- It wouldn't cover the holder's case: a slow `work.beat()` would still swallow the epoch check.

**What still holds:**
- one operation per duty at a time, so claims never overlap;
- the waiting retry starts in the same step the beat's end wakes it, so no wake-up is lost;
- I-4, I-6, I-8 and N-1 are untouched (every in-process test of them passes).

**Tests** (both failed before the fix, as required):
- a retry that lands while a standby's beat is reading the heartbeat claims a killed holder's freed lock once the beat ends (before: `[held false, epoch 1]`);
- a retry that lands while a holder's work checks itself at a beat still reads the newer epoch and gives the duty up (before: still held, no stop).

`duties.ts` stays at 100% statements and branches from `test/duties.test.ts`.

**Verification on `540e894`:**
- **Focused in process:** 365 passed (the same 10 files as section 3).
- **DU-6 under load:** `approver-duty.multi.ts -t DU-6`, 20 recorded runs with 4 CPU hogs running. I added two temporary `console.log`s to the test to record each handover time, then reverted them with `git checkout`.
  - All 20 passed.
  - Killed-probe handover: 5,026 to 5,042 ms; no run near 10 s.
  - Clean-stop handover: 2,913 to 3,935 ms.
  - Ten earlier unrecorded runs under the same load also passed.

  | Run | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
  |---|---|---|---|---|---|---|---|---|---|---|
  | killed (ms) | 5027 | 5032 | 5042 | 5031 | 5038 | 5032 | 5032 | 5034 | 5033 | 5030 |
  | clean (ms) | 2918 | 3928 | 2922 | 3928 | 3927 | 2917 | 3927 | 2921 | 3928 | 2917 |

  | Run | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 |
  |---|---|---|---|---|---|---|---|---|---|---|
  | killed (ms) | 5034 | 5042 | 5026 | 5034 | 5036 | 5029 | 5038 | 5032 | 5036 | 5033 |
  | clean (ms) | 2916 | 3925 | 2922 | 3935 | 3931 | 2919 | 2913 | 2919 | 2918 | 3927 |

- `duties-review.multi.ts` 5 times: 9 of 9 each run. `duties.multi.ts` (T-M6) 5 times: 1 of 1 each run.
- Full `npm run test:multi` twice: each run 17 files, 61 passed and 1 skipped (115 s and 118 s).

## 8. Follow-up: NEW-1, a stale fence after another copy's compaction (the Claude re-test)

**The problem** (`CLAUDE-RETEST.md`, NEW-1; pre-existing, widened by I-2 and I-10).
- A compaction restates every key. The compacting copy keeps its versions (CP-1), but a copy that reads the restated journal sees each duty record under a new version.
- A duty held in that copy kept the version from its claim, and its retry compared epochs only.
- So every commit under its fence was refused from then on:
  - the sweep stopped, silently;
  - the drain's position went unrecorded, and evidence buffered toward D9's refusals;
  - delivery's cursors never persisted;
  - remote checkpoint appends were blocked (I-10).
- It needs the compacting copy and another duty's holder to be different copies.

**The fix** (the reviewer's prototype, extended):
- **A holder's claim is its record's epoch and writer.** At each retry, after its catch-up, a holder that finds its own claim under a new version takes that version for its fence.
- **It also checks at every beat,** from what the copy has already read (no catch-up). A commit refused for a stale fence read the restated journal before its expectations were checked, so the holder's next beat, at most a second later, renews the fence.
- **A record with this copy's epoch but another writer** is now another copy's: the holder gives the duty up. Before, the epoch alone kept it.

**Why epoch plus writer can't keep a copy that truly lost the duty.** I checked every path that writes or changes a duty record:
- `claim()` in `duties.ts` is the only writer (the code is the evidence; `src/approver/cli.ts` only reads the listener's record). It writes epoch + 1 by compare-and-set against the version it read, so two claims can never write the same epoch, and every takeover or acquisition writes a higher epoch than the one it replaced.
- **Compaction's restatement** writes each key's latest value unchanged (`buildSnapshot`), so epoch and writer survive and only the version moves. That is exactly the case the renewal is for.
- **The offline journal tools** (`mcpack journal`, `tool.ts`) need exclusive presence, so no copy runs then.
- **A copy's writer number** is set once at open, as the highest writer seen plus one, so it is unique in the journal and fixed for the store's life (`file-store.ts`).

So "same epoch and same writer" can only be the record this copy's own claim wrote. A copy that lost the duty sees a higher epoch, or another writer, and gives it up. The renewal never moves a fence backwards to a claim that isn't this copy's.

**An immediate re-read when a fenced commit is refused** (the coordinator's question). Doing it exactly would need each fenced caller to report its refusals to the duty:
- the sweep's commit helper (`hold-store.ts`, through `gate.ts` and `serve.ts`);
- the drain (`drain.ts`);
- delivery (`delivery.ts`);
- the checkpoint fence (`serve.ts`).

All of these are outside my files, so I didn't change them. The beat renewal gets close without them: the refused commit has already read the restated journal, so the fence is renewed within a beat (≤1 s), with no extra journal I/O. Every fenced work retries anyway (the drain with backoff, delivery at its next poll, the sweep at its next run). If an exact re-read is wanted, the duties side would be a handle method the callers call on a refusal on the fence key; that is a small follow-up across those four files.

**The warning** (no `metrics()` field, as asked). **[DOCUMENTED]**, logged at most once per claim:

`MCPack: warning: the <duty> duty's fence went stale while this copy held it (epoch <epoch>): its epoch record was restated under a new version, as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty.`

- **When:** a renewal finds that a fence was handed out since the holder's last look (its last beat or retry). Only the callers know their commit results, so duties judge from fence hand-outs.
- **One imprecision:** a commit made in the same beat just before the restatement went through, yet is counted the same, so the line can come without a refusal in that narrow case.
- **When it stays silent:** a restatement with no fence handed out since the last look renews the fence without a line.

**Docs note: the I-9 own-write rule (the re-test's NEW-3), for the residuals.**
- **The case:** a copy's startup extend writes the drain duty's heartbeat under the drain lock, and its duties treat that time as their own. If a takeover holder is beating without the lock while the extend runs, and the copy's own write is still the latest when its drain claim takes the freed lock, that claim goes ahead at once instead of watching. The result is an overlap of up to 5 s beside a live takeover holder, until that holder's next retry sees the newer epoch and gives the duty up.
- **What it needs:** the drain's paused holder died less than a beat before the copy started, beside a live takeover holder.
- **Why it is harmless:** after the other fixes, commits are fenced, and the local sink and checkpoint writes need the lock.

Suggested sentence for `docs/journal.md`'s limits:
> In a narrow case a copy that starts just as a paused drain holder dies, beside a copy that took the drain over, can claim the drain at once rather than waiting to see whether the other copy beats; both then hold it for up to 5 seconds, which the fences make harmless.

**Tests** (the first two failed before the fix):
- **Split duties over two file stores, with a real compaction:** the sweep holder's fenced commit is refused after the compaction and still refused after its retry (before the fix). With the fix, the retry renews the fence, the commit goes through, the epoch is unchanged, and the warning is logged once.
- **The same epoch under another writer:** before the fix the copy kept the duty; now it gives it up.
- **Renewal at a beat** without a catch-up, after a refused commit.
- **A silent renewal** when nothing was committed since the last beat.
- **The warning once per claim:** a second restatement logs nothing, and a new claim logs again.
- **Multi-process, in `duties-review.multi.ts`:** copy A holds compaction, copy B holds the sweep, drain and events. After A compacts, B's fenced commits for all three go through again within a beat or a retry, with unchanged epochs. On the build before the fix, the sweep's commits stayed refused.

`duties.ts` stays at 100% statements and branches from `test/duties.test.ts`.

**Verification on `c151345`:** 
- **Focused in-process tests:** 370 passed (the same 10 files as section 3).
- **`duties-review.multi.ts`, 5 times:** 10 of 10 each run.
- **`approver-duty.multi.ts`, 5 times:** 4 of 4 each run.
- **Full `npm run test:multi`, once:** 17 files, 62 passed and 1 skipped (115 s).

## 9. Follow-up: CI's "copy 0 exited with 0 before done" (latency job on cc53068)

**What CI saw.** The durable latency job aborted in the two-copy N=1 cell, repetition 11: `latency-copies: two-copy N=1 rep 11 copy 0 exited with 0 before "done"`. The ten repetitions before it passed, as did every gated cell.

**The cause: a harness race, not a product bug, and it predates today's fixes.**
- **What "done" waits for** (`test/harness/latency-copies.ts`). On `stop`, a copy builds its result and writes it as one `done` line. It then runs `harness.close()` and calls `process.exit(0)`. The orchestrator's `CopyProcess.next('done')` reports "exited … before done" if the copy's `exit` event comes before it has parsed that line.
- **Why the line can be lost.** At CI's full size the `done` line is about 420 KB (423 KB measured here). On a pipe, Node hands the kernel what fits and queues the rest in the process (`write()` returned `false`, `writableLength` 423,023). `harness.close()` takes about 16–28 ms, and `process.exit()` then drops whatever is still queued.
- **When it happens.** It needs the orchestrator to be busy longer than that. Both copies send `done` at the same moment, and the orchestrator parses one copy's 420 KB line while the other closes. When it is, the line is cut short, readline never completes it, and the exit reads as "before done".
- **The event loop never emptied.** `--trace-exit` shows every copy exit is `stop`'s own `process.exit(0)` (latency-copies.ts), after `done` was written. The copy is kept alive by its stdin reader and by `stop`'s ref'd 25 s timer.
- **The sibling children already handle this.** `latency-v2-run.ts` and `latency-gated.ts` exit from their result's write callback. The copies child, added with the copies cell in `10a78ea` (2026-12-09), was the only one that didn't.

**Evidence.** I used a scratch driver, not committed and now deleted, that runs `latency-copies.ts`' copy child exactly as `runCopies` does: two copies, N=1. It recorded whether each copy's `done` ever arrived, and ran the copies with `--trace-exit`.
- **Isolated:** a child writes a 423 KB line and exits 15–20 ms later while the parent is busy. The parent received 146,176 of 423,015 bytes and no newline.
- **With the real copies:** 5,000 calls per copy, a 210 KB `done` line, and the orchestrator blocking its event loop for 300 ms after `stop`. (A 104 KB line fits this kernel's pipe and isn't cut.)

  | Tree | Copy exits that lost "done" |
  |---|---|
  | b9091b0 (before today's fixes) | 6 of 6 (146,176 bytes arrived, no newline) |
  | cc53068 | 6 of 6 |
  | 2ec8ac8 (head, with NEW-1) | 6 of 6 |
  | this branch, with the harness fix | **0 of 6** (every 210 KB line whole, 7–9 ms before the exit) |

- **With an idle orchestrator, nothing failed:** 0 of 60 copy exits with 8 KB lines and the parent busy, and 0 in a full CI-sized run (423 KB, 126 s here). Failing needs a busy orchestrator, which is CI's two-vCPU runner parsing the other copy's line.
- **Why first today.** The copy's window (from `done` written to exit, idle orchestrator, 10 exits each) is about the same at all three trees:

  | Tree | Median window | Range |
  |---|---|---|
  | b9091b0 | 22.7 ms | 16.6–28.0 ms |
  | cc53068 | 21.5 ms | 16.7–27.9 ms |
  | 2ec8ac8 | 19.3 ms | 18.1–27.1 ms |

  Today's fixes didn't materially change it, and the 2ec8ac8 median is within the run-to-run spread. A first hit after the cell had run in CI since 2026-12-09 fits a race whose odds depend on runner load. I didn't check the CI history itself.

**The fix (harness only, `test/harness/latency-copies.ts`, +15/−2 lines).**
- A new `emitFlushed()` writes an event line and resolves on its write callback, that is, once the line is handed to the OS.
- `stop` writes `done` with it and exits once both that write and `harness.close()` have finished, under the existing 25 s `STOP_SETTLE_MS` bound. Before, it awaited `harness.close()` alone.

Nothing measured changes: the result is computed exactly as before, and only the moment the copy process exits waits for its own output. The other events (`ready`, `warmed`, `measured`, `error`) are small and fit the pipe whole, so they stay as they were. The cell's `(process … ms)` wall time can now include that wait, about a pipe's worth of reading; it is reported, never judged.

**Runs** (load under about 2 for the timing-sensitive runs):
- the reproductions above;
- `test/latency-durable.test.ts`: 21 of 21, including the quick durable run with two copies on one journal;
- `npm run typecheck:test`: clean.

No product code changed in this follow-up.

