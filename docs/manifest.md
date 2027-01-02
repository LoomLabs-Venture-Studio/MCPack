# The deployment manifest (v2.0)

The manifest is one JSON file, reviewed like code, that says what your deployment is allowed to be: its rulebook, its identity and configuration generation, its evidence profile, the version of each piece of code it trusts to decide, and every tool it serves, pinned by digests of its input schema and description. Your configuration names the file **and its expected hash**, and the gate refuses to start on any other bytes.

That gives you two guarantees at startup:

- **Only the rulebook whose hash you pinned runs.** Raising `refund_payment`'s automatic cap in a file nobody reviewed changes the hash, and the gate refuses to start until the reviewed file and its hash are updated together.
- **A changed tool definition stops the start.** If a server you wrap or proxy changes a tool's input schema or description (a "rug pull" or tool-poisoning change), the gate refuses to start and prints the new entry for you to review and paste.

> **Status.** v2.0 is in progress and not on npm yet (`npm install @llvs/mcpack` installs 1.1.x). A deployment with a rulebook or a risk engine also needs [the journal](journal.md) (`journal.dir`) and the deployment keys.

## When you need one

| Deployment (enforce mode) | Manifest |
|---|---|
| With a rulebook, a risk engine, or both | **Required.** An inline `config.rulebook` is refused: the rulebook goes in the manifest. |
| Roles only (no rulebook, no risk engine) | Optional, unless the deployment has a journal, which needs one. With one, the gate still pins the tools you serve. |

`config.rulebook` and `config.manifest` together are refused: a sealed deployment's rulebook is the manifest's.

## Configuration

```ts
import { createMCPackServer, fileKeyProvider } from '@llvs/mcpack';

const server = await createMCPackServer({
  name: 'payments', version: '1.0.0', tools,
  keys: fileKeyProvider({ path: '/etc/mcpack/payments/keys.json' }),
  manifest: {
    file: '/etc/mcpack/payments/manifest.json',   // an absolute path
    hash: 'sha384:4b1d0c…e92a',                    // as `mcpack manifest hash` prints it (96 hex digits)
  },
  journal: { dir: '/var/lib/mcpack/payments' },    // required with a rulebook or a risk engine
  identity, roleMapping,
});
```

`manifest` works the same way in all three modes: `createMCPackServer` (build), `mcpack(server, config)` (wrap) and `createMCPackProxy(config)` (proxy).

## The format

```json
{
  "mcpackManifest": 1,
  "deployment": { "id": "payments-prod", "generation": 7 },
  "evidence": { "profile": "facts" },
  "hooks": { "roleMapping": "2026-12-01", "riskEngine": "rules-1.4" },
  "rulebook": { "version": 1, "planApproverRole": "finance-lead", "planCaps": {}, "tools": { "payments.refund_payment": { "needsPlan": true } } },
  "tools": [
    { "name": "list_invoices",  "upstream": "payments", "inputSchema": "sha384:1f0c…", "description": "sha384:9a2e…" },
    { "name": "refund_payment", "upstream": "payments", "inputSchema": "sha384:77ab…", "description": "sha384:c410…" }
  ]
}
```

Digests are shortened with `…` here; real ones are `sha384:` followed by 96 lowercase hex digits.

