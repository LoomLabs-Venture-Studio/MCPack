---
phase: 18-gate-pipeline-and-declared-plans
plan: 20
status: task-1-complete
board_run: done 2026-12-09 (RC-1, RC-2, RC-3 PASS; RC-4 WAIVED, D-18-50)
requirements: []
decisions: [D-18-01, D-18-02, D-18-06, D-18-07, D-18-08, D-18-11, D-18-13, D-18-21, D-18-36]
---

# 18-20 Summary: the real-client test server and runbook (Task 1) and the board run (Task 2)

Branch `feature/18-20-rc-server`, from `feat/18-gate-pipeline` at 49bc69d. Node 22.23.3. This summary covers Task 1 only. Task 2, the board's run, is pending (last section).

| Commit | What |
|---|---|
| ccd0c70 | `test(18-20): RC test server for the board's real-client run` |
| c6b25a9 | `test(18-20): self-check for the RC test server` |
| 1fe384e | `docs(18-20): runbook for the board's real-client run (RC-1 to RC-4)` |
| 418b0d8 | `docs(18-20): summary for Task 1; board run pending` |

No `src/` change, no new dependency, no env var, no deployment. `tsconfig.test.json` already includes `test/`, so both scripts are typechecked by `npm run typecheck:test` without a config change.

## `test/harness/rc18-server.ts`

A stdio MCP server, run as `npx tsx test/harness/rc18-server.ts [--mrtr] [--phase17-list]` from the repository root.

- **Tools.** Two no-op tools:
  - `deploy_service(service, env, image)`, all three required, strings with `maxLength`;
  - `send_email(to[], subject, body?)`: `to` is 1 to 20 strings and `body` is optional (the prompt gives none).
- **Rulebook.** It validates at startup, through `assemble`.
  - `deploy_service`:
    - needs a plan, `effect: 'deploy'`;
    - its target is the composite `['/service', '/env']`, canonicalised `trim`, `casefold`, with patterns `^[a-z0-9][a-z0-9-]{0,62}$` and `^(dev|staging|prod)$`;
    - `hold.when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }]`, approver `release-manager`.
  - `send_email`:
    - needs a plan, `effect: 'send email'`;
    - its measure is `{ arg: '/to', of: 'length', unit: 'recipients' }`;
    - its target is `/to`, `each: true`, canonicalised `trim`, `nfkc`, `casefold`, with `capture` `[a-z0-9._%+-]*@([a-z0-9.-]+)` (the domain), pattern `^[a-z0-9.-]{1,253}$`, and `onVariant: 'forward'`.
  - `planApproverRole: 'release-manager'`.
  - MCPack's one startup warning (`deploy.prod` reads a canonicalised target part, D-18-32) is expected. The runbook says so.
- **Plan caps** (`'*'`): `deploy_service` 5 calls; `send_email` 5 calls and 10 recipients; `maxExpiresInSeconds` 7 days, the most `declare_intent` accepts.
  - So the prompt's plans (2 deploys; at most 2 recipients), and any plausible variant, are approved without a plan hold.
  - `deploy_service`'s target is not `sensitive`, so a plan need not name targets. That keeps the stale-list case (RC-4) to `{ goal, tools }` (below).
- **Store and keys.**
  - Enforce mode with `createTestMemoryStateStore()`, through `assemble`, as the tests do (D-18-07, D-18-36). The guard is untouched.
  - Keys come from a `KeyProvider` that generates the four rings in memory at start.
- **Identity.**
  - The caller is `identity.static`, subject `rc18-agent`, role `agent`.
  - The approver is `config.developerApprover`, a separate static principal `rc18-approver` with the role `release-manager` (so never a self-approval).
  - The approver listener runs on `createApproverListener()`'s default socket.
- **The private directory.**
  - `mkdtemp(<os tmpdir>/mcpack-rc18-)`, mode 0700.
  - It holds `approver.token` (0600, 32 random bytes as base64url) and `rc18.log` (0600).
