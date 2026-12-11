---
phase: 20-adapter-conformance-and-e2e-example
plan: 04
status: complete (CTO review 2026-12-11: approved; follow-up done, below)
---

# 20-04 Summary: the checkpoint and compaction restart residuals (carry 21; carry 11's confirmation)

Branch `plan/20-04-checkpoints`, cut from `feat/20-conformance-e2e` at `9e35513`. Its `src/` and `test/` are identical to `1d5a611`'s (`git diff --stat 1d5a611 9e35513 -- src test` is empty), so "fails on 1d5a611" was checked on this branch's base. Node 22.23.3. Not pushed, not merged.

## Commits

| Commit | Change |
|---|---|
| `665074e` | test(20-04): six Task 1 tests, each failing on the base |
| `4528039` | fix(20-04): a checkpoint at the replaced head anchors the kept file; the last known anchor is recorded and carried |
| `51c28f5` | test(20-04): the Task 2 test, failing on the base and on `4528039` |
| `660ddf8` | fix(20-04): a copy that skipped startup's extend writes the confirmation once it holds the drain duty |
| `9fc9992` | docs(20-04): this summary |

**Rebased** (CTO follow-up, below) onto `feat/20-conformance-e2e` at `2555a2e` (20-02's merge), with no conflicts: `665074e` → `ad56735`, `4528039` → `b1b368d`, `51c28f5` → `8fb423b`, `660ddf8` → `b7470df`, `9fc9992` → `683ac0b`. The SHAs in the sections below are the ones the checks ran on before the rebase. After it:

| Commit | Change |
|---|---|
| `20f1865` | test(20-04): a confirmation commit refused on the drain duty's fence is reported to the duty (fails without the fix: `expected [] to deeply equal [ { 'mcpack/duty/drain': 3 } ]`) |
| `b6225bc` | fix(20-04): report a confirmation commit refused on the drain duty's fence (carry 27) |
| `3580067` | docs(20-04): the doc text, applied |
| `338128b` | docs(20-04): this summary, updated for the follow-up |
| `d07c65a` | test(20-04): a confirmation refused on a stale fence is written on the drain's next send cycle, without a takeover (fails without the fix: `expected [] to deeply equal [ { v: +0, seq: 8, …(2) } ]`, and the log-once unit test `expected [ …(3) ] to deeply equal [ Array(1) ]`) |
| `04fc246` | fix(20-04): retry an unwritten confirmation before each drain send while this copy holds the duty |
| (last) | docs(20-04): the evidence doc's retry sentence, and this summary |

No signed format changed: no field was added to or changed in a journal batch, an evidence record, a checkpoint or a snapshot restatement (19-FORMAT-DRAFT §2–§4). The one new state key, `mcpack/anchor`, is `[INTERNAL]` like every `mcpack/` key (§2.3). The board checkpoint was not reached.

## Task 1, R-2: the empty stretch

**What failed on the base.** The store's latest checkpoint is exactly the first snapshot's replaced head H1. `settleKept` waited for a checkpoint at or after the restatement (H1 + 1), so at the raw-data deadline it wrote an `alarm_gap` naming an empty stretch (`{ fromSeq: 17, throughSeq: 16 }` in the test). After a second compaction, the kept file starts with the first snapshot (seq H1 + 1). `checkBeforeJournal` looked for seq H1 inside that kept file and refused: "the checkpoint store's latest checkpoint is seq 16, before the journal's first record (seq 34, a compaction snapshot), and its journal.kept file has another record at seq 16".

**Which side changed: both,** as D-20-19 says. Either alone leaves a refusal:
- `settleKept` alone: the first kept file settles without a gap, but the restart after the second compaction is still refused with "has another record at seq H1".
- `checkBeforeJournal` alone: the restart is accepted, but `settleKept` keeps the first kept file until the deadline and writes the empty-stretch `alarm_gap`.

**`settleKept` (`src/journal/compaction.ts`).** A kept file counts as anchored when the latest checkpoint known is at or after its **replaced head** (it was: at or after the restatement). This is the boundary startup's `linked` case already accepts: a store at exactly the replaced head, with no kept file, is verified by the restatement's link. No `alarm_gap` names an empty stretch any more: at the deadline the latest known checkpoint is below the replaced head, so the stretch has at least one record.

**`checkBeforeJournal`.** A new case, `latest.seq === keptFrom - 1` (result `kept_file_linked`), where `keptFrom` is the kept file's first seq and that record is a restatement. It applies the `linked` checks to that restatement:
- its `prev` is the checkpoint's `head`;
- its `evidencePrev` is the checkpoint's `evidenceHead`, when the checkpoint names the evidence record right before it;
- its `nextHash` is the checkpoint's setting.

The three checks are now one function, `linkOf`, which the `linked` case uses too (same texts as before). The kept file must still verify up to the current snapshot's link and rebuild that snapshot exactly, as in every kept-file case. This is what B's residual note asked for ("the link check of the `'linked'` case, applied to the kept file's restatement"), and it gives the same assurance as `linked`. New refusal reasons, inside the documented `keptFileRefusal`:
- `its journal.kept file starts right after it (at seq N, a snapshot) and that snapshot doesn't link to it`
- `… and that snapshot's evidence chain doesn't link to it`
- `… and that snapshot restates another hash setting`

## Task 1: the two-deadline outage and the last known anchor

**What failed on the base.** A compaction made while the store was away recorded `anchoredSeq: null`, so its kept file's `alarm_gap` started at seq 1. Startup refuses a gap wider than "the store's latest + 1" (as it must). The test's base failure: "its journal.kept file is missing and the alarm_gap record names another stretch than seq 12–33".

**Why the anchor is recorded by every copy, not only carried by the compaction duty.** The plan's wording ("carry the last known anchor") can be met by the compaction duty alone: it remembers the store's answer from its own reads and carries it into the next compaction. That fixes the case where the outage starts while a kept file waits. It doesn't fix the more common case: with the drain's routine checkpoints (every 5 s by default) the store moves on soon after a kept file settles, so a value only the compaction duty remembers is stale by the time an outage starts. A stale anchor gives a wider `alarm_gap`, which startup must keep refusing (the hard constraint). On the base, that case refuses too: the fifth new test (below) reproduces it ("the alarm_gap record names another stretch than seq 12–16").

**The design.** One new internal state key, `mcpack/anchor` (`ANCHOR_KEY` in `src/evidence/checkpoint.ts`), value `{ v: 0, seq }`: the highest seq of a checkpoint the store is known to hold.
- **Written** by whichever copy learns of a newer one, through `recordAnchor`: a compare-and-set that only raises the value, `durable: false` (it rides the next flush, so no extra `fsync` while calls flow), tried again after a conflict (reading afresh) at most three times, and never throwing. The writers:
  - startup: the latest the copy read or appended (`startEvidence`);
  - the drain's checkpointer, after each append or a latest adopted after a conflict, the shutdown append included (`CheckpointerOptions.onAnchored`);
  - the compaction duty's settles, in the same batch as the settle (fenced like it).
- **Read** by the compaction duty:
  - a compaction made while the store doesn't answer takes it as its kept file's `anchoredSeq`;
  - a settle while the store doesn't answer uses the higher of the kept file's `anchoredSeq` and the record. When the store answers, its answer is used, as before.
- **Cleared** by the one-time `enableCheckpointsAtSeq` confirmation, in the confirmation's own batch: the store it named was replaced by an empty one.

**Cost.** At most one small state record per checkpoint append (at most one per `checkpointIntervalMs`, 5 s by default) and one at startup, each `durable: false`. The default file sink keeps checkpoints, so this applies to every deployment with a journal unless its configured sink has no checkpoint store. No call waits for it.

**What stays refused (fail closed, as before).** The record can lag the store when:
- a copy crashes after an append but before the queued record lands;
- an append's answer is lost, so the store has the checkpoint and MCPack doesn't know.

If an outage then spans a raw-data deadline, the `alarm_gap` names a wider stretch than the store's latest + 1, and the restart is refused, as on the base. A store rolled back by its operator without the confirmation is refused as before.

## Task 2: the confirmation without the extend (carry 11)

**What failed on the base.** Two copies on one lock table. A holds the drain duty. The store is replaced by an empty one. B starts with `enableCheckpointsAtSeq` set to the journal's last seq, verifies it, and skips the extend because A holds the drain lock (19-12 deviation 4). When A stops and B takes the drain duty, `mcpack/checkpoints-enabled` is never written. Base failure: `expected [] to deeply equal [ { v: 0, seq: 7, … } ]`.

**The fix.**
- `StartupAnchor.unwrittenConfirmation` (`src/evidence/checkpoint.ts`): the confirmation this copy verified and `extend` didn't write, else null. `extend` marks it written.
- `writeCheckpointConfirmation(journal, enable, ts, fence)`: exactly once across copies. It reads the record afresh. Nothing is written when the record already names this seq. Otherwise it writes a compare-and-set on the record's version, with the drain duty's fence, in the same batch as `extend`'s (`confirmationPut`: the record, and `mcpack/anchor` cleared). After a conflict it reads again, at most three times.
- `src/serve.ts`: `openJournal` keeps `slot.confirmation`. The drain duty's `start` calls `writeUnwrittenConfirmation` before `drain.dutyStarted()`. A copy that doesn't hold the duty (no fence) writes nothing. On success the slot forgets it. On failure it logs a new operator line and tries again the next time it takes the duty:

  `MCPack: the record of config.evidence.enableCheckpointsAtSeq = 1342 (mcpack/checkpoints-enabled) couldn't be written yet (another write kept conflicting); this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile.`

  The text in parentheses is the error's message when the journal fails.

Anchoring meanwhile: B's checkpointer starts from the empty store's `null` and appends at the first evidence it sends as holder (the test checks the store is no longer empty), as before this fix.

**Exactly once.** After startup, the record is written only through `writeCheckpointConfirmation`, which reads afresh and writes nothing when the record already names the seq. So a copy losing and regaining the duty writes it once, and so do two copies that hold the same confirmation and both reach the drain duty later. (`extend` writes it at startup with a plain put, as before; it is the only path that doesn't read first.) Normally only one copy holds it anyway: the confirmation must equal the journal's last seq, and each copy writes its writer record right after startup's extend step, so a copy that starts later is refused with the mismatch. (Two copies whose recoveries both finish before either writes its writer record could both verify it; the fresh read covers that. I didn't test that interleaving across processes.) The slot forgets the confirmation once it is written. The test shows one record after more duty ticks, the drain anchoring the journal, and a restart with the confirmation left in the configuration.

## Tests added

`test/compaction.test.ts`, describe "20-04: a checkpoint at the replaced head, and the last known anchor (carry 21)". Each of the six failed on the base, with the failure shown:

1. settleKept (R-2): a checkpoint at exactly the replaced head anchors the kept file, with no `alarm_gap`; one evidence record short, it waits. The duty records the anchor. *Base: the kept file stayed.*
2. A store stopped exactly at the replaced head, away or reachable: after two compactions the restart is accepted; the store catches up, the kept file settles, and later restarts verify. *Base: "has another record at seq 16".*
3. checkBeforeJournal at that boundary returns `kept_file_linked`, and refuses:
   - a wrong head, a wrong evidence head, another setting;
   - one seq before (no `alarm_gap` names the one-record stretch);
   - one seq after ("another record at seq N");
   - a snapshot the kept file doesn't reproduce;
   - an altered kept file.

   *Base: refused at the boundary.*
4. The store away across two raw-data deadlines, with the second compaction made while it is away. With the second kept file gone, and with a third compaction's kept file holding the `alarm_gap`: the restart is accepted, the carried anchor is the store's latest, and the `alarm_gap` names exactly `{latest + 1 … second snapshot − 1}`. *Base: "the alarm_gap record names another stretch than seq 12–33".*
5. A first compaction made while the store is away carries the recorded anchor; the `alarm_gap` at its deadline names exactly the stretch after it; the restart is accepted. *Base: "… another stretch than seq 12–16".*
6. While the store is away: with no record, no anchor is carried (the `alarm_gap` starts at seq 1, as FU-08 expects); a record is carried. *Base: `anchoredSeq: null`.*

`test/checkpoints.test.ts`:
- Describe "20-04: the last known anchor (mcpack/anchor)", 4 tests:
  - `readAnchorRecord`'s shapes;
  - `recordAnchor`: max-only, `durable: false`, fresh retry, three tries, never throws;
  - the checkpointer's `onAnchored`: after an append and after a latest adopted on conflict, a throw ignored;
  - served: startup's anchor and the drain's checkpoints, the shutdown's included, become the record; a confirmation for a new empty store clears the old store's value.
- Describe "20-04: the one-time confirmation in a copy that skipped startup's extend (carry 11)", 3 tests:
  - the two-copy test (explicit 60 s timeout; it failed on the base and on `4528039`);
  - `writeCheckpointConfirmation`: already there, absent, an older seq replaced, a race lost to the same seq, three lost races;
  - `writeUnwrittenConfirmation`: written then forgotten, not the holder, conflicts logged and kept, a failing journal logged and kept, the operator line's exact text.
- One existing assertion changed. In "startup anchor: the extend step", the confirmation's batch is now `{ [CHECKPOINTS_ENABLED_KEY]: …, [ANCHOR_KEY]: null }` (was the record alone). It is still an exact expectation, updated for the anchor being cleared; nothing was loosened.

## Acceptance criteria, with evidence

**Task 1:**

| Criterion | Evidence |
|---|---|
| "a store stopped exactly at the replaced head: after two compactions the restart is accepted" fails on 1d5a611, passes after | Test 2 above: base run on `665074e` refused with "has another record at seq 16"; passes from `4528039` |
| "a store away across two raw-data deadlines with compactions in between: the restart is accepted, and the `alarm_gap` names exactly the unverifiable stretch" fails on 1d5a611, passes after | Test 4 above: base refused ("another stretch than seq 12–33"); passes from `4528039` with the exact stretch asserted |
| Every existing refusal case of T-C4 (d) and the I-1 tests still refuses (none, two, wider or narrower `alarm_gap`, only in the current journal, altered) | Unchanged and passing in `test/compaction.test.ts` (57 tests before this plan, all still passing; 63 now): the T-C4 (d) describe (4 tests: deleted with no `alarm_gap`, altered, another stretch, and `checkBeforeJournal`'s other answers); "a restart while the checkpoint store is behind two compactions" (none, two, from ± 1, through ± 1, only in the current journal, altered, gone); the I-1 describe (T3b and the rest) |
| Task 1 `<verify>` | typecheck, typecheck:test, build clean; `npx vitest run test/compaction.test.ts test/checkpoints.test.ts`: 2 files, 102 tests passed (at `4528039`) |

**Task 2:**

| Criterion | Evidence |
|---|---|
| "two copies, the second skips the extend and later takes the drain duty; the confirmation is written once" fails on 1d5a611, passes after | The two-copy test: base (`git checkout 1d5a611 -- src`, run, restored) `expected [] to deeply equal [ { v: 0, seq: 7, … } ]`; also failing on `4528039`; passes at `660ddf8` |
| `npm run test:coverage` ≥ 99% statements | 99.5% statements (branches 97.96%, functions 98.91%, lines 99.77%); 96 files, 4,205 tests passed |
| `npm run test:multi` green | 17 files: 62 passed, 1 skipped (T-D1, full volume: this machine has no 32 MiB ext4 at its path; CI's journal-multi job mounts one). Nothing failed, so nothing was rerun |
| Task 2 `<verify>` | All six commands passed (Gates, below) |

## Gates (at `660ddf8`)

Node 22.23.3, on a machine shared with the 20-02 and 20-03 engineers' suites.

| Gate | Result |
|---|---|
| `npm run typecheck` | clean |
| `npm run typecheck:test` | clean |
| `npm run build` | clean |
| `npm run test:coverage` | 96 files, 4,205 tests passed (4,192 before this plan, 13 added). Statements 99.5%, branches 97.96%, functions 98.91%, lines 99.77%. `checkpoint.ts` 100% statements; `compaction.ts` 99.56%; `serve.ts` 98.87% (uncovered lines 747 and 2238, neither from this plan) |
| `npm run test:multi` | 17 files, 62 passed, 1 skipped (T-D1, full volume: no 32 MiB ext4 at its path here; CI mounts one). No failure, so nothing was rerun |
| `npm run check:invisible` | 582 files clean |
| `npx tsx test/harness/journal-soak.ts --quick` (CI's journal-multi step) | T-S1 PASS: 100,000 calls in 17.7 s, 1 compaction, largest journal 101.5 MiB (bound 132.0), resident memory growth 77.9 MiB (bound 256) |
| `npx tsx test/harness/latency-v2.ts --durable --quick` (never judged) | exit 0. N=1: G0′d p99 9.0 ms, Gp′d p99 9.2 ms; N=32: G0′d p99 19.8 ms, Gp′d p99 28.7 ms; no call refused |

Not run here: the judged latency runs (they need an idle machine), `ph2-timing` (this plan doesn't touch the call path) and the real-client self-checks (they aren't in CI). The extra work per checkpoint append (one `durable: false` state record) is off the call path, in the drain.

## Deviations

1. **The anchor is recorded by startup and the drain's checkpointer, not only carried in the compaction bookkeeping** (above: a compaction-only carry is stale under routine checkpoints). It touches `src/evidence/checkpoint.ts` and `src/serve.ts`, both in `files_modified`. CTO decision 1.
2. **New internal exports** (none from `src/index.ts`, no documented public type changed):
   - `src/evidence/checkpoint.ts`: `ANCHOR_KEY`, `readAnchorRecord`, `AnchorJournal`, `recordAnchor`, `writeCheckpointConfirmation`, `StartupAnchor.unwrittenConfirmation`, `CheckpointerOptions.onAnchored`;
   - `src/serve.ts`: `confirmationNotWrittenLine` and `writeUnwrittenConfirmation` (tests only), and `JournalSlot.confirmation`;
   - `checkBeforeJournal`'s result union gains `'kept_file_linked'` (only tests read the result).
3. **A new operator line**, `confirmationNotWrittenLine` (marked **[DOCUMENTED]**). CTO decision 2.
4. **One existing exact assertion updated** (the confirmation's batch, above).
5. **The confirmation clears `mcpack/anchor`.** Not asked for: without it, an anchor from the replaced store could make a later settle think a kept file is anchored, or name the wrong stretch. Either fails closed, but it is a false refusal after an operator replaced the store.
6. **The two-copy test has an explicit 60 s timeout.** It starts three in-process copies with real drains, and the 5 s default is too tight on a loaded machine. It isn't a timeout test, so it gets a long one, per the timeout rule. The other new tests use the default.
7. Docs (`docs/journal.md`, `docs/evidence.md`) were outside `files_modified`. The CTO asked me to apply the text (follow-up, below).
8. **After the rebase, a confirmation commit refused on the drain duty's fence is reported to the duty** (20-02's carry 27, `DutyHandle.fenceRefused`). `writeCheckpointConfirmation` takes an optional `fenceRefused` and stops there instead of retrying with the stale fence. A conflict on the record itself is still retried as before.
9. **The doc text as applied differs from the suggestion below in three places.** The kept file's deletion bullet in `docs/journal.md` still said "at or after the snapshot's first record", which the fix made wrong, so I corrected it; the suggested "nothing between them needs verifying" sentence went into that bullet. The new operator line also went into `docs/evidence.md`'s messages table. README.md is untouched.

## CTO decisions (2026-12-11)

1. **The full `mcpack/anchor` design is kept** (deviation 1). The CTO adds it to the independent review at phase close.
2. **The operator line is accepted as is**, marked [DOCUMENTED].
3. **20-15 folds the ADR-001 entries below** into ADR-001's revision.
4. **This plan applies the doc text** (follow-up, below).

## Follow-up after the CTO review

- **Rebase** onto `feat/20-conformance-e2e` (`2555a2e`, 20-02's merge, which touched `src/serve.ts`, `src/evidence/drain.ts` and `src/journal/duties.ts`). No conflicts. 20-02's `fenceRefused` calls in `fencedCheckpoints`, the drain's position commit and its adopt path are unchanged.
  - The confirmation write now reports a refusal on the drain duty's fence too (deviation 8).
  - The anchor writes: `recordAnchor` carries no fence, so there is nothing to report. The compaction settles that carry `mcpack/anchor` use the compaction duty's fence, and 20-02 added no `fenceRefused` reporting to compaction's commits, so this plan adds none.
- **Residual of deviation 8, closed at the CTO's request (`d07c65a`, `04fc246`).** A confirmation commit refused on a stale fence used to wait for this copy's next takeover, even though the duty renews the fence and keeps the duty. Now, while `slot.confirmation` is unwritten and this copy holds the duty, the drain tries it again before each batch it sends.
  - The retry uses the duty's current fence. It is one attempt per send cycle, and none once the record names the seq.
  - The same rules apply: fenced, the record read first, a refusal on the fence reported.
  - `slot.confirmation` is cleared once the record names the seq, whichever copy wrote it.
  - The line is logged once per claim (the duty's start resets it). Attempts made at once share one.
  - **Deviation 10:** this adds `DrainOptions.beforeEachSend` to `src/evidence/drain.ts`, which is outside `files_modified`. The drain owns the send cycle, so the hook goes there; sending is re-checked after it. I also updated the retry sentence in `docs/evidence.md`.
  - **The operator line, changed at the CTO's request (the last commit):** it used to end "this copy tries again the next time it takes the drain duty", which was incomplete once the copy also retried before each batch its drain sends. It now reads "… this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile." The change is in the code, its test, `docs/evidence.md` (the code block and the messages table) and this summary.
  - **Possibly uncovered:** the drain's re-check after the hook (`stopped || !sending()` true) has no test of its own.
  - **A correction to the review's reasoning:** nothing at startup reads `mcpack/checkpoints-enabled` (only this writer reads it), so a missing record doesn't by itself refuse a restart. A store still empty at restart is refused either way, with or without the record. What the delay leaves is the old store's `mcpack/anchor`, which fails closed.
  - **Gates at `04fc246`** (Node 22.23.3): typecheck, typecheck:test and build exit 0. The four files: 227 tests passed (checkpoints 45, compaction 63, duties 79, evidence-sink 40). `check:invisible`: 584 files clean. Because the drain changed, I also ran the full unit suite once (96 files, 4,224 passed) and the new served test three more times alone (all passed).
- **Docs** applied in `3580067` (deviation 9). `cmp README.md docs/docs.md` still passes.
- **Gates after the rebase, at `3580067`** (Node 22.23.3), as the CTO asked: `npm run typecheck`, `npm run typecheck:test`, `npm run build` exit 0. `npx vitest run test/compaction.test.ts test/checkpoints.test.ts test/duties.test.ts test/evidence-sink.test.ts`: 4 files, 225 tests passed (compaction 63, checkpoints 43, duties 79, evidence-sink 40). `npm run check:invisible`: 584 files clean. Coverage and `test:multi` were not run (the CTO runs them on the phase branch after the merge).

## ADR-001 change-log entries (§4.5, §4.6)

Step numbers are ADR-001's own: §4.5 "Checking against the checkpoint store" steps 1–3, and §4.6's compaction steps 1–4.

- **§4.5 step 2 (Compare), the kept-file case.** "If compaction has removed `L.seq` from the journal, the file it replaced … must verify from L to the snapshot's link": add that L may be exactly the replaced head of the snapshot the kept file starts with (L.seq is the kept file's first seq − 1). Then that snapshot's restatement must link to L in both chains and restate L's setting (the checks startup already applies when L is right before the current snapshot), and the kept file must still verify and reproduce the current snapshot's state records (`kept_file_linked`; 20-04, R-2). Every other shape is refused as before.
- **§4.6 step 4, when the kept file is deleted.** "once the store acknowledges the restatement" becomes "once the store holds a checkpoint at or after the head the snapshot replaced". A checkpoint at exactly that head is enough: the restatement links to it, and nothing between them needs verifying. So no `alarm_gap` names an empty stretch.
- **§4.6 step 4, the raw-data deadline.** "from the store's latest acknowledged checkpoint" is, while the store is unreachable, the deployment's last known anchor: the internal state record `mcpack/anchor`, which every copy raises when it appends or reads a newer checkpoint (startup, the drain's checkpoints, the compaction duty's settles). A compaction made while the store is away takes it as its kept file's anchor, so across several deadlines each `alarm_gap` names the stretch after where the store stopped. A record that lags the store (a crash before it lands, an append whose answer was lost) gives a wider stretch, which step 2 refuses, as before.
- **§4.5 step 3 (Then extend), the one-time confirmation.** A copy that verified `enableCheckpointsAtSeq` but skipped the extend (another copy held the drain duty) writes `mcpack/checkpoints-enabled` once it takes the drain duty: fenced by the duty, read first, at most once per seq. The confirmation clears `mcpack/anchor`.

## Suggested doc text (applied in `3580067`, with the changes in deviation 9)

**`docs/journal.md`, "The kept file"**, after "…naming the stretch of history the checkpoint store can no longer verify.":

> That stretch starts right after the latest checkpoint the deployment knows the store holds: each copy that appends or reads a newer one records it in the journal, so a compaction made while the store is away still knows where the store stopped. A checkpoint at exactly the end of the replaced journal is enough to delete the kept file: nothing between them needs verifying.

**`docs/journal.md`, "At startup"**, at the end of the paragraph:

> A store that stopped exactly at the end of the journal an earlier snapshot replaced is accepted too. The kept file's first record, that snapshot, must link to the store's checkpoint in both chains and restate its setting, and the kept file must still reproduce the current snapshot.

**`docs/journal.md`, the refusal table**, a row after "A checkpoint older than a kept file that starts after it":

> | A checkpoint at the end of the journal a kept file's snapshot replaced, which that snapshot doesn't continue | `… and its journal.kept file starts right after it (at seq 1342, a snapshot) and that snapshot doesn't link to it, so the journal can't be compared with it. …` (or `… that snapshot's evidence chain doesn't link to it`, or `… that snapshot restates another hash setting`) |

**`docs/evidence.md`, "Enabling checkpoints for an existing journal"**, after "The gate records the confirmation in the journal (the state record `mcpack/checkpoints-enabled`, with that seq) and anchors the journal as it is.":

> If another copy of the deployment holds the drain duty when this one starts, this copy records the confirmation once it takes the drain duty over. Until then the drain's holder anchors the journal as usual. If the record can't be written then, the gate logs the line below and tries again the next time it takes the duty:
>
> ```
> MCPack: the record of config.evidence.enableCheckpointsAtSeq = 1342 (mcpack/checkpoints-enabled) couldn't be written yet (another write kept conflicting); this copy tries again before its drain's next send, and whenever it takes the drain duty. Checkpoints are anchored meanwhile.
> ```
