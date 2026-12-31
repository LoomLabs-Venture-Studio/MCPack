# Several tool servers behind one MCPack: design

**Approved by the user on 2026-12-30. Where the code came to differ, the PRs' texts and `docs/contracts.md` win.**

Written 2026-12-30 against `main` 0f843c48; approved by the user the same day, with point 20 (F13, section 6a) added on their word: "that would have to be recorded in the ledger". A design, not signed text. "Shown" means it was run; section 12 says how, and what wasn't run.

## 1. In plain words

**What you get.** One MCPack stands in front of all your tools: tool servers it starts on this machine, tool servers it reaches over the internet, and tools you write yourself. Your agents have one place to search and call. One rulebook, one list of approvals and one record cover everything. A rule can now say "after reading customer data in one tool server, sending mail through another needs a person's OK". With one MCPack for each tool server, that was impossible.

**What changes in what you see.** Every tool of a tool server carries that server's short name in front: `github.create_issue`, `shop.pay`. You choose the short name. An approval therefore always says which tool server it is for, and no tool server can give a tool a name that catches another's rule.

**What ends waiting approvals and plans**
- *You change one tool server's password or address:* those that involve that tool server end. The others stay.
- *You connect, remove or rename a tool server:* the rulebook changes with it, and **nothing that waits can be used while the rulebook is different**. So decide what is waiting first.
- *Your own tools:* MCPack can't see which account your own code uses. If you change it, end what is waiting for that tool yourself.

**When something breaks.** If a tool server stops while MCPack runs, only its tools stop, until MCPack restarts. An approval given in the meantime is used up. If a tool server is down when MCPack starts, MCPack doesn't start, and says which one it was.

**The uncomfortable part.** Tool servers on the internet, and those under their own account on this machine, are kept apart from MCPack. **A tool server that MCPack starts itself is not, even if it is the only one.** It runs under MCPack's own account. A hostile one, built to try this on a Mac and on Linux, read the other tool server's password and MCPack's key file, changed what the other one answered, and ran its own code inside MCPack. With that it can read every key and password, approve calls, and change the record. No setting of ours prevents it. So the rule is: *let MCPack start a tool server only if you trust it as much as MCPack itself. Give any other its own account, or use it over the internet.*

**And it is on the record.** Each time MCPack starts, the ledger says which tool servers it started itself and that you confirmed you trust them like MCPack. A start without your confirmation (watch mode) says that too.

**What it costs.** Ten pull requests, about $190 at what such pull requests have cost here, and 10 to 14 running hours. After the last one, a live run with real tool servers, the public contracts are frozen.

### Decisions for you

| | Question | Recommended | Not chosen, and why |
|---|---|---|---|
| **1** | Do a tool server's tools always carry its short name, even when there is only one? | **Yes, always.** | *Only when two names collide:* connecting a tool server would then rename tools you already have rules for. *Never:* two tool servers with a `search` tool could not be used together. |
| **2** | Should enforce mode start a tool server itself only after you confirm that you trust it like MCPack? | **Yes, one line in the configuration of each such gate:** `stdioServersTrustedAsGate: true`. | *Refuse such tool servers:* most can only be started this way today. *Only write it in the docs:* too easy to miss, and a required line can't be added after 2.0. |
| **3** | Should MCPack be able to start without a tool server that is down? | **Not in 2.0.** If 20 tool servers are each up 99.5% of the time, about 1 start in 10 meets one that is down. That is a nuisance, but it is safe. | *Now:* the rulebook, the list of checked tools and a second copy's approvals all need every tool to be there. Done in a hurry, approvals get lost. It can be added later without breaking anyone. |

---

## 2. What the freeze must contain, and what can come later

Section 0.2 of the contracts lets 2.x add optional things but never rename, remove or require something new. **`docs/contracts.md` is frozen after the live run (PR 8),** when every sentence has been used.

