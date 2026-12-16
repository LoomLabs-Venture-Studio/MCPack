---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-12a
requirements: R-34, draft 1.4 (rows `owner` and `mode`; "The private set", "The trusted set", "Each path"), 1.6 (the two checks' details), 1.10 (the seam), T-J5, A-10
status: complete (awaiting CTO review)
---

# 21A-12a Summary: `owner`, `mode` and the sets of paths they judge

Branch `plan/21a-12a-path-checks`, from `feat/21a-enforce-watch-meta` (`4371ddc`). Not pushed. **The board checkpoint did not fire.** Every path is classified from the snapshot alone (section 2). The macOS write-class right names are the draft's own list (§1.4's `mode` row). WSL's storage rule is built as the draft's `owner` row puts it, with the file system types counted as Linux storage listed in section 4.

## Commits

| Commit | What |
|---|---|
| `a257320` | feat(21A-12a): `src/enforce/walk.ts` (the walk and both checks' findings), `src/enforce/paths.ts` (the sets, the process's facts, the hook), `src/enforce/acl-macos.ts` (`/bin/ls -ldei`, the ACL rules) |
| `156085e` | feat(21A-12a): `src/enforce/checks/owner.ts` and `mode.ts` replace the stubs; the check's input, the seam's members, the tests' healthy seam, the stub-reading tests, CHANGELOG |
| `702cb80` | test(21A-12a): `test/enforce-paths.test.ts` (54 tests) |
| (this file) | docs(21A-12a): summary |

**Files outside `files_modified`, and why:**

- `src/serve.ts`: one line. The check's input gains `config: snapshot`, so the sets can be built from the snapshot.
- `test/enforce-config.test.ts` and `test/enforce-report.test.ts`: four expectations read the stubs' output (`owner (not built)`, `owner pass;`). They now expect `owner` and `mode` to judge the machine.
- `test/support/copy-runner.ts` and `test/support/journal-process.ts`: their children run `dist` with an inline seam. Each gains the healthy answer for the path checks.
- `CHANGELOG.md`: one line under "### Phase 21 (in progress)".

`src/keys/file-provider.ts` needed no change: 09b already records the path (`fileKeyProviderPath`), and the snapshot's `snapshotFacts(config).keyFilePath` reads it.

**The new tests fail at `4371ddc`.** All 54 in `test/enforce-paths.test.ts` fail there, because the file can't load: `src/enforce/acl-macos.ts` doesn't exist. I also copied only the three new modules and `checks/` onto `4371ddc`'s registry, where `owner` and `mode` are still stubs. 36 of the 54 then fail: every test that goes through `runEnforceCheck`. The other 18 test the new modules directly (the sets, the parsers, the readers). Three of the four changed expectations in the existing files also fail there.

## 1. How it fits

- **`runEnforceCheck`** keeps a `CHECKS` registry: `owner: ownerCheck`, `mode: modeCheck`. An ID not in it is still a stub. 21A-11 built the same scaffold (its `type Check`, its doc lines and its `runEnforceCheck` line), so the two merge with only the registry's entries and the input's fields to join by hand.
- **`EnforceCheckInput`** gains `config?: object` (the snapshot) and `subject?: PathSubject` (`{ uid }`). The subject is the gate's own user when left out; 21A-15 passes `--gate-user`'s there (plan check m2).
- **Both checks share one walk.** `pathVerdicts(input, io)` memoises by input and seam, so `/` is read once per run (test EN-12a-2).
- **The seam** (`src/enforce/io.ts`, its own lines, typed with inline `import()` types so no new file names the seam) gains `lstat`, `readlink`, `readdir`, `macAcls`, `mountinfo` and `pathFacts` (`platform`, `wsl`, `uid`, `execPath`, `cwd`, `packageDir`). A member left out reads the system. `src/enforce/` still reads no environment variable and no `process.argv` (EN-9f).
- **The healthy seam** (`ENFORCE_IO`, and inline in the two children): Linux outside WSL, the subject user 0, every path user 0's directory with mode 0700 and nothing in it. Both sets pass. 21A-15 replaces it.
- **Results.** `owner` passes with `paths` (the distinct paths of the sets that exist, counted once each). `mode` carries no count: the draft's line is `owner pass (12 paths); mode pass` (§1.6), and the draft wins over plan check m5. A failure's detail is the first finding in walk order: the private set, then the trusted leaves, then the cross-check, then the code trees, then the ACLs.

