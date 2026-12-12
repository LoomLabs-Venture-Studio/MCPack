---
phase: 20-adapter-conformance-and-e2e-example
plan: 13a
status: complete
board_checkpoint: not triggered (SC2 shown in full on the public API alone: `@llvs/mcpack`, the MCP SDK and `node:*`; the only dependency added is the approved exact `tsx` pin; no internal import, enforced by the guard test)
---
# 20-13a Summary: the end-to-end example, without credentials (SC2; D-20-08, Q10)

`npm ci && npm run build && npm run example:e2e` shows SC2 end to end in about 1.5 s:
- an agent declares a plan, and a refund over the rulebook's threshold is held;
- a person approves it through the approver API, and the gate runs it exactly once (one delivery at the counting upstream);
- the agent's check-back gets the stored result, and the evidence chain and the journal verify.

The example imports only the package's public entry, the MCP SDK and `node:*`, as an outside user would. A guard test in `npm test` enforces that for everything under `examples/`. The run exits 0 only if all 26 checks pass. A CI job, `e2e-example`, runs it on Linux and macOS.

**Commits** (`plan/20-13a-e2e-example`, rebased on `feat/20-conformance-e2e` at `790ea67`, after 20-14a):
- `cd3341f` test(20-13a): examples import only the public API, and the ledger checker catches a second run (fails);
- `d7e7cbd` feat(20-13a): tsx pinned exactly, examples on the package's own name, and the ledger checker (Task 1);
- `c5809fe` test(20-13a): the example's pins and hash literal can't drift unnoticed (fails);
- `8816d29` feat(20-13a): the end-to-end example, without credentials (Task 2, SC2);
- `66de66f` ci(20-13a): the e2e-example job runs the end-to-end example on ubuntu-24.04 and macos-15;
- `69d0039` docs(20-13a): CHANGELOG: the end-to-end example, its CI job, and the exact tsx pin;
- `abfe34c` test(20-13a): the examples guard knows the import keyword by its token text;
- this summary.

## Task 1: the rules before the example

- **`tsx` 4.23.15**, an exact dev dependency (Q10). The lockfile adds only `tsx`, `esbuild` and esbuild's optional platform packages; nothing is removed. `npm run example:e2e` is `tsx examples/e2e/run.ts`. The other scripts still say `npx tsx`: that change belongs to 20-13b.
- **The package's own name.** The examples import `@llvs/mcpack`. At run time it resolves through the package's self-reference to `dist/`, so the example runs the built package. `tsconfig.test.json` (`paths`) and `vitest.config.ts` (`resolve.alias`, exact-match regexes) map `@llvs/mcpack` and `@llvs/mcpack/conformance` to `src/`, so `typecheck:test` passes with no `dist/` (checked after `rm -rf dist`). `examples/approval-webhook-connector.ts` moved from `../src/index.js` to `@llvs/mcpack`, and `test/approval-connector.test.ts` passes unchanged.
- **`test/examples-guard.test.ts`** parses every script under `examples/` with the TypeScript compiler. It finds every module reference: `import`, `export … from`, `import = require`, `import('…')` types, dynamic `import()`, `require()`, `import.meta.resolve()`, and any `createRequire`. A dynamic form whose argument isn't a string literal is a violation. Allowed: `node:*`, `@modelcontextprotocol/*`, exactly `@llvs/mcpack` and `@llvs/mcpack/conformance`, and relative paths that stay inside `examples/`. Its self-checks run on inline sources and cover the forms of reaching `src/` or `dist/`, subpaths, bare `fs`, absolute paths, `file:` URLs, `..` judged by where it ends, comments, and `.mjs` parsed as JavaScript. It failed first on the connector's two `../src/index.js` imports.
- **`examples/e2e/ledger.ts`** and **`test/e2e-ledger.test.ts`** (11 tests): the counting upstream's ledger and `checkDelivery`, which passes when there is exactly one delivery per invoice, with the canonical arguments. `_meta` must be absent on a direct call, and exactly `mcpack/execution-id` and `mcpack/idempotency-key` on a run on approval.

## Task 2: the example (`examples/e2e/`)

