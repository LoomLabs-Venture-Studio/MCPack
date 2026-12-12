# Walkthrough: the end-to-end example (v2.0)

The end-to-end example runs MCPack 2.0's whole decision path on one machine, with no credentials and no network. An agent is refused without a plan, declares one, and is held on a refund over the rulebook's threshold. A person approves the hold through the approver API, and MCPack runs the refund itself, exactly once. The agent's check-back gets the stored result, and an auditor verifies the evidence chain and the journal.

It uses only the package's public API (`@llvs/mcpack`), the MCP SDK and `node:*`, as code outside MCPack would; a test in `npm test` refuses any other import under `examples/`. CI runs it on Linux and macOS (the `e2e-example` job).

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). The example runs from a clone of the repository, against the package as built there.

## Running it

In a clone, with Node.js 22.13 or later on Linux or macOS (on Windows, inside WSL):

```sh
npm ci
npm run build
npm run example:e2e
```

- **Build first.** The example imports the package by its own name, `@llvs/mcpack`, which resolves to the built `dist/`.
- **One line per step.** Each step prints `PASS` or `FAIL`. The run exits 0 only when all 30 checks pass, and 1 at the first that fails. It takes a second or two.
- **A run directory** under the system's temporary directory holds the keys, the journal, the evidence and the upstream's ledger. It must be on a local disk (the journal refuses tmpfs): set `TMPDIR` if yours isn't. A passing run removes it; `npm run example:e2e -- --keep` keeps it, and a failing run always keeps it and prints its path.
- **POSIX only.** The journal, the approver's Unix socket and `fileKeyProvider` need Linux or macOS. On native Windows the example refuses and points to WSL.

## Three processes

```
run.ts                        the agent, the approver and the auditor
└─ gate.ts                    MCPack in proxy mode, started over stdio as a client starts a server
   └─ counting-upstream.mjs   the MCP server behind the gate, started by MCPack
```

- **`run.ts`** plays three roles. The agent is an SDK 2.x `Client` that starts `gate.ts` through the SDK's `StdioClientTransport`, as an MCP client starts a stdio server. The approver uses `createApproverClient({ journal })`, which reaches the gate over its Unix socket as another process would. The auditor reads the evidence sink's files and runs `mcpack journal verify`.
- **`gate.ts`** is the deployment: `createMCPackProxy` in front of one stdio upstream, with the checked-in manifest and its hash, the deployment keys, the journal (with the default file sink), and two roles: `agent` calls the two tools, `finance` approves and calls nothing. Stdio's caller is a static principal with role `agent`; the developer approver is another static principal, with role `finance`.
- **`counting-upstream.mjs`** is a real MCP server with two tools, `lookup_invoice` and `issue_refund`. Before it answers a `tools/call`, it appends the call to a ledger with the exact `arguments` and `_meta` it received, and the size of the gate's journal file as the call arrived (the gate passes it the file's path). The ledger counts deliveries, not effects: nothing in it deduplicates, so a second run of the held refund would show as a second line.

The agent sends a `_meta` of its own with every call: a key of its own, and MCPack's two run keys with values it chose. The gate must pass none of it on.

The agent uses the SDK's `legacy` handshake, because `auto` would first start a short-lived second copy of the gate to probe for the 2026 protocol; MCPack would handle two copies anyway, through the journal every copy of a deployment shares ([Several copies of a deployment](journal.md#several-copies-of-a-deployment)).

## What each step shows

From a run (hold IDs and times change from run to run).

### Setup

```
PASS  setup     mcpack keys init: key IDs request r1, requestState s1, content c1, webhook w1, principal p1 (mode 600; keys never printed)
PASS  setup     the developer approver's token file (mode 600; never printed)
```

- `mcpack keys init` writes the five deployment keys in the shape `fileKeyProvider` reads, with mode 600, and prints only their IDs.
- The developer approver's token is 32 random bytes in a file with mode 600. The developer approver is for local development: any process of the same OS user can read that file.

### The agent, before anyone approves

