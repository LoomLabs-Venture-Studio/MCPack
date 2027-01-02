# MCPack

Identity-verified, role-based access to MCP tools. MCPack checks who is calling (a verified bearer token over HTTP, a configured principal on stdio), maps the caller to a role, and lets agents see and call only the tools that role permits. Agents find those tools through one `search_tools` tool instead of receiving every schema on connect.

Built for a venture studio that needed to give co-founders and partners agent-level access to a shared stack without building another admin dashboard. Their Claude session becomes a terminal into the shared venture, scoped to what they should actually be able to touch.

## Install

**This page describes MCPack 2.0, which isn't released.** npm serves 1.1.2, and that is what the command below installs.

```
npm install @llvs/mcpack
```

Upgrading from 1.1 is a breaking change: read the "Upgrade notes (2.0.0 in progress)" entry in the [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md) before you update.

### Requirements

- **Node.js 22.13 or later.** Stay on MCPack 1.1.x for older Node.
- **Peer dependencies (MCP SDK 2.x):** `@modelcontextprotocol/server ^2.4.0` (required); `@modelcontextprotocol/node ^2.1.2` (optional, for HTTP serving) and `@modelcontextprotocol/client ^2.4.0` (optional, for wrap mode). The optional ones are loaded only when used. 2.6.0 or later is recommended for wrap and proxy mode: older clients can drop progress written in the same read as the result.
- MCPack 2.0 does not support `@modelcontextprotocol/sdk` 1.x. MCPack 1.1.x serves SDK 1.x servers; its SDK compatibility matrix is in the 1.1.1 CHANGELOG entry.

## MCPack 2.0 (in progress): a gate for agent tool calls

Roles decide which tools an agent may call. MCPack 2.0 also decides each call: whether it fits what the agent said it would do, whether it is too big to run without a person, and who that person is. In enforce mode, a call that needs a person is held. Once it is approved, MCPack runs it itself, at most once. When MCPack can't know whether an approved call with side effects ran, it doesn't send it again on its own. The role your rulebook names in the tool's `deadLetter` settles it; without one, nobody can.

> **Status: in progress, not on npm.** `npm install @llvs/mcpack` still installs 1.1.2. Built so far: verified callers and roles (Phase 17); the decision pipeline with declared plans, holds and approvals (Phase 18); the durable journal, the sealed rulebook and the evidence chain (Phase 19); adapter conformance and the end-to-end example (Phase 20); and, in Phase 21, enforce mode's check that the gate runs as a different OS user from the agent, and watch mode, which records what enforce would do and blocks nothing on risk. Still to come before 2.0.0: the rest of Phase 21 and release hardening (Phase 22). A release guard refuses to publish 2.0 until it is ready.

**Two modes.** Give `config.enforce` and MCPack enforces: at every start it checks that the gate runs as an OS user the agent can't act as, from code and files the agent can't change, and it refuses to start if any check fails ([enforce mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md)). Leave it out and MCPack runs in watch mode: the same pipeline decides every call, the evidence records what enforce would have refused or held, and the call is forwarded ([watch mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/watch-mode.md)). Watch is a record, not a block: an agent running as the gate's own user can bypass any gate.

**What the gate does with each call:**

