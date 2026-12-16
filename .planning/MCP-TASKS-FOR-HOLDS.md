# MCP tasks for held calls: a future option

**Status:** research note, not scheduled, no code change (board request, 2026-12-08, during the 18-20 real-client run). Tracked in `phases/18-gate-pipeline-and-declared-plans/18-CARRY.md`. Revisit when a revisit trigger below fires.

## The problem it would solve

When MCPack holds a call, a person approves it out of band and MCPack runs the call itself, once (18-11). The work never depends on the agent. But the agent learns the outcome only if something prompts it:

| Today | How the agent learns the outcome | Limits |
|---|---|---|
| **M-B: `hold_id` and check-back** (default) | The agent calls the tool again with `hold_id`; MCPack answers with the stored result and never runs it twice | A chat agent is idle between messages, so a person has to prompt it ("approved, check again"). Only agents with a scheduler can poll by themselves. |
| **MRTR hold prompt** (`holdPrompt: 'mrtr'`, 18-17) | The client shows a form; after the person presses Accept, the client retries the original request and gets the result | Needs a person at the client, and a client speaking 2026-07-28 |
| **Hold events** (18-14, 18-15) | Signed webhooks tell outside systems (Slack bot, ticketing) that a hold was created or decided | Tells systems, not the agent; something else must then prompt the agent |

The 18-20 run showed the gap. The board approved, MCPack ran the prod deploy at once, and the agent kept answering "still held" until it was told to check back.

## What MCP offers

Sources: the 2025-11-25 tasks page and the 2026-07-28 changelog on modelcontextprotocol.io, read 2026-12-08, and the SDK 2.4.0 sources in `node_modules`.

- **2025-11-25: tasks, experimental, in the core protocol.**
  - A requester adds `task: { ttl }` to a request such as `tools/call`. The receiver answers at once with a task (`taskId`, `status`, `ttl`, `pollInterval`, `statusMessage`, `createdAt`, `lastUpdatedAt`) and delivers the real result later.
  - The statuses are `working`, `input_required`, `completed`, `failed` and `cancelled`.
  - The methods are `tasks/get` (poll), `tasks/result` (blocks until done), `tasks/list` and `tasks/cancel`.
  - `notifications/tasks/status` is optional, and requesters must not rely on it.
  - Tools declare `execution.taskSupport: 'required' | 'optional' | 'forbidden'`; absent means forbidden.
- **2026-07-28: tasks move out of the core into an official extension, `io.modelcontextprotocol/tasks`.** Per the changelog, the extension:
  - replaces the blocking `tasks/result` with polling through `tasks/get`;
  - adds `tasks/update` for input from client to server;
  - removes `tasks/list`;
  - **lets servers return task handles unsolicited, without the client opting in per request.**
  - The extension's own spec page was not read for this note: re-check field names, statuses and any completion notification before designing.
- **MRTR is a separate mechanism.** It replaces server-to-client requests (roots, sampling, elicitation) with retries, and the client still learns an out-of-band outcome by retrying. 2026-07-28 also removes `notifications/elicitation/complete`, so nothing in the core pushes "done" to the client.
- **SDK 2.4.0** (MCPack's peer floor) keeps the 2025-11-25 task schemas only as "deprecated … wire vocabulary with no SDK runtime; kept importable for interoperability only". It has no task runtime, server or client, and no extension support yet.

## How holds could map onto tasks (sketch, not a design)

The approval path does not change: the approval queue and rule AR, the run on approval, at-most-once execution and evidence all stay as they are. Tasks would only change how the agent learns the outcome, as a third answer style next to M-B and MRTR.

- **A held call returns a task.** It returns a task handle instead of a `hold_id` text, unsolicited where the client advertises the extension. The `taskId` is opaque, unguessable and bound to the hold. `ttl` is the hold's expiry, and `pollInterval` is a gate setting, for example 30 s.
- **Status mapping:**
  - pending approval: `working`, with `statusMessage` "waiting for approval";
  - approved and running: `working`;
  - run completed: `completed`, and `tasks/get` delivers the stored result, the same one the check-back returns today;
  - denied, expired, or refused at the re-check: `failed`, with the fixed texts used today, so no cap or rule detail leaks;
  - uncertain or dead-lettered: an open question, either `failed` with the uncertain text or `working` until settled.
- **`tasks/get` is a check-back.** It goes through the same identity rules: only the requester's own principal (the hold's caller keys, FU-13) may read the task. Anyone else gets the same answer as an unknown task. It never runs anything.
- **`tasks/cancel` would let the requester withdraw a pending hold.** That is a new capability with its own evidence and approver-side effects, so it needs a decision before it exists.
- **`tasks/update` isn't needed for call holds.** The approver's decision never comes from the agent's side; MRTR's rule "your answer never approves" applies here too.
- **Plan holds** (a `declare_intent` above the auto-approve limits) could use the same mapping.

