---
phase: 18-gate-pipeline-and-declared-plans
plan: 15
status: complete
requirements: [R-25, R-26]
decisions: [D-18-05, D-18-14, D-18-43]
---

# 18-15 Summary: approval connectors, the approver client, the reference webhook connector, and hold-event delivery in a served deployment

Branch `feature/18-15-approval-connector`, from `feat/18-gate-pipeline` at 380a364 (not moved since). Node 22.23.3.

| Commit | What |
|---|---|
| b027707 | `feat(18-15): hold-event delivery in a served deployment` (Part A) |
| 1c53ca2 | `test(18-15): hold events in a served deployment` (Part A) |
| ced0078 | `feat(18-15): approval-connector interface, approver client and helper` |
| b17f732 | `feat(18-15): reference webhook connector example` |
| c564762 | `test(18-15): approval connectors AC-1 to AC-4` |
| 7da1fdf | `docs(18-15): approvals page` |
| (this) | `docs(18-15): summary` |

Each commit typechecks (source and tests) and passes the suite alone. ced0078 dips below the coverage floor until c564762 follows, as in 18-13.

## Part A: hold-event delivery in a served deployment (carry item from 18-14)

### The config shape

```ts
holdEvents?: {
  webhooks?: readonly { url: string | URL; scope: { tenant: string; roles: readonly string[] }; name?: string }[];
  subscribers?: readonly HoldEventSubscriber[];   // ADR-004's { name, scope, deliver }
}
```

Types `HoldEventsConfig` and `HoldEventWebhookConfig` (`src/types.ts`). The names follow ADR-004 decision 11 (`HoldEventSubscriber`, `scope { tenant, roles }`) and 18-14's carry suggestion.

### Startup checks (`readHoldEvents` in `src/serve.ts`, step 7 of `assemble`, before the engine exists)

- `holdEvents` must be an object with only `webhooks` and `subscribers`, each an array; at least one entry in all.
- **`config.keys` is required.**
  - With webhooks, the message names the webhook key, which signs every delivery.
  - With subscribers only, it names the content key, under which the duty finds each event's hold.
  - Every key provider loads all four purposes, so "webhooks without a webhook key" is "webhooks without `config.keys`".
  - D-18-43 / `assertDistinctPurposes` already refuses webhook key bytes shared with another purpose.
- **Each webhook:**
  - Only the keys `url`, `scope` and `name`.
  - `url` checked by `holdWebhookUrl`: `https:`, or `http:` to a loopback host.
  - `scope` checked by 18-14's `checkScope`, plus every role must be one of `roles`.
  - `name`: 1 to 128 characters; default `webhook <origin>` (deviation 2).
- **Each subscriber:** `name`, `scope` and `deliver` are read once. The duty gets a frozen wrapper with those values; `deliver` is called with the subscriber as `this`.
- **Names are unique across both lists.** A duplicate is refused by config path, never by value.
- **No refusal repeats a URL or a value.** Refusals give config paths and value kinds (`a string`, never `the string "…"`; `describeValue` would echo a string). A URL's scheme is the only part ever named.

### Wiring

- **One store.** `assemble` resolves `input.store ?? createMemoryStateStore()` itself and hands it to the gate, so the duty reads the outbox the gate writes. This is the same default the gate used.
- **The gate gains two internal members** (`src/gate.ts`, wiring only):
  - `now()`: the gate clock;
  - `holdEventMetrics()`: reads `GateOptions.holdEventStatus`, a getter `serve.ts` fills.
- **`startAssembled` builds and starts the duty after the keys load** (`startHoldEvents`):
  - each webhook is `webhookSubscriber({ name, url, scope, keyRing: keys.webhook, now: gate.now })`;
  - the duty is `createHoldEventDelivery(store, [...webhooks, ...subscribers], { contentKey: () => keys.content, now: gate.now, deadLetterRoles: (tool) => deadLetterRolesOf(rulebook, tool) })`;
  - it calls `await delivery.start()`, so startup resolves after the first outbox read;
  - the started duty is `Assembled.holdEventDelivery` (internal, set only on the started assembly, like `keys`).
