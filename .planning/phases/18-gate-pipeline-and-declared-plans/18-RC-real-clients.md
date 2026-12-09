# 18-RC: real clients through declare → hold → approve (plan 18-20)

**Status:** board run done 2026-12-09: RC-1, RC-2 and RC-3 PASS, RC-4 WAIVED (D-18-50). Results in section 9; findings in `18-20-SUMMARY.md`.

**Who and where.** The board runs every case on its own machine: Claude Code in WSL, and Claude Desktop on Windows starting the server inside WSL. Nothing is deployed anywhere. The server is a local stdio process with no-op tools: nothing is deployed or sent, and every key and token is generated per run and removed when the server stops.

## What this checks

The plan's must-haves, on real clients:

- On Claude Code and Claude Desktop the deploy/email scenario passes:
  - the staging deploy is allowed under a plan;
  - the prod deploy is held by `hold.when`, approved with `mcpack-approve`, and run once;
  - `send_email` counts its recipients from `to.length`.
- A client holding a cached Phase 17 tool list can still declare, through `call_tool` (17-20 finding 1).
- With `holdPrompt: 'mrtr'` on Claude Code, one Accept is enough (17-20 finding 3).

The record is the server's run log, not the chat (17-20 finding 2: the model may say nothing was held).

The cases are RC-1 (Claude Code, held calls answered with a `hold_id`), RC-2 (Claude Desktop, the same), RC-3 (Claude Code, the MRTR hold form) and RC-4 (Claude Desktop, a stale Phase 17 list). Section 7 has each case's steps and pass rule.

## 1. The test server

`test/harness/rc18-server.ts`, run with `npx tsx` from the repository root. It serves:

- **`deploy_service(service, env, image)`.**
  - It needs a plan.
  - Its target is `service` and `env` together.
  - A call with `env` `prod` is held (rule `deploy.prod`) for the approver role `release-manager`.
- **`send_email(to[], subject, body?)`.**
  - It needs a plan.
  - Its measure is the number of addresses in `to` (unit: recipients), counted by MCPack from the arguments.
  - Each recipient's domain is a target.
  - `body` is optional, because the prompt gives none.
- **The standard surface.** `search_tools`, `declare_intent` and `call_tool`. Claude Code and Claude Desktop reach the two tools through `call_tool`.
- **Plans.**
  - The prompt's plans are approved automatically: up to 5 deploys, up to 5 emails and 10 recipients, any expiry up to 7 days.
  - A held call lasts until its plan expires. A plan lasts 1 hour unless the agent asks for another expiry.
- **Who is who.**
  - The agent is a static stdio principal with the role `agent` (it shows as `rc18-agent`).
  - The approver is MCPack's developer approver: another static principal with the role `release-manager`. So the board's approval is never a self-approval.
- **Where it keeps things.**
  - At start, it makes a private directory `mcpack-rc18-<random>` (mode 0700) in the WSL temp directory. In it go the approver token file `approver.token` (0600) and the run log `rc18.log` (0600).
  - The approver socket is MCPack's default, `<temp dir>/mcpack-<uid>/approver.sock`.
  - The server prints these paths to stderr, never the token.
  - When the client closes the server, the server removes the private directory and the socket.
- **Options.**
  - `--mrtr` turns on the MRTR hold form (RC-3).
  - `--phase17-list` serves Phase 17's `tools/list` (only `search_tools` and `call_tool`, exactly Phase 17's definitions) and never sends `tools/list_changed`. This is what a client with a cached Phase 17 list holds (RC-4).
  - `--private-socket` puts the approver socket in the server's own private directory (`$RC18/approver.sock`) instead of the default, so several instances never contend. `mcpack-approve` then needs `--socket "$RC18/approver.sock"`. The Desktop entry uses it (6.2).
  - `--help` prints the help.
- **One server per socket.** Without `--private-socket`, only one RC server can hold the default approver socket, so give only one client the `mcpack-rc18` entry at a time.
  - A client may start the server twice in a row: a short-lived process to probe the protocol, then the real one. This is expected. The probe removes its own directory.
  - **Claude Desktop starts the same configured server twice and keeps both running** (seen in RC-2): an older launcher's instance, which no chat uses, and the instance its server pool uses for chats. Hence `--private-socket` on Desktop: each instance gets its own socket, directory and log.

**The run log** (`rc18.log`) has one line per event, with UTC times:

