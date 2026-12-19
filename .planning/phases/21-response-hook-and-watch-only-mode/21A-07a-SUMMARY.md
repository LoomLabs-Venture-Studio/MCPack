---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-07a
requirements: A-23, N4, B-21A-21 (record half), draft 5.3 (fitting, never cut, the `cut` field)
status: complete (awaiting CTO review)
---

# 21A-07a Summary: exact record fitting and the `cut` field

Branch `plan/21a-07a-exact-fitting`, from `feat/21a-enforce-watch-meta` (`5091b91`). Not pushed. The board checkpoint did not fire: no record needed a size its own fields don't give, and E and D were rebuilt with the real builders.

## Commits

| Commit | What |
|---|---|
| `1795e47` | feat(21A-07a): `fitRecord`, `committedBytesOf`, `cut` on `CallerEvidenceRecord`, the builder's mark at 16 rules, `commitDenied` fits first (Task 1) |
| `aa5f587` | feat(21A-07a): calls, denials and plan refusals fitted; the deciding rule first at stage 7; changelog line (Task 2) |
| (this file) | docs(21A-07a): summary |

## 1. What changed and why

- **`fitRecord(store, record, kind)` (`src/state/records.ts`).** Measures a record as the writer commits it: `recordBytesOf` of the record after the store's own upstream stamp and evidence profile. A record that fits is returned as it is. Otherwise the steps of `kind` run in the draft's order, each followed by a measurement that counts the `cut` marker the step added, and the run stops at the first fit. A step with nothing to cut is skipped (so `cut` names only real losses). Kinds: `'enforce'` (steps 1-5: an enforce `authorized`, and the `held` record for 21A-07b), `'denied'` (1-7: `denied`, and a watch `authorized` for 21A-17a), `'plan'` (step 6 only). Steps 1-3 work on `record.meta` generically (`values` and `redacted`, then `wouldDrop`, then `received` emptied to `[]`; `truncated`, `dropped` and `hash` are never touched) and are no-ops until `meta` exists in 21A-23; tests drive them with a synthetic `meta`.
- **How the stamp and profile reach the measurement.** `mapEvidence` gained a third argument, `shapes`. `withUpstreamEvidence` and `withEvidenceProfile` pass `true`, which registers their change in a `WeakMap` keyed by the returned store; the gate's counting callback does not (it would count twice). `carryEvidenceShape` copies the registration across wrappers that change no record (the gate's analytics view and batch hook), as the stores already carry `clock`. `committedBytesOf(store, record)` reads it. A store with no registration measures the record as built.
- **`cut`.** Added to `CallerEvidenceRecord` and to the matching block of `docs/contracts.md`, word for word (`contracts.test.ts` passes). `buildCallerEvidence` now sets `cut: ['rulesFired']` where it used to cut at 16 silently, and merges into a `cut` the input carries. All merges are sorted and without repeats.
- **Enforce `authorized`** (`reserve.ts`, the reserved and unreserved paths): fitted by steps 1-5 inside the memoised builder. Still too large, the store refuses it `record_too_large` at the decision, as before. A run's `authorized` is not fitted (proven at admission, R).
- **`denied`** (`commitDenied`): fitted by steps 1-7 before its first commit; the old re-commit without `args` stays as the fallback when the store still answers `record_too_large`, and merges `'args'` into `cut`. `gate.ts` `recordDenied` passes an engine-cap mark (`rulesCapped`, from `engineHitsOf(...).capped` through a new internal `PipelineOutcome.rulesCapped`).
- **Stage 7 order** (`stages.ts`, `decidingFirst`): a refusal lists the denying engine's first critical hit (else its first hit) first, then the other critical hits in firing order, then the rest.
- **Plans** (`plan-store.ts`): a refused plan's record, the admission refusal's record and an unused burst's alert go through `fitRecord(..., 'plan')`: only `args` can go, with `cut: ['args']`. An approved or held plan's record is measured with `committedBytesOf` and never cut.

## 2. Decisions

- **A call refused `record_too_large` at stage 9 under `raw` writes its `denied` record without `args`, with `cut: ['args']`**, even when that record would fit with them. The draft's RC test line ("an enforce `raw` call one byte over refused, its `args` in no record") needs it; the arguments are what made the call unrecordable. Easy to drop if the CTO reads it the other way (one condition in `recordDenied`, `argsRefused`).
- `fitRecord` returns the shaped record (stamp and profile applied) once a step ran; committing it applies the same pure changes again, which is idempotent. When no step is needed it returns the record unchanged.
- An engine's cap marks only a stage 7 `denied` record here; a watch `authorized` (21A-17a) and `held` (21A-07b) take the same internal flag when they exist.

## 3. Deviations and files outside `files_modified`

