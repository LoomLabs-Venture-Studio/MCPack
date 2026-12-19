---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-29d
requirements: board decisions 3 and 5 at close-out (`21-CONTEXT.md`, 2026-12-19); `21A-PHASE-GATE.md` §8 item 9, §9 questions 3 and 5; draft 2.3, 2.5
status: complete (awaiting CTO review)
---

# 21A-29d Summary: watch records name the plan; `CallContext.remaining` set in neither mode

Branch `plan/21a-29d-board-answers`, from the phase branch's `60c9ea9`. Not pushed.

**Board checkpoint: did not fire.** No signed format or draft text changes beyond the two decisions. `planId` is an existing field of every caller record (string or null); only its value on a watch record changes. `CallContext.remaining` stays in the type; the one contract-block change is a doc comment on it, word for word in `src/contracts.ts` and `docs/contracts.md` (the type is unchanged; 29c set the precedent with `PERSISTED_LIMITS`). No rule ID or fact name is new, so `docs/evidence-rules.md` is untouched.

## Commits

| Commit | What |
|---|---|
| `4aca311` | feat: decision 5. `authorizeUnreserved` (`src/pipeline/reserve.ts`) writes `planId: call.plan?.id ?? null` on both records; tests; W-plan vector; `docs/watch-mode.md`, `docs/contracts.md` §9.10, CHANGELOG |
| `aec1f39` | refactor: decision 3. The watch context's `remaining` spread removed (`src/pipeline/stages.ts`); doc comment on the field; §9.10 and `docs/watch-mode.md`; CHANGELOG; tests |
| (this file) | docs: summary |

## Decision 5: what I found first

1. **Enforce's rule.** A record names `call.plan?.id`, where stage 6 sets `plan` on the staged call only for a tool with `needsPlan`, after the plan check passes **and** the rolling caps have room (`stages.ts`, enforce loop). So enforce's `authorized`/`completed` (via the operation's `planId`), `held` and a stage 7, 8 or 9 `denied` record name the plan; a rolling-cap refusal is recorded from `base` and names none, as do refusals at or before the plan check. Watch's `watched()` sets `staged.plan` at the same point, after the same two checks, so writing `call.plan?.id ?? null` mirrors enforce exactly, with no new rule. Enforce's own calls reach `authorizeUnreserved` only for a tool without a rulebook entry, which never has a plan: enforce records are unchanged (the gate-level test asserts enforce's table).
2. **Which plans can be named.** Both: a watch plan enforce would have approved (`watch.wouldBe: null`, under `admission/watch/...`) and an enforce plan a watch copy sees (checked as enforce checks it, usage taken as zero). A would-be held or denied watch plan is `plan.pending` / `plan.unknown` in a watch copy, so it is never named.
3. **Record sizes.** The predictions don't move: `enforceRecordFits` (the `'record'` prediction) and stage 8's prediction (`createHoldChecks`, `admit.ts`) already built enforce's records with `call.plan?.id`. 21A-23's H1 to H5 are enforce `held` records, already at a 27-character plan ID: unchanged. E and D are enforce records: unchanged. **W and W-raw are watch records** built with `planId: null` and `wouldBe` `rolling_cap`, which still names no plan under the mirror. But a watch record whose would-be comes from stage 7 on now carries the ID, so the watch maximum grows: **W-plan** (stage `engine`, a 27-character ID) is 18,614 / 16,472 after step 3 / 11,525 fitted, 20 bytes over W (25 for the ID, 5 fewer for the stage name), same outcome (`cut: ['meta', 'scores']`). Pinned in the 21A-23 test; W's comment no longer says a watch record names no plan. The watch record is fitted by steps 1 to 7, so it always fits.

## Decision 3

Watch's stage 7 context lost the `remaining` spread; nothing else computed or read it. `docs/contracts.md` (the field's doc comment and §9.10) and `docs/watch-mode.md` say 2.0 sets it in neither mode and an engine must not depend on it.

**Conformance suite:** its docs never mention `remaining`. Its seeded corpus (`src/conformance/seeded.ts`) gives `remaining` on plan contexts (`mode: 'enforce'`), and `test/conformance-engine.test.ts` asserts the corpus has some. Left unchanged: the suite judges an engine against ADR-004 v1's type, which keeps the optional field (2.1 may fill it, option (b)), so an engine must still accept it. Removing it would shift every later seeded context (the generator draws inside that branch) and is a suite change (`SUITE_VERSION`), outside this plan. CTO's call if wanted.

## Tests

| Test | What | At `60c9ea9` |
|---|---|---|
| `test/watch-plan-records.test.ts` (new, 1) | One script through a watch and an enforce gate (`startGate`, real file store, a rolling cap on refunds): per call, watch's `authorized`/`completed` name the plan enforce's records name (planned call; stage 7 hold; rolling cap null; no plan, unknown handle, target not in plan, a no-plan tool with a handle: null). Enforce's table asserted. Both chains verify, `mcpack journal verify` exits 0 | fails (watch names null) |
| `test/watch-plans.test.ts` (+2) | A watch plan and an enforce plan named in both records, equal to an enforce copy's; a would-be held plan and a target the plan doesn't name write null | first fails; second passes (guard) |
| `test/watch-quotas.test.ts` (1 changed, +1) | The watch engine's context has no `remaining`; under a plan with limits neither a watch nor an enforce engine gets it | both fail |
| `test/evidence-records.test.ts` (21A-23 test, +W-plan) | The figures above | passes (fitting code unchanged) |

## For the CTO

- `21A-PHASE-GATE.md` §8 item 9 and `ADR-004-v1-HISTORY.md` B.5 item 9 still say a watch copy gives `remaining` and a watch `authorized` record carries `planId: null`; only the `auto` part still holds. Not edited here (the gate file is yours, and 29e runs in parallel); 29c left item 18 the same way.
- The example's planned refund now names its plan in watch; 24b dropped the old check tying a call to its plan for this reason. Not restored here.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` (after staging, each commit) | 904 files clean |
| `npm run test:coverage` | 149 files, 7,138 tests pass; statements 99.39% (floor 99) |
| `npm run test:multi` | 25 files, 91 passed, 1 skipped (the ext4 case, CI's mount) |
| `npx tsx test/harness/rc21a-self-check.ts` | PASS, 32 passed, 0 failed |
| `npm run example:e2e` | exit 0, all 23 checks |
| Private-terms grep over `git diff --name-only 60c9ea9...` | nothing |
