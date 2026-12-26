# Phase 21B: Contracts draft: remote tool servers

**Status:** DRAFT, 2026-12-26. Not reviewed and not signed. No 21B code is written before the board signs it.
**What this is:** every contract 21B adds before its code: proxy mode to a remote MCP server over HTTPS, and a tool server that runs as its own OS user. Engineers build from this text. Where code and signed text disagree, the code changes, or the question goes back to the board.
**Code baseline:** `36522ff` on `plan/21b-planning`. File and line references are to that code. SDK references are to the installed `@modelcontextprotocol/client` 2.6.0 (`dist/index.mjs`, written "SDK" below), compared with 2.4.0 where it matters (§3.1).
**Reads with:** `ROADMAP.md` (Phase 21B), `21-CONTEXT.md` (decisions of 2026-12-16, 2026-12-22 and 2026-12-26), `21A-CONTRACTS-DRAFT.md` (§1), `docs/proxy.md`, `docs/enforce-mode.md`, `docs/contracts.md`.

---

## Summary

**What the operator gets.** A proxy gate can name a tool server by URL instead of by command:

```js
upstreams: [{
  id: 'billing',
  transport: 'http',
  url: 'https://mcp.example.com/mcp',
  secretHeaders: { Authorization: { scheme: 'Bearer', file: '/srv/mcpack-gate/private/billing-token' } },
}]
```

Everything behind the gate stays as it is: roles, plans, holds, evidence, tool pins, watch and enforce mode.

**How it works, in seven points.**

1. **MCPack uses its own small HTTPS client, not the SDK's.** The SDK's transport can send one call twice, follows some redirects, and in four of the failures I tried leaves a call waiting without end (§3.1). MCPack already has its own stdio transport for similar reasons.
2. **Each call is one HTTPS request on a new connection, sent at most once.** The credential is sent only after the server's certificate has been verified. Nothing is retried, resumed or redirected.
3. **Every call ends in one of three ways.** *Not sent*: nothing left the gate, so the call didn't run. *Answered*: the server replied. *Unknown*: something was sent and no usable reply came, so the call may have run.
4. **The credential stays in the gate's private files.** It is checked like the key file, and it isn't put in a log, an evidence record, an error or a metric. If the server repeats it in a reply, MCPack removes it before the agent sees the reply.
5. **Environment settings can't weaken the connection.** MCPack gives Node its trusted certificates and its verification setting explicitly, and uses its own connection object, so the usual variables that turn off checks or add a proxy have no effect (probed, §2.2).
6. **A tool server under its own OS user is started separately and reached by URL.** It can't read the gate's keys or touch its journal, because the operating system refuses it. HTTPS applies on the same machine too, with a private certificate authority the operator creates once.
7. **A stdio tool server is unchanged in 2.0.** It still runs as the gate's own user and can reach the gate's keys and journal. The docs will say so plainly.

**What it costs.** Eight PRs (§10), no new runtime dependency, about 450 lines of connection code that MCPack then owns, and one extra connection setup per call.

**The biggest risks.**

- **A tool server on the same machine that accepts calls without a credential lets the agent go around the gate.** Any local user can connect to a local port. Enforce mode checks for this and refuses to start (§5.3, Decision 5).
- **MCPack can't see what a remote server runs, or notice when it changes between checks.** Tool pins are compared at startup and at each new session only (§7.2).
- **A long call whose connection drops becomes work for an operator**, because MCPack can't know whether it ran. The board already decided this; remote servers will make it more common.

---

## Decisions for the board

Each has a recommendation. The rest of the draft is written as if every recommendation is accepted.

### Decision 1. Must a tool server on the same machine use HTTPS too?

A tool server under its own OS user is reached through a port on the same machine. Any program on that machine can open that port if the real server isn't running, and pretend to be it.

| Option | What it means | Cost |
|---|---|---|
| **(a) HTTPS everywhere (recommended)** | The operator makes a private certificate once. A pretender can't show that certificate, so MCPack sends it nothing | About five commands at setup, renewal before the certificate expires, and a server that supports HTTPS or a small HTTPS front for it |
| (b) Allow plain HTTP on the same machine | Easiest to set up | A pretender receives the credential and can forge results. Reverses "HTTPS only" |
| (c) Connect through a private file (a Unix socket) | Access is controlled by file permissions, with no certificate | A second kind of connection to build and test. I expect fewer MCP servers to support it (not surveyed) |

**Recommendation: (a).** One rule and one code path. Option (c) can be added later without breaking anything.

### Decision 2. What does a stdio tool server get in 2.0?

Today MCPack starts it as the gate's own user, so it can read the gate's keys and change its journal.

| Option | What it means | Cost |
|---|---|---|
| **(a) No change, stated plainly (recommended)** | Operators who need separation run the server under its own user and give MCPack its URL | Some servers only speak stdio and will need a bridge |
| (b) Let MCPack start it through `sudo` as another user | Works for stdio-only servers | A second permission rule to verify. In my test, force-stopping `sudo` left the tool server running with nobody in charge (§6.2) |
| (c) Refuse stdio servers in enforce mode | Strongest | Breaks the layout 21A signed, tested and documented |

**Recommendation: (a)**, with (b) on the later list.

### Decision 3. When MCPack is certain a call was never sent, may it say "not run" and give the quota back?

If the server is down or its certificate is wrong, MCPack knows that nothing left the gate. Today's rules treat every missing answer as "may have run": the quota stays taken, and an approved call becomes a case for an operator.

| Option | What it means | Cost |
|---|---|---|
| **(a) Record it as not run, and release the quota (recommended)** | An outage makes no work for operators | One new outcome in the settlement code and two new rule IDs. It amends signed behaviour (A-21B-3) |
| (b) Keep today's rule | No change to signed behaviour | During an outage, every call that can change something leaves a reservation for someone to clear, though none of them ran |

**Recommendation: (a)**, for HTTP upstreams only, and only when the connection failed before the first byte of the request.

### Decision 4. A new connection for every call, or shared connections?

| Option | What it means | Cost |
|---|---|---|
| **(a) A new connection for every call (recommended)** | "Not sent" is exact, and no call fails because an idle connection had quietly closed | Two extra network round trips per call: about 60 ms when one round trip takes 30 ms. On one machine the median request took 0.76 ms, against 0.08 ms on a reused connection |
| (b) Keep connections open and reuse them | Faster | When a server closes an idle connection just as a call goes out, the outcome is unknown and an operator must settle it |

**Recommendation: (a).** Reuse can be added later as an option.

### Decision 5. What if a server on the same machine accepts calls without the credential?

The agent could then call it directly, and the gate would protect nothing. Many small MCP servers have no login at all, so this mistake is easy to make.

| Option | What it means | Cost |
|---|---|---|
| **(a) Enforce mode tests it and refuses to start (recommended)** | At startup MCPack sends one opening message without the credential. The server must refuse it | One extra harmless request at startup. A local server with no login can't be used in enforce mode |
| (b) Explain it in the docs only | Nothing to build | The mistake stays invisible until someone uses it |

**Recommendation: (a)**, for servers on the same machine only. A public server elsewhere may have good reasons to need no login.

### Decision 6. What happens when the remote server ends MCPack's session?

Hosted servers may do this when they are updated.

| Option | What it means | Cost |
|---|---|---|
| **(a) Open a new session for the next call, after checking that the tools are the same (recommended)** | The gate keeps working. The call that met the ended session fails and is never repeated. If the tools changed, every call is refused until a restart | About 100 lines |
| (b) Require a restart, as for a stdio server that stops | Simplest | A gate could need restarting each time the hosted server is updated |

**Recommendation: (a).**

### Decision 7. How does an operator change the credential?

| Option | What it means | Cost |
|---|---|---|
| **(a) Change the file, raise the configuration's generation, restart (recommended)** | The rule 21A already has for a stdio server's credentials. All running copies agree on which credential is in use | A restart for each change. Tokens that expire within hours can't be used in practice |
| (b) Read the file again when it changes | No restart | Two copies can use different accounts without anyone noticing, which 21A set out to prevent |

