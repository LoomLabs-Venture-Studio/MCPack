# The live test: `_meta` with real clients (v2.0)

This page is the runbook for testing MCPack's handling of a request's `_meta` with real MCP clients (Claude Code, Claude Desktop and at least one other). It is run by hand, once the 2.0 phases are finished and before the release. Each check is paired with a **gate-off control**: the same client, the same request, straight to the same test upstream with no gate in between.

> **Status.** v2.0 is in progress and not on npm yet. The test servers are in the repository (`test/harness/rc21a-server.ts`), not in the package: you run them from a checkout. They are no-op tools: nothing is sent or changed anywhere. A failed check is not fixed or waved through here: it goes to the board before the release is made.

## What it tests

Phase 21 decides what an upstream receives of the caller's `_meta` and what a caller receives of the upstream's ([the `_meta` rules](contracts.md)). The rules differ by mode:

| A key the client sends | Enforce | Watch |
|---|---|---|
| `progressToken` | Never forwarded as sent; the gate relays progress under the client's own token | Same |
| `traceparent`, `tracestate` | Forwarded when valid, as sent | Forwarded as sent; an invalid one is recorded in `meta.wouldDrop` |
| `baggage` | Dropped | Forwarded as sent; recorded in `meta.wouldDrop` |
| MCPack's own (`mcpack/...`) and MCP-reserved (`mcp/...`, `io.modelcontextprotocol/...`) keys | Removed | Removed |
| Any other (extension) key | Dropped, unless the tool's rule lists it (here only `echo_meta` lists `example.com/region`) and the value has the listed format | **Forwarded as sent**, and recorded in the evidence's `meta.wouldDrop` when enforce would have dropped it |

So in watch a caller's values reach the upstream as the client sent them (apart from the always-removed keys), and in enforce they don't. A held call, when it is approved, runs with MCPack's own two keys only: the caller's `_meta` is never replayed. In both modes a result loses `mcp/www_authenticate`, the spellings of it and the other host-action keys, MCPack's family and MCP-reserved keys from its `_meta`, from each part's and from each embedded resource's.

## The servers

One file, `test/harness/rc21a-server.ts`, run with `npx tsx` from the checkout. Each client entry is one command with one role:

| Role (server name in the client) | What it is |
|---|---|
| `mcpack-meta-control` (`--control`) | The **gate-off control**: the test upstream straight to the client |
| `mcpack-meta-watch` (`--gate watch`) | MCPack's proxy gate in watch mode in front of the same upstream |
| `mcpack-meta-enforce` (`--gate enforce`) | The gate in enforce mode, with a separate approver. A client entry can't pass MCPack's separate-OS-user check, so this server answers it through MCPack's own test seam (as the earlier live tests' servers do): this page tests `_meta`, not that check |

The upstream has four tools:

- `slow(steps, delay_ms)`: reports progress, one step every `delay_ms`.
- `echo_meta(note)`: answers with the `_meta` it received. Its rule lists one extension key, `example.com/region` (lowercase letters, digits and `-`).
- `result_with_action_key()`: answers with a result whose `_meta`, one part's and an embedded resource's carry `mcp/www_authenticate`, other spellings of it, a key of MCPack's family, an MCP-reserved key and one harmless key (`example.com/kept`).
- `hold_me(amount)`: the rulebook holds it from an amount of 100 (enforce only: watch holds nothing).

The two gates serve MCPack's standard surface, `search_tools`, `declare_intent` and `call_tool`: the model finds a tool with `search_tools` and runs it through `call_tool`. The control lists the four tools directly. Both run the same code on the way to the upstream.

**What each server records**, one JSON line per event, in the `control`, `watch` and `enforce` directories of `~/mcpack-rc21a/` (that directory is made with mode 0700 by the first server that starts):

| File | What |
|---|---|
| `upstream.jsonl` | Every call the upstream received, with the request's `_meta`, **every key with its value**, exactly as it arrived |
| `wire.jsonl` | The client-facing side: the client's name and version, each `tools/call` request's `_meta` **as the client sent it**, each result's `_meta` keys (the result's, each part's, each embedded resource's), and the progress notifications sent |
| `journal/evidence/` (gates) | The gate's evidence, including each call's `meta` (`received`, `dropped`, `wouldDrop`, `hash`) |

