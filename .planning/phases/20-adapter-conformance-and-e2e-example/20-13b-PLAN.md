---
phase: 20-adapter-conformance-and-e2e-example
plan: 13b
type: execute
wave: 4
depends_on: [20-13a]
files_modified:
  - .github/workflows/ci.yml
  - .github/workflows/soak.yml
  - .github/workflows/lock-handoff.yml
  - package.json
  - examples/e2e/run.ts
  - examples/e2e/stripe.ts
  - docs/walkthrough.md
  - mkdocs.yml
  - README.md
  - docs/docs.md
  - test/harness/rc19-server.ts
autonomous: true
board_checkpoint: "Stop if the CI job needs a secret, if the Stripe scenario would accept anything but a test-mode key, if a dependency other than tsx would be added, or if CI's latency job fails past a ceiling after the merge."
requirements:
  - REQ-v2-e2e-example
must_haves:
  truths:
    - "A new e2e-example CI job runs npm ci, npm run build and npm run example:e2e on ubuntu-24.04 and macos-15 (Q10)"
    - "Every CI step that ran npx tsx runs npx --no-install tsx, and package.json scripts run the pinned tsx (Q10; D-20-23 (8)); carry 18 closed"
    - "docs/walkthrough.md walks through the example; it is in the mkdocs nav and linked from the README, and cmp README.md docs/docs.md still passes"
    - "The Stripe check stays manual: run.ts --upstream stripe refuses any key but sk_test_ or rk_test_, with a runbook (D-20-10)"
    - "The rc19 test server no longer prints 'another copy holds the listener duty' while its own claim is still running (carry 17)"
---

<objective>
SC2 "in CI", the docs a reader follows, and the leftovers of D-20-08 to D-20-10: the CI job (Q10), the walkthrough, the Stripe runbook, carry 17 and carry 18. Builds on 20-13a's example.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-08 to D-20-10; Q10; D-20-23 (8))
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§3.5: platforms, CI, Stripe)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-13a-SUMMARY.md
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-PHASE-GATE.md (carry 17, 18)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `ci(20-13b): ...` / `docs(20-13b): ...` / `feat(20-13b): ...`.

**Timeouts.** The CI job gets `timeout-minutes: 10`.

**Test first.** Not applicable to the CI and docs changes. Write the Stripe key check's refusal runs (Task 2's verify) before the scenario.

**Latency.** The `latency` job's steps change only from `npx tsx` to `npx --no-install tsx`. After the merge, CI's `latency` job on PR #9 must pass these steps:
- "Latency, gated and ungated (fails past the CI ceilings, 150 ms with a plan, 50 ms without)";
- "Latency, durable through the file store, with the two-copy cell".

Don't run the latency harness locally.

**Merge order.** `package.json`: after 20-13a. `mkdocs.yml`: before 20-15a and 20-15b (each adds a nav entry). `README.md` and `docs/docs.md`: before 20-15b. Rebase on 20-13a.

**After the push.** Check every CI job's result (`gh pr checks` on PR #9), not only local gates; separate expected red from unexpected red.
</context>

<tasks>

<task type="auto">
  <name>Task 1: CI and tsx</name>
  <files>.github/workflows/ci.yml, .github/workflows/soak.yml, .github/workflows/lock-handoff.yml, package.json, test/harness/rc19-server.ts</files>
  <read_first>
    - `.github/workflows/ci.yml` (every job; `npx tsx` at :117, :123, :168, :171, :229), `soak.yml:38`, `:41`, `lock-handoff.yml:74`, `:76`
    - `package.json` scripts (`harness`, `benchmark`, `perf-bench`, `latency`, `latency:wrap`)
    - `test/harness/rc19-server.ts:900-925` (the listener line, carry 17)
  </read_first>
  <action>
    1. A new job `e2e-example` in `ci.yml`, a matrix of `ubuntu-24.04` and `macos-15`, Node 22.13.0: `npm ci`, `npm run build`, `npm run example:e2e`. `timeout-minutes: 10`. No secrets.
    2. Every `npx tsx` in the three workflows becomes `npx --no-install tsx`. The `package.json` scripts run `tsx` directly (npm puts the pinned one on `PATH`). Grep `test/` and `scripts/` for code that spawns `npx tsx` and change it the same way; usage text in comments may stay.
    3. **Carry 17.** In `rc19-server.ts`, print the standby line only once this copy's claim has settled and another copy holds the duty; while its own claim is running, print nothing (or a "claiming" line).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && ! grep -rn "npx tsx" .github/workflows && npm run build && npx --no-install tsx test/harness/ph2-timing.ts --quick && npx --no-install tsx test/harness/rc19-self-check.ts && npm run example:e2e</automated>
  </verify>
  <acceptance_criteria>
    - No workflow step runs `npx tsx` without `--no-install`.
    - The rc19 self-check passes, and its output has no standby line before the claim settles.
    - On PR #9, `e2e-example` is green on both runners, and every other job is as before.
  </acceptance_criteria>
  <done>SC2 runs in CI on Linux and macOS; CI runs only the pinned tsx.</done>
