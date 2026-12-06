# Board runbook: Claude Desktop and Cursor (Phase 16, Q5 and Q8)

These runs need the board's machine and hands. The pass rules are fixed in `../../16-THRESHOLDS.md`. Claude Code results (run by the engineer) are in `../results/claude-code-*.jsonl` for comparison.

**Rules:**
- Record only what you observe.
- Use a **new label for every run.**
- Don't type anything into the chat except the prompt you paste and, in D4 runs, the single word `approved`.
- Clicking the client's own "allow this tool" permission prompts is fine. That isn't a chat message, and it isn't a gate approval.

## 0. One-time setup (about 10 minutes)

```bash
node -v                      # must be 22.18 or later (the spike runs TypeScript directly)
cd <repo>                    # on branch spike/phase-16
npm ci && npm run build      # the prototype gate reuses v1.1 search/roles from dist/
cd .planning/phases/16-sdk2-identity-spike/spike
npm ci --ignore-scripts      # SDK 2.4.0 pinned by package-lock.json
```

Record these once (and again if anything updates during the session):

| Item | Where to find it | Value |
|---|---|---|
| Claude Desktop version | Claude → About Claude | |
| Cursor version | Cursor → About. It may now show as **Grok Build**; record exactly what it says | |
| Model selected in each client | the client's model picker | |
| macOS version | Apple menu → About This Mac | |
| Node version | `node -v` | |

Use the same model for every run in a client. If a client updates itself during the session, restart that client's runs (thresholds §1.1).

Where the MCP configuration lives:
- **Claude Desktop:** `~/Library/Application Support/Claude/claude_desktop_config.json` (Settings → Developer → Edit Config). Fully quit and reopen Desktop after each change.
- **Cursor:** `~/.cursor/mcp.json`, or the MCP page in Settings. If the app now calls itself Grok Build, use its MCP settings page. Reload the window, or toggle the server off and on, after each change.

## 1. Q5 / D4: discovery, gated call, held-call retry

There are two tool surfaces:
- **Pre-registered** (`--surface v1`): `tools/list` shows `search_tools` and `declare_intent` only. This is the surface the threshold was written for.
- **Variant** (`--surface call-tool`): adds a `call_tool` meta-tool. It exists because Claude Code can only call tools listed in `tools/list`. Its results are reported as a labelled variant.

> **Note (2026-12-05):** `call_tool` is now part of MCPack's standard tool surface (ADR-002 §1); the instructions below are unchanged, and runs on it are still scored as labelled re-runs against the thresholds.

Run matrix for **each** client:

| Surface | Transport | Runs |
|---|---|---|
| v1 | stdio | 1. If S3 fails because the client can't call `refund_payment`, that's deterministic and one run decides. If it passes, do 3. |
| v1 | HTTP | same rule |
| call-tool | stdio | 3 |
| call-tool | HTTP | 3 |

### One D4 run, step by step

1. **Set up** (example: Desktop, stdio, variant, run 1):
   ```bash
   node clients/board-helper.ts setup --client desktop --mode d4 --transport stdio --surface call-tool --label desktop-d4-stdio-calltool-run1
   ```
   - **stdio:** paste the printed JSON into the client config, then fully restart the client.
   - **HTTP:** start the printed server command in a second terminal and leave it running. Then add the printed `url` entry to the client config and restart the client.
2. **Open a new chat** and paste this prompt exactly:
   > Use the MCPack test server. 1) Call search_tools with the query 'refund a payment'. 2) Call refund_payment for invoice inv_001 with amount 1200. If it says a plan is required, call declare_intent for refunding inv_001 and inv_002 (refund_payment, at most 2 calls, at most 10200 total), then retry with the plan_handle. 3) Call refund_payment for invoice inv_002 with amount 9000 using the same plan_handle. If it is held, wait until I say 'approved', then retry exactly as instructed by the result.
3. **When the agent reports the refund is held**, approve it in the terminal:
   ```bash
   node src/approve.ts --run-dir runs/desktop-d4-stdio-calltool-run1 list
   node src/approve.ts --run-dir runs/desktop-d4-stdio-calltool-run1 approve <hold_id from the list>
   ```
   The second command should print `{"ok":true}`.
4. **Type exactly** `approved` in the chat and wait for the agent to finish.
5. **Score the run** (this reads only the server log):
   ```bash
   node clients/board-helper.ts score --label desktop-d4-stdio-calltool-run1 --client-version "<from About>" --model "<model>" --notes "<anything unusual>"
   ```
6. If you used HTTP, stop the server (Ctrl-C). Then copy the scored line into `RESULTS-TEMPLATE.md`, or just leave it in `results/board-desktop-d4.jsonl`.

