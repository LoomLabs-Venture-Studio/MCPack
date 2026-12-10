---
phase: 19-sealed-policy-shared-journal-evidence
plan: 15
status: complete, CTO-reviewed 2026-12-09 (decisions recorded and applied; see "CTO decisions"); every gate passes in one chain on a3f04e9, the later changes checked as "Gates" says; follow-up 2026-12-10 on `fix/19-compaction-outside-lock` (option B and operation records, every gate passing on 84baeda; merged at c69053a); item 5, the size trigger as the board decided, on `prep/19-compaction-trigger`, reviewed independently ("adopt with changes") and changed as asked (every gate passing on 4f143f0, one 19-16 test flake rerun; see the last sections), not pushed, awaiting the board's final OK
requirements: [R-14, R-19, R-30, FU-08]
---
# 19-15 Summary: compaction, size caps, and the hash-method and key switches

The journal no longer only grows. The copy holding the compaction duty replaces it, under the write lock, with a snapshot of the whole live state that continues both hash chains from the replaced head. The replaced file stays as `journal.kept` until the sink has its evidence and the checkpoint store holds a checkpoint at or after the snapshot. If the store stays unreachable, the raw-data deadline wins, and an `alarm_gap` record names the stretch the store can no longer verify. A startup whose latest checkpoint predates the snapshot verifies it against the kept file: it must reach the snapshot's link and rebuild exactly the snapshot's records. Otherwise it needs an `alarm_gap` naming exactly that stretch, and is refused without one. Other copies reload the new file. A 100,000-call soak stays bounded, and a 2.1 GiB journal reopens.

Keys and the hash method can now change. A copy whose keys differ from the journal's switches at startup, alone:

1. It takes the presence lock exclusively, re-reading the journal's setting on every busy retry, so two copies starting with the same new keys never deadlock.
2. It closes old holds and plans in bounded batches.
3. It writes the `carried` list (dead letters, and for a content-key change every running window and admission counter) and the `switch` checkpoint, and waits for the checkpoint store's acknowledgement.
4. Only then does it write its `writer` record and serve.

Retired content keys load again (D-18-43 lifted): reads add old-key and new-key counters until the old windows end, so a rotation never loosens a limit. Switches are one-way. A legitimate switch never trips 19-08's "changed hash setting" failed state.

R-14, R-19, R-30, FU-08; ADR-001 §4.5 step 2, §4.6 steps 1–4, §4.7 items 9 and 10, §8 decision 9; ADR-004 decisions 9 and 12; ADR-003 §5.3, §5.10, decision 5; board Q5 (a), Q6b (a); D-19-20, D-19-27, D-19-28; carry C7, C9, C10; the 19-04, 19-07, 19-08, 19-09, 19-12, 19-13 carry lines for 19-15; the CTO carry list's three 19-15 items.

## Commits (branch `feature/19-15-compaction`, from `feat/19-sealed-journal` at 4dd18d1)

| Commit | What |
|---|---|
| `90ca41e` feat | `compaction.ts`, `sizes.ts`, `switch.ts`; the file store's compaction, kept-file reader, switch and active setting; the writer's exclusive section; `serve.ts` wiring; D-18-43 lifted; carried reads in `reserve.ts` and `admit.ts`; the carried dead-letter lookup; rule AR's self-check under the hold's key |
| `426bd74` fix | what the tests found: `admission/user/<digest>` keys tagged and carried; the principal-key recompute; `fittingArgHash`; the kept index keyed by inode and size |
| `4116f2d` test | `test/compaction.test.ts`, `test/switch.test.ts`, `test/multi-copy/compaction.multi.ts`, `test/support/journal-gate.ts`; copy-runner ops; 19-07's mismatch test |
| `e3b63ce` test | `test/harness/journal-soak.ts`; the `journal-multi` quick soak and a weekly `journal-soak` job (in `ci.yml` then; moved to `soak.yml` in `3ab76bb`) |
| `a3f04e9` docs | `docs/journal.md`: compaction, the kept file, record sizes, switches, the messages |
| `9dc5cbc` docs | this summary, first version |
| `56e73ac` test | rule AR after a content-key switch (security; CTO review) |
| `3ab76bb` test | the full soak in its own workflow, `soak.yml`; `ci.yml` as before but the quick soak (CTO decision 4) |
| (this) docs | this summary with the CTO decisions |

## What was built

### Compaction (`src/journal/compaction.ts`, the file store)

- **Triggers** (D-19-27; §6.1, not configurable):
  - the file passes 64 MiB;
  - an hour after the file started while it holds deleted sealed data (`hold-request/`, `hold-result/`, `op/` deletions; tracked per file);
  - a day after the file started.
  The duty ticks every 5 s. It skips when free space is under the file's size plus 128 MiB, so D9's reserve is never what compaction uses.
- **The snapshot** (`buildSnapshot`, pure): the restatement checkpoint (`prev`/`evidencePrev` linked to the replaced head; `nextHash` restates the active setting), every state key in key order, then the hold events some configured subscriber hasn't acknowledged.
  - **Dropped:**
    - closed plans that no dead letter refers to (RT-15, C7);
    - final hold records made under a setting no longer active and not carried, with their request, result, action, grants and dedupe entry;
    - spent old-key windows;
    - acknowledged events;
    - `writer` records.
  - **Restated:**
    - the carried list, minus items no longer in the state view;
    - subscriber positions, remapped into the new numbering;
    - `mcpack/writers` (highest writer number, generation and fingerprint), so the generation checks survive;
    - `mcpack/compaction`, the snapshot's own parameters and its kept file.
  - It is sealed into batches within §2.1's limits (`sealSnapshot`).