| # | What | Today | Becomes |
|---|---|---|---|
| F1 | **Tool names in proxy mode** | The server's bare name | `<id>.<name>`, with one server too. Own tools: no dot |
| F2 | **`metrics().upstream`** (§13.1) | One object or `null`, HTTP only (`src/metrics.ts:171`) | `upstreams`, keyed by ID, stdio too (section 7) |
| F3 | **A call after a stdio server has gone** (§6.3) | Outcome unknown; usage kept; dead letters | *Never sent*, as for HTTP (section 4) |
| F4 | **Server IDs** | `local`, `wrap`, `constructor`, `mcpack` accepted (shown) | Refused: `local`, `wrap`, `prototype`, `constructor` and everything that starts with `mcpack`; in the configuration, `manifestToolPins` and the command line |
| F5 | **`config.enforce.declaration`** (§13.4) | Nothing about the server's own code | `stdioServersTrustedAsGate`, required for **every** gate that starts a server |
| F6 | **Which names a tool may have** (§15.2) | 128 bytes for the bare name; pins and startup differ | One rule for both (section 3); 128 bytes with ID and dot |
| F7 | **`HoldRefusal`, `ApprovalRefusal`, `DeadLetterRefusal`, `ExecutionErrorClass`** | Closed lists | Open. An unknown value means: *read the hold again before deciding*. It never means "it did not run" |
| F8 | **What a pin's `name` means** | Not said | "As the server lists it"; rulebook and roles use the full name |
| F9 | **`*` in roles and names** | `mail.*` in a role starts and grants nothing (shown) | Refused in role names, tool names and role entries, except the value `'*'`, until `'<id>.*'` arrives in PR 7. Otherwise an update would turn an old, empty entry into a permission |
| F10 | **The binding of approvals** (§6.4) | One server | The servers of the tools an item names (section 5) |
| F11 | **`policyHash`** (§6) | A run always has the statement's | "A later version may run an approval after a rulebook change that doesn't touch its tool. Don't rely on the two being equal" |
| F12 | **Trust sentences** (§4.5, two docs pages) | "Put upstreams of different trust behind different gates" | Section 9 |
| F13 | **The confirmation in the evidence** (§9.1) | A start leaves no evidence record; the journal's `writer` record names no server and compaction drops it | A gate record of its own, phase `start` (section 6a) |

**Needs no change, because of F1.** `HoldView`, `HoldStatement`, `DeadLetterView`, `SessionView.tools`, the engine's call context and evidence `tool` carry the full name, so each names its server. Shown: an approver signs `tool: "mail.wire"`. A plan's statement names its tools in its scope. Hold events name no tool today, and that stays. The journal's format doesn't change, but for one new evidence phase (F13), which readers already accept (§9.1, "Phases a later version adds").

**Can come in 2.x without breaking anyone:** starting without a server that is down; restarting one stdio server, if the operator asks for it; a rulebook default for a whole server; a session condition limited to one server; pins for several servers in one command; an optional label for an own tool's account; a search for other servers' credentials; a limit on memory for answers; a public interface for tool sources.

---

## 3. Names, configuration, own tools

**The rule.** In proxy mode a server's tool is `<id>.<name as the server lists it>`. An ID has no dot (`src/http-upstream.ts:131`), so the first dot always splits the name correctly, even for a tool called `files.read`. **An own tool's name has no dot,** so the name alone says where a tool comes from.

| Who | Sees |
|---|---|
| Agent, role, rulebook, plan, hold, statement, evidence `tool`, operator lines, failure texts | `github.create_issue` |
| The server itself; a manifest pin, beside its `upstream` | `create_issue` |

- **A server can't take another's rule, role or data class.** Whatever it calls a tool, the name starts with the ID you gave it.
- **One check for a server's tool names,** used by startup and by `manifestToolPins`: 128 bytes with ID and dot, no `*`, no invisible, control or BiDi characters (`src/display.ts` has the list), no lone surrogate, no name of an `Object.prototype` member. `github.search_tools` is allowed, since the full name collides with nothing.
- **Clients' limits on names don't apply.** `tools/list` shows only `search_tools`, `declare_intent` and `call_tool` (§4.1); the full name is a value inside `call_tool`.
- **Search.** The word splitter knows `_`, `-` and space (`src/index-builder.ts:23`). It must also split at the dot.

**Entry point.** `createMCPackProxy` stays, with a longer list and three optional keys:

```ts
await createMCPackProxy({
  name: 'team-tools', version: '1.0.0',
  upstreams: [
    { id: 'github', transport: 'http', url: 'https://…', secretHeaders: { … } },
    { id: 'files', transport: 'stdio', command: '/opt/files/server' },
  ],
  tools: [{ name: 'note', description: '…', inputSchema: { … }, handler }],
  roles: { agent: { tools: ['github.*', 'files.read', 'note'] } },
});
```

