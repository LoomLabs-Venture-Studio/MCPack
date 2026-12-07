---
phase: 17-sdk-2-x-port-and-identity-foundation
plan: 20
subsystem: real-client-follow-ups
tags: [fu-01, fu-02, fu-03, fu-04, claude-desktop, claude-code, oauth-renewal, mrtr, board-operated]

requires:
  - phase: 17-sdk-2-x-port-and-identity-foundation (plan 17-16)
    provides: "the FU-02 server (test/harness/fu02-server.ts)"
  - phase: 16-sdk2-identity-spike
    provides: "the spike test server, scorer and D4 scenario used by FU-01, FU-03 and FU-04"
provides:
  - "Results for FU-01 to FU-04 in the phase folder (roadmap success criterion 6)"
  - "Four client-behaviour findings for Phase 18 (holds and approvals) and later search work"
affects: [17-22, phase-18-holds, phase-20-search]

key-decisions:
  - "Board, 2026-12-07: the CTO operates FU-01's Railway deployment, approvals and scoring (D-17-29 exception, explicit OK)"
  - "Board, 2026-12-07: run FU-03; waive FU-04 (Cursor passed the D4 call_tool flow over HTTP in Phase 16; stdio does not change the gate's behaviour)"
  - "Board, 2026-12-07: run FU-01's third run although 2 of 3 had already passed"

completed: 2026-12-07
---

# Phase 17 Plan 20: Real-client follow-ups Summary

**Complete.** All four follow-ups are run or waived, with results in the phase folder. Every result was scored by the Phase 16 scorer or read from the FU-02 server's log; nothing was loosened.

| Follow-up | Client | Result |
|---|---|---|
| FU-01: Desktop over public HTTPS (`17-FU01-desktop-http.md`) | Claude Desktop 18.35363.2 (46c892), Opus 5.5 | **PASS**, 2 of 3 runs: runs 1–2 pass S1–S4; run 3 fails S1 only (no `tools/list`; cached tool list). No legacy-era run. |
| FU-02: OAuth renewal (`17-FU02-oauth-renewal.md`) | Claude Code 2.1.337, Opus 5.5 | **PASS**: 1 authorize, 1 `authorization_code` grant, 2 `refresh_token` grants, 0 refusals; the post-expiry call succeeded with no second sign-in. Desktop leg not run (optional). |
| FU-03: MRTR holds (`17-FU03-FU04-optional.md`) | Claude Code 2.1.337, Opus 5.5, stdio | **PASS**: the held call completed through MRTR (input form, Continue, client retry); S1–S4 pass; one effect per invoice. |
| FU-04: Cursor over stdio | — | **WAIVED** (board): Cursor passed this flow over HTTP in Phase 16; stdio does not change the gate. |

Teardown: the temporary Railway project was deleted on 2026-12-07 (CLI reports it not found; the URL returns 404). Both test servers were removed from Claude Code's configuration.

## Findings for later phases

1. **Clients may skip `tools/list`** (FU-01 run 3). Desktop reused a cached tool list on a later connection. MCPack must not depend on `tools/list` being called in a session (for example to set up session state). → Phase 18 / 22 notes.
2. **MRTR approvals are invisible to the model** (FU-03). Claude Code handled the hold in its own input form and retried by itself; the model reported "nothing was held". MCPack's audit log, not the chat transcript, must be the record of approvals. → Phase 18 (holds), Phase 19 (evidence).
3. **Claude Code's MRTR form needs a required boolean toggled before Accept** (FU-03). Accept alone was refused ("This field is required"). Phase 18 should shape the input request so one Accept is enough (for example no required field, or a default of true). → Phase 18.
4. **Vague searches return nothing** (FU-02). Queries such as "list available tools" returned no tools although 2 were visible to the role. Consider a fallback (hints or the role's tool names) when a search matches nothing. → Phase 20 (search) backlog.

Also observed: Claude Code identifies itself with a client ID metadata document (`clientKind: metadata-url`), not dynamic registration; Desktop's connector setup sent two `initialize` requests at 2025-11-25 before the session used 2026-07-28 (seen only in a discarded attempt).

## Deviations

- **CTO-operated FU-01** (board OK), in a dedicated temporary project in the board's Railway workspace rather than an existing project, so teardown could delete the whole project.
- **Railway config-as-code is no longer read** (`railway.json` support ended 2026-12-01). Build and start commands were set as service settings instead. The FU-01 recipe should say so if it is reused.
- **Two FU-01 attempts discarded** before run 1: a truncated prompt, then a continued chat. Both are described in the FU-01 file and not scored.
- **The scorer reports the container's OS as "macOS (Darwin …-railway)"**: a labelling bug in the Phase 16 helper. Not fixed: the spike is frozen.
