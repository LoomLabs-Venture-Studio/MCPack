---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-13c
requirements: board decision of 2026-12-16 ("declared programs, a per-upstream override of `upstream`'s program rules", `21-CONTEXT.md`); draft 1.2 (bounds), 1.3 ("A proxy upstream's launch chain"), 1.4 row `upstream`, 1.6; the draft's appended amendment of 2026-12-16
status: complete (awaiting CTO review)
---

# 21A-13c Summary: `config.enforce.declaredPrograms`

Branch `plan/21a-13c-declared-programs`, from the phase branch's `674c474`, in the worktree `MCPack-21a-13e`. Not pushed. No new dependency, no environment variable, no journal, record or manifest format change. Built exactly to the board's text; the judgments it needed are listed below.

## Commits

| Commit | What |
|---|---|
| `feb66d3` | `feat`: `declaredPrograms` in the snapshot, `ENFORCE_KEYS`, `ENFORCE_LIMITS` and the public type; the startup check against `config.upstreams`; the override in the `upstream` check and its `declared` status; CHANGELOG |
| `5316337` | `test`: EN-13c-0 to -7 (`test/enforce-upstream.test.ts`), EN-13c-8 (`test/enforce-config.test.ts`) |
| (this file) | `docs`: the draft's amendment and this summary |

## What's built

**Configuration** (`src/enforce/config.ts`, `src/types.ts`). `config.enforce.declaredPrograms`: 0 to 16 entries (`ENFORCE_LIMITS.declaredPrograms`), each exactly `upstream`, `program`, `code` (unknown keys refused); `upstream` a string of 1–4,096 bytes without a lone surrogate or NUL; `program` an absolute path and `code` 1–16 absolute paths (`ENFORCE_LIMITS.declaredProgramCode`), by `readPaths`' rules. Read into the frozen snapshot after `upstreamCode`; absent, the snapshot has no such key. The three startup errors, with these texts:
- `MCPack: config.enforce.declaredPrograms[<i>].upstream names the upstream "<upstream>" again; each upstream is declared at most once.`
- `MCPack: config.enforce.declaredPrograms is given, but config.upstreams isn't: only a proxy upstream's program can be declared.`
- `MCPack: config.enforce.declaredPrograms[<i>].upstream names "<upstream>", which is no config.upstreams entry's id.`

**Where they run.** Nothing checked `config.enforce` against `config.upstreams` before. I chose `snapshotForStartup` (`src/serve.ts`), right after `readEnforceConfig`: step 1 of the startup order, the earliest point, and the one build, wrap and proxy mode all pass through before anything starts or any credential is read (proxy: before `readUpstreams`). `mcpack enforce check` takes no configuration, so it has no such point. The duplicate check is in `readEnforceConfig` itself (it needs no upstreams), at the same call site. An `upstreams` that isn't a list of entries with an `id` names nothing, so every entry is refused there, before `readUpstreams` would refuse the shape.

**The check** (`src/enforce/checks/upstream.ts`). For an upstream whose `id` an entry names, `launch` skips both refused-list checks and the identification (no header read, no Node form, no "names itself", no option scan); keeps the absolute command, the `env` rule, the working directory, the command as an existing regular file, and the native form's argument rule for every argument. Then `program`, resolved through its links (`where`), must be the command's resolved file, else `UPSTREAM_DETAIL.declaredElsewhere`. The program joins the trusted set as a leaf; each `code` path as a tree, and a `code` file's directory as a tree too, as `codeRoots` does for `upstreamCode`. `upstreamCode`'s own entries are still resolved (`codeRoots`), so its file entries' directories are walked for a declared upstream too. `UpstreamLaunch` gained an optional `declared` detail; `upstreamResult` returns `fail`, else `declared`, else `pass`. The detail: `upstream "<id>" runs <program>, which the operator vouches for (config.enforce.declaredPrograms)`, joined by `; `, ID and program escaped, the program cut at 128 characters as `ancestor_user` cuts a name.

