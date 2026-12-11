---
phase: 20-adapter-conformance-and-e2e-example
plan: 15c
type: execute
wave: 5
depends_on: [20-13b, 20-14b]
files_modified:
  - docs/evidence-rules.md
  - mkdocs.yml
  - test/evidence-vocabulary.test.ts
  - docs/evidence.md
autonomous: true
board_checkpoint: "Stop before renaming any rule ID or fact name that the signed draft or 19-FORMAT-DRAFT names; if the audit proposes more than a handful of renames (list them for the CTO first); or if a core rule ID falls outside the signed reserved lists (RESERVED_RULE_PREFIXES, RESERVED_RULE_IDS)."
requirements:
  - REQ-v2-adr004-v1
must_haves:
  truths:
    - "docs/evidence-rules.md ('Evidence vocabulary' in the nav) lists every rule ID and template core writes, with phase and meaning; the reserved prefixes and IDs; every built-in fact name (§8.6)"
    - "test/evidence-vocabulary.test.ts reads src/ with the TypeScript compiler, collects every rule-ID literal and template, and fails when the catalogue lacks one"
    - "Before 2.0.0 the test checks the code against the catalogue only, and asserts package.json's version is below 2.0.0; the frozen list test/fixtures/evidence-vocabulary-2.0.0.json is written at the release, not here"
    - "Deployment text (a rulebook's or a configured engine's rule IDs) is outside the catalogue"
    - "Every rule-ID literal and template prefix collected from src/ satisfies isReservedRuleId: the audit §2.1 rule 8 promises (plan check M4)"
---

<objective>
§8.6 (Q4c): rule IDs and fact names become [DOCUMENTED], with a catalogue and a test that keeps it complete, after one audit pass over rough names. Builds the signed draft (f011bf3) §8.6 and the reserved lists of §2.1 rule 8 as published text.

It runs after every code plan, because the test reads the final `src/` (`hold.after_uncertain` from 20-08, `gate.closing` from 20-11a, the reserved IDs from 20-05a).

**Size.** One new page, one test, two edits.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§2.1 rule 8, §8.6)
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-FORMAT-DRAFT.md (§3, the evidence records)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit as `docs(20-15c): ...` / `test(20-15c): ...`.

**Timeouts.** No timing tests.

**Test first.** Write the test first and let it fail against an empty catalogue: its failure lists every ID the catalogue must hold.

**Latency.** Nothing here is on the call path.

**Merge order.** `mkdocs.yml`: after 20-13b, before 20-15b. Rebase on the phase branch after 20-14b merges.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The test, the audit and the catalogue</name>
  <files>test/evidence-vocabulary.test.ts, docs/evidence-rules.md, mkdocs.yml, docs/evidence.md</files>
  <read_first>
    - Draft §8.6 in full; §2.1 rule 8 (`RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS`)
    - `test/guards.test.ts` (reading `src/` with the TypeScript compiler)
    - `src/holds/admit.ts:141-184` (the fact names)
  </read_first>
  <action>
    1. **The test.** Collect every string literal and template literal used as a rule ID in `src/` (the places that build `rulesFired`, `rule`, refusal rules; find them by the types they flow into, not by guessing). A template like `` `raw_scan.${reason}` `` is collected as `raw_scan.<reason>` and its possible values listed where the code fixes them. Fail when the catalogue lacks one. Also assert that every collected literal, and every template's fixed prefix, satisfies `isReservedRuleId` (20-05a, `src/engine/risk-engine.ts`): §2.1 rule 8 says the catalogue audit checks the reserved lists against the code. If one doesn't, stop (board checkpoint); don't change the lists. Also collect the fact names and check them. While `test/fixtures/evidence-vocabulary-2.0.0.json` doesn't exist, assert `package.json`'s version is below 2.0.0; when it exists, also fail if an ID or fact name in it is missing from the code or the catalogue.
    2. **The audit.** Read the collected list once for rough names (inconsistent separators, names that say the wrong thing). List any you would rename, with a reason, in the summary. Don't rename anything named in the signed draft or 19-FORMAT-DRAFT (board checkpoint); for others, stop and send the list to the CTO before changing code.
    3. **The catalogue** (`docs/evidence-rules.md`, "Evidence vocabulary" in the nav after "Evidence"): by family (`raw_scan.*`, `args.*`, `target.*`, `plan.*`, `hold.*`, `approval.*`, `dead_letter.*`, `engine.*`, `evidence.*`, `journal.*`, `gate.closing` and the rest), each ID with the phase or phases it appears in and what it means; the reserved prefixes and IDs; the fact names; the 2.x rule (added, never renamed or removed; readers ignore unknown ones); and that deployment text isn't in it.
    4. `docs/evidence.md`: link to the catalogue where rule IDs are mentioned.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck:test && npx vitest run test/evidence-vocabulary.test.ts test/guards.test.ts && npm run check:invisible && cmp README.md docs/docs.md</automated>
  </verify>
  <acceptance_criteria>
    - The test passes; removing one ID from the catalogue fails it, naming that ID.
    - Every core rule ID satisfies `isReservedRuleId`; a test fixture ID outside the lists (`foo.bar`) fails the check.
    - The catalogue holds `hold.after_uncertain`, `hold.after_settled_done`, `hold.after_settled_not_done` and `gate.closing`.
    - The summary lists the audit's findings and any rename made, each with its approval.
  </acceptance_criteria>
  <done>The evidence vocabulary is published and kept complete.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-15c-01 | Repudiation | A rule ID is renamed in 2.x and evidence readers miss refusals | mitigate | The 2.x rule; the frozen list from 2.0.0; the version assertion |
</threat_model>

<success_criteria>
§8.6 is built; ADR-004 v1 (20-15b) can point to the catalogue.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-15c-SUMMARY.md`, with the audit's findings.
</output>
