# Phase 21A: Phase Gate Record

**Merged to `main` 2026-12-23** as `d19371b` (squash of PR #12, board: "merge"); PR #11 closed as carried by it. CI on `main`: 16 of 16 jobs on the first attempt (run 51272283869). The text below is the record as it stood before the merge.

**Status:** DRAFT, written by plan 21A-29c (2026-12-18) for plan 21A-29. Written from `21A-29-PLAN.md` (its `cto_notes` are the gate's list), `21-CONTEXT.md`, `21A-PLAN-OUTLINE.md`, the plans' summaries, `21A-CONTRACTS-DRAFT.md` (signed 2026-12-16; never edited), `ADR-004-v1-HISTORY.md` Appendix B.5, `.planning/STATE.md`, `ROADMAP.md` and `git log a58cc87..4a90ded`. Every result not yet known says PENDING. Nothing here is a result that was not run.

**Branch:** `feat/21a-enforce-watch-meta`, head `4a90ded` when this was drafted (the last pre-close-out CTO runs and CI are on `20bd2ef`, below). **Node:** 22.23.3. **Base:** `a58cc87` (main).

**Nothing here is released.** npm still serves 1.1.1. The release guard still refuses (`sameUserCheckReady` is `false`) until the board says otherwise (section 9).

## 1. Summary

**What 21A builds.** Enforce mode is available only where the agent can't act as the gate's OS user: a gated deployment runs in watch mode unless `config.enforce` is given, and with it the startup check (eleven checks, `src/enforce/`) must pass or startup is refused. Watch mode judges every call stage by stage, records what enforce would have done (`wouldBe`, `cumulativeSkipped`), and forwards the call as sent. The caller's `_meta` reaches upstreams under rules (progress relay, tracing keys, a per-tool allow-list in enforce, reserved keys stripped, results cleaned: `src/meta/`). A held call's records carry one `argHash`; records are fitted to 16 KiB at their exact sizes; two engines holding one call for different approver roles are refused; D9 refuses in both modes; a generation fence orders copies. `mcpack enforce check` is the operator's view of the check. The operator pages (`docs/enforce-mode.md`, `docs/watch-mode.md`, the reference layout) and `docs/contracts.md` are written; the separate-user CI job exists; the board's live-run kit exists (plan 28).

**Plans merged into the phase branch:** 39 plans with summaries (21A-02 to 21A-28; 21A-01 is the signed draft; 21A-29 is this close-out), the plan `21A-timing`, and fixes `21A-fix1` and `21A-fix5` to `21A-fix12`: 54 merge commits since `a58cc87` (309 commits in all). Merge commits by plan are in section 15.

**Head and runs.** The CTO's full gate and CI ran on `20bd2ef` (sections 2 and 3). The phase branch head at drafting is `4a90ded` (a PLAYBOOK commit after `20bd2ef`); the final head and its runs are PENDING.

**Success criteria** (`ROADMAP.md`, Phase 21A):

| # | Criterion | Status |
|---|---|---|
| SC1 | Watch-only mode runs the end-to-end example with a full evidence trail and zero calls blocked on risk; role-denied calls still denied; forwarded calls match a gate-off run byte for byte (within the documented `_meta` and key-limit scope) | Built (21A-17a, 17b, 19, 20, 24b: WT-bytes, WT-seeded; the example runs in watch). Proof: the commands in section 2 on the final head, PENDING |
| SC2 | The startup check works with a separate OS user, otherwise watch; one mode per deployment and generation; the docs name the approval channel and the `sudo` condition (T-J2, T-J4 to T-J6; FU-14, FU-15) | Built (21A-09a to 21A-15, 25, 27c). Proof: the `separate-user` CI job (section 3) on Linux; the WSL and macOS runs were dropped by the board, 2026-12-22, and enforce mode doesn't start on macOS (section 4, issue #13) |
| SC3 | Caller `_meta` follows Q7: progress relayed, tracing keys forwarded, extension keys allow-listed per tool in enforce and passed through in watch, reserved keys stripped, results cleaned | Built (21A-21a, 21b, 22, 23, 24a). Live-client proof is the board's live test after the phases (`docs/live-test.md`), not this gate |

## 2. Gate results

Commands are the plan's must_haves, one row each. **Last pre-close-out run:** the CTO's, on `20bd2ef`. **Final head:** PENDING for every row (the phase branch will have moved: 29a and 29b merge first). Figures for `20bd2ef` are as the CTO reported them; the pasted last lines go in at the final run.

| Command | Last pre-close-out run (`20bd2ef`) | Final head |
|---|---|---|
| `npm run build` | passed | passed in CI (run 51242321442, `d509064`) |
| `npm run typecheck` | passed | passed in CI (run 51242321442, `d509064`) |
| `npm run typecheck:test` | passed | passed in CI (run 51242321442, `d509064`) |
| `npm run test:coverage` (99% statement floor) | 7,068 tests, statements 99.4%, passed | passed in CI (run 51242321442, `d509064`) |
| `npm run check:invisible` | passed | passed in CI (run 51242321442, `d509064`) |
| `npm run test:multi` | 91 passed, 1 skipped | passed in CI (run 51242321442, `d509064`); 92 passed |
| `npx tsx test/harness/ph2-timing.ts` | not reported to this draft | passed in CI (run 51242321442, `d509064`) |
| Latency quick cells, gated (`latency-v2.ts --gated --quick`) | not reported to this draft; each plan's margin is in its summary | not run; CI's full gated step passed (same run) |
| Latency quick cells, durable (`latency-v2.ts --durable --quick`) | not reported to this draft | not run; CI's full durable step passed (same run) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed | 90, passed on `37921bf`; not rerun after fix21 (one text, two tests, docs) |
| `npx tsx test/harness/rc19-self-check.ts` | 83 passed | 83, passed on `37921bf`; not rerun after fix21 (one text, two tests, docs) |
| `npx tsx test/harness/rc21a-self-check.ts` | 32 passed (one progress report short of four is allowed, fix11) | 32, passed on `37921bf`; not rerun after fix21 (one text, two tests, docs) |
| `npm run example:e2e` | passed | passed in CI (run 51242321442, `d509064`) |
| `MCPACK_E2E_FAULT=<fault> npm run example:e2e` for each of the 11 faults (each must exit 1 with its own `FAIL` line) | 11 of 11 | 11 of 11 passed in CI (run 51242321442, `d509064`) |
| `cmp README.md docs/docs.md` | identical | passed in CI (run 51242321442, `d509064`) |
| Private-terms grep over the whole diff against `main` (0 hits) | not reported to this draft | 0 hits on `d509064` |
| `npm audit --omit=dev --audit-level=high`; zero runtime dependencies | not reported to this draft | passed in CI (run 51242321442, `d509064`) |
| `! node scripts/release-guard.mjs` (the guard still refuses) | not reported to this draft | refuses (exit 1) on `d509064` |
| `npm --prefix packages/mcpack-oidc run typecheck`, `typecheck:test`, `test:coverage` (CI's oidc job) | not reported to this draft | passed in CI (run 51242321442, `d509064`) |
| `journal-macos` command (exclusion and shared quotas on APFS), on the board's Mac if available | n/a | n/a; passed in CI (run 51242321442, `d509064`) |

`journal-multi` (Docker, loop-mounted ext4, the `fsync` EIO shim, the quick soak) and `latency` are CI jobs whose commands are mirrored locally per the memory note on merge gates; at the final head they ran in CI only.

## 3. CI

Run **49905338726** on `20bd2ef`: https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/49905338726. **16 of 16 jobs green** (`ci.yml` had 14 jobs at Phase 20; the `separate-user` job is new in 21A). `journal-multi` was green on a rerun after a Docker Hub sign-in error on the image pull (a runner and registry fault before any test ran).

Run **50252601194** on `665a9b8` (after 29a, 29b, 29c, fix13 and fix14; the first run with SDK 2.6.0 as "latest 2.x"): https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/50252601194. **16 of 16 jobs green.** The `separate-user` job's tree proof ran against the archive's `perl-modules-5.38` 5.38.2-3.2ubuntu0.9, the installed 5.38.2-3.2ubuntu0.7 having left the archive (fix14), and tightened 1,406 entries the package ships without group or other write. The run before it (`775cce8`, run 50245856468) failed only that step, when the exact version couldn't be fetched; nothing was tightened.

CI on the final code: run **51242321442** on `d509064`: https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/51242321442. **16 of 16 jobs green on the second attempt.** On the first, `core vs SDK 2.x latest 2.x` failed one test of 7,218: `test/duties.test.ts`, "a copy that resigned the drain duty with a checkpoint append that never settles", whose expected checkpoint append hadn't started within 10 s. The same code and SDK versions passed on the rerun, on `7827195` (run 51210602868) and in 36 local runs, 30 of them under load. **Cause not established** (section 14). Commits after `d509064` change records only.

## 4. The board's live runs (plan 28)

The runbooks and capture script are merged (`b76554f`: `docs/enforce-live-run.md`, `test/harness/enforce-live-capture.sh`; results table in `docs/enforce-mode.md`, "Trying it on your machine"). Q14 asks for one run on WSL and one on macOS, each ending with a copy serving in enforce mode (N13) and capturing requested and effective mode, reason, log line, metric and writer record.

| Machine | Result |
|---|---|
| WSL (Ubuntu 24.04) | NOT RUN, and no longer required (board, 2026-12-22): enforce mode on WSL is labelled "experimental, not verified on a real machine" |
| macOS 15 (GitHub-hosted, Apple Silicon) | **FAIL at step 11**, 2026-12-23 UTC, commit `9a73b0f` (the code of `7827195` plus the run's script), [run](https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/51237879137). Steps 1 to 10 passed; the gate refused to start because `launcher` counts `__CF_USER_TEXT_ENCODING`, which macOS adds. Nothing after the start is proven; the cleanup left nothing. Deferred by the board to issue #13 and no longer required. Script and workflow: branch `ci/21a-macos-live-run`, not in this PR |

The four **unverified** marks in `docs/enforce-mode.md` stay until the captures settle them; WSL's stays in 2.0. The findings of the runs are applied to `docs/enforce-mode.md` (plan check M22) after the captures arrive.

## 5. Judged latency (N9)

Unconditional (plan 29's must_haves): `npx tsx test/harness/latency-v2.ts --gated --reps 15 --limits board` and `--durable --reps 15 --limits board`, Node 22.23.3, an idle machine. A miss stops for the board.

| Run | Result |
|---|---|
| Gated, board limits (no plan 1 / 2 ms; plan 1.5 / 20 ms at N=1 / 32) | POSTPONED until before the release (board, 2026-12-22): the board's Mac is in use |
| Durable, board limits (adds 2 x `fsync_p99`, D-19-08) | POSTPONED, as above |
| Head against `a58cc87`, gated and durable, on GitHub's runners instead of a quiet machine (board, 2026-12-22) | **No clear slowdown in any of 16 cells** (below) |

**The comparison** (run 51243370328: https://github.com/LoomLabs-Venture-Studio/MCPack/actions/runs/51243370328; script, tests and workflow at `c6f1c12` on the branch `ci/21a-latency-compare`, not in this PR). `a58cc87` (SDK 2.4.0) and `d509064` (SDK 2.6.0) alternate on one machine, 8 rounds of 2 repetitions; the difference in overhead over bare SDK by Hodges-Lehmann with an exact 95% CI. The rule was fixed before the run: slower means a CI above 0 and an estimate of at least the greater of 0.25 ms and 25% of the base's overhead. It is relative only: **the product limits aren't confirmed by it**, and slowdowns under the margin don't fail it.

| With a plan | Base overhead | Head overhead | Difference [95% CI], ms |
|---|---|---|---|
| Gated N=1, p50 | 0.347 | 0.364 | 0.017 [0.013, 0.022] |
| Gated N=32, p50 | 19.006 | 19.712 | 0.784 [0.588, 0.944] |
| Gated N=32, p99 | 22.745 | 23.530 | 0.862 [0.229, 1.527] |
| Durable N=1, p50 | 1.108 | 1.123 | 0.013 [0.002, 0.024] |
| Durable N=32, p50 | 13.571 | 13.585 | 0.011 [-0.246, 0.253] |
| Durable N=32, p99 | 23.143 | 24.090 | 0.971 [0.182, 1.627] |

Eight cells show a small slowdown within the margin (the largest: durable, no plan, N=32, p99, 10.8 to 11.8 ms, 1.247 [0.270, 2.186]). The control (base against itself) gave no `SLOWER` in 16 cells and one `INCONCLUSIVE` (gated, no plan, N=32, p99). The judged runs must look at the plan cell at N=32, the closest to its limit.

**What the durable cells are compared with.** Phase 20's judged durable run failed one cell: with a plan, N=32, upper bound 39.2 ms against a 32.12 ms limit (disk-flush stalls in two of 15 repetitions; the point estimate was within the limit; the board accepted the run on 2026-12-12). The figures are reported against Phase 20's and Phase 19's (`20-PHASE-GATE.md`, `19-PHASE-GATE.md`); a repeat failure of that cell is a stop for the board.

**CI's durable step, by head** (the CTO notes of 2026-12-16): failed on `0b602e7` (both N=32 cells; the runner's `fsync_p99` was 1.9 ms at the probe and 93 to 210 ms during the run), failed on `78a7d92` (no plan, N=32: upper 86.8 ms against 53.1 ms; `fsync_p99` about 1.5 ms at the probe, 52 ms during the run), passed on `35ebf7d`, `c1e5c28` and `20bd2ef`. Earlier: it failed on `main` after the Phase 20 merge (`18b0466`, run 48996579163) and on PR #10, from runner flush stalls (`20-PHASE-GATE.md`, Phase 22 carry item 18). The comparison against `a58cc87` decides whether the 21A failures are the runner's disk or the code. Quick cells' margins to their limits are in the plans' summaries (for example 21A-24a: N=32 cells over their limits on the base too).

## 6. Reviews (D-21-21)

Round 1 (2026-12-19), each in an isolated clone with no remote; reports and proving tests kept outside the repo.
- **Gemini** (whole diff, `60c9ea9`): 6 findings beyond the board's same-day decisions (which 29d and 29e had already built): (1) a hash-pinned launcher in a command-scoped `Defaults` read as not applying; (2) a `progressToken` past the 32-key cap still relayed; (3) a plan commit refused for D9 or supersession took a token or lost its record; (4) the gate's own Node refused when named `nodejs` or `node22`; (5) the reconcile's commit mapping; (6) a watch hold's rules. All verified (its 17 proving tests failed on the reviewed head) and fixed: fix15 (1, 4), fix16 (2, 3, 5, 6).
- **Fresh Claude** (separate-user check and `_meta` rules, `0789e55`): F1 = Gemini's (1), plus `runchroot`; F2 an upstream's inherited working directory judged by nothing; F3 a missing absolute argument skipped (and `:` lists). All fixed in fix15. No `_meta` leak found (caller keys, result keys, progress across callers, evidence profiles, relay bounds). Probe on SDK 2.6.0: a task-augmented `tools/call` is ignored and run normally in build, wrap and proxy; a held tool stays held and runs once after approval; `tasks/*` answer `-32601`; HTTP not probed.
- **Real sudo** (1.9.15p5, in a container, fix15): a digest written in `Defaults!` itself is a syntax error (that line is skipped, so Gemini's three direct cases never applied); a digest in a `Cmnd_Alias` applies when it matches (the real fail-open); other spellings of the launcher's path (`//`, `..`, `/./`, a linked directory) also apply. Any command-scoped `Defaults` path whose file name is the launcher's is now judged as possibly applying; vector 12 gains three cases matching real sudo.
- **Nits left:** relative option paths of a declared program (2.1); a misbehaving upstream answering with a task handle is recorded `completed` with an empty result (passes no gate stage); `doas` numeric targets read by name (fails closed as `unreadable`); a lexical `inside()` for an outside file sink (not reachable with an absolute, link-free `journal.dir`); a missing relative argument that leaves the working directory (`../../tmp/x`).
- **Wording:** draft §2.2's "or every engine's hits" for watch `rulesFired` read loosely for holds; the code follows §2.2's "what enforce would record" and §4's hold rule, and `docs/contracts.md` now says so.

Round 2 (2026-12-19, the fix diff `0789e55..f07cd1a`): both reviewers found all round-1 findings fixed except F3 (missing argument paths): a gap (a `:` list whose first part is relative, a missing relative argument under an agent-writable directory) and false positives (`/api/v1`, a subdirectory the upstream creates, a missing file inside `upstreamCode`). fix17 replaced F3's rule: every `:` part is resolved, a missing part is judged by its nearest existing directory by owner, and directories passed through and left are judged too.

Round 3 (final, 2026-12-19, `f07cd1a..c4c128c`): Gemini: all four round-2 items fixed, no new defect; common non-path arguments (`https://api.example.com/v1`, `http://localhost:8080/mcp`, database URLs, ARNs, timestamps) pass. Claude: all fixed; R3-1 (minor, fail-closed): a missing file under a gate-owned 0755 directory (systemd's default `StateDirectory=`) was refused on the first start only, protecting nothing; fixed in fix18 by judging that directory as an existing path's directories are (no group or other write), with the docs to match. The review cap (3 rounds) is reached; no further round.

## 7. Close-out items (2026-12-18)

- **29a, merged** (`1c82a7d`, `f89b923`; `21A-29a-SUMMARY.md`): (1) a result `_meta` key is a host-action key on its last non-empty `/` segment, so `x/www_authenticate/` and `a/b/www-authenticate//` are removed; only this rule reads segments. (2) A declared upstream's absolute paths inside options before `--` (`--x=/y`, `-I/x`, clusters such as `-wI/x`) are judged as an absolute argument is. Known false positives, fail-closed: an option naming a writable directory (`--log-dir=/tmp` fails `mode`) or a path a service account owns (fails `upstream`); `--prefix=/api` is judged only when `/api` exists. (3) The declared detail in `mcpack enforce check`: **not built**, it would change signed text (§1.8's flags, the amendment's "the command is unchanged"); board question 8.
- **29b, merged** (`c26a1bd`, `e56013f`; `21A-29b-SUMMARY.md`): (1) the SDK client deletes a call's progress handler when the result arrives and dispatches same-read notifications a microtask later, so they're dropped: 0 of 4 on SDK 2.4.0 and 2.5.0, 4 of 4 on 2.6.0; MCPack relays exactly what the client delivers (test `progress-burst.test.ts`); known-limit text in `docs/watch-mode.md` and the CHANGELOG. (2) An unsafe-integer `progressToken` fails the SDK's `z.number().int()` schema and the SDK drops the request unanswered, at `a58cc87` too; through MCPack it never hangs: stdio and the HTTP edge answer `-32600` at once (HTTP 400), no relay slot held (tests in `eras.test.ts`). Two SDK issue drafts are kept outside the repo, not filed (board question 9).
- **fix13, merged** (`eebe34b`): `test/holds.test.ts`' limits harness fixed every call at 2026-12-16 12:00 UTC while its store checked hold expiry (24 h) against the system clock, so from 2026-12-17 12:00 UTC every hold was refused (33 tests, on every SDK version). Test-only: the gate reads time from the store's own clock, the one expiry uses (`src/gate.ts:698`). The harness's store now gets a clock fixed at the test's time; a new test runs a year ahead; the whole suite run one and five years ahead found no other expiring fixture.
- **29d, merged** (`4aca311`, `aec1f39`; board decisions 5 and 3): watch `authorized` and `completed` records name `call.plan?.id ?? null`, enforce's rule; enforce records unchanged; the 21A-23 held vectors are enforce records and don't move (the watch W vector grows 20 bytes with a plan, same cut). Watch no longer sets `CallContext.remaining`; the type keeps it. The conformance corpus still sends `remaining`, which the type allows.
- **29e, merged** (`313c8ad`, `465b346`, `99f776e`; board decisions 2, 10 and 4): `npm_` matches in any letter case in the launch-sensitive check and the `sudo` `env_keep` judge (the other prefixes stay case-sensitive: Node, the dynamic loaders and bash read theirs as written); an `allowedHosts` or `allowedOrigins` entry with an ASCII capital is refused when the HTTP edge or the approver listener is made (`src/transport/allowlist.ts`); the developer approver is documented inert in 2.0.
- **SDK 2.6.0 (released 2026-12-17)**, the "latest 2.x" CI cell from the next push: the suite (7,078 tests), typecheck, build, the rc18, rc19 and rc21a self-checks and `example:e2e` pass on both SDK sets after fix13. Its changes against MCPack: `-32603` to `-32602` not affected (only a malformed `tools/list` changed; MCPack matches neither code); `outputSchema` not affected (MCPack's three tools declare none); host and origin allowlists **affected**: an `allowedHosts` or `allowedOrigins` entry with capital letters matches nothing on 2.4 and matches case-insensitively on 2.6 (`src/transport/http-edge.ts`, `src/approver/listener.ts`; tests pin both); board question 10.

**The final 21A code (2026-12-22; `6de738b`, `fa04e0f`, `0eae2d4`, `7f5fba3`, `1de13b2`, `37921bf`, `a6a55dc`).** Acceptance criteria ticked in `21-CONTEXT.md`.
- **What changed:** a missing argument's failure names the argument and the fix (fix19); argument text that may hold a secret isn't shown (fix20, the draft's Amendment 2); the added text says "below it" (fix21); the SDK server and client minimum stays `^2.4.0`, development on 2.6.0 (29g, 29h); enforce mode on WSL is labelled experimental.
- **CI on `37921bf`:** 16 of 16 jobs (run 51195934533), the SDK 2.4.0 floor and the latest 2.x included. `a6a55dc` changes one text, two tests and a doc sentence after it.
- **The lead's runs on `37921bf`:** rc18 90, rc19 83 and rc21a 32 checks pass on Linux (Docker, Node 22.24.0); `test:multi` 81 pass, 11 skipped; `example:e2e` 23 of 23; the full suite on macOS 26.2 (arm64), 7,195 pass, 19 fail, 3 skipped. The same 19 fail with SDK 2.4.0 on `6de738b`, and none fails in CI (Linux).
- **QA** (one pass, fresh Opus agent, `3486ae8..37921bf`): nothing serious, four minor. 500,000 simulated layouts and 43 real cases in enforce and watch mode (separate users in Docker) gave no change of status, check, order, path set or count, and no secret in MCPack's own text. Installs from the packed tarball work on SDK 2.4.0, 2.5.0 and 2.6.0. Fixed in fix21: the wording, two test gaps, a doc sentence on the upstream's own stderr. **Left:** when the working directory is another user's, `upstream` can name a harmless argument (`--verbose`); `owner` and `mode` report the working directory itself.
- **Not checked:** enforce mode with separate users on real macOS (run later, section 4: it doesn't start), WSL, a real `sudo` start on this code.

## 8. Stricter than the signed draft, for the board's sign-off

The page `docs/contracts.md` describes the code; the signed draft (`21A-CONTRACTS-DRAFT.md`) says less in these places. None contradicts it, none changes a signed format or a decision, and each is fail-closed: none turns a `fail` or `unreadable` into `pass`. The list is Appendix B.5 of `ADR-004-v1-HISTORY.md` (18 items) plus two additions from the CTO's notes.

**Count: 25 items (18 from B.5, 7 added), of which item 18 is fixed in this plan (plan 29c, `9facc8b`), so 24 stand. Items 21 and 22 were started by the board on 2026-12-18 ("start step 2"); items 1 to 22 were accepted by the board on 2026-12-19; items 23 to 25 come from review round 1 and were accepted by the board on 2026-12-21 to 22, item 25 with no exceptions in 2.0 and a clearer error text still to be built (`21-CONTEXT.md`, "Board decisions before the final 21A code").**

| # | What the code does | Draft section | Source |
|---|---|---|---|
| 1 | The `sudo` check treats `env_check` like `env_keep`, lets `env_file`, `restricted_env_file` and `runchroot`/`CHROOT=` loosen a grant, refuses a file with CRLF line ends, and refuses ("can't be judged") on constructs it can't read | 1.4 (open item 4) | B.5 item 1; 21A-14; `src/enforce/sudo/defaults.ts`, `sudoers.ts` |
| 2 | `privileges` also fails on a saved group ID of 0 (`Gid:` in `/proc/self/status`) and compares runtime groups (docker, podman, lxd, kvm, the rest of the list) as a list, in any case | 1.4 (open item 2) | B.5 item 2; CTO note on 21A-11; `src/enforce/checks/privileges.ts` |
| 3 | `ancestor_user` is `unreadable` when `/proc` hides an ancestor's IDs (`hidepid`) and walks at most 4,096 ancestors | 1.4 | B.5 item 3; `src/enforce/checks/ancestor-user.ts`, `account-io.ts` |
| 4 | An enforce copy refuses any approver socket under the temporary directory, the no-journal default `<tmpdir>/mcpack-<uid>/approver.sock` included (the draft names only the fallback past 103 bytes: same reason, same text); a given `socketPath` directory is judged by the same walk | 1.9, A-14 (B-21A-16) | B.5 item 4; CTO note on 21A-12b; `src/approver/listener.ts`, `src/enforce/socket.ts` |
| 5 | A proxy upstream's native form is identified by a strict header test (this machine's own ELF or Mach-O file and processor) and a refused list wider than the draft's (board decisions Q1, Q2, 2026-12-16) | 1.3 | B.5 item 5; 21A-13b; `src/enforce/binary.ts`, `refused-names.ts` |
| 6 | `declaredPrograms` (the board's amendment) skips the refused list, the form test and Node's option allow-list and reports `declared`; its detail is printed nowhere in 2.0 and `mcpack enforce check` can't show it (29a found that showing it changes signed text; board question 8) | Amendment (board, 2026-12-16) | 21A-13c; `src/enforce/checks/upstream.ts` |
| 7 | A secret file is refused when its bytes aren't UTF-8 or can't be read (`can't be read (<code>)`); an empty value is allowed; POSIX only | 1.3 (B-21A-19) | 21A-13a; `src/proxy.ts` |
| 8 | `launcher` never compares `argv[0]`; the script's index is `1 + execArgv.length`; an environment difference is reported by its count, never a value | 1.2 | 21A-13a; `src/enforce/checks/launcher.ts` |
| 9 | A watch open-plan entry's `auto` means "enforce mode would have approved it". (Until 29d also: a watch copy gave `CallContext.remaining` and a watch record of a planned call carried `planId: null`; both changed by the board's decisions 3 and 5, 29d `aec1f39`, `4aca311`.) | 2.5, 2.3 | CTO notes on 21A-17b and 21A-24b; `src/plans/admission.ts`, `src/plans/plan-store.ts`; 21A-29d |
| 10 | The watch operator line is logged once per copy, at the first `createApproverListener()`; the watch listener checks its options but reads no developer token file | 2.6 | 21A-20; `src/approver/listener.ts` (`startWatchApproverListener`) |
| 11 | The progress relay counts "32 queued" as 32 sends outstanding, newer dropped (a serialised queue lost a handler's last report); a notification with a bad `total` is dropped whole; a token with no `progress` channel counts as dropped; "one active token per stdio connection" means one live call per token | 3.4 | CTO note on 21A-22; `src/meta/relay.ts` |
| 12 | A rulebook refuses reserved names in any letter case and an empty `chars`; a safe integer, a negative one included, is a relayable progress token | 3.2, 3.3 | 21A-21a, 21b; `src/meta/keys.ts`, `rule-format.ts`, `classify.ts` |
| 13 | A result's `_meta` is filtered on any content part with an object `resource`; an emptied `_meta` stays `{}`; a `_meta` that isn't a plain object is left alone | 3.7 | 21A-24a; `src/meta/result.ts` |
| 14 | `hold.too_many_rules` is checked before the other hold checks; a stage-8 `denied` record keeps `args` when it fits; `hold.approvers_incompatible` lists every engine's hits without de-duplication; the digest's members are named `rules` and `engine` | 4, 5.3 | 21A-16a, 21A-07b; `src/holds/admit.ts`, `hold-store.ts` |
| 15 | A journal with a `gap` record of the cause `'unrecorded'` is refused as damaged, and `gapCount` is gone | 2.7 (B-21A-17) | 21A-08a; `src/journal/format.ts` (`GAP_CAUSES`) |
| 16 | `mcpack enforce check` fails `wsl` on WSL (it reads no declaration), reads groups with `id -Gn <user>`, and refuses a `--policy-root` that isn't a directory | 1.8 | 21A-15; `src/enforce/checks/wsl.ts`, `cli.ts` |
| 17 | The tamper alarm in the report follows the checkpoint store in watch mode as in enforce mode | 1.6 | 21A-10, 21A-20; `src/serve.ts` (`tamperAlarmOf`), `src/enforce/report.ts` |
| 18 | `PERSISTED_LIMITS`' doc comment said a call whose worst-case `authorized` record wouldn't fit is denied at hold time. **Fixed in plan 29c** (`9facc8b`): the comment, and its copy in `docs/contracts.md` section 2.4, now say hold admission measures the `held` record and the run's `authorized` record at their exact sizes (`record_too_large`); `test/contracts-doc.test.ts` passes | 5.3 (B-21A-21) | B.5 item 18; CTO note on 21A-27b; `src/contracts.ts` |
| 19 | **(added)** The `sudo` check reads `/etc/sudo.conf` under the policy root: a `Plugin` line naming a policy other than `/etc/sudoers` is `unreadable`; `Set developer_mode` true (on, yes, 1, any case) is `fail`; the reader follows real sudo 1.9.15p5's comment and keyword rules | 1.4 (open item 4; "decided" by the CTO on 21A-14's concern 1) | 21A-14-SUMMARY; `src/enforce/sudo/sudoconf.ts`, `judge.ts` |
| 20 | **(added)** Detail texts the draft doesn't give: three for `ancestor_user`, one for `/run/WSL` (a WSL mark), and the container-runtime group list; documented in 27c | 1.4 | CTO notes on 21A-11; `docs/enforce-mode.md`; `src/enforce/paths.ts`, `checks/ancestor-user.ts` |

| 21 | **(added, 29a)** A result `_meta` key is a host-action key on its last non-empty `/` segment (`x/www_authenticate/` is removed) | 3.7 | 21A-29a; `src/meta/result.ts` |
| 22 | **(added, 29a)** A declared upstream's absolute paths inside options before `--` are judged as absolute arguments (the amendment said "an argument that carries a path inside an option isn't a path"); false positives listed in section 7 | Amendment (board, 2026-12-16), "What the operator vouches for" | 21A-29a; `src/enforce/checks/upstream.ts` (`optionPaths`) |

| 23 | **(added, review round 1)** A command-scoped `Defaults` whose command path has the launcher's file name, in any spelling or behind a digest, is judged as possibly applying; a digest written in `Defaults!` itself is refused | 1.4 (`sudo`) | fix15 `e1739ef`; `src/enforce/sudo/judge.ts`, `sudoers.ts` |
| 24 | **(added, review round 1)** An upstream's inherited working directory (`launcher.cwd`) is judged like a given `cwd` | 1.3 | fix15 `1a5ec0f`; `src/enforce/checks/upstream.ts` |
| 25 | **(added, review round 1; reworked in round 2, fix17; round 3, fix18)** An argument path that doesn't exist yet is judged (the draft judges existing paths only). Each argument, whole and split on `:`, is resolved (a relative one against the working directory, then through links); a missing part is judged by its nearest existing directory (root's or the gate user's: not writable by group or others, as an existing path's directories are, fix18; another user's: `upstream` fails), and a file's directory (a path through a file) and a directory or link passed and left on the way by owner, as existing paths (the gate user's: private, no group or other access). A route (`/api/v1`), a file in a directory the program creates under root's directory or the gate user's (0755 included), a missing file in a code tree, words and URLs pass. Fail-closed cases that remain: a missing path under a directory others can write (`/tmp/out.json`, correctly refused); through a file in the gate user's directory that others can read (0755); reached through `..` or a link out of a directory that fails the same rule (another user's, one others can write, the gate user's that others can read); a URL whose `//host` is a directory that fails the rule (`http://tmp/x`) | 1.3 | fix15 `b69ab45`, fix17, fix18; `src/enforce/checks/upstream.ts` |

Not in this list, because the code does what the draft says (the host-action rule was here until 29a tightened it: item 21), the board's call, section 9 item 7).

## 9. Board questions

10 questions. Each answer is the board's. Where a CTO note gives a recommendation it is stated; where none exists, none is invented.

1. **Sign-off on section 8** (19 standing items). Options: accept all; or name items to loosen or document differently. CTO: accept (each is fail-closed; none changes a signed format or decision).
2. **The `npm_` prefix in any case** (CTO note on 21A-13a). The launch-sensitive list is [DOCUMENTED; the list only grows], so growing it is the board's call. npm reads `NPM_CONFIG_*` in any letter case; the documented `npm_` prefix matches case-sensitively. Options: (a) match the prefix in any case; (b) keep case-sensitive. CTO: (a). Impact meanwhile is low: the reference launcher's `env -i` passes only `PATH` and `HOME`, `config.enforce.env` is compared exactly with `process.env`, and npm isn't in the launch chain.
3. **`CallContext.remaining` in watch only** (CTO note on 21A-17b). ADR-004 v1's optional field is set only in watch ("from the limits alone", draft 2.5); enforce has never set it (since Phase 18). Options: (a) subtraction: watch doesn't set it, and the docs say 2.0 leaves it unset; (b) enforce fills it in 2.1 (limits minus usage, read at stage 7); (c) keep as built. CTO: (a) (one context shape in both modes; no engine can depend on a watch-only value).
4. **Remove the developer approver in 2.0** (CTO note on 21A-17a). It approves nothing in 2.0: Q3 makes it mean watch mode, and a watch copy makes no holds; `config.developerApprover` only changes the report. Options: remove it in 2.0 (a breaking change while 2.0 is unreleased costs nothing); or keep it, documented as inert, until 2.1's same-user story. The note frames removal as the subtraction candidate and gives no stronger recommendation.
5. **Watch records' `planId: null`** (CTO note on 21A-24b). A watch copy's `authorized` and `completed` records carry `planId: null` even for a call that presented a matching plan; the draft doesn't say what a watch record names. Candidate: record the plan the call would have used. The note also asks to confirm that 21A-23's vectors are enforce records so the field's size doesn't move them. Options: record the plan; keep `null` and document. No recommendation beyond "candidate".
6. **`sameUserCheckReady`** (Q14; D-21-22). Flipped to `true` only on the board's explicit OK, in a commit that changes only the flag, `test/release-guard.test.ts:188-196` and the guard's refusal texts (`scripts/release-guard.mjs:48-56`). The evidence Q14 asks for: the `separate-user` CI job green (section 3), every ADR-001 startup-check test passing (T-J2, T-J4 (i) to (vii), T-J5, T-J6), one board run on WSL and one on macOS (both dropped by the board, 2026-12-22; section 4), and the review (section 6, PENDING). Options: **flip** (releases are no longer blocked by this switch) or **hold** (the guard stays on until 21B). The plan lists no CTO recommendation; the evidence isn't complete yet.
7. **The host-action name on its last non-empty segment** (CTO note on 21A-24a; 29a is building it). Only removes more; the board's call. CTO: tighten.

8. **Where to show a declared program's detail** (29a item 3, not built). Options: (a) a new `mcpack enforce check` flag (changes §1.8 and the amendment's "unchanged"); (b) the detail in §1.6's startup line (changes a signed line); (c) `metrics().copy.enforcement` or the writer record (signed formats); (d) a separate new [DOCUMENTED] startup line after §1.6's; (e) defer to 2.1, as the CTO note on 21A-13c first had it. CTO: (e): the operator wrote the declaration in their own configuration, and every choice that shows it now changes a signed format.
9. **File the SDK issue drafts** (29b). The dropped progress report is fixed in SDK 2.6.0, so that draft is moot; the unsafe-integer `progressToken` draft (the SDK drops a request whose token fails its schema, unanswered) still stands but never reaches MCPack's transports. CTO: file the second, drop the first. Filing is an outside action: the board's OK.

10. **Allowlist entries with capital letters** (fix13). The same configuration refuses on SDK 2.4 and admits on 2.6, so behaviour depends on the installed SDK. Options: (a) refuse such an entry at startup (`MCPack: …`, write host names in lower case), the same on every SDK; (b) lowercase entries before passing them; (c) leave it to the SDK and document it. CTO: (a): it fails at startup like every other config mistake and needs no claim about how either SDK compares the request's header.

**Answered by the board, 2026-12-19** (`21-CONTEXT.md`, "Board decisions at close-out"): 1 accept all 21; 2 any case; 3 dropped from watch; 4 keep, documented inert; 5 record the plan; 6 flip after the board's WSL and macOS runs; 7 folded into 1; 8 deferred to 2.1; 9 file the `progressToken` issue only, text shown first; 10 refuse at startup. Reviews: Gemini, then a fresh Claude pass.

**Decided by the board, 2026-12-21 to 22** (`21-CONTEXT.md`, "Board decisions before the final 21A code", with acceptance criteria): (1) the WSL live run isn't required for question 6 or a release, and enforce mode on WSL is labelled experimental; (2) section 8 items 23 and 24 accepted; (3) item 25 accepted, its error to name the argument and the fix; (4) 21B: the tool server can run as its own OS user; (5) the SDK server and client peers go to `^2.6.0` (reversed later that day: they stay `^2.4.0`, and MCP tasks come in 2.1 as an optional feature that needs SDK 2.6); (6) the macOS run is done in a VM and recorded as one. So question 6 now waits for the macOS run alone, then the board's OK.

**Standing stops** (plan 29 `board_checkpoint`, not questions): a judged-latency miss; a review finding that would change a signed contract or decision (none known yet); the merge of the phase PR into `main`.

Answered already (2026-12-16, `21-CONTEXT.md`): Q1 (the refused list's additions, adopted in full), Q2 (the strict native header test), Q3 (the reference layout's home is root's, option (a)), declared programs (the per-upstream override), HTTP upstreams in 21B, the README roadmap keeps cluster mode.

## 10. External checks at close-out (D-21-23, plan 29)

Checked **2026-12-18** (the MRTR and tasks drafts, and the SDK release; the start-of-phase check, `.planning/MCP-TASKS-FOR-HOLDS.md` and D-21-23, found that the client trigger had fired and the 21A contracts don't change).

**MRTR.** SEP-2322 is Final; MRTR is in the published revision 2026-07-28 and the draft page describes it as the pattern that replaces server-initiated requests; `input_required` with `inputResponses` on a retry; every result carries a required `resultType` ("complete" or "input_required"). Sources: https://modelcontextprotocol.io/seps/2322-MRTR.md, https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr, https://modelcontextprotocol.io/specification/2026-07-28/changelog, https://blog.modelcontextprotocol.io/posts/2026-07-28/.

**MCP tasks.** Tasks left the core protocol in 2026-07-28 and are an official extension, `io.modelcontextprotocol/tasks` (SEP-2663, Final, created 2026-04-27; SEP-1686 is history only). Sources: https://modelcontextprotocol.io/seps/2663-tasks-extension, https://modelcontextprotocol.io/specification/2026-07-28/changelog, https://aaif.io/blog/handle-long-running-mcp-tool-calls-with-the-mcp-tasks-extension.

**The draft changelog** (read 2026-12-18, "Changes since the most recent release"): the only entries are the OAuth Client ID Metadata Document reference moving to `draft-ietf-oauth-client-id-metadata-document-03`, and `_meta` restored on `CreateMessageRequestParams`, `ElicitRequestFormParams`, `ElicitRequestURLParams`, `ElicitResult` and `ListRootsResult` (#3468). Nothing on MRTR or tasks beyond 2026-07-28. Source: https://modelcontextprotocol.io/specification/draft/changelog.

**SDK 2.x releases** (npm registry and release notes, 2026-12-18): `@modelcontextprotocol/server` **2.6.0** and `@modelcontextprotocol/client` **2.6.0** (both 2026-12-17; 2.5.0 was 2026-12-08, 2.4.0 2026-10-23); `@modelcontextprotocol/node` **2.1.3** (2026-12-17; 2.1.2 was 2026-10-23). Sources: `npm view @modelcontextprotocol/server`, `client`, `node` (version times), https://github.com/modelcontextprotocol/typescript-sdk/releases.

**Changed since the start of the phase (D-21-23 recorded server 2.5.0 as latest on 2026-12-13), and relevant to 21A:**
- Server and client **2.6.0** ship an experimental Tasks extension (`TasksExtension`, `TasksClientExtension`; protocol 2026-07-28 only). This is the revisit trigger "an `@modelcontextprotocol/*` 2.x release with a tasks runtime" in `MCP-TASKS-FOR-HOLDS.md`. It doesn't affect 21A (tasks for held calls is the 2.1 first item), but the trigger has fired: the CTO's note in `MCP-TASKS-FOR-HOLDS.md` is due. PENDING.
- Server 2.6.0: invalid params on spec methods now answer `-32602` instead of `-32603`. MCPack's wire tests that match on the code, if any, need a check on 2.6.0. PENDING (run the SDK-latest CI job and the rc harnesses against 2.6.0).
- Server 2.6.0: `McpServer` no longer validates a non-final result (`input_required`, a task handle) against `outputSchema`; client 2.6.0 `callTool` with `allowInputRequired` returns `input_required` for tools that declare an `outputSchema`. Relevant to the MRTR prompt (Phase 18) only if a tool has an `outputSchema`; PENDING a test on 2.6.0.
- Server 2.6.0: host and origin allowlist matching is case-insensitive and a string allowlist is read as one hostname. Relevant to the HTTP edge only if MCPack passes such lists to the SDK; PENDING a check.
- Measured by 29b (section 7): client 2.6.0 delivers progress written in the same read as the result (4 of 4; 2.4.0 and 2.5.0 deliver 0); the unsafe-integer `progressToken` is still refused by the schema and dropped unanswered by the SDK server.
- MCPack's peer floor stayed `^2.4.0` when this was checked; the board raised it to `^2.6.0` on 2026-12-22, then kept `^2.4.0` later that day (`21-CONTEXT.md`, decision 5).

## 11. Phase 21B carry list

Order set by the board (2026-12-16): HTTP upstreams first.

1. **HTTP upstreams, the lead item of 21B's contracts draft** (board, 2026-12-16; `ROADMAP.md` 21B, success criterion 4): proxy mode to a remote MCP server at a fixed URL over HTTPS only, no redirects; the URL in root's config; the credential in the gate's private files, sent only to that URL and never logged or seen by the agent; the `upstream` check for a URL upstream; at-most-once against a server MCPack can't make deduplicate; `mcpack manifest pins` from a URL; a local HTTPS test server for the example and CI. With it (board, 2026-12-22): **the tool server can run as its own OS user**, without access to the gate's keys or journal (today a stdio upstream runs as the gate's user).
2. **The response hook and sessions:** `RiskEngine.evaluateResponse` and `ResponseContext` (v1 section 0.4, provisional), the projection and the 1 s inline bound, pending markers and loss flags (combined draft items 21, 22, 28, 30), the session's idle time (item 16), retired content keys (item 24), and `CallContext.session`. Hook points are marked in stage 7, the `completed` record builder and `toBackend` (21A-06, 21A-24a).
3. **Cross-tool rules:** the `FlowDetector`, the default extractor `mcpack-tokens@1` (item 14), `dataClasses` on tool rules and the rulebook's session and `flow` rules; the cross-agent data-flow tests (board Q9, Q10); fallback to 2.1 if the draft doesn't converge (board's call then).
4. **The four guarantees' property tests** (item 10; board Q11): scores never decrease, floors hold, hard rules dominate, a session's reach never shrinks; 10,000 seeded cases each, with a failing negative control.
5. **The agent identity review (Q15)** (board, 2026-12-16): whether `Principal` and the evidence records need an agent field apart from `userKey` and `quotaKey`; shape changes before the freeze, additions can wait for 2.x. Input: `.planning/AGENT-IDENTITY-SPIKE.md`.
6. **The ADR-004 freeze for 2.0.0** (Q13): nothing provisional left (a test fails on any PROVISIONAL mark), `SUITE_VERSION` to 2, unknown evidence phases accepted from 2.0.0 (item 11), suite 2 against the packaged exports. In it: the `toolError` flag's mark (built in 21A-05, settled in 21B, v1 section 0.4 item 5) and the `argHash` mark (built as one form for a held call's records in 21A-05, B-21A-10; v1 section 0.4 lists it as provisional).
7. **The live test's cross-agent part** (`docs/live-test.md` has a marked "comes with 21B" section); the `_meta` part's runbook and servers are ready (21A-26).
8. **Combined-draft findings moved to 21B:** G-R3-M1, C-R3-3 (watch's admission records carried as enforce's), C-R3-5, C-R3-7, C-R3-8's loss state, C-R3-9 to C-R3-12 (draft section 11).
9. **Rule-ID prefixes** still without an ID (`response`, `watch` partly, `flow`, `session`): write the ones 21B needs and reserve `flow` and `session` before the freeze (Q-notes 2 of `21-CONTEXT.md`).
10. **Raise `SUITE_VERSION`** with checks for the hook and watch-mode records (`20-PHASE-GATE.md` Phase 21 carry 5).

## 12. Phase 22 carry list

From the CTO notes, `STATE.md` and the summaries. None changes a public contract (ADR-004 freezes in 21B).

1. **`destroy()` takes a free drain duty for its final drain** when no other copy is live (CTO note on fix12). Today a copy that stops without the duty sends no final drain; if it is the last copy, its records wait in the journal until a copy starts again. Documented in `docs/evidence.md` ("After the last copy stops, the sink can be a few records behind the journal"); evidence-first holds, nothing is dropped.
2. **A cross-process lock for the file sink** (20-RV-8), which also settles the sink file replaced while held open (21A-12b; draft R4): today the docs say not to rotate or replace files in the evidence directory while MCPack runs.
3. **Durable-path performance** (board, 2026-12-12: a future phase): the Phase 20 Gp'd N=32 cell, and CI's durable step. CI's limit uses the probe's `fsync_p99` from the start of the session, so a mid-run disk stall isn't allowed for (CTO note, CI on `78a7d92`); decide with the board whether the step retries a cell, reports instead of blocking, or excludes repetitions with a runner flush stall (`20-PHASE-GATE.md` carry item 18).
4. **Before the 2.0 release:** a running copy's unlocked reads stop silently at a batch of a newer journal format (`src/journal/catch-up.ts:281`); make them stop the copy, in `mcpack journal verify` and `accept-truncation` too (21A-02; STATE.md).
5. **The content-key switch's carried list:** a list that doesn't fit one record (over 95 usage windows or 90 admission records) is refused at startup in 21A; partitioning it, the snapshot restating `mcpack/carried` past 4 MiB, and whether a switch carries creation-rate debt alone (STATE.md; draft 2.3, 15).
6. **A docs section on serving agents with their own identity** through 2.0's configuration (the person claim or a person resolver), with what each choice means for quotas and self-approval (board, 2026-12-16).
7. **Phase 20's Phase 22 items** (`20-PHASE-GATE.md`, items 2 to 12, 16, 17; not rechecked here for closure by 21A): the torn-tail bound, the issuer startup check, a key switch's closing records, `policyHash` from `manifest check --json`, the 20-RV-9 and 20-RV-5 items, the generation drain, W7-L1's raw `TypeError`s, the vague-search fallback, the contracts test's gaps, the example's `canonicalise`; the migration guide taking Appendix B (B-20-1 to B-20-21 and B-21A-1 to B-21A-37, plus 21B's) and every CHANGELOG known limit; docs deploy only on a published release.
8. **Open-source security hygiene** (board, 2026-12-14): `SECURITY.md`, a publishing rule for the public repo, the `license` field.
9. **The live test after the phases** before the release (board, 2026-12-13), and a rerun of the CI durable step on `main` to measure its failure rate (board's "to check later and retest").

## 13. 2.1 candidates

1. **Held calls answered as MCP tasks** (`io.modelcontextprotocol/tasks`), off by default: the board's first 2.1 item. Research `.planning/MCP-TASKS-SPIKE.md`, decision `MCP-TASKS-FOR-HOLDS.md`; section 10 notes the trigger has fired.
2. **The Python form of the `upstream` check** (the board, 2026-12-16: "evaluate if we need it"): Python started isolated, MCPack judging the interpreter, the virtual environment and its packages. In 2.0 `declaredPrograms` runs a Python upstream as `declared`.
3. **`binfmt_misc`:** not read; a program a registered handler would run is judged only by its header (21A-13b).
4. **A declared Node's options and a declared `#!` script's interpreter** aren't judged (a declared Node loses the option allow-list; the script's interpreter isn't judged): a follow-up could refuse a `#!` declared program (21A-13c). Paths inside the options are 29a's.
5. **A launcher-scoped `Defaults!<launcher> env_keep = ""`** honoured by the `sudo` check (sudo applies command-scoped `Defaults` after global ones, by type, not by line order), which would spare macOS operators the stock `HOME` edit (CTO note, 2026-12-16).
6. **Required approvals for multi-engine holds** (combined item 27; the board, 2026-12-14): in 2.0 a call two engines hold for different approver roles is refused (`hold.approvers_incompatible`); optional fields can be added without a break. Also G-R3-B3, C-R3-6.
7. **Exact answers after a hold or plan write times out:** 21A answers `UNAVAILABLE` with no record; a retry after the original was approved makes a fresh hold, a dedupe hit can read a queued hold that never lands, and a late plan is orphaned until it expires (draft 2.7).
8. **Budgets at more than one level** (agent, person, accountable entity) and a Workload Authorization Grant example with an external authorization server (board, 2026-12-16).
9. **Self-approval per role**, lowercase proxy `env` names, several upstreams, upstream auto-restart and the other proxy items in STATE.md "Later".
10. **A cluster mode** (copies on several machines): the first item after 2.0 (README roadmap, board 2026-12-16).
11. **Unverified in 21A** (draft section 10): systemd's `LoadCredential=`, pnpm's `--package-import-method=copy` and Yarn Plug'n'Play against the launch chain, `sudo` with a missing `@include` file.

## 14. Known issues and accepted limits

- **The durable latency step on runner disks.** CI's step fails intermittently from runner flush stalls (section 5). The `a58cc87` comparison found no clear slowdown in the durable cells (section 5), so there is no sign that 21A causes those failures; the board has the durable-path work for a future phase.
- **One intermittent test failure, explained after the merge (PR #15): a flaw in the test** (section 3): `test/duties.test.ts`, the resigned drain duty with a checkpoint append that never settles. Shown: with the test's 100 ms durable wait and no retry timer, a disk stall over 100 ms in the startup claim leaves the copy without its duties, so it never sends evidence or a checkpoint; a 300 ms stall there gives the CI failure at the same line. Inferred: that such a stall is what happened in CI. A deployment's retry timer claims the duties again (about 5 s after startup with a 2.5 s stall, nothing lost); a new test pins the recovery. The first suspicion (an append before the test arms the hang) was ruled out.
- **Progress reports are advisory.** On SDK client 2.4.0 and 2.5.0 the client between MCPack and an upstream drops progress written in the same read as the result, so an upstream's last reports can be lost (fixed in 2.6.0; MCPack relays exactly what the client delivers, 29b). An unsafe-integer `progressToken` gets `-32600` at once from MCPack's stdio and HTTP transports; it hangs only an SDK server used directly in process.
- **MRTR approvals are invisible to the model** (17-20 finding 2; STATE.md): after an MRTR approval the model never sees the hold, and MCPack's audit log is the record; an option is a short line in the result of a call that ran after approval.
- **After the last copy stops, the sink can be a few records behind the journal** (fix12; documented).
- **One machine.** Every copy of a deployment runs on one machine and shares `journal.dir` (D-19-44).
- **A 21A journal can't be opened by earlier `main` code** (format 2; B-21A-5), and a development journal's pre-21A holds and plans end at the first 21A start (B-21A-29).
- **Enforce mode needs a separate OS user** (Linux; experimental on WSL; doesn't start on macOS, issue #13); every same-user run is watch (B-21A-1). The documented unverified marks on the operator pages (`docs/enforce-mode.md`) remain until the board's runs.
- Nothing is released; `sameUserCheckReady` is `false`.

## 15. The draft's open items (section 8): where each went

Owners from `21A-PLAN-OUTLINE.md` (section 2, and the coverage table in section 5). Each takes the draft's recommendation; N11 takes option (a). Commits are the plans' merge commits into the phase branch.

| Open item (draft section 8) | Built by | Merge commits |
|---|---|---|
| 1. The launch chain and its credentials | 21A-13a, 21A-13b | `4a6ecbf`, `74a9d90`, `40bbd2c`, `e4e99c7` |
| 2. The gate's own privileges | 21A-11 | `958acb7` |
| 4. Privilege rules (`sudo`, `doas`) | 21A-14 | `2ba0d93` |
| 5. Progress `message` dropped in 2.0 | 21A-22 | `d8342f0` |
| 6. Result `_meta` | 21A-24a | `463159c` |
| 7. `ctx.meta` a frozen copy; `ctx.reportProgress` a no-op once settled | 21A-22 | `d8342f0` |
| 8. The watch listener never listens | 21A-20 | `4355d3e` |
| 9. Approvals in a watch copy (`'watch_mode'`) | 21A-20 | `4355d3e` |
| 12. `mcpack enforce check` | 21A-15 | `4f8990a`, `7ff236c` |
| 13. Skipped cumulative checks | 21A-17a, 21A-17b, 21A-19 | `fc339d3`, `3183363`, `0b602e7` |
| 15. Call-side scores merged by maximum | 21A-06 | `5091b91` |
| 17. Fitting records | 21A-07a | `e0e059f` |
| 18. Rules 1, 2, 2a, 10 and 11 in watch | 21A-21a, 21A-21b | `b1fa20e`, `5f5e121` |
| 19. Plans in watch | 21A-19 | `0b602e7` |
| 20. `ancestor_user` walks the tree | 21A-11 | `958acb7` |
| 23. Static principal over HTTP refused in every mode | 21A-09a | `1fcfcdb` |
| 25. Approvals from another machine through a TLS proxy | 21A-25 (CI job), 21A-27c (docs) | `3b21fe8`, `91f3eaa` |
| N1. `toolError` in 21A | 21A-05 | `2b46041` |
| N4. The `cut` field | 21A-07a | `e0e059f` |
| N5. `toolsCannotActAsGateUser` | 21A-11 (the `declaration` check covers `DECLARATION_NAMES`, `toolsCannotActAsGateUser` among them) | `958acb7` |
| N6. A rule's alternates under an engine's role | 21A-16a | `66a59e0`, `20544aa` |
| N8. Hold admission's stateless checks in watch | 21A-17a | `fc339d3` |
| N9. Quick latency cells; one judged run | each plan's quick gate; 21A-29 (judged gated and durable runs, unconditional by CTO decision) | judged runs: PENDING |
| N10. `SUITE_VERSION` stays 1 | 21A-03 | `ce7e668` |
| N11. A deployment with neither rulebook nor risk engine: option (a) | 21A-17a | `fc339d3` |
| N12. The generation fence | 21A-04, 21A-08b | `691d137`, `102c9b2` |
| N13. The board's runs reach enforce | 21A-28 | `b76554f` |
| N14. No handler timeout in watch | 21A-17a (docs 21A-27c) | `fc339d3`, `91f3eaa` |
| N15. Holds and plans from before 21A | 21A-02, 21A-16b | `e2bd4a0`, `6dbf94c` |
| N16. What copies must agree on | 21A-03 | `ce7e668` |
| N17. The hold limits | 21A-07b, 21A-16a | `956279b`, `66a59e0`, `20544aa` |
| N18. Credentials before the pins (order accepted) | 21A-09b, 21A-13b | `638e0bc`, `74a9d90`, `40bbd2c`, `e4e99c7` |
| N19. Node's options by allow-list | 21A-13a | `4a6ecbf` |
| N20. A timed-out authorisation | 21A-08a, 21A-08b | `06c7f83`, `102c9b2` |
| N23. Admission after a switch | 21A-18 | `47c8314`, `b0ca2cd` |
| N24. Evidence destinations | 21A-03 | `ce7e668` |
| N25. A file sink outside the journal | 21A-12b | `9a4c65a` |
| Not in 21A (items 10, 11, 14, 16, 21, 22, 24, 28, 30 to 21B; 27 to 2.1) | none | none |
| A-7 (ADR-001 amendments) | 21A-27a | `c7fd42a` |

A-7 (ADR-001 amendments) is the last row above (21A-27a). Fixes merged: `21A-fix1` (`c383fad`, a startup content-key switch over the file store's OS locks), `21A-fix5` (`84701fb`), `21A-fix6` (`556abc9`), `21A-fix8` (`1867fd5`), `21A-fix9` (`78a7d92`), `21A-fix10` (`5212183`), `21A-fix11` (`58cf33f`), `21A-fix12` (`95f0ab5`); `21A-timing` (`a4b6ae5`).

## 16. Board checkpoint

Sections 8 and 9 are answered (section 9). `sameUserCheckReady` **stays `false` until the judged latency run passes** (the board chose this path on 2026-12-22), so 2.0 can't be published before it. The board approved the squash merge of PR #12 into `main` on 2026-12-23 (`d19371b`).