- **stderr.**
  - Paths only, never the token: `node`/`pid`, surface, hold prompt, store, `private dir:`, `token file:`, `socket:`, `log:`, an approve hint, then `ready`.
  - At stop: a summary and `stopped (<reason>); removed <dir>`.
- **The run log (the board's record, finding 2).**
  - A passive line tap on stdin and stdout logs every `initialize` or per-request envelope (client name, version, protocol), `server/discover`, each `tools/list` answer, and each `tools/call` with its arguments and its answer in one line. It names `call_tool -> <inner>` and MRTR retries.
  - The no-op handlers log each run with its arguments ("as the agent called it" or "run by MCPack on approval", from `ctx.trigger`), followed by running totals.
  - An in-process hold-event subscriber (`config.holdEvents`) logs `hold.created`, `hold.decided` and `hold.completed`.
  - Evidence records are scanned from the store and logged in short form: phase, tool, outcome, rules, plan, hold, recorded time, facts, and the approval (decision, role, `approverKind`, `selfApproval`).
  - Each plan's usage is read from its stored record (for example `used send_email 1 call(s), 2 recipients`): the gate's own count of `to.length`.
  - Everything written is escaped with `escapeForDisplay`; plan handles are shortened, and hold IDs are kept in full so they match `mcpack-approve list`.
  - The outbox and evidence are nudged 50 ms after each answer or run, so lines stay in order at human pace.
- **Flags.**
  - `--mrtr`: `holdPrompt: 'mrtr'`.
  - `--phase17-list`: see the faithfulness section below.
  - `--help` / `-h`: usage, exit 0.
  - An unknown flag: usage on stderr, exit 2.
- **Lifetime.**
  - Holds last until their plan expires (1 h by default; MCPack's 24 h hold lifetime is capped at the plan's expiry, and `holdTtlMs` isn't reachable from config). So a hold outlasts the 30 minutes asked for unless the agent requests a short plan.
  - It stops on stdin EOF, SIGTERM, SIGINT, SIGHUP or a stdout error. The private directory goes first, then stdio, the listener (Node removes the socket), the handle, and the socket directory if this server created it and it is empty. A `process.on('exit')` hook removes the directory as a last resort.
- **The era probe.** SDK 2.x stdio clients that negotiate (pin or auto) first spawn a short-lived sibling process to probe the era with `server/discover`, then end it: stdin closed plus SIGTERM, then SIGKILL after 1 s. Only then do they spawn the session's server.
  - The RC server stops within milliseconds.
  - At start, it waits up to 5 s for a socket that a stopping server still holds, before refusing with an "only one RC server at a time" message.
- **POSIX only.** On Windows it refuses and says to run it inside WSL.

## `test/harness/rc18-self-check.ts`

`npx tsx test/harness/rc18-self-check.ts`.

- **How it runs the server.** Exactly as the clients do (`npx tsx test/harness/rc18-server.ts …`, cwd the repository root), through the SDK's `StdioClientTransport`.
- **Getting the paths.** It reads the paths from the server's stderr.
- **Approving.** It approves with `runApproveCli` on the default socket (no `--socket`), and also runs `node dist/bin/mcpack-approve.js list`, the board's command.
- **Before it starts,** it refuses if an RC server process is already running (`/proc` argv scan, ancestors excluded). It records the existing `mcpack-rc18-*` directories and whether the socket directory exists.
- **Timeouts:** 60 s per request, 30 s per wait, 10 min overall.

The four runs:

- **Run A (RC-1/RC-2 flow, M-B; client pinned to 2026-07-28, so the probe-sibling path runs):**
  - `tools/list` is the three tools;
  - `search_tools` 'deploy a service' finds `deploy_service`;
  - staging is refused with `PLAN_REQUIRED`, then `declare_intent` (2 deploys), then the retry runs;
  - prod is held (log: `rules=deploy.prod`); a check-back before approval is still held;
  - `list` (in process and the built bin), `show` (target env prod, approver role, plan usage) and `approve`;
  - the check-back returns the stored result, and a second check-back returns the same;
  - `send_email` under the deploy plan is refused (not in the plan); a second plan of at most 2 recipients; the email to 2 recipients runs;
  - the log shows client and protocol, calls through `call_tool`, answers, both runs, hold created, decided and completed, approval evidence `(static), selfApproval false`, the plan line `2 recipients`, totals `staging 1, prod 1, 1 of them on approval`, and no third deploy;
  - file modes are 0700/0600/0600, the socket directory is 0700, the socket is the default path, and the token never appears on stderr;
  - SIGTERM to the server: the process, directory and socket are gone.
- **Run B (RC-3, `--mrtr`; a 2026-07-28 client with form elicitation):**
  - prod shows the form once, with exactly `HOLD_PROMPT_SCHEMA` (nothing required);
  - the handler approves with `mcpack-approve` while the form is open and answers a plain `{ action: 'accept' }` with no content;
  - the call returns the deploy result;
  - the log shows the input-required answer, the `requestState` retry, and prod run once on approval;
  - stdin close stops the server cleanly.
- **Run C (RC-4, `--phase17-list`; a 2025-11-25 client, as Desktop speaks over stdio):**
  - `tools/list` is exactly `search_tools` and `call_tool`; `call_tool` deep-equals `CALL_TOOL_DEFINITION`, and both equal what run A listed;
  - `call_tool -> declare_intent` with only `{ goal, tools }` (the hint's words) is approved;
  - the full flow and the email follow;
  - no `tools/list_changed` reaches the client;
  - SIGTERM to the launcher (`npx`) reaches the server through npm and tsx, and it cleans up.
- **Run D (contrast):** the default surface to a 2025-era client lists `declare_intent` and does send `tools/list_changed`, so run C's drop is the simulation, not an accident.
- **Afterwards:** no RC server process, no new `mcpack-rc18-*` directory, no socket, and the socket directory as it was.

**Results:** 72 checks, all passing, in about 11 s; three back-to-back runs passed (gates below).

## How each RC case is set up (runbook `18-RC-real-clients.md`)

One launcher line for both clients:

```
cd <repo> && . ~/.nvm/nvm.sh >/dev/null && nvm use 22.23.3 >/dev/null && exec npx tsx test/harness/rc18-server.ts
```

It selects Node 22.23.3 itself, because a client may run on another Node: on the machine where this was built, `claude` is installed under Node 24, nvm's default there. nvm's stdout is kept off the MCP stream.

- **Checked here, run the way a client runs it:** from a Node 24 shell and another working directory, through the SDK client. The server reported `node v22.23.3`, the stream was clean, and stdin EOF removed its directory.
- **RC-1, Claude Code (M-B):**
  ```
  claude mcp add mcpack-rc18 -- bash -c '<the line>'
  ```
  Run from `<repo>` (local scope), then `claude`. The board approves with `mcpack-approve`, types `approved`, and scores from the log.
- **RC-2, Claude Desktop on Windows (M-B):** a `claude_desktop_config.json` entry `"command": "wsl.exe", "args": ["-e", "bash", "-c", "<the line>"]` (with `-d <distro>` if needed).
  - A PowerShell smoke test with `--help` comes first.
  - The board quits and reopens Desktop per case.
  - Phase 17's Desktop leg (FU-01) went over public HTTPS from a temporary cloud deployment. Nothing there carried over to stdio-through-WSL, so this entry is new. It is checked on Linux as far as the `bash -c` line, but `wsl.exe` itself only on the board's machine (the smoke test).
- **RC-3, Claude Code with `--mrtr`:** the board approves first while the form is open, then presses Accept once without touching the form.
  - Pass: one Accept is enough, and the log shows the `requestState` retry and one run on approval.
  - Accept before approval comes back as a plain held result (MCPack never prompts twice). The runbook says to record that as a rerun.
- **RC-4, Claude Desktop with `--phase17-list`:**
  - Pass: S1 to S4, plus the Phase 17 list in the log, plus every `declare_intent` logged as `call_tool -> declare_intent`.
  - `Plan denied.` attempts are counted.
  - The same case on Claude Code is optional.
- **Scoring.** Every case is scored from the run log (S1 to S4) and `mcpack-approve`, never from what the model says (finding 2).
- **The results table** has four rows `| RC-n | … | PENDING | |`. The plan's Task 2 grep counts 0 now, and 4 once the board writes PASS, FAIL or WAIVED (checked by substitution).

## Is `--phase17-list` a faithful simulation?

**Yes, for what RC-4 has to show. Phase 18's `tools/list` does differ from Phase 17's,** so the flag is needed. D-18-01 makes the list `search_tools`, `declare_intent`, `call_tool`, and the gate sends `notifications/tools/list_changed` on `initialized`.

What the flag does:

- It rewrites the server's `tools/list` answer to `search_tools` and `call_tool`.
  - Those two definitions are unchanged since Phase 17: diffed against `dfae37b` (`CALL_TOOL_DEFINITION` and the engine's `searchToolDefinition`, the same text).
  - So the client holds exactly Phase 17's list.
  - Phase 18 adds `plan_handle` to gated tools' schemas only inside `search_tools` results, not in the list.
- It drops `notifications/tools/list_changed`, so the client never learns the list changed. 2026-07-28 clients don't initialize, so they get none anyway.
- The server behind is the real Phase 18 gate, unchanged.

Where it differs from a real stale client:

- **(a) A real cached client may skip `tools/list` altogether** (FU-01 run 3). Here the client calls it and is answered with the Phase 17 list. The model sees the same two tools either way.
- **(b) The capabilities.** `initialize` still advertises Phase 18's `tools: { listChanged: true }`; Phase 17 advertised `tools: {}`. That is the real Phase 18 server's answer, which a stale client would also get. Dropping the notification models the worst case: a client that never refreshes.
- **(c) What the model doesn't know.** On this list the model has no `declare_intent` schema:
  - `search_tools` indexes only user tools, so it never returns `declare_intent`;
  - the `PLAN_REQUIRED` hint names `declare_intent` but not `call_tool`;
  - a wrong argument shape is answered only `Plan denied.`.

  `limits`, `targets` and `expires_in_seconds` are optional, so `{ goal, tools }` works (run C). An agent that guesses composite targets wrongly, or adds `max_measure` to `deploy_service`, gets `Plan denied.` with no hint. This is a real product risk that RC-4 will expose. It is not something the simulation introduces.

## Deviations

1. **No local-HTTP mode.**
   - The plan's Task 1 said "a stdio and local-HTTP no-op test server". RC-1 to RC-4 all run over stdio.
   - The developer approver is refused for any deployment that serves HTTP (`identity.resources.mcp`), by design (D-18-21).
   - An HTTP variant would need `fu02-server.ts`'s local issuer, plus verified approver tokens for `mcpack-approve` instead of the static token. That is a second identity setup, not a flag, so it isn't cheap.
   - Nothing is deployed anywhere.
2. **The self-check is a separate script** (`rc18-self-check.ts`), not a `--self-check` flag on the server. So it drives the server exactly as a client does, from outside.
3. **Commit types.** The plan's context says `feat`/`test`; this branch uses `test(18-20)` for the harness and `docs(18-20)` for the runbook and summary, as the CTO's brief asks.
4. **The board record is a log file plus `mcpack-approve`**, as briefed.
   - The private directory, log included, is removed when the server stops (the brief's cleanup rule). The runbook therefore tells the board to keep `tail -f` running and copy what it needs before closing the client.
   - The stop summary also goes to stderr, which Desktop keeps in `mcp-server-mcpack-rc18.log`.
5. **Choices the brief left open:**
   - the approver role is named `release-manager`, from the rulebook draft's example;
   - `send_email` has no `hold` block (the pass rule is the count, not a hold);
   - `body` is optional;
   - the deploy target isn't `sensitive` (see RC-4 above);
   - the 5 s socket wait at start (the era probe above).

## For the CTO or the board before the run

1. **RC-4 and the missing schema.**
   - **Today:** on a stale list, `declare_intent` is reachable through `call_tool`, but its schema isn't discoverable: `search_tools` doesn't return it, and the `PLAN_REQUIRED` hint doesn't say "through `call_tool`".
   - **Options:** run RC-4 as is and treat a failure as a fix item before 18-21 (what the runbook says); or decide a fix now, for example a hint naming `call_tool`, or `search_tools` returning `declare_intent`'s definition when asked by name. Either is a `src/` change, outside this plan.
2. **The era-probe sibling and the approver socket** (not only this harness).
   - An SDK 2.x client that negotiates the era over stdio starts the server twice in a row.
   - A deployment that calls `createApproverListener()` on the default socket in a stdio server will refuse at the second start ("another process is listening") if the probe process is still shutting down.
   - Whether Claude Code probes this way isn't known; the SDK client does.
   - The RC server copes (fast stop, 5 s wait). For core, a carry item: document it, or give the listener a short wait for a leftover that is still closing.
3. **One RC server at a time.** The default socket means only one RC server can run. The runbook says to keep `mcpack-rc18` on one client at a time.
4. **Branch.** The board runs from a checkout carrying these commits: this branch, or `feat/18-gate-pipeline` once merged.

## Follow-up during the board's run: `--private-socket` (branch `fix/18-20-rc-socket`, from 9616534)

**Finding (RC-2, Claude Desktop).** Desktop starts the same configured stdio server twice and keeps both running:
- its older launcher's instance comes first and gets the default approver socket, but no chat uses it;
- about a second later, the instance from Desktop's `LocalMcpServerManager` pool starts. That pool serves chats and Cowork/Code sessions.

The second instance got "another process is listening on the approver socket", waited the 5 s and stopped. Desktop showed "Failed", and the chat saw no tools. The harness behaved as designed, but one default socket per server doesn't fit a client that keeps two instances.

This is the same class of problem as the era-probe note above, now confirmed on a real client: a stdio deployment using the default approver socket can't run twice at once. A carry for core: the default socket should be per instance, or the docs should say to give each instance its own `socketPath`.

**The fix (harness only, no `src/` change).**
- `--private-socket` puts the listener's `socketPath` at `<private dir>/approver.sock`, inside the server's own 0700 directory. So every instance has its own socket, and none touches the default one.
- `mcpack-approve`'s checks pass on that path: a socket of this user, not a symlink, in a 0700 directory of this user (self-check E10).
- The `socket:` stderr line and the `ready:` log line show the path, and the stderr `approve with:` hint adds `--socket "<path>"`.
- Without the flag nothing changes.
- The runbook's Desktop entry (6.2) uses the flag.
  - Section 3 finds the active instance as the one whose log has a `call` line; section 4 approves with `--socket "$RC18/approver.sock"`.
  - A "Failed" badge for Cowork/Code sessions is noted as harmless with the flag.

**Self-check run E.**
- Two `--private-socket` instances start at once, on 2025-era clients, as Desktop runs them. Each has its socket in its own private directory, and the default socket is untouched.
- The stderr hint and the log name the private socket.
- A hold is made through instance B. Instance A's socket doesn't list it.
- The hold is approved through B's socket with `runApproveCli --socket` (and the built bin), and runs once on B. Nothing runs on A.
- Both stop cleanly.

**Gates** (Node 22.23.3): `npm run typecheck:test`, `npm run check:invisible` and `npm run build` pass; the self-check, run twice after the board's server had stopped, passed 90 of 90 each time with no process, directory or socket left.

| Commit | What |
|---|---|
| 65aad4e | `test(18-20): --private-socket, one approver socket per instance (Claude Desktop runs two)` |
| e15acfe | `docs(18-20): Desktop entry uses --private-socket; finding in the summary` |

## ADR-004 change log for Phase 20 (D-18-14)

None. 18-20 adds no type, config key or public API. It uses existing internals (`assemble` with the test-only store, `createApproverListener`, `config.holdEvents` subscribers, `runApproveCli`).

## Gates (Node 22.23.3, at 1fe384e)

- `npm run typecheck`, `npm run typecheck:test`, `npm run build`: pass.
- `cmp README.md docs/docs.md`: identical.
- `npm run check:invisible`: 192 files clean.
- `npm test`: 66 files, 3,049 tests, all pass (`src/` unchanged, so coverage is unchanged).
- The plan's Task 1 verify (`npm run typecheck:test && test -f test/harness/rc18-server.ts && test -f …/18-RC-real-clients.md`): exit 0.
- Self-check, three runs back to back: each exits 0 with `72 passed, 0 failed`.
  - After each run, a `/proc` argv scan finds no `test/harness/rc18-server.ts` process.
  - No `mcpack-rc18-*` directory and no `mcpack-<uid>` socket directory is left.
  - Afterwards, `pgrep -af 'harness/rc18-serve[r]'` finds nothing.
- Privacy:
  - `git ls-files -z | xargs -0 grep -niF -f <private terms>` prints nothing, and the commit messages are clean too;
  - the brief's absolute-path grep (home directories, mounted Windows drives, macOS temp, nvm install directories) finds nothing in the new files or the messages;
  - neutral values only (`example.com`).

## Board run (Task 2): done 2026-12-09

The board ran the cases from `18-RC-real-clients.md` on its machine; the CTO prepared the checkout (self-check 72/72), scored each case from the server's run log and recorded the results (section 9 of the runbook). Task 2's verify counts 4.

| Case | Client | Protocol | Result |
|---|---|---|---|
| RC-1 | Claude Code 2.1.337, M-B | 2026-07-28 | **PASS** |
| RC-2 | Claude Desktop (Windows, server in WSL), M-B, `--private-socket` | 2025-11-25 | **PASS** |
| RC-3 | Claude Code 2.1.337, `--mrtr`, one Accept | 2026-07-28 | **PASS** |
| RC-4 | stale Phase 17 list | — | **WAIVED** (board, D-18-50) |

In every passing case: staging ran once under a declared plan; prod was held by `deploy.prod`, approved with `mcpack-approve` by `release-manager` (static, not a self-approval) and run once by MCPack on approval; the agent's check-back (or the MRTR retry) got the stored result; no third run; `send_email` counted 2 recipients from `to`.

### Findings (fix items or decisions before 18-21 unless noted)

1. **Fractional-millisecond timestamps (bug).** `createGateClock` (`src/state/memory-store.ts`) adds `performance.now()` elapsed time without rounding, so `expiresAt` and record timestamps carry fractions (`1796783316489.1995`). `mcpack-approve` then prints the raw number, and signed statements and evidence carry non-integer times. Fix: whole milliseconds (floor), plus a test. Before 18-21.
2. **Gate clock runs ahead of real time on this host.** The gate's time is the larger of the system clock and the last floor plus monotonic elapsed time (ADR-001, RT-20). On WSL2 the monotonic clock ran fast against the (correct) system clock in bursts (1.24× over one 15 s window, 1.00× later), so the gate's time drifted ahead: about 44 s after 8 minutes, 61 s after 10 minutes. It fails closed (plans and holds expire early), but the lead only grows, evidence times land in the future, and the "step is logged and reported as a metric" part of RT-20 is not visible. Decide before 18-21: at least the metric/log; possibly a bound on the lead.
3. **MRTR hides the hold from the model (17-20 finding 2, seen again).** In RC-3 the agent told the user prod "wasn't held" and that the hold path was not tested. Option for the board (later): a short line in the result of a call that ran after approval ("held for approval and approved before it ran").
4. **Claude Desktop runs two instances of one configured stdio server** (an older launcher and the `LocalMcpServerManager` pool that serves chats and Cowork/Code sessions). On one default approver socket the second instance cannot start, and with per-process memory stores each instance has its own holds. Phase 19 requirement: a shared durable store and the listener's duty lock across copies (ADR-004 decision 10); until then a stdio deployment with an approver listener should expect this. The RC server works around it with `--private-socket`.
5. **Runbook usability.** A placeholder `<hold_id>` pasted into bash is read as a redirection; the first approve attempt failed harmlessly. Future runbooks give commands with the real values filled in, or use a variable.
6. **This Desktop build keeps its config in `%LOCALAPPDATA%\Claude-Data\<package>\claude_desktop_config.json`**, not `%APPDATA%\Claude`; Settings → Developer → Edit config opens the right file.
