# Known limits of 2.0

> **Status.** MCPack 2.0 is in progress and not released: `npm install @llvs/mcpack` still gives 1.1.2.

What MCPack 2.0 doesn't cover or can't do, and where to read more. Start with the first section: it holds the limits that change what a deployment can rely on.

## What the gate doesn't cover

- **A direct connection goes round the gate.** MCPack covers only calls made through it. A person, agent or program that can reach a tool server by itself, with its credential or on a server that asks for none, is not checked and not recorded. A code sandbox that has its own network access, or holds the tool server's credential, goes round the gate in the same way. Enforce mode [checks some of this for a remote server](enforce-mode.md#a-remote-tool-server), and [a tool server with its own user](enforce-mode.md#the-tool-server-as-its-own-user) keeps other local users out.
- **A same-user agent can bypass any gate.** An agent that runs as the gate's operating-system user can read its keys and journal or start the tool server itself. Only [enforce mode](enforce-mode.md) checks for this; [watch mode](watch-mode.md) blocks nothing on risk.
- **A compromised tool server can lie in its results, and MCPack can't tell.** It checks who may call a tool and with what arguments, not whether the answer is true. It also can't see [what a remote server runs](proxy.md#a-remote-tool-server) or whether a server changed what a tool does.
- **Instructions hidden in a tool's answer reach the agent.** The [response hook](contracts.md#35-the-response-hook-public-stable) can score and mark an answer; it can't change or block it. A rule on [a person's session](sessions.md) can hold what the agent does next.
- **An injected call within the approved caps still runs.** A plan limits what an agent may do. It can't tell that the agent was talked into a call that the plan allows. Keep caps small, and [hold](approvals.md) what matters.
- **A plan handle is a capability.** Any caller verified as the same principal (issuer, tenant, subject and OAuth client) that has the handle can use it, from any conversation or client. Treat it as a secret. On stdio every client with the same static principal is that principal.
- **The goal text of a plan is never trusted.** It is the agent's own words. MCPack's rules don't read it, and an approver sees it [labelled as the agent's](approvals.md). A risk engine of your own receives it in `evaluatePlan`: don't decide on it there.
- **No answer names a cap, but a caller can learn it.** Whether a plan is approved by rule or held for a person says which side of a cap the request was on. Three above-cap requests a day (the default) can still narrow a secret cap: requests within the caps don't count towards the three, so a caller that searches upward can narrow a cap within minutes to about an hour (the design's estimate). After the third, a further above-cap request is refused, nothing is held and the alert `plan.above_cap_limit` is raised; don't count on that to keep a cap unknown. Every attempt is in the [evidence](evidence.md). A limit can also be found by using it up.
- **What you can do about it.** Set caps you could live with being known. Watch the alert `plan.unused_burst` and `metrics().plans.unusedBursts`: they are raised when a person has let 10 plans approved by rule expire unused within an hour (noticed at their next `declare_intent`). It refuses nothing, a plan that was used doesn't count, and the numbers can't be configured.
- **Rules on a session go by what was reached.** Copied data isn't recognised ([sessions](sessions.md#limits)).
- **Two direct calls at the same moment can both run past a session rule,** even when each tool's rule would refuse it once the other had run. What must be kept apart for certain also needs, beside the session rule, a hold on both tools that doesn't depend on the session ([sessions](sessions.md#limits)).
- **MCPack can't see every change of account** behind a stdio upstream or an own tool: one named in a file the server reads itself, or chosen by the working directory when `cwd` isn't given, ends no waiting approval ([what ends them](proxy.md#when-the-tool-server-or-its-credential-changes)). <!-- changelog: MCPack can't see every change of account -->
- **A dead letter run again can apply the call twice.** MCPack sends the same idempotency key. A tool server that ignores the idempotency key can apply the call twice ([dead letters](approvals.md#dead-letters-and-the-override-role)).
- **MCPack sends each call once.** A retry inside the tool server's own infrastructure is out of MCPack's reach ([the connection](proxy.md#the-entry)).
- **A remote server that keeps sending bytes can hold a call that has no handler timeout.** In watch mode no call has a handler timeout, whatever is set. In enforce mode a tool with a rulebook entry has `handlerTimeoutMs`, 30 s by default; a tool without an entry has none. A remote server's silence is limited by `idleTimeoutMs`, which starts again with each byte.
- **Over loopback TCP, another local process can take the port and collect approver tokens.** Prefer the [Unix socket](approvals.md).

## Platforms and deployment

- **Enforce mode doesn't start on macOS** ([issue #13](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)). Watch mode works there. <!-- changelog: Enforce mode doesn't start on macOS. -->
- **Enforce mode on WSL is experimental,** not verified on a real machine ([platforms](enforce-mode.md#platforms), [the real-machine run](enforce-live-run.md)). <!-- changelog: Enforce mode on WSL is experimental, not verified on a real machine. -->
- **No native Windows** for a deployment with a rulebook or a risk engine: run it inside WSL. macOS isn't checked for network filesystems ([the journal](journal.md)). <!-- changelog: No native Windows. -->
- **One machine.** Every copy of a deployment must run on one machine and share `journal.dir`. Copies on several machines split caps, plans and holds ([the journal](journal.md)). <!-- changelog: Copies of one deployment on one machine only -->
- **One gate, one session.** Two gates never share a [session](sessions.md), a budget or an approval.
- **Give the supervisor a pause between restarts.** A start that fails and is restarted at once holds the journal's write lock for most of the time, and the copies that serve refuse calls.

## Callers, tokens and HTTP

- **Microsoft Entra ID v2.0 tokens are refused,** because their audience is not a URL. See the `@llvs/mcpack-oidc` README. <!-- changelog: Microsoft Entra ID v2.0 tokens are refused, -->
- **JSON-RPC batches are refused** on both transports. <!-- changelog: JSON-RPC batches are refused -->
- **Over HTTP a token is read only from `Authorization: Bearer`,** no other header ([agents with their own identity](agent-identity.md)).
- **stdio serves only the static principal.** A custom `identity.resolver` is used for HTTP only. <!-- changelog: stdio serves only the static principal. -->
- **A person who signs in at two issuers counts as two** ([approvals](approvals.md), [agents with their own identity](agent-identity.md)).
- **A person can approve their own agent's hold** in one setup: the agent's issuer names them in `actor_sub` or a resolver, and they approve with a token from a login issuer ([agents with their own identity](agent-identity.md)).
- **HTTP: no limit across callers.** Each authenticated caller can hold a request body of up to `maxBodyBytes` until `requestTimeoutMs`. Put a connection limit in front of the listener. <!-- changelog: HTTP: no limit across callers. -->
- **HTTP: closing connections.** After an early refusal the connection closes; `listener.server` keeps it open for up to 2 s, and ignores up to 8 more requests already sent on it. A request pipelined in the same write behind a refused one can still be processed. <!-- changelog: HTTP: closing connections. -->
- **HTTP: `Expect: 100-continue`.** `listener.server` sends `100 Continue` only after authentication; your own HTTP server around `listener.fetch` applies its own handling. <!-- changelog: HTTP: `Expect: 100-continue`. -->
- **Protocol 2026-07-28.** `server/discover` works only as a 2026-07-28 request. Tool results on that protocol carry the server's name and version in `_meta`. <!-- changelog: Protocol 2026-07-28. -->
- **`handle.destroy()`** doesn't close open stdio connections or HTTP listeners: call their own `close()`. <!-- changelog: `handle.destroy()` -->
- **A handler's own error message reaches the client** as `Tool "<name>" failed: <message>`. Keep secrets out of error messages. <!-- changelog: A handler's own error message reaches the client -->

## Wrap and proxy mode

- **One tool server that can't be used stops the gate from starting** ([several tool servers](proxy.md#several-tool-servers-and-your-own-tools)).
- **A remote server can't have yet** sign-in with a consent screen (OAuth), certificate pinning or a proxy ([not in this release](proxy.md#not-in-this-release)).
- **Tools registered after wrapping are refused** with `Unknown tool`, even for `'*'`: the tool list is a startup snapshot. <!-- changelog: Tools registered after wrapping are refused -->
- **Only tools are served.** A wrapped server's or upstream's resources, prompts, instructions, log notifications and requests to the client are not passed on. <!-- changelog: Wrap mode serves only tools. -->
- **Progress can be lost** when it is written in the same read as the result, on SDK client 2.4.0 and 2.5.0. Use 2.6.0 or later. <!-- changelog: Progress written in the same read as the result can be lost (wrap and proxy mode). -->
- **Wrap mode uses the SDK's in-memory transport,** which the SDK describes as meant for testing and development. The inner connection negotiates protocol 2025-11-25. <!-- changelog: The in-memory transport. -->
- **Proxy mode doesn't restart a tool server** that stops. It signals only its own process, not a child it forks, and waits up to 60 s for `initialize` ([proxy mode](proxy.md#no-restart)). <!-- changelog: Proxy mode -->
- **A wrap or proxy call past its handler timeout stays uncertain** for an operator to settle, because the late answer is dropped. In build mode a late answer still settles it. <!-- changelog: A wrap or proxy call past its handler timeout stays uncertain for an operator to settle, -->
- **Changing a deployment key and the tool server at one start can cost records.** Change them [in two steps](manifest.md#changing-keys-and-the-tool-server). <!-- changelog: Changing a deployment key and the tool server at one start can cost records. -->

## Calls, plans, holds and approvals

- **A changed rulebook, so also an added server, blocks everything that waits under the old one** ([what ends waiting approvals](proxy.md#what-ends-waiting-approvals-and-plans), [when the rulebook changes](approvals.md#when-the-rulebook-changes)).
- **A connector that decides with one shared token hides self-approval.** MCPack compares the identity of the token that decides with the caller's, not the person who pressed the button. With one shared token, a person can approve their own agent's call: the connector has to check that, or use each person's own token. See [approvals](approvals.md).
- **MCPack ships no approval screen.** It ships the [pieces a screen is built on](approvals.md).
- **Argument order depends on the tool.** In enforce mode a tool with a rulebook entry receives its arguments with keys sorted. Don't depend on key order. <!-- changelog: Argument order depends on the tool. -->
- **A tool name over 128 bytes** (build and wrap mode) can make a tool with a rulebook entry refuse calls with many targets. <!-- changelog: Tool names over 128 bytes. -->
- **A held call has a size limit.** Its arguments can be up to 8 KiB for an ordinary principal; a principal of more than 2,048 bytes of JSON is refused, whatever the arguments ([contracts](contracts.md#2-identity)). <!-- changelog: A held call has a size limit. -->
- **The MRTR prompt hides the hold from the model,** which sees only the result and may say the call wasn't held. The evidence records, not the chat, are the record. <!-- changelog: The MRTR prompt hides the hold from the model. -->
- **Releasing an uncertain direct call's reservation** has no public API: it stays reserved until its windows and plan end. A held call's uncertain run is settled by the tool's `deadLetter` role; a tool without one has no operator. <!-- changelog: Releasing an uncertain direct call's reservation -->
- **A dead letter made under a plan can't be run again after the tool server changed,** even once the old one is back. It can be settled. <!-- changelog: A dead letter made under a plan can't be run again after the tool server changed, -->
- **The approver API is for one machine,** is POSIX only and has no direct TLS: put a TLS proxy in front of a loopback listener ([approvals](approvals.md)). <!-- changelog: Approver API on one machine only. -->
- **Clients that start a stdio server twice** (Claude Desktop) run two copies. With a journal they share one budget, one hold queue and one listener. <!-- changelog: Clients that start a stdio server twice. -->
- **Several connector receiver instances** need a shared replay check of their own. One copy at a time delivers hold events ([hold events](approvals.md#hold-events)). <!-- changelog: Several connector receiver instances need a shared replay check of their own. -->
- **`verifyHoldWebhook` remembers only what is in the `seen` map you pass.** A receiver that restarts accepts a captured delivery once while its timestamp is within 300 s. Hold events are notifications only. <!-- changelog: `verifyHoldWebhook`'s replay memory is the `seen` map you pass. -->
- **Hold events wait for every subscriber.** The journal keeps each event until every webhook and subscriber in the configuration has acknowledged it or a later one, or, having none of its own waiting, has passed it as outside its scope. One that never answers an event of its own keeps that one and all after it, with no limit. [Take one that is gone out of the configuration](approvals.md#a-subscriber-that-doesnt-answer).
- **Approval decisions under a call flood** take about twice their unloaded time. <!-- changelog: Approval decisions under a call flood -->
- **A finished run's result can't be collected while the journal can't be written,** until the gate is restarted. <!-- changelog: While the journal can't be written, a finished run's result can't be collected, -->
- **A few settlements can stay reserved when a copy shuts down** while another copy writes the same plan, or while the lock or disk is held up past the shutdown's bound. Usage is never given back twice. <!-- changelog: A few settlements can stay reserved when a copy shuts down -->

## The journal, copies and clocks

- **A few ways of ending a process don't keep the journal's write lock to the end of a write,** among them a handler for `uncaughtException` that throws, and a gate that is a container's first process as a single-file program (SEA) or on Node 22.13 or 22.14. On a disk that answers nothing at all, a copy that holds a single duty stops as a whole ([stopping a copy](journal.md#stopping-a-copy), [when the process ends during a write](journal.md#when-the-process-ends-during-a-write)).
- **A second busy copy adds to the tail latency** ([what it costs](journal.md#what-a-second-busy-copy-costs)). <!-- changelog: A second busy copy adds to the tail. -->
- **On a copy with few calls, a new plan or held call can wait for seconds** while another copy makes plans or holds without a pause. Beside 200 callers that never stopped it took about 0.2 s as a rule and 5.5 s at most, measured on a laptop. One that isn't through after 10 seconds is refused ([new plans and holds take turns](journal.md#how-copies-share-the-journal)).
- **A compaction holds the write lock** for a time that grows with the live state; near 186 MiB of small window records on a fast desktop it passes the 2 s default wait. <!-- changelog: A compaction holds the write lock for a time that grows with the live state: -->
- **Low disk space skips compaction,** with a warning. With under 64 MiB free, gated calls are refused ([evidence](evidence.md#the-buffer-and-when-evidence-cant-be-written-d9)). <!-- changelog: Low disk space skips compaction, -->
- **`journal.kept` is kept past its deadline** while its evidence isn't sent, and no compaction runs meanwhile. A deadline never removes evidence that wasn't sent. <!-- changelog: Evidence before deadlines. -->
- **A clock that jumps ahead** makes plans and holds created during the jump expire later, and the gate's clock reset can't bring back a window the jump ended ([recovering](journal.md#recovering-from-a-clock-jump)). An operator can't close an approved plan. <!-- changelog: A clock reset leaves plans and holds made during the jump with their later expiry, -->
- **A clock that jumps ahead ends sessions and `unscreened` marks early,** so rules on `reached` and `unscreened` stop applying to that person until the data is read again, or another answer goes unchecked. A clock reset deletes those sessions ([recovering](journal.md#recovering-from-a-clock-jump), [sessions](sessions.md#limits)).
- **A heartbeat file a copy can't write** stops that copy taking over that duty until it can. <!-- changelog: A heartbeat file a copy can't write -->
- **A copy resumed after a pause** acts as a duty's holder until its next retry (at most 5 s). Its journal writes are refused meanwhile. <!-- changelog: A copy resumed after a pause -->
- **The duty fence warning comes only from a refused write,** once per claim. <!-- changelog: The fence warning comes only from a refused write. -->
- **Two copies can hold the drain duty for up to 5 s** when one starts just as a paused holder dies; the fences make it harmless. <!-- changelog: A narrow overlap at startup: -->
- **Over loopback TCP with several copies, give the approver listener a fixed `port`.** On the Unix socket a copy can lose its socket for about a second when two bind at once. <!-- changelog: Over loopback TCP with several copies, give the approver listener a fixed `port`. -->

## Keys

- **After a principal-key change, keep the old key in `retired`** until the holds made under it are gone: a caller collects an older answer only while it is loaded ([switching keys](journal.md#switching-keys-or-the-hash-method)). <!-- changelog: After a principal-key change, keep the old key in `retired`. -->
- **A content-key change closes pending holds and approved ones not yet running.** Nothing runs; each `held` record remains in the evidence, with no closing record. <!-- changelog: A content-key or hash-method switch closes pending holds, and approved ones not yet running, without a closing record. -->
- **In enforce mode, key files in memory are gone after a reboot,** and the gate doesn't start until they are back. The `secrets` check is `declared`, never `pass`, for a deployment with a key or credential: MCPack sees that a file is in memory, not where it came from ([keys at rest](enforce-mode.md#keys-at-rest)).
- **Files bound to the security chip alone** (`--tpm2-pcrs=`): another chip can't open them, but whoever has the whole machine and can start another system on it may be able to. This wasn't tried ([keys at rest](enforce-mode.md#keys-at-rest)).
- **The hash method is SHA-384** and can't be configured. <!-- changelog: The hash method is SHA-384 -->

## Evidence and startup

- **After the last copy stops, the evidence sink can be a few records behind** the journal until a copy runs again. A process that exits without awaiting `handle.destroy()` cuts its later steps short. <!-- changelog: After the last copy stops, the evidence sink can be a few records behind the journal -->
- **The file sink's `checkpoints.jsonl` is no tamper alarm** and isn't rotated. Tamper evidence needs a checkpoint store off the machine that the gate's user can't rewrite; none ships with MCPack ([evidence](evidence.md)). <!-- changelog: Checkpoints. -->
- **The file sink has no cross-process lock.** It relies on the drain duty's lock; a write that hangs past the shutdown bound while another copy appends can leave records or checkpoints twice. A sink of your own must follow [rule 3](contracts.md#94-evidencesink-public-stable). <!-- changelog: The reference file sink across processes (20-RV-8). -->
- **A tool result that has no canonical JSON form** (a lone surrogate, or a `Date` in build mode) isn't kept for a retry of the same operation. <!-- changelog: A tool result holding a lone surrogate, -->
- **Some startup refusals don't name the field:** a lone surrogate in a risk engine's name or version. <!-- changelog: Some startup refusals don't name the field: -->
- **Added latency.** Without a journal, build mode adds under 1 ms at p99 to a call without a plan, and wrap mode about 1.2 ms. With the journal each gated call also waits for the disk: on a WSL 2 disk with an `fsync` p99 of 7.2 ms, 9 to 21 ms at p99 (measured 2026-12-10). The [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md) has the full figures. <!-- changelog: Added latency. -->

## Clients and transports that were tested

These are the recorded runs with real clients, against MCPack 2.0 development builds unless a row says otherwise. The records are in the repository's planning folder ([Phase 17](https://github.com/LoomLabs-Venture-Studio/MCPack/tree/main/.planning/phases/17-sdk-2-x-port-and-identity-foundation), [18](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/18-gate-pipeline-and-declared-plans/18-RC-real-clients.md), [19](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/19-sealed-policy-shared-journal-evidence/19-RC-real-clients.md); the prototype runs are in the [Phase 16 report](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/.planning/phases/16-sdk2-identity-spike/16-SPIKE-REPORT.md)). "Prototype" means the test server of Phase 16, not MCPack.

| Client and version | Transport and protocol | What was tested | When | Result |
|---|---|---|---|---|
| Claude Code 2.1.337 | stdio, 2026-07-28 | Plan, held call, approval, one run; also the in-client approval form | 2026-12-09 | Passed. With the form the model says nothing was held |
| Claude Desktop on Windows, server in WSL (version not recorded) | stdio, 2025-11-25 | Plan, held call, approval, one run | 2026-12-09 | Passed |
| Claude Desktop (as above) and Claude Code 2.1.337 | stdio, both protocols | Two and three copies on one journal: one budget across clients, takeover after a killed copy, a restart with a hold waiting | 2026-12-10 | Passed |
| Claude Code 2.1.337 | HTTP on the same machine | OAuth token renewal | 2026-12-07 | Passed |
| Claude Desktop 18.35363.2 | HTTP over public HTTPS | Plan and held call, against the prototype | 2026-12-07 | 2 of 3 runs passed; the third used a cached tool list |
| Cursor 3.33.23 | HTTP, 2025 protocol | Plan and held call through `call_tool`, against the prototype. Over stdio only a connect check and plan trials, no held call | 2026-12-05 | The HTTP run passed, except that it used the older protocol. Not tested with MCPack |
| MCP TypeScript SDK 1.x clients (1.0.0 and latest 1.x) | CI | The test suite | Every pull request | Passing is required |
| No other client or version was tested with MCPack | | | | |

Not tested with a real client: the [`_meta` rules and the rules across agents](live-test.md) (the runbook is written, not run).

[A run with Stripe's and Linear's hosted servers](gateway-live-run.md) (2027-01-01) tested the gate's side with a scripted client in a Linux container.

**What has run enforce mode** (it doesn't start on macOS): CI on Linux, the containers of [`test/harness/hosts`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/test/harness/hosts/run.ts), and the container of the run above. No one has recorded a run on a real production host, or on [WSL](enforce-live-run.md).
