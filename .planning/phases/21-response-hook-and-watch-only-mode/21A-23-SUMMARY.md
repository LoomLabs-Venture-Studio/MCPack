---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-23
requirements: A-1, MT-6, B-21A-8 (evidence half), draft 3.5, draft 5.3 (fitting steps 1 to 3, vectors M, H1 to H5, E, D, W, W-raw)
status: complete (awaiting CTO review)
---

# 21A-23 Summary: evidence `meta`

Branch `plan/21a-23-evidence-meta`, from the phase branch's `35ebf7d`. Not pushed.

**Board checkpoint: stopped once, then cleared by the CTO.** The first measurement put H4's line 105 bytes and W's figures 9 to 61 bytes off the draft's. A field-by-field reconciliation traced every byte to the test vectors, which were below the legal maxima. The shared `worstName` kept one printable character in each 64-byte name (381 bytes of JSON, not 386), and the harness's held calls named no plan (`null`, not the 27-character ID). At the legal maxima the real admission gives H4's line exactly: 6,743 / 6,726 / 6,725 / 6,724 bytes, each record exactly 16,384 bytes. W reaches step 4 with `cut: ['meta', 'scores']`, as the draft says. No record kind outside §3.5's list needed `meta`.

## Commits

| Commit | What |
|---|---|
| `10e37c3` | test: `worstName` builds the true legal maximum; the 07a and 07b figures that move (bytes only, no outcome) |
| `65a3314` | feat: `MetaEvidence` and `meta` on the records §3.5 lists, the profiles, caps, tags, the writer's guards; `stripMcpackMeta` removed; CHANGELOG |
| `1077a31` | fix: watch's stage 8 and `'record'` predictions see the caller's `_meta` (found by the m20 test) |
| `89fe9ef` | test: MT-6, the vectors with `meta` at the legal maxima, two copies |
| (this file) | docs: summary |

## 1. What changed

- **Contracts** (`src/contracts.ts`, `docs/contracts.md`, word for word, one commit): `MetaEvidence`, `CallerEvidenceRecord.meta`, `PERSISTED_LIMITS.metaEvidenceBytes: 4096`; `MetaEvidence` exported from the package.
- **Builder** (`src/meta/evidence.ts`, new): `received` and `wouldDrop` at most 16 sorted names, `truncated` when more; `hash` keyed under the content key (label `mcpack-meta-v1`) over the forwarded keys' canonical JSON, null when none; under `raw`, `values` (scalars) and `redacted` (a `TruncatedFact` under the facts' own label `mcpack-fact-v1` for an object, an array, a credential-like name or a scalar entry over 256 bytes), each its own 768 bytes, filled in name order as a prefix; an omission adds `'meta'` to `cut`.
- **Where:** a live call's `authorized` record (the unreserved, reserved and reconcile paths; direct, `call_tool`, watch), the `held` record and a `denied` record from stage 2 on (both with `hash` null and every key counted in `dropped`). None on raw-scan refusals, `tool.unknown`, `call_tool.shape`, settlements, runs and re-dispatches, `plan`, `approval`, `dead_letter` or gate records; none when the request had no `_meta` or an empty one.
- **Profiles** (`withEvidenceProfile`): `minimal` drops `meta`; `facts` drops `values` and `redacted`; `raw` keeps all.
- **Watch:** `wouldDrop` from the classifier; the `'record'` prediction and stage 8's prediction build enforce's records with enforce's view of the keys (`enforceView`: enforce's forwarded set and count, no `wouldDrop`). The fix commit carries the judged `_meta` on watch's staged call from the strict parse; before it, both predictions were built without `meta`.
- **Tags and guards:** `evidenceTags` adds `meta.hash` and each `redacted` hash under the content purpose, nothing from `values`; the writer refuses a malformed tag, or a `meta` over 4,096 bytes of JSON, as `record_invalid`.
- `stripMcpackMeta` and `MCPACK_META_PREFIX` removed from `src/canonical.ts` (unused since 21A-21b), with the RA-11 strip test that used them.

## 2. Decisions

