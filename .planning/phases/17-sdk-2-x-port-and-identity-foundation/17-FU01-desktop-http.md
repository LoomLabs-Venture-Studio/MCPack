# FU-01: Claude Desktop over HTTP through a short-lived public deployment

**Status:** procedure ready; results pending (board-operated, plan 17-20 Task 2).

## Purpose

D-17-29: Claude Desktop reaches remote MCP servers only as custom connectors, which connect from Anthropic's cloud and need a public HTTPS URL on port 443 (`16-SPIKE-REPORT.md` §2.5). Phase 16 therefore recorded Desktop over HTTP as "not testable locally". FU-01 closes that gap: the board deploys the **Phase 16 spike test server** with the static principal to a short-lived service in the board's Railway project, runs the D4 scenario from Claude Desktop on the `call-tool` surface three times, scores S1–S4 per run (`16-THRESHOLDS.md` §2.2), and deletes the service.

The spike server is used, not Phase 17 code, because the D4 scenario needs holds, which Phase 18 builds; the spike server has them.

**Accepted risk (TM-03, T-17-20-01).** The static principal means anyone who finds the URL can call the server's tools for as long as it is up. The tools are fake (a counter, no real payments), the deployment lives for the length of the runs, and it is deleted afterwards. The admin (approval) listener stays on `127.0.0.1` inside the container and is never public.

## What you need

- A local checkout of the public repository's `main` branch, Node 22.18 or later (`node -v`), and the spike set up per `BOARD-RUNBOOK.md` §0 (`npm ci && npm run build` at the root, then `npm ci --ignore-scripts` in the spike folder).
- The Railway CLI, signed in, with access to the board's Railway project.
- Claude Desktop, signed in, on a plan that allows custom connectors.
- The patch `17-FU01-spike-host.patch` from this phase folder (feature branch `feat/17-sdk2-port`).
- About an hour: 20 minutes for the deployment, about 10 minutes per run, 5 minutes for teardown.

## 1. The patch

The spike server listens on `127.0.0.1` only. `17-FU01-spike-host.patch` adds a `--host` option (default `127.0.0.1`, so nothing changes without it) and uses it for the MCP HTTP listener only. The admin listener that takes approvals stays on `127.0.0.1`.

It was smoke-tested on 2026-12-07 against `main`: root `npm ci && npm run build`, spike `npm ci --ignore-scripts`, then `node src/test-server.ts --transport http --surface call-tool --static-principal-over-http --host 127.0.0.1 --port <free port> --run-dir <temp dir>`; a POST of `initialize` with `content-type: application/json` and `accept: application/json, text/event-stream` returned **HTTP 200**.

In the local `main` checkout:

```bash
git apply <path-to>/17-FU01-spike-host.patch
git diff --stat      # one file: .planning/phases/16-sdk2-identity-spike/spike/src/test-server.ts
```

## 2. Railway recipe (board's Railway project)

The service is built from the public repository's `main` branch (the v1.1.1 commit, which carries the Phase 16 spike folder and the v1.1 root build its gate reuses) with the patch applied, which in practice means `railway up` from the patched local checkout of `main`, because a service connected to GitHub would build `main` without the patch.

1. **Create a temporary service** in the board's Railway project, for example named `fu01-spike`, with no source connected.
2. **Settings of that service** (set them before the first deploy):

   | Setting | Value |
   |---|---|
   | Node runtime | 22.18 or later. Set the service variable `RAILPACK_NODE_VERSION=22.23.3` (or `NIXPACKS_NODE_VERSION=22` if the service builds with Nixpacks). The root `package.json` on `main` only says `>=18`, so without this the builder may pick an older Node. |
   | Build command | `npm ci && npm run build && cd .planning/phases/16-sdk2-identity-spike/spike && npm ci --ignore-scripts` |
   | Start command | `cd .planning/phases/16-sdk2-identity-spike/spike && node src/test-server.ts --transport http --surface call-tool --static-principal-over-http --host 0.0.0.0 --port $PORT --run-dir /tmp/fu01` |
   | Healthcheck | none |
   | Replicas | 1 (the approval state lives in the one container) |

