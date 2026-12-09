---
phase: 19-sealed-policy-shared-journal-evidence
plan: 13
status: complete, CTO-reviewed 2026-12-09 (see "CTO review")
requirements: [R-30]
---
# 19-13 Summary: checkpoints

With a checkpoint store, a journal that was rolled back or rewritten is now refused at startup. A sink that keeps checkpoints has its store read before anything is re-sent, with a 10 s limit; a read that fails or times out refuses startup. The journal is then compared with the latest checkpoint before this copy writes anything: a journal behind it on either chain, a record with another hash, or another hash setting refuses startup and is left untouched. Only then are the journal's unacknowledged checkpoint records appended, by compare-and-append; on a conflict the copy reads the store again and compares again. While serving, the drain anchors acknowledged evidence at most once every `checkpointIntervalMs`, and once more at a clean shutdown. A configured store that is empty while the journal has records refuses startup until a one-time confirmation. `mcpack journal verify --checkpoints <file>` compares a journal with a local `checkpoints.jsonl` and reports the first divergence.

R-30; ADR-001 §4.4 ("Checkpoints anchor both chains"), §4.5 ("Checking against the checkpoint store"), §4.8 startup check 4; ADR-004 decision 7, `Checkpoint`, `CheckpointStore`; D-19-26; 19-FORMAT-DRAFT (signed off 2026-12-09) §3.4, §6.1, §6.3, §9, §10, §11.1; T-C4 (a), (b), (c), (e), (f); the CTO's addition from 19-10 (`verify --checkpoints`); carry items from 19-04, 19-07, 19-09 and 19-10.

## Commits (branch `feature/19-13-checkpoints`, from `feat/19-sealed-journal` at 02df001)

