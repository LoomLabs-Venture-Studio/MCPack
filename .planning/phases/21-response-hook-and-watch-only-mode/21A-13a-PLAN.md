---
phase: 21-response-hook-and-watch-only-mode
plan: 13a
type: execute
wave: 2
depends_on: ["21A-03", "21A-09b", "21A-10", "21A-12b"]
files_modified:
  - src/enforce/checks/launcher.ts
  - src/enforce/node-options.ts
  - src/enforce/names.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - src/types.ts
  - src/proxy.ts
  - src/keys/file-provider.ts
  - src/manifest/fingerprint.ts
  - test/fixtures/enforce/mcpack-gate-launcher
  - test/support/enforce.ts
  - test/enforce-launcher.test.ts
  - test/proxy.test.ts
  - test/fingerprint.test.ts
autonomous: true
board_checkpoint: "Stop if the reference launcher can't be made to give Node exactly PATH and HOME on this machine with both dash and bash (the draft recorded that it did), or if a Node option on the allow-list is absent on Node 22.13 (the draft checked 24.13 only; check the floor and report)."
requirements:
  - R-34
must_haves:
  truths:
    - "`launcher` compares `process.cwd()`, the command line (`[process.execPath, ...process.execArgv, ...process.argv.slice(1)]` element by element), `process.env` (exactly, no name more or fewer, no value different) and `process.argv[1]` (an absolute path of a regular file) with `config.enforce.launcher`; every Node option must be on the allow-list, in either spelling and as a short flag; `config.enforce` not given fails (§1.2, §1.4)"
    - "`upstreams[].secretFiles` (name to absolute path, at most 16) is read by the gate with the key file's descriptor checks, once, after the check and before the upstream starts, at most 4,096 bytes of UTF-8 without NUL, one trailing line break removed and any other refused; the value goes into the upstream's environment only, never MCPack's own `process.env` nor any process argument; a name on the launch-sensitive list is refused before any file is read, in every mode (§1.3)"
    - "Each secret file's name, path and keyed digest of its bytes (label `mcpack-secret-file-v1`) are in the fingerprint's route, so copies given different credentials are refused and a rotated credential is a new generation (A-27)"
