---
phase: 20-adapter-conformance-and-e2e-example
plan: RV-9
status: complete
board_checkpoint: not triggered (nothing in src/ changed; no signed text, check ID, level, limit, record shape or exit code changed; no dependency added)
---
# 20-RV-9 Summary: the example's evidence-before-acting claim, its `_meta` values, the guard, the CI steps and stderr

Five findings from the second independent review of the end-to-end example. Everything is in `examples/`, the example's tests, CI and `docs/walkthrough.md`; nothing in `src/` changed. For each item, the hole was shown first (a run or a CI step that passed), then the fix, then the same break exits 1.

**Commits** (`fix/20-review3-example`, rebased on `feat/20-conformance-e2e` at `dfb08be`):
- `d836a27` fix(20-RV-9): the evidence-before-acting check says what it observes (R2-4);
- `6e8313d` fix(20-RV-9): the run's `_meta` values must have MCPack's formats; a `fresh-run-key` self-test (R2-5);
- `c4b1590` fix(20-RV-9): the examples guard reads files without an extension (R2-7);
- `bc85b82` ci(20-RV-9): each e2e fault step must also find the fault's own `FAIL` line and its detail (R2-8);
- `8b8fd87` fix(20-RV-9): the gate waits for stderr to drain before every exit (R2-10);
- this summary.

## R2-4: evidence before acting is a race

- **Finding confirmed by reading, not changed in behaviour.** The upstream `stat`s the journal file when the call arrives. Bytes in the page cache read the same as fsynced ones, and a record that lands during the dispatch round trip is counted, so a gate that dispatched before its `fsync` could pass on some runs (the reviewer saw 2 of 5). The check cannot be made deterministic from outside the gate, so the claim was narrowed.
- **Fix.** The check line, the code comment, the upstream's header and `docs/walkthrough.md` now say: the `authorized` record was written to the journal file before the call reached the upstream ("written, not shown to be fsynced"). "Durably" is gone. The walkthrough says plainly what it does not show.
- **The `evidence-after-delivery` fault** fails 10 of 10 runs (`delivery 3 (issue_refund): when it arrived the journal held evidence through evidenceSeq 6, but its authorized record is evidenceSeq 11 and its completed record 12`). It is deterministic by design: it uses the size from the previous delivery, so no race is involved. Nothing to change.
- **A deterministic check of "not durable before acting", using only the public API?** Not found, and not built. Once `write()` returns, a record is in the page cache, and every reader on the machine sees it, `kill -9` included; only a power loss or a lost `fsync` tells them apart. What would work is an interposer under the gate: the project's `fsync` shim (the one `journal-multi` already uses for its EIO test) given a delay or a flag file, so the gate's `fsync` blocks while the upstream is called. With the delay in place, a gate that dispatched early would deliver before the record was durable, and the upstream's `stat` would then find the journal short on every run, not on some. That is Linux-only, native, and outside the example's public-API rule; it belongs in the journal's own suites.

## R2-5: the `_meta` values were never checked

- **Hole.** A temporary patch of the built `dist/backend.js`, sending `'idk-' + Math.random()…` as the idempotency key: `npm run example:e2e` exited 0.
- **Formats read from `src/`** (the review's `mcpack-idk1-` is the formatter for direct operations; a run on approval sends the hold's own key):
  - `mcpack/execution-id`: `exe_` plus 128 random bits in base64url, 22 characters (`src/approvals/run.ts`);
  - `mcpack/idempotency-key`: `mcpack-idk2-` plus 128 random bits in base64url, 22 characters, chosen once when the hold is admitted and stored with it (`src/holds/admit.ts`; the run sends `stored.idempotencyKey`, `src/approvals/run.ts`).