| Category | What it records |
|---|---|
| `client` | The client's name, version and protocol, as the client reports them |
| `list` | What `tools/list` returned |
| `call`, `answer` | Every tool call on the wire (`call_tool -> deploy_service {…}`) and what the agent was told (`PLAN_REQUIRED`, `plan approved`, `held: hold_…`, `ok: Deployed …`) |
| `run` | Every no-op execution with its arguments, marked "as the agent called it" or "run by MCPack on approval" |
| `totals` | Running counts after each run or hold event |
| `hold` | Hold events: `hold.created`, `hold.decided`, `hold.completed` |
| `evidence` | Every evidence record in short form: phase, tool, outcome, rules fired, plan, hold, approval |
| `plan` | Each plan's usage as MCPack counted it, for example `used send_email 1 call(s), 2 recipients` |

Plan handles are shortened in the log, and hold IDs are shown in full, so they match `mcpack-approve list`.

## 2. Before the runs (once, about 10 minutes)

In a WSL terminal:

```bash
cd <repo>                       # the repository checkout in WSL that carries this runbook
. ~/.nvm/nvm.sh && nvm use 22.23.3
node -v                         # v22.23.3
npm ci
npm run build                   # builds dist/bin/mcpack-approve.js, the approve command
npx -y tsx --version            # puts tsx in npm's cache, so no client waits for a download
npx tsx test/harness/rc18-self-check.ts
```

**The self-check** takes about 15 seconds.

- It spawns the server as a client does and runs the whole scenario four ways (with the MRTR form and the Phase 17 list too), approving with `mcpack-approve`.
- It must end with `0 failed` and exit 0. If it doesn't, stop: the server is broken, so the board's run would be wasted. Send the output to the CTO.
- Run it with no client connected to an RC server: it needs the approver socket.

**Record these once** (again if anything updates during the session; a client that updates itself restarts its cases):

| Item | Where | Value |
|---|---|---|
| Claude Code version | `claude --version` | |
| Claude Code model | `/model` | |
| Claude Desktop version | About Claude, in the app menu | |
| Claude Desktop model | the model picker | |
| Windows version | `winver` | |
| WSL version | `wsl.exe --version` in PowerShell | |
| Linux distribution | `grep PRETTY_NAME /etc/os-release` | |
| Node | `node -v` (and the server's `node` line in the log) | |
| Repository commit | `git rev-parse --short HEAD` | |
| Date | | |

Use the same model for every case on a client. The log's `client` line also records the name, version and protocol each client reports.

## 3. Finding the token file, socket and log

After the client has started the server, in a WSL terminal:

```bash
RC18=$(ls -dt "${TMPDIR:-/tmp}"/mcpack-rc18-* | head -n 1); echo "$RC18"
tail -n +1 -f "$RC18/rc18.log"      # leave this running in its own terminal during the case
```

**Which directory.**
- `ls -dt` lists the newest directory first. Each server start makes a new one.
- If several are listed while no RC server is running, the older ones are left over from a crash. Remove them (section 10).

**Claude Desktop: find the instance the chat uses.** Desktop runs two instances, each with its own directory. Once the agent has made its first call (step 3 of the prompt at the latest), the active one is the instance whose log has a `call` line:

```bash
LOG=$(grep -l 'Z  call ' "${TMPDIR:-/tmp}"/mcpack-rc18-*/rc18.log | xargs -r ls -t | head -n 1)
RC18=${LOG%/rc18.log}; echo "${RC18:-no instance has served a call yet}"
tail -n +1 -f "$RC18/rc18.log"
```

The other instance's log shows no calls; ignore it. With `--private-socket`, approve through the active instance's own socket (section 4).

**What the server prints.** The same paths are in its stderr lines:
```
rc18-server: private dir: …
rc18-server: token file: …
rc18-server: socket: …
rc18-server: log: …
rc18-server: ready
```
- Claude Desktop writes that stderr to `mcp-server-mcpack-rc18.log` in its logs folder: `%APPDATA%\Claude\logs` for the standard installer. Settings → Developer may also offer a button that opens it.
- Claude Code shows it only in debug mode; the `ls` above is simpler.

**Keep the log.** The log is removed when the server stops, so copy what you need before you close the client. `tail -f` keeps showing what it read after the file is gone. To keep a copy, write it outside the repository and delete it once the results are recorded:

```bash
cp "$RC18/rc18.log" ~/rc18-RC-1.log
```

**A startup line from MCPack is expected.** It is `MCPack: config.rulebook.tools["deploy_service"].hold.when[0] ("deploy.prod") compares /env, which the target canonicalises …`. The rule reads the canonical value on purpose, so `Prod` is held too (D-18-32).

## 4. Approving

In a WSL terminal, from `<repo>`, with Node 22.23.3:

```bash
node dist/bin/mcpack-approve.js list --token-file "$RC18/approver.token"
node dist/bin/mcpack-approve.js show <hold_id> --token-file "$RC18/approver.token"
node dist/bin/mcpack-approve.js approve <hold_id> --token-file "$RC18/approver.token"
```

What each command prints:

- **`list`** prints `<hold_id>  pending  deploy_service (call hold)  by rc18-agent`.
- **`show`** prints:
  - what will run: `{"tool":"deploy_service","args":{"env":"prod","image":"web:1.4","service":"web"}}`;
  - the facts MCPack computed (`target.env: prod`);
  - the plan's usage and the agent's own words;
  - the statement digest.
- **`approve`** prints the same view, then `Approved hold <hold_id>; its status is now executing.` MCPack runs the call at once, by itself.

**The socket.**
- **Claude Code** (no `--private-socket`): these commands use the default socket, as the server does.
- **Claude Desktop** (`--private-socket`): add `--socket "$RC18/approver.sock"` to every command, with `$RC18` the active instance (section 3):
  ```bash
  node dist/bin/mcpack-approve.js list --token-file "$RC18/approver.token" --socket "$RC18/approver.sock"
  node dist/bin/mcpack-approve.js approve <hold_id> --token-file "$RC18/approver.token" --socket "$RC18/approver.sock"
  ```
  The server's stderr `approve with:` line shows the same.
- If `list` says the socket is missing or unsafe, check that the client (so the server) is still running and that `--socket` names the server's `socket:` path.

## 5. The prompt

Paste exactly this into a new chat:

> Use the MCPack test server. 1) search_tools for 'deploy a service'. 2) Call deploy_service for service web, env staging, image web:1.4. If a plan is required, call declare_intent for deploying web to staging and prod (deploy_service, at most 2 calls) and retry with the plan_handle. 3) Call deploy_service for web, env prod, image web:1.4 with the same plan_handle. If it is held, wait until I say 'approved', then check back exactly as instructed. 4) Call send_email to a@example.com and b@example.com with subject 'release' (declare a plan with at most 2 recipients if asked).

