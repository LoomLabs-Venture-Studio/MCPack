---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-06
requirements: B-21A-23 (engine half), draft 4 "Counted before any cap", 5.2, 5.3 "Bounded at their source"
status: complete (awaiting CTO review)
---

# 21A-06 Summary: stage 7's outputs

Branch `plan/21a-06-stage7-outputs`, from `feat/21a-enforce-watch-meta` (`2b46041`). Not pushed.

## Commits

| Commit | What |
|---|---|
| `65724bf` | feat(21A-06): the risk engine's identity read once and frozen; the full hit list beside each capped decision (Task 1) |
| `aa90269` | feat(21A-06): stage 7's scores on authorized, held and a stage-7 denied record (Task 2, with the changelog line) |
| (this file) | docs(21A-06): summary |

## 1. What changed and why

- **Frozen identity (`src/serve.ts`, `readRiskEngine`).** Reads `name`, `version`, `evaluateCall` and `evaluatePlan` once; `name` and `version` must be 1 to 64 UTF-8 bytes without a lone surrogate (startup error `MCPack: config.riskEngine.<field> must be 1 to 64 UTF-8 bytes without a lone surrogate.`); returns a frozen copy whose methods call the engine with its own `this`. Decisions (`sanitise`, `failed`), records, hold admission and the fingerprint already take `assembled.riskEngine`, so they use the copy with no edit to `fingerprint.ts` (it needed none). The built-in rule engine is returned as it is (already frozen; copying it would lose rule 8's exemption).
- **Full hit lists (internal).** `noteEngineHits` / `engineHitsOf` in `src/engine/rule-engine.ts`: a `WeakMap` from a `Decision` to `{ holdIds, capped }` (sorted distinct IDs of every hit before any cap; `capped` when the engine's own cap dropped at least one distinct ID). Set by `createRuleEngine` (before its slice: a threshold seventeenth is in the list), `sanitise` (a configured engine's hits as `readEngineOutput` read them) and `failed` (the failure rule). A side table keeps `Decision`, `runEngine`'s and `runRuleEngine`'s signatures and the conformance suite unchanged.
- **Scores.** `mergeScores` (exported from `stages.ts`) merges by maximum per name, first 16 names sorted. Stage 7 puts the result on the staged call (`StagedCall.scores`, internal), also for a deny. `authorized` (reserved, unreserved and reconcile paths: `reserve.ts`), `held` (`admit.ts`) and `denied` at stage 7 (`gate.ts`, only when `outcome.stage === 7`) write it; absent when empty. A run's call is built outside stage 7 and has none. The `authorized` memo keys include the scores, so a retry with other scores can't reuse a stale record.

## 2. Decisions

- Side table (WeakMap) rather than a field on `Decision`, for "internal addition beside the capped Decision".
- `capped` counts distinct IDs (17 hits repeating one ID drop nothing).
- 21B hook point is a comment in stage 7 and in the `completed` record builder.

## 3. Deviations and files outside `files_modified`

- `src/pipeline/reserve.ts` and `src/gate.ts` (the `authorized` and stage-7 `denied` writers live there, not in the plan's list).
- `test/run-on-approval.test.ts` (its gate fixture runs hold, run and refusals; `testEngine` gained `scores` and an optional role), `test/state-store.test.ts` (one line: `assemble(...).riskEngine` is now a copy, `toBe` became `toMatchObject`), `test/risk-engine.test.ts` (same, plus new tests). Plan-listed `test/evidence-records.test.ts`, `test/holds.test.ts`, `test/conformance-engine.test.ts`, `src/state/records.ts`, `src/contracts.ts`, `docs/contracts.md`, `src/manifest/fingerprint.ts` needed no change (`CallerEvidenceRecord.scores` already existed; `contracts.test.ts` passes).
- `CHANGELOG.md`: one line under "### Phase 21 (in progress)".
- Wiring only: the pipeline doesn't read `engineHitsOf` yet; 21A-07b and 21A-16a do.

## 4. Tests

10 new or changed tests fail with `src/` at `2b46041`: 5 in `test/risk-engine.test.ts` (4 new, 1 changed assertion) and 5 new in `test/run-on-approval.test.ts` and `test/pipeline.test.ts` (4 scores cases, `mergeScores`). New cases: 17 hits (rule engine and configured), duplicates, failure rule, getter read once, 64 and 65 bytes, empty, lone surrogate, scores on held, direct, unreserved, stage-7 denied, none on a run, completed, approval, stage 5 and stage 8 refusals, 17 names.

## 5. Gates (Node 22.23.3)

build, typecheck, typecheck:test, check:invisible (760 files) pass. `test:coverage`: 117 files, 5,346 tests pass; statements 99.43%. `test:multi`: 21 files, 77 passed, 1 skipped (T-D1 full volume). `example:e2e`: all 30 checks PASS. Private-terms grep: 0 on every changed file.

Latency `--gated --quick` (not judged, n=1): run 1 with plan N=1 0.333 ms, N=32 22.253 ms; without plan N=1 0.034, N=32 1.441. Rerun: 0.451 / 20.689; 0.016 / 2.786. Base `2b46041` on this machine: 0.771 / 23.256; 0.225 / 4.105. So N=32 with a plan sits over the 20 ms limit at base too (WSL2 noise); nothing here moved it. The harness exited 0.

## 6. For the CTO

- The plan names `reserve.ts` and `gate.ts` nowhere; add them to the merge-order table for 07a and 07b, which also edit the record builders.
- 07a's fitting must treat `StagedCall.scores` (already sorted, at most 16) as input; `worstAuthorized` in `admit.ts` already assumes 16 maximal scores.
