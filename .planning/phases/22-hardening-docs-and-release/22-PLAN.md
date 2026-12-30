# Phase 22 plan: hardening, docs and the 2.0.0 release

**Status:** draft for the lead and the board, 2026-12-27. Checked against `main` at `fa84bc4`.
**Goal** (`ROADMAP.md`): the release is audited, documented and published.

## 1. Summary

- **22 pieces of work** (section 5). Eight can start at once, beside the 21B build and the 21C draft, and two more right behind them.
- **Before 2.0, beyond what was already briefed,** two journal faults need a PR (14 and 15): a finished call's record can be lost when another copy compacts, and a running copy reads on silently past a newer journal format.
- **The release needs four things from the board:** an idle reference machine, a run with real clients, the OK for `sameUserCheckReady`, and the approval on npm. Four questions are in section 8.
- **Cost, at API prices:** about $200 to $380 for the 22 pieces, plus $40 to $120 for what the fuzzing, the busy-server test and the audit find. The part that can start now is $100 to $190.
- **Time:** 21B's PRs took 1 to 3.5 running hours each from opening to merge. On that measure, the work that can start now takes about 3 to 7 running hours side by side. After 21C merges, the rest takes about 10 to 18, and waits for the board come on top.

## 2. What was carried here, once each

Sources: **20** is `20-PHASE-GATE.md`'s Phase 22 list; **21A** is `21A-PHASE-GATE.md` section 12; **P19** is Phase 19's carry list as `20-PHASE-GATE.md` maps it; **ST** is `STATE.md`; **PB** is `PLAYBOOK.md`, Sprint 6 (the copy on `fix/21b-5c-settlements`). "PR n" is section 5.

### 2.1 Before 2.0

