---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-13b
requirements: R-34, A-10, B-21A-25, draft 1.3 ("A proxy upstream's launch chain", "The native form", `upstreamCode`), 1.4 row `upstream` and "The trusted set", 1.6, 1.10, N19; C21A-R3-4, G21A-R3-1, G21A-R3-3
status: complete (awaiting CTO review); the refused list and the header rule are pending the board (below)
---

# 21A-13b Summary: the `upstream` check and the proxy upstream's launch chain

Branch `plan/21a-13b-upstream`, from `91b9489`. Not pushed. **The board checkpoint fired** (the refused list's two unnamed categories, and the native form's header rule); the CTO directed on 2026-12-16 to build exactly to the signed text while the board answers. See "Pending the board (2026-12-16)". No new dependency, no new environment variable, no change to a signed format or a D-NN decision.

## Commits

| Commit | What |
|---|---|
| `a024398` | `refactor`: the walk's resolver is one exported function, `resolvePath` (`walk.ts`), and `codeOf` is exported; the walk's behaviour is unchanged |
| `4f142b1` | `feat`: `refused-names.ts`, `binary.ts`, `checks/upstream.ts`, the contributor and the shared judgment in `paths.ts`, the registry (no stub left) in `check.ts`, the seam's `commandHeader`; the healthy seam and `enforceFixture().upstreamCode`; the tests that asserted `upstream` was a stub; CHANGELOG |
| `6ec13eb` | `test`: `test/enforce-upstream.test.ts` (46 tests) |
| (this file) | docs summary |

## The accepted forms (draft 1.3)

In a proxy deployment (`config.upstreams` given) each upstream is judged in this order; the first failure is the check's detail. Not a proxy deployment: `upstream` passes and adds nothing.

1. `config.enforce.upstreamCode` given (watch mode has no `config.enforce`, so it fails there and the report says so).
2. `command` an absolute path.
3. `command`'s name, as given, not on the refused list.
4. `upstreams[].env` names no launch-sensitive variable but `HOME`.
5. The working directory: the upstream's `cwd` (absolute, an existing directory) else `launcher.cwd`; resolved through its links.
6. `command` resolved through its links (the walk's resolver): an existing regular file.
7. Its name, as resolved, not on the refused list.
8. **Identification.** The Node form when the resolved command is `process.execPath` resolved (no header read). Otherwise the header is read: not ELF or Mach-O is an unsupported loader; native but not a file `upstreamCode` names itself (an entry that resolves to the same file) fails "doesn't name itself"; named itself and called `node` is the Node form (a second Node); named itself otherwise is the native form.
9. **Node form:** options by §1.2's allow-list (`scanNodeOptions`); no entry point (`[]`, `--`, options only: the REPL on stdin) fails as entry point `(none)`; the entry point resolved as Node resolves it (`path.resolve` against the working directory, then every link) must be a regular file equal to a file entry or inside a directory entry of `upstreamCode`.
10. **Arguments** (after the entry point; every argument of the native form): each read as the kernel resolves it (`<cwd>/<arg>`, `..` physical) and as `path.resolve` writes it, where they differ. An existing path is root's (a trusted leaf), the gate user's (a private leaf) or fails "belongs to user". Missing and `ENOTDIR` are not paths.
11. Anything unreadable on the way fails `upstream "<id>": <path> can't be examined (<code>)`, the path where resolving stopped; a seam read or the process's facts that throw report `/`.

What it adds to the sets (`upstreamLaunchPaths`, the fourth `PATH_CONTRIBUTORS` entry): each `upstreamCode` entry as a tree; the directory of each file entry as a tree; the selected Node's `<prefix>/lib/node` (optional); the entry point as given (a leaf) and its resolved directory (a tree, `nodeScope`); `$HOME/.node_modules` and `$HOME/.node_libraries` (optional) when `env` names `HOME`; the upstream's `cwd` and each existing argument by owner. `owner` and `mode` then judge them, so root-owned code that group or others can write fails `mode`.

## The refused list as built (`src/enforce/refused-names.ts`)

One frozen constant, `REFUSED_PROGRAMS`, by the draft's categories, exactly the names 1.3 lists. A name matches without regard to case (macOS's file systems usually ignore case, so `/usr/bin/Timeout` is `timeout` there); an entry ending `*` matches any name it starts.

