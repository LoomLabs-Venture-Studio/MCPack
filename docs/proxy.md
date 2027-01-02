# Proxy mode (v2.0)

Proxy mode puts MCPack in front of MCP servers you start as a command, or reach by URL ([remote tool servers](#a-remote-tool-server)): a server written in another language, one you installed from a registry, or any server you don't want to change. One gate takes up to 64 of them, and [your own tools](#several-tool-servers-and-your-own-tools) beside them. A command MCPack starts as a child process, speaking MCP with it over its stdin and stdout; it lists the tools once at startup, and serves them to your agents through the same gate as build and wrap mode: verified callers, roles, `search_tools`, `call_tool` and, with a rulebook, plans and holds.

| Mode | Entry point | Your tools come from |
|---|---|---|
| Build | `createMCPackServer(config)` | Handlers you write in `config.tools` |
| Wrap | `mcpack(server, config)` | An SDK 2.x `Server` or `McpServer` in your own process |
| Proxy | `createMCPackProxy(config)` | 1 to 64 servers that MCPack starts as a command or reaches by URL (`config.upstreams`), and handlers you write (`config.tools`) |

Wrap and proxy mode serve only the server's **tools**. Its resources, prompts, completions, logging and instructions are not passed on to your agents. When the server declares any of them (or sends instructions), MCPack says so once at startup, in one line on stderr that names them and repeats nothing the server wrote, for example `MCPack: upstream "tracker" also offers resources and instructions; MCPack serves only its tools.` (`the wrapped server` in wrap mode). No line means it declares none of these.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). A rulebook or a risk engine needs a manifest and a journal (see [With a rulebook](#with-a-rulebook)).

## Configuration

```ts
import { createMCPackProxy } from '@llvs/mcpack';

const { handle, serveStdio } = await createMCPackProxy({
  roles: {
    agent: { tools: ['tracker.list_issues', 'tracker.create_issue'] },  // <id>.<the server's own name>
    admin: '*',
  },
  defaultRole: 'agent',
  upstreams: [{
    id: 'tracker',            // stands in front of each of its tools' names; names it in evidence and refusals
    transport: 'stdio',       // required; a remote server is 'http' (below)
    command: 'node',          // run without a shell: looked up on PATH, or a path
    args: ['tracker-server.js'],
    env: ['TRACKER_REGION'],  // the NAMES of variables to copy from MCPack's environment
    secretFiles: { TRACKER_TOKEN: '/run/mcpack-keys/tracker-token' },  // a credential: name -> a file MCPack reads
    cwd: 'services/tracker',  // optional; default MCPack's own
  }],
});

await serveStdio();
```

- Every other `MCPackConfig` key works as in build and wrap mode: `roles`, `allowAll`, `defaultRole`, `identity`, `roleMapping`, `stdio`, `keys`, `manifest`, `journal`, `evidence`, `riskEngine`, `holdEvents` and the rest.
- `name` and `version` are what the gate calls itself. With one server and no tools of your own you can leave out both: the gate then has the name and version of that server.
- `tools` are your own tools, and optional ([below](#several-tool-servers-and-your-own-tools)). A server's tools come from its `tools/list`. There is no fallback list.
- It returns what the other modes return: `{ handle, serveStdio, createHttpListener, createApproverListener }`.

| Entry key | What it is |
|---|---|
| `id` | A lowercase letter, then up to 63 lowercase letters, digits, `-` or `_`. `local`, `wrap`, `prototype`, `constructor` and every ID that starts with `mcpack` are kept by MCPack and refused. It stands in front of each of the upstream's [tool names](#tool-names). Evidence records about those tools carry it as `upstream`. |
| `transport` | `'stdio'`. A [remote server](#a-remote-tool-server) is `'http'` and has other keys. |
| `command` | The program to run, without a shell. A name is looked up on `PATH`; otherwise give a path. |
| `args` | Optional. Strings, passed exactly as written: nothing is expanded or interpreted. |
| `env` | Optional. Names of variables to copy from MCPack's own environment (below). |
| `cwd` | Optional. The upstream's working directory; default MCPack's own. |
| `secretFiles` | Optional. Up to 16 variable names, each mapped to the absolute path of a file that holds the value (below). |

## Tool names

**An upstream's tool is named `<id>.<name>`:** the entry's `id`, a dot, and the name as the server lists it. `create_issue` of the upstream `tracker` is `tracker.create_issue`, and a tool that the server `files` calls `files.read` is `files.files.read`. You choose the `id`, so a server can't give a tool a name that catches a rule or a role meant for something else.

| Who | Sees |
|---|---|
| The agent (`search_tools`, `call_tool`, a direct call, the text of a failed call), roles, the rulebook, plans, holds and what an approver signs, evidence, sessions, a risk engine, analytics, operator lines | `tracker.create_issue` |
| The server itself; a manifest's pin, beside its `upstream` | `create_issue` |

- **A call by the name without the ID** gets `Unknown tool: create_issue`, as any unknown name does.
- **A rulebook that has the name without the ID** refuses the start, and the refusal says which name to write. **A role isn't refused for it:** a role that lists `create_issue` starts and doesn't get the tool. The start says so in one line, with the name to write.
- **Which names a server's tools may have.** At most 128 bytes in UTF-8 with the ID and the dot in front; no `*`; no invisible, control or BiDi character, and no space but the ordinary one; no lone surrogate; not the name of an `Object.prototype` member, such as `constructor`. One tool that breaks this refuses the start, and `mcpack manifest pins` refuses the same names. `search_tools`, `declare_intent` and `call_tool` are fine: with the ID in front they collide with nothing.
- **Search** splits a name at its dots, so an agent finds a tool by its server's ID too. If several tools do similar things, tell the agent to name the server.

## Several tool servers, and your own tools

One gate can stand in front of all your tools. Your agents have one place to search and call. One rulebook, one list of approvals and one record cover everything, so a rule can say: after an agent has read customer data in one server, sending mail through another needs a person's OK.

```js
import { createMCPackProxy } from '@llvs/mcpack';

const { serveStdio } = await createMCPackProxy({
  name: 'team-tools',   // what the gate calls itself; needed as soon as there is more than one source
  version: '1.0.0',
  upstreams: [
    { id: 'files', transport: 'stdio', command: '/opt/files/server', env: ['FILES_ROOT'] },
    {
      id: 'billing',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      secretHeaders: { Authorization: { scheme: 'Bearer', file: '/home/me/.config/mcpack/billing-token' } },
    },
  ],
  tools: [{
    name: 'note',
    description: 'Keep a note for the team',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    handler: async ({ text }, { principal }) => `Noted for ${principal.subject}: ${text}`,
  }],
  roles: {
    agent: { tools: ['files.*', 'billing.lookup_invoice', 'note'] }, // files.*: every tool of the server "files"
    admin: '*',         // every tool of every server, and every tool of your own
  },
  defaultRole: 'agent',
});

await serveStdio();
```

- **`upstreams`** holds 1 to 64 servers, local and remote ones in any order, each with an `id` of its own. For your own tools alone, use `createMCPackServer`.
- **`tools`** are your own, written as for `createMCPackServer`. Their names have **no dot**: a dot refuses the start. So a name alone says where a tool comes from.
- **`'<id>.*'` in a role** means every tool that the server `<id>` listed at startup. It is replaced by those names at startup, so it grants what listing them would: a tool the server adds appears at the next start, and a rulebook still needs an entry for each tool. Only that exact form works: `local.*`, `fi*` or an ID you didn't configure refuse the start.
- **`'*'` in a role** means every tool of every server and every tool of your own. It grows with each one you add. To give a role less, list the names.
- **A name that nobody has** in a role refuses nothing. The start says so once for each role: `MCPack: role "agent" lists names that no tool has: "read" (write "files.read"), "nope".`
- **Two accounts on one server** are two entries with the same address, for example `github-work` and `github-home`. Each has its own credential and its own approvals.
- **The start.** MCPack checks the configuration and your own tools, reads every credential file, and then starts all servers at the same time. If one can't be used, the gate doesn't start: it stops the others, and names every server that failed and why.
- **Search.** If several servers do similar things, tell your agents to name the server when they search: `billing refund` puts that server's tool first.

**A runnable example** with a server the gate starts, a server over HTTPS on this machine and a tool of your own is in [`examples/gateway`](https://github.com/LoomLabs-Venture-Studio/MCPack/tree/main/examples/gateway): `npm ci && npm run build && npm run example:gateway`. No credential and no network. **This run is in watch mode: it forwards the email sent after customer data was read and records that enforce mode would have held it, naming the rule; the manifest gives that rule's approval to `finance`.** Nothing is held or approved. A real hold and approval need a gate that runs as another OS user ([enforce mode](enforce-mode.md)); the `separate-user` CI job runs them.

**Your own tools follow the rules of build mode, the servers' tools those of proxy mode,** side by side in one gate:

| | Your own tool | A server's tool |
|---|---|---|
| Runs | In the gate's process, trusted like the gate | In the server |
| Is given | The arguments and [the handler's context](contracts.md#45-the-callers-_meta-public-stable): who calls, the role, `signal`, `meta`, `reportProgress` | The arguments and `_meta`, never who calls |
| A call without `arguments`, in watch mode | Gets `{}` | Gets none either |
| An answer after its handler timeout | Still counts | Is dropped; the call stays uncertain |
| Counts as an answer | What the handler returns, and any error it throws but the gate's own abort (`signal.reason`) | What the server sends, its errors included. A lost connection or a cancelled call is no answer. |
| In evidence, `upstream` | Absent | The server's `id` |
| Its pin in the manifest | Under `local` | Under the server's `id` |

**A handler of your own that computes without a pause stops the whole gate.** A server's call can then pass its handler timeout and stay uncertain, though the server answered. Put long computing in a worker, or in a server of its own.

### What ends waiting approvals and plans

**Decide everything that waits before you add a server, also when you go from one server to two.** This surprises people: the approvals you have don't name the new server, and still nobody can use them. Every new tool needs an entry in the rulebook, so the rulebook changes, and nothing that was made under the old one can be used while the new one is in force. An approval that somebody tries to give then is refused for good, and the agent has to ask again.

Otherwise, an approval or a plan belongs to the tool servers of the tools it names:

| You | What waits |
|---|---|
| change one server's password, address or command | What names that server ends, at the next start. That includes a plan over several servers, with the calls that wait under it. The rest stays. |
| add a server, or a tool of your own | Nothing ends, but **with a rulebook nothing that waits can be used while the rulebook is different** (above). |
| remove or rename a server | What names that server ends. With a rulebook, it has changed too, so the rest can't be used either. |
| remove a tool of your own | What names that tool ends at the next start. With a rulebook, the rest can't be used while the rulebook is different. |
| go back to the same rulebook | What still waits can be used again, until it expires. A call that somebody tried to approve in the meantime can't: that approval was refused for good. |
| change your own code or its account | **Nothing ends:** MCPack can't see which account your code uses. Deny what waits for that tool yourself. |

So decide what is waiting before any change to the list of servers, and settle dead letters before you remove a server or a tool of your own. The start says how many approvals and plans it ended, and how many can't be used while this rulebook is in force. Never give the `id` of an old server to another one: whoever settles the new server's calls could read the old one's. With a journal, each of these changes needs a higher `deployment.generation`.

### When one server stops or breaks

- **It stops while the gate runs:** only its own tools stop. The other servers and your own tools go on. A server that MCPack started comes back only when you restart the gate ([no restart](#no-restart)); a remote one is used again once it can be reached.
- **It is down when the gate starts:** the gate doesn't start, and says which one it was.
- **It gives answers that can't be checked,** if you use a [detector](sessions.md): the person's whole session is marked for up to 48 hours, and a rule on `unscreened` then acts on every server's tools. Put `unscreened` in `hold.when` rather than in `denyIf`, so that a person can still let a call through.
- **Memory.** One message may have up to 10 MiB, and nothing limits the sum. In a test, 19 answers of 9.5 MiB at the same time took the gate to 1,080 MiB. More servers make that more likely, so give the gate room.

### What one server can learn about another

1. **As long as no server that MCPack starts is hostile,** a server learns no other server's credential from MCPack: each credential goes only to its own server.
2. A server that MCPack starts gets only `PATH`, the variables you name and its own secrets. That protects against accidents, not against a hostile server.
3. MCPack promises nothing more about a server it starts: it [runs as the gate's own user](#how-the-upstream-runs). Give one that you don't trust like the gate [its own user](enforce-mode.md#the-tool-server-as-its-own-user), or use its HTTPS address.

### With a rulebook, and in enforce mode

- **The rulebook and the roles** use the full names: `files.read`, `billing.lookup_invoice`, `note`. This rulebook part holds a mail once the person's agents have read an invoice, though the two tools are in different places:

  ```js
  tools: {
    'billing.lookup_invoice': { needsPlan: false, sideEffects: 'none', dataClasses: ['customer'] },
    send_mail: {
      needsPlan: false,
      effect: 'sends an email',
      hold: { approverRole: 'finance', when: [{ id: 'after_customer_data', session: 'reached', dataClass: 'customer' }] },
    },
  }
  ```

- **The manifest** pins every tool of every source in one `tools` list: run [`mcpack manifest pins`](manifest.md#generating-the-pins) once for each server, and `manifestToolPins(tools, 'local')` for your own.
- **`config.enforce`:** `upstreamCode` names the code of every server that MCPack starts, and one `stdioServersTrustedAsGate: true` confirms them all. Each remote server has its own login test. Your own tools are the gate's code, which the launcher check covers.

## An upstream's credentials: `secretFiles`

This is about a stdio tool server, which runs as the gate's own user ([what it can read](#how-the-upstream-runs)). For a remote one, see [the credential file](#the-credential-file).

A credential belongs in a file, not in MCPack's environment. `secretFiles: { TRACKER_TOKEN: '/run/mcpack-keys/tracker-token' }` makes the gate read that file once, after the startup check and before the upstream starts, in both modes, and give the value to the upstream's environment as `TRACKER_TOKEN`: not to MCPack's own environment, not to an argument.

The file is read as the key file is: opened without following a link, a regular file this user owns, with no group or other access; at most 4,096 bytes of UTF-8 without a NUL; one trailing `\n` or `\r\n` is removed and any other line break is refused. An empty file is an empty value. POSIX only. A file that fails stops startup with

```
MCPack: upstream "tracker": secret file for TRACKER_TOKEN (/run/mcpack-keys/tracker-token) is readable or writable by group or others (mode 644); see docs/proxy.md.
```

The reasons are `is a symbolic link`, `is not a regular file`, `is readable or writable by group or others (mode <octal>)`, `is not owned by the user running MCPack`, `is over 4,096 bytes`, `holds a NUL or a line break`, `isn't UTF-8` and `can't be read (<code>)`; in enforce mode, where the file must be [in memory](enforce-mode.md#keys-at-rest), also `is on a disk in plain text: keep it only in memory`, `may be on a disk: MCPack can't tell on this system whether a file is in memory` and `may be on a disk: MCPack was refused permission to ask whether a file is in memory`. A name on the launch-sensitive list (`PATH`, `HOME`, `NODE_*`, `LD_*` and the rest, in [enforce mode](enforce-mode.md#launch-sensitive-names)) is refused before any file is read: `MCPack: upstream "tracker": secretFiles can't set NODE_OPTIONS, a launch-sensitive variable; see docs/enforce-mode.md.` A name may not be in both `secretFiles` and `env`. Rotating a credential is a new configuration generation: the configuration's fingerprint includes each file's keyed digest.

**What MCPack trusts about an upstream.** Starting the upstream and asking it to `initialize` and list its tools happen before MCPack can judge what it serves, and with its credentials. In enforce mode MCPack assumes they have no side effect on anything outside the upstream, and can't check that. The gate's own user is the boundary: give a stdio server you don't trust like the gate [its own user](enforce-mode.md#the-tool-server-as-its-own-user). How an enforce-mode gate judges what the upstream runs is in [enforce mode](enforce-mode.md#a-proxy-upstreams-launch).

## The environment: name variables, never values

The upstream gets **`PATH` plus exactly the variables you name in `env`**, copied from MCPack's own environment. Nothing else is inherited: not `HOME`, `USER`, `SHELL`, `TERM` or `LOGNAME`, unless you list them. So a secret in MCPack's environment reaches the upstream only if you name it.

- A listed name that isn't set is skipped. `PATH` is skipped when MCPack has none.
- Names match `[A-Z_][A-Z0-9_]*`. An entry written as `NAME=value` is refused, and no refusal repeats an entry, a command, an argument or a directory, because any of them may carry a secret.
- **Lowercase names can't be listed** in this release (for example `http_proxy` or `no_proxy`).

## How the upstream runs

> A stdio tool server runs as the gate's own OS user. It can read the gate's deployment keys, and read and change its journal. In enforce mode MCPack checks that its code belongs to root, so an agent can't replace it. It doesn't contain a tool server that is malicious, or that an agent can trick into reading or writing files. For that, run the server as its own user and give MCPack its URL ([how](enforce-mode.md#the-tool-server-as-its-own-user)).

So enforce mode starts a tool server only when you confirm that you trust it like MCPack itself: `stdioServersTrustedAsGate: true` in [`config.enforce.declaration`](enforce-mode.md#what-the-check-proves-and-what-it-doesnt). In watch mode MCPack says it at each start, once for each such server:

```
MCPack: this gate starts tool server "tracker" as the gate's own user: it could read every key and credential, approve calls and change the record.
```

In both modes the start is [on the record](evidence.md#who-confirmed-what) when the gate has a journal.

- **No shell.** The command starts with `shell: false`, so quoting, globs, `$VARS` and `&&` mean nothing.
- **stderr is inherited.** The upstream's logs appear wherever MCPack's stderr goes; its stdout carries only MCP. There is no option to change this in this release.
- **Startup.** With several servers, all start at the same time. MCPack runs the 2025-era `initialize` handshake (no protocol probe first, so servers that exit on an unexpected first request still start), then reads the tool list page by page and freezes it. A list whose pages repeat a cursor, that names one tool twice (also on a later page), or that goes past 1,000 pages, refuses the start. Tools the upstream adds later are refused, and `notifications/tools/list_changed` is ignored, as in wrap mode. An upstream that serves only protocol 2026-07-28 is refused at the handshake. An upstream that never answers `initialize` holds startup for up to 60 s (the SDK's request timeout).
- **Calls.** The upstream receives the gate's copy of the arguments (the validated canonical form for a tool with a rulebook entry in enforce mode; the arguments as sent in [watch mode](watch-mode.md#what-a-watch-call-forwards)) and never the caller's token. Its `_meta` is the caller's by rule: in enforce mode only a valid `traceparent` and `tracestate` and the keys the tool's rulebook entry allow-lists, in watch mode the caller's keys as sent ([the rules](watch-mode.md#_meta-in-watch)); MCPack's own keys are always stripped from the caller's. Runs MCPack starts itself carry only `mcpack/idempotency-key` and `mcpack/execution-id`.
- **A handler timeout.** In enforce mode a tool with a rulebook entry has `handlerTimeoutMs`, 30 s by default, and a tool without an entry has none. In [watch mode](watch-mode.md#what-a-watch-call-forwards) no call has a handler timeout, whatever is set. When a call passes its tool's `handlerTimeoutMs`, MCPack cancels the request upstream (`notifications/cancelled`) and ignores any answer that comes after the cancellation, as in wrap mode. The call's outcome stays unknown: it is recorded as uncertain, and a run on approval becomes a dead letter with error class `handler_timeout`, for an operator to settle. A caller's cancellation is passed on the same way: a call cancelled before the upstream answered is recorded as uncertain too (`quota.uncertain_error`), never as completed.
- **Messages** are newline-delimited JSON-RPC of at most 10 MiB each. A longer one stops the upstream. A line that isn't JSON-RPC is skipped.
- **Stopping.** A refusal after the upstream started stops it before `createMCPackProxy` rejects. `handle.destroy()` stops it too, as the last step of its shutdown ([Stopping a copy](journal.md#stopping-a-copy)): its stdin is closed, then `SIGTERM` after 2 s, then `SIGKILL` after 2 s more, so the shutdown can take up to `timeoutMs` + 4 s, whatever the number of servers. A server that MCPack may not signal, such as one that a command like `doas` runs as another user, is waited for 2 s more (`timeoutMs` + 6 s) and then left running: MCPack writes a line with its process ID, and you stop it yourself. It keeps MCPack's error stream open until then, so a supervisor that reads that stream through a pipe sees no end to it before. Only the upstream's own process is signalled: an upstream started through a wrapper that forks (a shell script, some launchers) can leave its child running. The same holds where `sudo` stays as the parent and the server ignores `SIGTERM`: `SIGKILL` ends only `sudo`, and the server keeps running as the other user. Start the server's real program directly.

A server that runs through an interpreter such as Python or Perl needs [a declared program](enforce-mode.md#declared-programs) in enforce mode.

## No restart

If the upstream exits after startup, MCPack doesn't restart it: its tools are unavailable until you restart the deployment. For a stdio deployment, that means reconnecting or restarting the client, so it starts MCPack and the upstream again. The operator reads one line on stderr:

```
MCPack: upstream "tracker" exited; its 12 tools are answered as not sent until a restart.
```

| When the call was made | The call |
|---|---|
| Before MCPack noticed that it went, and it gave no answer | **Unknown**: it may have run. A tool with side effects is recorded as uncertain (`quota.uncertain_error`), its usage reserved for an operator to release; one without as failed and released (`quota.failed_error`). A run on approval becomes a dead letter with error class `lost_reply`. |
| After MCPack has noticed that it went | **Never sent**: nothing is written to it. Recorded with `call.not_sent`, and the usage is given back, whatever the tool's side effects. The agent reads `Tool "tracker.create_issue" failed: its tool server has stopped, so nothing was sent to it. It is unavailable until the gate restarts; tell the operator.` |
| Approved after it went | **Never sent**, and the approval is used up. The agent reads `This call did not run: its tool server had stopped, so nothing was sent to it. The approval is used up. Ask again once the gate has been restarted.` |

**"Never sent" is certain.** MCPack says it only of a call it hadn't begun to write. A write that fails, for example because the upstream closed its input, leaves that call unknown. From then on the upstream counts as gone, even if it runs on, and the line says `no longer takes calls` in place of `exited`; calls already in progress can still be answered. An upstream that MCPack stops for a message over 10 MiB counts as gone too, and calls in progress then get no answer.

`handle.metrics().upstreams` has the upstream under its ID, with its `state` (`serving` or `exited`) and how many calls were `answered`, `notSent` and `unknown` ([contracts §13.1](contracts.md#131-handlemetrics-public-stable)).

## When the tool server or its credential changes

Waiting approvals and open plans are bound to the upstream they were made for. At the first start with another **`id`, command, argument, `cwd`, listed variable (its name or its value, and `PATH`) or secret value**, MCPack ends them before it serves anything, and says how many:

```
MCPack: ended 2 call holds, 1 plan: a tool server's ID, address or credential changed, or a tool of your own is gone (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.
```

- **What ends nothing:** an unchanged restart, a secret file at another path with the same content, a trailing line break added to one or removed.
- **Another `id`** ends what waits, also with the same command and secret. It renames every tool of the upstream too, so the rulebook and the roles need the new names. Decide what is waiting first, and settle dead letters: under another `id` nobody sees them.
- **Settle a server's [dead letters](approvals.md#dead-letters-and-the-override-role) before you remove it, too.** Without its tools in the rulebook nobody can. After another address or credential they can be settled, but no `ProofVerifier` is asked: "not done" needs the override role, and without an `overrideRole` in the rule only "done" can be recorded until you add one and start again.
- **Never give a used `id` to another server.** Its operators could then read the requests of the old server's dead letters.
- **Another rulebook** ends nothing, but what was made under the old one [can't be used while it differs](approvals.md#when-the-rulebook-changes). The start says how many.
- **Reordering the names in `env` counts as a change,** though the upstream gets the same variables: keep the order.
- **A new key for the same account ends them too,** and so does an upgrade that changes the command line: MCPack can't tell either from another account. Decide what is waiting first.
- **The change is noticed at startup only.** MCPack reads the files and variables once, and a start with other values needs a higher `deployment.generation`.
- **Holds and plans of an earlier development build,** which don't say which upstream they were made for, end once with `hold.legacy` and `plan.legacy`.

**What MCPack can't see.** An account changed behind the same command and secret; an account named in a file the upstream reads itself; and one chosen by the working directory when `cwd` isn't given. Such a change ends nothing: deny what is waiting yourself.

What approvers and agents see is in [approvals](approvals.md#when-the-tool-server-changes).

## A remote tool server

Instead of a command, an upstream can be an MCP server that you reach by an `https://` URL:

```ts
upstreams: [{ id: 'billing', transport: 'http', url: 'https://mcp.example.com/mcp', /* ... */ }]
```

MCPack doesn't start it, and everything behind the gate stays as it is: roles, plans, holds, evidence, tool pins, watch and enforce mode. **MCPack can't see what a remote server runs, or notice when it changes what a tool does.** Tool names, descriptions and input schemas are compared at startup and at each new session, not in between, and a changed output schema, title or annotation isn't noticed at all. With a stdio upstream you control the code on disk; with a remote server somebody else may.

### A watch example

Watch mode (no `enforce`) blocks nothing on risk. It is the way to try a server first:

```js
import { createMCPackProxy } from '@llvs/mcpack';

const { serveStdio } = await createMCPackProxy({
  roles: { agent: { tools: ['billing.lookup_invoice', 'billing.issue_refund'] } },
  defaultRole: 'agent',
  upstreams: [{
    id: 'billing',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: { 'X-Org-Id': 'acme' },
    secretHeaders: { Authorization: { scheme: 'Bearer', file: '/home/me/.config/mcpack/billing-token' } },
  }],
});

await serveStdio();
```

In watch mode the agent usually runs as the same user as the gate, so it can read the credential file.

### An enforce example

Set up the accounts, the private directory, the keys, the manifest and the launcher as in [enforce mode](enforce-mode.md#the-reference-layout). Then the gate is:

```js
import { readFileSync } from 'node:fs';
import { createMCPackProxy, fileKeyProvider } from '@llvs/mcpack';

const priv = '/srv/mcpack-gate/private';
const keys = '/run/mcpack-keys';  // in memory: enforce mode takes a key or credential from nowhere else
const { handle, serveStdio } = await createMCPackProxy({
  roles: { agent: { tools: ['billing.lookup_invoice', 'billing.issue_refund'] }, finance: { tools: [] } },
  defaultRole: 'agent',
  upstreams: [{
    id: 'billing',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    headers: { 'X-Org-Id': 'acme' },
    secretHeaders: { Authorization: { scheme: 'Bearer', file: `${keys}/billing-token` } },
  }],
  manifest: { file: `${priv}/manifest.json`, hash: readFileSync('/opt/mcpack-gate/manifest.sha384', 'utf8').trim() },
  keys: fileKeyProvider({ path: `${keys}/keys.json` }),
  journal: { dir: `${priv}/journal` },
  enforce: {
    launcher: {
      wrapper: '/usr/local/sbin/mcpack-gate-launcher',
      cwd: '/srv/mcpack-gate',
      command: ['/opt/mcpack-node/bin/node', '/opt/mcpack-gate/gate.mjs'],
      env: { PATH: '/opt/mcpack-node/bin:/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
    },
    declaration: {
      noAgentRunsAsGateUser: true,
      agentCannotBecomeGateUser: true,
      startedOnlyThroughLauncher: true,
      toolsCannotActAsGateUser: true,
      approvalsFromElsewhere: true,
      noSecretReadableFromDisk: true,
    },
  },
});

// The agent closing its side ends stdin; a client that stops waiting sends SIGTERM. Either way, shut down once and exit.
let stopping;
function stop() {
  stopping ??= handle.destroy().then(() => process.exit(0));
}
process.stdin.once('end', stop);
process.on('SIGTERM', stop);

await serveStdio();
```

No `upstreamCode` and no `stdioServersTrustedAsGate` is needed: MCPack starts no program. For a server on the gate's own machine, [run it as its own user](enforce-mode.md#the-tool-server-as-its-own-user). Enforce mode also tests at each start that the server refuses a missing and a wrong credential ([the login test](enforce-mode.md#the-login-test)). For the manifest's pins, write the manifest with `"tools": []`, then ask the server for them, as the gate's user (the credential file is that user's):

```sh
sudo -u mcpack-gate /opt/mcpack-node/bin/node /opt/mcpack-gate/node_modules/@llvs/mcpack/dist/bin/mcpack.js manifest pins --upstream billing --url https://mcp.example.com/mcp --header X-Org-Id=acme --bearer /run/mcpack-keys/billing-token
```

Review the tools, paste the printed array into `"tools"`, then [hash and pin](manifest.md#the-workflow) the manifest. Give `--url`, `--header`, `--secret-header` (or `--bearer`) and `--ca` the same values as the entry. The command sends the credential to the server and runs no login test ([pins from a URL](manifest.md#pins-from-a-url)). You can also start with `"tools": []` and paste the entries the first refusal prints.

### The entry

| Key | What it is |
|---|---|
| `id` | As a stdio upstream's: it stands in front of each of the server's [tool names](#tool-names), and names the server in evidence records, pins and refusals. |
| `transport` | `'http'`. |
| `url` | An `https://` URL, on this machine too, of at most 2,048 visible ASCII characters. It is written with `https://` and then the host, the host without percent-encoding. No user name, password or `#`. It isn't private: **never put a credential in it.** MCPack refuses common credential names in the query, and any name ending in `key`, `token`, `secret`, `password` or `signature` (letter case, `-`, `_` and `.` aside), but can't recognise an unusual name, or a credential in the path. |
| `headers` | Optional. Up to 16 request headers that aren't secret. A name that looks like a credential is refused: `key`, `apikey`, `accesskey`, `secretkey`, `privatekey`, `token`, `apitoken`, `accesstoken`, `authtoken`, `idtoken`, `refreshtoken`, `bearer`, `bearertoken`, `auth`, `authorization`, `secret`, `clientsecret`, `apisecret`, `password`, `passwd`, `pwd`, `pass`, `credential`, `credentials`, `sig`, `signature`, `jwt`, `pat`, `cookie`, `session` and `sessionid`, or a name with one of the endings in the `url` row (letter case, a leading `x-` or `x_`, and `-`, `_` and `.` aside). One MCPack or HTTP sets itself (`Host`, `Content-Type`, `Mcp-*`, `Proxy-*` and the like) too. In a header name `_` counts as `-`, here and in `secretHeaders`: `Content_Length` is refused as `Content-Length` is, and `X_Org` beside `X-Org` is one header given twice. |
| `secretHeaders` | Optional. Up to 8 headers, each `{ file, scheme? }`: MCPack sends the file's content, after the scheme and a space if given. A plain object only. POSIX only. |
| `caFile` | Optional. A PEM file of 1 to 16 CA certificates. **It replaces** Node's public list for this server. Owned by root or the gate's user (root's in enforce mode), not writable by group or others. |
| `idleTimeoutMs` | Optional. The longest silence while waiting for an answer: 1,000 to 3,600,000, default 300,000. A tool that works longer without sending anything needs more. |

**The connection.** TLS 1.2 or 1.3, with a fixed list of forward-secret ciphers, always verified, whatever the environment says. Each request is one POST on a connection of its own, sent at most once. That covers MCPack only: a retry inside the server's own infrastructure is out of its reach. A server that keeps sending bytes can hold a call that has no handler timeout open, since the silence timeout starts again with each one. No redirect is followed, no proxy is used, no cookie is kept, and nothing is retried. A server behind a load balancer that needs a cookie to find its session won't work, and a network that requires a proxy isn't supported (a company proxy that signs with its own CA works if `caFile` names that CA; it then sees the credential and every call). On Node 22.23.3 a certificate for the literal address `::1` is refused; use `127.0.0.1`.

Some hosted servers document a key in the address (`?…ApiKey=`). MCPack refuses that: send the key in the server's header with `secretHeaders`.

**The protocol versions** are 2025-06-18, 2025-03-26 and 2025-11-25. MCPack offers 2025-06-18 and takes any of the three as the answer, because some servers answer only 2025-11-25; a start with any other answer is refused. Each session goes by the version its own handshake settled, so a later one may have another of the three. MCPack treats calls the same at all of them.

**A server at 2025-11-25 may end its reply to a call early** and expect the client to come back for the rest. MCPack doesn't come back: it takes an answer only in the reply to the call itself. The call may have run, but MCPack can't know, so its outcome is [unknown](#what-happens-to-a-call): it is never sent again. An approved call of a tool with side effects waits for an operator as a dead letter; with `sideEffects: 'none'` its hold ends as failed. If the server does this to its tool list, the start is refused. A server that gives its whole answer in one reply isn't affected. If yours splits the answers to calls you need, ask its owner whether it can stop.

**A tool that needs a person to visit a page first** (the server's "URL elicitation" error) ends in an error: the agent gets the server's message but not the link, so that visit must be made outside MCPack.

**The limits of the trust.** There is no certificate pinning: a public certificate authority that issues a certificate for the server's host wrongly is trusted. `caFile` narrows that for a private server.

### The credential file

One file for each secret header, holding **only the credential**: its type (`Bearer`, `Token`) goes in `scheme`. Make it the gate user's, mode 600, not a link, in a directory nobody else can write (in enforce mode every directory above it is checked). Only the gate's user should be able to read it: in enforce mode that keeps the agent away from it. It is 8 to 4,096 bytes of printable ASCII without a space at either end; one trailing line break is removed. It is read once, at startup, so a new credential needs a restart. Use a random credential of at least 128 bits.

**Where it goes and where it doesn't.** MCPack adds it to a request only for the configured URL, after the server's certificate has been verified. It is in no error, line, metric, evidence record or journal entry, and the secret headers and the session ID are added too late for `NODE_DEBUG` to print. Whoever can set the gate's environment or command line can still record what it sends and receives (`--tls-keylog`, Node's debugging options, a debugger); enforce mode fixes both. A heap dump of the gate shows the credential, as it shows the deployment keys.

**When the server repeats it.** Every message from the server is searched for the exact value of each credential and of the session ID. **A session ID of fewer than 16 characters isn't searched for,** since it would match ordinary text. A reply that holds one is withheld whole, the agent is told not to call again, and one line says so. A server that does it in its handshake or tool list isn't used: the start is refused. **One place is treated differently for the session ID:** a message's own `_meta` (`result._meta`, or `params._meta` of what the server sends by itself), where some servers put it for the host's widgets. There MCPack removes each key whose name or value contains the ID, and uses the rest of the message; nothing is counted or printed for it. The cost: a host that draws that server's widgets doesn't get that key, so a widget that needs it may not work. The ID anywhere else, also in the `_meta` of a tool or of a part of the content, and a credential anywhere still withhold the whole reply. A message's own `_meta` that isn't an object (an array or a string) isn't looked into, so a reply with the ID in it is withheld. **The search finds only the exact value:** a server that encodes, splits or reverses it, prints it as a JSON number, or prints the decoded name and password of a `Basic` credential gets past it. Such a server has had the credential all along, but the agent then has it too.

### When the server or the credential changes

Waiting approvals and open plans are bound to the `id`, the URL, the plain headers, and each secret header's name, scheme and value. A start with any of them changed ends them before anything is served ([below](#when-the-tool-server-or-its-credential-changes)); a new key for the same account does too, so settle what is waiting first. The path of a credential file, the CA file and `idleTimeoutMs` end nothing. With a journal, every such change also needs a higher `deployment.generation`. To change a credential: write the new file, raise `deployment.generation`, update `config.manifest.hash`, restart. If the service accepts two credentials at once no call fails; if the old one is revoked first, running copies get HTTP 401. A gate without a journal or keys has none of these checks: two such copies can run with different credentials, and nothing notices.

### Sessions

MCPack holds one session for each copy of the gate, and every caller of the gate shares it, so **use servers whose actions depend only on each call's arguments and the credential**: a server that remembers a chosen workspace lets one caller's call change what another's does.

- A 404, or a 400, to a call on a session with an ID ends that session. That call is never sent again: its outcome is unknown. The next call opens a new session, at most once a second, and calls that arrive meanwhile wait for it. A 400 ends a session at most once a minute, since a server may send 400 for other reasons.
- The new session's tool list must match the one at startup. If it doesn't, every call is refused as never sent until a restart.
- A server that limits sessions for one credential sees one for each copy. A copy that stops sends one `DELETE`; one that crashes leaves its session until the server expires it. Each enforce start also makes the two login attempts, without the real credential.

### What happens to a call

| What happened | The call | The caller reads |
|---|---|---|
| Nothing was written to the server (down, bad certificate, no session) | **Not sent**: usage given back | `... nothing was sent ...` |
| The tool answered, errors included | Answered | The tool's result |
| Any other HTTP status (401, 429, 500, a redirect), a lost connection, a reply MCPack can't use | **Unknown**: it may have run. A tool with side effects stays uncertain for an operator | `... may have run ...` |

`handle.metrics().upstreams` counts them under the server's `id`: `answered`, `refused` (HTTP 400 to 499), `notSent`, `unknown`, `sessions` and `withheld`; its `state` is `serving`, `unreachable` or `changed` (other tools than at startup). A call the gate cancelled is `unknown` if it was sent and `notSent` if not. Each call in progress can take up to 10 MiB for its answer.

### Operator lines

On stderr. The first two lines belong to enforce mode and are printed at startup ([enforce mode](enforce-mode.md#a-remote-tool-server)). The rest appear in both modes, when the state changes, at most once a minute for each kind.

| Line | What it means, and what to do |
|---|---|
| `upstream "<id>" is a remote server: MCPack can't see what code it runs, ...` | A reminder. Nothing to do. |
| `upstream "<id>" didn't refuse a request ...: an agent that can reach it may be able to go around the gate.` | The server let in a login with no or a wrong credential. Fix the server, or make sure the agent can't reach it. |
| `upstream "<id>" can't be reached (<code>); calls are answered as not sent until it can.` | Name lookup, the connection or the 10 s limit failed. Check the server and the network. |
| `upstream "<id>" has a certificate MCPack doesn't trust (<code>); calls are answered as not sent.` | Expired, another name or an unknown CA. Fix the certificate, or name the private CA in `caFile`. |
| `upstream "<id>" now answers from this machine, where its login wasn't confirmed; ...` | The name now leads here. Check who changed it; restart if it is right, so the login test runs here. |
| `upstream "<id>" refuses MCPack's credential (HTTP <status>).` | Expired or revoked. Change it as above. Calls since then may have used up their limits. |
| `upstream "<id>" needs a credential (HTTP <status>): name it in secretHeaders and restart.` | As the line above, for an entry without `secretHeaders`. |
| `upstream "<id>" answers again.` | Follows a line that said it doesn't, when something sent after that failure is answered. |
| `upstream "<id>" ended the session (HTTP <status>); a new one is open.` | Normal for a server that expires sessions. |
| `upstream "<id>" could not open a new session (...); calls are answered as not sent until it can.` | As for the lines above, for the new session. |
| `upstream "<id>" now lists other tools than at startup; every call is refused until a restart. ...` | Review the server's tools and restart. With a manifest, `mcpack manifest pins --url` ([pins from a URL](manifest.md#pins-from-a-url)) prints the entries, and so does the refusal; paste them, raise `deployment.generation` and update `config.manifest.hash`. |
| `upstream "<id>" repeated MCPack's credential in a reply; the reply was withheld. ...` | Change the credential, and ask the server's owner to stop printing it. Also said when the reply held the session ID too. |
| `upstream "<id>" repeated MCPack's session ID in a reply; the reply was withheld. ...` | Ask the server's owner to stop printing it. The credential need not change. |

A remote server's own logs aren't on the gate's stderr.

### Startup refusals

A start that can't reach or verify the server, gets 401, 403 or a redirect, can't complete `initialize`, or can't read the whole tool list is refused with `MCPack: upstream "<id>" ...`, which names Node's error code or the HTTP status and never the URL, a header or the server's words. It all has 30 s. A refusal of the entry itself names the key, never the value.

## With a rulebook

Proxy mode keeps plans, holds and approvals in [the journal](journal.md), as build and wrap mode do. A deployment with a rulebook or a `riskEngine` needs `journal.dir`, the deployment keys and a [manifest](manifest.md): the rulebook goes in the manifest (an inline `config.rulebook` is refused, in watch and enforce mode), and the manifest pins the upstream's tools under its `id`. When an upstream upgrade changes a tool's input schema or description, startup stops with the entry to review and paste ([tool pins](manifest.md#tool-pins)). Without `journal.dir`:

```
MCPack: config.journal.dir is required when a rulebook or a risk engine is configured, in watch and enforce mode: quotas, holds and evidence are kept on disk.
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
| No `upstreams` | `MCPack: proxy mode needs config.upstreams, holding 1 to 64 upstreams: [{ id, transport: 'stdio', command }]. For your own tools alone, use createMCPackServer.` |
| Not an array | `MCPack: config.upstreams must be an array holding 1 to 64 upstreams, but it is …` |
| None | `MCPack: config.upstreams must hold 1 to 64 upstreams, but it is empty. For your own tools alone, use createMCPackServer.` |
| Too many | `MCPack: config.upstreams must hold 1 to 64 upstreams, but it holds 65.` |
| One `id` twice | `MCPack: config.upstreams[2].id is "…", which config.upstreams[0] has already: each tool server needs an ID of its own.` |
| No `name` or `version` with several servers, or with `tools` | `MCPack: config.name is required, a non-empty string: with several tool servers, or tools of your own, the gate needs a name and a version.` (or `config.version`) |
| Only one of the two, with one server | `MCPack: config.version is required, a non-empty string: config.name and config.version go together.` (or `config.name`) |
| Your own tool has a dot in its name | `MCPack: your own tool "…" has a dot in its name. In proxy mode only a tool server's tools have one, after the server's ID; rename the tool.` |
| Your own tools are wrong otherwise | Build mode's texts: `config.tools is empty`, a name twice, a reserved name or argument, no handler function. |
| Another transport | `MCPack: config.upstreams[0].transport must be 'stdio' or 'http', but it is …` |
| An unknown entry key | `MCPack: config.upstreams[0] has the unknown key "…"; it accepts "id", "transport", "command", "args", "env", "cwd", "secretFiles".` |
| A bad `id` | `MCPack: config.upstreams[0].id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".` |
| A kept `id` | `MCPack: config.upstreams[0].id can't be "…": MCPack keeps "local" and "wrap" for its own tool pins, "prototype" and "constructor" for JavaScript, and every ID that starts with "mcpack" for itself.` |
| A repeated cursor, one name twice, or more than 1,000 pages in the tool list | `MCPack: upstream "<id>": tools/list repeats a page cursor, so its list can't be read to the end.`, `… gives one tool name two different definitions.`, `… gives one tool name twice.` or `… has more than 1,000 pages.` |
| An empty `command` | `MCPack: config.upstreams[0].command must be a non-empty string without NUL characters.` |
| A bad `args` entry | `MCPack: config.upstreams[0].args[…] must be a string without NUL characters.` |
| A bad `env` entry | `MCPack: config.upstreams[0].env[…] is not a variable name: names match [A-Z_][A-Z0-9_]*. List the names of variables to copy from MCPack's environment, never their values.` |
| A bad `cwd` | `MCPack: config.upstreams[0].cwd must be a non-empty string without NUL characters when given.` |
| An unknown key | `MCPack: config has the unknown key "…"; it accepts …` |

After the upstream started (it is stopped before the promise rejects):

| Case | Refusal |
|---|---|
| It can't be started | `MCPack: upstream "<id>" could not be started (ENOENT).` (Node's error code only) |
| It exits, closes its output or answers with an error before the handshake completes | `MCPack: upstream "<id>" did not complete the MCP initialize handshake: it exited, closed its output or refused.` Its own reason, if any, is on its stderr. |
| It lists no tools | `MCPack: no tools found on upstream "<id>".` |
| A page of its tool list after the first fails | `MCPack: upstream "<id>": tools/list page <n> failed (JSON-RPC error <code>).`, or `(no usable answer)`. The server's words aren't repeated. |
| It exits, or takes no more messages, right after it has listed its tools | `MCPack: upstream "<id>" started, but stopped before the gate could serve.` |
| It lists a tool whose [name](#tool-names) no tool may have | `MCPack: upstream "<id>": tools[<n>].name …`, with the reason: `<n>` is the tool's place in the list, from 0. The name isn't printed. |
| The usual setup checks fail against its tools | The same `MCPack: …` texts as build and wrap mode: a tool schema declaring `plan_handle` or `hold_id`, roles, identity, the rulebook, the store guard, the keys. |

## Not in this release

- Starting without a tool server that is down, and restarting one server by itself.
- For a remote server: sign-in with a consent screen (OAuth), certificate pinning and a proxy.
- Signalling an upstream's whole process group.
- An explicit startup timeout, an option to separate the upstream's stderr, and upstreams that serve only protocol 2026-07-28.
- An upstream's answer after a handler timeout: a wrap or proxy call past its tool's handler timeout stays uncertain for an operator to settle, because the SDK cancels the request and drops any late answer. Your own tool's late answer counts.
