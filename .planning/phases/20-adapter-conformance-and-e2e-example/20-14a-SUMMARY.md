---
phase: 20-adapter-conformance-and-e2e-example
plan: 14a
status: complete
board_checkpoint: not triggered (no stored digest, pseudonym, MAC or state key changes, since each is taken over the key's value and never its name; the journal written by the code at c6c6c96 restarts, its held call runs, its plan hold is read and decided, and a principal-key switch recomputes both)
---
# 20-14a Summary: `Principal.budgetKey` renamed `quotaKey`, and a sealed principal checked as it is read (B-20-1; contracts draft §8.1)

`Principal.budgetKey` is now `Principal.quotaKey`, with the same value, `JSON.stringify([issuer, tenant, subject, clientId])`, and the draft's comment. MCPack writes `quotaKey` only. A journal written before the rename keeps working: every reader of a sealed principal goes through one read fallback, which reads a string `budgetKey` as `quotaKey` when `quotaKey` is absent. The two openers of sealed requests also put the stored principal through 20-07a's identity check (`admitPrincipal`: copy, check, deep-freeze) and use only the checked copy. One that fails makes the request unreadable. `grep -rn budgetKey src` finds only the fallback and two comments that explain it.

**Commits** (`plan/20-14a-quota-key`, from `feat/20-conformance-e2e` at `c6c6c96`):
- `e92d306` test(20-14a): a journal from before the rename restarts, runs its held call and switches its principal key (Task 1, §8.1);
- `041cb40` test(20-14a): a sealed principal that fails §7's check makes its request unreadable (Task 1 step 4; fails);
- `e37954d` feat(20-14a): a sealed principal passes §7's check again as it is read (Task 2 step 3, §8.1);
- `e1454b9` refactor(20-14a): Principal.budgetKey is renamed quotaKey, with a read fallback for sealed requests (Task 2, §8.1, B-20-1);
- this summary.

## Task 1: the tests, before any change to `src/`

`test/quota-key.test.ts`, with 12 tests (8 from Task 1 and 4 after the rename).

**A journal from before the rename (2 tests, new; both passed at `e92d306`, before any change).** Each test restarts a deployment on an old journal and checks the following:
- `HoldView` reads the call hold and the plan hold, with the requester;
- approving the held call runs it once (`inv-1`, 15,000) and it completes;
- the evidence chain verifies (exit 0), and the `authorized` record's principal pseudonym is the one under `p1`;
- after a restart on principal key `p2`, the switch reports `recomputed: 2, notRecomputed: 1` (the completed hold has no request), both pseudonyms are the new ones, and the pending call (`inv-2`) and the plan hold are still decided and run under the new key.

There are two journals:
- **`test/fixtures/pre-quota-key/journal.json`, written by the code at `c6c6c96`.** `generate.ts` beside it was run once at that commit. It refuses to write anything unless every sealed principal has a string `budgetKey` and no `quotaKey`. The JSON holds the 27,280-byte journal in base64 (96-character lines), the test-only keys (`c1`, `p1`, `r1`), the plan handle, the three hold IDs, the policy hash and the clock: 40 KB of text.
- **One made in the test.** Each sealed principal is sealed again in the old shape through the hold store's own `sealRequest`, as the plan asked.

**A sealed principal over §7's limits (6 tests, new; all failed at `041cb40`).** Before the check on read, the request was shown and the call ran. A principal sealed with 129 scopes gives these results:
- approving its call hold ends it `hold.request_unreadable` (the hold's `completed` record, outcome deny) and nothing runs;
- a dead letter's re-dispatch records the same refusal (a `dead_letter` deny record), runs nothing, and the dead letter stays;
- `HoldView` and `DeadLetterView` show the holds without the request, statement, requester or salts;
- a plan hold's view shows no requester (its request reads as missing).

Four more cases each make the request unreadable and run nothing: a quota key over 2,048 bytes, a lone surrogate, a claim of `null`, and neither key.

**After the rename (4 tests):**
- writers write `quotaKey` only, with the same value;
- the fallback's unit cases;
- a custom resolver returning `budgetKey` is refused at the MCP and approver audiences (`resolve` null, 401 `invalid_token`, no operator line), and so is a principal handed straight to the gate.

**Checked by hand, once:**
- With the fallback removed from `storedPrincipalFields`, both old-journal tests fail (2 failed, 6 passed).
- With only `callerOf`'s use of it removed, the switch recomputes nothing (`recomputed: 0`) in both.
- Restored, all pass. The Task 1 tests are unchanged after the rename: `e1454b9` changed only the file's imports and added the new `describe` block.

## Task 2: the check on read, then the rename

**The check on read (`e37954d`).** `readStoredPrincipal` (`src/holds/hold-store.ts`) passes the stored principal through `admitPrincipal`, and two openers use only the checked copy:
- `openStoredRequest` (`src/approvals/run.ts`) returns `unreadable` when the check fails. The existing paths then refuse on approval, record the refusal and keep the dead letter, or show the view without the request.
- `openPlanRequest` (`src/approver/hold-view.ts`) returns no request, so it reads as missing.

So the principal handed to runs on approval, engines and hooks is now a frozen, admitted copy, never the parsed object.

**The rename (`e1454b9`).**
- **The fallback** is one function, `storedPrincipalFields`, instead of one inline copy for each of the three readers. Each reader goes through it: both openers (through `readStoredPrincipal`) and the switch's `callerOf`, which reads only the key, with no check, as §8.1 says. `callerOf` returns `{ quotaKey }`, and `principalDigest` takes `Pick<Principal, 'quotaKey'>`.
- **No fallback for principals from outside.** A resolver's or a static principal's `budgetKey` is an unknown field, so the check fails for lack of `quotaKey`.
- **`Principal`** joins `PHASE_20_PENDING` (§8.1). The new contract test checks `src`'s `Principal` against v0's declaration word for word, with the `budgetKey` member replaced by the draft's `quotaKey` member and comment.
- **CHANGELOG.**
  - B-20-1 is added under Phase 20: who must change, old journals, and the check on read.
  - Line 64 is renamed, and so is the 20-07a identity-limits entry, whose static-principal startup error now names `quotaKey`.

**Nothing stored changes.** The principal digest, the pseudonyms, the dedupe and idempotency keys, the request-state MAC and every state key are taken over the key's value, never the field name. The pinned values all pass unedited, including:
- JR-3's frame vectors and both chains;
- `NO_RULEBOOK_POLICY_HASH`;
- the manifest, fingerprint and keyed-digest tests;
- the fixture's own policy hash and pseudonyms.

Two test pins moved with the name, not with any limit or stored value:
- **The test principal.** `admission.test.ts`'s "ordinary principal" is 297 bytes of JSON (was 298; `quotaKey` is a byte shorter). The 7,302/7,303 boundary is unchanged, and the CHANGELOG says "about 300 bytes".
- **The conformance corpus digests** (`test/conformance-engine.test.ts`) are now `4c3e2f4f…7de1` and `c3b253f3…19db`. With the field name changed back, they are exactly 20-05b's `26c767de…a01e` and `4f73ff08…3080` (checked). The draft does not sign them.

## Deviations

- **Files outside the plan's list.**
  - `src/conformance/seeded.ts` builds principals, so the build needs it.
  - Comment-only "budget key" → "quota key" in `src/core.ts`, `src/handles.ts`, `src/types.ts`, `src/holds/check-back.ts`, `src/state/store.ts` and three harnesses (`intent-benchmark.ts`, `perf-bench.ts`, `session-measure.ts`).
  - Quota-sense "budget" reworded, as the draft says ("Budget" stays only for latency budgets), in `src/state/store.ts`, `src/plans/admission.ts`, `src/state/test-only.ts` and `src/journal/recover.ts`. Two uses that mean byte or event room, not a quota or a latency, are kept: `src/manifest/pins.ts`'s `budget` and `src/core.ts`'s "10,000-event budgets".
  - `test/conformance-engine.test.ts` (the corpus pin above) and `test/reservation.test.ts` (one title).
  - `src/identity/resolver.ts` is on the list but never named the field, so it is unchanged.
- **The test files.** The plan counted 29 test files that name `budgetKey`; at `c6c6c96` there were 33.
  - Test titles that said "budget key", or "budget" for a quota, now say "quota key", "quota" or "limit".
  - Three sorted key lists were re-sorted.
- **A committed journal.** The plan said "don't check in a binary journal", while the CTO's brief asked for one written by the code before the change. Both are done: the generated journal in the test, and the committed one as base64 inside JSON, with its generator.

## Found on the way

- **A crash in the approver's view.** Before the check on read, a sealed principal with a lone surrogate made `approvals.get` throw a `TypeError`: canonical JSON refuses it while the statement is rebuilt. That broke `readHoldView`'s promise never to throw. The check on read fixes it, and the lone-surrogate case covers it.
- **Where the refusal is recorded.** Approving an unreadable request records the refusal in the hold's `completed` record (outcome deny, `hold.request_unreadable`), after an `approval` record that allows. `041cb40`'s first expectation had looked for it in the `approval` record; `e37954d` corrects the test.

## Gates

All gates ran on Node 22.23.3, on the tree committed as `e1454b9`. The phase branch was still at `c6c6c96`, so no rebase was needed.

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| `npx vitest run test/quota-key.test.ts` (the plan's verify) | 12 passed; with `test/contracts.test.ts`, 30 passed |
| `grep -rn budgetKey src` | only the fallback in `src/holds/hold-store.ts` (lines 370 to 386, with its comment) and the comment on `callerOf` in `src/journal/switch.ts:287` |
| `npm run test:coverage` | 105 files, 4,856 tests passed; statements 99.45% (17,600 of 17,696; floor 99%) |
| `npm run test:multi` (after building) | 19 files: 67 passed, 1 skipped (T-D1, full volume: it needs CI's loop-mounted 32 MiB volume) |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats of 1,000 calls per class) |
| `npx tsx test/harness/rc19-self-check.ts` (after building) | 83 passed, 0 failed; nothing left in the OS temp directory, and `~/mcpack-rc19` untouched |
| `npm run check:invisible` | clean |
| Private terms (`grep -c -i -f ~/mcpack-local/private-terms.txt`) | 0 hits in every file in the diff |

The latency harness was not run locally; CI's latency job runs on the phase PR. `README.md` and `docs/docs.md` are untouched, so `cmp` was not needed.
