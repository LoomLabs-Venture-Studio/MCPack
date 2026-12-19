---
phase: 21-response-hook-and-watch-only-mode
plan: 26
type: execute
wave: 4
depends_on: ["21A-22", "21A-23", "21A-24a", "21A-24b"]
files_modified:
  - test/harness/rc21a-server.ts
  - test/harness/rc21a-self-check.ts
  - docs/live-test.md
  - mkdocs.yml
  - test/rc21a-harness.test.ts
autonomous: true
board_checkpoint: "None expected. The live test with real clients itself is after the 2.0 phases (STATE.md), not in 21A; this plan leaves its runbook and servers."
requirements:
  []
must_haves:
  truths:
    - "A test upstream and a self-check in `test/harness/` (as Phases 18 and 19's rc18 and rc19) log every `_meta` key with its value, run a long call that reports progress, return a result carrying `mcp/www_authenticate`, and run a held call; the self-check drives them through a proxy gate in watch and (through the seam) enforce, and exits non-zero on any failure"
    - "`docs/live-test.md` is the runbook for §7.2's six checks, each paired with a gate-off control (same client, same request, straight to the same upstream), with the steps and what to capture: client versions, each step's result, the control's, the evidence records produced; a failure goes to the board before the release"
    - "The agent's values are unique per request, so the client SDK's own envelope keys are told apart from the agent's"
---
<objective>
Leave the `_meta` part of the board's live test ready (§7.2; Q7; STATE.md "LIVE TEST AFTER THE PHASES"): the test servers with self-checks, as Phases 18 and 19 did, and the runbook. 21B adds the cross-agent part.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-26): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-26-live-test` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@test/harness/rc18-server.ts, `rc18-self-check.ts`, `rc19-server.ts`, `rc19-self-check.ts` (the shape to copy), `examples/e2e/counting-upstream.mjs`
Draft §7.2 in full (the six checks, the control, the record).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The servers and the self-check</name>
  <files>test/harness/rc21a-server.ts, test/harness/rc21a-self-check.ts, test/rc21a-harness.test.ts</files>
  <read_first>
    - `rc19-self-check.ts` for how a self-check starts copies and reports; §7.2's items 1 to 6
  </read_first>
  <action>
    `rc21a-server.ts`: a stdio upstream with tools `slow` (reports progress), `result_with_action_key` (a result `_meta` with `mcp/www_authenticate` and a lookalike), `echo_meta` (returns the `_meta` it received) and `hold_me` (a rulebook tool held at a threshold), logging every `_meta` key with its value to a file. `rc21a-self-check.ts` drives six checks through a built gate in watch and enforce (the seam) with a minimal SDK client, and prints PASS or FAIL per check; its control runs the same requests straight to the upstream. It needs `npm run build` first, like rc19's.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/rc21a-harness.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run build >/dev/null && npx tsx test/harness/rc21a-self-check.ts</automated>
  </verify>
  <acceptance_criteria>
    - The self-check prints a mode-by-check matrix against the built package: checks 1, 2, 4 and 5 are PASS in both modes; check 3 expects the key dropped in enforce and forwarded with `wouldDrop` in watch; check 6 (a held call's run carries none of the caller's keys) runs in enforce only, since watch holds nothing, and `hold_me` is approved through `handle.approvals.decide`, as the rc19 self-check does; a deliberately broken gate (a `--fault <name>` argument of the self-check, never an environment variable and never in `src/`) fails the matching check.
    - `test/rc21a-harness.test.ts` (new; the rc18 and rc19 servers have no vitest file, and `harness-session.test.ts` is the Stripe harness's) covers the server's logging format.
  </acceptance_criteria>
  <done>The six checks run end to end without a real client.</done>
</task>

<task type="auto">
  <name>Task 2: The runbook</name>
  <files>docs/live-test.md, mkdocs.yml</files>
  <read_first>
    - §7.2; the memory notes on the board's clients (Claude Desktop's config path and its running stdio servers twice) in `reference_claude_desktop_local.md`; rc18 and rc19's runbook sections in `.planning/` for tone
  </read_first>
  <action>
    Write `docs/live-test.md` with the exact commands to start the server and gate, per client (Claude Code, Claude Desktop, one other), the six checks with the control for each, what to capture and where, and the pass condition. Fill real values in every command (no `<placeholders>`; the board, not the CTO, runs approvals). Add it to `mkdocs.yml`'s nav. It names no private term (grep).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && grep -c "gate-off control" docs/live-test.md</automated>
  </verify>
  <acceptance_criteria>
    - Every check has its control and its capture list; the doc says what each failure means and that it goes to the board before the release.
    - `cmp README.md docs/docs.md` still passes; the docs build config is valid (`python -m mkdocs build --strict` if installed, else the nav entry is read by eye and noted).
  </acceptance_criteria>
  <done>The board can run the `_meta` live test from this page.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-26-01 | Repudiation | A live-test failure is lost | mitigate | The runbook names what to capture and that a failure goes to the board before the release |
</threat_model>

<success_criteria>
The `_meta` live test's runbook and servers are in the repository with a passing self-check.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-26-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
