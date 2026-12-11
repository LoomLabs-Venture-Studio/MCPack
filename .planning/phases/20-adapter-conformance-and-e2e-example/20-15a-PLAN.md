---
phase: 20-adapter-conformance-and-e2e-example
plan: 15a
type: execute
wave: 2
depends_on: []
files_modified:
  - .planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md
  - .planning/phases/16-sdk2-identity-spike/ADR-002-sdk-target-modes-latency.md
  - .planning/phases/16-sdk2-identity-spike/ADR-003-plan-binding.md
  - .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md
autonomous: true
board_checkpoint: "Stop if a revision section would change a decision the board made (rather than record what was built and decided), or if carry 30's design needs a format change in 2.0."
requirements:
  - REQ-v2-adr004-v1
must_haves:
  truths:
    - "ADR-001, ADR-002 and ADR-003 each end with a 'Revision (Phase 20)' section recording what Phases 17–19 built and decided that changes them, with each item's change-log number (D-20-11)"
    - "ADR-001's RT-20 text (§4.4 at :186, the T-T1/T-T2 rows at :431-432, the summary at :526) is rewritten for D-18-51: system clock, high-water mark, backward-step alarm; no monotonic term"
    - "ADR-001's revision holds carry 30's design (unacknowledged evidence restated at compaction), marked as built after 2.0 with carry 1 (Q7)"
    - "Appendix C lists every amendment, by ADR, section and change-log item"
---

<objective>
The ADR-001/002/003 half of SC3: the revisions most of change-log items 27–118 belong to (journal format, locks, recovery, latency method, duties, compaction), so ADR-004 v1 (20-15b) stays about the adapter contracts. Builds D-20-11 ("ADR-001/002/003 get 'Revision (Phase 20)' sections …; ADR-001's RT-20 is rewritten for D-18-51"), D-20-14 for these items, and carry 30's design (Q7).

The outline's 20-15 is split three ways: this plan (docs only, starts now, as the outline's "ADR drafting" says), 20-15c (the evidence vocabulary, after the code plans) and 20-15b (ADR-004 v1, last).

**Size.** Docs only; no source file.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-11, D-20-14; Q7)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§4.1–§4.3: where items belong, the dispositions)
@.planning/phases/18-gate-pipeline-and-declared-plans/18-CONTEXT.md (items 1–19; D-18-51)
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-PHASE-GATE.md (items 20–139 at :262-329; carry 27–30)
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-FORMAT-DRAFT.md (the formats the revisions cite)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per ADR as `docs(20-15a): ...`.

**Writing.** Short sentences, plain words, one idea per sentence. Cite each item by its change-log number and the summary or decision that holds its full text; don't copy the summaries. Record what was built and decided; decide nothing new.

**No private names** in any text: before each commit, `grep -i -F -f ~/mcpack-local/private-terms.txt <changed files>` must print nothing.

**Timeouts, test first, latency.** Not applicable (docs only).

**Merge order.** Touches no file another plan touches. Merges any time; 20-15b links to it.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The three revision sections, and RT-20</name>
  <files>.planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md, .planning/phases/16-sdk2-identity-spike/ADR-002-sdk-target-modes-latency.md, .planning/phases/16-sdk2-identity-spike/ADR-003-plan-binding.md</files>
  <read_first>
    - Each ADR's existing revision sections (`ADR-001:494-531`) for the style
    - Research §4.3's dispositions (categories A to D; the merged duplicates; "Not ADR material")
    - Change-log items 1–19 (`18-CONTEXT.md`) and 20–139 (`19-PHASE-GATE.md:262-329`)
    - D-18-51 (`18-CONTEXT.md:89`)
  </read_first>
  <action>
    1. **Sort the items.** For each change-log item, decide whether it amends ADR-001, ADR-002, ADR-003 or ADR-004 (most of 27–118 are ADR-001/002/003: the journal format, locks, recovery, the latency method, duties, compaction). Keep the list; Task 2 publishes it.
    2. **ADR-001 "Revision (Phase 20)"**: the journal (format v1, the 44-byte header, frame limits, RFC 8785 JSON, CRC-32, the two-level record hash; item 27), the shared journal across copies on one machine, duties and fences, compaction (100 MiB and twice the last snapshot; "evidence first"), recovery and key switches, gate time (item 30's batch-header time, copies within 5 s, forward-step recovery). Rewrite RT-20 at `:186`, the T-T1/T-T2 rows at `:431-432` and the summary at `:526` for D-18-51: the system clock, never below the high-water mark the journal restores and shares; more than 5 s behind raises the clock alarm; `mcpack journal clock-reset` recovers from a forward jump; no monotonic term.
    3. **Carry 30's design** in ADR-001's revision: at compaction, the snapshot restates evidence the sink hasn't acknowledged, so the kept file can go at its deadline; built after 2.0 with carry 1 (incremental compaction), Q7. State the open questions it leaves, not answers.
    4. **ADR-002 "Revision (Phase 20)"**: the SDK 2.x port, the modes as built, and the latency method and limits (D-18-47; D-19-08's durable limits, item 28), the CI ceilings and the judged-run conditions.
    5. **ADR-003 "Revision (Phase 20)"**: the plan binding as built (Phase 18 summaries), the self-approval wording (draft §8.4: refused in 2.0; the field stays), and plan revoke named for 2.1 (§8.5).
    6. Each item cites its number; each section ends with the items it took.
  </action>
  <verify>
    <automated>grep -c "Revision (Phase 20)" .planning/phases/16-sdk2-identity-spike/ADR-00[123]-*.md && ! grep -n "monotonic time elapsed" .planning/phases/16-sdk2-identity-spike/ADR-001-session-identity-and-state.md && node scripts/check-invisible-chars.mjs</automated>
  </verify>
  <acceptance_criteria>
    - Each of the three ADRs has one "Revision (Phase 20)" section.
    - RT-20's monotonic carry appears only as history ("replaced by D-18-51").
  </acceptance_criteria>
  <done>ADR-001/002/003 say what was built.</done>
</task>

<task type="auto">
  <name>Task 2: Appendix C</name>
  <files>.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md</files>
  <read_first>
    - Research §4.2 (Appendix C: the ADR-001/002/003 amendments)
    - Task 1's sorted list
  </read_first>
  <action>
    1. A table: change-log item, the ADR and section it amends, one line on the change, and where the full text is (a summary or decision ID). Every item Task 1 placed in ADR-001/002/003 is in it.
    2. A closing line naming the items that went to ADR-004 v1 instead (for 20-15b's Appendix A).
  </action>
  <verify>
    <automated>node scripts/check-invisible-chars.mjs</automated>
  </verify>
  <acceptance_criteria>
    - Every change-log item 1–139 is in Appendix C or named in its closing line (a script counts them).
  </acceptance_criteria>
  <done>20-15b's Appendix A can account for every item.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-15a-01 | Repudiation | An ADR still describes a superseded rule (RT-20's monotonic carry), and a reader builds on it | mitigate | RT-20 rewritten; the revision sections |
</threat_model>

<success_criteria>
SC3's ADR-001/002/003 part: the three ADRs are revised once from Phases 17–19.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-15a-SUMMARY.md`.
</output>
