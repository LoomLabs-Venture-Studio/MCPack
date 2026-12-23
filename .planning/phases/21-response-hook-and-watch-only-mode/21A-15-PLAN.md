---
phase: 21-response-hook-and-watch-only-mode
plan: 15
type: execute
wave: 2
depends_on: ["21A-11", "21A-12a", "21A-14", "21A-13a", "21A-13b"]
files_modified:
  - src/bin/mcpack.ts
  - src/enforce/cli.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - test/support/enforce.ts
  - test/cli-enforce.test.ts
  - test/enforce-config.test.ts
  - test/harness/ph2-timing.ts
  - test/harness/journal-soak.ts
autonomous: true
board_checkpoint: "Stop if `--gate-user` can't judge another user's groups without root (the draft: run as root it reads sudoers and `id -Gn <user>`; capability sets then read `not run here`)."
requirements:
  - R-34
  - FU-14
  - FU-15
must_haves:
  truths:
    - "`mcpack enforce check` is a dry run of `root`, `privileges`, `owner`, `mode`, `sudo` and `wsl` for one gate user over the paths given; the others print `not run here`, a CLI-only word that never appears in the gate's report"
    - "Without `--gate-user` it judges the user running it (which must not be root: `root` fails); with it, that user whoever runs the command; `--policy-root <dir>` reads `sudoers`, its includes, `doas.conf` and `nsswitch.conf` from `<dir>/etc/`"
    - "Exit codes: 0 no check it ran is `fail`; 1 a check failed (an unreadable path, listing or ACL included); 2 usage error; 4 I/O error other than a permission refusal; exit 0 still lists every `unreadable`, `declared` and `not run here` item on its own line; `--json` prints `{ \"checks\": [{ \"id\", \"status\", \"detail\" }] }`"
    - "No unbuilt-check stub remains: `unbuiltChecksPass` is gone and a test fails if any registry entry is a stub"
---
<objective>
`mcpack enforce check` and the removal of the test shortcut (§1.8; §1.10's "No public option enforces as the same user"; A-10; FU-14, FU-15's operator side). Closes the check: after this plan MCPack's own tests enforce through a full healthy seam, not through stubs. It depends on every check plan (11, 12a, 13a, 13b, 14) so that no stub is left to assert against (plan check M2); each of those plans already added its own healthy answers (plan check M3), so this task only deletes the shortcut, adds the degrade helper and the guard.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-15): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-15-enforce-cli` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/bin/mcpack.ts, `src/journal/tool.ts` (the CLI conventions and exit codes of `journal verify`), `src/enforce/check.ts`, `test/support/enforce.ts` (21A-09a's helper)
Draft §1.8 in full, §1.1's statuses, §1.10.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The command</name>
  <files>src/bin/mcpack.ts, src/enforce/cli.ts, src/enforce/check.ts, src/enforce/io.ts, test/cli-enforce.test.ts</files>
  <read_first>
    - Draft §1.8 bullets in order (which user it judges; which paths each flag sets: `--wrapper`, `--service-file`, `--script` with its code tree and `--upstream-code` roots in the trusted set, the rest private)
  </read_first>
  <action>
    Add `enforce check` to the `mcpack` command with the flags of §1.8's usage line. It builds a snapshot-like input from the flags, runs the six checks it can run (`sudo` judged against `--wrapper`) and prints each result on its own line with its detail; `ancestor_user`, `launcher`, `upstream`, `developer_approver` and `declaration` print `not run here`. With `--gate-user` run as root: `root` judges that user's ID, `privileges` its groups (`/usr/bin/id -Gn <user>` and numeric IDs) with capability sets `not run here`, `owner` and `mode` against its ID, `sudo` the grants that let another user run as it. Running it as root no longer changes the user judged. Exit codes and `--json` as the must_have says.
    - `--gate-user` plumbing: the checks of 21A-11, 21A-12a and 21A-14 already take a subject; this command only supplies it (plan check m2).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/cli-enforce.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Exit 0 with a clean set still prints every `unreadable`, `declared` and `not run here` line; 1 for a failed check, an unreadable path included; 2 for a missing value or unknown flag; 4 for an I/O error other than a permission refusal.
    - `--gate-user` run as root (through the seam) judges the named user; without it, run as root, `root` fails.
    - `--policy-root` re-roots every policy read; `--json` matches the shape; `not run here` never appears in the gate's startup line.
    - `--wrapper` owned by a non-root user, or a `--path` another user owns, exits 1 naming `owner` or `mode` (plan check m2).
  </acceptance_criteria>
  <done>An operator can dry-run the account and file checks before the first start.</done>
</task>

<task type="auto">
  <name>Task 2: Remove the stub shortcut; a healthy seam</name>
  <files>src/enforce/check.ts, src/enforce/io.ts, test/support/enforce.ts, test/enforce-config.test.ts, and the tests that call `enforcing()`</files>
  <read_first>
    - 21A-09a's helper and the guard test; every check's seam members from 21A-11 to 21A-14
  </read_first>
  <action>
    Delete `unbuiltChecksPass`. `enforcing()` now supplies a **healthy** seam: every read answers as a correctly installed gate would (non-root user, no groups or capabilities, an ancestor chain without the gate's user, paths owned and moded as required, a launcher block equal to the process, no grants, not WSL), with one function to degrade a single read. Migrate the tests that relied on the shortcut. Add the registry guard: a test iterates `CHECK_IDS` and fails if any entry is the stub function. Re-run T-J2 and T-J4 (iv), (v), (vi), (vii) now that both modes exist (the declared remote store refuses in both; a store with no checkpoint over a journal with records refuses until `enableCheckpointsAtSeq`).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-config.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi && npm run example:e2e && npx tsx test/harness/ph2-timing.ts && npx tsx test/harness/latency-v2.ts --gated --quick && npx tsx test/harness/journal-soak.ts --quick && npx tsx test/harness/rc18-self-check.ts && npx tsx test/harness/rc19-self-check.ts</automated>
  </verify>
  <acceptance_criteria>
    - `grep -rn unbuiltChecksPass src test` finds nothing; the registry guard passes; the whole suite is green on the healthy seam.
    - Degrading each seam read one at a time (a test over every `CHECK_IDS` entry) gives that check's failure in enforce mode and refuses startup naming it, and a `fail` entry in watch's report.
    - T-J2 and T-J4 (iv) to (vii) pass in both modes.
    - The guard test names each of the 11 `CHECK_IDS` explicitly (`root`, `privileges`, `ancestor_user`, `owner`, `mode`, `launcher`, `upstream`, `sudo`, `wsl`, `developer_approver`, `declaration`) and fails for any that is the stub function.
  </acceptance_criteria>
  <done>The only way to enforce is a passing check, in MCPack's tests as everywhere.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-15-01 | Elevation | An unbuilt or stubbed check lets a same-user start enforce | mitigate | The shortcut is deleted; a registry guard fails on any stub |
| T-21A-15-02 | Repudiation | A clean `enforce check` read as "everything verified" | mitigate | Exit 0 still lists every unverified item |
</threat_model>

<success_criteria>
The check is complete and the dry-run command exists; section 1's code is done but for the CI job (21A-25).
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-15-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
