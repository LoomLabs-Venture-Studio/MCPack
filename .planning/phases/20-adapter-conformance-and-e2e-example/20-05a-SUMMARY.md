---
phase: 20-adapter-conformance-and-e2e-example
plan: 05a
status: complete
board_checkpoint: not triggered (no signed list, cap or line changed; no valid rulebook's policy hash moved; no dependency)
---
# 20-05a Summary: the risk-engine contract in core (B-20-11, open items 3 and 4)

A configured risk engine's output now meets the signed draft's §2.1 rule 4 exactly, through one output check, `readEngineOutput` in `src/engine/risk-engine.ts`, which `runEngine` applies and 20-05b's F1 imports. A reserved rule ID, a lone surrogate, an oversized `detail` or `hold.reason`, a `hold` that isn't an object, or an approver role outside `config.roles` makes the engine's answer `engine.error`, and the call or plan is denied. Output over 16 rules or 16 scores is cut as before and now logs the signed operator line once per engine version. The built-in rule engine is the reference engine: `createRuleEngine` brands what it makes, and only a branded engine may fire MCPack's reserved IDs. A rulebook condition or rolling cap ID that MCPack reserves is a startup error (open item 3).

**Commits** (`plan/20-05-conformance`, from `feat/20-conformance-e2e` at 576920b):
- `f8706ae` test(20-05a): a configured engine's output rules, failing first [B-20-11] (Task 1);
- `41b5672` feat(20-05a): the engine output rules, reserved rule IDs and the truncation line [B-20-11] (Task 1);
- `2c3f4a2` test(20-05a): rulebook rule IDs MCPack reserves, failing first (open item 3) (Task 2);
- `c259e3f` test(20-05a): write EC-7's BiDi and zero-width characters as escapes (a fix to `f8706ae`, below);
- `92f9d5c` feat(20-05a): rulebook rule IDs may not be MCPack's own (open item 3) (Task 2);
- this summary.

## Task 1: the engine output rules

**The lists.** `src/contracts.ts` exports `RESERVED_RULE_PREFIXES` (the 26 signed prefixes, in the draft's order) and `RESERVED_RULE_IDS` (`record_too_large`), as frozen `as const` arrays, also from the package root. The doc comments say how they change: until 2.0.0 the audit may add or remove entries; from 2.0.0 entries are only added. `isReservedRuleId(id)` lives in `src/engine/risk-engine.ts` (`contracts.ts` holds no runtime code). It is true when the part before the first dot is a prefix (so a bare prefix counts) or the whole ID is a reserved ID.

**The drift test.** `test/contracts.test.ts` adds both names to `SLICE` and a `PHASE_20_PENDING` map (both `§2.1 rule 8`; a comment says 20-15b removes it once `docs/contracts.md` holds the v1 block). Pending names skip the word-for-word v0 comparison and get an exact-value test instead: the lists in order, frozen, the root exports the same objects, no prefix contains a dot. A new test checks that every declaration of `contracts.ts` is in the slice. Every other declaration is still compared word for word with v0.

**One output check.** `readEngineOutput(raw, engine, roles?)` reads each field once (R1-A-10; scores in sorted key order, `hold` only for outcome `hold`), never throws, and returns the read output or a fixed problem text from `ENGINE_OUTPUT_PROBLEMS`. It reads uncapped; `sanitise` caps afterwards (critical first) and logs. New refusals, each `engine.error`:

| Field | Refused when |
|---|---|
| `rulesFired[].id` | reserved (`isReservedRuleId`) for an unbranded engine; a lone surrogate (any engine) |
| score key | a lone surrogate |
| `detail` | not a string, over `ENGINE_DETAIL_BYTES` (1,024) UTF-8 bytes, or a lone surrogate |
| `hold` (outcome `hold`) | present and not a plain object: a string, array, number, boolean or `null` |
| `hold.reason` | present and not a string, over `ENGINE_HOLD_REASON_BYTES` (256), or a lone surrogate |
| `hold.approverRole` | present and not a string of 1–64 UTF-8 bytes with no lone surrogate, or an `Object.prototype` member name; or `roles` given and not containing it |

An absent `hold` or `hold.reason` stays allowed; the internal reason stays `'engine'`, and neither field reaches evidence (rule 9). A getter or proxy that throws gives the problem `reading the output threw` (`unreadable`), still `engine.error`.

**Roles reach the check.** `RunEngineOptions` gains `roles?: ReadonlySet<string>`. `src/gate.ts` builds one frozen `engineOptions` with its configured role names (an empty set under `allowAll`, so any engine approver role is refused, as the rulebook's rule at `validate.ts:268-281` does) and passes it to the pipeline (stage 7), the runner (a run on approval's re-evaluation) and `createPlanStore`, which gains `engineOptions` and passes it to `runEngine` for `declare_intent`'s plan evaluation.

**The truncation line (rule 6).** When `sanitise` cuts rules or scores past 16 it writes, through `console.warn`, once per engine `name@version` per process, both parts through `escapeForDisplay`:

`MCPack: risk engine "<name>@<version>" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.`

The seen set holds at most 64 versions; after that nothing more is logged, so an engine whose version changes on every call can't grow memory. Exactly 16 of each logs nothing.

**The brand.** `createRuleEngine` adds each engine it makes to a module-private `WeakSet`; `isBuiltInRuleEngine(engine)` reads it. The output check skips only the reserved-ID test for a branded engine; every other rule 4 check still applies. P1-6's parity test passes unchanged. `{ ...engine }` and `{ ...RULE_ENGINE, evaluateCall }` copies, with the same name and version, get `engine.error` for `hold.threshold`; a branded engine with roles `{ lead }` still gets `engine.error` for approver role `owner`.

**Tests (EC-1 to EC-10), all failing at 576920b before `41b5672`:**
- `test/risk-engine.test.ts`: EC-1 reserved IDs (every prefix bare and dotted, `record_too_large`; look-alikes `holdings.x`, `my_engine.hold`, `callx`, `Hold.x`, `record_too_large.x`, `x.record_too_large` pass; the plan path), EC-2 lone surrogates, EC-3 the byte caps with a multibyte character at the edge (1,024 and 256 pass, 1,025 and 257 fail), EC-4 `hold` shapes, EC-5 approver role shape and membership, EC-6 the brand, EC-7 the truncation line (once over 100 calls, a second version once more, BiDi and zero-width escaped, 16 not logged) and its 64-version bound; and one `readEngineOutput` test (every problem key, fixed texts with no quotes, raw output read uncapped, brand respected).
- `test/run-on-approval.test.ts` (it has the gate fixture): EC-8 stage 7 gives the generic refusal and a `denied` record with `engine.error`; EC-9 a run on approval's re-evaluation gives `engine_unavailable` and the hold stays pending; EC-10 `declare_intent` gives `Plan denied.`. Each then succeeds with a configured role.

RE-1 to RE-5, R1-A-10 and P1-6 pass unchanged.

## Task 2: rulebook IDs (open item 3)

`readId` in `src/rulebook/validate.ts` refuses an ID for which `isReservedRuleId` is true, at both call sites (conditions at :333, rolling caps at :665), naming the field and the prefix:

- `MCPack: config.rulebook.tools["delete_rows"].denyIf[0].id is "hold.x", which is under MCPack's reserved prefix "hold."; rename it, for example under a prefix of your own.`
- a bare prefix: `… is "rules", which is MCPack's reserved prefix "rules"; …`
- the reserved ID: `… is "record_too_large", which is a rule ID MCPack reserves; …`

The paths follow the validator's existing form (`tools["pay"]`), not the plan's example (`tools.pay`). RV-1 covers all three shapes and every prefix at `denyIf`, `hold.when` and `rollingCaps`; RV-2 look-alikes load; RV-3 pins the example rulebook's policy hash as computed at 576920b (`sha384:c6115067…1a99fc`). The check runs at validation only; the manifest and fingerprint tests pass unchanged.

`CHANGELOG.md` gains two upgrade notes: under `config.riskEngine`, the engine output rules with the lists, the remedy (a prefix of your own) and the operator line; under `config.rulebook`, the rulebook check.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 (after each task, and on the final tree) |
| Task 1 verify (`risk-engine`, `contracts`, `pipeline`, `run-on-approval`, `declare-intent`) | 5 files, 170 tests passed (final tree) |
| Task 2 verify (`rulebook`, `manifest`, `fingerprint`) | 3 files, 192 tests passed (final tree) |
| `npm run test:coverage` after Task 1 | Exit 0: 97 files, 4,254 tests; statements 99.5% |
| `npm run test:coverage` after Task 2 | Exit 0: 97 files, 4,257 tests; statements 99.5% (floor 99%), branches 97.97%, functions 98.88%, lines 99.77%; `src/engine` 100% in every column, `src/rulebook` 100% statements |
| `npm run check:invisible` | First run exit 1: EC-7 (`f8706ae`) had raw U+202E and U+200B; `c259e3f` writes them as escapes. Then exit 0, 586 files clean |
| `npm run test:multi` | Not run: nothing in the journal, duties or evidence paths changed |
| Latency | Not run locally (CTO's instruction) |

## Deviations

1. **Two commits per task.** Each task's tests were committed first and seen to fail, then the change (as 20-03 did), plus `c259e3f`, which fixes `f8706ae`'s raw characters.
2. **Files outside `files_modified`:**
   - `test/run-on-approval.test.ts`: EC-8 to EC-10 need a gate with roles, holds and a runner, which this file's fixture provides. Its EC-10 reads the plan's `deny` record (phase `plan`).
   - `test/declare-intent.test.ts`: its plan engine fired `engine.rule`, now under a reserved prefix; it fires `risk.rule`. No other expectation changed.
3. **The drift test accepts `Object.freeze(<literal> as const)`.** The "no runtime logic" check allowed only bare `as const`; the plan asks for frozen lists. The check now accepts that one wrapper, and only around a literal.
4. **`readEngineOutput(raw, engine, roles)`**, not `(raw, roles)`: the brand is read from the engine. It, `ENGINE_OUTPUT_PROBLEMS` and the two byte caps are exported from `risk-engine.ts` for 20-05b, not from the package root.
5. **`hold: null` with outcome `hold` is refused** (B-20-11's "isn't an object"); an absent `hold` is allowed.
6. **The `unreadable` problem text** for a throwing getter is new. Such output was `engine.error` before too.
7. **The log-once set is bounded at 64 engine versions**, after which nothing more is logged (the plan's example). The signed rule 6 doesn't bound it; unbounded, an engine whose version changes on every call would grow memory. **Accepted by the CTO** (plan check, m8); 20-15b puts the bound in v1 §2.1.

## ADR change log (for the Phase 20 revision)

- **ADR-004 v1, `RiskEngine` rule 4:** the refusals in the table above; `approverRole` is checked against `config.roles` (none under `allowAll`) at stage 7, the run on approval and `declare_intent`.
- **Rule 6:** the signed line, once per escaped `name@version` per process, at most 64 versions remembered (deviation 7, accepted by the CTO; 20-15b adds the bound to v1 §2.1).
- **Rule 8:** the lists are exported as `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`. "The built-in rule engine is core's own and isn't checked" becomes: an engine made by `createRuleEngine` is exempt from rule 8 only, by a brand that can't be copied.
- **Rulebook (new):** a condition or rolling cap ID that MCPack reserves is a startup error.

## For the CTO

- **For 20-15:** (a) the draft's §11 open item 3 calls both `readId` call sites condition IDs; :665 is a rolling cap's ID, which doesn't reach evidence today. The check applies there as signed ("both call sites"), so this corrects the wording, not the behaviour. (b) The rulebook check has no B-20 number in Appendix B.
- **Side effect worth keeping:** `engine` is reserved, so a configured engine can no longer fire `engine.timeout` or `engine.error` itself, which `run.ts`'s `engineFailed` reads to answer `engine_unavailable`.