```
PASS  agent     connected to the gate over stdio (MCPack started the counting upstream)
PASS  agent     tools/list: search_tools, declare_intent, call_tool (no schema dump)
PASS  agent     search_tools "refund an invoice": issue_refund, lookup_invoice, with schemas
PASS  agent     lookup_invoice inv_1002 (needs no plan): ran, {"invoice_id":"inv_1002","customer":"cus_grace","amount":31000,"paid":true}
PASS  agent     issue_refund inv_1001 2500 cents without a plan: PLAN_REQUIRED, nothing delivered
PASS  agent     declare_intent (issue_refund, at most 2 calls and 27500 cents): approved by rule
PASS  agent     issue_refund inv_1001 2500 cents under the plan: ran, "Refunded 2500 cents on inv_1001 (delivery 2 at this upstream)."
PASS  agent     issue_refund inv_1002 25000 cents (over 10000): held as hold_uLqodDB586g-jKIES8gkNFWm_XKpG2TQ, nothing delivered
PASS  agent     check back before approval: still held, nothing delivered
```

- `tools/list` gives MCPack's three tools, not the upstream's schemas. `search_tools` returns the role's tools that match the query, with their schemas.
- `lookup_invoice` needs no plan (`"needsPlan": false` in the rulebook), so it runs at once.
- `issue_refund` needs a plan. Without one it is refused with `PLAN_REQUIRED`, and the ledger shows that nothing reached the upstream.
- `declare_intent` names the tool and the plan's limits: 2 calls and 27,500 cents. They fit the rulebook's automatic caps for any role (`planCaps["*"]`: 5 calls and 50,000 cents), so the plan is approved by rule and the agent gets a `plan_handle` to pass with its calls.
- A 2,500-cent refund under the plan runs. A 25,000-cent one is over the rulebook's `approvalThreshold` of 10,000 cents, so it is held for role `finance`: the agent gets a `hold_id`, and nothing reaches the upstream. A check-back with the `hold_id` before anyone decides says it is still held.

### The approver

```
PASS  gate      ready: the approver listener is active (listener.whenActive())
PASS  approver  createApproverClient({ journal }), listHolds pending: hold_uLqodDB586g-jKIES8gkNFWm_XKpG2TQ (call hold, issue_refund)
PASS  approver  getHold: effect refund, measure 25000, unit cents, cumulative 25000, target inv_1002, mixedScript false, nonAscii false; request {"tool":"issue_refund","args":{"amount":25000,"invoice_id":"inv_1002"}}; the request, its display, the measure and the target are what the agent sent; not a self-approval
PASS  approver  decide approve (bound to the statement digest): executing
PASS  approver  decide approve again: the hold's status (completed), nothing started
PASS  approver  decide deny after the approval: already_decided
```

- The gate prints `ready` once `listener.whenActive()` resolves, so nothing polls for the socket.
- `createApproverClient({ journal })` finds the deployment's socket from its journal directory, as `mcpack-approve --journal` does.
- `getHold` shows what the approver decides on: the facts the gate read from the arguments (the effect, the measure in its unit, the target) and the exact request. The driver requires all of it to be what the agent sent: the exact `request` and the `requestDisplay` a screen renders, compared in canonical form, and the measure and the target. The decision names the hold's statement digest, so it approves that request and no other. The approver is a different principal from the agent, so this isn't a self-approval.
- The first decision wins. The same decision repeated by the same approver answers the hold's current status (`executing` or `completed`, by timing) and starts nothing. The other decision is refused with `already_decided`.

### Exactly once

```
PASS  agent     check back after approval: the stored result after 6 ms, "Refunded 25000 cents on inv_1002 (delivery 3 at this upstream)."
PASS  agent     check back again, directly and through call_tool: the same stored result, nothing run again
PASS  ledger    issue_refund inv_1002: delivered exactly once, canonical arguments, _meta only mcpack/execution-id (exe_ and 22 base64url characters) and mcpack/idempotency-key (mcpack-idk2- and 22), neither the agent's
PASS  ledger    issue_refund inv_1001 and lookup_invoice inv_1002: delivered once each, without the _meta the agent sent; 3 deliveries in all
```

- MCPack ran the approved refund itself. The agent's check-back returns the stored result, the same every time, directly or through `call_tool`, and never runs the call again.
- The ledger has one delivery of the held refund. Its arguments are the canonical form of what the agent sent: the gate forwards its own validated copy, without `plan_handle`. Its `_meta` holds only MCPack's two keys, `mcpack/execution-id` and `mcpack/idempotency-key`, each in MCPack's format (`exe_` and `mcpack-idk2-`, each followed by 22 base64url characters) and not the value the agent sent under the same name. The idempotency key is chosen once, when the hold is admitted, and stored with it, so every attempt of a run sends the same one; this run has one attempt, so the example can check the format but not the sameness across attempts. The direct calls arrived without `_meta`, although the agent sent one with each.