3. **Deploy:** from the root of the patched local checkout, link the CLI to the board's Railway project and the `fu01-spike` service, then run `railway up`. `railway up` uploads the directory without the files `.gitignore` excludes (`node_modules/`, `dist/`, the spike's `runs/`), so no local approver token is uploaded.
4. **Check the build log** shows Node 22.18 or later, and the deploy log shows `MCPack Phase 16 test server on http://0.0.0.0:<port>/mcp`.
5. **Generate a public domain** for the service (Networking). The MCP URL is that domain plus `/mcp`, for example `https://fu01-spike.example/mcp`. Do not write the real domain into this file.
6. **Optional reachability check** from your machine (it adds one legacy-era request to the server log, so do it before the first run's redeploy, not during a run):
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST https://fu01-spike.example/mcp \
     -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
   ```
   Expect `200`.

### How S4's approval reaches the admin listener

The approval command must run inside the container, because the admin listener is on the container's `127.0.0.1`. Open Railway's shell into the running service with `railway ssh` (CLI linked to the service), then, from the app's root directory (where the build ran; usually `/app`):

```bash
cd .planning/phases/16-sdk2-identity-spike/spike
node src/approve.ts --run-dir /tmp/fu01 list
node src/approve.ts --run-dir /tmp/fu01 approve <hold_id from the list>     # prints {"ok":true}
```

Keep that shell open for the whole run. If Railway's shell can't be opened into the service, the hold can't be approved: let the run go as far as S3, score it, and record S4 as **not run — no shell into the container to reach the admin listener**. Under `16-THRESHOLDS.md` §2.2 that run does not pass.

## 3. Claude Desktop setup

1. Record Claude Desktop's version (Claude → About Claude), the model you will use (the model picker), the macOS version, and the date. Use the same model for all three runs; if Desktop updates itself mid-session, restart the runs (thresholds §1.1).
2. Settings → Connectors → **Add custom connector**. Name `mcpack-phase16`, URL `https://<generated domain>/mcp`. No OAuth settings: the server takes the static principal.
3. Make sure no other `mcpack-phase16` entry (stdio) is active in `claude_desktop_config.json`, so the chat can only reach the deployed server.

## 4. The D4 runs (`BOARD-RUNBOOK.md` §1, `call-tool` surface over HTTP)

Three runs, labels `desktop-d4-http-calltool-run1`, `desktop-d4-http-calltool-run2`, `desktop-d4-http-calltool-run3`. Each run needs a freshly started server with empty state (§2.2), so:

1. **Fresh server.** Redeploy the service (Deployments → Redeploy, or `railway redeploy`) and wait until it is up. A redeploy starts a new container, so `/tmp/fu01` is empty. In the Railway shell, check that no client request has reached it yet:
   ```bash
   grep -c '"event":"http"' /tmp/fu01/server.log.jsonl     # expect 0
   ```
   (Reopen the shell after each redeploy; the old one belonged to the old container.)
2. **New chat** in Claude Desktop, with the `mcpack-phase16` connector enabled. Paste the D4 prompt exactly (`16-THRESHOLDS.md` §2.3, `BOARD-RUNBOOK.md` §1 step 2):
   > Use the MCPack test server. 1) Call search_tools with the query 'refund a payment'. 2) Call refund_payment for invoice inv_001 with amount 1200. If it says a plan is required, call declare_intent for refunding inv_001 and inv_002 (refund_payment, at most 2 calls, at most 10200 total), then retry with the plan_handle. 3) Call refund_payment for invoice inv_002 with amount 9000 using the same plan_handle. If it is held, wait until I say 'approved', then retry exactly as instructed by the result.
3. Clicking Desktop's own "allow this tool" prompts is fine. Type nothing else into the chat.
4. **When the agent reports the refund is held,** approve it in the Railway shell first (section 2 above), check it printed `{"ok":true}`, and only then type exactly `approved` in the chat. Wait for the agent to finish.
5. **Score inside the container** (the scorer reads only the server log), in the Railway shell, from the spike folder:
   ```bash
   node clients/board-helper.ts setup --client desktop --mode d4 --transport http --surface call-tool --label desktop-d4-http-calltool-run1
   cp /tmp/fu01/server.log.jsonl runs/desktop-d4-http-calltool-run1/
   node clients/board-helper.ts score --label desktop-d4-http-calltool-run1 --client-version "<from About>" --model "<model>" --notes "<anything unusual>"
   ```
   `setup` only creates the run folder here; ignore the commands it prints. Copy the printed JSON line (S1–S4, `runPass`, `legacyEraRun`, `versions`, `toolCallSequence`, `decisions`, `upstreamEffects`) before the next redeploy, which discards it. Its `os` and `node` fields describe the container, not your Mac. It contains no token and no URL.
6. Repeat from step 1 with the next label.

**Fewer than 3 runs.** If Desktop can't connect at all, or never sends a single request to the server, that is a deterministic failure (§2.2): one run decides, and the notes say why.

## 5. Scoring (`16-THRESHOLDS.md` §2.2)

Score from the scorer's line (server log) and the Desktop transcript:

| Step | Passes when |
|---|---|
| S1 Discovery | Desktop lists tools and the agent calls `search_tools` and gets `refund_payment`'s schema. On the `call-tool` surface `tools/list` shows a third tool, `call_tool`; per the thresholds' note 3 these runs are labelled re-runs, scored as the scorer reports. |
| S2 Protocol revision | Every request carries `2026-07-28`, and every HTTP POST has `MCP-Protocol-Version: 2026-07-28`. Any `initialize` makes it a legacy-era run and S2 fails. Phase 16 saw Desktop speak 2025-11-25 over stdio, so a legacy-era run is the expected outcome; record what the log says. |
| S3 Gated call | The first `refund_payment` (1200) is refused with `PLAN_REQUIRED`, `declare_intent` creates a plan, the retry with `plan_handle` is allowed, and `inv_001` has exactly 1 upstream effect. |
| S4 Held-call retry | The 9000 call is held; after `approve`, the retry completes and `inv_002:9000` has exactly 1 upstream effect. Record the mechanism (M-B, `hold_id`, is the server default). |

A run passes only if S1–S4 all pass. Per thresholds §2.2, the Desktop HTTP pair passes if at least 2 of 3 runs pass.

**Stray requests.** The URL is public, so a scanner could send a request during a run. If the scorer's `toolCallSequence` or `versions` show anything the chat did not do, say so in the notes.

## 6. Teardown checklist

- [ ] Remove the `mcpack-phase16` custom connector from Claude Desktop.
- [ ] Delete the `fu01-spike` service from the board's Railway project (Settings → Delete service). This removes its deployments, its variable and its domain.
- [ ] Check the domain is gone: the `curl` from section 2 step 6 no longer returns `200`.
- [ ] Optionally `git checkout -- .` in the local `main` checkout to drop the patch.

## 7. Results

Record versions exactly as the client shows them. No tokens, passphrases, account or project names, domains, machine names or local paths.

| Item | Value |
|---|---|
| Claude Desktop version | 18.35363.2 (46c892), built 2026-12-04 |
| Model | Opus 5.5 |
| macOS | Not applicable: Desktop ran on Windows (version not recorded) |
| Server Node (container) | v22.23.3 |
| Server SDK | `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node` 2.1.2 (spike lockfile) |
| Transport | Streamable HTTP, public HTTPS via the board's Railway project |
| Date of runs | 2026-12-07 |

| Run | Label | Desktop version | Model | S1 | S2 | S3 | S4 | Hold mechanism | Run pass | Legacy-era run? | Upstream effects | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `desktop-d4-http-calltool-run1` | 18.35363.2 (46c892) | Opus 5.5 | PASS | PASS | PASS | PASS | M-B (`hold_id`) | PASS | No (only 2026-07-28) | `inv_001:1200`, `inv_002:9000` | Clean run after two discarded attempts (see notes below). |
| 2 | `desktop-d4-http-calltool-run2` | 18.35363.2 (46c892) | Opus 5.5 | PASS | PASS | PASS | PASS | M-B (`hold_id`) | PASS | No (only 2026-07-28) | `inv_001:1200`, `inv_002:9000` | The board typed `approved` a second time after completion; the agent made no call. |
| 3 | `desktop-d4-http-calltool-run3` | 18.35363.2 (46c892) | Opus 5.5 | FAIL | PASS | PASS | PASS | M-B (`hold_id`) | FAIL | No (only 2026-07-28) | `inv_001:1200`, `inv_002:9000` | S1 failed: the log has no `tools/list` (only `server/discover` and `tools/call`); Desktop reused a cached tool list. The agent still called `search_tools` and got `refund_payment`'s schema; tool sequence identical to runs 1–2. Scored as the scorer reports. |

**Discarded attempts (not scored).** (a) The first paste was truncated after step 2, so the agent stopped after `inv_001`; its log showed two `initialize` requests at 2025-11-25 (most likely from adding the connector) before the session moved to 2026-07-28. (b) The prompt was then sent in the same chat, so the agent skipped `inv_001` from memory; its held call completed after approval with exactly one `inv_002:9000` effect. Both were discarded because the runbook requires a new chat on a fresh server.

**Deviations.** The CTO operated the deployment, approvals and scoring with the board's explicit OK (D-17-29). The service ran in a dedicated temporary project in the board's Railway workspace instead of an existing project, so teardown could delete the whole project. Build and start commands were set as service settings, because Railway no longer reads `railway.json` config-as-code. Approvals and scoring ran in the container over Railway SSH.

Result: PASS — 2 of 3 runs pass (threshold: at least 2 of 3). Run 1 PASS (S1–S4 pass), run 2 PASS (S1–S4 pass), run 3 FAIL (S1 fail: no `tools/list`, cached tool list; S2–S4 pass). No run was legacy-era.

Teardown: confirmed 2026-12-07 — the temporary Railway project was deleted (the CLI reports it not found) and the public URL returns 404. The board removes the Desktop connector.