- **`counting-upstream.mjs`**: an SDK 2.x stdio server with `lookup_invoice` and `issue_refund`. It writes every `tools/call` it receives (tool, exact `arguments`, `_meta`) to `--ledger=<file>` before answering. `invoice_id` has `maxLength: 8`: without one, MCPack warns at startup that a held call's string argument is unbounded.
- **`manifest.json`**: the rulebook of research §3.3, deployment `mcpack-e2e-example` generation 1, profile `facts`, and the pins `mcpack manifest pins --upstream counting -- node examples/e2e/counting-upstream.mjs` printed. `mcpack manifest check` exits 0.
- **`gate.ts`**: `createMCPackProxy` with the manifest and its hash as a literal, roles `agent` and `finance`, and the upstream started with `process.execPath`. It uses `fileKeyProvider`, the journal with the default file sink, stdio's static principal (role `agent`), the developer approver (role `finance`) and `createApproverListener()`. It prints `e2e-gate: ready …` once `whenActive()` resolves. On stdin's end, or on SIGTERM, it awaits `handle.destroy()`, prints `e2e-gate: stopped …` and exits.
- **`run.ts`**: three roles in one process, as the plan lists them. Native Windows is refused, with a pointer to WSL.
- **`test/e2e-manifest.test.ts`** (3 tests, in `npm test`) checks three things:
  - the literal equals `manifestHash`;
  - the pins equal `manifestToolPins` of the upstream's own `tools/list`;
  - the deployment, profile and approver role match.