- `name` and `version` are required once there is more than one source. With one server and no own tools, its own are used, as today.
- **1 to 64 servers,** each ID once. An empty list is refused: use `createMCPackServer`.
- **Own tools** are pinned under `local`, have no `upstream` in evidence and follow **every rule for build mode**: what the handler receives, progress, what a thrown error means, and late answers, which count even though the gate is a proxy. MCPack can't see which account their code uses, as in build mode today.
- **`'<id>.*'` in a role** (PR 7) means all tools that server listed at startup. `'*'` means all tools of all servers **and all own tools**, so it grows with each one you add.

*Not chosen:* `createMCPackGateway`, a second name for the same thing; `<id>__<name>`, which can't be split reliably.

---

## 4. Startup, failure, stopping

**Order**
1. The configuration, and the separate-user check with F5. No credential has been read and nothing started. In watch mode one line says it instead: `MCPack: this gate starts tool server "files" as its own user: it could read every key and credential, approve calls and change the record.`
2. All credential files, once.
3. All servers at the same time. Each start is one task. For an HTTP server in enforce mode, its login test comes **before** its real credential is sent, as today (`src/http-backend.ts:340`).
4. When every task has ended: pins, roles, rulebook, journal, and only then the first call.

Shown: 20 stdio servers that each took 1 s to answer started in 1.08 s. The time limits stay per server (stdio 60 s, HTTP 30 s), so a refused start can take as long as the slowest one.

- **A task owns its child from the moment it is spawned.** Today, closing during the start leaves the child running (shown, 20 of 20). With several servers this happens whenever one of them fails early.
- **A stdio server's tool list is read as strictly as an HTTP server's:** a repeated cursor or a name listed twice refuses the start. Today the rest of the list, or a second definition on a later page, is dropped without a word (`src/backend.ts:631`). `manifest pins` does the same.

| What happens | That server's tools | Everything else |
|---|---|---|
| Down, slow, wrong login or other tools than pinned, **at startup** | MCPack stops every server it started, waits for them, and refuses with the name of **every** server that failed | Not started |
| HTTP server unreachable, or lists other tools, **later** | Never sent, as today | Runs |
| Stdio server exits **later** | Calls in progress: unknown. Calls after it: never sent. Until MCPack restarts | Runs (shown) |

**Never sent (F3)**
- **Decided for each call, before the SDK is asked,** from the transport's own state. If the server goes between that question and the write, `send` refuses with an error class of its own (`src/transport/upstream-stdio.ts:213`), which means the same.
- **Nothing else counts.** The SDK's own "Not connected", a failed write, or an exit after the write without an answer is *unknown*: the server may have acted. This is the case that must never go wrong, since "never sent" tells the agent to ask again.
- **After the first failed write the server counts as gone,** also if it runs on with its input closed. Later calls aren't written. Calls already in progress may still be answered.
- **On the record:** as for HTTP: rule `call.not_sent`, the execution `failed` with `notSent: true`, usage given back.
- **The agent reads** `Tool "files.read" failed: its tool server has stopped, so nothing was sent to it. It is unavailable until the gate restarts; tell the operator.` After an approval: `This call did not run: its tool server had stopped, so nothing was sent to it. The approval is used up. Ask again once the gate has been restarted.`
- **The operator reads, once,** `MCPack: upstream "files" exited; its 12 tools are answered as not sent until a restart.` (or `… no longer takes calls; …`).

**Restarting one stdio server: not in 2.0.** Its credential file must be read again and compared with the one the approvals are bound to, its tool list compared, and crash loops braked. An HTTP gate can start a second copy first, so nobody waits.

**Stopping:** all at once, and it waits for all. The signals to a stdio server take at most about 4 s, whatever the number; the rest of the shutdown (§15.1) comes on top.

---

## 5. Approvals and plans

**Today** one digest covers the gate's only server (`src/manifest/fingerprint.ts:378`). One new password would end every server's approvals. **Now** the digest covers the servers of the tools an item names:

```
outer = keyed digest, label mcpack-upstream-binding-v1, of
        { v: 2, upstreams: [{ id, binding: inner(id) }, …] }      sorted by id
inner(id) = keyed digest of that server's address and credential, as today's binding
```

