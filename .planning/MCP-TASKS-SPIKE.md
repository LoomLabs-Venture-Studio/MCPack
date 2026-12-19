# MCP tasks for held calls: research spike (2026-12-16)

Research only. No code or git state changed. Each finding is marked **[V]** verified (source given) or **[NV]** not verified.

## Summary

- **What tasks are.** MCP now has an official, optional add-on ("tasks") that lets a server answer a tool call with a ticket instead of a result. The client then checks the ticket until the work is done. A held call is exactly this shape: "waiting for a person, then it runs".
- **A client that uses it exists today.** Claude Code uses tasks: the call returns at once, the agent keeps working, and the client checks the ticket itself. So the agent could learn the outcome without a person saying "check again". The catch: Claude Code only does this for servers speaking the newest protocol revision (2026-07-28) and declaring the add-on.
- **It is probably additive and fairly contained.** Clients that don't ask for tasks would see exactly what they see today. The ticket number can be derived from the hold, bound to the caller, so no new stored state is needed. Approval, the single run and the evidence records don't change.
- **But we would build the plumbing ourselves.** The MCP SDK we depend on (2.5.0) has the old 2025 task vocabulary only, with no working task code. MCPack would write the `tasks/get` and `tasks/cancel` handling itself on top of an SDK feature marked experimental, while the spec for the add-on is still a draft.
- **What we can't yet tell.** Whether Claude Code actually puts the final result in front of the model (sources conflict), and which other clients (Claude Desktop chat, Cursor, VS Code Copilot) support it. Nothing here is checked against a real client.

**Recommendation.** Don't put it in Phase 21B or Phase 22: both are about freezing contracts and releasing 2.0, and this needs a real-client test first. Plan it as the first 2.1 item, behind an off-by-default setting, and do a half-day real-client probe (a throwaway server that answers a call with a task, run against Claude Code) before then, to settle the conflicting reports. Estimate: M, about 8 to 12 engineer-days.

---

## 1. The protocol