**Recommendation: (a).** Services that only offer short-lived tokens wait for the sign-in work after 2.0.

### Decision 8. Does MCPack own its connection code?

| Option | What it means | Cost |
|---|---|---|
| **(a) MCPack's own HTTPS client (recommended)** | Every rule in this draft can be enforced and tested | About 450 lines to maintain, and changes to the MCP HTTP standard to follow |
| (b) The SDK's transport with a custom network function underneath | Less code of our own to read the protocol | Calls that wait without end must still be worked around from outside, and each SDK release can change the behaviour |

**Recommendation: (a).** I built a small prototype. It handled every failure in §3.1 correctly on SDK 2.4.0 and 2.6.0, and on Node 22.13.0 and 22.23.3.

---

## 0. Marks, amendments and scope

### 0.1 Marks

As in 21A §0.2 and `docs/contracts.md` §0.1: **[PUBLIC, STABLE]**, **[DOCUMENTED]**, **[INTERNAL]**. A statement marked **probed** was run for this draft (§11). **Unverified** means that nobody has run it.

### 0.2 Amendments to signed text

| # | Amendment | Section |
|---|---|---|
| A-21B-1 | `transport: 'http'` is accepted. `HTTP_UPSTREAM_REFUSED` (`src/proxy.ts:32`) is removed | §1 |
| A-21B-2 | 21A §1.3 requires `config.enforce.upstreamCode` in every proxy deployment. It is now required only for a stdio upstream | §5.1 |
| A-21B-3 | A call MCPack knows was never sent is `failed` and released, whatever the tool's `sideEffects`. Today every missing answer from a tool with side effects is `uncertain` (`src/pipeline/reserve.ts:939-962`, `src/approvals/run.ts:481-500`) | §3.4 |
| A-21B-4 | The `upstream` check can report `declared` for a reason other than a declared program | §5.1 |
| A-21B-5 | The fingerprint's route has a second form, for HTTP. The stdio form keeps its bytes, so `fingerprint` stays 2 | §5.4 |
| A-21B-6 | Additive: the metrics section `upstream`, and the rule IDs `quota.failed_not_sent` and `hold.not_sent` | §3.4, §7.5 |

### 0.3 Not in 2.0

- OAuth sign-in and tokens that MCPack renews itself.
- Resuming a dropped reply stream, connection reuse, and HTTP/2.
- Several upstreams behind one gate, and upstreams that serve only protocol 2026-07-28.

The full list is in §12.

---

## 1. Configuration

### 1.1 The type **[PUBLIC, STABLE]**

`UpstreamConfig` (`src/types.ts:448-466`) stays as it is and keeps meaning a stdio upstream. A second type joins it, so the change is additive:

```ts
/** One remote MCP server for proxy mode, reached over HTTPS (docs/proxy.md). @since v2.0 (Phase 21) */
export interface HttpUpstreamConfig {
  /** As a stdio upstream's: names it in evidence records, pins and refusals. */
  readonly id: string;
  readonly transport: 'http';
  /** The server's MCP endpoint. https only, on this machine too. No user name, password or fragment. Not private: never put a credential in it. */
  readonly url: string;
  /**
   * Request headers whose values MCPack reads from files: header name → its file and an optional scheme.
   * `{ Authorization: { scheme: 'Bearer', file: '/…/token' } }` sends `Authorization: Bearer <the file's content>`.
   * Each file is read once at startup with the key file's checks. At most 8. POSIX only.
   */
  readonly secretHeaders?: Readonly<Record<string, { readonly file: string; readonly scheme?: string }>>;
  /** Absolute path of a PEM file with 1 to 16 CA certificates. When given, only these are trusted for this server. Default: the public CAs built into Node. */
  readonly caFile?: string;
  /** The longest silence while waiting for an answer, in ms: 1,000 to 3,600,000. Default 300,000 (5 minutes). */
  readonly idleTimeoutMs?: number;
}

export interface MCPackProxyConfig extends MCPackConfig {
  upstreams: readonly (UpstreamConfig | HttpUpstreamConfig)[];
}
```

`HttpUpstreamConfig` is exported from the package's entry beside `UpstreamConfig` (`src/index.ts:38`). `config.upstreams` still holds exactly one entry.

**Why `secretHeaders` is a map.** It mirrors `secretFiles`, and some services need two headers, such as an API key and an application key. A header that isn't secret, such as an organisation ID, goes in a file too, so 2.0 needs no second option for plain headers.

### 1.2 Validation

`readUpstreams` (`src/proxy.ts:212`) reads the entry's `transport` first and then applies that transport's own list of keys. All of this happens before the separate-OS-user check, before any file is read and before any connection. Refusals never repeat a URL, a path that isn't absolute, or a value that could be a credential.

**The URL:**

- A string of 1 to 2,048 visible ASCII characters (0x21 to 0x7E) without a backslash, which Node's `URL` accepts. An international host name is written in its `xn--` form.
- The scheme is `https:`. Any port is allowed. The default is 443.
- No user name, no password, no fragment.
- **A query is allowed**, because some hosted servers choose features with one. A parameter is refused when its name, in lower case without `-` and `_`, is one of `key`, `apikey`, `token`, `accesstoken`, `auth`, `authorization`, `secret`, `clientsecret`, `password`, `sig` or `signature`. The configuration is root's but usually readable by everyone, the agent included, so a credential there is a leaked credential.
- **IP addresses are allowed**, IPv6 in brackets. The certificate must name that address.
- MCPack uses the parsed URL's normal form everywhere, the fingerprint included.

**Header names** are 1 to 64 HTTP token characters, unique without regard to case. MCPack or HTTP itself sets these, so they are refused: `Host`, `Accept`, `Accept-Encoding`, `Connection`, `Content-Encoding`, `Content-Length`, `Content-Type`, `Expect`, `Keep-Alive`, `Last-Event-ID`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, and any name that starts with `Proxy-` or `Mcp-`.

**The scheme**, when given, is a letter followed by up to 31 letters, digits or `-`.

### 1.3 Refusals of the entry **[DOCUMENTED]**

`L` stands for `config.upstreams[0]`. Texts shared with stdio (the array, the count, `id`) are unchanged.

| Case | Refusal |
|---|---|
| Another transport | `MCPack: L.transport must be 'stdio' or 'http', but it is <kind>.` |
| An unknown key, a stdio key such as `command` included | `MCPack: L has the unknown key "<key>"; it accepts "id", "transport", "url", "secretHeaders", "caFile", "idleTimeoutMs".` |
| `url` isn't a string | `MCPack: L.url must be a string, but it is <kind>.` |
| Bad characters, too long, or not a URL | `MCPack: L.url must be an absolute https:// URL of at most 2,048 visible ASCII characters, without a backslash.` |
| Another scheme | `MCPack: L.url must start with https://: MCPack sends tool calls and credentials only over verified TLS, on this machine too. See docs/proxy.md.` |
| A user name or password | `MCPack: L.url must not hold a user name or a password: the configuration isn't private. Put the credential in a file and name it in secretHeaders.` |
| A fragment | `MCPack: L.url must not have a fragment (#).` |
| A credential-like query parameter | `MCPack: L.url has a query parameter named like a credential ("<entry of the fixed list>"): the configuration isn't private. Put the credential in a file and name it in secretHeaders.` |
| `secretHeaders` isn't an object | `MCPack: L.secretHeaders must be an object of header names to { file, scheme? }, but it is <kind>.` |
| Too many | `MCPack: L.secretHeaders must name at most 8 headers, but it names <n>.` |
| A bad header name | `MCPack: L.secretHeaders has a key that is not a header name of 1 to 64 characters. Name the header; MCPack reads its value from the file.` |
| A reserved header | `MCPack: L.secretHeaders can't set <Name>: MCPack or HTTP itself sets it.` |
| The same header twice | `MCPack: L.secretHeaders names <Name> twice; header names ignore letter case.` |
| A bad value object | `MCPack: L.secretHeaders.<Name> must be { file, scheme? }.` |
| A bad file path | `MCPack: L.secretHeaders.<Name>.file must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.` |
| A bad scheme | `MCPack: L.secretHeaders.<Name>.scheme must be a letter followed by up to 31 letters, digits or "-", such as "Bearer".` |
| `secretHeaders` on Windows | `MCPack: upstream "<id>": secretHeaders is POSIX only; on Windows a file's mode and owner don't say who can read it.` |
| A bad `caFile` | `MCPack: L.caFile must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.` |
| A bad `idleTimeoutMs` | `MCPack: L.idleTimeoutMs must be a whole number from 1000 to 3600000.` |
| `declaredPrograms` names an HTTP upstream | `MCPack: config.enforce.declaredPrograms[<n>].upstream names "<id>", which MCPack reaches by URL: only a program MCPack starts can be declared.` |

