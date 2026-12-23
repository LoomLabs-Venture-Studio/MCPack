---
phase: 21-response-hook-and-watch-only-mode
plan: 03
type: execute
wave: 1
depends_on: []
files_modified:
  - src/manifest/fingerprint.ts
  - src/contracts.ts
  - src/evidence/file-sink.ts
  - src/evidence/checkpoint.ts
  - src/serve.ts
  - src/proxy.ts
  - src/conformance/stand-in.ts
  - test/support/broken-sinks.ts
  - test/support/broken-stores.ts
  - test/support/memory-checkpoint-store.ts
  - test/support/conformance-references.ts
  - test/fingerprint.test.ts
  - test/evidence-sink.test.ts
  - test/checkpoints.test.ts
  - test/conformance-sink.test.ts
  - test/conformance-store.test.ts
  - test/multi-copy/generations.multi.ts
  - docs/contracts.md
  - test/compaction.test.ts
  - test/destroy.test.ts
  - test/duties.test.ts
  - test/switch.test.ts
  - test/multi-copy/evidence-review.multi.ts
autonomous: true
board_checkpoint: "None expected. Stop if a member of the fingerprint can't be computed from what the snapshot gives at that point, or if `destination` can't be added without a change to the conformance suite's version (the draft says SUITE_VERSION stays 1)."
requirements:
  []
must_haves:
  truths:
    - "The fingerprint is `fingerprint: 2` and covers: mode, the digest of config.enforce, secret files (names, paths, keyed digests of bytes), the forwarded environment's values (keyed, in the route), the evidence member (sink name and destination, file sink directory, checkpoint store destination, whether the store was declared, its location), the effective D9 limits and the effective durable wait (§1.7, A-27)"
    - "`EvidenceSink.destination` and `CheckpointStore.destination` are required, 1-512 UTF-8 bytes without lone surrogate or NUL, checked at startup in both modes, read once and frozen; `fileEvidenceSink` sets both (A-32)"
    - "Two copies of one generation that differ in any of these members are refused by the same-generation check (`sameGenerationRefusal`)"
    - "The checkpoint store's `location` and declared status replace today's always-null `checkpointStore` member"
---
<objective>
Fingerprint 2 and `destination`: what copies of one generation must agree on (§1.7 bullets 1-4, A-27, A-32; B-21A-6, B-21A-30, B-21A-35).

