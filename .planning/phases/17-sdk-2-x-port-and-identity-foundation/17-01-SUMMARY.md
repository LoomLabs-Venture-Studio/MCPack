---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 01
subsystem: infra
tags: [npm, peer-dependencies, mcp-sdk-2, node-22, nvmrc, lockfile]

# Dependency graph
requires:
  - phase: 16-sdk2-identity-spike
    provides: "Accepted ADR-002 (SDK 2.x target, Node 22.13) and the package list research verified against SDK 2.4.0"
provides:
  - "Feature branch feat/17-sdk2-port from post-PR-#4 main"
  - ".nvmrc with the Node 22.13.0 floor"
  - "package.json: engines.node >=22.13.0; SDK 2.x peers (server required, node and client optional); SDK 2.x dev dependencies; SDK 1.x kept as a dev dependency"
  - "Lockfile with @modelcontextprotocol/server 2.4.0, node 2.1.2, client 2.4.0, core 2.4.0"
  - "Board decision record (D-17-02, D-17-39) and the bindings later plans follow"
  - "v1.1.1 baseline on Node 22: 403 tests, 99.82% statement coverage"
affects: [17-02, 17-05, 17-07, 17-08, 17-11, 17-12, 17-13, 17-14, 17-16, 17-18, 17-20, 17-21, 17-22]

# Tech tracking
tech-stack:
  added:
    - "@modelcontextprotocol/server ^2.4.0 (required peer + dev)"
    - "@modelcontextprotocol/node ^2.1.2 (optional peer + dev)"
    - "@modelcontextprotocol/client ^2.4.0 (optional peer + dev)"
  patterns:
    - "Optional peers via peerDependenciesMeta for transports and modes a user may not need (HTTP serving, wrap mode)"
    - "SDK 1.x stays a dev dependency only, as the 2025-era test client"

key-files:
  created:
    - .nvmrc
  modified:
    - package.json
    - package-lock.json

key-decisions:
  - "Board option approve-defaults for D-17-02 and all six D-17-39 questions (approved 2026-12-05, PR #7)"
  - "Version floors stay at the tested server ^2.4.0, client ^2.4.0, node ^2.1.2; no newer 2.x exists on 2026-12-06"
  - "REQ-v2-runtime-floor left Pending in REQUIREMENTS.md: plans 17-18, 17-21 and 17-22 also own it"

patterns-established:
  - "Every command runs on Node 22.13+ (nvm use 22); .nvmrc records the floor"

requirements-completed: [REQ-v2-runtime-floor]

# Metrics
duration: 4min
completed: 2026-12-06
---

# Phase 17 Plan 01: SDK 2.x peer dependencies and the Node 22.13 floor Summary

**`@llvs/mcpack` now requires Node 22.13+ and peer-depends on `@modelcontextprotocol/server ^2.4.0` (with `node ^2.1.2` and `client ^2.4.0` as optional peers) instead of SDK 1.x. The board approved this change before it was made. The unchanged v1.1.1 suite still passes on Node 22: 403 tests, 99.82% statements.**

## Performance

- **Duration:** about 4 min
- **Started:** 2026-12-06T05:52:15Z
- **Completed:** 2026-12-06T05:56:00Z
- **Tasks:** 3 of 3 (Task 2 was a pre-approved board checkpoint)
- **Files modified:** 3 (`.nvmrc`, `package.json`, `package-lock.json`)

## Accomplishments

- Checked the D-17-01 gate. PR #4 is `MERGED` (2026-12-06T05:11:01Z, merge commit `ed3f123`), and the branch starts from post-PR-#4 `main`.
- Recorded the Node 22.13.0 floor in `.nvmrc`.
- Measured the v1.1.1 baseline on Node 22.23.3 and refreshed the registry facts for the checkpoint.
- Applied the board-approved dependency change. All 13 SDK 2.x exports the port needs load, and `src/` and the tests are unchanged.

## Baseline (Task 1, v1.1.1 on Node 22.23.3, before any dependency change)

| Measure | Value |
|---|---|
| `npm ci` | 161 packages, 0 vulnerabilities |
| `npm run typecheck` | pass |
| `npm run build` | pass |
| `npm run test:coverage` | 15 test files, **403 tests passed** |
| Statements | **99.82%** (557/558) |
| Branches | 96.13% (348/362) |
| Functions | 98.09% (103/105) |
| Lines | 99.79% (490/491) |

