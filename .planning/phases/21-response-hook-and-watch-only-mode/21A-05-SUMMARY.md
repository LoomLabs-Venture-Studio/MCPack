---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-05
decision: Q12 (A); contracts draft 5.1, 5.3 (executionId), 5.4
carry: v1 section 0.4 items 5 (built here, settled in 21B) and 6; B-21A-10, B-21A-23 (execution-ID half)
status: complete (awaiting CTO review)
---

# 21A-05 Summary: `argHash`, `toolError` and the `executionId` bound

Branch `plan/21a-05-arghash-toolerror`, from `feat/21a-enforce-watch-meta` (`efb445f`). Not pushed.

## Commits

| Commit | What |
|---|---|
| `3409636` | feat(21A-05): one argHash form for a held call (Task 1) |
| `7416c14` | feat(21A-05): toolError by origin and the dead-letter executionId bound (Task 2) |
| (this file) | docs(21A-05): summary |

Each commit carries its tests. Every new test failed on the base (run against `efb445f`'s `src/`: 12 failures across `reservation`, `evidence-records`, `run-on-approval` and `dead-letter`) and passes with the change. The cross-key test and the analytics pin passed on the base on purpose: they pin behaviour that already held.

## 1. What changed and why

### Task 1: one `argHash` form (draft 5.1)

- **`reserve` keeps two hashes apart.** `argHash` (the argument hash) is still what the operation record stores, the reconcile compares and the sealed result binds. A new `evidenceArgHash` is written into a run's `authorized` record only: `fittingArgHash(ring, run.contentHash, alg)`. `RunReservation` gains `contentHash`; `src/approvals/run.ts` passes the stored hold's. A dead letter's re-dispatch goes through the same `reserveRun`, so it follows.
- **`fittingArgHash(ring, hash, alg)`.** The method is now a required parameter; the prefix tested is `hmac-<alg>:<key ID>:`.
- **Result.** Under one content key `held.argHash === approval.argHash === the run's authorized.argHash === completed.argHash` (the hold's content hash, which `HoldStatement.contentHash` is built from). A direct call's records keep the argument hash.
- **`src/contracts.ts` and `docs/contracts.md`:** the `CallerEvidenceRecord.argHash` comment names the forms, in both, word for word (B1).
- **`examples/e2e/run.ts`:** the auditor's one-form check now includes the run's `authorized` record. It is the real flow, so plan 25 has it ready.

### Task 2: `toolError` and the `executionId` bound (draft 5.4, 5.3)

- **`toolError?: true`** on `CallerEvidenceRecord` (marked [PROVISIONAL], in `src/contracts.ts` and `docs/contracts.md`). Set on `completed` records, by origin: the tool's own result had `isError: true` and it is not a failure MCPack made itself (`isNoAnswer`, read by identity from the result).
  - Reserved settlement (`allow`, or `deny` with `quota.failed` for `sideEffects: 'none'`): `toolErrorOf(settlement.result)` in `reserve.ts`.
  - A direct call's late completion (`quota.completed_late`): same.
  - The unreserved path (a tool with no rule): from the settlement's result.
  - A run on approval of a `sideEffects: 'none'` tool that failed (`hold.failed`), and the after-settled `completed` records of a run: in `executionParts` (`hold-store.ts`), `input.noAnswer !== true && input.result?.isError === true`, passed to `evidenceFor`, which sets it on `completed` records only.
  - A build-mode handler's throw reaches the settlement as the backend's `isError` result (not marked no-answer), so it sets the flag on the reserved and the unreserved path with no extra code.
  - Never `false`, never on `uncertain` (a tool error after uncertain stays an `uncertain` record with `hold.tool_error`), never on a timeout, a lost reply, a raw dispatch throw or the abort the handler passed on.
- **`executionId`** of a dead-letter action: `/^[A-Za-z0-9_-]{1,64}$/` in `parseAction` (`dead-letter.ts`), else the existing `SHAPE_ERROR` `TypeError`, which the approver API turns into HTTP 400, before the hold is read or anything recorded.
- **CHANGELOG:** three lines under a new "Phase 21 (in progress)" heading at the end of "Upgrade notes (2.0.0 in progress)": B-21A-10, `toolError`, B-21A-23's execution-ID half.

## 2. Tests added

- `test/run-on-approval.test.ts` (new describe "21A-05"): the four-way equality and a direct call's unchanged hash; `toolError` on a failed `none` run (`hold.failed`), absent on an `uncertain` tool error, a success and a handler timeout; a direct call's handler throw sets it, a success does not.
- `test/dead-letter.test.ts` (new describe "21A-05"): a re-dispatch's `dead_letter` and `authorized` records carry the content hash; cross-key (a store whose active content key isn't the one that made the hash gives `null` on the late result's record, the original ring gives the hash, linked by `holdId`); after-settled records (`toolError` on an error, not on a success; none on an after-uncertain `uncertain` record); the `executionId` bound (65 bytes, empty, `.`, space, non-ASCII, `/` refused and nothing recorded; 1, 64 and every allowed character accepted; a minted ID passes).
- `test/reservation.test.ts` (new describe "21A-05"): the reserved paths (`allow`, `deny` `quota.failed`), none on success, raw throw or timeout, and the late completion.
- `test/evidence-records.test.ts`: the unreserved path (handler throw sets it; success and the passed-on abort don't; `noRule` gained an optional handler); `fittingArgHash` for each of sha256, sha384 and sha512 (kept; another method or key gives `null`).
- `test/approver-api.test.ts`: bad execution IDs are HTTP 400, a 64-byte one reaches the `stale_execution` answer.
- `test/analytics-view.test.ts`: an allowed `completed` record is a `call` whatever `toolError` says (the late completion included), the event carries no flag, a `deny` record is still no call.

## 3. Gates (Node 22.23.3, in the worktree)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 751 files clean |
| `npm run test:coverage` | 116 files, 5,279 tests, all passed. Statements 99.41%, branches 97.82%, functions 98.61%, lines 99.76% (floor 99% statements). A first run had one failure, `test/compaction.test.ts` "anything but exactly one alarm_gap ..." at 5,028 ms (the default 5 s test timeout, with two other engineers' suites running, load average about 10); it passed alone (66/66, 25 s) and in the full rerun |
| `npm run example:e2e` | all 30 checks pass, including the new auditor check |
| The 11 `MCPACK_E2E_FAULT` self-tests | each exits 1 with 2 `FAIL` lines |
| `latency-v2.ts --gated --quick` | exit 0, run twice (below) |
| Private-terms grep over every changed file | 0 hits |

Quick latency (not judged; the machine was loaded by the other engineers, load average about 10):

| Run | N=1 Gp - B1 | N=32 Gp - B1 | ungated N=1 / N=32 |
|---|---|---|---|
| this branch, 1 | 0.381 ms | 20.627 ms | 0.182 / -0.306 ms |
| this branch, 2 | 0.739 ms | 21.954 ms | 0.130 / 0.227 ms |
| base `efb445f`, same load | 0.698 ms | 27.812 ms | -0.022 / 0.976 ms |

The N=32 plan figure sits above the judged 20 ms bound in all three quick runs, the base's included, under load. Quick runs are never judged and this change adds no work to the call path but a hash lookup on a run and a flag read on settlement.

## 4. Deviations and notes

- **`fittingArgHash`'s method at the call sites.** The draft says the caller passes "the active hash setting's algorithm". The three call sites (`reserve.ts`, `hold-store.ts`, `dead-letter.ts`) have no hash setting in scope, and every keyed digest MCPack makes uses `DEFAULT_HASH_ALG` (sha384; `serve.ts:1791` fixes the setting to it), so they pass `DEFAULT_HASH_ALG`. The parameter is required, so a later method has to be threaded in where it is called. No signed format changes.
- **Files outside `files_modified`:** `CHANGELOG.md` only (the plan's rules ask for the lines). `test/switch.test.ts` and `test/e2e-ledger.test.ts` are listed but untouched: the cross-key test is in `test/dead-letter.test.ts` (a switch-free store with a retired-key ring and the hold's key carried), where it can call `executionParts` directly; a journal-backed switch test can't reach a re-dispatch (the switch closes its plan, `plan_expired`), and the ledger checker reads upstream deliveries, not records. This also keeps clear of plan 21A-03's edits to `switch.test.ts`.
- **`recordResult`** in `hold-store.ts` writes a `completed` record without a tool result's `isError`; nothing in `src/` calls it, and it is not one of the five paths, so it carries no flag.
- **Merge with 21A-03.** I touched `src/contracts.ts` and `docs/contracts.md` at two places only: the `argHash` doc comment and the new `toolError` field at the end of `CallerEvidenceRecord`. `CHANGELOG.md`'s new heading may conflict with others' "Phase 21 (in progress)" headings; keep both sides.
- No new dependency, no new environment variable, no secret-shaped literals.
