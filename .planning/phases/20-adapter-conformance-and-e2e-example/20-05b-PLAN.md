---
phase: 20-adapter-conformance-and-e2e-example
plan: 05b
type: execute
wave: 2
depends_on: [20-05a]
files_modified:
  - package.json
  - src/conformance/index.ts
  - src/conformance/report.ts
  - src/conformance/seeded.ts
  - src/conformance/contexts.ts
  - src/conformance/engine.ts
  - test/conformance-engine.test.ts
  - test/support/sample-engine.ts
  - test/fixtures/conformance/check-engine.mjs
  - .github/workflows/ci.yml
autonomous: true
board_checkpoint: "Stop if the suite needs a runtime dependency or a test runner, or if any signed export, option, check ID, level or the meaning of ok (draft §3.2–§3.4, open item 2) would change."
requirements:
  - REQ-v2-conformance-suite
must_haves:
  truths:
    - "@llvs/mcpack/conformance resolves through package.json exports, with no runtime dependency and no test runner, on Node 22.13+ (§3.1)"
    - "SUITE_VERSION is 1 and CONTRACTS is 'adr004-v1', typed number and string (§3.1)"
    - "checkRiskEngine runs D1–D5, F1–F5, PD1–PD3 and PF1–PF3 as §3.4 defines them, judging through core's runEngine and 20-05a's output check"
    - "ok is true only when every required check that applies ran and passed; F3 and PF3 skip without their input and don't count in notChecked; advisory checks never affect ok (§3.2, open item 2)"
    - "A plain node script imports the suite from the built package and checks an engine with no Vitest (§3.5)"
    - "The reference engine, the built-in rule engine, reports ok: true with an empty notChecked (ROADMAP SC1)"
---

<objective>
The `./conformance` package and the risk-engine checks. This is the second half of the outline's 20-05. 20-09 adds the sink and checkpoint-store checks on top of this harness.

Builds from the signed draft (f011bf3):
- §3.1, shipping;
- §3.2, the exports for the engine side: `SUITE_VERSION`, `CONTRACTS`, the report types, `checkRiskEngine`, `callContext`, `planContext` and `formatReport`;
- §3.3, `RiskEngineCheckOptions` and the rules for options;
- §3.4's engine table;
- §3.5's "without Vitest", for an engine;
- §3.6, stated in the code's doc comments;
- open item 2, what `ok` needs.

D-20-04, D-20-05 and D-20-07 apply.

**The split of §3.2.** `checkEvidenceSink`, `checkCheckpointStore` and `sampleEvidenceRecords` (with D-20-06's record generator) are 20-09's. They are needed only by the sink and store checks. The exports are complete when 20-09 merges, before 2.0.0.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§2.1, §3.1–§3.6, §11 open item 2)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-04, D-20-05, D-20-07)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§2.2–§2.4; "Lift": RE-5 → D1)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-05a-SUMMARY.md (the shared output check's name)

Line references are to `feat/20-conformance-e2e` at 576920b.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-05b): ...` / `test(20-05b): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. F2's hanging-engine test runs one context and waits the real 5,000 ms, so give that test 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 clock steps back about 2.6 s every 32 s). D4 replaces `globalThis.Date`, so the suite's own timing must not read `Date` at all.

**Test first.** Write the broken-engine tests before each check, and commit them failing.

**Latency.** Nothing here is on the call path. CI's `latency` job on PR #9 needs no new step.

