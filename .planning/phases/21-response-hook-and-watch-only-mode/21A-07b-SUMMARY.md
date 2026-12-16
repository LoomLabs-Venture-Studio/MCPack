---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-07b
requirements: A-29, B-21A-21 (hold half), B-21A-28, draft 5.3 ("Hold limits" 1 to 3, "At hold admission" 1 to 6)
status: complete (awaiting CTO review)
---

# 21A-07b Summary: hold admission by exact fitting and the hold limits

Branch `plan/21a-07b-hold-limits`, from `feat/21a-enforce-watch-meta` (`e0e059f`). Not pushed.

**Board checkpoint: did not fire as written, with one thing for the CTO to read (section 4).** Every vector that doesn't need `meta` was rebuilt through the real admission and sealing and fits or is refused as the draft says. H4's line (6,743 / 6,726 / 6,725 bytes of arguments) needs `meta` names and is 21A-23's; nothing here moved it. R1 to R3, S, A and L measure 27 to 415 bytes below the draft's figures, each traced to a builder input (section 4); none changes a result.

## Commits

| Commit | What |
|---|---|
| `d2da22f` | feat(21A-07b): Tasks 1 and 2 together (both rewrite the same admission steps), tests, contract block, rule ID, changelog |
| (this file) | docs(21A-07b): summary |

## 1. What changed and why