- **Fix.** `checkDelivery` requires both formats, after the check that the caller's own values weren't passed on. `test/e2e-ledger.test.ts` has a case for each wrong shape (`mcpack-idk1-`, 21 and 23 characters, a UUID, `exe_1`, another prefix), written first and seen to fail. The same patch now exits 1: `carried a mcpack/idempotency-key that isn't in MCPack's format (/^mcpack-idk2-[A-Za-z0-9_-]{22}$/): "idk-qm9gtn1h8e"`.
- **Sameness across attempts is not checked, and can't be here.** The run has one attempt, so a gate sending a fresh key per attempt is indistinguishable from one that sends the stored key: the upstream sees one key either way. Two attempts need a dead-letter re-dispatch (an operator action with its own setup), which this example doesn't do. The key is stored with the hold, so the code does send one value per hold; the walkthrough says the example checks the format but not the sameness.
- **No tie to the hold's view or evidence.** The execution ID is not in the hold's public view, and not in a normal run's evidence records: `executionId` appears only in dead-letter actions (`ApprovalEvidence`, `SignedAction`), and the idempotency key is not in any record. Nothing to tie to without a change in `src/`.
- **New self-test `fresh-run-key`** (the upstream records a random UUID in place of the run's idempotency key), with its CI step and its walkthrough row. It shows the format check can fail; it is not a model of the across-attempts bug.
- The PASS line no longer says "MCPack's values": it names the two formats.

## R2-7: the guard skipped extensionless files

- **Hole.** `examples/e2e/probe` containing `import '../../src/index.js';`: the guard's 11 tests passed.
- **Fix.** `isScanned(name)`: a source extension, or none (`extname(name) === ''`), parsed as JavaScript (Node runs an extensionless file as an ES module under `"type": "module"`). A new self-check covers the names and the parsing; the header says so. With the probe present the guard test failed (`examples/e2e/probe:1 import '../../src/index.js': a relative path outside examples/`); the probe was removed.

## R2-8: CI fault steps asserted only exit 1

- **Hole.** `examples/e2e/manifest.json` with one byte changed (`"calls": 5` to `6`): the gate refuses to start and the run exits 1, so the old `deliver-twice` and `torn-journal-tail` steps passed though their faults never ran. (Run through the steps' own scripts under `bash -e`.)
- **Fix.** Each step writes the run to a log, prints it, requires exit 1, then `grep -qF`s the fault's own `FAIL  <role>  <check>` prefix and one detail text from the log (two greps each, eleven faults). `test/e2e-faults.test.ts` requires that shape: the log, exit 1, a grep of a `FAIL` line and at least two greps. It failed on the old steps first. The same manifest edit now fails both steps (`BAD`), and all eleven steps pass on a good tree.
- The expected strings avoid apostrophes (they sit in single-quoted shell strings).

## R2-10: piped stderr on macOS

- **Cannot be reproduced on Linux** (a pipe is synchronous here), so the hole was shown with a temporary stand-in: `process.stderr.write` made asynchronous (50 ms timer) and an `MCPack: …` line written just before the exit. `PASS gate exited with code 0; no MCPack: line` and exit 0: the line was lost.
- **Fix.** `drainStderr()` writes an empty chunk and waits for its callback (a write completes after the writes before it); `say` uses it, and every exit (`stop`, usage, a failed start) waits for it first. The same stand-in on the fixed gate: `FAIL gate exited with code 0; no MCPack: line …` with the line captured, exit 1. The stand-in was reverted; the real gate passes three runs in a row.
- Startup's two exits call `drainStderr()` and `process.exit` inline: a helper returning `Promise<never>` doesn't tell the compiler that `gate` is assigned.

## Gates

Node 22.23.3, WSL 2, 2026-12-11, on `dfb08be`.

| Step | Result |
|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | Exit 0 |
| `npm run example:e2e` three times | Exit 0 each: all 30 checks (1.8, 2.4, 2.5 s) |
| Every fault through the CI steps' own scripts (`bash -e`) | All 11 pass; `bogus` exits 2 |
| `examples-guard`, `e2e-ledger`, `e2e-faults`, `e2e-manifest`, `e2e-stripe`, `contracts` | 6 files, 197 tests pass |
| `npm run check:invisible` | 695 files clean |
| `cmp README.md docs/docs.md` | Identical (neither changed) |
| Secret-shape scan; private terms on the 10 files in the diff | Nothing printed; 0 hits each |

The full coverage run and `test:multi` were not run: nothing in `src/` changed, and the test changes are in the example's own files. Latency wasn't run (engineer rules).

## Deviations

1. `docs/walkthrough.md` (not named in the brief beyond R2-4) gained the `fresh-run-key` row and the sentence on CI's `FAIL`-line check.
2. The upstream (`counting-upstream.mjs`) gained the `fresh-run-key` fault (R2-5).
3. R2-8's commit is `ci(…)`, by the repository's type convention.

## For the CTO

- Sameness of the idempotency key across attempts, and a tie of the execution ID to a record, need either a re-dispatch in the example or a change in `src/` (the execution ID in the hold's view or a record). Neither was done.
