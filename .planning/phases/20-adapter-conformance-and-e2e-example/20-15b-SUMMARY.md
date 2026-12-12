---
phase: 20-adapter-conformance-and-e2e-example
plan: 15b
status: complete (v1's independent review, D-20-21, is the CTO's to run)
board_checkpoint: not triggered, with one judgment for the CTO (below, "The board checkpoint"); the wording corrections of Task 2 step 7 are for the board at close-out
---
# 20-15b Summary: ADR-004 v1 (SC3)

ADR-004 v1 is `docs/contracts.md` ("Adapter contracts" in the nav, linked from the README), written from the signed contracts draft (`f011bf3`) as a whole. Every declaration of `src/contracts.ts` is in one of its marked contract blocks, word for word with its JSDoc, and `test/contracts.test.ts` fails if they drift. Its history and Appendices A and B are `ADR-004-v1-HISTORY.md` in this folder; Appendix C is 20-15a's. ADR-004 v0 carries a "superseded by v1" banner, after draft §8.4's two edits.

Another engineer started this plan; their session ended on an account switch. Their three commits stand; this session checked them, fixed what was missing or beyond the draft, and wrote Task 3.

**Commits** (`plan/20-15b-adr004-v1`, from `feat/20-conformance-e2e` at `e55bfd9`):
- `5c1b080` test(20-15b): the contracts test reads `docs/contracts.md`, not ADR-004 v0 (Task 1; failed first: no page yet);
- `cbc4e98` docs(20-15b): ADR-004 v1 in `docs/contracts.md`, from the signed contracts draft (Task 2);
- `66d8ca7` docs(20-15b): v1 describes 20-FIX-1 (Task 2, after 20-FIX-1 merged);
- `7bf2411` docs(20-15b): v1 says nothing the signed draft doesn't (Task 2's check, this session);
- `5621589` docs(20-15b): the history, Appendix A and Appendix B (Task 3);
- `63b3707` docs(20-15b): this summary;
- after the CTO's review (his two changes):
  - `341c743` test(20-15b): the contracts test holds v1's [PUBLIC, STABLE] declarations outside `src/contracts.ts` (failed first: no marks yet);
  - `0f9d600` docs(20-15b): v1 copies those declarations, marked for the test;
  - the D-18-37 paragraph in ADR-003's Phase 20 revision, with this summary's update;
- after the CTO's third decision: `docs(20-15b): public doc comments cite v1, not planning text`;
- rebased on `8f9f6ac` (20-FIX-2 and 20-FIX-3 merged; no conflicts), then: v1 describes both fixes, Appendix B gains them, and this summary's last update.

## Task 1: the test points at v1 (checked)

