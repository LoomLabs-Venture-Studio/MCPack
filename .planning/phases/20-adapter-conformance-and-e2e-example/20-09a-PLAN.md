---
phase: 20-adapter-conformance-and-e2e-example
plan: 09a
type: execute
wave: 3
depends_on: [20-05b]
files_modified:
  - src/conformance/records.ts
  - src/conformance/stand-in.ts
  - src/conformance/sink.ts
  - src/conformance/index.ts
  - src/evidence/file-sink.ts
  - test/support/journal-builder.ts
  - test/support/broken-sinks.ts
  - test/conformance-sink.test.ts
autonomous: true
board_checkpoint: "Stop if a signed export, option, check, level or the meaning of ok (draft §3.2–§3.4) would change; if the reference file sink can't pass a required check without changing a signed format; or if the suite needs a runtime dependency."
requirements:
  - REQ-v2-conformance-suite
must_haves:
  truths:
    - "sampleEvidenceRecords gives valid records chained on both chains with real hashes, from the generator D-20-06 moves into src/ (§3.2)"
    - "checkEvidenceSink runs I1–I5, O1–O3, S1–S3 and B1–B2 as §3.4 defines them; B1 runs core's real drain and buffer over an in-memory journal stand-in"
    - "readBack is required; without fault, S3 is in notChecked and ok is false (§3.2, open item 2)"
    - "The reference file sink, with a fault hook through its internal I/O seam, reports ok: true with an empty notChecked (ROADMAP SC1)"
---

<objective>
The evidence-sink half of the suite: §3.4's sink checks on 20-05b's harness, with the §3.2 exports `checkEvidenceSink` and `sampleEvidenceRecords`, and D-20-06's record generator. Builds the signed draft (f011bf3): §2.2 (the sink contract, as checked), §3.2–§3.4 for sinks, §3.6. 20-09b adds the checkpoint-store checks.

The outline's 20-09 is split here (sinks) and 20-09b (stores): together they would touch about ten source files, and the store half changes the reference store's behaviour (B-20-7).

