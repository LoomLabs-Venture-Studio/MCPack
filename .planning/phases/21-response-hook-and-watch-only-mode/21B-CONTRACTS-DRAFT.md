# Phase 21B: Contracts draft: remote tool servers

**Status:** SIGNED by the board on 2026-12-26, with option (a) in all seven decisions. Revised that day after the first review round, and corrected after one independent re-check of the serious fixes (`21B-REVIEW-RULINGS.md`). Those last corrections haven't been reviewed again; each build PR's tests and QA check them. **The additions dated 2026-12-28** (§1.2 and §1.3, §1.4, §2.6, §3.6, §4.3, §5.3; from QA of PRs 7 and 8) **were approved by the board that day** ("approve the changes"). A change to this text goes back to the board.

**Note (2026-12-31):** §4.3 and A-21B-6 are overtaken by `docs/contracts.md` §4.5 since #117: from an HTTP upstream, a key of a message's own `_meta` that contains the session ID is removed, and the reply is no longer withheld for it.

**What this is:** every contract 21B adds before its code: proxy mode to a remote MCP server over HTTPS, a tool server that runs as its own OS user, and approvals that end when the server or its credential changes. Engineers build from this text. Where code and signed text disagree, the code changes, or the question goes back to the board.
**Code baseline:** `36522ff` on `plan/21b-planning`; no source file has changed since. File and line references are to that code. "SDK" is the installed `@modelcontextprotocol/client` 2.6.0 (`dist/index.mjs`), compared with 2.4.0 where it matters.
**Reads with:** `ROADMAP.md` (Phase 21B), `21-CONTEXT.md` (decisions of 2026-12-16, 2026-12-22 and 2026-12-26), `21A-CONTRACTS-DRAFT.md` (§1), `docs/proxy.md`, `docs/enforce-mode.md`, `docs/contracts.md`, `docs/evidence-rules.md`.

---

## Summary

**What the operator gets.** A proxy gate can name a tool server by URL instead of by command:

```js
upstreams: [{
  id: 'billing',
  transport: 'http',
  url: 'https://mcp.example.com/mcp',
  headers: { 'X-Org-Id': 'acme' },
  secretHeaders: { Authorization: { scheme: 'Bearer', file: '/srv/mcpack-gate/private/billing-token' } },
}]
```

Everything behind the gate stays as it is: roles, plans, holds, evidence, tool pins, watch and enforce mode.

**How it works, in eight points.**

1. **MCPack uses its own small HTTPS client, not the SDK's.** The SDK's transport can send one call twice, follows some redirects, and in four of the failures tried leaves a call waiting without end (§3.1).
2. **Each call is one HTTPS request on a new connection, sent at most once.** The credential is sent only after the server's certificate has been verified. Nothing is retried, resumed or redirected.
3. **Every call ends in one of three ways.** *Not sent*: nothing left the gate, so this attempt didn't run. *Answered*: the tool replied. *Unknown*: something was sent and no tool answer came, an HTTP refusal such as 401 included, so the call may have run.
4. **The credential stays in the gate's private files.** It isn't put in a log, an evidence record, an error or a metric. If the server repeats it in a reply, MCPack withholds the whole reply.
5. **Environment settings can't weaken the connection.** MCPack gives Node its trusted certificates, its verification setting and its ciphers explicitly (§2.2).
6. **Changing the server or its credential ends the approvals given for the old one** (§5.5). The board decided this. Each ended approval gets its own evidence record, except after some changes of MCPack's own keys (§5.5).
7. **A tool server under its own OS user is started separately and reached by URL.** The operating system keeps it out of the gate's keys and journal.
8. **A stdio tool server still runs as the gate's own user.** The docs will say so plainly. Point 6 applies to it too, if the board accepts Decision 7.

**What it costs.** Fourteen PRs (§10), no new runtime dependency, about 700 lines of connection code that MCPack then owns, and one extra connection setup per call.

**The biggest risks.**

- **A tool server that accepts calls without a proper credential lets the agent go around the gate.** Enforce mode tests for the common mistakes, and can't find all of them (§5.3, Decision 5).
- **MCPack can't see what a remote server runs, or notice when it changes between checks.** Tool pins are compared at startup and at each new session only (§7.2).
- **A call whose connection drops, or that the server refuses, becomes work for an operator,** because MCPack can't know whether it ran. Remote servers will make this more common (Decision 3).

---

## Decisions for the board

**Answered (board, 2026-12-26): (a), the recommendation, in all seven.** The options stay below as the record.

**Already decided, and not asked again:**

- HTTPS only, with no redirects, and each call sent at most once (2026-12-16).
- A call that may have run waits for an operator, as today (2026-12-16).
- No sign-in with a consent screen (OAuth) in 2.0 (2026-12-16).
- A tool server can run as its own OS user (2026-12-22).
- **Changing a server's URL or credential ends every approval still waiting, and the agent asks again,** also when the new key is for the same account (2026-12-26).
- From 21A: changing a credential needs a new configuration number and a restart. One upstream per gate. Enforce mode runs on Linux.

**Seven decisions remained, and are answered above.** The rest of the draft is written with every recommendation accepted.

### Decision 1. Must a tool server on the same machine use HTTPS too?

MCPack reaches such a server through a numbered port on the machine. Any program there can open that port when the real server isn't running, and pretend to be it. HTTPS uses a certificate, a file that proves the server is the right one.

| Option | What it costs |
|---|---|
| **(a) HTTPS everywhere (recommended)** | About five commands at setup, and a server that supports HTTPS or a small HTTPS program in front of it. The certificate expires: if nobody renews it in time, every call stops, safely, until someone does |
| (b) Allow plain HTTP on the same machine | A pretender receives the credential and can forge results. It reverses "HTTPS only" for this case |
| (c) Connect through a private file instead of a port | A second kind of connection to build and test. Fewer servers are likely to support it (not surveyed) |

**Recommendation: (a).** Option (c) can be added later without breaking anything.

### Decision 2. What does a server that MCPack starts itself get in 2.0?

