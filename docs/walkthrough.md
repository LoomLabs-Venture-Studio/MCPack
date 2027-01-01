# Walkthrough: the end-to-end example (v2.0)

The end-to-end example runs MCPack 2.0's gate on one machine, with no credentials and no network, in **watch mode**: the example's agent and gate run as one OS user, so the gate can't keep a rule from the agent (docs/enforce-mode.md), and it records what enforce mode would have done and blocks nothing on risk. An agent searches for a tool, makes a refund with no plan, declares a plan and makes a refund over the rulebook's threshold. The gate forwards each of them, the upstream's ledger shows every call delivered once, as sent, and an auditor verifies the evidence chain and the journal, including the `wouldBe` record of what enforce mode would have done. A call outside the agent's role is still denied.

The enforce flow, where the refund over the threshold is held, a person approves it through the approver API and MCPack runs it (at most once; MCPack doesn't send it again on its own when the outcome is unknown, and the tool's `deadLetter` role settles it), needs a gate that runs as another OS user. It runs in CI's `separate-user` job, not here.

It uses only the package's public API (`@llvs/mcpack`), the MCP SDK and `node:*`, as code outside MCPack would; a test in `npm test` refuses any other import under `examples/`. CI runs it on Linux and macOS (the `e2e-example` job), with a stdio tool server and with one [over HTTPS](#over-https).

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). The example runs from a clone of the repository, against the package as built there.

## Running it

In a clone, with Node.js 22.13 or later on Linux or macOS (on Windows, inside WSL):

```sh
npm ci
npm run build
npm run example:e2e
```

- **Build first.** The example imports the package by its own name, `@llvs/mcpack`, which resolves to the built `dist/`.
- **One line per step.** Each step prints `PASS` or `FAIL`. The first line is the mode line, `watch mode: this run's agent and gate share a user, so the gate records and blocks nothing on risk (docs/enforce-mode.md)`. The run exits 0 only when all 23 checks pass, and 1 at the first that fails. It takes a second or two.
- **A run directory** under the system's temporary directory holds the keys, the journal, the evidence and the upstream's ledger. It must be on a local disk (the journal refuses tmpfs): set `TMPDIR` if yours isn't. In a container the journal needs a volume (set `TMPDIR` to a directory on one), since MCPack warns about a journal on overlayfs and the run fails on that line. A passing run removes it; `npm run example:e2e -- --keep` keeps it, and a failing run always keeps it and prints its path.
- **POSIX only.** The journal and `fileKeyProvider` need Linux or macOS. On native Windows the example refuses and points to WSL.

## Over HTTPS

```sh
npm run example:e2e -- --upstream https
```

The same run, with the gate given the tool server's URL instead of its command ([a remote tool server](proxy.md#a-remote-tool-server)). It needs `openssl` on `PATH` (OpenSSL or LibreSSL). Without it the run fails.

- At the start of the run it makes, in the run directory's `https/` folder, a certificate authority, a server certificate for `127.0.0.1` signed by it, a second authority that signs nothing, and a random token in two files (the gate reads one, the server the other). The folder is removed when the run ends, also when it fails, `--keep` is given, or it is stopped by Ctrl-C or SIGTERM. SIGKILL leaves it: the run directory is a temporary one, and the certificates are valid for a day. Nothing of it is in the repository.
- `run.ts` starts [`https-upstream.mjs`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/https-upstream.mjs): a real SDK server on `127.0.0.1` with the same two tools and ledger, which answers 401 without the token.
- `gate.ts` is given the URL. Its upstream entry names the token file in `secretHeaders` and the authority in `caFile`.

Every check of the stdio run applies, and one is added (24 in all): the token's text is in none of the run's files or output but the two token files. It searches every file in the run directory, what the run, the gate, the server and the `mcpack` commands printed, and what the gate answered the agent. It looks for the text itself: it wouldn't find an encoded copy, or one inside what the journal seals.

