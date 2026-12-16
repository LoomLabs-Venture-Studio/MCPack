---
phase: 21-response-hook-and-watch-only-mode
plan: 24b
type: execute
wave: 4
depends_on: ["21A-17b", "21A-19", "21A-20", "21A-21b", "21A-24a"]
files_modified:
  - examples/e2e/run.ts
  - examples/e2e/gate.ts
  - examples/e2e/ledger.ts
  - examples/e2e/counting-upstream.mjs
  - test/support/counting-upstream.ts
  - test/watch-bytes.test.ts
  - test/watch-seeded.test.ts
  - test/e2e-ledger.test.ts
  - test/e2e-faults.test.ts
  - test/examples-guard.test.ts
  - .github/workflows/ci.yml
autonomous: true
board_checkpoint: "Stop if the byte-identity claim can't be held in the exact scope of section 3.9 (name, arguments as JSON.stringify-equal including order and absence, `_meta` after the listed removals), or if the e2e job's eleven fault self-tests can't each still exit 1 with their own FAIL line."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "WT-bytes: the example's agent script runs twice against the counting upstream, directly and through a watch gate (proxy, stdio), every request carrying an extension key, a valid `traceparent` and `tracestate` and `baggage`, each value unique to its request; one request also reserved keys (`mcpack/execution-id`, `io.modelcontextprotocol/related-task`), one 40 keys, one a `1e999` extension value, one no `arguments`; the ledgers match line by line in §3.9's scope; the reserved, many-key and infinite-value requests show the documented difference only"
    - "WT-seeded: 10,000 seeded calls (`seeded()`) through wrap and build mode into an echo upstream and handler (key orders, nesting, text outside the BMP, large integers, `_meta`), compared in the same scope with and without the gate; zero calls blocked on risk over them"
    - "`npm run example:e2e` prints `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)` first; its watch run is ready when `metrics().copy.mode` is `'watch'` instead of awaiting `whenActive()`; its ledger check changes in watch; the auditor asserts the four-way `argHash` equality"
    - "The `e2e-example` CI job still runs the example and each of the 11 `MCPACK_E2E_FAULT` faults, each exiting 1 with its own FAIL line and detail"
---
<objective>
The byte-identity tests and the example in watch mode (§3.9; §1.11 "The example says what it runs in"; SC1; B-21A-22; WT-bytes, WT-ordered's twin here, WT-seeded). Kept apart from the verdict tests (SC1): a verdict test asserts what is recorded; these assert what is forwarded.

The example's enforce flow (a separate gate user) runs in the CI job (21A-25), not here.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-24b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-24b-watch-bytes` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@examples/e2e/ (`counting-upstream.mjs:103-117` the ledger records `params`, :112 `arguments ?? null`), `examples/e2e/gate.ts` (:169-175 awaits `whenActive()`), `examples/e2e/run.ts` (:679 the auditor), `src/conformance/seeded.ts` (:33 `seeded()`), `.github/workflows/ci.yml` `e2e-example` (lines 415 onward)
Draft §3.9 in full, §1.11's last paragraph before "What the board sees", §7.1's WT row, B-21A-22.
</context>

<tasks>

<task type="auto">
  <name>Task 1: WT-bytes and WT-seeded</name>
  <files>test/watch-bytes.test.ts, test/watch-seeded.test.ts, test/support/counting-upstream.ts, examples/e2e/counting-upstream.mjs</files>
  <read_first>
    - Draft §3.9's three scope bullets, "The tests", and the note on what is not covered (the JSON-RPC `id`, whitespace, framing, anything the upstream's SDK adds)
  </read_first>
  <action>
    1. WT-bytes as the must_have says, comparing ledgers after removing, on both sides, `progressToken`, the keys rules 1 to 4 drop or strip (2a included), the keys rules 10 and 11 drop and the SDK's own per-request envelope keys; each value unique to its request so a key the SDK also sets is told apart by value.
    2. WT-seeded: 10,000 seeded calls through wrap and build into an echo upstream and handler, key orders, nesting, text outside the BMP, large integers and `_meta`, the same scope with and without the gate; count blocked calls (0).
    3. Keep both apart from `test/watch-verdicts.test.ts` and name them so.
    - Run `npm run build` before the vitest step in each task's verify: WT-bytes runs a proxy stdio gate from `dist/`, and so does the faults test (plan check m17). List the example's agent script (`examples/e2e/run.ts` or the agent module it uses) in the task's files.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npx vitest run test/watch-bytes.test.ts test/watch-seeded.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Ledgers equal in scope for every ordinary request; the reserved-key request, the 40-key request and the `1e999` request differ exactly as §3.2 documents (and no more); the request with no `arguments` reaches the upstream with none.
    - WT-seeded: 10,000 of 10,000 equal in scope; none refused on risk.
  </acceptance_criteria>
  <done>The byte-identity claim is tested in its exact scope, apart from the verdicts.</done>
