---
phase: 20-adapter-conformance-and-e2e-example
plan: 15b
type: execute
wave: 5
depends_on: [20-14b, 20-15a, 20-15c]
files_modified:
  - docs/contracts.md
  - mkdocs.yml
  - README.md
  - docs/docs.md
  - docs/approvals.md
  - CHANGELOG.md
  - test/contracts.test.ts
  - .planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md
  - .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md
autonomous: true
board_checkpoint: "Stop if v1 would say anything the signed draft doesn't (beyond describing code the draft says is unchanged, and the wording corrections listed in Task 2 step 7, which the board sees at close-out), if a [PUBLIC, STABLE] item can't be checked against src/contracts.ts, or if the independent review (D-20-21) finds a contract error that needs a change to signed text. Wording correction for the board at close-out: §4.3 (b)'s result guard is \"the hold's latest execution\"; \"no tombstoneUntil\" applies to (a) only (plan check m10; 20-08-SUMMARY)."
requirements:
  - REQ-v2-adr004-v1
must_haves:
  truths:
    - "docs/contracts.md ('Adapter contracts' in the nav) holds the full ADR-004 v1 text with the stability marks, the provisional sections and the version rules (§1; D-20-11, D-20-12, D-20-13, D-20-15)"
    - "test/contracts.test.ts compares every declaration of src/contracts.ts word for word with docs/contracts.md's code blocks; the PHASE_20_PENDING map is gone"
    - "The history file holds Appendix A (every change-log item 1–139 and every Phase 18 summary contract change with a disposition, D-20-14) and Appendix B (§10's B-20-1 to B-20-13 plus anything later plans added); Appendix C is 20-15a's"
    - "ADR-004 v0 carries a 'superseded by v1' banner; nothing else in it changes"
    - "Carry 26's operator lines and §8.2–§8.5's wording are in v1; B-20-9 and B-20-10 are recorded"
---

<objective>
SC3: ADR-004 v1, published on `main` in `docs/contracts.md`, revised once from Phases 17–19, and checked against the code by a test. Builds the signed draft (f011bf3) as a whole: §1 (marks, version rules, home, provisional sections), §2–§9 as the contract text, §10 as Appendix B, and the open items as decided. D-20-11 to D-20-15; carry 26.

The outline's 20-15 is split three ways: 20-15a (ADR-001/002/003, Appendix C), 20-15c (the evidence vocabulary) and this plan, which comes last because the code block must match the final `src/contracts.ts` (20-14b).

**Size.** One large page and one test change, plus the history file. L, as the outline sized 20-15.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (all; it is binding)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-11 to D-20-15, D-20-21)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§4.2 the proposed sections, §4.3 the dispositions)
@.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md
@.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-APPENDIX-C.md (20-15a)
@docs/evidence-rules.md (20-15c)
Every Phase 20 SUMMARY (what was built, and any change a plan recorded for Appendix B)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit as `docs(20-15b): ...` / `test(20-15b): ...`.

**Writing.** Short sentences, plain words. v1 states the contract; the history file holds how it got there. Where v1 and the code differ, the code is checked against the signed draft first: a code bug is reported to the CTO, not written into v1.

**No private names** in any text: before each commit, `grep -i -F -f ~/mcpack-local/private-terms.txt <changed files>` must print nothing.

**Timeouts, latency.** Not applicable.

**Test first.** Point the test at `docs/contracts.md` before the page is complete; its failures list what the page still lacks.

**Merge order.** The last plan to touch `test/contracts.test.ts`, `mkdocs.yml`, `README.md` and `docs/docs.md`. Rebase on the phase branch after 20-14b, 20-15a and 20-15c merge.

