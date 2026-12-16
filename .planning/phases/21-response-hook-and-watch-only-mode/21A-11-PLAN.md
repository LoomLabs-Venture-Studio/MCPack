---
phase: 21-response-hook-and-watch-only-mode
plan: 11
type: execute
wave: 2
depends_on: ["21A-10"]
files_modified:
  - src/enforce/checks/root.ts
  - src/enforce/checks/privileges.ts
  - src/enforce/checks/ancestor-user.ts
  - src/enforce/checks/wsl.ts
  - src/enforce/checks/developer-approver.ts
  - src/enforce/checks/declaration.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - test/support/enforce.ts
  - test/enforce-accounts.test.ts
autonomous: true
board_checkpoint: "Stop if a check needs to say `unreadable` anywhere but `sudo` and `ancestor_user` (the draft's rule: every other check fails closed), or if a platform read the draft names is unavailable on Node 22.13."
requirements:
  - R-34
must_haves:
  truths:
    - "`root`, `privileges`, `ancestor_user`, `wsl`, `developer_approver` and `declaration` are real checks with §1.4's inputs, passes and failures; their stubs are deleted"
    - "Every status is right: `unreadable` only for `ancestor_user` (`/proc` mounted `hidepid`) and `sudo`; `declared` for WSL with `windowsSideTrusted`; every other unreadable input fails (G21A-4, C21A-6)"
    - "Commands run by absolute path with argument arrays, never a shell"