A "stdio" server is a program MCPack starts itself. It runs as the gate's own user, so it can read the gate's keys and change its journal (MCPack's own record of calls).

| Option | What it costs |
|---|---|
| **(a) No change, stated plainly (recommended)** | Operators who need separation must run the server under its own user and give MCPack its URL. A server that can only be started as a program needs a small bridge program too, also under that user, which MCPack doesn't supply |
| (b) MCPack starts it as another user through `sudo` | A second permission rule to check. In a test, force-stopping `sudo` left the tool server running with nobody in charge |
| (c) Refuse these servers in enforce mode | Breaks the layout that 21A signed, tested and documented |

**Recommendation: (a)**, with (b) on the later list.

### Decision 3. When MCPack is certain a call was never sent, what happens to it?

If the server is down, MCPack knows that nothing left the gate. Today's rules still treat it as "may have run": the usage stays counted against the limits, and an approved call becomes a case for an operator, who can run it again with one action, up to 8 runs in all.

| Option | What it costs |
|---|---|
| **(a) Record it as never sent and give the usage back (recommended)** | An approval is used up. After an outage the agent asks again and a person approves again, where today an operator could run the call again. A tool with a time limit under 10 seconds can run out of time first, and then still counts as "may have run" |
| (b) The same for direct calls, but an approved call still goes to an operator, who can run it again | Every approved call that meets an outage is an operator's case, though MCPack knows it didn't run. A company without an operator role can't use it |
| (c) Keep today's rule | During an outage, every call that can change something leaves usage to clear or a case to settle, though none of them ran |

**The same in all three:** if the server answers with an HTTP refusal, such as "wrong credential" (401) or "too many requests" (429), MCPack can't prove that nothing happened. Those calls count as "may have run". So a revoked key or an overloaded server uses up limits, and turns approved calls into operator's cases, until it is fixed.

**Recommendation: (a)**, for remote servers only.

### Decision 4. A new connection for every call, or shared connections?

| Option | What it costs |
|---|---|
| **(a) A new connection for every call (recommended)** | Time on every call: about 60 ms when one round trip to the server takes 30 ms, or 90 ms with the older TLS 1.2, plus a name lookup. On one machine, under 1 ms. Some hosts limit how many new connections a client may open, and a busy gate could reach that limit |
| (b) Keep connections open and reuse them | When a server closes a quiet connection just as a call goes out, nobody knows whether the call ran, and an operator must settle it |

**Recommendation: (a).** Reuse can be added later as an option.

### Decision 5. What if a server accepts calls without the right credential?

The agent could then call it directly, and the gate would protect nothing. Many small servers have no login at all. At each start in enforce mode, MCPack can knock twice, once with no credential and once with a made-up one. The server must refuse both.

| Option | What it costs |
|---|---|
| **(a) Refuse to start for a server on the same machine; print a warning for one elsewhere (recommended)** | Two extra requests per start; some services count the made-up one as a failed login. A same-machine server without a login can't be used in enforce mode. For a server elsewhere, someone has to read the warning |
| (b) Refuse to start in both cases | Also rules out public servers that need no login on purpose |
| (c) Explain it in the docs only | The mistake stays invisible until someone uses it |

**What the test can't find, in any option:** a server that checks the credential when a session opens but not on each call; a second, unprotected way in; a server in a container reached by the container's own address, which looks like another machine; and an agent that has a valid credential of its own.

**Recommendation: (a).**

### Decision 6. What happens when the remote server ends MCPack's session?

Hosted servers may do this when they are updated or restarted.

| Option | What it costs |
|---|---|
| **(a) Open a new session for the next call, after checking that the tools are the same (recommended)** | The call that met the ended session isn't repeated. It counts as "may have run": its usage stays counted, and an approved call becomes an operator's case. Anything the server remembered in the old session, such as a chosen workspace, is gone without notice. **If the update also changed a tool's name, description or inputs, every call is refused until someone reviews the change and restarts the gate,** and an approval given meanwhile is used up |
| (b) Require a restart, as for a stdio server that stops | The same cost for that call, and the gate stops working each time the hosted server is updated |

**Recommendation: (a).** The docs will say to use servers whose actions depend only on what each call contains.

### Decision 7. What else ends waiting approvals?

You decided that a new URL or credential ends them. Four neighbouring cases need the same answer or a different one. A "plan" is what an agent declares before it works, and it can hold an approval for many calls.

| Option | What it costs |
|---|---|
| **(a) Treat every setting that decides where a call goes, or as whom, the same way (recommended).** Plans end too. So do approvals for a server MCPack starts itself, when its command, arguments, variables or secrets change. An operator can still settle a call whose outcome is unknown, but can't run it again on the new server | Agents declare their plans again after such a change. Upgrading a stdio server by changing its command line ends its approvals. If MCPack's own keys were changed too, some ended items get no evidence record of their own (§5.5) |
| (b) Only what you decided: waiting approvals of remote servers | An approved plan, or an operator's "run again", could still act on another account. That is today's gap, and stdio servers keep it |
| (c) Any change to the server's settings, a renewed certificate and a time limit included | Routine maintenance, such as the yearly certificate renewal, also cancels approvals |

**Recommendation: (a).** The certificate file, the credential file's location, the time limit and the server's nickname would not cancel anything (§5.5).

---

## 0. Marks, amendments and scope

### 0.1 Marks

As in 21A §0.2 and `docs/contracts.md` §0.1: **[PUBLIC, STABLE]**, **[DOCUMENTED]**, **[INTERNAL]**. **Probed** means that somebody ran it for this draft; §11 says who and on what. **Proposal** marks text that depends on Decision 7.

### 0.2 Amendments to signed text

Every signed passage that changes. A PR that builds one changes the named passage in the same PR.

| # | Signed text | Change | Section |
|---|---|---|---|
| A-21B-1 | `MCPackProxyConfig.upstreams` (`src/types.ts:477`); `HTTP_UPSTREAM_REFUSED` (`src/proxy.ts:32`) | The array's type widens to `readonly (UpstreamConfig \| HttpUpstreamConfig)[]`. TypeScript code that reads `config.upstreams[0].command` must first check `transport`. The refusal is removed | §1 |
| A-21B-2 | 21A §1.3: `config.enforce.upstreamCode` is required in a proxy deployment | Required only for a stdio upstream | §5.1 |
| A-21B-3 | `docs/contracts.md` §6.3 "A lost connection" and §9.2 "A direct call with no answer" (`src/pipeline/reserve.ts:939-962`, `src/approvals/run.ts:481-500`) | An HTTP call that was never sent is `failed` and released, whatever the tool's `sideEffects`, unless an earlier attempt may have been sent | §3.4 |
| A-21B-4 | `docs/contracts.md` §6.3 and `docs/approvals.md`: a re-dispatch names the hold's latest execution, and the hold follows it | An execution that was never sent is skipped when "latest" is decided, and doesn't make the next `redispatch` a repeat. `ExecutionRecord` gains the optional `notSent` and `httpStatus` | §3.4 |
| A-21B-5 | `docs/evidence-rules.md:136`: `hold.failed` is "a tool without side effects" | It also covers a run that was never sent. New rule IDs: `quota.failed_not_sent`, `call.not_sent`, `hold.upstream_changed`, `plan.upstream_changed` | §3.4, §5.5 |
| A-21B-6 | `docs/contracts.md` §4.5: "`structuredContent` is the tool's data and is untouched" | Except a reply that repeats a credential or the session ID, which is withheld whole | §4.3 |
| A-21B-7 | `docs/manifest.md:78`: editing the generation "doesn't invalidate open plans"; `docs/contracts.md` §6 (stored records, the run's checks) | Holds and plans are bound to the upstream's address and credential, and end when either changes. `HoldRefusal` gains `upstream_changed`, a plan hold's record and view gain the optional `refusal` that a call hold's have. `hold.legacy` and `plan.legacy` also cover items a proxy gate stored before 21B. D-18-49 gains an exception: an item ended by this pass stops counting toward the person's limits | §5.5 |
| A-21B-8 | `docs/contracts.md` §13.4: when the `upstream` check reports `declared` | Also for a URL, not only for a declared program | §5.1 |
| A-21B-9 | `docs/contracts.md` §13.5: the fingerprint's route | A second form for HTTP. The stdio form keeps its bytes, so `fingerprint` stays 2 | §5.4 |
| A-21B-10 | `docs/contracts.md` §13.1, §15.1 (step 8) and §15.2; `mcpack enforce check` | The metrics section `upstream`; how an HTTP upstream closes; `mcpack manifest pins --url`; `--ca` | §3.7, §5.2, §7 |

`docs/contracts.md` §9.3 doesn't change: an HTTP refusal is MCPack's own text and never sets `toolError`. A withheld reply keeps the flag of the tool's own answer.

What isn't in 2.0 is in §12.

---

## 1. Configuration

### 1.1 The type **[PUBLIC, STABLE]**

`UpstreamConfig` (`src/types.ts:448-466`) stays as it is and keeps meaning a stdio upstream. A second type joins it:

```ts
/** One remote MCP server for proxy mode, reached over HTTPS (docs/proxy.md). @since v2.0 (Phase 21) */
export interface HttpUpstreamConfig {
  /** As a stdio upstream's: names it in evidence records, pins and refusals. */
  readonly id: string;
  readonly transport: 'http';
  /** The server's MCP endpoint. https only, on this machine too. No user name, password or fragment. Not private: never put a credential in it. */
  readonly url: string;
  /** Request headers that aren't secret, such as an organisation ID: name → value. At most 16. Never put a credential here. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Request headers that are secret: name → the file MCPack reads the value from, and an optional scheme.
   * `{ Authorization: { scheme: 'Bearer', file: '/…/token' } }` sends `Authorization: Bearer <the file's content>`.
   * Each file is read once at startup with the key file's checks. A reply that repeats a value is withheld. At most 8. POSIX only.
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

### 1.2 Validation

`readUpstreams` (`src/proxy.ts:212`) reads the entry's `transport` first and then applies that transport's own list of keys. All of this happens before the separate-OS-user check, before any file is read and before any connection.

**No refusal repeats what the operator typed**, except a file's path: a key, a header name or a value may be a credential in the wrong place. Refusals name an entry by its number, from 1, in the order given. The same holds for the snapshot that runs earlier: under `config.upstreams`, its labels (`src/enforce/snapshot.ts:118-119`) stop at `config.upstreams[0]`, and a getter's own error isn't attached as `cause`.

**The URL:**

- A string of 1 to 2,048 visible ASCII characters (0x21 to 0x7E) without a backslash, which Node's `URL` accepts. An international host name is written in its `xn--` form.
- The scheme is `https:`, and the text as given starts with `https://`, in any letter case, followed by something that isn't a `/`: `https:host`, `https:/host` and `https:///host`, which `URL` reads as `https://host`, are refused.
- The host is written without percent-encoding: no `%` between `//` and the next `/` or `?`.
- The port, when given, is 1 to 65535; the default is 443. Port 0 is refused because Node connects to 443 for it (probed).
- No user name, no password, and no `#`, an empty fragment included.
- A query is allowed, because some hosted servers choose features with one. Each parameter's name is taken from `url.searchParams`, so after percent-decoding, and compared as a *plain name* (below). One that is credential-like, or ends with `key`, `token`, `secret`, `password` or `signature`, is refused.
- IP addresses are allowed, IPv6 in brackets. The certificate must name that address.
- MCPack uses `new URL(value).href` everywhere, the fingerprint included.

**A plain name** is the name in lower case, without a leading `x-` or `x_`, and then without `-`, `_` and `.`. It is *credential-like* when it is one of: `key`, `apikey`, `accesskey`, `secretkey`, `privatekey`, `token`, `apitoken`, `accesstoken`, `authtoken`, `idtoken`, `refreshtoken`, `bearer`, `bearertoken`, `auth`, `authorization`, `secret`, `clientsecret`, `apisecret`, `password`, `passwd`, `pwd`, `pass`, `credential`, `credentials`, `sig`, `signature`, `jwt`, `pat`, `cookie`, `session`, `sessionid`. The configuration is root's but usually readable by everyone, the agent included.

**A credential in the URL's path isn't supported in 2.0,** and MCPack can't recognise one. `docs/proxy.md` says so.

**Header names**, in both options, are 1 to 64 HTTP token characters, and unique across both without regard to case. `_` counts as `-` there, for the reserved names and the reserved prefixes, because many servers read them as one; a name that is accepted is sent as written. MCPack or HTTP itself sets these, so they are refused: `Host`, `Accept`, `Accept-Encoding`, `Connection`, `Content-Encoding`, `Content-Length`, `Content-Type`, `Expect`, `Keep-Alive`, `Last-Event-ID`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `User-Agent`, and any name that starts with `Proxy-` or `Mcp-`.

**`headers`** also refuses a name whose plain name is credential-like or ends with `key`, `token`, `secret`, `password` or `signature`. A value is 1 to 1,024 characters from 0x20 to 0x7E and doesn't start or end with a space.

**The scheme**, when given, is a letter followed by up to 31 letters, digits or `-`.

*Added by the lead after QA of PR 8, 2026-12-28:* `_` is allowed after the first letter too (`Api_Key` could not be configured otherwise), and §1.3's text for a bad scheme reads `letters, digits, "-" or "_"`.

**An empty `headers` or `secretHeaders` object** counts as not given, in every rule that asks (§2.7, §5.1, §5.3).

*Changed on 2026-12-29 with the board's approval (22-PLAN.md, question 4):* the two `https://` and host bullets, the query endings and `_` as `-` above, and their rows in §1.3.

### 1.3 Refusals of the entry **[DOCUMENTED]**

`L` stands for `config.upstreams[0]`, `H` for `headers` or `secretHeaders`, and `<n>` is an entry's number. Texts shared with stdio (the array, the count, `id`) are unchanged.

| Case | Refusal |
|---|---|
| Another transport | `MCPack: L.transport must be 'stdio' or 'http', but it is <kind>.` |
| An unknown key, a stdio key such as `command` included | `MCPack: L has an unknown key (key <n>); with transport 'http' it accepts "id", "transport", "url", "headers", "secretHeaders", "caFile", "idleTimeoutMs".` |
| `url` isn't a string | `MCPack: L.url must be a string, but it is <kind>.` |
| Bad characters, too long, not a URL, or `https:///` | `MCPack: L.url must be an absolute https:// URL of at most 2,048 visible ASCII characters, without a backslash.` |
| Another scheme, or a value that doesn't start with `https://` | `MCPack: L.url must start with https://: MCPack sends tool calls and credentials only over verified TLS, on this machine too. See docs/proxy.md.` |
| Port 0 | `MCPack: L.url must have a port from 1 to 65535, or none.` |
| A user name or password | `MCPack: L.url must not hold a user name or a password: the configuration isn't private. Put the credential in a file and name it in secretHeaders.` |
| A fragment | `MCPack: L.url must not have a fragment (#).` |
| A percent-encoded host | `MCPack: L.url must name its host without percent-encoding.` |
| A query parameter that is credential-like or has such an ending | `MCPack: L.url has a query parameter named like a credential ("<entry of the fixed list, or the ending>"): the configuration isn't private. Put the credential in a file and name it in secretHeaders.` |
| `H` isn't an object | `MCPack: L.H must be an object of header names, but it is <kind>.` |
| Too many | `MCPack: L.H must name at most <16 or 8> headers, but it names <n>.` |
| A bad header name | `MCPack: L.H entry <n> is not named by a header name of 1 to 64 characters.` |
| A reserved header | `MCPack: L.H can't set <name from the fixed list>: MCPack or HTTP itself sets it.` For a prefix: `a header that starts with Mcp-` or `Proxy-` |
| The same header twice | `MCPack: L.H entry <n> names a header that is already given; header names ignore letter case, and "_" counts as "-".` |
| A credential-like name in `headers` | `MCPack: L.headers entry <n> is named like a credential: the configuration isn't private. Put the value in a file and name it in secretHeaders.` |
| A bad value in `headers` | `MCPack: L.headers entry <n> must be 1 to 1,024 printable ASCII characters, without a space at either end.` |
| A bad value object | `MCPack: L.secretHeaders entry <n> must be { file, scheme? }.` |
| A bad file path | `MCPack: L.secretHeaders entry <n>: file must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.` |
| A bad scheme | `MCPack: L.secretHeaders entry <n>: scheme must be a letter followed by up to 31 letters, digits or "-", such as "Bearer".` |
| `secretHeaders` on Windows | `MCPack: upstream "<id>": secretHeaders is POSIX only; on Windows a file's mode and owner don't say who can read it.` |
| A bad `caFile` | `MCPack: L.caFile must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.` |
| A bad `idleTimeoutMs` | `MCPack: L.idleTimeoutMs must be a whole number from 1000 to 3600000.` |
| `declaredPrograms` names an HTTP upstream | `MCPack: config.enforce.declaredPrograms[<n>].upstream names an upstream MCPack reaches by URL: only a program MCPack starts can be declared.` |

`checkDeclaredUpstreams` runs on the snapshot before `readUpstreams` (`src/serve.ts`, `src/proxy.ts:544`), so it reads `transport` itself, and its refusal comes first when both are wrong.

### 1.4 The credential files

Read where `secretFiles` is read today: after the separate-OS-user check and before anything is sent, in both modes. `readCheckedFile` (`src/keys/file-provider.ts:141`) does the file checks: not a link, a regular file, owned by the gate's user, no group or other access, at most 4,096 bytes. One trailing line break is removed.

Each failure refuses startup with `MCPack: upstream "<id>": secret file <n> (<path>) <reason>; see docs/proxy.md.` The reasons are today's, plus:

- `is under 8 bytes`: a tiny value is a mistake, and searching replies for it (§4.3) would withhold ordinary ones;
- `holds a character a header can't carry`: only 0x20 to 0x7E are allowed;
- `starts or ends with a space`;
- `already starts with its scheme`: the content starts with the entry's `scheme`, compared without regard to case, followed by a space (0x20). With the scheme `Bearer`, `bearer abc` is refused and `Bearer9f…` is not.

*Added by the lead after QA of PR 8, 2026-12-28:* an `Authorization` or `Proxy-Authorization` entry without a `scheme`, whose file's value holds a space or a tab (so it may start with a scheme, however written; a tab is refused by the rule for characters above), refuses startup in both modes with `MCPack: upstream "<id>": the file of secretHeaders.<name> starts with an authentication scheme; name it in scheme and keep only the credential in the file.`, because §5.3's second request would otherwise be refused for its form alone.

### 1.5 The CA file

It isn't secret, but whoever can change it decides whom the gate trusts. It is opened once without following a link (`O_NOFOLLOW`), and must be a regular file of at most 256 KiB, owned by root or the gate's user, and not writable by group or others. In enforce mode it must be root's (§5.2). On Windows the owner and mode rules are skipped, as for the key file.

**The PEM is parsed strictly.** Node's own reading is lenient in a harmful way. **Probed:** after one unreadable block, Node silently ignores every certificate behind it, so the number of certificates in the file isn't the number trusted. MCPack therefore:

1. accepts only `CERTIFICATE` blocks, with nothing between or around them but blank lines and lines that start with `#`;
2. reads each block with `new crypto.X509Certificate`, and refuses the file if one fails or isn't a CA certificate (`.ca` is false);
3. gives Node an array of its own re-encodings of the 1 to 16 certificates (`.toString()`), never the file's bytes.

Failures refuse startup with `MCPack: upstream "<id>": the CA file (<path>) <reason>; see docs/proxy.md.` The reasons are the file reasons above, with `is writable by group or others (mode <octal>)`, `is not owned by root or the user running MCPack` and `is over 256 KiB`, and: `holds no certificate`; `holds more than 16 certificates`; `holds a certificate that can't be read (block <n>)`; `holds a certificate that isn't a CA's (block <n>)`; `holds a private key`; `holds something other than certificates`.

**`caFile` replaces the public list; it doesn't add to it.** A company whose proxy or servers use its own CA names that CA's file. The system's certificate store isn't read, and the system's whole bundle won't fit in 16 certificates. The public list is the one built into the Node version in use, so it ages with it. `docs/proxy.md` says all of this.

---

## 2. The connection

### 2.1 The client **[INTERNAL; the behaviour PUBLIC, STABLE]**

`src/transport/upstream-http.ts` holds `UpstreamHttpTransport`, an implementation of the SDK's `Transport` interface over `node:https`, beside `UpstreamStdioTransport`. The SDK's `Client` stays on top of it, so the handshake, progress and result validation are the code stdio already uses (`connectClientBackend`, `src/backend.ts:642`). One transport and one client serve one session.

**`send()` for a request doesn't resolve until that request's answer has been delivered, and rejects when it can't be.** The SDK then fails exactly that call, with the transport's own error object. **Probed** on SDK 2.4.0 and 2.6.0.

**Each exchange has one flag, `sent`,** false at first and never reset. When the socket reports `secureConnect` (a one-time listener), MCPack does the following in one synchronous step, with no `await` and no callback in between:

1. If the exchange has already ended (cancelled, timed out, closed), destroy the socket and stop.
2. Check `socket.authorized`, and in enforce mode the address (§5.3). If either fails, end the exchange as *not sent*.
3. Add the secret headers, the session ID and the protocol version.
4. Clear the connection timer.
5. **Set `sent`.**
6. Call `req.end(body)`, the first write.

**A throw in steps 1 to 4** destroys the socket and ends the exchange as *not sent*. Nothing is ever thrown out of the listener, where it would stop the gate.

**Whatever happens after step 5 is never *not sent*,** a throw from step 6 included. `sent` is never worked out from a callback, `bytesWritten`, an error code or the phase of the connection. The first event that ends an exchange wins; later ones do nothing.

### 2.2 TLS and HTTP settings

Every request gives Node these explicitly:

| Setting | Value | Why |
|---|---|---|
| `rejectUnauthorized` | `true` | Overrides `NODE_TLS_REJECT_UNAUTHORIZED=0` |
| `ca` | The CA file's certificates, else `tls.rootCertificates` (the list built into Node) | Ignores `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `--use-openssl-ca` |
| `minVersion`, `maxVersion` | `'TLSv1.2'`, `'TLSv1.3'` | Not changed by a Node option |
| `ciphers` | The list below | Not changed by `--tls-cipher-list` |
| `ALPNProtocols` | `['http/1.1']` | One protocol to reason about |
| `insecureHTTPParser` | `false` | Not changed by `--insecure-http-parser` (probed) |
| `maxHeaderSize` | 16,384 | §2.6 |
| `agent` | MCPack's own `https.Agent` with `keepAlive: false`, `maxCachedSessions: 0` and `proxyEnv: undefined` | Never the global agent, no proxy, and the full certificate check on every connection |

```
TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256
```

The host name check is Node's own, and nothing turns it off. There is no option for any of these in 2.0. **Probed:** a server that offers only `AES128-SHA` is accepted with Node's defaults, and refused with this list, also under `--tls-cipher-list=AES128-SHA`.

**Probed**, with a server whose certificate comes from an untrusted CA. Did it receive the credential?

| Environment | Explicit settings | Node's defaults, or global `fetch` |
|---|---|---|
| Clean | No, refused | No, refused |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` | **No, refused** | Yes |
| `NODE_EXTRA_CA_CERTS=<that CA>` | **No, refused** | Yes |
| `SSL_CERT_FILE=<that CA>` with `--use-openssl-ca` | **No, refused** | Yes |

With `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` set, the global agent opened a tunnel through the proxy, and MCPack's own agent went straight to the server.

**What this doesn't claim.** These settings protect against leftover and accidental variables. Whoever controls the gate's environment in watch mode, or that of `mcpack manifest pins`, can load code into it, write the TLS session keys to a file (`--tls-keylog`), or turn on Node's own debugging output, which can show replies. In enforce mode the `launcher` check fixes the environment and Node's options.

**A network that requires a proxy isn't supported in 2.0.** A company proxy that opens TLS and signs with its own CA works if `caFile` names that CA. It then sees the credential and every call.

### 2.3 Request headers

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `Accept` | `application/json, text/event-stream` (the SDK's server answers 406 without both) |
| `Accept-Encoding` | `identity` |
| `User-Agent` | `mcpack`, without a version |
| `Content-Length` | The body's bytes |
| `Mcp-Session-Id`, `MCP-Protocol-Version` | On every request after `initialize`, once known |
| `headers`, `secretHeaders` | As configured |

**The secret headers and the session ID are added only in §2.1's step 3.** **Probed:** a server holding the port with an untrusted certificate received no request at all. The order also closes a leak: with `NODE_DEBUG=https`, Node prints the headers a request was created with to stderr. The credential appeared there four times when given early, and not once when added late.

**Cookies aren't supported:** `Set-Cookie` is ignored and none is sent back. A server behind a load balancer that needs a cookie to find its session won't work; `docs/proxy.md` says so.

### 2.4 No redirects

Any 3xx status ends the request. The `Location` is never followed and never shown. During startup the refusal says what to do (§2.7). During a call the outcome is *unknown*, because a 303 can mean "done, look over there".

### 2.5 Names and addresses

Names are resolved by the operating system for every connection, and MCPack doesn't pin the result. A wrong answer, or a resolver variable such as `HOSTALIASES` or `RES_OPTIONS`, leads to a server without the right certificate, so it can stop calls but can't read them. MCPack doesn't block private or loopback addresses: the URL is root's own choice, and no caller can change it.

### 2.6 Bounds and versions

| Bound | Value | When it is passed |
|---|---|---|
| Name lookup, TCP and TLS together | 10 s | *Not sent* |
| Startup in total: the login test (§5.3), `initialize`, every page of `tools/list` | 30 s | Startup is refused |
| Each request of the login test (§5.3), its connection included *(added by the lead after QA of PR 8, 2026-12-28)* | 10 s | No answer |
| A new session in total (§3.6) | 30 s | The attempt fails |
| Response headers | 16 KiB | *Unknown* |
| Response body: one JSON answer, or a whole event stream | 10 MiB, as a stdio message | *Unknown* |
| All pages of one tool list together | 10 MiB, 1,000 pages, 2,000 tools | Refused, or the attempt fails |
| Nesting of a message from the server | 256 levels | *Unknown* |
| Requests from the server on one event stream | 16 | *Unknown* |
| MCPack's replies to them | 4 at a time per session, 2 s each | The rest wait; a failure is ignored |
| Silence while waiting | `idleTimeoutMs`, restarted by any received byte | *Unknown* |
| The whole call | The tool's `handlerTimeoutMs`, as today | As today |

All but `idleTimeoutMs` and `handlerTimeoutMs` are fixed. **A tool without a `handlerTimeoutMs` has no total limit,** as today: it can wait as long as the server keeps sending something. A tool that works for more than five minutes without sending anything needs a larger `idleTimeoutMs`.

**The protocol version.** Over HTTP the client is created with `supportedProtocolVersions: ['2025-06-18', '2025-03-26']`. From 2025-11-25 on, a server may end a call's event stream on purpose and expect the client to fetch the answer with a GET, which MCPack never sends; every such call would be *unknown* though nothing failed. **Probed** on SDK 2.4.0 and 2.6.0: both offer 2025-06-18, and a server that closes its stream early at 2025-11-25 then answers on the call's own stream. **Limits:** a server that insists on a newer version is refused at startup, and one that closes the stream early anyway gives *unknown*.

*(Amended 2026-12-31, approved.)* **2025-11-25 is accepted too,** because some servers answer only that version. The client is created with `['2025-06-18', '2025-03-26', '2025-11-25']`: it still offers 2025-06-18, so a server that knows an older version is sent the same bytes as before, and 2026-07-28 and every unknown version are refused as before. The login test (§5.3), `mcpack manifest pins --url` (§7.1) and every later session (§3.6) follow the same rule. Each session has its own version, and its requests name it. A later session may answer another of the three than the first did: it is used if its tools are the same, since no rule of this contract depends on the version. **The limit:** a server at 2025-11-25 that ends a call's stream early makes that call *unknown* as soon as the stream ends. No GET and no second POST follows, and an approved call of a tool with side effects becomes a dead letter (with `sideEffects: 'none'` its hold ends `failed`). If it does that to `tools/list`, the start is refused. **Tested** on SDK 2.4.0 and 2.6.0.

### 2.7 Startup refusals **[DOCUMENTED]**

`<code>` is Node's error code, matched against `^[A-Z][A-Z0-9_]{0,63}$`, else `error`. None of these texts has the URL, a header or any of the server's words.

| Case | Refusal |
|---|---|
| Name lookup, TCP or the 10 s limit | `MCPack: upstream "<id>" could not be reached (<code>); nothing was sent to it.` |
| The certificate | `MCPack: upstream "<id>" has a certificate MCPack doesn't trust (<code>); nothing was sent to it. For a private or company CA, name its certificate in caFile.` |
| 401 or 403 | `MCPack: upstream "<id>" refused MCPack's credential (HTTP <status>).` or, without `secretHeaders`, `MCPack: upstream "<id>" needs a credential (HTTP <status>): name it in secretHeaders.` |
| 3xx | `MCPack: upstream "<id>" answered with a redirect (HTTP <status>); MCPack doesn't follow redirects. Put the server's final address in config.upstreams[0].url.` |
| Another failure before the handshake is complete | `MCPack: upstream "<id>" did not complete the MCP initialize handshake (<HTTP <status> or no usable answer>).` |
| No common protocol version | `MCPack: upstream "<id>" speaks none of the MCP versions MCPack uses over HTTP (2025-06-18, 2025-03-26, 2025-11-25).` *(Amended 2026-12-31, approved: 2025-11-25 added.)* |
| A bad session ID (§3.6) | `MCPack: upstream "<id>" gave a session ID that isn't 1 to 1,024 visible ASCII characters.` |
| A failed page of `tools/list`, the first included | `MCPack: upstream "<id>": tools/list page <n> failed (<HTTP <status>, JSON-RPC error <code>, or no usable answer>).` |
| A repeated cursor | `MCPack: upstream "<id>": tools/list repeats a page cursor, so its list can't be read to the end.` |
| One name, two definitions | `MCPack: upstream "<id>": tools/list gives one tool name two different definitions.` |
| A list over its bounds | `MCPack: upstream "<id>": tools/list is over MCPack's limits (10 MiB, 1,000 pages or 2,000 tools).` |
| The 30 s limit | `MCPack: upstream "<id>" did not finish its handshake and tool list within 30 s.` |
| A credential or the session ID in the handshake or the list | `MCPack: upstream "<id>" repeats MCPack's credential or session ID in its handshake or tool list; MCPack won't use it.` |
| No tools | Today's: `MCPack: no tools found on upstream "<id>".` |
| Enforce mode, on this machine, no `secretHeaders` | `MCPack: upstream "<id>" runs on this machine and config.upstreams[0].secretHeaders isn't given: any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.` |
| Enforce mode, on this machine, and it fails the login test | `MCPack: upstream "<id>" runs on this machine and didn't refuse a request <without a credential or with a wrong credential> (it must answer HTTP 401 or 403): any local user, an agent included, could call it without the gate. See docs/enforce-mode.md.` |

The optional client package is still needed. Its refusal is today's `PROXY_PEER_MISSING`.

---

## 3. At most once

### 3.1 What the SDK's transport does, and why MCPack doesn't use it

**Probed** with the SDK's `StreamableHTTPClientTransport` and `Client`, 2.4.0 and 2.6.0, against a local HTTPS server. Both versions behaved the same in every row. "Waiting" means the call had neither succeeded nor failed after 3 seconds, and nothing in the code would end it: MCPack gives forwarded calls a limit of about 24.8 days (`src/backend.ts:518`).

| The server | What happened to one `tools/call` |
|---|---|
| Answers 307 to another path on the same host | **Sent twice**, both times with the credential (SDK:1436) |
| Answers 421 | **Sent twice.** The second send is Node's global `fetch`, not the SDK |
| Ends the event stream without an answer | **Waiting** |
| Sends an event ID, then ends the stream | Asks for the rest twice with GET, gives up, then **waiting** (SDK:1578-1605, 1642) |
| Answers 202 to the call | **Waiting** (SDK:1795) |
| Answers with another request's ID | **Waiting** |
| Closes the connection, or cuts the JSON short | Fails at once, sent once |
| Answers 401 or 500 with the credential in its text | Fails, and the server's text, **with the credential, is in the error message**, which MCPack would put in the agent's result |
| Sends nothing at all for five minutes | Global `fetch` gives up by itself after 301 s (measured on `fetch` alone). No setting changes it |
| Is cancelled by the gate | A cancel notice is sent. The call's own connection stays open until the transport closes |

A custom `fetch` could fix the first two rows. The waiting calls come from the transport's own bookkeeping, and would have to be worked around from outside it.

### 3.2 The three outcomes **[PUBLIC, STABLE behaviour]**

They describe **one attempt**, and the line between them is §2.1's flag.

| Outcome | When | What the gate does |
|---|---|---|
| **Not sent** | The exchange ended before `sent` was set, or no exchange began: name lookup, no free socket, connection refused, the 10 s limit, a bad certificate, a refused address (§5.3), or no session (§3.6) | §3.4 |
| **Answered** | A result or a JSON-RPC error for this call, in a 200 response (§3.3) | As today: a result, or the tool's own error |
| **Unknown** | Everything else after `sent` was set, every HTTP refusal included | As a lost stdio upstream today (`isNoAnswer`): `uncertain` for a tool with side effects, or `failed` and released for one without. A run on approval becomes a dead letter with `lost_reply` |

**The gate's own aborts keep today's rule.** A call that timed out or was cancelled by its caller is settled as `uncertain` for a tool with side effects, even if it was still connecting: the gate settles it without waiting for the transport. That is stricter than needed, and safe.

### 3.3 Every HTTP answer

**To a call:**

| Answer | Outcome |
|---|---|
| 200, `application/json`, one JSON-RPC message that is this call's answer | Answered |
| 200, `text/event-stream`, with a message that is this call's answer | Answered as soon as that message arrives. MCPack then closes the connection |
| 200 with anything else: another content type, any `Content-Encoding`, a batch, broken JSON, invalid UTF-8, a response with another ID, or an end without an answer | Unknown |
| Every other final status, 202, 204, 3xx, 4xx and 5xx alike | Unknown, with the status |

- **This call's answer** is an object with `jsonrpc: "2.0"`, no `method`, exactly one of `result` and `error`, and an `id` equal to the request's **in type and value**. The SDK compares after `Number()` (`src-CwK0oHtt.mjs:5998`), so MCPack checks before it hands anything on.
- **A result that isn't a valid tool result** is the tool's invalid answer, as today.
- **The content type** is compared without its parameters and without regard to case. A `charset` other than `utf-8` is *unknown*.
- **Why every HTTP refusal is unknown.** A 401 or 429 usually means that the server did nothing, but a gateway can also send one after the work was done, and MCPack can't tell. An HTTP status is never the tool's answer, so it never sets `toolError` and stores no result (`docs/contracts.md` §9.3). The server's text is dropped.
- **`Retry-After`** is ignored. The agent decides whether to call again.
- **Informational responses (1xx)** are ignored, up to 16 on one exchange; the 17th makes it *unknown*. So does a 101: MCPack never asks for an upgrade.

**To a notification or a reply that MCPack sends:** any 2xx is success, whatever the body, of which at most 64 KiB is read. Anything else fails that message only. For `notifications/initialized` that fails the session; for others it is ignored.

**The event stream** is read as the HTML standard's event-stream format: strict UTF-8 across chunks, an optional byte-order mark, lines ending in CR, LF or CRLF, `data` lines joined with a line feed, one optional space after the colon, and comments ignored. `id` and `retry` are ignored. An event with empty data (servers send one first, to give an event ID) and an event whose type isn't `message` are ignored. An event cut off by the end of the stream isn't delivered.

**Other messages on a call's stream:**

- Notifications go to the SDK client. Progress is used (§7.4), and a tool-list change is ignored, as today.
- Requests, such as `ping`, go to the SDK client, also when their ID equals the call's. Its reply is a separate POST, within §2.6's bounds. The client announces no capabilities, so requests for sampling or user input are refused, as over stdio.

**Probed** through the SDK's `Client`, 2.4.0 and 2.6.0, with a prototype of this section. These settled as written, with one `tools/call` sent: a JSON and an event-stream answer, an empty first event, CR and CRLF line endings, another ID, a string ID for a numeric one, `ping` with the call's own ID, 5,000 pings (stopped after 16), 2,000,000 nested arrays, a compressed reply, a cut reply, a stream that ends without an answer, and the statuses 202, 307, 401, 421 and 503. Not probed: batches, invalid UTF-8, other content types and charsets.

### 3.4 Recording an attempt that wasn't sent, or was refused (A-21B-3 to A-21B-5)

**The mark.** The transport rejects with its own error classes: *not sent*, with one of four reasons, or *unknown*, with the HTTP status if there was one. The SDK passes them through unchanged (probed). `connectClientBackend` makes the failure result and marks it `isNoAnswer`, as today, and `isNotSent(result)` (a reason) or `httpStatusOf(result)`, kept beside `NO_ANSWER` in `src/backend.ts` by object identity. `filteredResult` carries them. `isNotSent` is never set once the gate's own signal has aborted. Stdio and wrap mode never set either.

**The reasons, and the words for them:**

| Reason | When | `<reason>` |
|---|---|---|
| `unreachable` | Name lookup, TCP, the 10 s limit | `the tool server could not be reached` |
| `untrusted` | The certificate, or the address rule of §5.3 | `MCPack could not verify the tool server` |
| `session` | The server answered, but no new session could be opened (§3.6) | `the tool server did not open a new session` |
| `tools_changed` | §3.6's latch | `the tool server's tools have changed, and its operator must review them` |

**"Not sent" is about one attempt, not the operation.** Usage goes back only if no earlier attempt of the same operation may have been sent. Otherwise the earlier uncertainty and its charges stay.

**A direct call of a tool with a rulebook entry:**

- **First attempt** (`attempt` is 1 on the operation record): the operation is `failed` and its usage released, whatever its `sideEffects`, in one durable commit with its evidence record.
- **A later attempt** (the retry of an uncertain `retryable` operation, `src/pipeline/reserve.ts:1243-1302`, which no 2.0 caller reaches): the operation goes back to `uncertain`, with its usage kept.
- **The caller sees** `Not run: <reason>. Nothing was sent, and its usage was given back. (decision <id>)`. The middle clause appears only when that commit succeeded. If it didn't (`update` returned `undefined`), the text is `Not run: <reason>. Nothing was sent. (decision <id>)`, and the reservation stays, as after a crash. A later attempt gets today's `QUOTA_TEXTS.uncertain`.

**Releases that meet each other are all made.** A release changes the plan's and the windows' shared records by compare-and-set, and today gives up after 16 tries (`SETTLE_ATTEMPTS`, `src/pipeline/reserve.ts:115`). **Shown** with today's code: of 64 calls that fail together, 48 keep their usage, get no final record, and can't be released by an operator. An outage makes calls fail together. So:

- A settlement that loses a compare-and-set to another one is tried again until it commits. It stops only when the journal refuses it for another reason or the gate is closing.
- One copy makes its own settlements that touch the same plan or window one after another, or several in one batch, so they don't compete.
- This holds for every settlement, runs on approval and stdio upstreams included. It closes today's gap for tools without side effects.

**A run on approval.** Each execution has its own operation and its own charges.

- **The execution** gets the outcome `failed` with `notSent: true`, its own usage is released, and its evidence is written, in one batch. There is no dead letter for it.
- **The hold follows its deciding execution:** the last one without `notSent`. Everywhere the code asks for the latest execution (`src/holds/hold-store.ts`, `src/approvals/dead-letter.ts`: settling, re-dispatching, late results), it uses this one.

| The deciding execution | The hold becomes |
|---|---|
| None: this was the first run | `failed`. Its request is deleted, the text below is stored as its result, and a `hold.completed` event is raised |
| `uncertain`: an operator had run a dead letter again | `uncertain` again, with the same `deadLetterUntil`, request and stored tool error. The earlier execution keeps its charges, and the operator can act on it again. One `hold.uncertain` event, this execution's only one |
| Settled or finished meanwhile | What that execution's outcome gives: `completed`, `not_done` or `failed`, with its final times taken now. The sealed request and the stored tool error are deleted and a `hold.completed` event is raised, as an operator's settlement does today |

- **Running it again after that.** The action log answers a repeat of the same action, on the same execution, by the same operator with the current status (`src/approvals/dead-letter.ts:759`). A recorded `redispatch` whose new execution is `notSent` doesn't count as a repeat: the same operator's next `redispatch` of the deciding execution starts a new run. While the new execution is running, or has any other outcome, a repeat still gets the current status.
- An execution that wasn't sent counts toward the hold's limit of 8. `worstHold` (`src/holds/admit.ts`) counts `notSent` and `httpStatus` on all eight.
- **The approval is used up** in the first row: the agent makes the call again and a person decides again. MCPack doesn't wait and retry.
- **If the batch can't be written**, the hold stays `executing` and the sweep makes it a dead letter (`copy_died`), as today. No text ever claims a release that isn't on disk.

**What the agent reads for a first run that wasn't sent:**

- At its check-back, the stored result, with `isError: true`: `Not run: <reason>. Nothing was sent, and its usage was given back. This approval is used up: call the tool again to ask for a new one. (decision <id>)`
- Once the result is no longer kept, status `failed` with the new text `HOLD_TEXTS.not_sent`: `This call was approved but never sent to the tool server, so it did not run. Its usage was given back. Call the tool again to ask for a new approval.` Today's `HOLD_TEXTS.failed` ("This call ran and returned an error") is never used for it: `check-back.ts` gives the new text when the hold is `failed` and has no deciding execution.

**A tool without a rulebook entry, and every tool in watch mode:** `Tool "<name>" failed: <reason>; nothing was sent.`

**A call the server refused with an HTTP status** is settled as any call without an answer. Only the words and the operator's view gain the status:

| Call | Text |
|---|---|
| Direct, with side effects | `Outcome unknown: the tool server answered HTTP <status> instead of a result. The call may have run, and its usage stays reserved. (decision <id>)` |
| Direct, `sideEffects: 'none'` | `Failed: the tool server answered HTTP <status> instead of a result. (decision <id>)` |
| No rulebook entry, or watch mode | `Tool "<name>" failed: the tool server answered HTTP <status> instead of a result; the call may have run.` Without a status: `Tool "<name>" failed: no answer from the tool server; the call may have run.` |
| On approval | Today's `HOLD_TEXTS.uncertain`. The execution gains `httpStatus`, which the operator sees in the dead letter's history |

**The evidence record of a call that was never sent.** It is the call's `completed` record, after its `authorized` record, and **`call.not_sent` among its rules is what makes it its own kind**: MCPack writes that ID for no other reason. (`call` is already a reserved prefix.)

| Call | `phase` | `outcome` | `rulesFired` | `facts` |
|---|---|---|---|---|
| Direct, with a rulebook entry | `completed` | `deny` | `quota.failed_not_sent`, `call.not_sent` | The call's own, by the evidence profile, as on its other records |
| On approval | `completed` | `allow` | `hold.failed`, `call.not_sent`. With an earlier execution still uncertain, the same record; that execution keeps its own `uncertain` record | The hold's own; `holdId` set |
| No rulebook entry, or watch mode | `completed` | `allow` | `call.not_sent` | As that path's `completed` record today |
| A later attempt of an uncertain operation | `uncertain` | `allow` | `quota.uncertain_error`, `call.not_sent` | The call's own |

None has `toolError`. `outcome` follows today's records on each path: it says what the gate decided, not whether the tool succeeded. The entries for `docs/evidence-rules.md`:

- `call.not_sent` | `completed`; `uncertain` | "The call never left the gate: MCPack couldn't reach or verify the tool server, or couldn't open a session with it. On an `uncertain` record, this attempt wasn't sent but an earlier one may have been. HTTP upstreams only."
- `quota.failed_not_sent` | `completed` (deny) | "A direct call was never sent. Its usage is released, also for a tool with side effects. With `call.not_sent`." The template `quota.failed_<cause>` gains `not_sent`.
- `hold.failed` gains: "Or a run on approval was never sent, whatever the tool's side effects; with `call.not_sent`."

**Analytics.** `getAnalytics()` counts a `completed` record with outcome `allow` as a call (`src/evidence/analytics-view.ts:95`). It leaves out records with `call.not_sent`, and `docs/analytics.md` says so.

**If the board picks Decision 3 (b),** the run on approval changes in one way: the execution is `uncertain` with the new `errorClass` `not_sent`, and the hold a dead letter. With (c), nothing in this section is built except the texts with a status.

### 3.5 What is ruled out, and how

| Way a call could be sent twice | Why it can't happen |
|---|---|
| Global `fetch` repeating a request on 421 | `fetch` isn't used |
| A redirect that keeps the method (307, 308) | Never followed |
| Retrying on a stale open connection | No connection is reused, and `node:https` doesn't resend by itself |
| A 401 followed by a new login and a resend | There is no login code |
| Resuming a stream | No GET is ever sent |
| A new session resending the call that found the old one ended | That call fails. Only later calls use the new session |
| Several addresses tried at once (`autoSelectFamily`) | Only TCP connections race. TLS and the request use the one that won |

Something behind the server, such as a load balancer that retries, can still run a call twice. MCPack can't see that. It sends `mcpack/idempotency-key` in `_meta` on the operations it names, as over stdio, for servers that choose to use it.

### 3.6 Sessions (Decision 6)

**What a session is.** One transport, one client, and the server's `Mcp-Session-Id` if its `initialize` answer has one: 1 to 1,024 visible ASCII characters, else the session is refused. The ID is treated as a secret from the moment it is read (§4). The backend holds at most one *current* session. A call keeps the session it started with.

**When it ends.** On a request that carried a session ID, **404** ends the session, and so does **400**, which many servers send instead (reported publicly; not tested here).

- **Only its own session.** The answer ends the session its request was sent on, compared by object, and only if that is still the current one. A late 404 from an old session changes nothing.
- **At most one new session a minute because of a 400.** A second 400 within 60 s of the last such ending leaves the session in place.
- **A replaced session that a 400 ended gets one `DELETE`** when its last call is done, because a 400 doesn't say that the server ended it; one that a 404 ended gets none, and neither does one whose ID the server also gave to another session in use, or one still there when the backend closes (§3.7). *(Added by the lead after QA of PR 7, 2026-12-28.)*
- **The call that met it** is *unknown*, as every HTTP refusal, and is never repeated.

**The next call opens a new session,** and calls that arrive meanwhile wait for the same attempt: a new transport and client, `initialize`, and every page of `tools/list`, in 30 s together.

- **Attempts start at most once a second,** by a steady clock: calls that need a session sooner wait for the next attempt together, within their own time limits, and one that gives up first is never sent; after a quiet second an attempt starts at once. *(Added by the lead after QA of PR 7, 2026-12-28.)*
- **A waiting call that times out or is cancelled** leaves the wait alone; the attempt goes on for the others. It was never sent, and it is settled by today's rule for the gate's own aborts.
- **The attempt fails** on any error, a failed first page included (`listAllTools` returns `[]` for one today, `src/backend.ts:561`, and isn't used here). The waiting calls are *not sent*, with the reason of the failure, and the next call tries again. **A failed list is never "changed tools".** If the server had already given this attempt a session ID, one `DELETE` ends that session, within 2 s and with its answer ignored; when the backend is closing, only the current session gets one (§3.7).
- **The tools must be the same.** Only a list read to its end is compared: its pins (`manifestToolPins`) with the startup list's, manifest or not. A complete list with no tools in it differs. If they differ, this copy refuses every later call as *not sent* (`tools_changed`) until a restart, ends the new session, and says so once on stderr.
- **It becomes current** only if the backend is still open and the attempt wasn't abandoned.

Calls still running on the old session finish there. A server without session IDs has nothing to end.

**One session serves every caller of the gate,** as one stdio connection does today. So a server that remembers something between calls, such as a chosen workspace, can let one caller's call change what another's does, and a new session forgets it. `docs/proxy.md` says: use servers whose actions depend only on each call's arguments and the credential.

**Probed** with a prototype on SDK 2.4.0 and 2.6.0: 20 calls together opened one session, three late 404s left it in place, a failed list healed on the next call, one waiter gave up without stopping another, and `close()` during an attempt left nothing installed and nothing open.

### 3.7 Cancelling and stopping

**The transport finds its request from the SDK's own notice.** For the protocol versions MCPack uses, the SDK doesn't give a transport the caller's abort signal: it sends `notifications/cancelled` through `send()` (`src-CwK0oHtt.mjs:6120`, 6144-6157), for a caller's cancellation, a handler timeout and its own timeout alike. `send()` intercepts that message before anything else and looks up `params.requestId` among the session's open exchanges, in the same synchronous step:

| The exchange | What happens |
|---|---|
| None, or already ended | Nothing is sent |
| `sent` is false | It ends, its socket is destroyed, and nothing is sent, neither the call nor the notice |
| `sent` is true | One `notifications/cancelled` POST on the same session, at most 2 s in total. Then the call's own connection is destroyed. A late answer is dropped, as today |

**Probed** through `Client.callTool({ signal })` on both SDK versions, while connecting and after sending. *(2026-12-31, approved: the same at 2025-11-25, tested on SDK 2.4.0 and 2.6.0 for a cancellation, a handler timeout and the SDK's own timeout.)*

**`handle.destroy()`**: runs are awaited first, as today. The backend's `close` then, in one step, marks itself closed, abandons an attempt in progress and destroys every open connection of every session. It then sends one `DELETE` for the current session, waits at most 2 s and ignores the answer. That is less than stdio's 4 s, so the bounds in `docs/contracts.md` §15.1 still hold.

**A crash** needs nothing new. Evidence is on disk before the request is written, and what a dead copy left behind is settled by today's rules.

---

## 4. The credential

### 4.1 Its path through the gate

1. Read from its file once, after the separate-OS-user check (§1.4).
2. The bytes are digested with the content key for the fingerprint and the binding (§5.4, §5.5), then zeroed, as `secretFiles`' are.
3. The header value stays in the transport's private field for the life of the process.
4. It is added to a request only in §2.1's step 3, and only for the one configured URL. No login or discovery address is ever contacted.

### 4.2 Where it must never appear

| Place | How |
|---|---|
| Configuration, command line, environment | It is named by file only. Credential-like names are refused in `url` and `headers` (§1.2) |
| MCPack's errors and stderr lines | Fixed texts with an error code or a status. Node's own error objects are never passed on or attached as `cause` |
| The agent's results | The server's error text is dropped (§3.3), and a reply that repeats it is withheld (§4.3) |
| Evidence records | They carry the upstream's `id`, never its URL or headers. Results aren't stored in evidence |
| Metrics | Counts only |
| The journal, the fingerprint and the binding | A keyed digest only |
| `handle` and the public API | `HttpUpstreamConfig` holds paths. The transport isn't exported |

The session ID follows the same table. A heap dump or a debugger on the gate shows both, as it shows the deployment keys. The gate's own user is the boundary.

### 4.3 When the server repeats it (A-21B-6)

Some servers print request headers in an error or a debugging tool. MCPack searches every message from the server before the SDK client sees it: every string and every object key, for the content of each credential file and for the session's ID. **It never edits a message,** because a changed name, schema, picture or `structuredContent` would be silently wrong. It withholds:

| The message | What happens |
|---|---|
| The answer to a `tools/call` | Its `result` or `error` is replaced by a result with one text, below. The call still counts as *answered* and is settled as the tool's own answer: `isError: true` stays only if the server's answer was an error |
| The answer to `initialize` or `tools/list` | Startup, the new session or `manifest pins` is refused (§2.7) |
| A notification or a request from the server | Dropped. A request still counts toward the 16 |

The text: `The tool answered, but its reply contained a credential that belongs to MCPack, so the reply is withheld. Do not call the tool again to see it; tell the operator.`

- Each withheld message adds one to `metrics().upstream.withheld`. The first in a minute prints an operator line (§7.6).
- Every message, on whichever session it comes, is searched for the ID of every session in use: the current one, one being opened, and an old one until its last call has ended and its `DELETE` or close is done; a new session's own ID is compared only with the credentials when it is kept, so a server may give the same ID again. *(Added by the lead after QA of PR 7, 2026-12-28.)*
- A session ID is searched for only if it has at least 16 characters: a shorter one would match ordinary text. A credential has at least 8 (§1.4).
- The walk is iterative and stops at 256 levels (§2.6). **Probed:** 9.8 MiB searched for nine values in 30 ms.

**The limits, stated in the docs.** It finds the exact value in a string. A server that encodes, splits or reverses it gets past the search, and so does a value printed as a JSON number, or the decoded name and password of a `Basic` credential. Such a server isn't leaking by mistake, and it has had the credential all along. **A tool that repeats its input lets the agent test guesses,** because a reply that holds the right value is withheld, so the docs advise a random credential of at least 128 bits.

### 4.4 Changing it

Write the new file, raise the manifest's `deployment.generation`, update `config.manifest.hash`, restart. The older copies finish their running calls with the old credential and stop, as today. **Waiting approvals and open plans end** (§5.5). If the service allows two valid credentials at once, no call fails during the change. If the old one is revoked first, calls get HTTP 401: each may use up its limits, and an approved one becomes an operator's case (§3.3).

**A gate without a journal or without keys** (roles only, no rulebook) has no generation, no holds and no fingerprint check. It uses the file it read at its start. Two such copies can run with different credentials, and nothing notices. `docs/proxy.md` says so.

---

## 5. Enforce mode, and what a change ends

### 5.1 The `upstream` check for a URL (A-21B-2, A-21B-8)

The check runs before anything starts, so it doesn't use the network. For an HTTP upstream it has no program, argument, working directory or environment to judge.

- **`upstreamCode` isn't required** when the only upstream is HTTP. If it is given, its paths are judged as today. `judgeUpstreams` (`src/enforce/checks/upstream.ts:483`) decides this before its test for a missing `upstreamCode` (line 488), which also catches watch mode.
- **The status is `declared`, never `pass`,** in enforce mode and in watch mode's report: MCPack can't see what the server runs.
- **The detail [INTERNAL]:** `upstream "<id>" is a server at <origin>; MCPack can't see what it runs`. `<origin>` is `https://host[:port]`, at most 128 characters. Without `secretHeaders` it ends with `; no credential is sent`.
- **No operator sees that detail,** so nothing may rely on it. The startup line of either mode prints only `upstream declared` (`checkItem`, `src/enforce/report.ts:64-65`). `mcpack enforce check` prints details for the checks it runs, but `upstream` isn't one of them: it prints `upstream not run here: …` (`src/enforce/cli.ts:71-75`). The detail stays on the internal `EnforceCheckResult`, for tests and for a later report.
- **No statement in `config.enforce.declaration` covers this,** and none is added. `toolsCannotActAsGateUser` is about acting as the gate's OS user; it says nothing about code MCPack can't see or an agent that calls the server directly. A new statement would be copied from an example without a thought. Instead, **every copy prints §7.6's first line at every start in enforce mode** with an HTTP upstream. `startProxy` prints it itself, before the login test and so before any request, through the operator log (`evidenceIo.log`, by default `console.error`): on stderr, never on stdout, and also when the start is refused later. It is a line of its own, not part of the check's report.

**What nothing here can judge**, listed in `docs/enforce-mode.md`: which code the server runs, who controls it and whether it changes; which user it runs as; whether the agent can reach it some other way (§5.3 finds some mistakes); and whether opening a session or listing tools has side effects, which 21A already forbids.

### 5.2 Files

`src/enforce/paths.ts` gains one contributor, shaped like `upstreamSecretFiles`:

- **Each `secretHeaders` file and its directory** join the private set: the gate user's, with no group or other access, under directories nobody else can write, except above a secret file a sticky directory of root's in memory.
- **`caFile`** joins the trusted set as a leaf: root's, along with every directory above it, and **not a link**, so the check and §1.5 agree.

`owner` and `mode` judge them with today's texts. The URL needs no check of its own: it is in the gate's script or a file listed in `config.enforce.paths`. `mcpack enforce check` takes the credential files with `--path`, and gains **`--ca <path>`** for the CA file, which `--path` would judge as private.

### 5.3 A server that lets others in (Decision 5)

In enforce mode only, at startup, after the credential is read and before the real session opens.

**The login test.** With `secretHeaders`, MCPack sends two `initialize` requests to the server, one after the other. Both have the plain `headers`. The first has no secret header. The second has each secret header with its scheme and 64 random hex digits in place of its value. **The server must answer 401 or 403 to both.** If either opens a session, MCPack ends it with one `DELETE`.

**On this machine** means that the connection's remote address, without an IPv4-in-IPv6 prefix or a zone, is a loopback address (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0`, `::`), the socket's own local address, or any address in `os.networkInterfaces()`, read for that connection. *Added by the lead after QA of PR 8, 2026-12-28:* so does a connection whose own local address is a loopback address.

| | On this machine | Elsewhere |
|---|---|---|
| No `secretHeaders` | Startup is refused | The second line of §7.6 (`without a credential`), once the real session has opened |
| The login test fails or gets no answer | Startup is refused | The second line of §7.6. If the real session then can't open, startup is refused as usual |
| The login test passes | Starts | Starts |

**On every later connection,** if the test didn't pass at startup and the address is now on this machine, the exchange ends before anything is written (§2.1, step 2): *not sent*, `untrusted`. So a name that later points at the machine doesn't get past the rule. *Added by the lead after QA of PR 8, 2026-12-28:* a pass counts only for the side it happened on, so a connection to this machine needs both requests to have been refused on this machine, and otherwise ends the same way (at startup with §2.7's refusal).

**The test finds some mistakes, not all.** It misses: a server that checks `initialize` but not `tools/call`; another, unprotected endpoint; a server in a container reached by the container's own address, which isn't one of the machine's; an address that belongs to a router or load balancer; and an agent with a valid credential of its own. `docs/enforce-mode.md` lists them, and says to publish a container's port on `127.0.0.1` and use that. It also says that each start makes one failed login attempt, which some services count.

In watch mode the test doesn't run, since the agent usually shares the gate's user there.

### 5.4 Fingerprint, manifest and generation (A-21B-9)

The route (`routeConfig`, `src/manifest/fingerprint.ts:229`) has this form for an HTTP upstream, hashed with the content key as today:

```
{ upstream, transport: 'http', url, headers: [{ name, value }], secretHeaders: [{ name, scheme or null, file, digest }], ca: { path, digest } or null, idleTimeoutMs }
```

Names are in lower case, and both lists are sorted by name. `idleTimeoutMs` is the effective value. `digest` is a keyed digest: the label `mcpack-secret-file-v1` for a credential file, and the new `mcpack-upstream-ca-v1` for the CA file's bytes. `src/serve.ts:811-823` builds a route only when there is a `command` today; it must build this one too, or the route silently leaves the fingerprint.

**What each change does:**

| Change | Tool pins | New generation and restart | Ends holds and plans (§5.5) |
|---|---|---|---|
| The URL | Unchanged: pins are under the `id` | Yes | **Yes** (decided) |
| A credential's value | Unchanged | Yes | **Yes** (decided) |
| A secret header added or removed, its name or its scheme | Unchanged | Yes | **Yes** (proposal) |
| A plain header added or removed, its name or its value | Unchanged | Yes | **Yes** (proposal) |
| A credential file's path, with the same content | Unchanged | Yes | No (proposal) |
| The CA file's path or content | Unchanged | Yes | No (proposal) |
| `idleTimeoutMs` | Unchanged | Yes | No (proposal) |
| The upstream's `id` | New | Yes | No (proposal) |
| The server's own certificate, same CA | Unchanged | No | No |
| The server's tools | New | Yes, as for any manifest change | No, as today |

A second copy, or a restart, with the same generation and any other value in the route is refused by today's check (`docs/journal.md`, "Configuration generations").

### 5.5 Approvals end when the server or credential changes (A-21B-7)

The board decided this for a URL or credential of an HTTP upstream (2026-12-26). **Proposals the board still has to accept (Decision 7):** plans, stdio upstreams, the other rows of §5.4 marked so, and the rule for dead letters.

**Why it is needed.** A hold carries the rulebook's hash and nothing about the server (`src/approvals/statement.ts`), and the run checks only that hash (`src/approvals/run.ts:587`). So an approval given for one account can run on another today, over stdio too.

**The binding.** At startup, when the keys are loaded, a proxy gate computes one keyed digest over the settings that decide where a call goes and as whom, with the content key and the label `mcpack-upstream-binding-v1`:

```
http:  { v: 1, transport: 'http', url, headers: [{ name, value }], secretHeaders: [{ name, scheme or null, digest }] }
stdio: { v: 1, transport: 'stdio', command, args, env, cwd or null, environment, secretFiles: [{ name, digest }] }
```

The members are the route's own values (§5.4 and today's stdio route), without file paths. One differs: each `digest` here is over the value MCPack uses, without the file's trailing line break, so adding or removing one ends nothing. For stdio everything is included, because MCPack can't tell which argument or variable names the account. In build and wrap mode the binding is `null`.

**One binding for each content key.** At startup, before the credential's bytes are zeroed, MCPack computes the binding once for every content key it has loaded, active and retired. For each, the outer digest and every `digest` inside use that same key. With one binding only, a content-key change alone would make every item look changed (shown).

**What carries it.** Every call hold, plan hold and plan stores it when it is created, as `binding: KeyedDigest | null`. A stored item without the member comes from an earlier development build. In build and wrap mode it counts as `null`. In proxy mode it never matches, and the pass ends it as `legacy`, not as `upstream_changed`, since no server changed. The records stay `v: 2`. `largestStoredHold` (`src/holds/admit.ts`) and the plan's size check include it at its longest. An item *matches* when its binding equals the one for the content key it names; one under a key this copy doesn't have doesn't match. **The binding never leaves the journal:** it isn't in evidence, a statement, an event or a view.

**When a change is noticed: at startup only.** A copy reads its URL and its credential files once. Editing a file changes nothing until a restart, and a restart needs a new generation (§5.4).

**The pass.** At each start with a journal, in both modes, after this copy's `writer` record is on disk and before anything is served. It is one pass with 21A's legacy pass (`src/holds/legacy.ts`), in the same place (`endLegacy`, `src/serve.ts:2576`), and uses its parts. It reads `hold/` and `plan/` fresh, and ends each item that doesn't match and hasn't expired:

| Item | Becomes | Evidence record | Event |
|---|---|---|---|
| A call hold, `pending` | `expired`, with `refusal: 'upstream_changed'`; its request is deleted and its dedupe entry freed | below | `hold.expired` |
| A plan hold, `pending` | `expired`, with `refusal: 'upstream_changed'`; its request is deleted | `expired`, `deny`, `plan.upstream_changed` | `hold.expired` |
| A plan, `pending` or `approved` | `closed` | `plan`, `deny`, `plan.upstream_changed` | None |
| A call hold, `executing` or `uncertain` | Unchanged | None | None |

- **One compare-and-set batch per item, with its evidence record in it.** A crash part-way leaves every item either untouched or ended with its record. The next start runs the pass again. There is no "done" marker to go wrong.
- **An item already past its `expiresAt` is left alone.** An expired plan can't be used, and nothing ever closes one (`src/plans/plan-store.ts`), so ending them would write a misleading record for each plan since the journal began and delay the start (shown: 1,000 took 4.9 s). The sweep ends an expired hold with its ordinary record.
- **The person's limits are given back in the same batch,** so that "ask again" works at once: the plan's entry in `open`, and one entry each of `holds` (`releaseHold`) and `aboveCap` with the item's own instants, if they are there (`src/plans/admission.ts`). This is an exception to D-18-49, by which an expired hold keeps counting so that nobody can dodge the limit by asking again: here the operator's change ended it, and an agent can't cause one. The creation rate and the deployment-wide count aren't given back.
- **An item whose record can't be made is ended without it.** That is a plan whose pseudonym is under a retired principal key (a principal-key change recomputes holds, not plans, and the journal refuses such a record), and a hold whose ID or pseudonym can't be read because an older request key isn't loaded. Its batch has no evidence record, no event and no limits given back: a plan becomes `closed`; a hold becomes `expired` with its request deleted and, for a call hold, its dedupe entry freed. They are counted in §7.6's fourth line. **Shown** with 21A's pass: without this rule, one such plan refuses every start, after the older copies have already stopped.
- **Any other failure refuses the start** (a full disk, a failed journal, an item that keeps changing), so no copy serves an approval it couldn't end.
- **A copy that reads a higher generation during the pass** ends nothing more and refuses its start: the pass's own batches aren't fenced, so it could otherwise end the newer generation's holds.
- **`v: 1` items,** and a proxy's items without a binding, end as `legacy`. The pass asks that first. The rules for expired items, limits, missing records and higher generations apply to them too.
- **Usage windows and rolling caps** are per person and target. They carry on, and are not reset.

**Several copies.** This rests on 21A's generation fence (`docs/contracts.md` §13.5):

- Once a new generation's `writer` record is in the journal, an older copy can't create a hold or a plan, and can't record an approval or an operator's action: those batches fail `superseded` under the lock (`isFencedBatch`, `src/evidence/buffer.ts`). So everything the old generation will ever create or approve is ordered before that record, and one pass after it sees all of it.
- Copies of the new generation that start together each run the pass. The compare-and-set ends each item once.
- A copy of the same generation has the same binding, or it can't start.

**"Approved and not yet run" isn't a state that can be found.** For a held call, the approval and the start of its run are one journal batch (`src/approvals/run.ts`, `checkAndStart`): the hold goes from `pending` to `executing`. So either the approval came before the change and the run started on the old copy, or the hold was still waiting and is ended.

**A run already in progress** goes on, on the old copy, with the URL and the credential it was approved for, and is settled as usual; its settlement isn't fenced. If that copy dies first, the sweep makes the run a dead letter.

**The check before every run, as a second lock.** `Runner.attempt` compares the hold's binding with this copy's just before it compares the policy hash. If they differ, nothing runs: `final`, `upstream_changed`, rule `hold.upstream_changed`. The plan check at stage 6 refuses an unmatched plan in the same way as a `plan.legacy` one: hint `expired`, rule `plan.upstream_changed`. After the pass, neither should ever be reached except by a dead letter.

**Dead letters (proposal).** They keep their old binding.

- **Settling works as today,** as done or not done, for the whole retention and after it.
- **Running it again is refused** while the binding differs: the answer is `{ ok: true, status: 'uncertain', refusal: 'upstream_changed' }`, with a `dead_letter` record, outcome `deny`, rule `hold.upstream_changed`. If the operator goes back to the old server and credential (again a new generation), it can be run again.
- **A proof verifier may now ask the wrong account.** `settle_not_done` with a proof asks the operator's own verifier code, which may look at the new account, find nothing, and confirm wrongly. `docs/approvals.md` says: after a change, check the old account, and settle with the override if in doubt.

**With a content-key switch at the same start.** The switch closes every open hold and plan anyway (`src/journal/switch.ts`), today without a record of its own for each. Where the old content key is still loaded, the binding is computed under it, and an item that doesn't match is closed with this section's parts and record, as `legacyCloser` does for `v: 1` items. **Limit:** if the old key isn't loaded, MCPack can't tell whether the server changed, and the items close as today, without the record. `docs/manifest.md` advises changing keys and servers in two steps, and `docs/journal.md` says which key changes cost a record.

**The evidence record of an approval that ended because the server or credential changed.** One for each ended call hold:

| Field | Value |
|---|---|
| `phase` | `expired` |
| `outcome` | `deny` |
| `rulesFired` | `["hold.upstream_changed"]`, and nothing else |
| `decisionId` | A fresh `upc_` ID for each item, with `.expired` added |
| `facts` | The hold's own facts, by the evidence profile, as on its `held` record. Nothing about the change |
| `holdId`, `planId`, `principalKey`, `role`, `tool`, `argHash`, `policyHash` | The hold's own, as on an ordinary `expired` record |
| `upstream` | The upstream's `id`, as on every record about a tool it serves (`withUpstreamEvidence`). It is the current `id`: if that changed at the same start, the hold's own `held` record has the old one. Absent if the new server no longer lists the tool |

**It names neither the old nor the new URL,** nor which setting changed. An ordinary expiry has `hold.expired` instead, so the two can't be confused. The entries for `docs/evidence-rules.md`:

- `hold.upstream_changed` | `expired`; `completed`, `dead_letter` (deny) | "A held call was still waiting when MCPack started with another address or credential for its tool server (for a stdio upstream: another command, argument, variable or secret), so it was ended; the agent asks again. On a run on approval or a run-again: refused for the same reason. The record doesn't say what changed." The template `hold.<refusal>` gains `upstream_changed`.
- `plan.upstream_changed` | `expired`, `plan` (deny); `denied` | "The same for a plan hold or a plan. A call naming such a plan is refused, and the agent declares again."

**What people see:**

- **The agent,** at its check-back: status `expired` with the new text `HOLD_TEXTS.upstream_changed`: `This call did not run. The tool server it was held for, or MCPack's access to it, has changed. Call the tool again to ask for a new approval.` With a plan that ended: today's `Refused: plan_handle is not valid for this caller. Call declare_intent to get a new plan.`
- **The approver:** the hold leaves the list of waiting ones with a `hold.expired` event, and its view shows `refusal: 'upstream_changed'`. A decision sent late is answered `already_decided`, as for any ended hold.
- **The operator:** one line at startup with the counts (§7.6).

**The cost, accepted by the board:** a new key for the same account also ends approvals, because MCPack can't tell it from another account.

**What the binding can't see:** an account changed behind the same URL and credential; and for stdio, an account named in a file the server reads itself, or chosen by the gate's own working directory when `cwd` isn't given. `docs/proxy.md` lists them.

### 5.6 Evidence and the URL

Records about the upstream's tools carry its `id` as `upstream`, as today. **The URL isn't in evidence,** because its path or query may name a customer or a project. The keyed route in the fingerprint shows that the configuration changed, not what it was. An operator who needs that keeps the old configurations.

### 5.7 Startup order

21A §1.5's order, for HTTP:

1. The configuration snapshot, `declaredPrograms`' check, and §1.2's validation.
2. The separate-OS-user check. In enforce mode a failure stops here, with nothing read and nothing sent.
3. The credential files, then the CA file, are read.
4. In enforce mode, §7.6's first line and the login test (§5.3). Then the session opens and the tools are listed. All of these requests share the 30 s.
5. Assembly, tool pins, keys, fingerprint and binding, as today. A refusal ends the session.
6. The journal opens: the generation check, then the `writer` record. From here older copies are fenced.
7. A clock reset, if asked for. Then the pass: `legacy` and `upstream_changed` (§5.5).
8. Evidence, duties, and only then serving.

As with stdio, the server receives the credential before the pins and the generation are checked. 21A §1.3 gives the reason: the pins can only be checked against the server's own list. It also means that a start refused at step 6 has already opened a session.

---

## 6. The tool server as its own OS user

### 6.1 The requirement

The tool server runs as a user that can't read the gate's keys and can't read or write its journal. Linux gives this for free when the user differs, because the gate's private directory is mode 0700. **Probed** in a Linux container with 21A's layout: another user could not read `keys.json`, append to the journal, list the directory, read the gate's `/proc/<pid>/environ` or list its open files, or signal the gate. The gate's own user, which is what a stdio upstream has today, read the key file.

### 6.2 The options

**Chosen: the server is started separately and reached by HTTPS on this machine.** Another local user can connect, so the server must require the credential, which enforce mode tests. Nobody can pretend to be it without the trusted certificate. Not chosen:

- **The same over plain HTTP.** Once the server stopped, the agent's user could open its port (probed), and would receive the credential.
- **A Unix socket.** File permissions would do the certificate's work, but it is a second kind of connection with its own checks (Decision 1).
- **The gate starts it and changes user.** The gate would need privileges that the `privileges` check forbids.
- **A stdio wrapper, `sudo -u tool …`.** It works, and is attractive for servers that speak only stdio. But `sudo` is on MCPack's refused list of programs, on purpose; after `SIGKILL`, `sudo` was gone and the server still running with no parent (probed); and it dropped the variables MCPack gave it, so `secretFiles` wouldn't reach the server.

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

1. **The account** is in no group of the gate's or the agent's, and has no `sudo` grant, no added capabilities and no access to a container runtime. The agent's user must not be able to act as it either, or it could read the credential.
2. **The certificate.** The operator creates a CA, signs one server certificate for the address `127.0.0.1` with `CA:FALSE` and the use `serverAuth`, installs both, and deletes the CA's private key. After that nobody can sign another certificate under that CA. The server's own key can still pretend to be the server, and a certificate signed with `CA:TRUE` by mistake could sign others. Renewal repeats the step with a new CA: a new generation and a restart, and it ends no approvals (§5.4).
3. **The credential** is 32 random bytes in hex, written to two files, one for each user. The server must refuse every request without it.
4. **The server is started by the system's service manager** as `mcpack-tool`, from a root-owned service file, and listens on `127.0.0.1` only.
5. **The gate** names **`https://127.0.0.1:<port>/mcp`**, never `localhost`. **Probed:** `localhost` can mean `::1` first, so another local user who opens the same port on `::1` stops every call while the real server runs. The rule in the docs: the URL has the exact address the server listens on.

**The credentials of the service behind the tool server** (a payment provider's key, for example) now belong to `mcpack-tool`. The gate never holds them.

**A tool that reads files or runs code for the agent undoes this layout.** It acts as `mcpack-tool`, so it can read that user's credential and certificate key, even in pieces that §4.3's search doesn't see. The agent can then call the server without the gate, or take its place when it is down. It still can't reach the gate's keys or journal. For such a server, the credential check and the certificate belong to a **TLS front under a third account**, with the tool server behind it on a Unix socket that only the front can open.

**A server that supports only plain HTTP** needs a TLS front too, with the server behind it on a Unix socket in `/srv/mcpack-tool`. If the server can only listen on a port, that port is open to every local user, and MCPack can't see it. The docs don't call that layout safe.

**A server that speaks only stdio** needs a bridge program that serves it over HTTPS, under `mcpack-tool`. MCPack doesn't supply one.

**In a container.** Publish the port on `127.0.0.1` and name that address. The container must not mount the gate's directories.

### 6.4 Who can do what

| Local user | Reads the gate's keys or journal | Calls the tool server directly | Pretends to be the tool server |
|---|---|---|---|
| The agent's | No | It can connect, but has no credential, so it is refused | It can take the port if the server is down, but has no trusted certificate, so it receives nothing |
| The tool server's | No | It is the server | It is the server |
| The gate's; root | Yes | Yes | Root only |

Taking the port can stop the service: calls are then *not sent*, and stderr names the certificate problem. Any local user can also fill a shared disk, and under 64 MiB free the gate refuses calls (D9), so the docs advise a separate filesystem or a quota for `/srv/mcpack-tool`.

### 6.5 What a stdio upstream gets in 2.0

`docs/proxy.md` and `docs/enforce-mode.md` will say this, near the top of each section about upstreams:

> A stdio tool server runs as the gate's own OS user. It can read the gate's deployment keys, and read and change its journal. In enforce mode MCPack checks that its code belongs to root, so an agent can't replace it. It doesn't contain a tool server that is malicious, or that an agent can trick into reading or writing files. For that, run the server as its own user and give MCPack its URL.

Nothing in the stdio transport changes. §5.5's binding applies to it if the board accepts Decision 7.

---

## 7. Pins, `_meta`, modes and operations

### 7.1 `mcpack manifest pins` from a URL **[PUBLIC, STABLE]**

A third form beside the two that exist:

```
mcpack manifest pins --upstream <id> --url <https-url> [--bearer <file>] [--secret-header <Name>[:<scheme>]=<file>]... [--header <Name>=<value>]... [--ca <file>] [--timeout-ms N] [--json]
```

- `--secret-header Authorization:Token=/path` sends `Authorization: Token <content>`; without `:<scheme>` the file's content is sent as it is. `--bearer <file>` is short for `Authorization:Bearer`.
- The URL, headers and files follow §1's rules, and the connection and the list §2's, through the same code as the gate. No login test runs.
- Run it as the gate's user, because the credential file must belong to the user who reads it.
- `--timeout-ms` (1 to 600,000, default 30,000) limits the whole run with `--url`, from the first connection through `initialize` to the last page of the list, not each request. It takes the place of §2.6's 30 s; the 10 s limit on each connection stays. For the first form it stays a limit per request, as today.
- `--url` can't be combined with `--tools`, `--env` or a command after `--`. The other new options need `--url`.
- **These exit 2, before any file is read:** a bad URL; a `--secret-header` that is malformed (no `=`, a bad name, scheme or path), names a reserved header or one already given (`--bearer` and `--header` count, letter case doesn't), or is one of more than 8, `--bearer` included; and a `--header` that breaks §1.2's rules or is one of more than 16. The message names the option and its number, never what was typed.
- The exit codes are the existing ones: 2 for usage; 3 when the server answers something that can't be pinned (a JSON-RPC error, a malformed list, a repeated cursor, two definitions for one name, a list over its limits, or a repeated credential); 4 when a file can't be read or trusted, or for a connection, certificate, redirect, HTTP status or timeout problem. An HTTP status counts before the body is looked at. Messages are §1.4's, §1.5's and §2.7's texts without the `MCPack: ` prefix.
- It opens a session, lists every page, ends the session, and calls no tool.

### 7.2 Tool drift

| When | What is compared |
|---|---|
| Startup | The manifest's pins against the server's list, as today |
| Each new session (§3.6) | The new list against the startup list |
| Between those | **Nothing.** A changed tool is called with its old definition, and the server decides |

**Pins cover a tool's name, description and input schema** (`manifestToolPins`), as for stdio. A changed output schema, title or annotation isn't noticed.

A remote server can change what a tool *does* without changing its description at any time. Pins never protected against that. With stdio the operator controls the code on disk; with a remote server somebody else may. `docs/proxy.md` says this in its first section on remote servers.

### 7.3 `_meta`

21A's rules apply unchanged: what is forwarded in each mode, what is stripped, and MCPack's own two keys written last. `_meta` travels in the JSON body only. MCPack doesn't copy `traceparent` or any other key into an HTTP header.

### 7.4 Progress

The server sends progress on the call's own event stream, and the SDK client matches it by token, so 21A's relay works as it is. A server that answers with plain JSON sends no progress. Progress restarts the silence limit, not the tool's handler timeout. SDK clients before 2.6.0 drop a progress report that is read together with the final answer (21A's known limit).

### 7.5 Metrics **[PUBLIC, STABLE, additive]**

```ts
/** Proxy mode with an HTTP upstream; null otherwise. Counts since this copy started. */
readonly upstream: null | {
  readonly answered: number;  // calls with the tool's own answer, a withheld one included
  readonly refused: number;   // calls answered with an HTTP status from 400 to 499
  readonly notSent: number;
  readonly unknown: number;   // every other call without an answer
  readonly sessions: number;  // sessions opened, the first included
  readonly withheld: number;  // messages that repeated a credential or the session ID
};
```

The first four count `tools/call` requests, each once. A call the gate cancelled counts as `unknown` if `sent` was set, and otherwise as `notSent`, whatever the gate recorded.

### 7.6 Operator lines **[DOCUMENTED]**

On stderr. The first four are printed at startup, when they apply:

```
MCPack: upstream "<id>" is a remote server: MCPack can't see what code it runs, or whether an agent can call it without the gate. See docs/enforce-mode.md.
MCPack: upstream "<id>" didn't refuse a request <without a credential or with a wrong credential>: an agent that can reach it may be able to go around the gate. See docs/enforce-mode.md.
MCPack: ended <n> call holds, <n> plan holds, <n> plans: the tool server's address or credential changed (hold.upstream_changed, plan.upstream_changed). None can be approved or used now; the agent asks again.
MCPack: <n> holds and plans were ended without a record of their own, because a deployment key has changed since they were made.
```

The others when the state changes, and at most one line a minute for each kind:

```
MCPack: upstream "<id>" can't be reached (<code>); calls are answered as not sent until it can.
MCPack: upstream "<id>" has a certificate MCPack doesn't trust (<code>); calls are answered as not sent.
MCPack: upstream "<id>" now answers from this machine, where its login wasn't confirmed; calls are answered as not sent. See docs/enforce-mode.md.
MCPack: upstream "<id>" refuses MCPack's credential (HTTP <status>).
MCPack: upstream "<id>" answers again.
MCPack: upstream "<id>" ended the session (HTTP <status>); a new one is open.
MCPack: upstream "<id>" could not open a new session (<HTTP <status>, <code>, or no usable answer>); calls are answered as not sent until it can.
MCPack: upstream "<id>" now lists other tools than at startup; every call is refused until a restart. Review them with mcpack manifest pins.
MCPack: upstream "<id>" repeated MCPack's credential or session ID in a reply; the reply was withheld. Change the credential, and ask the server's owner to stop printing it.
```

The third line leaves out a kind with a count of 0, and uses the singular for 1, as the legacy pass's line does. A remote server's own logs aren't on the gate's stderr, unlike a stdio server's.

### 7.7 Watch and enforce

| | Watch | Enforce |
|---|---|---|
| §1 to §4 | Same | Same |
| Credential and CA files | The file's own type, owner and mode | Also every directory above it, through `owner` and `mode` |
| The login test and the address rule | Don't run | §5.3 |
| *Not sent* | No quota is charged; the `completed` record has `call.not_sent` | §3.4 |
| After a change of server or credential | Watch makes no holds. Its plans, and holds an earlier enforce generation left, end the same way | §5.5 |

In watch mode the agent normally shares the gate's user, so it can read the credential file. That was already true of `secretFiles`.

---

## 8. Tests, success criteria and the example

### 8.1 The local HTTPS test server

Two servers, both over `node:https` on `127.0.0.1` with a port the system picks:

- **`test/support/https-upstream.ts`**: a hand-written fault server for unit and integration tests. It answers `initialize`, `tools/list` and `tools/call`, plays one fault per tool name, and records every request it receives, so a test can count sends.
- **`examples/e2e/https-upstream.mjs`**: a real MCP server built on the SDK (`NodeStreamableHTTPServerTransport` from `@modelcontextprotocol/node`), with `counting-upstream.mjs`'s two tools and ledger. It requires its token. The example, the `e2e-example` job and the `separate-user` job use it.

**Certificates** are made at run time with `openssl`: a CA, a server certificate signed by it for `127.0.0.1`, `::1` and `localhost`, and a second, untrusted pair. They are valid for one day, live in the run's temporary directory, and are never written to the repository. **Probed** with OpenSSL and with macOS's LibreSSL 3.3.6. A missing `openssl` fails the tests and never skips them.

### 8.2 Test IDs

"PR" is the PR of §10 that carries the test.

| ID | PR | What it proves |
|---|---|---|
| **HU-T1** | 1 | §2.2's environment table, `--tls-cipher-list`, `--insecure-http-parser` and `OPENSSL_CONF`, in child processes, on both Node versions CI uses. The untrusted server receives nothing |
| **HU-T2** | 1 | Certificates that are expired, for another name, self-signed, or signed by a public CA while `caFile` is given: *not sent*, no request received |
| **HU-T3** | 1 | `NODE_DEBUG=https,tls,http` in a child process: the credential and the session ID aren't in stdout or stderr when the request is created and sent |
| **HU-T4** | 1 | Proxy variables set, with a listening fake proxy: it gets no connection |
| **HU-T5** | 1 | The connection, header, body and silence bounds of §2.6, at the limit and one past it |
| **HU-O5** | 1 | The flag: a cancel and a connect-timer expiry just before and just after `secureConnect`; a throw from `end()`; a reset after receipt but before the write callback; a TLS alert that arrives after `secureConnect`; a body larger than the socket takes at once. No exchange ends as *not sent* once `sent` is set. A throw in each of steps 1 to 4 ends the exchange and not the process |
| **HU-W1** | 2 | Every row and rule of §3.3 as wire bytes: line endings, split characters, several `data` lines, an empty first event, other event types, content-type parameters, wrong and string IDs, batches, compression, 202 for notifications, exact request headers, 16 and 17 informational responses, a 101, and a `Set-Cookie` that isn't sent back |
| **HU-W3** | 2 | Cancels through `Client.callTool({ signal })`, just before and just after the write: before it the server receives nothing, after it exactly one notice |
| **HU-W2** | 2 | `ping` with the call's own ID; 17 requests on one stream; four replies in flight; a failed reply doesn't fail the call; 257 levels of nesting |
| **HU-O2** | 2 | The rows of §3.1 that hang or send twice with the SDK's transport settle within a second here, with one send |
| **HU-K2** | 2 | The search: values, keys, an answer that was an error, a dropped notification, 15 and 16 characters of session ID, a number, a picture and a schema untouched when nothing matches. `isError` follows the server's answer |
| **HU-C1** | 3 | Every row of §1.3 gives its exact text, before any file is read or connection opened. A marker secret placed in the URL, a key, a header name, a header value or a throwing getter is in no refusal |
| **HU-C2** | 3 | Every file reason of §1.4 and §1.5, in both modes. With the scheme `Bearer`: `Bearer abc` and `bearer abc` are refused, `Bearer9f` is accepted. A file is opened once, without following links |
| **HU-C3** | 3 | PEM: text between blocks, a broken block before a good one, `TRUSTED CERTIFICATE`, private keys, a certificate that isn't a CA's, 16 and 17 certificates. What Node gets is what was counted |
| **HU-R1** | 4a | A pending hold, a pending plan hold, a pending and an approved plan end at a start with another command, argument, variable or secret (stdio), each with its exact record, event and text. `executing` and `uncertain` holds don't change. Expired plans and holds are neither ended nor counted. A changed trailing line break ends nothing |
| **HU-R2** | 4a | A crash between two items, and a failed commit: nothing is served, and the next start ends the rest once |
| **HU-R3** | 4a | Two copies (`test/multi-copy/`): an old copy with a run in flight and a decision queued while the new generation starts. The run settles on the old route; the decision is `journal_unavailable`; no hold or plan of the old binding is left. A slow copy that sees a still newer generation during its pass ends nothing more |
| **HU-R4** | 4b | A dead letter after a change can be settled as done and as not done, not run again; after changing back, it can |
| **HU-R5** | 4a | A hold with another binding put back into the journal behind the pass's back: the run and the plan check refuse it |
| **HU-R6** | 4b | A content-key switch at the same start, with and without the old key. The same switch with an unchanged server gives no `upstream_changed` record, and a dead letter carried across it can be run again. A principal-key change at this start and at an earlier one, with an open and an expired plan; a request-key change with the old key not loaded: every case starts |
| **HU-R8** | 4b | A person at each limit (open plans, waiting holds, above-cap requests) whose items the pass ends can ask again at once |
| **HU-R7** | 4a | The hold and plan records at their longest still fit. A build-mode and a wrap-mode deployment end nothing; a proxy's items without a binding end as `legacy` |
| **HU-O4** | 5b | *Not sent* for each `sideEffects` value and each reason: a direct call and a run on approval; usage released, no dead letter, the exact records and texts, at once and after the result is dropped. A stdio upstream that stops keeps today's outcomes |
| **HU-O6** | 5b | An earlier attempt: a `retryable` operation that ran and lost its reply, then a retry that isn't sent, stays `uncertain` and charged. A dead letter run again and not sent goes back to `uncertain`; the first execution keeps its charge and can be settled and run again; a late result and an operator's settlement arriving meanwhile. The **same** operator runs it again after an unsent run, and the server receives exactly one call |
| **HU-O7** | 5b | A settlement the journal refuses: no text says that usage was given back |
| **HU-O8** | 5b | HTTP statuses: the texts, `httpStatus` in the operator's view, and never `toolError`. Analytics leave out unsent calls |
| **HU-O9** | 5a | 128 calls of one plan and one cap that fail at the same instant all get their usage back, each with its `completed` record; the same with two copies, and for runs on approval. Over stdio with `sideEffects: 'none'` |
| **HU-O1** | 6 | One test for each outcome through the whole gate, with a wrapped `Client`: the text the caller sees, and **at most one `tools/call` received** |
| **HU-L1** | 6 | §2.7's texts for a failed first page and later page, a repeated cursor, equal and conflicting duplicates, the list bounds, the 30 s limit, a version refused, a credential in a tool's description |
| **HU-F1** | 6 | Each row of §5.4's table: the fingerprint, and with PR 4a whether holds end. A second real copy with another URL is refused. The stdio route's fingerprint is unchanged, against a stored value |
| **HU-M1** | 6 | `_meta` and progress over HTTP: 21A's cases, run against the HTTPS server |
| **HU-V1** | 6 | The client offers 2025-06-18, and a server built on the SDK that closes its stream early still answers on it. *(Amended 2026-12-31, approved.)* A server that answers 2025-11-25 is used, and each later request names that version; if it ends a call's stream early, the call is *unknown* at once, with one `tools/call` and no GET |
| **HU-S1** | 7 | A 404 and a 400 on an open session: that call isn't repeated. The next call opens one session, and 20 calls that arrive together share it. A second 400 within a minute opens none |
| **HU-S2** | 7 | Changed tools on the new session: every call is refused as *not sent* until a restart. A complete empty list is a change; a failed first page isn't, and its session gets one `DELETE` |
| **HU-S3** | 7 | `destroy()` with open calls on two sessions and an attempt in progress: one `DELETE`, nothing installed afterwards, within the bound |
| **HU-S4** | 7 | Late 404s of an old session; a waiting call that times out while others go on |
| **HU-E1** | 8 | The `upstream` check: `declared` in both modes, `upstreamCode` not needed, credential and CA files judged by `owner` and `mode`, a linked CA file refused by the check and by startup, `--ca`. The startup report says only `upstream declared`; §7.6's first line is on stderr before the first request, also when the start then fails, and never on stdout |
| **HU-E2** | 8 | The login test: a server without a login, one that accepts any token, one that wants only a plain header, 401 and 403, and an empty `secretHeaders`; the two requests carry the plain headers and no real credential. On this machine it refuses; elsewhere it prints the line |
| **HU-E3** | 8 | The address rule: loopback, mapped IPv6, a second address of the machine, and a name that points elsewhere at startup and at the machine later |
| **HU-K1** | 9 | The credential and the session ID echoed in a result, an `isError` result, a JSON-RPC error, a tool description, progress, an object key and a 401 body. They are in none of: the agent's results, evidence, journal bytes, metrics, stdout or stderr |
| **HU-O3** | 9 | A seeded run of 1,000 calls with random faults and cancels. The server's list and the evidence agree: no call was received twice, and no call recorded with `call.not_sent` on `completed` was received |
| **HU-P1** | 10 | `manifest pins --url`: each option rule and scheme; exit 2 for a malformed, reserved, duplicate and ninth `--secret-header`, with nothing sent and nothing typed repeated; every other exit code; a server whose pages are each within `--timeout-ms` but together over it exits 4; the same output as the stdio form for the same tools |
| **HU-X1** | 11 | The example over HTTPS, and its self-test faults (§8.4) |
| **TU-1** | 12 | In the `separate-user` job, as `mcpack-tool`, each attempt fails: read `keys.json`, the credential file, the manifest and a journal file; append to the journal; create, rename or delete a file in its directory; list the private directory; open the gate's `/proc/<pid>/environ`, `mem` and `fd` |
| **TU-2** | 12 | The same attempts by the gate's own user succeed where they should, so TU-1 can't pass because a path is wrong |
| **TU-3** | 12 | A held refund, approved and run once, through the gate in enforce mode, with the tool server running as `mcpack-tool` |
| **TU-4** | 12 | As `mcpack-agent`: a direct call without the credential gets 401. The agent's user opens the same port on `::1` while the server runs, and calls still work. With the server stopped, it opens the real port with its own certificate: the gate sends it nothing, and the call's record has `call.not_sent` |

HU-O1, HU-O2, HU-O5, HU-W1, HU-W3, HU-M1 and HU-V1 also run in CI's SDK floor cell (2.4.0).

### 8.3 Success criteria

| Requirement | Criterion | Shown by |
|---|---|---|
| REQ-v2-http-upstreams | A proxy gate fronts a remote MCP server over HTTPS in watch and enforce mode | HU-X1 (watch), TU-3 (enforce) |
| | The credential never reaches the agent, an evidence record or a log, within §4.3's stated limits | HU-K1, HU-K2, HU-T3, HU-C1 |
| | The credential goes only to the configured server, over verified TLS, whatever the variables and options of §2.2 say | HU-T1, HU-T2, HU-T4 |
| | No call is sent twice, and every call ends as not sent, answered or unknown | HU-O1 to HU-O6, HU-W3, HU-S1 |
| | An approval never runs on another server or account after a change | HU-R1 to HU-R8, HU-F1 |
| | The example and CI run it against a local HTTPS server, with no real credentials | HU-X1 |
| | Pins can be made from a URL | HU-P1 |
| REQ-v2-upstream-user | A documented deployment runs the tool server as its own OS user | §6.3 in `docs/enforce-mode.md`, built by the job's scripts |
| | That user can't read the gate's keys or read or write its journal | TU-1, TU-2 |
| | In that deployment the agent can't go around the gate or take the server's place | TU-4, HU-E2, HU-E3 |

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
| 1 | Someone on the network reads or changes calls | TLS 1.2 or later with a fixed cipher list, always verified (§2.2) |
| 2 | A leftover environment variable turns verification off, weakens it or adds a proxy | Explicit settings and MCPack's own agent (§2.2). In enforce mode the environment is fixed too |
| 3 | A redirect or a false name lookup sends the gate, and its credential, elsewhere | Redirects are never followed (§2.4). The server at a false address has no trusted certificate, so it gets nothing (§2.5) |
| 4 | A public CA issues a certificate for the host wrongly | **Limit.** `caFile` narrows the trust for a private server. There is no certificate pinning in 2.0 |
| 5 | A call runs twice | §3.5. **Limit:** a retry inside the server's own infrastructure |
| 6 | A call that ran is reported as not sent | One flag, set before the first write (§2.1). It speaks for one attempt; an earlier attempt's uncertainty stays (§3.4) |
| 7 | A call waits without end | The silence and size limits, and an outcome for every answer. **Limit:** a trickle of bytes to a tool without `handlerTimeoutMs` (§2.6) |
| 8 | **An approval given for one account runs on another** | Holds and plans are bound to the server and the credential, ended at startup, and checked again before a run (§5.5). **Limits:** what the binding can't see (§5.5); a proof verifier that asks the new account |
| 9 | The credential shows up in a log, an error or evidence | §4.2, and headers added late (§2.1). **Limit:** Node's own debugging output in watch mode |
| 10 | The server repeats the credential or the session ID to the agent | The whole reply is withheld (§4.3). **Limit:** an encoded or split form |
| 11 | The credential is put in the URL or a plain header, which the agent can read | Common names refused (§1.2). **Limit:** unusual names, or one in the path |
| 12 | The agent calls the server directly | The credential is required. Enforce mode tests it twice at startup, refuses on this machine and warns elsewhere (§5.3). **Limits** listed there |
| 13 | A name starts to point at this machine after startup | The address is checked on every connection (§5.3) |
| 14 | Another local user takes the tool server's port, or the same port on `::1` | No trusted certificate, so nothing is sent; the documented URL names `127.0.0.1` (§6.3). Service can stop, safely |
| 15 | A tool that reads files for the agent exposes the tool server's credential and key, or the CA's private key is left on the machine | A TLS front under a third account; the docs say to delete the CA's key (§6.3). **Limit:** MCPack can't check either |
| 16 | A compromised tool server reads the gate's keys or journal | As its own user it can't (§6.1). **Limit:** a stdio server can (§6.5) |
| 17 | A compromised tool server lies in its results, or hides instructions for the model in them | **Limit,** as for every upstream. Response rules are 21C's |
| 18 | The server changes its tools while the gate runs | Compared at each new session (§3.6). **Limit:** not between sessions, and only what pins cover (§7.2) |
| 19 | The server exhausts the gate's memory or connections | Bounds on the answer, the tool list, nesting, requests per stream and replies (§2.6). **Limit:** 10 MiB for each call in progress |
| 20 | Two copies use different credentials or servers | The fingerprint refuses the second (§5.4). **Limit:** gates without a journal (§4.4) |
| 21 | One caller changes the session's state for another | **Limit** (§3.6): use servers whose actions depend only on each call |

---

## 10. Build plan

Fourteen PRs, each with its docs and CHANGELOG lines, and with the signed passages of §0.2 that it changes. The sizes are estimates of source and tests, made against the stdio proxy (937 lines of source, 1,643 of tests). **`transport: 'http'` stays refused, with today's text, until PR 9:** outcomes, sessions, the binding and the enforce check are all in by then. PRs 6 to 8 reach the new code through an internal option that no public entry passes.

| PR | What | Tests | Size | Needs |
|---|---|---|---|---|
| **1. The connection** | `UpstreamHttpTransport`: settings, the flag, cancelling, connection bounds, closing; the fault server and certificate helper | HU-T1 to HU-T5, HU-O5 | 950 | None |
| **2. The wire format** | Request headers, answers, the event stream, requests from the server, nesting, the search | HU-W1 to HU-W3, HU-O2, HU-K2 | 950 | 1 |
| **3. Configuration and files** | The type, validation, plain and secret headers, credential files, PEM | HU-C1 to HU-C3 | 950 | None |
| **4a. Approvals bound to the server** | The binding, the pass, both checks, texts, records and views, **for stdio at once** | HU-R1 to HU-R3, HU-R5, HU-R7 | 900 | None |
| **4b. Key changes, limits, dead letters** | Items whose record can't be made, the key switch, limits given back, running again refused | HU-R4, HU-R6, HU-R8 | 550 | 4a |
| **5a. Releases that meet** | Settlements that compete are all made. A repair of today's code, useful without 21B | HU-O9 | 350 | None |
| **5b. "Not sent" and HTTP statuses** | The marks, both settlement paths, the deciding execution, texts, rule IDs, analytics. Tested with a fake backend | HU-O4, HU-O6 to HU-O8 | 950 | 5a |
| **6. The backend over HTTP** | Connecting, the strict list, startup refusals, the route in `src/serve.ts`, fingerprint and binding | HU-O1, HU-L1, HU-F1, HU-M1, HU-V1 | 950 | 2, 3, 4b, 5b |
| **7. Sessions** | §3.6 and `destroy()` | HU-S1 to HU-S4 | 700 | 6 |
| **8. Enforce mode** | The `upstream` check, path sets, `--ca`, `declaredPrograms`' refusal, the login test, the address rule | HU-E1 to HU-E3 | 850 | 6 |
| **9. Switched on** | `transport: 'http'` accepted, metrics, operator lines, `docs/proxy.md` | HU-K1, HU-O3 | 650 | 7, 8 |
| **10. Pins from a URL** | The command, its help and docs | HU-P1 | 500 | 9 |
| **11. The example** | `https-upstream.mjs`, the `--upstream https` form, three faults, the CI steps | HU-X1 | 700 | 9 |
| **12. The tool server's own user** | Account and layout in the `separate-user` scripts, `docs/enforce-mode.md`'s deployment, the stdio statement | TU-1 to TU-4 | 850 | 11 |

- **PRs 1, 3, 4a and 5a don't depend on each other.** PR 4a closes today's gap for stdio servers and PR 5a repairs today's releases, so these two can go first. PRs 4a and 4b are merged together or not at all: until 4b, a changed key can refuse every start. If the board picks (b) in Decision 7, 4a and 4b cover call holds only and have nothing to end until PR 6.
- **A PR that passes 1,000 lines is split** before review, by its test IDs.
- **Models.** PRs 1, 2, 4a, 4b, 5a, 5b, 7 and 8 are security, settlement or concurrency code, and suit Opus. PRs 3, 6, 9, 10, 11 and 12 have clear checks and suit Sonnet, with an Opus QA pass on 3, 6 and 12.
- **Rough cost, at API prices:** $20 to $40 for each of the eight Opus PRs and $8 to $20 for each of the six Sonnet ones, with the engineer, QA and one fix round: about $210 to $440 in all. It rests on the recorded costs of recent PRs built the same way, and is an estimate, not a limit.
- **At the end:** one full run on the SDK floor, and one manual check against a hosted MCP server with a test account, if the board wants it. It isn't required, and CI never does it.

---

## 11. What was probed, and what wasn't

All probes are throwaway scripts on loopback, on macOS with Node 22.23.3 unless stated, and not in the repository. The tests in §8.2 replace them.

**For the first draft:** §3.1's table, with SDK 2.4.0 and 2.6.0. §2.2's environment table and the proxy case; the `NODE_TLS_REJECT_UNAUTHORIZED=0` row also on Node 22.13.0 in a Linux container. `NODE_DEBUG` with headers given early and late. Global `fetch` against a silent server. A new connection against a reused one on loopback (medians of 0.76 ms and 0.08 ms over 300 requests). §6.1's file, process and signal checks, the port takeover and the `sudo` wrapper, in a Debian container. Certificates made with OpenSSL 4.1.1 and LibreSSL 3.3.6.

**In the first review:** 4,000 raw requests with resets, cut replies, cancels and connect limits: none that ended as *not sent* had been received. More trust settings (`OPENSSL_CONF`, `SSL_CERT_DIR`, `--use-system-ca`, `--tls-min-v1.0`): the untrusted server got nothing. A container reached by its own address isn't recognised as local. `localhost` on Linux with IPv6.

**For this revision,** with a prototype of §2.1, §3.3, §3.6 and §3.7 under the SDK's own `Client`, 2.4.0 and 2.6.0:

- The wire cases listed in §3.3, cancelling as in §3.7, and the session cases of §3.6.
- 3,000 calls for each SDK version through `Client.callTool`, with random resets, cut replies, 503s, connect limits and cancels. Every call settled. Of about 1,800 whose flag was never set, none had been received, and no call was received twice.
- The protocol version offered, and a server on each SDK version that closes its stream early.
- The cipher list, `--insecure-http-parser`, and what Node does with a broken block, text between blocks and a `TRUSTED CERTIFICATE` block in a CA file.
- `localhost` with another certificate on `::1`, on macOS.
- The search on a 9.8 MiB reply: 30 ms. Memory wasn't measured.

**In the re-check of the serious fixes,** with the repository's own code in a scratch copy over a real journal, unless stated:

- 21A's pass refused every start with a plan under a retired principal key, and with a waiting hold whose request key was gone.
- Calls that failed together: with 16, all got their usage back; with 32, 64 and 128, exactly 16 did.
- A second run-again by the same operator after an unsent one started nothing (in-memory store, with §3.4's rule patched in).
- The binding under a changed content key didn't match with an unchanged server.
- The pass over 1,000 expired plans took 4.9 s. A person whose above-cap plans were ended couldn't ask again.
- The new members add 410 bytes to a stored hold at its longest, which still fits.

**Read in the code, not run:** the rest of §3.4 and §5.5, the corrections made after that re-check included. No prototype of the settlement, the deciding execution, the binding or the pass exists. The claims about the generation fence rest on `src/evidence/buffer.ts`, `docs/contracts.md` §13.5 and 21A's own tests.

**Not verified:**

- Any real hosted MCP server: whether each accepts HTTP/1.1, how often it ends sessions, whether it answers 400 or 404 for one, and whether it answers a missing credential with 401.
- An outcome over a real network with loss, and a peer that vanishes without closing.
- This revision's probes on Node 22.13.0, and on Linux.
- The service file for the tool server, a TLS front, and a stdio bridge.
- A server in a container with a port published on `127.0.0.1`, against the address rule.
- Enforce mode on WSL, which stays experimental.

---

## 12. Later

In no fixed order, and none is promised.

- **Credentials:** tokens MCPack obtains and renews itself (OAuth); client certificates; a credential in the URL's path, read from a file.
- **Connections:** resuming an interrupted event stream (a GET that replays an answer, so it can't run a call twice, and it would allow newer protocol versions); reuse; compressed replies; HTTP/2; a proxy named in the configuration; pinning a server's key.
- **Local servers:** a Unix socket; starting a stdio server as another user; showing which user owns a local port.
- **Several:** upstreams behind one gate; one session per caller; checking the tool list on a timer; servers that serve only newer protocols.

---

## 13. What the board signed

1. Decisions 1 to 7, and all ten amendments of §0.2.
2. The configuration type and its refusals (§1), and the connection rules (§2).
3. The three outcomes, the table of answers, and the records and texts of a call that was never sent (§3).
4. The credential's rules, withheld replies and their stated limits (§4).
5. The enforce check's `declared` status, the login test and the address rule (§5.1 to §5.3).
6. What a change of server or credential ends, its records and texts, and the generation rules (§5.4, §5.5).
7. The separate-user deployment and the statement about stdio (§6).
8. Pins from a URL, the metrics and the operator lines (§7).
9. The tests and success criteria (§8), and the build plan (§10).
