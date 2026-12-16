---
phase: 21-response-hook-and-watch-only-mode
plan: 27b
type: execute
wave: 5
depends_on: ["21A-05", "21A-06", "21A-07b", "21A-16b", "21A-17b", "21A-23", "21A-24a"]
files_modified:
  - docs/contracts.md
  - docs/evidence-rules.md
  - test/contracts-doc.test.ts
  - test/evidence-vocabulary.test.ts
autonomous: true
board_checkpoint: "Stop if the page can't state a Appendix B item without changing a signed contract (the board's rule: anything that changes a signed format or decision stops). Report the item and the sentence that can't be written."
requirements:
  []
must_haves:
  truths:
    - "`docs/contracts.md` is ADR-004 v1 as amended by Appendix B (B-21A-1 to B-21A-37), each item at the place it names; its version line and the conformance suite's `CONTRACTS` constant agree on what changed (v1 stays `adr004-v1`; the draft says additions only)"
    - "A test reads the page and fails if a contract name the code exports (`WouldBeStage`, `MetaEvidence`, `META_LIMITS`'s documented values, `toolError`, `argHash`, `destination`, `fingerprint` 2, fitting rule IDs) is missing from it, or the page names one the code doesn't have"
    - "`docs/evidence-rules.md` lists every rule ID and fact name 21A writes, which each code plan already added; this plan checks the page against the final code, and the existing vocabulary test passes"
---
<objective>
`docs/contracts.md` and Appendix B (§9; B-21A-1 to B-21A-37). Written last of the code-facing docs, so each statement is checked against code that exists.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-27b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-27b-contracts-doc` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@docs/contracts.md, `docs/evidence-rules.md`, `test/evidence-vocabulary.test.ts` (how it reads the source), `src/conformance/` (`SUITE_VERSION`, `CONTRACTS`)
Draft Appendix B in full.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Apply Appendix B</name>
  <files>docs/contracts.md</files>
  <read_first>
    - Appendix B item by item; the page's headings (each B item names its section)
  </read_first>
  <action>
    Apply each B item at the section it names, as the draft words it (the draft is signed; edit for fit, not meaning). For each, check the statement against the code that exists (grep the symbol); a statement the code doesn't back is reported, not written. Add the sink and checkpoint-store `destination` rule and fingerprint 2, the `toolError` and `argHash` definitions, and the fitting order. Remove the "provisional" note on `argHash` (§0.4 of v1) only as B says.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/contracts-doc.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Every B item has its place on the page (a checklist in the summary: item, section, grep proof).
    - `cmp README.md docs/docs.md` unchanged and passing.
  </acceptance_criteria>
  <done>The page says what the code now does.</done>
</task>

<task type="auto">
  <name>Task 2: The doc-versus-code test</name>
  <files>test/contracts-doc.test.ts, test/evidence-vocabulary.test.ts, docs/evidence-rules.md</files>
  <read_first>
    - `test/evidence-vocabulary.test.ts` for how it reads `src/`
  </read_first>
  <action>
    Add `contracts-doc.test.ts`: reads `docs/contracts.md` and the exported names from `src/contracts.ts`, `src/index.ts` and `src/conformance/index.ts`; fails on a documented-but-missing or exported-contract-but-undocumented name from a fixed list the test holds (the names in the must_haves), so adding a name to the list is the act of promising it. Run the vocabulary test against the final code and fix the page for any name a code plan missed.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/contracts-doc.test.ts test/evidence-vocabulary.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Removing a name from the page, or renaming one in the code, makes the test fail (shown once in the summary, then reverted).
  </acceptance_criteria>
  <done>The page and the code can't drift apart silently.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-27b-01 | Repudiation | The contract page describes something the code doesn't do | mitigate | Each statement checked against the symbol; a doc-versus-code test |
</threat_model>

<success_criteria>
ADR-004 v1's page is complete for 21A and tested against the code.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-27b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