- **One decision pipeline.** Every `tools/call`, direct or through `call_tool`, passes the same nine stages in a fixed order: raw-input and identity checks, the role, a check-back, hard rules, argument parsing, the plan, your rules and an optional risk engine, hold admission, and the quota reservation. The first stage that refuses decides. A refusal is a fixed text with a decision ID; it never names a rule or reveals a limit.
- **Rules across a person's agents.** Label what a tool's answers carry (`dataClasses: ['customer']`), and a rule can hold or refuse a later call through the same gate once any agent of the same person has reached that data. It goes by what was reached: copied data itself isn't recognised ([sessions](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/sessions.md)).
- **Declared plans.** A tool can require a plan. The agent declares one with `declare_intent` (its goal, the tools, per-tool limits, optional targets, an expiry) and passes the returned `plan_handle` with each call. Within the rulebook's automatic caps the plan is approved by rule; above them a person decides. A call outside the plan's tools, targets or limits is refused, and no answer states a cap ([what can still be learned](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/limits.md#what-the-gate-doesnt-cover)).
- **Holds, decided by a person, run by MCPack.** A call above a threshold (alone, or added up per person and target over a window) or matching a hold condition is held: the agent gets a `hold_id`. An approver reviews exactly what will run, with the target in full and invisible characters made visible, and approves or denies it through the approver API. On approval MCPack re-checks the plan and the current rules, then runs the call itself, at most once; the agent checks back with the `hold_id` and gets the result. An approved run whose outcome is unknown becomes a dead letter, for the tool's `deadLetter` role.
- **A generic rulebook, sealed.** Per tool: whether it needs a plan; what it acts on (its target); what it uses (its measure, read by the gate from the arguments, in any unit: rows, recipients, cents); when to hold and who approves; what is always refused. Plus rolling caps per person across plans. The rulebook lives in a reviewed manifest file, pinned by its hash, which also pins every tool's input schema and description: the gate refuses to start on a rulebook whose hash differs from the pinned one, or on a tool whose input schema or description changed.
- **Every decision on record, on disk first.** Given a journal, plans, quotas, holds and approvals are kept on the gate's disk, so a restart or a crash (`kill -9`) loses nothing. Each call's evidence record is flushed before the tool runs, and each refusal's before it is sent. Records are hash-chained, hold keyed hashes instead of arguments (unless you opt in), and go on to an evidence sink you choose (files by default); a slow or failed sink holds no call back until the unsent evidence fills the journal's buffer (256 MiB by default). At that limit, and whenever evidence can't be written, gated calls are refused rather than run unrecorded.
- **Several copies, one machine.** Clients such as Claude Desktop start a stdio server twice. Every copy of a deployment on one machine shares its journal: one budget, one hold queue, one approver socket. Copies on several machines are planned after 2.0.
- **Approvals where your team works.** Signed hold-event webhooks, a small approval-connector interface for chat or ticket tools, and the `mcpack-approve` command for a terminal.
- **Proxy mode.** `createMCPackProxy` puts one gate in front of up to 64 MCP servers, in any language, that you start as a command or reach by URL, and of your own tools beside them.

The example below runs in **watch mode**, because it gives no `config.enforce`. Nothing is blocked on risk. The paths are those of the [reference enforce layout](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md#the-reference-layout); to try watch mode, use any private directory on a local disk.

```typescript
import { createMCPackServer, fileKeyProvider } from '@llvs/mcpack';
import type { MCPackServerConfig } from '@llvs/mcpack';

const config: MCPackServerConfig = {
  name: 'ops-server',
  version: '1.0.0',
  tools,                                         // get_deals, deploy_service, send_email
  roles: {
    agent: { tools: ['get_deals', 'deploy_service', 'send_email'] },
    'release-manager': { tools: [] },            // approves; calls nothing itself
  },
  keys: fileKeyProvider({ path: '/run/mcpack-keys/keys.json' }),               // the deployment keys (mode 600)
  manifest: { file: '/srv/mcpack-gate/private/manifest.json', hash: 'sha384:4b1d…' }, // the rulebook, sealed by its hash
  journal: { dir: '/srv/mcpack-gate/private/journal' },                        // plans, quotas, holds and evidence
};

// Watch mode. For enforce mode, replace these two lines with the next block.
const packed = await createMCPackServer({ ...config, defaultRole: 'agent' });
await packed.serveStdio();
```

The manifest holds the rulebook:

```json
{
  "mcpackManifest": 1,
  "deployment": { "id": "ops", "generation": 1 },
  "rulebook": {
    "version": 1,
    "tools": {
      "get_deals": { "needsPlan": false },
      "deploy_service": {
        "needsPlan": true,
        "effect": "deploy",
        "target": {
          "arg": ["/service", "/env"],
          "canonicalise": ["trim", "casefold"],
          "pattern": ["^[a-z0-9][a-z0-9-]{0,62}$", "^(dev|staging|prod)$"]
        },
        "hold": { "when": [{ "id": "deploy.prod", "arg": "/env", "op": "eq", "value": "prod" }], "approverRole": "release-manager" },
        "deadLetter": { "role": "release-manager" }
      },
      "send_email": {
        "needsPlan": true,
        "effect": "send email",
        "measure": { "arg": "/to", "of": "length", "unit": "recipients" },
        "hold": { "approvalThreshold": 100, "approverRole": "release-manager" },
        "deadLetter": { "role": "release-manager" }
      }
    },
    "planApproverRole": "release-manager",
    "planCaps": {
      "*": { "tools": { "deploy_service": { "calls": 5 }, "send_email": { "calls": 20, "measure": 500 } }, "maxExpiresInSeconds": 3600 }
    }
  },
  "tools": []
}
```

With a rulebook, every tool needs an entry or startup refuses, in either mode, so no tool escapes the rulebook by being left out. In enforce mode, a deploy to `prod` waits for a release manager, and so does any email that takes one person past 100 recipients in a day. A staging deploy inside a declared plan runs at once.

A plan that names a tool needing one, with no cap for the caller's role, is never approved by rule: a person decides. The request must then give `max_calls` for that tool; without it the plan is denied, because approving it would set no limit. If the tool is also measured and the request gives no `max_measure`, the plan still goes to a person, and `mcpack-approve show` prints `no limit` for its measure.

**Enforce mode** takes the same configuration, plus approvers who sign in, and `config.enforce`:

```typescript
// In place of the two watch-mode lines (`const packed = …` and `await packed.serveStdio()`).
const packed = await createMCPackServer({
  ...config,                                     // as above, without defaultRole
  identity: {
    // The stdio agent. Its tenant must be the approvers' (here the issuer's namespace).
    static: { issuer: 'static', subject: 'ops-agent', tenant: 'corp', userKey: '["static","ops-agent"]', role: 'agent' },
    issuers: [{ issuer: 'https://login.example.com', namespace: 'corp', tenant: 'single', person: { claim: 'oid' } }],
    resources: { approver: 'https://approver.example.com' },
    verifier,                                    // an OAuthTokenVerifier, e.g. from @llvs/mcpack-oidc
  },
  roleMapping: [{ when: { issuer: 'https://login.example.com', scopesAll: ['approve'] }, role: 'release-manager' }],
  enforce: {
    launcher: {
      wrapper: '/usr/local/sbin/mcpack-gate-launcher',
      cwd: '/srv/mcpack-gate',
      command: ['/opt/mcpack-node/bin/node', '--disable-sigusr1', '/opt/mcpack-gate/gate.mjs'],
      env: { PATH: '/opt/mcpack-node/bin:/usr/bin:/bin', HOME: '/srv/mcpack-gate' },
    },
    // What the check can't see. Every statement must be true, and you are the one saying so.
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
await packed.createApproverListener();           // where approvers decide
await packed.serveStdio();
```

The code alone isn't enough. The gate must run as its own OS user, from code and files the agent can't change, started through a root-owned launcher, with its keys in memory. [Enforce mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md) describes the layout; a start that fails a check is refused. It runs on Linux, and [doesn't start on macOS](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13).

**The same call in each mode.** The agent calls `deploy_service` with `{ service: 'api', env: 'prod' }`:

| | Watch | Enforce |
|---|---|---|
| With no plan | Runs. The evidence says enforce would have refused it (`wouldBe: { outcome: 'deny', stage: 'plan' }`) | Refused with `PLAN_REQUIRED` |
| Inside a declared plan | Runs at once. The evidence says enforce would have held it (`wouldBe: { outcome: 'hold', stage: 'rules' }`). Nobody is asked | Doesn't run. The agent gets a `hold_id`. Once a release manager approves, MCPack runs it, at most once, and the agent checks back with the `hold_id` |

`mcpack manifest hash /srv/mcpack-gate/private/manifest.json` prints the hash to pin. With `"tools": []`, the first start refuses and prints each served tool's pin (digests of its input schema and description) for you to review and paste in; then hash and pin again. Raise `deployment.generation` with every change.

In enforce mode, approve from a terminal with the bundled CLI, which talks to the approver API like any other approval tool. On Linux, over the gate's socket or a loopback address, it reads the token only from memory: write it with [the whole command](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/approvals.md#with-a-verified-approver-token), for the first token and each fresh one (on macOS use any private file). In the reference layout `--journal` works only as the gate's own user; an approver elsewhere uses `--url` and [a TLS proxy](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md#approvals):

```sh
mcpack-approve list --status pending --journal /srv/mcpack-gate/private/journal --token-file /dev/shm/mcpack-approver/approver.token
mcpack-approve show hold_… --journal /srv/mcpack-gate/private/journal --token-file /dev/shm/mcpack-approver/approver.token
mcpack-approve approve hold_… --digest sha384:… --journal /srv/mcpack-gate/private/journal --token-file /dev/shm/mcpack-approver/approver.token
```

The `mcpack` command checks and repairs a journal offline (`mcpack journal verify`, `restore`, `accept-truncation`, `clock-reset`) and hashes manifests (`mcpack manifest hash`, `check`).

Read more:

- [Walkthrough](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/walkthrough.md): the end-to-end example, step by step. In a clone, `npm run example:e2e` runs a plan and a refund over the threshold in watch mode (forwarded and recorded as would-be held) and the evidence check, with no credentials; `-- --upstream https` runs the same with a local HTTPS tool server (it needs `openssl`); the hold and the approval run in CI's enforce job.
- [Approvals](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/approvals.md): the approver API, what an approval screen shows, dead letters, hold events and webhooks, approval connectors, and [`mcpack-approve`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/approvals.md#the-developer-cli-mcpack-approve).
- [The manifest](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/manifest.md): the sealed rulebook, tool pins and the workflow for changes.
- [The journal](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/journal.md): storage, several copies on one machine, compaction, the gate's clock, recovery and the `mcpack` command.
- [Evidence](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/evidence.md): what a record holds, sinks, checkpoints, and what happens when evidence can't be written.
- [Adapter contracts](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/contracts.md) (ADR-004 v1): the interfaces a risk engine, an evidence sink or a checkpoint store implements, what each must do, the stability of every public type, format and message, and the conformance suite (`@llvs/mcpack/conformance`) that checks an adapter.
- [Enforce mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md): the reference layout (accounts, launcher, one `sudo` grant), the startup checks and what each failure says, `mcpack enforce check`, upstream credentials in `secretFiles`, and what the check can't prove.
- [Watch mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/watch-mode.md): what still blocks, `wouldBe` and `cumulativeSkipped` in the evidence, what isn't predicted, and what the upstream receives (including the caller's `_meta`).
- [Proxy mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md): one or several tool servers, started as a command or reached by URL, and your own tools beside them; what each receives, and the limits.
- [Migrating from 1.1 to 2.0](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/migration-v2.md): each change for a 1.1 user, what you see if you don't make it, and how to go back.
- The [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md) "Upgrade notes (2.0.0 in progress)": every new config key and export, the known limits, and what changes when you upgrade from 1.x.

**Requirements and limits of the journal.** A local filesystem (network filesystems, tmpfs and ramfs are refused), Linux or macOS (on Windows, run the server inside WSL; [enforce mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md#platforms) on WSL is experimental, not verified on a real machine; it [doesn't start on macOS](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13) in 2.0, where MCPack runs in watch mode), the system clocks of all copies within 5 seconds of each other, and every copy of a deployment on one machine: a hosted server runs one copy. Each gated call waits for one disk flush, shared with the calls beside it, so the added latency depends on the disk: the gate measures `fsync` at startup and warns when 1 ms plus twice its p99 passes 25 ms.

**Not in 2.0:** native Windows (run the server inside WSL; enforce mode on WSL is experimental, not verified on a real machine), enforce mode on macOS ([known issue](https://github.com/LoomLabs-Venture-Studio/MCPack/issues/13)) and copies of one deployment on several machines.

## What's New in v1.1 (Search & Observability)

v1.1 is fully backward compatible: `v1.0 → v1.1 requires zero config changes`. The new features are opt-in; with no `embeddings` configured, the search code path is byte-identical to v1.0 keyword-only behavior.

### Semantic search (opt-in)

Pair MCPack with [`@llvs/mcpack-embeddings`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/packages/mcpack-embeddings/README.md) to enable hybrid semantic + keyword ranking:

```ts
import { mcpack } from '@llvs/mcpack';
import { createMiniLMProvider } from '@llvs/mcpack-embeddings';

const { handle, serveStdio } = await mcpack(server, {
  roles,                // as in the Quick Start below
  defaultRole: 'advisor',
  embeddings: { provider: await createMiniLMProvider() },
});
```

Default hybrid weights: `0.7` semantic + `0.3` keyword (configurable via `MCPackConfig.embeddings.weights`). When the semantic index is still building, queries fall back to v1.0 keyword scoring — `search_tools` is never blocked. See [`docs/semantic-search.md`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/semantic-search.md) for the full reference.

### Tool usage analytics (in-process)

Inspect search / call / denial / miss patterns and dead tools without exposing analytics over the MCP wire:

```ts
const snap = handle.getAnalytics({ role: 'cofounder' });
console.log(snap.summary.byRole.cofounder.deadTools);
```

`getAnalytics()` lives on the returned server handle, NOT as a callable MCP tool. Operator-only by architecture — agents calling `tools/call` with name `getAnalytics` receive the standard `"Unknown tool: getAnalytics"` opaque-denial response. See [`docs/analytics.md`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/analytics.md) for the API reference.

### Measured v1.1 results

The two Stripe targets were set against Stripe MCP tool surfaces that Stripe has since replaced, so each Stripe figure below names its date and surface. The two performance targets were measured offline, without Stripe.

| Target | Threshold | v1.1 status |
|--------|-----------|-------------|
| Stripe MCP token reduction (hybrid) | ≥ **80.7%** aggregate, the v1.0 figure on Stripe's 28-tool surface (2026-03-22, keyword) | **Not comparable.** That surface no longer exists. On Stripe's current 9-tool surface (2026-12-06, cold sessions, character-based estimate): 46.6% hybrid, 43.8% keyword with 1 miss. See [Token Reduction](#token-reduction-a-side-effect-worth-measuring). |
| 50-query intent benchmark recall@5 delta | hybrid ≥ keyword + 15 pp | +37.5 pp, measured 2026-04-27 on Stripe's 31-tool surface. Can't be re-run as written: none of the benchmark's 21 expected tools exists in the current 9-tool surface. |
| `search_tools` p99 latency delta vs v1.0 | ≤ 50 ms | **3.057 ms** PASS |
| Semantic index build for 50-tool MiniLM engine | ≤ 5,000 ms | **216.6 ms** PASS |

Full release-measurement report: [`docs/reports/v1.1-release-report.md`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/reports/v1.1-release-report.md).

## Quick Start

```typescript
import { mcpack } from '@llvs/mcpack';

// your existing MCP server (an SDK 2.x Server or McpServer), with every tool registered
const server = createMyServer();

const { handle, serveStdio } = await mcpack(server, {
  roles: {
    cofounder: { tools: ['get_deals', 'update_deal_status', 'list_payments'] },
    advisor:   { tools: ['get_deals'] },
    admin:     '*'
  },
  defaultRole: 'advisor'
});

// MCPack is now connected to your server: serve through MCPack, not server.connect()
await serveStdio();
```

That's it. Your server now enforces role-based access at both layers:

- **Discovery:** `tools/list` returns `search_tools`, `declare_intent` and `call_tool`. Agents search by keyword and only see tools their role permits, then call them directly or through `call_tool`. (`declare_intent` is for plans; without a rulebook no tool needs one.)
- **Execution:** `tools/call` is blocked for out-of-role tools — even if the agent somehow knows the name. The error is deliberately opaque: `"Unknown tool: {name}"`. Restricted tools are invisible, not just blocked.

## How It Works

**1. Agent connects.** `tools/list` returns three tools: `search_tools`, `declare_intent` and `call_tool`. No schema dump.

**2. Agent searches.** Calls `search_tools` with a natural language query. MCPack returns matching schemas, filtered by role, ranked by relevance.

```json
{
  "name": "search_tools",
  "arguments": { "query": "deals and payments", "limit": 3 }
}
```

**3. Agent sees only what their role allows.**

A `cofounder` searching "deals and payments" sees `get_deals`, `update_deal_status`, `list_payments`. An `advisor` searching the same query sees only `get_deals`. An `admin` with `'*'` sees everything.

**4. Execution is enforced.** If an `advisor` tries to call `update_deal_status` directly, MCPack returns `"Unknown tool: update_deal_status"` — not "access denied", not "insufficient permissions". The tool doesn't exist as far as that agent knows.

## Three Modes

### Wrap Mode

Wrap any existing MCP server with one function call. MCPack connects to your server in-process, as a proxy, and puts RBAC and lazy discovery in front of it.

```typescript
import { mcpack } from '@llvs/mcpack';

const { handle, serveStdio } = await mcpack(server, {
  roles: {
    cofounder: { tools: ['get_deals', 'update_deal_status', 'list_payments'] },
    advisor:   { tools: ['get_deals'] },
    admin:     '*'
  },
  defaultRole: 'advisor'
});

await serveStdio();
```

- **Register every tool before you call `mcpack()`.** The tool list is fixed at startup: a tool registered after wrapping is refused with `Unknown tool: <name>`, even for a role with `'*'`.
- Don't connect your server to stdio or HTTP yourself; MCPack serves it through `serveStdio()` and `createHttpListener()`.

### Build Mode

Build a new MCP server from scratch with RBAC baked in from the start.

```typescript
import { createMCPackServer } from '@llvs/mcpack';

const { handle, serveStdio, createHttpListener } = await createMCPackServer({
  name: 'venture-server',
  version: '1.0.0',
  roles: {
    cofounder: { tools: ['get_deals', 'update_deal_status', 'list_payments'] },
    advisor:   { tools: ['get_deals'] },
    admin:     '*'
  },
  defaultRole: 'advisor',
  tools: [
    {
      name: 'get_deals',
      description: 'List all active deals in the pipeline',
      inputSchema: { type: 'object', properties: {} },
      handler: async (args, ctx) => {
        return { deals: await db.getDeals() };
      },
    },
    // ... more tools
  ],
});

await serveStdio();
```

Every mode returns the same `{ handle, serveStdio, createHttpListener, createApproverListener }`. On stdio, every caller is the configured principal (here, `defaultRole`). Over HTTP, `createHttpListener()` serves callers that present a verified bearer token, configured through `identity` (for example with [`@llvs/mcpack-oidc`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/packages/mcpack-oidc/README.md)), and `roleMapping` gives each verified caller a role.

**Microsoft Entra ID:** Entra v2.0 access tokens carry a client ID, not a URL, as their audience, and MCPack refuses them. Give the API an App ID URI equal to the endpoint URL (`identity.resources.mcp`), request v1.0 access tokens, and use a tenant-specific issuer.

### Proxy Mode

Put MCPack in front of MCP servers you start as a command, or reach by an `https://` URL (part of 2.0, not yet published). A command runs as a child process over stdio, with `PATH` plus only the environment variables you name. A remote server is reached over verified TLS, with its credential read from a file. Either way its tools are served through the same gate.

```typescript
import { createMCPackProxy } from '@llvs/mcpack';

const { serveStdio } = await createMCPackProxy({
  roles: { agent: { tools: ['tracker.list_issues', 'tracker.create_issue'] }, admin: '*' },
  defaultRole: 'agent',
  upstreams: [{
    id: 'tracker', transport: 'stdio', command: 'node', args: ['tracker-server.js'],
    secretFiles: { TRACKER_TOKEN: '/run/mcpack-keys/tracker-token' },  // a private file, in memory
  }],
});

await serveStdio();
```

Each of its tools carries the upstream's `id` in front: `create_issue` is `tracker.create_issue`. One gate takes up to 64 servers, and your own `tools` beside them, under one rulebook, one list of approvals and one record ([several tool servers](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md#several-tool-servers-and-your-own-tools)). See [Proxy mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md) for the environment rule, [remote servers](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md#a-remote-tool-server), Windows notes and limits.

All three modes use the same engine. Same RBAC enforcement. Same `search_tools` interface. Same session-aware behavior.

## Role Resolution

```typescript
roles: {
  reader: { tools: ['get_deals', 'list_payments'] },                  // tool names
  editor: { inherits: ['reader'], tools: ['update_deal_status'] },    // plus every tool of reader
  admin:  '*',                                                        // every tool
}
```

In proxy mode a role's list can also hold `'<id>.*'`, every tool of the tool server `<id>`:

```typescript
roles: { agent: { tools: ['crm.*', 'mail.send_email'] } }
```

- A role is `'*'` (every tool; in proxy mode those of every tool server and your own, so it grows with each you add) or `{ inherits, tools }`: `inherits` names roles whose tools it also gets, and `tools` is a list of tool names or `'*'`. Use `tools: []` for a role that only inherits. Anything else makes setup throw.
- `'<id>.*'` in `tools` (proxy mode only) means every tool that the tool server `<id>` listed at startup. It is replaced by those names at startup. No other `*` is accepted in a name. A [runnable example](https://github.com/LoomLabs-Venture-Studio/MCPack/tree/main/examples/gateway) has three tool sources behind one gate: `npm run example:gateway`. It runs in watch mode: it forwards the email sent after customer data was read and records what enforce mode would have done. A real hold and approval need [enforce mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/enforce-mode.md).
- The 1.x list format (`reader: ['get_deals', 'list_payments']`, where an entry that names a role inherits it) is still accepted and converted at startup, with a deprecation warning.
- A name can't be both a role and a tool, and an `inherits` entry must be a role you define. Inheritance cycles, role or tool names such as `constructor` or `__proto__` (names of JavaScript's built-in object properties), role names over 64 bytes, and duplicate tool names make setup throw. Names that differ only in letter case or Unicode form, such as `Billing` and `billing`, are different names. Setup logs a warning when a role name and a tool name differ only in this way; it does not warn about two tool names or two role names.
- Access is denied by default. Leaving `roles` out, or setting `roles: {}`, makes setup throw unless you set `allowAll: true`, which lets every caller see and call every tool; `allowAll: true` together with roles is refused as ambiguous.
- On stdio, every caller gets `defaultRole` (or `identity.static.role`), which must be one of your roles. Over HTTP, `roleMapping` maps each verified caller to a role; a caller no rule places sees no tools.
- MCPack copies `roles` and `defaultRole` once at setup. Changing your config object afterwards has no effect; restart with the new configuration instead.
- If a setup check fails, or the deployment keys (`keys`) fail to load within 10 s, `mcpack()` and `createMCPackServer()` reject before anything is served. A rejected `mcpack()` disconnects your server from MCPack again, so you can fix the configuration and wrap it once more.

## Session Tracking

Within a session, schemas already delivered are returned as lightweight references on later searches. Sessions are opt-in: pass `session_handle: 'new'` to `search_tools`, then the `session_handle` from the response on later calls. Each stdio connection has a session by default. Without a session, every search returns full schemas.

```json
{
  "tools": [
    { "name": "get_deals", "loaded": false, "schema": { "..." } },
    { "name": "list_payments", "loaded": true }
  ]
}
```

`loaded: false` — full schema included (first time in this session). `loaded: true` — agent already has it, MCPack sends a reference only. Calling a tool does not count as having its schema; only a search that delivered it does.

## Token Reduction: A Side Effect Worth Measuring

RBAC is the primary value. Scoping what agents can see also means they load only the schemas they need instead of the whole tool surface. How much that saves depends on how many tools the server has and how narrow the query is.

**Latest measurement: 2026-12-06, Stripe MCP, 9 tools.** Stripe's hosted MCP server (`stripe-mcp` 1.0.0), reached through `@stripe/mcp` 0.3.1 (the harness's pinned proxy) and 0.3.4 (the current release); both gave identical results. Five queries, each in a fresh MCPack session (cold), up to 5 results each. Figures are character-based estimates: characters of serialized JSON schemas, with tokens estimated as characters ÷ 4.

| Query | Without MCPack | Keyword | Hybrid (MiniLM) |
|-------|----------------|---------|-----------------|
| create a payment | 6,361 est. tokens (9 tools) | 5,110 (5 tools), 19.7% less | 2,728 (5 tools), 57.1% less |
| manage customers | 6,361 | 1,069 (2 tools), 83.2% less | 2,277 (5 tools), 64.2% less |
| subscription billing | 6,361 | 3,371 (2 tools), 47.0% less | 4,648 (5 tools), 26.9% less |
| issue refund | 6,361 | miss: no tools returned | 2,345 (5 tools), 63.1% less |
| list invoices | 6,361 | 4,761 (5 tools), 25.1% less | 4,997 (5 tools), 21.4% less |
| **Aggregate** | | **43.8% less** (4 queries; 1 miss excluded) | **46.6% less** (5 queries) |

Stripe's server now exposes nine general-purpose tools (such as `stripe_api_read` and `stripe_api_write`) instead of one tool per resource, and a query can return 5 of those 9, so the saving is modest. A query that returns no tools is a miss: it is listed, not counted as a saving. Keyword search missed "issue refund" because no tool's name or description matches it. Hybrid ranking always returns up to 5 tools, so it records no misses; this measurement counts schema text, not whether the returned tools fit the query.

**Earlier measurement: 2026-03-22 (v1.0), Stripe MCP, 28 tools: 80.7% less** (keyword, the same five queries, each scored without session reuse; character-based estimate). Stripe's hosted server then exposed 28 per-resource tools, reached through `@stripe/mcp` 0.3.1, the release current on that date. This figure can't be reproduced: `@stripe/mcp` is a proxy to Stripe's hosted server, which now serves a different set of 9 tools, so pinning the package doesn't bring the old tool list back.

Run it yourself: `STRIPE_SECRET_KEY=sk_test_... npm run harness`. `STRIPE_MCP_VERSION` picks another `@stripe/mcp` version; the hybrid column needs the optional adapter's dependencies (`cd packages/mcpack-embeddings && npm install --no-package-lock --legacy-peer-deps`). The report records the server, its tool list and a fingerprint of that list; two runs are comparable only when the fingerprints match.

## Roadmap

- **v1.0:** RBAC, keyword search, session tracking
- **v1.1:** Semantic search, tool usage analytics
- **v2.0 (in progress):** Secure MCP gate. Built: verified callers and roles on MCP SDK 2.x; the decision pipeline with declared plans, holds approved by a person and run once by MCPack, the approver API and proxy mode; the durable journal shared by every copy on a machine, the evidence chain with sinks and checkpoints, and a sealed rulebook; adapter conformance and an end-to-end example; enforce mode's separate-OS-user check and watch mode. Next: the rest of Phase 21 and release hardening (Phase 22), then the 2.0.0 release
- **After 2.0:** copies of one deployment on several machines (a cluster mode)

## Specification

See the [v1 specification](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/spec/mcpack-spec-v1.md) for the 1.x protocol details, architecture and configuration reference. It predates 2.0; the CHANGELOG upgrade notes list what changed.

## License

MIT