### 1.4 The credential files

Read at the place `secretFiles` is read today: after the separate-OS-user check and before anything is sent (`src/proxy.ts:544` onwards), in both modes. The same function does the file checks (`readCheckedFile`, `src/keys/file-provider.ts:141`): not a link, a regular file, owned by the gate's user, no group or other access, at most 4,096 bytes. One trailing line break is removed.

A header value has four more rules. Each failure refuses startup with `MCPack: upstream "<id>": secret file for the header <Name> (<path>) <reason>; see docs/proxy.md.` The reasons are today's, plus:

- `is under 8 bytes`: an empty or tiny value is a mistake, and removing it from replies (§4.3) would damage ordinary text.
- `holds a character a header can't carry`: only 0x20 to 0x7E are allowed.
- `starts or ends with a space`.
- `already starts with its scheme`: the file holds `Bearer abc` and `scheme` is `Bearer` too.

### 1.5 The CA file

It isn't secret, but whoever can change it decides whom the gate trusts. It must be a regular file of at most 256 KiB, owned by root or the gate's user, and not writable by group or others. In enforce mode it must be root's (§5.2). It is read once. Failures refuse startup with `MCPack: upstream "<id>": the CA file (<path>) <reason>; see docs/proxy.md.` The reasons are:

- the file reasons above, with `is writable by group or others (mode <octal>)`, `is not owned by root or the user running MCPack` and `is over 256 KiB`;
- `holds no certificate`, `holds more than 16 certificates` and `holds a certificate that can't be read`;
- `holds a private key`.

---

## 2. The connection

### 2.1 The client **[INTERNAL; the behaviour PUBLIC, STABLE]**

`src/transport/upstream-http.ts` holds `UpstreamHttpTransport`, an implementation of the SDK's `Transport` interface over `node:https`, beside `UpstreamStdioTransport`. The SDK's `Client` stays on top of it, so the handshake, the paged tool list, progress and result validation are the code stdio already uses (`connectClientBackend`, `src/backend.ts:642`).

**One rule makes the failures come out right:** `send()` for a request doesn't resolve until that request's answer has been delivered, and rejects when it can't be. The SDK then fails exactly that call. The prototype confirmed this on SDK 2.4.0 and 2.6.0.

### 2.2 TLS

Every request gives Node these settings explicitly:

| Setting | Value | Why |
|---|---|---|
| `rejectUnauthorized` | `true` | Overrides `NODE_TLS_REJECT_UNAUTHORIZED=0` |
| `ca` | The CA file's certificates, else `tls.rootCertificates` (the list built into Node) | Ignores `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `--use-openssl-ca` |
| `minVersion` | `'TLSv1.2'` | Not lowered by a Node option |
| `ALPNProtocols` | `['http/1.1']` | One protocol to reason about |
| `agent` | MCPack's own `https.Agent`, with `keepAlive: false` and `maxCachedSessions: 0` | Never the global agent, so no proxy from the environment; and the full certificate check on every connection |

The host name check is Node's own, and nothing turns it off. There is no option for any of these in 2.0.

**Probed** on Node 22.23.3, with a server whose certificate comes from an untrusted CA. The question is whether the server received the credential:

| Environment | Explicit settings, as above | Node's defaults, or global `fetch` |
|---|---|---|
| Clean | No, refused | No, refused |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` | **No, refused** | Yes |
| `NODE_EXTRA_CA_CERTS=<that CA>` | **No, refused** | Yes |
| `SSL_CERT_FILE=<that CA>` with `--use-openssl-ca` | **No, refused** | Yes |

With `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set, the global agent opened a tunnel through the proxy. MCPack's own agent went straight to the server. The `NODE_TLS_REJECT_UNAUTHORIZED=0` row gave the same result on Node 22.13.0.

**What this doesn't claim.** Whoever controls the gate's environment in watch mode can also load code into it (`NODE_OPTIONS=--import=…`). These settings protect against leftover and accidental variables. In enforce mode the `launcher` check already fixes the whole environment and Node's options.

**A network that requires a proxy isn't supported in 2.0.** The gate needs a direct route to the server. A company proxy that opens TLS and signs with its own CA works if the operator names that CA in `caFile`. The proxy then sees the credential and every call.

### 2.3 The credential goes out only after verification

The request is created without its secret headers. When the socket reports `secureConnect` and Node says the certificate is authorised, MCPack adds the secret headers and writes the request. **Probed:** a server holding the port with an untrusted certificate received no request at all.

This order also closes a leak. With `NODE_DEBUG=https`, Node prints the connection's options to stderr, and headers passed when the request is created are among them. **Probed:** the credential appeared on stderr four times in that case, and not once when the headers were added after `secureConnect`.

### 2.4 No redirects

Any 3xx status ends the request. The `Location` is never followed and never shown. During startup the refusal says what to do (§2.7). During a call the outcome is *unknown*, because a 303 can mean "done, look over there".

### 2.5 Names and addresses

- Names are resolved by the operating system. A wrong answer leads to a server without the right certificate, so it can stop calls but can't read them.
- MCPack doesn't block private or loopback addresses. The URL is root's own choice and no caller can change it.
- MCPack doesn't pin the resolved address.

### 2.6 Bounds

| Bound | Value | When it is passed |
|---|---|---|
| Name lookup, TCP and TLS together | 10 s, fixed | *Not sent* |
| Response headers | 16 KiB (`maxHeaderSize`, set explicitly) | *Unknown* |
| Response body, one JSON answer or a whole event stream | 10 MiB, as a stdio message (`src/transport/upstream-stdio.ts:46`) | *Unknown* |
| Silence while waiting | `idleTimeoutMs`, 5 minutes by default. Any received byte restarts it, a server's keep-alive comment included | *Unknown* |
| The whole call | The tool's `handlerTimeoutMs`, as today. MCPack adds no other limit | As today |

The silence limit exists because a remote machine can vanish without closing its connection. With stdio the operating system reports that a process has ended. Over a network nothing might. A tool that works for longer than five minutes without sending anything needs a larger `idleTimeoutMs`.

### 2.7 Startup refusals **[DOCUMENTED]**

`<code>` is Node's error code, matched against `^[A-Z][A-Z0-9_]{0,63}$`, else `error`. None of these texts has the URL, a header or any of the server's words.

| Case | Refusal |
|---|---|
| Name lookup, TCP or the 10 s limit | `MCPack: upstream "<id>" could not be reached (<code>); nothing was sent to it.` |
| The certificate | `MCPack: upstream "<id>" has a certificate MCPack doesn't trust (<code>); nothing was sent to it. For a private CA, name its certificate in caFile.` |
| 401 or 403 | `MCPack: upstream "<id>" refused MCPack's credential (HTTP <status>).` or, without `secretHeaders`, `MCPack: upstream "<id>" needs a credential (HTTP <status>): name it in secretHeaders.` |
| 3xx | `MCPack: upstream "<id>" answered with a redirect (HTTP <status>); MCPack doesn't follow redirects. Put the server's final address in config.upstreams[0].url.` |
| Another failure before the handshake is complete | `MCPack: upstream "<id>" did not complete the MCP initialize handshake (HTTP <status>).` or `(no usable answer)` |
| No tools | Today's: `MCPack: no tools found on upstream "<id>".` |
| Enforce mode, on this machine, no `secretHeaders` | `MCPack: upstream "<id>" runs on this machine and config.upstreams[0].secretHeaders isn't given: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.` |
| Enforce mode, on this machine, and it accepts calls without the credential | `MCPack: upstream "<id>" runs on this machine and didn't refuse a request without its credential (it must answer HTTP 401 or 403): any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.` |

