---
phase: 21-response-hook-and-watch-only-mode
plan: 09a
type: execute
wave: 2
depends_on: ["21A-03", "21A-08b"]
files_modified:
  - src/types.ts
  - src/index.ts
  - src/identity/config.ts
  - src/identity/static.ts
  - src/serve.ts
  - src/pipeline/stages.ts
  - src/approvals/run.ts
  - src/plans/plan-store.ts
  - src/manifest/fingerprint.ts
  - src/enforce/config.ts
  - src/enforce/io.ts
  - src/enforce/check.ts
  - test/support/enforce.ts
  - test/enforce-config.test.ts
  - test/identity-static.test.ts
  - test/serve.test.ts
  - test/fingerprint.test.ts
  - test/multi-copy/generations.multi.ts
  - test/support/copy-runner.ts
  - test/support/journal-builder.ts
  - test/support/journal-gate.ts
  - test/support/counting-upstream.ts
  - test/support/conformance-references.ts
  - test/harness/ph2-timing.ts
  - test/harness/journal-soak.ts
  - test/multi-copy/compaction-kept.multi.ts
  - test/multi-copy/duties-review.multi.ts
  - test/multi-copy/sweep-review.multi.ts
autonomous: true
board_checkpoint: "Stop if any public option, environment variable or test-only public flag would let a same-user deployment enforce (Q2 (a)), or if a test can reach enforce mode only through one."
requirements:
  - R-34
must_haves:
  truths:
    - "`config.enforce` given means enforce mode; not given means watch mode; there is no fallback and no third state (§0.3, S1); `config.mode` is removed and refused with the fixed text (A-25)"
    - "`EnforceConfig` is a public type with the bounds of §1.2 checked at startup in both modes (unknown keys refused; `command` 1-64 elements; `env` at most 64 names, values at most 4,096 bytes, 64 KiB in all; every path absolute; no lone surrogate or NUL); `launcher.wrapper` required; the five declaration statements typed `true`"
    - "`CallContext.mode`, `PlanContext.mode`, the writer record's `mode`, `metrics().copy.mode` and the fingerprint carry the derived mode; the hard-coded `'enforce'` at `stages.ts:761`, `run.ts:375` and `plan-store.ts:766` is gone"
    - "The static principal over HTTP is refused in every mode, gated or not; `identity.allowStaticOverHttp: true` no longer opens it (A-13)"
    - "Until a check's own plan lands, its entry in the registry is a stub that FAILS closed; a test-only seam member makes unbuilt stubs pass so MCPack's tests can enforce; each check plan deletes its stub, and 21A-15 asserts none is left"
---
<objective>
The mode as a configuration choice, `config.enforce`'s shape and bounds, and the enforce seam with its test helper (§0.3, §1.2, §1.10 foundation, §2.9's first and third bullets; S1, A-13, A-25, A-17's `EnforceConfig`; B-21A-1, B-21A-2, B-21A-3, B-21A-15).

**Why the seam and the migration are here.** Removing `config.mode` makes a gated deployment watch unless it gives `config.enforce`, and enforce is refused unless the check passes. So every existing test that runs a rulebook through the gate in enforce mode (163 uses of `mode: 'enforce'` in tests today, about 70 files with a rulebook) can only keep enforcing through the seam. The seam and the migration therefore land together, in one plan: the tree is green at every merge.

