# MCPack — Playbook

## Project Standards (Permanent)

### Development Protocol

Before ANY code change:
1. Read the target file(s) completely
2. Understand current behavior
3. Identify all callers/consumers (grep `src/` and `test/`)
4. Check `.planning/` phase artifacts for prior decisions on this module

After EVERY code change:
1. `npm run typecheck` — must pass
2. `npm run build` — must pass (tsc emits to `dist/`)
3. `npm test` — must pass, no regressions (2,178 tests baseline at Phase 17; 99% statement floor). Also `npm run typecheck:test`, and the `packages/mcpack-oidc` commands when touching that package
4. If touching search/index/roles/session/core/wrap/build: `npm run test:coverage` — don't let statement coverage regress
5. All green → commit
6. Any red → fix before continuing

This protocol applies whether using a harness or not.

### Commit Messages
```
type(scope): description
type: fix | feat | refactor | test | docs | chore
scope: (NN-NN) for GSD plans, (phase-NN) for phase-wide commits, or a module/area name
```

### Quality Gates
1. Typecheck passes (`tsc --noEmit`)
2. Build passes (`tsc` emits dist/)
3. No test regressions; coverage does not drop below 99%
4. Scope check: only change what's assigned
5. Security: no secrets committed, no new peer/runtime deps without board approval, no leaking of restricted tools' existence via error messages (RBAC invariant)
6. Public API: any change to `src/index.ts` exports or `src/types.ts` public types is a breaking-change review point

### Rollback Protocol
1. `git stash` current changes
2. Verify clean state: `npm run typecheck && npm test`
3. Report failure
4. Do NOT retry same approach
5. Propose alternative, wait for approval

---

## Current Sprint (CTO Updates This Section)

