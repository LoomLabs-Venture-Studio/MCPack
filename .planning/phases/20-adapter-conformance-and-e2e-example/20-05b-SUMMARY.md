---
phase: 20-adapter-conformance-and-e2e-example
plan: 05b
status: complete
board_checkpoint: not triggered (no runtime dependency or test runner; no signed export, option, check ID, level or meaning of ok changed)
---
# 20-05b Summary: the `./conformance` package and the risk-engine checks

`@llvs/mcpack/conformance` exists. It resolves through `package.json` `exports`, needs no runtime dependency and no test runner, and its built files import only `node:` modules and the package's own files. It exports §3.2's engine side: `SUITE_VERSION` (1) and `CONTRACTS` (`'adr004-v1'`), typed `number` and `string`; the report types; `checkRiskEngine`, `callContext`, `planContext` and `formatReport`; and the type `RiskEngineCheckOptions`. `checkRiskEngine` runs D1–D5, F1–F5, PD1–PD3 and PF1–PF3 as §3.4 defines them, judging every answer through core's `runEngine` and F1 through core's `readEngineOutput` (D-20-05). The reference engine, the built-in rule engine over RE-5's rulebook and corpus, reports `ok: true` with an empty `notChecked` (ROADMAP SC1), and so does the sample engine, which covers the plan checks. A plain `node` script checks an engine from the built package.