This plan builds the fingerprint's new shape and every input that exists today. Three members take values later: `mode` and the `config.enforce` digest are filled by 21A-09a (until then the fixed values `'enforce'` and `null`, so existing deployments differ from before only by the version), and the secret files' digests by 21A-13a (until then none).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-03): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-03-fingerprint-destination` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/manifest/fingerprint.ts (:175-195 `routeConfig` and `routeRef`, :205-227 `fingerprintInput`, :220, :237-242), `src/contracts.ts` (:507-519 `CheckpointStore`, :541-547 `EvidenceSink`), `src/serve.ts` (:611 buffer limit, :702-705, :1567-1570 and :1817 durable wait, :1791 hash method, :1800-1804 declared store with no checkpoint, :2225 fingerprint call, :2405-2411 appends and the drain's lock), `src/proxy.ts` (:183-193 `upstreamEnv`, :253)
Draft §1.5 step 1 (what is read once and frozen: the sink's `name` and `destination`, `checkpoints.location` and `checkpoints.destination`, the file sink's directory).
</context>

<tasks>

<task type="auto">
  <name>Task 1: `destination` on the sink and the store</name>
  <files>src/contracts.ts, src/evidence/file-sink.ts, src/evidence/checkpoint.ts, src/conformance/stand-in.ts, src/serve.ts, test/support/broken-sinks.ts, test/support/broken-stores.ts, test/support/memory-checkpoint-store.ts, test/support/conformance-references.ts, test/evidence-sink.test.ts, test/conformance-sink.test.ts, test/conformance-store.test.ts</files>
  <read_first>
    - Draft §1.7 bullet "`destination`" (the contract text and the two startup messages' prefixes)
    - Every implementor of `EvidenceSink` and `CheckpointStore` in `src/` and `test/` (`grep -rn "implements EvidenceSink\|: EvidenceSink\|: CheckpointStore" src test`)
  </read_first>
  <action>
    1. Add `readonly destination: string` to both interfaces, with the doc text of A-32 (where this adapter's records or checkpoints go; two adapters writing to different places never give the same value; never a credential). Mark [PUBLIC, STABLE] and `@since v2.0 (Phase 21)`.
    2. `fileEvidenceSink` sets `destination` to `file:` plus its resolved directory; its checkpoint store to `file:` plus the resolved path of its `checkpoints.jsonl`. Record the resolved directory where startup can read it (§1.5 step 1: "from the sink object, recorded when `fileEvidenceSink` made it").
    3. `serve.ts` validates both at startup in both modes (1-512 UTF-8 bytes, no lone surrogate, no NUL; missing or malformed refuses with `MCPack: config.evidence.sink.destination must be…` or `MCPack: config.evidence.sink.checkpoints.destination must be…`, in the style of the neighbouring messages), and reads each once and freezes it.
    4. Every in-repo sink and store gains a `destination`: the stand-in and memory stores, the conformance references and the broken sinks and stores. The conformance suite adds no check for it and `SUITE_VERSION` stays 1 (§0.5 item 8): confirm the existing reports are unchanged.
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
    - Every test double that implements a sink or a checkpoint store gains a `destination` (typecheck:test fails otherwise): `grep -rln "EvidenceSink\|CheckpointStore\|checkpoints:" test` is the list; at least `test/compaction.test.ts`, `destroy.test.ts`, `duties.test.ts`, `switch.test.ts` and `test/multi-copy/evidence-review.multi.ts` hold inline ones (plan check M27).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-sink.test.ts test/conformance-sink.test.ts test/conformance-store.test.ts test/checkpoints.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - A sink or store without `destination`, with an empty one, a 513-byte one, a lone surrogate or a NUL, refuses startup with its message; 512 bytes passes.
    - A getter on `destination` that answers differently the second time changes nothing (read once).
    - `fileEvidenceSink`'s two destinations are the documented `file:` forms.
    - `SUITE_VERSION` is 1 and the reference reports are `ok` as before.
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
  </acceptance_criteria>
  <done>Both adapters name where they write, and startup checks it.</done>
</task>

<task type="auto">
  <name>Task 2: Fingerprint 2</name>
  <files>src/manifest/fingerprint.ts, src/serve.ts, src/proxy.ts, test/fingerprint.test.ts, test/multi-copy/generations.multi.ts</files>
  <read_first>
    - Draft §1.7 bullets 1 to 3 (the member list, the forwarded environment's values, the evidence member and why `checkpointStore` was always null)
    - `src/manifest/fingerprint.ts` in full; `routeConfig`, `routeRef` (keyed digest only; the route is never stored)
  </read_first>
  <action>
    1. `fingerprintInput` becomes `fingerprint: 2` and gains `mode` and `enforce` (SHA-384 hex of the canonical JSON of `config.enforce`, or null; fixed `'enforce'` and `null` here, wired by 21A-09a), and an `evidence` member: sink `name` and `destination`; for MCPack's own `fileEvidenceSink`, its resolved directory; the checkpoint store's `destination` (or null) and, beside it, whether the store was declared (`config.evidence.sink` given) and its `location`; the effective D9 limits (`bufferLimitBytes` and the free-space reserve); and the effective durable wait (`journal.durableWaitTimeoutMs`). It replaces the `checkpointStore` member.
    2. The route's canonical form gains each secret file's name, path and keyed digest (label `mcpack-secret-file-v1`; the input is empty until 21A-13a) and the forwarded environment exactly as `upstreamEnv` built it, `PATH` first, name to value. Expose that built environment from `proxy.ts` to the route without storing it: the route is only ever hashed keyed.
    3. The policy hash stays in the fingerprint (A-22 withdrawn).
    4. Pin the shape with a golden test over a fixed input so a later plan can't change it silently.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/fingerprint.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - MODE tests (multi-copy, two copies of one generation, the second refused by `sameGenerationRefusal`), each differing only in: a forwarded variable's value (same name); the sink's name; its directory; its `destination`; the checkpoint store's `destination` (both `'remote'`); whether the sink was declared (default file sink versus `fileEvidenceSink` over the same directory); the store's `location`; `bufferLimitBytes`; `journal.durableWaitTimeoutMs` (100 and 2,000).
    - T-J2 and T-J4 (v), (vii) (a declared remote store unreachable or failing the comparison, and one with no checkpoint over a journal with records until `enableCheckpointsAtSeq`) still refuse startup. (Both modes arrive with 21A-09a; 21A-15 re-runs these two after the check is complete.)
    - The golden fingerprint test pins the member names and order; the fingerprint's input contains no secret value (a test greps the canonical input for the forwarded value).
    - Copies of one generation differing only in the free-space reserve (not only `bufferLimitBytes`) are refused by the same-generation check (plan check M27).
  </acceptance_criteria>
  <done>Copies configured differently, in any member of §1.7's list, no longer start together.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-03-01 | Tampering | Two copies of one generation serve different upstream accounts, sinks, buffer limits or durable waits unnoticed | mitigate | The members above in `fingerprint: 2` (A-27) |
| T-21A-03-02 | Info disclosure | A forwarded credential's value reaches the fingerprint or a log | mitigate | Only the keyed digest of the route is held; the test greps the input |
| T-21A-03-03 | Tampering | Two checkpoint streams behind sinks of one name compare equal | mitigate | Required `destination` in the fingerprint (A-32) |
</threat_model>

<success_criteria>
§1.7's first three bullets are built; the conformance suite and its version are unchanged.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-03-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
