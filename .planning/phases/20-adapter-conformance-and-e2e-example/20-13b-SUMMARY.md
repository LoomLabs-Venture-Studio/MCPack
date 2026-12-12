---
phase: 20-adapter-conformance-and-e2e-example
plan: 13b
status: complete, except the Stripe scenario (not built; a CTO decision is needed)
board_checkpoint: not triggered (the CI job needs no secret; `--upstream stripe` takes only an `sk_test_` or `rk_test_` key and starts nothing; no dependency added)
---
# 20-13b Summary: the walkthrough, the Stripe check, carry 17 and carry 18

CI and the npm scripts now run only the pinned `tsx` (carry 18). The rc19 test server says it stands by only once another copy answers on the socket (carry 17). `docs/walkthrough.md` walks through 20-13a's example step by step; it is in the nav and linked from the README. `npm run example:e2e -- --upstream stripe` takes only a test-mode key, checked before anything starts and never printed. **The Stripe scenario itself isn't built.** Stripe's MCP server no longer has the refund tool the plan assumed (see "The Stripe check" below), so with a valid test key the driver says so, starts nothing and exits 2. The CTO's addition is done too: the example's ledger has its own `canonicalise`, which refuses a lone surrogate as RFC 8785 does.

**Commits** (`plan/20-13b-walkthrough`, rebased on `d800573`, the 20-14c merge):
- `3f2e43d` ci(20-13b): CI and the npm scripts run only the pinned tsx (carry 18);
- `b27a93c` fix(20-13b): the rc19 test server says it stands by only once another copy listens (carry 17);
- `1dcc35b` docs(20-13b): CHANGELOG: the quotaKey rename's bullet below readFileSinkRecords' own sub-bullets;
- `ceb92f6` test(20-13b): the example's Stripe check refuses every key but a test-mode one, before anything starts (fails);
- `0516a50` feat(20-13b): `--upstream stripe` takes only a test-mode key, checked before anything starts (Task 2, D-20-10);
- `f4d872d` docs(20-13b): the walkthrough of the end-to-end example, in the nav and linked from the README (Task 2);
- `5d84fe7` fix(20-13b): the example's ledger canonicalises as RFC 8785 does: renamed canonicalise, a lone surrogate refused;
- `114c5c9` docs(20-13b): the walkthrough checked against the code; ledger.ts's canonicalise named;
- this summary.

## Task 1: CI and tsx (carry 18)

- **Workflows.** Every `npx tsx` is now `npx --no-install tsx`: 5 in `ci.yml`, 2 in `soak.yml` and 2 in `lock-handoff.yml`. Step names are unchanged, the latency steps' included. `grep -rn "npx tsx" .github/workflows` finds nothing.
- **`package.json`.** `harness`, `benchmark`, `perf-bench`, `latency` and `latency:wrap` run `tsx …` (npm puts the pinned copy on `PATH`); `example:e2e` already did.
- **Spawns in `test/`.** The plan's grep found five more places that started `tsx` through `npx`, each changed the same way: `test/latency-gated.test.ts` (LC-3, `--yes` before), `test/latency-durable.test.ts` (two, `--yes` before), `test/harness/rc18-self-check.ts`, and `test/harness/rc19-self-check.ts` (the server command and the client transport). `rc19-server.ts`'s launch line for Claude Desktop is `exec npx --no-install tsx …`. Usage text and comments keep `npx tsx`, as the plan allows. `scripts/` had none.
- **The CI job** `e2e-example` was added by 20-13a, so it isn't added again.

## Carry 17: the standby line

**Cause.** `listener.active` is `false` both while a copy's own claim of the listener duty is still running and once another copy holds the duty. The server's 1 s tick mapped every `false` to `listener standby: another copy holds the listener duty`, so the copy that went on to listen first said it stood by.

**Fix** (`rc19-server.ts`). The tick asks `listenerState()`:
- `active` when `listener.active`;
- `standby` only once the claim has settled, which means one of two things: this copy has listened, or a probe of the deployment's socket found another copy answering while this one wasn't active;
- `starting` otherwise, and the tick prints nothing.

At most one probe runs at a time.

**Test first.** Check A3 of `rc19-self-check.ts` now also requires that the holder never logged a standby line. Before the fix it failed (82 passed, 1 failed): the holder logged `listener standby` 0.25 s before its `listener ACTIVE`. After the fix: 83 passed, 0 failed.

## Task 2: the walkthrough

`docs/walkthrough.md` ("Walkthrough" in the nav, after Documentation) covers:
- how to run the example (`npm ci`, `npm run build`, `npm run example:e2e`, `-- --keep`; TMPDIR on a local disk; POSIX only);
- its three processes;
- every step's output line, from a real run, and what it shows;
- the three deliberate breaks, each exit 1;
- the files and their tests;
- the helpers to adapt it with: `mcpack manifest pins`, `mcpack keys init`, `listener.whenActive()`, `createApproverClient({ journal })` and `mcpack-approve`, `await handle.destroy()`, `readFileSinkRecords` and `verifyEvidenceChain`, and `mcpack journal verify`;
- what it doesn't show: HTTP (D-20-09), several copies, and a payment system;
- the Stripe check.

