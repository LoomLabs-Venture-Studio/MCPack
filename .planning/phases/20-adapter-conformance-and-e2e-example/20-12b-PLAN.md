---
phase: 20-adapter-conformance-and-e2e-example
plan: 12b
type: execute
wave: 3
depends_on: [20-09a, 20-09b, 20-12a]
files_modified:
  - src/keys/init.ts
  - src/journal/tool.ts
  - src/evidence/file-sink-reader.ts
  - src/evidence/file-sink.ts
  - src/index.ts
  - CHANGELOG.md
  - docs/journal.md
  - docs/evidence.md
  - test/keys.test.ts
  - test/cli-mcpack.test.ts
  - test/evidence-sink.test.ts
  - test/fixtures/conformance/check-sink.mjs
  - test/conformance-sink.test.ts
autonomous: true
board_checkpoint: "Stop if the key file's shape, the key IDs, the file mode, the output or the exit codes of draft §5.3, or readFileSinkRecords' signature and rules of §5.4, can't be built as signed; or if keys init would need a runtime dependency."
requirements:
  - REQ-v2-e2e-example
  - REQ-v2-conformance-suite
must_haves:
  truths:
    - "mcpack keys init <file> [--json] writes the five purposes with IDs r1, s1, c1, w1, p1 and 32 random bytes each, by exclusive create with mode 0600 then fchmod, syncs the file and its directory, prints key IDs only, never overwrites (§5.3)"
    - "Exit codes 0, 1 (exists, or Windows), 2, 4; fileKeyProvider accepts the file as written"
    - "readFileSinkRecords(dir, { afterEvidenceSeq? }) reads evidence-<16 digits>.jsonl in name order, drops only the newest file's torn last line, rejects other bad lines naming file and line number only, rejects a missing dir, gives [] for a directory without evidence files, keeps a record without a numeric evidenceSeq (§5.4)"
    - "§3.5's check-sink.mjs runs with plain node against the built package and exits 1, with S3 in notChecked and every other check passing"
---

<objective>
Q3's C and E (research findings C and E): a key file without hand-written JSON, and the sink's records without globbing. Then §3.5's sink script, which needs both the suite (20-09a) and the reader. Builds the signed draft (f011bf3) §5.3, §5.4 and §3.5 (the sink script).