- **Union cap (limit 1).** `hold.too_many_rules`: the holder's distinct rule IDs are counted on `engineHitsOf(decision).holdIds` (the full list before any cap; 21A-06's first reader), falling back to the listed IDs for a decision no engine made. More than 16 is refused before anything is sealed or stored. Its `denied` record names the rule first, then the hits the engine kept; the builder cuts at 16 and sets `cut: ['rulesFired']`; `argHash` is the content hash (what `deny` already wrote). Checked first, before `hold.no_approver`, as the draft's six steps list it.
- **Principal cap (limit 3).** `PERSISTED_LIMITS.heldPrincipalBytes: 2048` (`src/contracts.ts` and its block in `docs/contracts.md`, word for word). A principal over it is refused `hold.request_too_large` with its fact (the rule's existing fact), in the same check as the request bound, before sealing.
- **Admission by exact sizes.** `worstAuthorized` is gone. Step 4: the `held` record is built as it will be written (scores, engine) and fitted with `fitRecord(store, ..., 'enforce')`; a probe hold ID (one length) measures before seals are taken, then the real ID is put in the fitted record. Step 5: the run's `authorized` record at its largest (tool, `raw` arguments, facts, `['hold.run']`, a hold ID, the largest `ApprovalEvidence`: a re-dispatch with two 64-byte execution IDs, 141-byte keyed digest, 103-byte digests, a 4,096-byte attestation, the longest configured role by JSON form) measured with `committedBytesOf(store, ...)`, so the store's real upstream stamp and profile count. Steps 3 and 6 (sealed request, stored hold at its largest) stay as guards; `worstHold` takes the longest of the configured roles and a plain 64-byte one, by JSON form (an escape-heavy role now counts).
- **Wiring.** `HoldAdmissionOptions.roles` (optional): `gate.ts` passes the role snapshot's names.
- **Rule ID** `hold.too_many_rules` added to `docs/evidence-rules.md`; `hold.request_too_large`'s row now says the principal too. The vocabulary test needed no edit (it reads the source and the page).

## 2. Decisions

- **Union is single-holder here** (plan check n2): stage 7 still passes the first holder; the union across holders and `hold.approvers_incompatible` are 21A-16a's.
- **A stage 8 `denied` record keeps its `args` when it fits** (the `record_too_large` refusal of H4 writes them under `raw`; 07a's "no `args` in a stage 9 refusal" rule stays at stage 9). Easy to change in `deny`.
- **Step 5's role** is the longest, by JSON form, of: `config` role names, the caller's role, the hold's approver and alternates, the tool's dead-letter roles. The draft says "the configured role"; the extra candidates only matter for a rulebook role no config names.
- **Run `authorized` decision ID** is the real shape (26 characters), not worstAuthorized's `.authorized` suffix.

## 3. Deviations and files outside `files_modified`

- `src/gate.ts` (one line, `roles`), `CHANGELOG.md` (one line, under "Phase 21 (in progress)"), and tests that pinned the old worst case: `test/admission.test.ts`, `test/contracts.test.ts` (the exact `PERSISTED_LIMITS` list), `test/dead-letter.test.ts` (RD-14: eight hops of 60 bytes, a 250-byte subject chain is now over the principal cap), `test/file-store-limits.test.ts` (the `recordTooLargeAtHold` metric test now reaches the refusal through a tool approvable by 250 roles; a near-bound call is held).
- Not touched: `src/pipeline/stages.ts`, `src/pipeline/refusals.ts`, `test/evidence-vocabulary.test.ts`, `test/run-on-approval.test.ts` (no change needed; its hold-run paths pass).
- `docs/contracts.md` prose still quotes the old limits (section 2.3, 7,302 bytes of arguments and an 11,449-byte principal): left for 21A-27b, which rewrites it from these tests.
- Known limits moved (in the CHANGELOG line): an ordinary principal can hold up to the 8 KiB request bound (7,302 bytes before); a principal over 2,048 bytes is refused with any arguments (11,449 bytes could be held); an escape-heavy role name can make admission refuse where the ASCII worst case admitted.

## 4. Vectors, through the real `createHoldAdmission`, sealing and store (32-character key IDs, a 64-character `upstream`, no `meta`)

| Vector | Measured here | Draft (with `meta` for H) | Result |
|---|---|---|---|
| H1 | 5,082 | 6,246 | held, no `cut` |
| H2 | 11,883 | 12,063 after step 4 | held, `cut: ['scores']`, 4 scores |
| H3 | 13,135 | 14,299 | held, no `cut` |
| H4 | refused | 25,459 / 17,813 after step 5 | `record_too_large`, nothing stored; its `denied` written |
| H5 | 14,256 | 14,376 after step 4 | held, `cut: ['scores']`, 4 scores |
| R1, R2 | 15,913 both | 15,940 | fit; equal, so the tool and arguments share the bound |
| R3 | 8,500 | 8,527 | fits |
| P | spare 1,230 record bytes (a principal of 2,048, tool x, worst role) | 864 plaintext to spare | fits |
| S | 4,118; 4,101; 4,093 | 4,139; 4,122; 4,117 | fit |
| A | 8,714 | 8,812 | fits |
| L | 14,113 | 14,528 | fits |
| Padded `held` | 16,383 and 16,384 held, 16,385 refused | same | pinned (tool x, 1,024-byte facts, worst names, `raw`) |

**For the CTO:** R1 to R3 differ from the draft by a constant 27 bytes: the draft's run record names its decision ID with `.authorized` (11 bytes in the value and 11 in the key, the old `worstAuthorized` shape; a real run's is a plain 26-character ID), and a 16-digit time (3 bytes). With both put back I get 15,938, 2 under the draft's 15,940 (cause not found). S, A and L differ because I used the rules a record really names (one for A and L, two for S) with worst escaping. All figures are in the direction of fitting. The H figures can't be compared (no `meta`). H4's three boundaries, the 16,401-byte `truncated` case and "H1 6,246" are 21A-23's. HS is 21A-16a's.

## 5. Tests

20 tests fail with `src/` at `e0e059f` (test files copied over the base). New: 3 limit tests (union with the engine's full list, a rulebook entry of 16 conditions and a threshold through the real pipeline, the principal at 2,048 and 2,049), 12 admission tests (H1 to H5, a call the old worst case refused is held, the exact 16,383, 16,384 and 16,385-byte `held` record, step 5 as a guard with a long upstream, step 6 with an escape-heavy role, R1 to R3, P), RC-V2 (S, A, L pinned at their maxima; these are builder-level, built like 07a's E and D, not through the production builders), plus rewritten old-limit tests (admission matrix, (a), (b) and the byte-by-byte sweep now at 8,160 to 8,224 bytes and 2,016 to 2,080 bytes of principal).

## 6. Gates (Node 22.23.3)

build, typecheck, typecheck:test pass; `check:invisible`: 771 files clean (read). `test:coverage`: 120 files, 5,539 tests pass; statements 99.44%. `test:multi`: 21 files, 77 passed, 1 skipped (T-D1 full volume); T3b passed. `example:e2e`: all 30 checks PASS. Private-terms grep: 0 on every changed file. The three load-sensitive older tests passed in the full runs.

Latency `--gated --quick` (not judged, n=1, exit 0), p50 / p99 ms. Quietest run: with a plan N=1 0.683 / 2.030, N=32 26.997 / 38.478; without a plan (G0) N=1 0.399 / 1.668, N=32 6.665 / 9.389. Two earlier runs on a busier machine read N=32 with a plan 73 to 92 / 163 to 188; the gated cells make no held call, so this change isn't on that path. `--durable --quick` (exit 0): G0'd N=1 6.865 / 11.856, N=32 17.554 / 21.103; Gp'd N=1 7.746 / 10.785, N=32 22.457 / 29.619.

## CTO review (2026-12-16)

Approved and merged. R1 to R3 measure 27 bytes under the draft's figures, in the direction of fitting, so the board checkpoint (a vector that can't be reproduced) doesn't fire: the draft's figures were computed by hand and the tests pin what the real builders write. H4's line is 21A-23's and didn't move. The single-holder union here and the cross-holder union in 21A-16a, and a stage 8 `denied` record keeping its `args` when it fits, are accepted. The prose in `docs/contracts.md` §2.3 and both figures go to 21A-27b.