- **`handle.destroy()` stops it.** It marks the slot destroyed and calls `delivery.stop()`. A handle destroyed before `startAssembled` finishes never starts a duty.
- **Status: `gate.holdEventMetrics()`**, beside `gate.holdMetrics()` and `gate.planMetrics()`. It returns `HoldEventDeliveryStatus` (read-through seq, unscoped, malformed, read and cursor failures; per subscriber queued, missed, acked, delivering, delivered, failures), or `undefined` without a duty. Like the other two it is internal; no public operator-metrics surface exists yet (CTO item 4).
- **`src/events/webhook.ts`:** the URL check moved into an exported (`@internal`) `holdWebhookUrl(value, where)`, which `webhookSubscriber` now calls. It has the same rule and the same message text. Startup uses it before the keys exist.

### Tests: `test/hold-events-served.test.ts` (34)

- **Signed delivery.** A served deployment (static caller, developer approver, test memory store, hand-moved gate clock) has a webhook to a `node:http` receiver on 127.0.0.1, plus an in-process class-based subscriber.
  - The webhook URL has a path and query; the default name and the status hold neither.
  - A new hold reaches the receiver: `content-type`, key ID `wh-1`, and a timestamp equal to the gate clock.
  - The public `verifyHoldWebhook` accepts it, with the `hold.created` event for the hold.
  - The same delivery fails as `bad_signature` against the content key (same key ID, other bytes).
  - The in-process subscriber gets the same event.
  - `gate.holdEventMetrics()` shows both delivered and acknowledged.
  - Approval and the run reach both as `hold.decided` and `hold.completed`.
- **Dead letter.** Subscribers scoped to `ops` and `ops-lead` hear `hold.created`, `hold.decided` and `hold.uncertain` (`deadLetterRolesOf`).
- **`destroy()` stops delivery.** A hold made after it reaches neither subscriber, even on a manual `poll()`, and the status is unchanged.
- **No duty** without `holdEvents`, or when the handle is destroyed before startup finishes: `holdEventDelivery` and `holdEventMetrics()` are undefined.
- **Read once.** A subscriber's name getter and scope changed after startup change nothing.
- **27 startup refusals**, each checked to contain neither `SECRET` nor `example.com`: kinds, unknown keys, empty lists, a URL given as a string, plain `http:` to a non-loopback host, other schemes with credentials, invalid URLs, scopes, an unknown role, names, duplicates (two unnamed webhooks to one origin; a webhook and a subscriber), bad subscribers. Also no keys (webhook and subscriber messages), and a valid mix of `https:`, `localhost` and `[::1]` webhooks with their default names.
- `test/serve.test.ts` and `test/wrap.test.ts` pin the new key `holdEvents`.

## Part B: plan 18-15

### `src/approver/connector.ts`

```ts
interface ApprovalConnector {
  present(view: HoldView, ctx: ApprovalConnectorContext): Promise<{ decision: 'approve' | 'deny'; attestation?: string } | undefined>;
  onEvent?(event: HoldEvent): Promise<void> | void;
}
interface ApprovalConnectorContext {
  readonly event: HoldEvent | undefined;   // undefined when a resync list found the hold
  decide(d: ApprovalConnectorDecision): Promise<ApprovalDecisionResponse>;   // bound to view.statementDigest
}
runApprovalConnector({ connector, client, receiver: { keyRing, toleranceSeconds?, now?, maxBodyBytes? } })
  → { listener(req, res), receive({ headers, body }) → status, idle() }
```

**18-14's receiver rules:**
- one `seen` map for the receiver's lifetime;
- `verifyHoldWebhook` over the raw bytes; the body is capped while it is read (default 1 MiB, `readLimitedBody`);
- 204 for every accepted delivery, duplicates included;
- on a processing error, the delivery's event IDs are deleted from `seen` before the 500.

**Answers:** 401 for every rejected delivery (the reason is not disclosed); 405 for anything but POST; 413 over the limit; a body that ends early drops the connection.