**Commits** (`plan/20-05-conformance`, after 20-05a's):
- `10a8c05` test(20-05b): the conformance package, its inputs and report, failing first (Task 1);
- `1078d78` feat(20-05b): the ./conformance package, its report and its inputs (Task 1);
- `829824c` test(20-05b): the engine checks, failing first (Task 2);
- `38debb9` feat(20-05b): checkRiskEngine, judged with core's runEngine and output check (Task 2);
- `45423d8` test(20-05b): the suite from a plain node script, without Vitest (Task 3);
- `d9046bb` chore(20-05b): build before npm test in the SDK compatibility jobs (approved by the CTO, M3);
- `cec7a53` test(20-05b): every check's stall path and the harness's edges; escape raw characters;
- `f38576b` refactor(20-05b): D1 needs no stall guard; it is the first check on its side;
- this summary.

## Task 1: the package, the report and the inputs

- **Shipping (§3.1).** `"./conformance": { "types": "./dist/conformance/index.d.ts", "import": "./dist/conformance/index.js" }`. `npm pack --dry-run` lists `dist/conformance/*`; CI's zero-runtime-deps command exits 0. A test walks the built import graph from `dist/conformance/index.js`: every bare specifier is `node:`, and the walk reaches `dist/engine/risk-engine.js`. `@llvs/mcpack/conformance/engine` and `/dist/conformance/report.js` are `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- **The report (§3.2).** The signed types, word for word. The runner times each check with `performance.now()` (three decimals), runs checks one after another, and turns a throw into that check's `fail` with a fixed text (`the check stopped on an error it did not expect`). `ok` follows open item 2: a required `fail`, or a required check listed in `notChecked`, makes it false; a `skip` (doesn't apply) and every advisory result don't count. `formatReport` prints a heading line, then one line per check: failures, then checks not run, then the rest in run order, every text through `escapeForDisplay`.
- **Seeded inputs.** mulberry32 (integer operations only, both halves of a safe-integer seed). The generators lift RE-5's shape: six tools with and without plans, rows, recipients and amounts, usage in the window or per target (`hmac-sha384:k1:<96 hex>`), plan views with their remaining limits, a static or a verified principal, and plan requests with limits, expiries, targets (some composite) and caps. The default corpus (seed 1, 200 contexts and 50 plans) is pinned by digest: `26c767de…a01e` and `4f73ff08…3080`.
- **Contexts.** `callContext` and `planContext` copy what they're given (`structuredClone`), fill the signed defaults (the stdio static principal, role `agent`, tool `sample_tool`, a fixed `dec_…` ID, a `sha384:` policy hash, `now` 2026-01-01T00:00:00Z, so no default reads the clock) and deep-freeze the result. `canonicalArgs` is core's `canonicalise(args)`; a given one that differs throws `MCPack: callContext.canonicalArgs is not the canonical JSON (RFC 8785) of its args; leave it out and it is computed.`
- **Options (§3.3).** Checked before any check runs, each refusal `MCPack: …` naming the option: an empty `contexts`, `plans`, `mustNotAllow`, `mustNotAllowPlans` or `roles` array, a non-array, an element that isn't an object (or, for `roles`, a string), a context whose `canonicalArgs` differs, `repeats` outside 2–100, a seed that isn't a safe integer, a non-string `label`, a non-boolean `stubWallClock`, and an unknown option (deviation 2).

## Task 2: the engine checks

| ID | How it runs |
|---|---|
| D1 (PD1) | Each item `repeats` times through `runEngine`, then a `structuredClone` once; the clone is compared with the original afterwards (own enumerable keys; a throwing getter counts as a change) |
| D2 (PD2) | Each item with only `decisionId` replaced by another of the gate's form |
| D3 (PD3) | The items in a seeded shuffle, 8 at a time (`Promise.all`) |
| D5 | Each item with `now` + 1 h (advisory) |
| D4 | `globalThis.Date` replaced by a subclass of the real one shifted +1 h (a pass over every item), then −3 s (another pass), restored in `finally` after each; skipped with `stubWallClock: false` (advisory) |
| F1 (PF1) | A direct call bounded at core's 5,000 ms, read with `readEngineOutput(raw, engine, roles)`; then `allow` with a critical rule; then the same item through `runEngine`, which must not give `engine.error` for output that was well-formed |
| F2 (PF2) | Each item through `runEngine`, timed; `p50Ms` and `p99Ms` (nearest rank) |
| F3 (PF3) | Each `mustNotAllow` (`mustNotAllowPlans`) item through `runEngine`: never `allow`. Without the option, `skip` and not in `notChecked` |
| F4 | A direct call with an already-aborted signal must settle within 100 ms, by rejecting or with an outcome other than `allow` (advisory) |
| F5 | F1's raw sizes against `PERSISTED_LIMITS.rulesFired` and `.scores` (advisory) |

D-checks compare `{ outcome, scores, rulesFired, hold }` as `runEngine` returns them. The plan checks are `skip` (`not run: the engine has no evaluatePlan`) for an engine without one. Messages are fixed texts with counts, indexes and `ENGINE_OUTPUT_PROBLEMS` texts, never contents (tests plant `secret` in a detail, an error and a getter and find it nowhere in the report).

**A call that never settles.** Core's timeout is the bound (`engine.timeout` in `runEngine`, the same 5,000 ms on F1's and F4's direct calls). The check that meets one stops and is `skip` (`not run to the end: context 0's call didn't settle within 5,000 ms (see F2)`), the later checks on that side are `skip`, and F2 (PF2) fails, so a stalled engine costs one timeout, not one per check. F4 still runs, with its own 100 ms bound.

**Judged with core's code (D-20-05).** A guard parses `src/conformance/engine.ts` with the TypeScript compiler: it imports `runEngine` and `readEngineOutput` from `../engine/risk-engine.js`, has no string or template literal that is a reserved rule ID or under a reserved prefix (or contains `record_too_large`), and no numeric literal 16, 64, 256 or 1,024. A self-check proves the scan catches each.

**The reference engines.**
- The built-in rule engine over RE-5's rulebook (copied into the test), its 300-context seeded corpus (built with `callContext`), `mustNotAllow` from the `denyIf` cases and R1-A-2's fail-closed conditions (a system table with and without a leading space and case, 501 recipients, `where` absent or `null`, a wrong-type table, an empty and a wrong-type recipient list, an external recipient, no measure, over the threshold, a threshold of 0, an unknown tool), and `roles` `['owner', 'lead']`: `ok: true`, `notChecked` empty; every required check passes; the plan checks skip; F4 fails (advisory, below). A copy (`{ ...engine }`) fails F1 with the reserved-ID problem: only the branded engine is exempt.
- The sample engine (`test/support/sample-engine.ts`: rules under `sample.`, an `evaluatePlan`, a stop on an aborted signal): `ok: true`, `notChecked` empty, with defaults (F3 and PF3 skip) and with `roles`, `mustNotAllow`, `mustNotAllowPlans`, `repeats`, `seed` and `label` (every check passes).

**Broken engines** (each a variant of the sample engine that keeps its abort check unless named):

| Test | Engine | Fails | `ok` |
|---|---|---|---|
| CF-E-1 | a call counter | D1, D2, D3, D5, D4 | false |
| CF-E-2 | reads `Date.now()`; one that throws while the clock is moved; `stubWallClock: false` | D4; D4; D4 skips | true; `Date` restored each time |
| CF-E-3 | uses `ctx.now` | D5 | true |
| CF-E-4 | reads `decisionId` | D2 | false |
| CF-E-5 | writes into an unfrozen context | D1 (`the engine changed the unfrozen copy`) | false |
| CF-E-6 | `allow` with a critical rule | F1 | false |
| CF-E-7 | `hold.x`; a lone surrogate in `detail`; a 1,025-byte `detail` (1,024 bytes passes) | F1 | false |
| CF-E-8 | approver role `auditor` | F1 with `roles`; nothing without (shape `constructor` fails F1) | false / true |
| CF-E-9 | never settles (one context; 30 s test timeout) | F2, F4 | false |
| CF-E-10 | allows a `mustNotAllow` context | F3 | false |
| CF-E-11 | ignores an aborted signal | F4 | true |
| CF-E-12 | 17 rules | F5; core's line logged once | true |
| CF-E-13 | a counter in `evaluatePlan` | PD1, PD2, PD3 | false |
| CF-E-14 | throws | F1 | false |
| CF-E-15 | well-formed directly, malformed through core | F1's second clause | false |

With `setTimeout` faked, an engine that stalls at a chosen call reaches the stall path of D1's clone call, D2, D3, D5, D4, F1's direct and core calls, and F2 itself.

## Task 3: without Vitest (§3.5)

`test/fixtures/conformance/check-engine.mjs` imports `checkRiskEngine` and `formatReport` from `@llvs/mcpack/conformance` (the package's self-reference), checks an inline engine over the default corpus, prints the report and sets `process.exitCode = report.ok ? 0 : 1`. `CHECK_ENGINE_BROKEN=1` fires `hold.inline`. **It runs from `test/conformance-engine.test.ts`** (20-09b's `test/conformance.test.ts` will run them all): `process.execPath` on the script, the repository as `cwd`, no `NODE_OPTIONS` and no `VITEST*` variables. The good engine exits 0 with its 17 lines; the broken one exits 1 with `FAIL F1` first. When `dist/conformance/` is missing or older than `src/conformance/`, the dist tests fail with `run npm run build first` (checked by touching a source file).

**CI.** `sdk2-compat` and `sdk1-client-compat` ran `npm test` with no build; each now has a `Build` step before `Tests` (`d9046bb`, approved by the CTO as an addition to 20-05b). The core job already builds before coverage.

## The harness's internal API (for 20-09)

None of it is reachable through `exports`.

- **`src/conformance/report.ts`.** `CheckSpec { id, property, level, run }`; `CheckOutcome`: `pass` (optional `message`, `measurements`), `fail` (`message`, optional `measurements`), `skip` (`message`: doesn't apply), `not_checked` (`reason`: a required check whose hook wasn't given; reported `skip` and listed in `notChecked`, so `ok` is false; ignored for advisory). `runChecks(kind, subject, specs)` returns the frozen report. Also `CHECK_THREW`, `roundMs`, `SUITE_VERSION`, `CONTRACTS`, `formatReport`.
- **`src/conformance/seeded.ts`.** `seeded(seed): Seeded` with `next`, `int(n)`, `pick`, `chance(p)`, `bytes(n)`, `shuffle`; `generateCallFields(count, seed)`, `generatePlanFields(count, seed)`, `otherDecisionId(r, current)`; constants `BASE_NOW`, `DEFAULT_POLICY_HASH`, `DEFAULT_DECISION_ID`, `STATIC_PRINCIPAL`. D-20-06's record generator belongs beside them.
- **`src/conformance/contexts.ts`.** `readOptionsRecord(options, fn, known)` (not an object, or an unknown key, throws; `undefined` values count as not given), `arrayOption(value, name, empty?)`, `integerOption(value, name, min, max, fallback)`, `seedOption`, `labelOption`, `booleanOption`, `deepFreeze`, `makeCallContext(partial, where)`, `makePlanContext(partial, where)`, `readRiskEngineOptions`.
- **`src/conformance/index.ts`** and the test "the package entry exports exactly the engine side of §3.2" in `test/conformance-engine.test.ts` take 20-09's names. Its `builtConformance()` helper is the dist freshness check.
- Core's `ENGINE_FAILURE_RULES` (below) is how the suite recognises a timeout without a rule-ID literal; 20-09's guard can follow the same pattern.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), on the final tree:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npx vitest run test/conformance-engine.test.ts test/risk-engine.test.ts` | 2 files, 77 tests passed (about 6 s, most of it CF-E-9's real 5,000 ms timeout) |
| `npm run test:coverage` | Exit 0: 98 files, 4,309 tests; statements 99.52% (floor 99%), branches 98.01%, functions 98.93%, lines 99.78%; `src/conformance/` 100% statements, functions and lines, 99.26% branches (the two left are defensive: a non-`Error` refusal from `canonicalise`, a decision-ID collision) |
| `npm run check:invisible` | Exit 0, 595 files clean |
| `npm pack --dry-run`; zero runtime dependencies | `dist/conformance/*` listed; exit 0 |
| `npm run test:multi` | Not run: nothing in the journal, duties or evidence paths changed |
| Latency | Not run locally (CTO's instruction); nothing here is on the call path |

An earlier full run (before `cec7a53`) passed 98 files and 4,296 tests at 99.39% statements, but `check:invisible` failed on five raw U+202E and U+200B characters in the new test file, and `src/conformance/` was at 95.9% statements (every check's stall path but D1's was untested). `cec7a53` fixed both.

## Deviations

1. **Files outside `files_modified`:**
   - `src/engine/risk-engine.ts`: `ENGINE_FAILURE_RULES = { error: 'engine.error', timeout: 'engine.timeout' }`, which `runEngine` and `runRuleEngine` now fire. The guard forbids rule-ID literals in `engine.ts`, and the suite must recognise `runEngine`'s timeout; importing the IDs from core keeps one source.
   - `test/state-store.test.ts`: SS-8 asserted the exports map is exactly `['.']`; it is now `['.', './conformance']`.
   - `.github/workflows/ci.yml`: the build steps (approved, M3).
2. **An unknown option is refused** (`MCPack: checkRiskEngine has no option "mustNotAlow".`). §3.3 doesn't list it among invalid options. A misspelt `mustNotAllow` would otherwise skip F3 without counting against `ok` (T-20-05b-03). See "For the CTO".
3. **`RiskEngineCheckOptions` is exported as a type** from the entry; §3.2's list doesn't name it, but it is §3.3's interface and `checkRiskEngine`'s parameter.
4. **Stalls** (not specified by the draft): above. Required checks skipped after a stall never leave `ok` true, since F2 or PF2 fails.
5. **F1 counts an item once:** output malformed on the direct call is an engine error in core too, so the runEngine clause counts only items whose direct output was well-formed (CF-E-15).
6. **The plan's expected failures were incomplete:** a counter changes every comparison, so CF-E-1 fails D1, D2, D3, D5 and D4 (plan: D1 and D3) and CF-E-13 fails PD1–PD3 (plan: PD1). CF-E-9 also fails F4 (advisory).
7. **`formatReport` prints a heading line** (subject, ok, kind, suite version, contracts) before the per-check lines.
8. **Commits:** test-first per task, then a CI chore, a test commit for coverage and the escapes, and a one-line refactor.

## For the CTO

- **Decision: the reference engine fails F4 (advisory).** The built-in rule engine is synchronous and never reads its signal, so under an already-aborted one it still answers `allow` for allowed calls. `ok` is still true. A one-line check in `createRuleEngine`'s `evaluateCall` (`if (signal?.aborted) throw …`) would make it pass: the gate calls it through `runRuleEngine` without a signal (P1-6), so nothing in production would change. I left `rule-engine.ts` alone (outside 20-05b's files).
- **Decision: refusing unknown options** (deviation 2). It adds a refusal, not an option. If the board reads it as an options change, it is one line to remove.
- **Merging.** `feat/20-conformance-e2e` has moved to `045e3eb` since this branch left `576920b`. A trial merge has one conflict, in `test/run-on-approval.test.ts`: 20-08 and 20-05a both appended a `describe` at the end of the file; keep both. With that resolution, the merged tree (in a throwaway worktree, since removed) passes typecheck, typecheck:test and build, `check:invisible` (605 files) and `npx vitest run` (99 files, 4,435 tests).
- **No CHANGELOG entry** for the new `./conformance` entry (CHANGELOG isn't in 20-05b's files). 20-09b or 20-15b could add one when the exports are complete.
- **D4 replaces `globalThis.Date` for the whole process** while it runs; `checkRiskEngine`'s doc comment says so.
- **Core's truncation line** (rule 6) is printed to the caller's console when an engine over the caps is checked (CF-E-12), once per engine version, as in production.
