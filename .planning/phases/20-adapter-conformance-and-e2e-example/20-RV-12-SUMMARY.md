---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-12
status: complete
board_checkpoint: not triggered (no rule ID or record field added; `record_too_large` is an existing rule ID; the one new thing is a startup limit on two rulebook settings, listed in the CHANGELOG for the board)
---
# 20-RV-12 Summary: plan admission's record-size checks (finding #4 of the second independent review)

| Item | Finding | Fix |
|---|---|---|
| #4a | `admission.openPlans` and `pendingHolds` had no upper bound, and a person's admission record (a list entry for each open plan and pending hold, plus the above-cap and unused-plan instants) could pass 16 KiB at the writer, refused as `plan.store_refused` | Both settings (rulebook-wide and per role) are at most 50 at startup; the record is measured at admission and refused `record_too_large`; the writer's own `record_too_large` for a plan's batch maps to the same rule, as a hold's does |
| #4b | Under the `raw` profile the `plan.unused_burst` record was measured for every plan, though it is written only when a burst applies; it is about 20 bytes larger than the `admitted` record, so a valid plan within 20 bytes of the limit was refused | The burst record is built where it is written, with its arguments if they fit and without them if not; it never refuses a plan |

**Commits** (`fix/20-review3-plans`, from dca5997): `6c66ecc` test and `5f5068d` fix (#4b); `6dcdf50` test and `c72fef6` fix (#4a); the CHANGELOG line; this summary. Each `test` commit was run before its `fix`: #4b 2 failing, #4a 3 failing (writer mapping, user record at admission, the cap).

## #4a: the cap and the measure

**The cap: 50.** Measured with the longest keys a plan can have (`plan/hmac-sha512:<32-character key ID>:<128 hex>`, about 250 bytes an entry with its expiry), a person's record with 50 open plans, 50 holds, 60 unused instants (the burst count plus the entries that can expire at once) and the default above-cap limit is 13.3 KB of 16,384, so the lists the caps don't bound have about 3 KB of room. 64 (the highest value any test used) is 16.9 KB, over; 56 is 14.8 KB, with 1.5 KB of room. The default (32) is 8.7 KB, unchanged. Values used before: tests 1, 2, 10, 32, 64 (rulebook per role, a multi-copy test's `pendingHolds`) and 100 and 1,000 (admission tests that wanted room); the 64s and 100 became 40 and 50, and the 1,000s (the worst-case hold tests) now spread their holds over several people of same-length user keys, so the sizes they sweep byte by byte are unchanged. No example or doc used a value over 50.

**The startup refusal** is `MCPack: config.rulebook.admission.openPlans must be an integer from 0 to 50, but it is number 51. A person's admission record lists each open plan and pending hold and must fit the 16384-byte record limit.` (also for `pendingHolds` and `perRole["x"].…`). Other errors for these settings keep their messages (`must be a safe integer of at least 0`).

**The measure** is after `admit` and before the batch: `recordBytesOf(userKey, result.user)`. Past the limit the declare is denied `record_too_large`, an unused burst counted for it is taken back, and a non-held plan counts in `recordTooLargeAtDecision` (a held plan's, as its hold's, in `recordTooLargeAtHold`). With the caps the lists that can still grow it are the above-cap instants (the above-cap limit is any safe integer) and unused instants.

**The writer's conflict:** a `record_too_large` from `store.commit` for the plan's batch is `record_too_large`, not `plan.store_refused`.

## #4b: why the arguments are dropped, not the plan refused

The `raw` profile promises the arguments on the records that decide a call or a plan (`authorized`, `held`, `denied`, `plan`), "never on records about its outcome". The `admitted` record decides the plan and keeps its arguments, and is still measured and refuses the plan when it doesn't fit. The burst record is an alert beside it, in the same batch under the same decision ID, so its arguments repeat the `admitted` record's; dropping them when they don't fit loses nothing and is what a refusal's record already does (`deny`, `commitDenied`). Measuring it only when a burst applies would have needed a refusal at commit time, after the person's state was read, for a plan the request alone said was fine, and refusing a plan for an alert's size is the worse outcome.

**The boundary, byte by byte** (`bigPlans('raw')`, four tools with ten padded targets and six with nine): a goal of up to 365 characters is approved and the largest approved plan's `admitted` record is exactly 16,384 bytes; 366 or more is refused `record_too_large`; the store refuses nothing. It was 345 (the burst record's 20 extra bytes). A second test makes a burst apply (ten auto-approved plans expire unused) and declares the goal-365 plan: approved, the burst record is written without `args`, and the store refuses nothing.

## Tests

`test/admission.test.ts` (4 new; the raw boundary test moved from 345 to 365; two tests that used 100 and two that used 1,000 use 50) and `test/rulebook.test.ts` (2 new: the cap, and a worst-case record that stays 2.5 KB under the limit). `test/multi-copy/evidence-order.multi.ts`: `pendingHolds` 64 to 50 (the one place outside my files, the minimum change).

## Not done

`docs/` and the README don't state a limit on these two settings; the CTO may want a sentence in the rulebook page (not in this task's files).
