---
phase: 21-response-hook-and-watch-only-mode
plan: 27a
type: execute
wave: 5
depends_on: ["21A-09a"]
files_modified:
  - .planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md
  - .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md
autonomous: true
board_checkpoint: "Stop if an amendment would change what an ADR already says beyond the three items of the draft's section 0.4 row A-7; ADRs are decisions, and A-7 is the whole list the board signed. If a sentence of ADR-003 (or any other ADR text) turns out false after 21A, report it to the CTO; don't edit it."
requirements:
  []
must_haves:
  truths:
    - "ADR-001 carries a 'Revision (Phase 21A)' section (the convention of its 'Revision (Phase 20)' section) with exactly A-7's three items: (a) watch mode needs the journal, so line 100's 'In-memory store: tests, and watch mode' reads 'tests only' (the one in-place edit, signed in A-7); (b) a `sudo` run-as list of `ALL` or root, or a `doas` rule `as root`, is an administrator's right the declaration covers (FU-15); (c) the writer record carries the check's report. `ADR-004-v1-APPENDIX-C.md` gains section C.4 'Phase 21A' with one row per item, keyed by A-n. ADR-003 is not edited unless the CTO names an item (plan check B2)"
    - "The draft's open items are listed with the plan that built each, in the phase gate file's 'Closed in build' table; the signed draft is not edited"
    - "Docs-only: no file under `src/`, `test/`, `scripts/`, `docs/`, `examples/`, `packages/` or `package.json` changes"
---
<objective>
The ADR amendments of §0.4 row A-7 (the Phase 21A part of §9's docs list; G21A-12). The draft has no section called Appendix C: A-7's "(Appendix C)" means the Phase 20 convention, a "Revision (Phase N)" section in each amended ADR plus a row in `ADR-004-v1-APPENDIX-C.md` (plan check B2). Docs-only, so it can start as soon as the mode names are final (21A-09a) and runs beside code plans.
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
Draft §0.4 row A-7, §1.4 (FU-15), §1.6, §2.9 and §9 (the list of documents); `.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md` (its "Revision (Phase 20)" section at about line 539 and line 100); `.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md` (C.1 is the shape to follow).
</context>

<tasks>

<task type="auto">
  <name>Task 1: Amend ADR-001 (A-7) and record it in Appendix C</name>
  <files>.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md, .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md</files>
  <read_first>
    - Draft §0.4 row A-7 (three items); ADR-001's "Revision (Phase 20)" section and line 100; `ADR-004-v1-APPENDIX-C.md` C.1 (to match shape and tone)
  </read_first>
  <action>
    Add a "Revision (Phase 21A)" section at the end of ADR-001 with A-7's three items, each with its date and "Source: 21A-CONTRACTS-DRAFT section N" (§2.9, §1.4, §1.6); the section "records; it decides nothing", as Phase 20's does. The one in-place edit is line 100 ("In-memory store: tests, and watch mode" becomes "tests only"). Add section C.4 "Phase 21A" to `ADR-004-v1-APPENDIX-C.md`, a row per item. **Question for the CTO, not built here:** S1 also contradicts ADR-001 section 4.8's watch fallback (about lines 369, 376 and T-J4 (i) at 428); A-7 doesn't list it. Report the lines in the summary and wait for the CTO's word; don't amend them.
  </action>
  <verify>
    <automated>git diff --stat -- src test scripts docs examples packages package.json | wc -l | grep -qx 0 && node scripts/check-invisible-chars.mjs</automated>
  </verify>
  <acceptance_criteria>
    - A-7's three items each appear once in ADR-001's new section and in C.4; `git diff` of ADR-001 shows additions only, except line 100's one-phrase edit.
    - No private term (grep) and no invisible character.
  </acceptance_criteria>
  <done>The ADRs say what 21A decided, as additions.</done>
</task>

<task type="auto">
  <name>Task 2: Close the draft's open items (in the phase gate file)</name>
  <files>.planning/phases/21-response-hook-and-watch-only-mode/21A-PHASE-GATE.md</files>
  <read_first>
    - Draft §8 (open items and their recommendations) and the outline's coverage table
  </read_first>
  <action>
    The signed draft is never edited (plan check m30). Write the "Closed in build" table (each §8 item, N11 as option (a), and the plan that built it) as a stub section of `21A-PHASE-GATE.md`, whose commit hashes 21A-29 fills from the summaries, since 27a runs before the plans that carry them. Docs-only: nothing under `src/`, `test/`, `scripts/`, `docs/`, `examples/`, `packages/` or `package.json` changes.
  </action>
  <verify>
    <automated>git diff --quiet -- .planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md && git diff --stat -- src test scripts docs examples packages package.json | wc -l | grep -qx 0</automated>
  </verify>
  <acceptance_criteria>
    - `21A-CONTRACTS-DRAFT.md` is unchanged; every §8 item appears once in the gate file's table.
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
A-7's amendments are recorded and the open items are listed for the gate file.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-27a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

## CTO decision after the plan check (2026-12-16)

Also bring ADR-001 §4.8's watch-fallback text (about lines 369 and 376) and T-J4 (i) (about line 428) into line with S1 (`21A-PLAN-CHECK.md`, CTO decision (a)).
