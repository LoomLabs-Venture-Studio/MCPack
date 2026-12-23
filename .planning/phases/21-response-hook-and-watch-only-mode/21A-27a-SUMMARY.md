# 21A-27a Summary: ADR amendments

**Branch:** `plan/21a-27a-adr-amendments` from `e612533`. Docs-only: nothing under `src/`, `test/`, `scripts/`, `docs/`, `examples/`, `packages/` or `package.json` changed. `21A-CONTRACTS-DRAFT.md` is unchanged.

## What changed
- **ADR-001** gets a "Revision (Phase 21A)" section with A-7's three items: (a) watch mode needs the journal (§2.9); (b) a `sudo` run-as of `ALL` or root, or `doas` `as root`, is an administrator's right the declaration covers (§1.4, FU-15); (c) the writer record carries the check's report (§1.6, Q14).
- **In-place edits, each marked "revised Phase 21A":** §4.2's first bullet, "tests, and watch mode" to "tests only" (A-7 (a)); §4.8's watch-fallback paragraph and step 3, and T-J4 (i) (S1, CTO decision (a)). The old "blocks nothing" and "every hour" wording is gone: watch still refuses what identity, roles and transport limits refuse (draft §2.1), and the draft has no hourly line (§1.6).
- **`ADR-004-v1-APPENDIX-C.md`** gets C.4 "Phase 21A", one row per item (A-7 (a), (b), (c), S1).
- **`21A-PHASE-GATE.md`** is a stub with the "Closed in build" table (every §8 item, N11 as option (a)). Owners come from the outline; commit hashes are left for 21A-29. N5 (`toolsCannotActAsGateUser`) is named in no plan; I assigned it to 21A-11's `declaration` check, for 21A-29 to confirm.
- ADR-003 is not edited.

## CTO, 2026-12-16: decision (a) extended to three more S1 sentences
Conformance to S1, not a new decision. Each carries an inline "revised Phase 21A (S1)" note; the decisions' history is not rewritten. Named in C.4's S1 row.
- §4.8's "watches but doesn't enforce" bullet: without `config.enforce` it watches; with it and a failed check, startup is refused.
- T-J4 (iv): watch holds only without `config.enforce`; given and failing, startup is refused.
- §8 decision 11 and the RT-01 note (Revision 2026-12-05 list): from Phase 21 the outcome without (a) is watch only if `config.enforce` isn't given; refused if it is.

N5 stays with 21A-11 (`declaration` covers `DECLARATION_NAMES`, `toolsCannotActAsGateUser` among them).

## Checks
`npm run check:invisible`: 780 files clean. Private-terms grep: 0 on every changed file.