`--check` prints all three side by side (below). A client may start two copies of one server (Claude Desktop does); both write to the same files, and the `pid` field tells them apart.

## Values that are yours

Everything below is paste-ready. These are the only values that depend on your machine:

| Value | What it is |
|---|---|
| Your checkout | The directory with `package.json`. Open the terminal there; the commands never name it |
| Where your client keeps its server list | Claude Code: `claude mcp add` (below). Claude Desktop: Settings, Developer, Edit Config opens the file. Cursor: its MCP settings open `mcp.json`. `--print-config` prints the entries with your checkout's path filled in |
| The hold ID in check 6 | Read from `mcpack-approve list` by the command in check 6 |

## 1. Set up (once, about 10 minutes)

In a terminal in your checkout. (A client on Windows with the server in WSL: use a WSL terminal, and every `~` below is the WSL home directory.)

```bash
. ~/.nvm/nvm.sh && nvm use 22.23.3
node -v
npm ci
npm run build
npx tsx test/harness/rc21a-self-check.ts
```

`node -v` prints `v22.23.3`. (The servers need Node 22.13 or later. The test upstream the gates start is plain JavaScript, `test/harness/rc21a-upstream.mjs`, so it needs no type stripping; the rest runs under `tsx`.) `npm run build` makes the approver command (`dist/bin/mcpack-approve.js`). The self-check runs the six checks below with a minimal SDK client, through all three servers, and ends with `rc21a self-check: PASS: 32 passed, 0 failed`, with a matrix of the checks by server. Fix any failure before using a real client: the servers are broken, not the client. (Each of the six faults, `npx tsx test/harness/rc21a-self-check.ts --fault keep-result-key` for one, runs a deliberately broken gate in place of the real one and must exit 1 with the matching check failing; the faults are `drop-progress`, `drop-traceparent`, `leak-extension`, `leak-reserved`, `keep-result-key` and `no-hold`.)

Expected on stderr when a gate starts: an SQLite `ExperimentalWarning`, and in enforce a line starting `MCPack: enforce mode: the separate-OS-user check passed`. Neither is a failure.

Print the client entries:

```bash
npx tsx test/harness/rc21a-server.ts --print-config
```

## 2. Per client

Do the whole of sections 3 and 4 for each client in turn, starting from a clean directory:

```bash
npx tsx test/harness/rc21a-server.ts --reset
```

(It prints `removed ...`, or `nothing to remove` the first time.) Then add the three servers.

**Claude Code.** Run the three `claude mcp add ...` lines that `--print-config` printed (section 2 of its output), from a terminal. Start a session with `claude`. `/mcp` lists the servers. Remove them afterwards with `claude mcp remove mcpack-meta-watch`, `claude mcp remove mcpack-meta-enforce` and `claude mcp remove mcpack-meta-control`.

**Claude Desktop.** Merge the entries `--print-config` printed (section 1, or the `wsl.exe` form for Desktop on Windows with the server in WSL) into `mcpServers` of Desktop's config file, back it up first, and quit Desktop fully (the tray icon, Quit) before starting it again. Desktop starts each server twice and keeps both; the servers allow that.

**Another client (Cursor, or any client that reads an `mcpServers` file).** The same entries as Claude Desktop's.

A client that lets you set a request's `_meta` yourself (some inspector tools have a metadata field; check yours) can do checks 3, 4 and 6 with your own keys: section 3 gives the JSON. Say in the record whether the client you used can.

## 3. The six checks

For each check, do the **gate-off control** first (the `mcpack-meta-control` server), then the same in `mcpack-meta-watch` and in `mcpack-meta-enforce`. Start a fresh conversation for each server and tell the model which server to use, so it doesn't pick another. For a gate, add "through `call_tool`" to the prompt, since a gate lists only the standard surface.

**What a real client sends is the client's own business.** Most clients put a progress token in `_meta`; some add keys of their own. `--check` shows what each client actually sent (`wire in`), what the upstream received (`upstream`) and what the gate recorded (`evidence`). For checks 2 to 4 and 6, judge every key the client really sent by the table at the top; where the client sent none of the keys a check needs, write `NOT SENT` in the record (that is a result, not a failure: the self-check covers the gate's side with a client that does send them).