## Preconditions before picking this up

1. **Client support.** Claude Code, Claude Desktop or other target clients advertise the `io.modelcontextprotocol/tasks` extension and poll `tasks/get` by themselves. Without that, a task handle helps no one.
2. **SDK support.** The SDK ships the extension's runtime, or MCPack implements the few messages itself on its transports. That would be a design decision, given D-17's "public SDK interfaces only".
3. **Protocol negotiation.** MCPack records and trusts the negotiated version and extensions on its own transports (Phase 20 carry item from 18-17).
4. **Durable holds.** Task IDs and their binding survive restarts and work across copies. That needs Phase 19's durable store and duty locks.
5. **A stable extension spec.** Re-read it then; this note quotes only the changelog.

## Revisit triggers (who watches)

The CTO checks these at each phase close:

- a Claude Code or Claude Desktop release advertising the tasks extension;
- an `@modelcontextprotocol/*` 2.x release with a tasks extension runtime;
- the start of Phase 20 (protocol and contracts revision);
- user reports that agents don't learn approval outcomes.

## Open questions for then

- Task status for uncertain and dead-lettered runs.
- Whether a requester may cancel a pending hold, and what the approver sees.
- Whether held results for tasks keep today's truncation rule (G10).
- Whether proxy mode should also return tasks for slow upstream calls that aren't held, which is a different feature.

## Checks at phase close

- **Phase 20 close (2026-12-12, D-20-22).** No trigger fired. `@modelcontextprotocol/server` is still at 2.5.0 (2026-12-08), which adds the experimental `ServerExtension` mechanism and a skills extension, but no tasks runtime; no target client is known to advertise the tasks extension. The note stays deferred; the extension mechanism remains the likely route. Next check: Phase 21's close.
- **Phase 21 start (2026-12-16, D-21-23).** **The client trigger has fired.** Claude Code's changelog lists MCP tasks ("long-running tool calls") from at least 2.1.319 (2026-11-06), with a background-task view, questions asked inside a task, and a switch to turn them off (`CLAUDE_CODE_DISABLE_MCP_TASKS=1`); 2.1.347 (2026-12-14) extends them to subagents, VS Code and Claude Desktop. The Phase 20 check missed it. The SDK side hasn't moved: `@modelcontextprotocol/server` and `client` are still 2.5.0 (2026-12-08), with no tasks runtime. Not verified here: that Claude Code's tasks are the protocol revision MCPack would answer, and how it reports an approval outcome. 21A's signed contracts don't change; whether to evaluate held calls as tasks, and when (21B, Phase 22 or 2.1), goes to the board. Next check: Phase 21's close.
- **Board decision (2026-12-16).** After the research spike (`MCP-TASKS-SPIKE.md`), the board made held calls answered as MCP tasks **the first item of 2.1**, off by default. A short real-client test with Claude Code (a throwaway server outside the repo) is proposed before then, to learn whether the model is told a task's result.
