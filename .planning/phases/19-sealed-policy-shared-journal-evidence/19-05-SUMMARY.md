---
phase: 19-sealed-policy-shared-journal-evidence
plan: 05
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
requirements: [R-10, R-14, R-17]
---
# 19-05 Summary: evidence records

Evidence records now have the shape the board signed off in `19-FORMAT-DRAFT.md` §3 and §4. `EvidenceRecord` is the union of caller records (with `role` and a `ToolRef`) and gate records (`checkpoint`, `gap`, `alarm_gap`, `clock`) that carry no caller fields. A fifth key purpose, `principal`, keys every pseudonym in evidence, and keys without it are refused at startup. Every decision leaves a record (board Q2 (a)):
- every refusal the gate answers gets a `denied` record, committed before the answer;
- a message the raw scan refuses gets a tool-less `denied` record naming its caller;
- a call of a tool with no rule gets `authorized` before it runs and `completed` after.

The evidence profile (`minimal`, `facts`, `raw`) comes from the manifest and is applied as the gate's store commits each record. Wrap mode stamps `upstream: 'wrap'`. `NO_RULEBOOK_POLICY_HASH` is lowercase hex and equals 19-06's `policyHash(null)`.

## Commits (branch `feature/19-05-evidence-records`, from 891b460)

| Commit | What |
|---|---|
| `5e5e12d` feat(19-05) | the record union, `role`, the principal key, a record for every decision, the profile, wrap upstream, hex no-rulebook hash; changed expectations of existing tests |
| `6940831` test(19-05) | `test/evidence-records.test.ts` (EVD-1 to EVD-6, EVD-8, T-S2) and `test/evidence-profile.test.ts` (EVD-7) |
| `dc1e268` merge | `feat/19-sealed-journal` at 81fffa1 (19-06, 19-03), a normal merge commit; conflicts in `src/serve.ts` and `src/wrap.ts` resolved keeping both sides |
| `7302ec9` feat(19-05) | the evidence profile from the manifest; the internal assembly option removed |
| `4a90ab8` test(19-05) | failure paths: scan-refusal callbacks that throw or reject, a store that throws on `authorized` |
| `3e46999` docs(19-05) | this summary, first version |
| `0a4bfd3` feat(19-05) | CTO review: every `declare_intent` refusal recorded; R1-B-15's admission side kept |
| `f25b120` feat(19-05) | CTO review: the key texts name the principal purpose |
| `28b2951` test(19-05) | CTO review: N refused declares give N records; the five-purpose key texts |
| (this) docs(19-05) | this summary, with the CTO review |

## What changed

**Types and builders** (`src/state/store.ts`, `src/state/records.ts`):
- `EvidenceBase`, `CallerEvidenceRecord` (with `ToolRef`), `GateEvidenceRecord` (one arm per phase), `EvidenceRecord` as their union. `CALLER_PHASES` and `GATE_PHASES` give the 13 phases.
- `ClockEvidence` gains `'reset'` and `expiredAtReset?: number`, for 19-14.
- `buildCallerEvidence` and `buildGateEvidence` replace `buildEvidenceRecord`.
- `buildClockEvidence` takes no key ID and writes no placeholder principal, tool, outcome or rules (D-19-41, carry C15).
- `toolRefOf(contentRing, name, known)`: the name itself, or its content-key hash and byte length when over 128 bytes or unknown.
- The builder refuses a clear name over 128 bytes and a role over 64 bytes, and keeps the first 16 rules fired.
- `mapEvidence(store, change)` is the one place records change after their builders. `withUpstreamEvidence` uses it, and skips hashed names, tool-less refusals and gate records.
- `commitDenied(store, record)` writes a refusal's record best effort. A record whose `raw` arguments push it past 16 KiB is written again without them.