---
<objective>
The account-level checks (§1.4 rows `root`, `privileges`, `ancestor_user`, `wsl`, `developer_approver`, `declaration`; §1.1 statuses; A-10's account half; B-21A-4 (the developer approver refuses an enforce start); T-J4 (i) through the seam). `launcher` and `upstream` are 21A-13a and 21A-13b, `owner` and `mode` 21A-12a, `sudo` 21A-14.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-11): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-11-enforce-accounts` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
Draft §1.4's table rows for these six IDs and its paragraph after the table (macOS has no capability sets and is `pass` for `wsl`; a gate reparented to PID 1 or in a PID namespace is covered by the declaration), §1.2's declaration statements, §1.6's `<detail>` texts for these IDs, §1.10's list (user IDs, groups and their IDs, capability sets, ancestors, `/proc` files, `osrelease`).
`src/enforce/check.ts` and `src/enforce/io.ts` from 21A-09a and 21A-10: replace each stub by the real function and add the seam members the check reads.
</context>

<tasks>

<task type="auto">
  <name>Task 1: `root`, `privileges`, `ancestor_user`</name>
  <files>src/enforce/checks/root.ts, src/enforce/checks/privileges.ts, src/enforce/checks/ancestor-user.ts, src/enforce/io.ts, src/enforce/check.ts, test/enforce-accounts.test.ts</files>
  <read_first>
    - Draft §1.4 rows 1 to 3 and the group lists the docs carry (administrator groups: `root`, `sudo`, `wheel`, `admin`, ID 0; container-runtime and virtual-machine-manager groups: a [DOCUMENTED] list that only grows, defined here as one exported constant the docs plan mirrors)
  </read_first>
  <action>
    1. `root`: real, effective, saved and file-system user IDs (`getuid`, `geteuid`, `/proc/self/status` `Uid:`; macOS `/bin/ps -o svuid= -p <pid>`): pass when none is 0 and all equal; fail when one is 0, they differ, or one is unreadable.
    2. `privileges`: group names (`/usr/bin/id -Gn`) and IDs (`getgid`, `getegid`, `getgroups`), capability sets on Linux (`CapEff:`, `CapPrm:`, `CapAmb:` all zero): fail on an administrator or container-runtime group, a non-zero set, or any unreadable input; macOS has no capability sets.
    3. `ancestor_user`: walk each ancestor's real, effective and saved IDs from the parent to the top (`/proc/<pid>/status`; macOS `/bin/ps -o ppid=,uid=,ruid=,svuid= -p <pid>`): fail when any equals the gate's user; a process that vanishes mid-walk fails after three walks; `unreadable` when IDs are hidden (`hidepid`, under which the gate user's own processes stay visible).
    4. Each reads through `EnforceIo` members only (user IDs, groups, capability text, `/proc` files, `ps` output); delete the three stubs.
    - Each check takes its subject (user ID, group IDs and names, ancestors) as an input: the gate passes the process's own, and 21A-15 passes `--gate-user`'s; `root` and `privileges` are written that way from the start (plan check m2).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-accounts.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - EN: every row and status of the three checks through the seam: root (each ID 0, differing IDs, unreadable); each administrator group by name and by ID 0, each container-runtime group on the list, each capability set non-zero, an unreadable capability file; an ancestor of the gate's user (T-J4 (i): a stdio client of the gate's own user, a launcher that doesn't exec, the gate user's shell), `hidepid` giving `unreadable`, a vanishing process; macOS `ps` forms.
    - `unreadable` appears in no check but `ancestor_user` here (a test enumerates).
    - On the real machine each check runs (no seam) and returns a result without throwing.
  </acceptance_criteria>
  <done>The gate's own identity, privileges and starter are judged.</done>
</task>

<task type="auto">
  <name>Task 2: `wsl`, `developer_approver`, `declaration`</name>
  <files>src/enforce/checks/wsl.ts, src/enforce/checks/developer-approver.ts, src/enforce/checks/declaration.ts, src/enforce/io.ts, src/enforce/check.ts, test/enforce-accounts.test.ts</files>
  <read_first>
    - Draft §1.4 rows `wsl`, `developer_approver`, `declaration`; §1.2's statement comments; §1.11 item 3 (WSL interop is unverified)
  </read_first>
  <action>
    1. `wsl`: `osrelease` or `/proc/version` containing `WSL` or `microsoft` (any case), a `/proc/sys/fs/binfmt_misc/` entry starting `WSLInterop`, or `/run/WSL`: not WSL passes; WSL without `windowsSideTrusted` fails; WSL with it is `declared`; `/proc` unreadable fails. macOS passes. The check can't see a kernel that hides WSL's marks; the declaration covers it.
    2. `developer_approver`: fails when `config.developerApprover` is set (a same-user convenience, TM-64).
    3. `declaration`: fails when `config.enforce` is absent or a required statement isn't `true`; passes otherwise.
    4. Delete the three stubs.
    - For every seam member this plan introduces, add the healthy answer to `test/support/enforce.ts`'s `enforcing()` so the whole suite stays green (plan check M3). The `developer_approver` check reads the configuration, not the seam: migrate every test that sets `developerApprover` together with `enforcing()` (`grep -rln developerApprover test`) to watch or to a separate approver before this merges.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-accounts.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Each mark alone detects WSL (osrelease, `/proc/version`, the binfmt entry, `/run/WSL`), in any case; `declared` only with `windowsSideTrusted`; a Linux without marks passes.
    - `developer_approver` set fails in watch's report too (the report says why enforce isn't available); not set passes.
    - `declaration` fails for each missing or false statement, and in watch when `config.enforce` isn't given (the watch report lists it).
    - `docs/enforce-mode.md` doesn't exist yet: the group list and the statements' meanings are recorded in code comments for 21A-27c.
    - B-21A-4: a stdio deployment with `config.enforce`, the seam and `developerApprover` refuses startup naming `developer_approver`; the same configuration without `config.enforce` starts in watch and reports it (plan check m7). `declaration` fails, naming the check, when a statement is `false`, absent or the block isn't given (plan check M8).
  </acceptance_criteria>
  <done>The approval channel's and the operator's own statements are checked.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-11-01 | Elevation | The gate runs as, or can regain, root or a privileged group | mitigate | `root`, `privileges` fail closed on any unreadable input |
| T-21A-11-02 | Elevation | An agent's process starts the gate as the gate's user | mitigate | `ancestor_user` walks the whole tree (T-J4 (i)) |
| T-21A-11-03 | Elevation | A same-user developer approver approves its own holds | mitigate | `developer_approver` fails the enforce start |
</threat_model>

<success_criteria>
Six of the eleven checks are real; the stubs for them are gone.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-11-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
