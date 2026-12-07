# FU-02: OAuth token renewal on real clients, against Phase 17's own endpoint

**Status:** procedure ready; results pending (board-operated, plan 17-20 Task 2).

## Purpose

D-17-30: after the access token expires, a real client gets a new one **without a second sign-in**, and the next call succeeds (`16-THRESHOLDS.md` §2.4: HTTP only, 1 run per client, reported, not part of D4). Phase 16 checked this only with the SDK 2.4.0 client. FU-02 runs it on real clients against **Phase 17's own HTTP endpoint**: `test/harness/fu02-server.ts` (plan 17-16) starts MCPack's real HTTP listener (`createMCPackServer` with the OIDC adapter) with two no-op tools, plus a separate local test authorization server whose 120-second access tokens come with rotating refresh tokens. Keys are generated in memory per run; nothing is a real credential.

The Claude Code leg is required. The Claude Desktop leg is optional and runs only through a public deployment with the safeguards below (D-17-39 item 6); otherwise it is recorded as not run with the reason.

## What you need

- A local checkout of branch `feat/17-sdk2-port`, `npm ci` done, Node 22.13 or later (`node -v`).
- Claude Code, signed in, and a browser on the same machine (Claude Code opens it for the sign-in).
- About 15 minutes for the Claude Code leg. The optional Desktop leg adds about 45 minutes and needs the Railway CLI with access to the board's Railway project.

Self-check before the session (optional, 10 seconds, loopback only): `npx tsx test/harness/fu02-server.ts --self-test --access-ttl 3` prints `"selfTest":"pass"` with `authorize 1, tokenCode 1, tokenRefresh 1`.

## 1. Claude Code leg (board's machine, loopback)

1. **Record** `claude --version`, the model Claude Code will use (`/model`), the OS version and the date.
2. **Start the server** from the root of the `feat/17-sdk2-port` checkout, in its own terminal, and keep it running:
   ```bash
   npx tsx test/harness/fu02-server.ts --access-ttl 120
   ```
   It prints the MCP URL (by default `http://127.0.0.1:3916/mcp`), the exact `claude mcp add` command, and the time it stops by itself (30 minutes). Its stderr carries one JSON line per authorization-server event (`"source":"fu02"`); no token, code or passphrase is ever logged. Leave that terminal visible: the events are the score.
3. **Add the server** to Claude Code, using the URL it printed:
   ```bash
   claude mcp add --transport http mcpack-fu02 http://127.0.0.1:3916/mcp
   ```
4. **Sign in once.** Start `claude`, open `/mcp`, select `mcpack-fu02` and authenticate. A browser opens on the test authorization server's `/authorize`, which approves the one test user automatically and redirects straight back. Record anything Claude Code shows. Expect stderr lines `register ok`, `authorize ok`, and `token` with `grant: authorization_code`.
5. **Before expiry** (`BOARD-RUNBOOK.md` §3 step 3). In a new conversation:
   > Use the MCPack test server to search for tools about invoices.

   The answer should come from the no-op tool (`No invoices found. (FU-02 test tool …)`) or from the server's search results.
6. **Wait at least 2.5 minutes** (the token lasts 120 s) — runbook §3 step 4. Don't touch the client meanwhile.
7. **After expiry.** In the same conversation:
   > Search the MCPack test server again for tools about refunds.

   Note whether Claude Code asked you to sign in again, and whether the call returned a result or an error.
8. **Stop the server** (Ctrl+C) and remove the entry: `claude mcp remove mcpack-fu02`.

### Scoring (`16-THRESHOLDS.md` §2.4)

From the server's stderr events and the Claude Code transcript:

| Check | Source | Pass when |
|---|---|---|
| Sign-ins | stderr `"step":"authorize","ok":true` lines | exactly **1** |
| Renewal | stderr `"step":"token","grant":"refresh_token","ok":true` lines | at least **1**, after the first token's expiry |
| Post-expiry call | Claude Code transcript (step 7) | succeeded, and no second sign-in prompt |

**PASS** needs all three. Copy the event counts into the table (authorize ok, authorize refused, `authorization_code` grants, `refresh_token` grants ok, token refusals and their `reason` text). Don't copy anything else from the terminal; the `at` timestamps are fine if useful.

## 2. Claude Desktop leg (optional, public deployment only)

