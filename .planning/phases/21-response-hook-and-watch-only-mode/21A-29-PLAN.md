---
phase: 21-response-hook-and-watch-only-mode
plan: 29
type: execute
wave: 5
depends_on: ["21A-24b", "21A-25", "21A-26", "21A-27a", "21A-27b", "21A-27c", "21A-28"]
files_modified:
  - .planning/phases/21-response-hook-and-watch-only-mode/21A-PHASE-GATE.md
  - .planning/STATE.md
  - .planning/ROADMAP.md
  - .planning/REQUIREMENTS.md
  - CLAUDE.md
  - package.json
  - scripts/release-guard.mjs
  - test/release-guard.test.ts
  - docs/enforce-mode.md
autonomous: false
board_checkpoint: "BOARD STOPS: (1) a judged latency run that misses a limit (the runs themselves are unconditional); (2) a review finding that would change a signed contract or decision; (3) the merge of the phase PR into main; (4) `sameUserCheckReady` -> true, only on the board's explicit OK after Q14's evidence, in its own commit. Review findings that need no contract change are fixed or logged by the CTO (D-21-21, at most three rounds) and are not a stop."
requirements:
  - REQ-v2-watch-mode
  - R-34
  - FU-14
  - FU-15
must_haves:
  truths:
    - "The full gate passes on the phase branch's head: build, typecheck, typecheck:test, `test:coverage` (99% statements), `check:invisible`, `test:multi`, the `ph2-timing` command, the latency quick cells (gated and durable), `rc18` and `rc19` self-checks, `rc21a` self-check, `npm run example:e2e` and every fault, `cmp README.md docs/docs.md`, and the private-terms grep over the whole diff against main; every CI job is green on the PR (including `separate-user`), each job's own command run locally (`journal-multi`, `journal-macos` on the board's Mac if available, `latency`, `e2e-example` with all 11 faults, `npm audit`, zero runtime dependencies)"
    - "The MRTR and MCP-tasks drafts and the SDK release are checked once more at close-out, with the result in the gate file (D-21-23's start-of-phase check is done; 21A-21b's SDK facts are checked in that plan)"
    - "Independent reviews (D-21-21) of the contracts implementation: a Gemini review in an isolated clone, plus a fresh-Claude pass on the separate-user check and the `_meta` rules; findings fixed or logged by the CTO with a decision; the review scope is the whole diff against main, in this order: Gemini in an isolated clone, then a fresh Claude pass"
    - "Judged latency (N9) is not conditional: the close-out runs the judged gated run (`npx tsx test/harness/latency-v2.ts --gated --reps 15 --limits board`, Node 22.23.3, idle machine) and the judged durable run (`--durable --reps 15 --limits board`); a miss stops for the board; the durable cell that failed in Phase 20 (with a plan, N=32: upper bound 39.2 ms against a 32.12 ms limit) is reported against Phase 20's and Phase 19's figures and a repeat failure is a stop; all figures are in the gate file"
    - "`sameUserCheckReady` is flipped to `true` only on the board's explicit OK, in a commit that changes nothing else; until then the release guard blocks publishing and the gate file says so"
