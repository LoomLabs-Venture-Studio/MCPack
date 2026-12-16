---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-15
requirements: draft 1.8 (`mcpack enforce check`), 1.10 ("No public option enforces as the same user"), A-10, R-34, FU-14, FU-15 (operator side), C21A-R2-7
status: complete (awaiting CTO review)
---

# 21A-15 Summary: `mcpack enforce check`, and the test shortcut removed

Branch `plan/21a-15-enforce-cli`, from `feat/21a-enforce-watch-meta` (`74a9d90`). Not pushed. **The board checkpoint did not fire.** `--gate-user` judges another account's groups without root: `id -Gn -- <user>` and `id <user>` are open to any user. What needs root is reading `sudoers`; unprivileged, `sudo` reads `unreadable`, which is listed and is not a failure. No new dependency, no environment variable, no signed format or D-NN decision changed.

## Commits

| Commit | What |
|---|---|
| `e0bcfc1` | feat(21A-15): the command; `unbuiltChecksPass` deleted; the healthy seam, `degrade()` and `FAILING_READS`; EN-15; CHANGELOG |
| `55d7146` | test(21A-15): `cli-enforce.test.ts` (52); T-J2 and T-J4 (v) to (vii) in both modes (`checkpoints.test.ts`, 6) |
| `df79af4` | test(21A-15): the command's read seam stays out of every public entry |
| (this file) | docs(21A-15): summary |

## 1. What changed