**What it does with a delivery:**
- **`hold.created`**: `client.getHold` with the connector's own token.
  - A hold that is unknown or invisible (404), or not pending, is skipped.
  - Otherwise `present` is called once per hold for the receiver's lifetime; the memory keeps at most 10,000 holds, oldest forgotten first.
  - A decision `present` returns is sent through `ctx.decide`.
  - A refusal the gate may lift (`request_key_unavailable`, `caller_check_unavailable`, `engine_unavailable`) is a processing error. The sender retries and the hold is presented again. Other refusals are final.
  - A decision that isn't `approve` or `deny` is a processing error.
- **Other events** go to `onEvent`.
- **`missed > 0`**: list the pending holds page by page (`limit` 100) and present those not yet presented (TM-66).

**Startup:** refused without a connector `present`, a client, or receiver options. A bad ring or tolerance is caught at once, through one `verifyHoldWebhook` call. Nothing is logged.

### `src/approver/client.ts`

`createApproverClient({ socketPath | url, token, timeoutMs? })` returns an `ApproverClient` with `listHolds`, `getHold`, `decide`, `listDeadLetters`, `getDeadLetter` and `act`, the six v0 routes.

- **`socketPath`:**
  - absolute, POSIX only (the listener's `POSIX_ONLY_MESSAGE` on Windows);
  - **checked before every request, so before any token is sent:** a socket (`lstat`, so not a symlink), its directory a real directory, both owned by this user, and the directory with no group or other bits;
  - otherwise `unsafe_socket` and nothing is sent (ADR-004 decision 10's developer-CLI rule, applied to every client).
- **`url`:** `https:`, or `http:` to a loopback host; no user name, password, query or fragment; a base path is kept.
- **`token`:**
  - an RFC 6750 `b64token` of at most 8,192 characters, so no header injection;
  - or a function asked before each request, whose failure or non-token result is `token_unavailable`;
  - kept only in a closure, never logged or repeated.
- **Answers:**
  - Lists and views are checked for shape; `getHold` and `getDeadLetter` give `undefined` for 404.
  - `decide` and `act` return `{ ok: false, reason }` at any status, and `{ ok: true }` at 200.
  - `decide` sends only `decision`, `statementDigest` and `attestation`.
  - A hold ID outside `[A-Za-z0-9_-]{1,128}` is a `TypeError` with nothing sent.
- **Failures:** everything else is an `ApproverClientError` with a `code` (the listener's fixed codes, `http_error`, `bad_response`, `timeout`, `network`, `unsafe_socket`, `token_unavailable`) and `status`. Messages are fixed text: never the token, URL, socket path or body; system errors give their `code` only.
- **Limits:** the timeout defaults to 30 s; an answer is read up to 16 MiB.

### `examples/approval-webhook-connector.ts`

It uses the package entry only (`../src/index.js`, with a note to import from `@llvs/mcpack`) and is typechecked through `tsconfig.test.json`'s `include`.

- `approvalCard(view)` builds a card from the display fields only:
  - facts, with a shortened fact shown by its size;
  - `requestDisplay`;
  - `requester` as `subject via clientId (issuer)`;
  - `agentStatement` labelled;
  - expiry and `selfApproval`.
- `stubScreen(policy?)` answers a card at once, or keeps `decide` for `answer(holdId, …)` later. It never auto-answers a self-approval card.
- `screenConnector(screen)` turns the screen into an `ApprovalConnector`.
- `startApprovalWebhookConnector({ screen, webhookKeyRing, approver, host?, port?, now? })` listens with `node:http` (127.0.0.1 by default) and returns the webhook URL to configure.

### `docs/approvals.md` (mkdocs `nav`: `Approvals: approvals.md`)

Everything in the 18-13 docs carry item:
- the approver listener: socket default and 0700 directory, loopback opt-in, TLS through a proxy with `allowedHosts`, TM-62, POSIX only, options, `close()`;
- who may call it: the API's own audience, rule AR;
- the v0 routes and status table, the decision body and answers, attestations (TM-67, `SignedAction`);
- `HoldView`, with its rendering rules: screens render `requestDisplay` and `requester`, never `request` or `requesterExact`; the facts, `mixedScript` and `nonAscii`; `agentStatement`; echoing `statementDigest`; pending only;
- the 8 KiB held-request limit, the 1 KiB facts limit and held-result truncation with the marker text (G10);
- `callerStatus`, `proofVerifiers`, and `developerApprover` with a TM-64 warning admonition;
- `handle.approvals`;
- dead letters and the override role;
- hold-event config, types, payload, wire format, receiver rules and a `verifyHoldWebhook` snippet;
- approval connectors and the client, the reference example, and a chat-app (Slack-style) sketch with no dependency;
- what MCPack records.

README and `docs/docs.md` are untouched.

### Tests: `test/approval-connector.test.ts` (26)

The setup starts the example connector on 127.0.0.1. Then a served deployment (OIDC verifier, roles, rulebook, keys whose webhook key is shared with the connector) gets `holdEvents.webhooks` pointing at the connector, and an approver listener on a socket the connector's client already names. The duty is polled by hand.

- **AC-1:**
  - The card is built from the display fields (target, measure, effect, request, requester, agent's words).
  - BOB's token decides; the handler runs exactly once; the view says completed and approved by finance.
  - The next events update the screen (`hold.decided` executing, `hold.completed`) and present or run nothing.
  - A redelivery of the same events (new signature) is 204 and changes nothing.
  - **Later answer:** the card waits, the hold stays pending, the stub's `answer` approves, the call runs once, and a second answer is refused.
- **AC-2:** deny. The view says denied by finance, the call never runs, and the screen gets `hold.decided` denied.
- **AC-3:**
  - Six forgeries naming a real pending hold are 401: signed with another key under the real key ID, body changed after signing, body re-serialised, unknown key ID, no signature headers, 301 s old.
  - Nothing is presented or run, and the hold stays pending.
  - Then the genuine delivery is 204 and runs the call once; its replay is 401 and changes nothing. GET is 405.
- **AC-4:**
  - **The agent's MCP-audience token:** the genuine event's view is 401, so the webhook answers 500. The duty's failures reach 2 with nothing delivered or acknowledged; the retry was processed again, which proves `seen` was cleared. Nothing is presented, the hold is pending, the call never runs.
  - **CAROL (lead):** the hold is 404, nothing is presented or decided, and the delivery is acknowledged.
  - **Direct decisions** with the agent's token or a forged token: `invalid_token` 401, the token absent from the message, no run.
  - **No client** is created without a valid token (six bad forms).
- **Receiver rules** (fake client): duplicates processed once; a processing error clears `seen`, so the retry processes in full while an already-presented hold isn't presented again, and attestations are passed on; retryable, final and invalid decisions; skipped holds and `onEvent`; resync paging on `missed`; the 10,000-hold bound; 413 and a body ending early; `idle()`; a failure while answering drops the connection; startup refusals.
- **Client:**
  - every route over the socket as BOB and ERIN, including a dead letter settled, its idempotent repeat, and a `not_found` refusal;
  - loopback TCP by URL, with a base path giving the fixed 404 codes;
  - non-JSON, wrong-shape, 418, oversized, cut, slow, TLS-to-plain and refused-connection answers (no message contains the token or the address);
  - a token function asked per request, with failure modes that send nothing;
  - six socket refusals (mode 755 directory, symlinked socket, symlinked directory, plain file, missing, another user) with nothing sent;
  - 12 option refusals that repeat neither token nor URL, and the Windows refusal.
- **Example and entry:** the card's shortened fact, missing fields and escaped request; the stub's self-approval rule; the package entry's exports.

## Deviations

1. **No `reason` in the connector's decision.** The plan's `present` returned `{ decision, reason?, attestation? }`. The v0 decision route takes only `decision`, `statementDigest` and `attestation`, and refuses any other key (18-13, accepted). So a `reason` would be dropped silently or break the call. A service that wants a reason recorded can put it inside its attestation.
2. **A webhook's default name is `webhook <origin>`, not 18-14's `webhook <origin><path>`.** Incoming-webhook URLs often carry their secret in the path. The name is stored (`outbox-cursor/<name>`) and reported (status), so a path in it would persist and leak the secret. Two webhooks to one origin therefore need names. `webhookSubscriber`'s own default (internal, unused by the wiring) is unchanged.
3. **`holdEvents` needs `config.keys` for in-process subscribers too.** The duty looks holds up under the content key; without deployment keys the gate's content key is a private per-process key. Every enforce deployment with a rulebook has keys anyway.
4. **Scope roles are checked against `roles`** (typo protection), beyond 18-14's creation checks.
5. **`src/events/webhook.ts`:** the URL check was extracted into `holdWebhookUrl` (same rule, same text), not only exported. Startup needs it before keys exist.
6. **Additions to the plan's interface:**
   - `ctx.decide`, for a person who answers later (a chat app can't answer within the webhook's 30 s);
   - `onEvent?`, to update a message when a hold is decided elsewhere, completes or expires;
   - `ApproverClientError`, so callers can branch on a code.
7. **The client covers the dead-letter routes too**, for 18-16 and operators. It runs the socket checks before every request.
8. **The example is the connector side only.** A public-API deployment with a rulebook can't start outside tests in Phase 18 (D-18-07), so the test assembles the deployment and the example connects to it.
9. **`handle.destroy()` doesn't wait for the duty's position writes**: `destroy` is synchronous and `stop()` is fire and forget. The timers are cleared and deliveries aborted at once; a position not yet written is written with the next acknowledgement after a restart (at least once).
10. **The status is internal** (`gate.holdEventMetrics()`), as `holdMetrics` and `planMetrics` are.

## ADR-004 change log for Phase 20 (D-18-14)

1. **Decision 11, configuration.**
   - `holdEvents { webhooks?: [{ url, scope, name? }], subscribers?: HoldEventSubscriber[] }` is how a deployment configures "an in-process callback and a signed webhook".
   - At least one entry; `keys` required; scope roles must be configured roles; names unique across both and at most 128 characters; a webhook's default name is `webhook <origin>`.
   - The duty starts after the keys load and stops with `handle.destroy()`.
2. **`ApprovalConnector`** (D-18-05, change-log item 5):
   - `present(view, ctx) → { decision, attestation? } | undefined`; `onEvent?(event)`;
   - `ApprovalConnectorContext { event, decide }`, with `decide` bound to the view's `statementDigest`;
   - no `reason`, since the v0 decision has none.
3. **`runApprovalConnector` receiver contract.**
   - 204, 401, 405, 413 and 500.
   - `seen` for the receiver's lifetime, cleared of a failed delivery's event IDs.
   - `hold.created` triggers a fetch and one presentation per hold; other events go to `onEvent`; `missed` triggers a resync of pending holds.
   - Retryable refusals fail the delivery.
4. **`createApproverClient` / `ApproverClient` / `ApproverClientError`.**
   - The six v0 routes as methods.
   - Socket checks before every request (decision 10's CLI rule, for every client).
   - URL rule: `https:`, or loopback `http:`.
   - Token: a string or a function.
   - Error codes as listed above.
5. **Operational metrics:** the delivery status is the internal `holdEventMetrics()`.

## Public API additions (package entry)

- **Functions:** `createApproverClient`, `runApprovalConnector`.
- **Class:** `ApproverClientError`.
- **Types:**
  - `ApproverClient`, `ApproverClientOptions`, `ApproverClientErrorCode`;
  - `ApprovalConnector`, `ApprovalConnectorContext`, `ApprovalConnectorDecision`, `ApprovalConnectorReceiver`, `ApprovalConnectorReceiverOptions`, `RunApprovalConnectorOptions`;
  - `HoldEventsConfig`, `HoldEventWebhookConfig`.
- **Config key:** `MCPackConfig.holdEvents`.
- `ApprovalConnector` follows ADR-004's change-log name; the client and helper names are the plan's.
- No new dependencies (root `package.json` unchanged), no environment variables.

## Gates (Node 22.23.3, head 7da1fdf)

- `npm run typecheck`, `npm run typecheck:test` (now including `examples/`) and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 63 files, 2,889 tests pass (2,829 before, plus 60).
  - Statements 99.83% (7,247 / 7,259; branch baseline 99.82%), branches 98.65%, functions 99.66%, lines 100%.
  - `client.ts` and `connector.ts` are at 100% statements.
  - The 12 uncovered statements are the same 12 as before, all in files this plan doesn't touch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- The plan's verify loop passes: AC-1 to AC-4 are present, the test file passes, `grep -q examples tsconfig.test.json` and `grep -q approvals.md mkdocs.yml` pass, and `package.json` is unchanged. Both new test files passed three consecutive runs.
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats of 1,000 calls per class).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 (not judged):

  | Run | Gp′ − B1′ HL, N=1 | N=32 | G0′ − B1′ HL, N=1 | N=32 |
  |---|---|---|---|---|
  | branch, run 1 | 0.45 ms | 25.817 ms | 0.02 ms | 0.909 ms |
  | branch, run 2 | 0.502 ms | 24.998 ms | 0.16 ms | 0.542 ms |
  | base 380a364, same session | 0.311 ms | 24.758 ms | 0.11 ms | 1.535 ms |

  The machine was loaded (load average about 1.7, with 18-17 in parallel). The base measured the same N=32 level in the same session. Nothing in this plan is on a call's path: the duty runs only with `holdEvents`, which the harness doesn't set.
- Privacy: the grep over tracked files, the new files and every commit message prints nothing. There are no absolute local paths and no raw invisible or BiDi characters (two `\u202e` literals in the new test were caught and written as escapes before commit). A scan of every tracked file finds only the four known pre-existing ones (`test/holds.test.ts`, `test/http-edge.test.ts`, `test/ingress.test.ts`, and a spike red-team results file): the hygiene carry item, which 18-17's chore commit addresses.

## For the CTO

1. **Default webhook name** (deviation 2): accept `webhook <origin>`? Should 18-14's internal `webhookSubscriber` default drop the path too?
2. **No `reason`** in the connector's decision (deviation 1).
3. **`holdEvents` needs keys** even for in-process subscribers (deviation 3).
4. **Where operators read metrics.** `holdMetrics`, `planMetrics` and now `holdEventMetrics` are all internal on `Gate`, so nothing public exposes them. A `handle.metrics()` (or similar) is a public API decision for 18-21 or the board.
5. **Merge with 18-17.** A trial `git merge-tree` against `feature/18-17-mrtr` gives conflicts in five files:
   - `src/gate.ts`, `src/serve.ts`, `src/types.ts`, `test/serve.test.ts`, `test/wrap.test.ts`;
   - all are adjacent additions (`holdEvents` beside `holdPrompt` in `CONFIG_KEYS`, `MCPackConfig` and the key pins; `holdEventStatus` beside `holdPrompt` and `requestStateKey` in `GateOptions`; `HoldEventSlot` beside 18-17's `KeySlot`);
   - whichever lands second keeps both sides.
6. **Board-visible items.** Item 4 (new public exports) gains `createApproverClient`, `runApprovalConnector`, `ApproverClientError` and the connector types. Item 6 (outbound webhook calls) is now reachable from config through `holdEvents.webhooks`.

## Carry items

- **18-16:**
  - build `mcpack-approve` on `createApproverClient`; its socket checks already run before every request;
  - `docs/approvals.md` has no CLI section yet;
  - the default socket path rule is in `src/approver/listener.ts`.
- **18-21:**
  - README / `docs/docs.md` should point to `docs/approvals.md`.
  - 2.0 upgrade notes:
    - the new config key `holdEvents` and the new exports;
    - `tsconfig.test.json` now includes `examples/`;
    - `holdEvents` refusals and the default webhook name.
  - The board-visible list (item 6 above).
- **Later:**
  - a public operator-metrics surface (CTO item 4);
  - align `webhookSubscriber`'s default name (CTO item 1).
- **Phase 19:**
  - the delivery duty under duty locks (one duty per process until then);
  - `runApprovalConnector`'s `seen` and presented memory are per process, so several receiver instances need a shared check of their own (documented).