**Interim state, on the phase branch only.** Between this plan and 21A-17a the pipeline still enforces whatever the label says (a deployment without `config.enforce` reports `copy.mode: 'watch'` but is judged by today's enforce rules). That fails safe, and nothing releases from the branch.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-09a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-09a-enforce-config-mode` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/types.ts (:49-54 `mode`, :35-55), `src/identity/config.ts` (:150-159 `resolveGateMode`), `src/identity/static.ts` (:92, :105-117), `src/serve.ts` (:569-572 the seams, :577-596 options, `gated`, `assertStoreAllowed`, `assertSealed`), `src/pipeline/stages.ts` (:761), `src/approvals/run.ts` (:375), `src/plans/plan-store.ts` (:766), `src/journal/file-store.ts` (:1549 writer record `mode`)
Draft §0.3, §1.2 (the type and "Bounds"), §1.10 (the seam's list; only the foundation here), §2.9 first and third bullets.
</context>

<tasks>

<task type="auto">
  <name>Task 1: `config.enforce`, the derived mode, `config.mode` refused</name>
  <files>src/types.ts, src/index.ts, src/enforce/config.ts, src/identity/config.ts, src/identity/static.ts, src/serve.ts, src/pipeline/stages.ts, src/approvals/run.ts, src/plans/plan-store.ts, src/manifest/fingerprint.ts, test/enforce-config.test.ts, test/identity-static.test.ts, test/fingerprint.test.ts</files>
  <read_first>
    - Draft §0.3 (the six bullets and S2's line), §1.2's type, bounds and `command`/`env` rules (the allow-list itself is 21A-13a's)
  </read_first>
  <action>
    1. Add `EnforceConfig` (the type text of §1.2, `@since v2.0 (Phase 21)`) and `config.enforce` to `MCPackConfig`, `MCPackServerConfig` and `MCPackProxyConfig`; export the type. `src/enforce/config.ts` validates it once, in both modes, on the deep snapshot (21A-09b makes it deep): unknown keys refused (`MCPack: config.enforce…`), every bound of §1.2's "Bounds", `launcher.wrapper` required, the `declaration` members only checked for shape (known names, booleans: a statement that isn't `true` is not a config error here, it is 21A-11's `declaration` check that fails, so the enforce report can name it; plan check M8), `windowsSideTrusted` only `true`, `paths` at most 64, `upstreamCode` 1-16 (required only in proxy mode, by the `upstream` check). Validation of the semantics (the allow-list, launch-sensitive names) is 21A-13a's.
    2. `mode` is `'enforce'` when `config.enforce` is given, else `'watch'`. Remove `config.mode` and `resolveGateMode`; a configuration that names `mode` is refused: `MCPack: config.mode is gone in 2.0: give config.enforce to enforce; without it, MCPack runs in watch mode. See docs/enforce-mode.md.` Plumb the derived mode into `CallContext.mode`, `PlanContext.mode` (the three hard-coded sites), the writer record's `mode` input, and the fingerprint's `mode` and `enforce` digest (21A-03 left fixed values). Behaviour doesn't change yet (see the interim state above).
    3. The static principal over HTTP is refused in every mode (`static.ts:105-117`): `identity.allowStaticOverHttp: true` no longer opens it. The developer approver's HTTP refusal already ignores the mode.
    4. §2.9's admission rules (a journal, keys, a sealed manifest, a complete rulebook for a gated deployment; the memory store for MCPack's tests only) already apply unconditionally; add tests that pin them in both modes so watch can't weaken them.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-config.test.ts test/identity-static.test.ts test/fingerprint.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Each §1.2 bound has a boundary test (64/65 elements, 64/65 env names, 4,096/4,097 bytes, 64 KiB, lone surrogate, NUL, a relative path); an unknown key inside `config.enforce` refuses; `config.mode` (any value) refuses with the exact text.
    - Two deployments identical but for `config.enforce` have different fingerprints; the digest is over `config.enforce`'s canonical JSON.
    - The static principal over HTTP refuses with `allowStaticOverHttp: true` in a gated and an ungated deployment.
  </acceptance_criteria>
  <done>The mode is derived from the configuration and nothing else.</done>
</task>

<task type="auto">
  <name>Task 2: The check's entry point, the seam and the test helper, the migration</name>
  <files>src/enforce/io.ts, src/enforce/check.ts, src/serve.ts, test/support/enforce.ts, test/serve.test.ts, and every test that sets `mode: 'enforce'` or runs a rulebook through the gate (`grep -rln "mode: 'enforce'" test`)</files>
  <read_first>
    - Draft §1.1 (statuses), §1.4 (the check IDs and their order), §1.10, and the "No public option enforces as the same user" paragraph
    - `journalIo` and `evidenceIo` in `serve.ts`: the seam rides the same internal input
  </read_first>
  <action>
    1. `src/enforce/check.ts`: `runEnforceCheck(snapshot, io)` returns one result per check ID in §1.4's order (`root`, `privileges`, `ancestor_user`, `owner`, `mode`, `launcher`, `upstream`, `sudo`, `wsl`, `developer_approver`, `declaration`), each `{ id, status, detail }` with the four statuses of §1.1. Every ID is a **stub that fails** with the detail `not built`, except where `io.unbuiltChecksPass` is true. In enforce mode startup is refused on any `fail` (the refusal text and report are 21A-10's: until then a plain `MCPack: the separate-OS-user check failed: <ids>`); in watch the results go nowhere yet.
    2. `src/enforce/io.ts`: `EnforceIo` [INTERNAL] as an optional member of the same internal input as `journalIo` and `evidenceIo`, starting with `unbuiltChecksPass?: boolean`. Each check plan adds its own members and deletes its stub. **No public option, no environment variable, no flag reaches the seam.**
    3. `test/support/enforce.ts`: `enforcing(config)` returns the configuration with a valid `config.enforce` (a declaration with the five statements `true`, a launcher block with absolute fixtures) and the matching internal input with `unbuiltChecksPass: true`. Migrate every test that used `mode: 'enforce'` or relied on the default: they call the helper, or (for a deployment that wanted watch-like absence of enforcement) leave `config.enforce` out and assert what a test of an ungated or watch-labelled deployment asserts today.
    4. Add the guard test: grep `src/` for the seam's name outside `src/enforce/` and `src/serve.ts`'s internal-input type finds nothing public, and `index.ts` exports no seam member.
    - Files outside `*.test.ts` also set `mode: 'enforce'` and break when `config.mode` is refused: `test/support/{journal-gate,journal-builder,copy-runner,counting-upstream,conformance-references}.ts`, `test/multi-copy/{compaction-kept,duties-review,sweep-review}.multi.ts`, `test/harness/{ph2-timing,journal-soak}.ts`, `src/conformance/seeded.ts`'s comment-level uses if any, and `examples/e2e`. Migrate all of them; a harness or multi-process child reaches the seam the way it reaches `journalIo` and `evidenceIo` today, never through a flag or variable. The Phase 20 child that 21A-02's prior-build helper starts keeps the old-shape configuration (plan check M4).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/serve.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npm run example:e2e && npx tsx test/harness/ph2-timing.ts && npx tsx test/harness/latency-v2.ts --gated --quick && npx tsx test/harness/journal-soak.ts --quick && npx tsx test/harness/rc18-self-check.ts && npx tsx test/harness/rc19-self-check.ts</automated>
  </verify>
  <acceptance_criteria>
    - The full suite, the multi-process suites and the example pass with no behaviour change: the migration is mechanical (the diff of each migrated test is the helper call). The example runs in watch by this plan's end only in label (21A-24b changes it).
    - A deployment with `config.enforce` and no seam fails startup (stubs fail closed) with the interim text; with the seam it starts. A deployment without `config.enforce` starts and reports `copy.mode` `'watch'` (21A-10 adds the metric; here `assemble`'s output carries the mode).
    - The guard test passes: nothing public reaches `EnforceIo`.
    - `grep -rn -E "mode: ?['\"]enforce['\"]" test examples src` finds no use as a configuration value (only comments, if any); `ph2-timing`, the quick gated latency cell, the quick journal soak and the rc18 and rc19 self-checks pass, so every CI job that runs enforce-mode code is green at this merge (plan check M4).
    - N11 (a): a deployment with neither rulebook, manifest nor risk engine runs the check only when `config.enforce` is given, and logs no mode line without it; with `config.enforce` and the seam it starts (plan check M14).
  </acceptance_criteria>
  <done>MCPack's own tests enforce through the seam, and nothing else can.</done>
</task>

<task type="auto">
  <name>Task 3: The mode across copies and generations (MODE)</name>
  <files>test/multi-copy/generations.multi.ts, test/support/copy-runner.ts</files>
  <read_first>
    - Draft §1.7 "Two copies of one generation in different modes" and "A new generation of the other mode", §1.11 MODE (plan check M1: no other plan owned these two)
  </read_first>
  <action>
    Add the multi-process MODE tests the outline assigned to this plan and 21A-17a. Until 21A-17a the pipeline enforces whatever the label says, so these assert the label, the same-generation refusal, supersession and the drain, not what a watch copy forwards: (a) two copies of one generation, one with `config.enforce` through the seam and one without: the second is refused by `sameGenerationRefusal`; (b) a watch generation superseded by an enforce generation, and the reverse: the older copy learns of the newer writer record at its next catch-up, drains and exits 75 once its dispatched calls settle, and the counting upstream sees no call of the older copy authorised after the newer writer record; the newer copy's `metrics().copy.mode` and writer record say its mode. 21A-17a repeats the across-a-compaction scenario of 21A-04 with a real watch copy.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npm run test:multi && npm run typecheck && npm run typecheck:test</automated>
  </verify>
  <acceptance_criteria>
    - (a) and (b), both directions, pass with each multi-process test at 30 s or more and every interval timed with `performance.now()`.
  </acceptance_criteria>
  <done>A change of mode is a change of generation, and both copies behave as §1.7 says.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-09a-01 | Elevation | A same-user deployment enforces (or claims to) through an override | mitigate | No public option, environment variable or flag; stubs fail closed; the guard test |
| T-21A-09a-02 | Elevation | An interim state with unbuilt checks passes | mitigate | Stubs fail unless the internal seam says otherwise; 21A-15 asserts none remain |
| T-21A-09a-03 | Spoofing | The static principal opened over HTTP by one flag | mitigate | Refused in every mode (A-13) |
</threat_model>

<success_criteria>
The mode is derived, `config.enforce` is validated, the seam exists, and the whole test tree is green on it.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-09a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