It describes the example as 20-13a built it, per the CTO:
- A repeated decision by the same approver answers the hold's status; a contrary one gets `already_decided`.
- Check-back records are tied to the hold by count and order.
- The run's `authorized` record is the next evidence record after its `approval`, with the same statement digest.
- The `legacy` handshake gets one sentence: MCPack handles two copies anyway, through the shared journal.
- SIGTERM is handled like the end of stdin.

The second docs commit checked every claim against the code: `mcpack manifest pins --upstream counting -- node examples/e2e/counting-upstream.mjs` and `mcpack manifest hash` were run as printed, and `MCPACK_E2E_FAULT=bogus` exits 2.

The README's "Read more" list links the walkthrough first, by absolute GitHub URL, and `docs/docs.md` is the copy again. mkdocs isn't installed here; a script resolved every relative anchor in the page against its target's headings (9 links, all found).

The CHANGELOG's example entry gains three sub-bullets: the walkthrough, `--upstream stripe`, and the pinned `tsx` in the npm scripts and CI.

## The Stripe check

**What's built.** `examples/e2e/stripe.ts` has `stripeKeyProblem`. It accepts `STRIPE_SECRET_KEY` only when it matches `^(?:sk|rk)_test_[A-Za-z0-9]+$`, and its reasons never contain the key. `run.ts` parses `--keep` and `--upstream counting|stripe` with `node:util`'s `parseArgs`; an unknown option or upstream prints the usage and exits 2.

With `--upstream stripe` the driver exits 2 before it makes a run directory or starts any process. It prints the key's problem, or, for a test-mode key, that the scenario isn't in this release. `test/e2e-stripe.test.ts` has 15 cases:
- `stripeKeyProblem` on test keys, on live, publishable, malformed and padded keys, and on empty and missing ones;
- the spawned driver with a live secret key, a live restricted key, an empty key and no key: each exits 2 with the refusal, leaves no `mcpack-e2e-*` directory, and never prints the key (a marker in every made-up key never appears).

The keys are made up and no real key was used. They are built at run time from parts (`fake('sk', 'live')`, with the obviously fake body `NOTAREALKEY` padded with zeros), so no commit holds a key-shaped literal. The first version had full-length literals, and GitHub's push protection blocked its merge; the branch was rebuilt from `d800573` without them (see Deviations).

**Why the scenario isn't built** (research §3.5 and D-20-10 assumed a refund tool with `/amount` and `/payment_intent` arguments). Checked on 2026-12-11:
- `@stripe/mcp` 0.3.1 relays to Stripe's hosted MCP server, whose tools are now general: `stripe_api_search`, `stripe_api_details`, `stripe_api_read`, `stripe_api_write`, `get_stripe_account_info` and others.
- A refund is `stripe_api_write` with an operation ID and free-form `parameters`. A rulebook `measure` must be a JSON Pointer the tool's input schema declares, so it can't read the amount, and a threshold hold can't be written.
- Stripe can hold refunds made through its MCP server for its own approval, and for agent keys it does by default. The scenario would stall on Stripe's step, not on MCPack's.
- From 2027-01-11, Stripe's docs say, its MCP server accepts only agent API keys and OAuth. Agent keys are still `sk_`/`rk_` keys, so the key rule holds.

The README already records Stripe's current tool surface.

## The ledger's `canonicalise` (CTO addition)