</task>

<task type="auto">
  <name>Task 2: The walkthrough and the Stripe runbook</name>
  <files>docs/walkthrough.md, mkdocs.yml, README.md, docs/docs.md, examples/e2e/run.ts, examples/e2e/stripe.ts</files>
  <read_first>
    - Research §3.5 "Stripe" (the scenario, the key check, `@stripe/mcp` 0.3.1, `env: ['STRIPE_SECRET_KEY', 'HOME']`, counting refunds on a test PaymentIntent)
    - `test/harness/stripe-harness.ts:170-180` (the pinned `@stripe/mcp` version)
    - `mkdocs.yml:52-` (the nav); the README's docs links (absolute GitHub URLs, because `docs/docs.md` is a copy)
  </read_first>
  <action>
    1. **`docs/walkthrough.md`** ("Walkthrough" in the nav): what the example shows, how to run it (`npm ci`, `npm run build`, `npm run example:e2e`), each step's output and what it proves, the files, and how to adapt it (the helpers: `manifest pins`, `keys init`, `readFileSinkRecords`, `createApproverClient({ journal })`, `whenActive`, `await handle.destroy()`). It says HTTP isn't shown (D-20-09) and why.
    2. A README link to the walkthrough (an absolute GitHub URL, as the other links); copy README to `docs/docs.md` so `cmp` passes.
    3. **Stripe** (D-20-10): `run.ts --upstream stripe` loads the scenario from `stripe.ts`: the upstream entry for `@stripe/mcp` at the harness's pinned version, `env: ['STRIPE_SECRET_KEY', 'HOME']`, a manifest generated at run time with `mcpack manifest pins`, the plan, the held refund, and counting by listing refunds on a test PaymentIntent created with `fetch`. It refuses unless `STRIPE_SECRET_KEY` starts with `sk_test_` or `rk_test_`, before anything starts, and never prints the key. It is never run in CI. The runbook (a section of the walkthrough) says it checks the gate's at-most-once only, because `@stripe/mcp` doesn't pass MCPack's idempotency key to Stripe.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && cmp README.md docs/docs.md && npm run check:invisible && npm run typecheck:test && npx vitest run test/examples-guard.test.ts && ! STRIPE_SECRET_KEY=sk_live_x npx --no-install tsx examples/e2e/run.ts --upstream stripe && ! STRIPE_SECRET_KEY= npx --no-install tsx examples/e2e/run.ts --upstream stripe</automated>
  </verify>
  <acceptance_criteria>
    - `cmp README.md docs/docs.md` passes; the nav has "Walkthrough".
    - A live key, an empty key and no key are each refused with exit non-zero before any process starts; the key isn't in the output.
    - The guard test still passes over `examples/`.
  </acceptance_criteria>
  <done>A reader can follow the flow, and an operator can repeat it against Stripe's test mode.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-13b-01 | Info disclosure | A Stripe key in logs, or a live key used | mitigate | Test-mode prefixes only, refused before start; never printed; never in CI |
| T-20-13b-02 | Tampering | CI fetches a different tsx than the lock pins | mitigate | `npx --no-install tsx` |
</threat_model>

<success_criteria>
SC2: "The end-to-end example passes in CI." Carry 17 and 18 are closed.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-13b-SUMMARY.md`, with the CI job's run times on both runners.
</output>