**The principal key** (`src/keys/provider.ts` and every pseudonym site):
- `KeyPurpose` and `KEY_PURPOSES` gain `'principal'`.
- Config fields, a key file (Phase 18 key files included) and a custom provider without it are refused with §11.1's text, `PRINCIPAL_KEY_REQUIRED`. `loadDeploymentKeys` lets that one fixed text through the provider's generic refusal.
- It must not share bytes with another purpose (the existing check covers it).
- `ephemeralKeyRing()` replaces the gate's local helper.
- `principalDigest` and `approverKeyOf` are now called with the principal ring everywhere:
  - plans and holds (the stored `principalKey`);
  - the check-back and the plan check;
  - `RecordedDecision.approverKey` and rule AR's repeat check;
  - the dead-letter log's `operatorKey`;
  - the operator release's `operatorKey` fact.
- The person key (`userKey`), `callerKeys`, content hashes and operation keys stay under the content key.
- The gate, the hold store, the plan store and the quotas take `principalKey()` like `contentKey()`; `serve.ts` fills it from the loaded keys.

**`role`** (board Q6a): every caller record carries the decided role, or null. Call and plan holds store `callerRole`, so their `expired`, `uncertain`, `completed`, `approval` and `dead_letter` records carry the caller's role, never the approver's or operator's. A run on approval uses the stored role, as before.

**A record for every decision** (board Q2 (a)):
- **Gate refusals.** The gate writes one `denied` record, durable, before it answers:
  - a role denial (`role.not_visible`);
  - a name outside the snapshot, stored hashed (`role.unknown_tool`);
  - every pipeline refusal at stages 3 to 7 and 9;
  - a malformed `call_tool` (`call_tool.shape`).

  `PipelineOutcome.call` carries the staged call once the arguments parsed, so the record gets their hash (`callArgHash`, the same as `authorized`), the declared facts and the plan ID. Stage 8 still writes its own. No usable principal: nothing to record.
- **Raw-scan refusals** (carry C6):
  - `MCPackStdioTransportOptions.onScanRefused` and `HttpEdgeOptions.onScanRefused` report a scan refusal with its reason, the raw scan's or `'hook'`;
  - `Gate.scanRefused(principal, reason)` writes a `denied` record with `tool: null` and `raw_scan.<reason>`;
  - the stdio transport writes its error line only after the record settles, keeping the order of error lines; the HTTP edge (both faces) answers 400 after it.
- **Tools with no rule.** Stage 9's `reserve` commits an `authorized` record (rules `[]`) before dispatch and a `completed` record after with `durable: false`. The P1-5 fast path now goes through stage 9's hook for this, and still makes one copy of the arguments.
- **Size refusals.** A direct call whose `authorized` record is over the limit is refused as `record_too_large`; Phase 18 named it only for runs.
- **`declare_intent` refusals.** Every one writes its `plan` record with `outcome: 'deny'`, the clock alarm's included; R1-B-15's limit on recording is gone, its admission limits stay (CTO review).

**The profile** (`src/evidence/profile.ts`):
- **Enforcement.** `withEvidenceProfile(store, profile)` enforces the profile at commit; the gate wraps its store with it. Under `minimal`, facts become null and `args` is dropped; under `facts`, `args` is dropped.
- **Facts.** `callFacts` computes them with the hold view's `holdFacts`, bounded by `fitFacts`. Any string may be shortened to its `TruncatedFact`. When an `each` target is still too large, its element facts become one `target` `TruncatedFact` of the canonical JSON array of the elements.
- **Arguments.** `raw` adds a fresh canonical copy of the arguments to `authorized`, `held`, `denied` (once parsed) and `plan` records.
- **Where it comes from.** The manifest's `evidence.profile` (19-06), else `'facts'`. `Assembled.evidenceProfile` holds it, and `EvidenceProfile` is the manifest's type.

**Upstream** (D-19-39, carry C5): wrap mode stamps `'wrap'` through 19-06's `toolUpstream`, and proxy mode its ID. Build mode stamps none, although the manifest pins `'local'`.

## Tests and gates (Node 22.23.3)