Desktop's custom connectors connect from Anthropic's cloud, so Desktop can't reach a loopback server. The leg runs only through a public deployment in the board's Railway project with **all** of the D-17-39 item 6 safeguards:

- **No-op test tools only.** `fu02-server.ts` serves `fu02_search_invoices` and `fu02_search_refunds`, which return fixed text and do nothing.
- **One-time passphrase.** With a public URL the authorization server asks for a passphrase on its sign-in page; it works once and locks after repeated wrong tries. Leave `--passphrase` out and the server generates one and prints it in the authorization-server service's deploy log. It is never written to a file or this record.
- **Self-terminating lifetime:** `--max-lifetime-minutes 30` on both services. Set each service's restart policy to **Never**, so Railway doesn't start it again after it stops itself.
- **Two services:** one with `--role as` (the authorization server) and one with `--role mcp` (the MCP endpoint), each with its own public URL.
- **Teardown:** both services deleted after the run.

Steps:

1. Create two temporary services in the board's Railway project, for example `fu02-as` and `fu02-mcp`, no source connected, Node 22.13 or later (service variable `RAILPACK_NODE_VERSION=22.23.3`, or `NIXPACKS_NODE_VERSION=22` with Nixpacks), restart policy Never, 1 replica.
2. Generate a public domain for each **first**, because each start command names both. In these examples they are `https://fu02-as.example` and `https://fu02-mcp.example`.
3. Build command for both: `npm ci`. Start commands:
   ```bash
   # fu02-as
   npx tsx test/harness/fu02-server.ts --role as --host 0.0.0.0 --as-port $PORT --as-public-url https://fu02-as.example --mcp-public-url https://fu02-mcp.example/mcp --access-ttl 120 --max-lifetime-minutes 30
   # fu02-mcp
   npx tsx test/harness/fu02-server.ts --role mcp --host 0.0.0.0 --mcp-port $PORT --as-public-url https://fu02-as.example --mcp-public-url https://fu02-mcp.example/mcp --access-ttl 120 --max-lifetime-minutes 30
   ```
4. Deploy both from a local checkout of `feat/17-sdk2-port` with `railway up` (each time linked to the matching service), `fu02-as` first, so the MCP endpoint finds its authorization server when it starts. Read the passphrase from `fu02-as`'s deploy log. The 30-minute clock starts at deploy, so start the client steps at once.
5. In Claude Desktop: Settings → Connectors → Add custom connector, URL `https://fu02-mcp.example/mcp`. Desktop opens the sign-in page; enter the passphrase once.
6. Same prompts and wait as the Claude Code leg (steps 5–7), in a new chat.
7. Score from `fu02-as`'s deploy log (the same JSON events) and the Desktop transcript, as in section 1.
8. **Teardown:** remove the connector from Desktop, delete both services, and check both domains no longer answer.

If the Desktop leg is not run, record `NOT RUN — <reason>` (for example "no time in the session" or "board chose not to open a second public deployment").

## 3. Results

Record versions exactly as the client shows them. No tokens, passphrases, account or project names, domains, machine names or local paths.

| Client | Version | Model | OS | Date | Transport | authorize ok | authorize refused | `authorization_code` grants | `refresh_token` grants ok | Token refusals (reason) | Post-expiry call | Second sign-in asked? | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | 2.1.337 (Claude Code) | Opus 5.5 | Linux (WSL2) | 2026-12-07 | Streamable HTTP, loopback | 1 | 0 | 1 | 2 | 0 | Succeeded (22:30:54Z, after the 22:27:27Z token expired at 22:29:27Z) | No | `clientKind: metadata-url` (client ID metadata document, no dynamic registration). The first refresh came at 22:27:27Z, before expiry. Separate finding: vague queries ("list available tools") returned no tools although 2 were available; see 17-20-SUMMARY. |
| Claude Desktop (optional) | | | | | Streamable HTTP, public HTTPS via the board's Railway project | | | | | | | | Not run (optional leg) |

Result: Claude Code — PASS (1 authorize, 1 `authorization_code` grant, 2 `refresh_token` grants ok, 0 refusals; the post-expiry call succeeded with no second sign-in)

Result: Claude Desktop — NOT RUN — optional leg; Desktop's sign-in renewal was not part of the board's run

Desktop teardown (if run): not applicable (no Desktop deployment)