**Merge order.** Rebase on 20-05a. No shared file in the §3 merge order is touched. `package.json`: this plan, then 20-13a (`tsx`), then 20-13b, then 20-16. `.github/workflows/ci.yml`: this plan, then 20-13b.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The package, the report and the inputs</name>
  <files>package.json, src/conformance/index.ts, src/conformance/report.ts, src/conformance/seeded.ts, src/conformance/contexts.ts, test/conformance-engine.test.ts</files>
  <read_first>
    - Draft §3.1–§3.3
    - `src/engine/risk-engine.ts` types (:21-145) and 20-05a's shared output check
    - `test/risk-engine.test.ts:68-84` (`call`, `planCtx`) and RE-5's generator (:207-224)
    - `src/canonical.ts` `canonicalise`; `src/display.ts` `escapeForDisplay`
  </read_first>
  <action>
    1. **Exports.** Add to `package.json` `exports`: `"./conformance": { "types": "./dist/conformance/index.d.ts", "import": "./dist/conformance/index.js" }`. `src/conformance/index.ts` re-exports only §3.2's names for the engine side (above). Internal modules are not reachable through `exports`.
    2. **Versions.** `export const SUITE_VERSION: number = 1` and `export const CONTRACTS: string = 'adr004-v1'`, typed as written so that a later suite can raise them.
    3. **Report** (`report.ts`): the §3.2 types `ConformanceProperty`, `CheckResult` and `ConformanceReport`, exactly as signed, plus a small internal runner:
       - It runs checks one after another, times each with `performance.now()`, and rounds `ms` to three decimals.
       - It catches an adapter's throw as that check's `fail`; the suite never throws for an adapter's fault.
       - It computes `ok` by open item 2: every applicable required check ran and passed, and `notChecked` is empty.
       - Every `message` is a fixed text plus counts and check or context indexes, never a context's or output's contents.

       `formatReport` prints one line per check, failures first, with `subject` and messages display-escaped.
    4. **Seeded inputs** (`seeded.ts`): a small seeded PRNG (no `fast-check`). Lift RE-5's generator shape: tools, argument shapes, `usedInWindow`, targets and plans. `seed` defaults to 1, so the same seed gives the same corpus on every platform.
    5. **Contexts** (`contexts.ts`):
       - `callContext(partial?)` and `planContext(partial?)` return valid, deep-frozen contexts, with defaults for every field not given: a static principal, role `agent`, tool `sample_tool`.
       - `canonicalArgs` is computed from `args` with core's `canonicalise`. A given `canonicalArgs` that differs is invalid input and throws `MCPack: …`.
       - The suite deep-freezes every context it hands an engine.
    6. **Options.** Validate options before any check runs. Invalid ones throw `MCPack: …` naming the option: an empty `contexts`, `plans`, `mustNotAllow`, `mustNotAllowPlans` or `roles` array; `repeats` outside 2–100; a non-integer `seed`; a `label` that isn't a string. They never throw for the adapter.
    7. **Doc comments** on `checkRiskEngine` state §3.6: determinism is checked on the corpus given, not proven, and everything runs in the caller's process.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/conformance-engine.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - `dist/conformance/index.js` and `.d.ts` exist after `npm run build`.
    - `npm pack --dry-run` lists them.
    - CI's "zero runtime deps" check still passes.
    - Nothing in `dist/conformance/` imports `vitest`, `fast-check` or any package outside `node:` and `@llvs/mcpack`'s own files. A test reads the built files to check this.
    - `callContext()` and `planContext()` are deep-frozen and `canonicalArgs` matches `args`; a mismatched one throws.
    - Each invalid option throws `MCPack: …` naming it.
    - The same seed gives the same corpus.
  </acceptance_criteria>
  <done>The package exists, and its report and inputs follow §3.2–§3.3.</done>
</task>

