# 21A-24b Summary: byte-identity tests and the end-to-end example in watch mode

Branch `plan/21a-24b-bytes-example`, from phase-branch commit `35ebf7d`. Not pushed; no CI run yet.

## Commits

| Commit | What |
|---|---|
| `d6468c6` | feat: the example runs in watch mode and says so (`gate.ts`, `run.ts`, `ledger.ts`, new `requests.ts`, `counting-upstream.mjs`); the ledger and fault tests; the examples guard sees `requests.ts` |
| `c28fec1` | ci: `e2e-example`'s expected strings for three faults (nothing else in `ci.yml` but the job's header comment) |
| `4bd5e84` | test: `test/watch-bytes.test.ts` (WT-bytes), `test/watch-seeded.test.ts` (WT-seeded) |
| `3aff3a5` | docs: walkthrough, README and its copy, CHANGELOG line (B-21A-22) |

## Board checkpoint

Did not fire. The byte-identity claim holds in the exact scope of 3.9 (name; arguments `JSON.stringify`-equal with key order and absence; `_meta` after the listed removals), and all 11 faults exit 1 each with its own FAIL line and detail. No new dependency, no change to a signed format or a D-NN decision, no environment variable. The fault count and names are unchanged. Two faults changed what they act on (see Decisions; the CTO should look at both).

## What changed