- **Two generations. [V]**
  - Revision **2025-11-25**: tasks are experimental and part of the core protocol (https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks).
  - Revision **2026-07-28**: tasks moved out of core into an official extension, `io.modelcontextprotocol/tasks`. It was redesigned: `tasks/result` replaced by polling `tasks/get`, new `tasks/update`, `tasks/list` removed, and servers may return task handles without a per-request opt-in (https://modelcontextprotocol.io/specification/2026-07-28/changelog, item 6, SEP-2663).
- **Extension spec status. [V]** It lives in github.com/modelcontextprotocol/ext-tasks (raw: `specification/draft/tasks.md`). The file is under a `draft` path and doesn't label itself final. The Claude Code docs treat it as current. Treat the wire shape as still able to move.
- **Extension negotiation (2026-07-28). [V]**
  - The client puts `io.modelcontextprotocol/tasks: {}` under `extensions` in the `io.modelcontextprotocol/clientCapabilities` it sends in every request's `_meta`.
  - The server advertises the same key in the `server/discover` capabilities.
  - The server MUST NOT return a task to a client that didn't declare it. If it can't serve that client without one, it returns error `-32021`.
- **Task-augmented `tools/call` (extension). [V]**
  - There is no `task` field on the request. The server decides per request, "at its own discretion", whether to answer with a task.
  - Only `tools/call` is supported.
  - A task answer is `{resultType: "task", taskId, status, statusMessage?, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs?}`. The task must be durably created before the answer is sent, and the status may be any, even `completed`.
- **Methods (extension). [V]**
  - `tasks/get`: returns the task; `completed` adds an inline `result`, `failed` adds a JSON-RPC `error`, `input_required` adds `inputRequests`. Unknown or invalid ID: `-32602`.
  - `tasks/update`: carries `inputResponses`. `tasks/cancel`: cooperative and eventually consistent, so the status may never reach `cancelled`.
  - `tasks/list` and `tasks/result` are gone.
  - Over HTTP, `Mcp-Name` must equal `params.taskId` so intermediaries can route to the instance holding the task.
- **Notifications. [V]** `notifications/tasks`, opt-in through `subscriptions/listen` with `notifications.taskIds`. Polling is the default.
- **Statuses. [V]** `working`, `input_required`, `completed`, `failed`, `cancelled`. The last three are terminal. `working` and `input_required` can move to each other. `failed` is only for JSON-RPC errors; a tool result with `isError: true` is `completed`.
- **TTL and polling. [V]** `ttlMs` (integer or `null` for unlimited; the server may change it and may discard the task after it) and `pollIntervalMs` (clients should honor it; servers may rate-limit faster pollers).
- **Security text. [V]** Task IDs may serve as bearer tokens, so they need enough entropy. The server MUST authenticate and authorize every task request. Without `tasks/list`, one caller's IDs can't be exposed to another.
- **2025-11-25 differences (for older clients). [V]** `task: {ttl}` is sent by the client on the request. The answer is `{task: {...}}`. `tasks/result` blocks until terminal. `tasks/list` exists. The tool declares `execution.taskSupport`. An optional `_meta` key `io.modelcontextprotocol/model-immediate-response` lets a server give the model a text answer while the task runs (the spec calls it provisional).
- **Related: MRTR (2026-07-28) [V].** `InputRequiredResult` with `inputRequests`; the client answers on a retry. It is separate from tasks. `tasks/get` reuses the same request shape for questions inside a task.
- **Not verified [NV]:** the exact release status of SEP-2663 and whether the final extension text differs from the draft I read.

## 2. The clients

- **Claude Code. [V]** (docs: https://code.claude.com/docs/en/mcp, "MCP tasks that run on the server"; changelog https://claude.com/changelog/claude-code-mcp-tasks)
  - Implements the **2026-07-28 extension**, not the 2025-11-25 core tasks. The server must be connected on protocol 2026-07-28 (HTTP, stdio and claude.ai connectors). Docs say v2.1.304 or later; the changelog (local copy) first lists it at 2.1.319. The docs and changelog disagree on the first version (reported by a third-party summary; agentpatterns.ai). Use 2.1.325 or later to be safe.
  - **When a call becomes a task:** the server decides. Claude Code sends no per-call flag, only the extension declaration. Doc text for server authors: "Answer a `tools/call` with a task only when the request carries the `io.modelcontextprotocol/tasks` extension. Otherwise the call fails with `Unsupported result type 'task'`." A call also needs to come from the main conversation or a non-fork subagent started by it, in an interactive session (or SDK / `-p` stream-json with `CLAUDE_AUTO_BACKGROUND_TASKS=1`).
  - **How it behaves:** the tool call returns once the server accepts the job, Claude keeps working, and Claude Code polls `tasks/get`. The footer shows a count, and `/tasks` lists them. Polling clamps `pollIntervalMs` to 250 to 30000 ms. Answered status checks count as activity for the idle limit (5 min HTTP, 30 min stdio); wall-clock default about 28 h.
  - **How the result reaches the model:** the changelog says Claude Code "tells Claude the result when it finishes", and a later entry says Claude is told when a task is waiting for the user's answer. A third-party summary (agentpatterns.ai) says the transcript line only reads "MCP task ... completed" and the user may need to ask Claude for the result. **[NV] which is right; the real-client probe settles it.** This is the single most important unknown, because it decides whether the original problem is solved.
  - **Questions:** `input_required` raises an elicitation dialog; Esc defers it to `/tasks`. In `-p` and Agent SDK runs, Claude Code asks the server to cancel the task instead.
  - **Cancel:** stopping in `/tasks` sends a cancel request; the docs say the server may still finish. A line "outcome unknown" appears when Claude Code stopped following a task that may have run.
  - **Task answer rules from the docs:** `taskId` up to 1,024 printable ASCII characters (128 before 2.1.332), `resultType` must be `"task"`, `tasks/get` answers must carry `resultType: "complete"`, `completed` hands the top-level `result` to Claude, `failed` hands `error.message`. Keep finished results at least an hour.
  - **`CLAUDE_CODE_DISABLE_MCP_TASKS=1`:** the changelog (2.1.3xx entry, "work in the terminal without feature-flag fetching ... set it to turn them off") says it turns MCP tasks off. The docs page doesn't list it (the docs list `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND`, which makes Claude wait inside the call, and `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`, where 0 means wait for every call). So it is changelog-only.
  - **Stdio caveat [V]:** a stdio server's process stops when Claude Code exits, so its tasks end with it. A held call would stay in the journal, but nothing would follow it.
- **Claude Desktop.** The changelog line (2.1.347, 2026-12-14) says MCP tasks now work "in subagents in VS Code and Claude Desktop". The docs say "VS Code and desktop need v2.1.331+" and a form can open in VS Code from v2.1.346. **[V]** that this is Claude Code running in those surfaces. **[NV]** whether the Claude Desktop chat app (the one that runs the board's stdio servers) negotiates the extension. Don't assume it.
- **Cursor, VS Code Copilot, others. [NV]** The official extension support matrix (https://modelcontextprotocol.io/extensions/client-matrix.md) has a Tasks column, but the fetched text had empty cells for Claude Code, Claude Desktop, VS Code Copilot and Cursor, so I can't tell what it says. It shows Microsoft Agent Framework as partial for Tasks. Check the page in a browser.

## 3. The SDK

- **Installed: 2.4.0 [V]** (`the repo's node_modules/@modelcontextprotocol/{server,client,core}`; npm latest is **2.5.0** for all three [V]).
- **2.5.0 (unpacked from npm into the scratch directory) [V]:**
  - `core` still exports the 2025-shaped task schemas (`TaskSchema` with `ttl` and `pollInterval`, `CreateTaskResultSchema` as `{task}`, `RELATED_TASK_META_KEY`). Each is marked "@deprecated 2025-11-25 wire vocabulary with no SDK runtime; kept importable for interoperability only". No `ttlMs`, `pollIntervalMs` or `resultType: "task"` task schema.
  - `server` has the experimental `ServerExtension` (declares `capabilities.extensions[id]`, registers custom handlers and middleware; `mcp-D9M_zza4.d.mts:2934`), used through `McpServerOptions.extensions` (line 3430). It ships no tasks extension.
  - The SDK is aware of the extension at the edges: `tasks/get` and `tasks/cancel` are listed as names the extension "re-defines" (`src-DVkcFPAa.mjs:4237`), and the `Mcp-Name` header table includes `tasks/get|update|cancel` keyed on `taskId` (line 5080). The client side has `acceptResultType` for `resultType: "task"`. Nothing on the server side stores or serves tasks.
- **Fit with MCPack [V, from our code]:** the gate builds the low-level `Server` and calls `server.setRequestHandler('tools/call', ...)` (`src/gate.ts:1362`), and HTTP goes through `createMcpHandler(opts.factory)` (`src/transport/http-edge.ts:514`). **[NV]** whether the low-level `Server` can advertise `capabilities.extensions` and answer a `tools/call` with `resultType: "task"`; `ServerExtension` is documented for `McpServer`. Needs a one-hour code spike.
- **What MCPack would implement itself:**
  - the extension declaration;
  - reading the client's extension declaration from the request envelope;
  - the task answer for a held call;
  - `tasks/get` (and a `tasks/cancel` decision, see §4);
  - a task ID codec;
  - fixed texts for `failed` and `completed` results.
  - No task store: the hold record is the state (see §4).

## 4. The mapping

**Where it sits today.**
- A fresh held call is answered by `heldResult` (`src/holds/admit.ts:114`): JSON text with `status: held`, `hold_id`, `expires_at`.
- The MRTR prompt replaces that answer, for 2026-07-28 clients that declare form elicitation (`src/holds/mrtr.ts:157` `canPromptHold`; wired at `src/gate.ts:1362` to `1376`).
- The check-back maps every hold status to an answer (`src/holds/check-back.ts:124` to `152`).
- A repeat of an identical pending call is deduplicated to the same hold (`src/holds/admit.ts:428` to `433`).

**The idea.** A third answer style, chosen at the same spot as the MRTR prompt: if the request is on 2026-07-28 and its envelope declares `io.modelcontextprotocol/tasks`, and the deployment turned `holdAnswer: 'task'` on (new, off by default), a held call is answered with `resultType: "task"` instead of `HeldResult`. Everything else, including approval, the approver listener, the run on approval and at-most-once, stays as it is.

**Task ID.** Derive it from the hold, the way the MRTR `requestState` is derived: a sealed token bound to the caller's principal (`encodeRequestState` / `decodeRequestState`, `src/crypto/request-state.ts`; the codec is HMAC-sealed with the principal and an expiry, per `src/holds/mrtr.ts:11` to `19`). That gives no-guessing and principal binding for free, and any copy can read it with the shared key, so **no new journal record is needed**. Limits: the ID must stay within 1,024 printable ASCII characters (check the codec's size; **[NV]**), and its expiry is capped at 24 h, which equals the hold lifetime.

**Status mapping** (`tasks/get` runs the check-back logic read-only; the table is today's answers re-expressed):

| Hold state | Task status | What `tasks/get` carries |
|---|---|---|
| `pending` | `working` | `statusMessage` fixed text "waiting for approval" |
| `approved` / `executing` | `working` | "approved and running" (`HOLD_TEXTS.running`) |
| `completed` | `completed` | `result` = the stored result exactly as the check-back returns it |
| `failed` (tool error) | `completed` | the stored result (`isError: true`), per the extension's rule |
| `denied` | `failed` | JSON-RPC error with the fixed "not approved" text |
| `expired`, `closed` | `failed` | fixed "expired" text (`src/holds/check-back.ts:147` to `149`) |
| `refused` (rules changed, plan expired, and so on) | `failed` | the fixed or plan-hint text; secret-limit refusals stay the generic refusal (D-18-41) |
| `uncertain`, `not_done` | proposal: `failed` with the fixed "outcome unknown" text, never `working`. Claude Code itself says "outcome unknown ... a second call may repeat the work", which fits | an operator settling it later can't reopen a terminal task, so the check-back stays the way to learn that |
| "superseded" | **No such call-hold status exists.** The code has `journal.superseded` (a stale copy, `src/serve.ts:1539`), which answers the generic refusal. A repeat of a still-pending call returns the same hold. Map both to the existing behavior: the same task ID, or an unknown-task error | |
| unknown, someone else's, past tombstone | JSON-RPC `-32602` | the same text and path for all three, as `src/holds/check-back.ts:121` does for the check-back |

Tasks need terminal statuses to be final; `uncertain` is the one hold state that can change later (an operator settles it), so I recommend ending the task there, and I list it as a board decision.

**Check-back.** Stays. It is the fallback for clients that don't declare the extension, and a safe way to read a task's hold. A task answer should still include the `hold_id` text for models, as today's `heldText`.

**What the model sees.** Today: a "HELD ... check back with hold_id" text. With a task: Claude Code shows the call as a background task and (if the changelog is right) tells the model when it ends. **[NV]** Between task creation and the end, the tool result the model got is just "task started". `statusMessage` gives the user the "waiting for approval" text in `/tasks` **[NV]**. No question is asked of the person, so nothing needs an Accept.

**MRTR and `input_required`.**
- Don't use `input_required` for approval. The approver, not the agent or its user, decides, and MCPack's rule is "your answer never approves" (`src/holds/mrtr.ts:30` to `32`). An `input_required` question would invite exactly that confusion.
- The MRTR prompt and a task are alternatives. Rule: task first, then MRTR, then `HeldResult`.
- Tasks have one advantage: no form to accept. The MRTR hold prompt asks a person for an Accept, which the real-client runs found confusing (STATE: "MRTR approvals are invisible to the model").

**Transports and modes.**
- *HTTP:* the gate already builds a fresh instance per request on the shared state, and `tasks/get` is stateless in this design, so it works on whichever copy gets it. The caller sends `Mcp-Name: <taskId>` (SDK checks it, `src-DVkcFPAa.mjs:5080`).
- *stdio:* works in principle (Claude Code lists stdio), but the process lifetime limit above applies, and two Claude Desktop copies share the journal anyway (they would both read the same hold).
- *Wrap, build, proxy:* all three go through `assemble` in `src/serve.ts`, and the gate answers held calls before any backend call, so the mapping is in one place. Proxy mode returning tasks for slow upstream calls that are not held is a different feature, out of scope.
- *Several copies:* with the derived ID, no task state is replicated; the hold record in the journal is the state, so `tasks/get` against any copy gives the same answer. (`authorityRead` catch-up, `src/gate.ts:906`, applies to reads of holds.)

**Evidence records.** A task poll is a read, like a check-back. Check-backs write no evidence today **[V from header comment: "it only reads state"]**, so a poll writes none. Creating the task is the existing `held` record, unchanged. If the board wants an audit of task answers (spec says receivers SHOULD log task creation, completion and retrieval), that is an optional new evidence fact name, which `docs/evidence-rules.md` allows to be added ("2.x may add names").

**Security.**
- Task ID bound to the caller's principal: yes, via the codec; a different caller gets the unknown-task error.
- No guessing: the ID is sealed and keyed, and the single-error path hides existence.
- Nothing runs on a poll: `tasks/get` calls the check-back read path (stages 2 and 3 only), as the MRTR retry already does (`src/holds/mrtr.ts:21` to `24`).
- The spec's rate-limit advice (SHOULD) maps onto existing admission limits **[NV]**.
- Cross-caller correlation: no `tasks/list`, per the extension.

**Open questions from the earlier note, answered.**
- *Uncertain and dead-lettered:* terminal `failed` with the fixed text (above); board to confirm.
- *Cancel of a pending hold:* the extension makes cancel cooperative and allowed to fail. Simplest safe choice: acknowledge and do nothing (the hold stays decidable by the approver), and say so in the `statusMessage`. Real withdrawal needs its own hold state, evidence and approver-side display, so it is a separate decision. Claude Code's `/tasks` `x` sends a cancel, so users will trigger this.
- *Truncation (G10):* keep the stored result as stored (8 KiB limit, `heldResultBytes`); same text on both paths.
- *Plan holds:* same mapping could apply later; leave out of the first cut.

## 5. Effort and placement

- **Additive?** Yes, if gated on both the revision and the client's extension declaration (as `canPromptHold` is for MRTR) plus an off-by-default setting. Other clients see today's `HeldResult`. **[V] by design reading, not tested.**
- **Public contract and records changes.**
  - ADR-004 v1 (`docs/contracts.md`): a new optional answer style and setting; frozen `HeldResult`, `HoldStatusResult` and hold records are unchanged. No change to records, if the ID is derived. The conformance suite is unaffected (it covers risk engine, sink and checkpoint store).
  - Needs: a new config key (config is validated and snapshotted), docs, an upgrade note, and fixed texts added to the fixed-refusal list.
  - A changed `HoldStatus` or a new hold state (real cancel) would touch records, and is the part to avoid in 2.0.
- **Size: M, about 8 to 12 engineer-days.** Roughly: low-level-server spike and extension declaration 1 to 2; task ID codec and `tasks/get` over the check-back 2 to 3; gating, config, docs 1 to 2; multi-copy and real-client tests (Claude Code with the 2026-07-28 revision, two copies, stdio and HTTP) 3 to 4; review and fixes 1.
- **Risks.**
  - The extension spec is draft-labelled and may change names. SDK 2.5.0 has no runtime, and `ServerExtension` is experimental ("may change in a minor release").
  - We would own a protocol surface the SDK will later provide; plan to replace our handler when it ships.
  - Claude Code's behavior is the product: if the result isn't shown to the model, the value shrinks (see §2).
  - The idle and exit limits (stdio, 5 and 30 min idle windows) mean a task for a 24 h hold needs steady polling; a client that exits abandons the task but not the hold.
  - 99% coverage floor and the 14 CI jobs apply; the e2e example needs a client that speaks the extension (a test-only one).
- **Options.**
  - **Phase 21B.** Pros: the client trigger has just fired; hold answers are fresh in mind. Cons: 21B's scope (response hook, sessions, cross-tool rules, ADR-004 freeze) is already large; it would land experimental code right before a freeze; and it delays 2.0 for something no one has tested with a real client.
  - **Phase 22.** Pros: nothing else. Cons: it is the security and release phase, and a new protocol surface is the opposite of release hygiene. Not recommended.
  - **2.1.** Pros: 2.0 ships on its current plan; the SDK may have a runtime by then; the spec should have settled; there is time for a real-client run. Cons: agents keep missing approvals until then; the 2.0 docs have to describe the limitation.
- **Recommendation.** 2.1, with two cheap steps now: (1) a half-day real-client probe outside the repo (a throwaway server answering a call with a task, run against Claude Code on 2026-07-28), to learn whether the model sees the result and what `/tasks` shows for `statusMessage`; (2) keep the 21B freeze compatible by confirming nothing in ADR-004 v1 prevents an optional hold answer style and a derived task ID (I found nothing that does). If the probe shows the model is told the result, consider moving it up to the start of 2.1 as the first item.

## What isn't verified

1. Whether Claude Code shows or tells the model a task's final result (the changelog and a third-party guide differ).
2. Whether the Claude Desktop chat app, Cursor, VS Code Copilot or others negotiate the extension (the matrix text was empty for them).
3. Whether the ext-tasks draft is the final text of SEP-2663.
4. Whether the low-level SDK `Server` MCPack uses can declare `capabilities.extensions` and return `resultType: "task"` from `tools/call`.
5. The size of a sealed task ID against the 1,024-character limit.
6. How Claude Code displays `statusMessage` for a task waiting on a human.
7. Rate-limit behavior for task polls against MCPack's admission limits.
8. The first Claude Code version with tasks (2.1.304 vs 2.1.319).
9. Nothing here was run against a real client or SDK code; the mapping is from reading code and docs.

## Sources

- https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks
- https://modelcontextprotocol.io/specification/2026-07-28/changelog
- https://modelcontextprotocol.io/extensions/tasks/overview
- https://raw.githubusercontent.com/modelcontextprotocol/ext-tasks/main/specification/draft/tasks.md
- https://modelcontextprotocol.io/extensions/client-matrix.md
- https://code.claude.com/docs/en/mcp
- https://claude.com/changelog/claude-code-mcp-tasks
- https://agentpatterns.ai/tools/claude/mcp-tasks-background/ (third party)
- Claude Code changelog, local copy at `/tmp/claude-1000/s/227539100567/scratchpad/cc-changelog.md`
- SDK 2.5.0 tarballs unpacked under `/tmp/claude-1000/s/227539100567/scratchpad/sdk25/`; installed 2.4.0 in the repo's node_modules
