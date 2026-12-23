# 21A-28 Summary: the board's live runs, prepared

Branch `plan/21a-28-board-run-prep`, from `91f3eaa`. Not pushed. **A BOARD RUN: nothing was run that creates an account, edits `sudoers`, installs under `/opt`, `/srv`, `/etc` or `/private/var`, or needs root.** The plan stops here until the board sends back a capture for each machine ("WSL pass" / "macOS pass", or the failing output). No release flag is touched.

## Commits

| Commit | What |
|---|---|
| `9bc19f3` | docs: `docs/enforce-live-run.md` (the runbook), `docs/enforce-mode.md` ("Trying it on your machine": what the runs settle and a result row for each machine, `not run`), `mkdocs.yml` (nav) |
| `6b119a9` | test: `test/harness/enforce-live-capture.sh`, `test/harness/enforce-live/gate.mjs`, `test/enforce-live-capture.test.ts` (77 tests) |

## Where the board opens

- WSL: `docs/enforce-live-run.md`, section **"The WSL run"** (steps 1 to 3), then **"Common steps (both machines)"** (steps 4 to 14), then **"Cleanup (WSL)"**.
- macOS: the same file, section **"The macOS run"** (steps 1 to 3), then the same common steps, then **"Cleanup (macOS)"**.
- Results are recorded in `docs/enforce-mode.md`, "Trying it on your machine" (a table row for each machine, `not run` now). The CTO fills it from the captures. The four **unverified** marks in that page are untouched, and a test pins them.

## The two runbooks' outline

Both legs paste a variables block (no personal value: the only choice is `MCPACK_BRANCH`, `feat/21a-enforce-watch-meta`) and the same three functions (`as_gate`, `as_agent`, `mcpack`), then follow the common steps. Q3's layout on both: `HOME` root's 0755, `private/` the gate user's 0700, code trees root's siblings.

| | WSL (Ubuntu 24.04, `uname -a` and `os-release` read here) | macOS (Apple Silicon unless `uname -m` says otherwise) |
|---|---|---|
| Paths | `/opt/mcpack-node`, `/opt/mcpack-gate`, `/srv/mcpack-gate`, launcher `/usr/local/sbin/mcpack-gate-launcher` | `/private/var/mcpack-code/{node,gate,bin}`, `HOME` `/private/var/mcpack-gate`. The sealed system volume has no `/srv` or `/opt`; the shape is Q3's, the root differs |
| Step 1 | variables, functions | `bash`, then variables, functions |
| Step 2 | `useradd` the gate and agent accounts | `dscl` accounts, IDs 480 and 481 (checked free first), hidden, no password |
| Step 3 | `wsl.exe -u mcpack-gate -- id` through WSL interop, saved to `wsl-interop.txt` (the answer to draft 1.11 item 3), plus the line to paste into PowerShell | the stock `sudoers` line `env_keep += "HOME MAIL"` becomes `"MAIL"`: backup, edit a copy, `diff`, `visudo -cf`, install; a second root shell kept open |
| `windowsSideTrusted` | `true` (in `deployment.json`) | `false` |

