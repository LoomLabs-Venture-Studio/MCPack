---
phase: 20-adapter-conformance-and-e2e-example
plan: 13a
type: execute
wave: 4
depends_on: [20-08, 20-09b, 20-11a, 20-11b, 20-12a, 20-12b]
files_modified:
  - examples/e2e/counting-upstream.mjs
  - examples/e2e/manifest.json
  - examples/e2e/gate.ts
  - examples/e2e/run.ts
  - examples/e2e/ledger.ts
  - examples/approval-webhook-connector.ts
  - package.json
  - package-lock.json
  - tsconfig.test.json
  - vitest.config.ts
  - test/examples-guard.test.ts
  - test/e2e-ledger.test.ts
  - test/e2e-manifest.test.ts
autonomous: true
board_checkpoint: "Stop if SC2 can't be shown exactly as written on the public API alone, if any dependency other than the approved exact tsx pin would be added, or if the example needs an internal import."
requirements:
  - REQ-v2-e2e-example
must_haves:
  truths:
    - "npm run example:e2e (after npm run build) shows SC2 exactly: a plan is declared, an over-limit call is held, approved through the approver API, run by the gate exactly once (one delivery at the counting upstream), returned to the agent's check-back, and the evidence chain verifies"
    - "The example is proxy mode with a separate counting upstream started with process.execPath; the ledger records every delivery's exact arguments and _meta (D-20-08)"
    - "stdio with a static principal (role agent); the developer approver (role finance); approval through createApproverClient({ journal }) from the driver's process"
    - "A checked-in manifest with its hash as a literal; the auditor runs verifyEvidenceChain over readFileSinkRecords and mcpack journal verify, with the sink caught up to the journal after await handle.destroy()"
    - "examples/** imports only node:*, @modelcontextprotocol/* and the package entries (@llvs/mcpack, @llvs/mcpack/conformance), enforced by a guard test in npm test (D-20-08)"
    - "tsx is pinned as an exact dev dependency (Q10, approved); no other dependency is added"
---

<objective>
SC2's example, on the public API only (D-20-08; research §3). Every rough edge of research §3.3 that Phase 20 fixes is used here as built: `await handle.destroy()` (A, 20-11a), `mcpack manifest pins` (B, 20-12a), `mcpack keys init` (C, 20-12b), `readFileSinkRecords` (E, 20-12b), `createApproverClient({ journal })` (G, 20-11b) and `whenActive` (H, 20-11b). Builds the signed draft (f011bf3) §4 (the evidence order the auditor checks) and §5.

The outline's 20-13 is split here (the example and its tests) and 20-13b (the walkthrough, the CI job, the `npx --no-install tsx` change, the Stripe runbook and carry 17).

