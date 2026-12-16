---
phase: 21-response-hook-and-watch-only-mode
plan: 02
type: execute
wave: 1
depends_on: []
files_modified:
  - src/journal/format.ts
  - src/journal/recover.ts
  - src/journal/catch-up.ts
  - src/journal/file-store.ts
  - src/journal/tool.ts
  - test/support/journal-builder.ts
  - test/support/prior-build.ts
  - test/journal-format.test.ts
  - test/journal-recovery.test.ts
  - test/catch-up.test.ts
  - test/cli-mcpack.test.ts
  - test/multi-copy/format2.multi.ts
  - .github/workflows/ci.yml
  - test/support/copy-runner.ts
  - test/support/journal-process.ts
  - src/journal/compaction.ts
  - src/journal/switch.ts
autonomous: true
board_checkpoint: "None expected. Stop if the format-2 change needs anything but the version number (the draft says nothing else in the batch changes, BATCH_MAGIC included), or if the CI checkout depth change in journal-multi is refused."
requirements:
  []
must_haves:
  truths:
    - "Every batch a 21A copy writes, snapshots and compaction output included, is journal format 2; 21A reads formats 1 and 2; BATCH_MAGIC and everything else in the batch is unchanged (§4, A-26)"
    - "A batch whose format is above 2 is never damage and never a truncation: startup, `mcpack journal verify` and `mcpack journal accept-truncation` refuse it with the newer-version text, the file untouched, no discard list or digest (§4, CTO round 4, round 5)"
    - "A copy built from Phase 20's `main` (a58cc87) refuses a format-2 journal at startup with the file untouched, and fails at its next write after a format-2 batch (§4; B-21A-5)"
    - "A Phase 20 journal (format 1) is read, appended to in format 2 and verifies"
---
<objective>
Journal format 2 and the refusal of a newer format. The numbering is the first thing every other 21A batch depends on: the legacy pass (21A-16b), the fence (21A-04) and every record change write format 2, so a pre-21A copy can never write after them.

