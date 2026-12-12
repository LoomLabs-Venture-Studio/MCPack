---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-2
status: complete
board_checkpoint: not triggered (no record shape, field, rule ID, limit, exit code or signed text changed; `record_too_large` is an existing rule ID, now also written on a plan's denial record; n1 is a wording correction to v1, listed below for the board)
---
# 20-RV-2 Summary: four core findings from the independent phase review (m1, m2, m8, n1)

**The findings and the fixes:**

| ID | Finding | Fix |
|---|---|---|
| m1 | `destroy()`'s step 2 ended before a late result was recorded: a run on approval past its handler timeout, whose tool answered during step 2, had its `completed` record land after step 4 fixed the target, so the sink lacked it when `destroy()` resolved (§15.1). A direct call past its handler timeout had the same defect (`quota.completed_late`) | `dispatchReserved` hands its caller, at dispatch, a promise that settles once the tool's answer, on time or late, is settled (its records committed) or dropped. The gate counts it in its work count, for the pipeline's reserved calls and for runs, so `gate.workIdle()` covers it. Step 2's bound is unchanged |
| m2 | A plan hold's sealed `PlanHoldRequest` and hold record weren't measured at admission: over `recordBytes`, the writer refused the batch and the plan was denied `plan.store_refused` (draft §7: "nothing fails later at the writer") | The sealed request at its real size and the hold record at the largest it can become, each as the writer measures it, key included; over the limit, `record_too_large` at admission, with nothing written. Counted in `metrics().records.recordTooLargeAtHold` |
| m8 | `admitPrincipal` refused an input that wasn't frozen, silently, though §2.1 and §2.3 only copy, check and deep-freeze it | The frozen requirement is gone. A principal whose fields can't be read (a throwing getter or Proxy trap) is refused as unusable, silently |
| n1 | `docs/contracts.md` §2.3 said only JSON escaping or an issuer over 2,048 bytes could push `quotaKey` past 2,048 | The real figures, worked out from the code and pinned by a test |

**Commits** (`fix/20-review-core`, from `feat/20-conformance-e2e` at 134c4c8):
- `00b866c` test(20-RV-2): m1, fails;
- `2405a07` fix(20-RV-2): m1;
- `21bbeea` test(20-RV-2): m2, fails;
- `06f1c30` fix(20-RV-2): m2;
- `b20794e` test(20-RV-2): m8, fails;
- `d76c648` fix(20-RV-2): m8;
- `1e40e25` docs(20-RV-2): n1, with the test that pins its figures;
- `dd0a7de` docs(20-RV-2): the CHANGELOG line, and `record_too_large` on plan records in the catalogue;
- this summary.

Each `test` commit was seen to fail before its `fix`: m1 2 of 3 (the third pins the bound and passes before and after), m2 4 of 4 (`plan.store_refused` each time), m8 11. The m2 and m8 test commits were amended before their fixes (an approver and two fixtures of mine were wrong) and seen to fail again after the amendment.

## m1: a late result in step 2

**Cause.** The backend call's count in `serve.ts` dropped in `.finally`, a few microtasks before `dispatchReserved`'s reaction registered the late settlement, so `workIdle` saw nothing in flight and step 2 ended. Reproduced: the sink held evidence 1 to 5, the run's late `completed` record was 6.

**Fix** (`src/pipeline/stages.ts`, `src/approvals/run.ts`, `src/gate.ts`):
- `dispatchReserved(dispatch, staged, signal, reserved, track?)`: `track` gets, synchronously at dispatch, a promise that never rejects and settles after the answer's settlement (on time, or the late one) has finished, or after the answer was dropped (no answer, or a rejection after the timeout). An answer that never comes never settles it.
- The gate's `trackAnswer` enters its work count at dispatch and leaves when that promise settles. The pipeline (`PipelineConfig.track`) and the runner (`RunnerOptions.track`) pass it on.
- Because the promise is handed over at dispatch, there is no gap between the backend answering and the settlement being counted.

**Unchanged:**
- **Step 2's bound.** It is still `within(runsBy, …)`: a tool that never answers is left at the runs deadline, as before.
- **`Runner.idle()` (`runsIdle`).** It still waits for runs' outcomes, not for their tools. Putting the tool's answer there would make `runsIdle` (and so the tests' `settled()`) wait for a dead letter's tool, which may never answer. The gate's work count is read only by shutdown's step 2, which is bounded.

**Tests** (`test/destroy.test.ts`; a deployment option sets `slow`'s and `refund`'s handler timeout):
- a run past its handler timeout whose tool answers in step 2: its late `completed` record is on disk once, and the sink holds every record through the last;
- a direct call past its handler timeout whose tool answers in step 2: its `quota.completed_late` record reaches the sink;
- the bound: a dead letter's tool and a timed-out call that never answer are left at ⌊D/2⌋; `destroy({ timeoutMs: 400 })` resolves in under D + 4 s, with no `completed` record.

## m2: plan holds measured at admission

**Fix** (`src/plans/plan-store.ts`):
- The plan hold record is built once, before the batch, as a function of `countsUntil` (the only field the admission gives it); the batch calls it.
- Before the batch: `recordBytesOf(holdKey, worstPlanHold(record))` and `recordBytesOf(requestKeyOf(holdKey), sealed)` against `recordBytes`. Over either, `deny(…, 'record_too_large')`.
- `worstPlanHold`: status `approved` (the longest), one `approve` decision per required role (rule AR allows one each) with the longest approver key, `countsUntil`, `finishedAt` and `tombstoneUntil` at 16 digits. Nothing else in a plan hold changes after it is written: a decision, an expiry and a key switch change only these fields.
- `recordBytesOf` moved from `src/holds/admit.ts` to `src/state/records.ts`, so call and plan admission measure one way.
- `src/gate.ts`: `recordMetrics().recordTooLargeAtHold` adds the plan store's `record_too_large` refusals, as a call hold's are counted.

**Tests** (`test/admission.test.ts`, on a real file store unless noted):
- the review's scenario: 40 claims of 64-byte names and 256-byte values, within every limit. Denied `record_too_large`, nothing of the plan or hold written, the writer refuses nothing, both metrics count it;
- the pinned boundary: 11,952 bytes of principal JSON held and approved with a 4 KiB attestation, 11,953 refused at admission;
- the sweep, with 32-character key IDs, 11,880 to 11,935 bytes byte by byte: 28 held, 28 refused at admission, each with exactly the records expected; every hold approved with a 4 KiB attestation; the writer refuses nothing;
- the hold record (memory store): ten tools of 128-byte names with ten 128-byte targets each, above its caps, is refused `record_too_large` at admission, and the store refuses nothing.

## m8: a principal that isn't frozen

**Fix** (`src/identity/limits.ts`): the `Object.isFrozen` check is gone. The cache holds only MCPack's copies, never the input, so there is no stale answer to reuse: a changed input is copied and checked again when it enters. `copyAndCheck` runs under a `try`: a field whose read throws makes the principal unusable. Before, such an unfrozen object was refused by the frozen check, and a frozen one threw out of `admitPrincipal`.

**Tests:**
- `test/identity-limits.test.ts:261` now asserts that a plain object within every limit, frozen or not, is admitted as a deep-frozen copy;
- changing every level of an unfrozen input after admission leaves the copy as it was;
- the cache: the same object, once admitted, then over a limit (refused, with the callback), then malformed (refused silently), then fixed (a new copy); the first copy unchanged;
- over each limit, an unfrozen principal is still refused, with the callback once;
- a throwing getter or Proxy trap, frozen or not, is refused silently, never thrown;
- a resolver's plain object at both endpoints and `authenticate`, `createGate` (direct, `call_tool`, `newServer`), `handle.approvals` (`list`, `get`, `decide`; `deadLetters`, `deadLetter`, `act`), the approver endpoint (a resolver and an `authenticate` hook): served as the copy; over a limit, refused.

Four existing tests used an unfrozen copy of a principal as their "unusable" one; each now uses one that is still unusable (rows below).

## n1: the issuer bound (`docs/contracts.md` §2.3)

From `mapVerifiedToken`: `quotaKey` is `JSON.stringify([issuer, tenant, subject, clientId])`.
- A tenant is at most 289 bytes (a namespace of `/^[A-Za-z0-9_-]{1,32}$/`, `/`, a 256-byte label). A subject and a client ID are at most 256 bytes. The JSON adds 13 bytes (brackets, eight quotes, three commas), with an empty client ID too.
- So `quotaKey` is the issuer plus at most 814 bytes, and passes 2,048 from an issuer of 1,235 bytes. With one tenant (the namespace, at most 32 bytes) it is the issuer plus 557, so 1,492.
- `userKey`, `JSON.stringify([issuer, person])`, adds at most 263 (1,786), so `quotaKey` binds first.
- Escaping lowers both: six bytes for a control character in the tenant label, subject, client ID or person value, and two for `"` or `\`, which a configured issuer URL may hold (`URL_CHARACTERS` is printable ASCII).

`test/identity-mapping.test.ts` pins 1,234 and 1,491 (mapped, `quotaKey` exactly 2,048 bytes) and 1,235 and 1,492 (refused). The page now says this in three bullets.

## Deviations (files outside the brief's list, and why)

- `src/state/records.ts`: `recordBytesOf` moved there from `admit.ts`, so both admissions share it (m2).
- `src/gate.ts`: the work count for answers (m1); `recordTooLargeAtHold` counting plan holds (m2); `createGate`'s comment no longer lists "an unfrozen object" (m8).
- `docs/evidence-rules.md`: `record_too_large`'s row adds `plan` (deny) records and names the plan hold. The ID and its meaning are unchanged.
- **Existing tests changed by m8:**
  - `test/gate.test.ts` W5-L1 drops the row "an unfrozen copy of a principal";
  - `test/identity-approver.test.ts`'s unfrozen resolver answer is now of another kind;
  - `test/approval.test.ts` AP-2 and `test/hold-view.test.ts` use a copy with an empty subject.
- **m8's `try`** around the copy, so that dropping the frozen check doesn't turn a refusal into a throw.
- **m1 covers direct calls too.** The review named runs; the signed sentence says "runs and calls", and calls had the same defect.

## Findings for the CTO

1. **A plan's own record can be over `recordBytes`** (pre-existing; not principal-driven). Reproduced on a memory store: ten tools of 128-byte names, each with ten 128-byte targets, and a 500-character goal. Every request limit holds, yet the plan record is over 16 KiB. The writer refuses it as `plan.store_refused`, held or not. For a held plan, m2's hold-record check now refuses it first when the plan's scope is what's large. A plan within its caps still reaches the writer. The options are to measure the plan record (and its `used` growth) at admission, or to cap the plan request's total size. I didn't change it: it's outside m2's decision.
2. **The token-mapping operator line points at scopes.** It says `most often more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON`, also when the cause is a long issuer's `quotaKey`. Not changed (logged text).
3. **The signed draft's §7 has the same wording as n1.** Only `docs/contracts.md` was corrected.
4. **The generation drain** waits for `dispatched.count`, then `runsIdle()`, then `destroy({ timeoutMs: 0 })`. A direct call's late settlement isn't among those waits, so a superseded copy can close its store while one is being recorded. The operation stays `uncertain` on disk. This is pre-existing and outside §15.1 ("Other callers").
5. **The plan-hold figure** is in the CHANGELOG entry. §2.3's "practical limits" sentence names only call holds; adding the plan figure there would be another v1 wording change, so I didn't.

## For the board at close-out

- **n1 is a wording correction to v1** (`docs/contracts.md` §2.3, "What can still go over"): the issuer length at which `quotaKey` can pass 2,048 bytes is 1,235 bytes (1,492 with one tenant), not only over 2,048.
- **m8 widens what v1 accepts, matching its text:** a principal from outside need not be frozen.

## Gates

On `dd0a7de` (the phase branch is still at 134c4c8, so no rebase was needed), Node 22.23.3:
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 111 files, 5,096 tests, all passed. Statements 99.43% (floor 99%), branches 97.95%, functions 98.75%, lines 99.74%. Every changed statement is covered. The only untaken branches in changed lines are two `role ?? null` in the moved plan-hold code, which predate it.
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped (environment-gated).
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npm run example:e2e`: all 26 checks passed in 1.6 s.
- `npm run check:invisible`: 685 files clean.
- The contracts test (`test/contracts.test.ts`, 143 tests) and the vocabulary test pass, in the full run and alone.
- The secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` printed nothing.
- The private-terms grep finds 0 hits in each of the 20 files in the diff.
- Latency harness: not run (the rules).