The run is in watch mode, so it shows none of enforce mode's checks on a remote server (the [login test](enforce-mode.md#the-login-test), the address rule).

## Three processes

```
run.ts                        the agent and the auditor
└─ gate.ts                    MCPack in proxy mode, in watch mode, started over stdio as a client starts a server
   └─ counting-upstream.mjs   the MCP server behind the gate, started by MCPack
```

- **`run.ts`** plays two roles. The agent is an SDK 2.x `Client` that starts `gate.ts` through the SDK's `StdioClientTransport`, as an MCP client starts a stdio server. The auditor reads the evidence sink's files and runs `mcpack journal verify`.
- **`gate.ts`** is the deployment: `createMCPackProxy` in front of one stdio upstream, with the checked-in manifest and its hash, the deployment keys, the journal (with the default file sink), and two roles: `agent` calls the two tools, `finance` is the rulebook's approver role and calls nothing. Stdio's caller is a static principal with role `agent`. It gives no `config.enforce`, so the copy runs in watch mode, and it says it is ready once `handle.metrics().copy.mode` is `'watch'`. It starts no approver listener: a watch copy makes no holds.
- **`counting-upstream.mjs`** is a real MCP server with two tools, `lookup_invoice` and `issue_refund`. Before it answers a `tools/call`, it appends the call to a ledger with the exact `arguments` and `_meta` it received, and the size of the gate's journal file as the call arrived (the gate passes it the file's path). The ledger counts deliveries, not effects: nothing in it deduplicates, so a second delivery of a call would show as a second line.

The agent sends a `_meta` of its own with every call (`requests.ts`): a key of its own, a `traceparent`, a `tracestate` and a `baggage`, each value unique to its request, and two keys of MCPack's with values it chose. A watch gate passes the first four on as sent (it forwards every key it doesn't always strip, even ones enforce mode would drop) and none of MCPack's.

The agent uses the SDK's `legacy` handshake, because `auto` would first start a short-lived second copy of the gate to probe for the 2026 protocol; MCPack would handle two copies anyway, through the journal every copy of a deployment shares ([Several copies of a deployment](journal.md#several-copies-of-a-deployment)).

## What each step shows

From a run (times change from run to run).

### Setup

```
PASS  setup     mcpack keys init: key IDs request r1, requestState s1, content c1, webhook w1, principal p1 (mode 600; keys never printed)
```

`mcpack keys init` writes the five deployment keys in the shape `fileKeyProvider` reads, with mode 600, and prints only their IDs.

### The agent

```
PASS  agent     connected to the gate over stdio (MCPack started the counting upstream)
PASS  gate      ready: handle.metrics().copy.mode is 'watch' (the gate came up in the mode this run's line says)
PASS  agent     tools/list: search_tools, declare_intent, call_tool (no schema dump)
PASS  agent     search_tools "refund an invoice": counting.issue_refund, counting.lookup_invoice, with schemas
PASS  agent     counting.lookup_invoice inv_1002 (needs no plan): ran, {"invoice_id":"inv_1002","customer":"cus_grace","amount":31000,"paid":true}
PASS  agent     counting.issue_refund inv_1001 1500 cents without a plan: forwarded, "Refunded 1500 cents on inv_1001 (delivery 2 at this upstream)." (enforce mode would refuse it; watch records that)
PASS  agent     declare_intent (counting.issue_refund, at most 2 calls and 27500 cents): approved by rule
PASS  agent     counting.issue_refund inv_1001 2500 cents under the plan: ran, "Refunded 2500 cents on inv_1001 (delivery 3 at this upstream)."
PASS  agent     counting.issue_refund inv_1002 25000 cents (over 10000): forwarded at once, not held, "Refunded 25000 cents on inv_1002 (delivery 4 at this upstream)." (enforce mode would hold it for finance; watch records that)
PASS  agent     delete_invoice (not a tool of the agent's role): "Unknown tool: delete_invoice", nothing delivered (watch mode still denies on role)
```