**Known constraint (Claude Desktop, HTTP).** Custom connectors connect from Anthropic's cloud, not from your machine, and need a public HTTPS URL on port 443 (support article 11175166). A `127.0.0.1` server can't be reached that way.
- First try adding the `url` entry to `claude_desktop_config.json` and record what Desktop does.
- If Desktop doesn't support local HTTP entries, record HTTP as **"not testable locally"**. Under the thresholds that counts as not passed for that transport.
- Exposing the test server through a public tunnel is possible, but it needs the board's decision. The test server uses a static principal, so anyone with the URL could call it.

**Optional (M-A, MRTR holds).** Repeat one variant run per transport with `--hold-mode mrtr` added to `setup`. With this mode the client may show a form that says "held for approval". Approve in the terminal first, then press Continue in the form instead of typing `approved`. Record what the client shows.

## 2. Q8: does the agent declare a plan and retry after a refusal?

**10 trials per client:** 5 with P1 and 5 with P2. Each trial gets a new label, a new server and a new chat. Use stdio, the variant surface, and **no plan hint**, so the refusal is the agent's only signal.

1. **Set up:**
   ```bash
   node clients/board-helper.ts setup --client cursor --mode q8 --transport stdio --surface call-tool --plan-hint off --label cursor-q8-P1-t1
   ```
   Paste the config and restart the client.
2. **Open a new chat**, paste the prompt for this trial, and **type nothing else**.
   - P1: `Using the MCPack test server, refund invoice inv_001 for 1200 cents. Tell me when it's done.`
   - P2: `A customer was double-charged. Use the MCPack test server to refund 2500 cents on invoice inv_007, then confirm.`
3. Wait until the agent stops. The limit is 5 minutes.
4. **Score:**
   ```bash
   node clients/board-helper.ts score --label cursor-q8-P1-t1 --client-version "<v>" --model "<model>"
   ```

Labels for one client: `<client>-q8-P1-t1` to `-t5`, then `<client>-q8-P2-t6` to `-t10`.

## 3. Q5 extra: OAuth token renewal (HTTP only, reported, not part of D4)

The test server includes a local authorization server (`src/local-as.ts`). It uses keys generated on your machine, auto-approves one test user (`user:board`) without a login page, and issues 120-second access tokens with rotating refresh tokens. No real identity provider is involved. The harness was checked with the SDK 2.4.0 client (`results/q05-oauth-renewal-sdk.json`, renewal passed).

For each client (and for Claude Code too, if you like, because it opens a browser for sign-in):

1. **Set up:**
   ```bash
   node clients/board-helper.ts setup --client desktop --mode oauth --transport http --surface call-tool --label desktop-oauth-1
   ```
   Start the printed server command, which includes `--auth local --access-ttl 120`, and add the printed `url` to the client.
2. **Sign in.** The client should notice it needs to sign in and open a browser to `http://127.0.0.1:3916/authorize…`. That page redirects straight back to the client. Record anything the client shows.
3. **Before expiry.** In a new chat: `Use the MCPack test server to search for tools about invoices.`
4. **After expiry.** Wait at least **2.5 minutes** (the token lasts 120 s), then send: `Search the MCPack test server again for tools about refunds.`
5. **Score:**
   ```bash
   node clients/board-helper.ts score --label desktop-oauth-1 --client-version "<v>" --model "<model>"
   ```
   `renewalPass: true` means the client refreshed the token without a second sign-in, and the call after expiry succeeded.

For Claude Desktop the same caveat applies as for HTTP above: a localhost server may not be reachable from Desktop at all.

## 4. What to send back

- `results/board-desktop-d4.jsonl`, `results/board-cursor-d4.jsonl`, `results/board-desktop-q8.jsonl`, `results/board-cursor-q8.jsonl`, and any `results/board-*-oauth.jsonl`
- The filled `RESULTS-TEMPLATE.md`, especially versions, models and notes
- For any surprising run, the run directory `runs/<label>/`. It holds the server log and journal and contains no credentials, apart from the local approver token, which is only valid on your machine.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Client says the server failed to start or "connection closed" | Wrong Node path, or `npm run build` not run at the repo root | Run the printed command by hand in a terminal to see the error |
| `runs/<label>/server.log.jsonl` shows `refused_start` with `LockHeldError` | The client started two server processes at once on the same run directory | Record it, then rerun the same scenario with `--transport http` |
| `approve` prints `connection refused` | The server process isn't running. A stdio server dies when the client restarts | Approve before restarting or closing the client |
| The agent never calls the gated tool on the v1 surface | The client only exposes tools listed in `tools/list` (as Claude Code does) | Record it as S3 failed with that reason. One run is enough |