| Category | Names |
|---|---|
| shells | `sh`, `bash`, `dash`, `zsh`, `ksh`, `fish` |
| env | `env` |
| interpreters | `python*`, `ruby`, `perl`, `php`, `java`, `lua`, `Rscript`, `tclsh`, `awk`, `gawk` |
| javascriptRuntimes | none: see "Board decision Q1 built" below |
| packageRunners | `npm`, `npx`, `pnpm`, `yarn`, `uv`, `uvx`, `pipx` |
| containerClients | none: see "Board decision Q1 built" below |
| processWrappers | `timeout`, `nice`, `ionice`, `nohup`, `stdbuf`, `setsid`, `setpriv`, `chrt`, `taskset`, `numactl`, `flock`, `xargs`, `time`, `chroot`, `unshare`, `nsenter`, `runuser`, `su`, `sudo`, `doas`, `systemd-run`, `firejail`, `bwrap`, `strace`, `ltrace`, `gdb`, `valgrind`, `busybox`, `toybox` |
| dynamicLoader | `ld.so`, `ld-linux*`, `ld64.so*`, `dyld` |

The test's `DRAFT_REFUSED` table repeats the list; a board addition is one line in the constant and its names in that table (each name is then run through the check as a named native file).

## What each upstream form passes or fails on

Tests are in `test/enforce-upstream.test.ts` (EN-13b-n) unless named.

| Upstream | Result | Test |
|---|---|---|
| §1.3's matching configuration (`/usr/bin/node`, `/opt/mcpack-upstream/server.js`) | pass (upstream, owner, mode) | EN-13b-1 "§1.3's matching configuration" |
| not a proxy deployment (build, wrap) | pass, nothing added | EN-13b-1 "not a proxy deployment" |
| `upstreamCode` not given; watch mode | fail `noCode`; watch reports it | EN-13b-1 "upstreamCode not given" |
| `node`, `./node`, `bin/node`, `""`, a non-string | fail "isn't an absolute path", nothing read | EN-13b-1 "a relative or bare command" |
| a link to the gate's Node | pass, no header read | EN-13b-1 "the Node form" |
| `/usr/bin/node` when the gate's Node is elsewhere or missing | fail "doesn't name itself" | EN-13b-1 "a Node other than the gate's" |
| second Node `/opt/node20/bin/node` named itself | pass; fail owner/mode when `/opt/node20/lib/node` is the agent's or 0777; fail "doesn't name itself" when only its directory is listed; fail unsupported when it is a script | EN-13b-1 "a second Node named itself" |
| native ELF named itself | pass | EN-13b-1 "the native form" |
| native inside a listed directory, not named itself | fail "doesn't name itself" | EN-13b-1 "the native form" |
| native named itself with an agent's sibling | fail owner | EN-13b-1 "the native form" |
| Mach-O (all four magics, both byte orders) | pass | EN-13b-1 "a header" |
| `#!` script, text, 3 bytes, empty | fail unsupported | EN-13b-1 "a header" |
| every refused name, named itself | fail refused | EN-13b-2 "every entry" |
| `timeout`, `env`, `nice`, `ld-linux-x86-64.so.2` named in `upstreamCode` | fail refused | EN-13b-2 "timeout, env, nice and ld-linux" |
| a harmless name linking to `timeout` or `python3` | fail refused (as resolved) | EN-13b-2 "as resolved" |
| `timeout 10 /usr/bin/python3 <private file>` | fail refused; the file never read | EN-13b-2 "`timeout 10 …`" |
| `--import=…`, `--require=…` (both spellings), `--env-file=…`, `--test`, `--run`, `--openssl-config=…`, `-e`, `-p`, `-i`, `--inspect`, a bad value | fail option | EN-13b-3 "each refused loader" |
| allowed options; `--title <path>` (a value, not an argument); `--` then entry | pass | EN-13b-3 "allowed options pass" |
| no entry point | fail entry `(none)` | EN-13b-3 "no entry point" |
| `server.js`, `lib/tools.mjs` against `cwd: /opt/mcpack-upstream` | pass | EN-13b-3 "a relative entry point" |
| `../../home/agent/server.js` against the upstream's or the gate's cwd | fail entry `/home/agent/server.js` | EN-13b-3 "a relative entry point" |
| `server.js` against the gate's cwd | fail ENOENT, or entry when the file exists | EN-13b-3 "a relative entry point" |
| entry in the private set, outside the roots, a directory, missing | fail entry / can't be examined | EN-13b-3 "an entry point in the private set" |
| entry linking out of the roots; a link into the roots from a gate-owned directory | fail entry; pass upstream and fail owner | EN-13b-3 "through links" |
| `upstreamCode: [server.js]`, an agent's `helper.mjs` or `package.json` beside it | fail owner | EN-13b-3 "a single-file upstreamCode" |
| agent-writable or agent-owned `/opt/node_modules` | fail mode / owner | EN-13b-4 "/opt/node_modules" |
| agent-owned `package.json` above the entry point; above the gate's script | fail owner | EN-13b-4 "an agent-owned package.json" |
| an argument another user owns | fail argument | EN-13b-5 |
| a root-owned or gate-owned argument | pass (trusted or private leaf); fail mode when group-writable or readable by others | EN-13b-5 |
| options, words, missing paths, a path through a file, `""` | skipped | EN-13b-5 "what isn't an existing path" |
| `lnk/../notes.txt` (kernel and `path.resolve` differ) | each judged | EN-13b-5 "a relative argument" |
| native form, first argument another user's | fail argument | EN-13b-5 "the native form judges every argument" |
| `NODE_OPTIONS`, `LD_PRELOAD`, `PATH`, `npm_*`, `BASH_ENV`, `DYLD_*` in `env` | fail env | EN-13b-6 |
| `cwd` relative, missing, a file; root's; gate's; another user's; group-readable | fail; trusted; private; owner fails; mode fails | EN-13b-6 "the upstream's cwd" |
| unreadable command, component, link, header, `/`, loop | fail can't be examined | EN-13b-7 |
| a real proxy start with `/usr/bin/timeout`, and with the fixture | refused, nothing starts, no secret read; the fixture starts | EN-13b-10 |

