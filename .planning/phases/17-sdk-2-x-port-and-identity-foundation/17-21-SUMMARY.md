---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 21
subsystem: ci-and-docs
tags: [ci, node-22.13, sdk2-compat, oidc-ci, upgrade-notes, docs, a1-audit, rsa-bounds, qa-w8, qa-w9]

# Dependency graph
requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plans 17-15, 17-17, 17-19)
    provides: "the latency verdict, the SC1 proof and the FU-05 surface decision the docs describe"
provides:
  - ".github/workflows/ci.yml: Node 22.13.0 + 22 core matrix, sdk2-compat, sdk1-client-compat, oidc job, test typechecks, README/docs sync check"
  - "CHANGELOG.md: \"[Unreleased] — Upgrade notes (2.0.0 in progress)\""
  - "README and docs without removed APIs; the package description leads with the gate"
affects: [17-22, phase-22-docs, phase-22-migration-guide]

tech-stack:
  added: []
  patterns:
    - "tsconfig.test.json + `typecheck:test` in the root and in packages/mcpack-oidc; CI runs both"
    - "docs/docs.md is a byte-for-byte copy of README.md (CI checks with cmp); docs/index.md is the MkDocs landing page"

key-decisions:
  - "CTO, 2026-12-07: keep SDK 1.x coverage as `sdk1-client-compat` (SDK 1.x clients, floor 1.0.0 and latest 1.x, against the SDK 2.x server), against the plan's removal: the handover makes the SDK 1.0.0 floor a merge gate"
  - "CTO, 2026-12-07: docs/index.md stays the landing page (the plan's byte-for-byte rule was based on a wrong reading of the layout); docs/docs.md mirrors README.md, with README links made absolute so they work on GitHub and on the site"
  - "Board, 2026-12-07: bound RSA keys in checkKeyForAlg (2048..8192 bits; public exponent odd, 3 <= e < 2^32)"

requirements-completed: [REQ-v2-runtime-floor, REQ-v2-wrap-as-proxy, REQ-v2-v1-compat, REQ-v2-oidc-adapter]

completed: 2026-12-07
---

# Phase 17 Plan 21: CI, upgrade notes and docs Summary

**Complete.** CI now tests what 2.0 ships on: Node 22.13.0 exactly and the latest Node 22, the SDK 2.x packages at their declared floor and at the latest 2.x, SDK 1.x clients against the 2.x server, and the OIDC adapter. CHANGELOG.md has upgrade notes for every Phase 17 breaking change and known limit, and the README and docs no longer show removed APIs. The first CI run on PR #1 passed all 8 jobs.

## What was built

