---
quick_id: 261130-wcu
slug: v1-1-1-hygiene-patch
mode: quick
created: 2026-11-30
branch: fix/v1.1.1-hygiene
base: 7a059be
source_spec: planning/v2-roadmap:.planning/ROADMAP-v2-DRAFT.md §"v1.1.1 — Hygiene patch"
acceptance: planning/v2-roadmap:PLAYBOOK.md Sprint 0 row A3
---

# Quick Task 261130-wcu: v1.1.1 hygiene patch

No runtime behavior changes in `src/`. Toolchain: Node 22 (vitest 4 does not run on Node 20).

## Task 1 — H1: harness measures every query cold

- **files:** `test/harness/session-measure.ts` (new), `test/harness/stripe-harness.ts`, `test/harness-session.test.ts` (new), `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/v1.1-release-report.md`, `.planning/phases/10-harness-coverage-docs-npm-publish-v1-1/10-03-SUMMARY.md`
- **action:** `measureHybrid()` reused one `sessionId` for all five queries, so overlapping schemas came back as `{loaded:true}` and were not counted ("list invoices" showed 100.0%). Move the per-query loop into a small helper that gives each query its own session id, and call it from the harness. Add a unit test against a real `MCPackEngine` that shows a shared session elides schemas and the helper does not. Without `STRIPE_SECRET_KEY`, replace the 89.8% aggregate in both reports with a "pending harness rerun" placeholder and the exact rerun command; never guess numbers.
- **verify:** `npm run typecheck && npm run test:coverage` on Node 22; new test fails against the old shared-session loop.
- **done:** harness code matches its own comments; the reports no longer claim 89.8% as the five-query cold aggregate.

## Task 2 — H3 + H2: CI and the SDK floor

- **files:** `.github/workflows/ci.yml` (new), `vitest.config.ts`, `README.md`, `docs/index.md`
- **action:** Add a 99% statement threshold to the vitest coverage config. Add a CI workflow for pull requests and pushes to `main` on Node 22: `npm ci`, typecheck, `test:coverage`, `npm audit --audit-level=high`. Cover `packages/mcpack-embeddings` (install, typecheck, tests, audit). No secrets, no Stripe harness. In a scratch copy, run typecheck plus the full suite against SDK 1.x versions with `npm install --no-save` to find the lowest version that passes; document the floor and method. Add a floor/latest SDK matrix job if it is cheap.
- **verify:** YAML parses; `npm run test:coverage` passes with the threshold; lockfile and dependency ranges unchanged.
- **done:** CI file present and limited to the listed steps; tested SDK floor documented with the versions tried.

## Task 3 — Release prep

- **files:** `package.json`, `package-lock.json` (version fields only), `CHANGELOG.md`
- **action:** Bump `@llvs/mcpack` to 1.1.1 and add a CHANGELOG entry. No tag, no publish (board checkpoint).
- **verify:** `npm ci && npm run typecheck && npm run test:coverage` on Node 22.
- **done:** version 1.1.1 on the branch, unpublished.