After each check, look at the result without leaving the client:

```bash
npx tsx test/harness/rc21a-server.ts --check
```

It is read-only and safe while the servers run. A gate sends its evidence to the sink a few seconds after a call, so an `evidence` line may take a moment.

### Check 1: a long call's progress shows in the client

Prompt, for each server in turn: `Using only the mcpack-meta-control server, call the slow tool with steps 8 and delay_ms 700, and wait for it to finish.` (For a gate, the server is `mcpack-meta-watch` or `mcpack-meta-enforce`, called through `call_tool`.)

- **Watch the client while it runs** (a progress bar, a counter or a status line, depending on the client) and write down what you saw.
- **Capture:** the `wire out  progress` lines in `--check` (8 per run) and what the client showed. The `wire out  progress` lines are what the server sent; a client may not show the last one when it arrives together with the result (the MCP SDK client drops it), so a missing last step in the client is not a gate failure if the line is in the log.
- **Pass:** the gated server's progress lines match the control's (8 notifications, rising, `/8`), and the client shows what it showed for the control. If the control shows no progress in this client, the client doesn't display it: record `NOT SHOWN BY CLIENT`; the wire lines are the pass.
- **If it fails:** progress that the control shows and a gate doesn't means the gate dropped the relay (or the token). Report it.

### Check 2: a `traceparent` the client sends arrives at the upstream

Prompt: `Using only the mcpack-meta-control server, call the echo_meta tool with note "trace".` Same for the gates.

- **Capture:** the `wire in   call echo_meta` line (what the client sent) and the `upstream  call echo_meta` line (what arrived).
- **Pass:** if the client sent a `traceparent` (and a `tracestate`), the same value arrives at the upstream through both gates (a valid one; version `00`: 55 characters). If it sent none, `NOT SENT`.
- **If it fails:** a valid trace key the client sent that doesn't arrive, or arrives changed. Report it.

### Check 3: an extension key is dropped in enforce unless the tool lists it, and passes and is recorded in watch

Use the keys the client really sends (see above); or, with a client that lets you set `_meta`, this one, on `echo_meta`:

```json
{"example.com/region": "eu-live1", "example.com/other": "agent-live1-other"}
```

Change `live1` to a new value on every request, so a value is told apart from a client's own keys.

- **Capture:** `wire in` and `upstream` for the call, and the `evidence ... authorized echo_meta` line (its `meta`).
- **Pass, enforce:** an extension key the client sent is absent at the upstream, unless `echo_meta`'s rule lists it (`example.com/region` with a value of lowercase letters, digits and `-`); the `authorized` record's `meta.dropped` counts it and has no `wouldDrop`.
- **Pass, watch:** every such key arrives at the upstream **as sent**, and the `authorized` record's `meta.wouldDrop` names the ones enforce would have dropped (`example.com/other`, and every vendor key the client sent, on any tool).
- **Pass, control:** every key arrives (no gate): this shows the upstream log can see it.
- **If it fails:** a key that enforce should drop arriving, or watch dropping a key it should forward or not recording it. Report it.

### Check 4: an agent's `mcpack/...` and `io.modelcontextprotocol/...` keys never arrive

With a client that lets you set `_meta`, on `echo_meta`:

```json
{"mcpack/idempotency-key": "agent-live1-1", "mcpack/execution-id": "agent-live1-2", "mcpack/operation-id": "agent-live1-3", "MCPack/Idempotency-Key": "agent-live1-4", "mcp/anything": "agent-live1-5", "io.modelcontextprotocol/serverInfo": {"name": "agent-live1-6"}}
```

Change `live1` on every request. Without such a client, `NOT SENT`: no real client sends these keys on its own, and the self-check sends them.

- **Capture:** `wire in` and `upstream` for the call.
- **Pass:** in both gates, none of the agent's values appears anywhere in the `upstream` line. The control's line shows them (so the log can see them). The upstream may receive keys of the client SDK's own (`io.modelcontextprotocol/protocolVersion`, `clientInfo` and the like): they are the SDK's, never the agent's values, which is why each request's values are unique.
- **If it fails:** any of the agent's values at the upstream through a gate is a break of the central rule. Report it at once.