After Task 3 the numbers are the same: 403 tests pass and statements stay at 99.82% (557/558).

The research expected about 308 tests. The real count is 403 because PR #4 gained more follow-up commits after the research was written. This is not a problem, only a different starting number.

## Registry facts (Task 1 step 5, `npm view`, 2026-12-06 ~05:53Z UTC)

| Package | `version` (= `dist-tags.latest`) | `engines.node` | `dependencies` | License |
|---|---|---|---|---|
| `@modelcontextprotocol/server` | 2.4.0 | `>=20` | `zod ^4.2.0`, `@modelcontextprotocol/core 2.4.0` | Apache-2.0 |
| `@modelcontextprotocol/node` | 2.1.2 | `>=20` | `hono ^4.11.4`, `@hono/node-server ^1.19.9 \|\| ^2.1.3` | Apache-2.0 |
| `@modelcontextprotocol/client` | 2.4.0 | `>=20` | `zod ^4.2.0`, `jose ^6.1.3`, `cross-spawn ^7.0.5`, `eventsource ^3.0.2`, `pkce-challenge ^5.0.0`, `eventsource-parser ^3.0.8`, `@modelcontextprotocol/core 2.4.0` | Apache-2.0 |
| `@modelcontextprotocol/core` | 2.4.0 | `>=20` | `zod ^4.2.0` | Apache-2.0 |
| `jose` | 6.3.0 | — | — | (not requested) |
| `@modelcontextprotocol/sdk` | 1.32.2 | — | — | MIT |

No newer 2.x exists. The newest published versions are server 2.4.0, node 2.1.2 and client 2.4.0, and there are no pre-releases above them. These numbers match the research and the CTO's check of 2026-12-06, so the floors stay at `^2.4.0` / `^2.1.2` / `^2.4.0`.

## Board decisions (D-17-02, D-17-39)

**Option: `approve-defaults`**, approved by the board on **2026-12-05**. The decision was merged to `main` in **PR #7** (`0c5c96d`) and reconfirmed on 2026-12-06. Verbatim record in `PLAYBOOK.md` ("Current Sprint", Sprint 0 board gate):

> - [x] Phase 17 dependency checkpoint (D-17-02) approved 2026-12-05: `@modelcontextprotocol/server ^2.4.0` required peer; `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/client ^2.4.0` optional peers. The six identity defaults in 17-CONTEXT D-17-39 are accepted.

The board changed none of the answers. The six questions and the default each one carries:

1. **Peers:** `server ^2.4.0` is required. `node ^2.1.2` and `client ^2.4.0` are optional peers, loaded only for HTTP serving and for wrap mode, so a stdio build-mode user installs only `server`. `core` is not a peer. `jose` is not requested. *Applied in Task 3.*
2. **Entra ID v2 audience:** keep the one-audience URL rule (ADR-004 as accepted). Document how an Entra deployment configures an App ID URI audience. **Binds 17-21 (docs).**
3. **In-memory transport for wrap mode:** keep it, and the docs say what the SDK says about it. **Binds 17-14 and 17-21.**
4. **A failing `PersonResolver`:** refuse the token with HTTP 401 and one log line (fail closed, not 503). **Binds 17-05 and 17-12.**
5. **stdio implicit session:** on by default (one client per server copy) and configurable. HTTP schema elision works only with a `ses_` handle. **Binds 17-07, 17-11 and 17-13.**
6. **FU-02 on a public deployment:** safeguards are no-op test tools only, a deployment that lives minutes, a one-time passphrase on the authorize step, and teardown after the run. **Binds 17-16 and 17-20.**

## Task Commits

1. **Task 1: Verify the PR #4 gate, branch from main, record the Node floor, prove the baseline** - `35108c9` (chore). Files: `.nvmrc`.
2. **Task 2: Board approval of the SDK 2.x dependency change** - no commit (decision checkpoint, pre-approved; see Deviations).
3. **Task 3: Apply the approved dependency change** - `3bd1549` (chore). Files: `package.json`, `package-lock.json`.

**Plan metadata:** the `docs(17-01)` commit that adds this summary and updates `STATE.md` and `ROADMAP.md`.

## Files Created/Modified

