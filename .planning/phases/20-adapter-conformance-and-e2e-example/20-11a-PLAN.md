---
phase: 20-adapter-conformance-and-e2e-example
plan: 11a
type: execute
wave: 3
depends_on: [20-09b, 20-10]
files_modified:
  - src/types.ts
  - src/serve.ts
  - src/gate.ts
  - src/evidence/drain.ts
  - src/evidence/checkpoint.ts
  - CHANGELOG.md
  - docs/journal.md
  - docs/approvals.md
  - docs/evidence.md
  - docs/proxy.md
  - test/destroy.test.ts
  - test/evidence-sink.test.ts
  - test/checkpoints.test.ts
  - test/multi-copy/destroy.multi.ts
autonomous: true
board_checkpoint: "Stop if a step, deadline, default, range, refusal or operator line of draft §5.1 can't be built as signed; if the generation drain or a startup failure would behave differently from §5.1 'Other callers'; or if CI's latency job fails past a ceiling after the merge."
requirements:
  - REQ-v2-e2e-example
must_haves:
  truths:
    - "destroy(options?) returns Promise<void>; every call returns the first call's promise; it never rejects or throws; an invalid timeoutMs logs the signed line and uses 5,000 ms (§5.1)"
    - "From the call, with or without a journal: every new tool call, search_tools and declare_intent included, gets the generic refusal with rule gate.closing (recorded when evidence is on and the principal is usable); approvals decide and act answer journal_unavailable; the approver listener closes; the listener, events, sweep and compaction duties start stopping (§5.1 step 1)"
    - "Runs on approval and dispatched calls are awaited until start + ⌊D/2⌋, counted with or without a journal (step 2)"
    - "The final drain runs while this copy still holds the drain duty, to the head's evidenceSeq fixed after the flush, until start + ⌊7D/8⌋, committing its position through the fence after each acknowledgement (steps 3–5; D-20-23 (3))"
    - "The checkpointer makes at most one append attempt at close, aborted at start + D; then the drain duty is released, the sink closed, the duty stops awaited, and the journal and backend closed together (steps 6–8)"
    - "The three startup-failure paths and the generation drain use destroy({ timeoutMs: 0 }) (§5.1 'Other callers')"
---

<objective>
Q3's A: a shutdown that waits, in a fixed order and within one bound, so a process can stop without losing work it could have finished (carry 5; B-20-2). Builds the signed draft (f011bf3) §5.1 in full, open item 1 (5,000 ms and its split), §9's "after destroy()", and D-20-23 (3) (`closeJournal` stops the duties before the drain today).

**Size.** Five source files (`types.ts`, `serve.ts`, `gate.ts`, `drain.ts`, `checkpoint.ts`), the upper end for one plan. It isn't split: step 1's closing flag and steps 2–8's order share `serve.ts`'s close path, and a half-built shutdown would be worse than today's. The tasks are ordered so each commit builds and passes.

