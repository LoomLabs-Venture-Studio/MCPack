---
quick_id: 261130-wcu
slug: v1-1-1-hygiene-patch
status: complete
completed: 2026-11-30
branch: fix/v1.1.1-hygiene
base: 7a059be
commits: [cf1fb07, 3a9799d, 791c1f3, 898ffc6, 55dfdeb, 8f99ae0]
---

# Quick Task 261130-wcu: v1.1.1 hygiene patch — Summary

Sprint 0 row A3. No changes under `src/`. All commands ran on Node 22.23.3 (npm 10.9.9).

## Commits

| Commit | What |
|---|---|
| `cf1fb07` | fix(harness): each Stripe hybrid query runs in a fresh session; new `test/harness/session-measure.ts` + `test/harness-session.test.ts` |
| `3a9799d` | docs(phase-10): 89.8% Gate 6a figure withdrawn in `v1.1-release-report.md` and `10-03-SUMMARY.md`; "pending harness rerun" placeholder |
| `791c1f3` | docs(phase-10): rerun command gets `--legacy-peer-deps` for the adapter install (npm 10.9 crash) |
| `898ffc6` | ci: `.github/workflows/ci.yml` + 99% statement threshold in `vitest.config.ts` |
| `55dfdeb` | docs: SDK compatibility note (floor 1.0.0, method) in `README.md` and `docs/docs.md` |
| `8f99ae0` | chore(release): `package.json` 1.1.1 + CHANGELOG entry (no tag, no publish) |

## H1 — harness methodology

- Bug: `measureHybrid()` used `sessionId = 'harness-hybrid-session'` for all five queries; results for tools an earlier query had delivered came back `{loaded: true}` without a schema and were not counted. "list invoices" at 100.0% was every result elided.
- Fix: `measureColdQueries()` gives query *i* the session `harness-hybrid-q<i>` and throws if any result lacks a schema.
- Test: 5 cases. A shared-session control shows elision; the helper's per-query chars equal a fresh engine's; repeating a query gives identical numbers; elided results and error results throw. Mutating `coldSessionId` to a constant makes 2 of the 5 fail.
- Rerun: **not done** — `STRIPE_SECRET_KEY` was unset. Reports show "pending harness rerun"; no numbers guessed. Rerun command is in `v1.1-release-report.md` § Gate 6a.

## H2 — SDK floor

Peer range unchanged (`^1.0.0`). Scratch copy of HEAD, `npm ci`, then per version `npm install --no-save @modelcontextprotocol/sdk@<v>`, `tsc --noEmit`, `vitest run`. Installed version confirmed per run; no nested SDK copies (checked at 1.0.0, where `Server._requestHandlers` is a `Map`).

All 78 stable 1.x releases: typecheck PASS, 239/239 tests PASS.

1.0.0 1.0.1 1.0.2 1.0.3 1.0.4 1.1.0 1.1.1 1.2.0 1.3.0 1.3.1 1.3.2 1.4.0 1.4.1 1.5.0 1.6.0 1.6.1 1.7.0 1.8.0 1.9.0 1.10.0 1.10.1 1.10.2 1.11.0 1.11.1 1.11.2 1.11.3 1.11.4 1.11.5 1.12.0 1.12.1 1.12.2 1.12.3 1.13.0 1.13.1 1.13.2 1.13.3 1.14.0 1.15.0 1.15.1 1.16.0 1.17.0 1.17.1 1.17.2 1.17.3 1.17.4 1.17.5 1.18.0 1.18.1 1.18.2 1.19.1 1.20.0 1.20.1 1.20.2 1.21.0 1.21.1 1.21.2 1.22.0 1.23.0 1.23.1 1.24.0 1.24.1 1.24.2 1.24.3 1.25.0 1.25.1 1.25.2 1.25.3 1.26.0 1.27.0 1.27.1 1.28.0 1.29.0 1.30.0 1.30.1 1.31.0 1.32.0 1.32.1 1.32.2

Not tested: 1.23.0-beta.0 (prerelease; outside `^1.0.0` resolution). Tested floor: **1.0.0**.

## H3 — CI

Jobs (Node 22, `permissions: contents: read`, no secrets, no harness):
- `core`: `npm ci`, `npm run typecheck`, `npm run test:coverage` (fails below 99% statements), `npm audit --audit-level=high`.
- `sdk-compat`: same install, SDK swapped to `1.0.0` and to `1` (latest 1.x), typecheck + `npm test`.
- `embeddings`: `packages/mcpack-embeddings`, `npm install --legacy-peer-deps` (no lockfile; npm 10.9 crashes on the peer chain without the flag), typecheck, `npm test`, audit.

## Gate results (Node 22)

| Check | Result |
|---|---|
| `npm ci` | PASS |
| `npm run typecheck` | PASS |
| `npm run test:coverage` | PASS — 14 files, 239/239 tests, 99.78% statements (threshold 99%) |
| `npm run build` | PASS |
| `npm audit --audit-level=high` (root) | **FAIL** — 18 vulnerabilities (6 moderate, 10 high, 2 critical), all through devDependencies; unchanged from base `7a059be` |
| embeddings: install / typecheck / test / audit | PASS / PASS / 5/5 / 0 vulnerabilities (scratch copy) |

## Open items for the board

1. **Root audit fails today**, so the CI `core` job will be red until dependencies are updated. Fixing needs lockfile changes (`npm audit fix`) and a zod major bump for the devDependency (no fix within zod 3.x). Not done: lockfile and dependency changes need board approval.
2. **Stripe harness rerun** with a test-mode key, then replace the placeholders with the measured five-query cold aggregate.
3. `PLAYBOOK.md` (line 60 here; line 93 on `planning/v2-roadmap`) and `pre-publish-checklist.json` still quote 89.8%; the README's measured-results table still says the Stripe target was "re-verified at publish (Plan 10-03)". Left for the board/CTO (planning branch owns PLAYBOOK).
4. Publish 1.1.1 after the board checkpoint.