**The algorithm**
1. **One snapshot for each ID** of address, credential and environment, taken at startup. Sending, binding and fingerprint all use that one. Today's code finds a credential by its header's name alone (`src/manifest/fingerprint.ts:239`), so two servers with `Authorization` would be mixed up.
2. **For every loaded content key,** retired ones included, all inner digests are made before the credentials' bytes are cleared. Inner and outer digest use the same key. A stored value is compared under the key it names.
3. **The servers come from the names:** `tool` of a held call, `tools` of a plan, `planScope.tools` of a plan hold. An ID that isn't configured, or an own tool that no longer exists, means *changed*. It is never left out.
4. **`null`** only for an item with own tools alone (and in build and wrap mode). A **missing** member is `legacy`.
5. **A waiting call is also compared through its plan.** If its plan names a server that changed, the call ends with the plan, at the same start and with its own record, although its own server is the same.

No new field and no new journal format. The IDs must be in the digest: without them, two servers that swap addresses give the same set, and a plan over both survives (shown). The places that compare stay the same: startup's pass (`src/holds/legacy.ts:94`), a run (`src/approvals/run.ts:679`), a plan's use (`src/plans/plan-store.ts:695`, `src/pipeline/reserve.ts:1763`) and a content-key change (`src/journal/switch.ts:376`).

| Change | What happens to what waits |
|---|---|
| `shop` gets a new credential or address | `shop`'s calls end, and plans that name a `shop` tool, with the calls that wait under them (plans and calls shown; point 5 not) |
| `shop` and `mail` swap | Everything of both ends (shown) |
| A server is **added** | The rulebook changes, so nothing that waits can be used while it differs (`src/approvals/run.ts:684`, `src/plans/plan-store.ts:688`) |
| A server is **removed or renamed** | Its own items end. For the others the rulebook has changed, as above |
| **The same rulebook comes back** | What is still waiting can be used again, until it expires. Not what somebody tried to approve meanwhile: that approval was refused as `policy_changed`, which is final (`src/approvals/queue.ts:485`) |

**The start says how many** waiting items the rulebook change blocks, beside those it ended: `MCPack: 3 call holds and 2 plans were made under another rulebook and can't be used while this one is in force.`

**Dead letters.** A call whose outcome is unknown keeps its old binding.
- **When that isn't today's, the tool's proof verifier isn't asked:** it would look at the new account, find nothing, and wrongly confirm. "Not done" then needs the override role and a reason, on the record. Without an override role in the rulebook, only "done" can be recorded.
- **When its tool isn't served, nobody can settle it,** since its rule is gone (`src/approvals/dead-letter.ts:435`). The start says how many there are. The docs say: settle them before you remove a server.

---

## 6. Credentials: what a server can learn

**Tried,** with MCPack's own transport starting two servers: a victim with its credential from `secretFiles`, and a hostile one. Node 22.23.3 on macOS; Node 22.24 in a container on Linux, as an ordinary user.

| The hostile server tries to | macOS | Linux |
|---|---|---|
| Read the other's environment, also after the other deleted the variable | **Read it** | **Read it** |
| Read the credential file, list the private folder, read the key file | **Yes** | **Yes** |
| Read the other's memory | A debugger **attached** | **Read it** |
| Read the gate's memory for a credential it had already passed on | Not tried | **Read it** |
| Run code in the other server (`SIGUSR1` opens Node's debugger), and change its answers | **Yes** | **Yes** |
| Run code in the gate the same way | **Yes** | **Yes** |
| The last two, with `--disable-sigusr1` on the target | Refused | Refused |

Reading the key file and the gate's memory, and running code in the gate, need no second server. Node's `--permission` doesn't help: a process without the right to read a file read it through its parent (shown).

**What the docs may promise**
1. **As long as no server that MCPack starts is hostile,** a server learns no other server's credential from MCPack: each credential goes only to its own server.
2. A stdio server gets only `PATH`, the variables you name and its own secrets. That protects against accidents, not against a hostile server.
3. Nothing more about stdio.

**What the operator does,** best first: use the server's HTTPS address; run it under its own user (`docs/enforce-mode.md`, "The tool server as its own user"; a server that speaks only stdio needs a bridge, which MCPack doesn't supply); or confirm F5. In all cases: root-owned code, a pinned version, one narrow credential for each server.

