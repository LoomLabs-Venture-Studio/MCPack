---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-7
status: complete
board_checkpoint: not triggered (nothing in src/ changed; the contracts' marked blocks and §0.4 are unchanged; §9.1 gains prose describing what the code writes; no dependency added)
---
# 20-RV-7 Summary: what each argHash covers, and the second reviewer's remaining auditor gaps

Two parts. **1.** `docs/contracts.md` §9.1 now says what each record's `argHash` covers today, checked against the code; the walkthrough says why the run's differs. The auditor's checks are unchanged on this point, and the choice of one form stays with Phase 21. **2.** The second reviewer's finding #9 on the example's auditor, item by item. Round 1 had already closed the rewritten sink chain and the order of a direct call's records; the rest were open and are closed here. For each item, an edit that passed before now exits 1. Three new self-tests make 10.

The run now has 30 checks (29 before) and still takes about 1.6 s inside the driver. Everything is in `examples/`, the example's tests, CI, `docs/walkthrough.md` and `docs/contracts.md` §9.1.

**Commits** (`fix/20-review2-example`, from `2fa6424`, rebased on `37e1317`):
- `1de5208` docs(20-RV-7): contracts §9.1 says what each record's argHash covers; the walkthrough says why the run's differs;
- `ad42275` fix(20-RV-7): a torn journal batch or checkpoint line after the shutdown fails the run;
- `6170af6` fix(20-RV-7): direct calls' records in order and of one decision; one policyHash on every record and checkpoint;
- `6163201` fix(20-RV-7): the statement digest must be present, never two absent values compared;
- `49796fe` fix(20-RV-7): an exact count of records: one gate record, the deployment's first checkpoint;
- `1119e64` fix(20-RV-7): the gate must exit 0, and its stderr hold no MCPack: line but the machine's fsync warning;
- `f4a6cc1` docs(20-RV-7): the walkthrough shows the 30 checks and the new audit rules;
- this summary.

## 1. What `argHash` covers (§9.1)

The prose follows the marked block, so `src/contracts.ts` and the block are unchanged. Checked in the code:

| Form | Hashes | Carried by | Where in the code |
|---|---|---|---|
| A call's argument hash | the canonical arguments alone | a direct call's `authorized`, `completed`, `uncertain` records; the pipeline's `denied` records once the arguments parsed; the `authorized` record of a run on approval or a re-dispatch | `callArgHash` (`src/pipeline/reserve.ts`), used by `reserve` for direct calls and for `reserveRun`; the gate's `denied` (`src/gate.ts`) |
| A call hold's content hash | the tool name and the canonical arguments | the hold's `held`; its `approval` records, refused ones included; its `completed`, `uncertain`, `expired`, `dead_letter`; the `denied` record of a call refused at hold admission (no `holdId`) | `contentHashOf` (`src/holds/hold-store.ts`): `admit.ts` (held, admission denials), `queue.ts` (approvals, a refused run's `completed`), `hold-store.ts` `evidenceFor` (a run's outcome, expiry, sweep), `dead-letter.ts` |
| A plan's request hash | the canonical `declare_intent` request | `declare_intent`'s `plan` records, whatever their outcome; a plan hold's `approval` and `expired` records | `src/plans/plan-store.ts`; the plan hold's `contentHash` is the same value |

**Corrections to the brief:**
- **More records carry the content hash.** Besides `held`, `approval`, `completed` and `uncertain`, a hold's `expired` and `dead_letter` records do, and so does the `denied` record of a call refused at hold admission (`hold.request_too_large`, `record_too_large`, …).
- **Plans use a third form.** `declare_intent` writes `plan` records only, never `denied` or `held`.
- **Some records may carry `null`.** A hold's records written by `evidenceFor`, the dead-letter actions and a plan hold's expiry go through `fittingArgHash`, which writes `null` once the hash was made under a content key that is no longer active. `approval` records don't. §9.1 says "may carry `null`".

## 2. Finding #9, item by item

The "before" proofs are temporary edits (`git checkout` reverted each). Where they edit the records audited, they do it after the chain check, as a gate defect would write them.

| Item | Status before this plan | Proof it passed | The fix | Now |
|---|---|---|---|---|
| A rewritten sink chain of equal length | **Closed by round 1** (m10: the last checkpoint's `evidenceHead` is the sink's last hash; none means fail) | At `134c4c8`: the plan record's `ts` edited and every later `evidencePrev`/`hash` recomputed (a temporary import of the built `recordHash`): `PASS all 26 checks` | (round 1) | At `2fa6424`: exit 1 at `checkpoints.jsonl: the last checkpoint anchors …` |
| Torn journal or checkpoint tails | Open | At `2fa6424`: 8 bytes appended to the journal, and an incomplete line to `checkpoints.jsonl`: both passed (verify reports `tail` and `tornLine` and exits 0) | The journal-verify check requires `tail === null` and `tornLine === false`, and names either | Faults **`torn-journal-tail`** (a batch's first 20 bytes) and **`torn-checkpoint-line`**: exit 1 |
| Direct call: `authorized` before `completed` | **Closed by round 1** (m11's check fails) | At `134c4c8`: the lookup's two records swapped: passed | `ranDirectly` now also requires the order explicitly | Exit 1 at "the other records" |
| Direct call: one decision | Open | At `2fa6424`: the lookup's `completed` under another `decisionId`: passed | The `completed` record's `decisionId`, up to its first dot, is the `authorized` record's | Exit 1 |
| The run: one decision | Open | At `2fa6424`: the run's `completed` under another decision: passed | `<the run's decisionId>.completed` (contracts §6.3 names a run's later records `<id>.<suffix>`) | Exit 1 at the hold's check |
| The deployment's `policyHash` | Open | At `2fa6424`: one record's, and the last checkpoint's, `policyHash` changed: both passed | Every record and every checkpoint carries the first record's `policyHash`, a `sha384:` digest | Exit 1, each |
| `statementDigest` present | Open | At `2fa6424`: the digest removed from the view (after the decisions) and from the records' `approval`: passed (`undefined === undefined`) | The view's `statementDigest` must be a `sha384:` digest, at getHold and before the hold check's comparisons | Exit 1 at the hold's check |
| An exact count of records | Partly (round 1 counted caller records and refused `gap`/`alarm_gap`) | At `2fa6424`: a `clock` record added: passed | Exactly 1 + (5 + check-backs + 6) records; the only gate record is the first checkpoint | Exit 1; the detail gives both counts |
| The gate's exit code | Open | At `2fa6424`: `gate.ts` exiting 3 after a clean stop: passed | `gate.ts` writes `e2e-gate: exit <code>` in an `exit` listener (synchronously; the SDK's transport doesn't expose the child's exit status). The new check requires it to be the gate's last stderr line | Exit 3, and a SIGKILL after "stopped" (no exit line), each exit 1 |
| `MCPack:` lines on the gate's stderr | Open | At `2fa6424`: a `MCPack: at shutdown, … failed …` line from the gate: passed | No line starts `MCPack:` but the startup fsync-p99 warning, which depends on the disk | Fault **`stderr-error-line`** (played by the upstream, whose stderr is the gate's): exit 1 |

**Kept as faults** (each with a CI step and a walkthrough row; `test/e2e-faults.test.ts` keeps them in step): `torn-journal-tail`, `torn-checkpoint-line` and `stderr-error-line`. The others aren't kept, for these reasons:
- The record edits act after the chain check, which no fault switch can do honestly.
- The rewrite needs MCPack's internal record hash.
- The exit code could only be played by `gate.ts`, which readers copy.

## Gates

Node 22.23.3, WSL 2, 2026-12-11. The code gates ran at `f4a6cc1`'s tree before the rebase; the rebase onto `37e1317` changed only `.planning/STATE.md`. After it, typecheck:test, one run (30 checks), `e2e-faults` and the contracts test were run again: all pass.

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run example:e2e` three times | Exit 0 each: all 30 checks in 1.6, 1.7, 1.7 s |
| Every fault, through the CI steps' own scripts under `bash -e` | Each step passes (each run exits 1): `deliver-twice` after 19 checks, `deliver-at-shutdown` 23, `drop-evidence` 24, `drop-first-evidence` 24, `view-differs` 13, `drop-last-checkpoint` 29, `evidence-after-delivery` 27, `torn-journal-tail` 28, `torn-checkpoint-line` 28, `stderr-error-line` 22. `bogus` exits 2; the one-byte manifest edit exits 1 |
| The example's tests (`examples-guard`, `e2e-ledger`, `e2e-faults`, `e2e-manifest`, `e2e-stripe`) | Exit 0: 5 files, 46 tests |
| The contracts test (`test/contracts.test.ts`) | Exit 0: 143 tests |
| `npm run test:coverage` | Exit 0: 112 files, 5,116 tests; statements 99.42% (floor 99%), branches 97.96%, functions 98.69%, lines 99.74% |
| `npm run check:invisible` | Exit 0: 689 files clean |
| `cmp README.md docs/docs.md` | Identical (neither changed) |
| Secret-shape scan (`git log -p 2fa6424..HEAD \| grep -E …`) | Nothing printed |
| Private terms (`grep -c -i -f`) on every file in the diff, this summary included | 0 hits each |

`npm run test:multi` and latency weren't run: nothing in `src/` changed.

## Deviations

1. **The order of a direct call's records** was already closed by round 1 (m11). `ranDirectly` now checks it too, so the failure names the records.
2. **The decision-ID tie for a direct call** is what the code writes (both records carry the call's `decisionId`). The format doesn't state it; it states only a run's `<id>.<suffix>`. The auditor checks the stem in both cases.
3. **`CHANGELOG.md` still says "all 29 checks"** (it's 30 now). It is outside this plan's files, so it is left for whoever next touches the example's entry.

## For the CTO

- **Phase 21 and §0.4.** §0.4 says Phase 21 may change only the parts it lists, "and nothing else". Choosing one `argHash` form changes stored values of a [PUBLIC, STABLE] field, so Phase 21 would need the board to add it to that list, or to accept it as the format decision you describe. §9.1's new prose describes today's behaviour and promises nothing beyond it.
- **The `policyHash` can't be matched to the manifest.** It hashes the rulebook as MCPack normalises it, and no public command prints it. If `mcpack manifest check --json` printed the policy hash (a `src/` change), the auditor could tie every record to the reviewed manifest. Not done here.
- **A real clock alarm during a run** (the system clock more than 5 s behind) now fails the exact count, with the `clock` record named in the detail. That is the intended strictness for a 2 s run.