**Size.** Five small example files, two config files and three tests: above the usual count, but one unit that runs end to end. The package.json and lock changes are the tsx pin and one script.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (D-20-08, D-20-09; Q10)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-RESEARCH.md (§3: the mode, the configuration, how the run is driven, platforms)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§4.1, §5)
@docs/approvals.md (`developerApprover`, the approver client)
@docs/proxy.md, @docs/manifest.md, @docs/journal.md, @docs/evidence.md

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-13a): ...` / `test(20-13a): ...`.

**Timeouts.** The example's own waits (the check-back poll, the listener) use generous bounds (60 s overall) and poll on the steady clock. Only the ledger self-test is fast.

**Test first.** The ledger checker's self-test (a duplicated delivery fails it) and the guard test (an internal import fails it) are written and seen to fail before the example.

**Latency.** Nothing in `src/` changes.

**Merge order.** `package.json` and `package-lock.json`: after 20-05b (the `exports` change), before 20-13b. Rebase on the phase branch after every wave-3 plan has merged.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The guard, the ledger and the tsx pin</name>
  <files>package.json, package-lock.json, tsconfig.test.json, vitest.config.ts, examples/approval-webhook-connector.ts, examples/e2e/ledger.ts, test/examples-guard.test.ts, test/e2e-ledger.test.ts</files>
  <read_first>
    - D-20-08; Q10 (`20-CONTEXT.md` "Board answers")
    - `examples/approval-webhook-connector.ts:24-30` (imports `../src/index.js` today) and `test/approval-connector.test.ts:34` (imports the example in process)
    - `tsconfig.test.json` (typechecks `examples/`), `vitest.config.ts`
    - `test/guards.test.ts` (how sources are read with the TypeScript compiler)
  </read_first>
  <action>
    1. **tsx.** Add `tsx` to `devDependencies` at an exact version (no `^`), the current release; `npm install` updates the lock. Add `"example:e2e": "tsx examples/e2e/run.ts"`.
    2. **The guard** (`test/examples-guard.test.ts`): parse every `.ts`, `.mts` and `.mjs` file under `examples/` and allow only `node:*`, `@modelcontextprotocol/*`, `@llvs/mcpack` and `@llvs/mcpack/conformance`, plus relative imports that stay inside `examples/`. Static imports, dynamic `import()` with a literal, and `export … from` all count. A fixture with `../src/index.js` must fail it.
    3. **The connector example** moves to `@llvs/mcpack`. So its unit test still runs against `src/` (and coverage still counts it), add exact Vitest aliases, `{ find: /^@llvs\/mcpack$/, replacement: <src/index.ts> }` and `{ find: /^@llvs\/mcpack\/conformance$/, replacement: <src/conformance/index.ts> }` (a prefix alias would turn `@llvs/mcpack/conformance` into `src/index.ts/conformance`, plan check m3), and the same two entries in `tsconfig.test.json` `paths`, so `npm run typecheck:test` passes on a clean checkout before `npm run build` (CI's order). The e2e example, run by `tsx` outside Vitest, resolves the package to `dist/` (D-20-08). If an alias can't be made to work, stop and report to the CTO.
    4. **The ledger** (`examples/e2e/ledger.ts`): read the counting upstream's JSONL ledger and check one delivery. It exports a function the driver and the self-test both use: exactly one delivery for a given invoice, its `arguments` byte-equal to the canonical form the agent sent, its `_meta` holding exactly `mcpack/idempotency-key` and `mcpack/execution-id`; a direct (unheld) call's delivery has no `_meta`.
    5. **The self-test** (`test/e2e-ledger.test.ts`): a good ledger passes; a duplicated delivery, a missing one, an extra `_meta` key and changed arguments each fail.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm ci && npm run typecheck && npm run typecheck:test && npx vitest run test/examples-guard.test.ts test/e2e-ledger.test.ts test/approval-connector.test.ts && npm audit --omit=dev</automated>
  </verify>
  <acceptance_criteria>
    - `package.json` shows `tsx` at an exact version; no other dependency changes (`git diff package.json`).
    - The guard passes on `examples/` and fails on the fixture; the ledger self-test passes; `test/approval-connector.test.ts` passes unchanged.
    - `npm run typecheck:test` passes without a prior build.
  </acceptance_criteria>
  <done>The example's rules are enforced before it exists.</done>
</task>

<task type="auto">
  <name>Task 2: The example</name>
  <files>examples/e2e/counting-upstream.mjs, examples/e2e/manifest.json, examples/e2e/gate.ts, examples/e2e/run.ts, test/e2e-manifest.test.ts</files>
  <read_first>
    - Research §3.2–§3.5 (the rulebook, the run, the evidence checks)
    - `test/support/proxy-sdk-upstream.mjs` (the base for the counting upstream)
    - `test/harness/rc19-self-check.ts` run A (the same flow with internals; read it for the checks, not the imports)
    - The 20-11a, 20-11b, 20-12a and 20-12b summaries (the helpers as built)
  </read_first>
  <action>
    1. **`counting-upstream.mjs`**: an SDK 2.x stdio server with `lookup_invoice` and `issue_refund`. Every `tools/call` it receives is appended, before it answers, to the ledger file given by `--ledger=<file>`: the tool name, the exact `arguments` and `_meta` as received.
    2. **`manifest.json`**: the rulebook as research §3.3 describes (`issue_refund` needs a plan, measure `/amount` in cents, target `/invoice_id`, held for `finance` at 10,000; `lookup_invoice` needs no plan; `planCaps['*']` approves the agent's plan), the tool pins generated with `mcpack manifest pins --upstream counting -- node examples/e2e/counting-upstream.mjs`, and a deployment ID.
    3. **`gate.ts`**: `createMCPackProxy` with that manifest (its hash as a literal), roles `agent` and `finance`, the upstream started with `process.execPath`, `fileKeyProvider` over a key file in the run's temp directory, `journal.dir` in it (the default file sink), a static principal with role `agent` on stdio, `developerApprover` with role `finance`, and `createApproverListener()`. It writes one line to stderr when `await listener.whenActive()` resolves. On stdin's end, it `await`s `handle.destroy()` and exits.
    4. **`run.ts`**, three roles in one process; native Windows refuses with a pointer to WSL:
       - **setup:** a temp directory; `mcpack keys init` run as `process.execPath` on the package's own `bin` (never `npx mcpack`, which would fetch 1.1.1 from npm);
       - **agent** (SDK `Client` over `StdioClientTransport`, which starts `gate.ts` under `tsx`): `tools/list` gives the three standard tools; `search_tools`; an `issue_refund` without a plan gets the plan-required refusal; `declare_intent`; a 2,500-cent refund runs; a 25,000-cent refund is held (`{ status: 'held', hold_id }`, ledger unchanged); an early check-back is still held;
       - **approver:** after the gate's ready line, `createApproverClient({ journal, token })` with the developer approver's token: `listHolds({ status: 'pending' })`, `getHold`, `decide(approve, statementDigest)` → `executing`; a second `decide` → `already_decided`;
       - **exactly once:** the agent polls the check-back until the stored result returns, then repeats it directly and through `call_tool`; the ledger checker passes for the held invoice and for the direct call;
       - **auditor:** the agent closes; the gate's `destroy()` finishes; `readFileSinkRecords` and `verifyEvidenceChain` (SHA-384, key IDs from the key file); the records include `plan`, `held` with `hold.threshold`, `denied` with `hold.check_back`, `approval` with `approverKind: 'static'` and `selfApproval: false` before `authorized` (§4.1), and `completed` with the `holdId`; then `mcpack journal verify --json --checkpoints` shows no damage, no divergence, and the sink's last `evidenceSeq` equal to the journal's.
       - It prints one line per step and exits 0 only if every check passed.
    5. **`test/e2e-manifest.test.ts`** (in `npm test`): the checked-in pins equal `manifestToolPins` of the counting upstream's tools, and the hash literal in `gate.ts` equals `manifest hash` of `manifest.json`, so a drift fails `npm test`, not only the example.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck:test && npm run build && npm run example:e2e && npx vitest run test/e2e-manifest.test.ts test/examples-guard.test.ts && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - `npm run example:e2e` exits 0 three times in a row on Linux, each in under 60 s; the output shows every SC2 step.
    - Breaking each property makes it exit non-zero: the upstream delivering the held call twice (an environment flag in the counting upstream), a manifest edited by one byte, an evidence file with one record removed.
    - The guard and manifest tests pass.
  </acceptance_criteria>
  <done>SC2 is shown end to end without credentials.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-13a-01 | Repudiation | The example passes while the gate ran the call twice (the upstream deduplicated) | mitigate | The ledger counts deliveries, not effects; the self-test |
| T-20-13a-02 | Tampering | The example quietly relies on internals, so the public API isn't proven | mitigate | The guard test in `npm test` |
| T-20-13a-03 | Info disclosure | Keys or the approver token printed in CI logs | mitigate | Key IDs only (`keys init`); the token is never printed |
| T-20-13a-04 | Elevation | A new dependency enters with the example | mitigate | Only the approved exact `tsx` pin; `npm audit --omit=dev` |
</threat_model>

<success_criteria>
SC2 holds locally; 20-13b runs it in CI on Linux and macOS.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-13a-SUMMARY.md`, with the run's output and its time.
</output>