The outline's 20-11 is split here (`destroy()`) and 20-11b (the approver client's `journal` option and `whenActive`), which share only the listener's close.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§5.1; §5.6 for close rejecting whenActive; §9; §10 B-20-2; §11 open item 1)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (Q3, D-20-23 (3))
@.planning/phases/20-adapter-conformance-and-e2e-example/20-02-SUMMARY.md (the drain and duty changes this builds on)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-10-SUMMARY.md

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-11a): ...` / `test(20-11a): ...`.

**Timeouts.** Deadlines are measured on the steady clock (`performance.now()`), never `Date.now()` (the WSL2 wall clock steps back). Tests that check a bound give it generous slack (for example, "resolves within D + 2,000 ms") and a test timeout of at least 30 s; only a test whose subject is the bound itself uses a small D.

**Test first.** Write these before the code and commit them failing on 576920b:
- `await destroy()` resolves only after the sink holds every record the journal accepted;
- a call made after `destroy()` is refused with `gate.closing`, with and without a journal;
- `closeJournal` today stops the drain duty before the drain (D-20-23 (3)): a test that a second copy can't take the drain duty before the final drain's last commit.

**Latency.** `callTool` gains one flag check first. After the merge, CI's `latency` job on PR #9 must pass these steps:
- "Latency, gated and ungated (fails past the CI ceilings, 150 ms with a plan, 50 ms without)";
- "Latency, durable through the file store, with the two-copy cell".

Don't run the latency harness locally.

**Merge order.**
- `src/serve.ts`: after 20-10, before 20-14a.
- `src/gate.ts`: after 20-10, before 20-14a.
- `src/evidence/drain.ts`: after 20-09a (which doesn't change it unless its summary says so), last in Phase 20.
- `src/evidence/checkpoint.ts`: after 20-09b.
- `src/approver/listener.ts` is 20-11b's; this plan only calls the listener's existing `close()`.

Rebase on the phase branch after 20-09b and 20-10 merge.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The call, and step 1 (stop taking work)</name>
  <files>src/types.ts, src/serve.ts, src/gate.ts, CHANGELOG.md, test/destroy.test.ts</files>
  <read_first>
    - Draft §5.1 "The call" and "Step 1"
    - `src/types.ts:574` (`destroy(): void`)
    - `src/serve.ts:845-855` (today's `destroy`), `:728-737` (the dispatched-call count, journal only), `:787` and `:902-912` (`guardDraining`, `DRAINING_APPROVAL` at :1243), `:2451-2478` (`createApproverListener`)
    - `src/gate.ts:1140` (`callTool`), `:1312` (`runsIdle`), `:1320` (`destroy`)
  </read_first>
  <action>
    1. **The call.** `destroy(options?: { readonly timeoutMs?: number }): Promise<void>`.
       - Idempotent: the first call's promise is kept and returned by every later call; later options are ignored.
       - Validation: `options` must be undefined or a plain object with no key but `timeoutMs`; `timeoutMs` a whole number 0–600,000. Anything else logs `MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.` once and uses 5,000.
       - Never rejects, never throws. A failing step logs an operator line and the next step runs.
    2. **The closing flag** in the gate, set first, with or without a journal. `callTool` checks it before it looks at the name. The answer is the generic refusal `Refused. (decision dec_…)`, rule `gate.closing`, for direct calls (`search_tools` too), `call_tool` and `declare_intent` (direct or as `call_tool`'s inner name). When evidence is configured and the principal is usable, the `denied` record is written before the answer; from step 8 on, nothing is recorded. Don't reuse the generation drain's hook (`serve.ts:778-781`).
    3. **Approvals.** `decide` and `act` check the flag first and answer `{ ok: false, reason: 'journal_unavailable' }`, with or without a journal. The approver API then answers 503 `journal_unavailable`. List and get calls are unchanged.
    4. **The approver listener.** Track every listener `createApproverListener` returned. `destroy()` calls `close()` on each, with or without a journal. (20-11b makes close reject pending `whenActive()` calls.) Update `docs/approvals.md:55` accordingly in Task 3.
    5. **Duties.** The listener, events, sweep and compaction duties start stopping at once (not awaited here). The drain duty is kept.
    6. **Timers and events.** Hold events stop for good and the gate's and engine's timers stop, as today.
    7. **Dispatched calls** are counted with or without a journal (move the count from the journal-only backend wrapper at `serve.ts:728-737` to a place both paths use). The generation drain keeps reading the same count.
    8. **CHANGELOG:** B-20-2, as §10 words it.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npx vitest run test/destroy.test.ts test/gate.test.ts test/approval.test.ts test/approver-api.test.ts test/serve.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - Tests, with and without a journal:
      - after `destroy()`, a direct call, `search_tools`, `call_tool` and `declare_intent` each get the generic refusal; with evidence, one `denied` record with rule `gate.closing` each;
      - `decide` and `act` answer `journal_unavailable`; the approver API answers 503;
      - two calls of `destroy()` return the same promise; `destroy({ timeoutMs: -1 })`, `destroy({ timeoutMs: 1.5 })`, `destroy({ other: 1 })` and `destroy(7 as never)` each log the signed line once and behave as 5,000 ms.
    - `typecheck:test` passes: every test that called `destroy()` still compiles (the return type widens from `void`).
  </acceptance_criteria>
  <done>A closing copy takes no new work.</done>
</task>

<task type="auto">
  <name>Task 2: Steps 2 to 8, in order</name>
  <files>src/serve.ts, src/evidence/drain.ts, src/evidence/checkpoint.ts, test/evidence-sink.test.ts, test/checkpoints.test.ts, test/destroy.test.ts</files>
  <read_first>
    - Draft §5.1 steps 2–8, "Why runs come first", "The true worst case", "Other callers"
    - `src/serve.ts:1365-1379` (`closeJournal`), `:1437-1455` (`startDrain`), `:1902-1906`, `:1924-1929`, `:1946-1951` (the startup-failure paths), `:806` (the store's close deadline), `:2137-2152` and `:2260` (the sweep stop)
    - `src/evidence/drain.ts:315` (only durable batches are read), `:396-460` (send, backoff, `:430` the answer discarded after stop)
    - `src/evidence/checkpoint.ts:956-963` (close: waits, then up to two more attempts)
    - `src/pipeline/reserve.ts:908` (`durable: false` batches carry `completed` records)
    - `src/journal/compaction.ts:1086`, `:1099`, `:1229-1233`; `src/transport/upstream-stdio.ts:48-61`, `:233-247`
  </read_first>
  <action>
    1. **Deadlines** from the call, on the steady clock: runs at start + ⌊D/2⌋, drain at start + ⌊7D/8⌋, end at start + D.
    2. **Step 2.** Await `gate.runsIdle()` and the dispatched count reaching 0, until the runs deadline. Skipped when D = 0.
    3. **Step 3, flush** (only when step 5 will run): settle the clock records, then flush every queued batch, `durable: false` ones included.
    4. **Step 4:** read the head's `evidenceSeq` as the target.
    5. **Step 5, the final drain** (only when D > 0, a sink is configured and this copy holds the drain duty), in `drain.ts`, a mode of the existing drain, not a second drain:
       - no pacing;
       - backoff from 100 ms, doubling, never past the drain deadline;
       - each write's timeout is min(`sinkTimeoutMs`, time left); a write pending at the deadline is aborted;
       - after each acknowledgement, the position is committed through the duty's fence before the next send or the stop; an answer is no longer discarded because a stop was asked (`:430`);
       - it ends at the target, the deadline, or the duty's loss, whichever is first.
    6. **Step 6.** Stop the drain. The checkpointer's close makes at most one append attempt with no retry after a conflict, only if time is left before start + D, aborted then. Then release the drain duty.
    7. **Step 7.** `sink.close()`, awaited until start + D at most.
    8. **Step 8.** Await step 1's duty stops until start + D; a compaction already running is awaited to its end, even past it. Then close the journal (its own `durableWaitTimeoutMs` bound) and the backend together.
    9. **`closeJournal`** is rebuilt around this order, so no duty is released before the final drain's last commit (D-20-23 (3)).
    10. **Other callers.** The three startup-failure paths call `destroy({ timeoutMs: 0 })` instead of stopping the gate and engine and closing the journal themselves. `startDrain` keeps its waits for calls and runs, then awaits `destroy({ timeoutMs: 0 })` before `exit`.
    11. **`metrics()`** stays readable after the promise resolves, including the shutdown part of `clock.recordsLost`.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/destroy.test.ts test/evidence-sink.test.ts test/checkpoints.test.ts test/d9.test.ts test/clock-reset.test.ts test/proxy.test.ts test/serve.test.ts test/startup-keys.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - Tests (each failing on 576920b where it describes new behaviour):
      - with a sink that is up, after `await destroy()` the sink holds every record up to the target, and the sink's position record equals it;
      - with a sink that never answers, `destroy()` resolves within D + the journal's bound + 2,000 ms of slack, and the journal reopens cleanly;
      - a run on approval in flight at the call finishes and its `completed` record is in the sink; one still running at the runs deadline is left `running`;
      - `destroy({ timeoutMs: 0 })` makes no final drain, no checkpoint attempt and doesn't wait for runs;
      - the checkpointer makes at most one append at close (a store answering `conflict` sees exactly one);
      - a proxy upstream that ignores stdin and `SIGTERM` is killed, and `destroy()` resolves within D + 4,000 ms + slack;
      - each startup-failure path still rejects with its own message and leaves no lock held;
      - a duty stop that never settles, with no compaction running: `destroy()` still resolves within D + the journal's bound + slack;
      - a compaction running at the call, its checkpoint read stalled: `destroy()` waits for it, as §5.1 says ("awaited to its end, even past start + D"), and resolves once it ends, within D + 10,000 ms (the read timeout) + slack; nothing else waits past D (plan check m9, read against §5.1).
    - The generation-drain tests in `test/multi-copy/generations.multi.ts` pass unchanged.
  </acceptance_criteria>
  <done>The shutdown runs in the signed order within its bound.</done>
</task>

<task type="auto">
  <name>Task 3: Two copies, and the docs</name>
  <files>test/multi-copy/destroy.multi.ts, docs/journal.md, docs/approvals.md, docs/evidence.md, docs/proxy.md</files>
  <read_first>
    - Draft §5.1 (Step 1 "Duties"; the worst-case table)
    - `test/multi-copy/duties.multi.ts` (how two copies are started and duties observed)
    - `docs/journal.md:242`, `docs/approvals.md:55`, `docs/evidence.md:152`, `docs/proxy.md:65`
  </read_first>
  <action>
    1. `test/multi-copy/destroy.multi.ts`: two copies share a journal; copy A holds all five duties. `await A.destroy()`. Then:
       - B takes the listener, events, sweep and compaction duties, and the drain duty only after A's final drain committed its last position;
       - the sink holds every record A's journal accepted up to the target, with no gap, and `verifyEvidenceChain` passes over it;
       - B's later drain starts from A's committed position.
    2. **Docs.** Replace `docs/journal.md:242` ("doesn't return a promise") with the steps, the 5,000 ms default, the worst-case table and the advice to `await handle.destroy()` before the process exits. `docs/approvals.md:55`: `destroy()` now closes the approver listener with or without a journal. `docs/evidence.md:152` and `docs/proxy.md:65`: point to the steps.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npm run test:multi && npm run test:coverage && npm run check:invisible && cmp README.md docs/docs.md</automated>
  </verify>
  <acceptance_criteria>
    - `npm run test:multi` green, the new suite included.
    - `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>A copy can stop cleanly and hand its duties over.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-11a-01 | Repudiation | Evidence accepted by the journal never reaches the sink because shutdown released the drain duty first | mitigate | The final drain before the release (D-20-23 (3)); the multi-copy test |
| T-20-11a-02 | Denial of service | A sink or upstream that never answers hangs shutdown | mitigate | Every step has a deadline; the worst case is bounded (§5.1) |
| T-20-11a-03 | Elevation | A call or approval slips in after shutdown began and runs while the backend closes | mitigate | The closing flag is checked first in `callTool`, `decide` and `act` |
| T-20-11a-04 | Tampering | A run left `running` at the deadline is treated as done | accept | It becomes a `copy_died` dead letter for an operator, as after a crash (§5.1) |
</threat_model>

<success_criteria>
Carry 5 and B-20-2 are built as §5.1 signs them; SC2's "the evidence chain verifies" can rely on `await handle.destroy()` (20-13a).
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-11a-SUMMARY.md`, with the measured shutdown times in the tests.
</output>