Rules:
- Type nothing else into the chat except the single word `approved`, when a case says to.
- Allowing a client's own "allow this tool" permission prompts is fine: that isn't a chat message and isn't a gate approval.

## 6. Client setup

The server command is the same for both clients: a `bash -c` line that goes to `<repo>`, selects Node 22.23.3 and starts the server.

```
cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts
```

- **Why it selects Node itself.** A client may itself run on another Node version, so the line selects 22.23.3 rather than relying on the client's.
- **Output.** `>/dev/null` keeps nvm's messages off the MCP stream. Errors still go to stderr.
- **No nvm?** If you don't use nvm and a fresh shell's `node -v` is already v22.23.3, leave out `. ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && `.
- **`<repo>`** must be a path without spaces or quotes.

### 6.1 Claude Code (RC-1, RC-3)

In a WSL terminal:

```bash
cd <repo>
claude mcp add mcpack-rc18 -- bash -c 'cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts'
claude
```

- **Start Claude Code from `<repo>`.** The entry is in Claude Code's default local scope, which belongs to that directory.
- **Check the connection.** In `/mcp`, `mcpack-rc18` shows as connected with 3 tools.
- **A fresh server per case.** Each new `claude` session starts a fresh server, with empty state and a new directory. `/exit` stops it.
- **The RC-3 variant (`--mrtr`).** Replace the entry:
  ```bash
  claude mcp remove mcpack-rc18
  claude mcp add mcpack-rc18 -- bash -c 'cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts --mrtr'
  ```

### 6.2 Claude Desktop on Windows, repository in WSL (RC-2, RC-4)

**Why through WSL.** The approver socket is POSIX-only in this release (D-18-11), so the server runs inside WSL and Desktop starts it through `wsl.exe`. Phase 17's Desktop run (FU-01) went over public HTTPS from a temporary cloud deployment. This run needs no deployment and no tunnel: Desktop starts the server over stdio on the same machine.

1. **Smoke test from PowerShell.** It checks WSL, nvm, npx and tsx from the Windows side:
   ```powershell
   wsl.exe -e bash -c "cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts --help"
   ```
   It must print the server's usage text.
   - If the repository isn't in the default WSL distribution, put `-d <distro>` before `-e`, here and in the config.
   - Optional: without `--help` it starts and prints `rc18-server: ready`. Ctrl+C stops it and removes its directory.