The drain's timings are already options of the internal `createEvidenceDrain` (`delayMs`, `pollMs`, `sendIntervalMs`, `backoffMs`, `src/evidence/drain.ts:154-195`), so the suite passes its own fast timings without a change to `drain.ts`. They stay out of the suite's public options (§3.1).
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§2.2, §3.1–§3.6)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-04 to D-20-06)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§2.2–§2.4; "Lift")
@.planning/phases/20-adapter-conformance-and-e2e-example/20-05b-SUMMARY.md (the harness's internal API)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-09a): ...` / `test(20-09a): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout; B2's slow-sink test waits its real bound with a 30 s test timeout. Time with `performance.now()`, never `Date.now()`.

**Test first.** Write each broken sink before the check that must catch it, and commit it failing.

**`dist/` in tests.** The check that `dist/conformance/` imports nothing outside `node:` and the package needs a build. CI's `sdk2-compat` and `sdk1-client-compat` jobs build before their tests since 20-05b (plan check M3).

**Latency.** Nothing here is on the call path.

**Merge order.** Rebase on 20-05b. `src/evidence/file-sink.ts`: this plan, then 20-09b, then 20-12b. No file in the §3 order is touched (`drain.ts` is read, not changed; if a change proves needed, it merges before 20-11's).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The record generator and the journal stand-in</name>
  <files>src/conformance/records.ts, src/conformance/stand-in.ts, src/conformance/index.ts, test/support/journal-builder.ts, test/conformance-sink.test.ts</files>
  <read_first>
    - Draft §3.2 `sampleEvidenceRecords` and §3.3 `SampleRecordOptions`
    - `test/support/journal-builder.ts` (`JournalBuilder`, `SETTING`, the evidence helpers) and `src/journal/chain.ts` (the hash functions it uses)
    - `src/evidence/verify.ts` `verifyEvidenceChain`
    - `test/evidence-sink.test.ts:609-659` (`standInStore`, `drainOf`, `startBuffer`)
  </read_first>
  <action>
    1. Move the chained-record building that `sampleEvidenceRecords` needs from `test/support/journal-builder.ts` into `src/conformance/records.ts`, built on core's chain functions; `journal-builder.ts` imports it back, so the tests that use it keep passing unchanged (D-20-06).
    2. **`sampleEvidenceRecords(count, options?)`** gives `count` valid caller records, chained on both chains with real hashes, seeded.
       - `setting` defaults to `{ alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }`.
       - `clockStepBackMs` makes `ts` go back at the middle record (O2).
       - `probeField` adds `"conformanceProbe": 1` to every caller record, inside both chains (O3).
       - Invalid options throw `MCPack: …`.
       - Every result passes `verifyEvidenceChain` with the returned setting.
    3. Lift the stand-in into `src/conformance/stand-in.ts`: an in-memory `DrainStore` holding the generated records in journal order, and a helper that runs core's `EvidenceBuffer` and `createEvidenceDrain` over it with the suite's fast timings (no pacing, short backoff). Internal, not exported.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/conformance-sink.test.ts test/journal-format.test.ts test/checkpoints.test.ts test/compaction.test.ts test/catch-up.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - `sampleEvidenceRecords` output passes `verifyEvidenceChain` for sha384 and sha512 settings, with `clockStepBackMs` and with `probeField`; the same seed gives the same records.
    - Every test that imports `journal-builder.ts` passes unchanged.
  </acceptance_criteria>
  <done>The suite can make real evidence and run core's drain without a journal.</done>
</task>

<task type="auto">
  <name>Task 2: The sink checks</name>
  <files>src/conformance/sink.ts, src/conformance/index.ts, src/evidence/file-sink.ts, test/support/broken-sinks.ts, test/conformance-sink.test.ts</files>
  <read_first>
    - Draft §2.2 (the drain, the behaviour a sink must meet), §3.2 (`ok`), §3.3 (`EvidenceSinkCheckOptions`, `SinkPlace`, the rules for openers and hooks, S2's abort), §3.4's sink table, §3.5 (why no outside fault hook works for the file sink)
    - `src/evidence/drain.ts:396-460` (batch shape, retries, how an answer is clamped, :432-436)
    - `src/evidence/file-sink.ts`: `FileSinkIo` (:80-85), `createFileEvidenceSink` (:144), `writeBatch` (:223)
    - Tests to lift: `test/evidence-sink.test.ts:396-408` (I1–I4), `:501` (S1), `:318-339` (O1); `test/d9.test.ts:231-237` (the recovery tail)
  </read_first>
  <action>
    1. **`checkEvidenceSink(open, options)`**, `kind: 'evidence_sink'`, `subject` the sink's `name` (or `label`).
       - Each check opens fresh storage. The suite picks `storage` names matching `[a-z0-9-]{1,32}`.
       - It calls `close()` on every sink it opened, in `finally`.
       - It judges the sink's raw `ackedThroughSeq` wherever §3.4 says "raw answer".
       - It runs I1–I5, O1–O3, S1–S3 and B1–B2 exactly as §3.4 states.
       - S2 aborts on the next macrotask after `write` is called (§3.3).
       - S3, and B1's two failing first writes, use `fault`. Without `fault`, S3 is listed in `notChecked` with its reason, `ok` is false, and B1 runs without failures.
       - B2's required bound is `sinkTimeoutMs` per 1 MiB batch. Its advisory `recordsPerSecond` and `drain256MiBSeconds` are extrapolated from B1's measured rate. The suite never writes 256 MiB.
       - Options are validated first: `readBack` is a function, `backlogBytes` is 2 MiB–512 MiB, `sinkTimeoutMs` is 100–600,000. Invalid ones throw `MCPack: …`.
    2. **The reference sink.** MCPack's own test runs `checkEvidenceSink` on `fileEvidenceSink`.
       - `readBack` reads its files.
       - The `fault` hook is made through the `FileSinkIo` seam of `createFileEvidenceSink(options, io)`: an `io` whose `open` and writes fail while down.
       - It must report `ok: true` with an empty `notChecked`.
       - If the file sink fails a required check (S1 or S2, for example), fix the sink in `file-sink.ts`, test first, without changing its file format.
    3. **Broken sinks** (`test/support/broken-sinks.ts`). Each fails exactly the checks listed, and `ok` is false:
       - acknowledges too high: I1–I5 (a too-high acknowledgement fails I1, I2 and I4 as well as I3 and I5);
       - acknowledges before holding: I5, through `readBack`;
       - reorders: O1;
       - drops an unknown field: O3;
       - stores by `ts` instead of `evidenceSeq`: O2;
       - ignores an aborted signal and acknowledges: S1;
       - leaves a torn record after an abort: S2;
       - acknowledges while down: S3;
       - takes longer than `sinkTimeoutMs` per batch: B2;
       - never reaches the head: B1.
    4. Doc comments state §3.6's limits for sinks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/conformance-sink.test.ts test/evidence-sink.test.ts test/d9.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The reference file sink: `ok: true`, `notChecked` empty; without `fault`: `ok: false`, `notChecked` `[{ id: 'S3', … }]`, every other check passes.
    - Each broken sink fails exactly its checks; no report message contains a record's contents (a sentinel test).
    - `npm run test:coverage` ≥ 99% statements; nothing in `dist/conformance/` imports outside `node:` and the package.
  </acceptance_criteria>
  <done>A sink author can prove a sink against ADR-004 v1's sink contract.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-09a-01 | Repudiation | A sink that acknowledges what it doesn't hold passes, so evidence is lost while the gate believes it sent | mitigate | I5 with `readBack`; S3 needs `fault` for `ok` |
| T-20-09a-02 | Tampering | A sink reorders or rewrites records and still passes | mitigate | O1–O3 through `verifyEvidenceChain` |
| T-20-09a-03 | Info disclosure | Report messages echo record contents into CI logs | mitigate | Fixed texts, counts and seqs only; sentinel test |
</threat_model>

<success_criteria>
SC1's sink half: the reference file sink passes the suite; broken sinks fail the matching checks.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-09a-SUMMARY.md`, with B1's measured rate and any file-sink fix.
</output>
