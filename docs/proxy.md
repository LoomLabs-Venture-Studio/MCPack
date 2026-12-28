# Proxy mode (v2.0)

Proxy mode puts MCPack in front of an MCP server you start as a command: a server written in another language, one you installed from a registry, or any server you don't want to change. MCPack starts it as a child process, speaks MCP with it over its stdin and stdout, lists its tools once at startup, and serves them to your agents through the same gate as build and wrap mode: verified callers, roles, `search_tools`, `call_tool` and, with a rulebook, plans and holds.

| Mode | Entry point | Your tools come from |
|---|---|---|
| Build | `createMCPackServer(config)` | Handlers you write in `config.tools` |
| Wrap | `mcpack(server, config)` | An SDK 2.x `Server` or `McpServer` in your own process |
| Proxy | `createMCPackProxy(config)` | A server MCPack starts as a command (`config.upstreams`) |

Wrap and proxy mode serve only the server's **tools**. Its resources, prompts, completions, logging and instructions are not passed on to your agents. When the server declares any of them (or sends instructions), MCPack says so once at startup, in one line on stderr that names them and repeats nothing the server wrote, for example `MCPack: upstream "tracker" also offers resources and instructions; MCPack serves only its tools.` (`the wrapped server` in wrap mode). No line means it declares none of these.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). Proxy mode serves exactly one stdio upstream in this release. A rulebook or a risk engine needs a manifest and a journal (see [With a rulebook](#with-a-rulebook)).

## Configuration

```ts
import { createMCPackProxy } from '@llvs/mcpack';

const { handle, serveStdio } = await createMCPackProxy({
  roles: {
    agent: { tools: ['list_issues', 'create_issue'] },
    admin: '*',
  },
  defaultRole: 'agent',
  upstreams: [{
    id: 'tracker',            // names the upstream in evidence records and refusals
    transport: 'stdio',       // required; the only transport in this release
    command: 'node',          // run without a shell: looked up on PATH, or a path
    args: ['tracker-server.js'],
    env: ['TRACKER_REGION'],  // the NAMES of variables to copy from MCPack's environment
    secretFiles: { TRACKER_TOKEN: '/srv/mcpack-gate/private/tracker-token' },  // a credential: name -> a file MCPack reads
    cwd: 'services/tracker',  // optional; default MCPack's own
  }],
});

await serveStdio();
```

- Every other `MCPackConfig` key works as in build and wrap mode: `roles`, `allowAll`, `defaultRole`, `identity`, `roleMapping`, `stdio`, `keys`, `manifest`, `journal`, `evidence`, `riskEngine`, `holdEvents` and the rest.
- `name`, `version` and `tools` are refused: the server's name and version come from the upstream's `initialize`, and its tools from its `tools/list`. There is no fallback tool list.
- It returns what the other modes return: `{ handle, serveStdio, createHttpListener, createApproverListener }`.

| Entry key | What it is |
|---|---|
| `id` | A lowercase letter, then up to 63 lowercase letters, digits, `-` or `_`. Evidence records about the upstream's tools carry it as `upstream`. |
| `transport` | `'stdio'`. Required, so an entry reads the same when HTTP upstreams arrive. |
| `command` | The program to run, without a shell. A name is looked up on `PATH`; otherwise give a path. |
| `args` | Optional. Strings, passed exactly as written: nothing is expanded or interpreted. |
| `env` | Optional. Names of variables to copy from MCPack's own environment (below). |
| `cwd` | Optional. The upstream's working directory; default MCPack's own. |
| `secretFiles` | Optional. Up to 16 variable names, each mapped to the absolute path of a file that holds the value (below). |

## An upstream's credentials: `secretFiles`

A credential belongs in a file, not in MCPack's environment. `secretFiles: { TRACKER_TOKEN: '/srv/mcpack-gate/private/tracker-token' }` makes the gate read that file once, after the startup check and before the upstream starts, in both modes, and give the value to the upstream's environment as `TRACKER_TOKEN`: not to MCPack's own environment, not to an argument.

The file is read as the key file is: opened without following a link, a regular file this user owns, with no group or other access; at most 4,096 bytes of UTF-8 without a NUL; one trailing `\n` or `\r\n` is removed and any other line break is refused. An empty file is an empty value. POSIX only. A file that fails stops startup with

```
MCPack: upstream "tracker": secret file for TRACKER_TOKEN (/srv/mcpack-gate/private/tracker-token) is readable or writable by group or others (mode 644); see docs/proxy.md.
```