### Task 1: CI (`.github/workflows/ci.yml`)
- **core:** matrix Node `22.13.0` (the engines floor) and `22`; install, typecheck, test typecheck (`tsconfig.test.json`), build, the README/docs copy check (`cmp README.md docs/docs.md`), coverage with the 99% statement floor, the blocking runtime audit and the non-blocking full audit.
- **sdk2-compat:** swaps `@modelcontextprotocol/server`, `client` and `node` to the declared floor (2.4.0, 2.4.0, 2.1.2) and to the latest 2.x, then typecheck and tests.
- **sdk1-client-compat (deviation, see decisions):** swaps the dev-only `@modelcontextprotocol/sdk` to 1.0.0 and to the latest 1.x, so SDK 1.x clients are tested against the SDK 2.x server. The plan's check that no job installs `@modelcontextprotocol/sdk@` therefore fails on purpose.
- **oidc:** root `npm ci`, then the adapter's typecheck, test typecheck (its own `tsconfig.test.json`) and coverage. Its vitest config now measures `src/index.ts` too (still 100% statements).
- Kept: `permissions: contents: read`, the concurrency group, no `secrets.` references, the `embeddings` job.
- **First run (PR #1, 2026-12-07):** all 8 jobs passed, including `core (Node 22.13.0)`, which no local machine had run.

### A1: what `npm audit --omit=dev` covers
- It covers no third-party package. The JSON counts `prod: 1` (the root package), `dev: 191`, `peer: 0`.
- The SDK 2.x peers are also dev dependencies, so the lockfile marks them `dev: true` and `--omit=dev` skips them and their dependencies (for example `hono`). Only the non-blocking full audit reads them.
- Both audits reported 0 vulnerabilities on 2026-12-07. Making the peers' advisories blocking is an open board question (see STATE.md).

### Task 2: upgrade notes and docs
- **CHANGELOG.md, "[Unreleased] — Upgrade notes (2.0.0 in progress)":**
  - Security: verified callers, `call_tool` parity, role-resolution refusals, ingress limits, no token passthrough, RSA key bounds.
  - **Upgrade notes: read before updating.** Every breaking change in Phase 17, including every item STATE.md tagged "For plan 17-21".
  - Known limits.
  - Setup errors and how to fix them: each `MCPack:` startup refusal, with the text taken from src/.
- **README.md:** corrected removed APIs, the three required notes (late-registered tools in wrap mode, the Entra ID audience, Node 22.13), the Requirements list and a link to the upgrade notes. Links to repo files are absolute GitHub URLs, so the same file works on GitHub and on the site.
- **docs/docs.md** is a byte-for-byte copy of README.md, which the docs deploy also copies, and CI checks it. **docs/index.md** stays the MkDocs landing page (see decisions).
- **Docs pages:** docs/analytics.md and docs/semantic-search.md have their removed APIs and older inaccuracies corrected, each checked against src/. The landing-page hero (`overrides/partials/hero.html`) shows the 2.0 API and "2 tools".
- **Package READMEs:** packages/mcpack-oidc/README.md has the stale-key policy, `jwksUri` pinning and the RSA key rule. packages/mcpack-embeddings/README.md uses the 2.0 API.
- **Handover extras:**
  - the package description now leads with the gate;
  - the two comments that cited a deleted planning file are reworded;
  - stale v1 text in CLAUDE.md and docs/ONBOARDING.md is fixed;
  - the broken spec link is fixed;
  - the ROADMAP progress table is fixed.

### Follow-ups merged with this plan
- **QA W8 lows, all closed:**
  - **W8-L1:** an independent upstream receiver in the passthrough tests.
  - **W8-L2 and W8-L3:** guards scan every source extension and catch common evasions; best-effort, as documented in the file.
  - **W8-L4:** a token canary for `listener.fetch`.
  - **W8-L5:** both modes copy the config's own keys once into a null-prototype object and check and use only the copy. A throwing getter gives `MCPack: config.<key> could not be read.`.
- **`validateRoleConfig` removed** (unused by src/; its cases now run against `snapshotRoleConfig`).
- **RSA bounds (board, 2026-12-07):** `checkKeyForAlg`, and so `verifyJws`, refuses RS256 and PS256 keys outside 2048 to 8192 bits or with a public exponent that is not odd with 3 ≤ e < 2^32. This now also applies to keys passed in directly.
- **Test typechecking:** the 22 errors found after wave 3 were already gone. Three harness files that load packages/mcpack-embeddings/src are excluded from `tsconfig.test.json`; that package has its own CI job.

## QA
- **Wave 8 (17-17 to 17-19, the W7 and QA-1715 fixes, the latency harness):** APPROVE, on the condition that W8-M1 (unvalidated child results in the latency harness) was fixed. That fix, plus W8-L6 to W8-L9, merged before this plan.
- **Wave 9 (this plan):** REQUEST CHANGES on two documentation findings:
  - W9-M1: the docs deploy overwrote docs/docs.md, leaving dead links on the site.
  - W9-M2: the landing-page hero showed the v1 API.

  Both are fixed, as are lows L1, L2, L4, L5, L6 and L7. QA confirmed that the setup-error texts, defaults, exports and code samples in the notes match the code, and that real issuer RSA keys still verify.

## Gates (integrated branch)
| Gate | Result |
|---|---|
| typecheck, typecheck:test, build | pass |
| test:coverage | 2,178 tests, 99.9% statements |
| packages/mcpack-oidc | 416 tests, 100% statements; typecheck and typecheck:test pass |
| SDK 1.0.0 floor | 2,162 passed, 16 skipped (SDK 1.0.0 has no HTTP client) |
| SDK 2.x floor | all pass |
| `npm audit --omit=dev --audit-level=high` | 0 vulnerabilities |

## Deferred, with owners
- **Limits on a principal's scopes** (size and count), and the custom resolver's bound: Phase 20, at the ADR-004 revision.
- **Exporting `TenantMode`, `PersonSource` and `IssuerMetadata`:** only when a user needs them. Adding them later is not breaking.
- **packages/mcpack-embeddings peer range** (`@llvs/mcpack ^1.1.0`, Node >= 18): moves to 2.0 with the release work (Phase 22).
- **The landing page's `npm i @llvs/mcpack`** installs 1.1.x while the hero shows the 2.0 API. The site deploys only from `main`, so resolve this before the Phase 17 branch merges to `main` or at the 2.0 release.
- **The CHANGELOG link definitions** (`[Unreleased]` still compares from `v1.1.0`; `[1.1.1]` has no link): at the 2.0 release.
- **The MCPackToolDefinition type and class tools:** a class instance used as a tool must declare `readonly [key: string]: unknown` to satisfy the public type. Mention this in Phase 22's migration guide.