**The run** (Node 22.23.3, WSL 2, `abfe34c`; the run's ID changes per run):

```
PASS  setup     mcpack keys init: key IDs request r1, requestState s1, content c1, webhook w1, principal p1 (mode 600; keys never printed)
PASS  setup     the developer approver's token file (mode 600; never printed)
PASS  agent     connected to the gate over stdio (MCPack started the counting upstream)
PASS  agent     tools/list: search_tools, declare_intent, call_tool (no schema dump)
PASS  agent     search_tools "refund an invoice": issue_refund, lookup_invoice, with schemas
PASS  agent     lookup_invoice inv_1002 (needs no plan): ran, {"invoice_id":"inv_1002","customer":"cus_grace","amount":31000,"paid":true}
PASS  agent     issue_refund inv_1001 2500 cents without a plan: PLAN_REQUIRED, nothing delivered
PASS  agent     declare_intent (issue_refund, at most 2 calls and 27500 cents): approved by rule
PASS  agent     issue_refund inv_1001 2500 cents under the plan: ran, "Refunded 2500 cents on inv_1001 (delivery 2 at this upstream)."
PASS  agent     issue_refund inv_1002 25000 cents (over 10000): held as hold_…, nothing delivered
PASS  agent     check back before approval: still held, nothing delivered
PASS  gate      ready: the approver listener is active (listener.whenActive())
PASS  approver  createApproverClient({ journal }), listHolds pending: hold_… (call hold, issue_refund)
PASS  approver  getHold: effect refund, measure 25000, unit cents, cumulative 25000, target inv_1002, mixedScript false, nonAscii false; request {"tool":"issue_refund","args":{"amount":25000,"invoice_id":"inv_1002"}}; not a self-approval
PASS  approver  decide approve (bound to the statement digest): executing
PASS  approver  decide approve again: the hold's status (completed), nothing started
PASS  approver  decide deny after the approval: already_decided
PASS  agent     check back after approval: the stored result after 6 ms, "Refunded 25000 cents on inv_1002 (delivery 3 at this upstream)."
PASS  agent     check back again, directly and through call_tool: the same stored result, nothing run again
PASS  ledger    issue_refund inv_1002: delivered exactly once, canonical arguments, _meta only mcpack/execution-id and mcpack/idempotency-key
PASS  ledger    issue_refund inv_1001 and lookup_invoice inv_1002: delivered once each, without _meta; 3 deliveries in all
PASS  gate      stopped (stdin ended): handle.destroy() finished in 30 ms: the final drain ran, then the journal and the upstream closed
PASS  auditor   readFileSinkRecords and verifyEvidenceChain (sha384, c1/p1): 16 records, evidenceSeq 1-16, every hash recomputed
PASS  auditor   the hold's records: held (hold.threshold); denied (hold.check_back) for the early check-back, 4 in all; approval (static, selfApproval false) just before the one authorized; one completed; the refused deny (approval.already_decided)
PASS  auditor   the other records: the plan (allow); denied (plan.required); authorized and completed for lookup_invoice and the planned refund; every record about the upstream's tools names upstream "counting"
PASS  auditor   mcpack journal verify --json --checkpoints: no damage, no divergence (2 checkpoints); the sink's last evidenceSeq 16 is the journal's
PASS  all 26 checks in 1.4 s
```

**Its time.** Three runs in a row on `abfe34c`: 1.4, 1.2 and 1.2 s inside the driver, and 1.74, 1.55 and 1.57 s wall for `npm run example:e2e`. The limit is 60 s.

**Breaking each property fails the run** (each exits 1):

| Break | Where it fails |
|---|---|
| `MCPACK_E2E_FAULT=deliver-twice` (the upstream records the run on approval twice) | `ledger`: `issue_refund for inv_1002 was delivered 2 times, not once` |
| The manifest edited by one byte (`"calls": 5` → `6`) | The gate refuses to start (`the manifest's hash is … but config.manifest.hash is …`); `npm test`'s `e2e-manifest` fails too |
| `MCPACK_E2E_FAULT=drop-evidence` (one record removed from the sink's first file before the audit) | `auditor`: `evidence record 3 (input 1) follows evidence record 1: a record is missing or out of order.` |

A changed upstream schema (`maxLength` 8 → 9) fails `e2e-manifest`'s pin test. Any other `MCPACK_E2E_FAULT` value exits 2.

## The CI job

**`e2e-example`** (`.github/workflows/ci.yml`, after the existing jobs) has a matrix of `ubuntu-24.04` and `macos-15` (`fail-fast: false`) and runs on Node 22.13.0. Each runner does `npm ci`, `npm run build` and `npm run example:e2e`, with `timeout-minutes: 10`, no secrets and `contents: read` (the workflow's own). The existing jobs are unchanged: CI goes from 12 jobs to 14 with this matrix. It has not run yet (nothing is pushed).

## Gates

Node 22.23.3, WSL 2, 2026-12-11, one chain at `abfe34c` on `790ea67` (load average 1.1 at the start, 4.1 at the end).

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Plan tests (`test/e2e-manifest.test.ts test/examples-guard.test.ts test/e2e-ledger.test.ts test/approval-connector.test.ts`) | Exit 0: 4 files, 56 tests |
| `npm run example:e2e` three times | Exit 0 each (above) |
| The three breaks, and the manifest break under `npm test` | Exit 1 each |
| `npm run test:coverage` | Exit 0: 108 files, 4,879 tests; statements 99.46% (floor 99%), branches 98.02%, functions 98.84%, lines 99.76% (nothing in `src/` changed) |
| `npm run test:multi` (after the build; nothing in `src/` changed, run anyway) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npm run check:invisible` | Exit 0: 645 files clean |
| `npm audit --omit=dev` | 0 vulnerabilities |
| Private terms (`grep -c -i -f`) on all 15 files in the diff | 0 hits each |

Latency was not run locally (engineer rules); nothing on the call path changed.

## Deviations

1. **The CI job is 20-13b's item 1, added here** because the CTO's brief asked for it. The rest of 20-13b's Task 1 (`npx --no-install tsx` in the workflows, carry 17) is left to 20-13b.
2. **`CHANGELOG.md`** (not in the plan's files): one bullet at the end of the Phase 20 notes, after 20-14a's. Every entry is kept.
3. **A second `decide` doesn't give `already_decided`.** Rule AR 6 (Phase 18, `src/approvals/rule-ar.ts`) answers the same decision, repeated by the same approver, with the hold's current status (`executing` or `completed`, by timing). Only a different decision is refused. The run shows both: an approval repeated gets the status, and a later deny gets `already_decided` (and its `approval` record, outcome `deny`).
4. **Check-back records carry no `holdId`.** The `denied` record with `hold.check_back` doesn't name the hold (the `hold_id` is the caller's to give). The auditor ties them to the run by count (one per check-back sent, 4) and by order (one between `held` and `approval`).
5. **§4.1's "same batch"** isn't visible on sink records. The auditor checks that the run's `authorized` is the next evidence record after its `approval` and carries the same statement digest.
6. **Additions the plan didn't name:**
   - `versionNegotiation: { mode: 'legacy' }` on the agent's `Client`, because SDK 2.4's `auto` starts a second, short-lived copy of the gate to probe for the 2026 protocol;
   - the gate handles SIGTERM like stdin's end, because the SDK's `close()` sends SIGTERM after 2 s and SIGKILL after 4 s, and the driver checks that the `stopped` line arrived;
   - `MCPACK_E2E_FAULT=drop-evidence`, so the third break needs no hand editing;
   - `--keep`, which keeps a passing run's directory (a failing run always keeps it);
   - `maxLength: 8` on `invoice_id`.
7. **The guard's follow-up commit** (`abfe34c`) checks the `import` keyword by its token text instead of TypeScript's `SyntaxKind` constant, whose name matched the private-terms list. The behavior is unchanged: breaking the helper fails three self-checks.

## For the CTO

- **CHANGELOG on the phase branch:** 20-14a's `quotaKey` bullet landed between `readFileSinkRecords`' bullet and its four sub-bullets (`It reads…`, `afterEvidenceSeq`, `It reads the whole directory…`, `§3.5's sink script…`), which now read as part of the rename. Moving the rename's bullet below them fixes it. I left the order as it is to avoid a conflict with 20-14b.
- **The gate's environment** is the SDK's default (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER`, plus the fault flag when set). Without `TMPDIR`, the gate's own `os.tmpdir()` is `/tmp`. It only matters for the socket's fallback past 103 bytes, which `createApproverClient({ journal })` finds through the journal anyway.
- **The `e2e-example` job** first runs on the phase PR (20-13b's acceptance on both runners).
