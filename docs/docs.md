<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/brand/banner-dark.svg">
  <img src="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/brand/banner-light.svg" alt="MCPack: a gate for agent tool calls. Identity-verified, role-based access to MCP tools.">
</picture>

# MCPack

Identity-verified, role-based access to MCP tools. MCPack checks who is calling (a verified bearer token over HTTP, a configured principal on stdio), maps the caller to a role, and lets agents see and call only the tools that role permits. Agents find those tools through one `search_tools` tool instead of receiving every schema on connect.

Built for a venture studio that needed to give co-founders and partners agent-level access to a shared stack without building another admin dashboard. Their Claude session becomes a terminal into the shared venture, scoped to what they should actually be able to touch.

## Install

```
npm install @llvs/mcpack
```

This page describes MCPack 2.0, which is in progress and not yet published; `npm install @llvs/mcpack` still installs 1.1.x. Upgrading from 1.1 is a breaking change: read the "Upgrade notes (2.0.0 in progress)" entry in the [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md) before you update.

### Requirements

- **Node.js 22.13 or later.** Stay on MCPack 1.1.x for older Node.
- **Peer dependencies (MCP SDK 2.x):** `@modelcontextprotocol/server ^2.4.0` (required); `@modelcontextprotocol/node ^2.1.2` (optional, for HTTP serving) and `@modelcontextprotocol/client ^2.4.0` (optional, for wrap mode). The optional ones are loaded only when used.
- MCPack 2.0 does not support `@modelcontextprotocol/sdk` 1.x. MCPack 1.1.x serves SDK 1.x servers; its SDK compatibility matrix is in the 1.1.1 CHANGELOG entry.

## MCPack 2.0 (in progress): a gate for agent tool calls

Roles decide which tools an agent may call. MCPack 2.0 also decides each call: whether it fits what the agent said it would do, whether it is too big to run without a person, and who that person is. Then, if approved, it runs the call itself, exactly once.

> **Status: in progress, not on npm.** `npm install @llvs/mcpack` still installs 1.1.1. **Enforce mode needs the next phase (Phase 19):** plans, holds and approvals keep their state in a store, and until Phase 19's durable state journal the only store is in memory, so a deployment with a `rulebook` or a risk engine refuses to start outside MCPack's own tests. A release guard keeps 2.0 off npm until then. Without either, 2.0 already works as a role gate: verified callers, roles, `search_tools` and `call_tool`, in build, wrap and proxy mode.

**What the gate does with each call:**

- **One decision pipeline.** Every `tools/call`, direct or through `call_tool`, passes the same nine stages in a fixed order: raw-input and identity checks, the role, a check-back, hard rules, argument parsing, the plan, your rules and an optional risk engine, hold admission, and the quota reservation. The first stage that refuses decides. A call MCPack can't tie to a caller, or for a tool outside the caller's role, gets `Unknown tool: <name>`; a refusal at any later stage is a fixed text with a decision ID. Neither names a rule or reveals a limit.
- **Declared plans.** A tool can require a plan. The agent declares one with `declare_intent` (its goal, the tools, per-tool limits, optional targets, an expiry) and passes the returned `plan_handle` with each call. Within the rulebook's automatic caps the plan is approved by rule; above them a person decides. A call outside the plan's tools, targets or limits is refused, and no answer reveals a cap.
- **Holds, decided by a person, run by MCPack.** A call above a threshold (alone, or added up per person and target over a window) or matching a hold condition is held: the agent gets a `hold_id`. An approver reviews exactly what will run, with the target in full and invisible characters made visible, and approves or denies it through the approver API. On approval MCPack re-checks the plan and the current rules, then runs the call itself, at most once; the agent checks back with the `hold_id` and gets the result. A run whose outcome is unknown becomes a dead letter that only an operator settles.
- **A generic rulebook.** Per tool: whether it needs a plan; what it acts on (its target); what it uses (its measure, read by the gate from the arguments, in any unit: rows, recipients, cents); when to hold and who approves; what is always refused. Plus rolling caps per person across plans.
- **Approvals where your team works.** Signed hold-event webhooks, a small approval-connector interface for chat or ticket tools, and the `mcpack-approve` command for a terminal.
- **Proxy mode.** `createMCPackProxy` puts the gate in front of an MCP server you start as a command, in any language.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/gate-pipeline-dark.svg">
  <img alt="The gate's decision pipeline. A tool call, direct or through call_tool, passes nine stages in order: 1 raw input and identity, 2 role, 3 check-back (a call carrying hold_id only reads its hold), 4 hard rules, 5 argument parsing, 6 plan, 7 your rules then the optional risk engine, 8 hold admission, 9 quota reservation then dispatch. The first stage that refuses decides. The call then runs and the agent gets the tool's result, or it is held and the agent gets a hold_id, or it is refused with a fixed text and a decision ID that never names the rule." src="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/gate-pipeline-light.svg">
</picture>

*Every tool call passes the same nine stages; the first stage that refuses decides whether it runs, is held or is refused.*

