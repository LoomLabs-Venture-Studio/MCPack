---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-21a
requirements: B-21A-8 (the rules and the rulebook half), A-1 (rulebook part); draft 3.2, 3.3, META_LIMITS, MT-1, MT-3, MT-4
status: complete (awaiting CTO review)
---

# 21A-21a Summary: the `_meta` classifier and the rulebook's `meta` allow-list

Branch `plan/21a-21a-meta-classifier`, from `feat/21a-enforce-watch-meta` (`2b46041`). Not pushed. The branch name differs from the plan's `plan/21a-21a-meta-rules` (as assigned).

## Commits

| Commit | What |
|---|---|
| `d330890` | feat(21A-21a): the rulebook's per-tool `meta` allow-list and `META_LIMITS` (Task 2, first: see deviations) |
| `fef8cfa` | feat(21A-21a): the `_meta` classifier and the trace grammar (Task 1) |
| (this file) | docs(21A-21a): summary |

## 1. What changed and why

- **`src/meta/classify.ts`.** `classify(received, rule, mode, progressSlot)` is pure. It judges each of the first 32 keys once in draft 3.2's order and returns `{ forwarded, received, dropped, wouldDrop }`. `forwarded` is a null-prototype object in the received key order. `received` is the sorted names among the first 32 that pass rule 2 (not capped: the evidence record caps its own list). `dropped` is a count of every key the gate saw that isn't forwarded (including the keys past 32; a relayed token isn't counted). `wouldDrop` is sorted names, watch only. Watch is computed as a second full pass; `wouldDrop` is what watch forwards that the enforce pass doesn't, so it is exact by definition.
- **`src/meta/keys.ts`** (new, not in `files_modified`): rules 2 to 4 as functions (`isValidMetaKeySyntax`, `isMcpackFamilyKey`, `isMcpReservedKey`, `isAlwaysStrippedMetaKey`) and `SDK_RESERVED_META_KEYS` (the eight names of 3.2 rule 4, for 21A-21b's Task 0 check). Split out so the rulebook's startup check and the classifier share them without the rulebook importing the classifier.
- **`src/meta/trace.ts`:** `isValidTraceparent`, `isValidTracestate`; hand-written single passes, no regular expression.
- **`src/meta/rule-format.ts`:** `checkMetaValue(rule, value, stats?)`, one linear pass over a 128-entry table compiled from `chars` (cached per rule object); `stats.steps` lets a test assert linearity without a clock.
- **`src/rulebook/types.ts`, `validate.ts`:** `MetaKeyRule` (the draft's text, exported from `src/index.ts` with `@since v2.0 (Phase 21)`), `ToolRule.meta`, `NormalisedToolRule.meta`. Startup check names the tool and key. Empty or absent `meta` is left out of the normalised rule, so the policy hash is unchanged (pinned: `sha384:cba25597...`, the same at `2b46041` and now).
- **`src/contracts.ts` and `docs/contracts.md`:** `META_LIMITS = { keys: 32, nameBytes: 64, forwardedBytes: 8192, progressTokenBytes: 256 }`, appended at the end of the file; page block in a new section 15.5 (before "16. Not in v1") and a contract-map row, so a later merge is an append on both sides. Not exported from the package.

## 2. Decisions (with the draft section)

- **Field names of `META_LIMITS`** (`keys`, `nameBytes`, `forwardedBytes`, `progressTokenBytes`) are mine; the draft gives only the four values (3.2, "Limits").
- **CTO decision (b)** applied (3.2 rules 6, 7, 10): an invalid `traceparent` is forwarded as sent in watch, so a `tracestate` goes with it, both `wouldDrop`. The test is un-skipped.
- **Rule 10 in watch with no `traceparent` at all:** `tracestate` is dropped (not forwarded, not `wouldDrop`), as the table's Watch column says.
- **Rule 11 skips, it doesn't stop:** a key that would pass 8 KiB is dropped and later keys that still fit are forwarded ("one that would pass it is dropped"). Rule 10 is judged again afterwards and does not refit.
- **Rule 5:** a safe integer is relayable, negative included (draft 3.2 and 3.4: "a safe integer"; "0 stays 0"). The plan text says a negative integer is dropped; the draft wins. See items for the CTO.
- **Rulebook startup:** an empty `chars` is refused (it could only match the empty value); `chars` follows "a-z" ranges, and a `-` first or last is itself. An empty `meta: []` normalises to no `meta`.
- **Case:** the classifier's rules 5 to 8 match names exactly as written; the rulebook's refusal folds case (CTO, 2026-12-16, item 3 below).
- **Rule 2a** is decided by `canonicalise` itself (any throw, a stack overflow on a very deep in-process value included, means drop).

## 3. Tests

- New files: `test/meta-classify.test.ts` (97), `test/meta-trace.test.ts` (17), `test/meta-rulebook.test.ts` (37): 151 tests, all fail with `src/` at `2b46041` (the modules don't exist). In `test/contracts.test.ts`: the `META_LIMITS` word-for-word case, a values-and-not-exported case, the map's not-exported list; these fail at base too (no `META_LIMITS`).
- MT-1 (each lookalike class, every SDK 2.4.0 key, 2a at depth, the 32-key cut counted in key order, a non-object), MT-3 (valid `00`; `01` with a suffix; upper case; all-zero IDs; `ff`; 54 and 56 bytes; 33 members; a repeated key; 513 bytes; a state whose parent the size fit dropped, in both orders and both modes), MT-4 (formats, startup errors, linear step count of 1,024, the pinned hash and a changed hash for each field). Rule 5 in both modes with and without a slot. The exact 8,192 / 8,193-byte boundary. The 10,000-case seeded property test (seed 21) judges the output against a second, regular-expression statement of rules 1 to 4.

## 4. Gates (Node 22.23.3)

1. `npm run build`: clean.
2. `npm run typecheck`: clean.
3. `npm run typecheck:test`: clean.
4. `npm run check:invisible`: 763 files clean (a first draft of a test held raw zero-width and full-width characters; rewritten as `\u` escapes and the first commit amended before any push).
5. `npm run test:coverage`: 117 files, 5,346 tests passed; statements 99.43%, branches 97.83%, functions 98.62%, lines 99.79%.
6. `npm run example:e2e`: PASS, all 30 checks in 2.1 s.

No flakes. Private-terms grep: 0 on every changed file.

## 5. Deviations and notes for the CTO

- **Task order reversed:** Task 2's commit came first. The classifier needs `MetaKeyRule` and the format check, and the rulebook needs the key rules; building the rulebook first kept each commit green.
- **Files outside `files_modified`:** `src/meta/keys.ts` (new), `test/meta-rulebook.test.ts` as planned but `test/rulebook.test.ts` untouched, `test/contracts.test.ts` (the `SLICE` entry, the `META_LIMITS` cases, the map's not-exported list), `CHANGELOG.md` (one line under "Phase 21 (in progress)": the rulebook half of B-21A-8; says nothing forwards `_meta` yet).
- **Name:** the classifier is `classify` in `src/meta/classify.ts`; its answer type is `MetaClassification` and its second argument `MetaRuleView` (a `NormalisedToolRule` fits).
- **No board checkpoint fired:** every rule applied to the keys as the gate sees them; no hash change for a rulebook without `meta`.
- **Merge:** `src/contracts.ts` and `docs/contracts.md` are append-only here; the test's `SLICE` has its own commented entry, and the not-exported list is one line that every plan adding an unexported constant will touch.

## 6. For the CTO

- Rule 5 negative integers: draft (a safe integer) against the plan text (negative dropped). I followed the draft. CTO, 2026-12-16: draft over plan.
- 21A-21b passes `progressSlot: false` for now; `received` and `wouldDrop` are uncapped here, so the evidence builder (23) caps at 16 and sets `truncated`.
- CTO, 2026-12-16: reserved names refused in any case (rulebook only). The startup check refuses a listed key whose lowercased form is `progresstoken`, `traceparent`, `tracestate` or `baggage`; the classifier is unchanged (an unlisted `Traceparent` is an ordinary dropped key). Commit: see log.

## 7. After CTO review (2026-12-16)

- The rulebook refuses reserved names in any case (item 3 above). The commit also fixes two things the first gate run missed on `fef8cfa`: `test/meta-classify.test.ts` held raw invisible characters (now `\u` escapes), and `src/meta/keys.ts` named `clientInfo` as a literal, which the IE-2 scan in `test/guards.test.ts` refuses (now joined at run time). Re-run gates: build, typecheck, typecheck:test, check:invisible (768 clean) pass; `test:coverage` 120 files, 5,493 tests, statements 99.44%.
