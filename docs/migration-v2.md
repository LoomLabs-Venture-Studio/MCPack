# Migrating from 1.1 to 2.0

> **MCPack 2.0 is in progress and not released: `npm install @llvs/mcpack` still gives 1.1.1.**

This page is for code and configuration written for MCPack 1.1. It does not cover the parts that are new in 2.0, such as rulebooks, approvals, the journal and enforce mode: nothing on this page needs them.

2.0 is not a drop-in upgrade. It needs Node.js 22.13 and the MCP SDK 2.x, it is served through new functions, and it refuses some configurations that 1.1 accepted.

## When to stay on 1.1

Stay on 1.1.x for now if any of these is true:

- You run Node.js older than 22.13.
- Your server uses `@modelcontextprotocol/sdk` 1.x and you can't move it to the SDK 2.x packages yet.
- You use `@llvs/mcpack-embeddings`. Its published 1.1.0 accepts only `@llvs/mcpack` 1.x as a peer, so npm will not install it beside 2.0.

## Install

Node.js 22.13 or later. MCPack 2.0 takes the SDK 2.x packages as peers:

```sh
npm install @llvs/mcpack@2 @modelcontextprotocol/server
npm install @modelcontextprotocol/client   # wrap mode only
npm install @modelcontextprotocol/node     # HTTP serving only
```

`@modelcontextprotocol/sdk` 1.x is no longer a peer.

## Serving your server (build mode)

**Before (1.1):**

```ts
const { server, handle } = createMCPackServer(config);
await server.connect(new StdioServerTransport());
```

**After (2.0):** `createMCPackServer()` returns a promise, and there is no `server`. MCPack serves it:

```ts
const { handle, serveStdio } = await createMCPackServer(config);
await serveStdio();
```

**If you don't change it**, the old lines fail with:

<!-- message: old-build -->
```text
Cannot read properties of undefined (reading 'connect')
```

A refused configuration now rejects the promise instead of throwing. A `try` around a call that isn't awaited no longer catches it.

## Serving your server (wrap mode)

**Before (1.1):**

```ts
const handle = await mcpack(server, config);
await server.connect(new StdioServerTransport());
```

**After (2.0):** `server` is an SDK 2.x `Server` or `McpServer`. MCPack connects it to itself and serves your clients. Don't connect it yourself.

```ts
const { handle, serveStdio } = await mcpack(server, config);
await serveStdio();
```

**If you don't change it**, connecting the server fails with:

<!-- message: old-wrap-connect -->
```text
Use a separate Server instance per connection: this instance is already connected to a transport. To connect it to a new transport, call close() first.
```

and code that uses the returned value as the handle fails, for example at `handle.stats()`:

<!-- message: old-wrap-handle -->
```text
handle.stats is not a function
```

An SDK 1.x server is not supported. MCPack 2.0 does not detect one, so a server that seems to work is not a sign that it does.

What your wrapped server sees and returns also changes:

- Its handlers get no session ID and no auth information from the caller's connection. They get the request's `_meta` without MCPack's own keys and the protocol's reserved ones.
- MCPack removes some keys from a result's `_meta`, among them the protocol's reserved `io.modelcontextprotocol/*`. A client that reads those from your server no longer sees them.
- A listed, allowed tool with no `tools/call` handler answers `Tool "<name>" failed: Method not found` (1.1: `Unknown tool: <name>`).
- A result that isn't valid becomes `Tool "<name>" failed: the tool returned an invalid result`.
- If `mcpack()` rejects, your server is disconnected again, so you can fix the configuration and wrap it once more.

`name` and `version` come from the wrapped server. A wrap configuration that has them is refused:

<!-- message: wrap-name -->
```text
MCPack: config has the unknown key "name"; it accepts …
```

## HTTP

1.1 had no HTTP code: you connected the server to an SDK transport. 2.0 serves HTTP itself, and only to callers with a verified bearer token:

```ts
const { createHttpListener } = await createMCPackServer({
  ...config,
  identity: {
    issuers: [{ issuer, namespace: 'example', tenant: 'single', person: { claim: 'oid' } }],
    resources: { mcp: 'https://mcp.example.com/mcp' },
    verifier,                       // for example from @llvs/mcpack-oidc
  },
  roleMapping: [{ when: {}, role: 'advisor' }],
});
const listener = await createHttpListener({ allowedHosts: ['mcp.example.com'] });
listener.server.listen(3000);
```