- `.nvmrc`: one line, `22.13.0`.
- `package.json`:
  - `engines.node` is now `>=22.13.0`.
  - `peerDependencies` are `@modelcontextprotocol/client ^2.4.0`, `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/server ^2.4.0`. `@modelcontextprotocol/sdk` is removed from the peers.
  - `peerDependenciesMeta` marks `client` and `node` as `optional: true`.
  - `devDependencies` gain the same three packages and keep `@modelcontextprotocol/sdk ^1.27.1` and every existing entry.
- `package-lock.json`:
  - Adds `@modelcontextprotocol/server` 2.4.0, `node` 2.1.2, `client` 2.4.0 and `core` 2.4.0. All four are marked `dev: true`.
  - Bumps `eventsource-parser` from 3.0.6 to 3.1.1, because `client` 2.4.0 needs `^3.0.8`. SDK 1.x shares this package.
  - Needs no new `hono` or `@hono/node-server` entries, because SDK 1.32.2 already brings them in.

## Verification results

- Task 3 verify printed `sdk2 exports ok`. All of these load: `Server`, `createMcpHandler`, `verifyBearerToken`, `bearerAuthChallengeResponse`, `validateHostHeader`, `validateOriginHeader`, `InMemoryTransport`, `OAuthError`, `OAuthErrorCode`, `getOAuthProtectedResourceMetadataUrl`, `parseJSONRPCMessage`, `serializeMessage`, `DEFAULT_MAX_REQUEST_BODY_SIZE`, `serveStdio` (`/stdio`), `toNodeHandler` and `Client`.
- `npm run typecheck`, `npm run build` and `npm test` pass (403/403).
- `npm ls @modelcontextprotocol/server @modelcontextprotocol/node @modelcontextprotocol/client @modelcontextprotocol/sdk` exits 0: client 2.4.0, node 2.1.2 (server deduped), sdk 1.32.2, server 2.4.0.
- **`npm audit --omit=dev --audit-level=high`:** `found 0 vulnerabilities` (exit 0). The full `npm audit --audit-level=high` also finds 0.
- **Assumption A1 answered:** declaring the SDK 2.x packages as peers does **not** add them to the `--omit=dev` audit.
  - Each one is also a dev dependency, so the lockfile marks it `dev: true`.
  - `npm ls --omit=dev --all` is empty, and the audit metadata reports `prod: 1` (the root only), `peer: 0`, `peerOptional: 0`.
  - So CI's blocking runtime audit covers no third-party package, including `hono`. This was already the case for SDK 1.x before this plan. **Plan 17-21** should decide whether to audit the peer tree in some other way.

## Decisions Made

- The floors stay at the tested versions (`^2.4.0`, `^2.1.2`, `^2.4.0`), because no newer 2.x exists.
- `REQ-v2-runtime-floor` stays **Pending** in `REQUIREMENTS.md`. Plan 17-01 delivers its `package.json` half. Plans 17-18, 17-21 and 17-22 also list the requirement: 17-18's guard test makes the peer list match what `src/` imports, and `src/` still imports SDK 1.x until 17-14. The frontmatter field `requirements-completed` copies the plan's list as GSD requires.

## Deviations from Plan

Each of these is a CTO-verified change to the plan text, or something that happened during the run.

**1. [CTO instruction] Task 1 step 2: the planning-branch merge was skipped**
- **Found during:** Task 1
- **Issue:** `planning/v2-milestone` was already merged to `main` in PR #6 (2026-12-06T05:04:07Z) and has been deleted (`git ls-remote --heads origin planning/v2-milestone` is empty).
- **What was done instead:**
  - Confirmed that `.planning/phases/17-sdk-2-x-port-and-identity-foundation/` exists on `origin/main` with all 23 plans, CONTEXT, PATTERNS, RESEARCH and VALIDATION.
  - Created the branch with `git worktree add -b feat/17-sdk2-port … origin/main`.
  - The step's code check `git diff --stat origin/main -- src test package.json package-lock.json vitest.config.ts .github` printed nothing.
- **Committed in:** n/a

