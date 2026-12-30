# MCPack

## What This Is

MCPack is an npm package (`@llvs/mcpack`) for MCP servers. Up to v1.1 it provides lazy, queryable tool discovery with role-based access: instead of sending every tool schema on connect, it exposes one `search_tools` tool that returns only the schemas the caller's role may see, ranked by relevance. It works in two modes: wrapping an existing MCP server, or building a new server with tools and handlers passed explicitly.

**v2.0 turns MCPack into a secure gate for MCP tool calls.** It knows who is calling, holds the agent to a plan it declared, and decides every call deterministically (allow, deny, or hold for a person to approve) against a sealed rulebook. Every decision produces an evidence record. Discovery through `search_tools` stays as the way in.

## Core Value

Every tool call an agent makes through MCPack is decided against who is calling, what the agent declared it would do, and a sealed rulebook, and every decision can be proven afterwards. Lazy discovery, which cut token use by 80% or more on large tool surfaces, remains part of the product, now second to control.

## Current State

- **v1.0 shipped** 2026-03-23 as `@llvs/mcpack@1.0.0`: keyword search, sessions, roles, wrap and build mode. 100 tests, 99.56% coverage.
- **v1.1 shipped** 2026-04-27 as `@llvs/mcpack@1.1.0` and `@llvs/mcpack-embeddings@1.1.0`: optional semantic search through an adapter package, hybrid ranking, in-process usage analytics. 234 tests, 99.78% coverage. Planning files removed on 2026-12-06 under the planning-files rule (board decision).
- **v1.1.1 patch in progress** (PR #4, not published): the harness measures each query in a fresh session, the tested SDK floor is documented, CI runs on every PR, and the role-resolution flaw the red team found (RT-06, a tool named like a role granted that whole role) is fixed. Publishing waits for a board checkpoint.
- **v1.2 Partner Hub superseded** on 2026-11-30 (decision D1, "v2.0 is a secure MCP gate and replaces v1.2"); never started.
- **v2.0 Phase 16 done:** the SDK 2.x and identity spike answered its 11 questions, and on 2026-12-05 the board accepted the four design records (ADR-001 to ADR-004), the threat model and the spike report as the basis for Phase 17.

## Current Milestone: v2.0 Secure MCP Gate

**Goal:** ship `@llvs/mcpack@2.0.0`, a gate that verifies every caller, holds agents to declared plans, decides each tool call against a sealed rulebook, keeps a durable evidence record of every decision, and runs correctly when a client starts several copies of the server.

**Target features (by phase; details in `ROADMAP.md`):**
- **Phase 17, SDK 2.x port and identity:** SDK 2.x serving both protocol eras; build mode first; the standard tool surface `search_tools`, `declare_intent` and `call_tool`; callers verified through an identity hook, with a stable person key, tenant namespaces and strict token audiences; principal-bound handles.
- **Phase 18, gate pipeline and declared plans:** the decision pipeline, `declare_intent` plans, budgets and targets, holds that run on approval at most once, the approver API, hold events and dead letters.
- **Phase 19, sealed policy and evidence:** the sealed rulebook, the shared durable journal for several server copies, evidence records, sinks and checkpoints.
- **Phase 20, adapters:** conformance suite for engine and sink adapters, a credential-free end-to-end example, ADR-004 revised once.
- **Phase 21, response hook and watch mode:** response detectors that can only raise risk, watch-only mode, and the rule that enforce mode needs a separate OS user.
- **Phase 22, release:** threat-model audit, fuzzing, docs and migration guide, publish 2.0.0.

## Requirements

### Validated

- ✓ Keyword-based search with 5-tier weighted scoring — v1.0
- ✓ Session tracking with sliding TTL and dual cleanup — v1.0
- ✓ Role-based filtering with wildcard support — v1.0
- ✓ TypeScript with exported types, zero runtime deps — v1.0
- ✓ `mcpack(server, config)` wraps any existing MCP server — v1.0
- ✓ `tools/list` returns exactly one tool: `search_tools` — v1.0 (changes in v2.0: three standard tools)
- ✓ `search_tools` returns matching schemas ranked by relevance — v1.0
- ✓ Session-aware: loaded schemas returned as references — v1.0 (changes in v2.0: opt-in, behind a principal-bound handle)
- ✓ Role-based: tools outside caller's role are invisible — v1.0
- ✓ Wrap mode passes non-discovery calls through unchanged — v1.0
- ✓ `createMCPackServer(config)` builds server with lazy discovery — v1.0
- ✓ Build mode routes calls to correct handler — v1.0
- ✓ Unit tests for all modules (99.56% coverage) — v1.0
- ✓ Stripe MCP integration harness with token reduction report — v1.0
- ✓ README with usage examples and token reduction numbers — v1.0
- ✓ Spec committed and referenced — v1.0
- ✓ Published as `@llvs/mcpack@1.0.0` on npm — v1.0
- ✓ Optional `EmbeddingProvider` hook; v1.0 behaviour unchanged without it — v1.1
- ✓ `@llvs/mcpack-embeddings` adapter package with local MiniLM — v1.1
- ✓ Hybrid semantic and keyword ranking over the tools the caller's role may see, and those only (changed 2026-12-30) — v1.1
- ✓ Non-blocking semantic index build at startup — v1.1
- ✓ In-process usage analytics (`getAnalytics()`), role-scoped, never over MCP — v1.1
- ✓ Published `@llvs/mcpack@1.1.0` and `@llvs/mcpack-embeddings@1.1.0` — v1.1

### Active

v2.0 Secure MCP Gate. The full list is in `REQUIREMENTS.md`: product requirements (`REQ-v2-…`), the 36 threat-model requirements R-1 to R-36 (the security requirements in `16-THREAT-MODEL.md` §3), and the 17 Phase 17 follow-ups (FU-01 to FU-17), each mapped to exactly one phase.

### Out of Scope

- **Issuing identity:** no identity provider, credential store, agent registry or OAuth server inside MCPack (D6, "MCPack verifies callers, never issues identity")
- **The approval screen:** built outside MCPack. MCPack ships the approver API, hold events and a developer command-line approver
- **Several companies in one deployment:** v2.0 serves one company per deployment; multi-company is a future feature (board decision 2026-12-05)
- **State shared across machines:** v2.0 shares state between server copies on one machine; a shared-store adapter for several machines comes later
- **Hosted gateway service or admin UI:** not part of 2.0; an optional gateway package is a v2.x idea
- **HTTP+SSE transport:** dropped, deprecated in protocol 2026-07-28
- **Node below 22.13:** v2.0 requires Node 22.13 or later for every use; v1.1.x serves older Node
- **Binary encoding or MessagePack:** no longer planned
- **Default embedding model inside core:** never (adapter pattern, DEC-BOARD-05)
- **CommonJS build output:** never (ESM only)
- **Calls that don't pass through MCPack:** a direct connection to an upstream server, or network access from a code-execution sandbox, is outside the gate, and the docs say so

## Context

- Published as `@llvs/mcpack` on npm under the LoomLabs Venture Studio org; docs site on GitHub Pages (MkDocs Material). The repository, including `.planning/`, is public.
- **Protocol:** MCP revision 2026-07-28 removed protocol sessions. SDK 2.x (`@modelcontextprotocol/server` 2.4.0 at the spike) serves 2026-07-28 and, through a stateless fallback, the older 2025-era handshake.
- **Clients, as measured 2026-12-05:** only Claude Code speaks 2026-07-28. Claude Desktop and Cursor open with the 2025-era handshake. Claude Code and Claude Desktop let the model call only tools listed in `tools/list`, which is why `call_tool` is part of the standard surface. Claude Desktop starts at least two copies of a stdio server.
- **Latency:** the gate's decision logic adds about 0.02 ms at p99 (0.23 ms at 32 concurrent calls). The durable write dominates; the budget is per machine, 1 ms + 2 × fsync_p99 on the deployment's own storage, and the Phase 16 prototype misses it at 32 concurrent calls, so Phases 18 and 19 must change the write path to meet it.
- **Primary users:** MCP server authors (build mode, first) and integrators (wrap and proxy mode).
- Monetization potential identified; public-facing assets optimized for visual impact.

## Constraints

- **Tech stack:** TypeScript, ESM only, strict, `verbatimModuleSyntax`, NodeNext.
- **Runtime:** Node 22.13 or later for every use, including tests (needed for `node:sqlite`, which provides the OS file locks).
- **Peer dependency:** the MCP SDK 2.x server package becomes the sole peer dependency in 2.0.0 (a breaking change, made in Phase 17 with board approval of the dependency change).
- **Core dependencies:** none at runtime. Token verification (OIDC/JWKS), scoring engines, detectors and storage backends live in sibling adapter packages (D2, "core ships mechanisms and reference implementations only"; DEC-BOARD-04/05).
- **Public repository:** only MCPack's own code, interfaces and releases; the private-content check runs before every push.
- **Enforce mode needs a separate OS user** for the gate, which the AI agent can't become; otherwise the gate runs in watch mode (the board's answer to red-team finding RT-01, 2026-12-05).
- **Testing:** Vitest with a 99% statement-coverage floor; no recorded real tokens in tests (generated tokens from a local test issuer only).