---
<objective>
Phase 21A's close-out: the gate, the reviews, the judged-latency decision, the phase gate file and the docs of record (D-21-21, D-21-23, N9; Q14). The merge into `main` stops for the board.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-29): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-29-closeout` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
Phase 20's `20-PHASE-GATE.md` (the shape), `.planning/STATE.md` and `ROADMAP.md` (21A rows), `CLAUDE.md` ("What This Is", "Known Issues"), `scripts/release-guard.mjs` and `test/release-guard.test.ts:188-196`, the memory notes `feedback_mirror_ci_in_merge_gates.md`, `feedback_independent_ai_reviews.md`, `project_latency_runs.md`, `feedback_check_ci_after_push.md`.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Gate, checks and reviews</name>
  <files>.planning/phases/21-response-hook-and-watch-only-mode/21A-PHASE-GATE.md</files>
  <read_first>
    - `20-PHASE-GATE.md`; the CI file's job list (mirror every job's command locally, not only the tests)
  </read_first>
  <action>
    Run the gate as the must_haves list it, paste each command's last lines into the gate file. Re-check MRTR and MCP tasks. Prepare the review packages (the diff against main, `21A-CONTRACTS-DRAFT.md`, the question list); the CTO sends them (the board's Gemini route needs an isolated clone; Codex is blocked). Record each finding with a decision. Quick latency cells: record each cell's margin to its limit (collected from the plans' summaries), then run the judged gated and durable runs unconditionally; a miss stops for the board. Apply the findings of 21A-28 (WSL and macOS) to `docs/enforce-mode.md` (plan check M22).
  </action>
  <verify>
    <automated>npm run build && npm run typecheck && npm run typecheck:test && npm run test:coverage && npm run check:invisible && npm run test:multi && cmp README.md docs/docs.md</automated>
  </verify>
  <acceptance_criteria>
    - Every command in the must_haves has its output in the gate file; every CI job on the PR is green (record the run URL).
    - The private-terms grep over `git diff main...HEAD` is 0.
  </acceptance_criteria>
  <done>The gate file shows the phase green and what's open for the board.</done>
</task>

<task type="checkpoint:decision" gate="blocking">
  <decision>Judged-latency misses, if any; review findings that would change a signed contract, if any; `sameUserCheckReady`.</decision>
  <context>The gate file lists the judged figures, the review findings and Q14's three items: the CI job green, the board's WSL and macOS runs, and the review.</context>
  <options>
    <option id="flip"><name>Flip `sameUserCheckReady`</name><pros>Releases stop being blocked by this switch</pros><cons>Irreversible in effect once 21B ships and 2.0 is published</cons></option>
    <option id="hold"><name>Leave it false</name><pros>The guard stays on until 21B</pros><cons>Nothing else</cons></option>
  </options>
  <resume-signal>The board's explicit word for each of the three.</resume-signal>
</task>

<task type="auto">
  <name>Task 2: Records of the phase</name>
  <files>.planning/STATE.md, .planning/ROADMAP.md, .planning/REQUIREMENTS.md, CLAUDE.md, package.json</files>
  <read_first>
    - Phase 20's close-out commits for what a phase's records change
  </read_first>
  <action>
    Update STATE.md (21A done, 21B next, the carry list: what 21A deferred), ROADMAP.md (21A's row and criteria status), REQUIREMENTS.md (the IDs 21A closes), and CLAUDE.md ("What This Is", Architecture additions for `src/enforce/` and `src/meta/`, Key Patterns for watch, `_meta`, the generation fence, the check; Known Issues; test counts from the final run). Flip `mcpack.sameUserCheckReady` to `true` in `package.json` in its own commit and only on the board's explicit OK; the same commit updates `test/release-guard.test.ts:188-196` and the guard's refusal texts in `scripts/release-guard.mjs:48-56`, and nothing else (add both files to the plan's files; plan check M22). The carry list in STATE.md is itemised: the `argHash` decision's outcome, 21B's items, Phase 22's items, what 21A deferred. Open the draft PR to `main` and stop.
  </action>
  <verify>
    <automated>npm run build && npm test -- test/release-guard.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - The records match what was built (test counts from the final run); the flag is unchanged unless the board said so, and its commit changes only the flag and its test.
    - The PR is a draft; nothing is merged or pushed to `main`.
  </acceptance_criteria>
  <done>The phase is recorded and waiting on the board to merge.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-29-01 | Elevation | The release guard's second switch flipped without the board's OK | mitigate | Own commit, explicit OK, test updated with it |
| T-21A-29-02 | Repudiation | A green local gate hides a red CI job | mitigate | Every CI job's command run locally; every PR job read |
</threat_model>

