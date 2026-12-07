# Project Onboarding — MCPack

**Date:** 2026-04-23
**Initialized by:** Loom Labs Agent Kit (loom-labs skill)

> **Dated snapshot (2026-04-23, v1.0).** The stack and state below describe MCPack at onboarding. Since then: v1.1 shipped (2026-04-27), and v2.0, the "Secure MCP Gate", is in progress (Phases 16–22): Node 22.13+, MCP SDK 2.x peers, verified callers and default deny. For the current state read `CLAUDE.md`, `.planning/PROJECT.md` and `.planning/STATE.md`.

## Synopsis

- **Stack:** TypeScript (strict, NodeNext ESM, ES2022) • Node ≥18 • Vitest 4 + v8 coverage • `@modelcontextprotocol/sdk` peer dep (sole runtime dep) • MkDocs Material for docs • npm registry + GitHub Pages
- **Architecture:** Single library with two public entry points (`mcpack` wrap mode, `createMCPackServer` build mode) sharing one `MCPackEngine` core. Clean module split: `index-builder`, `search`, `session`, `roles`, `core`, `wrap`, `build`, `types`. Tests mirror 1:1.
- **State:** **Healthy.** v1.0 shipped 2026-03-23 as `@llvs/mcpack@1.0.0`. 946 LOC src, 1,846 LOC tests, 100 tests @ 99.56% statement coverage, 80.7% token reduction measured on Stripe MCP (28 tools, 2026-03-22, keyword, character-based estimate; Stripe has since replaced that tool surface, see CHANGELOG 1.1.1).
- **Test coverage:** Excellent (99.56% statements). Every src module has a dedicated test file plus a real-integration harness against Stripe MCP.
- **Documentation:** Complete. README is canonical; `docs/index.md` mirrors it. Full spec at `spec/mcpack-spec-v1.md`. GSD planning tree under `.planning/` captures every phase decision.

## Files Generated/Updated

| File | Action |
|------|--------|
| `CLAUDE.md` | **Rewritten** — was an unfilled placeholder template; now reflects real stack, architecture, patterns, commands |
| `PLAYBOOK.md` | **Rewritten** — was an unfilled placeholder template; now has real build commands and quality gates |
| `.claude/agents/` | **Created** — cto, engineer, qa, devops, heartbeat agent definitions copied from `~/.claude/skills/loom-labs/agents/` |
| `.gitignore` | **Updated** — added `.claude/agents/` and `.loom/local.yml` |
| `.loom/config.yml` | **Updated** — tooling manifest + harness list populated; `last_setup` refreshed |
| `docs/ONBOARDING.md` | **Created** — this file |

## Pre-Onboarding Repair

Local `main` was **88 commits behind `origin/main`** with only `LICENSE` tracked at HEAD. Untracked working-tree files included a wrong `package.json` referencing `luisbs/mcpack` (a Minecraft-datapack helper — unrelated) plus placeholder CLAUDE.md/PLAYBOOK.md from an aborted earlier run. All untracked local files were backed up to `/tmp/mcpack-preonboard-backup-20260423-222636/` then the colliding wrong files were removed and `git pull --ff-only` brought local in sync with the real project.

## Harness

- **Detected:**
  - GSD v2 — via `~/.claude/skills/gsd-*` skills (and the repo already has active `.planning/` artifacts from v1.0)
  - Ruflo — at `/opt/homebrew/bin/ruflo`
- **Selected:** **GSD v2** (already in use; `.planning/` holds the current design; Phase 999.1 (CI/CD) was delivered by v1.1.1 (PR #4)). Recorded in `PLAYBOOK.md` Current Sprint and `.loom/config.yml`.

## Tooling Manifest

| Service | Tool | Status |
|---------|------|--------|
| GitHub | `gh` | ✓ `/opt/homebrew/bin/gh` |
| npm registry | `npm`, `node`, `npx` | ✓ |
| Runtime alt | `bun` | ✓ (project uses npm; bun available if needed) |
| Git | `git` | ✓ |
| Railway hosting | `railway` | ✓ (unused by MCPack — library only) |
| Supabase | `supabase` | ✓ (unused by MCPack) |
| Stripe | `stripe` | ✓ (used indirectly via Stripe MCP server in harness) |
| Redis | `redis-cli` | ✓ (unused by MCPack) |
| TypeScript runner | `tsx` | ✗ not global — not needed, harness uses `npx tsx` |
| Clerk | Clerk CLI | ✗ not installed — not used |

## Known Issues

None outstanding. Per `.planning/STATE.md`:

- v1.0 shipped clean with no open bugs
- **CI/CD (Phase 999.1):** delivered by v1.1.1 (PR #4); GitHub Actions runs typecheck, tests and `npm audit` on every PR
- **Retro lessons** for next milestones: verify MCP-SDK env var conventions up front; audit peer deps against actual imports before publishing

## Recommended First Actions

1. **Decide next milestone.** v1.0 is shipped; v1.1 (semantic search, tool usage analytics) is on the roadmap but has no PRD. (Later outcome: v1.1 shipped 2026-04-27, and the board made v2.0 the "Secure MCP Gate", replacing v1.2; see `.planning/ROADMAP.md`.) Board picks direction; Phase 999.1 (CI/CD) was delivered by v1.1.1 (PR #4), so it is not a candidate.
2. **CI/CD is in place.** Phase 999.1 was delivered by v1.1.1 (PR #4); every PR runs the CI workflow.
3. **Run `npm install && npm test`** to confirm the local toolchain still reproduces the 100/100 green baseline before any new work begins.