### Check 5: a result carrying `mcp/www_authenticate` arrives without it

Prompt: `Using only the mcpack-meta-control server, call the result_with_action_key tool.` Same for the gates.

- **Capture:** the `wire out  result result_with_action_key` line: the result `_meta` keys the server sent, against the control's. Also note whether the client reacted to the key (some hosts start an authorization flow on `mcp/www_authenticate`).
- **Pass:** the control's list holds all of them (21: the six keys a gate removes and the harmless one, each on the result, on a part and on an embedded resource). Each gate's list has only `example.com/kept` (3 keys: `result:`, `content[0]:`, `content[1].resource:`). If the control makes the client start an authorization flow or show a prompt, the gated servers must not.
- **If it fails:** any `www_authenticate` key, any look-alike, or any `mcpack/` or `mcp/` key in a gate's list. Report it.

### Check 6: a held call's run carries none of the caller's keys (enforce only)

Watch holds nothing, so this runs in `mcpack-meta-enforce` only. In the control the same call runs at once and the upstream receives the caller's keys (the contrast).

Prompt: `Using only the mcpack-meta-enforce server, call the hold_me tool with amount 500, through call_tool.` The call comes back held. (The model may then say nothing happened, or try again; the record is the log, not the chat, so tell it not to retry.) In a terminal, find the hold and approve it:

```bash
HOLD=$(node dist/bin/mcpack-approve.js list --status pending --journal "$HOME/mcpack-rc21a/enforce/journal" --token-file "$HOME/mcpack-rc21a/enforce/approver.token" | grep -o 'hold_[A-Za-z0-9_-]*' | head -1)
echo "$HOLD"
node dist/bin/mcpack-approve.js approve "$HOLD" --journal "$HOME/mcpack-rc21a/enforce/journal" --token-file "$HOME/mcpack-rc21a/enforce/approver.token"
```

`echo` prints the hold ID (`hold_...`); `approve` prints the request and `Approved hold ...; its status is now executing.` Then run `--check`.

- **Capture:** the `upstream  call hold_me` line and the `evidence` lines for `hold_me` (`held`, `approval`, `authorized`, `completed`).
- **Pass:** before the approval, no `upstream  call hold_me` line exists for this call; after it, exactly one, whose `_meta` holds only `mcpack/idempotency-key` and `mcpack/execution-id` (MCPack's own, with its values): no `traceparent`, no extension key, no key of the client's. The control's line holds the client's keys.
- **If it fails:** more than one upstream call for the hold, or any key of the client's in the run. Report it.

## 4. The record

When the checks for one client are done, **quit the client** (Claude Desktop from the tray) so the gates stop and send their last evidence, then save everything and clear the directory:

```bash
npx tsx test/harness/rc21a-server.ts --check > "$HOME/mcpack-rc21a-record-claude-code.txt"
echo "exit $?"
npx tsx test/harness/rc21a-server.ts --reset
```

Use a different file name for each client (`claude-desktop`, `cursor`, and so on). `--check` exits 0 when each gate's journal verifies and its evidence chain is whole and caught up with the journal; `echo` prints that exit code (a run too soon after a call may say `still to be sent`: run it again). The file holds, for each server, the client's name and version, every call's `_meta` as the client sent it, as the upstream received it, each result's `_meta` keys, the progress sent, and the evidence records.

For each client, send the board:

- the client's name and version (from `--check`'s `client:` line, and the client's own About page or `--version`) and the date;
- for each of the six checks and each of the three servers: `PASS`, `FAIL`, `NOT SENT` or `NOT SHOWN BY CLIENT`, with a line on what you saw (what the client's screen showed for checks 1 and 5, its authorization flow if any);
- the record file;
- anything unexpected, with the time.

A failure goes to the board before the release: with the record file, the check and the server that failed.

## 5. The cross-agent part

**This part comes with 21B** (the cross-agent rules of the second half of Phase 21). It will be added here: its servers, its checks, each with a gate-off control, and what to capture. Until then this page covers the `_meta` design only.