**Report.** No report code changed: `declared` already prints `upstream declared` in the startup line and stays out of `enforcement.failed`, so the metric, the writer record and `journal verify` (`failed none`) show it as they show `wsl`'s.

**Watch mode.** No `config.enforce`, so no change; EN-13c-6 confirms it.

**Fingerprint.** `config.enforce` is in the fingerprint today: `fingerprintInput`'s `enforce` is the SHA-384 of the normalised snapshot's canonical JSON (`src/manifest/fingerprint.ts:278`). Adding the key changes that digest only for a deployment that gives `declaredPrograms`; one that doesn't hashes as before. No other member changes.

## Files

`src/enforce/config.ts`, `src/enforce/checks/upstream.ts`, `src/serve.ts` (one call), `src/types.ts`, `src/enforce/paths.ts` (a comment), `CHANGELOG.md`, `test/enforce-upstream.test.ts`, `test/enforce-config.test.ts`, the draft's amendment.

## Tests

32 new: EN-13c-0 (texts), -1 (declared Perl and Python through the seams, Python with a foreign header; undeclared, or declared for another ID, fails by name as before; a native program not named in `upstreamCode`; the paths added), -2 (a program leading elsewhere, by path, through a link, missing, a directory; the same file through absolute and relative links; unexaminable; an agent's link fails `owner`), -3 (launch-sensitive env, another user's argument, the script argument included, a relative command, a directory, a FIFO or a missing command, the working directory, no `upstreamCode`), -4 (group-writable and another user's `code` paths, a module inside a tree, a file entry's sibling, a missing path, the program and its link's directory, all through the real `owner`/`mode` walk), -5 (declared plus native: `declared`; plus a failing third: `fail`; two declared joined; escaping and the bound with 16 entries), -6 (watch), -7 (a journaled `startProxy`: refused without the entry; with it, enforce mode starts and runs the upstream, a Node symlink named `perl`, so no Perl is needed; the line says `upstream declared`, the metric and `journal verify`'s writer line and JSON say nothing failed), -8 (config shape, bounds, the three errors in build, wrap and proxy mode).

**At `674c474`:** 31 of the 32 fail with `src/` restored. EN-13c-6 passes: it confirms watch mode is unchanged.

## Judgments and concerns for the CTO

1. **`mcpack enforce check` can't show it.** §1.8 (signed) says it can't run `upstream`, and it is given no configuration; it prints `upstream not run here` as before. The binding text names the startup report, the metric, the writer record and `journal verify`; those are tested. The amendment tells an operator to dry-run a declared program's paths with `--upstream-code`.
2. **The detail isn't printed anywhere in 2.0.** The startup line prints a `declared` item without its detail (`wsl declared`, §1.6), and `enforce check` doesn't run `upstream`, so the detail naming each program is only in the result. Printing it would change §1.6's line for every `declared` item; not done.
3. **What a declaration lets through,** per the decision and in the amendment as docs requirements: a path attached to an option (`-I/home/agent/lib`, `-Mlib=…`, `--import=/home/agent/x.mjs`) isn't an argument path; a declared Node loses the option allow-list; a declared `#!` script's interpreter isn't judged. A follow-up could refuse a `#!` declared program or judge paths after `=`; neither is in the decision.
4. "Same file" means the same resolved path: a hard link to the command fails (closed).
5. `declaredPrograms: []` is accepted ("at most 16") but refused without `config.upstreams`.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` (after staging) | every tracked file clean |
| `npm run test:coverage` | 136 files, 6,720 tests passed; statements 99.4%; all 32 files under `src/enforce/` 100% statements and branches |
| `npm run test:multi` | 24 files, 90 passed, 1 skipped (the existing environment skip); no timing flake |
| `rc18-self-check` / `rc19-self-check` | 90 passed / 83 passed, 0 failed |
| `ph2-timing` | PASS (1,000 calls per class, 3 repeats) |
| `npm run example:e2e` | unchanged: 6 checks pass, then the expected `FAIL` at "issue_refund inv_1001 2500 cents without a plan" (until 21A-24b) |
| Private terms (`grep -c -i -f`) | 0 in every changed file |
