---
phase: 21-response-hook-and-watch-only-mode
plan: 27b
type: execute
wave: 5
depends_on: ["21A-05", "21A-06", "21A-07b", "21A-16b", "21A-17b", "21A-23", "21A-24a", "21A-13b", "21A-14", "21A-20"]
files_modified:
  - docs/contracts.md
  - docs/evidence-rules.md
  - test/contracts-doc.test.ts
  - test/evidence-vocabulary.test.ts
  - .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md
autonomous: true
board_checkpoint: "Stop if the page can't state a Appendix B item without changing a signed contract (the board's rule: anything that changes a signed format or decision stops). Report the item and the sentence that can't be written."
requirements:
  []
must_haves:
  truths:
    - "Draft §6's B-21A-1 to B-21A-37 are appended, verbatim, to Appendix B of `.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md` after B-20-21 (the draft: 'For Phase 22's migration guide, after B-20-1 to B-20-21'); `docs/contracts.md` gets only the contract-level changes (below), not the operator-level items (plan check B3)"
    - "`docs/contracts.md` is ADR-004 v1 as amended: v1 section 4.5 (the `_meta` rule: draft §3.1 to §3.7, including that `_meta` is in no hash and that a key which changes what a tool does belongs in the arguments), section 9.1's `argHash` table and its 'two values' paragraph rewritten per §5.1 (and the `CallerEvidenceRecord.argHash` comment), section 9.3's 'Phase 21 adds it together with the response hook's fields' sentence rewritten per §5.4, the `docs/contracts.md:231-234` '7,302 bytes of arguments' figure replaced by the measured line from 21A-07b and 21A-23, `copy.mode` and `copy.enforcement` (13.4), `destination` (9.4, 9.5), `toolError`, `cut`, scores, `wouldBe`, `fingerprint: 2`, the fence and the rule IDs. v1 stays `adr004-v1`; v1 0.4's items 2, 3 and 6 are marked 'settled by 21A', and every `[PROVISIONAL]` mark is left for 21B's freeze (draft §0.1)"
    - "`test/contracts-doc.test.ts` holds a table B-21A-1 to B-21A-37, each row mapped to (a) its row in HISTORY Appendix B and (b) a grep-able anchor in code or docs (for example B-21A-2: the 'config.mode is gone in 2.0' text in `src/`; B-21A-13: `'watch_mode'` in `ApprovalRefusal`; B-21A-29: `hold.legacy`; B-21A-34: the 'would carry' text). It fails when an ID is missing from the table or from HISTORY, or an anchor is missing from code or docs; the failure mode is shown once in the summary and reverted (plan check M24)"
    - "Also kept from before: the page names every contract name the code exports (`WouldBeStage`, `MetaEvidence`, `META_LIMITS`'s documented values, `toolError`, `argHash`, `destination`, `fingerprint` 2, fitting rule IDs) and no name the code lacks"
    - "`docs/evidence-rules.md` lists every rule ID and fact name 21A writes, which each code plan already added; this plan checks the page against the final code, and the existing vocabulary test passes"
---
<objective>
`docs/contracts.md` and Appendix B (§6; B-21A-1 to B-21A-37). Written last of the code-facing docs, so each statement is checked against code that exists.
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
Draft §6 (Appendix B, B-21A-1 to 37) in full.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Apply Appendix B (the history file, then the contract page)</name>
  <files>.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md, docs/contracts.md</files>
  <read_first>
    - Appendix B item by item (§6); HISTORY's Appendix B for where they go; the contract page's headings
  </read_first>
  <action>
    1a. Append B-21A-1 to B-21A-37 to HISTORY's Appendix B, as the draft's table words them (the draft is signed; edit for fit, not meaning). The items name no section of the contract page: don't force operator-level items into it.
    1b. In `docs/contracts.md` apply only the contract-level changes of the third must_have. Most blocks arrived with the plans that changed `src/contracts.ts` (plan check B1); this task writes the prose around them, and for each statement checks the code that exists (grep the symbol); a statement the code doesn't back is reported, not written.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/contracts-doc.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Every B item has its row in HISTORY's Appendix B and, where it is contract-level, its place on the page (a checklist in the summary: item, section, grep proof).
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
    Add `contracts-doc.test.ts`: reads `docs/contracts.md`, HISTORY's Appendix B and the exported names from `src/contracts.ts`, `src/index.ts` and `src/conformance/index.ts`; fails on a documented-but-missing or exported-contract-but-undocumented name from a fixed list the test holds (the names in the must_haves), so adding a name to the list is the act of promising it; and holds the B-21A table of the must_haves (each row with its anchor). Run the vocabulary test against the final code and fix the page for any name a code plan missed.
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

<cto_notes>
- CTO, 2026-12-16 (from 21A-08a's review): the `gap` record lost `gapCount` with the `'unrecorded'` cause (the draft's "Deleted" list cites both lines, `src/contracts.ts:447` and `:452`). Record it in `ADR-004-v1-HISTORY.md` with the cause.
- CTO, 2026-12-16 (from 21A-07b's review): `docs/contracts.md` §2.3's prose still quotes the old hold-size figures; ordinary principals now hold up to the 8 KiB bound, and a held call's principal over 2,048 bytes is refused (`PERSISTED_LIMITS.heldPrincipalBytes`). Update the prose.
- CTO, 2026-12-16 (from 21A-07b's review): vectors R1 and R2 measure 15,913 bytes and R3 8,500 through the real builders, 27 bytes under the signed draft's 15,940 and 8,527 (the decision-ID form and the time digits; 2 bytes unexplained), so they fit with more room. The tests pin the measured figures. Record both figures in `ADR-004-v1-HISTORY.md`.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-23's review): the §5.3 vectors were measured at the legal maxima in 21A-23 (`21A-23-SUMMARY.md` lists old, new and draft figures). Appendix B takes the measured figures; correct the draft's own arithmetic where it is off: H1, H3 and H5 20 bytes, E (11,223 vs 11,206), D (4,960 vs 4,963), W (18,594 / 16,452 / 11,505 vs 18,557 / 16,415 / 11,488; no field-by-field breakdown in the draft) and W-raw after step 6 (9,849 vs 9,065, about 770 below what the draft's own W implies). No result changes. Also rebuild S, A and L at their legal maxima (`facts` 1,024 bytes, a 27-character `planId` where the record carries a plan) and assert their figures, so every worst-case vector is the worst case.
</cto_notes>
