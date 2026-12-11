---
phase: 20-adapter-conformance-and-e2e-example
plan: 08
status: complete
board_checkpoint: not triggered (no signed record needed anything beyond §4.4's amendment; no quota change outside §4.3)
---
# 20-08 Summary: the evidence order, and results after uncertain or a settlement (Q5 5a and 5c, D-20-23)

A run on approval now writes the `approval` record that starts it before its `authorized` record, and a dead letter's re-dispatch writes its `dead_letter` record before the new run's `authorized`, each in the same batch (B-20-5). A tool error for an execution that is already `uncertain` adds one `uncertain` record with `hold.after_uncertain` and no second `hold.uncertain` event (B-20-6). A tool result for an execution an operator settled is recorded whether it came late or on time, and a failed result after `settled_done` no longer releases the kept charge (B-20-12). 19-FORMAT-DRAFT §3.5 states the order, word for word as draft §4.4.

**Commits** (`plan/20-08-evidence-order`, from `feat/20-conformance-e2e` at 576920b):
- `2f2f74d` fix(20-08): a run on approval writes its approval record before its authorized record [B-20-5] (Task 1, tests and fix);
- `0e9e618` test(20-08): late results after uncertain and after an operator's settlement, failing first [B-20-6, B-20-12] (Task 2, tests);
- `45ee867` fix(20-08): one hold.uncertain event per execution; results after uncertain or an operator's settlement are recorded, late or not (Task 2, fix);
- `a32bfd4` docs(20-08): §3.5 and the `principalKey` comment in 19-FORMAT-DRAFT, "Order of records", upgrade notes (Task 3);
- this summary.

## Task 1: 5a, the order

`src/pipeline/reserve.ts`: the start batch of a run (`reserveRun`) puts the run's own records (`run.parts.evidence`: the approval, or the re-dispatch's `dead_letter` record) before its `authorized` record. One line of code; the comment names 19-FORMAT-DRAFT §3.5.

| Test | On 576920b | Now |
|---|---|---|
| EO-1 (`test/run-on-approval.test.ts`, real journal): phases `held, approval, authorized, completed`; the approval directly before `authorized`, adjacent `evidenceSeq`, one batch; `verifyEvidenceChain` and `mcpack journal verify` pass | fails (`authorized` first) | passes |
| EO-2: a hold with `alsoApprovedBy`; a stale-digest attempt by one role is refused (its own `approval` record, its own batch), then the other role approves: that approval is the one before `authorized` | fails | passes |
| EO-3 (`test/dead-letter.test.ts`, real journal): `held, approval, authorized, uncertain, dead_letter, authorized, uncertain`; `dead_letter.redispatched` directly before the second `authorized`, one batch | fails | passes |
| EO-4 (`test/multi-copy/evidence-order.multi.ts`): two copies, 20 holds each, approved at once by four approvers; every `authorized` directly follows its own approval in one batch; 40 effects; chain and `journal verify` pass | fails | passes |

**Existing tests that asserted the old order: none.** `test/proxy.test.ts:644` uses `arrayContaining` and `test/dead-letter.test.ts:830` sorts the phases. One existing comment stated the old (b) rule: `test/dead-letter.test.ts` RD-13's "Only a late result can meet an operator's settlement." Its assertion (a second `copy_died` with no answer after a settlement writes nothing) still holds as a non-result; the comment now says so.

## Task 2: 5c and the after-settlement rules (draft §4.3)

`src/holds/hold-store.ts` (`executionParts`) and `src/approvals/run.ts` (the quota step):

- **(a) A tool error after `uncertain`, late or not.** `errorClass` becomes `tool_error`. The result is sealed and stored only for the hold's latest execution with no `tombstoneUntil`. One `uncertain` record, `<id>.late.uncertain`, rules `hold.uncertain, hold.tool_error, hold.after_uncertain` (plus `hold.earlier_execution`). The hold's status, `deadLetterUntil` and the operation stay (usage `keep`); no event. A handler timeout, a lost reply or a second `copy_died` still writes nothing. A success, or a `sideEffects: 'none'` tool's `failed`, settles the dead letter as before.
- **(b) A result after `settled_done` or `settled_not_done`, late or not.** One `completed` record, `<id>.late.completed`, with `hold.after_settled_*`; the hold, execution and operation stay (usage `keep`). A success after `settled_not_done` falls through to the full settlement: `settlement.contradicted`, charged again (`charge`), and for the latest execution the hold becomes `completed` with its result and fresh final times, and a `hold.completed` event. A non-answer (a handler timeout or a lost reply) writes nothing.
- An `<id>.late` record whose evidence key is already written makes the settlement a no-op.
- The quota step no longer reads `late`: `!late ||` and `late &&` are gone; after an operator's settlement usage is `charge` for a contradicted success and `keep` otherwise.