<success_criteria>
21A is gated, reviewed, recorded and waiting on the board's merge.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-29-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16: the phase gate lists, for the board's sign-off, every place the build is stricter than the signed draft (each fail-closed, none turning a `fail` or `unreadable` into `pass`): 21A-14's `env_file`, `restricted_env_file`, `runchroot` and `env_check`; 21A-14's `/etc/sudo.conf` rule (another policy is `unreadable`, `developer_mode` fails). Also the 2.1 candidate: honour a launcher-scoped `Defaults!<launcher> env_keep = ""` (sudo applies command-scoped `Defaults` after global ones, by type, not by line order), which would spare macOS operators the stock `HOME` edit.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-11's review), add to the stricter-than-the-draft list: `privileges` also fails on a saved group ID of 0 (`/proc/self/status`) and matches group names in any case. Detail texts the draft doesn't give (three for `ancestor_user`, one for `/run/WSL`) and the container-runtime group list are documented in 27c.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-12b's review), add to the stricter-than-the-draft list: an enforce copy refuses any approver socket under the temporary directory, the no-journal default `<tmpdir>/mcpack-<uid>/approver.sock` included (A-14 names only the fallback past 103 bytes; same reason, the world-writable parent; same text).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-13a's review), a board question for the gate (the launch-sensitive list is [DOCUMENTED; the list only grows], and growing it is the board's call): npm reads `NPM_CONFIG_*` in any letter case, while the documented `npm_` prefix matches case-sensitively. Proposed: match the `npm_` prefix in any case. Low impact meanwhile: the reference launcher's `env -i` passes only `PATH` and `HOME`, `config.enforce.env` is compared exactly with `process.env`, and npm isn't in the launch chain.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16: 21A-13b's board checkpoint fired; two questions sent to the board (Slack, 2026-12-16), and the gate can't close until both are answered and built. Q1: names for the refused list's two unnamed categories ("other JavaScript runtimes", "container runtimes' clients") and further interpreters and wrappers found on the build machine (21A-13b-SUMMARY.md, "Pending the board"); recommended: adopt all. Q2: the native form's header test; recommended: only this platform's own executable format and processor, with `binfmt_misc` documented as a 2.1 item. 21A-13b was built to the signed text meanwhile, with the list one constant and the header test one function.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16: Q3 sent to the board (Slack thread with Q1 and Q2), from 21A-13b's summary. The draft's reference layout (§1.3: `HOME=/srv/mcpack-gate`, that directory the gate user's) fails 12a's `owner`, because `$HOME/.node_modules` and `$HOME/.node_libraries` are code trees whose components must be root's. Recommended (a): `/srv/mcpack-gate` root's 0755 (working directory and `HOME`), the journal, manifest and key file in a gate-owned `/srv/mcpack-gate/private/`. Alternative (b): an absent optional code folder passes when only root and the gate user could create it. Needed before 21A-24b installs the reference layout, and 27c's docs follow it.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-17a's review): two things for the gate.
  - The developer approver approves nothing in 2.0: the board's Q3 ("the developer approver means watch mode") puts it in watch, and a watch copy makes no holds (17a; 20 makes its listener never bind). `config.developerApprover` then only changes the report. A subtraction candidate for the board: remove it in 2.0 (a breaking change while 2.0 is unreleased costs nothing) or keep it, documented as inert, until 2.1's same-user story.
  - `npm run example:e2e` and the `e2e-example` CI job (both platforms, the 11 faults) are red on the phase branch from 21A-17a until 21A-24b moves the example's enforce flow to the `separate-user` job and its watch run to watch: expected red, tracked here; every other CI job must stay green meanwhile.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-17b's review), a board question: `CallContext.remaining` (ADR-004 v1, optional) is set only in watch (the draft §2.5: "from the limits alone"); enforce has never set it (since Phase 18; `docs/contracts.md` documents only the type). So an engine sees a field in watch it never sees in enforce. Options: (a) subtraction: watch doesn't set it either, and the docs say MCPack 2.0 leaves it unset (recommended: one context shape in both modes, and no engine can come to depend on a watch-only value); (b) enforce fills it in 2.1 (limits minus usage, which reads usage windows at stage 7); (c) keep as built.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-22's review): a client sending an unsafe-integer `progressToken` (`2 ** 60`) made its call hang inside the SDK, before MCPack's code. Before the gate: confirm it predates 21A (base `a58cc87`), that it holds no gate resource (no relay slot; over HTTP only what the edge's own timeouts bound; over stdio, other calls on the connection unaffected), and report it to the SDK if so. Accepted readings from 22: "one active token per stdio connection" means one live call per token on a connection (different tokens all relay), and "32 queued" is built as at most 32 sends outstanding, newer dropped (a serialised queue lost a handler's last report).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-13c's review), for the gate's list: declared programs are built (`declared`, the operator's word); 2.1 candidates: judge absolute paths inside a declared upstream's options (`-I/x`, `--x=/y`) like its other arguments, and show the declared detail somewhere an operator reads (the signed line format shows only `upstream declared`).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-24a's review and the CI run on `0b602e7`), for the gate's list: (1) the host-action rule reads a key's last `/`-separated segment, so `x/www_authenticate/` (empty last segment; §3.2's syntax allows it) passes: as signed; tightening candidate: match the last non-empty segment (it only removes more; the board's call). (2) CI's durable latency step failed both N=32 cells on `0b602e7` with the runner's fsync p99 at 93 to 210 ms during the run (1.9 ms at the probe); the two pushes before passed. If it recurs on later heads, investigate against `a58cc87` on a quiet machine before calling it environment (the board asked for this step to be retested).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-24b's review), for the gate's list: a watch copy's `authorized` and `completed` records carry `planId: null` even for a call that presented a matching plan (`src/pipeline/reserve.ts`, the watch path); the draft doesn't say what a watch record names (§2.3 covers declaring, not using a plan). Candidate: record the plan the call would have used, for the audit trail. Also confirm 21A-23's vectors are enforce records so the field's size doesn't move them.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-27b's review), for the gate: `PERSISTED_LIMITS`' doc comment in `src/contracts.ts` is stale (it says a call whose worst-case `authorized` record wouldn't fit is denied at hold time; admission now measures exact sizes). Fix it in the close-out, with `docs/contracts.md` word for word if the comment sits in a compared block. Appendix B.5's 18 stricter-than-draft items go on the board's list with the ones already noted here.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from fix11): the MCP SDK client drops a progress notification that arrives in the same read as its request's result (found by the rc21a harness; the rc21a self-check now allows one report short of four). MCPack's proxy uses that client to the upstream, so the relay (21A-22) can lose an upstream's last progress report. Before the gate: confirm the cause in the SDK (2.4 floor and latest 2.x) with a minimal reproduction, file it upstream, and say whether MCPack's own path adds any loss; progress is advisory, so this is a known limit for the docs, not a blocker, unless MCPack's code is at fault. Restore the self-check's exact count once the SDK is fixed.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (CI on `78a7d92`): the durable latency step failed again, one cell (no plan, N=32: upper 86.8 ms against 53.1 ms), with the runner's fsync p99 rising from about 1.5 ms at the probe to 52 ms during the run; it also failed on `0b602e7` (both N=32 cells) and passed on `35ebf7d` and `c1e5c28`. Per the earlier note it has recurred, so the gate's judged-latency step includes a durable comparison of the head against `a58cc87` on a quiet machine (Node 22.23.3, nothing else running; the board method), before the CI step's failures are called environment. Separately, the CI method's limit uses the probe's fsync p99 from the start of the session, so a mid-run disk stall isn't allowed for: a candidate for the future durable-performance phase the board created on 2026-12-12.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from fix12): a copy that stops without holding the drain duty sends no final drain, so if it is the last copy, its records wait in the journal until a copy starts again. That is documented (`docs/evidence.md`, "After the last copy stops, the sink can be a few records behind the journal") and evidence-first holds (nothing is dropped; `authorized` is on disk before the run). No 21A change. Candidate for Phase 22: `destroy()` takes a free drain duty for its final drain when no other copy is live. List it in the gate's carry list.
</cto_notes>