Common steps: 4 clone, `npm ci`, build, `npm pack` (as the board); 5 root-owned Node from the official archive, SHA-256 checked; 6 `npm install --prefix` as root (tarball, SDK server and client pinned to 2.4.0, `--ignore-scripts`, a root-only npm cache), `gate.mjs` and the example's counting upstream copied in, `deployment.json`; 7 the reference launcher written with the leg's paths, `exit 64` on an argument; 8 private directory, `keys init`, the example's sealed manifest and its hash, permissions made root's and readable; 9 the grant (`Defaults:mcpack-agent secure_path` form, which leaves other users' `sudo` PATH alone) and a refused second command; 10 `mcpack enforce check`; 11 the start through `sudo -u mcpack-agent` then the grant, `initialize` and `tools/list` over stdio; 12 the same-user start, refused naming `ancestor_user` alone; 13 `mcpack journal verify --checkpoints`; 14 the capture. Then "Record the result" and a cleanup for each machine by literal paths (accounts, drop-in, `dscl` records, directories, the `sudoers` backup restored), each ending with commands that print nothing when it worked.

## The capture script

`enforce-live-capture.sh run --gate-dir D --node N --out NEW [--note-file F]` uses `sudo` itself (refuses root without `--allow-root`) and `assemble --raw DIR --out NEW` judges raw files. One file, `capture.txt`, in a new 0700 directory: a PASS/FAIL line for 19 checks (layout owners and modes, the check's report, the enforce pass line, `metrics().copy` mode and `enforcement`, the gate's environment **names** (exactly `HOME,PATH`), the tool list answer, clean stop, the same-user refusal naming `ancestor_user` alone, writer lines all `mode enforce, failed none`, `damage: none`, checkpoints matching), versions and OS facts, and the filtered lines. Never copied: a key file, token, secret file or environment value. Only lines of known shapes are copied (the rest counted). The finished text is scanned for long hex or base64 runs, PEM headers, bearer tokens and Authorization headers: a hit prints line numbers (never text), writes nothing, exits 3. Exit 0 pass, 1 a check failed (file still written), 2 usage, 3 scan, 4 environment. Written for bash 3.2 and the BSD tools; a test pins that (no arrays, `sed -i`, `grep -P`).

## Decisions

1. **macOS root is `/private/var`**, not `/srv` (the task's Q3 paths): `/srv` can't be made on the sealed volume. Real paths, not `/var`, so sudo, `ps` and Node compare identical strings. 27c's `/opt/mcpack-gate/node` and `/var/mcpack-gate` text was written before this; its "Platforms" paragraph is untouched (kept **unverified**).
2. **The gate is `test/harness/enforce-live/gate.mjs`** (new): proxy mode over the end-to-end example's counting upstream and sealed manifest, a static caller, `config.enforce` from `deployment.json`. Reusing the example's files keeps the pins CI already proves. `--watch` is the CI gate's own convention (undocumented in the runbook; it let me run the gate here as an ordinary user).
3. **`Defaults:mcpack-agent secure_path=...`**, not the global `Defaults secure_path`, so the board's own `sudo` keeps its PATH. Checked here with `mcpack enforce check --policy-root` on a staged policy: `sudo pass` (and `fail` with the stock `HOME MAIL` line, `pass` without it).
4. **`mcpack enforce check` can't declare `windowsSideTrusted`** (21A-15 decision 3), so on WSL its `wsl` line fails by design; the capture expects exactly that (`check.wsl`, `check.failed`), and the gate's own start (`wsl declared`) is the WSL proof.
5. **The "launcher's environment check" (draft 1.11 item 4) is the gate printing its environment variable names** (`su-gate: environment names HOME,PATH`); no value is read. macOS has no `/proc`, so the CI job's `/proc` reading can't be used.
6. **SDK peers pinned to 2.4.0** in the install (latest 2.x is 2.5.0 today); the run is then the repository's tested combination.

## Files outside `files_modified`

`docs/enforce-live-run.md` (new; the plan allowed "a section it links"), `test/harness/enforce-live/gate.mjs` (new), `mkdocs.yml` (one nav line), and `--note-file` on the script (not in the plan: it carries the WSL interop answer into the capture). No `src/` change, no dependency, no environment variable, no signed format or D-NN decision touched. No CHANGELOG line (no B-21A item lands here).

## What was run here (all as an ordinary user, in a scratch directory; no account, no root)

`npm ci`, build, `npm pack`, `npm install --prefix` of the tarball and the pinned SDK (15 packages), `mcpack keys init`, `manifest hash` of the example's manifest, `gate.mjs --watch` (initialize and tools/list over stdio: `search_tools`, `declare_intent`, `call_tool` answered; the real stderr lines and metrics line parse), `gate.mjs` in enforce mode as this user (refused, as it must be: the real refusal text parses and names its checks), `mcpack enforce check` and `journal verify --checkpoints`, staged-policy checks of the grant (three forms), the launcher text generated from the runbook's heredoc and compared byte for byte with the enforce page's reference launcher (Linux paths, and the Mac's paths mapped back), URLs and digests of the Node archives (linux-x64 and darwin-arm64 `22.23.3` exist, `SHASUMS256.txt` lists them), `/mnt/c/Windows/System32/wsl.exe` exists here (not run), `bash -n` on every runbook block and on the script.

## Not verified without the board (the runs themselves)

- Every step that creates accounts, writes under `/opt`, `/srv`, `/etc`, `/private/var`, edits `sudoers` or runs `sudo -u`; `sudo`'s `use_pty` with the stdio pipe (also open in 25).
- macOS: the `dscl` account commands and IDs 480 and 481; the stock `sudoers` text (the `sed` expects `env_keep += "HOME MAIL"`; the runbook says what to do if `diff` prints nothing); a tar archive's ownership under BSD `tar`; ACLs on `/private/var`; `process.execPath` and `ps` agreeing on `/private/var/...` paths; the Node and SDK versions.
- WSL: whether `wsl.exe -u` from inside WSL equals a Windows-side start (the runbook adds the PowerShell line for that); the capture's `run` glue is tested with a stand-in `sudo`, launcher and `mcpack`, not the real ones.
- The 25 job's first real run (pending): if it changes the launcher, the grant or a native form, the runbook's blocks and the `enforce-mode.md` reference they are tested against change together.

## For the CTO

- **Merge this plan into the phase branch before the board clones.** The runbook clones `MCPACK_BRANCH` (the phase branch) and runs the script and `gate.mjs` from the clone.
- The capture file may be committed to `.planning` only after reading it: it holds the kernel string, the OS name and the account `id` lines (the test accounts' names), no hostname, no user name of the board's, no checkout path.
- After a pass: the table rows in `docs/enforce-mode.md`, and the matching **unverified** marks, are the CTO's edit; `sameUserCheckReady` stays `false` until the board accepts.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 893 files clean, run after staging |
| `npm run test:coverage` | exit 0; statements 99.39% (22,155 of 22,289), branches 98.05% (floor 99% on statements) |
| `test/enforce-live-capture.test.ts` | 77 pass (about 9 s) |
| `cmp README.md docs/docs.md` | identical |
| `bash -n test/harness/enforce-live-capture.sh` | clean; `shellcheck` isn't installed here |
| Private-terms grep (`grep -c -i -f`) | 0 on every changed file |
