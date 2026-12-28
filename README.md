# MCPack

RBAC for MCP servers. Drop-in role-based access control for any MCP server — agents only see the tools their role permits.

Built for a venture studio that needed to give co-founders and partners agent-level access to a shared stack without building another admin dashboard. Their Claude session becomes a terminal into the shared venture, scoped to what they should actually be able to touch.

## Install

```
npm install @llvs/mcpack
```

Peer dependency: `@modelcontextprotocol/sdk ^1.0.0`

1.1.2 is a security release: update from 1.1.1 or earlier, where a connected caller could stall the server or exhaust its memory.

### SDK compatibility

The peer range is `^1.0.0` and the tested floor is **1.0.0**. For v1.1.1, typecheck and the full test suite passed against every stable `@modelcontextprotocol/sdk` 1.x release on npm: 78 versions, 1.0.0 through 1.32.2. The matrix was last run on the final 1.1.1 code and dev dependencies (`zod` 4, refreshed lockfile) with all 387 tests; earlier runs used the 239- and 380-test suites. The 1.23.0-beta.0 prerelease was not tested.

Method, on Node 22: from a clean checkout, `npm ci`, then for each version `npm install --no-save @modelcontextprotocol/sdk@<version>`, `npm run typecheck` and `npm test`. CI repeats this on every pull request for the floor (1.0.0) and the latest 1.x.

The matrix checks MCPack's own use of the SDK. It says nothing about the SDK's security.

### Serving over HTTP

Use `@modelcontextprotocol/sdk` 1.32.0 or later over HTTP, because npm lists high-severity advisories for earlier releases, some of them in the HTTP server code.

Leave the transport's `enableJsonResponse` off, its default.

Give each HTTP session its own server: create it, call `mcpack()` or `createMCPackServer()` for it, and call `handle.destroy()` when the session ends. A server shared between sessions can share the record of which schemas were already sent. Each server keeps its own analytics. Limit how many sessions can be open, and end idle ones. With `embeddings`, reuse the vectors for tool texts between sessions.

## What's New in v1.1 (Search & Observability)

v1.1 is fully backward compatible: `v1.0 → v1.1 requires zero config changes`. The new features are opt-in; with no `embeddings` configured, the search code path is byte-identical to v1.0 keyword-only behavior.

### Semantic search (opt-in)

Pair MCPack with [`@llvs/mcpack-embeddings`](./packages/mcpack-embeddings/README.md) to enable hybrid semantic + keyword ranking:

```ts
import { mcpack } from '@llvs/mcpack';
import { createMiniLMProvider } from '@llvs/mcpack-embeddings';

const handle = await mcpack(server, {
  embeddings: { provider: await createMiniLMProvider() },
});
```

Default hybrid weights: `0.7` semantic + `0.3` keyword (configurable via `MCPackConfig.embeddings.weights`). When the semantic index is still building, queries fall back to v1.0 keyword scoring — `search_tools` is never blocked. See [`docs/semantic-search.md`](./docs/semantic-search.md) for the full reference.

### Tool usage analytics (in-process)

Inspect search / call / denial / miss patterns and dead tools without exposing analytics over the MCP wire:

```ts
const snap = handle.getAnalytics({ role: 'cofounder' });
console.log(snap.summary.byRole.cofounder.deadTools);
```

`getAnalytics()` lives on the returned server handle, NOT as a callable MCP tool. Operator-only by architecture — agents calling `tools/call` with name `getAnalytics` receive the standard `"Unknown tool: getAnalytics"` opaque-denial response. See [`docs/analytics.md`](./docs/analytics.md) for the API reference.

### Measured v1.1 results

The two Stripe targets were set against Stripe MCP tool surfaces that Stripe has since replaced, so each Stripe figure below names its date and surface. The two performance targets were measured offline, without Stripe.