- The plan's two verify commands, combined, failing on any gate: typecheck, typecheck:test, build, the named test files, `test:coverage`, the oidc package coverage, and every ID grep (EVD-1 to EVD-8, T-S2). All pass.
- Core: 73 files, **3,287 tests**, statements **99.86%** (8,609 / 8,621), after the CTO review. Before the review: 3,286 tests, 99.87%. Before the merge: 69 files, 3,107 tests.
- oidc package: 416 tests, 100% statements (581 / 581), unchanged.
- `npm run check:invisible`: 212 files clean. `cmp README.md docs/docs.md`: equal.
- `npx tsx test/harness/rc18-self-check.ts`: 90 passed, 0 failed.
- The private-terms grep prints nothing for the tracked files or any commit message.
- All of the above re-run after the CTO review, with the same results except the core counts above.
- New tests:
  - `test/evidence-records.test.ts` (22 tests): EVD-1 (including `@ts-expect-error` checks of the union), EVD-2, EVD-3 (records), EVD-4 (one record per refusal, each stage, committed before the answer), EVD-5 (stdio, HTTP, both edge faces, failing callbacks), EVD-6, EVD-8 (wrap, build, a spawned proxy upstream, the stamp's skips), T-S2;
  - `test/evidence-profile.test.ts` (7 tests, EVD-7): the three profiles end to end, store-level enforcement, the manifest as the source, bounded facts, raw arguments over 16 KiB;
  - `test/keys.test.ts`: EVD-3 (keys); `test/pipeline.test.ts`: the hex no-rulebook hash (D-19-05).

## Changed test expectations

- **Key fixtures gain `principal`** (the breaking change for Phase 18 key files): `approval-connector`, `approver-api`, `cli-approve`, `dead-letter`, `hold-events-served`, `keys` (config and key-file fixtures), `mrtr`, `proxy`, `startup-keys`, `harness/latency-gated.ts`, and 19-06's `fingerprint` (its FP-2 expected `principal: null` "until 19-05"; it now sees the loaded key).
- **`startup-keys` KP-8 and KP-9**: five loads, not four. **`keys` KP-1**: "five purposes".
- **Pseudonyms under the principal ring**: `approval` (AP-1, AP-2, R1-1), `holds` (R1-C-4), `run-on-approval` (RA-8, H-4, FU-11), `dead-letter` (RD-3, RD-15). These fixtures now pass a principal ring, and gates sharing a store share it.
- **The clock record** (`approval`, D-18-51): it has no placeholder `principalKey`, `tool`, `outcome` or `rulesFired`; the test asserts its exact keys.
- **Evidence helpers read caller records only** (gate records have no caller): `approval`, `approver-api`, `cli-approve`, `proxy`, `hold-view`, `reservation`, `harness/rc18-server.ts`. Casts became `CallerEvidenceRecord` in 13 files.
- **`pipeline` P1-5**: the fast path calls stage 9's `reserve` once (its `authorized` record), not zero times.
- **`mrtr` MR-3**: each forged retry is a check-back and leaves one `denied` record (`hold.check_back`). `phases()` leaves those out; a new `checkBacks()` counts them.
- **`support/store-contract.ts`, `proxy`**: `buildCallerEvidence` with `role`.
- **`admission` (CTO review, decision 5)**: FL-1 sees 44 `plan.rate_limit` records, not 1. R1-B-15 sees N records for N refused declares, not 7; the creation rate is still used up by refusals.

## Deviations

1. **Two source files outside `files_modified`**: `src/holds/check-back.ts` and `src/approvals/rule-ar.ts`, one ring each. The plan's own action requires it ("`principalDigest` uses the principal ring; `approval.approverKey` too"). The check-back compares a hold's stored pseudonym, and rule AR's repeat check compares a stored `approverKey`; without the change both stop matching. The outline (19-PLAN-OUTLINE) lists `src/holds/*.ts` and `src/approvals/*.ts` for 19-05. Test files outside the list are the changed expectations above.
2. **Tasks 1 and 2 in one feat commit.** Their hunks interleave in nine shared files (gate, reserve, serve, admit, plan-store, hold-store, queue, dead-letter, records). The tests are split from the source; the merge and the manifest switch are separate commits.
3. **Check-backs are recorded.** Stage 3 writes a `denied` record (`hold.check_back`), the pipeline's own outcome for it, nothing having run. Every check-back poll and MRTR retry leaves one.
4. **The operator release's record has `role: null`.** `quotas.release` is internal and used only by tests. Keeping the role on the operation record would push R1-C-10's worst-case record 7 bytes over 16 KiB.
5. **An approval or dead-letter attempt on an unknown hold** keeps Phase 18's `tool: ''`, with the approver's pseudonym and `role: null`. The signed format allows `tool: null` only on `denied`.
6. **Facts on records that aren't holds are bounded, never refused.** ADR-001 §4.6 denies a held call whose mandatory facts don't fit. Applying that to every call would refuse R1-C-10's 130-element call that Phase 18 lets run. So any string may be shortened, and many target elements collapse into one `TruncatedFact` (above).
7. **`facts: null` means** `minimal`, or nothing to give: a refusal before the arguments parsed, or a plan record. `{}` means a tool that declares no facts.
8. **`args` under `raw`** go on the records that decide a call (`authorized`, `held`, `denied`, `plan`), not on outcome records (`completed`, `uncertain`, `expired`, `approval`, `dead_letter`).
9. **Raw-scan records** cover every message the raw scan or the scan hook refuses: a call can't be told from other messages before parsing. Other pre-parse protocol errors (too large, bad UTF-8 or JSON, a batch) are not recorded.
10. **A reconcile answered from a recorded outcome** writes no new record; the operation's own records stand. (`declare_intent` refusals are now all recorded: CTO review, decision 5.)
11. **New rule IDs**: `role.unknown_tool`, `call_tool.shape`, `raw_scan.duplicate_key`, `raw_scan.forbidden_key`, `raw_scan.too_deep`, `raw_scan.hook`, and `record_too_large` at stage 9 for direct calls.
12. **State shape**: call and plan holds gain `callerRole`. Holds written before it read as `role: null`.

## ADR change log (D-19-37: no ADR edited)

Items 21 and 23 (19-CONTEXT) are now implemented. Additions for Phase 20:
- **(a)** Call and plan holds store `callerRole`, the `role` of every record about the hold.
- **(b)** The pseudonyms stored on plans and holds, `RecordedDecision.approverKey`, and the dead-letter log's and operator release's operator keys are under the principal key; a principal-key switch must recompute them (QA LOW-7; 19-15).
- **(c)** Q2 (a) in code:
  - check-backs are recorded as `denied`;
  - every `declare_intent` refusal is recorded, replacing R1-B-15's limit on recording;
  - tools with no rule get `authorized` (durable) and `completed` (`durable: false`);
  - raw-scan refusals get tool-less records through `onScanRefused` on both transports.
- **(d)** Facts on records that aren't holds: the bounding rule of deviation 6.
- **(e)** `ClockEvidence.expiredAtReset` is a number.

## Public API added

- **Changed public types**: `KeyPurpose` gains `'principal'`; `DeploymentKeysConfig` gains `principal` (19-FORMAT-DRAFT §10, "Changed"). Behaviour: keys without it are refused at startup with §11.1's text.
- **Internal exports**: in `src/state/store.ts`, `CallerEvidenceRecord`, `GateEvidenceRecord`, `EvidenceBase`, `ToolRef`, `CallerEvidencePhase`, `GateEvidencePhase`, `CALLER_PHASES` and `GATE_PHASES`. Nothing new is exported from `src/index.ts`; the §10 export list is the export plan's job.
- **Other internal additions**:
  - `src/state/records.ts`: `buildCallerEvidence`, `buildGateEvidence`, `toolRefOf`, `mapEvidence`, `commitDenied`, `CallerEvidenceInput`, `GateEvidenceInput`;
  - `src/keys/provider.ts`: `PRINCIPAL_KEY_REQUIRED`, `ephemeralKeyRing`;
  - `src/pipeline/reserve.ts`: `callArgHash`;
  - `src/evidence/profile.ts`: `EvidenceProfile`, `DEFAULT_EVIDENCE_PROFILE`, `callFacts`, `rawArgs`, `withEvidenceProfile`;
  - `GateOptions.principalKey` and `evidenceProfile`, `Gate.scanRefused`, `PipelineOutcome.call`, the transports' `onScanRefused`;
  - the `principalKey` options of the hold store, plan store and quotas, `HoldStore.principalKey()`, `ruleAR`'s `principalRing`, `Assembled.evidenceProfile`.

## Carry items

- **19-07 (journal)**:
  - hash records as committed, after `mapEvidence`'s upstream stamp and profile (carry C5);
  - keep `'record_too_large'` as the conflict name (`commitDenied`, `authorizeUnreserved` and `reserve` read it);
  - a no-rule call's `completed` record is `durable: false`;
  - `metrics().records.truncatedFacts` and `recordTooLargeAtDecision` have their sources here (`callFacts`, stage 9 and stage 8).
- **19-09 (sinks, D9)**: sinks receive the union. Gate refusals and raw-scan records await a durable commit; D9 decides what a refused record means for the answer.
- **19-11 (analytics, exports)**: every caller record now has `role` (D-19-33). Export the §10 types from `src/index.ts`.
- **19-15 (switches)**: a principal-key switch recomputes the stored pseudonyms listed in (b); `callerKeys` and `userKey` stay content-key digests.
- **19-14**: `ClockEvidence` already accepts `'reset'` with `expiredAtReset`.
- **19-16 (latency)**: Q2 (a) adds a durable commit before every no-rule call and every refusal, and a non-durable one after a no-rule call.
- **19-09 (D9 buffer), a consideration, not a change**: every refusal is recorded, `declare_intent`'s and check-backs included, with no rate limit on recording. So one caller's refusal flood fills the evidence buffer at the rate of its requests, as any refused call does. R1-B-15 still bounds what a flood can create (plans, holds, the creation rate).
- **19-18 (docs), the conventions the CTO accepted**, for operators and auditors:
  - a check-back is a `denied` record with `hold.check_back`; nothing ran;
  - `tool: ''` names no tool on an approval or dead-letter attempt against an unknown hold;
  - facts over 1 KiB are shortened to `TruncatedFact`s, and a large `each` target is one `target` `TruncatedFact` of the canonical JSON array of its elements, checkable with the content key;
  - every `declare_intent` refusal is a `plan` record with `outcome: 'deny'`.
- **`src/plans/admission.ts`** (not in this plan's files): `markDry` has no caller since decision 5, and the comment on `UserAdmission.rate.dry` still says later refusals write nothing. Records that still carry `dry: true` are harmless; the next token clears it.
- **Stale texts**: fixed in the CTO review (`f25b120`).

## CTO review (2026-12-09)

**Accepted as they are**, documented conventions for operators and auditors:
1. **The two out-of-list source files**, `src/holds/check-back.ts` and `src/approvals/rule-ar.ts` (deviation 1).
2. **Check-backs are recorded** as `denied` with rule `hold.check_back`, one per check-back, MRTR retries included (deviation 3).
3. **`tool: ''`** on an approval or dead-letter attempt against an unknown hold, with the approver's or operator's pseudonym and `role: null` (deviation 5). The signed type allows it.
4. **Facts over 1 KiB are shortened** on records that aren't holds, any string to its `TruncatedFact`. A large `each` target collapses into one `target` `TruncatedFact` of the canonical JSON array of its elements, in order (deviation 6).

**Changed, decision 5: every `declare_intent` refusal is recorded** (`0a4bfd3`).
- Board Q2 (a) supersedes R1-B-15's limit on recording: the dry spell (`markDry`, `rate.dry`) no longer stops records.
- R1-B-15's admission side is kept: a refusal still takes a creation-rate token while one is left, so refusals use up the rate. When none is left, the refusal is recorded without touching the person's record, unless an unused burst found on the way must keep its reset.
- The clock-alarm refusal of `declare_intent` now writes its record too (`clock.unavailable`, no argument hash). Nothing is read or taken.
- The record is the existing `plan` record with `outcome: 'deny'`; the phase is unchanged.
- Tests: FL-1 and R1-B-15 (N refusals, N records); EVD-4 (N invalid requests and N refusals during the clock alarm, 2N records).
- **A refusal flood** now fills the evidence buffer at the same rate as any other refused call; carried to 19-09 below.

**Wording**, as allowed (`f25b120`): the config-field and key-file shape refusals name all five purposes; the key-file provider's comment says five keys; the fingerprint's comment no longer says the principal key is null until 19-05.