## Key Decisions

Decision labels are explained in plain words in each row; `LABELS.md` lists them all.

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Handler replacement over proxy pattern | Simpler architecture, no extra server layer | ✓ Good for v1. Superseded in v2.0: SDK 2.x moved the handler map into an unpublished package, so wrap mode becomes an in-process proxy (D5, the deployment-shape decision) |
| Two modes: wrap + build | Serves both server authors and integrators | ✓ Good — both modes share engine |
| Keyword search only for v1 | Avoids embedding dependencies, keeps lightweight | ✓ Good — 80.7% reduction without embeddings |
| Real Stripe MCP for test harness | Community-recognized server, proves real-world value | ✓ Good — credible numbers; v1.1's figure withdrawn 2026-11-30 because it used one shared session |
| In-memory sessions only | Simplicity for v1 | Superseded in v2.0: protocol 2026-07-28 has no sessions; per-caller state uses principal-bound handles |
| @llvs/mcpack scoped package | mcpack taken on npm (Minecraft datapacks) | ✓ Good — professional org scope |
| DEC-BOARD-01: v1.1 milestone slot = Search & Observability PRD (`mcpack-prd-v1.1-gsd.md`) | Two PRDs claimed v1.1; the search/analytics PRD aligns with the milestone slot and has the smaller blast radius | ✓ Shipped 2026-04-27 |
| DEC-BOARD-02: v1.2 milestone slot = Partner Hub PRD (`mcpack-prd-v1.1-final.md`), version override 1.1.0 → 1.2.0 | Partner Hub introduces multi-source + transport changes — sequenced after the v1.1 search overlay | Superseded by DEC-BOARD-06 (2026-11-30) |
| DEC-BOARD-03: Semantic search ships in v1.1, not v1.2 | Closes the keyword-recall ceiling earliest; isolates the model dep behind an adapter package | ✓ Shipped in v1.1 |
| DEC-BOARD-04: `@llvs/mcpack` core stays zero-dep | Non-negotiable v1.0 invariant; protects upgrade path and install footprint | Locked; carried into v2.0 |
| DEC-BOARD-05: Adapter package pattern is the contract for model and auth dependencies | Keeps core lean; lets each provider package version independently | Locked — applies to all sibling packages, including v2.0's OIDC adapter |
| DEC-v11-01: the v1.0 public API stays unchanged: `mcpack(server, config)` and `createMCPackServer(config)` keep their signatures, and `MCPackConfig` only gains optional fields (`embeddings`, `analytics`). The `EmbeddingProvider` type is locked as `(texts: string[]) => Promise<number[][]>` (batch in, vectors out in the same order) and is exported from the core entry | Carried-forward v1.0 invariant; consumers import the type from core, not from the adapter | Shipped (v1.1) |
| DEC-v11-02: core adds zero new runtime dependencies in v1.1 | Non-negotiable v1.0 invariant (see DEC-BOARD-04); with `embeddings` unset, search behaves exactly as in v1.0 | Shipped (v1.1) |
| DEC-v11-03: model dependencies live only in the adapter package `@llvs/mcpack-embeddings`; core ships no embedding implementation. The model library is `@huggingface/transformers`, the renamed successor of `@xenova/transformers` (board correction, 2026-04-25) | Keeps core zero-dependency (DEC-BOARD-05) | Shipped (v1.1) |
| DEC-v11-08-01: hybrid weights are set only in config (`MCPackConfig.embeddings.weights`), never per query; `search_tools` gains no new arguments. Defaults when omitted: 0.7 semantic, 0.3 keyword (DEC-v11-12) | Smallest API surface; weights are tuned at deploy time, not call time | Shipped (v1.1) |
| DEC-v11-08-02 (changed 2026-12-30): the tools the caller's role may see are selected first; for each query, the semantic and keyword scores are each min-max normalized to [0, 1] across those tools alone before they are combined; a track on which every one of them scores the same normalizes to all zeros. A tool is left out only if neither track has a raw score above 0; ties keep the index's order | Cosine and keyword scores have different ranges; per-query normalization needs no calibration. Rank fusion was rejected because it changes what the weights mean | Shipped (v1.1) |
| DEC-v11-08-03: `MCPackEngine.hasVectors()` (are there vectors to query?) is added beside `isIndexReady()` (did the index build finish?), which stays unchanged. The hybrid path runs only when `hasVectors()` is true; otherwise the v1.0 keyword path runs | Additive; keeps the locked `isIndexReady()` API | Shipped (v1.1) |
| DEC-v11-08-04: if embedding a query fails, that query falls back to keyword scoring and the engine logs one warning (`MCPack: query embedding failed:`, with no tool names) per engine instance; the error never reaches the MCP caller | A server with degraded search beats a crashed one; tool names in logs would break the RBAC invariant | Shipped (v1.1) |
| DEC-v11-09-02: analytics stores full events (tool, role, time). A role-scoped query drops every event whose tool that role is not currently allowed to see, with no string redaction; the unscoped operator view sees all events | Exclusion is stronger than redaction; reuses `isToolAllowed` from `src/roles.ts`; the filter uses the current role config, not the config at event time | Shipped (v1.1) |
| DEC-v11-09-03: `summary.byRole[role].deadTools` lists the tools a role can see that have no `call` event from that role since the process started | Matches the process-lifetime analytics store; a per-session view would be ambiguous | Shipped (v1.1) |
| DEC-v11-10-01: the intent benchmark is 50 hand-written queries against the real Stripe MCP tools, measuring recall@5 for keyword and hybrid search; the target is hybrid at least 15 points above keyword | Real tools and real ranking; reuses the Stripe harness; one command reproduces it | Shipped (v1.1) |
| DEC-v11-10-05: the adapter-isolation gate (no imports of `@llvs/mcpack-embeddings` or the transformers packages in `src/` and `test/`) excludes `test/harness/`, which may import the adapter to measure it | The harness is offline measurement code; the runtime engine stays isolated from the adapter | Shipped (v1.1) |
| DEC-v11-12: default hybrid weights are 0.7 semantic and 0.3 keyword; with no `EmbeddingProvider` configured, keyword weight is effectively 1.0, which is exactly v1.0 behavior | From the v1.1 PRD | Shipped (v1.1) |
| DEC-BOARD-06 (D1, 2026-11-30): v2.0 is the secure MCP gate; v1.2 Partner Hub is superseded | See `ROADMAP-v2-DRAFT.md` §1–§2 and §8 | Approved |
| DEC-BOARD-07 (D2, 2026-11-30): core ships mechanism and reference implementations only; production engines, detectors and storage are adapters | Keeps core small and zero-dep; adapters version independently | Approved |
| DEC-BOARD-08 (D3, 2026-11-30): evolve this repo as 2.0.0; keep engine, search, roles and analytics; replace the transport layer | The SDK coupling and session bug live in `wrap.ts`/`build.ts` | Approved |
| DEC-BOARD-09 (D4, the SDK and protocol to target): SDK 2.x and protocol 2026-07-28 over stdio and Streamable HTTP, provisional on a client test | Confirmed or changed in ADR-002 | **Outcome 2026-12-05:** bar not met (only Claude Code speaks 2026-07-28). Option (a): ship v2 on SDK 2.x serving both protocol eras; keep v1.1.x as a fallback |
| DEC-BOARD-10 (D6, identity): MCPack verifies callers and never issues identity | No identity provider, credential store or agent registry in MCPack | Approved 2026-11-30; `Principal` and `VerifiedToken` signed off 2026-12-05 (ADR-004 decision 1) |
| DEC-BOARD-11 (D8, where state lives): one process per deployment, state behind `StateStore`, durable file store, single-writer lock | Budgets and used approvals must survive restarts | **Revised 2026-12-05:** every copy of a deployment on one machine shares one journal, with an OS write lock taken per write batch; the in-memory store is test-only in enforce mode (ADR-001 §4.7) |
| D5 (deployment shape, 2026-12-05): build mode first; wrap mode rebuilt as an in-process proxy on public SDK APIs; proxy mode secondary | Engine built once outside the per-request factory (about 1 µs per request); wrap on private internals depends on an unpublished SDK package | Decided (ADR-002 §2, §4 decision 5) |
| `call_tool` is part of the standard surface (2026-12-05) | Claude Code and Claude Desktop only let the model call listed tools; `call_tool` is gated exactly like a direct call, and its inner name gets the same role check and `Unknown tool` answer | Decided (ADR-002 §1) |
| Node 22.13 or later is the single minimum (2026-12-05) | First Node 22 with `node:sqlite` unflagged, which provides the OS locks; Node 20 is end of life | Decided (ADR-002 §4 decision 3) |
| v1.1.x gets 6 months of security fixes, extendable (2026-12-05) | Fallback for Node 18, SDK 1.x wrap users and anyone stepping back from v2 | Decided (ADR-002 §4 decision 1); first fix is v1.1.1 (role resolution, RT-06) |
| An approved hold runs on approval, at most once; an `uncertain` run becomes a dead letter kept 7 days, settled or re-dispatched only by an operator, with a stable idempotency key (2026-12-05) | Agent input never triggers execution; an unknown outcome is never retried automatically | Decided (ADR-003 §5.4, §5.10) |
| Approvals: the approver API, hold events (notification only) and an opaque attestation ship in MCPack; the approval screen is built outside; the hold's approver role is enforced; no self-approval by default (2026-12-05) | Keeps MCPack a library; approvers use their own verified identity | Decided (ADR-003 §5.2; ADR-004 decisions 10–12) |
| One company per deployment in v2.0; approvers scoped to the caller's tenant (2026-12-05) | Multi-company deployments are a future feature; tenant scoping stays as a safety default | Decided (ADR-003 decision 9) |
| The same person is recognised by a configured stable person claim per identity provider, never a per-app subject alone (red-team finding RT-03, 2026-12-05) | Identity providers that give each app its own subject would otherwise let one person approve their own agent's held call | Decided (ADR-003 decision 11; ADR-001 §1) |
| Enforce mode requires a separate OS user for the gate; off-machine checkpoints are only an optional tamper alarm (red-team finding RT-01, 2026-12-05) | An agent with a shell as the gate's user could forge one journal line and approve its own hold | Decided (ADR-001 decisions 10 and 11). On a single-user laptop where the agent has a shell, MCPack watches but doesn't enforce |
| Latency budget per machine: the gate may add at most 1 ms + 2 × fsync_p99 at p99, with fsync measured at startup on the deployment's own storage (2026-12-05) | The durable write dominates and depends on the storage | Decided (ADR-002 §4 decision 4); the Phase 16 prototype misses it at 32 concurrent calls, so Phases 18–19 must change the write path |
| Default evidence profile `facts`; raw arguments only by explicit opt-in (2026-12-05) | Auditors can check amounts and targets without the deployment's keys | Decided (ADR-004 decision 14) |
| Plan recovery hints allowed under four rules (2026-12-05) | Agents needed them to recover; the rules keep them from revealing hidden tools, other callers' plans or rulebook values | Decided (ADR-003 decision 1); usage review before v2.1 |
| D7 (language): stay on TypeScript | Every consumer is TypeScript | Confirmed by the board 2026-12-05 |
| D9 (evidence can't be written): enforce mode fails closed, watch-only records a gap | Accepted records are never dropped | Built into ADR-001 §4.4 and ADR-002 §3 (accepted 2026-12-05); confirmed by the board 2026-12-05 |
| DEC-BOARD (2026-12-06): `.planning/` keeps only files describing the current design. At each milestone close, remove plans, summaries, research and prototype code; keep design records (ADRs, threat model, requirements, project/roadmap/state). | MCPack is public; old planning files carried private details and no longer describe the product. | Approved |
| DEC-BOARD (2026-12-07): ADR-002 line 1 is judged with a process per run, 15 paired repetitions with alternating order and the Hodges–Lehmann estimate's exact 95% CI; PASS only if the upper bound is within the limit. Limits unchanged. | Five repetitions in one process were too noisy (about 0.3 ms at N=1, up to 1.7 ms at N=32) and other code in the process shifted results (run 3) | Approved; run 6 PASS: 0.699 ms (CI 0.638–0.741) at N=1, 0.416 ms (CI −0.051–0.916) at N=32 |
| DEC-BOARD (2026-12-07): wrap mode's latency is documented, with no budget | About 1.2 ms added p99 per call at N=1 (1.5 ms at N=32) is small beside real tool calls; build mode carries the budget | Approved; revisit if users report it |
| DEC-BOARD (2026-12-09): MCPack 2.0 runs every copy of a deployment on one machine; copies on several machines (cluster mode, a shared database as lock and journal) are the first item after 2.0 | Hosted MCP servers are commonly run as several copies behind a load balancer, especially since the 2026-07-28 spec removed protocol sessions; adding it to 2.0 would reopen signed-off Phase 19 decisions | Approved (D-19-44); 2.0 docs state the one-machine limit |

## Evolution

This document evolves at phase transitions and milestone boundaries.

**After each phase transition** (via `/gsd-transition`):
1. Requirements invalidated? → Move to Out of Scope with reason
2. Requirements validated? → Move to Validated with phase reference
3. New requirements emerged? → Add to Active
4. Decisions to log? → Add to Key Decisions
5. "What This Is" still accurate? → Update if drifted

**After each milestone** (via `/gsd-complete-milestone`):
1. Full review of all sections
2. Core Value check — still the right priority?
3. Audit Out of Scope — reasons still valid?
4. Update Context with current state

---
*Last updated: 2026-12-05, when milestone v2.0 opened (task A5), after the board accepted ADR-001 to ADR-004*
