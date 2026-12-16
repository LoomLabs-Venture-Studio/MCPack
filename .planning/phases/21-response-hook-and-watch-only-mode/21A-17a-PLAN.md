---
phase: 21-response-hook-and-watch-only-mode
plan: 17a
type: execute
wave: 3
depends_on: ["21A-09a", "21A-07a", "21A-08a", "21A-15"]
files_modified:
  - src/contracts.ts
  - src/pipeline/stages.ts
  - src/pipeline/reserve.ts
  - src/gate.ts
  - src/backend.ts
  - src/state/records.ts
  - src/engine/rule-engine.ts
  - test/pipeline.test.ts
  - test/watch-verdicts.test.ts
  - test/watch-bytes-ordered.test.ts
  - test/passthrough.test.ts
  - test/evidence-records.test.ts
  - docs/contracts.md
autonomous: true
board_checkpoint: "Stop if a call that enforce would refuse on risk can't be forwarded unchanged, or if any row marked Refused in section 2.1 would need to be forwarded. The board's rule: watch blocks only identity, roles, the always-on argument checks, a closing or superseded copy, D9 and the clock alarm for plans."
requirements:
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "A watch copy runs ADR-003 stages as §2.1's table says: the rows marked Refused are refused (closing or superseded copy, raw scan and identity, role visibility, the `hold_id` check-back, `forbiddenFor`, the always-on argument checks, D9); everything enforce would refuse on risk is recorded and forwarded, except what 21A-17b (rolling caps, the approval-window threshold, plan limits, stage 8's stateless checks, the `'record'` prediction) and 21A-19 (stored would-be plan dispositions) add; until then watch forwards those unchanged without predicting them"
    - "`WouldBeStage`, `wouldBe` and `cumulativeSkipped` exist on `CallerEvidenceRecord` as the draft's text (open unions; `wouldBe` on a watch call's `authorized` record; `rulesFired` holds what enforce would record; the strictest outcome wins, deny over hold)"
    - "Evaluation order is enforce's: the first stage that would refuse decides `wouldBe` and no later stage is evaluated; a strict-parse failure is forwarded as sent and recorded `wouldBe: { outcome: 'deny', stage: 'arguments' }` with its rule, stages 6 and 7 skipped; the engine is told `mode: 'watch'`"
    - "Every forwarded call carries its arguments as sent (the copy the always-on checks made, reserved arguments removed, keys in the parsed object's order); a request that omits `arguments` is forwarded without them by wrap and proxy mode; a build-mode handler still receives `{}`"
    - "Every watch tool takes the unreserved path: an `authorized` record durable before dispatch, a `completed` record after (with `toolError` by origin), no reservation, no operation ID, no idempotency key, none of MCPack's `_meta` keys, no reconcile, no handler timeout"
---
<objective>
Watch mode's pipeline: stage by stage, `wouldBe`, what is forwarded (§2.1, §2.2, §2.4; v1 section 0.4 item 2; A-17's `WouldBeStage`; B-21A-24). Quotas, stage 8's predictions and the `'record'` prediction are 21A-17b's; plans in watch are 21A-19's; duties, approvals and metrics in watch are 21A-20's.