## 2. The sets as built

All of them come from the snapshot and `config.enforce` as normalised. In enforce mode the `launcher` check requires the process's working directory, command line and environment to equal `config.enforce.launcher`'s, so `PATH`, `HOME` and the script are read from there. Without `config.enforce` (watch mode) they aren't known and aren't judged; `launcher` fails for it. `execPath`, the working directory, the user ID and MCPack's package directory are the process's own (`process.execPath`, `process.cwd()`, `process.geteuid()`, `import.meta.url`), or the seam's.

**The private set** (the gate user's; mode `& 0o077` zero; components root's or the gate user's):

| Class | Kind | Source |
|---|---|---|
| The journal directory and every entry below it, its five `JOURNAL_SUBDIRS` included | tree: no links; directories exactly 0700; files and sockets without group or other bits; may be missing (then its parent is judged) | `config.journal.dir` |
| The key file's directory | leaf | `snapshotFacts(config).keyFilePath`, resolved against `cwd` |
| The key file itself | macOS ACLs only (type, owner and mode stay its provider's) | the same |
| The manifest | leaf | `config.manifest.file` |
| Each `config.enforce.paths` entry | leaf | `config.enforce.paths` |
| A reference file sink's directory outside the journal, and every entry | tree (the journal's rule) | `fileSinkDirectory(config.evidence.sink)` |
| Each proxy upstream's `secretFiles` and their directories | 21A-13a, through the hook | |

**The trusted set** (root's; mode `& 0o022` zero; every component the same):

| Class | Kind | Source |
|---|---|---|
| `process.execPath` | leaf | the process |
| The launcher's wrapper, and its service file when given | leaf | `config.enforce.launcher` |
| Each `PATH` directory (an empty or relative entry can't be examined) | leaf | `launcher.env.PATH` |
| Each proxy upstream's absolute `command` (a bare one is the `upstream` check's) | leaf | `config.upstreams[].command` |
| The script's directory | code tree, node scope | `launcher.command`'s script element, found past the allow-list's options (`--x v`, `--x=v`, `--`) |
| MCPack's package directory | code tree, node scope | `import.meta.url` (plan check m4 names it) |
| For each node-scope root: every existing `node_modules` in it and in each ancestor up to `/`, from the path as given and from where it resolves | code tree, when present | |
| For each node-scope root: each ancestor's `package.json` | leaf, when present | |
| `$HOME/.node_modules`, `$HOME/.node_libraries` | code tree, when present | `launcher.env.HOME` |
| `<prefix>/lib/node` (`prefix` = `execPath/../..`) | code tree, when present | |
| `upstreamCode` roots and an upstream's code trees (a second Node's `lib/node`, entry points, library folders) | 21A-13b, through the hook | |

**The hook for 21A-13a and 21A-13b.** `PATH_CONTRIBUTORS` in `src/enforce/paths.ts` is a frozen list of `(context, builder) => void`. Each plan adds one entry on its own line. `context` is `{ config, enforce, gate }`, where `gate` holds the process's facts. `builder.addPrivatePaths([{ path, kind: 'leaf' | 'tree' | 'acl', mayBeMissing? }])` adds to the private set. `builder.addTrustedRoots([{ path, kind: 'leaf' | 'tree', optional?, nodeScope? }])` adds to the trusted set. `nodeScope: true` adds the `node_modules` and `package.json` of every ancestor. 12b's socket-directory check and 15's command can call `judgePaths(sets, subject, options, io)` directly, then render with `ownerDetail` and `modeDetail`.

## 3. Conditions that fail, and the test for each

All tests are in `test/enforce-paths.test.ts`.

| Check | Condition | Detail (§1.6) | Test |
|---|---|---|---|
| owner | A private path another user owns (manifest, `paths` entry, key directory, journal entry, approver socket, sink file) | `<path> belongs to user <uid>, not user <gate>` | EN-12a-3 "the manifest, a paths entry…", "every journal subdirectory's entries…", "a reference file sink…" |
| owner | A trusted path not root's (wrapper, Node, a code file, a `package.json` or `node_modules` up to `/`, a global folder) | `<path> belongs to user <uid>, not root` | EN-12a-4 "the launch chain…", "a code file…", "the code-tree roots up to /…" |
| owner | A component, or a link on the way, another user owns (an intermediate link's target, a Homebrew prefix, `/bin` owned by another) | `<component> belongs to user <uid>` | EN-12a-3 "the components above a private path…"; EN-12a-5 "an intermediate link…", "a Homebrew-style prefix…", "a link another user owns…" |
| owner | A private leaf that is a link (manifest, journal directory, an entry in a private tree) | `<path> is a symbolic link` | EN-12a-3 "a private leaf that is a link…", "every journal subdirectory's entries…", "a reference file sink…" |
| owner | A code-tree link leading out of the trusted roots (directly, through an outside hop, or to a missing outside target) | `<link> in the code tree leads outside it` | EN-12a-4 "a link in a code tree…" |
| owner | A private path in a code tree, or one path in both sets | `<path> belongs to user <uid>, not root`, or `<path> can't be examined (in the trusted set)` when missing | EN-12a-4 "a private path inside a code tree…" |
| owner | On WSL, `9p` or `drvfs` storage | `<mount point> is on Windows storage` | EN-12a-6 "ext4 passes; 9p and drvfs…" |
| owner | On WSL, another file system, no mount, or `mountinfo` unreadable or malformed | `<path> can't be examined (file system <type>)` / `(no mount)` / `/proc/self/mountinfo can't be examined (<code>)` | EN-12a-6 (both tests) |
| mode | A private path with group or other bits; a private-tree directory not exactly 0700 | `<path> has mode <octal>; it must have no group or other access` | EN-12a-3 "the manifest…", "every journal subdirectory's entries…", "a reference file sink…" |
| mode | A trusted path, or a component that isn't a link, writable by group or others (sticky `/tmp` included); a link in a group-writable parent | `<path> is writable by group or others` | EN-12a-3 "the components…"; EN-12a-4 "the launch chain…", "a PATH directory another user can write…", "a code file…"; EN-12a-5 "a link another user owns…" |
| mode | macOS: an allow entry on a private path (the key file included); an allowed write-class right, each of the ten, or an unknown right on a trusted path or a component | `<path> has an ACL entry allowing another user or group` | EN-12a-7 "each write-class right…", "any allow entry on a private path…" |
| mode | macOS: ACLs unlisted, unreadable or unparseable | `the ACLs of <path> can't be listed` | EN-12a-7 "ACLs that can't be listed…" |
| both | A missing path (but the journal directory before creation): named by its first missing component | `<path> can't be examined (ENOENT)` | EN-12a-3 "the journal directory before creation…", "the manifest…"; EN-12a-4 "the launch chain…" |
| both | An unreadable path, listing or link; a name that isn't valid (`..`, `/`, NUL) or isn't UTF-8 (`EILSEQ`) | `<path> can't be examined (<code>)` | EN-12a-4 "a directory that can't be listed…", "an entry that can't be examined…"; EN-12a-5 "a link that can't be read…"; EN-12a-8 |
| both | A fifo, a device or an unknown type (a socket outside the private set) | `<path> can't be examined (<type>)` | EN-12a-3 "odd file types…"; EN-12a-4 "a code file…" |
| both | More than 40 link hops, or a loop | `<path> can't be examined (ELOOP)` | EN-12a-5 "40 link hops pass, 41 fail" |
| both | A file in the middle of a path; an empty or relative path | `(ENOTDIR)` / `(not an absolute path)` | EN-12a-5 "a link that can't be read…"; EN-12a-4 "a PATH directory…" |
| both | More than 100,000 code-tree entries in all | `the code trees have more than 100,000 entries` | EN-12a-4 "the entry limit…" |
| both | A platform other than Linux or macOS; no user ID; a seam read that throws | `/ can't be examined (platform <p>)` / `(no user ID)` / `(<code>)` | EN-12a-5 "a platform the walk doesn't know…", "a seam read that throws…" |

The ones that pass, each asserted in the same tests: a healthy deployment (EN-12a-2), `/bin` as a root-owned 0777 link (EN-12a-5), deny-only ACLs and read-class rights (EN-12a-7), ext4 and `tmpfs` on WSL (EN-12a-6), the journal directory before creation (EN-12a-3), a vanished entry, a link inside the roots and a dangling link inside the roots (EN-12a-4).

## 4. Decisions (each on the draft)

1. **WSL storage (§1.4 `owner`).** Mounts are judged on Linux only when WSL's marks are found, or when a mark can't be read, which counts as WSL. A path's mount is the longest mount point above it, and the later line when two share a point. `9p` and `drvfs` are Windows storage. Linux storage is `ext2`, `ext3`, `ext4`, `xfs`, `btrfs` and `tmpfs`. Any other type can't be examined (fail closed; the task's "unclassifiable mounts"). Outside WSL the table isn't read, so a Docker `overlay` root passes. The marks are the ones 21A-11's `wsl` check reads.
2. **macOS ACLs (§1.4 `mode`).** Any allow entry on a private path fails: the draft says "another user or group", and an entry's name can't be matched to the gate's user without a directory-services lookup. A right that isn't one of `ls`'s read-class names counts as write-class. An entry of type `unknown` counts as allow. Deny entries are ignored. The ACLs are read after the walk, one `ls` per device with at most 1,000 paths or 128 KiB of arguments each, `LC_ALL=C`, with blocks matched by inode. A path holding a control character is never passed to `ls`; it is unreadable. They aren't read once `mode` has failed.
3. **Links (§1.4 "Each path").** A link component is judged by its owner (root's, or among a private path's parents the gate user's) and by its parent. Its own mode bits never are. A code-tree link must lie in a trusted root at every hop, and so must where it ends. A dangling one ends where the walk stopped, so a missing target inside a root passes.
4. **A missing path** names its first missing component: `/etc can't be examined (ENOENT)` for `/etc/mcpack.service`.
5. **The cross-check (§1.4 `owner`: "no private path in a code tree").** §1.6 has no detail of its own for it. A gate-owned private path in a code tree reads `<path> belongs to user <uid>, not root`. A missing one reads `can't be examined (in the trusted set)`.
6. **A private path's type:** a file, a directory or a socket (the approver socket). Anything else can't be examined.
7. **The script's directory** comes from `launcher.command`, not `process.argv[1]`, which `src/enforce/` may not read (EN-9f). Its own option parser covers the allow-list's value options.

## 5. Figures

- The real check with no configuration (this checkout as MCPack's package directory, about 7,600 entries): 38 to 53 ms per run over five runs (`dist`, Node 22.23.3).
- A fake tree of 100,000 entries: 26 ms (`judgePaths` with seam reads).
- `test/enforce-paths.test.ts`: 54 tests in about 0.7 s.
- Coverage: 100% of statements in every new file (`walk.ts` 339/339, `paths.ts` 111/111, `acl-macos.ts` 70/70, `owner.ts` 9/9, `mode.ts` 8/8, `check.ts` 5/5). The suite is at 99.43%.

## 6. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 794 files clean |
| `npm run test:coverage` | 123 files, 5,781 tests passed; statements 99.43% |
| `npm run test:multi` | 21 files, 80 passed, 1 skipped (the environment's existing full-volume, Docker or shim skip) |
| `npm run example:e2e` | all 30 checks in 2.2 s |
| `rc18-self-check` / `rc19-self-check` | 90 passed / 83 passed, 0 failed |
| Private terms (`grep -c -i -f`) | 0 in every changed file |

## 7. Concerns for the CTO

1. **Merging with 21A-11.** Both plans add the `CHECKS` registry (same scaffold), fields on `EnforceCheckInput`, members in `io.ts`, and a change to the same `runEnforceCheck({...})` call line in `serve.ts` and to the same seam lines in `copy-runner.ts` and `journal-process.ts`. Each conflict is a join of two lists. 21A-11's seam has `platform` and its own WSL reads; mine has `pathFacts.platform` and `pathFacts.wsl`. They can be unified once both are merged.
2. **The script parser duplicates what the launcher check (21A-13) will parse.** Share it once that check lands.
3. **Watch mode now walks the real machine** at each gated start. That is about 40 ms here, and up to a second for 100,000 entries. On macOS one `ls` runs per 1,000 paths. In the suite's watch starts, `mode` fails wherever the journal is under `/tmp`.
4. **Not judged here:** `NODE_PATH` in `launcher.env` (the launcher check's to refuse), a relative upstream command (13b), and `upstreamCode` (13b).
5. **MCPack's package directory is walked in full (plan check m4).** In a development checkout that is the repository, `.git` included.
6. **The healthy seam's subject is user 0.** This affects the path checks only; 21A-11's `root` check has its own seam.