<task type="auto">
  <name>Task 2: The engine checks</name>
  <files>src/conformance/engine.ts, src/conformance/index.ts, test/conformance-engine.test.ts, test/support/sample-engine.ts</files>
  <read_first>
    - Draft §3.4's risk-engine table, §2.1 rules 1–6 and 10
    - `src/engine/risk-engine.ts` `runEngine` and 20-05a's output check
  </read_first>
  <action>
    1. **`checkRiskEngine(engine, options?)`**, `kind: 'risk_engine'`, `subject` `name@version` (or `label`). The checks are run as §3.4 states, in this order: D1, D2, D3, D5, D4, F1, F2, F3, F4, F5, then the plan checks.
       - **D1:** each context `repeats` times, plus a `structuredClone` once (not frozen). Compare `{ outcome, scores, rulesFired, hold }`. The clone must still deep-equal the original afterwards.
       - **D2:** only `decisionId` changed.
       - **D3:** shuffled, 8 at a time.
       - **D4 (advisory):** `globalThis.Date` is replaced by a subclass shifted +1 h, then −3 s, and always restored in `finally`. Skipped with `stubWallClock: false`.
       - **D5 (advisory):** `ctx.now` + 1 h.
       - **F1:** the raw output, from a direct `evaluateCall` call, passes 20-05a's output check with `options.roles` (membership), or with the shape check when `roles` isn't given. It is never `allow` with a `critical` hit. Through `runEngine`, nothing becomes `engine.error` or `engine.timeout`.
       - **F2:** every call settles within 5,000 ms. Advisory measurements: `p50Ms` and `p99Ms`.
       - **F3:** runs only with `mustNotAllow`; otherwise it is `skip` and not in `notChecked`. No such context is allowed through `runEngine`.
       - **F4 (advisory):** an already-aborted signal; the engine settles within 100 ms, by rejecting or by resolving with anything but `allow`.
       - **F5 (advisory):** no output has more than 16 rules or 16 scores.
       - **PD1–PD3 and PF1–PF3:** the same over `plans`, through `evaluatePlan`. PF3 uses `mustNotAllowPlans`. They are `skip` with a message for an engine without `evaluatePlan`, and don't count against `ok`.
    2. **Judge with core's code** (D-20-05): `runEngine` and the output check are imported from `src/engine/risk-engine.ts`, not copied. A guard test reads `src/conformance/engine.ts`, as `test/guards.test.ts` reads sources. It asserts that file imports both from `../engine/risk-engine.js` and has no reserved prefix or byte-cap literal of its own.
    3. **The reference engine (ROADMAP SC1) is the built-in rule engine.** 20-05a brands it, so the output check exempts it from rule 8's reserved IDs, as core does, and from nothing else. MCPack's own test runs `checkRiskEngine` on `createRuleEngine` over a rulebook. Its `contexts` are RE-5's generated corpus, its `mustNotAllow` is the `denyIf` and R1-A-2 cases, and `roles` is the rulebook's roles. It must report `ok: true` with an empty `notChecked`. The plan checks are `skip`, since the rule engine has no `evaluatePlan`.
    4. **A second, adapter-style engine.** `test/support/sample-engine.ts` has deterministic rules under its own prefix (`sample.`) and an `evaluatePlan`. It must also report `ok: true` with an empty `notChecked`, with and without `roles`, `mustNotAllow` and `mustNotAllowPlans`, so the plan checks are covered too. A copy of it that fires `hold.x` fails F1: only the built-in engine is exempt.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/conformance-engine.test.ts test/risk-engine.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - The built-in rule engine (the reference, SC1) and the sample engine each report `ok: true` with an empty `notChecked`.
    - Broken engines (family `CF-E-n`) each fail exactly the matching checks, with `ok` as stated:
      - one that keeps a call counter fails D1 and D3, `ok: false`;
      - one that reads `Date.now()` fails D4 only, `ok` unaffected;
      - one that uses `ctx.now` fails D5 only, `ok` unaffected;
      - one that changes on `decisionId` fails D2;
      - one that writes into an unfrozen context fails D1's clone check;
      - one that allows with a critical hit fails F1;
      - one that fires `hold.x`, a lone-surrogate `detail`, or a 1,025-byte `detail` fails F1;
      - one whose approver role is outside `roles` fails F1 with `roles` given, and passes F1's shape check without it;
      - one that never settles (a single context; this test's timeout is 30 s) fails F2;
      - one that allows a `mustNotAllow` context fails F3;
      - one that ignores an aborted signal fails F4 only, `ok` unaffected;
      - one that returns 17 rules fails F5 only, `ok` unaffected;
      - one with a non-deterministic `evaluatePlan` fails PD1.
    - Without `mustNotAllow`, F3 is `skip` and `notChecked` stays empty.
    - D4 restores `globalThis.Date` after an engine that throws inside it.
    - `formatReport` escapes a BiDi control in an engine's name.
  </acceptance_criteria>
  <done>An engine author can run every §3.4 engine check, judged by core's own guard.</done>
</task>

<task type="auto">
  <name>Task 3: Without Vitest (§3.5, for an engine)</name>
  <files>test/fixtures/conformance/check-engine.mjs, test/conformance-engine.test.ts, .github/workflows/ci.yml</files>
  <read_first>
    - Draft §3.5
    - Node's package self-reference: a file inside the package resolves `@llvs/mcpack/conformance` through `package.json` `exports`
  </read_first>
  <action>
    1. Write `test/fixtures/conformance/check-engine.mjs`, a plain ESM script in the style of §3.5. It imports `checkRiskEngine` and `formatReport` from `@llvs/mcpack/conformance`, defines a small engine inline, prints `formatReport(report)`, and sets `process.exitCode = report.ok ? 0 : 1`.
    2. A Vitest test spawns `process.execPath` on it with the repository as `cwd`, and asserts exit 0 and the printed lines. It needs `dist/`. CI's core job builds before coverage. Locally the verify command builds first. When `dist/conformance/index.js` is missing or older than `src/conformance/`, the test fails with `run npm run build first`, never silently.
    3. A second run of the same script with an engine broken by an env switch (`CHECK_ENGINE_BROKEN=1`, read only by the fixture) exits 1.
    4. **CI (plan check M3).** `sdk2-compat` (`.github/workflows/ci.yml:258-296`) and `sdk1-client-compat` (`:303-332`) run `npm test` after `npm ci` with no build, so this test, and later ones that need `dist/`, would turn them red. Add a `npm run build` step before "Tests" in both jobs.
    5. §3.5 places the plain-node run in `test/conformance.test.ts`, which 20-09b creates. It runs here from the engine's own test file, and 20-12b's sink script from `test/conformance-sink.test.ts`: a recorded split (plan check n1).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run build && npx vitest run test/conformance-engine.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The script exits 0 for the good engine and 1 for the broken one, with no Vitest in the child process.
    - `npm run test:coverage` ≥ 99% statements, `src/conformance/` included.
    - On PR #9 after the merge, `sdk2-compat` and `sdk1-client-compat` are green on both legs.
  </acceptance_criteria>
  <done>The suite runs from a plain `node` script.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-05b-01 | Tampering | The suite's rule drifts from core's guard, so an engine passes the suite and fails in production | mitigate | The suite imports `runEngine` and the output check (Task 2, step 2) |
| T-20-05b-02 | Info disclosure | A report quotes context or output contents into a CI log | mitigate | Fixed messages, counts and indexes only; `formatReport` escapes (Task 1) |
| T-20-05b-03 | Repudiation | An author ships a partial run and calls it conformant | mitigate | `ok` needs every applicable required check; `notChecked` names the gaps (open item 2) |
| T-20-05b-04 | Tampering | D4 leaves `globalThis.Date` replaced after an engine throws | mitigate | Restored in `finally`, tested |
</threat_model>

<success_criteria>
SC1's engine half: the reference engine passes the suite, and an adapter author can check a risk engine against ADR-004 v1 with the published suite, without a test runner.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-05b-SUMMARY.md`, with the harness's internal API, which 20-09 builds on (the runner, the seeded generator, the options checks).
</output>