- **The write** (`FileStateStore.compact`, through the writer's new `exclusive()`): under the write lock after catch-up, the duty's fence and FU-08 are checked again. Then `journal.compact.tmp` is written and fsynced, the journal is hard-linked to `journal.kept`, and the snapshot is renamed over it; both steps `fsync` the directory. The copy follows the new descriptor, chain and offset. **Versions of unchanged keys are kept** (CP-1). Keys the snapshot dropped are removed from the view, and queued batches that read them fail and retry.
- **The kept file**, settled by the duty each tick:
  - **Deleted** once the sink has acknowledged the restatement's `evidenceSeq` (so every evidence record in the kept file) and, with checkpoints, the store's latest checkpoint is at or after the restatement. Without checkpoints, and with nothing unsent, it goes at once.
  - **Past the raw-data deadline** (its oldest deleted sealed data, or its creation, plus 24 h), with the sink caught up: one batch writes the `alarm_gap` record (`unverifiable: { fromSeq: last known checkpoint + 1, throughSeq: replaced head }`) and clears the record, then the file goes. The last known checkpoint is remembered in the record while the file waits.
  - **Kept** past the deadline, with one warning, while the sink still lacks evidence in it (decision 3 below).
  - **FU-08:** no compaction while a kept file waits.
- **The drain reads unsent evidence from the kept file** (`readAfter` below the current file's first seq; opened per read, so a deleted file's bytes aren't held open).
- **Startup** (under the write lock):
  - It removes a leftover `journal.compact.tmp`, a `journal.kept` that is the journal itself (a crash between link and rename), and a kept file no record waits for.
  - When the checkpoint store's latest checkpoint predates the journal's first record, `checkBeforeJournal` accepts one of three things. A direct link (the checkpoint right before the snapshot). Or the kept file: verified whole, the record and evidence record at the checkpoint and the setting there match, and the snapshot rebuilt from it with its recorded parameters equals the snapshot on disk. Or an `alarm_gap` naming exactly the stretch.
  - Otherwise it refuses (`keptFileRefusal`). 19-13's `before_journal` divergence is then accepted (`RecoveredJournal.beforeJournal`), and the extend step re-sends the restatement.
- **Other copies** reload a replaced file (19-08's path) with the store's state tag source. A snapshot must continue what the copy had read, or the copy enters the failed state (JOURNAL_DAMAGED). A whole file from seq 1, 19-08's replaced-file test, is still verified from its start.

### Record sizes (`src/journal/sizes.ts`)

`records.sizeP99Bytes` and `nearCap` (past 80% of 16 KiB) come from here, alongside the gate's truncated-fact and `record_too_large` counts. Once the p99 passes 80% (after at least 100 records), one warning is logged. It is logged again only after the p99 fell back and crossed again.

### The startup switch (`src/journal/switch.ts`, the file store, `serve.ts`)

- **Detection:** the shared open's recovery finds another setting. It throws `SwitchNeededError`, or the one-way refusal: a weaker method, or a retired content or principal key ID. Retired IDs come from the switch history plus `mcpack/retired`, which every switch writes and every snapshot restates, so compaction never forgets them (CP-4).
- **Alone** (`takePresenceForSwitch`): release the shared presence lock, then try it exclusively every ~100 ms with jitter for up to 10 s (`io.switchWaitMs`), re-reading the setting on each busy retry (RT-17).
  - `'switched'`: another copy switched, so take the lock shared and open normally.
  - Past the deadline: §11.1's refusal.
- **Closing** (method or content-key change), in batches of at most 128 items (RT-22), each a compare-and-set: a pending or approved call hold is `closed` (request and dedupe entry deleted); an executing call hold becomes `uncertain` (a dead letter); a pending plan hold becomes `expired`; an open plan is `closed`. A stopped switch leaves no announcement, so the next start continues it, and only live items are closed.
- **Carried** (method or content-key change): dead letters and uncertain tombstones, plus, for a content-key change, every live `rolling/`, `usage/` and `admission/user/` record under the old key, each by state key with the setting it was made under.
- **Principal-key change:** closes nothing. Each hold's stored `principalKey` is recomputed from the caller in its sealed request (ADR-004 decision 9, QA LOW-7). Holds whose request is gone are counted (`notRecomputed`).
- **Announcement:** one batch under the old setting holds `mcpack/carried`, `mcpack/retired` and the `switch` checkpoint. It is observed by 19-13's anchor and appended and acknowledged by the existing extend step. Then the `writer` record is written (19-13's carry: nothing between the announcement and its acknowledgement), and the exclusive presence lock becomes shared. Without a checkpoint store a warning is logged.
- **The active setting:** the store writes under the journal's setting until its announcement, then the configured one. Catch-up's setting check uses the active one, so **a legitimate switch never trips `SETTING_CHANGED`** (the CTO carry item; tested with two copies, one switching, the other serving).

### Running windows, dead letters and pseudonyms after a switch

- **Reads add old and new** (Q5 (a)):
  - `reserve.ts`: each usage window and rolling cap also reads the carried old-key record under each retired content key.
  - `admit.ts`: a person's carried admission counters are merged for the decision, while only the active key's record is written. Every listed instant counts, and the token bucket with the fewest tokens wins.
  - Charges go to the active key only. Both reads cost nothing while the ring has no retired keys.
- **Dead letters stay reachable:** `hold-store.ts`'s lookups by hold ID fall back to the retired key that a carried hold was made under.
  - Evidence about such a hold names no `argHash` (`fittingArgHash`; also used in `dead-letter.ts`), so no record after the switch carries an old tag.
  - A re-dispatch is refused at its checks (its plan was closed): `refusal: 'plan_expired'`.
- **The chain checks state tags** (`switchStateTags`, the `StateTagSource` 19-04 left for 19-15), for `hold/` content hashes and statement digests and for the keyed names of `rolling/`, `usage/` and `admission/` records. A new hold, or an unlisted one, with an old tag is refused (`record_invalid`), and so is a carried listing outside a switch batch (RD-10).
- **Pseudonyms:** plans compare pseudonyms with `samePrincipal`, which also verifies under retired principal keys. Rule AR computes the approver's keys under the key the hold's `callerKeys` name, and a key no longer loaded fails closed as ambiguous (decision 6).
- **Keys** (`keys/provider.ts`): retired content keys load; `retiredRing(ring, id)` is a read-only ring for carried lookups.

### The soak (`test/harness/journal-soak.ts`)

- `--quick` (100,000 calls) and `--full` (10 M): 1,000 people, 64 lanes. Each call is a compare-and-set window, an operation record (deleted 1,000 calls later) and an evidence record. The sink is acknowledged and the duty ticked every 1,000 calls; the gate's time moves an hour per 100,000 calls. The bound is printed before the run: journal file ≤ 96 MiB, resident memory growth ≤ 256 MiB after the first 10,000 calls.
- `--reopen-2gib` writes a journal past 2 GiB, reopens it and reads state back.

## Security

**Rule AR after a switch** (in `90ca41e`; CTO decision 1; deviation 6).

- **The flaw.** ADR-003 §5.2 rule 4 refuses self-approval and self-action. It compared the approver's `callerKeys`, computed under the active content key, with the keys the hold stored at creation. After a content-key switch, a carried dead letter's keys are under the retired key, so nothing matched, and the caller could act on their own dead letter as operator (fail open). The keys are made under the content key, so a principal-key switch never had this problem.
- **The fix.** `rule-ar.ts` computes the approver's keys with `callerKeysFor`, under the key ID the hold's keys name, active or retired (`hold-store.ts`). A key no longer loaded gives no keys, and the overlap counts as `ambiguous`, which refuses unless the role may self-approve (fail closed).
- **The test.** `test/switch.test.ts`, "rule AR after a content-key switch: the caller acting as operator on their own carried dead letter is still refused (keys computed under the hold's key); another operator settles it; a key no longer loaded gives no keys (fail closed)" (`56e73ac`).
  - Checked against the old line restored for one run: it fails there (`{ ok: true, status: 'completed' }` where `{ ok: false, reason: 'self_approval' }` is expected), then `rule-ar.ts` was restored byte for byte.
  - CP-6's self-approval check doesn't show the flaw: a principal-key switch leaves the content key, under which these keys are made, unchanged.

## Tests

- **`test/compaction.test.ts` (25):**
  - CP-1 (×2): versions kept, drops, positions remapped, chains linked, restart, the generation check after writer records were dropped; determinism and batching.
  - CP-2 (×2): deleted on acknowledgement or at once; the crash between the two names; a stale kept file; the drain reading from the kept file.
  - CP-3 (×2), FU-08 (×2), D-19-27's triggers and deadline, the tag source.
  - T-C4 (d) (×5): re-sent after a crash; an `alarm_gap` accepted, then delivered; refused when the kept file is deleted, altered, or the `alarm_gap` names another stretch; `checkBeforeJournal`'s other answers; a kept file that is itself a snapshot.
  - FL-2, RA-13 (full), RA-9 (full), RD-9, and seven edge tests (the writer's exclusive section, the kept-file reader, a rolled-back replacement).
- **`test/switch.test.ts` (17; the 17th, the security test, from the CTO review):** CP-4, CP-5, CP-6, T-S3, RD-8 (full), RD-10 (full; content key and method), T-C6, T-M5 (×3: refused while a copy runs, then runs; two copies at once, one switches, the other serves; a running copy that sees a switch fails), the presence loop, and four edge tests (closing and carrying, the recompute's cases, carried admission, the unanchored warning).
- **`test/multi-copy/compaction.multi.ts` (1):** T-M4 with three real processes. A compacts while B and C flood calls; then one effect and one `authorized` sink record per answered call, the sink's chain verifies across the restatement, and B and C reload.
- **Existing tests changed** (the behaviour changed on purpose): `keys.test.ts` R1-B-5 (retired content keys load), `dead-letter.test.ts` RD-10's Phase 18 form (likewise), `file-store.test.ts` 19-07's mismatch test (`SwitchNeededError`, nothing written).
- **T-S1** (soak harness, this machine, Node 22.23.3, while another engineer ran `test:multi`):
  - **`--quick`:** 100,000 calls in 38.6 s; 1 compaction; largest journal 62.8 MiB (bound 96 MiB); resident memory growth 59.3 MiB (bound 256 MiB); PASS.
  - **`--reopen-2gib`:** 2,113.9 MiB written in 15.1 s (137,752 records), reopened in 16.3 s with the state read back; peak resident memory 256.8 MiB (65.8 MiB above before the open); PASS.
  - The 10 M `--full` soak wasn't run here (about an hour); it is `soak.yml`'s weekly job.

## Gates (Node 22.23.3, the tree at a3f04e9, one `&&` chain)

**Exit 0.** One script, every step joined with `&&`, on Node v22.23.3, while another engineer ran 8 full `test:multi` runs on this machine:

- **The plan's Task 1 verify, whole:**
  - typecheck, typecheck:test, build;
  - `compaction.test.ts`: 25 passed;
  - `test:multi -- test/multi-copy/compaction.multi.ts`: 1 passed;
  - the quick soak: `T-S1 (soak, 100,000 calls): PASS`;
  - `test:coverage`: 93 files, 4,010 tests, 99.52% statements;
  - oidc `test:coverage`: 5 files, 416 tests, 100%;
  - the CI grep and every test-ID grep.
- **The plan's Task 2 verify, whole:** typecheck, typecheck:test, build; `switch.test.ts` and `keys.test.ts`, 31 passed; `test:coverage`, 99.52%; oidc 100%; every test-ID grep.
- **The gates:**
  - typecheck, typecheck:test, build; `cmp README.md docs/docs.md`, equal; `check:invisible`, 548 files clean;
  - `test:coverage`: 93 files, 4,010 tests, **99.51% statements (14,444 / 14,515)**; the base had 3,835 tests;
  - **`test:multi`, all of it, nothing excluded:** 13 files, 43 passed, 1 skipped (the ext4 volume, absent locally);
  - oidc `test:coverage`: 416 passed, 100%;
  - `ph2-timing`: **PASS** (1,000 calls per class per repeat, 3 repeats);
  - `rc18-self-check`: 90 passed, 0 failed;
  - `latency-v2 --gated --quick`: exit 0, not judged. Gp′ − B1′: N=1 0.325 ms, N=32 22.505 ms (19-13's quick run: 22.0 ms). G0′ − B1′: N=1 0.093 ms, N=32 −2.535 ms.
- **FL-3** (the coordinator's heads-up: its one-copy form is a known CI failure on the phase branch, awaiting the board). It passed here inside the full `test:multi`, so nothing was excluded and the file is unchanged. One copy: ratio 1.68, loaded p99 27.10 ms against a 32.21 ms line. Two copies: ratio 1.71, p99 32.37 ms against a 64.24 ms line.
- **Privacy:** the private-terms grep over tracked files and over every commit message, and the absolute-path grep: no hits. A code-point scan of this summary: clean.
- **After the CTO review** (`56e73ac`, `3ab76bb` and this summary: one test added, the CI files moved), with the checks the CTO asked for:
  - typecheck, typecheck:test;
  - `test/switch.test.ts` whole: 17 passed;
  - the plan's `journal-soak` grep on `ci.yml`;
  - actionlint on both workflows: no findings;
  - `check:invisible`, and the privacy greps (files, paths, every commit message).
  - The full chain above was not repeated: no source changed since `a3f04e9`.

## Deviations and choices, for the CTO

1. **Files outside the plan's list**, each the smallest change the plan needs:
   - `src/serve.ts`: the compaction duty's default work, the switch flow in `openJournal`, `JournalIo` seams (`compactionTimers`, `beforeClosingBatch`, `switchBatchItems`, `switchWaitMs`), `JournalSetup.compaction()`/`switched()`, `unanchoredSwitchWarning`;
   - `src/journal/writer.ts`: `exclusive()`, compaction's section under the write lock, serialised with this copy's flushes;
   - `src/journal/catch-up.ts`: `chainOptions` for a replaced file's chain;
   - `src/evidence/checkpoint.ts`: `RecoveredJournal.beforeJournal` accepts a `before_journal` divergence the store verified;
   - `src/approvals/rule-ar.ts`: one call (see item 6, a security fix);
   - `src/approvals/dead-letter.ts`: one field (`fittingArgHash`);
   - tests: `test/support/journal-gate.ts` (new), `test/support/copy-runner.ts` (ops `compact`, `journalHead`), and the three expectation changes above.
2. **Method switches are built and tested at the journal layer only.** The gate keys everything under SHA-384: `keyedDigest`'s default, and `statement.ts`'s fixed `sha384` statement digest. §6 has no key to choose a method. A configured method switch would make every new evidence tag the wrong method. So the store, chain, switch, compaction and sink-chain (T-C6) paths are tested with SHA-512 at the store level, and RD-10's method form uses hold records written there. Threading the method through the keyed digests is for when a method becomes configurable. **CTO: accepted; carried to Phase 20** (decision 2).
3. **A kept file holding unsent evidence outlives the raw-data deadline.** Board decision 9 says the deadline wins while the *checkpoint store* is unreachable, and that is built. But the drain sends only contiguous `evidenceSeq` (19-09) and evidence must not be dropped unsent (19-09's carry), so a kept file whose evidence the sink hasn't acknowledged is kept, with one warning, and no compaction runs meanwhile. D9's buffer limit still refuses calls. **CTO: accepted for 2.0, evidence first; on the 19-18 board list** (decision 3).
4. **"At once without checkpoints"** means once the sink has every evidence record in the kept file. That is at once in the usual case, since the compacting copy checks under the lock.
5. **Versions:** the compacting copy keeps the versions of unchanged keys (CP-1). Copies that reload take the snapshot's seqs, so a queued batch there fails once and retries (19-08's design). After a restart, versions are the snapshot's seqs.
6. **Security fix: rule AR after a switch.** Without it, the approver's keys computed under the new key would never equal the hold's stored ones, and self-approval or self-action would pass after any switch. Now they are computed under the key the hold names, and fail closed when that key isn't loaded.
7. **Evidence records aren't restated.** The evidence index starts empty in the new file, so `expect: 0` on an evidence key before the snapshot doesn't see the old record. State compare-and-set still guards double settlement.
8. **Hold events are at least once.** Positions are remapped in state, but a delivery duty running in another copy keeps its in-memory position across the reload and may resend restated events. Subscribers must deduplicate by `eventId` (ADR-004 decision 11).
9. **Closing records are state only**, with no evidence per closed item: the switch checkpoint is the evidence. A pending plan hold becomes `expired` (its type has no `closed`).
10. **Admission merge** covers call holds (`admit.ts`). Plan declaration's admission check (`plan-store.ts`) and the approvals queue's counter updates don't merge yet (carry item).
11. **Check-back after a principal-key switch:** `check-back.ts` compares pseudonyms exactly, so a pre-switch hold's check-back reads as unknown. That fails closed, availability only (carry item).
12. **The near-cap warning** watches the record p99. ADR-001 §4.6's "facts, attestations or held requests often within 10%" is visible through the counts, without its own warning (carry item).
13. **A new workflow file** (CTO decision 4): the full soak runs in `.github/workflows/soak.yml` (weekly, Sundays 03:17 UTC, and on manual dispatch), so CI's other jobs don't run weekly. `ci.yml`'s only change is the quick soak step in `journal-multi`; its triggers are as before. The first version had added `schedule` and `workflow_dispatch` to `ci.yml` itself.
14. **In-process forms:**
    - T-S3's "kill -9" is the fault hook between closing batches (D-19-35);
    - T-M5's lock cases run two `serve.ts` assemblies over one lock table;
    - RA-13 uses `SealCounter` over two file stores;
    - T-M4 is real processes.

## Known limits

- A hold whose sealed request is gone keeps its old pseudonym after a principal-key switch. Evidence about it is then refused, so an action on it fails closed. Truncated facts with old-key tags on a carried hold do the same after a content-key switch.
- Compaction holds the write lock while it writes and fsyncs the snapshot, so every copy's writes wait that long. That is the ADR's design (§4.7 item 9). The pause grows with the live state, not with the journal's size. **Measured in the follow-up:** about 22 ms plus 5.2 ms per MiB of snapshot on this machine, now that the snapshot is drafted before the lock. Ordinary calls no longer leave live records, so a usual snapshot is tens of KB. The size trigger is now the board's rule, 100 MiB and twice the snapshot ("Item 5: the size trigger, as the board decided").

## Board-visible additions for 19-18

- **Files:** `journal.compact.tmp` (new name, while a snapshot is written); `journal.kept` (signed in §1, now real).
- **Messages [DOCUMENTED]:**
  - §11.1's switch refusal (signed text);
  - the weaker-method refusal; the retired-key refusal; `settingMismatchRefusal` reworded (now the internal `SwitchNeededError`'s text);
  - the unverified-checkpoint refusal (`keptFileRefusal`);
  - the kept-file-past-deadline warning, the near-cap warning, the unanchored-switch warning.
- **Behaviour:**
  - retired content keys load (D-18-43 lifted, §4 signed);
  - key and method switches at startup, alone;
  - compaction and its triggers;
  - a kept file kept past the deadline while evidence is unsent (decision 3);
  - `metrics().journal.compactions`, `lastCompactionAt` and `keptFile` are live (`lastCompactionAt` is the current file's snapshot time when this copy didn't compact it).
- **Operator guidance (docs):** keep a rotated content key in `retired` until its windows end and its dead letters are settled; keep a rotated principal key in `retired`; back up `journal.kept` with the journal.
- **CI:** `journal-multi` runs the quick soak; a new workflow, `.github/workflows/soak.yml`, runs the full soak and the 2 GiB reopen weekly and on demand (decision 13).
- **For the board to confirm** (CTO decision 3): a kept file holding evidence the sink hasn't acknowledged outlives the raw-data deadline (evidence first). Board decision 9 covers only an unreachable checkpoint store.
- **[INTERNAL] state keys:** `mcpack/compaction`, `mcpack/writers`, `mcpack/retired`.

## CI time added

Estimates from this machine; the runners will differ.
- `core` (twice): about 25 s more (`compaction.test.ts` ~13 s, `switch.test.ts` ~3 s, under coverage).
- `journal-multi`: T-M4 (~10 s) plus the quick soak (~40 s here, perhaps 60–90 s on a runner).
- `soak.yml`'s `journal-soak`, weekly and on demand only: the 2 GiB reopen (~30 s) and the full soak (10 M calls at ~2,600 calls/s here, about 65 minutes; the job allows 150).

## Carry items

- **19-16:** the carried reads' cost after a content-key switch (one extra read per window per retired key; none without retired keys). Compaction's pause is measured and reduced in the follow-up. The board machine's p99 still needs its own durable run.
- **The board (item 5):** decided 2026-12-10, 100 MiB and twice the snapshot; built on `prep/19-compaction-trigger` (last section). The board is confirming "100mb" as 100 MiB.
- **19-18:**
  - docs and CHANGELOG upgrade notes (D-18-43 lifted, rotation procedure, compaction files, `alarm_gap`, the new messages, the soak workflow);
  - the board-visible list above, with decision 3 for the board to confirm.
- **Phase 20 (or when a method becomes configurable):**
  - thread the hash method through the gate (`keyedDigest`'s callers and `statement.ts`, about 15 call sites) and test a method switch end to end (CTO decision 2; on the phase carry list);
  - plan-declaration and approval-queue admission merges (decision 10);
  - check-back's pseudonym comparison (decision 11);
  - old-key truncated facts on carried holds (Known limits);
  - the per-field near-cap warnings (decision 12);
  - the delivery duty re-reading positions after a reload (decision 8).

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 19-12's 87 (the phase gate renumbers the known collisions).

- **88. ADR-001 §4.6, as built:**
  - the snapshot's drop rules (closed plans, old-setting final holds and their keys, spent old-key windows, acknowledged events, writer records);
  - `mcpack/writers`, `mcpack/compaction`, `mcpack/retired`;
  - subscriber positions remapped;
  - `journal.compact.tmp`; the triggers' exact clocks (per file, gate time).
- **89. ADR-001 §4.6 step 4:**
  - the kept file also waits for the sink's acknowledgement of its evidence;
  - past the deadline with unsent evidence it is kept (decision 3);
  - the deadline is the oldest deleted sealed data plus 24 h;
  - the `alarm_gap` stretch is `{ fromSeq: last known checkpoint + 1, throughSeq: replaced head }`.
- **90. ADR-001 §4.5 step 2:** the kept file is compared by rebuilding the snapshot from it with its recorded parameters; a checkpoint right before the snapshot links directly.
- **91. ADR-001 §4.7 item 9:** a reloading copy refuses a replacement that doesn't continue what it read; versions are kept only in the compacting copy.
- **92. ADR-001 §4.7 item 10, as built:** `SwitchNeededError`, then exclusive presence with re-reads, 10 s, 100 ms jittered steps; the active setting in catch-up.
- **93. ADR-004 decision 9, as built:**
  - carried IDs are state keys (holds and windows);
  - admission counters `admission/user/<digest>` are carried;
  - pending plan holds `expire`;
  - closing is state only;
  - evidence about carried holds names no `argHash`;
  - a principal-key change recomputes `principalKey` from sealed requests;
  - rule AR computes under the hold's key and fails closed.
- **94. ADR-004 decision 9:** a method switch can't be configured in 2.0 (decision 2).
- **95. ADR-004 decision 12 / ADR-001 §4.6:** the near-cap warning as built (p99 past 80% after 100 records, once per crossing).

## CTO decisions (2026-12-09)

1. **Files outside the list: all accepted** (deviation 1), including the rule AR security fix and the `dead-letter.ts` line. The fix and its test are under "Security".
2. **Method switches tested at the journal layer only: accepted** (deviation 2). Carried to Phase 20, on the phase carry list: thread the method through the gate (about 15 call sites) and test a method switch end to end.
3. **A kept file with unsent evidence outlives the raw-data deadline: accepted for 2.0, evidence first** (deviation 3). It goes on the 19-18 board list for the board to confirm, since decision 9 covers only the checkpoint store.
   - **The alternative, noted for the board:** the snapshot restates the evidence the sink hasn't acknowledged, so the kept file can always go at the deadline.
4. **CI: the soak job moves to its own workflow file**, `.github/workflows/soak.yml`, weekly plus manual dispatch, so the other jobs don't run weekly (deviation 13, a recorded deviation). Done in `3ab76bb`.
   - `ci.yml` is as it was apart from what the plan needs: the quick soak step in `journal-multi`, the only difference from the base 4dd18d1.
   - Nothing else in `ci.yml` changed.
   - actionlint (Docker, `rhysd/actionlint:latest`) reports nothing for `soak.yml` and `ci.yml`.

## Follow-up: compaction outside the write lock, and `op/` growth (2026-12-10)

Branch `fix/19-compaction-outside-lock`, from local `feat/19-sealed-journal` at e056704; not pushed. **The cause:** a board durable check missed Gp′d N=32 because compaction built and sealed its snapshot under the write lock, and the snapshot restated every ordinary call's operation record of the last 24 hours. Task 1 moves the costly part before the lock (option B). Task 2's investigation led to the CTO's four decisions, built here (items 1 to 4). **The hold went from 616–655 ms to 22 ms** at a 64 MiB journal on this machine. Item 5, the size trigger itself, is for the board (see "Item 5" below).

### Commits

| Commit | What |
|---|---|
| `9f85d2a` fix | option B: `draftSnapshot` before the lock, catch-up and seal under it reusing the draft, `JournalWriter.exclusive(body, afterRelease)`, the view brought to the new file right after the release; `docs/journal.md` |
| `e630990` fix | option B's tests: byte identity with and without a draft, the delta exactly once (and equal to the kept-file rebuild), the yields, several copies (T-M4's option B form) |
| `67084d5` fix | item 4: compaction drops a switched-out hold's execution records |
| `3ffec68` fix | items 1 and 2: settled operation records nothing can read again are deleted in their settlement's batch; deleting one without a result isn't deleted sealed data; `holds.operations` doc comment; CHANGELOG line |
| `84baeda` fix | item 3: compaction drops operation records past their retention; `docs/journal.md` |
| (this) docs | this section |

### Option B (Task 1)

- **Before the lock:** `draftSnapshot` prepares every state record's body digest and canonical frame parts, in event-loop slices of about 4 ms. It is skipped when no compaction would run (a kept file waiting, nothing since the snapshot).
- **Under the lock:** catch-up (19-08's) takes in the delta. Then `buildSnapshot` runs over the view as it is, and `sealSnapshot` reuses a drafted part only for a value that is still the same object under the same method. Changed values are prepared under the lock.
- **The bytes are those of a snapshot built wholly under the lock.** A test compares them with and without a draft, and with a delta. The kept-file check (`checkBeforeJournal`) rebuilds the same snapshot.
- **After the lock:** the view is brought to the new file synchronously, right after the release (`exclusive`'s `afterRelease`). The old descriptor and an unneeded kept file are dealt with after that. The view update compares values by reference.
- **Unchanged:** the snapshot's content, the kept file, `alarm_gap`, FU-08 and the format.

### Operation records (Task 2, CTO decisions 1 to 4)

1. **Deleted at settlement** (`reserve.ts`). An operation named by its decision ID is deleted in the batch that settles it as completed or failed, its evidence written in the same batch. That covers every `tools/call` a client sends: the wire never carries `mcpack/operation-id`, and only MCPack sets an operation ID (D-18-44). That covers a result (completed, or failed for a `sideEffects: 'none'` tool's error result), a late result, and a `sideEffects: 'none'` tool's timeout or throw (failed).
   - **Kept:** uncertain and reserved records (TM-16); released records; MCPack-named operations, for their 24 hours, so a retry gets the recorded result; a hold's execution records (`keepUntil: null`).
   - **`metrics().holds.operations`** now counts only what the sweep deletes past retention, far fewer than before for the same traffic (CHANGELOG line; `HoldMetrics.operations`' doc comment).
2. **Result-less deletions aren't sealed data** (`file-store.ts`). An `op/` deletion counts for the hourly trigger only when the record it deletes held a result. The prior value is read before the view changes, both in this copy's own batches and when catching up or recovering. Deleted `hold-request/` and `hold-result/` records count as before.
3. **Dropped at compaction** (`compaction.ts`). An `op/` record whose numeric `keepUntil` is at or before the snapshot's time is dropped, as the sweep would delete it. Records without a retention stay with their hold. The rule depends only on the snapshot's recorded time, so the kept-file rebuild stays exact.
4. **Orphaned execution records** (`compaction.ts`). **The agent's claim, verified:** compaction dropped a final hold made under a retired content key (with its request, result, actions, grants and dedupe entry), but not the operation records of its runs. Their `keepUntil` is null, and the sweep deletes them only with the hold's tombstone, which was already gone. So they stayed forever. Compaction now drops each dropped hold's `executions[].opKey`. The test failed on the previous code (`expected { version: 28, value: { …(13) } } to be undefined`), and so did item 3's end-to-end test.

### Measurements (this machine, Node 22.23.3; `PERF_NO_ANY=1`)

Both sets were run back to back on 2026-12-10, before on e630990's code (option B) and after on 84baeda's. **The hold** is the write lock held by one compaction.
- **Synthetic runs:** the scratch driver's `journalMetrics().exclusive.maxHoldMs`.
- **Full-length runs:** the harness's exclusive-section stamps.

The harness diff (`PERF_NO_ANY`, the stamps) was applied for these runs only and reverted, never committed.

| | Before items 1 to 3 (option B) | After items 1 to 3 |
|---|---|---|
| **Hold at a ~64 MiB journal** (synthetic) | 63.8 MiB journal (14,200 calls), 25.8 MiB snapshot: **149–160 ms** | 63.9 MiB journal (13,100 calls), 46 KB snapshot: **21.6–22.2 ms** |
| **Hold at the 22,000-call journal** (synthetic) | 98.9 MiB journal, 39.9 MiB snapshot: **221–237 ms** | 107.4 MiB journal, 46 KB snapshot: **21.7–22.8 ms** |
| **Gp′d N=32, one full-length run** (20,000 measured, 2,000 warm) | p50 30.9, p99 45.4, **max 221.3 ms**; one compaction, hold 178.5 ms; 22,000 live `op/` records at the end | p50 30.4, p99 42.9, **max 65.3 ms**; one compaction, hold 24.6 ms; 11 live keys, no `op/` |

- **The target**, a hold of tens of ms, is met: about 22 ms whatever the journal's size, mostly the snapshot's write, fsyncs and rename.
- **Before option B** (Task 1's figures): 616–655 ms at the 63.8 MiB journal, about 1,000 ms at 22,000 calls, and Gp′d max 756.9 ms.
- **A second before run** gave p50 30.4, p99 46.3, max 201.0 ms. That earlier run didn't record the hold.
- **The synthetic after journal grows faster per call**, since each call also writes the settlement's deletion. That is why fewer calls make 64 MiB.
- **One machine, not judged.** The board's p99 needs its own run on the board machine.

### Item 5: how much items 1 to 3 shrink the risk

- **The trigger:** the size trigger compares the whole file, snapshot included, with 64 MiB. The duty ticks every 5 s and has no minimum interval.
- **When it re-triggers:** compaction runs on every tick once the live state S plus 5 s of writes reaches 64 MiB.
- **Write rate:** an ordinary gated call writes about 6.4 KB. That is Gp′d's two `op/` records (reserve, delete), the plan, usage and rolling updates, and two evidence records.
- **Hold:** the measurements fit about 22 ms plus 5.2 ms per MiB of snapshot. The draft adds about 6 ms of CPU per MiB, off the lock and in slices.

**Before items 1 to 3**, every ordinary call stayed live for 24 hours as about 1 KB. At about 0.7 calls a second sustained over a day, the `op/` records alone passed 64 MiB. From then on compaction ran every 5 s, each time holding the lock for over 350 ms. Call volume alone caused it.

**After items 1 to 3**, ordinary calls leave nothing live. What still re-triggers every tick:

| Call rate | Writes per 5 s tick | Live state that re-triggers every tick | Hold each time |
|---|---|---|---|
| 100 calls/s | 3.2 MB | ≥ about 61 MiB | ~340 ms |
| 1,000 calls/s (this machine's Gp′d N=32 rate) | 32 MB | ≥ about 34 MiB | ~200 ms |
| ≥ about 2,100 calls/s (several copies together) | ≥ 67 MB | any (the file fills in one tick) | ~22 ms at a small state, the size trigger working as meant |

**What makes 34 MiB of live state now.** Measured live sizes, key and value as JSON: a pending hold about 4.2 KB (its sealed request grows with the arguments, up to the 16 KiB record cap); a completed hold about 5.9 KB for its 24-hour result retention; an uncertain call about 1.0 KB for 7 days; a plan 0.85–1.2 KB for 1 hour by default (7 days at most); a usage or rolling window key 0.2–0.5 KB until its buckets leave the window. So 34 MiB needs about one of:
- 6,000 to 8,500 live holds;
- 35,000 uncertain calls within 7 days (a failing upstream);
- 30,000 to 40,000 open plans (about 10 declarations a second with the 1-hour default);
- 70,000 to 180,000 live window keys (for example per-recipient daily caps over 100,000 recipients a day).

The last is the likeliest at scale, so item 5 stays worth doing.

**On the CTO's example rule** ("over 64 MiB and over twice the last snapshot, at most one compaction every 10 minutes"):
- **"Twice the snapshot" bounds the lock's share of time, not the frequency.** Compactions come at least S/W apart (W the write rate), so the share is about 5.2 ms per MiB times W, about 3% at 1,000 calls/s whatever S is.
- **The 10-minute floor bounds the frequency but lets the file grow** by W × 10 min: about 3.8 GB at 1,000 calls/s. That size weighs on the free-space check, on the kept file and on a reloading copy (19-15's 2.1 GiB reopen took 16 s). A ceiling past which the floor no longer applies (for example 1 GiB) would bound both.

### Tests (follow-up)

- **`test/compaction.test.ts` (36 now):**
  - option B (4, `e630990`);
  - the operation-record block (6):
    - item 2's rule, and recovery reading it the same;
    - item 3's drop rule: expired, at the boundary, within retention, no retention, not a record;
    - item 3 end to end through the daily trigger with no sweep running, and a restart;
    - a dead letter the operator settles after its caller's ordinary calls left no records and compaction ran;
    - an idempotent replay with a `_meta` operation ID that gets the recorded outcome within retention, across a compaction, with the sweep counting one operation past retention (`holds.operations`);
    - item 4's orphan test.
  - **Failing first:** item 4's test and item 3's end-to-end test fail on the code before their commits (checked with that file restored for one run, then put back byte for byte).
- **`test/reservation.test.ts`, new (1):** every settlement deletion rule. Completed; failed by an error result, a timeout and a throw; a late result completing an uncertain record. The deletions' evidence is written. The record exists in flight; uncertain, released and MCPack-named records stay.
- **Changed on purpose** (they read records that settlement now deletes):
  - `reservation.test.ts`: R1-B-4 ×3 (no record without an operation ID; the sweep counts 0 where it counted 2; one error, not 2, from a store that throws), R1-C-10 (the record is read in flight);
  - `declare-intent.test.ts` R1-B-7 (read in flight);
  - `latency-gated.test.ts` LC-1 (no `op/` keys after 5 calls);
  - `compaction.test.ts`'s `sinkAcked` commits once first, so a settlement's non-durable batch is on disk before the sink position is computed.
- **`test/multi-copy/compaction.multi.ts`:** T-M4's option B form (`e630990`).

### Gates (follow-up)

**Exit 0** on the tree at `84baeda`, Node v22.23.3, one chain with every step joined by `&&`, each step's output kept:
- typecheck, typecheck:test, build;
- `cmp README.md docs/docs.md`: equal;
- `check:invisible`: 561 files clean;
- **`test:coverage`:** 95 files, 4,073 tests, **99.49% statements (14,619 / 14,693)**;
- **`test:multi`, all of it, nothing excluded:** 13 files, 45 passed, 1 skipped (the ext4 volume, absent locally). FL-3 passed in both forms:
  - one copy: ratio 1.87, loaded p99 15.49 ms;
  - two copies: ratio 1.37, loaded p99 15.69 ms.

**Before the chain:**
- **Unit, 20 runs:** `compaction.test.ts` with `switch.test.ts` (53 tests), then `reservation.test.ts -t 19-15` (2): **20 of 20 passed**, 53 and 2 each time.
- **Multi-copy, 20 runs:** `test/multi-copy/compaction.multi.ts`, T-M4 and its option B form: **20 of 20 passed**, 2 each time.

**Each commit's state** was typechecked and its affected files run:
- `67084d5`: `compaction.test.ts`, 31;
- `3ffec68`: compaction, reservation, declare-intent and latency-gated, 161;
- `84baeda`: `compaction.test.ts`, 36.

**Task 1's gates** (on `e630990`): 20 unit runs, 47 passed each; 20 multi runs, 2 each; coverage 99.49%; `test:multi` 45 passed, 1 skipped; `check:invisible` clean.

**Privacy:**
- the private-terms grep over tracked files and over every commit message on the branch: no hits;
- the absolute-path grep over the branch's diff and its messages: no hits;
- a code-point scan of the diff and the messages: clean;
- every commit's author: `zyatm`.

The harness diff and the scratch scripts were never committed; the three harness files were checked out again before the gates.

### Board-visible additions for 19-18 (follow-up)

No new config key, message, file or metric, and no change to the signed format, the `mcpack` command surface or exit codes.
- **Behaviour:**
  - compaction prepares the snapshot before the write lock (docs);
  - an ordinary call's operation record is deleted when it settles;
  - `metrics().holds.operations` counts only sweep deletions (CHANGELOG);
  - a result-less operation deletion doesn't arm the hourly trigger (docs);
  - compaction drops expired operation records and a switched-out hold's execution records (docs).
- **Notes for the board list** (CTO authority, each one a note):
  1. **Deletion at settlement refines R1-B-4's 24-hour retention**, a CTO review decision, not the board's, for records that can never be read. ADR-001 §4.6 already prunes committed and reconciled `op:` records.
  2. **Result-less deletions aren't sealed data:** a bug fix.
  3. **Dropping expired `op/` records at compaction is an addition to D-19-27's drop list.** A CTO-proposed decision, flagged for the board.
  4. **Orphaned execution records:** a bug fix.
- **For the board (item 5, CTO recommendation to come):** the size trigger compares the whole file with 64 MiB and has no minimum interval. See "Item 5" above for the risk that remains and for notes on the example rule.

### ADR change-log items (follow-up)

- **96. ADR-001 §4.6, as built:** compaction drafts before the write lock and seals under it (option B).
- **97. ADR-001 §4.6 / R1-B-4:** an operation named by its decision ID is deleted at settlement; expired `op/` records and a dropped hold's execution records are dropped at compaction; a result-less `op/` deletion isn't deleted sealed data (ADR-003 §5.3).

## Item 5: the size trigger, as the board decided (2026-12-10)

Branch `prep/19-compaction-trigger`, from c69053a; not pushed, not merged. An independent review (Codex) tests it before it is merged. The board note, with every figure, is `COMPACTION-TRIGGER.md` in this folder.

**The decision:** compact by size when the journal file has reached **100 MiB and twice the size of the snapshot it starts with**, with no time floor and no size cap.
- "100mb" is read as 100 MiB, for consistent units; the CTO is confirming with the board.
- The hourly (deleted sealed data) and daily triggers are unchanged.
- A file that was never compacted has no snapshot, so only its size counts.

### Commits

| Commit | What |
|---|---|
| `84434d5` fix | the first proposal, the snapshot-relative rule with a 10-minute floor and a 1 GiB cap; `compactionStatus().snapshotBytes`; the docs text; the tests |
| `575c3de` docs | the board note, first version |
| `f4e4109` fix | the CTO's recommendation in force: twice the snapshot only (`SIZE_TRIGGER_TWICE_SNAPSHOT`); the floor-and-cap rule kept as `SIZE_TRIGGER_FLOOR_AND_CAP`; `SIZE_TRIGGER` names the one in force |
| `5105e54` docs | the board note, the recommendation first |
| `c4ccdc5` fix | the board's threshold: 100 MiB; every bound that assumed 64 MiB recomputed from the rule; the soak reads the journal's size before each look of the duty |
| `43f9532` docs | the board note: the decision, and 100 MiB against 64 MiB |
| (this) docs | this section |

### What was built

- **`src/journal/compaction.ts`:**
  - `COMPACT_AT_BYTES` is 100 MiB and `COMPACT_SNAPSHOT_FACTOR` 2;
  - `compactionDue(status, now, size = SIZE_TRIGGER)` applies the rule;
  - the alternative preset kept the values presented to the board (64 MiB, a 10-minute floor, a 1 GiB cap), until the review had it removed (`71db5e3`);
  - the duty takes a test-only `sizeTrigger`.
- **`src/journal/file-store.ts`:** `compactionStatus().snapshotBytes`, the length of the snapshot the current file starts with (0 for a file never compacted). It is read from the file's batch index (binary search on the first batch after `snapshotThrough`), so the compacting copy, a reloading copy and a restart agree.
- **`docs/journal.md`, the [DOCUMENTED] trigger text:** the rule; the file stays under 100 MiB or twice the live state, plus a check's writes; about 400 MiB of disk for the usual live state; about 2 s of restart read per 100 MiB of gated calls.

### What 100 MiB changes against 64 MiB

On the 19-15 machine, with the model in the board note.

| | 64 MiB, ×2 | **100 MiB, ×2** |
|---|---|---|
| Largest journal, usual live state | 67 / 95 MiB | **103 / 131 MiB** |
| Restart read after a crash | up to about 1.3 / 1.8 s | **up to about 2.0 / 2.5 s** |
| Disk to allow | about 260 / 320 MiB | **about 335 / 390 MiB** |
| Time under the lock, usual live state | 0.02% / 0.21% | **0.01% / 0.14%** |
| Worst time under the lock at 1,000 calls/s | 3.6% at about 32 MiB of live state | **3.4% at about 50 MiB** |
| Today's loop case, 34 MiB at 1,000 calls/s | 3.6%, every 5.6 s | **1.8%, every 10.8 s** |

Figures are at 100 / 1,000 calls/s. **Restart reads were measured**: reopening a journal of gated calls took 1.23–1.28 s at 64 MiB and 1.87–1.91 s at 100 MiB, about 19 ms per MiB (warm cache). The other figures come from the model.

### Bounds that assumed 64 MiB, recomputed from the rule

- **The branch tests:**
  - At 100 MiB a 50 MiB snapshot is exactly half, which is due, and one byte more isn't (was 32 of 64).
  - A 64 MiB file twice its snapshot is now not due.
  - The sealed-data check uses a 60 MiB snapshot, so size isn't due at 100 MiB (40 MiB would now be).
  - The alternative's test uses its own 64 MiB (`v.atBytes`), not `COMPACT_AT_BYTES`.
- **The loop test:**
  - **Thresholds:** each one is the constants' value divided by 256: 400 KiB in force (was a literal 256 KiB), and 256 KiB and 4 MiB for the alternative.
  - **Live state:** 1,600 window keys give a 726 KiB snapshot, past both thresholds.
  - **Each look of the duty** must do exactly what the rule says (`due()`, the rule written out).
  - **The hour's compactions** must lie within the rule's bounds for the bytes written. Each compaction needs at least max(threshold − S, S) and at most max(threshold, 2S) − S plus one look's writes.
  - **Result:** 4 in force (bounds 4 and 4, since the bytes are deterministic on the fake clock), and 4 for the alternative, against 60 looks. Before, the bounds were literals (2–12 and 2–6).
- **The journal soak (T-S1):**
  - **The bound:** 132 MiB, was 96 MiB (64 + 32). It is now the size rule's own bound at the soak's live state: the larger of 100 MiB and twice a 2 MiB snapshot, plus 32 MiB of slack.
  - **The live-state bound:** 1,000 rolling-cap windows and about 1,064 operation records, each under 512 bytes in the journal, are about 1 MiB; 2 MiB leaves room. It is checked after the run (largest snapshot 0.9 MiB).
  - **The slack is unchanged:** the snapshot, and the batches the 64 lanes write while a look of the duty and its compaction run (they don't wait for it).
- **What the soak had hidden:** the harness read the journal's size only after each look of the duty, after a compaction had shrunk the file.
  - So the "largest journal 62.8 MiB" in the follow-up's gates was never the peak. The board note's first versions wrongly concluded that the soak never reached the size rule.
  - It now also reads the size just before each look.
  - The soak's files grow about 1 MiB per 1,000 calls, so the size rule compacts them at about 100 MiB. Largest journal 101.5 MiB, PASS.

### Tests

- `test/compaction.test.ts`, 40 tests (36 at c69053a):
  - the rule in force, branch by branch;
  - the alternative, branch by branch, on a fake clock;
  - `snapshotBytes` in the compacting copy, a reloading copy and after a restart;
  - the loop test over the old rule, the rule in force and the alternative, with a burst past the alternative's cap.
- **The old rule fails them:** with the old one-line rule (`bytes >= atBytes`) restored for one run, the three rule tests fail ("expected 'size' to be null"; a look compacted where the rule says it mustn't). The source was then restored byte for byte.

### Gates (item 5)

**Exit 0** on the tree at `43f9532`, Node v22.23.3, one chain with every step joined by `&&`, each step's output kept:
- typecheck, typecheck:test, build;
- `cmp README.md docs/docs.md`: equal;
- `check:invisible`: 562 files clean;
- **`test:coverage`:** 95 files, 4,077 tests, **99.49% statements (14,636 / 14,710)**;
- **`test:multi`, all of it, nothing excluded:** 13 files, 45 passed, 1 skipped (the ext4 volume, absent locally). FL-3 passed in both forms:
  - one copy: loaded p99 14.99 ms;
  - two copies: loaded p99 18.12 ms.
- **The quick soak:** the bound stated before the run was 132.0 MiB. 100,000 calls, 1 compaction; largest journal 101.5 MiB, largest snapshot 0.9 MiB (bound 2.0 MiB), resident memory growth 73.4 MiB (bound 256 MiB); **PASS**.

**Before the chain:** `compaction.test.ts`, 20 runs: **20 of 20 passed**, 40 each time.

**The same gates passed on the earlier item 5 trees:**
- `789d305`: the floor-and-cap rule;
- `aa8e5d7`: twice the snapshot at 64 MiB.

Each time: 20 compaction runs, coverage 99.49%, `test:multi`, and the quick soak, though with the harness that read the size only after each look.

**Privacy:**
- the private-terms grep over tracked files and over every commit message on the branch: no hits;
- the absolute-path grep over the branch's diff and its messages: no hits;
- a code-point scan: clean;
- every commit's author: `zyatm`.

The scratch scripts (`scratch/`, the reopen measurement) are untracked and never committed.

### Board-visible additions for 19-18 (item 5)

- **[DOCUMENTED] trigger text** (`docs/journal.md`): "the journal file has reached 100 MiB and twice the size of the snapshot it starts with", with the disk to allow and the restart read.
- **One new message [DOCUMENTED]:** the low-disk compaction warning, with its exact text under "Independent review" below.
- **No new** configuration key, file or metric. No change to the signed format, the `mcpack` command surface or exit codes. `compactionStatus().snapshotBytes` is internal.
- **The journal soak's bound** is 132 MiB, derived from the rule. Its log line states the derivation.

### Carry items (item 5)

- **The board:** confirm "100mb" as 100 MiB (the CTO is asking).
- **Phase 20: incremental compaction.** One compaction's hold grows with the live state, whatever the trigger: about 5.9 ms plus 10.7 ms per MiB of ~690-byte window records on the review's fast CPU. It passes `durableWaitTimeoutMs`'s 2 s default near 186 MiB of live state there, and earlier on slower CPUs, and calls waiting through it are refused. Writing the snapshot in parts would bound it. (Earlier: 380 MiB, measured on larger records.)
- **19-16's owner:** T-M9's `toBeCloseTo` tolerance in `test/latency-durable.test.ts` flakes on rounding (see "Gates (after the review)").
- **For the board's reading:** at 1,000 calls/s, a live state from about 21 MiB up keeps compaction's time under the lock over 1% (worst 3.4%, at about 50 MiB). The alternative with a floor brings that case to about 0.1–0.2%, at the cost of larger files.

### ADR change-log items (item 5)

- **98. ADR-001 §4.6 / D-19-27, as decided:** the size trigger is "100 MiB and twice the snapshot the file starts with", no floor and no cap, replacing "passes 64 MiB". The snapshot's size is read from the file's batch index.

### Independent review (2026-12-10) and its changes

**Verdict:** "adopt with changes", from a review by Gemini 4 Neon in an isolated clone (`review/REPORT-STAGE2.md`, the `prep-trigger` section). All 40 of the branch's tests passed there, and so did the review's 5 gap tests (`review/test-stage2-trigger.ts`). It found the rule and `snapshotBytes()` correct and safe across copies and restarts. The CTO asked for four changes, made as new commits:

| Commit | What |
|---|---|
| `71db5e3` fix | **The floor-and-cap rule removed:** `SIZE_TRIGGER_FLOOR_AND_CAP`, `SIZE_COMPACTION_FLOOR_MS`, `COMPACT_FLOOR_LIFTED_AT_BYTES`, the floor and cap fields of `SizeTrigger`, their branch in `compactionDue`, and its tests. The `SIZE_TRIGGER_TWICE_SNAPSHOT` alias went too: with one rule, `SIZE_TRIGGER` is it. All were internal to the journal module. The alternatives stay documented in `COMPACTION-TRIGGER.md` only. |
| `147ab9d` test | **The review's T1 to T4, ported and credited** in `test/compaction.test.ts`: a snapshot of several batches (over 5 MiB); a torn tail right after a compaction; the kept file settled, then a live state that shrinks by 90%; the duty moving to a copy that hasn't caught up. Each checks `snapshotBytes` exactly. T5 (a clock step back) wasn't asked for. |
| `111617e` fix | **A warning when low disk space skips a due compaction.** The review found the skip silent while the journal kept growing. It is logged once when the skip starts, then at most once an hour of gate time while it lasts (`LOW_DISK_WARNING_MS`); a compaction that finds room ends it. `docs/journal.md`'s message table has it. |
| `4f143f0` docs | **A compaction's lock hold grows with the live state:** `docs/journal.md` and `COMPACTION-TRIGGER.md` now give the review's measurement, replacing the 380 MiB estimate. The note adds a caveat on its lock-time tables, the review's restart reads, and the carry item. |
| (this) docs | this section |

**The new message [DOCUMENTED], for the 19-18 board list** (`compactionLowDiskLine`; sizes in MiB, whole numbers without a decimal):

```
MCPack: warning: compaction is due but skipped: the journal's filesystem has <free> free, and compaction needs the journal's size (<size>) plus 128 MiB. The journal keeps growing until there is room; with under 64 MiB free, gated calls are refused. Free some space or move the journal to a larger disk. This warning repeats at most once an hour while it lasts.
```

For example, with 5 MiB free and a 200 MiB journal: `… has 5 MiB free, and compaction needs the journal's size (200 MiB) plus 128 MiB. …` The 128 MiB is `COMPACTION_FREE_MARGIN_BYTES` and the 64 MiB is D9's `RESERVE_FREE_BYTES`, read from the constants.

**The lock hold, as now documented:**
- **Small window records (~690 bytes):** about 5.9 ms plus 10.7 ms per MiB on the review's fast CPU (5.6 GHz). That reaches `durableWaitTimeoutMs`'s 2 s default near **186 MiB** of live state, about 280,000 records, and earlier on slower CPUs (near 95 to 100 MiB on one half as fast).
- **Larger records (~1 to 1.5 KB):** the 19-15 machine's 5.2 ms per MiB was measured on these. It gave the earlier 380 MiB, which is optimistic for small-record states, and the note's lock-time tables are about twice as high for window-heavy live states.
- **The trigger isn't the cause:** the old 64 MiB rule had the same hold, and met it every 5 s once it looped.
- **Restart reads:** the review measured 2.0 s at 88.5 MiB and 3.4 s at 138 MiB on records of that size. The docs now say about 2 to 2.5 s per 100 MiB.

**Tests:** `test/compaction.test.ts` has 45, from 40:
- minus the alternative's branch test;
- plus T1 to T4;
- plus the warning's rate limit on a fake clock: once at the start; not again within the hour; once more after it; none while a compaction runs; at once on a new shortage;
- plus the warning's exact text.

Both remaining rule tests still fail with the old one-line rule restored.

### Gates (after the review)

**On the tree at `4f143f0`, Node v22.23.3, one chain with every step joined by `&&`, each step's output kept:**
- typecheck, typecheck:test, build;
- `cmp README.md docs/docs.md`: equal;
- `check:invisible`: 562 files clean.

**`test:coverage` failed once, then passed on its rerun.**
- **The failure:** 1 test of 4,082, T-M9 in `test/latency-durable.test.ts` (19-16's): `expected 8.335 to be close to 8.3345, received difference is 0.0005000000000006111, but expected 0.0005`.
- **Why:** the harness reports the line as `r3(fsyncP99Ms / 2)` (`latency-v2.ts`), and the test checks it against `sessionP99Ms / 2` with `toBeCloseTo(…, 3)`, whose tolerance is strictly under 0.0005. When the half-value ends in 5 at the fourth decimal, rounding can land exactly on the tolerance. That depends on the measured fsync time, so it fails rarely; it passed in this branch's four earlier chains.
- **Not changed here:** this branch touches neither file, and latency harness files are on the stop list. It is for 19-16's owner. For example, a tolerance of 0.001, or comparing with `r3(sessionP99Ms / 2)`.
- **The rerun**, chained `test:coverage && test:multi && quick soak` on the same tree, as for a timing-only failure:
  - **`test:coverage`:** 95 files, 4,082 tests, **99.49% statements (14,643 / 14,717)**;
  - **`test:multi`, all of it, nothing excluded:** 13 files, 45 passed, 1 skipped (the ext4 volume, absent locally). FL-3 passed in both forms (loaded p99 22.11 ms with one copy, 25.40 ms with two);
  - **the quick soak:** the bound stated before the run was 132.0 MiB. 100,000 calls, 1 compaction; largest journal 101.5 MiB, largest snapshot 0.9 MiB (bound 2.0 MiB), resident memory growth 79.8 MiB (bound 256 MiB); **PASS**.

**Before the chain:** `compaction.test.ts`, 20 runs: **20 of 20 passed**, 45 each time.

**Privacy:**
- the private-terms grep over tracked files and over every commit message on the branch: no hits;
- the absolute-path grep over the branch's diff and its messages: no hits;
- a code-point scan: clean;
- every commit's author: `zyatm`.