Implements §4's "Journal format 2: no pre-21A copy writes after the pass" bullet in full (including "a newer format is never offered as a truncation" and round 5's `verify` and `accept-truncation` refusals), and B-21A-5's journal half. The writer record's `enforcement` field is 21A-10's; the legacy pass is 21A-16b's.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-02): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-02-journal-format-2` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/journal/format.ts (:43 `FORMAT_VERSION`, :700 the read check, :794 the writer, :338-352 `WRITER_KEYS`), `src/journal/recover.ts` (:307-330 `damagedJournalMessage`, :313-320, :519, :540, :567-577, :687-701), `src/journal/catch-up.ts` (:174-211, :218-238, :281), `src/journal/tool.ts` (:985-989, :1255-1273)

**The CI checkout.** The MODE test that runs a pre-21A copy needs Phase 20's code. `test/support/prior-build.ts` extracts a58cc87 with `git archive` into a scratch directory, links the main checkout's `node_modules`, builds with `tsc` and returns the `dist/` path. The test lives in `test/multi-copy/` (the `journal-multi` job, outside coverage). That job needs `fetch-depth: 0` so the object exists; the helper skips with a clear message when the object is missing locally and fails in CI (the CTO accepted this in the outline's questions).
</context>

<tasks>

<task type="auto">
  <name>Task 1: Write format 2, read 1 and 2, refuse above</name>
  <files>src/journal/format.ts, src/journal/catch-up.ts, src/journal/recover.ts, test/support/journal-builder.ts, test/journal-format.test.ts, test/catch-up.test.ts, test/journal-recovery.test.ts</files>
  <read_first>
    - Draft §4, the format-2 bullet, completely (it carries the message texts and the known limit about unlocked reads)
    - `src/journal/format.ts` `FORMAT_VERSION`, the header decode, the writer's encode; `src/journal/recover.ts` where format is checked and where damage and a torn tail are told apart
    - Every test and fixture that pins format-1 bytes (`grep -rn "FORMAT_VERSION\|format: 1\|formatVersion" test src`)
  </read_first>
  <action>
    1. `FORMAT_VERSION` becomes 2 for writing; add `READ_FORMATS = [1, 2]`. The header's version byte is the only change; magic, checksum and layout stay (§4). Compaction's output (snapshots) is written format 2 as well.
    2. A header whose format is above 2 decodes as a distinct result (a newer format), not as damage and not as a torn tail. Recovery returns it as its own outcome. Startup refuses with exactly: `MCPack: the journal was written by a newer version of MCPack (format <n>); this version reads formats 1 and 2. Upgrade this copy or stop it.` It offers neither option of `damagedJournalMessage` and doesn't truncate.
    3. The locked catch-up (the one before every write) fails the copy on a newer format, as it fails on damage today. The unlocked reads' silent stop at a header they can't decode (`catch-up.ts:281`) stays: it is the known limit the draft assigns to Phase 22. Record it in a code comment naming Phase 22, and don't fix it.
    4. Update `test/support/journal-builder.ts` and every fixture that writes format 1 so tests that build journals write what the code writes. Keep one fixture of a real format-1 journal (built from the Phase 20 shape) for the read-1 test.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/journal-format.test.ts test/journal-recovery.test.ts test/catch-up.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - Tests, each failing before: a batch written by the current writer has format byte 2, snapshots included; a format-1 journal reads, takes an appended format-2 batch and `journal verify` passes over both; a format-3 batch after format-2 batches refuses startup with the exact text, the file's bytes and mtime unchanged, and no truncation offered; the same for a format-3 batch first; a torn tail (not a newer format) still recovers as today.
    - The locked catch-up on a format-3 batch fails the copy and writes nothing.
    - The comment naming Phase 22's unlocked-read refusal exists; no behaviour change there.
  </acceptance_criteria>
  <done>Format 2 is what is written, 1 and 2 are read, and above 2 is a version refusal.</done>
</task>

<task type="auto">
  <name>Task 2: `journal verify` and `accept-truncation` refuse a newer format; the pre-21A copy tests</name>
  <files>src/journal/tool.ts, test/cli-mcpack.test.ts, test/support/prior-build.ts, test/multi-copy/format2.multi.ts, .github/workflows/ci.yml</files>
  <read_first>
    - Draft §4 (round 5 sentence beginning "Everywhere the journal is opened"), §1.11 MODE ("a pre-21A copy over format 2")
    - `src/journal/tool.ts` :985-989 (damage and option lines), :1255-1273 (`accept-truncation`)
    - `.github/workflows/ci.yml` `journal-multi` checkout step
  </read_first>
  <action>
    1. `mcpack journal verify`: for a newer format, print the same text as startup in place of the damage and option lines, name no discard digest, exit 3 (`MCPACK_EXIT.invalid`, `src/journal/tool.ts:116`: what a damaged journal gets today at `:1021`; a newer format is a journal this build can't show intact). `--json` carries the same text under the field that carries the damage text today, and no `damage`, `discard` or `discardDigest` fields (CTO answer 6: an existing exit code, no new one; plan check M21).
    2. `mcpack journal accept-truncation`: refuse with the same text, write nothing, name no digest, exit 1 (`MCPACK_EXIT.refused`, as every refusal of that command).
    2b. Every other caller of `inspectJournal`/`recover` handles the newer-format outcome as a non-ok report (plan check M21): `clock-reset` (`tool.ts:1354` checks only `report.damage !== null`, so a format-3 file would otherwise get a format-2 batch appended) refuses with exit 1 and writes nothing; `restore` refuses a newer-format backup (`tool.ts:1185`); `checkBeforeJournal` (`compaction.ts:861`) and the switch (`switch.ts:75`) refuse with the same text. A test per caller.
    3. `test/support/prior-build.ts`: extract a58cc87 (`git archive`), link `node_modules`, run `tsc`, return the built `dist/` path; cache under the OS temp directory by commit; skip locally when the object is absent, fail in CI (`process.env.CI`). `test/support/copy-runner.ts:60` and `test/support/journal-process.ts:34` hard-code `DIST` as this repo's `dist/`: `CopyDeployment.start` takes an optional `dist` (a `pathToFileURL` of the prior build), and the Phase 20 child gets the old-shape configuration (a58cc87 accepts `mode: 'enforce'`; 21A refuses `config.mode`), which 21A-09a's migration of `copy-runner.ts` must keep for the prior-build child (plan check M21).
    4. `test/multi-copy/format2.multi.ts`: (a) a Phase 20 copy started on a 21A-written journal refuses, naming format 2, the file unchanged (no truncation offered when the first batch is format 2; an empty discard list when format 2 follows format 1); (b) a Phase 20 copy paused while a 21A copy writes and, in a second run, compacts, then resumed: fails at its first write and writes nothing after a format-2 batch. (The "no `v: 1` hold or plan after the legacy pass" half is 21A-16b's, which reuses this helper.)
    5. `ci.yml`: `fetch-depth: 0` on the `journal-multi` job's checkout only. Do not touch other jobs.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/cli-mcpack.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - `verify` on a format-3 file prints the newer-version text, no discard list, no digest, no `accept-truncation` command; `accept-truncation` refuses and the file's bytes are unchanged.
    - Both multi-copy scenarios pass on a machine with the object, and fail loudly (not skip) when `CI=true` and the object is missing.
    - `journal-multi`'s only workflow change is the checkout depth.
    - Exit codes are asserted in `test/cli-mcpack.test.ts`: `verify` on a format-3 file exits 3 with the text on stderr and no discard list, digest or `accept-truncation` command; `accept-truncation` exits 1 and the file's bytes are unchanged; `clock-reset` exits 1 and writes nothing; `restore` of a format-3 backup refuses (plan check M21).
    - With `CI=true` and the a58cc87 object missing, a test of the helper itself asserts that it throws (fails loudly) rather than skips; `legacy.multi.ts` of 21A-16b builds its Phase 20 journals (including one with a key switch configured) from this helper (plan check m31).
  </acceptance_criteria>
  <done>Every way of opening a journal refuses a newer format the same way, and a pre-21A copy can't write after a 21A batch.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-02-01 | Tampering | A pre-21A copy resumes writing after a 21A copy's batches and reinstates `v: 1` state | mitigate | Format 2 refused at its startup and at its locked catch-up (Task 1, Task 2) |
| T-21A-02-02 | Tampering | An operator accepts a truncation that discards a newer MCPack's whole journal | mitigate | A newer format is never offered as a truncation, in startup, `verify` and `accept-truncation` |
| T-21A-02-03 | Repudiation | A stale unlocked read serves old state after a newer batch | accept | Known limit, Phase 22 before the 2.0 release (STATE.md carry); nothing is decided without a commit |
</threat_model>

<success_criteria>
§4's format-2 text is built and tested at the store, the CLI and across two builds.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-02-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
