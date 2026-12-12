---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-5
status: complete
board_checkpoint: not triggered (no rule ID, record field, limit, exit code or signed text changed; `record_too_large` is an existing rule ID; the operator line in item 8 is [DOCUMENTED] wording the CTO decided; two v1 wording additions are listed below for the board)
---
# 20-RV-5 Summary: core findings from the second independent review (#3, #4, #10, #11, #12, two of #14) and two from the first (plan records, the operator line)

**The findings and the fixes:**

| ID | Finding | Fix |
|---|---|---|
| #3 | A result the client SDK finds invalid (a proxy upstream's) rejects with its `SdkError` `INVALID_RESULT`, which `isInvalidResultRejection` didn't match: the caller got the validator's output, which can quote the result | Matched; the fixed `the tool returned an invalid result`. Still the upstream's answer (not marked as no answer) |
| #4 | 20-RV-2 had removed the frozen requirement. Checked again: an unfrozen principal over a limit calls `onOverLimit` (passes); a principal that can't be read threw at some entries | A revoked Proxy threw from `admitPrincipal` and `isAdmittedPrincipal` (`Array.isArray` throws on one): nothing of the input is read outside the `try` now |
| #10 | `manifestToolPins` pinned `NaN` and the infinities as `null`, and pinned non-object schemas startup refuses | Both refused with `MCPack: …`, startup's own check and wording for the non-object case |
| #11 | `CallerEvidencePhase`, `GateEvidencePhase` and `isReservedRuleId`, promised by the docs, weren't exported | The two types exported; `isReservedRuleId` stays internal (CTO) and the docs no longer promise it; the contracts test ties the contract map to `src/index.ts` |
| #12 | The stdio refusal queue could raise `unhandledRejection` | A record promise is settled into a value at once; the queue ends with a catch |
| #14 | `checkpointProblem` compared key lists by `.join(',')`; `pins --tools` printed `JSON.parse`'s message | Name by name; a fixed text. The BOM handling is unchanged (below) |
| RV-2 1 | A plan within every request limit could have a plan record over 16 KiB, refused by the writer (`plan.store_refused`) | Measured at admission at its largest, `record_too_large`; also its `raw`-profile evidence records (found by the sweep) |
| RV-2 2 | The token operator line blamed scopes when a long issuer was the cause | The line names both |

**Commits** (`fix/20-review2-core`, from `feat/20-conformance-e2e` at 2fa6424, rebased on 7acdf02):
- `19f1c88` test, `b5b93e6` fix: #3;
- `7230d9b` test, `337beb1` fix: #4;
- `234a9e8` test, `828eeb0` fix: #10;
- `2f2b15b` test, `544dfe3` fix: #11;
- `a45e0a2` and `efbf45f` tests, `ae3adbe` fix: #12;
- `ec88609` test, `0867fe0` fix: #14, the checkpoint key list;
- `593263d` test, `96eb05c` fix: #14, the `--tools` messages;
- `7c3f138` test, `be2691a` fix: item 7;
- `5ab849e` test, `2f7e6b5` fix: item 8;
- `97c96e1` docs: the CHANGELOG line;
- the summary;
- `fix(20-RV-5): isReservedRuleId stays internal; the docs point to the public reserved lists` (the CTO's decision), with this summary's update.

Each `test` commit was seen to fail before its `fix`: #3 7, #4 8 (the approver endpoint's test passes before and after), #10 12, #11 2, #12 1 then 1 more, #14 1 and 4, item 7 4, item 8 5.

## #3: the client SDK's invalid-result rejection

**Cause.** The server SDK refuses to send an invalid result (`-32602 Invalid tools/call result`), which the backend matched. A result that reaches MCPack's client invalid (a proxy upstream's) is rejected by the client SDK as `SdkError` with code `INVALID_RESULT` and a message that is the validator's dump.

