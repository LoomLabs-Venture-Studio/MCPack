---
phase: 21-response-hook-and-watch-only-mode
plan: 20
type: execute
wave: 3
depends_on: ["21A-17a", "21A-10", "21A-17b", "21A-19"]
files_modified:
  - src/serve.ts
  - src/approver/listener.ts
  - src/approver/routes.ts
  - src/approvals/rule-ar.ts
  - src/approvals/dead-letter.ts
  - src/approvals/queue.ts
  - src/metrics.ts
  - src/types.ts
  - src/index.ts
  - test/watch-duties.test.ts
  - test/metrics.test.ts
  - test/approver-api.test.ts
  - test/approval.test.ts
  - test/dead-letter.test.ts
  - test/analytics-view.test.ts
autonomous: true
board_checkpoint: "Stop if `whenActive()` rejecting at once in watch would break a documented caller outside the example (the draft says the example awaits it today and changes in 21A-24b)."
requirements:
  - REQ-v2-watch-mode
  - FU-14
must_haves:
  truths:
    - "In a watch copy the duties `drain`, `compaction`, `sweep` and `events` run as in enforce; the `listener` duty is not taken: `createApproverListener()` resolves a listener that never binds, `active` stays false, `whenActive()` rejects at once with `Error(\"MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.\")`, and one operator line is logged (§2.6)"
    - "`handle.approvals` `decide` and `act` answer `{ ok: false, reason: 'watch_mode' }` before reading or writing; `'watch_mode'` is a new `ApprovalRefusal` member and so of `DeadLetterRefusal`; the approver API answers it as every refusal but `journal_unavailable`: HTTP 409, body `{\"ok\":false,\"reason\":\"watch_mode\"}`; `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce"
    - "The clock alarm is raised, cleared, recorded and logged as in enforce, sweeps pause as in enforce; a call enforce would refuse `clock.unavailable` is forwarded and counted in neither `metrics().clock.refusals` nor `decisions.refusedClock`; a plan is refused"
    - "`metrics().decisions` and `metrics().plans` gain required `wouldDeny` and `wouldHold` (0 in an enforce copy); `held` stays 0 in watch; analytics: a forwarded call is a `call` event whatever `wouldBe` says, refusals are `denial` events"
    - "Over a journal an enforce generation used, usage windows, rolling caps and plan counters are neither read for watch's decisions nor changed; pending holds expire at their deadline; a watch copy refuses dead-letter actions (`'watch_mode'`)"