The optional client package is still needed. Its refusal is today's `PROXY_PEER_MISSING`.

---

## 3. At most once

### 3.1 What the SDK's transport does, and why MCPack doesn't use it

**Probed** with the SDK's `StreamableHTTPClientTransport` and `Client`, 2.4.0 and 2.6.0, against a local HTTPS server. Both versions behaved the same in every row. "Waiting" means the call had neither succeeded nor failed after 3 seconds, and I found nothing in the code that would end it: MCPack gives forwarded calls a limit of about 24.8 days (`src/backend.ts:518`).

| The server | What happened to one `tools/call` |
|---|---|
| Answers 307 to another path on the same host | **Sent twice**, both times with the credential. The SDK follows same-origin redirects by default (SDK:1436) |
| Answers 421 | **Sent twice.** The second send is Node's global `fetch`, not the SDK |
| Ends the event stream without an answer | **Waiting** |
| Sends an event ID, then ends the stream | Asks for the rest twice with GET, gives up, then **waiting** (SDK:1578-1605, 1642) |
| Answers 202 to the call | **Waiting** (SDK:1795) |
| Answers with another request's ID | **Waiting** |
| Closes the connection, or cuts the JSON short | Fails at once, sent once |
| Answers 401 or 500 with the credential in its text | Fails, and the server's text, **with the credential, is in the error message**. MCPack puts that message in the agent's result (`toolFailure`, `src/backend.ts`) |
| Sends nothing at all for five minutes | Global `fetch` gives up by itself: `UND_ERR_HEADERS_TIMEOUT` after 301 s (measured on `fetch` alone). No setting of the SDK's transport changes it |
| Is cancelled by the gate | A cancel notice is sent. The call's own connection stays open until the transport closes |

A custom `fetch` could fix the first two rows. The waiting calls come from the transport's own bookkeeping, so they would have to be worked around from outside it.

**Differences between 2.4.0 and 2.6.0.** The two transport sources differ in five small places: how a token provider's token is read, and the `cause` kept on four error messages. MCPack uses none of them. One earlier difference remains: SDK clients before 2.6.0 drop a progress report that is read together with the final answer (a known limit from 21A). That is in the `Client`, so it applies over HTTP too.

### 3.2 The three outcomes **[PUBLIC, STABLE behaviour]**

The dividing line is the moment MCPack writes the first byte of the request, which is after `secureConnect` and the certificate check.

| Outcome | When | What the gate does |
|---|---|---|
| **Not sent** | Any failure before that moment: name lookup, no free socket, connection refused, the 10 s limit, a bad certificate, or a session that can't be opened (§3.6) | Certain that it didn't run (§3.4) |
| **Answered** | A valid JSON-RPC message with this call's ID in a 200 response; or one of the refusal statuses in §3.3 | As today: a result, or the tool's own error |
| **Unknown** | Everything else after that moment | As a lost stdio upstream today: `isNoAnswer`, then `uncertain` for a tool with side effects, or `failed` and released for one without. A run on approval becomes a dead letter with `lost_reply` |

**A cancel while connecting** stops the request before it is written, so it never goes out. The gate has already settled that call by today's rule for a cancelled or timed-out call, so a tool with side effects is recorded as uncertain. That is stricter than needed, and it keeps one rule for the gate's own aborts.

### 3.3 Every HTTP answer to a call

| Answer | Outcome |
|---|---|
| 200, `application/json`, one JSON-RPC message with this call's ID | Answered. A result that isn't a valid tool result is the tool's invalid answer, as today |
| 200, `text/event-stream`, with a message that has this call's ID | Answered as soon as that message arrives. MCPack then closes the connection |
| 200 with anything else: another content type, a batch, broken JSON, invalid UTF-8, a `Content-Encoding`, another ID, or an end without an answer | Unknown |
| 400, 401, 403, 404, 405, 406, 413, 415, 421, 429, 431 | Answered: the server refused the request. The caller sees `Tool "<name>" failed: the tool server refused the request (HTTP <status>).` The server's own text is dropped |
| 1xx | Ignored |
| 202, 204 and every other 2xx; every 3xx; every other 4xx (408 and 409 among them); every 5xx | Unknown |

**Why a listed 4xx counts as an answer.** It says that the server didn't accept the request. MCPack can't prove that, but it comes over a verified connection from the same server whose "it failed" MCPack already believes in a JSON-RPC error. It is recorded exactly as such an error is today: usage stays charged for a tool with side effects, and a run on approval becomes a dead letter with `tool_error`. 408, 409 and all 5xx stay unknown, because a gateway in front of the server can send them after the server started work.

**Retry-After** is ignored. The agent decides whether to call again, and a new call is a new decision by the gate.

**On an event stream**, messages for other requests are handled as follows:

- Notifications go to the SDK client. Progress is used (§7.4) and a tool-list change is ignored, as today.
- Requests from the server, such as `ping`, go to the SDK client. Its reply is a separate POST. The client announces no capabilities, so requests for sampling or user input are refused, as over stdio.

### 3.4 Recording "not sent" (A-21B-3)

- **The mark.** The transport rejects with its own error class. The backend turns that into a failure marked both `isNoAnswer`, as today, and `isNotSent`, a second private set beside `NO_ANSWER` in `src/backend.ts`. Only the HTTP transport can set it, and never once the gate's own signal has aborted. `filteredResult` carries both marks.
- **A direct call** of a tool with a rulebook entry: the operation is `failed` and its usage released, whatever its `sideEffects`. The evidence is one `completed` record with outcome `deny` and rule `quota.failed_not_sent`. The caller sees `Not run: the tool server could not be reached. Nothing was sent, and its usage was given back.` with the decision ID.
- **A run on approval:** the execution is `failed` and its usage released, with no dead letter. The evidence is the existing `hold.failed` record with `hold.not_sent` beside it. The approval is used up: the agent makes the call again and a person decides again. MCPack doesn't wait and retry.
- **A tool without a rulebook entry:** `Tool "<name>" failed: the tool server could not be reached; nothing was sent.`
- **Stdio is unchanged.** A write to a pipe gives no such certainty.

An unknown outcome for a tool without a rulebook entry reads `Tool "<name>" failed: no answer from the tool server; the call may have run.`

### 3.5 What is ruled out, and how

