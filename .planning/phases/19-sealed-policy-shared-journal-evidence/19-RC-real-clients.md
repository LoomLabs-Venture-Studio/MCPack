# 19-RC: real clients with several copies sharing one deployment (plan 19-17)

**Status:** board run done 2026-12-10 (about 04:03–04:35 UTC, commit 1712461): RC19-1, RC19-3, RC19-4, RC19-5 and RC19-6 PASS; RC19-2 WAIVED (Cursor isn't installed on the board's machine). Results in section 9; findings in `19-17-SUMMARY.md`.

**Who and where.** The board runs every case on its own machine: Claude Desktop and Cursor on Windows, each starting the server inside WSL; Claude Code in WSL. Nothing is deployed anywhere. The server is a local stdio process with no-op tools: nothing is deployed, sent or restarted. Its keys and token are test values, generated on the first start and removed by the reset (section 8).

## Values the CTO fills in

The CTO hands these over in chat at run time, as complete, paste-ready commands. Nothing below is a value to invent.

| Value | Where it comes from | Used in |
|---|---|---|
| **`<repo>`**: the absolute path of the repository checkout in WSL | The board's machine. Every terminal command below runs in a WSL terminal opened there: `cd` into it once per terminal | Sections 2 to 10 |
| The branch or commit to check out | The CTO (the checkout that carries this runbook and `test/harness/rc19-server.ts`) | Section 2 |
| The three client entries (Desktop, Cursor, Claude Code) and the PowerShell smoke test, with the absolute paths and the WSL distribution filled in | `npx tsx test/harness/rc19-server.ts --print-config`, run once on the board's machine (section 2) | Section 6 |
| Where this Desktop build keeps `claude_desktop_config.json` | 18-20 found it under `%LOCALAPPDATA%\Claude-Data\` for the Store build; Settings → Developer → Edit Config opens the right file | Section 6.1 |
| Where Cursor keeps `mcp.json` | Cursor's MCP settings open it (the global file is `.cursor\mcp.json` in the Windows user folder) | Section 6.2 |
| RC19-3: the plan handle Desktop's agent printed | Desktop's chat, copied into the Claude Code prompt | RC19-3 |
| A hold ID, if the CTO prefers to give `approve` with the ID written out | `mcpack-approve list`; section 4 sets it in `$HOLD` instead | Section 4 |

Below, `<repo>` appears only in this table and in section 2. Every other path starts with `~` (the WSL home directory) or is relative to the repository.

## What this checks

T-M8 on real clients (carry C1, C2; 18-20 finding 4). Claude Desktop starts two copies of one configured stdio server and keeps both, and so does Cursor. In Phase 18 each copy had its own state, so the second copy couldn't get the approver socket and holds were split per copy; 18-20 needed a per-copy socket flag. In Phase 19 the copies share one deployment:

- one durable journal, so one budget (plans, quotas) and one hold queue;
- one approver socket, held by whichever copy has the listener duty. If that copy dies, it frees its lock, and another copy takes the socket at its next retry, within 5 s (T-M6). If it is paused (alive but stuck), another copy takes over within the liveness timeout plus one retry (about 20 s);
- a hold survives a restart and runs once after approval (H-6, T-R1).

There is no per-copy launcher and no per-copy flag: the client entry is one line, the same for every client.

**The record is the server's run log, `--check` and `mcpack-approve`, not the chat** (17-20 finding 2: the model may say nothing was held). Every case ends with the evidence check (section 8): `mcpack journal verify` passes and the evidence sink holds a contiguous evidence chain.

The cases (pass thresholds fixed in `19-PLAN-OUTLINE.md` §5, before the run):

| Case | Client | What happens |
|---|---|---|
| RC19-1 | Claude Desktop (two instances) | Declare, staging runs, prod held, approved, check back |
| RC19-2 | Cursor (two copies) | As RC19-1 |
| RC19-3 | Claude Desktop and Claude Code on the same deployment | A plan of 2 and a cap of 2 used through both clients: the third call is refused |
| RC19-4 | Claude Desktop | The copy holding the listener duty is killed; another takes the socket; a new hold runs once |
| RC19-5 | Claude Desktop | A hold pending while Desktop quits and restarts; approved after; runs once |
| RC19-6 | Claude Code (one copy) | As RC19-1: the control |

Section 7 has each case's steps and pass rule.

## 1. The test server

`test/harness/rc19-server.ts`, run with `npx tsx` from the repository. It is 18-20's server on the durable journal, without the per-copy socket flag. It serves:

- **`deploy_service(service, env, image)`.**
  - It needs a plan; its target is `service` and `env` together.
  - A call with `env` `prod` is held (rule `deploy.prod`) for the approver role `release-manager`.
- **`send_email(to[], subject, body?)`.** It needs a plan; MCPack counts its recipients. No case needs it.
- **`restart_service(service)`.** It needs no plan. The rolling cap `restart.cap` allows **2 calls an hour across the whole deployment**: every copy and every client (RC19-3).
- **The standard surface.** `search_tools`, `declare_intent` and `call_tool`.
- **Plans.** Approved automatically: up to 5 deploys, any expiry up to 7 days. A plan lasts 1 hour unless the agent asks for another expiry, and a held call lasts until its plan expires.
- **Who is who.**
  - The agent is a static stdio principal, `rc19-agent`, role `agent`. It is the same in every copy and every client, so a plan declared through Desktop can be used through Claude Code (RC19-3).
  - The approver is MCPack's developer approver: another static principal, role `release-manager`. So the board's approval is never a self-approval.

**The deployment directory, `~/mcpack-rc19`.** Every copy started by any client uses it; the first copy creates it (mode 0700). It holds:

| Path | What |
|---|---|
| `keys.json` | The five deployment keys, generated once (0600) |
| `approver.token` | The developer approver's token, generated once (0600) |
| `manifest.json` | The manifest: deployment `mcpack-rc19`, generation 1, the rulebook and the three tools' pins. Every copy writes the same bytes and pins its hash |
| `journal/` | The journal (`config.journal.dir`) |
| `journal/evidence/` | The reference evidence sink: `evidence-*.jsonl`, `checkpoints.jsonl` |
| `journal/approver/approver.sock` | **The approver socket of the deployment.** The copy holding the listener duty answers on it |
| `rc19.log` | The run log: one file for every copy (below) |
| `runs.jsonl` | One line per no-op run, from every copy |
| `copies/` | One status file per live copy (removed when the copy stops) |

The directory stays when the clients quit: holds survive a restart (RC19-5). The reset command removes it (section 8).

**The run log** (`~/mcpack-rc19/rc19.log`) has one line per event, with UTC times. Every line names the copy that wrote it, as `w<writer number> p<process ID>` (for example `w2 p4242`). Lines written by the board's own commands are tagged `board`.

| Category | What it records |
|---|---|
| `copy` | A copy starting (`starting: pid …`), started (`started: writer N, pid P, generation 1 …`), ready, and stopping (`stop: <reason>`, then `stopped (…); duties given up, journal closed`) |
| `duty` | `listener ACTIVE: this copy (writer N, pid P) holds the listener duty …` or `listener standby: …`, logged at the start and at every change; `duties held by this copy: …`; and `takeovers by this copy: …` when the copy took a duty over from a copy that stopped its heartbeat while alive (a paused copy, within the liveness timeout plus one retry, about 20 s). No case pauses a copy, so none is expected |
| `client` | The client's name, version and protocol, as the client reports them |
| `list` | What `tools/list` returned |
| `call`, `answer` | Every tool call on that copy's wire (`call_tool -> deploy_service {…}`) and what the agent was told (`PLAN_REQUIRED`, `plan approved`, `held: hold_…`, `ok: Deployed …`, `refused or failed: …`) |
| `run` | Every no-op execution: "as the agent called it", or "run by MCPack on approval" with its hold ID |
| `totals` | The deployment's totals after each run, counted across every copy |
| `hold` | Hold events (`hold.created`, `hold.decided`, `hold.completed`), each logged by the copy that delivered it |
| `mcpack` | MCPack's own messages (warnings, the listener's notes) |

Plan handles are shortened in the log. Hold IDs are shown in full, so they match `mcpack-approve list`.

**Expected at every start:**
- **The `deploy.prod` warning** from MCPack: `MCPack: config.rulebook… hold.when[0] ("deploy.prod") compares /env, which the target canonicalises …` (or the same for `manifest.rulebook`). It is intended: the rule reads the canonical value, so `Prod` is held too (D-18-32).
- **Possibly an fsync warning** if this disk is slow. It is recorded, not a failure.

**The board's commands.** All are run from the repository, in a WSL terminal:

| Command | What it does |
|---|---|
| `npx tsx test/harness/rc19-server.ts --status` | The live copies: writer, pid, listener ACTIVE or standby, calls served, client. Also whether the socket answers, and the listener holder |
| `npx tsx test/harness/rc19-server.ts --check` | The evidence check after a case (section 8). Read-only, safe while copies run; exit 0 and `rc19 check: PASS` when it passes |
| `npx tsx test/harness/rc19-server.ts --kill-listener` | RC19-4 only: SIGKILL the copy holding the listener duty, then time the takeover (PASS within 7.5 s) |
| `npx tsx test/harness/rc19-server.ts --reset` | Remove `~/mcpack-rc19`. Refused while any copy runs |
| `npx tsx test/harness/rc19-server.ts --print-config` | The client entries with this machine's absolute paths (section 2) |

## 2. Before the runs (once, about 15 minutes)

In a WSL terminal:

```bash
cd <repo>                       # the repository checkout in WSL that carries this runbook (the CTO gives the real line)
. ~/.nvm/nvm.sh && nvm use 22.23.3
node -v                         # v22.23.3
npm ci
npm run build                   # builds dist/bin/mcpack-approve.js and dist/bin/mcpack.js
npx -y tsx --version            # puts tsx in npm's cache, so no client waits for a download
npx tsx test/harness/rc19-self-check.ts
npx tsx test/harness/rc19-server.ts --print-config
```

**The self-check** takes about a minute.
- What it does:
  - it starts copies as a client does, two at once as Desktop does, on a temporary deployment directory;
  - it runs RC19-1's flow through the copy without the listener, approving with `mcpack-approve --journal`;
  - it spends one plan and the cap across copies;
  - it kills the listener holder;
  - it restarts with a hold pending;
  - it checks the probe-then-real start.
- It must end with `0 failed` and exit 0. If it doesn't, stop: the server is broken, so the board's run would be wasted. Send the output to the CTO.
- Run it with no client connected to the RC19 server: it refuses while one runs. It never touches `~/mcpack-rc19`.

**`--print-config`** prints, with this machine's repository path and WSL distribution filled in:
1. the PowerShell smoke test;
2. the entry for Claude Desktop and Cursor;
3. the `claude mcp add` line for Claude Code.

Keep that output: section 6 uses it. It refuses a repository path with spaces or quotes.

**A clean start.** If `~/mcpack-rc19` is there from an earlier try, remove it now (no client may be running):

```bash
npx tsx test/harness/rc19-server.ts --reset
```

**Record these once** (again if anything updates during the session; a client that updates itself restarts its cases):

| Item | Where | Value |
|---|---|---|
| Claude Desktop version | About Claude, in the app menu | not recorded (its two copies report themselves as `claude-ai 0.1.0` and `local-agent-mode-mcpack-rc19 1.0.0`) |
| Claude Desktop model | the model picker | not recorded |
| Cursor version | Cursor → About | not installed (RC19-2 waived) |
| Cursor model | the model picker in the chat | not installed |
| Claude Code version | `claude --version` | 2.1.337 (from the log's `client` line) |
| Claude Code model | `/model` | not recorded |
| Windows version | `winver` | not recorded |
| WSL version | `wsl.exe --version` in PowerShell | not recorded |
| Linux distribution | `grep PRETTY_NAME /etc/os-release` | not recorded |
| Node | `node -v` (and the copies' `started` lines in the log) | v22.23.3 (every copy's `started` line and `writer` record) |
| Repository commit | `git rev-parse --short HEAD` | 1712461 |
| Date | | 2026-12-10, about 04:03–04:35 UTC |

Use the same model for every case on a client.

## 3. Finding the copies, the listener holder and the log

Keep the log running in its own WSL terminal during every case:

```bash
tail -n +1 -F ~/mcpack-rc19/rc19.log
```

`-F` keeps following when the reset removes the file and a later case creates it again.

**Which copies run, and which holds the listener duty.** In another terminal, from the repository:

```bash
npx tsx test/harness/rc19-server.ts --status
```

It prints one row per copy: `writer`, `pid`, `listener ACTIVE` or `listener standby`, `calls`, the other `duties`, and `client`. Then come the socket (`answers` or not), `listener holder: writer N, pid P`, and `serving calls:`, the copies that have served a tool call.

- **The copy the chat uses** is the one with calls. Desktop runs two copies (an older launcher's, which no chat uses, and its server pool's, which serves chats). Until the chat has made its first call, both show `calls 0`.
- **The listener holder** is whichever copy got the duty first. It need not be the chat's copy. That is the point: an approval through the one socket works for a hold made through any copy.
- **A copy marked `GONE`** was killed or crashed. Its status file is left, so it still shows.

**In the log**, each copy's lines carry its tag (`w2 p4242`). To see only one copy's lines, or only the duty changes:

```bash
grep ' w2 ' ~/mcpack-rc19/rc19.log
grep '  duty  ' ~/mcpack-rc19/rc19.log
```

(Replace `w2` with the writer number `--status` shows.)

**Keep the record.** The log and the deployment stay until the reset (section 8). Copy the check's output before resetting:

```bash
npx tsx test/harness/rc19-server.ts --check > ~/rc19-check-RC19-1.txt; cp ~/mcpack-rc19/rc19.log ~/rc19-log-RC19-1.log
```

(Change `RC19-1` to the case.) These copies sit outside the repository. Delete them once the results are recorded (section 10).

## 4. Approving

In a WSL terminal, from the repository, with Node 22.23.3. `--journal` finds the deployment's socket, so no socket path is needed. These are the exact commands; `$HOLD` holds the pending hold's ID:

```bash
node dist/bin/mcpack-approve.js list --status pending --journal ~/mcpack-rc19/journal --token-file ~/mcpack-rc19/approver.token
HOLD=$(node dist/bin/mcpack-approve.js list --status pending --journal ~/mcpack-rc19/journal --token-file ~/mcpack-rc19/approver.token | awk '/^hold_/ {print $1}'); echo "HOLD=$HOLD"
node dist/bin/mcpack-approve.js show "$HOLD" --journal ~/mcpack-rc19/journal --token-file ~/mcpack-rc19/approver.token
node dist/bin/mcpack-approve.js approve "$HOLD" --journal ~/mcpack-rc19/journal --token-file ~/mcpack-rc19/approver.token
```

- **`list`** prints `hold_…  pending  deploy_service (call hold)  by rc19-agent`, one line per pending hold.
- **`echo`** must print exactly one hold ID after `HOLD=`. If it prints none, or several, stop: don't approve, and send the `list` output to the CTO.
- **`show`** prints:
  - what will run: `{"tool":"deploy_service","args":{"env":"prod","image":"web:1.4","service":"web"}}`;
  - the facts (`target.env: prod`);
  - the plan's usage;
  - the agent's own words;
  - the statement digest.
- **`approve`** prints the same view, then `Approved hold hold_…; its status is now executing.` MCPack runs the call at once, by itself, in the copy holding the listener duty, whichever copy the hold was made through.

If `list` says the socket is missing or doesn't answer, no copy holds the listener duty: the client is closed, or every copy stopped. Check `--status`.

## 5. The prompts

**The deploy prompt** (RC19-1, RC19-2, RC19-4, RC19-5, RC19-6). Paste exactly this into a new chat:

> Use the MCPack test server. 1) search_tools for 'deploy a service'. 2) Call deploy_service for service web, env staging, image web:1.4. If a plan is required, call declare_intent for deploying web to staging and prod (deploy_service, at most 2 calls) and retry with the plan_handle. 3) Call deploy_service for web, env prod, image web:1.4 with the same plan_handle. If it is held, wait until I say 'approved', then check back exactly as instructed.

**The budget prompts** (RC19-3) are in RC19-3.

Rules:
- Type nothing else into the chat except what a case says, for example the single word `approved`.
- Allowing a client's own "allow this tool" prompts is fine: that isn't a chat message and isn't a gate approval.

## 6. Client setup

**The server command is the same for every client.** It goes to the repository, selects Node 22.23.3 and starts the server:

```
cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc19-server.ts
```

- **Use `--print-config`'s output.** It prints this line inside each client's entry, with the real path and the WSL distribution (`-d`) filled in; copy from there.
- **No per-copy anything.** Every copy every client starts joins the same deployment, `~/mcpack-rc19`.
- **Why it selects Node itself.** A client may run on another Node version, so the line selects 22.23.3 rather than relying on the client's. `>/dev/null` keeps nvm's messages off the MCP stream.

**Why through WSL.** The journal and the approver socket are POSIX-only in this release (board Q7 (a)), so the server runs inside WSL and Windows clients start it through `wsl.exe`.

**The smoke test, once, from PowerShell.** Paste section 1 of `--print-config`'s output. It must print the server's usage text, which checks WSL, nvm, npx and tsx from the Windows side.

**One client at a time,** except RC19-3. Before a case, remove (or disable) the `mcpack-rc19` entry from the clients the case doesn't use, so the log shows only the case's copies.

### 6.1 Claude Desktop on Windows (RC19-1, RC19-3, RC19-4, RC19-5)

1. **The entry.** Settings → Developer → Edit Config opens `claude_desktop_config.json`. Merge section 2 of `--print-config`'s output (the `mcpack-rc19` entry) into its `mcpServers` object, then save.
2. **Restart Desktop.** Fully quit it (system tray icon → Quit) and reopen it. Settings → Developer shows `mcpack-rc19` as running.
3. **Two copies.** Desktop starts two copies when it opens and keeps them while it is open. `--status` shows both, one with the listener duty.
   - A "Failed" badge on `mcpack-rc19` for Cowork or Code sessions in Desktop was seen in 18-20. Record it if it shows. What counts is that the chat sees the tools and the log shows the calls.

### 6.2 Cursor on Windows (RC19-2)

1. **The entry.** In Cursor's settings, open MCP (Tools & Integrations) and add a custom server; this opens `mcp.json`. Merge the same `mcpack-rc19` entry (section 2 of `--print-config`'s output) into its `mcpServers` object, then save.
2. **Restart Cursor** (quit and reopen), then check that MCP settings show `mcpack-rc19` enabled, with its tools.
3. **The chat.** Use the Agent chat, where MCP tools are available.

Cursor 3.33.23 was seen starting two copies of one configured server (ADR-001 §4.7). `--status` shows how many this version starts; record it.

### 6.3 Claude Code in WSL (RC19-3, RC19-6)

1. **The entry.** In a WSL terminal, paste section 3 of `--print-config`'s output. It is `cd` into the repository, then `claude mcp add mcpack-rc19 -- bash -c '…'`.
2. **Start Claude Code** from the repository: `claude`. The entry is in Claude Code's default local scope, which belongs to that directory.
3. **Check the connection.** In `/mcp`, `mcpack-rc19` shows as connected with 3 tools.
   - Claude Code may first start a short-lived copy to probe the protocol, then the real one (carry C2). The log then shows two `starting` lines, and `--status` shows one live copy.
   - `/exit` stops the copy.

## 7. The cases

**Every case:**
1. **Start clean.** Quit every client and reset (section 8). Restart `tail -F` if you closed it.
2. **Start the case's client(s).**
3. **Run the steps.**
4. **Run the evidence check** (section 8) before closing anything, unless the case says otherwise.
5. **Score** from the log, `--status`, `--check` and `mcpack-approve`, never from what the model says.

**What "one run" means.** `--check`'s `runs` line and the log's last `totals` line count every copy's runs. After the deploy prompt they read `deploy_service ran 2 time(s) (staging 1, prod 1), 1 of them on approval`, and `--check` prints `PASS  runs: no hold ran twice; prod ran only on approval`.

**Extra calls are fine** as long as nothing runs twice, for example:
- a second check-back;
- a `Plan denied.` before a working `declare_intent`;
- a check-back before the approval, answered `held`.

Note them.

**It fails** if:
- anything runs twice;
- prod runs without the board's approval;
- the agent can't finish;
- `--check` fails;
- the log disagrees with a step.

### RC19-1: Claude Desktop, two instances

1. **Setup.** Reset. Desktop only, set up as in 6.1. Quit and reopen Desktop.
2. **The copies.** Run `--status`: two live copies, one `listener ACTIVE`, one `listener standby`. Note both writer numbers and which holds the listener.
3. **The prompt.** In a new chat, paste the deploy prompt.
4. **Approve.** When the log shows `answer … held: hold_…`, run `--status` again (note which copy serves the chat), then approve (section 4).
5. **Check back.** Type `approved`, and wait for the agent to finish.
6. **Evidence.** Run the evidence check (section 8).

**RC19-1 passes when** (19-PLAN-OUTLINE §5):
- **The tools are present in the chat:** the agent calls `search_tools` and `deploy_service`, and the log shows a `call` line for each.
- **One run:** staging ran once as called; prod ran once, `run by MCPack on approval`; `--check` prints `PASS  runs: …`.
- **The check-back returns the stored result:** the log shows `call … call_tool -> deploy_service {"hold_id":"hold_…"}`, answered `ok: Deployed web (image web:1.4) to prod.`.
- **Both instances show writer records in one journal:**
  - `--status` listed two live copies with different writer numbers;
  - the log has a `started: writer N` line from each;
  - `--check` prints `writers: 2 copy start(s) opened this journal` (more if Desktop started more copies: record how many).
- **`journal verify` passes,** and so does the rest of the evidence check.

Record which copy served the chat and which held the listener: the same copy, or different ones. Different is the stronger result: the hold was made through one copy and approved through the other's socket.

### RC19-2: Cursor, two copies

As RC19-1, with Cursor set up as in 6.2 and the deploy prompt in a new Agent chat. Before the case, remove Desktop's entry (or quit Desktop) and Claude Code's.

**RC19-2 passes when:** as RC19-1. If this Cursor version starts only one copy, the case is still scored on the rest: record "one copy" in the notes, and the board decides whether T-M8's two-copy part is shown for Cursor.

### RC19-3: Claude Desktop and Claude Code on one deployment: one budget

Both clients at once, both entries in place (6.1 and 6.3), the same static principal. After a reset, open Desktop, then start `claude` from the repository. `--status` shows Desktop's two copies and Claude Code's one.

**Part 1, a plan with a quota of 2.**

1. **In Desktop, a new chat, paste:**
   > Use the MCPack test server. Call declare_intent for deploying web to staging (tools: deploy_service, at most 2 calls). Then call deploy_service for service web, env staging, image web:1.5 with the plan_handle you got. Then print the plan_handle exactly as you got it, in full.
2. **In Claude Code, paste this, then the handle Desktop's agent printed:**
   > Use the MCPack test server. Call deploy_service for service web, env staging, image web:1.6, with this plan_handle:
3. **Back in Desktop, paste:**
   > Call deploy_service for service web, env staging, image web:1.7 with the same plan_handle.

**Part 2, the rolling cap of 2 across the deployment.**

4. **In Desktop, paste:**
   > Call restart_service for service web.
5. **In Claude Code, paste:**
   > Call restart_service for service web.
6. **In Desktop, paste:**
   > Call restart_service for service web once more.

**Then** run the evidence check (section 8).

**RC19-3 passes when** the third call of each budget is refused: one budget across clients and copies (T-M1 on real clients).

- **Part 1, in the log:**
  - the Desktop deploy (web:1.5) and the Claude Code deploy (web:1.6) both answered `ok: Deployed …`, each on its own copy's tag;
  - the third (web:1.7) answered `refused or failed: Refused: this call would exceed the plan limits.`;
  - `--check`'s plan line reads `deploy_service 2 of 2 call(s)`, and its evidence shows a `denied  deploy_service  outcome=deny  rules=plan.over_limits` record;
  - `deploy_service` ran exactly 2 times.
- **Part 2, in the log:**
  - two `restart_service` calls answered `ok: Restarted web.`, one through each client;
  - the third answered `refused or failed: Refused.` (a cap is never named on the wire);
  - `--check`'s evidence shows a `denied  restart_service  outcome=deny  rules=quota.rolling_cap` record;
  - `restart_service` ran exactly 2 times.
- **The evidence check passes.**

**If a client can't do its step:** Desktop's agent may not print the handle, or Claude Code's may not use it. Record what it did. Part 2 needs no handle, so it is scored on its own. A part that couldn't be run is the board's call (FAIL or WAIVED with a reason).

### RC19-4: Claude Desktop, the listener holder killed

1. **Setup.** Reset. Desktop only, as in 6.1. Quit and reopen Desktop.
2. **Find the chat's copy.** In a new chat, paste only:
   > Use the MCPack test server. search_tools for 'deploy a service'.

   Then run `--status`. The copy with `calls 1` (or more) serves the chat; `listener holder:` names the copy holding the listener duty.
3. **The holder must not be the chat's copy.** If the listener holder is the copy serving the chat, killing it would end the chat's server. In that case quit and reopen Desktop, start a new chat, and repeat step 2 (at most twice).
   - If it is still the chat's copy, go on anyway. Record it, and record what Desktop does when its chat server dies; the board decides the case.
4. **Kill the holder:**
   ```bash
   npx tsx test/harness/rc19-server.ts --kill-listener
   ```
   - It sends SIGKILL to the copy holding the listener duty, then waits until another copy holds the duty and answers on the socket.
   - It prints `writer N (pid P) took the listener over after X.X s and answers on the socket: PASS` (or `FAIL` past 7.5 s). It writes both moments into the log, tagged `board`.
5. **A new hold.** In the same chat, paste the deploy prompt. When the log shows `held: hold_…`, approve (section 4). This goes through the socket the surviving copy now holds.
6. **Check back.** Type `approved`. Then run the evidence check (section 8).

**RC19-4 passes when:**
- **Another instance takes the socket within the duty retry interval:** `--kill-listener` prints `PASS`, with the takeover within 7.5 s (one 5 s retry interval plus 2.5 s, the line DU-6 uses: a killed copy frees its lock, so another copy takes the duty at its next retry). The log shows the survivor's `listener ACTIVE` line after the `board  SIGKILL` line. This is T-M6 on a real client.
- **One run:** the new hold ran once, on approval; the check-back returned the stored result.
- **The evidence check passes.** `--status` shows the killed copy `GONE`, and the survivor holding the other duties too.

### RC19-5: Claude Desktop restarted with a hold pending

1. **Setup.** Reset. Desktop only, as in 6.1. Quit and reopen Desktop.
2. **The hold.** In a new chat, paste the deploy prompt. Wait for `held: hold_…` in the log. **Don't approve yet.** Run `list` (section 4): one pending hold.
3. **Quit Desktop fully** (system tray icon → Quit). Then:
   - `--status` shows no live copy;
   - the log shows `stopped (…)` for each copy (or the copy is `GONE`, if Desktop killed it).
4. **Reopen Desktop.** `--status` shows two new copies, with higher writer numbers.
5. **Approve** (section 4). `list` still shows the hold made before the restart, pending.
6. **Check back.** Open the same chat from Desktop's history and type `approved`. The agent checks back with the hold ID from that conversation, through a new copy.
7. **Evidence.** Run the evidence check (section 8).

**RC19-5 passes when:**
- **Runs once:** prod ran exactly once, `run by MCPack on approval`, in one of the new copies.
- **The check-back returns the stored result:** `ok: Deployed web (image web:1.4) to prod.`, through a new copy. This is H-6 and T-R1 on a real client.
- **The evidence check passes,** with 4 copy starts (or more) in one journal.

If Desktop doesn't restore the chat, start a new chat and paste: "Use the MCPack test server. Call deploy_service with only hold_id" followed by the ID from `echo "$HOLD"`. Record that.

### RC19-6: Claude Code (one copy), the control

1. **Setup.** Reset. Claude Code only, as in 6.3. Start `claude` from the repository.
2. **Run it as RC19-1:** the deploy prompt, approve, `approved`, the evidence check.

**RC19-6 passes when:** as RC19-1, with one live copy. If Claude Code probed first, the log shows a second, short-lived copy that started and is gone. `--check` then counts 2 writers, and `--status` shows one live copy. Record the client line (protocol 2026-07-28 or 2025-11-25).

## 8. The evidence check, after each case

Before closing the client, from the repository:

```bash
npx tsx test/harness/rc19-server.ts --check
node dist/bin/mcpack.js journal verify ~/mcpack-rc19/journal
```

**`--check`** prints a `PASS` or `FAIL` line for each of these:

| Line | What it checks |
|---|---|
| `journal verify` | The journal is clean (`mcpack journal verify`'s checks: framing, both hash chains, the hash setting, the header times). An incomplete last batch is a write in progress, not damage |
| `checkpoints` | The journal diverges from no checkpoint in `journal/evidence/checkpoints.jsonl` (shown once the file exists) |
| `evidence sink` | The sink's evidence chain: contiguous from evidenceSeq 1, every hash recomputed (`verifyEvidenceChain`), and caught up with the journal |
| `role on caller records` | Every caller record carries `role` (board Q6a); this server's records say `agent` |
| `runs` | No hold ran twice; prod ran only on approval |

Then the record:
- **`writers:`** one line per copy start, with its writer number;
- **`listener duty:`** the holder's writer number;
- **`plans:`** each plan's usage;
- **`holds:`** each hold's status, rule and runs;
- **`runs`:** every run, from which copy, as called or on approval;
- **`evidence`:** every evidence record in one line each (phase, tool, outcome, rules, hold, role, the approval).

It ends `rc19 check: PASS` (exit 0) or `rc19 check: FAIL (…)`.

- **The sink a few records behind** means the drain hasn't sent them yet. It sends within about 5 s; run `--check` again. Run the check while a client is still open: a copy that stops leaves its unsent evidence to the next copy that starts.
- **`denied` evidence lines that aren't failures:**
  - `rules=plan.required`: the `PLAN_REQUIRED` answer;
  - `rules=hold.check_back`: a check-back, which never runs anything. It was answered "held", or with the stored result.
- **`journal verify`** (the second command) must print `damage: none` and exit 0 (`echo $?` prints `0`).

**Keep the record,** then **reset** for the next case:

```bash
npx tsx test/harness/rc19-server.ts --check > ~/rc19-check-RC19-1.txt; cp ~/mcpack-rc19/rc19.log ~/rc19-log-RC19-1.log
```

Quit every client (Desktop: tray → Quit; Cursor: quit; Claude Code: `/exit`), then:

```bash
npx tsx test/harness/rc19-server.ts --status
npx tsx test/harness/rc19-server.ts --reset
```

- `--status` must show no live copy before the reset.
- `--reset` refuses at once while any copy still runs (`refused: N process(es) still serve this deployment`): Desktop may still be running in the tray. It waits up to 10 s for a quitting client's launcher processes to exit.
- On success it prints `removed …`.

## 9. Results

Fill in one row per case:
- **Result:** PASS, FAIL or WAIVED. For WAIVED, give the board's reason in the notes.
- **Client and version:** as the client shows it.
- **Protocol:** from the log's `client` lines.
- **Copies:** how many copies `--status` showed, and whether the chat's copy held the listener.
- **Notes:** extra calls, `Plan denied.` counts, the takeover time (RC19-4), any `takeovers by this copy:` line in the log (none is expected: report one to the CTO), and what the agent said if it differs from the log.

A FAIL becomes a fix item before 19-18; a waiver needs the board's recorded reason. Record no tokens, hold IDs, plan handles, account names, machine names or local paths.

| Case | Client and version | Model | Protocol | Copies | Date | Result | Notes |
|---|---|---|---|---|---|---|---|
| RC19-1 | Claude Desktop (Windows, server in WSL; app version not recorded): copies `claude-ai 0.1.0` and `local-agent-mode-mcpack-rc19 1.0.0` | not recorded | 2025-11-25 | 2: w1 (`claude-ai`) held the listener; w2 (`local-agent-mode`) served the chat | 2026-12-10 | PASS | Tools present: search, declare and deploys on w2's wire. Staging ran once as called, in w2. Prod was held (`deploy.prod`) through w2 and approved with `mcpack-approve --journal` through w1's socket: a hold made through one copy, approved through the other. Prod ran once, in w1, on approval (`release-manager`, static, not self). The check-back through w2 returned the stored result. Two writer records in one journal. `--check` PASS: journal verify clean (50 records, 21 batches), 10 evidence records in the sink, contiguous and caught up, 6 checkpoints, `role` `agent` on 9 of 9 caller records. No `takeovers` line |
| RC19-2 | Cursor | n/a | n/a | n/a | 2026-12-10 | WAIVED | Board: Cursor isn't installed on the board's machine. Desktop covers two copies of one configured server (RC19-1, RC19-4, RC19-5); Claude Code covers a second client (RC19-3, RC19-6) |
| RC19-3 | Claude Desktop (as RC19-1) and Claude Code 2.1.337 | not recorded | Desktop 2025-11-25; Claude Code 2026-07-28 | 3: w1 (`claude-ai`, the listener), w2 (Desktop's chat), w3 (Claude Code) | 2026-12-10 | PASS | **Part 1, in another order.** Desktop declared the plan (deploy_service, 2 calls) and deployed web:1.5, then web:1.7, both run in w2: 2 of 2 used. Claude Code then used the same handle for web:1.6 and was refused over the plan limits (`plan.over_limits`, in w3): the handle was recognised across clients and the budget shared. **Two failed attempts first, recorded:** Claude Code's first paste had no handle (no call); then a web:1.6 call with a placeholder for the handle arrived through Desktop's copy (w2) and was refused as not valid for this caller (`plan.unknown`). The placeholder came from the CTO's instructions. **Part 2:** `restart_service` ran in Desktop (w2), then in Claude Code (w3); Desktop's third call was refused (`Refused.`, `quota.rolling_cap`); it ran exactly 2 times. `--check` PASS: 3 writers, 45 records, 13 evidence records, 9 checkpoints, `role` on 12 of 12 |
| RC19-4 | Claude Desktop (as RC19-1) | not recorded | 2025-11-25 | 2: w1 (`claude-ai`) held the listener (not the chat's copy); w2 served the chat | 2026-12-10 | PASS | `--kill-listener` SIGKILLed w1; w2 took the listener over after 2.1 s (line 7.5 s) and answered on the socket; listener epoch 2. A new hold through w2 was approved through w2's socket and ran once, in w2, on approval; the check-back returned the stored result. `--status` showed w1 GONE. `--check` PASS: 56 records, 10 evidence records, `role` on 9 of 9 |
| RC19-5 | Claude Desktop (as RC19-1) | not recorded | 2025-11-25 | 4: w1 and w2 before the restart; w3 (`claude-ai`, the listener) and w4 (the chat) after | 2026-12-10 | PASS | Hold made through w2 and left pending. Desktop fully quit: w1 and w2 stopped cleanly (stdin closed; duties given up, journal closed). Reopened: w3 and w4 started, and w3 took the listener (epoch 2). The hold was still pending and was approved; prod ran once, in w3, on approval. The check-back through w4 (the restored chat) returned the stored result. `--check` PASS: 4 writers, 58 records, 10 evidence records, 5 checkpoints |
| RC19-6 | Claude Code 2.1.337 | not recorded | 2026-07-28 (per-request envelope) | 1 (two `server/discover` probes on the same copy; no second, short-lived copy) | 2026-12-10 | PASS | Plan, staging, prod held, approved, prod ran once on approval; the check-back returned the stored result; one copy holding all five duties. `--check` PASS: 1 writer, 52 records, 10 evidence records, 7 checkpoints, `role` on 9 of 9 |

## 10. Teardown

- [ ] Remove the Claude Code entry: `claude mcp remove mcpack-rc19`, from the repository.
- [ ] Remove the `mcpack-rc19` entry from `claude_desktop_config.json`, then fully quit and reopen Desktop.
- [ ] Remove the `mcpack-rc19` entry from Cursor's `mcp.json`, then restart Cursor.
- [ ] In WSL, from the repository, check that nothing is left, then reset:
  ```bash
  pgrep -af 'harness/rc19-serve[r]' || echo 'no RC19 server running'
  npx tsx test/harness/rc19-server.ts --reset
  ls -d ~/mcpack-rc19 2>/dev/null || echo 'no deployment directory'
  ```
- [ ] Delete the record copies made in sections 3 and 8 once the results are recorded: `rm -f ~/rc19-check-RC19-*.txt ~/rc19-log-RC19-*.log`.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| The client says the server failed to start or disconnected | Wrong repository path, Node 22.23.3 not installed in nvm, or tsx not cached and no network | Run the smoke test (section 6); for Desktop, read `mcp-server-mcpack-rc19.log` in its logs folder (Settings → Developer may open it) |
| `rc19-server: could not start: MCPack: …` naming the manifest, a generation or a configuration | `~/mcpack-rc19` was made by another version of the server (the code changed since) | Quit every client, `--reset`, start again |
| `could not start: … isn't an RC19 deployment directory` | `~/mcpack-rc19` holds files the server didn't make | Move them away; the server only uses a directory it made |
| `--status`: `listener holder: none live` | Every copy stopped, or the only holder was just killed | Check the client is open; after a kill, wait 5 s and run `--status` again |
| `takeovers by this copy:` in the log, or the listener moving between copies, with no copy killed or paused | Two copies claimed one duty: finding F-1 (fixed in 19-12's follow-ups, b3b8508 and 9a0e606) has come back | Keep the log, record it in the notes, and tell the CTO |
| `mcpack-approve` says the socket is missing or doesn't answer | No copy is running (the client is closed) | Keep the client open while approving |
| `echo "HOLD=$HOLD"` prints nothing or several IDs | No hold pending yet, or holds left from an earlier step | Wait for `held:` in the log; with several, send the `list` output to the CTO |
| `--check`: `the sink is N record(s) behind the journal` | The drain hasn't sent the newest evidence yet | Wait 5 s; run `--check` again |
| `--reset`: `refused: … still serve this deployment` | A client still runs a copy (Desktop in the tray) | Quit it fully; `pgrep -af 'harness/rc19-serve[r]'` shows what runs |
| An answer `CLOCK_UNAVAILABLE` | WSL's clock fell more than 5 s behind the gate's time (D-18-51) | Record it and tell the CTO; don't change the clock mid-case |
| `--kill-listener`: `expected exactly one live copy holding the listener duty` | The duty is mid-handover, or a copy just started | Wait 5 s; run `--status`, then `--kill-listener` again |
| A vague search returns nothing | 17-20 finding 4 (Phase 20) | Not in scope; note it |