**Fix** (`src/backend.ts`): `isInvalidResultRejection` returns true for an `SdkError` (either package's copy: the SDK brands its errors) with that code, so the backend answers the fixed text. It runs before the no-answer check, so the answer is not marked as no answer; `isUpstreamAnswer` is unchanged.

**Tests:**
- wrap mode (`test/wrap-backend.test.ts`): a wrapped server whose answer is replaced on the wire, so the client SDK finds it invalid, for each of the four invalid shapes; a client that rejects with the client package's `SdkError(INVALID_RESULT)` (another code keeps its text and is no answer); a test pinning the client SDK's rejection shape;
- proxy mode (`test/proxy.test.ts`, the fixture's new `--invalid=<tool>`): over the wire, directly and through `call_tool`; at the backend, not marked as no answer; in enforce mode a direct call is `authorized` then `completed`.

## #4: principals that can't be read

**Checked on the current code:** the review's own case (an unfrozen principal is admitted as a frozen copy; over a limit, refused with `onOverLimit` once) passes since 20-RV-2. Of the hostile values, a throwing getter, a Proxy whose traps throw and nested revoked Proxies were refused, but a **revoked Proxy at the top** threw: `isObject` called `Array.isArray`, which throws on one, before the `try`.

**Where it threw:** `admitPrincipal` and `isAdmittedPrincipal`, so `createGate` (direct, `call_tool`, `search_tools`, `declare_intent`, `newServer`, a closing gate) and `handle.approvals` (`list`, `get`, `decide`; `deadLetters`, `deadLetter`, `act`). A custom resolver's and the approver endpoint's answers were already refused: awaiting the answer reads its `then` under a `try`.

**Fix** (`src/identity/limits.ts`): `typeof` and the `WeakSet` lookup read nothing of the value; the array check moved inside the `try`. `isAdmittedPrincipal` answers from `typeof` and the set alone.

**Tests:** `unreadablePrincipals()` in `test/support/gate-harness.ts` (a revoked Proxy, bare and of a principal; a Proxy whose every trap throws; a throwing `scopes` getter; revoked scopes, hop and claims), at every entry: `admitPrincipal` and `isAdmittedPrincipal`, a custom resolver at both endpoints and `authenticate`, `createGate`, the approvals and dead-letter calls, and the approver endpoint (resolver and hook).

## #10: `manifestToolPins`

**Fix** (`src/manifest/manifest.ts`):
- a schema that is given but isn't an object: `MCPack: tools[i].inputSchema must be an object when given, but it is <kind>.`, the condition and wording of startup's `snapshotToolDefinitions` (which lives in `backend.ts`; not imported, so the manifest module keeps no SDK import). An absent schema still pins `null`;
- `NaN` and the infinities: a `JSON.stringify` replacer sees each value as written, after any `toJSON`, a boxed number included: `MCPack: tools[i].inputSchema isn't JSON: it holds a number that isn't finite (NaN or an infinity), so the manifest can't pin it.`

Two expectations changed: a function schema is now refused as not an object (it was "isn't JSON"), and an explicit `inputSchema: null` is refused (startup refuses it too). The JSDoc, its word-for-word copy in `docs/contracts.md` §15.2, §15.2's validation list and `docs/manifest.md` name both.

## #11: exports

`src/index.ts` exports the types `CallerEvidencePhase` and `GateEvidencePhase`. `isReservedRuleId` stays internal (the CTO's decision: it isn't in the signed list of additive exports, and the two reserved lists are public); `docs/evidence-rules.md` now points to `RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS` and `checkRiskEngine` (which fails an engine using a reserved ID, check F1) instead. `test/contracts.test.ts` now reads §1's contract map and `src/index.ts`'s exports (from the source, so types count):
- every declaration of `src/contracts.ts` is exported from the root, except those the map keeps in `src/contracts.ts` (read from the map: `CALLER_PHASES`, `EvidenceBase`, `GATE_PHASES`, `HASH_ALGS`, `PERSISTED_LIMITS`, `RESERVED_TOOLS`, `ToolRef`), and none of those is;
- every name in a row the map places in `@llvs/mcpack` is exported;
- the root doesn't export `isReservedRuleId`.

## #12: the stdio refusal queue

**Fix** (`src/transport/stdio.ts`): the record promise is turned into `{ decisionId }` or `{ error }` as soon as it is made, so its rejection is handled while earlier refusals wait; it is reported in its turn and the answer gets a fresh decision ID, as before. The queue ends with a catch, so an answer whose write throws is reported and later refusals still answer (before, the queue stayed rejected: another unhandled rejection, and every later refusal lost its record's decision ID).

**Tests** (`test/stdio-edge.test.ts`): two refused messages in one write, the first record pending and the second rejecting: no `unhandledRejection`, both answers in order; an answer whose write throws.

## #14

- **`checkpointProblem`** (`src/evidence/checkpoint.ts`) compares the sorted names one by one. Only the reason changed: a merged name such as `deployment,evidenceHead` was refused by a later check.
- **`pins --tools`** (`src/manifest/pins.ts`): `the tools file "<file>" isn't valid JSON`, never the parser's message (`Unexpected token 'S', "SENTINEL…" is not valid JSON` quoted the file). The module's messages have no `MCPack: ` prefix by design (the command prints `mcpack: `), so the fixed text follows that.
- **`ignoreBOM`: not changed.** The brief's condition ("if that matches how every other file MCPack reads is handled") doesn't hold: the manifest file is decoded without `ignoreBOM` (a BOM is stripped and accepted), while the key file, the evidence files (`readFileSinkRecords`) and `checkpoints.jsonl` refuse one. The tools file is, like the manifest, a file an operator writes for `mcpack manifest`, so it keeps the manifest's rule; a test pins it.

## Item 7: a plan's own records

**Fix** (`src/plans/plan-store.ts`), before anything is sealed or written, each measured as the writer measures it, with its key:
- the plan record at the largest it can become: `approved` and every tool's usage at 16 digits (a call changes only `used`; a decision, an expiry and a key switch only `status`);
- under the `raw` profile, the plan's evidence record and an unused burst's (both, as either may be written with the plan), which carry the request as sent. The sweep found this: with targets the rulebook's `trim` shortens, the plan record fits but the record of the request doesn't, and the writer refused the admission and then the denial's own record, so the refusal left no record.

Over `recordBytes`: `deny(…, 'record_too_large')`. A plan denial whose `raw` record would be over the limit is written without `args`, as `commitDenied` does for calls (T-S2). `metrics().records` counts a plan's own record at decision time (the plan store reports which `record_too_large` refusals were the plan's), its hold's at hold time (`src/gate.ts`).

**Tests** (`test/admission.test.ts`, a memory store that keeps every conflict, measuring as the writer does):
- the scenario (ten 128-byte names, ten 128-byte targets each, a 500-character goal): refused at admission, nothing written, counted at decision;
- the boundary byte by byte, six targets a tool: goals of 125 to 145 characters approved, 146 to 165 refused; the store refuses nothing; the 145 plan is used by a call of every tool; at its largest it is exactly 16,384 bytes and the store takes it;
- `raw`, padded targets: refused at admission, its denial record written without `args`;
- `raw`, byte by byte: goals up to 345 approved with `args`, 346 and up refused with a denial record.

## Item 8: the operator line

`src/identity/principal.ts`, `docs/contracts.md` §2.3 (§13.2 refers to it; `docs/journal.md` doesn't list it):

```
MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (PERSISTED_LIMITS; most often its scopes: more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON; or a long issuer URL, with which the token's tenant, subject and client ID take quotaKey over 2,048 bytes). Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).
```

After the scope limits, a long issuer is the only limit the mapping's own principal can pass.

## Deviations (files outside the brief's list, and why)

- `test/support/gate-harness.ts` (`unreadablePrincipals`) and `test/support/proxy-upstream.mjs` (`--invalid`): test support for #4 and #3.
- `src/gate.ts`: `recordMetrics()` splits the plan store's `record_too_large` refusals between hold time and decision time (item 7).
- `docs/evidence-rules.md`: `record_too_large`'s row names the plan's own records. The ID and its meaning are unchanged.
- `docs/contracts.md` §15.2 and `docs/manifest.md` (#10), §2.3 (item 8).
- Item 7 covers the `raw` profile's evidence records too, and writes a plan denial's oversized `raw` record without `args`.

## Findings for the CTO

1. **`isReservedRuleId`** (decided): not exported; the docs point to the public lists and `checkRiskEngine`.
2. **The manifest loader has the same raw `JSON.parse` message** (`the manifest file "…" isn't valid JSON (…)`, `src/manifest/manifest.ts`, documented in `docs/manifest.md`). It can quote the file. Left as it is (the CTO: the operator's own local file, documented text); noted for Phase 22.
3. **BOM handling is split** (above): operator-written manifest and tools files accept a BOM; the key file and MCPack's own files refuse one.
4. **A scratch probe** (not committed) of a wrapped server whose tools/call `result` was a string, not an object, didn't return. Not investigated; the handler timeout bounds such a call. Noted for Phase 22.

## For the board at close-out

- **v1 wording added** (`docs/contracts.md` §15.2): `manifestToolPins` refuses a schema that isn't an object and one holding `NaN` or an infinity. Both follow from the signed text ("a schema isn't JSON"; "every entry it returns is one a deployment can start with").
- **The token operator line** (§2.3) now names a long issuer too; the signed draft's §7 keeps the old text.
- **Two new exports** (`CallerEvidencePhase`, `GateEvidencePhase`), additive; `docs/evidence-rules.md` no longer promises `isReservedRuleId`.

## Gates

On `97c96e1`, rebased on the phase branch at 7acdf02 (20-RV-7 merged; the rebase was clean), Node 22.23.3:
- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: clean.
- `npm run test:coverage`: 112 files, 5,186 tests, all passed. Statements 99.44% (floor 99%), branches 97.98%, functions 98.69%, lines 99.75%. Every statement and branch on a changed line of `src/` is covered (checked against `coverage-final.json`; `src/index.ts` holds only re-exports).
- `npm run test:multi` (after the build): 19 files, 67 passed, 1 skipped (environment-gated).
- `npx tsx test/harness/ph2-timing.ts`: PASS (1,000 calls per class per repeat, 3 repeats).
- `npm run example:e2e`: all 30 checks passed in 2.0 s.
- `npm run check:invisible`: 690 files clean.
- The contracts test (`test/contracts.test.ts`) and the vocabulary test pass, in the full run and alone (159 tests).
- The secret-shape scan over `git log -p feat/20-conformance-e2e..HEAD` printed nothing.
- The private-terms grep finds 0 hits in each of the 32 files in the diff.
- Latency harness: not run (the rules).