| Way a call could be sent twice | Why it can't happen |
|---|---|
| Global `fetch` repeating a request on 421 | `fetch` isn't used |
| A redirect that keeps the method (307, 308) | Never followed |
| Retrying on a stale open connection | There are no reused connections, and `node:https` doesn't resend by itself |
| A 401 followed by a new login and a resend | There is no login code |
| Resuming a stream | No GET is ever sent |
| A new session resending the call that found the old one ended | That call fails. Only later calls use the new session |
| Several addresses tried at once (Node's `autoSelectFamily`) | Only TCP connections race. TLS and the request use the one that won |

Something behind the server, such as a load balancer that retries, can still run a call twice. MCPack can't see that. It sends `mcpack/idempotency-key` in `_meta` on the operations it names, as over stdio, for servers that choose to use it.

### 3.6 Sessions (Decision 6)

- The first `initialize` answer may carry an `Mcp-Session-Id`. MCPack accepts 1 to 1,024 visible ASCII characters, else startup is refused. It sends the ID and the negotiated `MCP-Protocol-Version` on later requests. The ID is treated as a secret: never logged, recorded or shown.
- **404 on a request that carried a session ID** means that the session has ended. That call is answered (§3.3). The backend marks the session as gone.
- **The next call opens a new session**, and calls that arrive meanwhile wait for the same attempt: a new transport and client, `initialize`, and every page of `tools/list`. The whole attempt has 30 s.
- **The tools must be the same.** MCPack compares the pins (`manifestToolPins`) of the new list with the startup list, manifest or not. If they differ, this copy refuses every later call as *not sent*, until a restart, and says so once on stderr (§7.6).
- **If the attempt fails**, the waiting calls are *not sent*, and the next call tries again. An outage heals by itself.
- Calls still running on the old session finish there.
- A server without session IDs has nothing to end. Its tools are compared at startup only (§7.2).

### 3.7 Cancelling and stopping

- **The gate's abort** (a handler timeout, or the caller's cancellation): if the call isn't written yet, it is dropped and no notice goes out. Otherwise MCPack sends `notifications/cancelled` as its own POST, waits at most 2 s for it, then closes the call's connection. Either way the gate records what it records today for its own abort. A late answer is dropped, as today.
- **`handle.destroy()`**: runs are awaited first, as today. The backend's `close` then ends any open requests and sends one `DELETE` for the session, waiting at most 2 s and ignoring the answer. That is less than stdio's 4 s, so the bounds in `docs/contracts.md` §15.1 still hold.
- **A crash** needs nothing new. Evidence is on disk before the request is written, and what a dead copy left behind is settled by today's rules (`hold.copy_died` for a run on approval).

---

## 4. The credential

### 4.1 Its path through the gate

1. Read from its file once, after the separate-OS-user check (§1.4).
2. The bytes are digested with the content key for the fingerprint, then zeroed, as `secretFiles`' are.
3. The header value stays in the transport's private field for the life of the process, because every request needs it.
4. It is added to a request only after `secureConnect` (§2.3), and only to requests for the one configured URL. There is no other place to send it: redirects aren't followed and no login or discovery address is ever contacted.

### 4.2 Where it must never appear

| Place | How |
|---|---|
| Configuration, command line, environment | It is named by file only. `secretHeaders` takes no values, and `manifest pins` takes file paths |
| MCPack's errors and stderr lines | Fixed texts with an error code or a status. Node's own error objects are never passed on or attached as `cause` |
| The agent's results | The server's error text is dropped (§3.3), and replies are searched (§4.3) |
| Evidence records | They carry the upstream's `id`, never its URL or headers. Results aren't stored in evidence |
| Metrics | Counts only |
| The journal and fingerprint | A keyed digest only, as today for `secretFiles` |
| `handle` and the public API | `HttpUpstreamConfig` holds paths. The transport isn't exported |

A heap dump or a debugger on the gate shows the credential, as it shows the deployment keys. The gate's own user is the boundary.

### 4.3 When the server repeats it

Some servers print request headers in an error or a debugging tool. Before a message from the server reaches the SDK client, MCPack walks every string in it, object keys included, and replaces each occurrence of the file's value with `[removed by MCPack]`. This covers tool results, JSON-RPC errors, progress and the tool list. Each changed message adds one to `metrics().upstream.redactions`.

**The limit, stated in the docs:** it finds the exact value. A server that encodes, splits or reverses it gets past the search. Such a server isn't leaking by mistake, and it has had the credential all along. For a `Basic` credential, the decoded user name and password aren't searched for.

### 4.4 Changing it (Decision 7)

Write the new file, raise the manifest's `deployment.generation`, update `config.manifest.hash`, restart. The older copies stop as today. If the service allows two valid credentials at once, no call fails during the change. If the credential is revoked first, calls get HTTP 401, which is an answer (§3.3), and stderr says so (§7.6).

---

## 5. Enforce mode

### 5.1 The `upstream` check for a URL (A-21B-2, A-21B-4)

The check runs before anything starts, so it doesn't use the network. For an HTTP upstream it has no program, argument, working directory or environment to judge.

- **`upstreamCode` isn't required** when the only upstream is HTTP. If it is given, its paths are judged as today.
- **The status is `declared`, never `pass`.** In 21A, `pass` means that MCPack saw what it needs. Here it can't see what the server runs. `declared` lets enforce mode start and shows in the startup line. The existing statement `toolsCannotActAsGateUser` covers it: the operator says that no tool lets an agent act as the gate's user. No new statement is added.
- **The detail [DOCUMENTED]:** `upstream "<id>" is a server at <origin>; MCPack can't see what it runs (config.enforce.declaration.toolsCannotActAsGateUser covers it)`. `<origin>` is `https://host[:port]`, without path or query, at most 128 characters. Without `secretHeaders` it ends with `; no credential is sent`.

**What the check can't judge**, listed in `docs/enforce-mode.md`:

- which code the server runs, who controls it, and whether it changes;
- whether it runs under the user the operator thinks it does;
- whether it is reachable by the agent some other way (§5.3 covers one case);
- whether opening a session and listing tools has side effects. 21A already requires that they have none (`docs/proxy.md`, "What MCPack trusts about an upstream").

### 5.2 Files

`src/enforce/paths.ts` gains one contributor, shaped like `upstreamSecretFiles`:

- **Each `secretHeaders` file and its directory** join the private set: the gate user's, with no group or other access, under directories nobody else can write.
- **`caFile`** joins the trusted set as a leaf: root's, along with every directory above it.

`owner` and `mode` judge them with today's texts. The URL needs no check of its own: it is in the gate's script or a file listed in `config.enforce.paths`, which 21A already judges. `mcpack enforce check` needs no new option: `--path` takes the credential file, and a CA file kept beside the gate's script is inside the tree that `--script` walks.

### 5.3 A server on the same machine (Decision 5)

Enforce mode applies this rule at startup, once the connection is open. The server is **on this machine** when the socket's remote address is a loopback address (`127.0.0.0/8`, `::1`, or the mapped form) or equals the socket's own local address. **Probed:** connecting to the machine's own network address gives equal addresses. This also catches a name that `/etc/hosts` points at the machine.

For such a server:

1. `secretHeaders` must be given.
2. MCPack first sends one `initialize` **without** the secret headers. The server must answer 401 or 403. Any other answer, or none, refuses the start (§2.7).
3. Only then does MCPack open its real session.

**What it misses:** a server on the same machine that is reached through an address belonging to another device, such as a router or load balancer, and a server that protects `initialize` but not `tools/call`. The docs name both. In watch mode the rule doesn't run, since the agent usually shares the gate's user there.

### 5.4 Fingerprint, manifest and generation (A-21B-5)

The route (`routeConfig`, `src/manifest/fingerprint.ts:229`) has this form for an HTTP upstream, hashed with the content key as today:

```
{ upstream, transport: 'http', url, secretHeaders: [{ name (lower case), scheme or null, file, digest }], ca: { path, digest } or null, idleTimeoutMs }
```

Headers are sorted by name. `digest` is a keyed digest: the existing label `mcpack-secret-file-v1` for a credential file, and the new label `mcpack-upstream-ca-v1` for the CA file.

| Change | Tool pins | Generation | Restart |
|---|---|---|---|
| URL, header name, scheme or file path | Unchanged: pins are under the `id` | New | Yes |
| The credential's value | Unchanged | New | Yes |
| The CA file's path or content | Unchanged | New | Yes |
| The server's own certificate, same CA | Unchanged | No | No |
| The server's tools | New pins | New, as for any manifest change | Yes |
| The upstream's `id` | New | New | Yes |

`deployment.generation` is in the manifest, so every "New" means editing the manifest and its hash. A second copy with the same generation and another URL, credential or CA is refused by today's check.

### 5.5 Evidence

Records about the upstream's tools carry its `id` as `upstream`, as today. **The URL isn't in evidence**, because its path or query may name a customer or a project. The keyed route in the fingerprint shows that the URL changed, not what it was. An operator who needs that keeps the old configurations.

### 5.6 Startup order

21A §1.5's order, with step 3 for HTTP:

1. The configuration snapshot and §1.2's validation.
2. The separate-OS-user check. In enforce mode a failure stops here, with nothing read and nothing sent.
3. The credential and CA files are read. The same-machine rule runs (enforce mode). Then the session opens and the tools are listed.
4. Assembly, tool pins, keys, fingerprint, journal and generation, as today. A refusal closes the session.

As with stdio, the server receives the credential before the pins and the generation are checked. 21A §1.3 gives the reason: the pins can only be checked against the server's own list.

---

## 6. The tool server as its own OS user

### 6.1 The requirement

The tool server runs as a user that can't read the gate's keys and can't read or write its journal. Linux gives this for free when the user differs, because the gate's private directory is mode 0700. **Probed** in a Linux container with 21A's layout: another user could not read `keys.json`, append to the journal, list the directory, read the gate's `/proc/<pid>/environ` or list its open files, or signal the gate. The gate's own user, which is what a stdio upstream has today, read the key file.

So the question is only how the gate reaches a server that it didn't start.

### 6.2 The options

| Option | Isolation | Can another local user connect? | Can another local user pretend to be it? | Cost |
|---|---|---|---|---|
| **Started separately, reached by HTTPS on this machine (chosen)** | Full | Yes. The server must require the credential, and enforce mode tests that | No: no trusted certificate | Setting up a certificate |
| The same over plain HTTP | Full | Yes | **Yes, while the port is free.** Probed: once the server stopped, the agent's user could open its port | The credential and the results are exposed |
| A Unix socket | Full | Only if file permissions allow it | Only with write access to the directory | A second kind of connection and its own checks |
| The gate starts it and changes user | Full | No | No | Not possible: the gate would need privileges that the `privileges` check forbids |
| A stdio wrapper (`sudo -u tool …`) | Full. Probed: the server ran as the other user and answered over the pipes | No | No | See below |

**The `sudo` wrapper, honestly.** It works, and it is attractive for servers that speak only stdio. Three things keep it out of 2.0:

- `sudo` is on MCPack's refused list of programs, on purpose. Accepting it means judging a second grant with the same care as the first.
- **Stopping it isn't reliable.** In the probe the server ignored `SIGTERM`. After `SIGKILL`, `sudo` was gone and the server was still running with no parent watching it.
- `sudo` dropped the variables MCPack gave it, so `secretFiles` wouldn't reach the server.

From reading the code, an operator could name `sudo` in `declaredPrograms` today. I didn't run that through the gate, and the docs won't recommend it.

### 6.3 The documented deployment **[DOCUMENTED]**

It adds a third account to 21A's reference layout.

| Path | Owner and mode | Holds |
|---|---|---|
| `/opt/mcpack-tool` | root, no group or other write | The tool server's code |
| `/srv/mcpack-tool` | mcpack-tool 0700 | Its data, its certificate and private key, and its own copy of the credential |
| `/opt/mcpack-gate/tool-ca.pem` | root:root 0644 | The CA certificate, named by `caFile` |
| `/srv/mcpack-gate/private/tool-token` | mcpack-gate 0600 | The gate's copy of the credential |

```sh
sudo useradd --system --user-group --home-dir /srv/mcpack-tool --no-create-home --shell /usr/sbin/nologin mcpack-tool
```

1. **The account** is in no group of the gate's or the agent's, and has no `sudo` grant. The agent's user must not be able to act as it either, or it could read the credential.
2. **The certificate.** The operator creates a CA, signs one server certificate for `localhost` and `127.0.0.1`, installs both, and **deletes the CA's private key**. Without that key, nobody can make a second certificate that the gate would accept. Renewal repeats the step with a new CA, which is a new generation.
3. **The credential** is 32 random bytes in hex, written to two files, one for each user. The server must refuse every request without it.
4. **The server is started by the system's service manager** as `mcpack-tool`, from a root-owned service file, and listens on `127.0.0.1` only.
5. **The gate** names `https://localhost:<port>/mcp`, the token file and the CA file.

