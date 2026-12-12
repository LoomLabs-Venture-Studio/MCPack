---
phase: 20-adapter-conformance-and-e2e-example
plan: 09b
type: execute
wave: 3
depends_on: [20-09a]
files_modified:
  - src/conformance/store.ts
  - src/conformance/index.ts
  - src/evidence/checkpoint.ts
  - src/evidence/file-sink.ts
  - CHANGELOG.md
  - test/conformance-store.test.ts
  - test/conformance.test.ts
  - test/support/memory-checkpoint-store.ts
  - test/support/broken-stores.ts
  - test/checkpoints.test.ts
autonomous: true
board_checkpoint: "Stop if a signed text, check, level or the meaning of ok (draft §2.3, §2.4, §3.2–§3.4) would change; or if the reference store needs a change to checkpoints.jsonl's format or to the Checkpoint shape."
requirements:
  - REQ-v2-conformance-suite
must_haves:
  truths:
    - "checkCheckpointStore runs C1–C6, R1–R4, X1–X4 and V1–V2 as §3.4 defines them; C6 and X4 apply by location; R4 applies to remote stores unless wrongCredentials is null"
    - "Without fault, X1 and X2 are in notChecked; without fault.tearNextAppend, a local store's X4 is too; ok is then false"
    - "The reference file store's append refuses a checkpoint failing checkpointProblem, and one for a deployment other than the one it learned from its first append, before any read, lock or file creation for the first and before any write for the second, with a fixed-text Error (§2.3 rule 5, B-20-7)"
    - "checkpointProblem's three messages that quoted input are fixed texts: 'it is not an object', 'its fields are not exactly the ten Checkpoint fields', 'v is not 0'"
    - "The three references (the built-in rule engine, the file sink, the file sink's store) and the tests' remote store each report ok: true with an empty notChecked (§3.5, ROADMAP SC1)"
---

<objective>
The checkpoint-store half of the suite, and the reference store's refusals (D-20-23 (2)). With 20-05b and 20-09a, SC1 is met. Builds the signed draft (f011bf3): §2.3 (rules 1–6, and the reference store's rule 5 checks at `file-sink.ts:322`), §2.4 (closed `Checkpoint`), §3.2 (`checkCheckpointStore`), §3.3 (`CheckpointStoreCheckOptions`, `StorePlace`), §3.4's store table and "Why X4 is local only", §3.5's statement about MCPack's own test, §3.6; B-20-7. Open item 2 (what `ok` needs).
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§2.3, §2.4, §3.2–§3.6, §10 B-20-7)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (Q2, D-20-23 (2))
@.planning/phases/20-adapter-conformance-and-e2e-example/20-09a-SUMMARY.md

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-09b): ...` / `test(20-09b): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. Time with `performance.now()`, never `Date.now()`.

**Test first.** Reproduce the reference store accepting another deployment's checkpoint and a malformed one (D-20-23 (2)) before fixing it; write each broken store before its check.

**Latency.** Nothing here is on the call path. The checkpointer's appends gain one shape check; no CI step changes.

**Merge order.** Rebase on 20-09a. `src/evidence/file-sink.ts`: after 20-09a, before 20-12b. `src/evidence/checkpoint.ts`: after 20-04 (merged), before 20-11a.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The reference store's refusals and the fixed texts</name>
  <files>src/evidence/checkpoint.ts, src/evidence/file-sink.ts, CHANGELOG.md, test/checkpoints.test.ts</files>
  <read_first>
    - Draft §2.3 rules 1, 2 and 5 ("Order" included), §2.4, B-20-7
    - `src/evidence/checkpoint.ts`: `appendVerdict` (:217-221), `checkpointProblem` (:234-252; the three quoting messages at :235-241), `readLatestCheckpoint` (:456-472), `checkpointStoreInvalid` (:275)
    - `src/evidence/file-sink.ts`: the store's `tail` (:270-311), `latest` (:314), `append` (:319-350; `appendVerdict` at :322)
  </read_first>
  <action>
    1. **Fixed texts.** `checkpointProblem` returns `it is not an object`, `its fields are not exactly the ten Checkpoint fields` and `v is not 0` for its first three checks; the other checks keep their fixed texts. No message quotes a key or value.
    2. **The reference store's `append`.** In this order:
       - the shape check (`checkpointProblem`) runs first, before `tail()`, `mkdir` or any open;
       - then `tail()`; if the store holds a latest checkpoint and `cp.deployment` differs from its `deployment`, refuse;
       - only then `appendVerdict`.

       A refusal rejects with an `Error` with a fixed message, for example `MCPack: the checkpoint store refused a checkpoint that isn't valid.` and `MCPack: the checkpoint store holds another deployment's chain.`. It is never `ok` or `conflict`, and creates no file and changes no history. An empty store learns its deployment from its first accepted append (rule 1).
    3. **§2.4 at startup.** `readLatestCheckpoint` still refuses anything that fails `checkpointProblem`. When the latest's `v` is a whole number other than 0, the refusal names that version (a number the store returned, not caller text), for example `… the checkpoint store's latest checkpoint has version 1, which this gate can't read …`, so an operator meeting a newer format knows why. Any other failure uses the fixed texts. This reading of §2.3 rule 5 and §2.4 is decided (plan check n5).
    4. **CHANGELOG:** B-20-7.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/checkpoints.test.ts test/evidence-sink.test.ts test/cli-mcpack.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - New tests, each failing on 576920b:
      - the file store accepts the first checkpoint of deployment A, then refuses a well-formed checkpoint of B with the fixed text, and `latest` stays A's;
      - a checkpoint with an extra field, a missing field, `v: 1` or a bad digest is refused before any file exists (an empty `dir` stays without `checkpoints.jsonl`);
      - no refusal message contains a sentinel the bad checkpoint carried.
    - Existing tests that matched the old quoting messages are updated to the fixed texts; no other assertion changes.
    - A startup against a store whose latest has `v: 1` refuses, naming version 1.
  </acceptance_criteria>
  <done>The reference store refuses what rule 5 says, in the order it says.</done>
