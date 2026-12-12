---
phase: 20-adapter-conformance-and-e2e-example
plan: 15c
status: complete
board_checkpoint: not triggered (four renames, proposed by the audit and approved by the CTO, none named in the signed draft or 19-FORMAT-DRAFT; every core rule ID is in the reserved lists)
---
# 20-15c Summary: the evidence vocabulary (draft §8.6, §2.1 rule 8)

`docs/evidence-rules.md` ("Evidence vocabulary" in the nav, after "Evidence") lists every rule ID and fact name MCPack writes: 179 rule IDs under 20 prefixes plus `record_too_large`, each with the record phases that carry it and its meaning; the 17 templates that build some of them, with their values; the reserved prefixes and IDs; and 11 fact names. It states the 2.x rule (IDs and fact names are added, never renamed or removed; a reader ignores ones it doesn't know), how the frozen lists work, and what is outside the catalogue: a rulebook's or an engine's own rule IDs, and the conformance suite's sample records. `docs/evidence.md` links to it where rule IDs and facts are described.

`test/evidence-vocabulary.test.ts` keeps it whole. It finds rule IDs by where their values go, not by their shape, and fails when the page misses one or lists one the code no longer writes.

**Commits** (`plan/20-15c-rule-catalogue`, from `feat/20-conformance-e2e` at 6240ec1):
- `0c056f8` test(20-15c): the evidence vocabulary test (fails: no catalogue);
- `cf35535` docs(20-15c): the catalogue, its nav entry and the links from evidence.md (Task 1);
- `d3f1cb0` docs(20-15c): this summary, first version;
- `9056d0b` test(20-15c): a refused run with an unreadable request names `hold.request_unreadable` once: the exact array (fails);
- `f21ba31` fix(20-15c): `finalRules`, and the catalogue's row;
- `07569e0` refactor(20-15c): the four renames the CTO approved, in `src/`, the tests, the catalogue and the CHANGELOG's Phase 20 notes;
- this update.

## The test

`src/` is compiled as `tsc -p .` compiles it (`ts.createProgram` from `tsconfig.json`), and the type checker follows every string literal and template literal to where its value ends:

- through locals, parameters (into the called function's references), returns (to the function's calls, including an interface method an object literal's function implements), object properties (to the declared property and its reads, destructuring included, or to the reads of an undeclared one), constant lookup tables (`table[key]`), `push`, `Object.freeze`, `??`, `||`, conditionals and spreads;
- a value that reaches a rule-ID property (`rulesFired`, `rule`, `rules`, or `RuleHit.id`) is a rule ID; the keys of an object that reaches `facts` are fact names (object literal keys, `facts.x = …`, `facts[key] = …`).

A template's values are fixed by the code: the span's literal type (`raw_scan.<reason>` from `RawScanReason | 'hook'`), or, for a span typed `string`, its callers' arguments and the object literals that fill it (`actorRules`'s `prefix`: `approval` and `dead_letter`). All 17 templates expand fully, and a test asserts it, so every ID they build is checked like a literal.

The checks:

| Check | What fails it |
|---|---|
| The catalogue, both ways | A rule ID, template or fact name the code writes and the page lacks, or one the page lists and the code doesn't write. A template row must also give exactly the code's values, so the page's Values column is checked. |
| M4 (§2.1 rule 8) | A core rule ID that `isReservedRuleId` refuses; the page's reserved lists not equal to `RESERVED_RULE_PREFIXES` and `RESERVED_RULE_IDS`. |
| Strays | A dotted string under a reserved prefix that isn't a rule ID and goes somewhere unknown (comparisons, fact keys, messages, discarded values and `path.join` file names are known), or a rule ID the code compares against that nothing writes (hold event types excepted, by `HoldEventType`). This catches an ID carried through a path the follower doesn't know. |
| The frozen lists | Any `test/fixtures/evidence-vocabulary-<version>.json` whose rule IDs or fact names the code or the page lost. Until the 2.0.0 file exists, `package.json`'s version must be below 2.0.0 (semver; a 2.0.0 prerelease is below). |

The conformance suite's seeded records (`src/conformance/records.ts`: `sample.deny`, `sample.hold`, `amount`, `currency`) are excluded by name, and a test asserts that they are exactly those four.

Self-checks run the same collector on a small virtual program (a custom compiler host): shorthand results, a helper's parameter, a frozen table read by key, `push`, a function's result, a `RuleHit` inside `Object.freeze`, a reserved bare ID, a literal-union template, a template fixed by its callers, fact keys from writes and a template key, a message and comparisons that are not IDs, and two strays. `foo.bar` fails M4 by name; a page missing an ID, listing a stale one, giving a template the wrong values, or with other reserved lists is named; a frozen list's lost entries are named.

Test first: the test was committed before the page existed. Against a page with one placeholder row per section it listed 212 problems: 179 rule IDs, 17 templates, 11 fact names, the two reserved lists, and the stale placeholders.

## Results

- **179 core rule IDs** (the draft's rough count was "about 120 literals"): 36 `plan.*`, 32 `hold.*`, 21 `dead_letter.*`, 21 `quota.*`, 18 `approval.*`, 14 `args.*`, 10 `target.*`, 5 `raw_scan.*`, 4 `journal.*`, 4 `rules.*`, 2 each of `engine.*`, `measure.*` and `caller.*`, and `role.not_visible`, `tool.unknown`, `call_tool.shape`, `clock.unavailable`, `evidence.buffer_full`, `gate.closing`, `settlement.contradicted` and `record_too_large`.
- **M4: passes.** Every core rule ID is under a reserved prefix or is `record_too_large`. Six reserved prefixes have no ID yet: `call`, `mcpack`, `response`, `run`, `schema`, `watch` (`tool` has one since the renames).
- **11 fact names:** the draft's nine (`effect`, `measure`, `unit`, `cumulative`, `target`, `target.<path>`, `target.<n>`, `mixedScript`, `nonAscii`) and two more the code writes: `hold.request_too_large` (`src/holds/admit.ts:408`, `true` on that refusal) and `operatorKey` (`src/pipeline/reserve.ts:1193`, the operator's pseudonym on `quota.operator_release`). Both date from Phase 18; under the `minimal` profile the store nulls them like every fact.

## The audit: rough names, and the four renames

The audit proposed four renames, none of them named in the signed draft or 19-FORMAT-DRAFT; under the 2.x rule they are free only until 2.0.0 ships. The CTO approved all four, and `07569e0` made them in `src/`, the tests, the catalogue and the CHANGELOG's Phase 20 upgrade notes (with who must change).

| Was | Now | Why |
|---|---|---|
| `plan.unknown_or_other_principal` | `plan.handle_not_string` | In a running gate it fires only for a `plan_handle` that isn't a string (`src/pipeline/stages.ts:714`); the `NO_PLANS` fallback that also uses it never runs in a gate. `plan.unknown` and `plan.other_principal_or_closed` already cover the cases its name says. |
| `role.unknown_tool` | `tool.unknown` | No role is checked: it is the startup tool list's check, for any caller (`src/gate.ts:1220`). `role.not_visible` is the role check. `tool` is reserved and unused. |
| `caller.check_failed` | `caller.check_unavailable` | The approver API's reason for it is `caller_check_unavailable`, and its siblings (`approval.engine_unavailable`, `approval.request_key_unavailable`, `approval.clock_unavailable`) say "unavailable": the hold stays as it was, and the decision can be made again. |
| `dead_letter.expired` | `dead_letter.retention_ended` | The hold doesn't expire: it stays `uncertain` and can still be settled; the request is deleted. Every other `dead_letter.*` ID is an operator's action, and it reads like `approval.expired`, a refused decision. |

Noted, no rename proposed (the page explains each):

- `plan.above_cap`, `plan.above_cap_limit`, `plan.over_cap_limit`, `plan.over_limits`: "above" and "over" for different things; four renames for wording.
- `quota.completed`, `quota.completed_late`, `quota.failed`, `quota.failed_error`, `quota.failed_timeout`, `quota.uncertain_error`, `quota.uncertain_timeout`: how a direct call's run ended, under `quota.` (the reserved `run.` is unused). Moving them would rename seven.
- `quota.reconcile` and `quota.reconciled`; `quota.operator_release` and `quota.operation_released`: near-identical pairs, all on paths no 2.0 caller reaches (below).
- `hold.completed`, `hold.expired`, `hold.uncertain` are also hold event types, with other scopes (the `hold.completed` event is also raised for holds that end refused or not done).
- `plan.not_the_holds` ("the hold's"); `plan.policy_changed` also fires for call holds without a plan; `plan.target_pattern` covers every plan-target failure that the call path splits into `target.<reason>`.
- `record_too_large` has no prefix, but it is in the signed `RESERVED_RULE_IDS`.

**Renames: what else changed.**

- `NO_PLANS` (`src/pipeline/stages.ts:119`), the pipeline's plan lookup when none is given, used the old ID for every handle, and so did two test fakes of a plan lookup (`test/pipeline.test.ts`, `test/plan-hints.test.ts`). `plan.handle_not_string` would misname a string handle with no plan, so they record `plan.unknown`, with the same hint. `NO_PLANS` never runs in a gate: the gate always passes its plan store.
- PL-2 (`test/pipeline.test.ts`) now also asserts the rule a refused handle records: `plan.handle_not_string` for `plan_handle: 42`, and the fake's `plan.unknown`.
- After the commit, `git grep` finds the old IDs outside `.planning/` only on the CHANGELOG's four rename lines, which name the old IDs so readers can match them.

## Findings for the CTO

1. **`journal.failed` records are lost.** The buffer marks the journal failed only when a commit throws `JournalFailedError` (`src/evidence/buffer.ts:366-368`); from then on the writer rejects every commit (`src/journal/file-store.ts:1072`), and `commitDenied` swallows the error. `docs/evidence.md` said the record is written; it now says it is lost and the log line and `refusedD9` still count the refusal (a deviation: more than a link).
2. **`hold.request_unreadable` appeared twice in `rulesFired`: fixed here.** The refusal is `hold.<refusal>` and its rule is the same string (`src/approvals/run.ts:543`), written at `queue.ts:474` and `dead-letter.ts:840`. Tests used `arrayContaining`. The two tests in `test/quota-key.test.ts` (the first approval's `completed` record, a re-dispatch's `dead_letter` record) now assert the exact array and failed first (`9056d0b`, received `['hold.request_unreadable', 'hold.request_unreadable']`). `finalRules` in `run.ts` (`f21ba31`) names the refusal, then its rule only when it is another ID; both writers use it.
3. **`hold.switch` is never written** (another engineer's fix branch; `src/journal/switch.ts` left alone here). ADR-004 defines the error class for "a hash-method switch found it running"; `src/journal/switch.ts:208-210` marks such a hold `uncertain` without the class and without an `uncertain` record.
4. **A wrap or proxy call that times out becomes `quota.completed_late` at once** (another engineer's fix branch; `src/backend.ts` and the timeout path left alone here; from the code, not reproduced): the timeout aborts the dispatch, the client backend turns the abort's rejection into an error result (`src/backend.ts:544`), and any late settlement after a timeout is recorded as completed (`src/pipeline/reserve.ts:820-834`). The operation then isn't uncertain for an operator. Worth a test.
5. **IDs no 2.0 path writes** (kept: the code builds them, and 2.x removes none): `raw_scan.hook` (no hook is configurable; both transports get `noopScan`); `quota.operator_release`, hence `quota.operation_released` and `settlement.contradicted` on a direct call (nothing calls `Quotas.release`); the reconcile family `quota.reconcile`, `quota.operation_*`, `quota.policy_changed` (the internal `mcpack/operation-id`, as 18-R1-C noted); `quota.failed_error`, `quota.uncertain_error` and `hold.lost_reply` through the gate (a throw becomes an error result); `quota.reconciled` (an allow, never recorded); `rules.no_entry` (startup refuses a rulebook without an entry); `hold.<status>` (`HoldStore.recordResult`, used only by tests).

## Deviations and draft differences

- `docs/evidence.md`'s D9 sentence about `journal.failed` corrected (finding 1), beyond the plan's links.
- `src/`, the CHANGELOG and eight existing test files changed for the fix and the renames, as the CTO directed (beyond the plan's `files_modified`).
- `NO_PLANS` and two test fakes record `plan.unknown` rather than the new `plan.handle_not_string` (above).
- Draft §8.6 lists nine fact names; the code writes eleven (above). The page and the test follow the code.
- Draft §8.6: "an ID or fact name in the last release's frozen list". The test checks every frozen list, which also holds a later list to every earlier one.
- Template rows are matched by their form with placeholder names ignored (the page names them for readers: `quota.failed_<cause>` for the code's `<rule>`), and by their exact values.

## Gates

Node 22.23.3, on `plan/20-15c-rule-catalogue` at `07569e0`, rebased on 6240ec1, after `npm run build`.

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| Plan verify: `npm run typecheck:test && npx vitest run test/evidence-vocabulary.test.ts test/guards.test.ts && npm run check:invisible && cmp README.md docs/docs.md` | pass: 2 files, 30 tests (13 new); 655 files clean; identical |
| `npm run test:coverage` (the full suite) | 110 files, 4,996 tests pass; statements 99.45% (floor 99%), branches 98%, functions 98.8%, lines 99.76% |
| `npm run test:multi` | 19 files: 67 pass, 1 skipped (T-D1, full volume: no 32 MiB ext4 at its mount point here; CI's `journal-multi` job mounts one) |
| `npx --no-install tsx test/harness/ph2-timing.ts` | PASS (1,000 calls per class, 3 repeats); its self-test (`--quick --inject-delay-us 200`) reports LEAK and exits 1, as it must |
| `npm run example:e2e` | all 26 checks PASS in 1.2 s |
| `check:invisible` | 655 files clean |
| Private terms (`grep -c -i -f ~/mcpack-local/private-terms.txt`) | 0 hits in each of the 20 files the branch changes |
| Secret-shape scan (`git log -p 6240ec1..HEAD`, ENGINEER-RULES) | nothing printed |
| Old IDs outside `.planning/` (`git grep`) | only the CHANGELOG's four rename lines |

The latency harness was not run (ENGINEER-RULES). The vocabulary test compiles `src/` once (about 4 s alone); its tests have a 120 s timeout, since none is about time.