| Test | On 576920b | Now |
|---|---|---|
| EO-uncertain-late: a tool error after the run's `handler_timeout` | fails: **two `hold.uncertain` events**, `deadLetterUntil` reset | one event, retention unchanged, one `.late.uncertain` record, error kept |
| EO-uncertain-ontime: a tool error on time after `copy_died` | fails: dropped | recorded as (a) |
| EO-guard: an earlier execution's late tool error; a tool error after the dead letter expired | fails: no `hold.after_uncertain`; the expired one wrote its result back | `hold.earlier_execution`, the latest's result untouched; nothing written after expiry |
| EO-settled: on-time and late results after both settlements | fails: on-time dropped | one `.late.completed` record each, nothing else changes |
| EO-contradicted: an on-time success after `settled_not_done` | fails: dropped, never charged | hold `completed`, event, result returned at check-back, charged again |
| EO-keep: a `sideEffects: 'none'` failure after `settled_done` | fails: charge released | kept |
| EO-journal: (a) and (b) on a real journal | fails: three `hold.uncertain` events for two executions | two; chain and `journal verify` pass |
| EO-none, EO-drop, EO-noop; a contradicted success after `resultUntil` (fresh `resultUntil`, deleted on time) and after the hold is gone (nothing written) | pass | pass |

The last row pins behaviour that stays, so it passes on 576920b by design. `test/hold-events.test.ts` passes unchanged.

**A reading of the draft, agreed with the CTO.** (b) says a contradicted success's result is stored "under (a)'s guard". Read literally (latest execution and no `tombstoneUntil`) it would never be stored, because an operator's settlement always sets `tombstoneUntil` (`finalTimes`), which would break RD-13's check-back. Built: (a) keeps both conditions; (b) stores for the latest execution only, and its fresh final times mean the sweep deletes the result on time. **For 20-15:** in `docs/contracts.md`, word (b)'s guard as "the hold's latest execution", and keep "no `tombstoneUntil`" for (a) alone.

## Task 3: the amendment and the docs

- `19-FORMAT-DRAFT.md`: §3.5 "Order and late results [PUBLIC, STABLE]" after §3.4; §3.2's `principalKey` comment reads "HMAC of the caller's quota key"; one "Amended" line under the heading.
- `docs/evidence.md`: "Order of records" at the end of "What a record holds", naming `hold.after_uncertain`, `hold.after_settled_done`, `hold.after_settled_not_done` and `settlement.contradicted`.
- `CHANGELOG.md`: one Phase 20 bullet with B-20-5, B-20-6 and B-20-12 as signed, placed before "The `mcpack` command" (20-07 adds its bullet before "For contributors").

**The §4.4 diff.** The quoted block of draft §4.4 (with `> ` removed) against the body of §3.5:

```
$ diff draft44.txt fmt35.txt && echo IDENTICAL
IDENTICAL
```

The format-draft change, in full:

```diff
@@ -1,5 +1,6 @@
 # Phase 19: Format and configuration draft (D-19-03)
 
+**Amended** by 20-01 (signed 2026-12-11), built in 20-08: §3.5 "Order and late results" added, and §3.2's comment on `principalKey` reworded.
 **Status:** SIGNED OFF by the board on 2026-12-09 (plan 19-02), after a section-by-section walk-through. Changes at sign-off: §2.5 option (a) CRC-32; §9 exit codes aligned with `mcpack-approve` (0 done, 1 refused, 2 usage error, 3 damage, 4 I/O); §10 adds `verifyEvidenceChain` only (`memoryCheckpointStore` dropped). Board-visible items 7 (`node:sqlite`'s ExperimentalWarning) and 8 (the CI additions) accepted. Written 2026-12-09, after the board's answers to Q1–Q9 (`19-CONTEXT.md`).
 **What this is:** every on-disk format, configuration key, public type, command and message Phase 19 commits to. Code follows this text. A change after sign-off goes back to the board.
 
@@ -160,7 +161,7 @@ Phases: `authorized`, `completed`, `denied`, `held`, `uncertain`, `expired`, `pl
 ```ts
 type CallerEvidenceRecord = EvidenceBase & {
   readonly phase: 'authorized' | 'completed' | 'denied' | 'held' | 'uncertain' | 'expired' | 'plan' | 'approval' | 'dead_letter';
-  readonly principalKey: KeyedDigest;      // HMAC of the caller's budget key under the PRINCIPAL key: hmac-sha384:<principal key ID>:<hex>
+  readonly principalKey: KeyedDigest;      // HMAC of the caller's quota key under the PRINCIPAL key: hmac-sha384:<principal key ID>:<hex>
   readonly role: string | null;            // NEW (Q6a): the caller's role when decided; at most 64 bytes; null = no role
   readonly delegation?: readonly string[];
   readonly argHash: KeyedDigest | null;    // content key
@@ -217,6 +218,16 @@ No `principalKey`, `role`, tool, arguments, `outcome` or `rulesFired` (they were
 
 `EvidencePhase` is the union of both lists (13 values). `HashSetting` is `{ alg, contentKeyId, principalKeyId }` (ADR-004).
 
+### 3.5 Order and late results **[PUBLIC, STABLE]**
+
+Records are in `evidenceSeq` order, which is the order the gate decided things. `ts` can go down between records (a clock reset); readers order by `evidenceSeq`. The sequences below are relative orders: other decisions' records can come between them.
+- A direct call: `authorized`, then `completed` or `uncertain`; or `denied`; or `held`, then a `denied` record (`hold.check_back`) for each early check-back.
+- A run on approval: the `approval` record that starts it, then its `authorized` record (in the same batch), then `completed` or `uncertain`.
+- A dead letter's re-dispatch: the `dead_letter` record (`dead_letter.redispatched`), then `authorized`, then `completed` or `uncertain`.
+- A tool error for an execution already `uncertain` adds one `uncertain` record with `hold.after_uncertain`. Each execution raises at most one `hold.uncertain` event.
+- A tool result for an execution an operator settled adds one `completed` record, whether or not it was late. It carries `hold.after_settled_done` or `hold.after_settled_not_done`; a success after `settled_not_done` instead completes the execution, and its record carries `settlement.contradicted`.
+- Readers ignore fields they don't know: Phase 21 adds optional fields (first `toolError?: true` on `completed`).
+
 ---
 
 ## 4. Keys: the fifth purpose, `principal` (Q6b) **[PUBLIC, STABLE]**
```

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), on the tree of `a32bfd4` (the test comment in it is a comment only):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 1 verify (`run-on-approval`, `dead-letter`, `evidence-records`; EO-4 alone with `test:multi`) | 3 files, 94 tests passed; 1 passed |
| Task 2 verify (`run-on-approval`, `dead-letter`, `reservation`, `hold-events`, `evidence-records`, `holds`) | 6 files, 238 tests passed |
| `npm run test:coverage` | Exit 0: 97 files, 4,254 tests passed; statements 99.49% (floor 99%), branches 97.95%, functions 98.88%, lines 99.77%. `src/approvals/run.ts` 100% statements; `src/holds/hold-store.ts` 99.41% (its one uncovered line, 839, a retired-ring read, predates this plan) |
| `npm run build && npm run test:multi` | Exit 0: 18 files, 65 passed, 1 skipped |
| `npm run check:invisible` | Exit 0 (587 files clean) |
| `cmp README.md docs/docs.md` | Identical |
| `grep -c -i -f ~/mcpack-local/private-terms.txt` on every file in the diff, this summary included | 0 in each |

Each step ran once and passed; none was rerun. The latency harness wasn't run (CTO instruction); the run's start batch gains no record, only their order changes.

## Deviations

1. **`test/support/journal-gate.ts`** (not in the plan's files, test-only): an `answer` option, `release()`, and `journalEvidence(home, keys)`, which reads a journal's evidence records with their batches and runs `verifyEvidenceChain` and `mcpack journal verify`. EO-1 to EO-3 and EO-journal need them.
2. **`ExecutionSettlement.noAnswer`** (internal, not exported): the runner sets it for a timeout or a lost reply. A `sideEffects: 'none'` timeout carries MCPack's own failure text as its result, so without it (b) couldn't tell that non-result from a tool's answer.
3. **Task 2 is two commits**, tests then fix, because the plan requires the failing tests committed first. The fix commit also corrects two of those tests: EO-drop's lost reply is checked on the hold store (through the gate, a backend's rejection becomes a tool error, which (a) now records), and EO-uncertain-ontime compares its two same-time records by rules.
4. **EO-keep's operator acts through a second fixture** on the same store whose newer rulebook gives `purge_cache` a dead-letter role: startup refuses `deadLetter` on a `sideEffects: 'none'` tool, so this case needs a policy change.

## For the CTO

- **B-20-12's `none` case needs a policy change.** A `sideEffects: 'none'` tool can't have a dead-letter role, so its execution reaches `settled_done` only when a later rulebook gives it one. The rule is built and tested; it is rarely reachable.
- **`lost_reply` never comes through the gate.** `gate.ts`'s `toBackend` turns any backend rejection into a tool-error result, so a wrapped server's transport failure on a run is recorded as `tool_error` (and, after `uncertain`, under (a)). This is as before; noted because §4.3 treats a lost reply as a non-result.
- **`docs/approvals.md`'s hold-event table** says `hold.uncertain` means "now a dead letter"; "at most once per execution" could go there in 20-15. Not changed here (outside the plan's files).