- `src/gate.ts` (the store's shape carry, `recordDenied`'s `cut` and `args` rule, passing `rulesCapped`) and `CHANGELOG.md` (one line under "### Phase 21 (in progress)"). The CHANGELOG line is the plan's own rule; the plan's list omits `gate.ts` as it did for 21A-06.
- `test/declare-intent.test.ts` needed no change; the plan cases live in `test/admission.test.ts` (the existing 20-RV-5 and 20-RV-12 boundary tests gained `cut` assertions).
- The admission refusal's record (`plan-store.ts`, formerly written whole) is fitted, but it can't be over the limit on its own: its rule is shorter than what the admitted record carries, and the admitted record is measured first. No test reaches the overflow; the code path is the shared fit.
- Nothing changed in `src/holds/admit.ts` (21A-07b's). `commitDenied` is shared, so a hold-admission `denied` record is now fitted too.

## 4. Vectors (real builders, worst escaping, a 64-byte `upstream`, `raw`)

| Vector | Measured here (no `meta`) | Draft (with `meta`) |
|---|---|---|
| E: direct enforce `authorized`, 1,024-byte `facts`, `quota.reserved`, 16 worst-escaped scores | **9,840** | 11,206 |
| D: `denied` core, 4 worst-escaped rules, all four `cut` values | **4,847** | 4,963 |

Both fit and are pinned by `RC-V`. For 21A-23: with ASCII `meta` names (16 of 64 bytes, `dropped`, `hash`) E measures 11,097 to 11,115 (with `truncated`), and D with `meta` emptied 4,894 to 4,911, so the draft's 11,206 and 4,963 are 91 to 109 and 52 to 69 bytes above what a plain `meta` gives; 21A-23 builds the real `meta` and re-asserts them. W, W-raw, H1-H5, M and HS belong to 17b, 07b and 23.

## 5. Tests

21 tests fail with `src/` at `5091b91` (new or changed test files copied over the base: `test/evidence-records.test.ts`, `test/evidence-profile.test.ts`, `test/admission.test.ts`, `test/support/record-limits.ts`). New: 13 `RC` cases (writer measure at 16,383/16,384/16,385; every step stopping at its exact byte, with a synthetic `meta`; marker sizes 15 and 44; plan and enforce kinds; the profile applied before measuring; 16 versus 17 rules; deciding-rule order; `commitDenied` fitted and its fallback merging `cut`; a counting change running once; a 10,000-record seeded property test), `RC-V`, and 5 gate-level cases (raw boundary byte by byte, facts never cut, the unreserved path's scores cut then refusal, 17 engine hits, a stage 7 denied record). `test/support/record-limits.ts` builds records at the escaping bounds.

## 6. Gates (Node 22.23.3)

build, typecheck, typecheck:test, check:invisible (762 files) pass. `test:coverage`: 117 files, 5,365 tests pass; statements 99.43%. `test:multi`: 21 files, 77 passed, 1 skipped (T-D1 full volume). The first run had one failure, `compaction-kept.multi.ts` T3b (copy A stalls, copy B takes over); alone it passed, and a second full run was green. `example:e2e`: all 30 checks PASS. Private-terms grep: 0 on every changed file. The two older load-sensitive tests did not fail.

Latency `--gated --quick` (not judged, n=1; exit 0 each time), p50 / p99 ms:

| Run | with plan N=1 | N=32 | without plan N=1 | N=32 |
|---|---|---|---|---|
| This branch, run 1 | 0.595 / 1.860 | 21.932 / 27.251 | 0.355 / 1.491 | 5.406 / 9.204 |
| This branch, rerun | 0.705 / 2.393 | 23.909 / 29.793 | 0.400 / 1.730 | 5.237 / 6.710 |
| Base `5091b91`, run 1 | 0.601 / 1.867 | 24.216 / 30.523 | n/a | 5.341 / 6.774 |
| Base, run 2 | 0.605 / 1.896 | 22.647 / 28.183 | n/a | 6.028 / 7.205 |

N=32 with a plan reads about 29 ms p99 against the 20 ms limit on this WSL2 machine with and without this change (06's summary saw the same); the harness doesn't judge a quick run. `--durable --quick` (exit 0): G0'd / Gp'd p99 N=1 9.176 / 8.820 ms, N=32 20.302 / 25.927 ms (second run: N=32 19.630 / 32.690); base N=1 8.249 / 10.154, N=32 18.505 / 29.410. No difference beyond noise.

## 7. For the CTO

- Decide the first item of section 2 (arguments of a `record_too_large` refusal).
- 21A-07b: use `fitRecord(store, held, 'enforce')` for the `held` record and `committedBytesOf` for the sizing; `worstAuthorized` is untouched.
- 21A-17a: a watch `authorized` takes kind `'denied'`; add `rulesCapped`-style marks there.
- 21A-23: `meta` steps are in and tested with a synthetic `meta`; re-assert E and D with the real one.