| Field | Rule |
|---|---|
| `mcpackManifest` | `1`. Required. |
| `deployment.id` | 1 to 64 letters, digits, `.`, `_` or `-`. Required. Names the deployment in checkpoints and in the default approver socket. |
| `deployment.generation` | A positive integer that only goes up. Required. **Raise it with every change to the manifest or the configuration**: copies of one deployment with the same generation must have the same configuration. |
| `evidence.profile` | `"minimal"`, `"facts"` or `"raw"`; `"facts"` when left out. What evidence records keep: `minimal` no facts, `facts` the rulebook's declared facts, `raw` facts and arguments. |
| `hooks` | A version (1 to 64 printable ASCII characters) for each hook you supply as code. See [Code hooks](#code-hooks). |
| `rulebook` | Exactly the rulebook you would have put in `config.rulebook`, or `null` without one (a risk engine alone, or roles only). Required. Validated at startup against the tools and roles, as before; a refusal names `manifest.rulebook…`. In `admission`, `openPlans` and `pendingHolds` (also under `perRole`) take 0 to 50 and default to 32; a larger value refuses startup. |
| `tools` | Every tool the deployment serves, exactly: no more, no fewer. Required. See [Tool pins](#tool-pins). |

Parsing is strict. The file is at most 4 MiB. Unknown keys are refused, and so is a key that appears twice in one object at any depth (also when spelled with escapes, such as `"\u0069d"` for `"id"`) and the names `__proto__`, `constructor` and `prototype` anywhere. Each refusal names the JSON path and the file:

```
MCPack: manifest.deployment.generation must be a positive integer, raised with every configuration change, but it is number 0 (in the manifest file "/etc/mcpack/payments/manifest.json").
```

### The hash

The manifest hash is `sha384:` followed by the lowercase hex SHA-384 of the file's canonical JSON (keys sorted, no whitespace). Reformatting the file or reordering its keys doesn't change it; changing any value does, including the order of `tools`.

The **policy hash** that plans, holds and evidence records carry stays the hash of the rulebook alone, so editing the tool list or the generation doesn't invalidate open plans. **Changing the tool server does:** in proxy mode, waiting approvals and open plans are bound to the `id`, command, arguments, variables and secrets of the tool servers whose tools they name, and end at the first start with another one ([proxy mode](proxy.md#when-the-tool-server-or-its-credential-changes)). Like every digest in MCPack it is `sha384:` and 96 lowercase hex digits; a deployment with a risk engine and no rulebook uses the hash of `null`.

## Tool pins

Each entry pins one tool by name and by where it comes from:

| Mode | `upstream` | The tools compared |
|---|---|---|
| Build | `"local"` | `config.tools` |
| Wrap | `"wrap"` | the wrapped server's `tools/list` at startup |
| Proxy | the upstream's `id`, for each tool server | that upstream's `tools/list` at startup |
| Proxy, your own tools beside the servers | `"local"` | `config.tools` |

- `name` is the tool's name **as its server lists it**. In proxy mode the rulebook, the roles and everything else use the full name, `<upstream>.<name>` ([tool names](proxy.md#tool-names)): the pin `refund_payment` under `payments` is the tool `payments.refund_payment`. Under `local` and `wrap` the two are the same. `mcpack manifest check` compares the rulebook with the pins by full name.
- `inputSchema` is the `sha384` of the canonical JSON of the tool's input schema **as its server declares it**, before MCPack adds `plan_handle` to the schema it shows agents. A tool without a schema pins the digest of `null`.
- `description` is the `sha384` of the description's UTF-8 bytes; a tool without one pins the digest of `""`.

You don't compute these by hand. Generate them (below), or let the gate print them.

### Generating the pins

**Proxy mode: `mcpack manifest pins`.** Run it once for each tool server, and put all the entries in one `tools` list, with those of your own tools (under `local`, from `manifestToolPins`, below). Give it the upstream's ID and, after `--`, the command that its entry in `config.upstreams` runs:

```
$ mcpack manifest pins --upstream payments --env PAYMENTS_TOKEN -- node /srv/payments/server.js
[
  {"name":"list_invoices","upstream":"payments","inputSchema":"sha384:1f0c…","description":"sha384:9a2e…"},
  {"name":"refund_payment","upstream":"payments","inputSchema":"sha384:77ab…","description":"sha384:c410…"}
]
```

It starts the command as proxy mode starts an upstream (no shell; `PATH` plus each `--env` variable, the names in your upstream's `env`), lists its tools over every page of `tools/list` by the same rules as startup, prints the `tools` array, and stops the command (stdin closed, then `SIGTERM` after 2 s, then `SIGKILL` after 2 s more; it returns once the command has exited, or 2 s after `SIGKILL` with a line that names a process it could not stop). The output is a JSON array sorted by name, one entry per line, ready to paste into `"tools"`; names outside printable ASCII are written as `\u` escapes, which the manifest reads back exactly. The command's own stderr is passed through as it is.

| Option | |
|---|---|
| `--upstream <id>` | Required. The upstream's `id`, which the entries are pinned under. |
| `--env NAME` | A variable the command gets from your environment, besides `PATH`. Repeat it for each; a name, never `NAME=value`. |
| `--timeout-ms N` | How long to wait for each answer: the handshake and each page of `tools/list`. Default 30,000; 1 to 600,000. |
| `--json` | Print `{ "upstream": "<id>", "tools": [...] }` instead. |

#### Pins from a URL

**Proxy mode with a [remote tool server](proxy.md#a-remote-tool-server).** Give the command the entry's values instead of a command line:

```
mcpack manifest pins --upstream <id> --url <https-url> [--bearer <file>] [--secret-header <Name>[:<scheme>]=<file>]... [--header <Name>=<value>]... [--ca <file>] [--timeout-ms N] [--json]
```

It reads the URL, the headers and the files by the same rules as the gate, connects the same way, opens a session, lists every page, ends the session and prints the same array as above. No tool is called and no login test runs. **It sends the credential to the server you name.** Run it as the gate's user: a credential file must belong to the user who reads it.

| Option | |
|---|---|
| `--url <https-url>` | The entry's `url`. |
| `--bearer <file>` | Short for `--secret-header Authorization:Bearer=<file>`. |
| `--secret-header <Name>[:<scheme>]=<file>` | A `secretHeaders` entry: the file's content, after the scheme and a space if given. An absolute path. Repeat it; at most 8, `--bearer` included. |
| `--header <Name>=<value>` | A `headers` entry. Repeat it; at most 16. |
| `--ca <file>` | The entry's `caFile`. |
| `--timeout-ms N` | The limit for the whole run, from the first connection to the last page. Default 30,000; 1 to 600,000. Each connection still has 10 s. |

`--url` can't be combined with `--tools`, `--env` or a command after `--`. A bad URL, header or option is a usage error (exit 2): it names the option and its number, never what you typed, and nothing is read or sent. A file that can't be read is refused with its path. Other refusals are startup's (in [proxy mode](proxy.md#a-remote-tool-server)) without the `MCPack: ` prefix, and never have the server's words. A server without tools prints `[]` and exits 0, but a gate refuses to start on it.

**Build and wrap mode, and your own tools in proxy mode: `manifestToolPins`.** The tools are in your code, so compute their pins there:

```ts
import { manifestToolPins } from '@llvs/mcpack';

// Your own tools: each one's inputSchema, as you pass it to createMCPackServer or createMCPackProxy.
const pins = manifestToolPins(tools, 'local');

// Wrap mode: the wrapped server's tools/list, gathered over every page (the SDK client
// does this when listTools() is called without a cursor).
const listed = (await client.listTools()).tools;
const wrapPins = manifestToolPins(listed, 'wrap');

console.log(JSON.stringify(pins, null, 2));
```

It is the computation startup uses, with the schema as the server declares it (JSON Schema, not a zod definition); the result is sorted by name and frozen, and other members of a tool are ignored. `mcpack manifest pins --tools <file> --upstream <local|wrap|id>` does the same for a JSON array of tools saved from `tools/list` (`{ name, description?, inputSchema? }`).

Both refuse a list a deployment couldn't start with, naming the tool by its position (`tools[3]`), never by its value: a name that is empty, over 128 bytes in UTF-8 (a server's with its ID and the dot in front), holds a lone surrogate or a `*`, is an `Object.prototype` member name (such as `constructor`), or is listed twice; under `local` and `wrap`, one of `search_tools`, `declare_intent` and `call_tool`; under a server's ID, one with an invisible, control or BiDi character; a description that isn't a string; a schema that isn't an object, isn't JSON (NaN or an infinity included) or holds a lone surrogate. `manifestToolPins` throws `MCPack: tools[3].name …`. A name with a dot is accepted for a pin under `local`, but a proxy gate refuses to start with such a tool of your own.

**Exit codes** of `manifest pins`:

| Code | Meaning |
|---|---|
| 0 | Printed |
| 2 | Usage error (two forms at once, no `--`, a repeated `--upstream`, a bad `--upstream`, `--env` or `--timeout-ms`, or a bad `--url`, header or header option) |
| 3 | Something can't be pinned: a refused tool (above), a `--tools` file that isn't JSON or isn't an array, or an upstream that answered `tools/list` with a JSON-RPC error or a malformed list. With `--url` also a repeated cursor, two definitions for one name, a list over its limits (one page's whole response body counts towards the 10 MiB), or a repeated credential |
| 4 | The command couldn't start or didn't answer within `--timeout-ms`, or the `--tools` file couldn't be read. With `--url`: a file that can't be read or trusted, or a connection, certificate, redirect, HTTP status or timeout problem (an HTTP status counts whatever the body says) |

Unlike startup, `manifest pins` never takes a failed first page of `tools/list` for an empty list. When the upstream answers with a JSON-RPC error, the refusal names the upstream, the page and the error's code, as the gate's start does, and never the upstream's words: `upstream "payments": tools/list page 2 failed (JSON-RPC error -32603).` What the command itself writes to its stderr goes straight to your terminal, unchanged, as in proxy mode.

### Pins from a refusal

The gate also prints every entry you need. Start with an empty list, `"tools": []`, and the refusal lists each served tool with the entry to paste:

```
MCPack: tool surface drift in 2 entries:
  tool "payments.list_invoices" from upstream "payments" isn't in the manifest. After review, add this manifest entry: {"name":"list_invoices","upstream":"payments","inputSchema":"sha384:1f0c…","description":"sha384:9a2e…"}
  tool "payments.refund_payment" from upstream "payments" isn't in the manifest. After review, add this manifest entry: {"name":"refund_payment","upstream":"payments","inputSchema":"sha384:77ab…","description":"sha384:c410…"}
```

### When a tool changes

After an upstream upgrade, a changed tool stops startup with both digests and the replacement entry:

```
MCPack: tool surface drift: tool "payments.refund_payment" from upstream "payments" has an input schema digest sha384:77ab… but the manifest pins sha384:1f0c…. After review, use this manifest entry: {"name":"refund_payment","upstream":"payments","inputSchema":"sha384:77ab…","description":"sha384:c410…"}
```

A tool the upstream no longer serves is reported with the entry to remove, and a new tool with the entry to add. Every drifted entry is listed in one message.

**Review before you paste.** The message tells you *that* a tool changed, not whether the change is safe. Look at the new schema and description (for example with `search_tools` against a test deployment, or in the upstream's release notes) before you accept them: a description that starts instructing the model, or a schema that gains an argument your rulebook doesn't constrain, is exactly what the pin is there to catch.

## Code hooks

Code can't be hashed, so the manifest names a version for each hook you supply as code. Change the version whenever the code's behaviour changes; the version goes into the configuration fingerprint that keeps copies of one deployment deciding the same way.

| `hooks` key | Required when |
|---|---|
| `roleMapping` | `config.roleMapping` is a function (rules written as data need no version) |
| `identityResolver` | `config.identity.resolver` is set |
| `personResolver` | any trusted issuer's `person` uses a `resolver` |
| `callerStatus` | `config.callerStatus` is set |
| `riskEngine` | `config.riskEngine` is set |

[Agents with their own identity](agent-identity.md) uses a `personResolver` to name the owner of each agent.

A missing one stops startup:

```
MCPack: config.roleMapping is code, so the manifest must name its version in hooks.roleMapping.
```

## Changing keys and the tool server

Both need a higher `deployment.generation`, and both can end waiting approvals and open plans. **Change them in two steps, the tool server first:** one start with the new tool server or credential, which ends what is waiting, each with its own evidence record; then one start with the new keys, keeping the old ones in each ring's `retired` list.

- **Keys first, or both at once,** and an approval made before a change of the principal key, or of a request key you no longer load, may end without its own record ([which key changes cost a record](journal.md#which-key-changes-cost-a-record)).
- **A new content key closes every waiting approval and open plan by itself,** with no record of their own unless the tool server changed at the same start. Decide what is waiting first.
- **Both at once, without the old content key,** and MCPack can't tell which approvals were made for another tool server: the content-key switch closes them all with no record of their own.

## The workflow

1. **Write the manifest.** Move your rulebook from `config.rulebook` into `"rulebook"`, set the deployment ID and generation, add a `hooks` version for each code hook, and fill `"tools"` with the entries [`mcpack manifest pins` or `manifestToolPins`](#generating-the-pins) give you, after reviewing the tools they pin (or start with `"tools": []` and take them from the refusal in step 4).
2. **Hash it:**
   ```
   $ mcpack manifest hash /etc/mcpack/payments/manifest.json
   sha384:4b1d0c…e92a
   ```
3. **Pin it:** set `config.manifest = { file, hash }` with that hash.
4. **Start.** With `"tools": []`, the gate prints the tool entries; review them, paste them into `"tools"`, and go back to step 2: the file changed, so its hash did.
5. **For every later change** (a rulebook edit, a hook version, an upstream upgrade): edit the file, raise `deployment.generation`, have it reviewed, then hash and pin again. Never update `config.manifest.hash` for a file nobody reviewed: the hash is what makes the review stick.

### Getting the hash

`mcpack manifest hash <file>` prints the hash, and `mcpack manifest check <file>` also checks the rulebook's structure and prints what the manifest declares (see [the `mcpack` command](journal.md#manifest-hash-and-manifest-check)). Both read the file exactly as the gate does.

A gate started with a hash that doesn't match prints the file's own hash in its refusal:

```
MCPack: the manifest's hash is sha384:4b1d0c…e92a but config.manifest.hash is sha384:000000…0000. If the change was reviewed, update config.manifest.hash.
```

This is the same message an unreviewed edit produces in production. Copy the hash only for a file you have reviewed.

## Refusals

Every startup refusal throws an `Error` whose text starts with `MCPack:`.

| Case | Text |
|---|---|
| Inline rulebook | `MCPack: config.rulebook is inline, but a gate needs a sealed rulebook, in watch and enforce mode: put it in the manifest and set config.manifest = { file, hash }. Run: mcpack manifest hash <file>.` |
| Risk engine without a manifest | `MCPack: config.riskEngine is set, but a gate needs a sealed manifest, in watch and enforce mode: …` |
| Rulebook in both places | `MCPack: config.rulebook and config.manifest are both set, but a sealed deployment's rulebook is the manifest's (manifest.rulebook). Remove config.rulebook.` |
| Hash mismatch | `MCPack: the manifest's hash is sha384:… but config.manifest.hash is sha384:…. If the change was reviewed, update config.manifest.hash.` |
| Tool drift | `MCPack: tool surface drift: …` with the entry to paste or remove (above) |
| Missing hook version | `MCPack: config.<hook> is code, so the manifest must name its version in hooks.<hook>.` |
| Bad `config.manifest` | `MCPack: config.manifest.file must be an absolute path, …`; `MCPack: config.manifest.hash must be the manifest's hash as mcpack manifest hash prints it …` |
| A pin that no gate can serve | `MCPack: manifest.tools[<n>].upstream can't be "…": …` for an ID MCPack keeps, or `MCPack: manifest.tools[<n>].name …` for a [name no tool may have](proxy.md#tool-names) |
| Unreadable or malformed file | `MCPack: the manifest file "…" can't be read (ENOENT).`, `… is larger than 4 MiB …`, `… isn't valid UTF-8.`, `… isn't valid JSON (…).`, or a JSON path as above |
