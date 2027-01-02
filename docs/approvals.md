# Approvals (v2.0)

A rulebook can hold a tool call for a person to approve: a refund above a threshold, a deletion in production, a message to more than a hundred people. The agent gets a `hold_id` and checks back later. Someone with the right role looks at exactly what will run and approves or denies it. On approval, MCPack runs the call itself, at most once, and the agent's next check-back returns the result.

MCPack doesn't ship an approval screen. It ships the pieces a screen is built on:

- **The approver API**: its own listener (a Unix socket by default), where approvers present their own bearer tokens to list, read and decide holds.
- **Hold events**: signed webhooks (or in-process subscribers) that tell a screen a hold needs attention. An event never approves anything.
- **Approval connectors**: a small interface and a helper that wires any approval tool (a chat app, a ticket queue, an internal page) to a verified webhook receiver and the approver API in a few lines.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). A deployment with a rulebook keeps its holds, approvals and dead letters in [the journal](journal.md), so they survive restarts and are shared by every copy of the deployment on its machine; the rulebook itself is sealed in [the manifest](manifest.md).

## How a held call is approved

1. The agent calls a tool. The rulebook (or a risk engine) says the call needs a person: the agent gets a `HeldResult` with a `hold_id`, and MCPack writes a `hold.created` event in the same store batch as the hold.
2. The hold-event duty sends the event to each subscriber whose scope covers the hold: its tenant, and its approver role.
3. The approval tool fetches the hold's `HoldView` from the approver API with its **own** token, and shows it.
4. A person approves or denies. The decision goes back through the approver API with the view's `statementDigest`, so it binds to exactly what was shown.
5. On approval, MCPack re-checks the plan, the policy and (if configured) the caller's status, then runs the stored request once, with the hold's idempotency key. The agent's check-back with the `hold_id` returns the result.

Nothing the agent sends can pick the plan, start the run or approve the hold.

## Holds from several rules