`examples/e2e/ledger.ts`'s own `canonicalJson` escaped a lone UTF-16 surrogate (`\udXXX`) where RFC 8785 and core's `canonicalise` refuse one. It is now `canonicalise`. A string value or an object name with a lone surrogate (`/\p{Cs}/u`, core's own check) throws a `TypeError`, and a valid pair is kept. Its comment says it is the example's own JCS implementation, kept free of dependencies on purpose.

One new case in `test/e2e-ledger.test.ts` covers a lone high, a lone low, a reversed pair, one in a nested array and one in a name, plus a valid pair kept. It failed before the change. After it: the example passes 26 of 26 checks, and `deliver-twice`, `drop-evidence` and a one-byte manifest edit each still exit 1.

## Files outside `files_modified`, and why

- `CHANGELOG.md`:
  - the `quotaKey` bullet moved below `readFileSinkRecords`' four sub-bullets, a pure reorder in its own commit, per the CTO;
  - the example entry's three new sub-bullets.
- `test/e2e-stripe.test.ts`: the key rule's tests, written first.
- `test/latency-gated.test.ts`, `test/latency-durable.test.ts`, `test/harness/rc18-self-check.ts` and `test/harness/rc19-self-check.ts`: the `npx` spawns Task 1 step 2 asks to change. `rc19-self-check.ts` also carries carry 17's A3 check.
- `examples/e2e/ledger.ts` and `test/e2e-ledger.test.ts`: the CTO's addition.

## Gates

Node 22.23.3, WSL 2, 2026-12-11. The full chain ran at `4557b4b` on `d800573` (load average 0.2 at the start, 2.9 at the end). That was the history before the rebuild, whose tree differs from the rebuilt one only in `test/e2e-stripe.test.ts`. On the rebuilt history, at `114c5c9`'s tree, the following were run again, all as expected: typecheck, typecheck:test and build (exit 0); `test/e2e-stripe.test.ts` and `test/e2e-ledger.test.ts` (27 tests passed); `npm run example:e2e` (26 of 26); the three breaks (exit 1 each); and `check:invisible` (652 files clean).

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `cmp README.md docs/docs.md` | Exit 0 |
| `npm run check:invisible` | Exit 0: 651 files clean |
| Task 1 verify (no `npx tsx` in workflows; build; `ph2-timing --quick`; `rc19-self-check`; `example:e2e`) | Exit 0: PH-2 PASS (200 calls per class per repeat, 3 repeats); rc19 83 passed, 0 failed; the example passes all 26 checks in 1.2 s |
| Task 2 verify (`cmp`; `check:invisible`; `typecheck:test`; `examples-guard`; a live key and an empty key refused) | Exit 0: `examples-guard` 9 tests; both refused with exit 2 and the refusal text, no run directory left |
| `rc18-self-check` (its spawn changed) | Exit 0: 90 passed, 0 failed |
| The three breaks (after the ledger change) | Exit 1 each: `deliver-twice` after 19 passing checks, `drop-evidence` after 22, the manifest edit after 2 (the gate refuses the hash) |
| `npm run test:coverage` | Exit 0: 109 files, 4,983 tests; statements 99.45% (floor 99%), branches 98%, functions 98.8%, lines 99.76% (nothing in `src/` changed) |
| `npm run test:multi` (after the build; nothing in `src/` changed here, run anyway) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npm audit --omit=dev` | 0 vulnerabilities |
| Private terms (`grep -c -i -f`) on all 20 files in the diff, this summary included | 0 hits each |

**Latency** was not run locally (engineer rules); nothing on the call path changed. The CTO checks CI's latency job after the merge.

**CI run times** for `e2e-example` on `ubuntu-24.04` and `macos-15`: not known, since nothing is pushed. They first show on the phase PR.

## Deviations

1. **The Stripe scenario isn't built** (D-20-10; the plan's Task 2 step 3 and its `done`, "an operator can repeat it against Stripe's test mode"). The key rule, the refusals and the runbook section are done. See "For the CTO".
2. **The CI job** isn't added here: 20-13a added it, per the CTO. Its acceptance on PR #9 is still open.
3. **Task 1 is two commits**, one per carry: the `tsx` change (carry 18) and the standby line (carry 17), one logical change each.
4. **Task 2 is four commits:** the failing test, the key check, the walkthrough, and the walkthrough's check against the code.
5. **The walkthrough describes what the example does** where the plan's wording differs (AR 6, check-backs, the record order in place of "same batch", the `legacy` handshake, SIGTERM).
6. **The branch was rebuilt from `d800573`.** GitHub's push protection flagged the test's full-length made-up keys, so the test commit was amended to build them at run time, `0516a50`'s conflict on the same lines was resolved, and the rest was cherry-picked unchanged. `git log -p d800573..HEAD | grep -E '([sprk]k|whsec)_(test|live)_[A-Za-z0-9]{6,}|sk_[A-Za-z0-9]{20,}'` prints nothing.
7. **Additions:**
   - `--upstream counting` (the default, named);
   - a usage line and exit 2 for an unknown option;
   - the CTO's `canonicalise` change.

## For the CTO

- **The Stripe scenario needs a decision.** The proposed redesign, for a later plan:
  - hold `stripe_api_write` with `hold.when: [{ id: 'refund', arg: '/stripe_api_operation_id', op: 'eq', value: 'PostRefunds' }]`;
  - `denyIf` on `/livemode` equal to `true`;
  - a plan with `max_calls` only, since no measure is possible;
  - count refunds over Stripe's REST API with `fetch`;
  - run it in a sandbox without Stripe's default refund approval, or over OAuth;
  - the board runs it with its own test key.

  The arguments `stripe_api_write` takes come from public third-party copies of its schema and need checking against a live `tools/list` first. Alternatively, D-20-10 could be closed as "key gate only".
- **It checks only the gate's at-most-once**, as the plan says: `@stripe/mcp` passes requests through as they are and doesn't give MCPack's idempotency key to Stripe.
- **`canonicalise` in `ledger.ts`** still treats any non-array object as a record (a `Date` or a `Map` gives `{}`). The example's arguments never contain one, so it is left as it is; a copy used on other data should refuse non-plain objects as core does.