The reasons are `is a symbolic link`, `is not a regular file`, `is readable or writable by group or others (mode <octal>)`, `is not owned by the user running MCPack`, `is over 4,096 bytes`, `holds a NUL or a line break`, `isn't UTF-8` and `can't be read (<code>)`. A name on the launch-sensitive list (`PATH`, `HOME`, `NODE_*`, `LD_*` and the rest, in [enforce mode](enforce-mode.md#launch-sensitive-names)) is refused before any file is read: `MCPack: upstream "tracker": secretFiles can't set NODE_OPTIONS, a launch-sensitive variable; see docs/enforce-mode.md.` A name may not be in both `secretFiles` and `env`. Rotating a credential is a new configuration generation: the configuration's fingerprint includes each file's keyed digest.

**What MCPack trusts about an upstream.** Starting the upstream and asking it to `initialize` and list its tools happen before MCPack can judge what it serves, and with its credentials. In enforce mode MCPack assumes they have no side effect on anything outside the upstream, and can't check that. The gate's own user is the boundary: upstreams of different trust belong behind different gates. How an enforce-mode gate judges what the upstream runs is in [enforce mode](enforce-mode.md#a-proxy-upstreams-launch).

## The environment: name variables, never values

The upstream gets **`PATH` plus exactly the variables you name in `env`**, copied from MCPack's own environment. Nothing else is inherited: not `HOME`, `USER`, `SHELL`, `TERM` or `LOGNAME`, unless you list them. So a secret in MCPack's environment reaches the upstream only if you name it.

- A listed name that isn't set is skipped. `PATH` is skipped when MCPack has none.
- Names match `[A-Z_][A-Z0-9_]*`. An entry written as `NAME=value` is refused, and no refusal repeats an entry, a command, an argument or a directory, because any of them may carry a secret.
- **Lowercase names can't be listed** in this release (for example `http_proxy` or `no_proxy`).

## How the upstream runs

- **No shell.** The command starts with `shell: false`, so quoting, globs, `$VARS` and `&&` mean nothing.
- **stderr is inherited.** The upstream's logs appear wherever MCPack's stderr goes; its stdout carries only MCP. There is no option to change this in this release.
- **Startup.** MCPack runs the 2025-era `initialize` handshake (no protocol probe first, so servers that exit on an unexpected first request still start), then reads the tool list page by page and freezes it. Tools the upstream adds later are refused, and `notifications/tools/list_changed` is ignored, as in wrap mode. An upstream that serves only protocol 2026-07-28 is refused at the handshake. An upstream that never answers `initialize` holds startup for up to 60 s (the SDK's request timeout).
- **Calls.** The upstream receives the gate's copy of the arguments (the validated canonical form for a tool with a rulebook entry in enforce mode; the arguments as sent in [watch mode](watch-mode.md#what-a-watch-call-forwards)) and never the caller's token. Its `_meta` is the caller's by rule: in enforce mode only a valid `traceparent` and `tracestate` and the keys the tool's rulebook entry allow-lists, in watch mode the caller's keys as sent ([the rules](watch-mode.md#_meta-in-watch)); MCPack's own keys are always stripped from the caller's. Runs MCPack starts itself carry only `mcpack/idempotency-key` and `mcpack/execution-id`.
- **A handler timeout.** When a call passes its tool's `handlerTimeoutMs`, MCPack cancels the request upstream (`notifications/cancelled`) and ignores any answer that comes after the cancellation, as in wrap mode. The call's outcome stays unknown: it is recorded as uncertain, and a run on approval becomes a dead letter with error class `handler_timeout`, for an operator to settle. A caller's cancellation is passed on the same way: a call cancelled before the upstream answered is recorded as uncertain too (`quota.uncertain_error`), never as completed.
- **Messages** are newline-delimited JSON-RPC of at most 10 MiB each. A longer one stops the upstream. A line that isn't JSON-RPC is skipped.
- **Stopping.** A refusal after the upstream started stops it before `createMCPackProxy` rejects. `handle.destroy()` stops it too, as the last step of its shutdown ([Stopping a copy](journal.md#stopping-a-copy)): its stdin is closed, then `SIGTERM` after 2 s, then `SIGKILL` after 2 s more, so the shutdown can take up to `timeoutMs` + 4 s. Only the upstream's own process is signalled: an upstream started through a wrapper that forks (a shell script, some launchers) can leave its child running. Start the server's real program directly.

## No restart

If the upstream exits after startup, MCPack doesn't restart it, and every call then fails until you restart the deployment. A call of a tool without a rulebook entry fails as `Tool "<name>" failed: …`. A call of a tool with one gets no answer: it is recorded as uncertain (`quota.uncertain_error`), its usage reserved for an operator to release, or as failed and released (`quota.failed_error`) for a tool without side effects. A run on approval that was going when the upstream exited becomes a dead letter with error class `lost_reply`. For a stdio deployment, that means reconnecting or restarting the client, so it starts MCPack and the upstream again.

## When the tool server or its credential changes

Waiting approvals and open plans are bound to the upstream they were made for. At the first start with another **command, argument, `cwd`, listed variable (its name or its value, and `PATH`) or secret value**, MCPack ends them before it serves anything, and says how many:

```
MCPack: ended 2 call holds, 1 plan: the tool server's address or credential changed (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.
```

- **What ends nothing:** an unchanged restart, a secret file at another path with the same content, a trailing line break added to one or removed, and another `id`.
- **Reordering the names in `env` counts as a change,** though the upstream gets the same variables: keep the order.
- **A new key for the same account ends them too,** and so does an upgrade that changes the command line: MCPack can't tell either from another account. Decide what is waiting first.
- **The change is noticed at startup only.** MCPack reads the files and variables once, and a start with other values needs a higher `deployment.generation`.
- **Holds and plans of an earlier development build,** which don't say which upstream they were made for, end once with `hold.legacy` and `plan.legacy`.

**What MCPack can't see.** An account changed behind the same command and secret; an account named in a file the upstream reads itself; and one chosen by the working directory when `cwd` isn't given. Such a change ends nothing: deny what is waiting yourself.

What approvers and agents see is in [approvals](approvals.md#when-the-tool-server-changes).

## With a rulebook

Proxy mode keeps plans, holds and approvals in [the journal](journal.md), as build and wrap mode do. A deployment with a rulebook or a `riskEngine` needs `journal.dir`, the deployment keys and a [manifest](manifest.md): the rulebook goes in the manifest (an inline `config.rulebook` is refused in enforce mode), and the manifest pins the upstream's tools under its `id`. When an upstream upgrade changes a tool's input schema or description, startup stops with the entry to review and paste ([tool pins](manifest.md#tool-pins)). Without `journal.dir`:

```
MCPack: config.journal.dir is required in enforce mode when a rulebook or a risk engine is configured: quotas, holds and evidence are kept on disk.
```

Without a rulebook or a risk engine, proxy mode serves roles, identity, `search_tools` and `call_tool` exactly as build and wrap mode do.

## Windows

- `env` gives a Windows upstream only `PATH` unless you list more. Many Windows programs need `SYSTEMROOT` (Node's own networking and crypto do), and often `TEMP`, `TMP`, `USERPROFILE` and `APPDATA`: list the ones your upstream needs.
- `.cmd` and `.bat` shims, such as `npx`, can't start without a shell (Node refuses them since CVE-2024-27980). Point `command` at `node.exe` and `args` at the server's script.
- Windows looks up variable names without regard to case, so `PATH` also finds `Path`.
- Proxy mode's environment tests run on Linux CI only. The approver listener (`createApproverListener`) is POSIX only in this release.

## Refusals

Checked before anything is started:

| Case | Refusal |
|---|---|
| No `upstreams` | `MCPack: proxy mode needs config.upstreams, holding exactly one upstream: [{ id, transport: 'stdio', command }].` |
| Not an array | `MCPack: config.upstreams must be an array holding exactly one upstream, but it is …` |
| None, or more than one | `MCPack: config.upstreams must hold exactly one upstream, but it is empty; several upstreams arrive in v2.x.` (or `holds N`) |
| `transport: 'http'` | `MCPack: HTTP upstreams arrive in a later release; use a stdio upstream.` |
| Another transport | `MCPack: config.upstreams[0].transport must be 'stdio', but it is …` |
| An unknown entry key | `MCPack: config.upstreams[0] has the unknown key "…"; it accepts "id", "transport", "command", "args", "env", "cwd", "secretFiles".` |
| A bad `id` | `MCPack: config.upstreams[0].id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".` |
| An empty `command` | `MCPack: config.upstreams[0].command must be a non-empty string without NUL characters.` |
| A bad `args` entry | `MCPack: config.upstreams[0].args[…] must be a string without NUL characters.` |
| A bad `env` entry | `MCPack: config.upstreams[0].env[…] is not a variable name: names match [A-Z_][A-Z0-9_]*. List the names of variables to copy from MCPack's environment, never their values.` |
| A bad `cwd` | `MCPack: config.upstreams[0].cwd must be a non-empty string without NUL characters when given.` |
| `name`, `version`, `tools` or another unknown key | `MCPack: config has the unknown key "…"; it accepts …` |

After the upstream started (it is stopped before the promise rejects):

| Case | Refusal |
|---|---|
| It can't be started | `MCPack: upstream "<id>" could not be started (ENOENT).` (Node's error code only) |
| It exits, closes its output or answers with an error before the handshake completes | `MCPack: upstream "<id>" did not complete the MCP initialize handshake: it exited, closed its output or refused.` Its own reason, if any, is on its stderr. |
| It lists no tools | `MCPack: no tools found on upstream "<id>".` |
| The usual setup checks fail against its tools | The same `MCPack: …` texts as build and wrap mode: reserved tool names, a tool schema declaring `plan_handle` or `hold_id`, roles, identity, the rulebook, the store guard, the keys. |

## Not in this release

- Several upstreams behind one MCPack (planned for v2.x), and HTTP upstreams.
- Restarting an upstream that exits; signalling its whole process group.
- An explicit startup timeout, an option to separate the upstream's stderr, and upstreams that serve only protocol 2026-07-28.
- An upstream's answer after a handler timeout: a wrap or proxy call past its tool's handler timeout stays uncertain for an operator to settle, because the SDK cancels the request and drops any late answer.
