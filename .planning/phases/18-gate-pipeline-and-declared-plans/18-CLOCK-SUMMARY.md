---
phase: 18-gate-pipeline-and-declared-plans
plan: CLOCK
status: complete
decisions: [D-18-51, D-18-14]
---

# Gate clock alarm Summary (D-18-51)

Branch `fix/18-gate-clock-alarm`, from `feat/18-gate-pipeline` at 90d5ba9. Replaces ADR-001 RT-20's monotonic carry (18-20 findings 1 and 2). No ADR edited (D-18-14); the change-log items are below.

## The rule as implemented

- **Time** (`createGateClock`, `src/state/memory-store.ts`): `now()` is the system clock, floored to whole ms, never below the high-water mark. The mark is the highest time `now()` returned or `observe(ts)` read; `observe` rounds up. There is no monotonic term: `createGateClock` takes `{ wall }` only (the `monotonic` parameter is dropped, not deprecated; the clock is internal).
- **`GateClock.alarm()`**: how far the system clock was behind the mark at the last `now()`/`observe()` (`{ stepMs, active }`), or `undefined` when it wasn't behind. It reads no clock.
- **Tolerance**: `CLOCK_TOLERANCE_MS` = 5,000, not configurable. Behind by at most 5 s: `now()` holds at the mark, nothing is refused, no alarm. More than 5 s: the alarm is active and `now()` still returns the mark. It clears automatically once the system clock is within 5 s again (exactly 5 s counts as within).
- **Watcher** (`createGate`, `src/gate.ts`): every read of the gate's time compares `alarm()` with the last state. On a change it writes one `console.warn` (`MCPack: clock alarm: …N ms behind…` / `MCPack: clock alarm cleared: …`) and one `'clock'` evidence record, and counts it. A store clock without `alarm()` is adapted with no alarm (`gateClockOf`).
- **No shutdown.** Holds stay pending; nothing un-expires, because the gate's time never drops below the mark.

## Refusal surface (only while the alarm is active)

| Action | Where | Answer | Evidence |
|---|---|---|---|
| `ApprovalQueue.decide` | `queue.ts`, before the hold is read | `{ ok: false, reason: 'clock_unavailable' }`; approver API **503** with that body, no detail; `mcpack-approve` exits 1 with "the server's clock went backwards; try again later; the hold stays pending" | the usual refused-attempt `approval` record, rule `approval.clock_unavailable`, `holdId: null` |
| Dead-letter `act` (settle, re-dispatch) | `dead-letter.ts`, before the hold is read | same reason, 503 | `dead_letter` record, rule `dead_letter.clock_unavailable` |
| A call of a tool with `needsPlan` | `stages.ts`, after stage 5, before a reconcile, the turn, the plan check and the engines | `CLOCK_UNAVAILABLE: The server's clock is being checked. Try this call again later. (decision dec_…)`, `isError`; outcome stage 6, rule `clock.unavailable` | none (like other stage-6 refusals) |
| `declare_intent` (direct and through `call_tool`) | `plan-store.ts`, right after its time read, before parsing, the rate token or evidence | the same fixed text | none |
| The hold sweep | `gate.ts` timer | tick skipped (`sweepsPaused`) | none |

