# Changelog

All notable changes to `@llvs/mcpack` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased] — Upgrade notes (2.0.0 in progress)

MCPack 2.0 turns the library into a gate for MCP tool calls: it verifies who is calling, maps that caller to a role, and checks every call against the role. Discovery through `search_tools` stays the way in. This entry records the breaking changes and known limits of the first 2.0 phase (the SDK 2.x port and the identity foundation). Nothing here is published yet: `@llvs/mcpack` on npm is still 1.1.x, and the full v1 to v2 migration guide comes with the 2.0.0 release. Upgrading is not a drop-in change: 2.0 needs Node.js 22.13 and the SDK 2.x packages, serves through new functions, and denies by default.

### Security

- **Verified callers.** Over HTTP, every request needs a bearer token that `identity.verifier` (for example the new `@llvs/mcpack-oidc` package) verifies against `identity.issuers`, with exactly one audience equal to the endpoint's `identity.resources.mcp`. A missing or refused token gets HTTP 401 with a `WWW-Authenticate` challenge naming the endpoint's OAuth Protected Resource Metadata (RFC 9728). The caller's role comes from `roleMapping` applied to the verified caller, never from anything the client sends. On stdio the caller is the configured static principal (`identity.static`, or the `defaultRole` shorthand), and enforce mode never serves the static principal over HTTP.
- **`call_tool` parity.** `call_tool` runs a call through the same path as a direct `tools/call`: the same role check, the same opaque `Unknown tool: <name>` for out-of-role, unknown and late-registered names, and the same analytics event.
- **Role-resolution refusals.** Setup refuses configurations that 1.1 accepted or only warned about: a name used both as a role and as a tool, role or tool names that are `Object.prototype` members (such as `constructor`), an `inherits` entry that is not a role, inheritance cycles, role names over 64 bytes (UTF-8), duplicate tool names, and tool names MCPack reserves (`search_tools`, `declare_intent`, `call_tool`).
- **Ingress limits.** stdio messages are limited to 4 MiB (`config.stdio.maxMessageBytes`). HTTP bodies are limited to `maxBodyBytes` (default 4 MiB), requests and headers time out (30 s and 15 s by default), `Host` and `Origin` are checked against allowed hostnames, and JSON-RPC batches are refused. The `@llvs/mcpack-oidc` verifier refuses tokens over 16 KiB.
- `checkKeyForAlg` (and so `verifyJws`) now refuses RS256/PS256 keys larger than 8192 bits or whose public exponent is not odd with 3 ≤ e < 2^32, including keys passed in directly rather than loaded from a JWKS.
- **No token passthrough.** The bearer token never reaches a tool handler, a wrapped server or the analytics log. Handlers get the verified principal, never the token. In wrap mode MCPack forwards no auth info and no request `_meta` to your server, and arguments arrive as a copy. Session handles (`ses_…`) are bound to the principal that created them; transport session IDs are no longer used for anything.

**Upgrade notes: read before updating.**

- **Node.js 22.13 or later.** `engines.node` is `>=22.13.0` for every use. Stay on MCPack 1.1.x for older Node.
- **SDK 2.x peers.** `@modelcontextprotocol/server ^2.4.0` is required. `@modelcontextprotocol/node ^2.1.2` (HTTP serving) and `@modelcontextprotocol/client ^2.4.0` (wrap mode) are optional peers, loaded only when used, so a stdio build-mode server installs only `server`. `@modelcontextprotocol/sdk` 1.x is no longer a peer; stay on MCPack 1.1.x for SDK 1.x.
- **`createMCPackServer()` returns `{ handle, serveStdio, createHttpListener }`.** `server` is removed: each stdio connection and each HTTP request gets its own SDK server, built from one engine. Replace `const { server, handle } = createMCPackServer(config); await server.connect(transport);` with `const packed = await createMCPackServer(config); await packed.serveStdio();`, or `const listener = await packed.createHttpListener(); listener.server.listen(port);` for HTTP.
- **`createMCPackServer()` now returns a Promise.** It is async, like `mcpack()`: startup loads the deployment keys (`config.keys`) once before anything is served (D-18-28). Write `const packed = await createMCPackServer(config);`. A refused configuration now rejects the Promise instead of throwing, so `expect(() => createMCPackServer(c)).toThrow()` becomes `await expect(createMCPackServer(c)).rejects.toThrow()`.
- **`config.keys`: deployment keys.** The four deployment keys (`request`, `requestState`, `content`, `webhook`) can be given as config fields or as a `KeyProvider` (`fileKeyProvider(...)` or your own). Both entry points load them once at startup; a provider that throws, returns a bad key ring or does not resolve within 10 s rejects startup, and the refusal never repeats the provider's own error text. `keys` is optional until a rulebook is configured.
- **`mcpack(server, config)` returns the same shape** (a promise of `{ handle, serveStdio, createHttpListener }`, where 1.1 returned the handle). Wrap mode is now an in-process proxy: MCPack connects your server to its own in-memory transport and calls it through an SDK client. Do not connect your server to stdio or HTTP yourself; serve through the returned functions. It takes an SDK 2.x `Server` or `McpServer`. SDK 1.x servers are not supported (MCPack 1.1.x wraps those); they are not detected, so don't rely on one working. A value without `connect()` is refused.
- **`tools/list` returns `search_tools` and `call_tool`.** `call_tool` (`{ name, arguments }`) lets clients that only call listed tools reach the tools they found with `search_tools`. The caller's role-visible tools are not listed next to them in 2.0: measured on a 50-tool corpus, listing them saved little where roles are narrow and cost about 5,800 tokens where a role sees every tool. An opt-in listing setting may come later without a breaking change.
- **Default deny.** An omitted or empty `roles` is refused at setup unless you set `allowAll: true`, which lets every caller see every tool. `allowAll: true` together with a `roles` object is refused as ambiguous, and so is `roleMapping` with `allowAll`. Over HTTP, a verified caller that no `roleMapping` rule places gets no tools.
- **v2 role format.** A role is `{ inherits, tools }` (inherited role names kept apart from tool names), or `'*'`. v1 lists are still accepted and converted at startup with a deprecation warning. The exported `RoleConfig` type changed shape: each role entry is now `readonly string[] | '*' | { inherits?, tools }` (the type `RoleConfig[string]`), so code that reads a role's list directly (for example `config.roles.viewer.map(...)`) no longer compiles; check `Array.isArray` first or switch to `{ inherits, tools }`. The refusals are listed under Security and in the setup errors below.
- **`MCPackHandlerContext` is `{ toolName, principal, role, signal }`.** `sessionId` is removed, and the context never holds a token. Key per-caller state on the principal (for example `principal.userKey` or `principal.budgetKey`), not on a session. `signal` fires when the caller cancels.
- **`MCPackToolDefinition` no longer extends the SDK 1.x `Tool`.** It is a structural tool definition plus `handler(args, ctx)`, which may return a value or a promise. A build tool without a handler function is refused at setup (1.1 failed on each call).
- **`search_tools` changes.**
  - New arguments: `detail` (`'names'`, `'descriptions'` or `'full'`, the default), `tools` (re-fetch full schemas by name, instead of `query`) and `session_handle`.
  - Arguments are strict: unknown arguments, wrong types, an empty query, `limit: NaN`, and `tools` with a lighter `detail` get one fixed error (`search_tools: invalid arguments. …`) instead of defaults.
  - Schema elision is opt-in. `{ loaded: true }` references come back only under a session handle: pass `session_handle: 'new'`, then the `session_handle` from the response. Each stdio connection has an implicit session by default (`config.stdio.implicitSession: false` turns it off). `SearchToolResponse.session_id` is removed; the response carries `session_handle` only when a handle is in use. `SearchResult.loaded` is optional and `SearchResult.description` is new.
  - A direct tool call no longer marks a schema as loaded; only a full search under a handle does.
  - `handle.stats().sessions` counts live session handles.