### Stopping, then the audit

```
PASS  gate      stopped (stdin ended): handle.destroy() finished in 24 ms: the final drain ran, then the journal and the upstream closed
PASS  gate      exited with code 0; no MCPack: line on its stderr (but the machine's fsync warning, when its disk is slow)
PASS  ledger    read again after the gate stopped: unchanged, 3 deliveries; nothing reached the upstream during the shutdown
PASS  auditor   readFileSinkRecords and verifyEvidenceChain (sha384, c1/p1): 16 records, evidenceSeq 1-16, from the deployment's first record with none missing, every hash recomputed
PASS  auditor   the hold's records, in order and nothing else: held (hold.threshold), approval (approval.approved), authorized (hold.run), then its completed (hold.completed, of the run's decision) and the refused deny (approval.already_decided); the approval (static, selfApproval false) just before the authorized, both naming the statement digest the approver was shown; one argHash on the held, approval and completed records; denied (hold.check_back) for the early check-back, 4 in all
PASS  auditor   the other records: the plan (allow); denied (plan.required); for lookup_invoice and the planned refund, authorized then completed (allow), of one decision; every record about the upstream's tools names upstream "counting"; 16 records, each accounted for: the deployment's first checkpoint, the only gate record (no gap, alarm_gap or clock record), then 15 caller records; every record carries the deployment's policyHash (sha384:795f5df01bc3…)
PASS  auditor   evidence before acting: as each of the 3 calls reached the upstream, the journal already held its authorized record and not yet its completed one (mcpack journal verify on the journal's bytes as the upstream found them; authorized <= held < completed: 2 <= 2 < 3, 6 <= 6 < 7, 11 <= 11 < 12)
PASS  auditor   mcpack journal verify --json --checkpoints: no damage, no torn batch or checkpoint line, no divergence (2 checkpoints); the sink's last evidenceSeq 16 is the journal's
PASS  auditor   checkpoints.jsonl: the last checkpoint anchors the sink's last record (evidenceSeq 16, evidenceHead sha384:72132989b5a5…); every checkpoint names the deployment's policyHash
PASS  all 30 checks in 1.6 s
```

- When the agent closes, the gate's stdin ends, and it awaits `handle.destroy()`: the last evidence goes to the sink, then the journal and the upstream close. The gate treats SIGTERM the same way, so a client that stops waiting and signals it still gets the whole shutdown.
- The gate's last line on its stderr is `e2e-gate: exit 0`, which `gate.ts` writes as it exits, and no line starts with `MCPack:`: MCPack logged no error or warning. The one exception is the startup warning that the journal directory's `fsync` p99 puts the latency budget above its ceiling, which depends on the machine's disk.
- Once the gate has exited, the driver reads the ledger again: it must be unchanged, so nothing (a retried run, the sweep, a re-dispatch) reached the upstream while the gate stopped. The upstream writes to the gate's stderr, so when that stream ends the upstream has exited too.
- The auditor reads the sink's files with `readFileSinkRecords` and recomputes every hash with `verifyEvidenceChain`, given the hash method and the content and principal key IDs that `keys init` printed. `verifyEvidenceChain` checks the records it is given; the auditor also requires them to start at `evidenceSeq` 1, the deployment's first record, and to end at the number of records, so none is missing.
- It lists the hold's records in order, and they must be exactly these: `held` (rule `hold.threshold`), the `approval` (rule `approval.approved`, by a static approver, not a self-approval), the run's `authorized` (rule `hold.run`), then its `completed` (rule `hold.completed`, decision ID `<the run's decision ID>.completed`) and the refused deny (rule `approval.already_decided`). Those last two may come in either order, since the run goes on while the approver decides again, unless the repeated approval already answered `completed`. A second run, a duplicate `uncertain` or an expiry would add a record and fail. The run's `authorized` record is the next evidence record after its `approval`; both name the statement digest of the view the approver was shown, which must be a digest, not two absent values. The hold's `held`, `approval` and `completed` records carry one `argHash`. The run's `authorized` record carries another one: it hashes the arguments alone, as a direct call's records do, while the hold's records hash the tool and the arguments ([What `argHash` covers](contracts.md#91-the-records-public-stable)), so the auditor ties the run to its hold by `holdId` and by its place after the `approval`.
- A check-back's `denied` record (rule `hold.check_back`) doesn't name the hold, since the `hold_id` is the caller's to give. The auditor ties those records to the hold by count (one per check-back sent, 4 in all) and by order (the early one between `held` and `approval`).
- Every record is accounted for, 16 in all: the deployment's first `checkpoint`, the only gate record (no `gap`, `alarm_gap`, `clock` or later `checkpoint` record), then the hold's 5, one per check-back, the plan, the refusal without one, and an `authorized` and a `completed` record (both `allow`) for each direct call. A direct call's `authorized` record comes first, and its `completed` record carries the same decision ID.
- Every record carries one `policyHash`, the deployment's first record's, and so does every checkpoint: one rulebook was in force throughout. (The auditor can't match it to the manifest's rulebook: the policy hash is over the rulebook as MCPack normalises it, and no command prints it.)
- **Evidence before acting.** The gate writes a call's `authorized` record before the call may run. The ledger notes the journal file's size as each call reached the upstream; the auditor copies that many bytes of the file and runs `mcpack journal verify --json` on the copy (it reads complete batches only, so a batch still being written is just the tail). For each call, those bytes hold its `authorized` record and not yet its `completed` one. This shows the record was *written to the file* before the call arrived, which is what an outside observer can see. It does not show the record was *durable* (`fsync`ed): bytes in the page cache read the same, so a gate that dispatched before its `fsync` could pass on some runs. Durability is the journal's own contract, tested in its multi-process suites.
- `mcpack journal verify --checkpoints` reads the journal offline: no damage, no divergence from the checkpoints in the sink, and the sink holds the journal's last evidence record. Verify reports an incomplete last batch (`tail`) or checkpoint line (`tornLine`) without failing, since while copies run it is a write in progress; after the gate has stopped it is a write cut off, so the auditor requires neither. No divergence says only that each checkpoint matches the journal, so the auditor also requires the last line of `checkpoints.jsonl`, written as the gate stopped, to anchor the sink's last record: the same `evidenceSeq` and `evidenceHead`.