| Target | Threshold | v1.1 status |
|--------|-----------|-------------|
| Stripe MCP token reduction (hybrid) | ≥ **80.7%** aggregate, the v1.0 figure on Stripe's 28-tool surface (2026-03-22, keyword) | **Not comparable.** That surface no longer exists. On Stripe's current 9-tool surface (2026-12-06, cold sessions, character-based estimate): 46.6% hybrid, 43.8% keyword with 1 miss. See [Token Reduction](#token-reduction-a-side-effect-worth-measuring). |
| 50-query intent benchmark recall@5 delta | hybrid ≥ keyword + 15 pp | +37.5 pp, measured 2026-04-27 on Stripe's 31-tool surface. Can't be re-run as written: none of the benchmark's 21 expected tools exists in the current 9-tool surface. |
| `search_tools` p99 latency delta vs v1.0 | ≤ 50 ms | **3.057 ms** PASS |
| Semantic index build for 50-tool MiniLM engine | ≤ 5,000 ms | **216.6 ms** PASS |

Full release-measurement report: [`docs/reports/v1.1-release-report.md`](./docs/reports/v1.1-release-report.md).

## Quick Start

```typescript
import { mcpack } from '@llvs/mcpack';

// your existing MCP server
const server = createMyServer();

const handle = await mcpack(server, {
  roles: {
    cofounder: ['get_deals', 'update_deal_status', 'list_payments'],
    advisor:   ['get_deals'],
    admin:     '*'
  },
  defaultRole: 'advisor'
});

server.connect(transport);
```

That's it. Your server now enforces role-based access at both layers:

- **Discovery:** `tools/list` returns a single `search_tools` tool. Agents search by keyword and only see tools their role permits.
- **Execution:** `tools/call` is blocked for out-of-role tools — even if the agent somehow knows the name. The error is deliberately opaque: `"Unknown tool: {name}"`. Restricted tools are invisible, not just blocked.

## How It Works

**1. Agent connects.** `tools/list` returns one tool: `search_tools`. No schema dump.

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

## Two Modes

### Wrap Mode

Wrap any existing MCP server with one function call. MCPack intercepts `tools/list` and `tools/call`, adds RBAC and lazy discovery on top.

```typescript
import { mcpack } from '@llvs/mcpack';

const handle = await mcpack(server, {
  roles: {
    cofounder: ['get_deals', 'update_deal_status', 'list_payments'],
    advisor:   ['get_deals'],
    admin:     '*'
  },
  defaultRole: 'advisor'
});
```

### Build Mode

Build a new MCP server from scratch with RBAC baked in from the start.

```typescript
import { createMCPackServer } from '@llvs/mcpack';

const { server, handle } = createMCPackServer({
  name: 'venture-server',
  version: '1.0.0',
  roles: {
    cofounder: ['get_deals', 'update_deal_status', 'list_payments'],
    advisor:   ['get_deals'],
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

server.connect(transport);
```

Both modes use the same engine. Same RBAC enforcement. Same `search_tools` interface. Same session-aware behavior.

## Role Resolution

```typescript
roles: {
  reader: ['get_deals', 'list_payments'],    // tool names
  editor: ['reader', 'update_deal_status'],  // 'reader' is a role, so editor inherits it
  admin:  '*',                               // every tool
}
```

- A role set to the string `'*'` sees every tool. Any other role value must be an array of names; anything else (a string such as `'all'`, `null`, an object, or a list with a non-string entry) makes setup throw.
- In a role's list, an entry that names a role defined in `roles` inherits all of that role's tools, including `'*'`. Any other entry is a tool name. Inheritance cycles are safe.
- A name can't be both a role and a tool. If it is, `mcpack()` and `createMCPackServer()` throw at setup, because a list entry with that name would grant the whole role instead of the one tool. Wrap mode reads every page of the server's `tools/list` for this check (if a page after the first fails, setup throws), and `tools/call` refuses any tool whose name is a role name, even one the server only starts serving after setup. Names that differ only in letter case or Unicode form, such as `Billing` and `billing`, are different names; setup logs a warning about such pairs.
- Example: with `roles: { ops: '*', viewer: ['read', 'ops'] }`, a tool named `ops` that the wrapped server starts serving after setup is never callable, and `ops` in `viewer`'s list still means the role `ops`, so `viewer` keeps every tool through it.
- Only roles you define count. Names such as `constructor`, `toString` or `__proto__` are ordinary names and never match JavaScript's built-in object properties.
- Every session gets `defaultRole`. If `defaultRole` is not defined in `roles`, MCPack warns at setup and sessions see no tools. If `roles` is set and `defaultRole` is not, sessions see no tools.
- Omit `roles` (leave it `undefined`) to run without RBAC: every session sees and can call every tool. Nothing else means "no RBAC": an empty `roles: {}`, or `null`, `false`, `0`, `''` or an array, makes setup throw.
- MCPack copies `roles` and `defaultRole` once at setup. Changing your config object afterwards has no effect; restart with the new configuration instead.
- If a setup check fails, `mcpack()` rejects and leaves your server's original handlers in place, **without** role filtering. Don't catch the error and connect the server anyway: `await mcpack(...)` before `server.connect(transport)` and let a failure stop startup. `createMCPackServer()` throws before it returns a server.

## Session Tracking

Schemas loaded once per session are returned as lightweight references on subsequent calls. No duplicate payloads, ever.

```json
{
  "tools": [
    { "name": "get_deals", "loaded": false, "schema": { "..." } },
    { "name": "list_payments", "loaded": true }
  ]
}
```

`loaded: false` — full schema included (first time this session). `loaded: true` — agent already has it, MCPack sends a reference only.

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

- **v1.0:** RBAC, keyword search, session tracking (this release)
- **v1.1:** Semantic search, tool usage analytics
- **v2.0:** Binary encoding layer

## Specification

See the [full specification](spec/mcpack-spec-v1.md) for protocol details, architecture, and configuration reference.

## License

MIT