- **`defaultRole` is only the stdio shorthand** for the static principal's role. It is refused together with `identity` (use `identity.static.role`), and an empty `defaultRole`, one that is not a configured role, or one named like an `Object.prototype` member is refused at setup (1.1 warned, or read an empty one as no role, and those callers saw no tools).
- **The static principal never runs over HTTP in enforce mode,** even with `identity.allowStaticOverHttp: true`. HTTP serving needs `identity.verifier` and `identity.resources.mcp`.
- **`mode: 'watch'` is refused:** watch-only mode is not available yet. Leave `mode` out or set `'enforce'`.
- **Stricter config validation.**
  - Unknown top-level config keys are refused, so a misspelled `stdio`, `session` or `index` no longer falls back to defaults silently. A 1.1 config carrying stray keys now fails to start.
  - Wrap configs refuse `name` and `version`; they come from the wrapped server.
  - A config that is not an object, and malformed tool definitions (in build mode, and in wrap mode's fallback `config.tools`), are refused with `MCPack: …` messages instead of raw `TypeError`s.
  - `session.ttl` is validated: `0`, negative numbers, `NaN`, `Infinity`, `null` and non-numbers are refused (1.1 accepted them; `0` expired every session at once and `NaN` never expired one).
  - `serveStdio({ input: null })` and `{ output: null }` are refused; only an omitted or `undefined` stream means the process's stdin or stdout. The options of `serveStdio` and `createHttpListener`, and `config.stdio`, refuse unknown keys.
  - Duplicate tool names are refused (1.1: the last definition won).
  - Config keys are read as the config object's own enumerable properties, once each. Inherited keys (including a polluted `Object.prototype`), getters on the prototype and non-enumerable keys are ignored, so a config built as a class instance must hold `tools`, `roles` and the other keys as own fields, not as prototype getters; otherwise setup fails as if the key were missing (for example `config.tools is empty`). Tool definitions are different: `name`, `description`, `inputSchema` and `handler` are still read through the prototype, so a class-instance tool keeps working.
- **A refused `mcpack()` releases your server.** 1.1 left your server's original handlers in place after a rejection; 2.0 disconnects it from MCPack again, so you can fix the configuration and wrap it once more. Nothing is served either way until you call `serveStdio()` or `createHttpListener()`.
- **Wrap-mode results and errors.**
  - A listed, allowed tool your server has no `tools/call` handler for now answers `Tool "<name>" failed: Method not found` (1.1: `Unknown tool: <name>`). Out-of-role and unknown names still get `Unknown tool: <name>`.
  - An invalid tool result, in either mode, becomes `Tool "<name>" failed: the tool returned an invalid result` (with `isError: true`) instead of the SDK's `-32602` validator output, which echoed the result's values.
  - MCPack sets no timeout on wrapped calls; the caller's own timeout governs, as in 1.1. When a caller cancels, the wrapped handler's abort signal fires.
  - A wrapped result with no `content` key is accepted (the SDK reads it as `content: []`) and its other keys pass through. Build mode turns a handler's return value into a result as 1.1.1 did: a string becomes one text block as is (not JSON-quoted), `null` or `undefined` an empty text block, an object with a `content` array is used as the result (and checked like any result), and any other value becomes the text of `JSON.stringify(value)`.
- **`structuredContent` is projected per protocol era.** In build mode a 2025-era client receives a non-object `structuredContent` wrapped as `{ result: … }`, and a 2026-07-28 client receives the raw value. In wrap mode a wrapped `McpServer` wraps it as `{ result: … }` for every client; a wrapped low-level `Server`'s own SDK refuses it, which gives the invalid-result error above. Object values are unchanged everywhere.
- **New exports:** `ToolDefinition`, `StdioServeOptions`, `HttpListenerOptions`, `MCPackHttpListener`, `IdentityConfig`, `TrustedIssuerConfig`, `StaticPrincipalConfig`, `RoleMappingRule`, `Principal`, `VerifiedToken`, `IdentityResolver`, `PersonResolver`, `RoleMapping`, `DelegationHop`, `CallToolArguments` and `GateMode`. `MCPackConfig` gains `allowAll`, `mode`, `identity`, `roleMapping` and `stdio`.
- **`@llvs/mcpack-oidc` (new, unreleased):** an OIDC/JWKS bearer-token verifier with no runtime dependencies. It caches verified token signatures by default (`verifiedTokenCache`; `false` turns it off). See its README for the stale-key policy and how to pin `jwksUri`.
- **`listener.fetch(request)`:** MCPack reads and parses the body itself, so the request the SDK's handler receives has no body, as on `listener.server`.

**Known limits**

- **Tools registered after wrapping are refused** with `Unknown tool: <name>`, even for a role with `'*'` or under `allowAll`. The tool list is a snapshot taken at startup, and `notifications/tools/list_changed` is ignored. Register every tool before you call `mcpack()`.
- **Not forwarded in wrap mode:** requests from your server to the client (elicitation, sampling, roots), and its progress and log notifications.
- **The in-memory transport.** The SDK describes its in-memory transport as intended for testing and development. MCPack uses it in-process for wrap mode, a choice the project accepted after measuring it. The inner connection negotiates protocol 2025-11-25.
- **Microsoft Entra ID v2.0 tokens are refused,** because their audience is the API's client ID, not a URL. Give the API an App ID URI equal to the endpoint URL (`identity.resources.mcp`), request v1.0 access tokens for it, and use a tenant-specific issuer. Details in the `@llvs/mcpack-oidc` README.
- **JSON-RPC batches are refused** on both transports (`-32600 Batch requests are not supported`).
- **stdio serves only the static principal.** A custom `identity.resolver` is used for HTTP only. `serveStdio()` refuses to start when roles are configured but neither `identity.static` nor `defaultRole` is.
- **`handle.destroy()`** stops the engine and releases a wrapped server. It does not close open stdio connections or HTTP listeners: call their own `close()`.
- **A handler's own error message reaches the client** as `Tool "<name>" failed: <message>`, as in 1.1.1. Keep secrets out of error messages.
- **HTTP: no limit across callers.** Each authenticated caller can hold a request body of up to `maxBodyBytes` until `requestTimeoutMs`, so many slow callers can hold a lot of memory. Put a connection limit (for example in a reverse proxy) in front of the listener.
- **HTTP: closing connections.** After an early refusal (such as 401, 403 or 413) the connection closes; `listener.server` keeps it open for up to 2 s to let the client read the answer, and ignores up to 8 more requests already sent on it. A request pipelined in the same write behind one that a slow, asynchronous `authenticate` refuses can still be processed, as with Node's own connection close; it is authenticated like any other request.
- **HTTP: `Expect: 100-continue`.** `listener.server` sends `100 Continue` only after authentication. If you serve `listener.fetch` from your own HTTP server instead, that server's handling applies (Node answers `100 Continue` automatically, before MCPack sees the request).
- **Protocol 2026-07-28.** `server/discover` works only as a 2026-07-28 request (with `_meta`, and over HTTP with the `MCP-Protocol-Version` and `Mcp-Method` headers); this is SDK behaviour. Tool results on that protocol carry a `_meta` with the server's name and version (the wrapped server's, in wrap mode).
- **Added latency.** On one machine with one caller, build mode adds about 0.7 ms at p99 per call and wrap mode about 1.2 ms (measured 2026-12-07 on protocol 2026-07-28, with a verified token reused across calls).