---
<objective>
Duties, the approver listener, approvals, the clock alarm, analytics and metrics in watch (§2.6, §2.8, §2.9's last bullet; A-5, A-14; B-21A-13, B-21A-14's decisions and plans members).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-20): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-20-watch-duties` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/serve.ts (the duties' start; `createApproverListener`), `src/approver/listener.ts` (:51-56 the audience, `whenActive`), `src/approver/routes.ts` (:69-87 `refusalAnswer`, :220-223 `REFUSAL_STATUS`), `src/approvals/rule-ar.ts` (:70-89 `ApprovalRefusal`), `src/approvals/dead-letter.ts` (:196 `DeadLetterRefusal`), `src/metrics.ts` (:35-48), `src/evidence/analytics-view.ts` (:18-21)
Draft §2.6, §2.8, §2.9's last bullet.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The listener, approvals and the API in watch</name>
  <files>src/serve.ts, src/approver/listener.ts, src/approver/routes.ts, src/approvals/rule-ar.ts, src/approvals/dead-letter.ts, src/approvals/queue.ts, test/watch-duties.test.ts, test/approver-api.test.ts, test/approval.test.ts, test/dead-letter.test.ts</files>
  <read_first>
    - Draft §2.6's table rows `listener` and `handle.approvals`; `refusalAnswer` and `REFUSAL_STATUS`
  </read_first>
  <action>
    Implement the two rows. `decide` and `act` check the mode first, before reading or writing. `REFUSAL_STATUS` gains `watch_mode: 409` and the body is the API's ordinary refusal body. An exhaustive `switch` over `ApprovalRefusal` and `DeadLetterRefusal` in `src/` and in the example is updated (the type change is a breaking change for external exhaustive switches: B-21A-13).
    - This plan reads watch plans, watch quotas and would-be holds, so it depends on 21A-17b and 21A-19 (plan check M10); size (plan check m1): each task ends green alone and may land as its own merge.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/watch-duties.test.ts test/approver-api.test.ts test/approval.test.ts test/dead-letter.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - `createApproverListener()` in watch resolves and never binds (no socket file appears); `whenActive()` rejects at once with the exact message; the operator line is logged once.
    - Over HTTP, `decide` and `act` answer 409 `{"ok":false,"reason":"watch_mode"}`; `list`, `get`, `deadLetters` and `deadLetter` answer as in enforce; `handle.approvals.decide` resolves `{ ok: false, reason: 'watch_mode' }` and reads nothing (a spy on the store).
    - A pending hold left by an earlier enforce generation is listed, can't be decided in watch, and expires at its deadline with its event delivered (the sweep and events duties run).
    - In watch the drain delivers a forwarded call's records to the sink and the journal compacts at its threshold (§2.6 'as in enforce'); the operator line `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` is logged once (plan check m14).
  </acceptance_criteria>
  <done>A watch copy approves nothing and says so.</done>
</task>

<task type="auto">
  <name>Task 2: Metrics, analytics, the clock and an enforce generation's state</name>
  <files>src/metrics.ts, src/types.ts, src/index.ts, src/serve.ts, test/metrics.test.ts, test/analytics-view.test.ts, test/watch-duties.test.ts</files>
  <read_first>
    - Draft §2.8 (the type text and its three bullets), §2.6's clock row, §2.9's last bullet
  </read_first>
  <action>
    1. `wouldDeny` and `wouldHold` in `MCPackMetrics.decisions` and `plans` (required; `v` stays 1), counted when the call or plan is recorded with the matching `wouldBe`; count since this copy started. `decisions.allowed` counts forwarded calls, `denied` refusals, `held` stays 0.
    2. The clock alarm in watch: a forwarded would-be `clock` is not in `clock.refusals` or `refusedClock`.
    3. Analytics: no code change expected; pin by tests that a `wouldBe` call is a `call` event and a refusal a `denial` event.
    4. §2.9: add the tests for a journal an enforce generation used: usage windows, rolling caps and plan counters unread and unchanged by watch's decisions; a live enforce plan checked as enforce checks it with `used` read as zero.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/metrics.test.ts test/analytics-view.test.ts test/watch-duties.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - `wouldDeny` and `wouldHold` count each kind for calls and plans, are 0 in an enforce copy, and the metrics fixtures in tests and examples compile with the new required members.
    - The clock alarm raised in watch: the call is forwarded with `wouldBe` `'clock'`, the metrics as above, a plan refused, sweeps paused, the alarm cleared as in enforce.
    - Dead letters left by an enforce generation wait for an operator; the watch refusal is `'watch_mode'`.
    - `decisions.held` stays 0 in watch; `clock` records are written when the alarm is raised and cleared in watch (plan check m14).
  </acceptance_criteria>
  <done>The operator's numbers say what watch would have done, and nothing else moves.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-20-01 | Elevation | A watch copy approves a hold an enforce generation left | mitigate | `decide` and `act` refuse `'watch_mode'` before reading |
| T-21A-20-02 | Spoofing | An approver token sent to a watch copy's socket | mitigate | A watch copy never binds the listener |
</threat_model>

<success_criteria>
§2.6, §2.8 and §2.9's last bullet are built; watch mode is complete but for `_meta`'s byte-identity tests (21A-24b).
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-20-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-11's review): 21A-11 (B-21A-4: a developer approver refuses an enforce start) moved AP-12's developer-approver tests and the rc18 and rc19 servers to watch; tests that enforce and approve use `test/support/separate-approver.ts`. When this plan takes holds and the approver listener out of watch, those break: move the rc18 and rc19 servers (and any test left approving in watch) to enforce through the test seam with the separate approver, keeping each self-check's count (rc18 90, rc19 83) unless a check is about watch itself, and run both self-checks as gates. AP-12 keeps the developer approver in watch only where it tests watch.
- The end-to-end example follows the draft's "The example says what it runs in": its watch run prints the watch line and is ready on `metrics().copy.mode === 'watch'`; its hold and approval flow moves to the `separate-user` CI job (21A-24b). Until 24b lands, keep `npm run example:e2e` green on the phase branch: if this plan breaks its hold flow, say which checks moved and to which plan.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-19's review): 21A-19's plan asked for a `watch_mode` assertion on `decide` and `act` (an approver deciding a watch copy's plan hold); `watch_mode` doesn't exist until this plan, so add that assertion here, for plan holds as well as call holds.
</cto_notes>
