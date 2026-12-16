---
phase: 21-response-hook-and-watch-only-mode
plan: 14
type: execute
wave: 2
depends_on: ["21A-09a"]
files_modified:
  - src/enforce/sudo/sudoers.ts
  - src/enforce/sudo/doas.ts
  - src/enforce/sudo/nss.ts
  - src/enforce/sudo/defaults.ts
  - src/enforce/sudo/judge.ts
  - src/enforce/checks/sudo.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - test/enforce-sudo.test.ts
  - test/support/enforce.ts
  - test/support/sudo-vectors.ts
autonomous: true
board_checkpoint: "Stop if a vector's result in section 1.4's table can't be produced without modelling rule order (the draft says order isn't modelled and a superseded grant fails), or if a vector's statement is internally inconsistent."
requirements:
  - R-34
  - FU-15
must_haves:
  truths:
    - "The reader resolves user, run-as, host and command aliases, matches `%group` and `(:group)` through NSS, follows `@include`, `#include`, `@includedir`, `#includedir`, and evaluates every applicable `Defaults` (global, user-, run-as-, host-, command-scoped) and `runas_default`; for `doas`, the rules of `/etc/doas.conf`"
    - "It judges grants for the gate's user: the user running the gate, or the one `--gate-user` names, never the user running the reader"
    - "All 29 vectors of §1.4 give their stated result; the worst result across lines and files wins (`fail` over `unreadable` over `declared` over `pass`); a missing `/etc/sudoers`, `/etc/doas.conf` or `@includedir` directory is absent; a missing `@include` file fails; `EACCES` or `EPERM` on an existing file is `unreadable`"
    - "`declared` is only an administrator's right (`ALL` or root, explicit or by default; `doas` `as root`), never a pass (FU-15)"
---
<objective>
The `sudo` check, the sudoers and doas reader (§1.4 row `sudo`, "The `sudo` and `doas` reader" and vectors 1 to 29; A-7's FU-15 amendment; A-10; B-21A-27's grant side). T-J6's grant half. This plan is new files only, so it can start as soon as the seam exists.

The comparison with the real tools is the CI job's (21A-25); this plan's tests run the vectors through the seam, so the table must be encoded as data once and reused by the CI harness.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-14): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-14-enforce-sudo` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
Draft §1.4's `sudo` row and the paragraph "The `sudo` and `doas` reader" (including which rows are parser-only: 10, 11, 13, 16, 20, 26, 28 and 29), the 29-row table (every line and result), §1.6's `sudo` detail texts, §1.3 "The grant" (the reference policy with `secure_path`), §10 for what is unverified (the `PATH` keep, `doas`' `PATH`).
`test/support/enforce.ts` and `src/enforce/io.ts` (text files, NSS group members, another user's groups for `--gate-user`).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The sudoers and doas parsers and the judgement</name>
  <files>src/enforce/sudo/sudoers.ts, src/enforce/sudo/doas.ts, src/enforce/sudo/nss.ts, src/enforce/sudo/defaults.ts, src/enforce/sudo/judge.ts, src/enforce/io.ts</files>
  <read_first>
    - Draft "The `sudo` and `doas` reader" paragraph; vectors 3, 4, 5, 12, 14, 23, 27, 29 for the environment rules (`""` for no arguments; `SETENV`, `setenv`, `keepenv`; `!env_reset`; `env_keep` naming or globbing a launch-sensitive name; a launcher grant with no applicable `secure_path`)
  </read_first>
  <action>
    1. Parsers produce grants (subject, run-as user or group, host, command, arguments, tags) from the files read through the seam; aliases resolve; includes follow (an `@include` of a missing file is a `fail`; an `@includedir` that doesn't exist is absent).
    2. `judge.ts` evaluates, for a gate user and a launcher path (`launcher.wrapper`): `pass` when no grant lets another user run anything as the gate's user but the launcher with no arguments and no caller environment holding a launch-sensitive name (`PATH` and `HOME` included; sudo keeps the caller's `PATH` unless an applicable `Defaults` sets `secure_path`); `fail` for any other grant to the gate's user, its ID or a group of its, for a launcher grant allowing arguments or the caller's environment, for one with no applicable `secure_path`, for an omitted run-as list where `runas_default` names a user other than root, a `doas` rule with no target, and a line it can't judge; `declared` for an administrator's right; `unreadable` for an existing file that can't be read or a `sudoers:` NSS source other than `files`.
    3. Rule order isn't modelled: a later `deny`, `!cmd` or exception doesn't rescue a grant (vectors 24 and 25 fail by design); export the vector table as data (`SUDO_VECTORS`) with each row's lines, whether it is parser-only, the expected status and, for compared rows, the native question and the answer that matches, for the CI harness to import.
    - `SUDO_VECTORS` lives in `test/support/sudo-vectors.ts` (29 rows, with each row's parser-only flag); 21A-25's harness imports it, and after 21A-27b a test compares its rows with `docs/contracts.md`'s table (plan check m8).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-sudo.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Vectors 1 to 29 each have a test through the seam giving the stated result, using the fixture names the draft uses (`mcpack-gate`, `mcpack-agent`, `mcpack-admin`, `%mcpack-admins`, `:mcpack-wheel`, `#<g>` filled from a fixture ID); vector 3 both without and with `Defaults secure_path="/usr/bin:/bin"`.
    - `ENOENT` on `doas.conf`, `nsswitch.conf` and an `@includedir` reads as absent, on an `@include` as `fail`, `EACCES` on an existing file as `unreadable`; no `/etc/nsswitch.conf` means `files`.
    - A gate user other than the process's is judged by name or ID (`--gate-user`'s plumbing): a grant for the reader's own user doesn't count.
  </acceptance_criteria>
  <done>The reader judges every grant the draft names, for the right user.</done>