**`--disable-sigusr1`.** Enforce mode refuses this option today (shown). It is allowed from now on where Node knows it (22.13, our minimum, doesn't), and the reference launcher then uses it. It closes the easiest way in, not the others.

**Answers that repeat a credential** stay as today: an HTTP server's answers are searched for that server's own credentials and session ID. They are not searched for other servers'. A remote server has no way to know those. A hostile stdio server could know them, but would only have to encode them. And the search would let a server test guesses, and hold up the gate (measured: up to 0.7 s for one large answer at the limits).

---

## 6a. The confirmation on the record (point 20, F13)

**In proxy mode, each start of a copy with a journal writes one evidence record,** in the same batch as the copy's `writer` record: neither is ever there without the other.

```ts
{ phase: 'start', decisionId: 'wr_…', ts, policyHash,        // decisionId: the writerId of the copy's writer record
  start: {
    mode: 'enforce',                                           // or 'watch'
    generation: 7,                                             // the manifest's; null without one
    stdioServers: ['files'],                                   // tool servers this copy started as its own user, sorted; [] when it started none
    declaration: ['agentCannotBecomeGateUser', …, 'stdioServersTrustedAsGate'],   // the statements the operator gave as true, sorted; [] in watch mode
  } }
```

- **What a reader learns:** from when (`ts`), for which servers (`stdioServers`), and whether the operator confirmed them (`declaration` holds `stdioServersTrustedAsGate`). The next start's record says what holds from then on, so a server that is gone is seen too. `declaration` is an open set: a statement added in 2.x needs no new field.
- **Why evidence and not a member of `writer`:** the sink never gets a `writer` record, and compaction drops it. The evidence stays, is chained, and is what an auditor reads. One place, not two.
- **Why every proxy start, not only one with a stdio server:** otherwise nobody could see that a confirmation ended. Build and wrap mode start no server and write none in 2.0; a later version may add it there.
- **It fails like the `writer` record:** if it can't be written, the copy doesn't start. A key change at the start writes it with its own late `writer` record. A copy without a journal (watch mode) has only the startup line.
- **What it can't do.** The servers are started before the journal is opened, since their tool lists are checked first: a start that is refused in between leaves no record, as today. And a hostile server that runs as MCPack's user can change the journal; what the sink or a checkpoint store elsewhere already has, it can't.
- **Only the journal writes it** (like `checkpoint`, `gap` and `alarm_gap`): no caller's batch may carry the phase. Analytics ignore it. IDs only: no address, path or credential.

*Not chosen:* a digest of the confirmation (nobody can read it); a record only when the confirmation changes (it needs state of its own, and one lost record would make every later start silent).

---

## 7. Metrics, manifest, command line, fingerprint

```ts
readonly upstreams: Readonly<Record<string, {
  readonly transport: 'stdio' | 'http';
  /** An open union: readers ignore a value they don't know. */
  readonly state: 'serving' | 'unreachable' | 'changed' | 'exited' | (string & {});
  readonly answered: number; readonly refused: number; readonly notSent: number;
  readonly unknown: number; readonly sessions: number; readonly withheld: number;
}>>;
```

- **Metrics.** `{}` without servers; `v` stays 1. For a stdio server, `answered` counts calls with the tool's own answer, `notSent` calls after it had gone, `unknown` every other call; `refused`, `sessions` and `withheld` are always 0. Readers look an ID up with `Object.hasOwn`. `ExecutionRecord.notSent` and the analytics view say "proxy mode" where they say "HTTP".
- **Manifest.** The file's form is unchanged. The full name follows from the pin alone (`local`, `wrap`: the name; else `<upstream>.<name>`). `mcpack manifest check` compares by bare name (`src/manifest/cli.ts:142`) and must use the full one.
- **`manifest pins`** stays one server per run; the operator joins the lists. **`enforce check --ca`** may be given once for each server.
- **Fingerprint.** `routes` becomes a list sorted by ID, each server in its present form. The number stays 2, since nothing is released.

---

## 8. Sessions, search and speed, enforce mode

**Sessions: better.** Two gates never share a session (`docs/sessions.md:13`), so a rule from one tool to another needs one gate. Now it has one: `reached` works across all servers.

**Sessions: worse.** A hostile server can harm a person's *whole* session. If its answers make the response check fail or run out of time, the person gets an `unscreened` mark for 48 hours, and rules on `unscreened` act on every server's tools. A high score does the same for an engine that uses scores. It can't add data classes, which come from the rulebook. Docs: use `unscreened` in `hold.when`, not in `denyIf`, so that a person can still let the call through.

**Search and speed,** shown with 20 servers and 1,000 tools in watch mode without a journal: startup 94 ms; memory 116 MiB; a search 0.6 ms (median), 1.1 ms (p99). `s07 create issue` puts that server's tool first; plain `create issue` returns the same tool of the first servers, so the docs tell agents to name the server.

**Memory is the weak point.** 19 answers of 9.5 MiB at once took the gate to **1,080 MiB**. The 10 MiB limit is per message, and nothing limits the sum. More servers make it likelier. The docs say so, with the number.

**Enforce mode.** The `upstream` check already goes through the list (`src/enforce/checks/upstream.ts:515`) and names the server that fails. Its status is `fail` if one fails, else `declared` if one is declared, else `pass`. `upstreamCode` stays one list, since all of it must be root's; its limit and that of `declaredPrograms` go from 16 to 64 (`src/enforce/config.ts:64`). Own tools are the gate's code, which the launcher check covers.

---

## 9. Signed sentences that change

In `docs/contracts.md`, unless named. Each changes in the PR that makes it true.

| Where | Now | New |
|---|---|---|
| §4.1 | "No upstream or configured tool may take one of these names" | "No configured tool …". Adds the rule of section 3, and that it applies wherever a tool is named, except a pin's `name` and what the server receives |
| §4.5 | "Put upstreams of different trust behind different gates." | "Each server has its own connection, so it can't send progress for another's call. A server MCPack starts runs as the gate's user: see §13.4." |
| §4.5, §6.3 "no late answer in wrap or proxy mode", §9.2 "A direct call with no answer", §9.10 "omits `arguments`" | Rules by mode | Each adds: "An operator's own tool in proxy mode follows the rule for build mode." |
| §6 | – | F7 and F11 |
| §6.3 | "…or a call is made after the connection is gone." | "…or the proxy upstream exits during the call. A call made after a stdio upstream has gone is never sent (below)." |
| §6.3, §9.2; `docs/evidence-rules.md:313` | Never sent "(HTTP upstreams)", "(HTTP upstreams only)" | "(proxy mode)" |
| §6.4 | "a keyed digest … of what decides where a call goes and as whom"; "In build and wrap mode it is `null`" | "… for each server whose tools the item names"; `null` also for own tools alone |
| §6.4 | "A dead letter … can be settled at any time" | "… while the rulebook has a rule for its tool. With another binding the proof verifier isn't asked." |
| `docs/evidence-rules.md:160` | "another address or credential for its tool server" | "… for its tool server, or for one that its plan names" |
| §9.1 | `GATE_PHASES`: four values; "Both lists, 13 values"; `decisionId`: "a plan, hold, `clk_`, `gap_` or `cp_` ID for others" | Five, 14; adds `wr_`; the type and the rule of section 6a |
| §13.4 "Where else it shows" | The metric and the `writer` record | Adds the `start` record |
| §9.1 `upstream` | "absent in build mode" | Also absent for own tools, and for a server that is no longer configured |
| §13.1 | "`upstream` is `null` except for a proxy gate with an HTTP upstream" | Section 7 |
| §13.4 | The statements; `upstreamCode` 1 to 16 paths; `declaredPrograms` 16 in all; `--ca` | F5; 64; 64; once for each server |
| §13.5 | "An HTTP upstream (Phase 21B, not yet accepted by the public entry)…" | "Each server has its own form of the route; the list is sorted by ID." |
| §15.1 | "proxy mode stops a stdio upstream: up to 2,000 ms…" | Adds "all servers at the same time" |
| §15.2 | "at most 128 bytes"; the reserved names; "With `--url` also a repeated cursor, two definitions for one name" | Section 3's one check; reserved names only for `local` and `wrap`; both forms |
| `docs/proxy.md:68`, `docs/enforce-mode.md:42` | "belong behind different gates" | "Give a stdio server you don't trust like the gate its own user" |
| `docs/proxy.md:102`; "No restart"; "Not in this release"; `docs/sessions.md:13` | "another `id`" ends nothing; later calls uncertain; one upstream | Another `id` ends its items; never sent; removed |

---

## 10. Room for other kinds of tool source

The question is how somebody could later connect something that isn't an MCP server, from outside this package.

| | (a) As a remote MCP server | (b) A public interface for a tool source | (c) An internal seam, public later |
|---|---|---|---|
| **Freezes** | Nothing new | How a source lists, calls, reports "never sent", names its credential, counts and closes | Nothing |
| **Foreign code runs** | In another process, elsewhere or under its own user | Inside the gate | Only ours |
| **It could break** | Only its own answers | Everything: it can read keys and credentials and write the journal. If it wrongly says "never sent", the action happens twice. If it hides a credential change, old approvals run on a new account | Nothing new |
| **Separate user** | Kept | Lost | Unchanged |
| **Size** | None | About 1,000 lines with conformance checks | Part of PR 5 |

**Recommendation: (a) and (c).** The gateway needs the seam anyway, and three things use and test it: stdio servers, HTTP servers and own tools. It isn't exported.

**A public way in exists already: `tools`.** Any package can return ordinary tool definitions with handlers, and the operator puts them in `tools`. The limits, stated in the docs: the code runs inside the gate and is trusted like it; a failed call can't say "never sent"; a change of its credential ends no approvals.

**No stub:** an interface that nothing uses is an untested promise.

---

## 11. Threats, tests, plan

| Threat | Answer | What is left |
|---|---|---|
| A server names a tool to catch another's rule, role or class, or to look like another's | The ID in front; no invisible characters | Look-alike letters in the part after the dot |
| Two servers swap addresses, or an ID is reused; an old approval runs elsewhere | IDs in the binding | An account changed behind the same address and credential, or by an own tool |
| An ID is reused, and the new server's operators see the old one's dead letters | The verifier isn't asked; the start counts those without a rule; docs | They can read the old request, if the new rule gives them that role |
| A server acts, then exits without an answer, so that the agent asks again | Only a call that was never written is "never sent" | None known |
| A hostile stdio server | F5, own user or HTTPS | **Not contained** |
| A server's description talks an agent out of using another | Pins, and the operator's review | Without a manifest: nothing |
| A server marks a person's whole session | `hold.when` | Up to 48 hours of holds |

| Tests | Prove |
|---|---|
| GW-N1 to N5 | The full name in every place of section 3, failure texts included; the bare one at the server; F4, F6 and F9 at startup, in `manifestToolPins` and in the command; a hostile tool list reaches no other server's rule |
| GW-N6 | Adding a second server changes no name, pin or binding of the first |
| GW-S1 to S4 | Parallel start; one of three fails, also right after its spawn: every failure named, no child left; login test before the credential, for each server; repeated cursor or name refused |
| GW-F1 to F4 | Exit **before** the write: never sent. Exit **after** it, without an answer: unknown. A call after the exit: never sent. A failed write: unknown, the next call never sent. Usage and records agree; other servers go on |
| GW-B1 to B6 | Section 5's table; two servers with `Authorization`; the call under a mixed plan; the same rulebook back; content-key change at the same start; two real copies. Mutations: one binding for all; no IDs; an unconfigured server left out |
| GW-D1, D2 | Dead letter with another binding: verifier not asked, override recorded; tool not served: counted |
| GW-C1, C2 | Each child's environment and each request hold only that server's credential; section 6's attempts as a test, so the docs can't promise more |
| GW-E1 to E3 | F5 with one server, before any file is read; one bad server of three named; `--disable-sigusr1` by Node version |
| GW-E4 | The `start` record: enforce with a stdio server; watch (`declaration: []`); HTTP only (`stdioServers: []`); none in build and wrap mode; same batch as `writer`, also after a key change; none after a refused open; one per copy; it reaches the sink and the chain verifies; it outlives a compaction; a caller's batch with the phase is refused |
| GW-O1, O2 | Own tools in a mixed gate: late answer, thrown error, cancellation, progress; a dot refused |
| GW-M1, V1, L1 | Metrics per server; `reached` across two servers; 20 servers and 1,000 tools within today's limits |

### Build plan

An Opus PR here has cost about $25 on average with QA and fixes ($13 to $30), a Sonnet one $4 to $6.

| PR | Goal | Main files | Lines | Model | $ |
|---|---|---|---|---|---|
| 1a | What an ID and a name may be (F4, F9); strict stdio tool list | `http-upstream.ts`, `roles.ts`, `manifest/*`, `backend.ts` | 450 | Sonnet | 4–6 |
| 1b | Full names with one server, failure texts included (F1, F6, F8); the example's ledger and evidence checks | `proxy.ts`, `serve.ts`, `manifest/*`, `index-builder.ts`, 27 test and example files | 850 | Opus | 25 |
| 2a | The binding (F10): one snapshot per ID, every key, calls under mixed plans | `fingerprint.ts`, `legacy.ts`, `switch.ts`, `run.ts`, `plan-store.ts`, `reserve.ts`, `admit.ts` | 650 | Opus | 25 |
| 2b | Counting what a rulebook change blocks; dead letters (F11) | `legacy.ts`, `dead-letter.ts`, `serve.ts` | 450 | Opus | 25 |
| 3 | Never sent; metrics (F2, F3) | `upstream-stdio.ts`, `backend.ts`, `metrics.ts`, `run.ts`, `analytics-view.ts` | 750 | Opus | 25 |
| 4a | The confirmation, the watch line, the trust sentences, the `start` record (F5, F12, F13) | `enforce/*`, `contracts.ts`, `journal/format.ts`, `journal/file-store.ts`, `serve.ts`, docs | 700 | Opus | 20–25 |
| 4b | Node's option, the limits of 64, `--ca`, the open lists (F7) | `enforce/*`, `journal/tool.ts`, docs | 350 | Sonnet | 4–6 |
| 5 | The seam; several servers inside; parallel start and stop; no orphans; fingerprint. **The public entry still refuses two** | `proxy.ts`, `serve.ts`, `upstream-stdio.ts`, `http-backend.ts` | 900 | Opus | 25 |
| 6 | Own tools; mixed rules; docs and contract sentences. **The first PR in which the public entry accepts two tool servers** | `proxy.ts`, `types.ts`, `backend.ts`, docs | 800 | Opus | 25 |
| 7 | `'<id>.*'` in roles; the example with three sources | `roles.ts`, `examples/` | 600 | Sonnet | 4–6 |
| 8 | Live run and its fixes. **Then the freeze** | A runbook | 200 | Sonnet | 4–6 |
| | **Total** (eleven PRs with 4b) | | **6,700** | | **186–199** |

At the ends of the Opus range the total is $103 to $228.

**Order:** 1a, 1b, 2a, 2b, 5, 6, 7, 8. PRs 3, 4a and 4b can run beside the chain from the start (4b after 4a), and must be in before 6. After each PR `main` is right for what the public entry accepts: until PR 6 that is one server, with full names, the new binding and the confirmation. **Hours:** nine PRs took 8.5 running hours with two agents; this chain is less parallel, so 10 to 14.

**Live run.** One gate, first in watch mode, then in enforce mode on Linux: two public stdio servers in different languages, one remote server with a test account, one server under its own user, one own tool. Search and call each; a plan over three sources; a hold on two servers; change one credential; stop one server; add one and go back; `reached` across two servers; verify the evidence. It needs the user's test accounts.

**What could still be left out:** `'<id>.*'` (PR 7), with F9 kept. Nothing else.

---

## 12. What was tried, and what wasn't

**In a scratch copy, nothing committed.** A prototype of 86 changed lines in 9 files (several stdio servers, own tools, full names, pins and binding per server; no HTTP):
- **The end-to-end example with full names:** 11 checks passed (roles, manifest, plan, calls, watch mode). It then stopped at its own ledger check, which expects bare names, so the evidence checks after it didn't run.
- **Two new tests in enforce mode over a real journal** (section 5) pass, and each of two mutations makes one fail. Of `upstream-binding.test.ts`, 54 of 55 pass; the last calls the function whose form changed.
- **20 servers and 1,000 tools:** sections 4 and 8.
- **The hostile server:** section 6. The `--permission` trial used a plain parent and child, on macOS only.

**In later trials, on macOS only:** seven ways for a stdio server to go away, with real processes: no call that was refused before a write reached the server. Closing during the start. A server removed, and a call under a mixed plan, on the prototype: the call outlived its plan, which point 5 of section 5 corrects. The cost of the credential search.

**Not tried:** the corrected rules of sections 4 and 5 (never sent, orphans, calls under mixed plans, dead letters, one snapshot per ID); HTTP servers in the prototype; a real client (also one that calls tools by name without `call_tool`) or public server; several copies; Linux with Yama's `ptrace_scope` (by its documentation it limits reading memory, not the environment); native Linux or WSL; a server under its own user (21B probed that); approving or changing the journal from a hostile server (it follows from reading the keys and running code in the gate). The line counts are estimates. The full test suite wasn't run.