`test/contracts.test.ts` reads every ```` ```ts ```` block of `docs/contracts.md` that follows a `<!-- contract -->` line. Each declaration of `src/contracts.ts` must be in exactly one block, word for word (JSDoc included, whitespace normalised), and the blocks may declare nothing else. `PHASE_20_PENDING` and the v0 comparison are gone; the "only exported types and `as const` constants" rule and the constant-value tests stay (`PERSISTED_LIMITS` by its full value, `Principal` by its `quotaKey` member). It failed first on the missing page (`5c1b080`), and passes now: 138 tests. All 44 declarations are on the page.

## The second check (the CTO's change 1)

A [PUBLIC, STABLE] item that no test held was the drift T-20-15b-01 is meant to stop, so the contracts test now holds v1's copies of the declarations that live outside `src/contracts.ts` too. Nothing moved.
- **Two marks**, HTML comments before a ```` ```ts ```` block:
  - `<!-- contract: elsewhere -->`: each declaration in the block must be exactly one exported top-level declaration of a file of `src/` other than `contracts.ts` (re-exports aren't declarations), word for word with its JSDoc, whitespace normalised as the existing check does. A function is compared by its signature: its body and an `async` modifier aren't part of it, as in a `.d.ts` file.
  - `<!-- contract: <Interface> members: <path> … -->`: the block holds only that interface, with only the named members; each is word for word the exported interface's member, with its JSDoc and a comment on its last line. A path such as `clock.recordsLost` names a member of a member's object type (`{…}`, `Readonly<{…}>`, `null | {…}`); the members on the way must be the only ones shown at their level.
- **What must be marked:** every export of `src/conformance/index.ts` (read from the file, so a new export must be added to the page), `ApproverClientOptions`, `ManifestToolEntry`, `manifestToolPins` and `readFileSinkRecords`; and the members `MCPackHandle.destroy`, `MCPackApproverListener.whenActive`, `MCPackMetrics.clock.recordsLost` and `MCPackMetrics.duties`.
- **What fails:** a missing item; a block that declares nothing or a statement with no name; a name declared twice on the page; a name `src/` doesn't export outside `contracts.ts`, or exports from two files; a members block whose interface or member `src/` doesn't have, or that shows a member its mark doesn't name; any difference in text.
- **Test first.** Run before the marks existed (`341c743`), it failed: "declarations no elsewhere block holds: expected [ 'SUITE_VERSION', 'CONTRACTS', …(22) ] to deeply equal []". With the marks (`0f9d600`) the file passes, 142 tests. Five mutations of the page each failed it and were undone: a word changed in a whole declaration (`CheckResult: differs from conformance/report.ts`) and in a member (`MCPackMetrics.clock.recordsLost: differs from src/`), an extra member (`the block shows v, which the mark doesn't name`), a renamed function (`formatReports: no exported declaration …`, and `formatReport` missing), and an unknown path (`MCPackMetrics.clock.nope: no such member in src/`).
- **The page.** The blocks replace §14.2's export table, the "report" paragraph and §14.3's option tables, and the one-line signatures in §7.1, §7.2, §15.1, §15.2 and §15.4; §13.1 gains the metrics block before its bullets. The signed prose around them stays. §0's intro and §0.3 say which blocks are held to which file.
- **No item differs from its declaration.** Every declaration's signature and shape is the signed draft's (§3.2, §3.3, §5.1, §5.2, §5.4–§5.6, §9). Their doc comments, now on the page, add text the draft doesn't have; the list is under "Every place v1 differs", item 6.

## Public doc comments cite v1 (the CTO's decision 3)

- **What changed.** In the doc comments of every declaration v1 copies (all of `src/contracts.ts`, and those elsewhere in the second check), each reference to planning text is replaced by the v1 section that says the same (`docs/contracts.md §N`), or dropped where none does: the contracts draft, 19-FORMAT-DRAFT, ADR-001 to ADR-003 and v0's decisions, D-NN-NN decisions, QA and red-team findings, board questions, plan, carry and B-20 numbers. `src/contracts.ts`'s header, which `dist/contracts.d.ts` carries, too. Kept: `@since v2.0 (Phase N)` tags and "`'clock'` was a Phase 18 addition" (version history, not citations), and `checkEvidenceSink`'s "(see the module comment)" (source, not planning text).
- **Signed wording.** Two comments carry wording the draft signed, and only their citations change: §8.4's `selfApproval` comment ("(ADR-003 §5.2)" is now "(docs/contracts.md §6.2)") and §9's `fenceRefusals` comment ("(carry 27)" dropped). The contracts test's two pinned wordings follow. For the board's close-out list.
- **Comments only.** `dist/` was built before and after; each `.js` and `.d.ts` file, printed by the TypeScript printer with comments removed, is identical: 238 files, 19 differ in comments only, none in code. (A first check that compared raw scanner tokens reported six false differences: the scanner can't tell a regular expression from a division without context.)
- **Kept in step.** The page's marked blocks were re-copied from `src/` with the same tool the second check uses, and a new test fails if a marked block cites planning text again (checked by planting "contracts draft §3.1" in one: two tests failed). Internal comments elsewhere in `src/` keep their references.

## 20-FIX-2 and 20-FIX-3 in v1 (after the rebase on `8f9f6ac`)

Read from `20-FIX-2-SUMMARY.md` and `20-FIX-3-SUMMARY.md`. Neither contradicts signed text: both bring the code in line with draft §4.3 (a) and (b) ("a handler timeout or a lost reply after `uncertain` stays dropped"; "only a non-result … is dropped"), and with §4.4's order (a direct call's `quota.failed_error` is a `completed` record that denies). So v1 adds to §6.3 and §9.2 and changes no signed sentence:
- **v1 §6.3, "What is no answer":** MCPack's own abort (wrap and proxy cancel the request at the handler timeout; a build handler that rethrows exactly `ctx.signal.reason`, while an error of its own is still its answer); a lost connection in wrap and proxy mode (a run on approval before its timeout becomes a dead letter with `lost_reply`, nothing stored; a `sideEffects: 'none'` run fails); what the upstream sent itself stays its answer.
- **v1 §6.3, the known limit:** no late answer in wrap or proxy mode; such an execution stays `uncertain` (`handler_timeout`) for an operator.
- **v1 §9.2, "A direct call with no answer":** `quota.uncertain_timeout` or `quota.uncertain_error` (usage reserved, a retry gets the uncertain answer), or for a `sideEffects: 'none'` tool `quota.failed_timeout` or `quota.failed_error` (released); a cancellation before dispatch the same.
- **Appendix B:** B-20-19 (20-FIX-2) and B-20-20 (20-FIX-3).

## Task 2: ADR-004 v1 (checked, then corrected)

**The step 7 corrections, each in:**
- Draft §4.3 (b)'s result guard is "the hold's latest execution"; "no `tombstoneUntil`" is in (a) only (v1 §6.3). This session tightened (b)'s fall-through bullet, which said "latest" twice.
- Draft §7's held-call sentence holds "for any principal, an ordinary one included", with 20-07a's two measured limits (7,302 bytes; 11,449, or 11,404 with 32-character key IDs), matching the CHANGELOG (v1 §2.3).
- `hold.uncertain` at most once per execution: `docs/approvals.md`'s event table (`cbc4e98`), and v1 §6.3 and §8.
- Rule 6's log-once set is bounded at 64 engine versions (v1 §3.3).
- `--timeout-ms` is a whole number from 1 to 600,000 (v1 §15.2).
- Open item 3: v1 §3.4 checks condition IDs and rolling-cap IDs; Appendix B gains the rulebook check as B-20-14, with the `validate.ts:665` correction.

**`.planning/STATE.md`'s notes, each in:**
- "For 20-15b" (wave 2): the four items above.
- "For 20-15b" (wave 3): a store that never answers takes about 2.5 minutes to report (v1 §14.4); an unknown `v` is a whole number from 1, and the file store hands such a line to startup unchecked (v1 §9.6); `docs/approvals.md` says keep one `seen` map and never delete signature entries, and the floor survives clearing the map (also v1 §8.1); 20-11a's two operator texts are in v1 §13.2 and §15.1 and in `docs/journal.md`'s stopping-a-copy section; a sink write's wait ends at its abort, and step 2 waits for approval decisions in flight (v1 §15.1).
- "For 20-15b" (20-15c): the catalogue's eleven fact names and its every-frozen-list test (v1 §9.9 links the catalogue and doesn't list names; the history records both differences); the four renames (v1 §9.9, Appendix B's B-20-15).
- The 20-15c audit: (1) the duplicate `hold.request_unreadable` is in B-20-15; (2) `hold.switch` is described as 20-FIX-1 built it (v1 §10, §13.2; B-20-17); (3) 20-FIX-2 is still open, so v1 §6.3 and §9.2 are as signed; (4) the IDs with no writing path are 20-16's. Also 20-15c's D9 finding: v1 §9.8 now says refusals are recorded only while the journal takes writes.

**What this session fixed (`7bf2411`, `5621589`):**
- **Missing, signed:** `EvidenceSink.name` is 1–128 characters and may appear in log lines (draft §2.2's type comment, which `src/contracts.ts` doesn't carry; v1 §9.4). "Core writes neither yet" for `watch` and `response` (§2.1 rule 8; v1 §3.4).
- **Beyond the draft, trimmed:**
  - "Every export of `@llvs/mcpack` and `@llvs/mcpack/conformance` is part of the 2.0.0 API";
  - the `[PROVISIONAL]` row's "then it takes one of the marks above";
  - the built-in engine's brand detail and "every other output rule still applies to it" (v1 now has rule 8's "core's own and isn't checked");
  - "naming the field and the prefix" on the rulebook check (replaced by open item 3's own words about the policy hash);
  - the reference store's two quoted refusal texts, and the quoted startup message for a later checkpoint version (the behaviour stays; the texts are in the CHANGELOG and `docs/evidence.md`);
  - the vocabulary test's "or lists one the code no longer writes".
- **Wrong:** v1 §9.8 said D9 refusals are recorded; after a journal failure they aren't (20-15c). v0's banner called v1 itself signed; it now says v1 is written from the signed draft.
- **A reference added:** v1 §12 points to the README and `docs/analytics.md` for `getAnalytics()`, the home of change-log items 105–109 (Appendix C sends them to v1). It adds no contract text.

## Task 3: the history (done)

`ADR-004-v1-HISTORY.md`:
- **The history:** v0 to v1 and the type changes in brief, where v1 lives, the draft's two review rounds (56 and 22 findings, none rejected, with the parts not taken), the board's Q1–Q10 answers, open items 1–5 and the four changes for its attention, and the corrections and accepted deviations v1 records.
- **Appendix A.1:** one row per item 1–139, `139(a)` and `139(b)` apart, each with its D-20-14 disposition: v1 with its section, merged (each member points to its group), superseded (9, 11, 81's timing), Appendix C (with the type side of items 1–19, per 20-15a's note), or, for 18-S8, not ADR material. The verify command passes: "items 1-139: one row each".
- **Appendix A.2:** 18-S1 to 18-S9. The research counted them without listing them, so they are named here from the Phase 18 summaries' change-log sections, keeping the research's dispositions for 18-S1 (superseded), 18-S3 (merged, the `PlanResult` contradiction with v0 line 450), 18-S5 (rule IDs, board Q4c) and 18-S8 (not ADR material).
- **Appendix B:** B.1 is draft §10 word for word (checked by a string comparison with `f011bf3`), with a map from the draft's section numbers to v1's. B.2 adds, each naming its plan: B-20-14 the reserved-prefix rulebook check (20-05a), B-20-15 the four renames and the single `hold.request_unreadable` (20-15c), B-20-16 `createApproverListener()` after `destroy()` and duty metrics keeping their last values (20-11a), B-20-17 the switch's record, event and retention (20-FIX-1), B-20-18 the one canonicaliser's new refusals (20-03). Then the bare-string delegation hop (part of B-20-4, 20-07a) and what is additive since the draft.

## Draft checklist: every [PUBLIC, STABLE] item, by draft section

| Draft | Item | v1 | How it is checked |
|---|---|---|---|
| §1.1–§1.3 | The marks, the 2.x rule, format versions, unknown fields, v1's home, the provisional parts | §0.1–§0.4 | Read against the draft |
| §2.1 | `RiskEngine` and its types; `evaluateResponse` [PROVISIONAL]; rules 1–11; `RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS` | §3.1–§3.4 | Contract blocks: the test; rules read against the draft |
| §2.2 | `EvidenceSink`; what the drain sends; rules 1–7; the name rule | §9.4 | Contract block: the test; the name rule against `src/evidence/sink.ts:61` |
| §2.3 | `CheckpointStore`; rules 1–6, the case table, the fixed texts | §9.5 | Contract block: the test |
| §2.4 | `Checkpoint`, closed | §9.6 | Contract block: the test |
| §3.1–§3.6 | The suite: shipping, exports, options, the 45 checks, the node script, its limits | §14.1–§14.6 | The 20 exports' blocks: the second check |
| §4.1, §4.4 | The order of a run on approval; the §3.5 amendment; `principalKey`'s comment | §9.2; `CallerEvidenceRecord` block | Text against the draft; the block by the test |
| §4.2 | `toolError` [PROVISIONAL] | §9.3 | Against the draft |
| §4.3 | Late results (a), (b), the one-event rule | §6.3 | Against the draft, with the m10 correction |
| §5.1 | `destroy(options?)`: the bound, the eight steps, the worst case | §15.1 | `MCPackHandle.destroy`: the second check (members) |
| §5.2 | `mcpack manifest pins`, `manifestToolPins`, `ManifestToolEntry`, exit codes | §15.2 | Both declarations: the second check |
| §5.3 | `mcpack keys init`, exit codes | §15.3 | Against the draft |
| §5.4 | `readFileSinkRecords` | §15.4 | The second check |
| §5.5 | `ApproverClientOptions.journal`, B-20-13 | §7.1 | `ApproverClientOptions`, whole: the second check |
| §5.6 | `whenActive(signal?)` | §7.2 | `MCPackApproverListener.whenActive`: the second check (members) |
| §6.1, §6.2 | Ingress codes, statuses, the `id` rule, the suffix (prose [DOCUMENTED]); the grammar and 32 vectors | §4.3, §4.4 | Texts and vectors compared with the draft |
| §7 | The eight identity limits, the check on principals, refusals, operator lines | §2.3, §2.4 | `PERSISTED_LIMITS` block: the test |
| §7.1 | The webhook removal floor | §8.1 | Against the draft |
| §8.1 | `quotaKey`, the read fallback, the check on read | §2.2; `Principal` block | The block by the test |
| §8.2–§8.5 | `StateStore` internal; SHA-384 only; the self-approval wording; plan revoke | §11, §10, §6.2, §16 | Blocks (`HASH_ALGS`, `ApprovalEvidence`) by the test |
| §8.6 | Record shapes [PUBLIC, STABLE]; rule IDs and fact names [DOCUMENTED] | §9.9 | Against the draft and 20-15c |
| §9 | `clock.recordsLost`, `duties.*.fenceRefusals`, `v: 1` | §13.1 | `MCPackMetrics.clock.recordsLost` and `.duties`: the second check (members) |
| §10 | Appendix B | History, B.1 | Word for word |

## Every place v1 differs from the signed draft's wording, with its reason

**1. Wording corrections and accepted deviations** (Task 2 step 7; for the board at close-out):
- v1 §6.3 (b): the result guard is the hold's latest execution; no `tombstoneUntil` there (20-08 as built; plan check m10, F1).
- v1 §2.3: "for any principal, an ordinary one included", plus the measured limits (20-07a; plan check M2).
- v1 §3.3 rule 6: the 64-version bound (20-05a; m8, accepted).
- v1 §15.2: `--timeout-ms` 1–600,000 (20-12a; n4, accepted).
- v1 §3.4: "or rolling-cap ID" (open item 3 said both call sites are condition IDs; 20-05a).

**2. The CTO's notes in `.planning/STATE.md`** (decided by the CTO, not signed text):
- v1 §14.4: a store that never answers takes about 2.5 minutes (20-09b).
- v1 §9.6: an unknown `v` is a whole number from 1; the file store hands it to startup (20-09b).
- v1 §8.1: one `seen` map for the receiver's lifetime; clearing the map keeps the floor (20-07b).
- v1 §13.2, §15.1: the two 20-11a lines (a failed shutdown step; `createApproverListener()` after `destroy()`); step 2 waits for approval decisions and actions in flight; a pending write's wait ends at the drain deadline's abort.
- v1 §9.9: four rule IDs renamed before 2.0.0; the test checks every released frozen list, not only the last release's (20-15c).
- v1 §9.8: refusals are recorded only while the journal takes writes (20-15c's finding).
- v1 §10, §13.2: what a switch does with a running run, and its operator line (20-FIX-1, merged; the line's wording is the CTO's).
- v1 §6.3 ("What is no answer", the known limit) and §9.2 ("A direct call with no answer"): 20-FIX-2 and 20-FIX-3 as merged (above).

**3. Consequences of signed rules, stated** (no new rule):
- v1 §3.3 rule 4: `hold` absent or an object, "`null` isn't" (B-20-11's "isn't an object"; 20-05a); "With `allowAll`, there is no such role" (a role in `config.roles`, when there are none).
- v1 §0.1: a `[PROVISIONAL]` row in the marks table, defining draft §1.3's mark.
- v1 §7.1: "in every mode, `socketPath` included" (open item 5).
- v1 §6.3: "'Late' below means after the run's own timeout" (the draft's `late` flag).
- v1 §9.3: the comment reads "gains, in Phase 21" (draft §4.2: Phase 21 builds it).
- v1 §15.1: "Await it before the process exits" (the draft's "callers that ignore the promise").

**4. Editorial** (the plan's "v1 states the contract; the history holds how it got there"):
- Sections follow research §4.2's order (§0 to §17), and cross-references are renumbered.
- File and line citations, "Today …" paragraphs, plan numbers and review IDs are left out; §4.3 is in the present tense.
- Code blocks are `src/contracts.ts`'s declarations, not the draft's excerpts, so their comments are the code's (for example `PERSISTED_LIMITS`' tenant comment has no line number). The suite's API, the helpers' signatures and the metrics fields are copied from their own files in `src/`, whole or by member (the second check), where the draft had excerpts and v1 first had tables.
- Draft §8.6's families of rule IDs and its nine fact names are left to the catalogue, which lists all eleven.

**5. Code the draft doesn't cover, described as it is** (the checkpoint's exception): v1 §1 (the map), §2's and §3's introductions, §4.1 and §4.2, §5, §6.1, §7's and §8's introductions, §9's introduction and §9.7, §10's keys bullet (bar 20-FIX-1), §11's journal sentence, §12 (with 19-FORMAT-DRAFT's marks on configuration, the manifest and keys), §13.2's carry-26 lines (19-FIX-duties), §13.3 (19-FORMAT-DRAFT §9), §16's HTTP example (D-20-09, as the plan lists it) and §17 (the signed decisions, summarised).

**6. The doc comments the second check brings onto the page** (the CTO's change 1). Each block is its declaration with its JSDoc, so v1 now carries the code's own wording beside the signed prose. None contradicts the draft; these say more than it does:
- `formatReport` prints a heading line, then failures, then the checks that didn't run (20-05b deviation 7);
- `callContext` computes `canonicalArgs` from `args` and throws on a given one that differs; the caller's objects are copied, never frozen; `planContext` defaults to no caps;
- `checkRiskEngine` runs D4 after D5 and rejects an `engine` that isn't an object; `checkEvidenceSink` stops a run whose call doesn't settle within three times `sinkTimeoutMs` (20-05b deviation 4), and its subject is the first sink's name;
- `sampleEvidenceRecords` takes a `count` from 1 to 1,000,000 and a `clockStepBackMs` of at most a day; its first record is a checkpoint, and `seq` and `evidenceSeq` differ;
- `StorePlace`: a local store may ignore `deployment`; `ApproverClientOptions.timeoutMs` defaults to 30,000;
- `manifestToolPins` sorts in UTF-16 code-unit order, freezes its result, and refuses a `tools` that isn't an array or an element that isn't an object (20-12a deviation 6);
- `whenActive`: an active listener resolves before an already-aborted signal is looked at (20-11b's reading of §5.6, which orders only the closed case);
- the comments' planning references were replaced by v1 sections afterwards (the CTO's decision 3, above).

## The board checkpoint

- **Anything the draft doesn't say:** after this session's trims, every remaining difference is in the list above: a step 7 correction, a CTO note, a consequence of a signed rule, an editorial change, or code the draft doesn't cover. I judge none a new rule.
- **A [PUBLIC, STABLE] item that can't be checked against `src/contracts.ts`.** Raised in the first report; the CTO decided: a second check in the test, no move. Done (above): every [PUBLIC, STABLE] declaration v1 copies is now held to its file.
- **The independent review** (D-20-21) hasn't run; its findings and fixes go here.

## Deviations

1. **Files outside `files_modified`** (from the first session, kept):
   - `docs/journal.md`: one line in the stopping-a-copy section with 20-11a's two operator texts, as `.planning/STATE.md` asks ("List both in `docs/contracts.md` and the stopping-a-copy docs").
   - `src/contracts.ts`: the file header comment only, naming `docs/contracts.md` as the page it is checked against (no declaration, no emitted code but the comment).
2. **The 18-S numbering is this plan's.** The research gave no list (A.2's note).
3. **After the CTO's review:** `.planning/phases/16-sdk2-identity-spike/ADR-003-plan-binding.md` (one paragraph in its Phase 20 revision, as directed) and `ADR-004-v1-APPENDIX-C.md` (20-15a's file: one row in C.2 for that paragraph, so the appendix lists every revision entry; not directed, kept minimal).
4. **The test reads modifiers by their text** (`getText(file) === 'export'`, as the existing check does): TypeScript's name for the export keyword's syntax kind matches the private-terms list (20-13a met the same). Fixed before the branch left this machine, by folding the fix into the test commit.
5. **v1 §12's analytics pointer**, so items 105–109 have a home in v1 (Appendix C sent them to v1).
6. **The comment cleanup** (approved by the CTO as outside the plan's files): comments only, in `src/contracts.ts`, `src/conformance/` (contexts, engine, records, report, sink, store), `src/evidence/file-sink-reader.ts`, `src/manifest/manifest.ts`, `src/metrics.ts` and `src/types.ts`.

## For the CTO

- **20-FIX-2 and 20-FIX-3** are merged and described (above).
- **D-18-37 (the CTO's change 2)** is now in ADR-003's Phase 20 revision, §5a, in that section's style; Appendix A's 18-S9 row points there. D-18-37 isn't in `18-CONTEXT.md` (its decision table has no D-18-37 row, and items 1–19 don't name it), so the paragraph cites where it is: `18-07-SUMMARY.md`, `18-CARRY.md` and `18-PHASE-GATE.md`'s change-log notes.
- **The history's link to Appendix C and v1** uses relative paths inside `.planning/`; `docs/contracts.md` links the history by absolute GitHub URL (it is on the docs site's path).
- **Rebase:** on `8f9f6ac`, with no conflicts.

## Gates

**After the comment cleanup and the rebase on `8f9f6ac`** (Node 22.23.3): `npm run typecheck`, `npm run typecheck:test` and `npm run build` exit 0; `dist/` with comments removed identical before and after the cleanup; `npx vitest run test/contracts.test.ts` 143 passed; `cmp README.md docs/docs.md` no difference; `npm run check:invisible` clean; Task 3's counting command "items 1-139: one row each"; the secret-shape scan prints nothing; the private-terms grep gives 0 for every file in the diff and for `git log -p 8f9f6ac..HEAD`.

**After the CTO's two changes** (Node 22.23.3, at the ADR-003 commit): `npm run typecheck`, `npm run typecheck:test` and `npm run build` exit 0; `npx vitest run test/contracts.test.ts` 142 passed; `cmp README.md docs/docs.md` no difference; `npm run check:invisible` 659 files clean; Task 3's counting command "items 1-139: one row each"; the secret-shape scan prints nothing; the private-terms grep gives 0 for every file in the diff and for `git log -p e55bfd9..HEAD`. Coverage wasn't rerun (no source change; the CTO's gate list for this round).

**First round,** at `5621589`:
- `npm run typecheck`, `npm run typecheck:test` and `npm run build` exit 0.
- Task 1 and Task 2's verify: `npx vitest run test/contracts.test.ts`: 138 passed; `cmp README.md docs/docs.md`: no difference; `npm run check:invisible`: 658 files clean.
- Task 3's verify: `node scripts/check-invisible-chars.mjs` clean, and the counting command prints "items 1-139: one row each".
- `npm run test:coverage`: 110 files, 5,038 tests passed. Statements 99.43% (17,646 / 17,746; floor 99%), branches 97.95%, functions 98.74%, lines 99.74%.
- `npm run test:multi`: not run (no journal, duty, evidence, hold or shutdown code changed). Latency: not run locally (ENGINEER-RULES).
- The secret-shape scan over `git log -p e55bfd9..HEAD` prints nothing.
- The private-terms grep (`grep -c -i -f ~/mcpack-local/private-terms.txt`) gives 0 for every file in the diff.