</task>

<task type="auto">
  <name>Task 2: The check and its statuses</name>
  <files>src/enforce/checks/sudo.ts, src/enforce/check.ts, test/enforce-sudo.test.ts</files>
  <read_first>
    - Draft §1.4 `sudo` row's `declared` and `unreadable` column and §1.6's `sudo` details
  </read_first>
  <action>
    Wire `judge` into the registry as the `sudo` check, with the three detail texts (`<file>:<line> lets another user run something other than the launcher with no arguments as the gate's user`; `<file>:<line> can't be judged`; `<file>:<line> includes <path>, which doesn't exist`). `unreadable` and `declared` never show as `pass` and never refuse alone (`declaration` covers them). Delete the stub; the stub seam member `unbuiltChecksPass` is deleted by 21A-15, after the last check lands.
    - For every seam member this plan introduces, add the healthy answer to `test/support/enforce.ts`'s `enforcing()` in this plan so the whole suite stays green while the shortcut still exists (plan check M3); 21A-15 only deletes the shortcut and adds the degrade helper and the guard.
    - The check takes its subject (user ID, group IDs, the files' expected owner) as an input: the gate passes the process's own, and 21A-15 passes `--gate-user`'s (plan check m2).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-sudo.test.ts test/enforce-report.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The check's result in the startup line (`sudo unreadable (config.enforce.declaration covers it)`) for vector 20 (`/etc/sudoers` 0440 root, gate not root) and for vector 26.
    - T-J6's grant half: a grant naming the gate's user for another command, or the launcher with arguments or the caller's environment, refused with `sudo` named, through the seam.
  </acceptance_criteria>
  <done>An administrator's right is declared, a grant to the agent is refused, and nothing unreadable passes.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-14-01 | Elevation | The agent's account can run something as the gate's user beyond the launcher | mitigate | Every applicable grant judged, aliases, groups and defaults resolved, last-match order ignored (a superseded grant fails) |
| T-21A-14-02 | Elevation | The launcher keeps the caller's `PATH` or `HOME` through `sudo` | mitigate | `secure_path` required; `env_keep` of a launch-sensitive name fails |
| T-21A-14-03 | Info disclosure | The reader misjudges a rule | accept | The CI job compares it with real `sudo` and `doas` on isolated policies (21A-25) |
</threat_model>

<success_criteria>
The reader and its 29 vectors are built, with the `sudo` check wired into the registry. `unbuiltChecksPass` stays until 21A-15, whichever of 13a, 13b and this plan merges last.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-14-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