## Breaking it on purpose

Each of these makes the run exit 1, at the check that guards the property. CI's `e2e-example` job runs every `MCPACK_E2E_FAULT` value and requires exit 1 and the fault's own `FAIL` line and its detail in the output (so a crash or a flake that also exits 1 does not pass), and a test (`test/e2e-faults.test.ts`) keeps the job and this table in step with the driver's list.

| Break | How | Where it fails |
|---|---|---|
| The held refund delivered twice | `MCPACK_E2E_FAULT=deliver-twice npm run example:e2e`: the upstream records the call MCPack runs on approval twice, as if the gate had sent it twice | `FAIL  ledger    issue_refund inv_1002: delivered exactly once, …`, with `issue_refund for inv_1002 was delivered 2 times, not once` |
| A delivery while the gate stops | `MCPACK_E2E_FAULT=deliver-at-shutdown npm run example:e2e`: when its stdin ends, the upstream records the call MCPack ran on approval again | `FAIL  ledger    read again after the gate stopped: …`, with `4 deliveries after the shutdown, 3 before it` and `issue_refund for inv_1002 was delivered 2 times, not once` |
| An evidence record lost | `MCPACK_E2E_FAULT=drop-evidence npm run example:e2e`: one record is removed from the middle of the sink's first file before the audit | `FAIL  auditor   readFileSinkRecords and verifyEvidenceChain …`, with `evidence record 3 (input 1) follows evidence record 1: a record is missing or out of order.` |
| The sink's first record lost | `MCPACK_E2E_FAULT=drop-first-evidence npm run example:e2e`: the sink's first record is removed before the audit, as if the drain had never sent it | `FAIL  auditor   readFileSinkRecords and verifyEvidenceChain …`, with `the sink's first record is evidenceSeq 2, not 1: it is missing the deployment's first records …` |
| The approver shown another request | `MCPACK_E2E_FAULT=view-differs npm run example:e2e`: the view the approver decides on shows 2,500 cents (the request, its display and the facts) where 25,000 cents will run | `FAIL  approver  getHold: …, measure 2500, …`, with `the held request is {"args":{"amount":25000,"invoice_id":"inv_1002"},"tool":"issue_refund"}; the view: …` |
| The tail never anchored | `MCPACK_E2E_FAULT=drop-last-checkpoint npm run example:e2e`: the last checkpoint is removed from `checkpoints.jsonl` before the audit, as if the shutdown had not written it | `FAIL  auditor   checkpoints.jsonl: the last checkpoint anchors …`, with `the last checkpoint names evidenceSeq 1 (…), but the sink's last record is evidenceSeq 16 (…)` |
| A call delivered before its evidence | `MCPACK_E2E_FAULT=evidence-after-delivery npm run example:e2e`: for the run on approval, the upstream notes the journal's size from its previous delivery, as if the gate had delivered the call before writing its `authorized` record | `FAIL  auditor   evidence before acting: …`, with `delivery 3 (issue_refund): when it arrived the journal held evidence through evidenceSeq 6, but its authorized record is evidenceSeq 11 and its completed record 12` |
| A key MCPack didn't make | `MCPACK_E2E_FAULT=fresh-run-key npm run example:e2e`: the upstream records a fresh random idempotency key for the call MCPack runs on approval | `FAIL  ledger    issue_refund inv_1002: delivered exactly once, …`, with `issue_refund for inv_1002 carried a mcpack/idempotency-key that isn't in MCPack's format (…)` |
| A torn journal batch | `MCPACK_E2E_FAULT=torn-journal-tail npm run example:e2e`: the start of a batch is appended to the journal before the audit, as if a write had been cut off | `FAIL  auditor   mcpack journal verify --json --checkpoints: …`, with `the journal ends in an incomplete batch: {"offset":…,"bytes":20,…}` |
| A torn checkpoint line | `MCPACK_E2E_FAULT=torn-checkpoint-line npm run example:e2e`: an incomplete line is appended to `checkpoints.jsonl` before the audit | `FAIL  auditor   mcpack journal verify --json --checkpoints: …`, with `checkpoints.jsonl ends in an incomplete line` |
| An error on the gate's stderr | `MCPACK_E2E_FAULT=stderr-error-line npm run example:e2e`: when its stdin ends, the upstream writes `MCPack: at shutdown, the final drain failed (…); the shutdown went on.` to its stderr, which is the gate's | `FAIL  gate      exited with code 0; no MCPack: line on its stderr …`, with that line |
| An unreviewed rulebook | Change one byte of `examples/e2e/manifest.json`, for example `"calls": 5` to `"calls": 6`, and run `npm run example:e2e` | The gate refuses to start: `MCPack: the manifest's hash is sha384:… but config.manifest.hash is sha384:…. If the change was reviewed, update config.manifest.hash.` `npm test` fails too, in `test/e2e-manifest.test.ts`. Undo the edit afterwards. |