---
<objective>
The launch chain's gate side: the `launcher` check, Node's option allow-list and the launch-sensitive names, and `upstreams[].secretFiles` (§1.2's `command`, `env` and launch-sensitive paragraphs; §1.3 "The reference launcher", "A proxy upstream's credentials"; A-10, A-27; B-21A-19 part, B-21A-26, B-21A-27). LA tests through the seam and the reference launcher script run directly.

`upstreams[].env` limits and the proxy upstream's own launch chain (the `upstream` check) are 21A-13b's.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-13a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-13a-enforce-launcher` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/proxy.ts (:115 `readUpstreams`, :157-163 names, :183-193 `upstreamEnv` with `PATH` first at :188, :241-256 spawn), `src/keys/file-provider.ts`, `src/manifest/fingerprint.ts` (:175-195 the route; the shape is 21A-03's), `src/transport/upstream-stdio.ts` (:171-177)
Draft §1.2 `command`, `env`, "Launch-sensitive names", "Bounds" (semantic parts); §1.3's reference launcher, `secretFiles` block, the matching configuration; §1.11 "The launcher and `secretFiles` (LA)".
</context>

<tasks>

<task type="auto">
  <name>Task 1: The allow-list, the sensitive names and the `launcher` check</name>
  <files>src/enforce/node-options.ts, src/enforce/names.ts, src/enforce/checks/launcher.ts, src/enforce/check.ts, src/enforce/io.ts, test/enforce-launcher.test.ts</files>
  <read_first>
    - Draft §1.2 `command` bullet (the allow-list: `--enable-source-maps`, `--no-warnings`, `--no-deprecation`, `--trace-warnings`, `--trace-uncaught`, `--disable-warning=<code>`, `--max-old-space-size=<n>`, `--max-semi-space-size=<n>`, `--stack-size=<n>`, `--unhandled-rejections=<mode>`, `--title=<text>`, and `--`) and the launch-sensitive list's two paragraphs
  </read_first>
  <action>
    1. `node-options.ts`: a parser that, given an argument list, returns the Node options up to the first non-option and the first option not on the list, in both spellings (`--x v`, `--x=v`) and as a short flag. One module serves the gate's `command` (here) and a Node upstream (21A-13b). The list is [DOCUMENTED] and only grows; export it as a constant for the docs plan. Verify each name on Node 22.13 (the draft checked 24.13): run `node <option>` on the floor in the test where the machine's Node allows it, and report any name that fails.
    2. `names.ts`: the launch-sensitive names (`PATH`, `HOME`; prefixes `NODE_`, `LD_`, `DYLD_`, `npm_`, `BASH_FUNC_`; `TMPDIR`, `ENV`, `BASH_ENV`, `IFS`, `CDPATH`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `GCONV_PATH`, `LOCPATH`, `NLSPATH`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `OPENSSL_CONF`, `OPENSSL_MODULES`) as one function, with the exemptions: `launcher.env` may name only `PATH` and `HOME` (which it requires); `upstreams[].env` only `HOME`.
    3. `launcher`: the comparisons of the must_have; each `PATH` entry in `launcher.env` is an absolute directory in the trusted set (21A-12a adds the `PATH` directories); `launcher` fails when `config.enforce` isn't given (the watch report says so). Reads come from the seam. Delete the stub.
    - For every seam member this plan introduces, add the healthy answer to `test/support/enforce.ts`'s `enforcing()` in this plan so the whole suite stays green while the shortcut still exists (plan check M3); 21A-15 only deletes the shortcut and adds the degrade helper and the guard.
    - `launcher` is about the gate's own process and takes no subject; the account checks take its subject (user ID, group IDs, the files' expected owner) as an input: the gate passes the process's own, and 21A-15 passes `--gate-user`'s (plan check m2).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-launcher.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - EN: each allow-list option in both spellings passes; `--require`, `--import=…`, `--env-file=…`, `-e`, `-p`, `-i`, `--test`, `--run`, `--openssl-config`, `--snapshot-blob`, `--experimental-sea-config` and a short flag each refused naming the option; a relative script element refused; `argv[1]` not a regular file fails (`-e`, REPL); a difference at each element, a working-directory difference, an extra and a missing environment name, a differing value.
    - T-J6: an argument or variable outside the launcher's set (`--require`, `NODE_OPTIONS`) refused with the check named.
    - §1.3's configuration passes `launcher` through the seams; `launcher.env` naming a launch-sensitive name other than `PATH` and `HOME`, or lacking `PATH` or `HOME`, fails; a script that isn't an absolute path of a regular file fails (plan check m3).
  </acceptance_criteria>
  <done>The gate knows how it was started, and refuses anything the launcher didn't fix.</done>
</task>

<task type="auto">
  <name>Task 2: `secretFiles` and the reference launcher</name>
  <files>src/types.ts, src/proxy.ts, src/keys/file-provider.ts, src/manifest/fingerprint.ts, src/enforce/paths.ts, test/fixtures/enforce/mcpack-gate-launcher, test/proxy.test.ts, test/fingerprint.test.ts, test/enforce-launcher.test.ts</files>
  <read_first>
    - Draft §1.3 `secretFiles` block (the TypeScript text and the failure texts) and "Today an upstream's variables are copied by name"
  </read_first>
  <action>
    1. Add `secretFiles?: Readonly<Record<string, string>>` to `ProxyUpstreamConfig` ([PUBLIC, STABLE], the doc comment as the draft gives it); validate names (as `env`'s, at most 16, none launch-sensitive, none also in `env`) before any file is read, with `MCPack: upstream "<id>": secretFiles can't set <NAME>, a launch-sensitive variable; see docs/enforce-mode.md.`
    2. Read each file with the 21A-12b helper, once, after the check and before the upstream starts, in both modes; failures refuse startup with `MCPack: upstream "<id>": secret file for <NAME> (<path>) <reason>; see docs/proxy.md.` (the key file's reasons, or `is over 4,096 bytes`, or `holds a NUL or a line break`). Secret values are added after `upstreamEnv`'s and can't name `PATH`, so none overrides the implicit one; the value goes into the child's environment only. In enforce mode each file and its directories join the private set (21A-12a's hook).
    3. The bytes and the forwarded values are kept in memory only until the keys load and the fingerprint is made, then dropped: the route's keyed digest (21A-03's shape) now takes the real inputs.
    4. `test/fixtures/enforce/mcpack-gate-launcher` is the reference launcher exactly as §1.3 prints it (mode 0755 in the repo), used by the LA test here and by the CI job (21A-25).
    - Node's options on the allow-list are checked on the Node 22.13 floor: one that is absent there is dropped from the allow-list for that floor and reported in the summary; stop only if it was a code-loading option (plan check m33, replacing the stop-if-absent rule).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/proxy.test.ts test/fingerprint.test.ts test/enforce-launcher.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - LA: the launcher run as the current user from another directory with `FOO`, `NODE_OPTIONS`, `BASH_ENV` and `IFS` set, with `dash` and with `bash` where installed: Node's environment is exactly `HOME` and `PATH`, its working directory the fixed one, and a call with an argument exits 64.
    - The secret is in the upstream's environment, not in MCPack's `process.env`, and in no process's arguments (a test reads `/proc/<pid>/cmdline` of every process the launch made); a link, mode 0644, another owner, an over-long file, an inner line break each refuse startup with their text; `secretFiles` naming `PATH`, `HOME` or `NODE_OPTIONS` refused before any file is read, in both modes; in enforce mode a secret file whose directory others can write fails `owner` before the file is opened.
    - Two copies given a secret file of different bytes (same path) are refused by the same-generation check; a rotated credential changes the fingerprint.
    - `secretFiles` boundaries: 16 and 17 names; 4,096 and 4,097 bytes; a trailing `\n` and `\r\n` removed and any other line break refused; a name also in `env` refused; a secret file whose directory others can write fails `owner` before the file is opened (moved here from 21A-12a); a failed enforce check opens no key or secret file (counting upstream: zero starts) (plan check m3).
  </acceptance_criteria>
  <done>A proxy upstream's credentials reach it only through files the gate checked.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-13a-01 | Elevation | The agent injects code through Node options, `NODE_OPTIONS`, `PATH` or `HOME` | mitigate | Allow-list, exact environment, launch-sensitive names never kept or settable |
| T-21A-13a-02 | Info disclosure | A credential in a process argument, the caller's environment or MCPack's own `process.env` | mitigate | `secretFiles`: read by the gate, given to the upstream's environment only |
| T-21A-13a-03 | Spoofing | Two copies serve different upstream accounts | mitigate | Keyed digest of each secret's bytes in the fingerprint |
</threat_model>

<success_criteria>
`launcher` is real; `secretFiles` works in both modes; the reference launcher is tested as written.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-13a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-11's merge): close the branch gaps left under `src/enforce/` while you are there, with tests, so every file in it is at 100% statements and branches: `snapshot.ts:110` (an array with a non-index own key, or an index at or past `length`: skipped, and the copy has neither), `config.ts:109` (a non-absolute path longer than 64 characters: the shown value is cut with `…`), `walk.ts:202` (an error whose `code` isn't a string reads `EIO`) and `walk.ts:230` (a file type none of the tests name reads `unknown`). `acl-macos.ts:122` (the `ls` child's error or signal) can be reached through its seam if it has one; if not, say so in the summary.
</cto_notes>