| Commit | What |
|---|---|
| `d368834` feat(19-13) | checkpoints: read, compare and extend at startup; the drain anchors acknowledged evidence |
| `b17863b` feat(19-13) | `mcpack journal verify --checkpoints <file>` |
| `f32f80f` test(19-13) | T-C4 (a), (b), (c), (e), (f) and CK-1 to CK-4 |
| `44ec784` test(19-13) | BIN-7 for `verify --checkpoints` |
| `abb0c1d` docs(19-13) | `docs/evidence.md`: checkpoints and tamper evidence |
| `4c2c31f` merge | `feat/19-sealed-journal` at 6a2d966 (19-11's analytics view), a normal merge commit (CTO note); no conflicts |
| `225061e` feat(19-13) | the clean shutdown's checkpoint tries once more after a conflict (found while covering the served conflict path) |
| `08e8438` test(19-13) | a conflict while serving, compared with the journal file and adopted |
| `99da6b7` docs(19-13) | this summary, first version |
| After the CTO review: | |
| `49decdf` feat(19-13) | the "behind the checkpoint store" refusal names the paths that work (decision 1) |
| `b5f86c3` docs(19-13) | `docs/evidence.md`: the reworded refusal and accepting the loss |
| `a844809` feat(19-13) | `EvidenceConfig.enableCheckpointsAtSeq` and `--checkpoints` in `docs/journal.md`, outside `files_modified`, approved (decision 2) |
| (this) docs(19-13) | this summary, with the CTO review |

Every file this plan changed is committed; nothing from the scratch A/B directory is (it was deleted after the review).

## What was built

**`src/evidence/checkpoint.ts`** (new)
- **The chain's rules.** `checkpointDigest(cp)` is `<alg>:<hex>` of the RFC 8785 canonical JSON of `cp`, in the method `cp.setting.alg` names (ADR-004 `Checkpoint.prev`). `appendVerdict(top, cp)` is ADR-004's compare-and-append: `equal` (acknowledged again), `append` (`prev` is `top`'s digest, or null on an empty store; `seq` greater; `evidenceSeq` no smaller), or `conflict`. The file sink's local store and the tests' reference store both use it. `checkpointProblem(value)` validates a checkpoint strictly: exactly ADR-004's fields, `v` 0, a manifest deployment ID, `evidenceSeq` ≤ `seq`, well-formed digests (the policy hash in SHA-384, §7), a `HashSetting`, `prev` a digest or null.
- **The store read.** `readLatestCheckpoint(store, { deployment, timeoutMs, timer })`: within 10 s (`CHECKPOINT_READ_TIMEOUT_MS`), the signal aborted at the deadline. A timeout, a failure, an answer that isn't a checkpoint, or another deployment's checkpoint each refuses with its own message. The timer is injectable (`CheckpointTimer`; T-C4 (f)).
- **The matcher.** `CheckpointMatcher` takes a list of checkpoints and observes journal records one by one. It holds only the hashes and settings the checkpoints name. `divergenceOf(i)` gives `behind`, `evidence_behind`, `head`, `evidence_head`, `setting` or `before_journal` (after compaction), with the message. `compareJournalFile(path, fileOps, checkpoints)` runs it over a read-only read of the journal file (19-04's `inspectJournal`). Startup, the conflict path and the bin share it.
- **The startup anchor** (ADR-001 §4.5):
  1. `readStartupAnchor` reads the latest.
  2. `StartupAnchor` is the file store's `startupCheck`: it `observe`s every record recovery reads and then this copy's startup batch. `verify` runs before the startup batch and throws the refusal; it also handles the empty-store case (CK-3).
  3. `extend`: the confirmation's state record (when given), then every `checkpoint` record after the latest's seq, each appended as a compare-and-append naming the one before. On a conflict it reads again and compares the whole journal with the new latest (`compareJournalFile`), then goes on from it. It refuses after 3 conflicts, a store whose latest went back, a divergence, or an append that fails or times out (10 s).
- **The confirmation** (CK-3). `splitCheckpointConfirmation` takes `enableCheckpointsAtSeq` out of `config.evidence`, and `readEnableCheckpointsAtSeq` validates it. A declared store with no checkpoint for a non-empty journal refuses with the seq to confirm. A value other than the journal's last seq refuses. The right one writes `mcpack/checkpoints-enabled` = `{ v: 0, seq, evidenceSeq, ts }` (`CHECKPOINTS_ENABLED_KEY`) **[INTERNAL]** and anchors the journal's checkpoint records from a null `prev`.
- **The drain's checkpointer** (`createCheckpointer`):
  - `acked(record)` keeps the newest acknowledged record not yet anchored;
  - an append runs at most once per `checkpointIntervalMs` (the first one at once), naming the last acknowledged evidence record: `seq`, `head` = `evidenceHead` = its hash, its `policyHash`, the active setting, the gate's time;
  - a failed or timed-out append is retried as the same checkpoint at the next interval, so a lost acknowledgement is acknowledged again as equal;
  - a conflict reads the store again and compares the journal with it: a match is adopted (a candidate it covers is dropped); a mismatch, or a store that lost its history, stops appending and is logged once (`checkpointDivergedWhileServing`);
  - `close()` appends the pending record (the clean shutdown), with a second try after a conflict it adopted or a failure; `metrics()` gives §8's three fields.
- **`checkpoints.jsonl`.** `CheckpointsFileReader` reads it line by line, checking the file's own chain as it goes, and `parseCheckpointsFile` wraps it for whole texts. `divergenceDescription` gives the bin's one-line wording.

**`src/journal/file-store.ts`**: `FileStoreOptions.startupCheck` (`StartupCheck`): `observe` gets each recovered record and each startup-batch record; `verify` runs after recovery, the generation checks and the setting check, before the writer and the startup batch. A refusal releases the write lock as every refusal there does, and leaves the journal as recovery left it.

**`src/evidence/file-sink.ts`**: the local store (§6.3)
- reads only the last 64 KiB of `checkpoints.jsonl`, not the whole file;
- skips blank lines;
- ignores a last line without its `\n` (an append that never completed) and cuts it before the next append;
- validates the last line and follows `appendVerdict`.
- `FileSinkIo.readFile` is now unused and optional, so 19-09's test seams still fit.

**`src/evidence/drain.ts`**: `DrainOptions.checkpoints`. Each recorded acknowledgement is handed to the checkpointer, and `stop()` closes it after the last send.

**`src/serve.ts`**
- `openJournal` builds the sink (configured, else the file sink) before the journal opens, reads the anchor when the sink keeps checkpoints, passes it to the file store as `startupCheck`, and extends it after `open`. All of it happens before `startEvidence`, so before the drain sends anything.
- `startEvidence` builds the checkpointer from the store's latest after startup and the startup appends, and gives it to the drain. Its conflict comparison is a full read of the journal file.
- `metrics().evidence`'s three checkpoint fields are the checkpointer's, in their places.
- `config.evidence.enableCheckpointsAtSeq` is read here (via the checkpoint module) and refused with a configured sink that keeps no checkpoints (`ENABLE_CHECKPOINTS_NEEDS_STORE`).
- `EvidenceIo.checkpointTimer` is the internal seam for the store-read timeout.

**`src/journal/tool.ts`**: `mcpack journal verify <dir> [--json] [--checkpoints <file>]`.
1. The checkpoints file is read first, line by line, its chain checked. Only checkpoints from the journal's first seq on are kept (from the first batch header); earlier ones are counted.
2. The journal is read through a matcher, and each kept checkpoint is compared in file order.
3. Text: a `checkpoints:` line (count, file, seq range, a torn last line, how many weren't compared, "the journal matches every one"); on a divergence, a `divergence: line N, the checkpoint at seq S: …` line and exit 3.
4. `--json` gains `checkpoints` (`file`, `count`, `seq`, `notCompared`, `tornLine`, `divergence`), only with the flag (`JOURNAL_VERIFY_CHECKPOINTS_JSON_KEYS`). Without the flag, the output is unchanged.
5. Exit codes: a line that isn't a checkpoint, doesn't extend the line before, isn't UTF-8 or passes 64 KiB exits 3 with its line; a missing file exits 4.
6. `--checkpoints` is in `OPTIONS`, `journal verify`'s options and `MCPACK_USAGE`.

**`docs/evidence.md`**: the configuration row; the local store (keep it with the journal, never delete it, how it grows); the `CheckpointStore` contract for sink authors; a new section "Checkpoints and tamper evidence":
- when checkpoints are appended, and the startup check;
- what it can't see: the tail after the latest checkpoint; a local store is no alarm; even a remote one detects after the fact;
- enabling checkpoints for an existing journal;
- recovering from each refusal, including what `accept-truncation` can't do (below);
- the `checkpoints.jsonl` format and `verify --checkpoints` with its `--json`;
- metrics and every new message.

**Not changed:** `src/bin/mcpack.ts` (the shim needs nothing) and `src/index.ts`. §10's checkpoint types were exported by 19-09, and the reference store stays test-internal (board); 19-09's test pins that `memoryCheckpointStore` isn't exported.

## Tests

**`test/checkpoints.test.ts`** (new, 32 tests). They use only the published sink API (`config.evidence.sink` with `checkpoints`) and a test-internal reference store, `memoryCheckpointStore()`: an in-memory compare-and-append over `appendVerdict` that logs every call.
- **T-C4 (a):** two runs anchored, a backup taken between them. The restored backup is refused with §11.1's "behind" text, the journal is byte-identical afterwards, and nothing more is appended.
- **T-C4 (b):** the first call's `authorized` record gets another `ts` and every record is sealed again, batch by batch. The chains verify, the length is the same, and startup is refused at the latest checkpoint's seq with the rewritten hash.
- **T-C4 (c):** the evidence records from two before the latest checkpoint's `evidenceSeq` on become state records. The seq length and every state record are kept, and startup is refused on the evidence chain.
- **T-C4 (e):** a journal whose last record is an unacknowledged switch announcement (a principal-key switch: content-key switches need retired content keys, refused until 19-15). The store moves on before the first append is judged. The call log is `latest, append 5, latest, append 5`. The first read happened before the journal changed and the appends after the startup batch. The anchored switch names the new setting and the new latest's digest. **And:** with a latest the journal diverges from, the log is `latest` only, and the journal is untouched.
- **T-C4 (f):** a read that throws is refused (no journal file is created), and a read that never answers is refused with §11.1's 10 s text through an injected timer (the signal aborted). These are the plan's only short-timeout subjects.
- **CK-1:** on a new deployment, the read comes before the journal exists and the first checkpoint is appended after the startup batch. A restart reads and compares and appends nothing. A store with another setting refuses before any append.
- **CK-2:** served with `checkpointIntervalMs` 600,000: one checkpoint after the first acknowledgement, none for five more calls, one at the clean shutdown naming the last acknowledged record. Served again, with the store moving on before the shutdown checkpoint is judged: the copy reads again, compares the journal file, adopts the new latest and extends it. Then the checkpointer under a hand-moved clock: at most one append per interval, the newest record each time, the pending one at `close`, nothing after; a failed append retried as the same object; conflicts adopted or diverging (logged once, appends stop); a read that fails after a conflict; the defaults (`console.error`, the real timer).
- **CK-3:** a configured empty store and a non-empty journal is refused; a confirmation for another seq is refused; the right one starts, writes `mcpack/checkpoints-enabled` and anchors seq 1 with a null `prev`. The value left in the configuration does nothing; another empty store later is refused with the new seq. The default file sink's local store starts anchoring without a confirmation. The option is refused with a sink without checkpoints and when it isn't a seq.
- **CK-4:** one table run on the reference store and on the file sink's local store: an empty store refuses a `prev`, an equal checkpoint is acknowledged again, and a wrong `prev`, a seq not greater, a smaller `evidenceSeq`, a null `prev` and a changed field are refused. The file holds canonical lines that `parseCheckpointsFile` reads back. The local store ignores a torn line and cuts it before the next append; a non-JSON last line, a non-checkpoint, an over-long line, a file with no line end and an aborted signal are errors; a file it can't open is an error, not an empty store.
- **End to end:** a served deployment's local `checkpoints.jsonl` verifies with `mcpack journal verify --checkpoints`. After a consistent rewrite, the bin reports the divergence at line 2 (exit 3) and startup refuses.
- **The module's edges:** `checkpointProblem` (14 cases), digests in other methods, the store read's refusals, every divergence kind including `before_journal` and an evidence record before a compacted journal, `compareJournalFile`, `parseCheckpointsFile`'s problems, and the extend step's refusals (not compared, keeps changing, went back, diverging after a conflict, a non-answer, a throw, a timeout, a refused state record).

**`test/cli-mcpack.test.ts`**: BIN-7 (9 tests) for the CTO's addition.
- A matching file: the exact text, exit 0; `--json` keys are the 7 plus `checkpoints`, which has the documented keys; without the flag the JSON is unchanged.
- A diverging file: exit 3, the first divergence (line 2 of 4) in text and JSON.
- Each divergence kind's `expected` and description.
- A torn last line, an empty file and a torn-only file; a compacted journal (one checkpoint not compared).
- Not JSON, not a checkpoint, a first line naming a predecessor, a BOM, not UTF-8, an over-long line (all exit 3); a missing file (exit 4); a journal whose first batch is damaged (the checkpoint is behind).
- The usage rules.

**Changed expectations:** none. Three of 19-09's evidence-sink tests failed against my first build and pass unchanged now, through three design choices: a blank line holds no checkpoint (the local store's test), the default local store isn't "declared" (deviation 1; a restart on the default sink after a sink without checkpoints), and §8's fields are this copy's (deviation 8; a second start's metrics).

## Gates

**Before the review** (the run after the review is in "CTO review"). Node 22.23.3; no judged-run marker. The whole chain ran as one script, every command joined with `&&`, and exited 0. It ran on `08e8438` with the two files then uncommitted (now `a844809`) applied; the earlier run on `4c2c31f` also exited 0.

| Gate | Result |
|---|---|
| The plan's verify command, whole (typecheck, test typecheck, build, `test/checkpoints.test.ts`, coverage, the oidc package, the ID and T-C4 part greps) | exit 0 |
| `test/checkpoints.test.ts` | 32 passed |
| `npm run test:coverage` | 86 files, **3,835 tests**, **99.86% statements (12,097 / 12,113)**. The 16 uncovered statements all predate this plan (checked with `git blame` against 02df001); three are in files it touched (`serve.ts`'s store-close catch, two in `file-store.ts`). `checkpoint.ts`, `drain.ts` and `file-sink.ts` are at 100%; `tool.ts`'s one unreachable guard is marked `v8 ignore` with its reason |
| oidc `test:coverage` | 5 files, 416 passed, 100% (581 / 581), unchanged |
| `npm run check:invisible` | 502 files clean; a code-point scan of every touched file finds no raw invisible character (one raw BOM in a test string was caught before committing and written as `\ufeff`) |
| `npm run typecheck:test`, `cmp README.md docs/docs.md` | pass, equal |
| `npm run test:multi` | 2 files, 6 passed, 1 skipped (the 32 MiB ext4 volume, absent locally) |
| `npx tsx test/harness/ph2-timing.ts` | **PASS** (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0; not judged (quick run). Gp′ − B1′ N=1 0.579 ms, N=32 22.0 ms; G0′ − B1′ N=1 0.266 ms, N=32 2.58 ms (the first run: 0.205 / 22.2 and 0.200 / 1.30) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| Privacy grep (tracked files, new files, commit messages); absolute local paths | no hits |

Also on the committed tree **without** those two files: typecheck, test typecheck, and `test/checkpoints.test.ts` with `test/cli-mcpack.test.ts` (151 tests at that point) pass.

## Per-call cost (A/B against the base)

**On a call's path** nothing new waits. Checkpoints are appended by the drain after acknowledgements, on timers, and at shutdown. At startup the store is read once (before the journal's write lock), and the extend step runs before serving. A gated call's code path is unchanged.

**Off the call's path**, on the same event loop and disk, there are two costs. With the default file sink, each checkpoint is one `open`, a read of at most 64 KiB, one append and one `fsync` of `checkpoints.jsonl`, at most once per `checkpointIntervalMs` (5 s by default), and only after new acknowledged evidence. A conflict while serving (only with several writers) costs a full read of the journal.

**Through the file store**, with 19-09's scratch method extended (not committed: a script under the OS temp directory). One deployment uses the default file sink; one person makes plan-gated `bench_noop` calls (Gp′'s rule) and no-plan `ping` calls. Each class gets 1,000 sequential calls, then 100 bursts of 32, after 50 warm-up calls of each. The base is `feat/19-sealed-journal` at 6a2d966, a `git archive` sharing this worktree's `node_modules`; the branch is this merged tree. Runs alternate (base first in 5 pairs, branch first in 4); the base appends no checkpoints and the branch 4–5 per run. Times are ms, medians over the runs, with the p99 range in brackets:

| Run | plan N=1 p50 / p99 | plan N=32 p50 / p99 | no plan N=1 p50 / p99 | no plan N=32 p50 / p99 | `flushP99Ms` |
|---|---|---|---|---|---|
| base, 9 runs | 5.53 / 8.89 [8.83–15.59] | 21.19 / 28.19 [26.45–32.79] | 5.51 / 8.87 [7.98–9.86] | 10.07 / 14.08 [13.57–15.70] | 10.04 |
| branch, 9 runs | 5.53 / 9.04 [8.82–10.05] | 21.28 / 27.41 [26.01–29.61] | 5.51 / 8.79 [8.71–9.06] | 10.04 / 16.04 [12.73–20.00] | 9.66 |
| base, `checkpointIntervalMs` 1,000, 3 runs | 5.54 / 8.83 | 21.23 / 29.73 | 5.51 / 8.73 | 10.03 / 14.07 | 9.31 |
| branch, 1,000 ms (16 checkpoints a run), 3 runs | 5.54 / 9.88 | 21.66 / 27.55 | 5.51 / 8.93 | 10.02 / 13.93 | 9.63 |

- **p50s are unchanged** in every class.
- **Plan-gated p99, the board's tight line, shows no change at N=32** (median 28.19 base, 27.41 branch). At N=1 it is +0.15 ms at the default interval, and +1 ms at the 1 s minimum in 2 of 3 pairs.
- **No-plan N=32 p99 is +2 ms by median at the default interval** (14.08 → 16.04), and 5 of the 9 branch runs are above the base's highest. A likely cause: one checkpoint `fsync` meeting one burst's group commit slows that burst, and one burst of 32 is exactly 1% of these samples. It doesn't show at 1 s, with four times as many appends (14.07 → 13.93, 3 pairs), so I report it as a possible small effect, not a clear one. If 19-16's judged run sees it, the checkpoint append could follow the drain's own once-a-second sink write instead of its own timer, so the two `fsync`s don't meet the journal's group commit separately.
- `flushP99Ms` (the journal's own flush) doesn't rise.

**The quick harness** (`latency-v2 --gated --quick`) uses the test memory store and no journal, so checkpoints are outside it; its numbers are in "Gates".

## Deviations and choices for the CTO

1. **A "declared" store** is one the operator configured (`config.evidence.sink.checkpoints`). Only a declared store that is empty for a non-empty journal needs the one-time confirmation (ADR-001 §4.8 check 4; the plan's "a declared store"). The default file sink's local store is implicit and no alarm: when empty, it starts anchoring the journal as it is. Every checkpoint-capable sink, the default included, is still read and compared at every start (the plan's must-have).
2. **The confirmation is `config.evidence.enableCheckpointsAtSeq: <the journal's last seq>`**, a new key (§6.1, board-visible). Bound to the last seq the refusal prints, it confirms only the journal as it was shown (like `--discard-digest`). A value left in the configuration confirms nothing later, so a store reset later is refused again; that is the plan's "one-time". The state record `mcpack/checkpoints-enabled` records the confirmation. It is written before the extend step, so a start that fails after it moves the last seq, and the next refusal prints the new one (documented).
3. **Where the option is read.** `src/evidence/sink.ts` (`readEvidenceConfig`) isn't in `files_modified`, and 19-09's tests pin its unknown-key message. So `serve.ts` takes the key out through the checkpoint module before `readEvidenceConfig` reads §6.1's keys. Consequence: `readEvidenceConfig`'s unknown-key message doesn't list `enableCheckpointsAtSeq`. **CTO: reading it in `serve.ts` is fine.** The public type is in `src/types.ts` (`a844809`, approved).
4. **The startup order.**
   - The store is read **before** the file store takes its write lock, so a slow store never holds the lock other copies need (up to 10 s).
   - The compare runs **inside** `open`, after recovery and before the startup batch, so a refused journal gets no `writer` record (ADR-001 §4.5: "the file is left untouched"; a torn-tail repair, which is recovery's, still happens first).
   - The extend runs after `open` and before the drain.
5. **Startup re-sends checkpoint records only** (a first checkpoint, a switch, a restatement), not "its current head" (ADR-001 §4.5 step 3 lists that too). Routine checkpoints name acknowledged evidence, so the sink holds the record a checkpoint names (T-C6). The drain anchors the head within one interval of the next acknowledgement, which includes evidence left unacknowledged before a restart.
6. **A routine checkpoint is at the last acknowledged evidence record**: `seq` is its seq, and `head` and `evidenceHead` are its hash. `policyHash` is that record's (so a verifier can check it against the sink); `setting` is the active one.
7. **Timeouts.** Startup's read and appends get the fixed 10 s (§11.1); the drain's appends and reads get `sinkTimeoutMs` (§6.1: "a sink write or checkpoint call").
8. **§8's checkpoint fields are this copy's**, as `lastAckAt` is. `checkpoints` counts the checkpoints it appended (startup's included). `checkpointFailures` counts appends that failed, timed out or met a conflict. `lastCheckpointSeq` is the seq of the last one it appended, null until it appends one (and with a sink without checkpoints).
9. **Conflicts.** Startup accepts 3, each followed by a full comparison, then refuses. While serving, a conflict whose new latest matches is adopted; one that doesn't (or a store that lost its history) stops this copy's appends and is logged once. A running gate can't refuse, so the next start does. At a clean shutdown the checkpointer makes a second attempt, so a conflict it adopts doesn't lose the shutdown checkpoint (`225061e`).
10. **New messages** beyond §11.1's two (kept word for word): the read failed; not a checkpoint; another deployment's; evidence behind; rewritten (journal or evidence record); another setting; before the journal's first record; the empty declared store; a confirmation for another seq; a store that keeps changing or went back; an append that wasn't acknowledged; diverged while serving. [DOCUMENTED], in `docs/evidence.md`.
11. **`accept-truncation` and the "behind" refusal** (19-10's carry, deviation 10). §11.1's signed text ended "…or accept the gap with mcpack journal accept-truncation". The journal isn't damaged in that case, so there is nothing to cut, and the offline tool can't read a remote store's checkpoint to name the gap. `accept-truncation` is unchanged. I offered two options: (a) reword the second option to the path that works, or (b) add `accept-truncation --checkpoints <file>` writing a `gap` that names the lost stretch, with the gate accepting a latest that gap covers. **CTO decision 1: (a).** The refusal keeps its facts (the journal's last seq, the store's latest checkpoint seq, the cause) and now reads:

    ```
    MCPack: the journal ends at seq 1200, but the checkpoint store's latest checkpoint is seq 1342: an acknowledged tail was lost or an older journal was restored. Restore a backup taken after seq 1342. If the loss is accepted instead, start the store's history again: give the deployment an empty checkpoint store (for the default file sink, move evidence/checkpoints.jsonl in the journal directory aside) and, for a store you configured, confirm once with config.evidence.enableCheckpointsAtSeq. See docs/evidence.md.
    ```

    A **[DOCUMENTED] wording change to §11.1, for the board's 19-18 review** (`49decdf`). `docs/evidence.md` and T-C4 (a)'s pinned text follow it.
12. **The local store across processes.** The file sink serializes calls within a process, but its check-then-append isn't atomic across processes. Two copies appending to one `checkpoints.jsonl` at once can fork it, and `verify --checkpoints` then reports the line that doesn't extend the one before. This is documented in the module comment and carried to 19-12 (the drain becomes a single duty).
13. **`checkpoints.jsonl` grows** by about 600 bytes per append, at most one per interval: up to about 10 MB a day under continuous load at 5 s. The gate's own cost doesn't grow (only the tail is read), and `verify` streams the file and keeps only checkpoints that overlap the journal. There is no rotation yet (carry).
14. **Compaction cases** are 19-15's (T-C4 (d), T-C6, the kept file). For now, a latest checkpoint before the journal's first record refuses startup (`checkpointBeforeJournal`), failing closed; `verify` counts such checkpoints as not compared.
15. **ADR-001 §4.8 check 4's `location: 'remote'` requirement** (the tamper alarm as a declared basis) isn't enforced here: it belongs with Phase 21's separate-user check. Here both locations are read and compared, and the docs say a local store is no alarm.
16. **Strict validation of `latest`'s answer** (exact fields): a future store adding an optional field would be refused by this version. Revisit if the `Checkpoint` type gains fields in a minor release.
17. **No ADR was edited** (D-19-37).

## ADR change-log items (D-19-37: no ADR edited)

Numbering continues after 62, the highest so far (19-09's 53–62; 19-11's 53–57 and 19-07/19-10's 44–49 also clash and are renumbered at 19-18).

- **63. ADR-001 §4.5 "Checking against the checkpoint store", as built.** The read comes before the journal's write lock is taken (10 s). The compare runs inside recovery's open, before this copy's startup batch, so a refused journal is left as recovery left it. The extend runs after open and before the drain. Startup re-sends the `checkpoint` records after the latest's seq, not its current head. A conflict is followed by a read and a full comparison, at most 3 times.
- **64. ADR-001 §4.4 "Checkpoints anchor both chains", as built.** A routine checkpoint names the last acknowledged evidence record (`head` = `evidenceHead`, its `policyHash`), at most once per interval (the first at once), plus one at a clean shutdown. A failed append is retried as the same checkpoint. A conflict while serving is compared, then adopted or logged, and appends stop.
- **65. ADR-001 §4.8 check 4 / ADR-004 decision 7, the empty store.** "Declared" means configured (`evidence.sink.checkpoints`); the default file sink's local store isn't. The confirmation is `config.evidence.enableCheckpointsAtSeq`, bound to the journal's last seq, and is recorded as `mcpack/checkpoints-enabled` `{ v, seq, evidenceSeq, ts }` [INTERNAL].
- **66. ADR-004 `Checkpoint`/`CheckpointStore`, as built.** The digest is the canonical JSON hashed with `setting.alg`. The store's answer is validated (exact fields, a SHA-384 policy hash, `evidenceSeq` ≤ `seq`), and a checkpoint naming another deployment refuses startup.
- **67. 19-FORMAT-DRAFT §6.1:** the new key `evidence.enableCheckpointsAtSeq` (board-visible).
- **68. 19-FORMAT-DRAFT §6.3 `checkpoints.jsonl`** [DOCUMENTED]: canonical lines in append order, each extending the one before; blank lines skipped; a last line without `\n` ignored, then cut.
- **69. 19-FORMAT-DRAFT §9 `journal verify --checkpoints`:** the text lines and the additive `--json` key `checkpoints` (`file`, `count`, `seq`, `notCompared`, `tornLine`, `divergence`) [PUBLIC, STABLE]; exit 3 on a divergence or an invalid file, 4 when it is missing.
- **70. 19-FORMAT-DRAFT §8:** `checkpoints`, `checkpointFailures` and `lastCheckpointSeq` are this copy's (as `lastAckAt`).
- **71. 19-FORMAT-DRAFT §11.1:** the checkpoint messages of deviation 10, and the "behind the checkpoint store" text reworded (CTO decision 1, a [DOCUMENTED] wording change for the board's 19-18 review). The facts are kept; the second option, `mcpack journal accept-truncation` (which can't act on a journal that isn't damaged), becomes an empty checkpoint store plus, for a configured store, the one-time `enableCheckpointsAtSeq` confirmation (deviation 11).

## Public API changes

- **New config key** `config.evidence.enableCheckpointsAtSeq?: number`, with its public type in `EvidenceConfig` (`a844809`). **A board-visible addition:** a new optional public config key, allowed under §6's stability rule (new optional fields in a minor release); the CTO puts it on the board's 19-18 list (decision 3).
- **New CLI flag** `mcpack journal verify --checkpoints <file>`, with the additive `--json` key `checkpoints`.
- **Behaviour.** With a journal, every start reads the sink's checkpoint store and compares it with the journal, and the default file sink now writes `<journal.dir>/evidence/checkpoints.jsonl`. `metrics().evidence`'s checkpoint fields are live. New startup refusals (deviation 10).
- **No new exports** from `src/index.ts`. Internal only: `src/evidence/checkpoint.ts` (all of it), `StartupCheck`, `ENABLE_CHECKPOINTS_NEEDS_STORE`, `EvidenceIo.checkpointTimer`, `JOURNAL_VERIFY_CHECKPOINTS_JSON_KEYS`.

## CTO review (2026-12-09)

**Decisions:**
1. **Reword the "behind the checkpoint store" refusal** (§11's rule: the words may improve, no fact may be dropped). Done in `49decdf` and `b5f86c3`. The journal's last seq, the store's latest checkpoint seq and the cause are kept, and the unusable `accept-truncation` advice became the paths that work: restore a backup taken after the checkpoint's seq; or, if the loss is accepted, an empty checkpoint store (for the default file sink, `evidence/checkpoints.jsonl` moved aside) and, for a configured store, the `enableCheckpointsAtSeq` confirmation. `docs/evidence.md` ("Recovering from a refusal" and the messages table) and T-C4 (a)'s pinned text follow. Recorded as a [DOCUMENTED] wording change for the board's 19-18 review (deviation 11, item 71).
2. **Approved: the two files outside `files_modified`**, committed as one commit (`a844809`): `src/types.ts` (the public `EvidenceConfig.enableCheckpointsAtSeq?: number`) and `docs/journal.md` (`journal verify`'s `--checkpoints` row and exit code 3's checkpoint divergence). Reading the key in `serve.ts` is fine (deviation 3).
3. **`config.evidence.enableCheckpointsAtSeq` is a board-visible addition:** a new optional public config key, allowed under §6's stability rule. The CTO puts it on the board's 19-18 list.
4. **Carry items accepted:** the multi-process safety of `checkpoints.jsonl` to 19-12, its rotation to later, and compaction and switch ordering to 19-15.

**Follow-ups:**
- The scratch A/B directory (the script, its logs and the base tree) was deleted; nothing from it is tracked, and the summary names no local path.
- **A raw BOM in this summary's first version (`99da6b7`).** My note about escaping a BOM in a test string was written with a raw U+FEFF, because the script that wrote the summary turned the escape into the character. The pre-commit `check:invisible` didn't see it: it scans tracked files, and the summary was untracked when the check ran. It surfaced after the CTO-review commits, through a check whose exit code I had piped away; the next run, its exit code checked directly, is clean. It is fixed forward in this commit (the character is now written as text). Nothing was pushed. I didn't rewrite history to drop it from `99da6b7`, because that means rebuilding the three commits after it; I'll do it if the CTO wants a clean history.
- **The gates were re-run**, every command joined with `&&`, on the reviewed tree:

  On `a844809` with this summary's edits (Node 22.23.3; run after the CTO's judged-run marker was removed, at 13:55Z): **exit 0**.
  - the plan's verify command, whole: exit 0 (`test/checkpoints.test.ts` 32 passed);
  - `npm run test:coverage`: 86 files, **3,835 tests**, **99.86% statements (12,097 / 12,113)**, the same 16 pre-existing uncovered statements;
  - oidc `test:coverage`: 5 files, 416 passed, 100% (581 / 581);
  - `npm run check:invisible`: 503 files clean; `npm run typecheck:test`; `cmp README.md docs/docs.md`: equal;
  - `npm run test:multi`: 2 files, 6 passed, 1 skipped (the ext4 volume, absent locally);
  - `ph2-timing`: **PASS**; `latency-v2 --gated --quick`: exit 0, not judged (Gp′ − B1′ N=1 0.383 ms, N=32 22.0 ms; G0′ − B1′ N=1 0.194 ms, N=32 1.79 ms);
  - `rc18-self-check`: 90 passed, 0 failed;
  - privacy grep (tracked files and every commit message since 02df001) and absolute local paths: no hits.

## Carry items

- **19-12 (duties):** the checkpointer is per copy and goes with the drain duty (its appends fenced by the duty's epoch). The local store's check-then-append isn't atomic across processes (deviation 12). Each copy's startup extend is fine: it is a compare-and-append.
- **19-14 (shares `src/journal/file-store.ts`):** `FileStoreOptions.startupCheck`, and its two `observe` calls (recovery's `onBatch`, the startup batch's `done`) plus one `verify` call before the startup batch.
- **19-15 (compaction, switches):**
  - The restatement is re-sent by the extend step as written. Comparing against the kept file when the latest is before the journal's first record replaces today's refusal (`checkpointBeforeJournal`). T-C4 (d) and T-C6 remain.
  - ADR-004 decision 9's "nothing written between the announcement and the acknowledgement": today this copy's `writer` record goes in the startup batch before the extend step appends. A switch written at startup must be appended (and acknowledged) before the writer record, or the rule restated.
  - Retired content keys: T-C4 (e) uses a principal-key switch for now.
- **19-16 (latency):** the per-call numbers below. The quick harness has no journal, so checkpoints are outside it; the scratch method is described.
- **19-18:**
  - CHANGELOG upgrade notes: checkpoints at startup, `checkpoints.jsonl`, `enableCheckpointsAtSeq`, the new refusals, `verify --checkpoints`;
  - the change-log renumbering;
  - rotation or retention for `checkpoints.jsonl` (deviation 13).
- **The board (19-18 list):** the reworded "behind" refusal (CTO decision 1) and the new key `enableCheckpointsAtSeq` (decision 3).