## Files outside `files_modified`, and why

- `src/enforce/walk.ts`: the resolver extracted (`resolvePath`, `ResolveSteps`, `Resolved` exported) so the check reuses the walk's resolution instead of writing a second one; `codeOf` exported for `binary.ts`. The walk's results are unchanged (all of 12a's tests pass unchanged).
- `CHANGELOG.md`: the entry under "### Phase 21 (in progress)".
- Tests that asserted `upstream` was the stub, or depended on it: `test/enforce-config.test.ts` (EN-9c: no stub left; the old shortcut now changes nothing), `test/enforce-accounts.test.ts`, `test/enforce-sudo.test.ts`, `test/enforce-report.test.ts` (the every-check-fails case now uses a proxy deployment; `upstream` passes in build mode), `test/multi-copy/generations.multi.ts` (the watch copy fails `launcher` and `declaration` only).
- `test/fingerprint.test.ts`: its reordered `config.enforce` now carries `enforceFixture().upstreamCode`.
- `test/proxy.test.ts`: one assertion, "the key file isn't opened", matched `ENOENT`; the check itself now names a path it can't examine on this machine, so it matches the key file's name instead.

## Decisions within the signed text

1. **A second Node must be native.** "a file named `node` … (another Node installation)": a script called `node` named in `upstreamCode` is an unsupported loader, not the Node form.
2. **The entry point is resolved as Node resolves it:** `path.resolve` against the physical working directory, then through every link (Node's main module is its real path). Arguments are judged both ways where the kernel's reading and `path.resolve`'s differ.
3. **Where an upstream form is decided by the header,** the header is read for a command not named itself too, only to choose between "doesn't name itself" (native) and "isn't Node or a native executable" (anything else).
4. **`upstreamCode` is judged only in a proxy deployment.** Its field comment: "Proxy mode, and required there"; in build and wrap mode it names nothing that runs.
5. **The upstream's `cwd`** has no detail of its own in 1.6: relative, missing or not a directory fails `can't be examined`; otherwise it joins the trusted set (root's) or the private set (any other owner, which `owner` then fails).
6. **Names compare without case**, for macOS (above).
7. **A missing `upstreamCode` entry** is `owner`'s to fail (a non-optional trusted root); one that can't be examined fails `upstream` too.

## Finding (not changed; for the CTO)

12a's walk judges `$HOME/.node_modules` and `$HOME/.node_libraries` as trusted paths through `HOME`'s components, and a trusted path's components must be root's. So §1.3's own matching configuration (`HOME: '/srv/mcpack-gate'`, the gate user's private directory) fails `owner` (`/srv/mcpack-gate belongs to user <gate>`), with or without this plan (confirmed with `judgePaths` directly). `test/enforce-upstream.test.ts` makes that directory root's, with a private subdirectory for the gate user's files. 21A-27c's docs may need to say `HOME` must be root's, or the draft's example may need to change.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build` | clean |
| `npm run typecheck` | clean |
| `npm run typecheck:test` | clean |
| `npm run check:invisible` | `check-invisible-chars: 832 file(s) clean.` |
| `npm run test:coverage` | 129 files, 6,360 tests passed; all files 99.41% statements (floor 99%); **every file under `src/enforce/` 100% statements and branches** (read from `coverage/coverage-final.json`) |
| `npm run test:multi` (full) | 24 files: 88 passed, 1 skipped (an `it.skipIf` that depends on the machine, skipped before this plan too) |
| `npm run example:e2e` | `PASS  all 30 checks` |
| `rc18-self-check.ts` / `rc19-self-check.ts` | 90 passed, 0 failed / 83 passed, 0 failed |

`grep -c -i -f ~/mcpack-local/private-terms.txt` prints 0 for every changed file and this one.

## New tests at `91b9489`

All 46 fail with `src/` at `91b9489` (checked out over this branch's `src/` for one run, then restored): the file can't load, since `src/enforce/binary.ts`, `refused-names.ts` and `checks/upstream.ts` don't exist there (`Cannot find module '../src/enforce/binary.js'`).

## Pending the board (2026-12-16)

**The phase gate, 21A-29, can't close while this section is open.** Built exactly to the signed text; the board was asked (CTO, 2026-12-16) about the two points below.

### 1. Names the refused list doesn't cover

Checked on this machine (Ubuntu 24.04 under WSL2). Each is an ELF executable, none is on the list as given or as resolved, and each runs a command or code it is given (shown running one: `setarch x86_64`, `prlimit`, `perl5.38.2 -e`, `mawk BEGIN`, `x86_64`, `dbus-run-session`):

- `/usr/bin/perl5.38.2` (a hard link to `perl`, same inode), `perl5.38-x86_64-linux-gnu`
- `mawk` (`nawk` resolves to `gawk` and `awk` to `gawk`, caught as resolved)
- `setarch` and its links `i386`, `x86_64`, `linux32`, `linux64`
- `prlimit`, `script`, `watch`, `sg` (resolves to `newgrp`), `dbus-run-session`, `ip` (`ip netns exec`), `find` (`-exec`)
- container clients: `ctr`, `runc`, `docker`
- (`rbash` resolves to `bash` and `python3` to `python3.12`: caught as resolved.)

Positive identification still holds: none of these passes unless the operator names it in `upstreamCode` itself. The list is what catches a mistaken listing.

### 2. Node falls back to `/bin/sh` on `ENOEXEC`

On Linux, Node's `spawn` with `shell: false` (as `src/transport/upstream-stdio.ts` starts the upstream) runs a file the kernel refuses with `ENOEXEC` through `/bin/sh`. Observed with Node 22.23.3: a file with no `#!` printed `ran-as-shell`; a file starting `\x7fELF` with an `e_type` of 1 (a relocatable object, which `execve` refuses) ran through `/bin/sh` too (stderr `fakeelf: 1: ELF...: not found`, exit 0). So "starts with an ELF or Mach-O header" can pass a file the kernel won't run and the shell then reads as a script. It still has to be root's, named itself and not writable by others, so the operator would have to name such a file.

### Proposed (not built)

- **Additions to the refused list:** `perl*`, `ruby*`, `php*`, `lua*`, `tclsh*`, `pypy*`, `mawk`, `nawk`; JavaScript runtimes `nodejs`, `node` followed by anything else, `deno`, `bun`, `qjs`; container clients `docker`, `podman`, `nerdctl`, `ctr`, `crictl`, `runc`, `crun`, `kubectl`; wrappers `setarch`, `i386`, `x86_64`, `linux32`, `linux64`, `prlimit`, `script`, `watch`, `sg`, `newgrp`, `dbus-run-session`, `ip`, `find`, `capsh`, `pkexec`; shells `ash`, `mksh`, `csh`, `tcsh`, `rbash`, `pwsh`; macOS `arch`, `sandbox-exec`, `caffeinate`, `osascript`. Each is one line in `REFUSED_PROGRAMS` and its rows in the test's `DRAFT_REFUSED`.
- **A stricter header check:** this platform's own format and processor: ELF with `e_type` `ET_EXEC` or `ET_DYN`, `e_machine` this processor's, sane `e_phentsize` and `e_phnum`; Mach-O with `filetype` `MH_EXECUTE` and `cputype` this processor's (a universal file with a slice for it). The change is `nativeHeader` in `src/enforce/binary.ts` alone; `HEADER_BYTES` (64) already reads enough for it.
- `binfmt_misc` isn't read (as directed).

## Board decision Q1 built (2026-12-16)

The board adopted the proposed refused-list additions in full (`21-CONTEXT.md`, "Board decision: Q1"). Built exactly that list in `src/enforce/refused-names.ts`; the list only grows, nothing is loosened.

- **Interpreters:** `perl`, `ruby`, `php`, `lua`, `tclsh` became `perl*`, `ruby*`, `php*`, `lua*`, `tclsh*` (supersets); added `pypy*`, `mawk`, `nawk`.
- **Shells:** added `ash`, `mksh`, `csh`, `tcsh`, `rbash`, `pwsh`.
- **javascriptRuntimes** (was empty): `nodejs`, `node+`, `deno`, `bun`, `qjs`.
- **containerClients** (was empty): `docker`, `podman`, `nerdctl`, `ctr`, `crictl`, `runc`, `crun`, `kubectl`.
- **processWrappers:** added `setarch`, `i386`, `x86_64`, `linux32`, `linux64`, `prlimit`, `script`, `watch`, `sg`, `newgrp`, `dbus-run-session`, `ip`, `find`, `capsh`, `pkexec`, `arch`, `sandbox-exec`, `caffeinate`, `osascript`.
- **The `node` edge:** `*` means "starts with", the bare prefix included, so `node*` would have refused `node` and broken the Node form. A second pattern form, a trailing `+`, means "this prefix plus at least one more character": `node+` refuses `nodejs`, `node20`, `node-v22`, never `node`. `refusedProgram` gains one line for it and the form is documented in the file's header; the Node form (`node`, or `process.execPath`) still passes.
- **Tests** (`test/enforce-upstream.test.ts`): `DRAFT_REFUSED` holds every new name (each run through the check as a named native file); versioned names (`perl5.38.2`, `ruby3.2`, `php8.3`, `lua5.4`, `tclsh8.6`, `pypy3`); the `node` edge both ways; `Docker` in either case; a link `myserver` to `nawk`, refused as resolved.
- **Still open:** Q2 (the native form's header test, so the header test is unchanged) and Q3 (`HOME` in the reference layout).

## Board decision Q2 built (2026-12-16)

The native form's header test (`nativeHeader` in `src/enforce/binary.ts`, still one function) is now strict. The platform, processor and byte order are parameters (defaults `process.platform`, `process.arch`, `os.endianness()`), and it returns `{ native: true }` or `{ native: false, wanted? }`.

- **Linux:** ELF only: magic `7f 45 4c 46`; `EI_CLASS` 2 for a 64-bit processor, 1 for `ia32` and `arm`; `EI_DATA` the machine's byte order; `EI_VERSION` 1; `e_type` `ET_EXEC` (2) or `ET_DYN` (3); `e_machine` the processor's (`x64` 62, `arm64` 183, `ia32` 3, `arm` 40, `ppc64` 21, `s390x` 22, `riscv64` 243, `loong64` 258; any other `process.arch` fails closed). Multi-byte fields are read in the file's own byte order. Checked against `/usr/include/elf.h` and this machine's `/usr/bin/ls` (x86-64 ELF).
- **macOS:** a thin little-endian 64-bit Mach-O (`cf fa ed fe`) with this processor's `cputype` (`arm64` `0x0100000c`, `x64` `0x01000007`) and `MH_EXECUTE`; or a fat file (`cafebabe`, `cafebabf`, big-endian) with an entry for this processor. A `cafebabe` Java class file is told apart by its count: only 1 to 16 entries that fit in the bytes read count. `HEADER_BYTES` is 1,024 (16 `fat_arch_64` entries need 520).
- **Any other platform:** fails closed.
- **Details:** a file with a native format that isn't this machine's reads `isn't an executable for this machine (x86-64 ELF)` (the format named by this machine); anything else (a script, text, a Java class file, too few bytes, an unknown processor) keeps `isn't Node or a native executable inside config.enforce.upstreamCode`.
- **Consequence for the docs:** an x86-64-only program on an Apple Silicon Mac, which runs through Rosetta, is refused. 32-bit Mach-O and big-endian Mach-O are refused everywhere.
- **Not read:** `binfmt_misc` (a program a registered handler would run is judged only by its header). A 2.1 item.
- **Tests:** fixtures are built from bytes at run time (`test/enforce-upstream.test.ts`): ELF fields one by one, other processors and byte orders, thin and fat Mach-O, a Java-class-like file, the second-Node rule.

