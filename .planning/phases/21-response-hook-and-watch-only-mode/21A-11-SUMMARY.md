---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-11
requirements: R-34, draft 1.1 (statuses), 1.4 (rows root, privileges, ancestor_user, wsl, developer_approver, declaration, and the paragraph after the table), 1.6 (details), 1.10 (seam), A-10 (account half), B-21A-4, T-J4 (i)
status: complete (awaiting CTO review)
---

# 21A-11 Summary: the account checks

Branch `plan/21a-11-account-checks`, from `feat/21a-enforce-watch-meta` (`4371ddc`). Not pushed.

**The board checkpoint did not fire.** `unreadable` comes only from `ancestor_user` (an ancestor hidden by `hidepid`); every other read that fails fails its check, and a test enumerates it (EN-11f). Every read the draft names exists on Node 22.13: `process.getuid`, `geteuid`, `getgid`, `getegid`, `getgroups`, `process.ppid`, `fs.readFileSync`, `readdirSync`, `lstatSync`, `process.kill(pid, 0)` and `child_process.spawnSync`. No new dependency, no new environment variable, no signed format or D-NN decision changed.

## Commits

| Commit | What |
|---|---|
| `7c12f32` | test(21A-11): tests that enforce and approve use a separate, verified approver; the developer approver's own tests and the rc18 and rc19 servers run in watch (B-21A-4). Green at the base `src/` on its own (the five unit files, approver-duty, duties and restart multi files, both RC self-checks). |
| `9c915c9` | feat(21A-11): the six checks, the registry, the healthy seam, the tests, CHANGELOG |
| (this file) | docs(21A-11): summary |

## 1. The six checks

Each is a new file under `src/enforce/checks/`, registered in `src/enforce/check.ts` (`CHECKS`; an ID not there is still a stub). The operating-system reads are in `src/enforce/checks/account-io.ts`. Every seam member left out is read from the system. Tests are in `test/enforce-accounts.test.ts` (56 tests). Each `it` named below is in that file.