More than one rule can hold one call (the rulebook's thresholds and conditions, the rule engine and a configured risk engine). The hold asks **one approver role**:

- When the engines that hold a call name different approver roles, the call isn't held: it is refused with `hold.approvers_incompatible` (a plan, with `plan.approvers_incompatible`). The `denied` record names that rule first and then every engine's hits, so the operator can see which rules disagreed. Change a rule so they agree.
- More than 16 distinct rules in one hold is refused with `hold.too_many_rules`.
- On approval the gate re-checks the call against exactly what was approved. If the rules now hold it for other rules (from another engine, or for another approver role), the run is refused with `rules.other_hold`, and the approver decides again on a new call. Rules on the person's session ([contracts §3.6](contracts.md#36-sessions-public-stable)) are judged with the session as it is then, so an approval can end because one of the person's agents reached more data, or got an answer that couldn't be checked, while the call waited.
- **A hold made by an earlier development build** can't be compared, so it is ended at the first start of a build that has these rules (`hold.legacy`; a plan, `plan.legacy`), and the agent asks again.

## When the tool server changes

An approval is for one tool server and one account. In proxy mode, when MCPack starts with another `id`, command, argument, variable or secret for a tool server, every hold still waiting for one of its tools and every open plan that names one, with the calls that wait under it, ends before anything is served ([what counts, and what MCPack can't see](proxy.md#when-the-tool-server-or-its-credential-changes)):

- **The approver** sees the hold leave the waiting ones with a `hold.expired` event. Its view has the status `expired` and `refusal: 'upstream_changed'`, and a late decision is answered `already_decided`.
- **The agent** gets, at its check-back: `This call did not run. The tool server it was held for, or MCPack's access to it, has changed. Call the tool again to ask for a new approval.` A plan that ended is refused as one that isn't valid, and the agent declares again.
- **Asking again works at once.** What ended stops counting toward the person's open plans, waiting holds and above-cap requests of the day. The creation rate and the deployment-wide count stay. A hold that is denied, or expires by itself, still counts until its original end.
- **A run already going** settles as usual.
- **A dead letter can still be settled** while the rulebook has a rule for its tool, but not run again while the server differs, and its `ProofVerifier` isn't asked, so "not done" needs [the override role](#dead-letters-and-the-override-role). `redispatch` answers `{ ok: true, status: 'uncertain', refusal: 'upstream_changed' }`, with a `dead_letter` record that names `hold.upstream_changed`. Once the old server and credential are back, under a higher generation, it can be run again, unless it was made under a plan: that plan has ended too.
- **After a key change,** an approval can end without its own record or event, and then still counts toward the limits ([which key changes](journal.md#which-key-changes-cost-a-record)).

**When MCPack can't tell whether a hold or plan was recorded.** A call that would be held, or a `declare_intent`, whose commit didn't resolve (a durable-wait timeout, a journal failure) answers `UNAVAILABLE: The server couldn't confirm whether this call was recorded. If it was, it may still be held for approval and run. (decision <id>)`. It gives no advice to retry, because the batch may still land as an ordinary hold or plan: look for the hold in the approver API before repeating a call. It writes no record of its own.

## When the rulebook changes

An approval is also for one rulebook. After a start with another one, nothing that waits is ended, but nothing made under the old one can be used: an approved call isn't run (`status: 'refused'`, `refusal: 'policy_changed'`), and a plan is refused as expired where the tool still needs a plan, also when its approval comes only now. In enforce mode the start says how many there are, beside those it ended:

```
MCPack: 3 call holds and 2 plans were made under another rulebook and can't be used while this one is in force.
```

With the same rulebook back, under a higher generation, they can be used again until they expire or their limits are used up. A plan that is used up is counted too. A call that somebody approved meanwhile can't: that refusal is final. Adding, removing or renaming a tool server changes the rulebook too. Watch mode says nothing about them, because a watch copy approves nothing and refuses no call for its plan.

## The approver API

### Starting the listener

```ts
const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools, roles, keys,
  manifest,                                     // { file, hash }: the rulebook is the manifest's
  journal: { dir: '/var/lib/mcpack/payments' }, // holds, approvals and dead letters
  identity: {
    issuers: [{ issuer: 'https://login.example.com', namespace: 'corp', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
    verifier,                                   // an OAuthTokenVerifier, e.g. from @llvs/mcpack-oidc
    resources: {
      mcp: 'https://mcp.example.com',           // the agents' endpoint
      approver: 'https://approver.example.com', // the approver API's own audience
    },
  },
  roleMapping: (principal) => roleOf(principal),
});

const listener = await server.createApproverListener();
// listener.address → { socketPath: '/var/lib/mcpack/payments/approver/approver.sock' } (the deployment's default)
```

- **A Unix socket by default**, at `<os tmpdir>/mcpack-<uid>/approver.sock`, or at `socketPath` (an absolute path of at most 103 bytes). With a journal the default is per deployment (see [Several copies](#several-copies)).
  - The socket's directory is created with mode `0700` when missing. An existing one must be a real directory (not a symlink), owned by the process user, with no group or other permission bits; anything else refuses startup. Node can't see which user connects to a socket, so the directory's permissions decide who can.
  - The socket is set to `0600` and removed on `close()`.
  - A file already at the path is removed only if it is a socket nobody answers on (a leftover). Without a journal, a live socket or any other file refuses startup and is left alone, so two processes can't share one socket path. With a journal, the copies of a deployment share it (below).
- **Loopback TCP only when asked for**: `createApproverListener({ tcp: { host: '127.0.0.1', port: 0 } })` (`127.x.x.x`, `::1` or `localhost`). `Host` and `Origin` are checked (default: the loopback names). Any local process can take a loopback port before you do (TM-62) and collect the approver tokens sent to it, so prefer the socket.
- **Anything else is refused.** To serve approvers over a network, put a TLS-terminating proxy in front of a loopback listener and name its public host in `allowedHosts` (and `allowedOrigins`). Write every entry in lower case: an entry with a capital letter is refused at startup, so the same configuration means the same on every SDK. Direct TLS on the listener is not in this release.
- **POSIX only** in this release. On Windows, `createApproverListener` refuses to start (named pipes are planned).
- Options: `maxBodyBytes` (default 64 KiB), `requestTimeoutMs` (30,000), `headersTimeoutMs` (15,000).
- `handle.destroy()` closes every approver listener the handle created, with or without a journal, at the start of its shutdown ([Stopping a copy](journal.md#stopping-a-copy)). A listener that closes stops listening at once and answers the requests it has begun, so an approver whose decision is in flight hears what became of it; what isn't answered after 5 s (with a journal, plus `durableWaitTimeoutMs`), or when `destroy()` ends, is cut. With a journal, another copy then takes the listener duty over. Calling `listener.close()` first is fine too.

### Several copies

A deployment with a journal may run as several copies on one machine: Claude Desktop, for example, starts two processes for one stdio server, and some clients start a short-lived probe process first. Every copy can call `createApproverListener()`; one of them listens.

- **The listener is a single duty.** `createApproverListener()` resolves at once in every copy. The copy holding the listener duty binds the socket, and its `listener.active` is `true`; the others stand by (`active` is `false`) and try again every 5 seconds. `handle.metrics().approverListener.active` reports the same.
- **A watch copy never listens.** Without `config.enforce` the deployment runs in watch mode, and `createApproverListener()` resolves a listener that binds nothing (with neither a verifier for approvers nor `developerApprover`, it rejects, as in enforce mode): `active` stays `false`, no socket or directory is made, and the operator log gets one line, `MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.` `whenActive()` rejects at once with `MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.` (so the `.catch` in the example below is also what a script that serves a deployment in either mode needs). `handle.approvals.decide` and `act` answer `watch_mode` there, and an approver API served over its queue answers HTTP 409 `{"ok":false,"reason":"watch_mode"}`; lists and views answer as in enforce.
- **Waiting for it: `listener.whenActive(signal?)`** resolves once `listener.active` is `true`, with nothing to poll.
  - In the copy that listens it resolves at once, as it does without a journal, where the listener is active until closed. A standby copy's resolves when it takes the duty over and has bound the socket, which may never happen: give it a `signal` (for example `AbortSignal.timeout(60_000)`).
  - It rejects with the signal's `reason` when `signal` aborts first. When `listener.close()` (or `handle.destroy()`) comes first, it rejects with `Error('MCPack: the approver listener closed before this copy listened.')`, and so do calls made after.
  - At the call, the listener's state comes first: a closed listener rejects, and an active one resolves, before an already-aborted signal is looked at.
  - A resolved promise stays resolved. After this copy loses the duty, a new call waits again.
- **Takeover.** When the listening copy exits, a standby copy listens within one retry interval (5 seconds). When it is paused (stopped, or hung), another copy takes over about 15 to 16 seconds after its last beat, once its heartbeat has stood still for 15 seconds on that copy's own steady clock (a copy that has just started waits a full 15 seconds first): it sends a health request to the socket, and replaces the socket only when that gets no answer. A socket file nobody answers on (a crashed copy's) is replaced; a live socket, or any other file, is left alone and logged. Approvals, dead-letter actions and holds work the same whichever copy listens: every copy reads and writes the same journal.
- **Two copies binding at once.** When two copies bind the approver socket at the same moment (a takeover's short overlap), the one whose socket was replaced no longer removes the other's socket when it stops. A narrower race remains: another copy renaming its socket into place between the check and the removal. It costs that copy its socket until its next heartbeat (at most about 1 second), when it binds again.
- **Over loopback TCP, use a fixed `port` with several copies.** With `port: 0`, two copies holding the listener duty at the same moment (a takeover's overlap) each listen, on two different ports.
- **The default socket** is the deployment's: `<journal.dir>/approver/approver.sock` when that path fits the 103-byte limit for socket paths, otherwise `<os tmpdir>/mcpack-<uid>/<deployment.id>.sock`. `mcpack-approve --journal <journal.dir>` follows the same rule.
- **One listener per copy.** A second `createApproverListener()` in the same copy is refused until the first is closed. `listener.close()` gives the duty up, so another copy takes it at its next try.
- **Reads catch up first.** Lists, single holds, dead-letter views, check-backs and `search_tools` read the journal as other copies left it. A copy that sees a higher configuration generation (a newer manifest started beside it) answers none of them (the API answers 503; a check-back or `search_tools` gets the generic refusal), gives up the listener at once, finishes its runs in flight and exits.

### Who may call it

Every request needs `Authorization: Bearer <token>`. Cookies are never read.

- **Verified approvers.** The token is checked by `identity.verifier` for the approver API's own audience, `identity.resources.approver`. A token must carry exactly that one audience: an agent's token for the MCP endpoint is refused here (401), and an approver's token is refused at the MCP endpoint. `roleMapping` turns the approver's principal into a role.
- **A person who signs in at two issuers counts as two.** Self-approval and per-person limits go by issuer and person together.
- **Rule AR** decides which holds an approver sees and may decide: the hold's tenant must be the approver's; the approver's role must be the hold's `approverRole`, one of its `alsoApprovedBy` roles, or, for a plan hold, one of its `approverRoles` (each of which must approve). Nobody approves their own call (`self_approval`). For agents that sign in as themselves, see [agents with their own identity](agent-identity.md).
- **The developer approver**, for local development only (below).

Every refusal before the route runs is a fixed answer that repeats nothing from the request. Nothing is logged.

### Routes (v0)

| Request | Answer |
|---|---|
| `GET /v0/holds?status=&cursor=&limit=` | `{ holds: HoldView[], next? }`: the holds this approver may decide. `status` filters (every status without it); pages of 50, `limit` up to 100; pass `next` as `cursor`. |
| `GET /v0/holds/{holdId}` | `HoldView`, or 404, also for a hold in another tenant or outside the approver's roles |
| `POST /v0/holds/{holdId}/decision` | `ApprovalDecisionResponse` |
| `GET /v0/dead-letters?cursor=&limit=` | `{ items: DeadLetterView[], next? }`: dead letters this operator's dead-letter role may act on |
| `GET /v0/dead-letters/{holdId}` | `DeadLetterView`, or 404 |
| `POST /v0/dead-letters/{holdId}/action` | `DeadLetterActionResponse` |

A decision body is `{ "decision": "approve" | "deny", "statementDigest": "…", "attestation"?: "…" }` and nothing else (another key is 400). The answer comes once the decision is durable and the run has started or been refused: `{ ok: true, status: 'executing' }`, `{ ok: true, status: 'denied' }`, or `{ ok: true, status: 'refused', refusal }` when the approval's own checks refused the run (for example `caller_inactive`). The run's outcome arrives through `GET` and events.

### Statuses

| Status | When |
|---|---|
| 200 | Done, including an approval whose run was refused at its checks (`status: 'refused'`) |
| 400 | `attestation_invalid`; a malformed body, action or query, or more than one `Host` line on TCP (`invalid_request`) |
| 401 | A missing, malformed or refused token (`invalid_token`) |
| 403 | `self_approval`, `override_required`; a refused `Host` or `Origin` |
| 404 | `not_found`: unknown, or not this approver's; an unknown path |
| 405, 413, 415 | Wrong method; body too large (`attestation_too_large` and `record_too_large` are 413 too); not `application/json` |
| 409 | `already_decided`, `stale_statement`, `stale_execution`, `attempt_limit`; `watch_mode` (a watch copy approves nothing: its approver listener never listens, so this reaches only an API you serve over its queue) |
| 410 | `expired`, `request_deleted` |
| 503 | `request_key_unavailable`, `caller_check_unavailable`, `engine_unavailable`, `clock_unavailable` (the server's clock went backwards), or a store failure (`unavailable`): retry later; the hold stays pending. `journal_unavailable`: the journal couldn't take the decision in time; [look at the hold](#after-a-503-journal_unavailable) before you decide again |

A refusal's body is `{ "ok": false, "reason": "…" }`; the listener's own refusals, and `journal_unavailable`, are `{ "error": "…" }`.

### After a 503 `journal_unavailable`

Usually nothing was recorded, and the hold is as it was. But when the disk or the write lock held the decision up for longer than `journal.durableWaitTimeoutMs`, it may still be recorded after the answer. **An approval recorded that late never runs the tool**, unless the approver decides again and that decision is taken. Get the hold before you decide again.

MCPack tells and shows only what is on disk. While the first decision waits for the disk, the hold is still shown and listed as it was, and an [approval connector](#approval-connectors) presents it again when the delivery is retried. Whoever decides meanwhile, you or another approver, waits for it too, for at most `journal.durableWaitTimeoutMs`: if it lands, you get the hold's status and the other approver `already_decided`; if it is lost, the new decision is taken afresh and waits for the disk in its turn; if it is still waiting, the answer is `journal_unavailable` again. That limit is for each wait: an answer can take several times as long when the decisions before it are lost one after another.

`expired` is told in the same way, only once it is on disk. Until then the answer is `journal_unavailable`, even past the hold's time, because an approval that another copy took in time can still be recorded, and the call then runs.

The same holds for what another copy recorded. A copy can read another copy's decision a moment before that copy has flushed it, and a power cut would then undo it. So the copy you ask flushes the journal itself before it answers or shows such a decision, unless it already knows that it is on disk. That takes one flush. If the disk doesn't manage it within `journal.durableWaitTimeoutMs`, a decision is answered `journal_unavailable` and a view or list fails (503 `unavailable` from the approver API; `handle.approvals.get` and the others reject): try again.

The agent's check-back follows the same rule. Until a decision is on disk, the agent reads that the call is held, or running, as before it. An agent that asks after the hold's time is told that it expired and did not run only once no approval can be recorded any more; until then it reads that the call is held. To know that, the copy must write to the journal. So a call can read as held long past its `expires_at`: for as long as a copy that stopped after a disk failure, or that is stuck, keeps the journal's write lock ([when the disk is slow or fails](journal.md#when-the-disk-is-slow-or-fails)). No approval is taken meanwhile. Once that copy is stopped, the next check-back says that the call expired.

The same call sent again names the hold that is already there only once that hold is on disk; until then the answer is `UNAVAILABLE`, as to the first call. That answer carries the first one's decision ID, the one on the hold's `held` record, and no new record is written. And a call under a plan that an approver just denied reads that the plan is still waiting for approval until the denial is on disk. If that can't be known within `journal.durableWaitTimeoutMs`, the call gets the generic refusal.

| Status | What it means |
|---|---|
| `pending` | The decision isn't recorded, or not yet. Decide again. If the first decision is recorded meanwhile, it wins: the same decision again gets the hold's status, another one `already_decided`. |
| `executing` | An approval was recorded: yours, too late to run, or another approver's, which is running. Get the hold again in a few seconds. |
| `failed` | Your approval was recorded too late. The tool was not called, and the usage is given back. The approval is used up: the agent has to ask again. If the copy stops before this is on disk, the hold becomes `uncertain` instead, still charged. (`failed` is also how another approver's run ends when a tool without side effects returns an error. The view doesn't tell the two apart; the hold's `completed` evidence record has `call.not_sent` when nothing was sent.) |
| `denied`, `refused`, or `approved` for a plan | The decision was recorded, and stands. |
| `expired` | The hold ended before a decision was recorded. The agent has to ask again. |
| `completed` | Another approver's approval ran. |
| `uncertain` | The copy that took the approval stopped before it could settle it, or another approver's run has no known outcome. It is a [dead letter](#dead-letters-and-the-override-role). |

The same goes for a dead-letter action, its repeat and its views. `settle_done` or `settle_not_done` recorded late stands. A `redispatch` recorded late doesn't run: the hold is the same dead letter again, and the same operator can run it again.

**Attestations** are optional and opaque: base64url, at most 4 KiB, recorded unchanged in the approval's evidence and never verified by MCPack (TM-67). A screen should show one as unverified. To bind a signature to one decision rather than to the statement (which an approval and a denial share), sign the decision's `SignedAction`; its digest is recorded as `actionDigest`.

## What a screen shows: `HoldView`

| Field | What it is |
|---|---|
| `holdId`, `kind` (`call` or `plan`), `tool` | Which hold; `declare_intent` for a plan hold |
| `status`, `decided`, `refusal` | Where it stands; the latest decision; why an approved run was refused, or `upstream_changed` on a hold a changed tool server ended |
| `statement`, `statementDigest` | What the approver reviews and may sign, and the digest a decision must carry. `statement.facts` are the facts the gate computed; `statement.expiresAt` is the hold's expiry |
| `requestDisplay` | Exactly what will run, as JSON text with invisible characters made visible. **Render this.** |
| `request`, `requestSalt` | The same request, exact, for recomputing `statement.requestDigest`. **Never render it.** |
| `requester` | Who asked, as verified when the hold was created, its strings escaped. **Render this.** |
| `requesterExact`, `requesterSalt` | The exact identity, present only when escaping changed it, for recomputing `statement.requesterDigest`. **Never render it.** |
| `plan` | The plan's limits and usage, its targets escaped; null without a plan. A limit of 1,000,000,000 means none was set: show it as such (`mcpack-approve` prints `no limit`) |
| `agentStatement` | The agent's own description of its goal, escaped |
| `selfApproval` | True when this approver would be refused as approving their own call |

Rules for an approval screen:

- **Render `requestDisplay` and `requester`, never `request` or `requesterExact`.** In every string a view shows, control characters, BiDi controls and other invisible characters are written as visible `\u{…}` escapes, so `acct-42` and `acct-4\u{200b}2` look different. The exact forms exist only to recompute digests.
- **The facts are the gate's**, computed from the arguments: the target in full (never shortened or hashed), each part of a composite target as its own fact (`target.repo`, `target.branch`), the measure with its unit, the effect. `mixedScript: true` means the target mixes Unicode scripts (a look-alike such as a Cyrillic `о` in `prod-db`); `nonAscii: true` means it has characters outside ASCII. Show both prominently.
- **`agentStatement` is the agent's words**, not a fact. Label it as such and never let it stand in for a fact: a goal saying "5 cents" next to a measure of 250,000 means 250,000.
- **Echo `statementDigest`** in the decision. If the hold changed, the decision is refused (`stale_statement`).
- **While pending only.** The request, the requester and their salts appear only while the hold is pending. A decided hold keeps its status, digest, decision and refusal.

## Size limits: the held request and the held result (G10)

- **The held request** (the canonical `{ tool, arguments }`) must fit **8 KiB**. A larger call is denied with the generic refusal, not held (evidence fact `hold.request_too_large`). At startup MCPack warns about a holdable tool with a string argument that has no `maxLength`: give it one.
- **The facts** must fit 1 KiB; a call whose mandatory facts don't fit is denied, not held (`hold.facts_unshowable`).
- **The held result.** The result of a run on approval is handed out only once it is on disk: while the disk or another copy holds it up, the agent reads that the call was approved and is running, and can ask again. A risk engine with `evaluateResponse` has checked it by then, once. It is kept for the agent's check-back for 24 hours, up to **8 KiB** of JSON. A longer result keeps its text content cut to fit, followed by one text item: `[MCPack: this result was cut to fit 8 KiB; its full length was N bytes.]`. Other content items are dropped from a cut result, and `isError` is kept. A tool whose held results matter in full should return a reference (an ID or a URL) rather than the data.

## Configuration

### `callerStatus`

Asked before an approved call runs: is the person who asked still allowed to?

```ts
callerStatus: async (principal, { tool, role }, signal) => directory.isActive(principal.subject, { signal }),
```

`principal` is the caller as verified when the call was held. `false` refuses the run for good (`status: 'refused'`, `refusal: 'caller_inactive'`). A throw, or no answer within 5 s, refuses that decision (`caller_check_unavailable`, 503) and leaves the hold pending. One answer is reused for up to 30 s while a decision retries. Without the hook, an approved call runs without asking.

### `proofVerifiers`

One function per tool with a rulebook `deadLetter`, to confirm that a dead letter's run had no effect upstream:

```ts
proofVerifiers: {
  issue_refund: async ({ tool, proofRef, idempotencyKey, executionId }, signal) =>
    (await payments.lookupByIdempotencyKey(idempotencyKey, { signal })) === undefined,
},
```

Only `true` counts as proof. `false`, a throw or no answer within 5 s leaves settling as not done an override (below). In proxy mode, the verifier isn't asked about a dead letter that was made for another tool server, address or credential than this start's: it would look at the wrong account. The record then says `proofVerified: false`, as for a tool without a verifier. Nor is it asked once the stored request is gone, because the idempotency key went with it; the action's evidence record then has no `proofVerified`. Settling the latest run deletes the request, so an earlier run can then only be settled as not done by an override. MCPack can't see a change behind an own tool, a wrapped server, or the same address and credential. Then the verifier is asked, may look at the new account, find nothing and confirm wrongly: check the old account yourself.

### `developerApprover`

For local development only: a static approver whose bearer token is read from a file.

!!! warning "Inert in 2.0"
    In 2.0 the developer approver approves nothing. With `config.developerApprover` set, enforce mode refuses to start (the `developer_approver` check fails), and a watch copy makes no holds, so it has nothing to approve. The option is kept for 2.1's same-user work; the rest of this section describes it as designed.

```ts
developerApprover: {
  principal: { issuer: 'static', subject: 'dev-approver', tenant: 'local', userKey: '["static","dev-approver"]', role: 'finance' },
  tokenFile: '/dev/shm/mcpack-approver/approver.token', // one token, 43 to 512 base64url characters
},
```

- The token file must be a regular file (not a symlink), owned by the process user, mode `600` or stricter. It is read once when the approver listener starts; no error repeats it.
- The developer approver is accepted only by the approver listener, which is always local (the socket, or opt-in loopback TCP). Startup refuses it for a deployment that serves HTTP (`identity.resources.mcp` set).
- The principal's `role` must be one of `roles`, and its `tenant` the callers' for it to see their holds. Its approvals are recorded with `approverKind: 'static'`.
- Decide with its token from a terminal with [`mcpack-approve`](#the-developer-cli-mcpack-approve).

!!! warning "TM-64: the developer approver gives no protection against a local agent"
    Any process running as the same OS user can read the token file, including an agent that can run commands. Such an agent can approve its own holds. The same is true of any approver credential kept on that machine. Use the developer approver only where that is acceptable, and verified approver tokens everywhere else.

### `handle.approvals`

The approver API is a thin HTTP adapter over the in-process approval queue, `handle.approvals` (ADR-004 `ApprovalQueue`). Host code holding the handle can call it directly with a verified approver `Principal`; it is never reachable over MCP.

| Method | Route it backs |
|---|---|
| `list(approver, { status?, cursor?, limit? })` | `GET /v0/holds` |
| `get(approver, holdId)` | `GET /v0/holds/{holdId}` |
| `decide(approver, holdId, { decision, statementDigest, attestation? })` | `POST /v0/holds/{holdId}/decision` |
| `deadLetters(operator, { cursor?, limit? })` | `GET /v0/dead-letters` |
| `deadLetter(operator, holdId)` | `GET /v0/dead-letters/{holdId}` |
| `act(operator, holdId, action)` | `POST /v0/dead-letters/{holdId}/action` |

## Dead letters and the override role

A run on approval whose outcome is unknown (its handler timed out, or its copy died mid-run) becomes a **dead letter**: status `uncertain`. Nothing re-runs it automatically. (A first run that was never sent is no dead letter: the hold is `failed`, and the agent is told that nothing was sent and that the approval is used up, so it must ask again.) Its request is kept for the tool's `deadLetter.retentionDays` (default 7), and an operator settles it. The end counts from that moment by MCPack's clock, before the sweep has deleted the request: the views no longer show it, and `redispatch` answers `request_deleted`.

```ts
rulebook: {
  tools: {
    issue_refund: {
      // …
      sideEffects: 'once',                                       // 'none' never makes a dead letter
      handlerTimeoutMs: 30_000,
      deadLetter: { role: 'ops', overrideRole: 'ops-lead', retentionDays: 7 },
    },
  },
}
```

- **`settle_done`**: the call did take effect; an optional `resultRef` (an upstream ID) is recorded.
- **`settle_not_done`** with a `proofRef` the tool's `ProofVerifier` confirms: the call had no effect; its reservation is released.
- **`settle_not_done` without confirmed proof is an override**: only the tool's `overrideRole` may do it, and only with a written `reason` (at most 500 characters). It is recorded as an override. `overrideRole` must differ from `role`.
- **In proxy mode, after the tool server, its address or its credential changed,** the `ProofVerifier` isn't asked: it would look at the new account, find nothing and confirm wrongly. Check the old account yourself. "Not done" then needs the override, so for a tool without an `overrideRole` only "done" can be recorded until you add one and start again. With the old server and credential back, the verifier is asked again. MCPack can't see a change behind an own tool, a wrapped server, or the same address and credential. Then the verifier is asked, may look at the new account, find nothing and confirm wrongly: check the old account yourself.
- **Settle a tool's dead letters before you take its rule away.** Nobody can see or settle a dead letter whose tool isn't served any more, or whose rule has lost its `deadLetter`. In enforce mode each start says how many there are ([the line](journal.md#messages)). A call that was still going when its copy stopped is a dead letter only later, so the first start may not count it.
- **`redispatch`**: run it again, naming the latest execution, which must be `uncertain`; it carries the same idempotency key. A tool server or handler that ignores the key can apply the call twice. At most 8 attempts per hold. Rules on the person's session count what the call's own earlier run added, so a rule on a data class that the tool itself reaches can refuse the run again (`rules_changed`): settle the dead letter. The agent's next call meets the same rule: with the rule in `hold.when` it is held and runs once approved, with `denyIf` it is refused until the [session](sessions.md) ends.
- **A run that was never sent doesn't count as the latest.** When MCPack can't reach or verify the tool server (proxy mode; one that MCPack started and that has gone counts too), or a `redispatch` is [recorded too late](#after-a-503-journal_unavailable), the run's execution is `failed` with `notSent: true`, its usage is given back, and the hold is the same dead letter as before. Run it again by naming the same execution as the first time. Each such run counts toward the 8.
- **`httpStatus` on an execution** is the HTTP status the tool server answered with instead of a result. It doesn't prove that nothing happened: a gateway can send one after the work was done.

Each action carries the hold's `statementDigest` and the execution it acts on: a digest that no longer matches is refused (`stale_statement`), and so is an execution that is no longer the one to act on (`stale_execution`). The `DeadLetterView` (the request, the caller, the execution history and the idempotency key) is served only to the tool's dead-letter roles, in their tenant.

When the journal refuses a settlement for what is in its record, trying again doesn't help. The answer comes at once: `record_too_large` when it is too large, otherwise 503 `unavailable` (`handle.approvals.act` rejects). The hold stays as it was, and MCPack says why on stderr:

```
MCPack: a dead letter of "issue_refund" can't be settled: the journal refuses the record (record_too_large). Trying again doesn't help.
```

## Hold events

### Configuration

```ts
holdEvents: {
  webhooks: [
    { url: 'https://approvals.example.com/mcpack/hold-events', scope: { tenant: 'corp/t1', roles: ['finance'] } },
    { url: 'https://ops.example.com/hooks', scope: { tenant: 'corp/t1', roles: ['ops'] }, name: 'ops-pager' },
  ],
  subscribers: [myInProcessSubscriber], // any HoldEventSubscriber { name, scope, deliver }
},
```

- **Keys.** `holdEvents` needs `keys`. Webhook deliveries are signed with the deployment's `webhook` key, which you share with receivers; startup refuses a key whose bytes another purpose also uses, so sharing it never hands out another key.
- **Scope.** Each webhook or subscriber hears only about holds in its tenant whose roles include one of its `roles` (each must be one of `roles`): the same filter the approver API applies. A dead letter also reaches the tool's dead-letter and override roles. Holds with no tenant reach no one.
- **URL.** `https:`, or `http:` to a loopback host only: even hold IDs and timing tell an observer about approval activity. A URL can carry credentials, so it is never repeated in a refusal, a name or a metric.
- **Names.** At most 128 characters, unique across webhooks and subscribers; a name keys the subscriber's stored delivery position. A webhook's default name is `webhook <origin>` (scheme, host and port only), so two webhooks to one origin need names.
- **Lifecycle.** Delivery starts once the keys load and stops with `handle.destroy()`. With a journal it is a single duty across the deployment's copies: the copy holding it reads only the journal entries after the stored positions and delivers; when another copy takes the duty over, it goes on from the stored positions, so a subscriber may get an event again under the same `eventId`.
- **Position.** It also moves past events outside the subscriber's scope, without a delivery, while the subscriber has none of its own waiting or dropped, so one that gets no holds doesn't keep events in the journal. A scope widened at a restart starts from that position: events already passed aren't sent. List the pending holds.

### Events

| Type | Meaning |
|---|---|
| `hold.created` | A hold is waiting for a decision |
| `hold.decided` | Approved or denied, or a dead letter re-dispatched (`executing`) |
| `hold.completed` | Completed, failed or refused, or a dead letter settled |
| `hold.uncertain` | The run's outcome is unknown: now a dead letter. At most once per execution: a tool error that arrives afterwards for the same execution adds an evidence record (`hold.after_uncertain`), not a second event |
| `hold.expired` | Expired or closed undecided, or ended because the tool server changed |

An event carries only `v`, `eventId`, `type`, `holdId`, `kind`, `status`, `approverRole` (plus `approverRoles` for a plan hold), `seq` and `at`: no arguments, facts, identities or results. A receiver that needs more asks the approver API with its own token. **An event never authorises anything**: no MCPack endpoint accepts one, and a forged one could at most prompt a screen to refresh.

Delivery is **at least once, in `seq` order**. Deduplicate by `eventId`. An event is delivered only once the change it reports is on disk, whichever copy made it, so a power cut never undoes what a receiver was told.

### The webhook wire format

- `POST <url>`, `content-type: application/json`, body `{"events":[…],"missed":n}`.
- `mcpack-webhook-timestamp`: the gate's time, whole seconds.
- `mcpack-webhook-key-id`: the signing key's ID.
- `mcpack-webhook-signature`: `v1=` and the lowercase hex HMAC-SHA-256, under that key, of the timestamp, a `.`, and the body bytes exactly as sent.
- Any 2xx acknowledges the whole delivery. Anything else, including a redirect (never followed), fails it; it is retried after 1 s, doubling up to 60 s. A delivery not answered within 30 s is abandoned and retried.
- At most 100 events per delivery. Each subscriber keeps at most 1,000 undelivered events; past that the oldest are dropped and the next delivery's `missed` counts them. On `missed`, list the pending holds to resynchronise: the approver API is the source of truth.
- A subscriber with no stored position starts at the beginning of the outbox.

### A subscriber that doesn't answer

The journal keeps a hold event (about 0.5 KB) until every webhook and subscriber in the configuration has acknowledged it or a later one, or, having none of its own waiting, has passed it as outside its scope. That includes the events past a subscriber's 1,000. So one that never answers an event of its own keeps that one and all after it, and the journal grows with every hold. `handle.metrics().holdEvents.subscribers` shows each one's `failures` and its position, `ackedThroughSeq`.

Take one that is gone out of `holdEvents`, in the configuration of every copy, and restart the copies: the copy that compacts the journal goes by its own list. This needs no new `deployment.generation`. Then:

- **The events** that the others have acknowledged are dropped at the next [compaction](journal.md#compaction), which a running copy does at least daily; all of them when no webhook or subscriber is left.
- **Its stored position** stays, one small record. Added again under the same name, it goes on from there. Events dropped in between don't come, and `missed` doesn't count them: list the pending holds to resynchronise.

### Receiving webhooks: `verifyHoldWebhook`

```ts
import { verifyHoldWebhook } from '@llvs/mcpack';

const seen = new Map<string, number>(); // one for the receiver's lifetime

// in your POST handler, with the raw body bytes:
const verdict = verifyHoldWebhook({ headers: req.headers, body: rawBytes, keyRing: webhookKeys, seen });
if (!verdict.ok) return respond(401); // malformed | unknown_key | bad_signature | stale | replayed
try {
  await handle(verdict.events, verdict.missed); // verdict.duplicates were seen before and left out
  respond(204);
} catch {
  for (const event of verdict.events) seen.delete(event.eventId); // so the retry carries them again
  respond(500);
}
```

Receiver rules:

- Keep **one `seen` map** for the receiver's lifetime: it holds accepted signatures and event IDs until they leave the tolerance window (5 minutes by default, `toleranceSeconds`), so a captured delivery can't be replayed and a redelivered event is handled once. Several receiver instances need a shared check of their own.
- Verify the **raw body bytes**, never a re-serialised body, and cap the body size.
- Answer **2xx to every accepted delivery**, duplicates included, or the sender retries it.
- If handling an accepted delivery fails, **delete its event IDs from `seen`** before answering an error.
- **Never delete signature entries** (keys starting `v1=`) from `seen`, for example to cap its size. The verifier remembers, for each map, the highest time of any entry it removed itself, and refuses as `stale` a delivery at or below it, so a step back of the receiver's clock can't reopen a replay; clearing the map keeps that memory. It knows nothing of entries you delete: a replay of a delivery whose signature entry you deleted would be accepted inside the tolerance window.
- `keyRing` is the deployment's webhook ring as shared with you: the active key and any retired during a rotation.

## Approval connectors

### The interface

```ts
interface ApprovalConnector {
  /** Show a pending hold; return a decision now, or undefined to decide later with ctx.decide. */
  present(view: HoldView, ctx: ApprovalConnectorContext): Promise<{ decision: 'approve' | 'deny'; attestation?: string } | undefined>;
  /** Optional: every other event (decided, completed, uncertain, expired), e.g. to update a message. */
  onEvent?(event: HoldEvent): Promise<void> | void;
}

interface ApprovalConnectorContext {
  readonly event: HoldEvent | undefined; // undefined when a resynchronising list found the hold
  decide(decision: { decision: 'approve' | 'deny'; attestation?: string }): Promise<ApprovalDecisionResponse>;
}
```

### Wiring one up

```ts
import { createServer } from 'node:http';
import { createApproverClient, runApprovalConnector } from '@llvs/mcpack';

const receiver = runApprovalConnector({
  connector: myConnector,
  client: createApproverClient({ socketPath: '/run/mcpack/approver.sock', token: () => tokens.approverToken() }),
  receiver: { keyRing: webhookKeys },
});
createServer(receiver.listener).listen(8080, '127.0.0.1'); // behind a TLS proxy for anything but loopback
```

`runApprovalConnector` applies the receiver rules above and then, for each new event:

- **`hold.created`**: fetches the view with the client's own token. A hold the token can't see (404), or that is no longer pending, is skipped. Otherwise `present` is called once per hold for the receiver's lifetime, and a decision it returns is sent at once, bound to the view's `statementDigest`.
- **Any other event** goes to `onEvent`.
- **`missed`** makes it list the pending holds and present those it hasn't.

It answers 204 once the delivery is handled, 401 to a delivery that fails verification, 405 to anything but POST, 413 to a body over `maxBodyBytes` (default 1 MiB), and 500 when handling fails (the API unreachable, the connector throwing, a decision the gate can't take yet: `request_key_unavailable`, `caller_check_unavailable`, `engine_unavailable`, `clock_unavailable`, `journal_unavailable`, or a refusal reason this version doesn't know), or when it carries events already seen while another delivery is still being handled (that one may yet fail). Every event of a delivery is handled, also after one failed. After a 500 the sender retries: the events that failed are processed again, and their holds presented again, but the others are not. The sender keeps retrying until the delivery is answered 204, so a hold that keeps failing is tried until it is no longer pending. A decision refused with `clock_unavailable` (503: the server's clock went backwards) is retried like the other temporary refusals, and the hold stays pending until it is decided. `present` should return promptly: the sender gives up on a delivery after 30 s. For a person who answers later, return `undefined` and keep `ctx.decide`. `receiver.receive({ headers, body })` does the same for a body your framework already read.

### The approver client

`createApproverClient({ socketPath | url | journal, token, timeoutMs? })` covers the six v0 routes: `listHolds`, `getHold`, `decide`, `listDeadLetters`, `getDeadLetter`, `act`. It takes exactly one of `socketPath`, `url` and `journal`.

- **`socketPath`**: before every request, and so before any token is sent, the client checks that the path is a socket (not a symlink), owned by its own user, in a directory that is not a symlink, owned by its own user, with mode `700`. Otherwise it sends nothing (`unsafe_socket`).
  - A socket that isn't there yet (no listener has bound it) is not an unsafe one: the client sends nothing and throws `network` with the message `MCPack: no approver listener is listening at this socket yet; no token was sent.` Try again later.
- **`journal`**: the deployment's `journal.dir`, an absolute path (POSIX only). The client finds the socket as `mcpack-approve --journal` does (see [Several copies](#several-copies)), so it reaches whichever copy listens.
  - The socket is `<journal.dir>/approver/approver.sock` when that path fits the 103-byte limit. Otherwise it is the socket the listener duty recorded in the journal. That one isn't computed, because it depends on the listener's own temporary directory and user, or on its own `socketPath`.
  - The client looks before each request until it finds one, then keeps it for its life (every copy of a deployment uses the same path). A journal that names no socket yet is `network`, with the message above.
  - The lookup may read the whole journal (up to the 100 MiB compaction size), so it counts against the request's `timeoutMs`; the client pays it once. Creating the client reads nothing.
  - The socket it finds is then checked as for `socketPath`.
- **`url`**: `https:` (a TLS proxy in front of the listener), or `http:` to a loopback host only; no user name, password, query or fragment.
- **`token`**: the connector's own bearer token for `identity.resources.approver`, or a function asked before each request (for tokens that expire). It is never logged or repeated.
- `getHold` and `getDeadLetter` give `undefined` for 404. `decide` and `act` return refusals (`{ ok: false, reason }`) as answers. Anything else throws an `ApproverClientError` with a `code` (`invalid_token`, `invalid_request`, `not_found`, `unavailable`, `http_error`, `bad_response`, `timeout`, `network`, `unsafe_socket`, `token_unavailable`, …) and the HTTP `status` when there was one. Error messages never contain the token, the URL or the answer's body.

**An approver tool in another process.** The deployment listens; the tool, run as the same OS user, needs only the journal directory and its own token:

```ts
// The deployment (every copy runs this; one of them listens).
const listener = await server.createApproverListener();
// Optional: wait until this copy listens. A standby copy may never, so bound the wait.
await listener.whenActive(AbortSignal.timeout(60_000)).catch(() => undefined);

// The approver tool, in its own process.
import { ApproverClientError, createApproverClient } from '@llvs/mcpack';

const client = createApproverClient({ journal: '/var/lib/mcpack/payments', token: () => tokens.approverToken() });
try {
  for (const hold of (await client.listHolds({ status: 'pending' })).holds) present(hold);
} catch (error) {
  if (!(error instanceof ApproverClientError && error.code === 'network')) throw error;
  // No copy listens yet, or none could be reached: nothing was sent. Try again later.
}
```

### The reference connector

[`examples/approval-webhook-connector.ts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/examples/approval-webhook-connector.ts) is a complete webhook connector with a stub screen: it turns each view into a card built only from the display fields, lets the screen answer at once or later, and updates cards as events arrive. MCPack's tests run it end to end against a served deployment.

### A chat-app connector (Slack-style sketch)

A sketch with no dependencies: post a message with two buttons, and decide when someone presses one. The chat API URLs are placeholders.

```ts
const waiting = new Map<string, ApprovalConnectorContext['decide']>();

const chatConnector: ApprovalConnector = {
  async present(view, ctx) {
    const facts = Object.entries(view.statement?.facts ?? {}).map(([k, v]) => `${k}: ${typeof v === 'object' ? '(shortened)' : v}`);
    await fetch('https://chat.example.com/api/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${chatBotToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: '#approvals',
        thread: view.holdId,
        text: [
          `${view.tool} needs approval`,
          ...facts,
          `Requested by ${view.requester?.subject} via ${view.requester?.clientId ?? 'unknown client'}`,
          `Will run: ${view.requestDisplay}`,
          `The agent says (unverified): ${view.agentStatement ?? '-'}`,
        ].join('\n'),
        buttons: [{ id: `approve:${view.holdId}`, label: 'Approve' }, { id: `deny:${view.holdId}`, label: 'Deny' }],
      }),
    });
    waiting.set(view.holdId, ctx.decide);
    return undefined; // a person answers later
  },
  async onEvent(event) {
    waiting.delete(event.holdId);
    await fetch('https://chat.example.com/api/messages/update', {
      method: 'POST',
      headers: { authorization: `Bearer ${chatBotToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ thread: event.holdId, status: event.status }),
    });
  },
};

// The chat app's button callback, after verifying the chat platform's own request signature:
async function onButton(buttonId: string, presser: ChatUser): Promise<void> {
  const [answer, holdId] = buttonId.split(':') as ['approve' | 'deny', string];
  const decide = waiting.get(holdId);
  if (decide === undefined || !(await mayApprove(presser, holdId))) return;
  const result = await decide({ decision: answer });
  if (result.ok) waiting.delete(holdId);
}
```

The connector's token decides with the connector's approver role. If different people in the channel must approve with their own identities, give each decision that person's own approver token (`createApproverClient` per person) rather than one shared token, so MCPack's evidence names who approved.

**A shared token hides self-approval.** MCPack compares the identity of the token that decides with the caller's, not the person who pressed the button. With one shared token, a person can approve their own agent's call: the connector has to check that, or use each person's own token.

## The developer CLI: `mcpack-approve`

`mcpack-approve` is a command that ships in the package. It lists, shows and decides holds through the approver API, with the same client as an approval connector (`createApproverClient`), so it sees and decides exactly what its token's approver may. There are two ways to use it, by the token in its token file:

- **A verified approver token** (for example a JWT your identity provider issued for `identity.resources.approver`). The CLI is then an ordinary approver: the approver API verifies the token like any other, `roleMapping` gives its role, rule AR applies, and the evidence says `approverKind: 'verified'`. This works with any deployment that serves the approver API with `identity.verifier`, including one that serves HTTP. See [with a verified approver token](#with-a-verified-approver-token).
- **The developer approver's static token**, for local development only. The deployment must enable [`developerApprover`](#developerapprover); the token is accepted only on the local socket (or opt-in loopback TCP), never for a deployment that serves HTTP, and the evidence says `approverKind: 'static'`. Mind TM-64 below. See [with the developer approver](#with-the-developer-approver).

!!! warning "TM-64: an agent that can run commands can approve its own holds"
    Any process running as your OS user can read the token file and run `mcpack-approve`, including an agent with shell access: it can list its own holds and approve them. That holds for the developer approver's static token, and for any approver credential kept on that machine. This is a documented, accepted residual risk (T-18-16-01, TM-64). It is why the static developer approver is off by default, is accepted only on the local socket (or opt-in loopback TCP) and only when `developerApprover` is configured, and is refused for any deployment that serves HTTP. Use it only where an agent approving its own calls is acceptable. Everywhere else, approvers keep their verified tokens where the agent can't reach them: another machine or OS account, or an approval screen.

### Install and run

```sh
npm install @llvs/mcpack
npx mcpack-approve --help
```

The package's `bin` entry installs it as `node_modules/.bin/mcpack-approve`. It needs nothing beyond the package and its required peer, and reads no environment variables. Like the approver listener it is POSIX only in this release: on Windows every command exits 1 with the listener's POSIX-only message.

### With a verified approver token

Write the approver's own token, issued for the approver API's audience (`identity.resources.approver`), to a file only you can read, and point the CLI at the deployment's approver listener:

```sh
# However your identity provider issues it; the file must be mode 600 or stricter.
# /dev/shm is in memory on Linux. On macOS, which has none, use any private file.
rm -rf /dev/shm/mcpack-approver && mkdir -m 700 /dev/shm/mcpack-approver && (umask 077 && my-idp-cli token --audience https://approver.example.com > /dev/shm/mcpack-approver/approver.token)
mcpack-approve list --status pending --socket /path/to/approver.sock --token-file /dev/shm/mcpack-approver/approver.token
```

The token must be one RFC 6750 bearer token (letters, digits, `-._~+/`, then any `=` padding), at most 8,192 characters. An agent's token for the MCP endpoint is refused here (401): one token never serves both. Tokens expire: when the API answers 401, run the whole command again for a fresh one. The directory is gone after a restart, and on many systems after your last logout, and then another account can take the name; `rm` or `mkdir` then fails and nothing is written. If the name stays taken, use another name for the directory, here and in `--token-file`.

### With the developer approver

Enable the developer approver, start the approver listener on its default socket, and write the token file both sides read:

```sh
# One token of 256 random bits, in a file only you can read (mode 600 from the start).
# Run the whole line for the first token and for each fresh one.
rm -rf /dev/shm/mcpack-approver && mkdir -m 700 /dev/shm/mcpack-approver && (umask 077 && node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))" > /dev/shm/mcpack-approver/approver.token)
```

The directory is gone after a restart, and on many systems after your last logout, and then another account can take the name; `rm` or `mkdir` then fails and nothing is written. If the name stays taken, use another name for the directory, here, in `tokenFile` and in `--token-file`.

```ts
const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools, roles, keys, manifest,
  journal: { dir: '/var/lib/mcpack/payments' },
  identity: { static: { issuer: 'static', subject: 'stdio', tenant: 'local', userKey: '["static","stdio"]', role: 'agent' } },
  developerApprover: {
    principal: { issuer: 'static', subject: 'dev-approver', tenant: 'local', userKey: '["static","dev-approver"]', role: 'finance' },
    tokenFile: '/dev/shm/mcpack-approver/approver.token',
  },
});
const listener = await server.createApproverListener(); // <journal.dir>/approver/approver.sock
```

Run `mcpack-approve` as the same OS user. For a deployment with a journal, as here, pass `--journal <journal.dir>`: it finds the deployment's socket by the [same rule](#several-copies), whichever copy listens. Without a journal, and without `--socket`, it connects to the listener's default path, `<os tmpdir>/mcpack-<uid>/approver.sock`, computed by the same rule; if the deployment runs with a different `TMPDIR`, or names its own `socketPath`, pass `--socket`.

### Commands

```sh
mcpack-approve list --status pending --journal /var/lib/mcpack/payments --token-file /dev/shm/mcpack-approver/approver.token
mcpack-approve show hold_… --journal /var/lib/mcpack/payments --token-file /dev/shm/mcpack-approver/approver.token
mcpack-approve approve hold_… --digest sha384:… --journal /var/lib/mcpack/payments --token-file /dev/shm/mcpack-approver/approver.token
mcpack-approve deny hold_… --journal /var/lib/mcpack/payments --token-file /dev/shm/mcpack-approver/approver.token
```

| Command | What it does |
|---|---|
| `list` | One line per hold this approver may decide: hold ID, status, tool, kind, who asked. Every status the API keeps unless `--status` says one. Prints the command for the next page when there is one. |
| `show <hold>` | The hold's display fields (below) and its statement digest. |
| `approve <hold>` | Fetches the hold's view, prints it, and approves it with that view's statement digest. |
| `deny <hold>` | The same, denying it. |

| Option | Meaning |
|---|---|
| `--token-file <path>` | Required. The file holding the approver token, verified or the developer approver's (rules below). |
| `--socket <path>` | The approver socket. Default: the listener's default path. |
| `--journal <dir>` | The approver socket of the deployment whose journal directory this is: `<dir>/approver/approver.sock`, or, when that path is over 103 bytes, the per-deployment socket its listener recorded in the journal. Exits 1 when no listener has recorded one yet. |
| `--url <url>` | The approver API at `https:` (a TLS proxy in front of the listener), or `http:` on a loopback host (the listener's opt-in TCP), instead of the socket. The client's URL rule applies unchanged. |
| `--status <status>` | `list` only: one `HoldStatus` (`pending`, `approved`, `executing`, `completed`, …). |
| `--limit <n>` | `list` only: 1 to 100 holds per page (default 50). |
| `--cursor <cursor>` | `list` only: the next page, as the previous `list` printed it. |
| `--digest <digest>` | `approve` and `deny` only: the statement digest you reviewed with `show`. |
| `-h`, `--help` | Print the usage and exit 0. |

Options are strict: an unknown option, a repeated one, an empty value or one that doesn't apply to the command is a usage error. There is no option for the token itself and no `--reason`: the v0 decision route takes only the decision, its statement digest and an attestation.

### Deciding what you reviewed

`approve` and `deny` decide on the hold as it is when they run: they fetch its view, print it (`Approving:` or `Denying:` and the same lines as `show`), and send that view's statement digest. To make sure the decision binds to the statement you reviewed, pass the digest `show` printed:

```sh
mcpack-approve show hold_… --token-file /dev/shm/mcpack-approver/approver.token        # review; note the statement digest
mcpack-approve approve hold_… --digest sha384:… --token-file /dev/shm/mcpack-approver/approver.token
```

If the hold's statement digest isn't the one given, nothing is decided and the command exits 1. After a decision, repeating the same decision prints the hold's current status (exit 0, nothing runs again); the other decision is refused with `already_decided`. An approval whose run is then refused at its checks (for example `caller_inactive`) exits 1 and says the call will not run. A decision the gate can't take yet is refused with a hint to try again later and exits 1; the hold stays pending. `clock_unavailable` is one: while the server's system clock is more than 5 s behind the time the gate has already reached, it decides nothing, and the CLI says the server's clock went backwards.

### What it prints

Only the fields an approval screen may render: who asked (`requester`, with any delegation), the approver role, tenant and expiry, the facts MCPack computed, `requestDisplay` (exactly what will run), the plan's limits, usage and targets, the agent's own words (labelled as the agent's), the self-approval flag, the decision and run refusal once there are any, and the statement digest. It never prints `request` or `requesterExact`.

Every string that comes from the API, including hold IDs, tool names, reasons and error text, is printed with its control characters (so no ANSI escape sequence), BiDi controls and invisible characters written as visible `\u{…}` escapes, with the character set of `requestDisplay`. The fields the API has already escaped read the same.

### The token file and the socket

- **The token file** passes the developer approver's file checks before it is read: a regular file, not a symlink, owned by you, mode `600` or stricter, at most 16 KiB; on Linux, over the socket or a loopback address, in memory (`tmpfs` or `ramfs`, such as `/dev/shm`). There a file on a disk is refused before it is read and before anything is connected ([keys at rest](enforce-mode.md#keys-at-rest)). MCPack goes by the address as written: the socket, `localhost`, a `127.` address and `[::1]` count as this machine. Another name or address of the same machine (its host name, `0.0.0.0`) is treated as remote, so its token file isn't judged. Every account can create names in `/dev/shm`, so write the token with the [whole command](#with-a-verified-approver-token), for the first token and each fresh one. It must hold one bearer token (RFC 6750 characters, at most 8,192; surrounding whitespace such as the trailing newline is ignored): a verified approver token, or the developer approver's static token (43 to 512 base64url characters). The error texts name "the developer approver's token file" for both kinds. The token is never read from the command line or the environment (both are visible to other processes), and no output or error repeats it.
- **The socket** is checked before the token file is even read, and again before each request: a socket (not a symlink) owned by you, in a directory that is not a symlink, is owned by you and has mode `700`. Anything else, or no socket at the path (the listener isn't running), exits 1 and nothing is sent.

### Exit status

| Code | Meaning |
|---|---|
| `0` | Done: listed or shown; the decision is recorded (and, for an approval, its run has started). Also a repeat of the decision you already made. |
| `1` | Refused or failed: an unknown hold (or not yours), a `--digest` that isn't the hold's, a decision the API refused (`already_decided`, `self_approval`, `expired`, `stale_statement`, …), an approval whose run was refused at its checks, an unsafe socket or token file, a `--journal` whose listener recorded no socket yet, the API refusing the token (401), the API unreachable or answering unexpectedly, or Windows. |
| `2` | Usage error: no command or an unknown one, a missing or extra argument, an invalid hold ID, an unknown, repeated, empty or inapplicable option, a bad `--status` or `--limit`, more than one of `--socket`, `--journal` and `--url`, a `--url` the client refuses, or no `--token-file`. Nothing is sent. |

Errors go to stderr, each line starting with `mcpack-approve: `. When the API can't answer now (503), the line ends with `Try again later.`

## What MCPack records

MCPack's evidence, not the chat or the screen, is the record of an approval: each decision (and each refused attempt) is recorded with the approver's pseudonymous key, role and kind, the statement digest, the attestation as given, and, for a run, the `authorized` record that started it.