From this plan on a deployment without `config.enforce` is a watch deployment in behaviour, not only in label (21A-09a's interim state ends).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-17a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-17a-watch-pipeline` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/pipeline/stages.ts (:603-605 role visibility, :608-617 check-back, :620-622 `forbiddenFor`, :625 `{}` substitution, :634-640 `parseSent`, :651-670 strict parse, targets, measures, :678-682 clock, :711-728 plan, :743-770 stage 7, :925-976 always-on checks, :940-942), `src/pipeline/reserve.ts` (:902-924 `authorizeUnreserved`), `src/gate.ts` (:911-917, :1025, :1104-1113 MCPack's `_meta`, :1287), `src/backend.ts` (:589-605 the client always sends `arguments`), `src/contracts.ts` (:238 `CallContext.mode`, :409-433)
Draft §2.1 in full, §2.2, §2.4, the WT-verdicts and WT-ordered descriptions in §3.9 and §7.1.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The types and the stage verdicts</name>
  <files>src/contracts.ts, src/pipeline/stages.ts, src/state/records.ts, src/engine/rule-engine.ts, test/watch-verdicts.test.ts, test/pipeline.test.ts</files>
  <read_first>
    - Draft §2.1's table row by row and its three bullets; §2.2's type text and its five bullets
  </read_first>
  <action>
    1. Add `WouldBeStage`, `wouldBe` and `cumulativeSkipped` to the contracts exactly as the draft's text (marks, `@since v2.0 (Phase 21)`); export `WouldBeStage` from `index.ts`. The values `rolling_cap`, `hold`, `record`, `plan_*` are used by later plans; the type is whole here.
    2. In `stages.ts`, branch on `ctx.mode`: in watch, stages 5 (strict), 6 (clock; the plan checks that need only the call and the plan record's validity) and 7 evaluate and record instead of refusing; rows marked Refused refuse as in enforce. The first would-refuse decides `wouldBe` and later stages aren't evaluated; at stage 7 a `deny` stops the loop and a `hold` doesn't (`wouldBe` hold, `'rules'` or `'engine'`; deny over hold across engines). `rulesFired` holds what enforce would record (the refusing stage's rule, or every engine's hits). Stages 8 and 9 aren't run here (21A-17b predicts 8's stateless checks).
    3. The always-on argument checks still precede the strict parse and refuse in both modes (`args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type`, and `args.unknown_key` where `additionalProperties: false`). A strict-parse failure (`args.<reason>`, `target.<reason>`, `measure.missing`, `measure.invalid`) is recorded with `wouldBe` deny `'arguments'`; its `argHash` is over the canonical form of the copy forwarded. The engine's context carries `mode: 'watch'`.
    4. The clock alarm: a call enforce would refuse `clock.unavailable` is forwarded with `wouldBe` deny `'clock'`; `refusedClock` doesn't count it (21A-20 pins the metric).
    - Contracts page (plan check B1): `test/contracts.test.ts` compares every `<!-- contract -->` block of `docs/contracts.md` word for word with `src/contracts.ts`. Wherever this plan adds or changes an exported declaration in `src/contracts.ts`, it updates the matching block of `docs/contracts.md` in the same commit (with its `@since v2.0 (Phase 21)` comment) and runs `npx vitest run test/contracts.test.ts`; `test:coverage` runs the comparison too, so the phase branch stays green. 21A-27b writes the prose and the doc-versus-code test, not these blocks.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-verdicts.test.ts test/pipeline.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick</automated>
  </verify>
  <acceptance_criteria>
    - WT-verdicts, part 1: a scripted call per stage enforce would refuse on risk (`'arguments'` for a strict-parse, target and measure failure; `'clock'`; `'rules'`; `'engine'`; the strictest-wins pair) forwarded with its `wouldBe` and rules; an engine that branches on `mode` makes the prediction its own; every row marked Refused refused (a call per row, counting upstream: zero deliveries); a plan-less call to a plan-required tool forwarded with `wouldBe` deny `'plan'`.
    - Zero calls blocked on risk over the script. (The 10,000 seeded calls run in 21A-24b.)
    - `npx vitest run test/contracts.test.ts` passes: every declaration this plan added or changed in `src/contracts.ts` is in `docs/contracts.md` word for word (plan check B1).
    - Each `plan.*` refusal reachable at stage 6 for a call (expired, tool or target not covered, policy changed, unknown, pending) is forwarded with `wouldBe` deny `'plan'`; each of the always-on rule IDs (`args.not_object`, `args.forbidden_key`, `args.too_deep`, `args.not_finite`, `args.wrong_type`, `args.unknown_key`) is refused in watch before the strict parse (plan check M14).
    - A `hold_id` check-back for a hold an enforce generation made is answered read-only in watch and runs nothing (§2.1 row 3); `wouldBe` and `cumulativeSkipped` never appear in an enforce record or when enforce would allow; a call refused or would-refused before stage 6 has no `cumulativeSkipped`; there is no second record and no `watch.*` rule ID; a strict-parse failure's `argHash` is the argument hash of the canonical form of the forwarded copy (plan check M14).
    - D9 in watch (§2.1's last row; plan check M11): with the counting upstream, each of `evidence.buffer_full`, `journal.disk_low`, `journal.failed`, `journal.durable_timeout` and `journal.superseded` at a call's commit gives the same refusal and rule as enforce, counted in `refusedD9`, with zero deliveries; a closing copy gives `gate.closing`; a superseded watch copy refuses `hold_id` check-backs and `search_tools` (`gate.ts:911-917`, `:1287`).
  </acceptance_criteria>
  <done>A watch copy says what enforce would have done, and does nothing about it.</done>
</task>

<task type="auto">
  <name>Task 2: What is forwarded, and the unreserved path</name>
  <files>src/pipeline/reserve.ts, src/pipeline/stages.ts, src/gate.ts, src/backend.ts, test/watch-bytes-ordered.test.ts, test/passthrough.test.ts, test/evidence-records.test.ts</files>
  <read_first>
    - Draft §2.4 (three bullets), §2.1's row 9 and "Never refused on risk" bullet; §1.7's "No handler timeout in watch"; §3.9 WT-ordered
  </read_first>
  <action>
    1. Forward the copy the always-on checks made (`parseSent(schema, raw, true)`, as the P1-5 path does today), reserved arguments (`plan_handle`, `hold_id`) removed, keys in the parsed object's order. Stage 7 and `argHash` read the canonical form, as in enforce. A request that omits `arguments` is forwarded without them by wrap and proxy mode (today the pipeline substitutes `{}`, `stages.ts:625`, and the client backend always sends `arguments`, `backend.ts:601`); a build-mode handler still receives `{}`.
    2. In watch every tool takes `authorizeUnreserved`: no reservation, no operation ID, so no idempotency key and none of MCPack's `_meta` keys (`gate.ts:1104-1113`), no reconcile and no handler timeout (the client's `WRAP_CALL_TIMEOUT_MS` stays `2_147_483_647`, as a gate-off run has none; a superseded watch copy exits when its calls settle).
    3. `completed` records follow (outcome `allow`, `toolError` by origin).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-bytes-ordered.test.ts test/passthrough.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npx tsx test/harness/latency-v2.ts --gated --quick && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - WT-ordered: arguments whose canonical order differs from the order sent (nesting, integer-like keys, a target `onVariant: 'forward'` would canonicalise) are equal at the upstream in watch and canonical in enforce, so the test tells the paths apart.
    - Arguments omitted stay omitted (wrap and proxy); `{}` to a build handler; the upstream sees no `mcpack/…` key from a watch call (the `_meta` rules arrive in 21A-21b; here, none sent).
    - The call-path quick latency cell passes; `npm run example:e2e` passes.
    - N11 (a), with neither rulebook nor risk engine: identity, roles, `forbiddenFor` and the always-on checks block identically in both modes; the modes differ only in what is forwarded (watch: arguments as sent; enforce: canonical); no journal, so D9 and the fence don't apply to it in either mode (plan check M14).
    - Row 9's properties, each its own test: no operation record is written, no idempotency key reaches a build-mode `ctx`, and the wrap and proxy client's call timeout stays `2_147_483_647` ms (no handler timeout) (plan check M14).
    - The across-a-compaction MODE scenario of 21A-04 repeated with a real watch copy: a watch copy paused, an enforce copy of a higher generation started and the journal compacted, the watch copy resumed: its queued and new ordinary batches are refused `journal.superseded`, it drains, and the counting upstream sees none of its calls (plan check M1; 21A-09a owns the two-copies and both-directions tests).
  </acceptance_criteria>
  <done>A forwarded call carries what the client sent, through the unreserved path.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-17a-01 | Elevation | A malformed request reaches an upstream because watch skipped the always-on checks | mitigate | The always-on checks precede the strict parse in both modes |
| T-21A-17a-02 | Repudiation | A watch call forwarded with no trail | mitigate | D9 refuses; `authorized` durable before dispatch |
| T-21A-17a-03 | Denial of service | A superseded watch copy never exits because a call has a timeout in enforce only | accept | Documented (N14): it exits when its calls settle |
</threat_model>

<success_criteria>
Watch's stage rules, `wouldBe`, argument forwarding and the unreserved path are built; the quotas are 21A-17b's.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-17a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-09a's review): until this plan, a deployment without `config.enforce` is labelled watch but runs the enforce pipeline. Tests 09a left on the old path still pass "labelled watch, judged as enforce" and must move to `assembleEnforcing` (or assert watch behaviour) here: `test/duties.test.ts`, `test/cli-approve.test.ts`, `test/compaction.test.ts`, `test/proxy.test.ts`, and the multi-process children in `test/multi-copy/d9-faults.multi.ts`, `destroy.multi.ts` and `evidence-review.multi.ts`. A test that expects a refusal from a watch-labelled deployment will see an allow once watch is real: read each one.
</cto_notes>

<cto_notes>
- CTO, 2026-12-16 (from 21A-11's review): 21A-11 (B-21A-4: a developer approver refuses an enforce start) moved AP-12's developer-approver tests and the rc18 and rc19 servers to watch; tests that enforce and approve use `test/support/separate-approver.ts`. When this plan takes holds and the approver listener out of watch, those break: move the rc18 and rc19 servers (and any test left approving in watch) to enforce through the test seam with the separate approver, keeping each self-check's count (rc18 90, rc19 83) unless a check is about watch itself, and run both self-checks as gates. AP-12 keeps the developer approver in watch only where it tests watch.
</cto_notes>
