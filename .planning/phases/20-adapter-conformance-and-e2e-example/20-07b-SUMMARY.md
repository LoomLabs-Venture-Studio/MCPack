---
phase: 20-adapter-conformance-and-e2e-example
plan: 07b
status: complete
board_checkpoint: not triggered (no signed limit, refusal behaviour, operator line or rule changed; `verifyHoldWebhook`'s signature and result type are unchanged; no new dependency)
---
# 20-07b Summary: the other principal entry points, and the webhook verifier's removal floor (draft §7, §7.1; carry items 7 and 14)

A principal handed to `createGate`, to `handle.approvals` or to the approver listener now goes through 20-07a's check, `admitPrincipal`, before anything reads it. A principal MCPack made or admitted is used as it is. Anything else is copied, checked and deep-frozen, and only the copy is used. One that fails is answered exactly as an unusable principal is today, with nothing recorded. `isUsablePrincipal` now means "made or admitted by MCPack". `verifyHoldWebhook` keeps a removal floor per `seen` map, so a backward step of the receiver's clock can't reopen a replay window.

**Commits** (`plan/20-07-identity`, on `feat/20-conformance-e2e` at 37eac5f, after 20-07a's):
- `59de55b` test(20-07b): principals handed to createGate, handle.approvals and the approver listener held to the identity check (Task 1);
- `6f5fb1d` feat(20-07b): createGate, handle.approvals and the approver listener check principals at entry (Task 1);
- `1635313` test(20-07b): the webhook verifier's removal floor, with an injected receiver clock (Task 2);
- `e21a612` feat(20-07b): verifyHoldWebhook's removal floor: a clock step back can't reopen a replay (Task 2);
- `40f385c` docs(20-07b): summary;
- `30e843c` test(20-07b): the worst-case estimates counted with their keys, swept with the longest keys (the CTO's question);
- `63a81b0` fix(20-07b): hold admission counts the hold and authorized records' keys, as the writer does (the CTO's question);
- this update.

Each `test` commit was seen to fail before its `feat` or `fix` commit. Task 1: 8 tests (the over-limit, lone-surrogate and never-checked principals were served; ID-L-17's never-checked principal was usable). A principal MCPack made already reached the handler as the same object, and the resolver's 401 already held from 20-07a. Task 2: all 6 tests, each at its replay, which was accepted. The keys: 3 tests ((a) at 7,303, the hold pair at 9,695 and the sweep's held count, all held before).

## Task 1: where principals enter

`principalAtEntry(value, source)` in `src/identity/resolver.ts` is `admitPrincipal(value, () => warnOverLimitOnce(source))`. One that fails becomes `NOT_ADMITTED`, a frozen empty object no check accepts, so every later check (rule AR, the refused-attempt records) answers as for an unusable principal.

| Entry point | Where | Answer to a principal that fails | Operator line, over a limit |
|---|---|---|---|
| `createGate` | `callTool` (so the `tools/call` handler of `newServer`, `call_tool`, `search_tools` and `declare_intent`) and `scanRefused` | `Unknown tool: <name>`; `scanRefused` records nothing and still returns its decision ID (20-06) | `MCPack: a caller of createGate gave a principal over MCPack's identity limits; it was refused.`, once per process |
| `handle.approvals` | `list`, `get`, `decide` (`queue.ts`); `deadLetters`, `deadLetter`, `act` (`dead-letter.ts`) | `{ holds: [] }`, `undefined`, `not_found`; `{ items: [] }`, `undefined`, `not_found`; nothing recorded | `MCPack: a caller of handle.approvals gave a principal over MCPack's identity limits; it was refused.`, once per process |
| The approver listener | the `authenticate` hook's principal, and the developer approver's | 401 `invalid_token` | none of its own: the identity runtime's principals were checked when made (20-07a's lines) |

A lone surrogate, a kind other than `verified` or `static`, or a malformed field is refused the same way, silently (carry 14). A shallow-frozen principal is copied at each call, so changing its `scopes` array afterwards doesn't change what a call used, and the next call checks the new content. A run on approval uses the sealed principal and never re-enters `callTool`; re-checking it at run time is draft §8.1, which is 20-14a's.

**The cached path.** The token mapping's principals, the static principal and a resolver's checked copy are admitted when they are made, so each call costs a `WeakSet` lookup and no copy. Latency was not measured (as instructed). PH-2's timing class passes.

## Task 2: the removal floor (`src/events/verify.ts`)

A module `WeakMap`, keyed by the caller's `seen` map, holds the highest `until` the verifier removed from it. Step 6 removes the entries past their time on the receiver's clock now, raises the floor, and then refuses as `stale` a delivery whose own `until` is at or below the floor, before the replay check. Only a delivery past the signature, staleness and body checks gets there. The `seen` doc comment states the pruning rule: a receiver may delete event-ID entries, never signature entries. The webhook known limit now names what remains (a new or restarted map, deleted signature entries), and B-20-8 is in the upgrade notes.

Tests (`test/hold-events.test.ts`, the receiver clock injected, never the real one):
- steps back of 2.6 s and 15 s after a removal: `stale`, and no events are taken again;
- a steady clock over 40 minutes, plus a delivery stamped exactly the tolerance ago: all accepted;
- a forward jump: newer deliveries are accepted before and after the clock corrects;
- bad-signature, stale and malformed deliveries, however far ahead their timestamps, don't move the floor;
- a new map has no floor.

Clearing a map keeps its floor (the `WeakMap` is keyed by the map object). The draft doesn't say this; it's the safer reading.

## The records' keys (the CTO's question on 20-07a's margins)

**The question:** can admission pass a call whose hold record or `authorized` record the writer then refuses, because `worstHold` and `worstAuthorized` didn't count their record keys? The writer measures `JSON.stringify([key, value])`.

**The answer: yes, but only in a contrived configuration, and only for the hold record.** The fix is to count both keys, as the sealed request's already was.

| Record | Key, as the writer counts it | What the estimate over-counts | Could the key tip it? |
|---|---|---|---|
| A run's `authorized` record | `evidence/dec_…/authorized`: 51 bytes. Proxy and wrap mode also stamp `upstream`, up to 78 bytes, before the writer measures | 16 rule IDs, 16 scores and an engine that a run never writes, plus longer digests, IDs and times. Measured under `'raw'` with 32-character key IDs, the largest written record of a run stays **3,234 bytes** below `recordBytes` while its estimate is at it | No |
| The hold record | `hold/hmac-sha384:<key ID>:<96 hex>`: up to 146 characters, 151 bytes | About 700 bytes: eight executions' IDs, `op/` keys and times, the decision's key and time, the final times. But the estimate writes the caller's and the approver's roles as 64 plain characters, and a legal 64-byte role name made of characters JSON escapes is 384 bytes of JSON, which costs up to 640 of those bytes | Yes. With escaped role names and a hold record near 16 KiB (only a long `alsoApprovedBy` list gets there), the uncounted 151 bytes could make a later hold write fail at the writer |

**After the fix** (`63a81b0`; draft §7's property, which the CTO ruled outweighs calls that run today):
- **(a)** moves from 7,364 to **7,302 bytes** held (7,303 refused). That is 62 bytes: the estimate's evidence key as JSON, plus 3. It is the same with 32-character key IDs.
- **(b)** is unchanged at 11,449 (11,404 with 32-character key IDs), because the sealed request already counted its key.
- **The hold pair**, with 32-character key IDs: an `alsoApprovedBy` list of 9,694 bytes of JSON is held and 9,695 refused (9,845 / 9,846 before the fix, exactly 151 bytes apart). The largest record that held hold can become (eight executions with the longest outcome and error class, every final field, real times), written with its key, leaves room for two escaped role names with **179 bytes** to spare. The test pins this margin.
- **The sweep**, with 32-character key IDs under `'raw'`, one byte at a time across (a) (7,270 to 7,334) and (b) (11,380 to 11,428 bytes of principal): 58 held, 56 refused at admission. Every hold ran once with a 4 KiB attestation, the writer refused nothing, and `recordTooLargeAtDecision` stayed 0. The 3,234-byte margin is pinned.

**Also found:** 20-07a's matrix, (a) and (b) ran under the gate's default evidence profile, `'facts'`, so no run's `authorized` record carried arguments, and "the writer refuses nothing" never covered them. They now run under `'raw'`, with the same outcomes. The CHANGELOG known limit says 7,302, gives (b) for 32-character key IDs, and says the records count with their keys.

## Files outside `files_modified`, and why

- `src/holds/admit.ts` (`63a81b0`) and `test/admission.test.ts`: the CTO's question, above.
- `test/support/journal-gate.ts`: `startGate` takes extra `roles` (for a long `alsoApprovedBy` list) and an `evidenceProfile`.
- `test/support/gate-harness.ts`: `testPrincipal` returns an admitted principal, as the identity runtime's are; if the overrides fail the check it returns the frozen, unadmitted object. Without this, `gate.test.ts:364` and `:723` (`toBe(ALICE)`, `toBe(BOB)`) fail, because the gate would copy a principal no MCPack code made. The plan requires the gate, approval and dead-letter suites to pass unchanged.

## Gates

On this machine (Node 22.23.3, WSL 2), 2026-12-11, at `63a81b0` on 37eac5f:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build`, `cmp README.md docs/docs.md` | Exit 0 |
| Task 1 verify (`identity-limits`, `gate`, `approval`, `dead-letter`, `approver-api`, `identity-approver`, `call-tool`, `declare-intent`) | 8 files, 435 tests passed (before the rebase) |
| Task 2 verify (`hold-events`, `hold-events-served`, `types`) | 3 files, 71 tests passed (before the rebase) |
| The keys (`admission`, `holds`, `run-on-approval`, `approval`, `dead-letter`) | 5 files, 208 tests passed (before the rebase onto 37eac5f) |
| `npm run test:coverage` | Exit 0: 100 files, 4,573 tests passed; statements 99.52% (floor 99%), branches 98.06%, functions 98.96%, lines 99.79%. `verify.ts`, `resolver.ts` and `limits.ts` are fully covered; `admit.ts`'s two changed checks are covered both ways; no new uncovered line |
| `npm run check:invisible` | 611 files clean |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats; on 0ef46d0, before the keys change, which doesn't touch the call path) |
| `npm run test:multi` | Not run: no journal, duty or evidence path changed |
| Latency harness | Not run locally (as instructed) |

In one full run before the harness change, `compaction.test.ts` "batches written while the draft is built …" failed once. It passed 3 times out of 3 on its own and in both coverage runs, and it uses no test principal.

## Deviations

1. `test/support/gate-harness.ts` (above).
2. **Task 2's "each failing on 576920b".** The steady-clock, forward-jump, bad-signature and new-map properties say that nothing extra is refused, which can't fail when there is no floor. Each of those tests also ends with a replay only the floor refuses, so each failed first.
3. I amended the Task 2 test commit before its `feat` commit, because of a bug in my steady-clock test: it set the clock back 999 ms. It was re-checked to fail without the floor.

## For 20-15b

`docs/approvals.md`'s receiver rules (that plan's file) should state the pruning rule: keep one map, and never delete signature entries (for example to cap its size).

## For the CTO

- A principal that MCPack code builds and doesn't admit is now unusable everywhere. Every current path admits; 20-14a's re-check of a sealed principal has to admit the decoded principal.