- `tools/list` gives MCPack's three tools, not the upstream's schemas. `search_tools` returns the role's tools that match the query, with their schemas.
- The gate has the upstream's ID, `counting`, in front of each of its tools' names ([tool names](proxy.md#tool-names)). The upstream itself, and so its ledger below, knows only `lookup_invoice` and `issue_refund`.
- `counting.lookup_invoice` needs no plan (`"needsPlan": false` in the rulebook), so it runs at once.
- `counting.issue_refund` needs a plan. In enforce mode a call without one is refused with `PLAN_REQUIRED`. A watch gate forwards it, and its `authorized` record says `wouldBe: { outcome: 'deny', stage: 'plan' }`.
- `declare_intent` names the tool and the plan's limits: 2 calls and 27,500 cents. They fit the rulebook's automatic caps for any role (`planCaps["*"]`: 5 calls and 50,000 cents), so the plan is approved by rule.
- A 2,500-cent refund under the plan runs. A 25,000-cent one is over the rulebook's `approvalThreshold` of 10,000 cents: enforce mode would hold it for role `finance`, and a watch gate forwards it at once and records `wouldBe: { outcome: 'hold', stage: 'rules' }`.
- A name outside the caller's role gets `Unknown tool`, as in enforce mode, and nothing is delivered. Watch mode blocks nothing *on risk*; identity, role and the always-on argument checks still refuse.

### The ledger

```
PASS  ledger    issue_refund inv_1002: delivered exactly once, arguments as sent (invoice_id before amount, not canonical order), _meta the agent's note, traceparent, tracestate and baggage as sent and none of the mcpack/ keys it also sent
PASS  ledger    lookup_invoice inv_1002, issue_refund inv_1001 (no plan) and inv_1001 (planned): delivered once each, arguments and _meta as sent (the agent's mcpack/ keys removed); 4 deliveries in all, in the order called
```

- The large refund's one delivery has its arguments as the agent sent them (`invoice_id`, then `amount`), not the canonical order enforce mode forwards. `plan_handle` is the gate's and is removed. Its `_meta` holds the agent's extension key, `traceparent`, `tracestate` and `baggage` and none of the `mcpack/` keys the agent also sent: no gate passes those on.
- This is the byte-identity claim of watch mode in the example's own words; [`test/watch-bytes.test.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/test/watch-bytes.test.ts) makes it with and without the gate, request by request, and says exactly what it covers: the tool's name, the arguments as `JSON.stringify` writes them, and the `_meta` after the removals the contract names.

### Stopping, then the audit

```
PASS  gate      stopped (stdin ended): handle.destroy() finished in 27 ms: the final drain ran, then the journal and the upstream closed
PASS  gate      exited with code 0; no MCPack: line on its stderr (but the machine's fsync warning, when its disk is slow)
PASS  ledger    read again after the gate stopped: unchanged, 4 deliveries; nothing reached the upstream during the shutdown
PASS  auditor   readFileSinkRecords and verifyEvidenceChain (sha384, c1/p1): 12 records, evidenceSeq 1-12, from the deployment's first record with none missing, every hash recomputed
PASS  auditor   the large refund's authorized record: wouldBe hold at rules (hold.threshold), and its facts, measure 25000 and target inv_1002, are what reached the upstream (25000 cents on inv_1002)
PASS  auditor   no record names a hold, and none is held or approved: watch holds nothing (where a hold exists, its held, approval, authorized and completed records carry one argHash)
PASS  auditor   the other records: for each of the 4 forwarded calls, authorized then completed (allow), of one decision, with wouldBe as enforce mode would have decided …
PASS  auditor   evidence before acting: as each of the 4 calls reached the upstream, the journal file already held its authorized record …
PASS  auditor   mcpack journal verify --json --checkpoints: no damage, no torn batch or checkpoint line, no divergence (3 checkpoints); the sink's last evidenceSeq 12 is the journal's
PASS  auditor   checkpoints.jsonl: the last checkpoint anchors the sink's last record (evidenceSeq 12, evidenceHead sha384:25f8c3daea68…); every checkpoint names the deployment's policyHash
PASS  all 23 checks in 1.9 s
```

- When the agent closes, the gate's stdin ends, and it awaits `handle.destroy()`: the last evidence goes to the sink, then the journal and the upstream close. The gate treats SIGTERM the same way, so a client that stops waiting and signals it still gets the whole shutdown.
- The gate's last line on its stderr is `e2e-gate: exit 0`, which `gate.ts` writes as it exits, and no line starts with `MCPack:` apart from two startup lines (one names the mode; one says that the gate starts the tool server `counting` as the gate's own user, and what that server could do) and, on a slow disk, the `fsync` warning.
- Once the gate has exited, the driver reads the ledger again: it must be unchanged, so nothing reached the upstream while the gate stopped. The upstream writes to the gate's stderr, so when that stream ends the upstream has exited too.
- The auditor reads the sink's files with `readFileSinkRecords` and recomputes every hash with `verifyEvidenceChain`, given the hash method and the content and principal key IDs that `keys init` printed. It also requires the records to start at `evidenceSeq` 1 and to end at the number of records, so none is missing.
- It reads what watch mode recorded. The large refund's `authorized` record says enforce mode would have held it (`wouldBe` hold at `rules`, rule `hold.threshold`), and its facts, the measure and the target the gate read from the arguments, are what the upstream received. The call with no plan says deny at `plan` (`plan.required`); the lookup and the planned small refund say nothing, because enforce mode would have allowed them. No record names a hold: a watch copy makes none. The one refusal is the call outside the role (`tool.unknown`), and nothing was refused on risk.
- Every record is accounted for, 12 in all: the deployment's first `checkpoint` and the gate's `start`, the only gate records (no `gap`, `alarm_gap`, `clock` or later `checkpoint` record), then an `authorized` and a `completed` record (both `allow`, of one decision) for each of the four forwarded calls, the plan, and the denied call. Every record carries one `policyHash`, the deployment's first record's, and so does every checkpoint.
- **Evidence before acting.** The gate writes a call's `authorized` record before the call may run, in watch mode as in enforce mode. The ledger notes the journal file's size as each call reached the upstream; the auditor copies that many bytes of the file and runs `mcpack journal verify --json` on the copy (it reads complete batches only, so a batch still being written is just the tail). For each call, those bytes hold its `authorized` record and not yet its `completed` one. This shows the record was *written to the file* before the call arrived, which is what an outside observer can see. It does not show the record was *durable* (`fsync`ed): bytes in the page cache read the same, so a gate that dispatched before its `fsync` could pass on some runs. Durability is the journal's own contract, tested in its multi-process suites.
- `mcpack journal verify --checkpoints` reads the journal offline: no damage, no divergence from the checkpoints in the sink, and the sink holds the journal's last evidence record. Verify reports an incomplete last batch (`tail`) or checkpoint line (`tornLine`) without failing, since while copies run it is a write in progress; after the gate has stopped it is a write cut off, so the auditor requires neither. No divergence says only that each checkpoint matches the journal, so the auditor also requires the last line of `checkpoints.jsonl`, written as the gate stopped, to anchor the sink's last record: the same `evidenceSeq` and `evidenceHead`.

### What moved to the enforce flow

These checks of the earlier version of the example need a hold, and a watch copy makes none. The `separate-user` CI job runs them with a gate that runs as another OS user: the developer approver's token file and the `createApproverClient` steps (`listHolds`, `getHold`, `decide` and the repeated and reversed decisions); the agent's check-backs before and after the approval, directly and through `call_tool`; the ledger check of the run on approval (one delivery, canonical arguments, `_meta` only `mcpack/execution-id` and `mcpack/idempotency-key` in MCPack's formats, neither the agent's); the audit of a hold's records in order (`held`, `approval`, `authorized`, `completed` and the refused deny, with one `argHash` across them, which `checkHoldArgHashes` in `ledger.ts` judges); and the denied `plan.required` refusal, which in enforce mode is a refusal and not a forwarded call.

## Breaking it on purpose

Each of these makes the run exit 1, at the check that guards the property. CI's `e2e-example` job runs every `MCPACK_E2E_FAULT` value and requires exit 1 and the fault's own `FAIL` line and its detail in the output (so a crash or a flake that also exits 1 does not pass), and a test (`test/e2e-faults.test.ts`) keeps the job and this table in step with the driver's list.

| Break | How | Where it fails |
|---|---|---|
| The large refund delivered twice | `MCPACK_E2E_FAULT=deliver-twice npm run example:e2e`: the upstream records the large refund (over the approval threshold) twice, as if the gate had sent it twice | `FAIL  ledger    issue_refund inv_1002: delivered exactly once, …`, with `issue_refund for inv_1002 was delivered 2 times, not once` |
| A delivery while the gate stops | `MCPACK_E2E_FAULT=deliver-at-shutdown npm run example:e2e`: when its stdin ends, the upstream records the large refund again | `FAIL  ledger    read again after the gate stopped: …`, with `5 deliveries after the shutdown, 4 before it` and `issue_refund for inv_1002 was delivered 2 times, not once` |
| An evidence record lost | `MCPACK_E2E_FAULT=drop-evidence npm run example:e2e`: one record is removed from the middle of the sink's first file before the audit | `FAIL  auditor   readFileSinkRecords and verifyEvidenceChain …`, with `evidence record 3 (input 1) follows evidence record 1: a record is missing or out of order.` |
| The sink's first record lost | `MCPACK_E2E_FAULT=drop-first-evidence npm run example:e2e`: the sink's first record is removed before the audit, as if the drain had never sent it | `FAIL  auditor   readFileSinkRecords and verifyEvidenceChain …`, with `the sink's first record is evidenceSeq 2, not 1: it is missing the deployment's first records …` |
| The evidence says another amount | `MCPACK_E2E_FAULT=view-differs npm run example:e2e`: the auditor is shown the large refund's record with 2,500 cents in its facts where 25,000 cents reached the upstream | `FAIL  auditor   the large refund's authorized record: …, measure 2500, …`, with `the record says measure 2500 on inv_1002, wouldBe hold at rules; the upstream received {"invoice_id":"inv_1002","amount":25000}` |
| The tail never anchored | `MCPACK_E2E_FAULT=drop-last-checkpoint npm run example:e2e`: the last checkpoint is removed from `checkpoints.jsonl` before the audit, as if the shutdown had not written it | `FAIL  auditor   checkpoints.jsonl: the last checkpoint anchors …`, with `the last checkpoint names evidenceSeq 2 (…), but the sink's last record is evidenceSeq 12 (…)` |
| A call delivered before its evidence | `MCPACK_E2E_FAULT=evidence-after-delivery npm run example:e2e`: for the large refund, the upstream notes the journal's size from its previous delivery, as if the gate had delivered the call before writing its `authorized` record | `FAIL  auditor   evidence before acting: …`, with `delivery 4 (issue_refund): when it arrived the journal held evidence through evidenceSeq 7, but its authorized record is evidenceSeq 9 and its completed record 10` |
| A key MCPack didn't make | `MCPACK_E2E_FAULT=fresh-run-key npm run example:e2e`: the upstream records a fresh random idempotency key for the large refund, a key a watch gate never sends | `FAIL  ledger    issue_refund inv_1002: delivered exactly once, …`, with `issue_refund for inv_1002 carried a mcpack/idempotency-key that MCPack never sends on a call it only watches: …` |
| A torn journal batch | `MCPACK_E2E_FAULT=torn-journal-tail npm run example:e2e`: the start of a batch is appended to the journal before the audit, as if a write had been cut off | `FAIL  auditor   mcpack journal verify --json --checkpoints: …`, with `the journal ends in an incomplete batch: {"offset":…,"bytes":20,…}` |
| A torn checkpoint line | `MCPACK_E2E_FAULT=torn-checkpoint-line npm run example:e2e`: an incomplete line is appended to `checkpoints.jsonl` before the audit | `FAIL  auditor   mcpack journal verify --json --checkpoints: …`, with `checkpoints.jsonl ends in an incomplete line` |
| An error on the gate's stderr | `MCPACK_E2E_FAULT=stderr-error-line npm run example:e2e`: when its stdin ends, the upstream writes `MCPack: at shutdown, the final drain failed (…); the shutdown went on.` to its stderr, which is the gate's | `FAIL  gate      exited with code 0; no MCPack: line on its stderr …`, with that line |
| An unreviewed rulebook | Change one byte of `examples/e2e/manifest.json`, for example `"calls": 5` to `"calls": 6`, and run `npm run example:e2e` | The gate refuses to start: `MCPack: the manifest's hash is sha384:… but config.manifest.hash is sha384:…. If the change was reviewed, update config.manifest.hash.` `npm test` fails too, in `test/e2e-manifest.test.ts`. Undo the edit afterwards. |

| The HTTPS server records a call twice | `MCPACK_E2E_FAULT=https-deliver-twice npm run example:e2e -- --upstream https`: the server records the large refund twice | `FAIL  ledger    issue_refund inv_1002: delivered exactly once, …`, with `issue_refund for inv_1002 was delivered 2 times, not once` |
| The token in an output | `MCPACK_E2E_FAULT=https-echo-token npm run example:e2e -- --upstream https`: the auditor is given an extra output that holds the token | `FAIL  auditor   the token appears in none of …`, with `the token appears in: an output added by this self-test` |
| Another certificate authority | `MCPACK_E2E_FAULT=https-wrong-ca npm run example:e2e -- --upstream https`: the gate's `caFile` holds the authority that signed nothing | `FAIL  agent     connect to the gate over stdio`, with the gate's `MCPack: upstream "counting" has a certificate MCPack doesn't trust (…); nothing was sent to it. …` |

Any other value of `MCPACK_E2E_FAULT` exits 2, and so does an `https-` value without `--upstream https`, or another value with it.

## The files

In [`examples/e2e/`](https://github.com/LoomLabs-Venture-Studio/MCPack/tree/main/examples/e2e):

| File | What it is |
|---|---|
| [`run.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/run.ts) | The driver: the agent and the auditor, one line per check |
| [`gate.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/gate.ts) | The deployment: `createMCPackProxy` with the manifest's hash as a literal, the keys, the journal, the roles and the static principal; it is ready on `metrics().copy.mode`, and stops with `await handle.destroy()`, and writes its exit code as its last line |
| [`counting-upstream.mjs`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/counting-upstream.mjs) | The upstream: an SDK 2.x stdio server with `lookup_invoice` and `issue_refund`, and its ledger, with the journal's size at each delivery; it plays the upstream's self-tests |
| [`counting-tools.mjs`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/counting-tools.mjs) | The two tools and the ledger, shared by the two servers |
| [`https-upstream.mjs`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/https-upstream.mjs) | The same upstream over HTTPS, which requires its token ([over HTTPS](#over-https)) |
| [`certificates.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/certificates.ts) | The HTTPS run's certificates and token, made with `openssl` |
| [`requests.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/requests.ts) | What the agent sends: its arguments and each request's `_meta`, also used by the byte-identity test |
| [`manifest.json`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/manifest.json) | The manifest: deployment `mcpack-e2e-example`, generation 1, evidence profile `facts`, the rulebook and the two tools' pins |
| [`ledger.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/ledger.ts) | The ledger's format; `canonicalise`, the example's own RFC 8785 canonical JSON, with no dependencies, so an auditor can copy the file; `checkWatchDelivery`: exactly one delivery, arguments as sent, the forwarded `_meta` and none of MCPack's keys; `checkDelivery`, the enforce flow's twin (canonical arguments, MCPack's two run keys); and `checkHoldArgHashes` |
| [`stripe.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/e2e/stripe.ts) | The Stripe check's key rule ([below](#the-stripe-check)) |

Their tests run in `npm test`: `test/examples-guard.test.ts` (the imports, and the routes around them, such as `createRequire`, `Function` or an aliased `require`), `test/e2e-manifest.test.ts` (the pins and the hash literal), `test/e2e-ledger.test.ts` (the ledger checker catches a second delivery, a key of MCPack's that arrives and a hash that differs, and `canonicalise` refuses what RFC 8785 refuses), `test/watch-bytes.test.ts` and `test/watch-seeded.test.ts` (what a watch gate forwards equals what the same client sends with the gate off), `test/e2e-faults.test.ts` (every self-test has its CI step and its row above), `test/e2e-https.test.ts` (the HTTPS server requires its token and lists the pinned tools) and `test/e2e-stripe.test.ts` (the key rule).

## Adapting it

To put the gate in front of your own stdio server, change the upstream and the roles in `gate.ts`, and write your rulebook into the manifest. These replace the hand work:

- **Pins: `mcpack manifest pins`.** `mcpack manifest pins --upstream counting -- node examples/e2e/counting-upstream.mjs` starts the command as proxy mode starts an upstream and prints the manifest's `tools` array for it ([Generating the pins](manifest.md#generating-the-pins)). `mcpack manifest hash <file>` then prints the hash for `config.manifest.hash`. In build and wrap mode, `manifestToolPins` computes the pins in code.
- **Keys: `mcpack keys init <file>`** writes a key file for `fileKeyProvider` ([`keys init`](journal.md#keys-init)).
- **Readiness: `handle.metrics().copy.mode`** says which mode the copy came up in. In enforce mode, `await listener.whenActive(signal)` resolves once the copy listens on the approver socket ([Several copies](approvals.md#several-copies)); in watch it rejects, because a watch copy never listens.
- **Approving from another process (enforce mode): `createApproverClient({ journal, token })`**, or from a terminal, `mcpack-approve list`, `show` and `approve` with `--journal <dir> --token-file <file>` ([The developer CLI](approvals.md#the-developer-cli-mcpack-approve)).
- **Stopping: `await handle.destroy()`**, on stdin's end and on SIGTERM, so the final drain sends the last evidence before the process exits ([Stopping a copy](journal.md#stopping-a-copy)).
- **Auditing: `readFileSinkRecords(dir)` and `verifyEvidenceChain`** ([The file sink](evidence.md#the-file-sink)), and `mcpack journal verify <journal.dir> --json --checkpoints <file>` ([`journal verify`](journal.md#journal-verify)).

Inside this repository, run `mcpack` as the package's own command with Node after a build (`node dist/bin/mcpack.js …`), as `run.ts` does.

The example keeps everything in one temporary directory so it can remove it. A deployment keeps `journal.dir` on a local disk that survives restarts, and its key file elsewhere. A deployment that enforces runs its gate as another OS user than its agent (docs/enforce-mode.md); its approvers present verified tokens over the approver API, and the developer approver is for local development.

## What it doesn't show

- **Enforce mode.** Holds, approvals and the run on approval need a gate under another OS user; see the `separate-user` CI job.
- **HTTP between agent and gate.** The agent reaches the gate over stdio, in both forms. Over HTTP, MCPack serves only callers whose bearer token its verifier accepts (`identity.verifier`), and the approver API wants a verified approver token for its own audience. Showing that without credentials needs a local token issuer, and the only one is in MCPack's own tests, not in the public API. An HTTP variant is left for a later release.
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