</task>

<task type="auto">
  <name>Task 2: The example in watch, the auditor and CI</name>
  <files>examples/e2e/run.ts, examples/e2e/gate.ts, examples/e2e/ledger.ts, test/e2e-ledger.test.ts, test/e2e-faults.test.ts, test/examples-guard.test.ts, .github/workflows/ci.yml</files>
  <read_first>
    - Draft §1.11 "The example says what it runs in"; `examples/e2e/run.ts` and `ledger.ts` (what the ledger check asserts today for a held call: one delivery after approval); `e2e-example` job's fault self-tests
  </read_first>
  <action>
    1. The example is a same-user run, so a watch run: print the mode line first; the watch gate is ready when `metrics().copy.mode === 'watch'`; the ledger check in watch changes (a would-be held call is forwarded at once: assert its single delivery and its `wouldBe` record, instead of a held-then-approved one); the auditor asserts `HoldStatement.contentHash === held.argHash === the run's authorized.argHash === completed.argHash` wherever a hold exists (21A-05; the enforce flow in CI).
    2. Adjust the eleven faults' self-tests (`MCPACK_E2E_FAULT`) only as the changed flow needs: each must still exit 1 and print its own FAIL line and detail; update the exact `grep -qF` strings in `ci.yml` and `test/e2e-faults.test.ts` together. Record which faults can no longer be seen in watch and where the enforce flow (21A-25) covers them.
    3. `examples-guard` still holds: the example imports nothing internal.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npx vitest run test/e2e-ledger.test.ts test/e2e-faults.test.ts test/examples-guard.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - `npm run example:e2e` exits 0, prints the watch line first, and its evidence chain verifies with the sink caught up to the journal; every fault exits 1 with its FAIL line, locally and in the CI job's commands (run each locally, as the job does).
    - SC1: the example runs in watch with a full evidence trail and zero calls blocked on risk; role-denied calls are still denied.
    - `ci.yml` differs only in the e2e job's expected strings and steps.
    - The four-way `argHash` line is 21A-05's and stays in the auditor; this plan doesn't re-add it. The watch example has no hold, so the line is vacuous there: `test/e2e-ledger.test.ts` asserts it on a synthetic ledger (equal passes; one corrupted hash fails with its own FAIL text), and the real run is 21A-25's enforce flow (plan check m17, m24).
  </acceptance_criteria>
  <done>The example says what it runs in, and proves watch's trail and its byte-identity.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-24b-01 | Repudiation | The "byte-identical" claim is broader than what is tested | mitigate | The claim is scoped in §3.9 and the tests assert exactly that scope |
| T-21A-24b-02 | Repudiation | A fault self-test passes for the wrong reason | mitigate | Each fault must print its own FAIL line and detail |
</threat_model>

<success_criteria>
SC1 holds and is tested apart from the verdicts.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-24b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
<cto_notes>
- CTO, 2026-12-16 (board decision Q3, `21-CONTEXT.md`): the reference layout's `HOME` (`/srv/mcpack-gate`) is root's, mode 0755; the gate's private files (journal directory, key file, approver socket directory, developer approver token file) live in `/srv/mcpack-gate/private/`, the gate user's, mode 0700. Build the example's enforce layout and the `separate-user` CI job's to this, and assert in CI that the layout passes `owner` and `mode` as built (no relaxed check).
</cto_notes>