### Sprint 5: Phase 21A (separate-user enforcement, watch mode and `_meta`) — MERGED 2026-12-23
**Priority:** P0
**Branch / PR:** `feat/21a-enforce-watch-meta`, PR #12, squash-merged as `d19371b` (PR #11, the planning, closed as carried by it). CI on `main`: 16 of 16 (run 51272283869). Plans 02–28 and fixes 1–12 merged into the phase branch; CI green on `20bd2ef` (16 of 16 jobs, the `separate-user` job included).
**Binding spec:** `.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md` (signed 2026-12-16) and `21-CONTEXT.md` (the board's answers: Q1 refused list, Q2 strict native, declared programs, Q3 layout; HTTP upstreams moved to 21B).
**Close-out (plan 29), acceptance criteria:**
- [x] Every CI job green on the phase branch, the `separate-user` job included (`20bd2ef`, 2026-12-16)
- [x] **Final 21A code** (board decisions of 2026-12-21 to 22; acceptance criteria in `21-CONTEXT.md`, "Board decisions before the final 21A code"):
  - [x] Item 25's error names the argument and the fix, in `upstream`, `mode` and `owner` (security code; the board confirms the exact text first; no verdict changes)
  - [x] SDK server and client peers stay `^2.4.0` (board, 2026-12-22, reversing `^2.6.0`; development on 2.6.0; CI's floor cell, progress test, docs)
  - [x] Startup errors hide argument text that might hold a password (21A contracts draft, Amendment 2)
  - [x] Enforce mode on WSL labelled "experimental, not verified on a real machine" (docs only; the `wsl` check stays)
- [x] Live runs (plan 28): neither WSL nor macOS is required for 2.0 (board, 2026-12-22). The macOS run was done on a GitHub-hosted Mac and failed at the gate's start; enforce mode on macOS is deferred to issue #13, since servers run Linux
- [x] Close-out items the board started on 2026-12-18 (29a, 29b; `21A-PHASE-GATE.md` section 7): the host-action `_meta` name matched on its last non-empty segment; absolute paths inside a declared upstream's options judged; the declared detail shown where an operator reads (never changing the signed startup line); the SDK findings (dropped last progress report, unsafe-integer `progressToken` hang) reproduced and drafted for the SDK; the stale `PERSISTED_LIMITS` comment; the gate file drafted with the board's question list
- [x] Comparison against `a58cc87` on GitHub's runners: no clear slowdown in 16 cells (run 51243370328; `21A-PHASE-GATE.md` section 5)
- [ ] Judged latency runs (gated and durable, Node 22.23.3, idle machine): after the merge, **before the release** (board, 2026-12-22)
- [x] Before the release: the cause of the intermittent `test/duties.test.ts` failure: the test, not MCPack (PR #15; `21A-PHASE-GATE.md` section 14)
- [ ] External reviews (board's call per PR; at most 3 rounds)
- [ ] `sameUserCheckReady` → true (after the judged latency runs pass; board's explicit OK, own commit; the macOS run is no longer a condition)
- Cost of the last day's work on this PR (2026-12-22): about $47 at API prices, a slight overestimate; earlier days not totalled
- [x] Board merged PR #12 into `main` (2026-12-23); post-ship docs (CLAUDE.md, PLAYBOOK, STATE, ROADMAP; the README was already current)
**Next after 21A:** Phase 21B, then 21C, then Phase 22.

### Sprint 6: Phases 21B (done), 21C (the freeze is left) and 21D (several tool servers behind one gate; the live run is left)
**Priority:** P0
**Decision (board, 2026-12-26):** the former 21B is split. 21B is HTTP upstreams and a separate OS user for the tool server; 21C is the response hook, sessions, cross-tool rules and the ADR-004 freeze. Both ship in 2.0.0.
**Acceptance criteria for the draft (no product code in this step):**
- [x] `21B-CONTRACTS-DRAFT.md` settles every point under Phase 21B in `ROADMAP.md`, against the code as it is, with the exact public types, refusal texts, evidence and test IDs
- [x] Threats named, each with its mitigation or its documented limit
- [x] The board's decisions in one short list: plain words, options, a recommendation (seven)
- [x] Independent review; its serious findings fixed in the draft (three reviews with 65 findings, then one re-check with 20; `21B-REVIEW-RULINGS.md`). The last corrections haven't been reviewed again
- [x] A build plan in PRs of about 1,000 lines or less, with a cost estimate (14 PRs, about $210 to $440)
- [x] The board signs the draft (2026-12-26: "sign, start", the recommendation in all seven decisions)

**Build:** 14 PRs, in the order of the draft's §10. PR 5a goes first, then 4a and 4b, which merge together. Each PR's checks and cost go in its description and here. The board allowed two agents at a time for this build, on PRs that don't depend on each other (2026-12-26); the next decision replaces that limit.

**Decision (board, 2026-12-27): work fans out for the rest of 2.0** (21B, 21C and Phase 22), to finish sooner. As many agents run at once as there is work that can go on in parallel; there is no fixed limit.
- **Order:** only work that doesn't depend on unfinished work starts. In 21B, PR 6 comes first, then 7 and 8, then 9, then 10 and 11, then 12. No 21C code before the board signs its draft.
- **The right agent for each job** (board, 2026-12-27): choose the agent and its model for the best output first, then for token cost. Opus for design, security, settlement and concurrency code, hard bugs, and QA of such code; Sonnet for building against clear checks, tests, docs and routine re-checks; Haiku for mechanical work. When two would do the job equally well, take the cheaper; when unsure, go one step up, because redoing work costs more than the difference. Each brief names the model and why.
- **Unchanged:** one agent, one job; the lead's review, the full test run, QA and CI before every merge; an estimate before each batch of agents and the actual cost at each PR; the board signs the 21C draft, gives its OK for `sameUserCheckReady` and approves the release.
- **Tests:** engineers and QA run only the tests their change needs. Full runs go one at a time on the lead's machine, because suites that judge time fail falsely beside each other.
- **Plans:** 21C and Phase 22 are split into PRs that can be built side by side wherever the design allows.
- **Expected:** about 22 to 40 running hours to a releasable 2.0, against 35 to 60 with two agents. The cost is about the same, with perhaps 10 to 20% more for updating open PRs after each merge. These are estimates; the 21C build and Phase 22 aren't planned yet.

| PR | Result | What checked it | Agents' cost |
|---|---|---|---|
| 5a (#18) | Merged 2026-12-26 | CI 16 of 16; the lead's review and full local run; Opus QA, nothing serious | $17.29 (engineer $7.07, QA $10.22) |
| 3 (#19) | About 1,330 lines, over the 1,000 aim: more than half is tests, most of the growth from QA's list | The lead's review and full local run; Opus QA, two serious findings, both fixed and re-checked once | $6.30 (engineer $1.60, QA $2.77, fixes $1.08, re-check $0.85) |
| 1 (#21) | Merged 2026-12-27; about 1,110 lines | CI 16 of 16; the lead's review and full local run; Opus QA, nothing serious | $15.63 (engineer $10.82, QA $2.70, fixes $2.11) |
| 4a (#20) and 4b (#22) | Merged together | The lead's review and full local run; one Opus QA pass over both, one serious bug found that was on `main` too (a content-key change, then a principal-key change, stopped every start), fixed in 4b and re-checked once; CI on the joined branch | $36.19 (engineers $13.88 and $10.57, QA $7.30, fixes $3.52, re-check $0.92) |
| Timing tests (#23) | Merged 2026-12-27; not one of the 14 | CI 16 of 16 after one re-run; the lead's review; Sonnet QA, one weakened test put back | $3.79 (engineer $2.71, QA $1.08) |
| Compaction after a key change (#24) | Merged 2026-12-27; not one of the 14; a fault from Phase 19 with two causes, and an operator line for a compaction that keeps failing | The lead's review and full local run; Opus QA, nothing serious from the PR | $7.64 (engineer $4.62, QA $3.02) |
| 2 (#26) | Merged 2026-12-27; about 1,150 lines | CI 16 of 16; the lead's review and full local run; Opus QA, two serious bugs (a hostile session ID froze the gate for 3 s an answer; replies to the server waited without a limit until memory ran out), both fixed and re-checked once | $19.42 (engineer $9.27, QA $3.56, fixes $2.70, re-check $3.89) |
| 5b (#25) | Merged 2026-12-27; about 800 lines | CI 16 of 16; the lead's review and full local run; Opus QA, "merge", nothing serious | $13.29 (engineer $5.72, QA $7.57) |
| CI's in-run disk allowance (#27) | Merged 2026-12-28; not one of the 14 | The lead's review; Sonnet QA, one gap (the timer missed `fsync`s after a compaction) and weak tests, all fixed; CI | $14.40 (engineer $3.48, QA $3.93, fixes $5.15 and $1.84), over the $3 to $5 estimate, which left out QA and fixes |
| A test that ran out of time in CI (#28) | Merged 2026-12-28; one test, less text and its own time limit | The lead's review; Sonnet QA, "merge", nothing serious; CI | $1.04 (engineer $0.48, QA $0.56) |
| 5c (#32) | Merged 2026-12-28. Not one of the 14: older settlement faults that QA found | The lead's review and full local run (7,698 passed; the 19 known Mac-only failures); QA; CI | $18.91 (engineer $10.86, QA $7.08, last round $0.97) |
| 6 (#35), with #36 | Merged 2026-12-28; the proxy backend over HTTPS, not switched on. #36: own-property reads for a stdio server | The lead's review; Opus QA over both; CI | $9.31 (engineer $3.40, QA $5.18, fixes $0.73) |
| 7 (#45) | Merged 2026-12-28; sessions, and stopping cleanly | The lead's review; QA, fixes; 66,600 random calls, none sent twice; CI | $17.95 (engineer $7.88, QA $4.19, fixes $5.88) |
| 8 (#44) | Merged 2026-12-28; enforce mode for a remote tool server | The lead's review; QA, one serious finding, fixed and re-checked once; CI | $32.09 (engineer $11.19, QA $3.50, fixes $6.36, joining PR 7 $7.43, re-check $3.14, last round $0.47) |
| **9** | Next: switches `transport: 'http'` on. Waits for the board's yes to the dated changes to signed text that PRs 6 to 8 propose | §10 of the draft, and "Carried" below | - |

**Costs corrected (2026-12-27):** the cost script priced Opus 5.6 and Sonnet 5.6 as older models. The figures above are recomputed at their own prices: $132.11 for the 27 agents of #18 to #27, not $202.42. The descriptions of the merged PRs still show the old figures.

**Order from here (board, 2026-12-26):** the re-check of PR 2's two fixes (done); then PR 5c and PR 6 side by side; then the 21C contracts draft (estimate about $38 in agents, signed by the board before any code), while the 21B build goes on. The board also allowed the one sentence in `CLAUDE.md` about CI's durable speed test to follow the new rule once #27 merges.

**Two more board decisions (2026-12-26, "ok on 1 and 2"):**
1. **CI's durable speed test allows for the disk as it was during the run.** Today the allowance is 2 × `fsync_p99` from an idle disk before and after the session, so the job fails on unchanged code when the runner's disk slows in between. It changes D-19-08 for the `ci` profile only; the judged run on the board's machine (`board`) keeps it. Its own PR, estimated at $3 to $5. Acceptance criteria:
   - [x] Each durable cell's limit is its ceiling (50 or 150 ms, unchanged) plus 2 × the disk's p99 during that cell's own runs.
   - [x] **Only the disk widens it.** The journal's `flushP99Ms` runs from taking the lock to releasing it, so it holds MCPack's own work too and can't be used as it is. Two tests: a delay in `fsync` alone passes; the same delay in MCPack's own code under the lock fails.
   - [x] A full run of the job fails when flushes or journal `fsync`s per call rise above a fixed limit for each cell, taken from recorded runs (0.031 flushes at 32 calls at once). A test doubles them. A run that can't be judged only reports them.
   - [x] The log has one line for each cell with every repetition's figures (today they are spread over the progress lines).
   - [x] `board` limits, verdicts and self-tests are unchanged; the self-test that stubs `fsync` still fails under `board`.
   - [x] The comments in `ci.yml` and `latency-gated.ts`, and ADR-002's item 28, say the new rule.
2. **A busy-server test before 2.0,** in Phase 22 (`ROADMAP.md`, success criterion 5), once remote tool servers work. A rough guess is $10 to $20.

**Order from here (2026-12-27, replaces the one above):**
1. A test on `main` that runs out of time on slow CI runners (`test/upstream-wire.test.ts`, HU-K2, the search for the longest session ID), in its own small PR ($1 to $3). Then #27, with `main` merged in.
2. At the same time, one agent each (about $75 to $130 with item 1): PR 5c (Opus); PR 6 (Sonnet, with Opus QA); the 21C contracts draft (Opus); the damaged last batch of a large compaction snapshot (Opus; below, "Carried from QA"); the Phase 22 plan (Opus), so that its independent parts can start early. Item 1's test fix is Sonnet's.
3. After that, each piece starts as soon as nothing blocks it.

**Started 2026-12-27 (the board: "pick up from handoff"):** the test fix (#28), the 21C contracts draft and the Phase 22 plan at once; 5c, PR 6 and the snapshot fix once #28 is on `main`.

**Merged 2026-12-28 beside the 21B build** (each: the lead's review, CI on every check, and QA where a cost for it is named):

| Work | Result | Agents' cost |
|---|---|---|
| Compaction snapshot that lost its end (#34) | It stops startup instead of passing as whole | $12.33 (engineer $7.99, QA $3.37, fixes $0.97) |
| `journal.kept` (#42) | Never deleted on a guess. The re-check found no silent loss in 5,800 random cases | $38.97 (engineer $12.61, QA $4.16, fixes $6.52, re-check $9.03, last round $3.52, fitting it to #48 $3.13) |
| Evidence numbers used again (#46) | The file sink acknowledges only records it holds, by hash | $26.02 (engineer $6.82, QA $4.49, fixes $7.13, joining #42 $5.03, re-check $2.55) |
| Every finished call's final record (#49, 22-15) | On `main` inside `3bafa5a`, whose title is #51's: #51 was stacked on it and the lead merged them in the wrong order. CI had passed on both together; #49 is closed with a note | $18.15 (engineer $12.06, QA $6.09) |
| Settlement and `destroy` tests that depended on the disk's speed (#51) | Tests only | $5.08 (engineer $4.56, joining #49 $0.52) |
| An approval that lands after a 503 (#52) | Settled as never sent, its usage given back | $6.77 (engineer $3.43, QA $3.34) |
| How a torn tail is judged (#48) | A caller's text has no part in it | $10.87 (engineer $6.76, QA $3.28, fixes $0.83) |
| Startup lines and two refusals (#43) | | $2.19 (engineer $1.21, QA $0.98) |
| Tests that failed by chance or hung (#38, #50, #53) | Tests only | $1.66, $0.58, $1.58 |

Phase 22's pieces are under Sprint 7. #27 to #53, less #30, cost $261.29 in agents. **Lesson:** never merge a stacked PR before its base, and test each PR on the `main` of that moment: #49 and #51 each passed alone and would have broken each other's types.

**The lead's rulings of 2026-12-28:** a record is a replay only if the sink holds that very record; when it can't tell, it refuses the batch, and the evidence waits in the journal. After a loss, the operator moves the whole evidence directory aside and leaves `journal.kept` where it is. A latency run that passes on a slow runner says little, because the disk's own slowness widens the limit: compare it with runs on normal runners. For #46 the durable cell at 32 callers was 11 to 20 ms with the change and 12 to 14 ms before it.

**Three pieces started on 2026-12-28, 07:00** (estimated at $20 to $38 with QA; the real cost is more than twice that, because QA found faults that took a second round):

| Work | Result | Agents' cost |
|---|---|---|
| Tests that fail by chance or on a slow runner, 22-16 (#54) | Merged; also a test that no raw plan handle is left on disk (TM-13) | $7.57 (engineer) |
| An approver's decision answered only from what is on disk (#57) | Merged. Opus QA: nothing serious; two rare wrong answers fixed (`expired` told too early; a good proof refused unasked) | $29.30 (engineer $11.29, QA $8.39, fixes $5.27 and $4.35) |
| Evidence acknowledged only when it is on disk on both sides (#56) | Merged 2026-12-29. Three QA passes on a real ext4. Two parts were redesigned: which files the sink may remove (the user decided to finish it, 2026-12-28), and the checkpoint file (a whole line is never cut) | about $84 |

**After #56, one PR: what is told outside is on disk** (being built since 2026-12-29; Opus, $10 to $18 or a little more): the agent's check-back, another copy's batch that isn't flushed yet, hold events, and commits into a journal that compaction has just replaced.
**Merged 2026-12-28 and 29** (each PR says what checked it; no human read the code):

| Work | PR | Agents' cost |
|---|---|---|
| 21B PR 9: remote tool servers over HTTPS switched on | #60 | $8.87 |
| 21B PR 10: `mcpack manifest pins --url` | #70 | $3.88 |
| 21B PR 11: the end-to-end example over HTTPS | #69 | $3.62 |
| 21C PR 1: shared types | #58 | $2.05 |
| 21C PR 2: the bounded copy, the projection, the hook's runner | #62 | $12.53 |
| 21C PR 3: the session record and `getMany` | #67 | $16.82 |
| 21C PR 4: data labels and session conditions in the rulebook | #59 | $6.44 |
| 21C PR 5: readers accept a later version's evidence phases | #61 | $17.77 |
| 22-1: security policy, contributor guide, package fields | #63 | $0.75 |
| 22-10: the threat list brought up to date | #68 | $1.89 |

**Merged from 2026-12-29 to 2026-12-30** (each PR says what checked it; no human read the code):

| Work | PR | Agents' cost |
|---|---|---|
| Evidence acknowledged only when it is on disk on both sides | #56 | $84.00 |
| 22-3: the publishing job, and the check that rebuilds each package | #64 | $26.40 |
| 22-23: an older copy steps aside for a newer version | #66 | $34.00 |
| 21C PR 6: sessions over time | #71 | $43.87 |
| 21C PR 7: an answer is on disk before anybody gets it | #72 | $21.30 |
| 21B PR 12: the tool server's own user | #73 | $35.50 |
| 21C PR 10: conformance suite 2 | #74 | $4.50 |
| Tests that fail on a slow runner (2) | #75 | $10.20 |
| 22-18: agents with their own identity | #76 | $3.30 |
| 22-4: random testing of raw input | #77 | $23.20 |
| What is told about a hold is on disk, whichever copy wrote it | #78 | $49.07 |
| 21C PR 8: the hook on direct calls | #80 | $21.80 |
| 22-4: random testing of the approver API | #81 | $18.92 |
| 22-17: strict addresses and header names for a remote tool server | #82 | $1.40 |
| 22-3: five small gaps in the release check | #83 | $0.65 |
| An approver client that is still sending gets its refusal | #84 | $1.98 |
| What is kept for a request goes with its connection | #85 | $14.24 |
| A dead letter's request is gone when its retention ends | #86 | $3.51 |
| An older version started again doesn't hold up the newer one | #87 | $18.17 |
| A dead letter can be settled after its retention and a key change | #88 | $23.76 |
| 21C PR 9: runs on approval; **sessions switched on** | #89 | $37.75 |
| Tests that fail on a slow runner (3) | #90 | $8.31 |
| No run again starts after a dead letter's retention | #91 | $2.00 |
| 21C PR 12: a speed test of answers the hook checks | #92 | $3.01 |
| 21C PR 12: sessions across copies, `docs/sessions.md` | #93 | $4.66 |
| 21C PR 12: the cross-agent part of the live test | #94 | $4.14 |
| A content-key change carries up to about 22,000 running limits (journal format 3) | #95 | $30.60 |
| 21C PR 11: the four guarantees | #96 | $45.72 |
| The speed report reaches the log whole | #97 | $1.76 |
| A clock reset starts after a content-key change | #98 | $8.47 |

Together $586.19 at API prices, the agents only (#56, #64, #66, #71 to #78, #80, #81 and #91 are rounded in their PRs).

**Merged from 2026-12-30 to 2026-12-31** (#99 to #117; each PR says what checked it; no human read the code):

| Work | PR | Agents' cost |
|---|---|---|
| Records: what had merged, clarified wording, several tool servers in 2.0 | #99 | none (the lead only) |
| Conformance suite: a sink that skips by number alone fails | #100 | $3.00 |
| 22-5: random testing of calls and plans | #101 | $14 |
| `search_tools` ranks over the caller's own tools only | #102 | $1 |
| 21D: the operator confirms tool servers MCPack starts, on the record | #103 | $14 |
| 21D: kept server IDs, no `*` in names, a strict stdio tool list | #104 | $3 |
| 21D: a call after a stdio tool server has gone is never sent; metrics for each server | #105 | $15 |
| 21D: enforce mode's limits for several servers, open refusal lists | #106 | $5 |
| 21D: a tool server's tools carry its name | #107 | $24 |
| 21D: approvals are bound to the tool servers of their own tools | #108 | $19 |
| 21D: the start says what a rulebook change blocks; a changed server's dead letters need an override | #109 | $14 |
| A held call sent again names its hold's own decision | #110 | $1.20 |
| 21D: several tool servers inside one gate | #111 | $21 |
| 21D: several tool servers and your own tools behind one gate | #112 | $26 |
| 21D: `'<id>.*'` in a role, an example with three sources | #113 | $10 |
| A result JSON can't hold is answered as invalid (build and wrap mode) | #114 | $6.20 |
| A held call without a plan is told to call again | #115 | $0.75 |
| `mcpack manifest pins` names a tool server's error without its words | #116 | $1.40 |
| A tool server that puts the session ID into a message's own `_meta` can be used | #117 | $5.49 (the PR says about $6 with the lead's part) |

Together about $184 for the agents, and about $770 with the table above (from #56). Most figures are rounded in their PRs. The gateway's design and its reviews aren't in these sums.

**Speed in CI:** the one run a PR's text names is on #99, which changes documents and one comment. Its latency job failed once: in 3 of 15 repetitions of one durable cell (G0′d, N=32) the p99s were 174 to 208 ms, in the other 12 they were 23 to 33 ms, and the estimate (18.4 ms) was within the limit (67.9 ms). It was put down to the runner's disk and run again once.

**Where it stands (2026-12-31):** 21B is complete. Of 21C, PRs 1 to 12 are merged and sessions are switched on. 21D is in `main`; what is left of it is the live run. Then comes the freeze of `docs/contracts.md` (21C PR 13), then the rest of Phase 22.

**Decisions (the user, 2026-12-30), about the product:**
- Several tool servers, and tools written in code, behind one gate (decision 3 below). The design is approved (`21D-DESIGN.md` in Phase 21's folder), with these answers:
  - A tool server's tools always carry its short name, also when there is only one server.
  - Enforce mode starts a tool server itself only after the operator confirms that it is trusted like the gate, and the confirmation is on the record.
  - 2.0 doesn't start when a tool server is down. Starting without it is promised for a later version.
  - The fix to how `search_tools` ranks is part of 2.0 (#102).
- A tool server that puts the session ID into a message's own `_meta` can be used: the key is removed and the rest is used. This changes `docs/contracts.md` §4.5 (#117).
- The live run uses Stripe and Linear.

**Decisions (the user, 2026-12-29 and 30):**
1. A run again's time limit is the earlier of the plan's expiry and the end of the dead letter's retention (#91). A replaced person key leaves a marked pseudonym on the record (#88). A mark on a session lasts 48 hours and up to one more minute (#89).
2. The content key of a busy deployment can be changed in 2.0 (#95; question 3 of the Phase 22 plan).
3. **Several tool servers behind one gate come in 2.0, not in 2.1** (Phase 21D in `ROADMAP.md`): one MCPack as the gateway for any number of MCP servers, and for tools written in code. The design comes first and the user signs it before any code. **The freeze waits for it.**
4. A hosted gateway, an admin UI and the like aren't part of 2.0; the plans no longer rule them out for good.
5. Clarified wording, each dated in the text: 21C §2.4 (two places) and §3.1, `docs/contracts.md` §3.6 and §9.2, 19-FORMAT-DRAFT §3.2, ADR-001 §4.7 item 13.
6. One more required check in the conformance suite: a sink that skips records by number alone fails (its own PR). It joins the signed list of §14.4 before the freeze.
7. When the tool server and the person key change at the same start, a waiting approval ends without an evidence record, as `docs/contracts.md` §6 says. It stays so in 2.0: nothing ran, and the start logs how many.

**The lead's rulings, for the record:** the rule "ask again" in an earlier `docs/contracts.md` §3.6 was wrong and is corrected (#93). No older released version has a journal, so 2.0's format 3 was written without the take-over step (#95). Dated notes in 21A's draft (§2.3, B-21A-34) and in `22-PLAN.md` follow from decision 2.

**Decisions (the user, 2026-12-28 and 29):**
1. GitHub's safety settings are on (private vulnerability reports, dependency alerts, secret scanning, no forced push or deletion of `main`).
2. 2.0 is published through GitHub, each release approved by the user on npm; a trial with `2.0.0-rc.1` comes first. Before it the user reserves `@llvs/mcpack-oidc` with an empty placeholder.
3. **An older copy steps aside when a newer version starts** (22-23; ADR-001 §4.7 item 13), and nothing in flight is lost: a leaving copy finishes its calls and gives its callers up to 5 s to read their answers (`docs/contracts.md` §15.1, step 9). To be reviewed again for 2.1 or the cluster work: issue #65.
4. Corrections of signed 21C text (§1.2, §2.2, §2.3, §2.4, §7.2) and two new rules (§6.3, §6.4): dated in the draft.
5. The release check rebuilds each package and compares it byte for byte (#64).

**21C** (contracts signed by the board on 2026-12-28, #30; $84 to $225): next are PR 8, then PR 9, which switches sessions on, then 11, 12 and 13; the rounds are in §11 of its draft.

**The damaged snapshot, acceptance criteria** (merged 2026-12-28 as #34, which says how each was checked; the fault is under "Carried from QA"):
- [ ] A journal whose compaction snapshot is incomplete is damage, never a clean file or a torn tail: cut at any batch boundary inside it, cut inside its last batch, one bit flipped there, or that batch overwritten with NUL bytes. Also when the record that says where the snapshot ends is itself in the lost part.
- [ ] Startup refuses with the existing refusal, changes no file, and names a cause an operator can act on. `journal.kept` isn't deleted by a start that refuses.
- [ ] Every reader agrees: startup, a running copy that catches up or reloads, `journal verify`, `restore`, `accept-truncation` and `clock-reset`. After an accepted truncation inside a snapshot, later starts work.
- [ ] No false alarm: a torn tail after a complete snapshot, single-batch snapshots, files never compacted, journals of earlier 2.0 development builds, and a crash at each step of a compaction behave as today.
- [ ] No change to the journal's format. If one turns out to be needed, the engineer stops and the board decides.

**PR 5c, acceptance criteria** (merged 2026-12-28 as #32, which says how each was checked; settlements that the disk or another copy holds up):
- [ ] A settlement that stops at `durable_timeout` and then loses to another copy is tried again until it is written, or the journal refuses it for another reason, or the gate closes. Usage is never given back or charged twice, also when the first batch lands late.
- [ ] `destroy()` waits, within its `timeoutMs`, for a settlement that is still being retried.
- [ ] A check-back never hands out a result that isn't on disk yet, so no text says that usage was given back before it was (QA of 5b, finding 1: another writer holds the lock for over 2 s; `src/gate.ts`, `src/holds/check-back.ts`).
- [ ] `settle_not_done` works on a dead letter whose usage window ended before a content-key change (today: "the hold kept changing", every time).
- [ ] RD-7: when two operators run one dead letter again at once, the second gets `stale_execution`, never `uncertain`, `request_deleted` or `request_unreadable`, and no refusal record gives a wrong reason. Likely cause: its copy reads the hold, the first run ends, and then the request is gone (`src/approvals/dead-letter.ts`, the checks before and after `runner.attempt`).
- [ ] Tests that were missing: turns not taken, `createTurns` with later callers, the wait between tries, a success starting its own flush, and an unsent result that arrives after an operator settled the same run.

**The lead's rulings on PR 5b:** both marks count on all eight executions of the largest hold, as the contract says, so a tool at its largest starts with 2 `alsoApprovedBy` roles, not 3; an approved call of a `sideEffects: 'none'` tool that gets an HTTP status keeps today's stored text, and the operator sees the status; a run marked `copy_died` and then found not sent becomes `failed` with `notSent`, without a second `hold.uncertain` event. Repeating an MCPack-named operation whose first attempt wasn't sent reads "the tool did not answer": decide it before a caller reaches it.
**The lead's rulings on PR 2:** at most 64 replies to the server's requests wait, holding at most 1 MiB of JSON together, and one over either is dropped like a reply that failed (§2.6 says only "the rest wait"; its table should say so when it is next changed); a `result` that the SDK can't take is the tool's invalid answer, and a malformed `error` is *unknown*; a notification or request that the SDK's schema refuses makes the call *unknown*; the body of a 2xx to a notification is read for at most 2 s.
**The lead's rulings on PR 1:** a TLS failure before a certificate is judged is `unreachable`; a throw in steps 1 to 4 of §2.1 is `untrusted`, and a cancel or close before sending `unreachable`; the 10 s limit has no Node code, so §2.7 prints `error`; a 200 without a usable answer carries no status. Four of §2.2's settings reach every request in one prepared TLS context (re-reading the CA list blocked the process for 3 to 12 ms a call); what is trusted is unchanged.
**The lead's rulings on PRs 4a and 4b:** the pass's hold batches stay unfenced, so one hold already waiting for the lock can still end (it only refuses an approval); a dead letter made under a plan stays `plan_expired` after going back to the old server.

**Carried from QA (2026-12-26):**
- **PR 5c** has what was listed here for PR 5b.
- **PR 6, also:** in its 2026-07-28 mode the SDK's client sends a call again by itself after `input_required`. If that second request isn't sent, the call would be marked as never sent although the server had the first. Keep the client on §2.6's two versions, with a test.
- **PR 6, from PR 2:** `UpstreamUnknownError.problem` is `'withheld'` or `'bad_session'`, for §2.7's texts; `secretHeaders` takes `{ name, scheme?, value }`; a test for the order in which waiting replies go out (`shift()` changed to `pop()` goes unnoticed). **PR 7:** the session ID is private in `UpstreamSecrets`, so `DELETE` needs a small addition there; don't set `transport.sessionId`, or the SDK skips the handshake. **PR 9:** `onWithheld()` is called once for each withheld message; if it throws, the call becomes *unknown*. At worst the four replies under way hold about 710 MiB for 2 s.
- **PR 6:** a `Map`, `Headers` or class instance given as `headers` or `secretHeaders` counts as not given, so a credential can be dropped without a word. Must be refused before PR 9. With it: own-property checks for stdio's file reads (`src/proxy.ts`: an inherited `bytes`, `reason` or `cwd` is used), and a guarded read of the entry's `id` in `src/enforce/config.ts`. Both are older than 21B and need a changed `Object.prototype` or a deliberately odd object.
- **File store:** a success's `completed` record is lost if another copy compacts the journal in the moment before it is flushed.
- **Phase 22:** after a principal-key change with the old request key not loaded, approving a waiting plan hold is refused every time. Docker Desktop shares Mac folders with containers as `fakeowner` (type 0x6a656a63), which `src/journal/fs-check.ts` doesn't refuse; locks there got stuck in T-L1.
- **Before 2.0, its own PR (serious, from Phase 19):** damage to the last batch of a multi-batch compaction snapshot is accepted. Cut at the batch boundary, `mcpack journal verify` reports no damage and the gate starts; with one bit flipped it is taken for a torn tail, and the gate starts without the keys in it. A crash can't cause it (the snapshot is flushed before the rename); disk damage or tampering can.
- **Small, open:** no test notices `>=` changed to `>` at `src/journal/compaction.ts:723`; after a clock jump, a content-key change and `clock-reset`, compaction fails until the old cap's window ends (now logged); `test/destroy.test.ts:1055` tries a busy lock once; format2's "paused while a 21A copy" failed under heavy load.
- **Phase 22, from QA of PRs 2 and 5b (2026-12-27):** a hostile HTTPS server can still hold the process for 0.45 s with a 10 MiB answer, and for 1.3 s on a busy Mac with 700,000 members directly in a result (the SDK's parser); eight such answers at once took 1.2 GiB. The SDK's parser also moves `_meta` first and drops `__proto__`. A development build older than PR 5b can't finish a dead letter whose last run was never sent.
- **For the board, no hurry:** §1.2's rules accept `https:host`, a percent-encoded host, `?github_token=` and header names with `_` for `-`. Tightening them changes signed text.

**Cost of the draft (2026-12-26, API prices):** agents $37.90: draft $7.34, Opus review $7.34, revision $11.34, re-check $11.88. The lead's sessions are extra. The revision and re-check came to $23.22, over the $14 to $21 estimate.
**Found on the way:** when more than 16 calls sharing a plan or cap fail together, only 16 get their usage back (today's code, tools without side effects). Planned as PR 5a.
**Before this sprint:** the two one-off test failures were flaws in the tests, fixed in PR #15 and PR #16 (cost of the four agents: about $10.50)

### Sprint 7: Phase 22 (hardening, docs and the 2.0.0 release) — PLANNED; THE EARLY PARTS START BESIDE 21B
**Priority:** P0
**Plan:** `.planning/phases/22-hardening-docs-and-release/22-PLAN.md`: 22 pieces of work, their acceptance criteria, what each waits for, the fuzzing, and the release in 13 steps. In this file they are 22-1 to 22-22, so as not to be taken for 21B's PRs.
**Merged 2026-12-28:** the plan (#29, $6.27); 22-2, the release rehearsal (#33, $3.77); 22-7, Docker Desktop's shared folders refused (#40, $1.55); 22-10, the threat list and its check (#37, $13.83); 22-11, the migration guide (#31, $4.35); 22-12, the embeddings adapter 1.2.0 beside 1.1.x and 2.0 (#47, $2.14; not published); 22-14, a newer journal format stops a running copy (#41, $11.02); 22-15 (#49, in the table above).
**1.1.2 is on npm since 2026-12-28** (22-13; branch `release/1.1.x`, tag `v1.1.2`; `main` records it in #39, $0.46). The user published it.
**Next (2026-12-31):** 22-5 is merged (#101). 22-8 when the machine is quiet, then 22-9. 22-6, 19, 20 and 21 after 21C and 21D.
**What checked the plan:** the lead read all of it and checked against the code and GitHub: the cited lines for the two journal faults, the filesystem list and the key limit; the repository's settings; the docs address that answers 404; and that `c0c25d3`, the base of the 1.1.x branch, is the public repository's own first commit. The two journal faults aren't reproduced yet; 22-14 and 22-15 do that first.
**Estimate:** $200 to $380, and $40 to $120 for what the fuzzing, the busy-server test and the audit find. It was made from 21B's costs before they were corrected, so it is probably high.
**For the board (section 8 of the plan), open since 2026-12-27:**
- [x] 1. Turn on GitHub's safety settings for the public repository (yes, 2026-12-28)
- [x] 2. How to publish to npm (through GitHub, each release approved by the user; 2026-12-28)
- [x] 3. Release 2.0 with the limit on changing a busy deployment's content key, or lift it first (lifted: #95, 2026-12-29)
- [x] 4. Refuse sloppy addresses and headers for remote tool servers before 2.0 (22-17; it changes §1.2 of the signed 21B text) (yes: #82, 2026-12-29)

### Sprint 4: Phase 20 (Adapter conformance and end-to-end example) — DONE (merged 2026-12-12, PR #9)
**Priority:** P0
**Goal (ROADMAP.md):** Anyone can plug in their own engine and sink and prove they behave; the whole flow is shown end to end without credentials; ADR-004 v1 is published, revised once from Phases 17–19.
**Inputs:** ROADMAP Phase 20; REQ-v2-conformance-suite, REQ-v2-e2e-example, REQ-v2-adr004-v1; `19-PHASE-GATE.md`'s "Phase 20 carry list" (items 1–30) and ADR change log (items 20–139); `18-CONTEXT.md` change log (items 1–19); STATE.md's Phase 20 bullets.
**How (board, 2026-12-11):** planned by hand in the usual `.planning/phases/20-…/` layout (RESEARCH, CONTEXT with D-20 decisions and board questions, PLAN-OUTLINE, PLAN files, PLAN-CHECK); GSD commands are not used. Run like Phase 19: plan branches merge into the phase branch without asking; stop before `main`; Slack DM for blockers and milestones; the standing stop list (destructive actions, a new dependency, a missed latency limit, a change to signed-off formats or decisions, npm publish).
**Acceptance criteria (ROADMAP success criteria):**
- [x] SC1: the reference engine, the reference file sink and the reference checkpoint store pass the conformance suite (determinism, fail-closed, record ordering, idempotent acknowledgement, buffer draining, compare-and-append with read-back).
- [x] SC2: the end-to-end example passes in CI: a plan is declared, an over-limit call is held, approved through the approver API, run by the gate exactly once (one effect at the counting upstream), returned to the agent's check-back, and the evidence chain verifies.
- [x] SC3: ADR-004 v1 is published, revised once from Phases 17–19.
**Status (2026-12-11):**
- [x] Research (branch `plan/20-planning`): conformance suite, end-to-end example, ADR-004 revision, carry-list triage (`20-RESEARCH.md`).
- [x] Draft context (D-20-01 to D-20-22, board questions Q1–Q10) and plan outline (16 plans, 5 waves): `20-CONTEXT.md`, `20-PLAN-OUTLINE.md`.
- [x] Board decides Q1–Q10 (2026-12-11, after an independent review; switched to the reviewer's position on Q4g, Q7 and Q8). `20-CONTEXT.md` "Board answers", D-20-23.
- [x] Phase branch `feat/20-conformance-e2e` opened; PLAN files for 20-02 (duty and drain fixes), 20-03 (one canonicaliser), 20-04 (checkpoint residuals) written; those three started (they need no board answer). 20-02, 20-04 and 20-03 merged into the phase branch (20-03 at 576920b: one canonicaliser, no hash changed); draft phase PR #9 opened for CI.
- [x] Contracts draft (20-01) signed off by the board on 2026-12-11, as written, after two independent review rounds (round 1: 56 findings; round 2: 22, all adopted).
- [x] PLAN files 20-05a to 20-15c written from the signed draft (21 plans after splits); QA plan check passed with fixes (`20-PLAN-CHECK.md`).
- [x] Wave 2 merged into the phase branch: 20-05a/b (conformance package, engine checks), 20-06 (ingress), 20-07a/b (identity limits, webhook floor), 20-08 (evidence order), 20-15a (ADR revisions).
- [x] Wave 3 merged: 20-09a/b (sink and store checks; SC1 met: every reference reports `ok`), 20-10 (metrics), 20-11a (`destroy()`), 20-11b (approver client), 20-12a (`manifest pins`), 20-12b (`keys init`, sink script).
- [x] Wave 4 merged: 20-13a/b (example, CI job on Linux and macOS, walkthrough; SC2 met in CI), 20-14a/b/c (quotaKey, contract move, canonical alias).
- [x] Wave 5 merged: 20-15c (evidence vocabulary, four renames), 20-15b (ADR-004 v1 in docs/contracts.md; SC3 pending the independent review); fixes 20-FIX-1 (switch evidence), 20-FIX-2 (MCPack's abort is no answer), 20-FIX-3 (a lost connection is no answer).
- [x] 20-16 close-out: follow-ups (decided, STATE.md), independent review, local gate, judged latency, phase gate, board merge approval.
- [x] Phase 20 closed (2026-12-12): squash-merged to `main` as 18b0466 (PR #9; PR #8 closed as carried by it); CI green on the PR (all 14 jobs, including `e2e-example` on Linux and macOS). The suite `@llvs/mcpack/conformance`, the credential-free example `npm run example:e2e` and ADR-004 v1 (`docs/contracts.md`) are on `main`. Judged latency: the durable cell with a plan at N=32 failed its upper bound (disk-flush stalls); the board accepted it and moved durable-path performance to a future phase.

### Sprint 3: Phase 19 (Sealed policy, shared journal and evidence) — DONE (merged 2026-12-11, PR #4)
**Priority:** P0
**Goal (ROADMAP.md):** A sealed rulebook; one durable journal shared by every copy of a deployment on one machine; evidence records, sinks and checkpoints; the durable latency budget met.
**Plan:** `.planning/phases/19-sealed-policy-shared-journal-evidence/` (19-CONTEXT.md decisions D-19-01 to D-19-46; plans 19-01 to 19-18 plus the FIX plans). Record: `19-PHASE-GATE.md`.
**Status (2026-12-11):**
- [x] All 18 plans and the fixes merged; squash-merged to `main` as b444e33 (PR #4); CLAUDE.md refreshed (PR #6).
- [x] Judged durable latency passed on the board machine (2026-12-10); the benchmark client sends no per-request abort signal (board decision, after Gemini's independent review).
- [x] Duty review: Gemini found 10 issues, the reviewers 5 more; all fixed, and both reviewers re-tested the final code: "safe to merge".
- [x] Board checkpoint: all 14 review items decided; the release guard has two switches (`enforceReady` true, `sameUserCheckReady` false until Phase 21).
- [x] CI green on `main` (all 12 jobs); the 10 M-call soak passed on `main`.

### Sprint 2: Phase 18 (Gate pipeline and declared plans) — DONE (merged 2026-12-09, PR #3)
**Priority:** P0
**Goal (ROADMAP.md):** Every `tools/call` goes through one deterministic decision pipeline; tools that need a plan run only inside an approved one; calls above the caps are held for a person and, once approved, run by the gate itself, at most once.
**Plan:** `.planning/phases/18-gate-pipeline-and-declared-plans/` (18-CONTEXT.md decisions D-18-01 to D-18-49; plans 18-01 to 18-22; rulebook draft 18-RULEBOOK-DRAFT.md). Branch `feat/18-gate-pipeline`, draft PR #3 (not for merge until 18-21 and the board).
**Status (2026-12-08):**
- [x] Plans 18-01 to 18-10 and 18-19 merged into the phase branch (pipeline, rulebook, keys, state store, plans, quotas, holds, latency harness and CI job).
- [x] Independent two-reviewer audit; review round 1 fixes R1-A and R1-B merged (18-R1-review-fixes.md).
- [x] R1-C: held-back R1-A changes and the follow-ups both batches reported (merged 2026-12-08).
- [x] Performance plan P1 merged 2026-12-08 (fixes the quota.contention refusals; 18-P1-SUMMARY.md).
- [x] Full board-method latency re-run after P1 (2026-12-08): passes the board's limits of the same day (ADR-002 decision 6: no plan 1 / 2 ms, plan 1.5 / 20 ms on the board machine; CI runner ceilings 50 / 150 ms).
- [x] Harness and CI apply those limits (both variants blocking; CI ceilings), merged 2026-12-08.
- [x] 18-11 run on approval (rule AR, ApprovalQueue, CallerStatusCheck, sealed results; D-18-42, D-18-49) merged 2026-12-08 after one review round (plan-hold cleanup).
- [x] 18-14 hold events (scoped outbox delivery, signed webhooks, `verifyHoldWebhook`) merged 2026-12-08.
- [x] 18-12 dead letters (settle done / not done, re-dispatch, dedicated override role, ProofVerifier) merged 2026-12-08 after one review round.
- [x] 18-13 approver API (own listener: Unix socket default, loopback opt-in; v0 routes and statuses; HoldView; `handle.approvals`; callerStatus, proofVerifiers, developerApprover config) merged 2026-12-08 after one review round.
- [x] 18-15 approval connector (`ApprovalConnector`, `createApproverClient`, `runApprovalConnector`, reference webhook connector, `docs/approvals.md`) and hold-event delivery in served deployments (`config.holdEvents`) merged 2026-12-08.
- [x] 18-17 opt-in MRTR hold prompt (`holdPrompt`), requestState on the gate clock with the hold's lifetime, and the CI guard against raw invisible characters, merged 2026-12-08 after one review round.
- [x] 18-16 (`mcpack-approve`): merged 2026-12-08 (verified or static token; review round 1 added verified-token support per ADR-004 decision 10).
- [x] 18-18 (stdio upstream proxy, `createMCPackProxy`): merged 2026-12-08 after one review round (own stdio transport so the upstream gets exactly PATH plus listed names, D-18-30).
- [x] 18-20 real-client run, 2026-12-09: RC-1 (Claude Code), RC-2 (Claude Desktop, `--private-socket`) and RC-3 (Claude Code, MRTR, one Accept) PASS; RC-4 WAIVED (D-18-50). Findings: fractional-ms gate clock (fixed 2026-12-09), gate clock drift on WSL2 (D-18-51: system clock + high-water mark + 5 s backward-step alarm, merged 2026-12-09), MRTR hides holds from the model (board, later), Desktop runs two server instances (Phase 19).
- [x] 18-21 close-out, 2026-12-09: judged latency PASS on all four limits (plan 1.241 / 15.372 ms, no plan 0.730 / 0.713 ms), release guard, upgrade notes and docs, phase-gate record; D-18-52 (store guard covers a risk engine). Board approved items 3–7 and the merge; PR #3 merged to `main`.
- [ ] Next: Phase 19 (sealed policy, shared journal and evidence). Planning draft on `plan/19-planning` (research, draft context with 10 board questions, 18-plan outline); CTO review, then board questions.
**Carried forward:**
- 17-20 finding: clients may skip `tools/list` (cached tool lists); nothing may depend on it being called.
- 17-20 finding: MRTR approvals are invisible to the model; MCPack's audit log, not the transcript, is the record of approvals.
- 17-20 finding: Claude Code's MRTR form needs a required boolean toggled before Accept; shape the input request so one Accept is enough.
- 17-20 finding: vague searches return nothing; consider a fallback when a search matches nothing (search backlog).
- Phase 22 (STATE.md): bump `packages/mcpack-embeddings`' peer range to 2.0 and its Node floor; CHANGELOG link definitions; migration guide notes that class-instance tools must declare an index signature (`readonly [key: string]: unknown`).
- Publishing 2.0.0 must include a GitHub release so the docs site deploys.

### Sprint 0: v2 kickoff — COMPLETE (2026-12-06) (board gate passed 2026-11-30)
**Type:** Planning + hygiene patch + spike
**Priority:** P0
**Plan:** `.planning/ROADMAP-v2-DRAFT.md`
**Harness:** GSD v2
**Latest (2026-12-06), read this first.** Sprint 0 is complete.
- **v1.1.1 is published** (`@llvs/mcpack@1.1.1`, npm `latest`, shasum `386ee1c8…`, tag `v1.1.1`, PR #4 merged). It contains:
  - the roles security fix (red team RT-06);
  - a clean `npm audit` (zod 4, lockfile refresh, blocking runtime-only audit in CI);
  - honest Stripe figures: on Stripe's current 9 tools, 46.6% hybrid and 43.8% keyword with 1 miss. The old 80.7% was measured on a 28-tool surface that no longer exists, so it can't be reproduced.
- **Board 2026-12-06:** the token-savings release gate is dropped. Savings are informational and never block a release, because MCPack v2's purpose is the security gate.
- **Merged to main:** PRs #2 to #8. Phase 17 work is on draft PR #9.
- **Local clean-up:** all extra worktrees, local branches and the 6 merged remote branches were deleted after checking they were merged. The local archive of raw test-run logs and scratch files was deleted too.
- **Phase 17 (SDK 2.x port and identity)** started 2026-12-06 and is tracked in Sprint 1 above (draft PR #9). Plan 17-01's checkpoints were met: PR #4 merged, and the SDK 2 peer change was approved 2026-12-05 (PR #7).

**Superseded by "Latest" above:** every item below is done; PR #4 merged and v1.1.1 was published 2026-12-06. **Status:** Board gate passed 2026-11-30 except the PR #2 merge. A1 open as PR #3. A3 open as draft PR #4: done apart from the audit decision, the harness rerun and the publish checkpoint. A4 open as draft PR #5 (2026-12-01): spike report, threat model and ADR-001 to ADR-004 (Proposed). QA passed it with issues. The ADRs were revised 2026-12-01 to fix every finding and now list their open decisions. On 2026-12-04 the board approved making every stored hash name its method (ADR-004 decision 9, default SHA-384, one-way switches); QA passed it after two rounds and it is pushed to PR #5. On 2026-12-05 the Claude Desktop and Cursor runs finished: both still open with the 2025-11-25 handshake (captured first message), so the D4 bar is not met; with `call_tool` the full scenario passed in both through SDK 2.x's 2025-era fallback. Board decisions the same day are listed below. A4.1 wrote them into the ADRs. QA passed it after two fix rounds, with 3 non-blocking follow-ups for Phase 17, and it is pushed to PR #5 (4508ae1). Later the same day the board decided every ADR open decision (listed below). The dead-letter design and the recorded decisions passed QA and are pushed (140c420). Ten Phase 17 follow-ups are logged in the QA reports; none block. Q8 on Cursor: 4 refusal-path passes, 6 proactive plans, 0 failures; every trial had one effect inside a plan (8e0b52a). The latency budget is accepted as per-machine (1 ms + 2 × fsync_p99 on the deployment's own storage), with a startup measurement.

**Red team (2026-12-05).** Claude round pushed (0d6446d):
- 91 scripted attacks: 60 blocked, 21 bypassed, 9 partial. Most are known prototype defects.
- 24 hostile-model runs: 0 breaches.
- 6 design gaps: G1 HIGH, same-user journal forgery; G2 split actions; G3 plans don't bind targets; G4 limit discovery; G5 raw `__proto__` invisible on stdio; G6 PH-2 test design.

Independent Gemini and Codex red teams are running on branches `redteam/gemini` and `redteam/codex` (worktrees from 140c420). All three are consolidated (98c4f7b): 54 unique issues, of which 28 are design gaps (5 HIGH), 19 prototype-only, 3 accepted residuals and 4 rejected. On 2026-12-05 the board decided all 9 decision items with the recommended options:
- RT-01: enforce mode needs a separate OS user or off-machine checkpoints, otherwise watch-only.
- RT-03: a configured stable person claim.
- RT-04: cumulative per-target thresholds.
- RT-05: plan targets, required for sensitive tools.
- RT-06: patch v1.1.x now.
- RT-08: caps secret.
- RT-10: the target is always shown in full.
- RT-13: a budget release needs a written reason and is recorded as an override.
- RT-14: rules re-checked at run time.

Q8: the board counts proactive plans, so Cursor is 10/10 under that reading and 4/10 strict, recorded both ways.

A4.2, the design fix round for all 28 gaps, passed QA after two rounds.
- Board revisit of RT-01: enforce mode **requires** a separate OS user (option (a)), and off-machine checkpoints are an optional tamper alarm only.
- Last board decisions: ADR-001 decision 9, the raw-data deadline wins; ADR-004 decision 14, the default evidence profile is `facts`, with `raw` opt-in.

**ADR-001 to ADR-004, the threat model and the spike report: ACCEPTED by the board on 2026-12-05** (249983e, pushed to PR #5). The Phase 17 follow-ups (QA LOWs, untested real-client runs) are listed in report §7. A4 is done; A5 is unblocked.

**Done 2026-12-06:** the audit options were applied and v1.1.1 was published (PR #4). The v1.1.1 roles security patch:
- 4 commits pushed to PR #4.
- 9 follow-up commits are local and in QA re-verification.
- CI audit options await the board: make the `--omit=dev` audit blocking, refresh the dev lockfile (clears 17 of 18 advisories), and approve the zod upgrade.
- Publishing waits for the board checkpoint. A2 is done: the board merged PR #2 on 2026-12-05.
**Timebox:** 10 working days from the board gate (2026-11-30) to accepted ADRs, so by 2026-12-14. A2 and the 1.1.1 npm publish run on their own schedule and don't count toward it.
**Public repo rule:** MCPack is public, including `.planning/`. Only MCPack's own code, interfaces and releases go in this repo. Before any push, the CTO runs the private-content check against a term list kept outside this repo.

#### Board gate (blocks the items marked ⛔)
- [x] OK to fold the second external review into the roadmap (2026-11-29)
- [x] OK to drop `verify-deploy.mjs` from PR #2 and fix its lockfile (2026-11-29)
- [x] Merge or close PR #2 (A2): merged 2026-12-05
- [x] OK to open the docs-only planning PR (A1) (2026-11-30)
- [x] OK to start v1.1.1 (A3) (2026-11-30)
- [x] D1–D4 and D8 approved as recommended, D4 provisional (2026-11-30; recorded in `PROJECT.md`)
- [x] D6 approved as recommended (2026-11-30)
- [x] D4 outcome (2026-12-05): bar not met (only Claude Code speaks 2026-07-28). Board chose option (a): ship v2 on SDK 2.x and keep v1.1.x available as a fallback
- [x] `call_tool` becomes part of the standard surface (2026-12-05)
- [x] D8 revisited (2026-12-05): v2 must work when a client starts several server copies (Claude Desktop starts at least two)
- [x] ADR open decisions, reviewed one by one (2026-12-05):
  - All 26 technical defaults accepted.
  - Node 22.13+ is the single minimum.
  - Run on approval is at most once. An `uncertain` run becomes a dead letter kept 7 days for any tool, with operator settle or re-dispatch and a stable idempotency key.
  - One company per deployment for now; multi-company is a future feature. Approvers are tenant-scoped.
  - Build mode first (D5).
  - v1.1.x gets 6 months of security fixes, extendable.
  - Desktop HTTP will be tested through a public deployment in the Railway project the board named.
  - The damaged-journal refusal must present both recovery options.
  - Plan-fixing hints are accepted under 4 rules: visible tools only; own plan only, with a foreign handle answered the same as an unknown one; rulebook and risk refusals stay generic; fixed text only.
  - Still open: the latency budget (per-machine framing, after the Railway and cloud research) and Q8 on a second client.
- [x] Approvals (2026-12-05): an approved hold runs on approval and the agent checks back for the result; the approval screen is built outside MCPack, which ships the approver API, hold events and a developer command-line approver

#### Tasks
| # | Task | Owner | Acceptance criteria | Timebox | Blocked by |
|---|---|---|---|---|---|
| A1 | Planning PR | CTO | Branch `planning/v2-roadmap` holds `ROADMAP-v2-DRAFT.md`, `MCP-2026-07-28-STATELESS-ASSESSMENT.md` and this sprint section. Draft PR, docs only. The private-content check finds nothing. | 0.5 day | — (done; PR #3 merged 2026-12-05) |
| A2 | Resolve PR #2 (Loom kit 1.7.12 sync) | QA → engineer → board | Done: QA report (deps, `scripts/verify-deploy.mjs`, `.gitignore`); fix pushed (`verify-deploy.mjs` and its `yaml` devDependency dropped, lockfile restored so `npm ci` passes; 234 tests pass, coverage unchanged; merging changes only `.gitignore`, `.loom/*` and the lockfile's version field). The board merged it on 2026-12-05, and the local leftovers from the sync were cleaned up. | 1 day | — (done; PR #2 merged 2026-12-05) |
| A3 ✅ | v1.1.1 hygiene patch (published to npm 2026-12-06, tag v1.1.1) | Engineer (GSD quick task) | Branch `fix/v1.1.1-hygiene`. H1: the harness uses a fresh session per query, and the reports show the **measured five-query cold-session aggregate** (86.8% is query 1 only). H2: keep the peer range `^1.0.0`; a test matrix finds the lowest SDK 1.x version that works, and it is documented. H3: GitHub Actions on PRs runs typecheck, tests, a 99% statement coverage floor and `npm audit --audit-level=high` on Node 22 (the test tooling doesn't run on Node 20), with no new secrets and no dependency on the Stripe harness. Publish 1.1.1 only after a board checkpoint. | 2 days | — |
| A4 ✅ | Phase 16 spike (ADRs accepted 2026-12-05) | Engineer (GSD spike; no milestone regeneration yet) | Each of the 11 roadmap questions is answered with evidence: a code spike, a test or a cited source. The client and plan-declaration tests run on at least 2 real clients against pass thresholds set before testing. The latency budget, including the durable writes, is measured and set. A threat model is written before ADR-003 and ADR-004. Outputs: spike report; threat model; ADR-001 session identity and state; ADR-002 SDK target, modes and latency budget; ADR-003 plan binding; ADR-004 interface contracts v0. Board accepts the ADRs. | 5 days | — (done; ADRs accepted 2026-12-05) |
| A4.1 | Write the 2026-12-05 board decisions into the ADRs | Engineer → CTO review → QA | On `spike/phase-16`, design docs only (contracts file excepted): (1) `call_tool` standard; (2) several server copies of one deployment share plans, holds, approvals, budgets and the evidence chain safely (revises the D8 single-process lock); (3) identity guarantees for 2025-era clients documented; (4) approvals: an approver API an external service can call with its own verified identity, hold events (notification only), an opaque approver attestation carried into evidence, required approver role and no self-approval by default, run-on-approval at most once with the stored request (an `uncertain` outcome is settled by an operator) and a status check for the agent; (5) threat model rows for every new surface; (6) board-run results in the spike report and ADR-002; (7) `npm run check-contracts` passes; (8) no private names. | 2 days | — |
| A5 ✅ | Phase 17 kickoff (planned 2026-12-05, PR #6 merged; execution started 2026-12-06 after PR #4 merged and the board passed the SDK 2.x dependency checkpoint) | Engineer | `/gsd-new-milestone` v2.0 regenerates `PROJECT.md`, `REQUIREMENTS.md` and `ROADMAP.md` from the accepted draft and ADRs, then Phase 17 planning starts. | — | A4 accepted |

- [x] Merges approved and done 2026-12-05: PR #2 (Loom kit sync), #3 (v2 roadmap and Sprint 0), #5 (accepted Phase 16 design and red team), #6 (v2.0 milestone and Phase 17 plan). PR #4 (v1.1.1) merged and published 2026-12-06.
- [x] Phase 17 dependency checkpoint (D-17-02) approved 2026-12-05: `@modelcontextprotocol/server ^2.4.0` required peer; `@modelcontextprotocol/node ^2.1.2` and `@modelcontextprotocol/client ^2.4.0` optional peers. The six identity defaults in 17-CONTEXT D-17-39 are accepted.
- [x] D7 (stay on TypeScript) and D9 (enforce mode refuses when evidence can't be written; watch-only records a gap) confirmed 2026-12-05.
- [x] Standing merge approval (2026-12-06): a PR whose only changed file is PLAYBOOK.md may be merged by the CTO once CI passes and the private-names check finds nothing. Every other merge to main still needs the board's approval each time.
- [x] SDK 2.x license (2026-12-06): the board accepted that `@modelcontextprotocol/server`, `node`, `client` and `core` 2.x are Apache-2.0 (the 2026-12-05 brief had said MIT). MCPack stays MIT and only declares them as peers.
- [x] v2.1 headline (2026-12-06; **moved into 2.0 by the user on 2026-12-30**, Sprint 6): support for several MCP servers behind one MCPack is the headline of v2.1, after 2.0.0 ships. That means one combined tool list, prefixes when names collide, each call routed to the right server, and role rules per server. The optional `@llvs/mcpack-gateway` package follows it. Two things in v2.0 keep this from being a breaking change:
  - Phase 18 keeps the list-shaped `upstreams: [...]` setting (already planned as REQ-v2-proxy-upstreams; one entry works in v2.0).
  - Phase 19's evidence records name the upstream server for every forwarded call, even when there is only one, so the record format doesn't change in v2.1.

#### Future features and reviews logged by the board (2026-12-05)
- Slack approval connector (after v2.0 core).
- Secure journal storage options beyond local and attached disks.
- Multi-company (cross-tenant) deployments.
- Usage review and exploit testing of the plan-fixing hints.
- Monitoring of record sizes, shortened facts and `record_too_large` refusals.
- Optional background recording for low-risk calls (only if the latency budget needs it).

#### Order
1. Board gate → A1 and A3 start immediately (A2 is already under way).
2. D1–D4 and D8 → A4. D6 → ADR-004.
3. ADRs accepted → A5.

### Sprint: v1.2 Partner Hub — SUPERSEDED by v2.0 (D1 approved 2026-11-30)
**Note (2026-11-29):** if the board approves D1, v2.0 replaces v1.2. See `ROADMAP-v2-DRAFT.md` §8 for what happens to each v1.2 phase.
**Type:** v1.2 milestone — opens for planning now that v1.1 is GA
**Priority:** P1 (no immediate gate; coordinate with board on cadence)
**PRD Status:** the v1.2 Partner Hub PRD was superseded by v2.0 (D1, 2026-11-30) and removed from the repo on 2026-12-06.
**Harness:** GSD v2
**Status:** **DEFERRED until v1.2 ADR (REQ-v12-search-engine-direction) is authored and accepted.** Phase plans cannot start until the ADR locks the keyword-leg direction (swap to inverted index / run side-by-side / keep 5-tier scorer untouched).

### 🎉 v1.1 SHIPPED — 2026-04-27
- **`@llvs/mcpack@1.1.0`** live on npm: https://www.npmjs.com/package/@llvs/mcpack/v/1.1.0
- **`@llvs/mcpack-embeddings@1.1.0`** live on npm: https://www.npmjs.com/package/@llvs/mcpack-embeddings/v/1.1.0
- **Tag:** v1.1.0 pushed to origin
- **Stripe harness:** ~~89.8% token reduction~~ *withdrawn 2026-11-30: it was measured with one shared session, so later queries were under-counted. The cold-session rerun is part of v1.1.1 (PR #4).*
- **Intent benchmark:** +37.5pp recall@5 over v1.0 keyword (+22.5pp over the ≥15pp PRD threshold)
- **Perf:** search p99 delta 3.057ms (vs 50ms budget, 16× headroom); index build 216.6ms (vs 5s budget, 23× headroom)
- **Tests:** 234/234 passing | **Coverage:** 99.78% statement
- All 7 BLOCKING gates PASS; all 11/11 verification dimensions PASS across all 5 v1.1 phases (6/7/8/9/10)
- Backward compat invariant proven byte-identical when embeddings unset

### v1.1 milestone summary (5 phases, 2026-04-26 → 2026-04-27)
| Phase | Outcome | Tests | Coverage |
|---|---|---|---|
| 6 — EmbeddingProvider Interface | type plumbing + adapter scaffold | 107→107 (Phase 6 added 5 adapter tests) | 99.56% |
| 7 — Semantic Index Build Pipeline | non-blocking startup index | 124 (+17) | 99.61% |
| 8 — Hybrid Ranking Query Path | per-query embedding + cosine + role-filter-after-rank | 187 (+63) | 99.73% |
| 9 — Tool Usage Analytics | AnalyticsStore + getAnalytics handle API | 234 (+47) | 99.78% |
| 10 — Harness, Coverage, Docs, npm Publish | v1.1 GA: harness rerun + 50-query benchmark + perf + docs + dual publish | 234 | 99.78% |

### v1.1 lessons logged (for v1.2 retro reference)
- **Plan-checker can verify literal patterns but can't catch semantic bugs at the role-filter intersection.** Phase 9 WR-01 (denialCount always 0 for non-wildcard roles) surfaced because existing summary tests only used wildcard admin.
- **Plan-checker can verify async signatures are "callable" (callers await) but can't catch BREAK on sync test assertions.** Phase 8 caught at Wave 0 empirical check.
- **First-time scoped npm publishes have ~5-15min CDN propagation lag** for unauthenticated `npm view`. Authenticated `npm install` works immediately. Skip `npm view` smoke; go straight to authenticated install.
- **2FA passkey vs TOTP friction.** macOS pushes operators toward passkey-only; npm CLI prefers TOTP for orchestrator-driven publishes. v1.2 pre-stage TOTP OR generate granular automation token.
- **Researcher's pre-flight catches** of Pitfall A (packaging gap — missing LICENSE/README from `files:` arrays) and DEC-v11-10-05 (Gate 3 needs `--exclude-dir=harness`) saved a full plan-checker iteration.

### Backlog promotion candidates (post-v1.1)
- **Phase 999.1** — CI/CD Pipeline (GitHub Actions: lint/typecheck/vitest/coverage on PRs; `npm audit` as PR gate)
- **Phase 999.2** — MCP Inspector Integration / Demo Asset (tangible value-prop demo for onboarding; 4 sub-scopes)
- **Phase 8 INFOs (3) + Phase 9 INFOs (4)** — code-quality polish from review loops; promote individually if accumulating

### Implementation Plan (v1.2 prep)
1. Author v1.2 ADR (REQ-v12-search-engine-direction) — keyword leg direction must be locked before phase planning
2. Re-evaluate v1.2 PRD §9 non-goals (WorkOS, Auth0, audit log, rate limiting, per-project scoping, token expiry/refresh) — board decides in vs slip-to-v1.3
3. `/gsd-review-backlog` to triage Phase 999.x candidates against v1.2 sprint capacity
4. `/gsd-discuss-phase 11` once ADR + non-goals decisions land
5. v1.2 phases 11-15 follow same pattern as v1.1: discuss → plan → execute → verify

### Old Phase 10 sprint notes (preserved below for retro reference) ↓

### Board Locks (still active across all v1.1 phases)
- **v1.1 = Search & Observability** (PRD B): semantic search via `EmbeddingProvider` hook + `getAnalytics()` API. Adapter package `@llvs/mcpack-embeddings`.
- **v1.2 = Partner Hub** (PRD A): multi-source, dynamic role resolution, Google OAuth, HTTP/SSE transport. **Deferred** — locked at the planning artifact level; do not start until v1.1 ships.
- **Embedding library:** `@huggingface/transformers ^4.0.0` (DEC-v11-03 clerical-correction; `@xenova/transformers` was renamed and frozen).
- **Core stays zero-dep** through both milestones — non-negotiable. Three [BLOCKING] gates enforce this on every phase.

### What's Done in v1.1 So Far
- ✅ **Phase 6 — EmbeddingProvider Interface + Adapter Scaffold** (2026-04-26): types + version bump 1.0.0→1.1.0 + sibling package `@llvs/mcpack-embeddings`. 11/11 verification dimensions PASS.
- ✅ **Phase 7 — Semantic Index Build Pipeline** (2026-04-26): non-blocking startup index build, `isIndexReady()`, RBAC-safe failure path. 11/11 verification dimensions PASS, 124/124 tests, 99.61% coverage.
- ✅ **Phase 8 — Hybrid Ranking Query Path** (2026-04-27): per-query embedding + cosine similarity + hybrid scoring (0.7·sem + 0.3·kw) + role-filter-after-rank pivot + `hasVectors()` helper. 11/11 verification dimensions PASS, 187/187 tests, 99.73% coverage. Code review surfaced 1 BLOCKER (CR-01 — Infinity-clamp bug in v1.0 keyword-fallback path); auto-fix loop resolved with 13 net new regression tests.
- ✅ **Phase 9 — Tool Usage Analytics** (2026-04-27): `AnalyticsStore` (in-memory bounded), 4 event types (search/call/denial/miss), `handle.getAnalytics()` (NEVER over MCP wire — Gate 5 architectural ban), role-scoped privacy via event exclusion (reusing `isToolAllowed`), process-lifetime dead-tool detection per role. 11/11 verification dimensions PASS, 234/234 tests, 99.78% coverage. Code review surfaced 2 semantic warnings (WR-01: `denialCount` always 0 for non-wildcard roles; WR-02: `call` events emitted on `isError` returns) + 4 minor; auto-fix loop resolved with 5 net new regression tests.

### Open Code Review Items (carry forward to Phase 8)
- **WR-01** — `isIndexReady()` returns `true` for empty-tools no-op path. Phase 8's hybrid router must not treat `isIndexReady() === true` as "vectors are present" — gate on `semanticIndex.size > 0` instead, or refactor to an `indexBuildState` enum during Phase 8 planning.
- **WR-02** — No regression test asserts the unhandled-rejection invariant (removing the `.catch` in `core.ts:74-80` would silently pass current suite). Add an `unhandledRejection` listener test in Phase 8 or as a tiny standalone fix.
- **WR-03** — RBAC "no tool names in warn" test is fixture-name-coupled; tighten to assert locked warn format directly + iterate actual fixture names.

### Open Code Review Items (advisory, deferred to v1.1 polish or v1.2)
Phase 8 fix-loop closed all critical+warnings; 3 INFOs deferred:
- **08 IN-01** — keyword fallback called from two sites in `core.ts`; could be centralized to a single helper.
- **08 IN-02** — `scoreAndRank` and `keywordScoreForEntry` duplicate the 5-tier loop; extract into a shared helper.
- **08 IN-03** — P9 RBAC test passes by construction; the truly adversarial provider-error-contains-tool-names case isn't tested.

Phase 9 fix-loop closed all 6 warnings; 4 INFOs deferred:
- **09 IN-01** — `maxEvents = 10000` is a magic constant; consider a named export or config field.
- **09 IN-02** — `record()` JSDoc says "O(1)" but is amortized due to `Array.shift` eviction; doc inaccuracy (perf out of v1 scope).
- **09 IN-03** — denial emission duplicated between `wrap.ts` and `build.ts`; could share a helper.
- **09 IN-04** — `public readonly analytics` field surface on internal `MCPackEngine` class — visible in TS shape even though class isn't exported.

Promote any of these to Phase 999.x backlog if they accumulate weight before v1.1 ships.

### Phase 10 Locked Decisions (from /gsd-discuss-phase 10)
- **DEC-v11-10-01** — 50-query intent benchmark = Stripe-derived (28 real Stripe tools + 50 hand-authored queries: 10 easy / 20 paraphrased / 10 abbreviation / 10 typo-or-partial; recall@5 metric; ≥15% improvement target)
- **DEC-v11-10-02** — 3 plans (Measurement / Docs / Publish); only Plan 10-03 board-gated
- **DEC-v11-10-03** — Docs minimal deltas + CHANGELOG (NO full restructure — defer to v1.2)
- **DEC-v11-10-04** — Direct publish to `latest` tag, no RC/beta dance
- **DEC-v11-10-05** — Gate 3 REVISED for Phase 10 with `--exclude-dir=harness` (researcher caught: harness must import adapter for measurement; src/ + non-harness test/ stay isolated)

### Active Sprint — Phase 10 plans authored + verified
- **10-01 (Wave 1)** — Harness + Benchmark + Perf Measurement (autonomous): Stripe rerun with hybrid ON; 50-query intent benchmark; real-MiniLM perf measurement; release report. 3 tasks; 7 files (4 NEW under `test/harness/`).
- **10-02 (Wave 2)** — Docs Update (autonomous, depends on 10-01): README v1.1 quick-start, CHANGELOG.md NEW, docs/semantic-search.md NEW, docs/analytics.md NEW, adapter README. 2 tasks; 5 files.
- **10-03 (Wave 3)** — Pre-Publish + BOARD CHECKPOINT + Sequential Publish (**autonomous: false**, depends on 10-01 + 10-02): packaging fix (LICENSE + files: arrays) → 11-check pre-publish checklist → BOARD APPROVAL CHECKPOINT → root publish → adapter publish → Gate 7 registry smoke test → git tag v1.1.0 → state close. 7 tasks; 6 files.
- **Plan-checker:** iter 1 VERIFICATION PASSED — all 11 dimensions clean on first pass.
- **Researcher caught two pre-execution gaps:** (a) Pitfall A — root + adapter `npm pack --dry-run` missing LICENSE/README; Plan 10-03 Task 1 fixes BEFORE publish; (b) Pitfall B/DEC-v11-10-05 — Gate 3 grep needed `--exclude-dir=harness` to allow harness adapter imports.
- **7 BLOCKING gates encoded:** 5 carry-forward (zero-deps, public-API additive, Gate 3 REVISED, baseline tests byte-identical, wire-protocol exposure ban) + Gate 6 (PRD numerical targets, sub-checks 6a/6b/6c/6d) + Gate 7 (registry resolution proof).

### Acceptance Criteria (Phase 10 execution — v1.1 GA)
- [ ] All 3 phase REQ-IDs delivered (`test-coverage-floor`, `perf-budget`, `tools-list-no-regression`)
- [ ] Stripe harness ≥80.7% token reduction with hybrid ON (Gate 6a)
- [ ] 50-query intent benchmark ≥15% recall@5 improvement over v1.0 (Gate 6b)
- [ ] search_tools p99 within 50ms of v1.0 baseline with local MiniLM (Gate 6c)
- [ ] Index build ≤5s for 50-tool MiniLM (Gate 6d)
- [ ] All 7 BLOCKING gates pass against `d732eaa` baseline
- [ ] `npm run typecheck && npm run build && npm test` all green; **234+ tests passing, ≥99.73% coverage** (already exceeded; preserve)
- [ ] Phase 10 makes ZERO source/test changes (Gates 2/4 — only NEW files in `test/harness/` and docs)
- [ ] `package.json files:` arrays include LICENSE + README in BOTH packages
- [ ] Adapter has LICENSE file (currently missing — Plan 10-03 Task 1 fixes)
- [ ] **BOARD APPROVAL** received before `npm publish` (governance gate; checkpoint cannot auto-approve under `_auto_chain_active`)
- [ ] `@llvs/mcpack@1.1.0` published to `latest` (root first)
- [ ] `@llvs/mcpack-embeddings@1.1.0` published to `latest` (adapter second)
- [ ] Gate 7: fresh `npm install` in temp dir + 5-line smoke test resolves both packages, instantiates engine with MiniLM, runs `search_tools` + `getAnalytics` without error
- [ ] Git tag `v1.1.0` pushed to remote
- [ ] Both publish commands use `--access public` (Pitfall E)

### Implementation Plan
1. `/gsd-execute-phase 10` — Wave 1 (10-01) measurement, then Wave 2 (10-02) docs, then Wave 3 (10-03) which **PAUSES at BOARD CHECKPOINT** before publish
2. Board responds with `approved` (or rejection rationale) at the checkpoint
3. Plan 10-03 resumes: sequential publish → smoke test → git tag → STATE close
4. After Phase 10 ships → **v1.1 milestone CLOSED** → v1.2 (Partner Hub) opens for planning

### Open Questions surfaced AT board checkpoint (RESEARCH §"Open Questions")
- **OQ-10-07** — Whether the board executes publish directly OR delegates with OTP token
- **OQ-10-08** — Confirm `npm publish --access public` flag for first-time scoped publish of adapter

### Old "Next Sprint" notes (now active above) ↓
- **Goal:** Harness verification + coverage gate + docs update + npm publish for `@llvs/mcpack@1.1.0` and `@llvs/mcpack-embeddings@1.1.0`. This is the v1.1 GA cut.
- **Requirements:** REQ-v11-test-coverage-floor + harness/benchmark success criteria from PRD §"Success Criteria — v1.1"
- **Provisional success criteria (from PRD):**
  - ≥120 tests / ≥99% coverage (currently 234 / 99.78% — already exceeded)
  - Stripe MCP harness: ≥80.7% token reduction with hybrid ranking (v1.0 baseline)
  - 50-query intent benchmark: ≥15% recall improvement over v1.0 keyword-only
  - Docs site (MkDocs Material) updated with v1.1 features
  - `npm publish @llvs/mcpack@1.1.0` AND `@llvs/mcpack-embeddings@1.1.0`
- **Open questions to resolve in discuss-phase:**
  - **OQ4** — 50-query intent benchmark source (Stripe / synthetic / community-curated)
  - **Phase 6 OQ** — adapter package `@llvs/mcpack-embeddings@^1.1.0` couldn't resolve from registry during Phase 6 dev (used `npm link`); Phase 10 publish resolves it. Order matters: publish core first, then publish adapter.
- **Pre-plan asks for the engineer/researcher:**
  1. Run the existing Stripe harness against v1.1 and measure token reduction with embeddings ON vs OFF — confirm ≥80.7%.
  2. Author/source the 50-query intent benchmark; measure recall@5 for v1.0 keyword vs v1.1 hybrid.
  3. Docs deltas: new `EmbeddingProvider` section, hybrid ranking explainer, `getAnalytics()` API reference, adapter package README.
  4. Pre-publish checklist: version bump verification, package.json `files:` audit, README sync, CHANGELOG, license headers, `npm pack --dry-run` review.
  5. Board approval gate: npm publish is a board-locked operation per governance.md.

### Provisional Phase 10 acceptance criteria (locked during plan-phase)
- [ ] Coverage gate met: ≥120 tests / ≥99% statement (already passing — 234 / 99.78%)
- [ ] Stripe harness produces ≥80.7% token reduction report
- [ ] 50-query intent benchmark passes recall threshold
- [ ] Docs site updated and deployed
- [ ] `@llvs/mcpack@1.1.0` published to npm registry (board-approved)
- [ ] `@llvs/mcpack-embeddings@1.1.0` published to npm registry (board-approved)
- [ ] Adapter package's `peerDependencies: @llvs/mcpack@^1.1.0` resolves cleanly from registry post-publish
- [ ] All 5 BLOCKING gates pass against post-Phase-9 baseline
- [ ] No regression on the 234-test baseline

### Implementation Plan
1. `/gsd-discuss-phase 10` — lock OQ4 + benchmark source + docs scope + publish ordering
2. `/gsd-plan-phase 10` — author plans + plan-checker verification cycle
3. `/gsd-execute-phase 10` — wave-based execution (harness measurement, benchmark, docs, publish)
4. **Board approval required before `npm publish`** (governance.md — billing/publish gates)
5. After Phase 10 ships → v1.1 milestone closed; v1.2 (Partner Hub) opens for planning

---

## Recent Sprints (Log)

### Phase 17 — SDK 2.x port and identity foundation ✓ (2026-12-07)
- **Outcome:** 23/23 plans. SDK 2.x port (wrap mode as in-process proxy, shared assembly, `search_tools` + `call_tool` surface), verified identity and role mapping, `packages/mcpack-oidc`. Gate record in `17-PHASE-GATE.md` (2,178 root tests, 99.9% statements; oidc 416 tests, 100%; latency PASS).
- **Merged:** PR #1 to `main` on 2026-12-07 as `dfae37b`; CI green on all 8 jobs. Not yet released to npm.

### Phase 9 — Tool Usage Analytics ✓ (2026-04-27)
- **Type:** v1.1 milestone phase 4 of 5
- **Outcome:** `AnalyticsStore` (sibling module mirroring `session.ts`/`hybrid-scoring.ts`) captures 4 event types (search/call/denial/miss) into in-memory bounded retention (`maxEvents: 10000` default, `Array.shift` eviction). `MCPackEngine.analytics` field; `MCPackHandle.getAnalytics(options?)` REQUIRED method (NEVER over MCP wire — Gate 5 architectural ban). Role-scoped privacy via event exclusion using Phase 8's `isToolAllowed` helper. Process-lifetime dead-tool detection per role.
- **Engineer:** delivered 14 commits across 2 waves + fix loop (09-01 W1: 5 commits 396c298/92d9554/4c4a95a/254c380/24787e9; 09-02 W2: 7 commits 15341dc/5383f42/26c2884/9f207f1/4a340da/fe617ff/bb7a641 + 2 merges; fix loop: 6 commits f6753b8/98f50ec/a08f0b9/64db82d/db05308/089b3b8)
- **Plans:** 09-01 (AnalyticsStore module + 20 unit tests), 09-02 (engine event emission at 4 sites + handle API + 22 integration tests with Pr1-Pr6 + Step Z 4-site WR-03 + Wave 0 BLOCKING empirical check)
- **Result:** 234/234 tests pass (187 baseline + 47 new = 23 unit + 24 integration) | **99.78% statement coverage** (up from Phase 8's 99.73%; `analytics-store.ts`/`build.ts`/`core.ts` all 100%) | All 5 [BLOCKING] gates pass against `0a1759f` (incl. NEW Gate 5: wire-protocol exposure ban) | 11/11 verification dimensions PASS | All 6 privacy invariants Pr1-Pr6 verified behaviorally (Pr5 in BOTH wrap and build modes asserting `tools/call getAnalytics → "Unknown tool"`) | Step Z: 10 occurrences of `tools.map((t) => t.name)` (250% over the ≥4 floor)
- **Code review:** 0 critical, 6 warnings, 4 info. Auto-fix loop closed all 6 warnings (5/5 in scope + 1 doc-only).
  - **WR-01 (semantic bug):** `summary.byRole[role].denialCount` was always 0 for non-wildcard roles because the role-tool-allowlist filter excluded denials by definition (denials are emitted BECAUSE the tool is not in the allowed set). Fix: count denials on `event.role === role` match (denials authored by this role) — separate semantic from privacy-filter event-array. +1 regression test that would have caught it.
  - **WR-02:** `call` events emitted on `{ isError: true }` returns from handlers — broke "success path only" promise. MCP convention is clean-error returns, not throws. Fix: `wrap.ts`/`build.ts` skip `call` emission + `markToolLoaded` when `result.isError === true`. +2 regression tests.
  - **WR-03:** Snapshot reference aliasing on `search.tools[]` — `record()` now copies the array. +1 test.
  - **WR-04:** Empty-string `byRole[""]` exposure — excluded from `summary.byRole` keys. +1 test.
  - **WR-05:** `clear()` JSDoc/visibility mismatch — added `@internal` JSDoc tag; kept public.
  - **WR-06:** Unbounded query/tool-name lengths in retention — documented as v1.2 concern (out of scope).
- **2 executor deviations during 09-01 (auto-fixed, documented):**
  1. Test fixture `topTools[5]` expectation conflicted with locked DEC-v11-09-02 (admin's calls visible to reader's role-scoped query because reader's allowed set covers tool1/tool2). Switched to `ghost` role with zero visible tools — the locked semantic was correct; the test was wrong.
  2. Wave 2 executor renamed worktree branch to `phase-09-02-execute` for clarity (instead of the original `worktree-agent-...`); orchestrator merged it cleanly via the renamed branch.
- **Lesson:** Phase 8 lesson reaffirmed — "plan-checker can verify literal patterns but can't catch semantic bugs at the role-filter intersection." WR-01 surfaced because the existing summary tests only used wildcard admin; non-wildcard role coverage was a gap. Future plans involving role-scoped aggregations should require explicit non-wildcard test coverage as an acceptance criterion.

### Phase 8 — Hybrid Ranking Query Path ✓ (2026-04-27)
- **Type:** v1.1 milestone phase 3 of 5
- **Outcome:** Per-query embedding + cosine similarity + hybrid scoring (0.7·sem + 0.3·kw default) + role-filter-after-rank pivot. `MCPackEngine.hasVectors()` helper added; `isIndexReady()` API unchanged. `handleSearchTools` returns `ToolCallResult | Promise<ToolCallResult>` (sync on no-vectors path to preserve Gate 4 byte-identicality; Promise on hybrid path).
- **Engineer:** delivered 11 commits across 2 waves + 1 fix loop (08-01: 4 commits 83e8225/2ecf6f8/9363a06/5daea4e; 08-02: 3 commits c963cc5/4bf8a5e/a6c570b + 1 merge 059aaf4; fix loop: 4 commits 4566261/072af42/f144588/8f5361e)
- **Plans:** 08-01 (scoring kernel + 25 unit tests, including 1 deviation coverage test), 08-02 (engine integration + 25 integration tests, Wave 0 BLOCKING empirical check passed)
- **Result:** 187/187 tests pass (124 baseline + 63 new = 32 in `hybrid-scoring.test.ts` + 31 in `hybrid-ranking.test.ts`) | **99.73% statement coverage** (up from 99.61% Phase 7 baseline; `core.ts`/`hybrid-scoring.ts`/`search.ts` all 100%) | All 4 [BLOCKING] gates pass against `cd1fc52` (zero-deps, public-API additive, adapter-isolation, baseline tests byte-identical) | 11/11 verification dimensions PASS | Wave 0 empirical check passed (149 tests against unified rank-then-filter on disposable spike) | RBAC invariants proved across 14 RBAC sites using rename-safe `tools.map(t => t.name)` pattern
- **Code review:** 1 BLOCKER + 4 WARN + 3 INFO. Auto-fix loop closed all critical+warnings (5/5).
  - **CR-01 (BLOCKER):** `scoreAndRank(query, this.index, Infinity)` was clamped to MAX_LIMIT=10 — broke role-filter-after-rank for >10-tool servers where top-10 keyword matches are role-blocked. Fix: Infinity sentinel honored in `scoreAndRank` (preserves Gate 4 byte-identicality with `test/search.test.ts`'s `limit=20` clamp). +2 regression tests with ≥11-tool fixture.
  - **WR-01:** Cosine dimension mismatch propagated rejection → fixed with per-tool try/catch returning 0 (silent fall-through to keyword via min-max). +2 tests.
  - **WR-02:** `combineHybrid` didn't validate weights → fixed with two-layer defense (canonical contract + ergonomic boundary). +9 tests.
  - **WR-03:** Added `// LOCKED: per DEC-v11-08-02` comment above `score > 0` filter (algorithmic change would need board-approved DEC update).
  - **WR-04:** Auto-resolved by CR-01.
- **3 executor deviations (all auto-fixed, documented):**
  1. Plan's pure async signature broke 11 baseline tests (sync callers). Pivoted to union return type — sync on no-vectors, Promise on hybrid. Plan-checker missed this even with the wrap.ts/build.ts grep.
  2. Single-tool fixture in session-invariants test degenerated min-max (per DEC-v11-08-02 single-element returns [0]); fixed with 2-tool fixture.
  3. Coverage dipped to 99.45% from new defensive guards; added 4 white-box tests → 99.72% pre-fix-loop, 99.73% post.
- **Lesson:** Plan-checker can verify async signature is "callable" (callers await) but can't catch BREAK on sync test assertions. Future async-introduction phases need an explicit "all baseline tests pass with new signature" empirical check at planning time, not just plan-checker grep verification. Wave 0 caught this implicitly via test re-run, but at execution time. Cheaper to catch in plan-phase.

### Phase 7 — Semantic Index Build Pipeline ✓ (2026-04-26)
- **Type:** v1.1 milestone phase 2 of 5
- **Outcome:** Non-blocking startup semantic-index build wired into `MCPackEngine`. Constructor returns synchronously; `tools/list` byte-identical to v1.0 when query path unchanged.
- **Engineer:** delivered 5 commits across 2 waves (972ad77, 61b5aea, f2df1f7 → Wave 1; 6d4f208, 2c9a249 → Wave 2)
- **Plans:** 07-01 (engine pipeline + helper file), 07-02 (17-test suite across 7 describe groups)
- **Result:** 124/124 tests pass (107 baseline + 17 new) | **99.61% statement coverage** (up from 99.56% Phase 6 baseline; `core.ts` and `semantic-index-builder.ts` both 100%) | All 4 [BLOCKING] gates pass against `bec3f6f` (zero-dep, public-API additive, adapter-isolation, baseline tests byte-identical) | 11/11 verification dimensions PASS | RBAC invariant proved via Pitfall 7 negative-control test (zero new `console.warn` during build-pending) | Build-failure path emits exactly one warn matching `^MCPack: semantic index build failed: ` with no tool names leaked
- **Notable observations:**
  - Wave 2 executor committed directly to `main` from inside its worktree rather than to the worktree branch — irregular but the commits landed correctly with no conflicts; cleanup needed only the stale branch
  - Wave 1 executor had to rewrite its own JSDoc to avoid tripping the plan's adapter-literals grep (clerical fix, behavior unchanged) — same pattern as Phase 6's adapter-isolation gate
- **Code review:** 0 critical, 3 warnings, 5 info — all carry forward to Phase 8 as guardrails (see Open Code Review Items above)
- **Lesson:** When orchestrator-owned files (STATE.md, ROADMAP.md) need to be re-protected during worktree merge, the snapshot-restore-amend dance works but adds noise to history; consider whether the orchestrator can write tracking updates AFTER all worktree merges land in a single commit instead of per-wave.

### Phase 6 — EmbeddingProvider Interface + Adapter Scaffold ✓ (2026-04-26)
- **Type:** v1.1 milestone phase 1 of 5
- **Outcome:** Type-only plumbing + new sibling package `@llvs/mcpack-embeddings` scaffolded
- **Engineer:** delivered 6 commits (e10e25c → 9571d8b)
- **Plans:** 06-01 (core types + version bump 1.0.0→1.1.0), 06-02 (adapter package + MiniLM via @huggingface/transformers ^4.0.0)
- **Result:** 107/107 root tests pass + 5 adapter tests pass | 99.56% statement coverage (v1.0 baseline preserved) | All 3 [BLOCKING] gates pass (zero-deps, public-API additive-only, adapter-isolation) | 11/11 verification dimensions PASS
- **Notable deviation:** `npm install` in adapter couldn't resolve `@llvs/mcpack@^1.1.0` from registry (not yet published) — used `npm link` per plan's documented fallback. Phase 10 publish resolves it.
- **Lesson:** Pre-Phase-6 PRD ingest carried forward a stale `@xenova/transformers` reference (frozen since May 2024). Researcher caught it before plan execution; corrected to `@huggingface/transformers ^4.0.0` via DEC-v11-03 clerical-correction. Future PRD ingests should `npm view <pkg>` for active maintenance status before locking dep names.

### DEPS-1 — Dependabot vuln cleanup ✓ (2026-04-25)
- **Type:** chore (security)
- **Outcome:** All 6 transitive CVEs resolved via `npm audit fix` (no `--force`)
- **Engineer:** delivered commit `08d6bfa`
- **Result:** `npm audit` → 0 vulns | 100/100 tests pass | 99.56% statement coverage (baseline match) | `package.json` unchanged | 256 lines of `package-lock.json` churn, net -6
- **Lesson:** Phase 999.1 (CI/CD) should add `npm audit` as a PR gate to catch these at submit time, not via post-push Dependabot

### Harness Integration
Harness active: **GSD v2**. Drive work via `/gsd-new-milestone` → `/gsd-plan-phase` → `/gsd-execute-phase`. The Current Sprint section above feeds the harness as the high-level spec; GSD artifacts in `.planning/phases/<phase>/` are the detailed contract.
