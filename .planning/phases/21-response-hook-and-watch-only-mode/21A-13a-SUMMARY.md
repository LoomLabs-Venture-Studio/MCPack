---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-13a
requirements: R-34, T-J6, draft 1.2 (`command`, `env`, the launch-sensitive list), 1.3 (the reference launcher, `secretFiles`), 1.4 row `launcher`, 1.5 step 3, 1.6, A-27, B-21A-3, B-21A-19, B-21A-26, B-21A-27, B-21A-30
status: complete (awaiting CTO review)
---

# 21A-13a Summary: the `launcher` check, Node's option allow-list, the launch-sensitive names and `secretFiles`

Branch `plan/21a-13a-launcher`, from `9a4c65a`. Not pushed. **Neither board checkpoint fired:** the reference launcher gave Node exactly `PATH` and `HOME` with both `dash` and `bash`, and every allow-list option is present on Node 22.13.0. No new dependency, no new environment variable, no change to a signed format or a D-NN decision.

## Commits

| Commit | What |
|---|---|
| `9dc8b2a` | `launcher` check, `node-options.ts` (allow-list and scanner), `names.ts` (launch-sensitive names), the seam's `launch` and `scriptIsFile`, the reference launcher fixture and its LA test; the stub-counting tests updated |
| `f337a50` | `upstreams[].secretFiles`: validation, the checked read, the child's environment, the fingerprint's bytes, the private set; CHANGELOG |
| `f32b302` | tests closing the branches left under `src/enforce/` (CTO notes, plus two in 12b's `socket.ts`) |
| (this file) | docs summary |

## Node's allow-list as built

Checked by running `node <option> -e 'process.stdout.write("ok")'` (exit 0, `ok`) on each version; `--mcpack-no-such-option` exits 9 (`bad option`), so the probe tells. The test `every listed option is one this Node accepts` repeats it on whatever Node runs the suite (CI's core job runs it on 22.13.0; run here on 22.13.0 too).

| Option | 22.13.0 | 22.23.3 | Spellings the scanner takes |
|---|---|---|---|
| `--enable-source-maps` | present | present | flag only |
| `--no-warnings` | present | present | flag only |
| `--no-deprecation` | present | present | flag only |
| `--trace-warnings` | present | present | flag only |
| `--trace-uncaught` | present | present | flag only |
| `--disable-warning=<code>` | present (both spellings) | present (both) | `=v`, `v`; `<code>` is `[A-Za-z][A-Za-z0-9_-]{0,63}` |
| `--max-old-space-size=<n>` | present (`=` only) | present (`=` only) | `=v`, `v`; `<n>` 1 to 12 digits |
| `--max-semi-space-size=<n>` | present (`=` only) | present (`=` only) | as above |
| `--stack-size=<n>` | present (`=` only) | present (`=` only) | as above |
| `--unhandled-rejections=<mode>` | present (both) | present (both) | `throw`, `strict`, `warn`, `none`, `warn-with-error-code` |
| `--title=<text>` | present (both) | present (both) | any non-empty text; a following value starting with `-` is refused, as Node refuses it |
| `--` | (ends options) | (ends options) | the next element is the script |

"`=` only": Node itself refuses the space spelling of its three V8 options (exit 9 on 22.13.0, 22.23.3 and 24.13.0), so a command written that way never starts; the draft lists both spellings and the scanner accepts both. Refused (each named as written, cut at 64 characters, display-escaped): every other option; a short flag (`-e`, `-p`, `-i`, `-r`, `-pe`); `-` alone; a listed flag with `=value` (`--no-warnings=1`); Node's underscore spelling (`--max_old_space_size=…`); a negation (`--no-enable-source-maps`); a value of the wrong kind or none.

## The launch-sensitive names

`PATH`, `HOME`, `TMPDIR`, `ENV`, `BASH_ENV`, `IFS`, `CDPATH`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `GCONV_PATH`, `LOCPATH`, `NLSPATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES`; prefixes `NODE_`, `LD_`, `DYLD_`, `npm_`, `BASH_FUNC_` (case-sensitive, as documented). Exemptions: `launcher.env` may set only `PATH` and `HOME` (both required); `upstreams[].env` only `HOME` (21A-13b applies it); `secretFiles` none. One source, `src/enforce/names.ts` (`launchSensitive(name, place?)`); `sudo/defaults.ts` re-exports the two lists it used to hold.

## What the reference launcher gave Node (gate 9 and the LA test)

Machine: Ubuntu 24.04.4 under WSL2, `/bin/sh` is `dash`, GNU bash 5.2.21. The fixture `test/fixtures/enforce/mcpack-gate-launcher` is §1.3's text byte for byte (a test compares it with the draft's block), mode 0755 in git.

- **Unmodified fixture,** with `dash` and with `bash`: no argument, exit 1 (`cd: can't cd to /srv/mcpack-gate`, the inner `/bin/sh` is dash either way); one argument, exit 64.
- **A copy differing only in its paths** (the fixed home and `cd` to a temp directory, `/usr/bin/node` to Node 22.23.3, the script to a probe, the shebang and the inner `/bin/sh -c` to the shell under test), run from another directory with `FOO`, `NODE_OPTIONS=--require=<preload>`, `BASH_ENV`, `ENV` and `IFS` set: with `dash` and with `bash`, Node's environment was exactly `{"HOME":"<home>","PATH":"/usr/bin:/bin"}`, its working directory the fixed home, `execArgv` `[]`, `argv[1]` the script; the preload never ran. With an argument: exit 64, nothing run.

## Decisions (each on the draft)

1. **`launcher` (1.2, 1.4, 1.6).** Order: `config.enforce` not given; `launcher.env` names a launch-sensitive variable other than `PATH`/`HOME` (new detail: `config.enforce.launcher.env names <NAME>, a launch-sensitive variable; only PATH and HOME may be set there`), or lacks `PATH` or `HOME` (`config.enforce.launcher.env doesn't set <NAME>`); working directory (an unreadable one fails); the command line, element by element from 0 (`argv[0]` is never compared); an option off the list; the environment (extra, then missing, then differing; counts only); the script. §1.6's `…` texts written out as `the environment lacks <n> names config.enforce.launcher.env lists` and `the environment has <n> values that differ`; a count of 1 is singular, as `owner pass (1 path)`.
2. **The script (1.2, plan check m3).** The allow-list's script index must be the element where Node put `argv[1]` (`1 + execArgv.length`), absolute, and a regular file by `lstat` (a link fails). The REPL, `-e` (refused as an option first) and `--` with nothing after it fail.
3. **System reads.** `launch` and `scriptIsFile` are seam members (healthy answers in `test/support/enforce.ts`, matching `enforceFixture()`); with no seam, `checks/launcher.ts` copies `process.cwd()`, `execPath`, `execArgv`, `argv` and the whole environment (null-prototype). EN-9f now allows exactly those three whole-object reads, in that one file.
4. **`secretFiles` names (1.3).** A key shaped like a variable name in any case that is launch-sensitive gets the draft's text, in every mode, before the check and before any file is read; then `env`'s rule (`[A-Z_][A-Z0-9_]*`, never echoed), at most 16, not also in `env`. Paths absolute, 1 to 4,096 bytes, no NUL or lone surrogate, never echoed. POSIX only, as `fileKeyProvider` (`secretFiles is POSIX only; …`).
5. **The read (1.3, 1.5 step 3).** After `checkAtStartup`, before the upstream spawns, in both modes, in the order given, through 12b's `readCheckedFile` with `maxBytes: 4,096`. Reasons: the key file's four (`checkedFileReason` in `file-provider.ts`), `is over 4,096 bytes` (the file's size, so a full 4,096-byte value plus its line break is refused), `holds a NUL or a line break` (after removing one trailing `\n` or `\r\n`: `\n`, `\r`, VT, FF, NEL, U+2028, U+2029), and two the draft doesn't list: `isn't UTF-8` (strict decoder) and `can't be read (<code>)` (a missing file, or `error` without a code). An empty value is allowed.
6. **Passing (1.3).** `createProxyBackend(upstream, { secrets })` adds the values after `upstreamEnv`'s names and deletes them from the transport's kept copy once connect settles; `forwardedEnv` never holds them.
7. **Fingerprint (A-27).** `assemble`'s `upstream.secrets` carries `{ name, path, bytes }` to `configFingerprint` (03's keyed digest, unchanged; `src/manifest/fingerprint.ts` needed no change), held in a `WeakMap` in `serve.ts` and dropped with `forwardedEnv`; `startProxy` zeroes the bytes once startup settles. The digest is over the raw file, trailing line break included.
8. **Private set (1.4).** A `PATH_CONTRIBUTORS` entry adds each file's directory, then the file, as private leaves. In enforce mode a missing secret file fails `owner`/`mode` (`can't be examined (ENOENT)`) before anything opens it.

## Files outside `files_modified`, and why

- `src/enforce/paths.ts`: named in Task 2's files; `scriptOf` uses the shared scanner, and the secret-file contributor.
- `src/enforce/sudo/defaults.ts`: re-exports the lists now in `names.ts` (21A-14 said 13a may move them).
- `src/serve.ts`: the `upstream.secrets` input member and the `SECRET_FILES` map (no new seam line; EN-9f's count holds).
- `CHANGELOG.md`: one entry under "### Phase 21 (in progress)".
- Tests updated because `launcher` is no longer a stub: `test/enforce-config.test.ts` (EN-9c, EN-9f), `test/enforce-accounts.test.ts`, `test/enforce-report.test.ts`, `test/enforce-sudo.test.ts` (watch reports now name `launcher`); `test/fingerprint.test.ts` changed the wrapper instead of `cwd` (a different `cwd` now fails the check).
- Coverage tests: `test/enforce-system-reads.test.ts` (new: `walk.ts:202` and `:230` need a `node:fs` mock, kept to a file of its own; `acl-macos.ts:122` through the real `systemLs`, E2BIG, no seam needed), `test/serve.test.ts` (`snapshot.ts:110`), `test/enforce-config.test.ts` (`config.ts:109`), `test/approver-socket-enforce.test.ts` (`socket.ts`, 12b's two branches), `test/enforce-paths.test.ts` (the contributor).

## New tests fail at `9a4c65a`

103 new tests fail with `src/` restored to `9a4c65a`: `enforce-launcher` 87 (the file can't load), `proxy` 15, `enforce-paths` 1. The 5 new coverage tests (`enforce-system-reads` 4, `serve` 1) pass either way: they pin existing behaviour.

## Concerns for the CTO

1. **`--` can never match.** Node keeps `--` out of `execArgv`, so a `launcher.command` naming it fails at that element. Docs (21A-27c) should say not to write it, or the check could drop it from the command before comparing: a decision, not taken here.
2. **`bash launcher` sources `BASH_ENV` before `env -i`,** as the user running it. Nothing reached Node, but the caller's file runs. The shebang (`/bin/sh`), sudo's `env_reset` and a grant naming the path avoid it; a docs line is worth it.
3. **npm reads `NPM_CONFIG_*` in any case;** the list's `npm_` is case-sensitive. The gate's exact environment catches it; `upstreams[].env` and `secretFiles` accept `NPM_CONFIG_X`. Not changed (the list is documented).
4. A secret value is a JS string once read; it can't be zeroed, only its bytes can.
5. The plan says a directory others can write fails `owner`; the walk reports that as `mode` (another owner is `owner`). The tests assert each.
6. `docs/proxy.md`'s unknown-key row and the `secretFiles` section are 21A-27c's file; the refusal now lists `"secretFiles"`.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 830 files clean |
| `npm run test:coverage` | 128 files, 6,315 tests passed; statements 99.4%; every file under `src/enforce/` 100% statements and branches; `src/proxy.ts` 100% |
| `npm run test:multi` | 23 files, 87 passed, 1 skipped (the existing environment skip) |
| `npm run example:e2e` | all 30 checks in 1.6 s |
| `rc18-self-check` / `rc19-self-check` | 90 passed / 83 passed, 0 failed |
| Reference launcher, `dash` and `bash` | above: `HOME` and `PATH` only, fixed directory, exit 64 with an argument |
| Private terms (`grep -c -i -f`) | 0 in every changed file |