The outline's 20-12 is split here and in 20-12a (pins).
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§5.3, §5.4, §3.5)
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-FORMAT-DRAFT.md (§4 the key file; §9 exit codes)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-09a-SUMMARY.md
@.planning/phases/20-adapter-conformance-and-e2e-example/20-12a-SUMMARY.md (the parser changes)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-12b): ...` / `test(20-12b): ...`.

**Timeouts.** No timing tests here.

**Test first.** Commit failing first: the key file `keys init` writes is loaded by `fileKeyProvider` and starts a deployment; the reader drops a torn last line and rejects a torn middle line.

**Latency.** Nothing here is on the call path.

**Merge order.**
- `src/journal/tool.ts`: after 20-12a.
- `src/index.ts`: after 20-12a, before 20-14b.
- `src/evidence/file-sink.ts`: after 20-09b; this plan only exports the file-name pattern from it (the reader lives in its own file).

Rebase on the phase branch after 20-09b and 20-12a merge.
</context>

<tasks>

<task type="auto">
  <name>Task 1: mcpack keys init</name>
  <files>src/keys/init.ts, src/journal/tool.ts, CHANGELOG.md, docs/journal.md, test/keys.test.ts, test/cli-mcpack.test.ts</files>
  <read_first>
    - Draft §5.3
    - `src/keys/provider.ts` (`KEY_PURPOSES`, `KEY_BYTES`), `src/keys/file-provider.ts:30-70` (what it accepts: mode, owner, type)
    - `src/journal/tool.ts:98` (`MCPACK_EXIT`), the usage text, `COMMANDS`/`GROUPS` and the parser (after 20-12a)
    - `src/approver/cli.ts:346-348` (exit 1 on Windows)
  </read_first>
  <action>
    1. `src/keys/init.ts`: build the file (each purpose `{ "active": { "id", "key" }, "retired": [] }`, 32 bytes from `node:crypto`'s `randomBytes`, base64url) and write it: `open` with `O_CREAT | O_EXCL | O_WRONLY` and mode 0600, `fchmod` 0600, write, `fsync` the file, close, `fsync` the directory. The parent directory must exist. An existing file is never touched. On Windows, refuse with the POSIX-only message.
    2. Register `keys init` (operand: key file; option `--json`) and the `keys` group in `tool.ts`'s usage.
    3. Output exactly as §5.3: plain `wrote <file> (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1`; `--json` `{ "file", "keyIds" }`. Never a key.
    4. Exit codes: 0 written; 1 exists or Windows; 2 usage; 4 I/O (including a missing parent directory).
    5. `docs/journal.md`: the command, beside where keys are described; CHANGELOG: additive.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/keys.test.ts test/cli-mcpack.test.ts test/startup-keys.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - The written file's mode is 0600 under `umask 000` and `umask 077`; `fileKeyProvider` loads it; a deployment starts with it.
    - Two runs give different keys; the same file run twice: exit 1, the file unchanged (compare bytes).
    - stdout and stderr contain none of the five keys (check each).
    - Exit 4 for a missing parent directory; exit 1 on `win32` (environment injected).
  </acceptance_criteria>
  <done>An operator can create a deployment's key file with one command.</done>
</task>

<task type="auto">
  <name>Task 2: readFileSinkRecords, and the §3.5 sink script</name>
  <files>src/evidence/file-sink-reader.ts, src/evidence/file-sink.ts, src/index.ts, docs/evidence.md, test/evidence-sink.test.ts, test/fixtures/conformance/check-sink.mjs, test/conformance-sink.test.ts</files>
  <read_first>
    - Draft §5.4 and §3.5
    - `src/evidence/file-sink.ts:61-71` (file names), `:170-200` (how the sink finds its newest file and handles a torn tail)
    - `src/evidence/verify.ts:115` (`verifyEvidenceChain` takes `Iterable<unknown>`)
    - 20-05b's `test/fixtures/conformance/check-engine.mjs` and its test (the pattern: run with `process.execPath`, fail with "run npm run build first" when `dist/` is stale)
  </read_first>
  <action>
    1. Export the evidence file-name pattern from `file-sink.ts` (no other change there).
    2. `readFileSinkRecords(dir, options?)` in `src/evidence/file-sink-reader.ts`, exactly as §5.4: name order; one parsed record per line; only the newest file's final line without `\n` is dropped; any other line that isn't a JSON object rejects with `MCPack: …` naming the file and line number, never the contents; a missing `dir` rejects; no evidence files gives `[]`; `afterEvidenceSeq` a whole number from 0, else reject; drop records whose numeric `evidenceSeq` is at or below it; keep records without a numeric one. Export it from `src/index.ts`. `docs/evidence.md`: the reader, and that it reads the whole directory into memory.
    3. `test/fixtures/conformance/check-sink.mjs`: §3.5's script, word for word apart from comments. Its test runs it with `process.execPath` against the built package and asserts exit 1, S3 in `notChecked`, and every other check `pass`.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/evidence-sink.test.ts test/conformance-sink.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Records written by `fileEvidenceSink` through several files read back in order and pass `verifyEvidenceChain`.
    - A torn last line of the newest file is dropped; a torn last line of an older file, and a non-object line anywhere, reject naming file and line; a sentinel on the bad line isn't in the message.
    - `afterEvidenceSeq`: `-1`, `1.5` and `'3'` reject; `0` keeps all.
    - The script test passes.
  </acceptance_criteria>
  <done>A sink's records can be read with one call, and §3.5's script works as written.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-12b-01 | Info disclosure | A key printed to a terminal or CI log | mitigate | Key IDs only; tests check both streams |
| T-20-12b-02 | Info disclosure | The key file readable by others between create and chmod | mitigate | Exclusive create with mode 0600, then `fchmod` |
| T-20-12b-03 | Tampering | An existing key file overwritten, losing the keys sealed data needs | mitigate | `O_EXCL`; never overwrites |
| T-20-12b-04 | Info disclosure | A reader error echoes a record's contents | mitigate | File and line number only |
</threat_model>

<success_criteria>
Q3's C and E are built; §3.5's sink script runs as signed. The example (20-13a) uses both.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-12b-SUMMARY.md`.
</output>