| # | Item | Source | Why, and where |
|---|---|---|---|
| 1 | A running copy's unlocked reads stop silently at a batch of a newer journal format (`src/journal/catch-up.ts:287`) | 21A 4, ST | 2.0 is the older copy at the next format change, so it can't be fixed later. PR 14. (`journal verify` and `accept-truncation` already refuse: `src/journal/tool.ts:1021`) |
| 2 | A success's `completed` record is lost if another copy compacts just before it is flushed (`src/pipeline/reserve.ts:926`) | PB | The evidence then never says how the call ended, and the operation stays open. No PR had it. PR 15 |
| 3 | A copy replaced by a newer configuration doesn't wait for a direct call's late settlement (`src/serve.ts:2054`) | 20 item 8 | The same promise as item 2. PR 15 |
| 4 | Damage to the last batch of a large compaction snapshot is accepted | PB | Serious. Its own PR, already briefed (`fix/damaged-snapshot`) |
| 5 | Settlements held up by the disk or another copy | PB | Already briefed: PR 5c |
| 6 | Docker Desktop's shared Mac folders (`fakeowner`) pass the filesystem check, and locks there got stuck | PB | A common way to try MCPack. One line in a list. PR 7 |
| 7 | The rules for a remote server's URL and headers accept `https:host`, a percent-encoded host, `?github_token=` and `_` for `-` | PB | After 2.0.0, refusing what was accepted breaks the 2.x promise. Question 4, then PR 17 |
| 8 | Security policy, publishing rule, `license` field | 21A 8, ST, ROADMAP | PR 1 |
| 9 | A page on agents with their own identity | 21A 6, ST, ROADMAP | PR 18 |
| 10 | The migration guide, with Appendix B, every known limit, and the note that class-instance tools need an index signature | 20 item 16, 21A 7, ST | PRs 11 and 19 |
| 11 | `mcpack-embeddings`' peer range and Node floor | ST | Without it, `npm install` refuses 2.0 beside the adapter. PR 12 |
| 12 | `CHANGELOG.md`'s link definitions | ST | They point at tags the public repository doesn't have. PR 22 |
| 13 | CI's durable speed test fails on slow runner disks | 20 item 18, 21A 3 and 9, ST | Built: PR #27. After its merge, ten runs on `main`; more than one failure goes back to the board |
| 14 | A few tests fail under load or miss a boundary (`test/destroy.test.ts:1055`, format2's "paused while a 21A copy", `src/journal/compaction.ts:723`) | PB | `prepublishOnly` runs every test, so one unlucky failure stops a publish. PR 16 |
| 15 | The contracts test doesn't check `package.json`'s `exports` or which peers are optional | 20 item 11 | Both are fixed for 2.x at the release. PR 2 |
| 16 | The judged speed runs | ST, PB | Release step 4 |
| 17 | The busy-server test | PR #27 | PRs 8 and 9, release step 5 |
| 18 | The live test with real clients | 21A 9, ST | Release step 6 |
| 19 | `sameUserCheckReady` | ST, PB | Release step 7 |
| 20 | The frozen 2.0.0 list of evidence names (`docs/contracts.md` §9.9) | 21-CONTEXT | PR 22. A test refuses the version number without it |
| 21 | The docs site deploys only on a published release | 20 item 17 | Release step 12 |

### 2.2 Already done

| Item | Source | Evidence |
|---|---|---|
| Raw `TypeError`s on bad configuration (W7-L1) | 20 item 9 | `mcpack(null)`, `mcpack(server, null)`, `createMCPackServer(null)`, `createMCPackProxy(null)` and a null tool each give an `MCPack: …` message (run 2026-12-27); `test/build.test.ts:408`, `test/wrap.test.ts:370` |
| A wrapped server whose result is a string might not answer until the timeout | 20 item 7 | Run 2026-12-27 with a string, `null`, a number and an array: a fixed tool error in about 25 ms each |
| Checks against SDK 2.6.0 | 21A section 10 | `21A-PHASE-GATE.md` section 7; CI's "latest 2.x" job. 2.6.0 is still the latest (2026-12-27) |
| Duty liveness on the wall clock | P19 14 | Timed on the steady clock (`src/journal/duties.ts:450`). Left: a copy's first look at a heartbeat, a takeover overlap of 5 s at most |
| The one-off `test/duties.test.ts` failure | PB | PR #15 |

### 2.3 After 2.0, and what users live with until then

| Item | Source | What users live with |
|---|---|---|
| A content-key change that would carry more than about 95 usage windows or 90 people's counters | 21A 5, ST | The start with the new key is refused and changes nothing. A window is kept per person, tool **and target** (`src/pipeline/reserve.ts:781`), so one person acting on 96 targets of a tool with an approval threshold is enough. A busy deployment can't change its content key in 2.0. **Question 3**. (The limit: changed on 2026-12-29 with the board's approval: see 19-FORMAT-DRAFT §2.1 and §5.5. About 22,000 names fit now) |
| Creation-rate debt isn't carried across that change | 21A 5 | A person who used up their rate gets a full one |
| A lock for the file sink across processes; a sink file replaced while open | 20 item 1, 21A 2, ST | Don't move or replace the newest evidence file while MCPack runs. A write that hangs through a shutdown can leave a record in the files twice |
| `destroy()` doesn't take a free drain duty | 21A 1 | After the last copy stops, the sink can be a few records behind until a copy starts. Nothing is lost |
| The torn-tail limit is 44 bytes short of the largest batch | 20 item 2 | After a crash in exactly that batch, an operator must accept the truncation by hand |
| No startup check for an issuer near 2,048 bytes | 20 item 3 | Every token from such an issuer gets a 401, with an operator line |
| A key change closes waiting holds without a record | 20 item 4 | The `held` record is the last word. Nothing ran |
| After a principal-key change without the old request key, approving a waiting plan is refused every time | PB | Deny it or let it expire; the agent declares again. Keep old keys in `retired` |
| `mcpack manifest check --json` doesn't print the policy hash | 20 item 5 | An auditor can't tie a record to the reviewed manifest with a public command |
| The example doesn't prove the idempotency key across attempts, or "on disk before acting" with a disk shim | 20 item 6 | The example shows less than the tests do (`test/reservation.test.ts:983`) |
| A manifest that isn't JSON: the error quotes about 20 characters of it | 20 item 7 | The operator's own file on their own screen |
| Vague searches ("list available tools") find nothing | 20 item 10 | As in 1.1: the agent must search with a word from the task |
| The example's `canonicalise` turns a `Date` into `{}` | 20 item 12 | Matters only to someone who copies that file for other data |
| 19-15's leftovers after a key change; a paused holder noticing its pause; a `duties` section in `journal verify`; the rest of the duty review | P19 10, 19, 20, 24 | All fail closed. A paused holder acts for about 0.1 s more, and its writes are refused |
| Internal names and clock defaults; session-handle and token expiry on the wall clock | P19 12, 14 | After a clock step, a `ses_` handle ends early or late, which only costs a repeated schema |
| Encoding speed; a fast lane for approvers; durable-path speed | 20 items 14 and 15, 21A 3 | Slower with a second busy copy or a slow disk. **Before 2.0 only if release step 4 fails** |
| A hostile remote server can hold the process 0.45 s with a 10 MiB answer (1.3 s on a busy Mac), and eight at once took 1.2 GiB | PB | The operator chooses the server. Give the gate a memory limit; if it dies, the journal keeps every decision. The SDK's parser also puts `_meta` first and drops a `__proto__` member |
| Compaction fails after a clock jump, a content-key change and `clock-reset`, until the old cap's window ends | PB | A larger file, and a warning in the log |
| Enforce mode doesn't start on macOS | Issue #13 | Watch mode on macOS, enforce mode on Linux (board, 2026-12-22) |

Dropped: a dead letter that a development build older than PR 5b can't finish (no release has it), and the Stripe scenario (closed by the board, 2026-12-11). Not carried here, and still later: `STATE.md`'s "Later" lists, `21A-PHASE-GATE.md` section 13 and `21B-CONTRACTS-DRAFT.md` §12. The CHANGELOG's other known limits stay as they are written. PR 19 puts every limit that a user can meet on one page.

## 3. Success criteria: the work, and the check that can fail

| Criterion | Work | The check |
|---|---|---|
| **1.** Threat model updated from Phases 17 to 21, the audit passes | PRs 10, 21 | A script fails on any threat whose test doesn't exist or whose accepted limit isn't in the docs. Then `/gsd-secure-phase 22`, run by a fresh agent on the candidate, must report no open threat |
| **1.** The gate's inputs are fuzzed | PRs 4, 5, 6 | Every planted fault is caught; the candidate's 4-hour run has no finding (section 6) |
| **2.** The candidate meets the speed limits on CI's Linux storage and on the reference machine, on protocol 2026-07-28 | Release steps 2 and 4 | CI's `latency` job; both judged runs, which fail when a cell passes its limit |
| **3.** The README leads with control | PR 20 | A test: control comes before search and token savings, and "in progress" is gone. The board reads the page at step 8 |
| **3.** Docs and migration guide cover every breaking change and every documented limit | PRs 11, 18, 19 | Tests: each old form in the guide gives the error the guide prints; each known limit in the CHANGELOG has its entry on the limits page |
| **3.** The 1.1.x maintenance policy is published | PRs 1, 22 | `SECURITY.md` has the version table with dates; the release check fails while a date is missing |
| **4.** 2.0.0 and the adapters are published, core with no runtime dependency | PRs 2, 3, 12, 22; steps 8 to 11 | The same smoke script passes on the packed files, on the staged packages and on what npm serves |
| **5.** The busy-server test (added by PR #27) | PRs 8, 9; step 5 | The test exits 1 on any lost or repeated call, wrong total, broken bound or hang; each has a planted fault it must catch |
| Open-source hygiene | PR 1; question 1 | A test on `package.json`'s fields and on the two files; a report form that opens |
| Agent identity in the docs | PR 18 | The page's configurations run in a test, through the real verifier |

## 4. What can start when

| When | PRs |
|---|---|
| **Now** | **1, 2, 4, 7, 8, 10, 11, 13** at once; **5** after 4; **12** once PR #27 is merged (both edit `ci.yml`) |
| After the snapshot fix (`src/journal`) | 14 |
| After the snapshot fix, 5c and 21B's PR 6 | 15 (`reserve.ts`, `file-store.ts`, `serve.ts`); 16 (after the first two) |
| After 21B's PR 6, before its PR 9 | 17, if the board says yes to question 4 |
| After 21B's PR 11 | 9 |
| After the board signs the 21C draft | 18 (the draft fixes what `userKey` means) |
| After 21C's last PR | 6, 19, 20, 21, then 22 and the release sequence |
| After the board's answer to question 2 | 3 |

**Why the early ones are safe.** PRs 1, 2, 4, 5, 8, 10, 11 and 12 add new files or edit packaging. PR 7 edits `src/journal/fs-check.ts`, which the snapshot fix doesn't list. None touches 5c's files (`src/pipeline`, `src/approvals`, `src/holds`, `src/gate.ts`) or PR 6's (`src/proxy.ts`, `src/serve.ts`, `src/backend.ts`). New CI work goes in its own workflow files.

**What 21B and 21C add to them later.** The fuzzers get new inputs (PR 6), the busy test gets an HTTPS server (PR 9), the threat list gets rows (PR 21), the guide gets what a 1.1 user meets. These are additions; the 21C draft isn't written yet, so its owner should confirm this for PRs 5 and 11. Shared lines in `CHANGELOG.md`, `package.json` and `mkdocs.yml` will need small merges.

## 5. The work

Each PR has its docs and CHANGELOG lines, the lead's review and one QA pass. Costs include QA and one fix round, from 21B's record: $13 to $30 for an Opus PR, $4 to $9 for a Sonnet one. Every new check is shown to fail once with its cause put back.

### Can start now

**1. Security policy and open-source hygiene.** Sonnet, $4 to $8, about 250 lines.
- Files: `SECURITY.md`, `CONTRIBUTING.md`, `package.json` and its lock, `test/open-source.test.ts`.
- `SECURITY.md`: report privately through GitHub's form; fixed before it is described; versions supported, with 1.1.x getting security fixes for 6 months after 2.0.0.
- `CONTRIBUTING.md`: how to build and test, and the publishing rule in the board's words of 2026-12-14, which `SECURITY.md` links to.
- `package.json` gains `license`, `repository`, `homepage` and `bugs`, as the adapters have.
- Merges only when GitHub's private reporting is on (question 1).

**2. Release rehearsal.** Sonnet, $6 to $12, about 500 lines.
- Files: `scripts/release-check.mjs`, `test/release-check.test.ts`, `.github/workflows/release-check.yml`, `.github/workflows/docs.yml`, `mkdocs.yml`.
- Packs the three packages, checks the file list, `exports`, commands, peers and that core has no runtime dependency, installs them in an empty project on Node 22.13.0 with the SDK floor and the latest, starts a server, calls a tool, runs both commands, and compiles a small TypeScript user.
- Takes a folder, a file or a version on npm, so steps 9 to 11 use the same script.
- Builds the docs strictly with a pinned MkDocs. Fixes `site_url`: its lower-case path answers 404 today, and the real one is `/MCPack/`.
- Fails when a version number, a date or an "in progress" note is left over, if asked to check a release.

**4. Fuzzing: raw input and the approver API.** Opus, $20 to $35, about 850 lines.
- Files: `test/fuzz/` (generator, checks, targets A and B of section 6), `.github/workflows/fuzz.yml`, one `package.json` script.
- Done when each planted fault is found within the pull-request budget; a run prints its seed and one command repeats it; the campaign reaches 95% of the lines of `raw-scan.ts`, `id-echo.ts`, `ingress.ts`, `stdio.ts`, `http-edge.ts` and `routes.ts`, or the PR says which lines and why.

**5. Fuzzing: calls and plans through the whole gate.** Opus, $20 to $35, about 850 lines. Needs 4.
- Files: `test/fuzz/` (targets C and D).
- Random calls, plans, check-backs and approvals over a real journal, compared with a small model of the rules and with the tool server's own list of what arrived.
- Done when the planted faults (a call past its cap, a double run, a hidden tool named, a missing record) are each found.

**7. Refuse Docker Desktop's shared folders for the journal.** Sonnet, $2 to $4, about 60 lines.
- Files: `src/journal/fs-check.ts`, its test, `docs/journal.md`.
- Type `0x6a656a63` gets the existing refusal text. Checked by hand once in Docker Desktop, and a named volume still starts.

**8. Busy-server test over stdio.** Opus, $20 to $35, about 900 lines.
- Files: `test/harness/busy/`, `.github/workflows/busy.yml` (started by hand).
- Calls arrive at a set rate whether or not the gate keeps up. Tools are fast, slow and failing. The mix has direct calls, refusals, and holds with approvals. Two copies share one journal and compact while it runs. Enforce mode's separate-user check is answered through MCPack's own test seam, as in the live-test servers.
- First it finds the rate one machine carries: no refusal for lack of time, and the queue not growing, for 5 minutes. Then an hour: mostly at that rate, with bursts at twice it.
- Fails on: a call that arrived twice, or arrived without a record; an accepted call with no final record; usage that doesn't match the tool server's list; a broken evidence chain; more than 256 MiB of memory growth after warm-up; a journal past the soak test's bound; a caller without an answer 5 s after its limit.
- It may well find items 2, 3 and 5 of section 2.1. That is what it is for; it isn't a gate until step 5.

**10. The threat list, Phases 17 to 21B.** Opus, $12 to $25, planning files and a script.
- Files: `22-SECURITY.md` in this folder (the name `/gsd-secure-phase` reads), a pointer in `16-THREAT-MODEL.md`, `scripts/check-threats.mjs`.
- One row for each of the threat model's rows and each new one since (watch mode, the separate user, `_meta`, remote servers): what stops it, the code, and the test or the accepted limit.
- Rows for 21B's unbuilt PRs name their planned test IDs and count as open. A hole in a released version isn't written there: it goes to the lead.

**11. The migration guide.** Sonnet, $8 to $15, about 700 lines.
- Files: `docs/migration-v2.md`, `test/migration.test.ts`, `mkdocs.yml`.
- For a 1.1 user: before and after for each change, what you see if you don't make it, how to go back, and when to stay on 1.1.
- A test feeds each old form to 2.0 and compares the error with the guide's.
- A table in the PR places all of Appendix B: in the guide, on a contract page, or only for development builds.

**12. The embeddings adapter with 2.0.** Sonnet, $3 to $6, about 100 lines. After PR #27.
- Files: `packages/mcpack-embeddings/`, the `embeddings` job in `ci.yml`.
- Version 1.2.0 with the peer range `^1.1.0 || ^2.0.0`. The type it uses is the same in 1.1.1 and on `main`, so one version serves both and can be published at any time. Its Node floor stays, because 1.1.x users keep it; the README says that MCPack 2.0 itself needs 22.13. This replaces the "2.0 only" note in `STATE.md`.
- CI runs its tests against npm's 1.1.x and against the packed core of the branch.

**13. What 1.1.x needs.** Opus, $6 to $12. No PR.
- Go through the security fixes made for 2.0 and check whether 1.1.1 needs any. Results go to the lead only, and follow `SECURITY.md`.
- Create the branch `release/1.1.x` from `c0c25d3`. Its build is the same, file for file, as npm's 1.1.1 (compared 2026-12-27). It drops `docs.yml`, because a GitHub release for a 1.1.x fix would put the old docs on the site. Until 2.0.0 is approved, such a fix goes out as `latest`; after that it is published with `--tag v1`, so `latest` stays on 2.x.

### Later

**3. The publishing job.** Opus, $5 to $10, about 150 lines. After question 2.
- `.github/workflows/release.yml`: runs from a tag, checks that the tag matches the version, runs the release guard and the rehearsal, then uploads to npm's staging area with a short-lived identity. No stored token, actions pinned by commit, no publish right.

**6. Fuzzing: remote answers, the response hook, damaged journals.** Opus, $12 to $25, about 600 lines. After 21C. Files: `test/fuzz/` (targets E, F and G of section 6). Done when each new target's planted faults are found.

**9. Busy-server test with an HTTPS server.** Sonnet, $6 to $12, about 250 lines. After 21B's PR 11. Files: `test/harness/busy/`. The same hour and the same checks, with a remote server that is slow, fails, and drops connections.

**14. A newer journal format stops a running copy.** Opus, $10 to $20, about 200 lines. After the snapshot fix.
- Files: `src/journal/catch-up.ts`, `file-store.ts`, `test/catch-up.test.ts`, `docs/journal.md`.
- An unlocked read that meets a newer format stops the copy with the startup text, at once and once. Reading a batch that another copy is still writing stays silent, as now. `test/catch-up.test.ts:474` changes from "stops silently" to the refusal.

**15. Every finished call gets its final record.** Opus, $15 to $30, about 400 lines.
- Files: `src/pipeline/reserve.ts`, `src/journal/file-store.ts`, `src/serve.ts`, a new file in `test/multi-copy/`. Reproduce both faults first.
- A result queued when another copy compacts is written again on the new file, once. A copy that is being replaced waits for its late settlements within the journal's existing bound.
- Tests with two processes and with `kill -9`; the evidence chain verifies, and usage is charged once.

**16. Tests that fail under load.** Sonnet, $3 to $6, test files only. The three in section 2.1, item 14. Each passes 50 times beside a CPU load, and the changed boundary is noticed.

**17. Stricter rules for a remote server's address.** Sonnet, $4 to $8, about 200 lines. If question 4 is yes. Files: `src/http-upstream.ts`, its test, `docs/proxy.md`. The four cases are refused at startup with an `MCPack: …` text; the signed §1.2 changes in the same PR.

**18. Agents with their own identity.** Sonnet, $4 to $8. `docs/agent-identity.md` and a test in `packages/mcpack-oidc` that runs its configurations, from `AGENT-IDENTITY-SPIKE.md` 4a: the person claim or a resolver, and what each means for quotas and self-approval.

**19. Limits, coverage and clients.** Sonnet, $8 to $15. `docs/limits.md` (every known limit, with a test against the CHANGELOG), what the gate doesn't cover (direct access to the tool server, a sandbox's network), a table of clients and transports with what was tested and when, that a plan handle is a capability, that the goal text is never trusted, and the note on declared programs that `docs/proxy.md` still lacks.

**20. README, landing page and diagrams.** Opus, $10 to $20. Files: `README.md` with `docs/docs.md`, `docs/index.md`, `docs/assets/`, `overrides/`, `test/readme.test.ts`. Control first, token savings second. Takes over the open PR #5 (logos and diagrams), corrected for watch mode, remote servers and the response hook.

**21. The threat list for 21C, and the audit.** Opus, $15 to $30. Files: `22-SECURITY.md`. First a PR with 21C's rows and 21B's test IDs filled in, no row left open. Then release step 3: a fresh agent audits the candidate, and its result goes into PR 22.

**22. Release 2.0.0.** Sonnet, $4 to $8. Done when `release-check` passes in release mode. Version numbers (core and `mcpack-oidc` 2.0.0), the CHANGELOG entry and its links, the frozen evidence list, dates in `SECURITY.md`, "in progress" removed from the docs, busy-server figures.

## 6. Fuzzing

**Tool:** our own generator, about 250 lines in `test/fuzz/`. The tests already use seeded random inputs the same way. No new dependency, so no question for the board. What we give up: automatic shrinking of a failing input (fast-check) and steering by code coverage (Jazzer.js, a native addon). The generator starts from valid messages and changes them, and each campaign reports the lines it reached, so a blind spot shows.

| Target | Input | Through |
|---|---|---|
| A. Raw input | Bytes: broken UTF-8, duplicate and prototype keys, deep nesting, split and joined messages, wrong lengths, slow bodies | stdio and the HTTP listener, before and after sign-in |
| B. Approver API | Paths, methods, bodies, tokens of the wrong audience, cursors, IDs of others | The approver listener |
| C. Tool calls | `tools/call`, `call_tool`, reserved arguments, `_meta`, numbers at their limits, targets that look alike | A gate with a rulebook and a journal |
| D. Plans | `declare_intent`, handles that are stale, foreign or cut, check-backs, calls that race | The same gate |
| E. Remote answers | Event streams and JSON from a hostile server (starting from QA's scripts for 21B's PR 2) | The HTTPS transport |
| F. Response hook | Results of any shape, engines that throw, stall or lie | The hook of 21C |
| G. Damaged journals | Cut, flipped and repeated bytes | Startup, `journal verify` |

**What counts as a finding:**
- **Serious, and stops the release:** a tool ran though the model refuses or holds the call; a call ran twice; a tool got other arguments than were decided on; an answer or a log holds a planted secret, a hidden tool's name, a rule or a cap; a crash or an unhandled rejection; no answer to a request; a damaged journal accepted.
- **Fixed before 2.0 or listed as a limit:** the process blocked for over 250 ms by one input within the size limits (measured on an idle machine, never judged in CI); a raw error text in an answer; a missing or doubled evidence record on a refusal.
- **Not a finding:** a refusal that is stricter than needed; slowness on a loaded runner.

Every finding becomes a saved case that runs from then on.

**Time budget:** on each pull request a fixed seed and the saved cases, counted in cases and not in minutes, aimed at 3 minutes (job limit 15). Weekly, 60 minutes with a new seed, and on the release candidate, 4 hours with a new seed: run by the lead on our own machines, not by GitHub, because a public log would show how to replay a fault before it is fixed.

## 7. The release, step by step

**[B]** needs the board or its sign-in. The candidate is the head of PR 22. **If code under `src/` changes after step 2, go back to step 2.**

1. **Ready to start.** 21B and 21C merged, ADR-004 final, every PR of section 5 merged but 22, no serious finding open, CI green on `main`.
2. **Checks on the candidate:** all of CI; `release-check` in release mode; the soak (about half an hour in its last four runs); the 4-hour fuzz run; the lead's full local runs; every earlier phase's checks.
3. **The audit** (`/gsd-secure-phase 22`), by an agent that built none of it.
4. **[B] The judged speed runs.** The board's machine from Phases 19 and 20, idle, Node 22.23.3: `npx tsx test/harness/latency-v2.ts --gated --reps 15 --limits board`, then `--durable --reps 15 --limits board`. CI's version of these takes about 45 minutes.
5. **The busy-server test:** an hour over stdio and an hour over HTTPS on a GitHub Linux runner. The figures go into the docs with the machine's name. If the board's machine is still idle, once more there.
6. **[B] The live test** (`docs/live-test.md`), on the packed files of step 2, with Claude Code, Claude Desktop and one more client.
7. **[B] `sameUserCheckReady`.** Only after step 4 passes, and with the board's explicit OK. A PR of its own, so that the squash merge keeps it one commit: the switch, `test/release-guard.test.ts` and the guard's texts, nothing else. Merge it into PR 22.
8. **[B] The checkpoint.** One page: the results of steps 2 to 7, open limits, the README. The board says go, and PR 22 is merged. That merge is the audited commit.

   **[B] Then the trial** with `v2.0.0-rc.1` (`22-NPM-RELEASE.md`, section 5): a PR sets the versions, the tag stages core and `mcpack-oidc` as `next`, the files are compared and rejected, and a PR sets `2.0.0` again. `git diff --exit-code` between the audited commit and that last merge must print nothing. Nothing else is merged in between.
9. **Tag** that last merge `v2.0.0` and push that one tag (never `--tags`). The job of PR 3 stages core, `mcpack-oidc` and `mcpack-embeddings`. The lead compares the files GitHub built with a local build.
10. **[B] Approve on npm** with two-factor sign-in: core first, then `mcpack-oidc`, then `mcpack-embeddings` 1.2.0.
11. **Check what npm serves:** the smoke script on Node 22.13.0 from an empty folder, `latest` is 2.0.0, npm's record of each package says what its `package.json` does, and the adapters install beside it.
12. **Publish the GitHub release** for `v2.0.0`. That deploys the docs. Check that the home, migration, limits and contracts pages load and that nothing says "in progress".
13. **Close:** check that the 1.1.x end date in `SECURITY.md` is six months from the real release day; `STATE.md`, `ROADMAP.md`, `PLAYBOOK.md`; the milestone.

**First use of the npm setup.** `22-NPM-RELEASE.md` has it step by step: the setup, release day, a second run, failures, and who makes the first upload of `mcpack-oidc`. It replaces what stood here and lists where npm's rules differ from this plan. In step 9 the lead checks the files that GitHub built, and the board compares their SHASUM on npmjs.com: downloading from staging needs a signed-in account.

**Don't publish from a Mac.** `prepublishOnly` runs the whole test suite, and 19 of its tests fail on macOS though they pass on Linux.

| If this fails | Then |
|---|---|
| 2, 3 or 5, on safety | Fix, new candidate, back to step 2 |
| 4, a cell over its limit | Stop for the board: fix it (section 2.3's speed items, back to step 2), or accept it and print the figure. Phase 20's durable cell with a plan and 32 callers missed once and was accepted; a second miss isn't assumed to be |
| 4, a run called invalid | Repeat it on an idle machine. It is neither a pass nor a miss |
| 5, a low rate but nothing lost | Not a failure. The figure is published |
| 6 | The lead decides with the board: a fault goes back to step 2; a client's own gap goes into the client table |
| 9, before the first approval | Nothing is public yet but the tag and `mcpack-oidc`'s empty placeholder. Cancel the run, reject the staged files, fix on `main`, move the tag |
| 10, core published but an adapter fails | Core works without it. The tag stays. A failed upload is run again; a fault in the adapter is fixed in 2.0.1. Hold step 12 until the adapter is out |
| 11, or a serious fault later | A version on npm can't be replaced. **[B]** Move `latest` back to the last good version, 1.1.2 today: `npm dist-tag add @llvs/mcpack@1.1.2 latest`. Never an older one: 1.1.2 is a security patch. Mark 2.0.0 deprecated with the reason, fix as 2.0.1 (`22-NPM-RELEASE.md`, section 6). A security hole goes through `SECURITY.md` first |
| 12 | The old site stays up. Run `docs.yml` by hand from the tag |

## 8. Questions for the board

1. **May we turn on GitHub's safety settings for the public repository?** Private vulnerability reports (without it, `SECURITY.md` points nowhere), scanning for leaked secrets, alerts for unsafe dependencies, and protection of `main` against forced pushes and deletion. They are free. *Recommendation: yes, all four; the lead can set them.* If you say nothing: PR 1 waits.
2. **How do we publish to npm?**
   (a) GitHub builds the packages and puts them in npm's waiting area; nothing is public until you approve it on npmjs.com with your second factor. It needs a one-time setup in your npm account, keeps no password in GitHub, and shows users where the package was built.
   (b) You publish by hand from a Linux machine where you are signed in to npm.
   *Recommendation: (a).* If you say nothing: we prepare (b), which needs no setup.
3. *(Answered 2026-12-29: lifted before 2.0 with one long carried list, about 22,000 names; journal format 3, #95. The text below is as it was asked.)* **A busy deployment can't change its content key in 2.0.** That key hides argument values in the records. MCPack can carry about 95 running limits over to a new key, and with an approval threshold it keeps one for each person and target. So one person who refunds 96 invoices in a day is enough. MCPack then refuses the change and nothing breaks, but a leaked key can't be replaced, and whoever has it can guess short values in the records.
   (a) Release 2.0 with this limit stated plainly, and lift it in 2.1. Users then update first and change the key after.
   (b) Lift it first: about $30 to $60, and a change to the signed journal format late in the work. A first design for it was withdrawn in Phase 21A's review.
   *Recommendation: (a),* because nothing is let through or lost, and PR 14 makes a later format change safe. Choose (b) if you want keys to be changeable from the first day. If you say nothing: (a).
4. *(Answered yes; built as 22-17, #82.)* **Should we refuse sloppy addresses and headers for remote tool servers before 2.0?** For example a password in the address (`?github_token=…`), where the agent may be able to read it, because the configuration isn't private. We refuse `?token=` but not that. Today four such forms are accepted. After 2.0 we can't start refusing them without breaking our promise not to break 2.x users. It changes a sentence you signed (21B, §1.2). *Recommendation: yes, about $4 to $8.* If you say nothing: they stay accepted for all of 2.x.

**Also needed from the board, on a day of its choosing:** its machine left idle for the two speed runs (step 4), and the live test with its own clients (step 6).

## 9. Risks

- **21C changes more than expected.** Then PRs 5, 10 and 11 need an update. They are built so that this means adding, not rewriting.
- **The fuzzing or the busy test finds something serious late.** That is why both start now, and why their first full runs come before 21C ends, not at step 2.
- **The durable speed cell misses again.** Its fix is real work on the journal's write path, late in the schedule. An early, unjudged run on the board's machine once 21C's hook is in would warn us.
- **npm's staging behaves differently from its docs.** PR 3 tries it with a throwaway version before the release day, if the board agrees to the setup.
