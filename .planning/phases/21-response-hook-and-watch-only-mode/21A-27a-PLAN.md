---
phase: 21-response-hook-and-watch-only-mode
plan: 27a
type: execute
wave: 5
depends_on: ["21A-09a"]
files_modified:
  - .planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md
  - .planning/phases/16-sdk2-identity-spike/ADR-003-plan-binding.md
  - .planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md
autonomous: true
board_checkpoint: "Stop if an amendment would change what an ADR already says rather than add what the draft's Appendix C lists; ADRs are decisions, and the draft's Appendix C is the whole list the board signed."
requirements:
  []
must_haves:
  truths:
    - "ADR-001 and ADR-003 carry the amendments Appendix C of the draft lists, each as a dated, numbered amendment block under the text it amends, with the draft section it comes from; no existing sentence is rewritten"
    - "The draft's open items are closed in the draft's own table (a status column or an appended section), each pointing at the plan that built it"
    - "Docs-only: no file under `src/`, `test/`, `scripts/`, `docs/`, `examples/`, `packages/` or `package.json` changes"
---
<objective>
The ADR amendments of Appendix C (the Phase 21A part of §9's docs list; G21A-12). Docs-only, so it can start as soon as the mode names are final (21A-09a) and runs beside code plans.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-27a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-27a-adr-amend` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
Draft Appendix C in full, §9 (the list of documents), and the ADR files in `.planning/phases/16-sdk2-identity-spike/` (find them with `ls`; ADR-001 is session identity and state, ADR-003 plan binding and the pipeline).
</context>

<tasks>

<task type="auto">
  <name>Task 1: Amend ADR-001 and ADR-003</name>
  <files>.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md, .planning/phases/16-sdk2-identity-spike/ADR-003-plan-binding.md</files>
  <read_first>
    - Appendix C of the draft, every item; the ADR's last amendment block (to match numbering and tone)
  </read_first>
  <action>
    For each Appendix C item add an amendment block at the end of the ADR it names: number (continuing the ADR's own), date, the text of the amendment as the draft gives it, and "Source: 21A-CONTRACTS-DRAFT section N". Do not edit earlier text. If an item names an ADR file by a path that doesn't exist, report it and stop on that item.
  </action>
  <verify>
    <automated>git diff --stat -- src test scripts docs examples packages package.json | wc -l | grep -qx 0 && node scripts/check-invisible-chars.mjs</automated>
  </verify>
  <acceptance_criteria>
    - Every Appendix C item has its block; no earlier line of either ADR changed (`git diff` shows additions only).
    - No private term (grep) and no invisible character.
  </acceptance_criteria>
  <done>The ADRs say what 21A decided, as additions.</done>
</task>

<task type="auto">
  <name>Task 2: Close the draft's open items</name>
  <files>.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md</files>
  <read_first>
    - Draft §8 (open items and their recommendations) and the outline's coverage table
  </read_first>
  <action>
    Append a "Closed in build" section listing each §8 item (with N11 as option (a)) and each plan that built it, with the commit hash from the plan's summary where one exists. Change nothing above the new section.
  </action>
  <verify>
    <automated>git diff --numstat -- .planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md | awk '$2 != 0 {exit 1}'</automated>
  </verify>
  <acceptance_criteria>
    - The diff of the draft is additions only; every §8 item appears once.
  </acceptance_criteria>
  <done>The signed draft shows where each of its open items went.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-27a-01 | Repudiation | An ADR rewritten to fit the build | mitigate | Additions only, checked by diff |
</threat_model>

<success_criteria>
Appendix C is applied and the draft closes its own open items.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-27a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