- **Raw profile, as signed (§3.5 wins over the CTO's earlier note; CTO, 2026-12-16).** Under `facts` and `minimal`, `meta` carries names and counts only, never a value: asserted with credential-shaped values built at run time, in enforce and watch, absent from every record. Under `raw`, `values` holds a non-credential name's forwarded scalar as signed (in watch that can be a credential-shaped value under a plain name, which the upstream receives anyway); credential-like names, objects and long scalars appear only as tags.
- The reconcile path's `authorized` record (a live call forwarded again) carries `meta` and is now fitted by steps 1 to 5 like the call's own.
- `metaValueTag` uses the facts' label, so every gate tag of a value has one form (a test holds `metaValueTag(v)` equal to `truncatedFact(canonicalise(v))`).
- The 07b H vectors (no `_meta`, no plan) stay as they were, now at full-size names; the vectors at the legal maxima are a new block.

## 3. Deviations and files outside `files_modified`

- `src/meta/evidence.ts` (new: the builder), `src/meta/classify.ts` (watch's enforce view), `src/pipeline/stages.ts` (`enforceView`, the meta on watch's staged call), `src/index.ts` (the type export), `src/canonical.ts` and `test/canonical.test.ts` (the CTO's removal), `test/contracts.test.ts` (the exact `PERSISTED_LIMITS` list and the contract slice), `CHANGELOG.md`.
- `test/support/record-limits.ts` (`worstName`, CTO decision 1) and the figures it moved in `test/evidence-records.test.ts` and `test/holds.test.ts`.
- `test/support/copy-runner.ts`: a deployment's `evidenceProfile` and `callOp`'s `callerMeta`, for the two-copy test; `test/multi-copy/meta-evidence.multi.ts` (new).
- No new dependency, environment variable, signed format or decision. No rule ID or fact name is new.

## 4. Figures

**The `worstName` fix (07a and 07b, without `meta`): bytes only; every fit and cut outcome unchanged.**

| Vector | Old | New | Draft (with `meta`) |
|---|---|---|---|
| H2 (07b) | 11,883 | 11,983 | 12,063 |
| H5 (07b) | 14,256 | 14,276 | 14,376 |
| E (07a) | 9,840 | 9,920 | 11,206 |
| D (07a) | 4,847 | 4,867 | 4,963 |
| W (07a) | 16,063 | 16,223 | 18,557 |
| S (07b) | 4,118; 4,101; 4,093 | 4,128; 4,111; 4,103 | 4,139; 4,122; 4,117 |
| A (07b) | 8,714 | 8,719 | 8,812 |
| L (07b) | 14,113 | 14,118 | 14,528 |

**With `meta`, at the legal maxima** (full-size names, a 27-character plan ID where the record names one, `facts` of 1,024 bytes, 32-character key IDs, a 64-character `upstream`):

| Vector | Measured | Draft | Result (as the draft) |
|---|---|---|---|
| H1 | 6,226 | 6,246 | held, nothing cut |
| H2 | 12,063 after step 4 | 12,063 | held, `cut: ['meta', 'scores']`, 4 scores |
| H3 | 14,279 | 14,299 | held, nothing cut |
| H4 | refused | refused | `record_too_large`, nothing stored; the stage 8 prediction agrees |
| H4's line | 6,743 (16 names), 6,726 (17 and 99), 6,725 (100), 6,724 (1,000) bytes of arguments, each 16,384; one more refused | the same | exact |
| H5 | 14,356 after step 4 | 14,376 | held, `cut: ['meta', 'scores']`, 4 scores |
| E | 11,223 | 11,206 | fits whole |
| D | 4,960 | 4,963 | fits whole |
| W | 18,594; 16,452 after step 3; 11,505 after step 4 | 18,557; 16,415; 11,488 | `cut: ['meta', 'scores']`, 4 scores |
| W-raw | 31,349; 9,849 after step 6 | 29,806; 9,065 | `cut: ['args', 'meta', 'scores']` |
| M | 3,911 | 3,911 | within 4,096 |

W is built with the largest `wouldBe` (`rolling_cap`), all four `cumulativeSkipped`, 32 names forwarded that enforce would drop and 10 past the 32 judged (`dropped` 10), and `planId` null (a watch record names no plan, `src/pipeline/reserve.ts`).

**For 27b** (it writes `docs/contracts.md` Appendix B from these tests):
- **H1's 20 bytes:** the draft's 6,246 is 20 bytes above its own listed fields (6,226 by them). The same 20 is in H3 and H5 (ASCII rule IDs in all three); H2, worst-escaped throughout, is exact after step 4, though its 18,046 and 16,990 are 20 below its fields (18,066 and 17,010). It changes no result.
- **W:** the draft gives no field-by-field breakdown for W. The measured figures are 37, 37 and 17 bytes above the draft's (9 to 61 across the variants first reported); its step-4 subtraction (4,927) is 20 bytes less than removing 12 of its stated score entries (4,947), as in H2.
- **E** is 17 bytes above the draft with a plan ID (8 below without one); **D** is 3 below. The draft lists neither field by field.
- **W-raw** after step 6 (9,065) is about 770 bytes below what the draft's own W after step 4 implies (11,488 less 4 scores); measured 9,849, consistent with W.
- **S, A and L** (07b's later records) still use 1,021-byte facts and no plan ID; at their true maxima they would be a few bytes larger. Not changed here (outside this plan's decisions).

## 5. Tests

31 new tests: `test/meta-evidence.test.ts` 17 (the builder 6; where `meta` goes, per profile, in enforce 5 and watch 4, with credential-shaped values built at run time; the writer's guards 1; the `'record'` prediction 1), `test/holds.test.ts` 10 (H1 to H5 and H4's line at five name counts, each with the stage 8 prediction), `test/evidence-records.test.ts` 1 (E, D, W, W-raw), `test/evidence-profile.test.ts` 1 (the profile table at the store), `test/journal-format.test.ts` 1 (`evidenceTags` over `meta`), `test/multi-copy/meta-evidence.multi.ts` 1 (two watch copies under `raw`; chain and `mcpack journal verify` pass).

**Against `src/` at `35ebf7d`** (the test files copied over the base): 29 of the 30 unit tests fail, 11 by assertion and 18 because their files can't load there (`src/meta/evidence.ts` is new). H4's refusal passes there too, as it should: it was refused before. The multi-copy test needs this branch's copy runner and wasn't run at the base.

The fix commit came from the m20 test: before it, a watch call one byte over enforce's fit because of its `meta` was predicted to fit.

## 6. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| build, typecheck, typecheck:test | pass |
| check:invisible | 862 files clean |
| test:coverage | 139 files, 6,802 tests pass; statements 99.39% (floor 99%) |
| test:multi (full) | 25 files: 91 passed, 1 skipped (T-D1 full volume); the new two-copy test passed |
| rc18 self-check | 90 passed, 0 failed |
| rc19 self-check | 83 passed, 0 failed |
| ph2-timing | PASS (3 repeats) |
| journal-soak --quick | T-S1 PASS: 100,000 calls, 1 compaction, largest journal 101.5 MiB (bound 132.0), rss growth 73.9 MiB (bound 256.0) |
| example:e2e | red, unchanged: the same first failure (`search_tools "refund an invoice"`) at `35ebf7d` and here; 21A-24b's |
| Private-terms grep | 0 on every changed file |

Latency, quick runs (not judged; a loaded machine), p50 / p99 ms:
- `--gated --quick` (exit 0): N=1 B1 0.243 / 1.529, G0 0.359 / 1.406, Gp 0.570 / 1.605; N=32 B1 3.695 / 7.160, G0 4.814 / 7.194, Gp 23.966 / 29.001. Against D-18-47's limits: with a plan, N=1 0.076 ms (limit 1.5), N=32 21.841 ms (limit 20, unbounded at this n); without a plan, N=1 -0.123 ms (limit 1), N=32 0.034 ms (limit 2).
- `--durable --quick` (exit 0): G0'd N=1 5.977 / 8.936, N=32 15.159 / 18.941; Gp'd N=1 6.316 / 7.723, N=32 21.257 / 25.364; two copies pooled p99 12.542 (N=1), 18.745 (N=32).