</task>

<task type="auto">
  <name>Task 2: The store checks</name>
  <files>src/conformance/store.ts, src/conformance/index.ts, test/conformance-store.test.ts, test/support/memory-checkpoint-store.ts, test/support/broken-stores.ts</files>
  <read_first>
    - Draft §3.3 (`StorePlace`, `CheckpointStoreCheckOptions`, the rules for openers), §3.4's store table and "Why X4 is local only"
    - CK-4's table (`test/checkpoints.test.ts:1168-1201`) for C1; `test/evidence-sink.test.ts:600-604` for X1
    - `test/checkpoints.test.ts:106-125` (`memoryCheckpointStore`)
  </read_first>
  <action>
    1. **`checkCheckpointStore(open, options?)`**, `kind: 'checkpoint_store'`, `subject` `"<location> checkpoint store"` (or `label`).
       - Sample checkpoints are built with core's `checkpointDigest`. The suite judges with core's own `appendVerdict` and `checkpointProblem`, embedded and not exported (§3.1).
       - Each check runs on fresh storage. V2 and R3 first append deployment A's first checkpoint.
       - C1 runs CK-4's cases once with a sha384 setting and once with a sha512 one.
       - C5 and C6 run 32 rounds of two concurrent appends, issued in both orders. C6 is required of `'remote'` stores and `skip` for `'local'`.
       - X4 runs for `'local'` only and needs `fault.tearNextAppend`.
       - R4 runs for `'remote'` unless `wrongCredentials` is null; it is `skip` for `'local'`.
       - Missing hooks put X1, X2 (and a local store's X4) in `notChecked`.
       - V1 checks that the rejection's message holds none of the bad checkpoint's sentinel values.
       - `CheckpointStore` has no `close()`; the suite never calls one.
    2. **A remote reference** for MCPack's own tests: `test/support/memory-checkpoint-store.ts`, `location: 'remote'`, configured with its deployment, keeping chains per `storage` and deployment in a shared map, serialising appends per chain, and taking a `credentials` flag for R4. It must report `ok: true` with an empty `notChecked`.
    3. **The local reference:** `fileEvidenceSink({ dir }).checkpoints`, with `fault` and `tearNextAppend` made through `createFileEvidenceSink`'s `FileSinkIo` seam (a write that stops partway). It must report `ok: true` with an empty `notChecked`.
    4. **Broken stores**, each failing exactly its checks: accepts a fork (C3); refuses a lower `ts` (C4); two `ok`s in a concurrent round on one instance (C5) and across instances (C6, remote); `latest` not canonically equal (R1); a fresh instance sees nothing (R2); deployments leak into each other (R3); wrong credentials answer null (R4); null when unreadable (X1); `ok` while down (X2); acts on an aborted signal (X3); returns a torn append (X4); accepts a malformed checkpoint, or answers `conflict` for it (V1); accepts another deployment's (V2).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/conformance-store.test.ts test/checkpoints.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - Both references: `ok: true`, `notChecked` empty. The local reference without `fault`: `ok: false`, `notChecked` lists X1, X2 and X4.
    - Each broken store fails exactly its checks.
  </acceptance_criteria>
  <done>A store author can prove a checkpoint store against ADR-004 v1.</done>
</task>

<task type="auto">
  <name>Task 3: The three references together</name>
  <files>test/conformance.test.ts</files>
  <read_first>
    - Draft §3.5 ("MCPack's own `test/conformance.test.ts` runs the three references with their fault hooks … It requires `ok` and an empty `notChecked` for each.")
    - ROADMAP Phase 20 SC1
  </read_first>
  <action>
    1. `test/conformance.test.ts` runs in process, importing the suite from `src/` (never `dist/`; only the plain-node scripts use the built package), the reference engine (the built-in rule engine, as 20-05b sets it up), the reference file sink (20-09a's hooks) and the reference store (Task 2's hooks), and requires `ok: true` and an empty `notChecked` for each. It prints `formatReport` of each to the test log. §3.5's plain-node runs stay in `test/conformance-engine.test.ts` (20-05b) and `test/conformance-sink.test.ts` (20-12b), a recorded split (plan check n1).
    2. It also runs the tests' remote store, for C6 and R4 coverage.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npx vitest run test/conformance.test.ts test/conformance-engine.test.ts test/conformance-sink.test.ts test/conformance-store.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - All four reports `ok: true`, `notChecked` empty.
    - `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>SC1 holds: the references pass the suite.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-09b-01 | Tampering | A store accepts a fork, so a rolled-back journal isn't detected at startup | mitigate | C1–C3, C5–C6 |
| T-20-09b-02 | Tampering | The reference store accepts another deployment's checkpoint or a malformed one (D-20-23 (2)) | mitigate | Rule 5's checks (Task 1); V1–V2 |
| T-20-09b-03 | Repudiation | A store that can't read answers null, and startup treats it as empty | mitigate | X1; "null means empty" in §2.3 rule 3 |
| T-20-09b-04 | Info disclosure | A refusal quotes the checkpoint's keys or values | mitigate | Fixed texts; V1's sentinel check |
</threat_model>

<success_criteria>
SC1: the reference engine, the reference file sink and the reference checkpoint store pass the conformance suite; B-20-7 is in the CHANGELOG.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-09b-SUMMARY.md`, with the §2.4 startup message as built.
</output>
