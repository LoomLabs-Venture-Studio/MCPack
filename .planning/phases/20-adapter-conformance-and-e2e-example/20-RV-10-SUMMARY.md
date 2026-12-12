---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-10
status: complete
board_checkpoint: not triggered (no record shape, rule ID, limit, exit code, order or bound changed)
---
# 20-RV-10 Summary: the shutdown and duty path, from the third review round (R2-2, review finding #2 and #5)

| ID | Finding | Fix |
|---|---|---|
| R2-2 | A drain duty lost or resigned waited for ever on a sink write that never settles (`dutyStopped`, `quiet`), so its slot stayed busy and it never claimed the duty again | `dutyStopped` and `quiet` take an optional `deadline` and answer whether the drain was quiet by then. The drain duty's `work.stop`, for `lost` and `resigned` only, waits until `sinkTimeoutMs` + `durableWaitTimeoutMs`, then releases the duty and logs `DRAIN_WRITE_UNSETTLED_LINE` once (docs/evidence.md, Messages). The shutdown's own stop (`stopped`) still waits without a deadline; step 8 bounds it |
| review finding #2 | `destroy()` could resolve while step 7's `sink.close()` was starting or running, and a failure of it was swallowed | Step 7's close is one tracked promise. If step 7's wait (until start + D) ends first, step 8 waits for it within the journal's bound and logs its failure as that step's. Past the bound a close not yet called is cancelled (never called), and the log says so; one still running is logged as not finished. The signed order holds: the close still follows `quiet` |
| review finding #5 (a) | `closeStore` closed the store before `released` settled, so the late `giveUp` could not read the epoch and left the heartbeat unzeroed (a survivor waited 15 s) | `closeStore` waits for `released` first, within the journal's bound, then closes the store |
| review finding #5 (b) | Step 1's sweep and events stops weren't waited for past a spent bound | Passed to `closeStore` and waited for with `released`, same bound (the compaction stop too, as it is in the same list) |
| review finding #5 (c) | A second concurrent `duties.stop()` or `resign()` returned at once | Both keep the first call's promise; a `resign()` after a stop began shares the stop's |

**Commits** (`fix/20-review3-shutdown`, rebased on `feat/20-conformance-e2e` at 864a1d5): `git log --oneline feat/20-conformance-e2e..HEAD`: for each of R2-2, #2 and #5, a failing test and then its fix (#5: (c) first, then (a) and (b) with the CHANGELOG line and the docs), then this summary.

Each test was seen to fail before its fix: R2-2 ("still waiting" after 5 s); #2 (close unfinished and a hung-write close called after destroy); #5 (heartbeat mtime not 0; destroy resolved before the sweep stop; destroy resolved in 2 ms with a hung stop; `stop()` and `resign()` second call resolved at once).

**Tests:** `test/duties.test.ts` (R2-2 at serve level: two copies, a takeover by stillness, a hung write, the release after the bound, the one line, the claim again; `stop()` and `resign()` twice) and `test/destroy.test.ts` (#2 late close and a failing close, a close never called past the bound, the heartbeat zeroed, the sweep stop awaited, a hung stop bounded). `servedCopies` takes `evidence` and `journal` overrides.

**An existing test changed its meaning.** "D = 0: ... the sink's close is called, not waited for" had a close that never finishes and asserted destroy() in under 1.5 s. A close not finished by start + D is now waited for within the journal's bound (step 8), so destroy() takes the journal's 2 s there. It is still within D plus the journal's bound; the test now asserts that and the logged failure.

**Docs.** `docs/contracts.md` §15.1: step 7's row and paragraph, and the journal's close (first waits for the drain duty's release and the duty stops). `docs/journal.md` step 7's row and the `timeoutMs: 0` line. These are wording additions to v1 §15.1 for the CTO's list.

## Decisions for the CTO

1. **Step 7 is no longer "awaited until start + D at most".** To meet "finish within the bound or never be called after destroy() resolved", step 8 waits for a close that step 7 left. A hung close now costs the journal's bound, where it cost nothing. The worst case, D plus the journal's bound, is unchanged.
2. **The double fault is closed (the CTO's decision).** Step 8 is one deadline: `closeStore` waits for the release and the stops until `closeBy`, then calls the store's `close({ timeoutMs })` with only the time left (`StateStore.close` and `FileStateStore.close` take the optional `timeoutMs`, default the store's own bound). A spent time makes the writer's drain stop waiting for the write lock, fail what is queued and return, as its own bound does. The test holds the journal's write lock elsewhere with a hung sink write: destroy() resolves in D plus the bound (it took twice that before).
3. **A hung checkpoint append is bounded on the lost or resigned path (the CTO's decision).** Its wait ends at the same deadline as the writes: the checkpointer's own timeout is `sinkTimeoutMs` (the 10 s is the startup read's), so the bound is `sinkTimeoutMs` plus the journal's bound. A sibling line, `DRAIN_CHECKPOINT_UNSETTLED_LINE`, says it (the write line's wording would be wrong). The shutdown path stays bounded by step 8.