Setup errors and how to fix them (`…` stands for the names and values each message fills in):

- `MCPack: config.roles is missing, so no caller could see any tool. …` or `MCPack: config.roles is empty, so no caller could see any tool. …`: define at least one role (a role whose `tools` are `'*'` sees every tool), or set `allowAll: true` to let every caller see every tool.
- `MCPack: config.allowAll is true, but config.roles also defines roles, so which one applies is ambiguous. …`: remove `allowAll` to use the roles, or remove `roles`.
- `MCPack: config.roleMapping is set, but there are no roles (allowAll: true), …`: remove `roleMapping`, or define roles instead of `allowAll`.
- `MCPack: config.roles must be an object of role definitions, but it is …`: set `roles` to an object of roles. A YAML `roles:` key with every entry commented out loads as `null` and hits this.
- `MCPack: role "…" must be '*', an array of tool and role names, or { inherits, tools }, but it is …` (also for a role's `tools` or `inherits` of the wrong shape), `MCPack: role "…" has the unknown key "…"; a role entry has only "inherits" and "tools".` and `MCPack: role "…" has no tools. …`: write each role as `'*'` or `{ inherits: [...], tools: [...] }`; use `tools: []` for a role that only inherits.
- `MCPack: "…" is used as both a role name and a tool name. …` and `MCPack: role "…" lists "…" in tools, but "…" is a role. …`: rename the role or the tool, and put role names in `inherits`.
- `MCPack: role "…" inherits "…", which is not a role. …`: define that role, or remove it from `inherits`.
- `MCPack: roles … form an inheritance cycle. …`: remove one of the `inherits` entries the message names.
- `MCPack: "…" is used as …, but it is the name of an Object.prototype member, which MCPack refuses. …`: rename the role or tool (names such as `constructor`, `toString` and `__proto__`).
- `MCPack: role name "…" is … bytes long; role names are at most 64 bytes (UTF-8).`: shorten the role name.
- `MCPack: tool name "…" appears more than once. Tool names must be unique.`: rename or remove one of the tools.
- `MCPack: tool name "…" is reserved by MCPack's standard tool surface. Rename the tool.`: rename a tool called `search_tools`, `declare_intent` or `call_tool`.
- `MCPack: tool "…" has no handler function.`: give every build-mode tool a `handler`.
- `MCPack: config has the unknown key "…"; it accepts …`: fix the misspelt key, or remove it. In wrap mode this includes `name` and `version`.
- `MCPack: config must be an object, but it is …`, `MCPack: config.tools must be an array of tool definitions, but it is …` and `MCPack: config.tools[…] must be a tool definition object, …` (or its `.name`, `.description` or `.inputSchema`): pass a config object, and tool definitions with a string `name`.
- `MCPack: config.name is required`, `MCPack: config.version is required` and `MCPack: config.tools is empty. Provide at least one tool definition.` (build mode): as in 1.1.
- `MCPack: handle ttlMs must be a positive finite number`: set `session.ttl` to a positive number of milliseconds, or leave it out.
- `MCPack: config.stdio has the unknown key "…"; …`, `MCPack: config.stdio.maxMessageBytes must be a positive integer, but it is …` and `MCPack: config.stdio.implicitSession must be true or false, but it is …`: fix `config.stdio`.
- `MCPack: config.mode is "watch", but watch-only mode is not available yet. …`: leave `mode` out, or set `'enforce'`.
- `MCPack: use identity.static.role instead of defaultRole when identity is configured.`: move the role into `identity.static`.
- `MCPack: config.defaultRole must be a non-empty role name, but it is …`, `MCPack: config.defaultRole is "…", the name of an Object.prototype member, …` and `MCPack: the static principal's role "…" is not defined in config.roles. …`: name a role you define in `roles`.
- `MCPack: the static principal configuration has the unknown key "…"; …`, `MCPack: the static principal's … must be a non-empty string, but it is …` and `MCPack: the static principal's tenant "…" is not a canonical tenant: …`: fix `identity.static` (`issuer`, `subject`, `tenant`, `userKey`, `role` and optional `clientId`).
- `MCPack: stdio serving needs identity.static or defaultRole. …` (from `serveStdio()`): configure a static principal for stdio, or serve over HTTP.
- `MCPack: serveStdio options.input must be a readable stream, but it is …` (or `options.output … writable stream`): pass streams, or leave the option out to use stdin and stdout.
- `MCPack: HTTP serving needs identity.verifier and identity.resources.mcp.` (from `createHttpListener()`): configure a token verifier and the endpoint's audience URL.
- `MCPack: the static principal is not allowed over HTTP without explicit enablement …` and `MCPack: enforce mode never runs the static principal over HTTP, even with identity.allowStaticOverHttp: true. …`: configure `identity.verifier` for HTTP; keep the static principal for stdio.
- `MCPack: HTTP serving requires the optional peer dependency @modelcontextprotocol/node. …` and `MCPack: wrap mode requires the optional peer dependency @modelcontextprotocol/client. …`: install the package the message names.
- `MCPack: mcpack() needs an SDK 2.x Server or McpServer (an object with connect(transport)).`: pass an SDK 2.x server. For an SDK 1.x server, stay on MCPack 1.1.x.
- `MCPack: tools/list page … failed: …` and `MCPack: no tools found on server. …` (wrap mode): fix the wrapped server's tool listing, and register its tools before calling `mcpack()`.
- `MCPack: identity.resources.mcp must be an absolute https: URL (http: only on localhost, 127.0.0.1 or [::1]) with no query, fragment or credentials, …` (the same rule applies to each issuer URL and `identity.resources.approver`): use the exact `https:` URL clients connect to.
- `MCPack: identity.resources.mcp and identity.resources.approver are the same resource …`: give each endpoint its own audience URL.
- `MCPack: identity.issuers[…] repeats issuer "…", …`, `MCPack: identity.issuers[…].namespace of issuer "…" must match /^[A-Za-z0-9_-]{1,32}$/, …`, `MCPack: issuer "…" has no tenant mode (…). …` and `MCPack: issuer "…" has no person source (…). …`: list each trusted issuer once, with a `namespace`, `tenant: 'single'` or `{ claim }`, and `person: { claim }` (for example `oid`) or `{ resolver, version }`.
- `MCPack: issuer "…" names "sub" as its person claim, but …`: name a stable person claim such as `oid`. Use `sub` only for an issuer that gives every client the same `sub` (`publicSubjects: true`, and discovery metadata listing `public`).
- `MCPack: identity.verifier must be a token verifier with a verifyAccessToken method, …`: pass a verifier such as the one `createOidcVerifier()` returns.
- `MCPack: identity has the unknown key "…"; …` and the other `MCPack: identity… must be …, but it is …` messages: fix the named field of `identity`.
- `MCPack: config.roleMapping[…] …` rule messages, for example `… names the claim "…", which is not in any trusted issuer's claims allowlist, …` or `….role is "…", which is not defined in config.roles. …`: write each rule as `{ when, role }` with a configured role, use `when: {}` to match every verified caller, and add any claim a rule tests to the issuer's `claims` list.
- `MCPack: config.roleMapping must be an array of rules or a function, but it is …`: pass rules or a function.
- `MCPack: headersTimeoutMs (…) must not exceed requestTimeoutMs (…).` and `MCPack: createHttpListener options has the unknown key "…"; …`: fix the `createHttpListener` options.

## [1.1.1] - 2026-12-06

Hygiene and security patch. The runtime changes are the role-resolution fixes under Security and the `getAnalytics()` and `search_tools` `limit` fixes under Fixed. Read the upgrade note before updating: some configurations that started under 1.1.0 now fail at setup. The peer range stays `@modelcontextprotocol/sdk ^1.0.0`, and no runtime dependencies were added or changed; dev dependencies were updated (see Dependencies/CI). `@llvs/mcpack-embeddings` has no changes and stays at 1.1.0.

### Security

Role resolution fixes. Every published release (1.0.0 and 1.1.0) is affected. In a role's list, an entry that matches a role name is read as inheriting that role. Each problem below needs a particular role configuration. An agent can't cause any of them by itself, because v1 takes the session's role from `defaultRole` in your configuration, not from the client.

- **A tool named like a role granted that whole role.** If a role's list named a tool that was also a role name, the list inherited the role's tools, including `'*'`. Example: with `admin: '*'`, `billing: ['admin']` and `support: ['billing', 'list_invoices']`, where `billing` was meant as a tool, `support` could find and call every tool. Now `mcpack()` and `createMCPackServer()` throw at setup if any name is both a role and a tool, whether or not a list refers to it.
- **Names such as `constructor` and `toString` crashed role resolution.** Role lookups also matched JavaScript's built-in `Object.prototype` members. A `defaultRole` or list entry named `constructor`, `toString`, `__proto__`, `hasOwnProperty` or `valueOf` threw a `TypeError` whenever MCPack resolved that role, so `search_tools` and `tools/call` failed for those sessions. Now only roles you define match. A list entry with such a name is a tool name, unless you define a role with that name. A `defaultRole` with such a name that you haven't defined gets the existing "not defined in roles config" warning, and its sessions see no tools.
- **An empty `roles: {}` allowed every tool.** It was treated like having no roles configuration, so every session could see and call every tool. Now `mcpack()` and `createMCPackServer()` throw at setup if `roles` is an empty object. Omitting `roles` still runs without RBAC, as before. If the role checks ever receive an empty `roles` object after setup, they now allow nothing.
- **`roles: null`, `false`, `0` or `''` allowed every tool.** Any falsy `roles` was treated like no roles configuration. A YAML `roles:` key whose entries are all commented out loads as `null`, so commenting out every role turned RBAC off. Now only a missing (`undefined`) `roles` runs without RBAC. Any other value that is not an object, arrays included, makes setup throw.
- **A role written as a string other than `'*'` was read one character at a time.** `viewer: 'so'` was treated as the list `['s', 'o']`, so if a role named `s` was set to `'*'`, `viewer` could see and call every tool. Now every role value must be exactly `'*'` or an array of strings; anything else (another string, `null`, `undefined`, a number, an object, or a list with a non-string entry or a gap) makes setup throw.
- **Wrap mode read only the first page of `tools/list`.** If the wrapped server paginated its tool list, `mcpack()` indexed and checked only the first page: later tools were missing from search, and their names escaped the role/tool overlap check. Now `mcpack()` follows `nextCursor`, stopping on a repeated cursor or after 1000 pages. If a page after the first fails, setup throws `tools/list page N failed` rather than carrying on with part of the list; `config.tools` is used only when the first page fails or the server lists no tools. `tools/call` also refuses any tool whose name is a role name, with the usual `Unknown tool` reply, which covers tools a wrapped server serves without listing them at setup.
- **New setup warning for near matches.** A role name and a tool name that differ only in letter case or Unicode form (for example `Billing` and `billing`, or a fullwidth spelling) are different names to MCPack, so a list entry matches only the exact spelling. Setup now logs one warning that lists such pairs. It does not throw.
- **Changing `config.roles` after setup bypassed these checks.** MCPack kept your config object and read `roles` and `defaultRole` from it on every search, while the `tools/call` check used a shallow copy. Adding a role after setup (for example one named like a tool, which brings the collision back) changed what search showed, and pushing into a list shared by two roles also changed what calls allowed. Now `mcpack()` and `createMCPackServer()` take one frozen copy of `roles` (own keys only, every list copied) and `defaultRole` at setup, validate that copy, and use it for search, calls and analytics. Changing the config object afterwards has no effect.

**Upgrade note: read before updating.**

- **You get 1.1.1 without asking.** A `^1.0.0` or `^1.1.0` range in your `package.json` picks up 1.1.1 on the next `npm install` or `npm update`. If your configuration hits one of the setup checks below, your server will fail to start: `mcpack()` rejects and `createMCPackServer()` throws. Check your configuration against the list before you deploy.
- **Do not connect the server after `mcpack()` rejects.** A rejected `mcpack()` leaves the wrapped server's original `tools/list` and `tools/call` handlers in place, with no role filtering, so connecting it anyway exposes every tool to every caller. Let the error stop startup: `await mcpack(server, config)` before `server.connect(transport)`, without catching and continuing. `createMCPackServer()` throws before it returns a server, so there is nothing to connect.

Setup errors and how to fix them:

- `"…" is used as both a role name and a tool name`: rename the role or the tool. If a list relied on the overlap to inherit the role, list the renamed role instead.
- `config.roles is empty`: define at least one role (a role set to `'*'` sees every tool), or remove `roles` if you meant to run without RBAC.
- `config.roles must be an object of role definitions`: set `roles` to an object of roles, or remove the key if you meant to run without RBAC. A YAML `roles:` key with every entry commented out loads as `null` and hits this.
- `role "…" must be '*' or an array of tool and role names`: write that role as `'*'` or as a list, for example `viewer: ['get_deals']`; remove a role you set to `null` or `undefined`.
- `tools/list page N failed: …` (wrap mode): a page after the first of the wrapped server's paginated `tools/list` failed during setup. Earlier versions read only the first page. Fix the server's pagination; `config.tools` is not used in its place, because it would silently replace the server's real tool list.

A configuration that passes these checks starts as before. Other changes you may notice:

- `tools/call` refuses a tool whose name is a role name (`Unknown tool`).
- Setup logs a warning when a role name and a tool name differ only in letter case or Unicode form.
- Changing `config.roles` or `config.defaultRole` after setup no longer takes effect: restart with the new configuration.
- Built-in names such as `toString` no longer crash role resolution.
- `summary.byRole` and `search_tools` `limit` behave as described under Fixed.

### Fixed

- **`getAnalytics()` lost a role named `__proto__`.** `summary.byRole` was a plain object, so assigning the summary for a role named `__proto__` replaced the object's prototype instead of adding a key: the role vanished from `Object.keys` and from JSON. `summary.byRole` now has no prototype, so every role name is an own key, and a name with no summary (such as `toString`) reads as `undefined`. Code that calls `byRole.hasOwnProperty(role)` must switch to `Object.hasOwn(byRole, role)` or `role in byRole`.
- **`search_tools` `limit` is clamped to between 1 and `index.maxResults`.** A negative `limit` was passed straight to `Array.slice`, which drops items from the end instead of keeping the first ones: with 20 matching tools and the default `maxResults` of 10, `limit: -1` returned 19 schemas. A `limit` of 0 (or below 1) returned none. Now the client's `limit` is rounded down and clamped to the range 1 to `maxResults`; a missing or non-number `limit` still means 5. Results stay filtered by role, so this never exposed tools outside the caller's role.
- **Stripe harness methodology (test tooling only).** `test/harness/stripe-harness.ts` changed in four ways:
  - **Cold sessions.** The hybrid measurement reused one session for all five queries, so schemas an earlier query had delivered came back as `{ loaded: true }` and were not counted in later queries. Every query, keyword and hybrid, now runs in its own fresh MCPack session (`test/harness/session-measure.ts`, covered by `test/harness-session.test.ts`). The 89.8% Stripe hybrid aggregate in the v1.1 release report came from the shared-session run and is withdrawn; 86.8% is query 1 alone, not the aggregate. The cold rerun is under Documentation; the 31-tool surface of the original run no longer exists, so there is no like-for-like replacement figure.
  - **Pinned proxy, recorded surface.** The harness ran `npx -y @stripe/mcp` unpinned. It now runs `@stripe/mcp@0.3.1`, the release current when the v1.0 figure was measured; `STRIPE_MCP_VERSION` overrides it with another exact version. `@stripe/mcp` is a local proxy to Stripe's hosted MCP server, which decides the tool list, so the report also records the hosted server's name and version, the tool names, and a SHA-256 of the `tools/list` payload. Two runs are comparable only when that fingerprint matches.
  - **Misses.** A query that returned no tools was scored as a 100% saving. It is now listed under `misses` with the reason, and left out of the aggregate.
  - **Hybrid status.** The report says whether the hybrid block was measured or skipped, and why (`hybrid_status`, `hybrid_skipped_reason`); the console prints how to install the optional adapter's dependencies when they are missing.

### Added

- **CI** (`.github/workflows/ci.yml`) on pull requests and pushes to `main`, Node 22, no secrets: `npm ci`, typecheck, tests with coverage, and a dependency audit (see Dependencies/CI). Separate jobs run the suite against the SDK floor (1.0.0) and the latest 1.x, and cover `packages/mcpack-embeddings`.
- **Coverage floor:** `npm run test:coverage` fails below 99% statement coverage (`vitest.config.ts` thresholds).

### Dependencies/CI

- **Audit split.** In the core CI job, the blocking audit is `npm audit --omit=dev --audit-level=high`, which covers only what ships to users: `@llvs/mcpack` has no runtime dependencies, and the SDK is a peer the host installs. The full `npm audit --audit-level=high`, including dev dependencies, runs as a separate non-blocking step.
- **Dev dependency lockfile refresh** (`package-lock.json` only: no `package.json` range changed, nothing that ships to users). `npm audit fix --legacy-peer-deps`, plus `@vitest/coverage-v8` moved to 4.1.12 inside its `^4.1.0` range to match `vitest` 4.1.12, its exact peer; without that, a plain `npm ci` crashes in npm 10.9. Notable changes: `@modelcontextprotocol/sdk` 1.27.1 → 1.32.2 (the copy used for tests; the peer range is unchanged), `vitest` and `@vitest/*` 4.1.0 → 4.1.12, `vite` 8.0.10 → 8.4.1, `hono` 4.12.15 → 4.13.23, `@hono/node-server` 1.19.14 → 2.1.11, `cross-spawn` 7.0.6 → 7.1.2, `proxy-addr` 2.0.7 → 2.0.8, `fast-uri` 3.1.0 → 3.1.9, `body-parser` 2.2.2 → 2.4.0, `qs` 6.15.0 → 6.17.1. This clears 17 of the 18 advisories the full audit reported (2 critical, 10 high, 6 moderate); the one left, in `zod` 3 (`<4.6.6`), is cleared by the next item.
- **`zod` 3 → 4** (dev dependency only): the range moves from `^3.25.76` to `^4.6.7` and the resolved version from 3.25.76 to 4.6.7. MCPack doesn't import `zod`; it's installed for tests because the SDK declares it as a peer. No source or test changes were needed, and the published types are unchanged (the emitted `.d.ts` files are identical). Hosts still choose their own `zod`: SDK 1.0.0 brings its own `zod` 3, and newer SDKs accept `^3.25 || ^4`. After the refresh and this upgrade, the full `npm audit` reports 0 vulnerabilities at every severity.
- **`mcpack-embeddings` CI job** installs the root dev dependencies before its tests. vitest also finds the repo-root `vitest.config.ts`, which needs `vitest/config` from the root `node_modules`.

### Documentation

- **SDK compatibility note** in the README: tested floor 1.0.0; typecheck and the full test suite pass against every stable `@modelcontextprotocol/sdk` 1.x release from 1.0.0 to 1.32.2 (78 versions). Last run on the final 1.1.1 code and dev dependencies (`zod` 4, refreshed lockfile) with all 387 tests; earlier runs used the 239- and 380-test suites.
- **Token-reduction figures restated with their measurement.** Stripe's hosted MCP server, which `@stripe/mcp` proxies to, replaced its per-resource tools (28 on 2026-03-22, 31 on 2026-04-27) with 9 general-purpose tools. Measured 2026-12-06 with the corrected harness (`stripe-mcp` 1.0.0, through `@stripe/mcp` 0.3.1 and 0.3.4 with identical results, 9 tools, five queries, one fresh session per query, character-based estimates): **43.8%** keyword reduction over the 4 queries that returned tools ("issue refund" returned none and is reported as a miss), and **46.6%** hybrid (MiniLM) over all 5. Before the scoring fix, the same keyword run read 55.0%, because the miss counted as a 100% saving. The README, the documentation page and the landing page now give these figures with their date, server, tool count and method. The v1.0 figure (80.7%, 28 tools, 2026-03-22) stays only as a dated line marked as not reproducible. It was removed from the landing-page badge and the site description ("80%+"). The README's v1.1 results table no longer says the Stripe targets were re-verified at publish. The landing page's package-size badge now gives the 1.1.1 npm tarball (58.5 kB, measured with `npm pack --dry-run`) instead of 18.8 kB.
- **Wildcard role examples corrected.** The README, docs site and spec showed `admin: ['*']`. The wildcard is the string `'*'`; a list such as `['*']` names a tool called `*`, so a role copied from those examples saw no tools. The examples now use `admin: '*'`. If you copied the old example, change it to `'*'` to give that role every tool. No code change.

## [1.1.0] - 2026-04-27

### Added

- **`EmbeddingProvider` interface** (`(texts: string[]) => Promise<number[][]>`) on `MCPackConfig.embeddings.provider` — opt-in hook for semantic search. Core ships zero embedding implementation; the sibling adapter package [`@llvs/mcpack-embeddings`](./packages/mcpack-embeddings/README.md) provides a local MiniLM implementation via `@huggingface/transformers ^4.0.0`.
- **Hybrid ranking query path** — when `embeddings` is configured, `search_tools` returns results ranked by `final = 0.7 * normalize(semantic) + 0.3 * normalize(keyword)`. Weights are configurable via `MCPackConfig.embeddings.weights` (`{ semanticWeight, keywordWeight }`).
- **Non-blocking startup index build** — semantic vectors are computed asynchronously after construction; `tools/list` returns within v1.0 noise floor regardless of build state. Poll `handle.isIndexReady()` if you need to wait for vectors. New `handle.hasVectors()` reports vector availability for diagnostics.
- **Build-pending fallback** — queries arriving before vectors are ready fall through to v1.0 keyword scoring with a single warn-once-per-instance log line. `search_tools` is never blocked on the in-flight build.
- **Locked error format for query-embedding failures:** `MCPack: query embedding failed: ${err.message}` — warn-once-per-instance, falls through to keyword path. Restricted tool names never appear in warn messages (RBAC invariant preserved).
- **`MCPackHandle.getAnalytics(options?)`** — operator-only analytics snapshot. Accepts `{ role?: string }`; returns `AnalyticsSnapshot { searches, calls, denials, misses, summary.byRole[role]: { searchCount, callCount, denialCount, missCount, topTools, deadTools } }`.
- **Four analytics event types** — `search` (every `search_tools` invocation), `call` (every successful non-`search_tools` `tools/call`), `denial` (every RBAC-blocked or unknown-name `tools/call`), `miss` (every `search_tools` query returning zero results).
- **Role-scoped privacy semantics** — when `getAnalytics({ role })` is called, events involving tools outside that role's allowed set are dropped entirely (no string redaction). Operator-unscoped queries see everything. Documented in [`docs/analytics.md`](./docs/analytics.md).
- **Dead-tool detection** — `summary.byRole[role].deadTools` lists tools the role can see but has zero recorded `call` events for in the current process lifetime. Useful for trimming role configs.
- **Bounded analytics retention** — `MCPackConfig.analytics.maxEvents` defaults to `10000`; oldest events drop on overflow. In-memory only; resets on process restart.
- **Sibling adapter package `@llvs/mcpack-embeddings@1.1.0`** — local MiniLM (`Xenova/all-MiniLM-L6-v2`) embedding factory. Peer-dep `@llvs/mcpack ^1.1.0`. 384-dim float32 vectors. Opt-in; not a runtime dependency of core.
- New documentation pages: [`docs/semantic-search.md`](./docs/semantic-search.md) and [`docs/analytics.md`](./docs/analytics.md).

### Performance

Measured at Phase 10 close (`docs/reports/v1.1-release-report.md`):

- `search_tools` p99 latency delta vs v1.0 baseline: **3.057 ms** (≤ 50 ms target — PASS).
- Semantic index build for 50-tool MiniLM engine: **216.6 ms** (≤ 5,000 ms target — PASS).
- 50-tool MiniLM vector store memory footprint: **76,800 bytes** (50 vectors × 384 dims × 4 bytes/Float32; ≤ 2 MiB budget — PASS).
- `tools/list` no-regression microbench (median delta, hybrid build-in-flight vs keyword baseline): **0.000 ms** (≤ 5 ms noise floor — PASS).
- Test floor: **234/234 tests passing**, **99.78%** statement coverage.

The two Stripe-dependent PRD targets — Stripe MCP aggregate token reduction (≥ **80.7%**) and 50-query intent benchmark recall@5 delta (≥ 15 pp) — are re-verified during the Plan 10-03 pre-publish step with the operator's `STRIPE_SECRET_KEY`. The `80.7%` figure is the v1.0 anchor measured on the same 28-tool Stripe MCP surface (see v1.0 entry below).

### Compatibility

- **Backward-compatible by construction.** When `embeddings` is unset, the search code path is byte-identical to v1.0 keyword-only behavior (DEC-v11-02; verified by 234/234 tests passing against the Phase 9 baseline `d732eaa`).
- **Public API additive only.** New exports: `EmbeddingProvider`, `AnalyticsEvent`, `AnalyticsByRoleSummary`, `AnalyticsSnapshot`, `AnalyticsOptions`. New `MCPackHandle.getAnalytics()` method. No existing types modified.
- **Zero new core dependencies.** `@llvs/mcpack` `dependencies` and `peerDependencies` unchanged from v1.0. The MiniLM model weights are downloaded by `@huggingface/transformers` only when the operator opts in via the adapter package.
- **Wire-protocol exposure ban.** `getAnalytics()` is reachable only from host-process Node.js code that holds the handle reference. There is no JSON-RPC surface, no `tools/list` entry, no `tools/call` route. Agents invoking `tools/call` with name `getAnalytics` receive the standard opaque-denial `"Unknown tool: getAnalytics"`.
- **Node.js >= 18, ESM only** (unchanged from v1.0).

### Migration

`v1.0 → v1.1 requires zero config changes.` Upgrading is a SemVer-compatible bump; existing wrap-mode and build-mode call sites continue to work unchanged. To enable the new opt-in features:

```ts
// Before (v1.0 — keyword-only, still works in v1.1)
const handle = await mcpack(server, { roles, defaultRole: 'advisor' });

// After (v1.1 — hybrid semantic + keyword ranking)
import { createMiniLMProvider } from '@llvs/mcpack-embeddings';
const handle = await mcpack(server, {
  roles,
  defaultRole: 'advisor',
  embeddings: { provider: await createMiniLMProvider() },
});

// Operator-only analytics (any v1.1 install)
const snap = handle.getAnalytics({ role: 'cofounder' });
```

First-run cost for the adapter: a one-time ~25–90 MB ONNX model download to `node_modules/@huggingface/transformers/.cache/`. Warm-cache embedding calls are sub-second.

## [1.0.0] - 2026-03-23

### Added

- Initial public release of `@llvs/mcpack` to npm.
- **Wrap mode** — retrofit any existing `@modelcontextprotocol/sdk` server with one function call: `mcpack(server, config)`. Intercepts `tools/list` and `tools/call` via in-place handler replacement.
- **Build mode** — construct a new MCP server with RBAC baked in: `createMCPackServer({ name, version, roles, defaultRole, tools })`.
- **RBAC** — role-to-tool allowlists with wildcard `'*'` support and hierarchical inheritance; cycle protection in role resolution.
- **Single discovery tool** — `tools/list` always returns exactly one tool (`search_tools`). Agents query by keyword and receive role-filtered, relevance-ranked schema matches.
- **5-tier weighted keyword scoring** — name exact match, name prefix, description, params, schema-keywords; STOP_WORDS-aware tokenization.
- **Session tracking** — sliding TTL with dual cleanup (interval + on-access). Schemas loaded once per session return as `{ loaded: true }` references on subsequent calls.
- **Opaque denial** — out-of-role `tools/call` returns `"Unknown tool: {name}"`. Restricted tools are invisible, not just blocked.
- Test floor: **100/100 tests passing**, **99.56%** statement coverage.
- Real Stripe MCP harness: **80.7%** aggregate token reduction across five representative queries against the 28-tool Stripe MCP surface.

[Unreleased]: https://github.com/LoomLabs-Venture-Studio/MCPack/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/LoomLabs-Venture-Studio/MCPack/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/LoomLabs-Venture-Studio/MCPack/releases/tag/v1.0.0