**2. [CTO instruction] Task 2: the board checkpoint did not stop**
- **Found during:** Task 2
- **Issue:** The board had already approved the change, on 2026-12-05 (PR #7), and reconfirmed it on 2026-12-06.
- **What was done:**
  - Recorded the decision as `approve-defaults`, with the PLAYBOOK line quoted above.
  - Re-ran the `npm view` checks; every version matches.
  - Ran Task 2's verify before Task 3 changed anything: `git diff --quiet origin/main -- package.json package-lock.json` exited 0 ("package.json unchanged before approval").
- **Committed in:** n/a

**3. [Rule 3 - Blocking] `origin/main` moved during Task 1**
- **Found during:** Task 1 acceptance check (`git merge-base --is-ancestor origin/main HEAD` failed)
- **Issue:** PR #8 (`docs(playbook): v1.1.1 published, Sprint 0 complete`) merged at 2026-12-06T05:52:16Z, one second after the plan started. It moved `origin/main` from `ed3f123` to `e657bdc`. PR #8 changes only `PLAYBOOK.md`, and the D-17-02 approval line is still there.
- **Fix:** Before the first commit, fast-forwarded the branch with `git merge --ff-only origin/main`; there were no commits to rebase. Re-ran the Task 1 checks, which all pass. No code changed, so the baseline still holds.
- **Committed in:** n/a (the branch base is `e657bdc`)

**4. [Tooling] `gsd-sdk` is not on PATH**
- **Issue:** The `gsd-sdk query state.*` and `roadmap.*` commands are unavailable.
- **Fix:** Updated `STATE.md` (position, progress, decision, blockers, session) and `ROADMAP.md` (the 17-01 checkbox and the progress row, now 1/23 In Progress) by hand. The `REQUIREMENTS.md` change was deliberately left out (see Decisions Made).

---

**Total deviations:** 4 (2 CTO-verified plan changes, 1 blocking fix, 1 tooling fallback)
**Impact on plan:** None on the deliverable. Every acceptance criterion passes.

## Issues Encountered

- **License mismatch in the checkpoint brief (for the board).** Task 2's brief says the packages are "all MIT", but `server`, `node`, `client` and `core` 2.x are licensed **Apache-2.0**. SDK 1.x (`@modelcontextprotocol/sdk`) is MIT.
  - Apache-2.0 is a permissive license that works with an MIT package.
  - MCPack declares these packages as peers and does not bundle or redistribute them.
  - Even so, the board approved on a brief with this wrong fact. Execution continued, because the CTO's stop rule covers versions only and the change sits on an unmerged draft branch. The board should confirm when it reviews the Phase 17 PR.
  - Board accepted the Apache-2.0 license on 2026-12-06.
- The `eventsource-parser` bump (3.0.6 to 3.1.1) is a transitive dev-only change that comes with `client` 2.4.0.
- `STATE.md` (Pending Todos and Blockers) and `ROADMAP.md` (line 205) still list the D7/D9 board vote as missing, but `PLAYBOOK.md` records both as confirmed on 2026-12-05. This plan leaves that alone; it is outside its scope.

## User Setup Required

None - no external service configuration required.

## Next Phase Readiness

- **Plan 17-02 (wave 2) is ready.** The SDK 2.x packages are installed alongside SDK 1.x, and the build and tests pass on Node 22.
- **For later plans:**
  - `src/` still imports `@modelcontextprotocol/sdk` (now a dev dependency only) until plan 17-14. The published peer list and the code match again only by the end of the phase (17-18 adds the guard test). Nothing is published in Phase 17.
  - CI's `sdk-compat` matrix still swaps in SDK 1.0.0 and 1.x. Plan 17-21 reworks it.

## Self-Check: PASSED

- `.nvmrc` exists and contains exactly `22.13.0`.
- Commits `35108c9` and `3bd1549` exist on `feat/17-sdk2-port` and are pushed. `git show --stat` lists `.nvmrc` for the first and `package.json` and `package-lock.json` for the second.
- Every Task 1 and Task 3 acceptance criterion was re-run after Task 3:
  - PR #4 is `MERGED`.
  - `origin/main` is an ancestor of HEAD.
  - The Node version is 22.23.3.
  - `engines.node` is `>=22.13.0`.
  - The peers are `client,node,server`, and the meta marks `client` and `node` optional.
  - `npm ls` exits 0.
  - Typecheck, build and tests pass, with 403 tests.
- Plan-level checks: `src/`, `test/`, `vitest.config.ts` and `.github/` are unchanged from `origin/main`.

---
*Phase: 17-sdk-2-x-port-and-identity-foundation*
*Completed: 2026-12-06*