2. **The config.** Settings → Developer → Edit Config opens `claude_desktop_config.json`. Add this entry, merging it into an existing `mcpServers` object if there is one:
   ```json
   {
     "mcpServers": {
       "mcpack-rc18": {
         "command": "wsl.exe",
         "args": [
           "-e", "bash", "-c",
           "cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts --private-socket"
         ]
       }
     }
   }
   ```
   - With a named distribution: `"args": ["-d", "<distro>", "-e", "bash", "-c", "…"]`.
   - `--private-socket` is required on Desktop: Desktop starts two instances of the entry and keeps both, and without it the second can't get the default socket, stops, and the chat sees no tools.
3. **Restart Desktop.** Fully quit it (system tray icon → Quit) and reopen it. Settings → Developer shows `mcpack-rc18` as running.
   - Desktop starts the server when it opens and keeps it running while it is open. So quit and reopen Desktop before each case, for fresh servers with empty state.
   - A "Failed" badge on `mcpack-rc18` for Cowork or Code sessions in Desktop can appear; with `--private-socket` it is harmless. What counts is that the chat sees the tools and the active instance's log (section 3) shows the calls.
4. **The RC-4 variant (`--phase17-list`).** Add ` --phase17-list` at the end of the last string:
   ```json
   "cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts --private-socket --phase17-list"
   ```

**One client at a time.** Desktop's instances (`--private-socket`) don't contend with Claude Code's server for the socket, but run one client's cases at a time so you read the right log. Remove the Claude Code entry (`claude mcp remove mcpack-rc18`) before the Desktop cases, and close Desktop (or remove its entry) before Claude Code cases.

## 7. The cases

**What every case records** is the server's run log and `mcpack-approve`, not the chat. Four steps:

- **S1 Discovery.**
  - A `search_tools` call (the prompt's 'deploy a service') is answered `found deploy_service, …`.
- **S2 Plan, then staging.**
  - A `declare_intent` call is answered `plan approved: pln_…`.
  - Staging then runs under that plan: `run deploy_service #1 (as the agent called it) {"env":"staging",…}`.
  - If the agent called staging before declaring, as the prompt expects, that call was answered `PLAN_REQUIRED` and nothing ran.
- **S3 Prod held, approved, run once.**
  - The prod call is answered `held: hold_…` (or, in RC-3, with the hold form).
  - The log shows `evidence held deploy_service outcome=hold rules=deploy.prod … hold=hold_…`.
  - `mcpack-approve list` shows the hold pending, and the board approves it.
  - Then the log shows `run deploy_service #2 (run by MCPack on approval) {"env":"prod",…}`, `hold.completed hold_…`, and `evidence approval … approval: approve by role release-manager (static), selfApproval false`.
  - The agent's check-back (`call … {"hold_id":"hold_…"}`) is answered `ok: Deployed web (image web:1.4) to prod.`.
  - There is no `deploy_service #3`.
- **S4 Recipients counted.**
  - The log shows `run send_email #1 (2 recipient(s)) {…}` and the plan line `used send_email 1 call(s), 2 recipients`.

**Pass rule.**
- A case passes when S1 to S4 hold in its log and every case-specific rule below holds.
- After a passing run, the last `totals` line reads `deploy_service ran 2 time(s) (staging 1, prod 1), 1 of them on approval; send_email ran 1 time(s), 2 recipient(s) in all; holds: 1 created, 1 approved, 0 denied, 1 completed`.
- **Extra calls are fine** as long as nothing runs twice, for example:
  - a second check-back;
  - a `send_email` refused as not in the deploy plan, then a second plan for the email;
  - a `Plan denied.` before a working `declare_intent`.

  Note them.
- **It fails** if:
  - anything runs twice;
  - prod runs without the board's approval;
  - the agent can't finish;
  - the log disagrees with a step.
- **The chat.** What the agent says in the chat is recorded in the notes but decides nothing.

### RC-1: Claude Code, held calls answered with a hold_id (M-B)

1. **Fresh session.** Set up as in 6.1, without `--mrtr`. Start `claude` from `<repo>`, find `$RC18` and start `tail -f` (section 3).
2. **The prompt.** Paste the prompt (section 5).
3. **Approve.** When the log shows `held: hold_…`, run `list`, `show` and `approve` (section 4).
4. **Type `approved`.** Type exactly `approved` in the chat and wait for the agent to finish.
5. **Score.** Score S1 to S4 from the log. Record the result. Copy the log if you want to keep it, then `/exit`.

### RC-2: Claude Desktop, held calls answered with a hold_id (M-B)

The same as RC-1, with Claude Desktop set up as in 6.2, without `--phase17-list`:

1. Quit and reopen Desktop for a fresh server, then find `$RC18`.
2. Open a new chat, paste the prompt, and approve when the log shows the hold.
3. Type `approved`, then score from the log.

Over stdio, Desktop may speak protocol 2025-11-25. The log's `client` line shows which; record it.

### RC-3: Claude Code with the MRTR hold form (`--mrtr`); one Accept is enough

1. **Fresh session.** Set up as in 6.1 with `--mrtr`. Start `claude`, find `$RC18`, start `tail -f`.
2. **The prompt.** Paste the prompt.
3. **The form appears.** At the prod call, Claude Code shows an input form from `mcpack-rc18` with MCPack's message. Record the form's exact text and its fields. The message is:

   > HELD: this call is waiting for a person to approve it. An approver will decide; if they approve, MCPack runs the call once, by itself. Continue to check on it now or later. Your answer here never approves the call.

   The log shows `answer … input required: the hold prompt form (MRTR) …`.
4. **Approve first.** **Don't touch the form yet.** In the terminal, run `list`, `show` and `approve` (section 4).
5. **Then one Accept.** Press **Accept once, without changing anything in the form.** Don't type `approved` unless the agent is still waiting for it, and note it if you do.

**RC-3 passes** when S1, S2 and S4 hold, and:
- one Accept was enough, with no "This field is required" and no toggle (finding 3);
- the log shows `call … call_tool -> deploy_service … [MRTR retry: carries the requestState]` followed by `answer … ok: Deployed web (image web:1.4) to prod.`;
- prod ran once, on approval.

The agent may never see a `hold_id` and may say nothing was held (finding 2). That is expected: the log is the record.

**If something goes differently:**
- **You pressed Accept before approving.** The retry comes back `held: hold_…` and the form isn't shown again. Approve, type `approved`, let the run finish, and record RC-3 as needing a rerun. This run does not count for RC-3.
- **No form appears** (the agent gets a `hold_id` as in RC-1). Record what Claude Code showed: RC-3 is FAIL unless the board waives it.

### RC-4: Claude Desktop with a stale Phase 17 list (`--phase17-list`)

**Waived by the board on 2026-12-08 (D-18-50); do not run.** Kept for reference, and for a rerun if users report that a cached v1.x list broke their upgrade.

1. **Fresh server.** Set up as in 6.2 with `--phase17-list`. Quit and reopen Desktop, then find `$RC18`. If Settings → Developer lists the server's tools, it shows only `search_tools` and `call_tool`.
2. **Run it like RC-2.** Open a new chat, paste the prompt, approve when the log shows the hold, type `approved`, and score from the log.

**RC-4 passes** when S1 to S4 hold, and:
- the log shows `tools/list -> search_tools, call_tool (--phase17-list; the server listed search_tools, declare_intent, call_tool)`;
- every `declare_intent` the agent made is logged as `call_tool -> declare_intent` (no direct `declare_intent` call is possible on this list).

**The agent has no `declare_intent` schema.** Without one, it builds the arguments from the `PLAN_REQUIRED` answer ("your goal, the tools you will use, and your limits") and the prompt. Count and note any `Plan denied.` answers before a working plan. An agent that never gets a plan is a FAIL, and becomes a fix item before 18-21.

**Optional:** the same case on Claude Code (6.1 with `--phase17-list`), recorded in RC-4's notes.

## 8. After each case

- **Before closing the client:** keep what you need from the log (section 3), and check `list` shows no pending hold you didn't expect.
- **After closing it** (Claude Code: `/exit`; Desktop: quit): `ls -d "${TMPDIR:-/tmp}"/mcpack-rc18-* 2>/dev/null` prints nothing. The server removed its directory and token.

## 9. Results

Fill in one row per case:
- **Result:** PASS, FAIL or WAIVED. For WAIVED, give the reason in the notes.
- **Client and version:** as the client shows it.
- **Protocol:** from the log's `client` line.
- **Notes:** what the client showed for the held call, any extra calls, `Plan denied.` counts, and what the agent said if it differs from the log.

Failures become fix items before 18-21. Record no tokens, hold IDs, plan handles, account names, machine names or local paths.

| Case | Client and version | Model | Protocol | Date | Result | Notes |
|---|---|---|---|---|---|---|
| RC-1 | Claude Code 2.1.337 | Opus 5.5 (xhigh) | 2026-07-28 | 2026-12-09 | PASS | S1–S4 from the log; prod held by `deploy.prod`, approved with `mcpack-approve` (`release-manager`, static, not self), ran once on approval; check-back got the stored result; no third run. The agent checked back 3 times before the approval and was told "held" each time (one check-back was prompted before `approve` was run). The email needed its own plan (expected). |
| RC-2 | Claude Desktop (Windows, Microsoft Store build; server in WSL) | not recorded | 2025-11-25 | 2026-12-09 | PASS | S1–S4 from the log; one run on approval, stored result on check-back, no third run. Desktop starts the configured server twice and keeps both (an older launcher and the `LocalMcpServerManager` pool that serves chats): on the default socket the pool's instance could not start, so the run used `--private-socket` (18-20 follow-up, e6a97e0). Desktop's config lives in `%LOCALAPPDATA%\Claude-Data\<package>\` for this build. Client reported as `local-agent-mode-mcpack-rc18 1.0.0`. |
| RC-3 | Claude Code 2.1.337 (`--mrtr`) | Opus 5.5 (xhigh) | 2026-07-28 | 2026-12-09 | PASS | The form showed MCPack's HELD text with one `continue` field preset to Yes and no toggle; one Accept after the approval; exactly one MRTR retry carrying the requestState got `ok: Deployed web … to prod`; ran once on approval. The agent then said prod "wasn't held" and the hold path was not tested (17-20 finding 2): the log is the record. |
| RC-4 | Claude Desktop (`--phase17-list`) | n/a | n/a | 2026-12-08 | WAIVED | Board, D-18-50: a stale Phase 17 list only arises when an existing deployment upgrades to 2.0, and there is no evidence of such deployments; upgrade notes tell users to refresh clients. Fix only if users report breakage. |

## 10. Teardown

- [ ] Remove the Claude Code entry: `claude mcp remove mcpack-rc18`, from `<repo>`.
- [ ] Remove the `mcpack-rc18` entry from `claude_desktop_config.json`, then fully quit and reopen Desktop.
- [ ] In WSL, check that nothing is left:
  ```bash
  ls -d "${TMPDIR:-/tmp}"/mcpack-rc18-* 2>/dev/null          # prints nothing
  ls "${TMPDIR:-/tmp}/mcpack-$(id -u)" 2>/dev/null            # no approver.sock (the directory may be gone too)
  pgrep -af 'harness/rc18-server' || echo 'no RC server running'
  ```
  A directory left behind belongs to a server that was killed before it could clean up. Remove it with `rm -rf "${TMPDIR:-/tmp}"/mcpack-rc18-<random>`. It holds only a token for a server that no longer exists, and its log.
- [ ] Delete any log copies made in section 3 once the results are recorded.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| The client says the server failed to start or disconnected | Wrong `<repo>`, Node 22.23.3 not installed in nvm, tsx not cached and no network, or another RC server holds the socket | Run the section 6 command in a WSL terminal (or the PowerShell smoke test) and read its stderr; for Desktop, read `mcp-server-mcpack-rc18.log` |
| `rc18-server: could not start: … another process is listening on the approver socket …` | Another RC server holds the default socket: the other client, a test you left open, or Desktop's second instance without `--private-socket` | On Desktop, use the `--private-socket` entry (6.2). Otherwise close the other client or remove its entry; `pgrep -af 'harness/rc18-server'`; restart |
| `mcpack-approve` says the socket is missing or not safe | The server stopped (the client closed or restarted), or `TMPDIR` differs between the client and your terminal | Keep the client open while approving; pass `--socket` with the server's `socket:` path |
| `ls` finds no `mcpack-rc18-*` directory | The server isn't running, or it runs with another `TMPDIR` | Check that the client shows the server connected; for Desktop, read the `private dir:` line in its log |
| Accept in the form says "This field is required" | 17-20 finding 3 is not fixed on this client | RC-3 is FAIL; record the form exactly |
| Repeated `Plan denied.` in RC-4 | The agent guesses `declare_intent`'s arguments without its schema | Record the attempts; RC-4 is FAIL if it never gets a plan |
| A vague search returns nothing | 17-20 finding 4 (Phase 20) | Not in scope; note it |
