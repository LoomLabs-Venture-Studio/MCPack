---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-14
requirements: draft 1.4 (the `sudo` row, "The `sudo` and `doas` reader", vectors 1 to 29), 1.6 (the `sudo` details), 1.10 (the seam's reads), A-7 (FU-15), A-10, B-21A-27 (grant side), T-J6 (grant half)
status: complete (awaiting CTO review)
---

# 21A-14 Summary: the `sudo` check, the sudoers and doas reader, vectors 1 to 29

Branch `plan/21a-14-sudo-doas`, from `feat/21a-enforce-watch-meta` (`e612533`). Not pushed. **The board checkpoint did not fire.** Every vector's result in draft 1.4's table comes out without modelling rule order (a superseded grant fails, vectors 24 and 25), and no vector's statement is inconsistent. No new dependency (the reader is hand-written; no npm parser), no environment variable, no signed format or D-NN decision changed.

## Commits

| Commit | What |
|---|---|
| `c611bff` | test(21A-14): vectors 1 to 29 as data (`SUDO_VECTORS`) |
| `fe79bcb` | feat(21A-14): the sudo check: the sudoers and doas reader, NSS, the judge, wired into the registry; its tests; test support; CHANGELOG |
| (this file) | docs(21A-14): summary |

The reader and the judge share one commit with their tests. The tests reach most of the reader through the judge, and a reader-only commit would take the suite below the 99% statement floor, so it couldn't be committed green.

## 1. What changed

- **`src/enforce/io.ts`**: the seam gains `readTextFile`, `listDirectory`, `lookupUser` and `processUser`. `SYSTEM_READS` supplies each one a test leaves out:
  - `readTextFile` opens with `O_NONBLOCK` and requires a regular file. `ENOENT` and `ENOTDIR` mean `missing`; `EACCES` and `EPERM` mean `unreadable`; anything else is `failed`.
  - `listDirectory` lists regular files. Only `ENOENT` means missing; `ENOTDIR` is `failed`, because sudo refuses it.
  - `lookupUser` runs `/usr/bin/id -- <user>` with `LC_ALL=C` and a 10 s timeout. "no such user" means `missing`; any other failure is `unreadable`.
  - `processUser` uses `os.userInfo()`.
  - `unbuiltChecksPass` stays.
- **`src/enforce/sudo/`** (new):
  - `sudoers.ts`: the parser and the include walker.
  - `doas.ts`: the `doas.conf` lexer and parser, following OpenBSD's `yylex`.
  - `nss.ts`: `parseIdOutput`, the `sudoers:` sources and `Accounts`. `Accounts` classifies an account as the gate, root, all, other or unknown. The gate is the `--gate-user` name or ID, or else the process's user, checked against NSS. Lookups are lazy and cached.
  - `defaults.ts`: what each `Defaults` parameter does, the 159 options sudo 1.9.15 documents, and `LAUNCH_SENSITIVE_NAMES` and `_PREFIXES` (draft 1.2's list; 21A-13a may move it).
  - `judge.ts`: the verdict.
- **`src/enforce/checks/sudo.ts`** (new): `checkSudo(subject, reads)`. The subject (launcher, gate user, policy root) is an input (plan check m2).
- **`src/enforce/check.ts`**:
  - `EnforceCheckInput` gains `gateUser?` and `policyRoot?`, for 21A-15's `--gate-user` and `--policy-root`.
  - The `sudo` entry runs the real check; the stub is gone for `sudo` only.
  - It stays synchronous, so `serve.ts` is unchanged.
- **Statuses**: worst wins (`fail`, then `unreadable`, then `declared`, then `pass`), and the first item of that status names the detail.
  - `fail` uses only draft 1.6's three texts.
  - `declared`: `<file>:<line> grants an administrator's right`.
  - `unreadable`: `<file> can't be read`, or `/etc/nsswitch.conf:<line> names a sudoers source other than files`.
  - `pass`: `''`.
  - Paths are escaped for display.
- **Order of reading**: `/etc/sudoers` (depth first; includedir files in sorted order, skipping names that end in `~` or contain a `.`), then `/etc/doas.conf`, then `/etc/nsswitch.conf`.

## 2. Vectors 1 to 29

Every vector's case runs through `runEnforceCheck` with the seam (`test/enforce-sudo.test.ts`, `EN-14a ... > vector N (label)`, an `it.each` over `SUDO_VECTORS`). Fixture accounts: `mcpack-gate` 1990, `mcpack-agent` 1991, and `mcpack-admin` 1992 in `mcpack-admins` and `mcpack-wheel`. `#<g>` is filled with 1990, and `<L>` is `/usr/local/sbin/mcpack-gate-launcher`.

| # | Line (short) | Draft | Mine | Test (besides `vector N (…)`) |
|---|---|---|---|---|
| 1 | `%mcpack-admins ALL=(ALL:ALL) ALL` | declared | declared | "the details name the file and line" |
| 2 | `mcpack-admin ALL=(ALL) NOPASSWD: ALL` | declared | declared | — |
| 3 | vector 3's grant, without `secure_path` | fail | fail | details; T-J6 (EN-14c) |
| 3 | the same, with `Defaults secure_path="/usr/bin:/bin"` | pass | pass | details; EN-14c "the reference policy starts" |
| 4 | `<L>` without `""` | fail | fail | details; T-J6 |
| 5 | `NOPASSWD:SETENV: <L> ""` | fail | fail | T-J6 |
| 6 | `/usr/bin/node` | fail | fail | T-J6 |
| 7 | `(#<g>) ALL` | fail | fail | EN-14e "by ID" |
| 8 | `(:mcpack-gate) ALL` | fail | fail | EN-14f table |
| 9 | `Runas_Alias GATE = mcpack-gate` | fail | fail | EN-14f "Runas_Alias" |
| 10 | `(OTHERS)` defined nowhere | fail (can't be judged) | fail (can't be judged) | details; EN-14h "aliases" |
| 11 | `env_reset`; `env_keep += "LANG LANGUAGE LC_*"` | ignored | pass, alone and with the reference policy | "vector 11's common defaults" |
| 12 | grant + `Defaults:mcpack-agent !env_reset` / `env_keep += "NODE_OPTIONS"` / `Defaults!<L> setenv` | fail each | fail each | "vectors 12, 23 and 27 fail with the reference policy's secure_path too" |
| 13 | `#includedir`, one file unreadable | unreadable | unreadable | EN-14d "vector 13" |
| 14 | `permit nopass … cmd <L> args` | pass | pass | details; EN-14c |
| 15 | `… cmd <L>` | fail | fail | details; T-J6 |
| 16 | `keepenv` / `setenv { NODE_OPTIONS }` (parser-only) | fail | fail | T-J6 (keepenv) |
| 17 | `permit mcpack-agent as mcpack-gate` | fail | fail | — |
| 18 | `permit :mcpack-wheel` | fail | fail | — |
| 19 | `permit :mcpack-wheel as root` | declared | declared | — |
| 20 | `/etc/sudoers` unreadable | unreadable | unreadable | details; EN-14c (startup proceeds) |
| 21 | `mcpack-agent ALL=ALL` | declared | declared | EN-14f "runas_default" |
| 22 | `runas_default=mcpack-gate` + `ALL=ALL` | fail | fail | EN-14f "runas_default" |
| 23 | grant + `env_keep += "NODE_*"` / `"*"` | fail | fail | "vectors 12, 23 and 27 …" |
| 24 | `permit … as mcpack-gate`, then `deny …` | fail (deliberate difference) | fail | details |
| 25 | `(mcpack-gate) ALL, !/bin/sh` | fail | fail | — |
| 26 | `sudoers: files sss` | unreadable | unreadable | details; EN-14c (startup proceeds) |
| 27 | grant + `env_keep += "PATH"` / `"HOME"` | fail | fail | "vectors 12, 23 and 27 …" |
| 28 | no `nsswitch.conf`, no `doas.conf` | absent; the rest judged | pass (reference policy), fail (vector 4's line) | EN-14d "no policy file at all" |
| 29 | `permit setenv { PATH } …` (parser-only) | fail | fail | — |

`SUDO_VECTORS` (`test/support/sudo-vectors.ts`) is laid out as follows:
- It has 29 rows, each with `n`, `tool`, the draft's statement and `parserOnly`.
- Parser-only rows are exactly 10, 11, 13, 16, 20, 26, 28 and 29; the doas rows are 14 to 19, 24 and 29. A test pins both lists.
- Each row has cases with policy files by path (lines, or `unreadable`), directory listings and the expected status.
- For compared cases it also has the native questions with the answers that match. The forms are `sudo -n -l -U <subject> -u|-g mcpack-gate …` and `doas -C /etc/doas.conf -u … (as <subject>)`, plus probes naming the marker that decides. A probe must look at that specific marker: without `secure_path`, the `PATH` marker arrives for every sudo vector.
- Vector 24 is marked `deliberateDifference`. `fillVector` fills in `<L>` and `<g>`.

## 3. What the reader refuses or treats as `fail`

**Can't be judged (`<file>:<line> can't be judged`), the line failing whatever else it says:**
- sudoers syntax it can't parse:
  - an unknown entry form, a missing `=` or `)`, an unterminated quote, stray text after an entry, a leading `,`;
  - `#`, `#12a`, `#-1` or more than 10 digits as an ID in a run-as list;
  - a lowercase or `ALL` alias name, or an escaped one;
  - a trailing backslash at the end of the text.
- A carriage return outside a quoted string. sudo reads it as part of a word, so CRLF files fail rather than read more leniently.
- Commands:
  - a relative command;
  - a command path with any backslash escape (sudo keeps the backslash: `\x2d` is not decoded in a command);
  - an unknown tag (`FOO:`);
  - `PRIVS=` or `LIMITPRIVS=`;
  - a quoted option value (`CWD="/a b"`: sudo refuses it);
  - a digest list missing a digest;
  - a regular expression with an unescaped `#` or no closing `$`.
- Aliases: one defined nowhere (vector 10), one defined twice, or one in a cycle, wherever it is used (`Defaults` bindings included).
- `Defaults` it can't read:
  - an option sudo 1.9.15 doesn't document, or one with no parameter;
  - a value on a flag (`env_reset=1`, `setenv=1`);
  - a list or string option with no value (`env_keep`, `secure_path`, `exempt_group`, `runas_default`);
  - `+=` or `-=` on `secure_path` or `runas_default`;
  - `!name=value`, a trailing comma, a quoted option name, or an unquoted value starting with `#`.
- Run-as members whose membership it can't see: `+netgroup`, `%:nonunix`, `(:+netgroup)`, `(:%group)`.
- Includes:
  - `%h` in a path;
  - a loop, or nesting past 128;
  - text after the path;
  - a path ending in a backslash;
  - an `@include` or `#include` after a leading continuation (sudo: "invalid line continuation");
  - `@include"/x"` with no blank (sudo reads it; the reader fails it).
- A read that fails other than `ENOENT`, `EACCES` or `EPERM` (a FIFO, a directory, `EIO`, an includedir that is a file), named at the line that included it, or line 0 for a top-level file.
- When a line needs an account and can't get one:
  - a gate user NSS doesn't know;
  - a process with no account entry;
  - a process ID that disagrees with NSS's answer for its name;
  - a failed lookup of a run-as user or `doas` target;
  - an `id` answer it can't parse.
- `doas.conf`:
  - a rule it can't parse: an unknown word, a duplicate option, options on `deny`, `as` or `cmd` with nothing after, a brace out of place, a keyword split by a continuation (a string to doas, as in its own lexer), `args\r`;
  - an unterminated quote or escape fails the whole file (line 0).
- `nsswitch.conf`: a `sudoers:` line with an unclosed `[` or a stray `]`.

**Fail (`… lets another user run something other than the launcher with no arguments as the gate's user`):**
- sudoers, a grant to the gate's user, its ID, `%group` membership or `(:group)`:
  - for anything but `<L> ""`: no arguments, any arguments, `"" x`, `""x`, a regex argument, `ALL`, a directory, a glob, a regex command, `sudoedit`, `list`;
  - for `<L> ""` with `SETENV` or `CHROOT=` given or inherited along the list.
- A `Defaults` that loosens and may apply:
  - `!env_reset` or `setenv`;
  - `env_keep` or `env_check` `=`/`+=` naming or globbing a launch-sensitive name;
  - `env_file` or `restricted_env_file`;
  - `runchroot`;
  - `!secure_path`, `secure_path=""`, `exempt_group=`.
- No `secure_path` that surely applies.
- An omitted run-as list where a non-root `runas_default` may apply (vector 22).
- doas:
  - a `permit` with no target;
  - a target that is the gate's user without exactly `cmd <L> args`;
  - `args` with any argument, `""` included;
  - `keepenv`;
  - any `setenv { … }`, an empty one included.

**Where `Defaults` apply** (my reading of "every applicable `Defaults`"). A loosening counts unless it surely doesn't apply, and `secure_path` counts only when it surely applies:
- Global: surely applies.
- `@host`: surely applies only for `ALL` without a negation.
- `:user`:
  - surely applies for `ALL`, or when its plain names include every plain-named subject of the grant, compared case-sensitively as sudo does by default;
  - surely doesn't apply when no subject matches even ignoring case;
  - may apply otherwise.
- `>runas`:
  - surely applies for `ALL`, the gate's exact NSS name or its `#uid`;
  - surely doesn't apply when every member is another user or root;
  - may apply otherwise.
- `!cmnd`:
  - surely applies for `ALL` or `<L>` without a digest;
  - surely doesn't apply when every member is a plain path, `sudoedit` or `list`;
  - may apply otherwise.
- Any negation in a binding means "may".

## 4. Decisions the plan left to me

- **Account names.** A grant's run-as or target name matches the gate's ignoring case, which fails more grants. A `Defaults` binding surely applies only on an exact name, which counts fewer `secure_path`s. Both are conservative, because `case_insensitive_user` may be set either way.
- **`env_check`** is treated like `env_keep`, since sudo keeps checked variables that pass its check. **`env_file`, `restricted_env_file` and `runchroot`/`CHROOT=`** loosen. The draft's list doesn't name them: their variables, or a root of the caller's choosing, reach the launcher, and the reader can't see the file. I applied them only to launcher grants, under "a readable line it can't judge" (draft 1.4).
- **Administrator groups** for `declared` are `root`, `sudo`, `wheel`, `admin` and ID 0, the `privileges` row's names (draft 1.4).
- **A grant's subjects aren't judged**: any subject counts, the gate's own user included. **Hosts aren't modelled**: a grant on any host counts.
- **Following sudo 1.9.15's lexer.** I checked these against `visudo -c -f` on scratch files (sudo 1.9.15p5, no privileges needed; not a test dependency):
  - `#include` and `#includedir` count only at the very start of a line; indented, sudo reads them as comments, so their files' `secure_path` must not count;
  - a comment's trailing backslash doesn't continue it;
  - `Defaults:` takes blanks after the binding;
  - unquoted values end at `#`.
  The reader accepts some lines sudo refuses, such as a malformed digest or a bad `NOTBEFORE` timestamp. A line sudo refuses grants nothing, so this can only add a `fail`.
- **Details for `declared` and `unreadable`**, which draft 1.6 doesn't give: the texts in section 1.

## 5. Deviations

- **The startup line** `sudo unreadable (config.enforce.declaration covers it)` belongs to 21A-10, which hasn't built it. For vectors 20 and 26, EN-14c asserts the status and that startup goes on.
- **Branch name**: `plan/21a-14-sudo-doas`, per the CTO's brief; the plan says `plan/21a-14-enforce-sudo`.
- **The CHANGELOG line** is under "### Phase 21 (in progress)", per the brief (the plan says "Upgrade notes").
- **The plan's verify command** names `test/enforce-report.test.ts`, which doesn't exist yet (21A-10).

## 6. Files outside `files_modified`

- `test/enforce-config.test.ts`: EN-9c assumed every check was a stub. It now runs with `HEALTHY_IO`, expects `sudo` to pass and the other ten to fail, and checks the refusal text without `sudo`. Its no-seam assertion now matches only the start of the text (`root, privileges,`), since a no-seam run reads this machine's policy.
- `test/support/journal-process.ts` and `test/support/copy-runner.ts`: the multi-process children (plain `.mjs` running `dist/`) pass `readTextFile: () => 'missing'` and `listDirectory: () => 'missing'`, so they never read this machine's `sudoers`.
- `CHANGELOG.md`: one line, which the brief requires.

## 7. Gates (Node 22.23.3)

1. `npm run build`: clean.
2. `npm run typecheck`: clean.
3. `npm run typecheck:test`: clean.
4. `npm run check:invisible`: run with the new files staged, `788 file(s) clean.` (it scans `git ls-files`, so untracked files aren't checked).
5. `npm run test:coverage`:
   - 122 files and 5,937 tests passed;
   - statements 99.45%, branches 97.96%, functions 98.67%, lines 99.78%;
   - every file this plan wrote (`src/enforce/sudo/*`, `checks/sudo.ts`, `io.ts`, `check.ts`) is at 100% statements and branches;
   - `test/enforce-sudo.test.ts` has 291 tests.
6. `npm run example:e2e`: `all 30 checks in 1.7 s`.

Also run:
- `vitest.multi.config.ts` on `clock.multi.ts` and `restart.multi.ts`, one per child family: 11 passed.
- The private-terms grep on every changed file: 0 each.
- Test-first: the new test file fails at import on `e612533` (the modules don't exist there), and EN-9c's new expectations fail there because `sudo` is still a stub.

Three defensive rethrows (a non-syntax error inside the parsers) carry `/* v8 ignore next -- … */`, as elsewhere in `src/`. A bug there must surface as an error, not be read as a verdict.

## 8. Concerns for the CTO

1. **`/etc/sudo.conf`** can point sudo at another sudoers file (`Plugin sudoers_policy sudoers.so sudoers_file=…`) or at another policy plugin. The draft doesn't read it, so a policy kept elsewhere is never seen. This needs a draft decision; I didn't build it.
2. **Policy files' own modes aren't read.** An included file another user can write makes every verdict moot. The draft's `sudo` row reads text only.
3. **macOS's stock `sudoers` keeps `HOME`** (`Defaults env_keep += "HOME MAIL"`). Any launcher grant there fails until that line is removed: order isn't modelled, so a later `env_keep -= "HOME"` doesn't help. `docs/enforce-mode.md` should say so.
4. **`env_keep += "PATH"` with `secure_path`** fails, per the draft, though sudo's `secure_path` replaces a kept `PATH`. This over-strictness is deliberate and must not be compared natively. doas's own `PATH` handling stays unverified (draft 10); the CI probe decides vector 14.
5. **Options I left neutral that may deserve a ruling**: `CWD=*`/`runcwd=*` (the caller picks the working directory), `closefrom_override` (the caller's open descriptors reach the launcher), `preserve_groups` (the agent's groups on the gate's process), and `umask=0777` (the caller's umask).
6. **`%group` in a run-as list** that is neither one of the gate's groups nor an administrator group is "another user", even if root is a member: the reader doesn't list group members. This can under-report `declared`; it can't give a false pass for the gate's user.
7. **Startup cost**: each distinct name a policy line needs costs one `/usr/bin/id` (lazy, cached). A large `sudoers` adds those spawns to startup.

## 9. CTO follow-up (2026-12-16)

**The rule (concern 1 of §8, decided).** The `sudo` check reads `/etc/sudo.conf` (under the policy root, like the other policy files), because it can replace the sudoers policy or move `plugin_dir`, and the check would then judge a file sudo doesn't use. Same class as an `nsswitch.conf` `sudoers:` source other than `files`, so the same status, `unreadable`; no new status, and nothing here turns a `fail` or `unreadable` into a `pass`.

- File missing: no finding. Unreadable: `unreadable`. Failed read: unjudged, `fail`.
- Blank lines and comments are skipped. Real sudo 1.9.15p5 (run in a container with a root-owned `sudo.conf`) treats a `#` at the start of a line, **indented with blanks or a tab**, or after blanks as a comment (a trailing `# note` and `#sudoers_file=…` after the words are cut too). Keywords are case-insensitive, and tabs separate words. The reader follows all of that; a `#` inside a word isn't a comment (the extra word then reads as another policy, the safe side). Sudo also ignores a `sudo.conf` that root doesn't own.
- `Plugin sudoers_policy sudoers.so` with nothing after it (or a path ending `/sudoers.so`): the default, no finding. `Plugin sudoers_io …` and `Plugin sudoers_audit …` with a `sudoers.so` path: no finding.
- Any other `Plugin` line: `unreadable`, `/etc/sudo.conf:<line> names a sudo policy other than /etc/sudoers`. A `Plugin` line with no path is unjudged (`fail`).
- `Path plugin_dir …`: `unreadable`, same detail. Any other `Path`: no finding. `Debug …`: no finding.
- `Set disable_coredump`, `group_source`, `max_groups`, `probe_interfaces`: no finding. `Set developer_mode` true, on, yes or 1 (any case): `fail`, `/etc/sudo.conf:<line> developer_mode lets sudo load plugins root doesn't own`; false, off, no, 0: no finding.
- Any other line (another `Set`, an unknown keyword, a bad value): unjudged, `fail`.

Code: `src/enforce/sudo/sudoconf.ts` (the parser) and the read in `judge.ts`. Tests: `test/enforce-sudo.test.ts`, `describe('sudo.conf (CTO 2026-12-16)')`: each line kind, missing, unreadable, failed, the policy root, Debian and Ubuntu's stock file (all comments) as a fixture, and an otherwise-passing policy turned from `pass` to `unreadable`. `SUDO_VECTORS` is unchanged (still the draft's vectors 1 to 29, for 21A-25). Vectors 20 and 26 now also assert the rendered `sudo unreadable (config.enforce.declaration covers it)` line through 21A-10's `enforcePassLine`. `sudoconf.ts` is at 100%.

**Reviewed concerns (§8), recorded:**

1. `/etc/sudo.conf`: built, as above.
2. **The policy files' own modes aren't checked: no change.** Sudo itself refuses a policy file that isn't root's or is group- or world-writable, so an agent-writable policy file can't take effect.
3. **macOS's stock `env_keep += "HOME MAIL"`.** The judge doesn't model order, so a later `-=` can't undo it; the operator must remove `HOME` from that stock line. Docs go to 21A-27c; the run is 21A-28's macOS run.
4. **`CWD=*`, `closefrom_override`, `preserve_groups` and `umask=0777` stay neutral.** The reference launcher does `env -i`, `umask 077` and `cd`, and the operator docs (27c) will require a custom launcher to do the same.

**Merge with `feat/21a-enforce-watch-meta` (`4371ddc`).** Conflicts in `CHANGELOG.md` (both lines kept) and `test/enforce-config.test.ts` (21A-10's text and report beside the `sudo` entry). `check.ts` and `io.ts` merged cleanly; 21A-10 removed `enforceRefusal`, so the sudo tests use `enforceFailText`. Three `test/enforce-report.test.ts` expectations assumed every check was a stub and now exclude `sudo`; the multi-copy runner gives a watch copy the same no-policy-file seam, so `generations.multi.ts` doesn't depend on the machine's sudoers.

**Gates after the merge (Node 22.23.3):** build, typecheck and typecheck:test clean; `check:invisible` 797 files clean; `test:coverage` 123 files, 6,035 tests, statements 99.45%, `src/enforce/sudo/*` and `checks/sudo.ts` 100% (statements, branches, functions); full `test:multi` 21 files, 80 passed, 1 skipped; `example:e2e` all 30 checks; rc18 self-check 90 passed; rc19 self-check 83 passed.