| Check | Input | Result | Test |
|---|---|---|---|
| `root` | getuid, geteuid and the four `Uid:` IDs of `/proc/self/status` all equal and non-zero (macOS: `ps -o svuid=` instead of the four) | `pass` | EN-11a "passes when getuid, geteuid and the four…", "macOS: …" |
| | any of the six is 0 | `fail` the gate runs as root | EN-11a "fails "the gate runs as root"…" |
| | one differs (set-user-ID start, changed saved or fs ID) | `fail` …users differ | EN-11a "fails "differ"…" |
| | any reading missing or malformed, or another platform | `fail` …can't be read | EN-11a "fails "can't be read"…", EN-11f enumeration |
| `privileges` | no listed group by name or ID, `CapEff`, `CapPrm`, `CapAmb` zero (macOS: no capabilities) | `pass` | EN-11b "passes with no group of note…" |
| | `root`, `sudo`, `wheel`, `admin`, any case | `fail` …in group "<name>" | EN-11b "fails on each administrator group…" |
| | a container-runtime or VM-manager group (`RUNTIME_GROUPS`) | `fail` | EN-11b "fails on each container-runtime…" |
| | group ID 0: real, effective, supplementary, or the `Gid:` line | `fail` …in group "0" | EN-11b "fails on group ID 0 wherever it appears…" |
| | a non-zero capability set | `fail` the gate has capabilities (<sets>) | EN-11b "fails on each capability set…" |
| | `id -Gn` or the IDs unreadable; `/proc/self/status` unreadable or malformed | `fail` (the draft's two texts) | EN-11b "fails when any input can't be read…" |
| `ancestor_user` | parent is PID 1 or 0, or every ancestor is another user (the sudo launch) | `pass` | EN-11c "passes when the gate's parent is PID 1…", "…the reference launch through sudo" |
| | an ancestor's real, effective, saved or fs ID is the gate's real or effective | `fail` process <pid> ("<name>")… | EN-11c "T-J4 (i)…", "a launcher that doesn't exec Node…", "walks the whole tree…", "any one of…", "compares with both…", macOS forms |
| | an ancestor hidden (`hidepid`: EACCES, EPERM, or no entry while `kill(pid, 0)` finds it) | `unreadable` | EN-11c "hidepid: …" |
| | a process vanishes on three walks running; a PID loop; over 4,096 ancestors | `fail` …changed during each of 3 walks | EN-11c "a process vanishing mid-walk…", "a loop of reused process IDs…" |
| | an ancestor unreadable for any other reason, malformed; the gate's own IDs or status unreadable; another platform | `fail` | EN-11c "fails when an ancestor can't be read…", "fails when the gate's own IDs…" |
| `wsl` | Linux with no mark; macOS (reads nothing) | `pass` | EN-11d "a Linux without marks passes…", "macOS passes and reads nothing…" |
| | any one mark in any case (osrelease or `/proc/version` WSL or microsoft; a binfmt entry starting `WSLInterop`; `/run/WSL`) without `windowsSideTrusted`, and in watch | `fail` this is WSL… | EN-11d "each mark alone, in any case, is WSL…" |
| | the same with `windowsSideTrusted: true` | `declared` | the same test |
| | osrelease, `/proc/version` or binfmt_misc unreadable; `/run/WSL` can't be examined; another platform | `fail` | EN-11d "a /proc read that fails fails…" |
| `developer_approver` | `config.developerApprover` not given / given (any value, in both modes) | `pass` / `fail` | EN-11e "developer_approver: set…", EN-11i "B-21A-4…" (both) |
| `declaration` | all five required statements true / one false or absent, the block missing, `config.enforce` not given | `pass` / `fail` | EN-11e "declaration: fails when…", EN-11i "M8: …" |

Startup (EN-11i): with `config.enforce`, the seam and `config.developerApprover`, a stdio start is refused naming `developer_approver` only. The same configuration without `config.enforce` starts in watch: its line, metric and writer record name `developer_approver` and `declaration`. M8: a false statement, an absent one, or no block refuses naming `declaration`. `unreadable` and `declared` don't refuse.

On this machine with no seam (EN-11g, WSL2, a user in `sudo`): `root pass`, `privileges fail (group "sudo")`, `ancestor_user fail (process N ("bash"), …)`, `wsl fail (this is WSL, …)`, `developer_approver pass`, `declaration pass`, in 4 ms.

**New tests at `src/` 4371ddc:** all 56 fail (the file can't import `src/enforce/checks/`). With the check files present but `check.ts`, `io.ts` and `serve.ts` at base (the registry not wired), 43 of 56 fail; the 13 that pass call a check's function or an OS read directly. Five changed tests also fail at base: EN-9c, three in `enforce-report.test.ts`, and AP-12's enforce assertion.

## 2. Decisions beyond the draft (for CTO review)

1. **Detail texts §1.6 doesn't give** (in code comments for 21A-27c):
   - `ancestor_user`: `the gate's ancestors changed during each of 3 walks (a process vanished mid-walk)`, `process <pid>, an ancestor, can't be read`, `the gate's user IDs can't be read`, and the `unreadable` detail `process <pid>, an ancestor, hides its user IDs (/proc is mounted hidepid); config.enforce.declaration.noAgentRunsAsGateUser covers it` (the report prints only the fixed unreadable wording).
   - `wsl`: `/run/WSL can't be examined` (it isn't under `/proc`).
2. **`privileges` reads `/proc/self/status`'s `Gid:` too.** A saved group ID of 0 can be taken back, as the saved user ID can for `root`. Group ID 0 is shown as group `"0"`. Names are compared without regard to case, and the name `id` printed is the one shown.
3. **`RUNTIME_GROUPS`:** `docker`, `dockerroot`, `podman`, `containerd`, `lxd`, `incus`, `incus-admin`, `microk8s`, `libvirt`, `libvirtd`, `kvm`, `vboxusers`. The draft says [DOCUMENTED, only grows], so this list goes to 27c.
4. **`ancestor_user`:**
   - On macOS `ps` also prints `comm=`, last, so the detail can name the process.
   - On Linux an ancestor's fs ID is compared too.
   - The walk stops at PID 1 or 0. A PID met twice, or more than 4,096 ancestors, counts as a changed walk.
   - A missing `/proc/<pid>` whose process still exists (`kill(pid, 0)`: alive or EPERM) is hidepid's invisible mode, so it is `unreadable`. If the process is gone it counted as vanished.
5. **Commands** run as `/usr/bin/id -Gn` and `/bin/ps -o … -p <pid>`: absolute paths, `spawnSync` with no shell, env `{ LC_ALL: 'C', PATH: '/usr/bin:/bin' }`, a 5 s timeout and 64 KiB of output. `ps` exiting 1 with no output means no such process.
6. **The check's subject is an argument** (plan check m2): `judgeRoot(ids)`, `judgePrivileges(subject)` (capabilities `'none'` for a user) and `judgeAncestors(gateIds, io)`, for 21A-15's `--gate-user`.
7. **`EnforceCheckInput.developerApprover` is required**, so a caller can't forget it (`checkAtStartup` passes the snapshot's). Any seam answer of the wrong shape counts as unreadable.

## 3. Files outside `files_modified`

- `src/enforce/checks/account-io.ts` holds the four checks' OS reads in one place, so `io.ts` keeps only member declarations.
- `src/serve.ts` has one line changed: the check gets `config.developerApprover`.
- `CHANGELOG.md` gets its line.
- `test/enforce-config.test.ts`, `test/enforce-report.test.ts` and `test/multi-copy/generations.multi.ts` asserted all-stub results. They now use a seam whose reads all fail, and a watch copy asserts what fails on any machine.
- B-21A-4 migrations (commit `7c12f32`; the plan names them, not their files):
  - `test/support/separate-approver.ts` (new), `test/d9.test.ts`, `destroy.test.ts`, `switch.test.ts`, `hold-events-served.test.ts` and `test/support/journal-process.ts` now use a separate approver.
  - `test/support/copy-runner.ts` (`approverToken`, plus the seam source), `test/multi-copy/approver-duty.multi.ts` and `duties.multi.ts` use the token-verifying approver.
  - `test/approver-api.test.ts` runs the developer-approver tests in watch.
  - `test/harness/rc18-server.ts` and `rc19-server.ts` run in watch.

## 4. Watch out

- **21A-17a and 21A-20.** Once watch forwards without holding and its listener never binds, these will break:
  - AP-12's developer-approver tests;
  - the rc18 and rc19 servers;
  - `npm run example:e2e`, which already runs in watch with `developerApprover`.

  The developer approver is then watch-only by B-21A-4, with nothing left to approve. I kept the RC servers on the real developer-approver flow rather than dressing a token file up as a separate approver.
- **Siblings (12a, 14):** `test/support/enforce.ts` now holds the healthy seam as source (`ENFORCE_IO_SOURCE`), which the multi-process children embed. They add their members there, each on its own line. `EnforceIo` members go after the `21A-11` block in `io.ts`; check entries go in `CHECKS` in `check.ts`. EN-9c lists the stubs left (`owner`, `mode`, `launcher`, `upstream`, `sudo`), and each sibling deletes its own.
- The full multi run before the verifier fix had one unrelated failure, `compaction-kept.multi.ts` T3b (`commit refused`). It passed alone, and in the final run below.

## 5. Gates (Node 22.23.3, final tree)

All on the final tree (`9c915c9`), one suite at a time.

| # | Gate | Result |
|---|---|---|
| 1 | `npm run build` | exit 0 |
| 2 | `npm run typecheck` | clean |
| 3 | `npm run typecheck:test` | clean |
| 4 | `npm run check:invisible` | `check-invisible-chars: 797 file(s) clean.` (run after the feature commit, so the new files are tracked and scanned; before it, untracked, they weren't counted) |
| 5 | `npm run test:coverage` | `Test Files 123 passed (123)`, `Tests 5783 passed (5783)`; all files 99.43% statements, 97.9% branches, 98.67% functions, 99.78% lines. Every file under `src/enforce/` is at 100% (the text reporter skips full files). |
| 6 | `npm run test:multi` | `Test Files 21 passed (21)`, `Tests 80 passed, 1 skipped (81)`. The skip is one of the suite's environment-gated tests (Docker, loop volume or fsync shim), as on the base. |
| 7 | `npm run example:e2e` | `PASS all 30 checks in 1.9 s` |
| 8 | `npx tsx test/harness/rc18-self-check.ts` / `rc19-self-check.ts` | `rc18 self-check: 90 passed, 0 failed` / `rc19 self-check: 83 passed, 0 failed` |

`grep -c -i -f ~/mcpack-local/private-terms.txt` printed 0 for every changed or new file, this one included. No test timed out. The earlier full multi run's four failures in `approver-duty` and `duties` came from the copy runner's first verifier, which gave no `expiresAt` or `resource` (the SDK's `verifyBearerToken` requires both). They pass with the fix, in the final run.
