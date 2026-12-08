# Phase 17: Phase Gate Record

**Date:** 2026-12-07. **Branch:** `feat/17-sdk2-port` at `003dbbb`. **Node:** 22. **Plan:** 17-22 Task 1.

## Local gate commands

| Command | Result |
|---|---|
| `npm ci` | PASS |
| `npm run typecheck` | PASS |
| `npm run typecheck:test` | PASS |
| `npm run build` | PASS |
| `npm run test:coverage` | PASS: 35 files, 2178 tests; statements 99.9%, branches 99.21%, functions 99.43%, lines 100% |
| `npm --prefix packages/mcpack-oidc run typecheck` | PASS |
| `npm --prefix packages/mcpack-oidc run typecheck:test` | PASS |
| `npm --prefix packages/mcpack-oidc run test:coverage` | PASS: 5 files, 416 tests; statements 100%, branches 99.37%, functions 100%, lines 100% |
| `npx vitest run test/identity-mapping.test.ts test/identity-http.test.ts -t FU-18` | PASS: 41 passed, 271 skipped (filter) |
| `npm --prefix packages/mcpack-oidc test -- -t FU-19` | PASS: 8 passed, 408 skipped (filter) |
| `npm audit --omit=dev --audit-level=high` | PASS: 0 vulnerabilities |
| `node -e "if(Object.keys(require('./package.json').dependencies\|\|{}).length)process.exit(1)"` | PASS: core has zero runtime dependencies |
| `grep -rnE "eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}" test/ packages/mcpack-oidc/test` | PASS: no output (no recorded tokens) |
| SDK floor: `npm install --no-save @modelcontextprotocol/sdk@1.0.0 && npm run typecheck && npm test` | PASS: 35 files, 2162 passed, 16 skipped; then `npm ci` restored the lockfile tree (PASS) |

## Latency verdict (from 17-LT-latency.md, run 6, board method)

N=1: added p99 = 0.699 ms (95% CI 0.638–0.741; limit 1 ms) PASS
N=32: added p99 = 0.416 ms (95% CI −0.051–0.916; limit 2 ms) PASS

Result: PASS. Wrap mode is reported there, not judged.

## Real-client follow-ups

| Follow-up | Outcome |
|---|---|
| FU-01 Desktop over public HTTPS | PASS, 2 of 3 runs (run 3 failed S1 only: cached tool list, no `tools/list`). No legacy-era run. |
| FU-02 OAuth renewal | PASS on Claude Code (refresh without a second sign-in). Desktop leg not run (optional). |
| FU-03 MRTR holds | PASS: held call completed through MRTR with one effect per invoice. |
| FU-04 Cursor over stdio | WAIVED (board): Cursor already passed the D4 `call_tool` flow over HTTP in Phase 16, and stdio does not change the gate's behaviour. |
| FU-05 default tool surface | Decided: call-tool-only for v2.0; opt-in listing to be revisited in v2.1. |

## Success criteria evidence

| Criterion | Evidence |
|---|---|
| Success criterion 1 | `test/eras.test.ts` IE-1, IH-2, IH-4 (IH-2 also in `handles.test.ts`, `core.test.ts`; IH-4 also in `core.test.ts`, `serve.test.ts`) |
| Success criterion 2 | `test/identity-http.test.ts` SC2; FU-18 and FU-19 tagged runs above |
| Success criterion 3 | `test/serve.test.ts` SR-2, SR-3 (also in `identity-static.test.ts`); `test/identity-mapping.test.ts` IM-8; `test/roles.test.ts` RR-1 to RR-4 (also in `wrap.test.ts`, `build.test.ts`) |
| Success criterion 4 | `test/call-tool.test.ts` CT-1 to CT-4 |
| Success criterion 5 | Full suite (2178 tests) and SDK floor run above; [17-LT-latency.md](17-LT-latency.md) |
| Success criterion 6 | [17-FU01-desktop-http.md](17-FU01-desktop-http.md), [17-FU02-oauth-renewal.md](17-FU02-oauth-renewal.md), [17-FU03-FU04-optional.md](17-FU03-FU04-optional.md), [17-FU05-surface.md](17-FU05-surface.md) |

## CI run

PR #1 (draft, against `main`). CTO private-content check on 2026-12-07: clean (term list, commit messages, no local paths). Pushed e82711e; CI run 47949512792 on that commit concluded **success**:

| Job | Result |
|---|---|
| core (Node 22.13.0) | pass |
| core (Node 22) | pass |
| core vs SDK 2.x floor (Node 22) | pass |
| core vs SDK 2.x latest 2.x (Node 22) | pass |
| SDK 1.x clients floor 1.0.0 vs core (Node 22) | pass |
| SDK 1.x clients latest 1.x vs core (Node 22) | pass |
| mcpack-oidc (Node 22) | pass |
| mcpack-embeddings (Node 22) | pass |

This record commit is pushed with the next push. Nothing was merged; merging PR #1 needs the board.
