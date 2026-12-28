# Changelog

All notable changes to `@llvs/mcpack` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.2] - PUBLISH-DATE

<!-- Replace PUBLISH-DATE with the day of publishing. -->

Security patch. Update from 1.1.1 or earlier. The peer range stays `@modelcontextprotocol/sdk ^1.0.0`, and no dependencies changed.

### Security

Before this release, a connected caller could stall the server or exhaust its memory.

- `search_tools` accepts a `query` of at most 1,024 characters. A longer one gets the error result `search_tools: "query" must be at most 1024 characters`.
- Analytics keeps at most 256 characters of a tool name and 1,024 of a query. `getAnalytics()` returns longer values cut to those lengths, except the name of a listed tool, which is never cut.
- A session no longer keeps a log of its searches, and records as loaded only tools the server listed.
- Keyword matching takes less time for a long query. Results, their order and scores are unchanged.

### Added

- Setup logs one warning when the configuration has a top-level key MCPack does not read, such as a misspelt `roles`. If `roles` is also absent, the warning says that every caller sees every tool.
- Setup also warns when `defaultRole` is set and `roles` is missing or `undefined`, as every caller then sees every tool. The server still starts in both cases, and each warning is printed once per process. Check your startup log after updating.

### Documentation

- Over HTTP, use `@modelcontextprotocol/sdk` 1.32.0 or later, and give each HTTP session its own server.
- Limit how many sessions can be open, and end idle ones. With `embeddings`, reuse the vectors for tool texts between sessions.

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
