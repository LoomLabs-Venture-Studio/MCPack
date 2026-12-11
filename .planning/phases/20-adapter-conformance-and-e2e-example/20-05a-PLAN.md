---
phase: 20-adapter-conformance-and-e2e-example
plan: 05a
type: execute
wave: 2
depends_on: []
files_modified:
  - src/contracts.ts
  - src/index.ts
  - src/engine/risk-engine.ts
  - src/engine/rule-engine.ts
  - src/plans/plan-store.ts
  - src/gate.ts
  - src/rulebook/validate.ts
  - CHANGELOG.md
  - test/risk-engine.test.ts
  - test/rulebook.test.ts
  - test/contracts.test.ts
autonomous: true
board_checkpoint: "Stop if a change would alter a signed text: the reserved lists of §2.1 rule 8, the caps of rule 4, or the operator line of rule 6. Stop if the rulebook check (open item 3) would change the policy hash of any rulebook that validates today. No new dependency."
requirements:
  - REQ-v2-conformance-suite
must_haves:
  truths:
    - "RESERVED_RULE_PREFIXES and RESERVED_RULE_IDS are exported from the package root with exactly the signed entries (draft §2.1 rule 8)"
    - "A configured engine's output is engine.error when a rule ID is reserved or equals a bare prefix, any ID, score key, detail or hold.reason has a lone surrogate, detail is over 1,024 bytes, hold.reason over 256, hold.approverRole isn't a role in config.roles, or hold isn't an object (B-20-11)"
    - "Output cut to 16 rules or 16 scores logs one display-escaped operator line per engine name@version per process (§2.1 rule 6)"
    - "A rulebook condition ID under a reserved prefix, or equal to a reserved ID, is a startup error at both readId call sites (open item 3); no valid rulebook's policy hash changes"
    - "The built-in rule engine is exempt from rule 8 only (core's own, §2.1 rule 8): an engine object made by createRuleEngine carries a module-private brand, and runEngine skips the reserved-ID check for it alone, so P1-6's parity holds and 20-05b can run the rule engine as the reference engine (ROADMAP SC1)"
---

<objective>
The risk-engine contract in core, before the conformance suite judges against it (20-05b). This is the first half of the outline's 20-05, split because the whole plan would touch about twelve source files.

Builds draft §2.1 (signed 2026-12-11, f011bf3):
- rule 4, well-formedness, with open item 4 (the `detail` and `hold.reason` caps);
- rule 6, the truncation operator line;
- rule 8, the reserved rule-ID lists;
- open item 3, rulebook condition IDs under reserved prefixes;
- B-20-11.

The suite's F1 check (§3.4) must judge raw engine output by exactly the rule core applies, so this plan exposes one internal function for it (Task 1, step 2).

Not here: the `PERSISTED_LIMITS` comment fix (§2.1 rule 6, last bullet) stays with 20-14b, as the draft says.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§2.1, §10 B-20-11, §11 open items 3 and 4)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-05)

Line references are to `feat/20-conformance-e2e` at 576920b.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-05a): ...` / `test(20-05a): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 clock steps back about 2.6 s every 32 s).

**Test first.** For each item, write the test that fails on 576920b, commit it, then fix.

**Latency.** Engineers don't run the latency harness locally (the machine is shared). The engine guard is on the call path only for a configured engine, which the latency harness doesn't use, so CI's `latency` job on PR #9 after the merge only has to stay green as it is.