Any other value of `MCPACK_E2E_FAULT` exits 2.

## The files

In [`examples/e2e/`](https://github.com/LoomLabs-Venture-Studio/MCPack/tree/main/examples/e2e):

| File | What it is |
|---|---|
| [`run.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/run.ts) | The driver: the agent, the approver and the auditor, one line per check |
| [`gate.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/gate.ts) | The deployment: `createMCPackProxy` with the manifest's hash as a literal, the keys, the journal, the roles, the static principals and the approver listener; it stops with `await handle.destroy()`, and writes its exit code as its last line |
| [`counting-upstream.mjs`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/counting-upstream.mjs) | The upstream: an SDK 2.x stdio server with `lookup_invoice` and `issue_refund`, and its ledger, with the journal's size at each delivery; it plays the upstream's self-tests |
| [`manifest.json`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/manifest.json) | The manifest: deployment `mcpack-e2e-example`, generation 1, evidence profile `facts`, the rulebook and the two tools' pins |
| [`ledger.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/ledger.ts) | The ledger's format; `canonicalise`, the example's own RFC 8785 canonical JSON, with no dependencies, so an auditor can copy the file; and `checkDelivery`: exactly one delivery, canonical arguments, the right `_meta` and none of the caller's |
| [`stripe.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/stripe.ts) | The Stripe check's key rule ([below](#the-stripe-check)) |

Their tests run in `npm test`: `test/examples-guard.test.ts` (the imports, and the routes around them, such as `createRequire`, `Function` or an aliased `require`), `test/e2e-manifest.test.ts` (the pins and the hash literal), `test/e2e-ledger.test.ts` (the ledger checker catches a second delivery and the caller's `_meta`, and `canonicalise` refuses what RFC 8785 refuses), `test/e2e-faults.test.ts` (every self-test has its CI step and its row above) and `test/e2e-stripe.test.ts` (the key rule).

## Adapting it

To put the gate in front of your own stdio server, change the upstream and the roles in `gate.ts`, and write your rulebook into the manifest. These replace the hand work:

- **Pins: `mcpack manifest pins`.** `mcpack manifest pins --upstream counting -- node examples/e2e/counting-upstream.mjs` starts the command as proxy mode starts an upstream and prints the manifest's `tools` array for it ([Generating the pins](manifest.md#generating-the-pins)). `mcpack manifest hash <file>` then prints the hash for `config.manifest.hash`. In build and wrap mode, `manifestToolPins` computes the pins in code.
- **Keys: `mcpack keys init <file>`** writes a key file for `fileKeyProvider` ([`keys init`](journal.md#keys-init)).
- **Readiness: `await listener.whenActive(signal)`** resolves once the copy listens on the approver socket ([Several copies](approvals.md#several-copies)).
- **Approving from another process: `createApproverClient({ journal, token })`**, or from a terminal, `mcpack-approve list`, `show` and `approve` with `--journal <dir> --token-file <file>` ([The developer CLI](approvals.md#the-developer-cli-mcpack-approve)).
- **Stopping: `await handle.destroy()`**, on stdin's end and on SIGTERM, so the final drain sends the last evidence before the process exits ([Stopping a copy](journal.md#stopping-a-copy)).
- **Auditing: `readFileSinkRecords(dir)` and `verifyEvidenceChain`** ([The file sink](evidence.md#the-file-sink)), and `mcpack journal verify <journal.dir> --json --checkpoints <file>` ([`journal verify`](journal.md#journal-verify)).

Inside this repository, run `mcpack` as the package's own command with Node after a build (`node dist/bin/mcpack.js …`), as `run.ts` does.

The example keeps everything in one temporary directory so it can remove it. A deployment keeps `journal.dir` on a local disk that survives restarts, and its key file elsewhere. Its approvers present verified tokens over the approver API; the developer approver is for local development.

## What it doesn't show

- **HTTP.** The agent and the approver reach the gate over stdio and a Unix socket. Over HTTP, MCPack serves only callers whose bearer token its verifier accepts (`identity.verifier`), and the approver API wants a verified approver token for its own audience. Showing that without credentials needs a local token issuer, and the only one is in MCPack's own tests, not in the public API. An HTTP variant is left for a later release.
- **Several copies.** The example runs one copy of the gate. Copies sharing one journal are covered by MCPack's multi-process tests.
- **A payment system.** The upstream counts deliveries; it moves no money. See the Stripe check, next.

## The Stripe check

The plan for the Stripe check is the same driver against Stripe's test mode, `npm run example:e2e -- --upstream stripe`, run by hand and never in CI, which holds no Stripe key. It can check only the gate's at-most-once: `@stripe/mcp` doesn't pass MCPack's idempotency key on to Stripe, so the counting upstream stays the proof that runs in CI.

**The key.** It takes only a test-mode key: `STRIPE_SECRET_KEY` must start with `sk_test_` or `rk_test_`, followed by letters and digits. A live key, a publishable key, an empty or missing one, or anything else is refused with exit 2 before anything starts (no run directory, no keys, no gate, no upstream), and the key is never printed. With a live key it prints:

```
STRIPE_SECRET_KEY isn't a test-mode key: the Stripe check takes only a key that starts with sk_test_ or rk_test_, followed by letters and digits, so it can never act on live data. The key is not shown.
```

**The scenario isn't in this release.** With a test-mode key, the driver starts nothing either, exits 2 and says why. The scenario was planned on a refund tool whose arguments name the amount and the payment: the rulebook would hold a refund over a threshold it reads from the amount, and the driver would count the refunds on a test PaymentIntent afterwards. Stripe's MCP server, which `@stripe/mcp` relays to, has since replaced those tools with general ones (checked on 2026-12-11):

- A refund is a call to `stripe_api_write` with the API operation's ID and free-form parameters. A rulebook `measure` must point at an argument the tool's input schema declares, so it can't read the amount.
- Stripe can hold a refund made through its MCP server for its own approval; for agent API keys it does by default.
- Stripe's documentation says that from 2027-01-11 its MCP server accepts only agent API keys and OAuth, not other secret keys. Agent keys are still `sk_` or `rk_` keys, so a test-mode one passes the check above.

A Stripe scenario on that surface needs its own design.
