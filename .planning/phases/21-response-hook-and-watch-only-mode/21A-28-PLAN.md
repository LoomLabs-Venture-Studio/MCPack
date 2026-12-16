---
phase: 21-response-hook-and-watch-only-mode
plan: 28
type: execute
wave: 5
depends_on: ["21A-25", "21A-26", "21A-27c"]
files_modified:
  - docs/enforce-mode.md
  - test/harness/enforce-live-capture.sh
  - test/enforce-live-capture.test.ts
autonomous: false
board_checkpoint: "BOARD RUN. The board runs the WSL and macOS real-client checks by hand (N13); each must end with a copy serving in enforce mode. The engineer prepares the paste-ready commands and the capture script, then stops and waits. A failure goes to the board before anything else is built on it."
requirements:
  - R-34
  - FU-15
must_haves:
  truths:
    - "The board has paste-ready commands, with real values, for each of WSL (the board's machine) and macOS; each ends with the gate serving in enforce mode (metric `copy.mode` `'enforce'`, the startup line) through the documented grant and launcher, and with a same-user start refused naming `ancestor_user`"
    - "`test/harness/enforce-live-capture.sh` records the report (`mcpack enforce check` output), the startup lines, the writer record and the first evidence verification into one directory, with no secret value in it"
    - "The board's results (pass or fail per leg, the capture directory) are recorded in the summary by the CTO; this plan doesn't set any flag"
---
<objective>
The board-operated real-machine check (N13; ROADMAP SC2's "on the board's machines"; the board's two real runs (WSL, macOS)). It cannot be done in CI (§10: macOS user creation and WSL's own account rules). The plan produces the instructions and the capture script; the board runs them.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-28): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-28-live-enforce` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
Memory notes: `reference_claude_desktop_local.md` (the board's Claude Desktop, WSL launch line), `feedback_paste_ready_commands.md` (real values, no placeholders; the board, not the CTO, runs approvals), `project_wsl2_clock_steps.md`.
`docs/enforce-mode.md` (21A-27c), `test/harness/separate-user/` (21A-25), the check's WSL rules (21A-11).
Draft §1.8 (WSL and macOS), §1.11's last bullets, Q14.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The capture script and the commands</name>
  <files>test/harness/enforce-live-capture.sh, docs/enforce-mode.md</files>
  <read_first>
    - Draft §1.8; the WSL block of the memory note on launching from WSL
  </read_first>
  <action>
    Write the capture script (refuses to run as root unless told; writes into a fresh directory; scans its own output for key-shaped strings and fails if it finds one). Add to `docs/enforce-mode.md` a "Trying it on your machine" section with the two legs written out with real account names and paths (the CI harness's names), each ending with the metric check and the same-user refusal. Put the same commands in the summary file for the CTO to hand over.
    - Before the WSL leg, add a pre-step that tests whether a Windows-side process can start a process in the distribution as a chosen Linux user without a password (`wsl.exe -u <user>`; draft section 1.11 item 3) and records the answer; until it is answered, `docs/enforce-mode.md` says 'unverified' for WSL and the leg needs `windowsSideTrusted` (plan check m9). The capture also records `metrics().copy` and the launcher's environment check, which section 1.11 item 4 lists.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && bash -n test/harness/enforce-live-capture.sh</automated>
  </verify>
  <acceptance_criteria>
    - The commands contain no `<placeholder>`; running the WSL leg's first command on the engineer's own machine only for syntax (`bash -n`), never creating accounts.
    - The capture script's self-scan test passes on a fixture containing a fake token built at run time.
    - The capture script's self-scan is run by a vitest test (`test/enforce-live-capture.test.ts`, added to the files) that feeds it a fixture holding a key-shaped string built at run time and expects a refusal; `bash -n` alone doesn't run it (plan check m9). `docs/enforce-mode.md` is owned by 21A-27c: this plan edits only its 'Trying it on your machine' section, after 27c's merge.
  </acceptance_criteria>
  <done>The board can run both legs from pasted commands.</done>
</task>

<task type="checkpoint:human-verify" gate="blocking">
  <what-built>The commands and the capture script.</what-built>
  <how-to-verify>
    The board runs the WSL leg, then the macOS leg, and sends each capture directory. Stop here until they do.
  </how-to-verify>
  <resume-signal>"WSL pass" / "macOS pass", or the failing check's output.</resume-signal>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-28-01 | Info disclosure | A capture directory holds a key or token | mitigate | The script scans its own output |
| T-21A-28-02 | Elevation | The commands create accounts or grants that outlive the test | mitigate | The commands end with removal steps, written out |
</threat_model>

<success_criteria>
Both legs end in enforce mode on the board's machines, or the failure is in front of the board.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-28-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