- **`gate.ts`:** no `developerApprover`, no approver listener, no `whenActive()`. Ready is `handle.metrics().copy.mode === 'watch'` (it stops with 1 if the copy is in any other mode).
- **`run.ts`:** first output line is the signed watch line. Flow (23 checks): keys; connect; gate ready; `tools/list`; `search_tools`; lookup; refund with no plan (forwarded, delivery 2); `declare_intent`; planned small refund; the 25,000-cent refund (forwarded at once, not held); `delete_invoice` (`Unknown tool`, role still denies); ledger checks; stop; auditor.
- **`ledger.ts`:** `checkWatchDelivery` (one delivery by tool and `JSON.stringify` of the arguments, as sent; `_meta` exactly the forwarded keys; an MCPack key that arrives fails with its own text) and `checkHoldArgHashes` (the four-way `argHash` line; 21A-05's line stays in the auditor as "no record names a hold", and the function judges a hold wherever one exists). `checkDelivery` is untouched for 25.
- **`requests.ts` (new, outside `files_modified`):** the agent's arguments and per-request `_meta` (`agentMeta(n)`: extension key, valid `traceparent`, `tracestate`, `baggage`, each value unique; `agentOwnKeys(n)`: two `mcpack/` keys). Needed so `run.ts` and WT-bytes send the same requests; `run.ts` has top-level code and can't be imported.
- **`counting-upstream.mjs`:** the four ledger faults act on "the large refund" (an `issue_refund` over 10,000 cents, or any call carrying `mcpack/execution-id`), so they work in both modes.
- **WT-bytes:** the example's requests plus four special ones (no `arguments`; reserved keys `mcpack/execution-id`, `mcpack/idempotency-key`, `io.modelcontextprotocol/related-task`; 40 keys; a literal `1e999`) go through a raw JSON-RPC client twice: straight to the counting upstream and through the example's own watch gate (`gate.ts` from `dist/`, proxy mode, stdio). Ledgers equal line by line in scope; ordinary requests equal with nothing removed; the three special requests differ exactly as 3.2 says (reserved keys stripped; keys past the 32nd dropped; the infinite value dropped); no-arguments reaches the upstream with none.
- **WT-seeded:** 10,000 seeded calls through wrap and 10,000 through build, gate on vs off: 10,000 of 10,000 equal each. Metrics over each run: `denied` 0, `allowed` 10,000, `wouldHold` above 1,000 and `wouldDeny` above 300 (so the risk stages ran and blocked nothing).

## Which example checks moved to the enforce flow (21A-25)

From the old run (30 checks), gone from the watch run and needed by 25's enforce flow: the developer approver token file; `createApproverClient` `listHolds`, `getHold` (request, display, facts, not a self-approval), `decide` approve, repeated approve (`executing`/`completed`), reversed deny (`already_decided`); the agent's `held` result and check-backs (early, after approval, direct and through `call_tool`, same stored result); the `PLAN_REQUIRED` refusal of the unplanned call (watch forwards it); the ledger check of the run on approval (one delivery, canonical arguments, `_meta` only MCPack's two run keys in `exe_`/`mcpack-idk2-` formats, neither the agent's); the audit of the hold's records in order (`held`, `approval`, `authorized`, `completed`, refused deny, check-back `denied` records, statement digest on approval and run) and its four-way `argHash`. Their code is in `35ebf7d`'s `run.ts` and `ledger.ts` (`checkDelivery`); `checkHoldArgHashes` is ready. `counting-upstream.mjs`'s faults already fire on a run on approval. 25 must also restore the approver pieces of `gate.ts` (developer approver or a verified one, `createApproverListener`, `whenActive`) in its own gate.

## The 11 faults in watch (all exit 1, own FAIL line)

Unchanged in meaning: `drop-evidence`, `drop-first-evidence`, `drop-last-checkpoint`, `torn-journal-tail`, `torn-checkpoint-line`, `stderr-error-line`. Retargeted to the large refund: `deliver-twice`, `deliver-at-shutdown` (counts now 5 after, 4 before), `evidence-after-delivery` (delivery 4), `fresh-run-key` (a key a watch gate never sends; same FAIL line and detail prefix). **`view-differs` changed meaning** (CI strings changed): there is no approver view in watch, so the auditor reads the large refund's `authorized` record with 2,500 in its facts where 25,000 reached the upstream (`FAIL  auditor   the large refund's authorized record`, detail `the record says measure 2500 on inv_1002`). 25's enforce flow should keep the approver-view check as the original `view-differs`; it can't share the name unless the CTO splits the fault.

## Decisions (draft sections)

- Mode line text and readiness on `metrics().copy.mode`: 1.11, B-21A-22. The mode line is `WATCH_LINE`, first `out(...)`.
- Watch forwards the arguments as sent (2.4), so the ledger check compares `JSON.stringify` in sent order; the large refund's keys (`invoice_id`, `amount`) are not in canonical order on purpose.
- `_meta` expectation is 3.2's watch column: every key but `mcpack/` and `io.modelcontextprotocol/` family (3.9 removal on both sides), in order sent.
- WT-bytes uses a raw JSON-RPC client so `1e999` can be written and each request is the same bytes on both runs. The proxy hop adds no envelope key in this setup (the removal still applies on both sides).
- `delete_invoice` for "role-denied": an unknown name is the opaque `Unknown tool` denial (rule `tool.unknown`).

## Findings for the CTO

- **Watch `authorized` records of a planned call carry `planId: null`** (`src/pipeline/reserve.ts:982`, `authorizeUnreserved` writes `planId: null`). Enforce records the plan. The example does not depend on it; the old `ranDirectly` check that tied a call to its plan was dropped for this reason. Worth a line in 17a/19's list if the draft says watch records carry the plan.
- `docs/enforce-mode.md` doesn't exist yet; the signed mode line cites it, the walkthrough names it without a link.

## New tests fail at `35ebf7d`

16 new tests plus one changed: `watch-bytes` 1, `watch-seeded` 3, `e2e-ledger` 10, `e2e-faults` 2, `examples-guard` 1 changed. All fail with `src/` and `examples/` at `35ebf7d` (counted in a detached worktree with the test files copied in: the first three files and `e2e-ledger` can't load `examples/e2e/requests.ts`; the three in `e2e-faults` and `examples-guard` fail on their assertions).

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| build, typecheck, typecheck:test | clean |
| check:invisible | 862 files clean (after staging; a raw U+2028 in WT-seeded was caught and written as an escape before the commit) |
| test:coverage | 140 files, 6,787 tests pass; statements 99.4% (floor 99) |
| test:multi | 24 files, 90 passed, 1 skipped (the ext4 case, CI's mount) |
| example:e2e | exit 0, 23 checks, 1.9 s |
| CI's `e2e-example` steps run locally (the job's own `run:` blocks, bash -e) | example + 11 faults: all 12 steps green, each fault exit 1 with its FAIL line and detail |
| rc18, rc19 self-checks | 90 and 83 passed, 0 failed |
| ph2-timing | PASS |
| private-terms grep, every changed file | 0 |

Not run: the macOS leg of `e2e-example` and Node 22.13.0 (CI's); the example uses nothing platform-specific that 20's run did not.

## Files changed outside `files_modified`

`examples/e2e/requests.ts` (new; reason above), `docs/walkthrough.md`, `README.md` and `docs/docs.md` (one sentence; `cmp` in CI), `CHANGELOG.md` (under "Phase 21 (in progress)"). The walkthrough described the old flow step by step and no plan owned it. `test/support/counting-upstream.ts` needed no change (it is the pipeline fixture, not the example's upstream).
