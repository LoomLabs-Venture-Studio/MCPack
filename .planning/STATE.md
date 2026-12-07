---
gsd_state_version: 1.0
milestone: v2.0
milestone_name: Secure MCP Gate
status: executing
stopped_at: Phase 17 planned (23 plans, plan checker passed on iteration 2); execution waits for PR #4
last_updated: "2026-12-05T23:00:00.000Z"
last_activity: 2026-12-05 -- Phase 17 planning complete
progress:
  total_phases: 7
  completed_phases: 1
  total_plans: 23
  completed_plans: 0
  percent: 14
---

# Project State

## Project Reference

See: .planning/PROJECT.md (updated 2026-12-05)

**Core value:** Every tool call an agent makes through MCPack is decided against who is calling, what the agent declared it would do, and a sealed rulebook, and every decision can be proven afterwards.
**Current focus:** Phase 17 — SDK 2.x port and identity foundation

## Current Position

Phase: 17 of 16–22 (SDK 2.x port and identity foundation)
Plan: —
Status: Ready to execute — blocked until PR #4 (v1.1.1) merges; plan 17-01's first task checks this
Last activity: 2026-12-05 — Phase 17 planned: 23 plans in 10 waves, plan checker passed on iteration 2

Progress: [█░░░░░░] 1 of 7 phases

## Performance Metrics

**v1.0 milestone summary (historical):**

- 7 phases, 10 plans, 21 tasks across 4 days (2026-03-19 → 2026-03-23)
- 100 tests, 99.56% statement coverage
- 80.7% aggregate token reduction on real Stripe MCP (28 tools)
- 946 LOC src / 1,846 LOC tests

**v1.1 milestone summary (historical):** 5 phases (6–10), 11 plans, 2026-04-25 → 2026-04-27; 234 tests, 99.78% statement coverage.

**v2.0:** Phase 16 (spike) complete 2026-12-05; no build plans executed yet.

## Accumulated Context

### Decisions

Decisions are logged in the PROJECT.md "Key Decisions" table; `LABELS.md` explains every decision label (D1–D9) and ID family.

**v2.0 decisions that shape Phase 17 onward (board, 2026-11-30 and 2026-12-05):**

- D4, the SDK and protocol target: the client test bar was not met (only Claude Code speaks protocol 2026-07-28), so option (a) applies: ship on SDK 2.x serving both protocol eras, keep v1.1.x with 6 months of security fixes
- `call_tool` joins `search_tools` and `declare_intent` as the standard surface, because clients only let the model call listed tools
- D8, where state lives, revised: every copy of a deployment on one machine shares one journal, with an OS write lock per batch
- D5, deployment shape: build mode first; wrap mode rebuilt as an in-process proxy
- Node 22.13 or later for every use
- Approved holds run on approval at most once; unknown outcomes become dead letters an operator settles
- Enforce mode requires a separate OS user; otherwise watch mode
- One company per deployment; approvers scoped to the caller's tenant
- The same person is recognised by a configured stable person claim (red-team finding RT-03)
- Latency budget per machine: 1 ms + 2 × fsync_p99; default evidence profile `facts`

**Historical (v1.x), kept for reference:**

- [Roadmap]: Handler replacement over proxy pattern — use `setRequestHandler()` to intercept tools/list and tools/call (superseded in v2.0 by D5)
- [Roadmap]: Keyword search only for v1 — semantic search deferred to v1.1
- v1.0: Import Tool type from @modelcontextprotocol/sdk/types.js for NodeNext resolution
- v1.0: Export tokenize() and STOP_WORDS from index-builder for reuse by search module
- v1.0: MCPackEngine is internal — not exported from package entry point
- v1.0: Handler capture via _requestHandlers Map with defensive check and clear error
- v1.0: Fallback to config.tools when original handler throws or returns empty
- v1.0: MCPackHandlerContext required on handler — handlers always receive context
- v1.0: Throw on empty tools replaces console.warn — empty is developer mistake
- v1.0: Config snapshot at setup prevents external mutation after mcpack() call
- v1.0: Harness uses npx tsx for direct TS execution, separate from vitest
- v1.0: Copy README.md to docs/index.md (not symlink) for CI and MkDocs compatibility
- DEC-BOARD-01 to DEC-BOARD-05 (2026-04-25): v1.1 = Search & Observability; v1.2 = Partner Hub (superseded); semantic search in v1.1; zero-dependency core; adapter packages for model and auth dependencies
- v1.1: `EmbeddingProvider = (texts: string[]) => Promise<number[][]>`; adapter at `packages/mcpack-embeddings/` with `@huggingface/transformers ^4.0.0`; adapter does not re-export core types

### Pending Todos

- Merge PR #4 (v1.1.1), then `/gsd-execute-phase 17`; plan 17-01 stops at the board's dependency checkpoint (D-17-02, D-17-39)
- Before Phase 19 planning: board confirmation of D9

### Blockers/Concerns

- **v1.1.1 (PR #4) is unmerged** and edits `ROADMAP.md`, `STATE.md` and two files in the v1.1 release folder (since removed). When it merges into `main`, take this branch's `ROADMAP.md` and `STATE.md`; its Quick Tasks row is carried below.
- **D7 (language) and D9 (what happens when evidence can't be written) have no recorded board vote.** D9's design is in the accepted ADRs; confirm it before Phase 19 planning.
- Retrospective lessons carry forward: verify SDK conventions up front; audit peer dependencies against actual imports; close each milestone when it ships.

### Quick Tasks Completed

| # | Description | Date | Commit | Directory |
|---|-------------|------|--------|-----------|
| 261130-wcu | v1.1.1 hygiene patch (H1 harness cold sessions, H2 SDK floor 1.0.0, H3 CI, version 1.1.1; unpublished) | 2026-11-30 | cf1fb07..8f99ae0 (branch `fix/v1.1.1-hygiene`) | removed 2026-12-06 (planning-files rule) |

### Backlog & Roadmap

- **Phase 999.1:** CI/CD pipeline, delivered by v1.1.1 (PR #4): CI runs on every PR.
- **Phase 999.2 (backlog):** MCP Inspector demo asset; listed under v2.x in `ROADMAP.md`.

## Session Continuity

Last session: 2026-12-05
Stopped at: Phase 17 planned; execution waits for PR #4
Resume file: —

**Next action when resuming:** after PR #4 merges, `/gsd-execute-phase 17`. Resume file: `.planning/phases/17-sdk-2-x-port-and-identity-foundation/17-01-PLAN.md`.
