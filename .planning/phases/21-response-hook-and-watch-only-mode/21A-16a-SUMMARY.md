---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-16a
requirements: A-21, N6, hold limit 4 of draft 5.3 (A-29), B-21A-11, B-21A-28 (stored-hold part), draft 4 except the legacy pass
status: complete (awaiting CTO review)
---

# 21A-16a Summary: two sources holding for different approver roles

Branch `plan/21a-16a-two-sources`, from `feat/21a-enforce-watch-meta` (`102c9b2`), then merged with the phase branch (21A-09a, `config.enforce`). Not pushed.

**Board checkpoint: did not fire as written, with one figure for the CTO (section 3).** HS fits with 4 alternates and refuses with 5, as the draft says, but measures 15 bytes under the draft's figures. A `v: 1` call hold, plan and plan hold still read after the bump (the committed pre-rename journal in `test/quota-key.test.ts` restarts and its holds are viewed and decided).

## Commits

| Commit | What |
|---|---|
| `9a09c48` | feat(21A-16a): holders, roles, digest and `v: 2`; FU-13 per holder; plans; startup proof; tests; rule IDs; changelog |
| `39feeb9` | merge: feat/21a-enforce-watch-meta into 21A-16a (21A-09a's config.enforce) |
| (next) | test(21A-16a): the startup proof tests through `assembleEnforcing` |
| (next) | test(21A-16a): a pre-21A hold in a committed journal ends `rules.other_hold` |
| (this file) | docs(21A-16a): summary |

## 1. What changed

- **Stage 7 keeps every engine's answer** (`EngineRun { member: 'rules' | 'engine', decision }`, `stages.ts`) and gives them to `admitHold` as a third argument (`gate.ts` forwards it). Shared logic lives in `hold-store.ts`: `holdersOf`, `fullRuleIds`, `holdUnionSize`, `holderRole`, `holdMembersOf`, `holdRulesDigestOf`, `sameHold`, `alternatesOf`.
- **Admission** (`admit.ts`): union of full lists over 16 is `hold.too_many_rules` (first); any holder with no role is `hold.no_approver`; differing roles are `hold.approvers_incompatible` (rule first, then every engine's hits in firing order, content hash as `argHash`). The hold is `v: 2`, stores `holdRulesDigest` and no `holdRules`; `alsoApprovedBy` only when the role is the rule's own `hold.approverRole`.
- **Digest**: canonical JSON of `{ rules?, engine? }`, one member per engine that ran: `null` if it didn't hold, sorted distinct IDs of its full list if it did (`[]` for no hits). Hash method: `DEFAULT_HASH_ALG` when made; at the run, the method the stored digest names. Compaction tags `holdRulesDigest` with purpose `digest` beside `statementDigest`.
- **FU-13** (`run.ts`, `sameHold`): nothing holding passes; else one role equal to the stored one, union at most 16, digest equal. A `v: 1` hold has no digest and ends `rules.other_hold` when anything holds at its run (draft 4); nothing holding runs as today.
- **Alternates** (`queue.ts`, `alternatesOf`): a `v: 1` hold's alternates count only under the rule's own role (decide, get, list). Rule AR's identity checks are untouched (`rule-ar.ts`: comment only); two sources ask one role, so no new self-approval path.
- **Plans** (`plan-store.ts`): the engine's hold is counted beside the caps'; engine role must be exactly the caps' roles (else `plan.approvers_incompatible`, engine IDs kept after the rule); an engine naming none defers. `PlanRecord` and `PlanHoldRecord` are `v: 2`.
- **Startup proof** (`serve.ts` `assertHoldsFit`, `admit.ts` `holdFitBytes`): every tool whose rule can hold (every tool with a risk engine) is measured with the longest role as caller's and approver's, the rule's alternates, 1,024-byte facts, principal fields at the identity limits (client, nine `alone`, eight hops with `subjectOnly`, a worst-escaped 289-byte tenant) and eight executions. Over 16,384 refuses with the draft's text. `worstHold` stays as the admission guard.
- **Rule IDs** `hold.approvers_incompatible` and `plan.approvers_incompatible` added to `docs/evidence-rules.md` (`rules.other_hold` reworded); vocabulary test asserts all three.

## 2. Decisions

- **Digest members are named `rules` and `engine`** (draft 4's words). A direct admission without the runs infers the member from the decision's engine name.
- **Roles at the re-check** use `decision.hold.approverRole ?? rule.hold.approverRole` per holder; a holder with none is a mismatch.
- **Union at the re-check** counts holders only (as admission does), not an engine that allowed with hits.
- **`hold.approvers_incompatible`'s record lists every engine's hits, not deduplicated** (draft: "every engine's hits in firing order"); the `held` record's union is deduplicated.
- **`gated` in `assemble` no longer depends on a mode (09a)**, so the startup proof runs for any deployment with a rulebook or risk engine, watch included. A config that couldn't hold in enforce is refused in watch too.

## 3. Figures measured (HS; `holdFitBytes`, tool of 128 control characters, worst-escaped 64-byte roles)

| Alternates | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| Measured | 14,822 | 15,208 | 15,595 | 15,982 | **16,369** | 16,756 |
| Draft | 14,837 | 15,223 | 15,610 | 15,997 | 16,384 | 16,771 |

A constant 15 bytes under the draft; same boundary (4 fit, 5 refuse). Parts that match exactly: `callerKeys` 4,409 bytes, eight executions 3,601. The 15 bytes equal `"holdRules":[],`, so the draft's row probably still carried an empty `holdRules` the `v: 2` record doesn't have (my inference, not verified). The inclusive limit is pinned separately: four worst alternates and a fifth of 12 characters is exactly 16,384 (starts), 13 characters is 16,385 (refuses). A test also checks the startup figure is at least a real admitted hold's largest form.

## 4. Deviations and files outside `files_modified`

- `src/gate.ts` (forward the third argument), `CHANGELOG.md` (one line), `test/admission.test.ts` (the `alsoApprovedBy` boundary moved 9,694/9,695 to 9,601/9,602: the `v: 2` record carries a 103-byte digest), `test/quota-key.test.ts` (the committed pre-rename journal holds a `v: 1` call hold; its run now ends `rules.other_hold`; the generated journal, made here, still runs).
- Not touched: `src/approvals/rule-ar.ts` code (comment only). `src/events/delivery.ts` still adds a `v: 1` hold's `alsoApprovedBy` to a hold-event subscriber's audience regardless of role; it has no rulebook there. 21A-16b's legacy pass ends such holds, so left.
- `test/holds.test.ts`'s fixture needed no change (the new tests use `limitsHarness`).

## 5. Tests

31 tests fail with `src/` at `102c9b2` (src stashed, tests kept): 25 new (10 FU-13 in `run-on-approval`, 8 admission and 3 HS in `holds`, 4 alternates in `approval`, 1 plans, 1 compaction, 1 vocabulary list pinned by the docs rows) plus 6 changed assertions (3 `holdRules` reads, `writes the hold…`, the admission boundary, the vocabulary page). New cases include H2 and H5 split between two holders at five split points (same bytes as the single-holder vector), the colliding IDs, `null` versus `[]`, 16 conditions plus a crossed threshold, the engine removed, `v: 1` runs.

## 6. Gates (Node 22.23.3, after the merge)

build, typecheck, typecheck:test pass; `check:invisible` 780 files clean (read). `test:coverage`: 121 files, 5,674 tests pass; statements 99.43%. `test:multi`: 21 files, 80 passed, 1 skipped. `example:e2e`: 31 PASS, no FAIL. Private-terms grep: 0 on every changed file. No timeouts under load this run.

Latency `--gated --quick` (not judged, n=1, exit 0), HL: with a plan N=1 0.243 ms, N=32 23.651 ms; without a plan N=1 0.094, N=32 0.001. The gated cells hold nothing, so this change isn't on that path; N=32 with a plan sits over its 20 ms limit as at 21A-06's base (WSL2, unjudged).