`@llvs/mcpack-oidc` is new in 2.0 and, like 2.0, not released yet.

A 1.1 configuration with no `identity` and no `defaultRole` can't serve HTTP:

<!-- message: http-no-identity -->
```text
MCPack: HTTP serving needs identity.verifier and identity.resources.mcp.
```

With a `defaultRole` you get this text instead:

<!-- message: http-default-role -->
```text
MCPack: the static principal is not allowed over HTTP without explicit enablement (identity.allowStaticOverHttp: true). Over HTTP, callers present verified tokens (identity.verifier).
```

Don't follow its first sentence: setting the flag only changes the refusal to this one. HTTP needs `identity.verifier`.

<!-- message: http-static-flag -->
```text
MCPack: the static principal is never run over HTTP, in any mode, even with identity.allowStaticOverHttp: true. Configure identity.verifier so HTTP callers present verified tokens.
```

## Who the caller is on stdio

On stdio, `defaultRole` still says which role the caller has. In 1.1, `roles` without `defaultRole` started, and the caller saw no tools. In 2.0, `serveStdio()` refuses:

<!-- message: stdio-no-principal -->
```text
MCPack: stdio serving needs identity.static or defaultRole. Without a static principal, every stdio call would be refused.
```

## Roles and tools

### No roles now means nothing, not everything

In 1.1, leaving `roles` out let every session see every tool. 2.0 refuses to start:

<!-- message: no-roles -->
```text
MCPack: config.roles is missing, so no caller could see any tool. Define at least one role (a role whose tools are '*' sees every tool), or set allowAll: true to let every caller see every tool.
```

To keep the 1.1 behaviour, say so: `allowAll: true`. Don't set `allowAll` together with `roles`.

<!-- message: allow-all-and-roles -->
```text
MCPack: config.allowAll is true, but config.roles also defines roles, so which one applies is ambiguous. Remove allowAll to use the roles, or remove roles to let every caller see every tool.
```

### Role lists still work

A 1.1 list is converted at startup, with a warning:

<!-- message: v1-list-warning -->
```text
MCPack: 1 role(s) use the v1 list format; write { inherits, tools } instead. v1 lists are converted at startup.
```

The 2.0 form keeps inherited roles apart from tool names:

```ts
roles: {
  reader: { tools: ['get_deals'] },
  editor: { inherits: ['reader'], tools: ['update_deal_status'] },
  admin: '*',
}
```

In TypeScript, the type of one role changed: code that treats a role's entry as `string[] | '*'` no longer compiles.

### Role and tool setups that 2.0 refuses

1.1 accepted each of these, or only warned.

`defaultRole` names a role that isn't in `roles`:

<!-- message: unknown-default-role -->
```text
MCPack: the static principal's role "nobody" is not defined in config.roles. Define the role, or name one that exists.
```

`defaultRole` is empty:

<!-- message: empty-default-role -->
```text
MCPack: config.defaultRole must be a non-empty role name, but it is the string "".
```

A role is named after a built-in object property:

<!-- message: prototype-role -->
```text
MCPack: "constructor" is used as a role name, but it is the name of an Object.prototype member, which MCPack refuses. Rename the role.
```

Roles inherit from each other in a circle:

<!-- message: role-cycle -->
```text
MCPack: roles "p" -> "q" -> "p" form an inheritance cycle. Remove one of these inherits entries.
```

A role name is over 64 bytes:

<!-- message: long-role -->
```text
MCPack: role name "rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr" is 65 bytes long; role names are at most 64 bytes (UTF-8).
```

Two tools have the same name (1.1 kept the last one):

<!-- message: duplicate-tool -->
```text
MCPack: tool name "get_deals" appears more than once. Tool names must be unique.
```

A tool is named `search_tools`, `declare_intent` or `call_tool`, which MCPack uses:

<!-- message: reserved-tool -->
```text
MCPack: tool name "call_tool" is reserved by MCPack's standard tool surface. Rename the tool.
```

A tool declares an argument named `plan_handle` or `hold_id`, which MCPack uses:

<!-- message: reserved-argument -->
```text
MCPack: tool "get_deals" declares reserved argument "hold_id"; rename it.
```

A tool has no handler (1.1 failed on each call instead):

<!-- message: no-handler -->
```text
MCPack: tool "get_deals" has no handler function.
```

## Other configuration

A key MCPack doesn't know is refused; 1.1 ignored it. This catches misspellings:

<!-- message: unknown-key -->
```text
MCPack: config has the unknown key "defaultrole"; it accepts …
```

`session.ttl` must be a positive number (1.1 accepted `0`). The message doesn't name the setting:

<!-- message: bad-ttl -->
```text
MCPack: handle ttlMs must be a positive finite number
```

MCPack reads the configuration's own properties only. A configuration built as a class instance with getters is read as if those keys were missing, so the first missing one is refused:

<!-- message: class-config -->
```text
MCPack: config.name is required
```

A tool can still be a class instance. In TypeScript, its class must now declare an index signature:

```ts
class DealsTool implements MCPackToolDefinition {
  readonly [key: string]: unknown;
  // name, description, inputSchema, handler
}
```

`MCPackToolDefinition` is also no longer the SDK 1.x `Tool` type.

## Handlers

The context is now `{ toolName, principal, role, signal }`. **`sessionId` is gone**, and reading it gives `undefined` without an error (TypeScript refuses it). Key per-caller state on `ctx.principal.userKey` instead.

```ts
// Before (1.1)
handler: async (args, ctx) => cache.get(ctx.sessionId),
// After (2.0)
handler: async (args, ctx) => cache.get(ctx.principal.userKey),
```

## Clients and agents

- `tools/list` returns `search_tools`, `declare_intent` and `call_tool` (1.1: only `search_tools`). Reconnect or restart connected clients.
- `search_tools` refuses arguments it doesn't know (1.1 ignored them). The answer starts `search_tools: invalid arguments.`
- The response's `session_id` is gone. A `session_handle` is there instead, when a session is in use.
- `{ "loaded": true }` references come only under a session handle. A stdio connection has one by default. Over HTTP, a client asks with `session_handle: "new"` and passes the returned value back.

### Input that is now refused

Before anything parses a request, 2.0 refuses duplicate object keys, the keys `__proto__`, `constructor` and `prototype`, and nesting deeper than 64. A stdio message or HTTP body over 4 MiB is refused too. A client that sends one of these keys as an argument gets an error that starts:

<!-- message: forbidden-key -->
```text
Invalid Request: …
```

## Operating it

- **`destroy()` returns a promise.** Await `handle.destroy()` before the process exits.
- **Analytics counts differ.** A call that answers `isError: true` now counts as a call (1.1 did not count it). A refused call of an unknown tool shows a keyed hash (`hmac-sha384:…`), not the name.
- **A startup line.** Without a journal, MCPack says once, on stderr:

<!-- message: no-journal-line -->
```text
MCPack: no journal configured: decisions are not recorded.
```

- **Watch mode.** Without `config.enforce`, MCPack 2.0 runs in [watch mode](watch-mode.md). Your roles still block: an out-of-role call gets `Unknown tool: <name>`, as in 1.1. Watch mode matters once you add rules; see [enforce mode](enforce-mode.md).

## Going back to 1.1

Put back the 1.1 code **and configuration**, not just the package:

```sh
npm install @llvs/mcpack@1.1 @modelcontextprotocol/sdk@^1
```

1.1 ignores keys it doesn't know without saying so, `identity`, `roleMapping`, `enforce` and `rulebook` among them. A 2.0 configuration that it does accept can therefore give a caller more than 2.0 did. A role in the `{ inherits, tools }` form is refused:

```text
MCPack: role "viewer" must be '*' or an array of tool and role names, but it is an object.
```

1.1 does not read a 2.0 journal, so anything held for approval there will not run.

## Not covered here

- Everything new in 2.0: see the [documentation](docs.md), [approvals](approvals.md), [the manifest](manifest.md), [the journal](journal.md) and [proxy mode](proxy.md).
- If you wrote adapters or tools against a development build of 2.0, see the [adapter contracts](contracts.md) and the [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md).
- Known limits of 2.0 are listed in the CHANGELOG.