Not refused, by choice (the default is the board's list):
- **Check-backs** of a held call, including a stored result: they only read and change nothing. A pending hold reads `held`, or `expired` if it is past its expiry at the gate's time.
- **Views** (`list`, `get`, dead-letter views): reads.
- **Tools without a plan**, including non-plan holds (`approvalThreshold`): not on the list. Such a hold is created at the mark and can't be decided until the alarm clears.

Dead-letter actions **are** refused, which goes beyond the board's list: they are decisions in MCPack's own model (`ApprovalEvidence.decision`), share the approval route, and a re-dispatch starts a run. "Nothing runs, expires or is decided" needs them refused.

The sweep pause covers the same rule: with a mark raised by `observe` (a record from the future), the sweep would otherwise expire holds and mark runs uncertain during the alarm.

## Metric and evidence shapes

- **Metric**: `gate.clockMetrics(): ClockMetrics` on the internal `Gate`, next to `holdMetrics()`, `planMetrics()` and `holdEventMetrics()`. It is not on the public handle, like the others, so `serve.ts` is unchanged. Its fields are `{ alarms, active, stepMs, largestStepMs, refusals, sweepsPaused }`. `largestStepMs` counts steps within the tolerance too. Reading the metric reads the gate's time first, so the state is current.
- **Evidence** (`buildClockEvidence`, `src/state/records.ts`): `phase: 'clock'`, `ts` = the mark, `decisionId` `clk_…`, and `clock: { event: 'raised' | 'cleared', wall, highWater, stepMs }`.
  - A raise has `outcome: 'deny'` with rule `clock.alarm_raised`; a clear has `'allow'` with `clock.alarm_cleared`.
  - Fields that name a caller are empty: `principalKey` is the all-zero keyed digest under the content key's ID, `tool: ''`, `argHash`/`planId`/`holdId` null, `facts` null, and `policyHash` is the gate's.
- **`notAfter`**: the record is committed without `notAfter`, because it reserves and starts nothing, so it never conflicts with the store's `notAfter` rule. Its `ts` is the mark, so timestamps stay monotonic.
- **Write**: best effort and chained in order. A refused write leaves the warning, metric and refusals, and the next record is still written.

## Tests

New:
- `state-store.test.ts`: the 1.24× monotonic WSL2 case (with `performance.now` spied to run fast, and an old caller's `monotonic` passed through a cast), where `now()` equals the system clock exactly and `performance.now` is never called. Also a 3 s step back within tolerance, the 60 s alarm and its 5 s boundary, and `observe` more than 5 s ahead.
- `approval.test.ts` "D-18-51: the gate clock alarm" (×4):
  - **60 s back**: one warning, one record and the metric. Then `decide` gives `clock_unavailable`; a plan-gated call and `declare_intent` (direct and through `call_tool`) get the text; the hold stays pending and an expired plan stays expired; a check-back and a no-plan tool still answer. After the clear: one warning, one record, and the same actions work.
  - **3 s back**: nothing refused, no warning, no record.
  - **`observe` 60 s ahead**: raises the alarm.
  - **Refused evidence write**: the warning, metric and refusals remain, and the clear record is still written.
- `approver-api.test.ts`: decision and dead-letter action answer 503 `clock_unavailable`, then work.
- `cli-approve.test.ts`: the hint, exit 1, hold pending; then approve works.
- `pipeline.test.ts`: the refusal comes after stages 2 to 5 and before reconcile, the plan read and the engine; check-backs and no-plan tools pass.
- `holds.test.ts`: the sweep pauses, and the first tick after the clear expires the hold.
- `gate.test.ts`: a store clock without `alarm()`.

No test sleeps: clocks are injected, and fake timers are used for the sweep.

**Changed expectations:**
1. `state-store.test.ts` SS-3: after a backward step the time holds at the mark until the system clock passes it. It used to move on with monotonic time (4,000, then 10,050).
2. `state-store.test.ts` "a fractional monotonic clock gives whole milliseconds": removed, since there is no monotonic term. Replaced by the 1.24× test, plus a floored fractional system clock in the observe test.
3. `state-store.test.ts` "observe rounds a fractional record timestamp up": without monotonic time the reading stays at 5,001 (it was 5,002), and the "just above" case is 5,001.0001 → 5,002 (it was 5,002.0001 → 5,003).
4. `state-store.test.ts` "the default clock running ahead … reads whole milliseconds": now holds constant at the record's whole millisecond with the alarm active (it used to advance with `performance.now`). Renamed.
5. `state-store.test.ts` "a manual clock stays put without monotonic time": renamed only.
6. `cli-approve.test.ts` 18-20 finding 1: an injected fractional system clock and a fractional record 4 s ahead (within the tolerance). With 60 s ahead the gate is now in alarm and `declare_intent` is refused. The assertions are unchanged.
7. `approver-api.test.ts` CN-2: `clock_unavailable: 503` added.
8. Mechanical: `monotonic: () => 0` removed at 22 call sites in 18 test files, with no expectation change.

## Change log for Phase 20 (D-18-14)

**ADR-001 §4.4 (RT-20), rewritten in Phase 20:**
- The gate's time is the rule above (system clock, high-water mark, whole ms; no monotonic term). The 5 s tolerance holds the time at the mark; beyond it, the alarm.
- RT-20 says "a step either way is logged and reported as a metric". Now only a backward step is: more than 5 s logs and records, and any step shows in `largestStepMs`. Without a monotonic reference a forward step can't be told from real time. It still ages plans and holds early, which fails closed.
- While the alarm is active, time-sensitive actions are refused and the sweep pauses. There is no automatic shutdown.

**ADR-004:**
- (a) `EvidencePhase` gains `'clock'`.
- (b) `EvidenceRecord.clock?: ClockEvidence` (`{ event, wall, highWater, stepMs }`). A gate-level record has no caller and uses placeholders (`principalKey` all-zero, `tool: ''`). Phase 19's discriminated union should drop these fields for gate-level records, along with `gap`, `alarm_gap` and `checkpoint`.
- (c) `ApprovalRefusal` (and so `DeadLetterRefusal`) gains `'clock_unavailable'`, and decision 10's 503 list gains it.
- (d) The wire texts gain the fixed `CLOCK_UNAVAILABLE` text (decision 1's list; ADR-003 §1's stage-6 row).
- (e) `CommitBatch.notAfter`'s doc text names D-18-51 instead of the monotonic carry.

Internal, not contract: `GateClock.alarm()`, `ClockStep`, `CLOCK_TOLERANCE_MS`, `ClockMetrics`/`Gate.clockMetrics()`, and the `clockRefuses` hook on the pipeline, plan store, queue and dead-letter options. There is no new public export and no new config key.

## Decisions for the CTO (resolved in review)

1. **Approval connector: approved and made.** `'clock_unavailable'` is in the connector's `RETRYABLE` set (`src/approver/connector.ts`), so a decision refused during an alarm fails the delivery (500) and the sender's retry presents the hold again; it stays pending meanwhile. `docs/approvals.md`'s connector section says so. Test: `approval-connector.test.ts` "the clock alarm through a connector", which fails without the fix (the refusal was answered 204, as if final).
2. **Dead-letter actions refused and the sweep paused**, beyond the board's list: accepted (reasons above).
3. **The ADR-004 change-log items (a) to (e)**: the CTO appends them to `18-CONTEXT.md` after the merge.

## Known limits

- **Hold admission during an alarm.** The admission path's expiry of an older hold found through the dedupe entry (`admit.ts`, LOW-5; non-plan holds only) still writes during an alarm. It compares that hold's expiry with the mark, so it can only expire it early, which fails closed (accepted in review).
- **Forward steps are not detected** (see the RT-20 carry item).

## Phase 19 carry

- Restore the high-water mark at start: `observe()` the journal's highest time during recovery. A machine whose clock is more than 5 s behind it starts in alarm.
- Copies sharing a store must keep their clocks within 5 s (time sync). Every record read from another copy goes through `observe(ts)`, so a copy more than 5 s ahead puts the others in alarm. Document this as a deployment requirement.
- Nothing in `src` calls `observe` yet; the file store's reads must.
- The file store's clock implements `alarm()` (or reuses `createGateClock`).
- The alarm record is written best effort (fire and forget). Decide whether the journal should retry it.
- Phase 20 ADR text: RT-20's "a step either way is logged and reported as a metric" becomes "backward only". Without a reference clock a forward step can't be told from real time, and it fails closed (accepted in review).

## Gates (Node 22.23.3)

- typecheck, typecheck:test, build, `cmp README.md docs/docs.md` and `check:invisible` (192 files): pass.
- `test:coverage`: 3,065 tests pass; statements 99.83%, lines 100%.
- OIDC coverage: 416 tests pass, 100% statements.
- `ph2-timing`: PASS. `rc18-self-check`: 90 passed, 0 failed.
- `latency-v2 --gated --quick` (not judged), as Gp′−B1′ / G0′−B1′:
  - this branch: N=1 0.351 / 0.031 ms, N=32 23.505 / 2.401 ms;
  - base 90d5ba9, same quick run: 0.381 / 0.132 ms and 25.326 / 1.828 ms;
  - noise at this n.
- Clock read micro-benchmark: about 63 ns before (it also called `performance.now()`), about 36 ns now including the watcher's `alarm()` check. No per-call cost is added.

## Commits

4ab32e3 (clock rule), 5bc0459 (alarm, refusals, metric, evidence), c0ea9b7 (tests), 76308c0 (docs), b4f95ec (this summary); after review: the connector retry (fix and test) and this summary's update.