**Merge order.** `src/gate.ts`: rebase on 20-02 (merged); this plan merges before 20-06 and 20-07b. `src/contracts.ts` and `test/contracts.test.ts`: this plan, then 20-07a, then 20-14a, 20-14b and 20-15b. `src/index.ts`: this plan, then 20-12a and 20-12b, then 20-14b.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The reserved lists and the engine output rules</name>
  <files>src/contracts.ts, src/index.ts, src/engine/risk-engine.ts, src/engine/rule-engine.ts, src/plans/plan-store.ts, src/gate.ts, test/risk-engine.test.ts, test/contracts.test.ts</files>
  <read_first>
    - Draft §2.1 rules 4–9, and B-20-11
    - `src/engine/risk-engine.ts`: `RunEngineOptions` (:152-159), `idOk` (:169-171), `readHit` (:174-181), `sanitise` (:189-233; the `hold` coercion at :215-223, critical-to-deny at :214, the caps at :200-211), `runEngine` (:278-310)
    - The three engine callers: `src/pipeline/stages.ts:760` and `src/approvals/run.ts:356` (both take `engineOptions`), `src/plans/plan-store.ts:755` (takes none); the gate builds all three at `src/gate.ts:784-797`, `:974-985` and `:1020-1027`
    - `src/display.ts` `escapeForDisplay`; `src/canonical.ts` `hasLoneSurrogate`
  </read_first>
  <action>
    1. **The lists (rule 8).** Add to `src/contracts.ts`, after `RESERVED_TOOLS` (:93), two frozen `as const` arrays, each with a doc comment saying how they change (20-15's audit may add or remove entries until 2.0.0, then entries are only added):
       - `RESERVED_RULE_PREFIXES`: `approval`, `args`, `call`, `call_tool`, `caller`, `clock`, `dead_letter`, `engine`, `evidence`, `gate`, `hold`, `journal`, `mcpack`, `measure`, `plan`, `quota`, `raw_scan`, `response`, `role`, `rules`, `run`, `schema`, `settlement`, `target`, `tool`, `watch`;
       - `RESERVED_RULE_IDS`: `record_too_large`.

       Add one internal helper, `isReservedRuleId(id)`, in `src/engine/risk-engine.ts`, not in `src/contracts.ts`: `test/contracts.test.ts` requires that file to hold only exported types and `as const` constants. The helper is true when `id` equals a prefix, starts with `<prefix>.`, or equals a reserved ID. Export both constants from `src/index.ts` as values.

       **The drift test.** `test/contracts.test.ts` checks that `src/contracts.ts` exports exactly ADR-004 v0's slice, each declaration word for word (`:79-118`). v0 has no block for the two lists, and v1 doesn't exist until 20-15b. So:
       - add both names to `SLICE`;
       - add a `PHASE_20_PENDING` map from each declaration that the signed draft adds or changes to its section (here `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`, both §2.1 rule 8);
       - for those, replace the word-for-word v0 comparison with an exact-value test;
       - say in a comment that 20-15b removes the map once `docs/contracts.md` holds the v1 block.

       20-07a adds `PERSISTED_LIMITS` to the map.
    2. **One output check.** In `src/engine/risk-engine.ts`, move the well-formedness rule into one internal function that `sanitise` uses and 20-05b's F1 imports. For example, `readEngineOutput(raw, roles)`, which returns the read fields or a fixed problem text. It must read each field once, as today (R1-A-10). It refuses, so `runEngine` records `engine.error`, when:
       - a `rulesFired` ID is reserved (`isReservedRuleId`) or has a lone surrogate;
       - a score key has a lone surrogate;
       - `detail` is not a string, is over 1,024 UTF-8 bytes, or has a lone surrogate;
       - with `outcome: 'hold'`, `hold` is present but not a plain object;
       - `hold.reason` is present but not a string, over 256 UTF-8 bytes, or has a lone surrogate;
       - `hold.approverRole` is present but isn't a string of 1–64 UTF-8 bytes, with no lone surrogate, that isn't an `Object.prototype` member name (the shape check, used when `roles` isn't given);
       - or `roles` is given and doesn't contain it.

       Keep today's checks. An absent `hold` or `hold.reason` stays allowed. The internal reason stays `'engine'` when absent, and neither field reaches evidence (rule 9). Name the two byte caps as constants in `risk-engine.ts`, not as `PERSISTED_LIMITS` keys: the draft adds no key for them.
    3. **Roles reach the guard.** Add `roles?: ReadonlySet<string>` to the internal `RunEngineOptions`. The gate passes its configured role names to all three callers: `engineOptions` for the pipeline and the runner, and a new `engineOptions` option for `createPlanStore`, which passes it to `runEngine` at `plan-store.ts:755`. With no roles configured (`allowAll`), the set is empty, so any engine `approverRole` is malformed. That matches the rulebook's rule (`validate.ts:268-281`).
    4. **The truncation line (rule 6).** When `sanitise` drops rules past 16 or scores past 16, log the signed line once per engine `name@version` per process, with both parts display-escaped:

       `MCPack: risk engine "<name>@<version>" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.`

       Keep the "seen" set bounded, for example at 64 entries, after which nothing more is logged. An engine whose version string changes on every call must not grow memory. This bound isn't in the signed rule ("once per engine name@version per process"): record it in the summary as a deviation. The CTO accepted it (plan check m8); 20-15b records it in v1 §2.1.
    5. **The built-in rule engine is exempt from rule 8, and only from rule 8.** It fires `rules.no_entry`, `measure.missing` and `hold.threshold` by design, and rule 8 says it is "core's own and isn't checked". The gate already runs it directly (P1-6, `stages.ts:760`, `run.ts:356`). But ROADMAP SC1 needs it to pass the suite as "the reference engine", and the suite judges through `runEngine` (F1). So:
       - `createRuleEngine` adds each engine it makes to a module-private `WeakSet` (a brand). Nothing outside `src/engine/` can add to it, and a configured engine can never carry it.
       - The output check skips the reserved-ID test for a branded engine only. Every other rule 4 check still applies to it.
       - P1-6's parity test (`test/risk-engine.test.ts:353-375`) then holds unchanged.
       - A new test proves a copy of the rule engine's object (`{ ...ruleEngine }`), which has the same name and version but no brand, gets `engine.error` for `hold.threshold`. That shows the exemption can't be had by imitation.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/risk-engine.test.ts test/contracts.test.ts test/pipeline.test.ts test/run-on-approval.test.ts test/declare-intent.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - New tests (family `EC-n`), each failing on 576920b, through `runEngine` with a configured engine:
      - `hold.approved`, `hold`, `call_tool.x`, `watch.x`, `response.x` and `record_too_large` each give `engine.error`;
      - `holdings.x`, `my_engine.hold` and `callx` are accepted;
      - a lone surrogate in an ID, a score key, `detail` or `hold.reason` gives `engine.error`;
      - `detail` of 1,024 bytes passes and 1,025 fails; `hold.reason` of 256 passes and 257 fails, counted in UTF-8 bytes with a multibyte character at the edge;
      - `hold: 'x'` and `hold: []` give `engine.error`, where today they are coerced;
      - `hold.approverRole` outside the configured roles gives `engine.error` at stage 7, at a run on approval's re-evaluation, and in `declare_intent`'s plan evaluation.
    - The truncation line: 17 rules from one engine version are logged once over 100 calls, and a second version logs once more. The name and version are escaped (a BiDi control in the name appears escaped).
    - `test/contracts.test.ts` asserts the two exported lists equal the signed entries, in order. Every other declaration is still compared word for word with v0.
    - Existing engine and pipeline tests pass unchanged, including RE-1 to RE-5, R1-A-10 and P1-6.
  </acceptance_criteria>
  <done>A configured engine's output meets §2.1 rule 4 exactly, and the suite can import the same check.</done>
</task>

<task type="auto">
  <name>Task 2: Rulebook IDs under reserved prefixes (open item 3), and the upgrade notes</name>
  <files>src/rulebook/validate.ts, CHANGELOG.md, test/rulebook.test.ts</files>
  <read_first>
    - Draft §11 open item 3
    - `src/rulebook/validate.ts`: `readId` (:150-158), and its two call sites, a condition ID at :333 (`denyIf` and `hold.when`) and a rolling cap's ID at :665
    - `src/engine/rule-engine.ts:65-80`: condition IDs fire as rule IDs; rolling cap IDs don't (a full cap fires `quota.rolling_cap`, `src/pipeline/stages.ts:727`)
  </read_first>
  <action>
    1. In `readId`, or a wrapper used at both call sites, refuse an ID for which `isReservedRuleId` is true. Name the field and the prefix, for example: `MCPack: config.rulebook.tools.pay.denyIf[0].id is "hold.big", which is under MCPack's reserved prefix "hold."; rename it, for example under a prefix of your own.` A reserved ID without a prefix (`record_too_large`) gets the same message shape, naming the reserved ID.
    2. **Both call sites, as signed.** The draft calls both "condition IDs", but :665 is a rolling cap's ID, which doesn't reach evidence today. Apply the check there too: the board signed "both call sites", and one rule for every rulebook ID is simpler to explain. Record this in the summary as a correction to the draft's wording, not a behaviour change.
    3. The check runs at validation only. It must not change `policyHash` for any rulebook that validates today. The existing rulebook fixtures and the manifest tests prove it.
    4. **CHANGELOG** "Upgrade notes (2.0.0 in progress)": one entry for B-20-11 (the engine output rules) and one for the rulebook check. The rulebook check has no B-20 number in the draft's Appendix B; 20-15 adds it there.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/rulebook.test.ts test/manifest.test.ts test/fingerprint.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - New tests, each failing on 576920b:
      - a `denyIf` condition ID `hold.x`, a `hold.when` ID `rules`, and a rolling cap ID `quota.daily` are each a startup error naming the field;
      - `holdings.x` and `my.hold` pass.
    - Every existing rulebook fixture keeps its `policyHash`; no other test changes.
    - `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>Rulebook IDs can't pass for core's own.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-05a-01 | Spoofing | An engine or rulebook writes `hold.approved` or `approval.*` so evidence reads as a core decision | mitigate | Reserved lists checked at both sources (Tasks 1, 2) |
| T-20-05a-02 | Tampering | Getters return one value to the check and another to the record | mitigate | Each field read once, in the one shared check (Task 1, step 2) |
| T-20-05a-03 | Denial of service | An engine changes its version every call and grows the log-once set | mitigate | The set is bounded (Task 1, step 4) |
| T-20-05a-04 | Elevation | An engine names an approver role that no one holds, or a role the operator never configured | mitigate | `approverRole` must be a configured role (Task 1, step 3) |
| T-20-05a-05 | Spoofing | A configured engine imitates the built-in engine to use reserved IDs | mitigate | A module-private brand, not the name or version (Task 1, step 5) |
</threat_model>

<success_criteria>
Draft §2.1 rules 4, 6 and 8 and open items 3 and 4 are built and tested. B-20-11 is in the CHANGELOG. 20-05b can import the output check and the reserved lists.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-05a-SUMMARY.md`. Note the :665 wording correction and the missing Appendix B number for the rulebook check, both for 20-15.
</output>