**Independent review (D-20-21).** After the engineer's work, the CTO has v1 reviewed independently (at most three rounds). Fixes are made in this plan.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The test points at v1</name>
  <files>test/contracts.test.ts</files>
  <read_first>
    - `test/contracts.test.ts` (the v0 comparison, `SLICE`, `PHASE_20_PENDING`)
    - Draft §1.2 ("`test/contracts.test.ts` checks the page's code blocks against it")
  </read_first>
  <action>
    1. Read every ```` ```ts ```` block under `docs/contracts.md`'s contract sections (mark them so prose examples aren't read, for example blocks following a "Contract:" line, or an HTML comment marker).
    2. Every exported declaration of `src/contracts.ts` must appear in those blocks word for word (JSDoc included, whitespace normalised), and every declaration in the blocks must exist in `src/contracts.ts`. The "only exported types and `as const` constants" rule stays.
    3. Remove `PHASE_20_PENDING` and the v0 comparison. Keep the constant-value tests.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck:test && npx vitest run test/contracts.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - The test fails until the page holds every declaration (expected at this point), naming each missing one.
  </acceptance_criteria>
  <done>The page is held to the code.</done>
</task>

<task type="auto">
  <name>Task 2: ADR-004 v1</name>
  <files>docs/contracts.md, mkdocs.yml, README.md, docs/docs.md, docs/approvals.md, CHANGELOG.md, .planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md</files>
  <read_first>
    - Research §4.2 (the proposed sections, §0 to §16)
    - The signed draft, section by section
    - `src/contracts.ts` (after 20-14b)
    - Carry 26 (`19-PHASE-GATE.md`: the duty operator lines and the kept-file line)
  </read_first>
  <action>
    1. Write `docs/contracts.md` in research §4.2's order. It holds:
       - §0: status, change policy, the three marks, the 2.x rule, format versions (D-20-13), what Phase 21 may still change (§1.3);
       - the contract map; identity (with §7's limits); the pipeline and `RiskEngine` (§2.1, its 8 rules, the reserved lists); the wire surface (reserved tools and arguments, fixed texts, §6's ingress texts and the `id` echo);
       - plans, targets and quotas as engines see them; holds, approvals and dead letters; the approver API and listener (§5.5, §5.6); hold events and webhooks (§7.1's floor);
       - evidence: the union, the order (§4), the sink (§2.2), checkpoints (§2.3, §2.4), `verifyEvidenceChain`, D9 as a sink sees it, and a link to the vocabulary page (20-15c);
       - hashes, keys and sealing (§8.3: SHA-384 only in 2.0; three methods read); the state store stays internal (§8.2); configuration by reference;
       - the operational surface: `metrics()` with §9's fields, the operator lines (carry 26: the duty takeover, lost, gave-up, heartbeat and fence-renewed lines, the kept-file line, and Phase 20's: the engine truncation line, the issuer and resolver lines, `destroy()`'s invalid-option line), the CLI exit codes (§5.2, §5.3);
       - the conformance suite (§3, with §3.6's limits); the public helpers (§5);
       - not in v1 (plan revoke in 2.1, §8.5; the HTTP example, D-20-09; the storage contract with cluster mode);
       - decisions and consequences.
    2. The contract code blocks are exactly `src/contracts.ts`'s declarations (Task 1's test). Other types are referred to, not copied.
    3. The self-approval wording is §8.4's. v0's "may still choose SHA-256" is gone (B-20-10). v0's `Hold`, `Plan`, `PlanStatus` and `ApprovalGrant` are named [INTERNAL] (B-20-9).
    4. Nav "Adapter contracts"; a README link (absolute GitHub URL); copy README to `docs/docs.md`.
    5. **ADR-004 v0.** First make §8.4's two edits: remove "the rulebook allowed" at v0 line 83 and in the `selfApproval` comment at line 547, with §8.4's wording (plan check m6). Then add a banner at its top: superseded by v1, with the path. Nothing else in v0 changes.
    6. CHANGELOG "Upgrade notes (2.0.0 in progress)": a pointer to v1 and to Appendix B.
    7. **Corrections and deviations v1 records** (plan check m8, m10, n4; `.planning/STATE.md`, the bullet "For 20-15b"):
       - §4.3 (b)'s result guard is worded "the hold's latest execution"; "no `tombstoneUntil`" applies only to (a)'s `uncertain` case, as 20-08 built it (`20-08-SUMMARY.md`). A wording correction to signed text, named in `board_checkpoint` for the board at close-out;
       - §7's held-call sentence holds for any principal, not only a large one; v1 gives the two practical limits 20-07a measured;
       - `hold.uncertain` is raised at most once per execution (§4.3's rule); check `docs/approvals.md` says so;
       - §2.1 rule 6: the log-once set is bounded at 64 entries, after which nothing more is logged (20-05a; a deviation the CTO accepted);
       - §5.2: `--timeout-ms` takes a whole number 1–600,000 (20-12a; a deviation the CTO accepted);
       - open item 3's `validate.ts:665` is a rolling-cap ID, and Appendix B gains the reserved-prefix rulebook check (Task 3).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/contracts.test.ts && cmp README.md docs/docs.md && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The contracts test passes.
    - Every [PUBLIC, STABLE] item in the signed draft appears in v1 (a checklist in the summary, by draft section).
  </acceptance_criteria>
  <done>ADR-004 v1 is published on the branch.</done>
</task>

<task type="auto">
  <name>Task 3: The history, Appendices A and B</name>
  <files>.planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md</files>
  <read_first>
    - D-20-14 (the merged duplicates, the superseded items)
    - Research §4.3 (categories A to D)
    - 20-15a's Appendix C (the items it placed)
    - Draft §10 (Appendix B, B-20-1 to B-20-13)
  </read_first>
  <action>
    1. **The history:** v0 → v1, the review rounds of the draft (§13), the board's decisions (Q1–Q10, open items 1–5), and a pointer to `docs/contracts.md`.
    2. **Appendix A:** one table row per change-log item, its number alone in the first column (`139(a)` and `139(b)` on separate rows), and a row for every Phase 18 summary contract change (18-S1 to 18-S9), each with a disposition: built and documented in v1 (with the v1 section), merged with another (D-20-14's groups), superseded (9, 11, 81's timing, 18-S1), placed in ADR-001/002/003 (Appendix C), or not ADR material (18-S8).
    3. **Appendix B:** §10's B-20-1 to B-20-13 as signed, then any breaking change a Phase 20 SUMMARY recorded beyond them. One is already known: rulebook condition IDs and rolling-cap IDs under a reserved prefix are a startup error (20-05a; open item 3), which §10 doesn't list. Also correct open item 3's note that `validate.ts:665` is a condition ID: it is a rolling-cap ID, checked anyway as signed.
  </action>
  <verify>
    <automated>node scripts/check-invisible-chars.mjs && node -e 'const [f,h]=process.argv.slice(1);const t=require("fs").readFileSync(f,"utf8");const i=h?t.indexOf(h):0;if(i<0)throw new Error("no section "+h);let s=t.slice(i+(h?h.length:0));const j=h?s.search(/^## /m):-1;if(j>=0)s=s.slice(0,j);const n=new Map();for(const m of s.matchAll(/^\| *(\d{1,3})(\([ab]\))? *\|/gm)){const k=m[1]+(m[2]??"");n.set(k,(n.get(k)??0)+1)}const bad=[];for(let x=1;x<=139;x++)for(const k of x===139?["139(a)","139(b)"]:[String(x)])if(n.get(k)!==1)bad.push(k+"="+(n.get(k)??0));if(bad.length){console.error("items missing or repeated:",bad.join(" "));process.exit(1)}console.log("items 1-139: one row each")' .planning/phases/20-adapter-conformance-and-e2e-example/ADR-004-v1-HISTORY.md '## Appendix A'</automated>
  </verify>
  <acceptance_criteria>
    - The verify command passes: each item 1–139 has exactly one row in Appendix A (plan check m9). Merged groups have a row per item, pointing to the group.
    - Appendix B holds B-20-1 to B-20-13 word for word and the additions, each naming its plan.
  </acceptance_criteria>
  <done>Every change is accounted for, and Phase 22's migration guide has its list.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-15b-01 | Tampering | The published contract drifts from the code | mitigate | The contracts test against the page |
| T-20-15b-02 | Repudiation | A breaking change on `main` is missing from the migration list | mitigate | Appendix B from every SUMMARY |
| T-20-15b-03 | Info disclosure | Planning text with private names reaches the public docs | mitigate | The private-terms check before each commit |
</threat_model>

<success_criteria>
SC3: "ADR-004 v1 is published, revised once from Phases 17–19."
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-15b-SUMMARY.md`, with the draft-section checklist and the review's findings.
</output>