```typescript
import { createMCPackServer, fileKeyProvider } from '@llvs/mcpack';

const packed = await createMCPackServer({
  name: 'ops-server',
  version: '1.0.0',
  tools,                                         // get_deals, deploy_service, send_email
  roles: {
    agent: { tools: ['get_deals', 'deploy_service', 'send_email'] },
    'release-manager': { tools: [] },            // approves; calls nothing itself
  },
  defaultRole: 'agent',
  keys: fileKeyProvider({ path: 'mcpack-keys.json' }), // the deployment keys (mode 600)
  rulebook: {
    version: 1,
    tools: {
      get_deals: { needsPlan: false },           // harmless: one line
      deploy_service: {
        needsPlan: true,
        effect: 'deploy',
        target: {
          arg: ['/service', '/env'],
          canonicalise: ['trim', 'casefold'],
          pattern: ['^[a-z0-9][a-z0-9-]{0,62}$', '^(dev|staging|prod)$'],
        },
        hold: { when: [{ id: 'deploy.prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: 'release-manager' },
      },
      send_email: {
        needsPlan: true,
        effect: 'send email',
        measure: { arg: '/to', of: 'length', unit: 'recipients' }, // counted by the gate, never self-reported
        hold: { approvalThreshold: 100, approverRole: 'release-manager' },
      },
    },
    planApproverRole: 'release-manager',
    planCaps: {
      '*': { tools: { deploy_service: { calls: 5 }, send_email: { calls: 20, measure: 500 } }, maxExpiresInSeconds: 3600 },
    },
  },
});
```

Here a deploy to `prod` waits for a release manager, and so does any email that takes one person past 100 recipients in a day. A staging deploy inside a declared plan runs at once. In enforce mode every tool needs an entry or startup refuses, so no tool escapes the rulebook by being left out.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/hold-approval-dark.svg">
  <img alt="Sequence of a held call between the agent, MCPack, an approver and the tool. The agent calls a tool; MCPack holds it, answers HELD with a hold_id and sends a signed hold event to the approver's tool. The approver reads exactly what will run with their own token, then approves or denies with the statement digest; a denied or expired hold never runs. On approval MCPack checks the stored request, the caller, the plan, the role, the limits and the current rules again, then runs the stored request itself, once, with the hold's idempotency key. The agent checks back with only the hold_id and gets the stored result. A run whose outcome is unknown becomes a dead letter that an operator settles." src="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/hold-approval-light.svg">
</picture>

*A held call: the agent gets a `hold_id`, a person decides, and MCPack runs the approved call itself, at most once.*

Approve from a terminal with the bundled CLI, which talks to the approver API like any other approval tool:

```sh
mcpack-approve list --status pending --token-file approver.token
mcpack-approve show hold_… --token-file approver.token
mcpack-approve approve hold_… --digest sha384:… --token-file approver.token
```

Read more:

- [Approvals](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/approvals.md): the approver API, what an approval screen shows, dead letters, hold events and webhooks, approval connectors, and [`mcpack-approve`](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/approvals.md#the-developer-cli-mcpack-approve).
- [Proxy mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md): one stdio upstream, the environment it gets, and its limits.
- The [CHANGELOG](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/CHANGELOG.md) "Upgrade notes (2.0.0 in progress)": every new config key and export, the known limits, and what changes when you upgrade from 1.x.

**Not in 2.0 yet:** the durable state journal shared by every copy of a deployment, the evidence chain and its sinks, and the sealed rulebook (Phase 19); watch-only mode (Phase 21). MCPack already writes evidence records for plans, reserved calls, holds and approvals, in the same store batch as each state change; until Phase 19 they live in that store, and nothing chains or exports them.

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

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/modes-dark.svg">
  <img alt="Build, wrap and proxy mode side by side. In each, the agent's MCP client connects to the MCPack gate over stdio, or over HTTP with a bearer token, and the gate sits in front of the tools. Build mode, createMCPackServer: your tool handlers, in the same Node.js process. Wrap mode, mcpack(server, config): your existing SDK 2.x server, in the same process, over an in-memory MCP transport. Proxy mode, createMCPackProxy: any MCP server, in any language, started as a child process and reached over stdin and stdout." src="https://raw.githubusercontent.com/LoomLabs-Venture-Studio/MCPack/main/docs/assets/diagrams/modes-light.svg">
</picture>

*Build, wrap and proxy mode put the same gate between the agent's MCP client and your tools.*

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

Put MCPack in front of an MCP server you start as a command. MCPack runs it as a child process over stdio, with `PATH` plus only the environment variables you name, and serves its tools through the same gate.

```typescript
import { createMCPackProxy } from '@llvs/mcpack';

const { serveStdio } = await createMCPackProxy({
  roles: { agent: { tools: ['list_issues', 'create_issue'] }, admin: '*' },
  defaultRole: 'agent',
  upstreams: [{ id: 'tracker', transport: 'stdio', command: 'node', args: ['tracker-server.js'], env: ['TRACKER_TOKEN'] }],
});

await serveStdio();
```

One upstream per proxy in this release. See [Proxy mode](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/docs/proxy.md) for the environment rule, Windows notes and limits.

All three modes use the same engine. Same RBAC enforcement. Same `search_tools` interface. Same session-aware behavior.

## Role Resolution

```typescript
roles: {
  reader: { tools: ['get_deals', 'list_payments'] },                  // tool names
  editor: { inherits: ['reader'], tools: ['update_deal_status'] },    // plus every tool of reader
  admin:  '*',                                                        // every tool
}
```

- A role is `'*'` (every tool) or `{ inherits, tools }`: `inherits` names roles whose tools it also gets, and `tools` is a list of tool names or `'*'`. Use `tools: []` for a role that only inherits. Anything else makes setup throw.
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
- **v2.0 (in progress):** Secure MCP gate. Built: verified callers and roles on MCP SDK 2.x; the decision pipeline with declared plans, holds approved by a person and run once by MCPack, the approver API and proxy mode. Next: the durable state journal shared by every server copy, the evidence chain and a sealed rulebook (Phase 19), then adapter conformance, watch-only mode and the 2.0.0 release

## Specification

See the [v1 specification](https://github.com/LoomLabs-Venture-Studio/MCPack/blob/main/spec/mcpack-spec-v1.md) for the 1.x protocol details, architecture and configuration reference. It predates 2.0; the CHANGELOG upgrade notes list what changed.

## License

MIT