- **`src/enforce/cli.ts`** (new): `runEnforceCheckCommand(args, reads)` returns the lines, the `--json` object and the exit code (or a refusal with its code); `src/journal/tool.ts` prints them. Flags as draft 1.8's usage line. `--wrapper`, `--service-file` and `--script` go in `config.enforce.launcher` (the script's code tree joins the trusted set as the gate's does); `--journal`, `--keys`, `--manifest` and `--path` are private; `--upstream-code` roots join the trusted set as trees through a new `extraTrusted` input (the gate's `upstream` check adds them only for a proxy deployment, which this command isn't given).
- **Which user.** Without `--gate-user`, the existing checks read this process (so `root` fails run as root). With it, the account comes from `lookupUser`; `root` is `judgeRoot([uid])`, `privileges` is `userPrivileges` (new: `id -Gn -- <user>` for the names, the account's numeric group IDs, capability sets `'none'`, printed as their own `not run here` line), `owner` and `mode` take `subject: { uid }`, `sudo` takes the name or ID. Run as root changes nothing about who is judged.
- **Output.** One line per check in 1.4's order (`pass`/`fail` as the gate's report words them, through the now exported `checkItem`; `declared` and `unreadable` with their detail; the five not run as `<id> not run here: <reason>`), then a last line that says it is a dry run of 6 of 11 checks. `--json`: `{ "checks": [{ id, status, detail }] }` for all eleven, `not run here` as the status of the five.
- **Exit codes.** 0 none failed; 1 a check failed, or `--policy-root` refused by permission; 2 usage (a relative or over-long path, over 64 `--path` or 16 `--upstream-code`, `--gate-user` naming no account, `--policy-root` missing or not a directory, a flag that doesn't apply, an operand, `--`); 4 `id` failed, or any other `--policy-root` error. `tool.ts`'s `operand: null` rule became `afterTerminator` (only `manifest pins` takes `--`).
- **Smaller changes in `src/enforce/`.** `EnforceSnapshot.launcher.wrapper` is optional (only this command leaves it out; the gate's reader always sets it); `runEnforceCheck(input, io, ids)` takes the IDs to run; the `groupNames` seam member takes an optional user. The seam for the command is `McpackCliIo.checkReads` (internal, named without `enforceIo`, so EN-9f's rule that the seam's names appear only in `src/enforce/` and `serve.ts` still holds; the bin passes none; no public entry imports `tool.ts`: a new guard test).
- **The shortcut.** `unbuiltChecksPass` is gone from `src/`, `test/` and `scripts/` (`grep` finds nothing; the old name is built at run time in the one test that checks the key is refused). `ENFORCE_IO` and `ENFORCE_IO_SOURCE` are gone: 17 files use `HEALTHY_IO` and `HEALTHY_IO_SOURCE`.
- **Degrade helper and guard** (`test/support/enforce.ts`, `test/enforce-config.test.ts` EN-15): `degrade(reads)`, `FAILING_READS` (one degraded read for each of eight checks) and `degraded(id)`. EN-15 names all 11 `CHECK_IDS`, and for each: the healthy seam passes it; its one degraded read or setting fails it and no other check (`root`'s IDs are also `ancestor_user`'s, so those two fail together); an enforce start refuses naming it (`upstream` through `startProxy`). No `src/enforce/` file holds `not built`, `unbuilt` or `stub`. `enforce-report.test.ts` adds, per degraded read, a watch start whose line, metric and writer record have a `fail` entry.
- **T-J2 and T-J4 (v) to (vii)** (`checkpoints.test.ts`): a restored journal, a store that fails its read and an empty store over records (refused until `enableCheckpointsAtSeq`), each with `watch` false and true. The old tests already ran in enforce mode.

## 2. Decisions

1. **`id -Gn` for the names, `id <user>` for the numeric IDs** (draft 1.8 names `id -Gn <user>` "and its numeric IDs"). The second read is the existing `lookupUser`; no new seam member besides the optional user on `groupNames`.
2. **`--policy-root` is resolved to an absolute path and must be a directory**; the other path flags must be absolute (the gate's `config.enforce` paths are). `--keys` may be relative, as a key file's path may be.
3. **`wsl` on WSL fails here**: the command has no way to declare `windowsSideTrusted` (the draft's usage line has no such flag), so this dev machine's `wsl` line fails, as the gate's would without the declaration.
4. **JSON detail for `privileges` under `--gate-user`** is `capability sets: not run here (...)` when it passes, so a reader of `--json` alone sees it.

## 3. Deviations and other files touched

None changes a signed format. Beyond `files_modified`:
- `src/enforce/{report,paths,config,checks/privileges,checks/account-io}.ts`, `src/journal/tool.ts` (the command's options, help text and `enforce` group; the unknown-command messages now name `enforce`), `CHANGELOG.md`: as above.
- `test/cli-mcpack.test.ts` (3 message strings), `test/checkpoints.test.ts`, `test/enforce-report.test.ts`, `test/support/{copy-runner,journal-process}.ts`, and 13 test files whose only change is the rename to `HEALTHY_IO`.
- `test/enforce-upstream.test.ts` line 719 held a raw U+202E that `check:invisible` rejects (it was there at `74a9d90`); written as `U+202E`.
- `ph2-timing.ts` and `journal-soak.ts` don't use the shortcut: their `mode: 'enforce'` is the gate's internal mode (`createGate`, a record's identity), never the startup check, so nothing moved. Both run and pass.
- `docs/enforce-mode.md` doesn't exist yet (21A-27c); no docs page mentions the command.

## 4. Tests

- New: `cli-enforce.test.ts` 52; EN-15 in `enforce-config.test.ts` 24 (11 healthy-and-degraded, 11 startup, the registry, the source scan) and 1 seam guard; 8 watch-report tests; 6 in `checkpoints.test.ts`. 6,451 tests in 130 files in all.
- **Against `src/` at `74a9d90`:** 53 fail (49 of `cli-enforce`, 3 message strings of `cli-mcpack`, 1 of `enforce-config`). EN-15, the watch-report tests and the both-modes checkpoint tests pass there too: they pin behaviour that was already built and now has no shortcut to hide behind.

## 5. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | `837 file(s) clean.` |
| `npm run test:coverage` | 130 files, 6,451 tests; statements 99.41% (floor 99), branches 98.03%; `src/enforce/` 100% statements, lines and functions, `cli.ts` 100% of branches |
| `npm run test:multi` | 24 files, 88 passed, 1 skipped |
| `npm run example:e2e` | all 30 checks pass |
| `rc18-self-check`, `rc19-self-check` | 90 passed, 0 failed; 83 passed, 0 failed |
| `ph2-timing` | PASS (1000 calls per class, 3 repeats) |
| `journal-soak --quick` | T-S1 PASS (100,000 calls; journal at most 101.5 MiB of 132; rss growth 76.1 of 256 MiB) |
| Packed `dist` | `npm pack --dry-run`: the exports map is `.` and `./conformance`; neither `index.d.ts` nor the conformance files mention the seam or `checkReads`, and `index.js` doesn't import `tool.js` (the existing EN-9f test and the new guard check this). Seam names occur only in `serve`, `enforce/` and `tool.js`, as before. |
| Private terms | 0 hits in every changed file |

`node dist/bin/mcpack.js enforce check` on this machine (WSL2, same-user dev machine), exit 1 (the home directory is redacted: the public repo):

```
root pass
privileges fail (the gate's user is in group "sudo")
ancestor_user not run here: it judges the gate's own process, which doesn't exist yet
owner fail (/home/<operator> belongs to user 1000)
mode pass
launcher not run here: it judges the gate's own process, which doesn't exist yet
upstream not run here: it judges the configuration's proxy upstreams, which this command isn't given
sudo unreadable: /etc/sudoers can't be read
wsl fail (this is WSL, and config.enforce.declaration.windowsSideTrusted isn't true)
developer_approver not run here: it judges the gate's configuration, which this command isn't given
declaration not run here: it judges config.enforce.declaration, which this command isn't given
enforce check: failed: privileges, owner, wsl.
```

## 6. For the CTO

- The CHANGELOG entry of 21A-09a still says every check is a stub on this branch; it was true when written. I added one line and didn't rewrite it.
- The latency gated quick run in the plan's verify list isn't in the task's gate list and wasn't run.