**The credentials of the service behind the tool server** (a payment provider's key, for example) now belong to `mcpack-tool`. The gate never holds them. That is better than `secretFiles`, where the gate does.

**A server that supports only plain HTTP** needs a TLS front that runs as `mcpack-tool`, with the server behind it on a Unix socket in `/srv/mcpack-tool`. If the server can only listen on a port, that port is open to every local user, and MCPack can't see it. The docs say so and don't call that layout safe.

**In a container.** A server in a container on the same machine, with its port published on `127.0.0.1`, follows the same rules. The container must not mount the gate's directories.

### 6.4 Who can do what

| Local user | Reads the gate's keys or journal | Calls the tool server directly | Pretends to be the tool server |
|---|---|---|---|
| The agent's | No | It can connect, but has no credential, so it is refused | It can take the port if the server is down. It has no trusted certificate, so it receives nothing |
| The tool server's | No | It is the server | It is the server |
| The gate's | Yes | Yes | No |
| Root | Yes | Yes | Yes |

A user who takes the port while the server is down can stop the service from working, but can't read or forge anything. Calls are then *not sent*, and stderr names the certificate problem.

### 6.5 What a stdio upstream gets in 2.0

`docs/proxy.md` and `docs/enforce-mode.md` will say this, near the top of each section about upstreams:

> A stdio tool server runs as the gate's own OS user. It can read the gate's deployment keys, and read and change its journal. In enforce mode MCPack checks that its code belongs to root, so an agent can't replace it. It doesn't contain a tool server that is malicious, or that an agent can trick into reading or writing files. For that, run the server as its own user and give MCPack its URL.

Nothing in the stdio code changes.

---

## 7. Pins, `_meta`, modes and operations

### 7.1 `mcpack manifest pins` from a URL **[PUBLIC, STABLE]**

A third form beside the two that exist:

```
mcpack manifest pins --upstream <id> --url <https-url> [--bearer <file>] [--secret-header <Name>=<file>]... [--ca <file>] [--timeout-ms N] [--json]
```

- `--bearer <file>` is short for `Authorization` with the scheme `Bearer`. `--secret-header` sends the file's content as it is.
- The URL, headers and files follow §1's rules and §2's connection, through the same code as the gate.
- Run it as the gate's user, because the credential file must belong to the user who reads it.
- `--url` can't be combined with `--tools`, `--env` or a command after `--`. `--bearer`, `--secret-header` and `--ca` need `--url`. `--bearer` and a `--secret-header` named `Authorization` can't be combined. Each of these mistakes exits 2.
- The output is today's. The exit codes are the existing ones: 2 for usage, a bad URL included; 3 when the server answers something that can't be pinned; 4 when a file can't be read or trusted, or for a connection, certificate, redirect, HTTP status or timeout problem. Messages are §2.7's texts without the `MCPack: ` prefix.
- It opens a session, lists every page, ends the session, and calls no tool.

### 7.2 Tool drift

| When | What is compared |
|---|---|
| Startup | The manifest's pins against the server's list, as today |
| Each new session (§3.6) | The new list against the startup list |
| Between those | **Nothing.** A changed tool is called with its old definition, and the server decides |

A remote server can change what a tool *does* without changing its description at any time. Pins never protected against that, for stdio either. With stdio the operator controls the code on disk. With a remote server somebody else may. `docs/proxy.md` says this in its first section on remote servers.

### 7.3 `_meta`

21A's rules apply unchanged, because they work on the message and not on the transport: what is forwarded in each mode, what is stripped, and MCPack's own two keys written last. `_meta` travels in the JSON body only. MCPack doesn't copy `traceparent` or any other key into an HTTP header.

### 7.4 Progress

The server sends progress on the call's own event stream, and the SDK client matches it by token, so 21A's relay works as it is. A server that answers with plain JSON sends no progress. Progress restarts the silence limit (§2.6), not the tool's handler timeout.

### 7.5 Metrics **[PUBLIC, STABLE, additive]**

```ts
/** Proxy mode with an HTTP upstream; null otherwise. Counts since this copy started. */
readonly upstream: null | {
  readonly answered: number;   // calls with a JSON-RPC answer
  readonly refused: number;    // calls answered with one of the refusal statuses
  readonly notSent: number;
  readonly unknown: number;
  readonly sessions: number;   // sessions opened, the first included
  readonly redactions: number; // messages the credential was removed from
};
```

Only `tools/call` requests count in the first four. A call the gate cancelled counts as `unknown` if its request was written, and otherwise as `notSent`, whatever the gate recorded.

### 7.6 Operator lines **[DOCUMENTED]**

On stderr, one line when the state changes and at most one line a minute for each kind:

```
MCPack: upstream "<id>" can't be reached (<code>); calls are answered as not run until it can.
MCPack: upstream "<id>" has a certificate MCPack doesn't trust (<code>); calls are answered as not run.
MCPack: upstream "<id>" refuses MCPack's credential (HTTP <status>).
MCPack: upstream "<id>" answers again.
MCPack: upstream "<id>" ended the session; a new one is open.
MCPack: upstream "<id>" now lists other tools than at startup; every call is refused until a restart. Review them with mcpack manifest pins.
```

A remote server's own logs aren't on the gate's stderr, unlike a stdio server's.

### 7.7 Watch and enforce

| | Watch | Enforce |
|---|---|---|
| URL rules, TLS, redirects, at most once, the search for the credential | Same | Same |
| Credential and CA files | The file's own type, owner and mode | Also every directory above it, through `owner` and `mode` |
| The same-machine rule | Doesn't run | Refuses the start |
| `upstream` check | Reported, for a gated deployment | Must not be `fail` |
| "Not sent" | Watch charges no quota. The caller sees the failure, and the `completed` record is today's | §3.4 |

Watch mode adds one risk to know about: the agent normally shares the gate's user, so it can read the credential file. That was already true of `secretFiles`.

---

## 8. Tests, success criteria and the example

### 8.1 The local HTTPS test server

Two servers, both over `node:https` on `127.0.0.1` with a port the system picks:

- **`test/support/https-upstream.ts`**: a hand-written fault server for unit and integration tests. It answers `initialize`, `tools/list` and `tools/call`, plays one fault per tool name, and records every request it receives, so a test can count sends.
- **`examples/e2e/https-upstream.mjs`**: a real MCP server built on the SDK (`NodeStreamableHTTPServerTransport` from `@modelcontextprotocol/node`), with `counting-upstream.mjs`'s two tools and ledger. It requires its token. The example, the `e2e-example` job and the `separate-user` job use it.

**Certificates** are made at run time with `openssl`: a CA, a server certificate signed by it for `localhost` and `127.0.0.1`, and a second, untrusted pair. They are valid for one day, live in the run's temporary directory, and are never written to the repository. Node can't create certificates by itself, and a key kept in the repository would expire and set off secret scanners. **Probed** with OpenSSL and with macOS's LibreSSL 3.3.6. A missing `openssl` fails the tests and never skips them.

### 8.2 Test IDs

| ID | What it proves |
|---|---|
| **HU-C1** | Every row of §1.3 gives its exact text, before any file is read or connection opened. No refusal contains a marker secret placed in the URL, a header value or a key |
| **HU-C2** | Every file reason of §1.4 and §1.5, in both modes. A file is opened once, without following links |
| **HU-T1** | §2.2's environment table, in child processes, on both Node versions CI uses. The untrusted server receives nothing |
| **HU-T2** | Certificates that are expired, for another name, self-signed, or signed by a public CA while `caFile` is given: *not sent*, no request received |
| **HU-T3** | `NODE_DEBUG=*` in a child process: the credential isn't in stdout or stderr |
| **HU-T4** | Proxy variables set, with a listening fake proxy: it gets no connection |
| **HU-T5** | Each bound of §2.6, at the limit and one past it |
| **HU-O1** | One test for each row of §3.3 and each connection failure: the outcome, the text the caller sees, and **at most one `tools/call` received** |
| **HU-O2** | The rows of §3.1 that hang or send twice with the SDK's transport settle within a second here, with one send |
| **HU-O3** | A seeded run of 1,000 calls with random faults. The server's list and the evidence agree: no call was received twice, and no call recorded as not sent was received |
| **HU-O4** | *Not sent* for each `sideEffects` value, for a direct call and a run on approval: usage released, no dead letter, the rule IDs of §3.4. A stdio upstream that stops keeps today's outcomes |
| **HU-O5** | A cancel or handler timeout while connecting: the server receives nothing afterwards |
| **HU-S1** | A 404 on an open session: that call fails and isn't repeated. The next call opens one new session, and 20 calls that arrive together share it |
| **HU-S2** | Changed tools on the new session: every call is refused as *not sent* until a restart |
| **HU-S3** | `destroy()` with open calls: one `DELETE`, no process left waiting, within the bound |
| **HU-K1** | The credential echoed in a result, an `isError` result, a JSON-RPC error, a tool description, progress, an object key and a 401 body. It is in none of: the agent's results, evidence, journal bytes, metrics, stdout or stderr |
| **HU-E1** | The `upstream` check: `declared` with its exact detail, `upstreamCode` not needed, credential and CA files judged by `owner` and `mode` |
| **HU-E2** | The same-machine rule: no `secretHeaders`; a server that answers 200 without the credential; 401 and 403 accepted; the machine's own network address |
| **HU-F1** | Each row of §5.4's table. The stdio route's fingerprint is unchanged, against a stored value |
| **HU-P1** | `manifest pins --url`: each option rule, each exit code, and the same output as the stdio form for the same tools |
| **HU-M1** | `_meta` and progress over HTTP: 21A's cases, run against the HTTPS server |
| **HU-X1** | The example over HTTPS, and its self-test faults (§8.4) |
| **TU-1** | In the `separate-user` job, as `mcpack-tool`, each attempt fails: read `keys.json`, the credential file, the manifest and a journal file; append to the journal; create, rename or delete a file in its directory; list the private directory; open the gate's `/proc/<pid>/environ`, `mem` and `fd` |
| **TU-2** | The same attempts by the gate's own user succeed where they should, so TU-1 can't pass because a path is wrong |
| **TU-3** | A held refund, approved and run once, through the gate in enforce mode, with the tool server running as `mcpack-tool` |
| **TU-4** | As `mcpack-agent`: a direct call without the credential gets 401. With the server stopped, the agent's user opens the port with its own certificate, the gate sends it nothing, and the call is recorded as not sent |

HU-O1, HU-O2 and HU-M1 also run in CI's SDK floor cell (2.4.0).

### 8.3 Success criteria

| Requirement | Criterion | Shown by |
|---|---|---|
| REQ-v2-http-upstreams | A proxy gate fronts a remote MCP server over HTTPS in watch and enforce mode | HU-X1 (watch), TU-3 (enforce) |
| | The credential never reaches the agent, an evidence record or a log | HU-K1, HU-T3, HU-C1 |
| | The credential goes only to the configured server, over verified TLS, whatever the environment | HU-T1, HU-T2, HU-T4 |
| | No call is sent twice, and every call ends as not sent, answered or unknown | HU-O1, HU-O2, HU-O3, HU-S1 |
| | The example and CI run it against a local HTTPS server, with no real credentials | HU-X1 |
| | Pins can be made from a URL | HU-P1 |
| REQ-v2-upstream-user | A documented deployment runs the tool server as its own OS user | §6.3 in `docs/enforce-mode.md`, built by the job's scripts |
| | That user can't read the gate's keys or read or write its journal | TU-1, TU-2 |
| | The agent can't go around the gate or take the server's place | TU-4, HU-E2 |

### 8.4 The example

`npm run example:e2e -- --upstream https` runs the same story as today, with the gate connecting to `https-upstream.mjs` by URL. Every existing check applies: each call delivered exactly once, arguments as sent, and the evidence verified. It adds one check, that the token appears in none of the run's files or output except the two token files. The stdio form stays the default.

The `e2e-example` job runs both forms on Linux and macOS. New self-test faults, each of which must make the run fail with its own line:

- `https-deliver-twice`: the server records a call twice;
- `https-echo-token`: the example's auditor is given an output that contains the token;
- `https-wrong-ca`: the gate is given another CA.

---

## 9. Threats

| # | Threat | Mitigation, or the documented limit |
|---|---|---|
| 1 | Someone on the network reads or changes calls | TLS 1.2 or later, always verified (§2.2) |
| 2 | An environment variable turns verification off or adds a proxy | Explicit settings and MCPack's own agent (§2.2). In enforce mode the environment is fixed too |
| 3 | The server sends the gate, and its credential, elsewhere with a redirect | Never followed (§2.4) |
| 4 | A false name lookup | The server there has no trusted certificate, so it gets nothing (§2.5) |
| 5 | A public CA issues a certificate for the host wrongly | **Limit.** `caFile` narrows the trust for a private server. There is no certificate pinning in 2.0 |
| 6 | A call runs twice | §3.5. **Limit:** a retry inside the server's own infrastructure |
| 7 | A call that ran is reported as not run | "Not sent" is only possible before the first byte (§3.2); HU-O3 checks it against the server's own list |
| 8 | A call waits without end | The silence limit, the size limit, and an outcome for every answer (§2.6, §3.3) |
| 9 | The credential shows up in a log, an error or evidence | §4.2, and headers added late (§2.3) |
| 10 | The server repeats the credential to the agent | Removed from every message (§4.3). **Limit:** an encoded form |
| 11 | The credential is put in the URL, which the agent can read | Common names refused (§1.2). **Limit:** unusual names, or one in the path |
| 12 | The agent calls a server on the same machine directly | The credential is required, and enforce mode tests it (§5.3). **Limits** listed there |
| 13 | The agent calls a server elsewhere directly | **Limit.** MCPack can't see the network. The server must require the credential, and the agent must not have another one |
| 14 | Another local user takes the tool server's port | No trusted certificate, so nothing is sent (§6.4). Service stops, safely |
| 15 | The CA's private key is left on the machine | The docs say to delete it. **Limit:** MCPack can't check that |
| 16 | A compromised tool server reads the gate's keys or journal | As its own user it can't (§6.1). **Limit:** a stdio server can (§6.5) |
| 17 | A compromised tool server lies in its results | **Limit,** as for every upstream. MCPack records what it answered |
| 18 | The server changes its tools while the gate runs | Compared at each new session (§3.6). **Limit:** not between sessions |
| 19 | The server sends a very large or endless answer | 10 MiB and the silence limit. A trickle of bytes is ended only by the tool's handler timeout. **Limit:** a tool without one |
| 20 | Hidden instructions for the model in a remote server's results | **Limit,** as for every upstream. Response rules are 21C's |
| 21 | Two copies use different credentials or servers | The fingerprint refuses the second (§5.4) |
| 22 | A session ID is stolen from a log | Never logged (§3.6) |

---

## 10. Build plan

Eight PRs, each with its docs and CHANGELOG lines. The sizes are my estimates of source and tests. `transport: 'http'` stays refused until PR 3, so `main` never has a half-working option.

| PR | What | Size | Needs |
|---|---|---|---|
| **1. The transport** | `upstream-http.ts` with the event-stream reader, bounds, outcomes and cancel; the fault server and certificate helper. HU-T1 to HU-T5, HU-O2, HU-O5 | 1,000 | None |
| **2. Configuration and files** | The type, validation, credential and CA files, and the search for the credential in replies. HU-C1, HU-C2 | 850 | None |
| **3. Proxy mode over HTTP** | The backend, sessions, the same-machine rule, startup refusals, operator lines, metrics, fingerprint. Watch mode works. HU-O1, HU-S1 to HU-S3, HU-E2, HU-F1, HU-K1, HU-M1 | 1,000 | 1, 2 |
| **4. "Not sent"** | The mark, both settlement paths, rule IDs, the evidence vocabulary page. HU-O3, HU-O4 | 550 | 3 |
| **5. The enforce check** | `upstream` for a URL, `upstreamCode` optional, path sets, `declaredPrograms`' refusal. HU-E1 | 450 | 3 |
| **6. Pins from a URL** | The command, its help and docs. HU-P1 | 450 | 3 |
| **7. The example** | `https-upstream.mjs`, the `--upstream https` form, three faults, the CI steps. HU-X1 | 700 | 4, 6 |
| **8. The tool server's own user** | Account and layout in the `separate-user` scripts, TU-1 to TU-4, `docs/enforce-mode.md`'s deployment, the stdio statement | 850 | 5, 7 |

- **If PR 3 grows past 1,000 lines,** sessions (§3.6) become their own PR after it. Until that lands, an ended session needs a restart.
- **Models.** PRs 1, 3, 4 and 5 are security or settlement code, and suit Opus. PRs 2, 6, 7 and 8 have clear checks and suit Sonnet, with an Opus QA pass on 2 and 8.
- **At the end:** one full run on the SDK floor, and one manual check against a hosted MCP server with a test account, if the board wants it. It isn't required, and CI never does it.

---

## 11. What was probed, and what wasn't

**Probed for this draft,** on macOS with Node 22.23.3 unless stated. The probes are throwaway scripts, not in the repository; the tests in §8.2 replace them.

- §3.1's table, with SDK client 2.4.0 and 2.6.0.
- §2.2's environment table and the proxy case. The `NODE_TLS_REJECT_UNAUTHORIZED=0` row also ran on Node 22.13.0 in a Linux container.
- `NODE_DEBUG` with headers given early and late.
- Global `fetch` against a silent HTTP server: it failed after 301 s.
- A 60-line prototype of §2.1's transport, under the SDK's `Client`: the faults of §3.1, a stopped server and a pretender on its port, on SDK 2.4.0 and 2.6.0, and on Node 22.13.0 (with SDK 2.4.0) and 22.23.3. Every failure settled, and each `tools/call` was sent at most once.
- A new connection against a reused one on loopback: medians of 0.76 ms and 0.08 ms over 300 requests.
- §6.1's file, process and signal checks, the port takeover, and the `sudo` wrapper (sudo 1.9.13p3), in a Debian container.
- Certificates made with OpenSSL 4.1.1 and LibreSSL 3.3.6.

**Not verified:**

- Any real hosted MCP server: whether each accepts HTTP/1.1, how often it ends sessions, and whether it answers a missing credential with 401.
- An outcome over a real network with loss, and a peer that vanishes without closing.
- The service file for the tool server, and a TLS front for a plain HTTP server.
- A server in a container with a published port, against the same-machine rule.
- `sudo` as a declared program through the gate, and `sudo` configured to use a pseudo-terminal.
- Memory and speed of the credential search on a 10 MiB reply.
- Enforce mode on WSL, which stays experimental.

---

## 12. Later

In no fixed order, and none is promised:

1. Tokens MCPack obtains and renews itself (OAuth client credentials first, consent screens after).
2. Resuming an interrupted event stream. It is a GET that replays an answer, so it can't run a call twice, and it would turn some *unknown* outcomes into answers.
3. Reusing connections, as an option.
4. A Unix socket to a tool server on the same machine.
5. Starting a stdio tool server as another user.
6. Client certificates, and pinning a server's key.
7. A route through a company proxy, set in the configuration and never from the environment.
8. Plain headers with values in the configuration.
9. Checking the tool list again on a timer.
10. Showing which OS user owns a local server's port. On Linux `/proc/net/tcp` gives it, and the gate's user could read it in the probe.
11. Several upstreams, HTTP/2, and servers that serve only protocol 2026-07-28.

---

## 13. What the board signs

1. Decisions 1 to 8.
2. The configuration type and its refusals (§1), and the connection rules (§2).
3. The three outcomes and the table of answers (§3), with amendment A-21B-3.
4. The credential's rules and their stated limit (§4).
5. The enforce check's `declared` status, the same-machine rule and the generation rules (§5), with amendments A-21B-2, A-21B-4 and A-21B-5.
6. The separate-user deployment and the statement about stdio (§6).
7. Pins from a URL, the metrics and the operator lines (§7), with amendment A-21B-6.
8. The tests and success criteria (§8), and the build plan (§10).
