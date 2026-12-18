# 21A-25 Summary: the separate-user CI job

Branch `plan/21a-25-separate-user`, from `1e2ad2f`. Not pushed. The job hasn't run on a runner yet: everything that needs root, real accounts, OpenDoas or systemd was checked by seams and dry runs only (listed at the end).

## Commits

| Commit | What |
|---|---|
| `dbe40c7` | ci: `policy-vectors.ts` (the §1.4 vectors against real sudo and OpenDoas, `--native-forms`, CTO note 1's `sudo.conf` case) and `probe.sh` |
| `10710f0` | ci: the `separate-user` job and the macOS spike job in `ci.yml`; `setup-accounts.sh`, `install-fixture.sh`, `enforce-example.ts`, `tls-proxy.ts`, `gate.mjs`, `perl-upstream.pl`; the CHANGELOG line |
| `29ee8f4` | test: `self-check.ts` and `test/separate-user-harness.test.ts` |

Outside `files_modified`: `test/harness/separate-user/gate.mjs` (the installed gate: proxy mode, reads `deployment.json` beside it) and `test/harness/separate-user/perl-upstream.pl` (the declared program's MCP server, core Perl modules only). `CHANGELOG.md` gets one line under "### Phase 21 (in progress)".

## Board checkpoint

Not fired locally, and it can't be until the job runs: whether `sudo -n -l -U … -u mcpack-gate` and `doas -C <file> -u mcpack-gate` are accepted is the job's first check after the accounts (`policy-vectors.ts --native-forms`). A form that isn't accepted fails the step with `FAIL  native form … the board checkpoint (21A-25) fires`. OpenDoas is installed with `apt-get install -y opendoas` followed by `test -u /usr/bin/doas`. There is no fallback. If it can't be installed, the job fails; it doesn't skip the doas rows. No new dependency, no environment variable, and no change to a signed format or a D-NN decision.

## What the job proves (`separate-user`, ubuntu-24.04, Node 22.13.0, 30 min)

Steps run in this order. Each step must exit 0 (the self-test must exit 1). None is `continue-on-error`, none uses `|| true`, and none has an `if:`. The Vitest file asserts all three.

1. **OpenDoas:** installed and setuid.
2. **Accounts:** `mcpack-gate` (home `/srv/mcpack-gate`), `mcpack-agent`, `mcpack-approver`, and `mcpack-admin` in `mcpack-admins` and `mcpack-wheel`. All have nologin shells and no passwords. The checkout's ancestors get `o+x`.
3. **Native forms:** vector 3's last case (sudo) and vector 14 (doas). Each tool must answer in its own words: allowed or refused, permit or deny.
4. **Install, §1.3:**
   - Node is copied to `/opt/mcpack-node/bin/node`, and `/usr/bin/node` links to it.
   - The reference launcher is installed byte for byte.
   - `/opt/mcpack-gate` holds `gate.mjs`, the counting upstream, and `@llvs/mcpack` with its SDK closure. All of it is root's: directories 0755, files 0644.
   - `/opt/mcpack-perl/server.pl`.
   - Q3: `/srv/mcpack-gate` is root's 0755, and `/srv/mcpack-gate/private` is the gate's 0700. It holds both manifests, the token table (SHA-256 digests only), the upstream's secret file and `keys.json`, which the gate's user makes with `mcpack keys init`.
   - The grant is `Defaults secure_path="/usr/bin:/bin"` plus `mcpack-agent ALL=(mcpack-gate) NOPASSWD: <launcher> ""`. It is checked with `visudo -cf`, then installed 0440.
5. **Vectors (`--run`):** all 26 compared cases are checked with `mcpack enforce check --policy-root` and with real sudo or doas. Vector 24 is reported apart as the deliberate difference. CTO note 1: a `sudo.conf` naming a staged grant with arguments must give `unreadable` from MCPack and `allowed` from real sudo for `<L> x`. The table goes to the step summary.
6. **Leg `installed`:** the installed `mcpack enforce check --gate-user mcpack-gate`, run by root's Node and the installed package, with the journal, keys, manifest, launcher, `gate.mjs`, its code and the token table. `owner` and `mode` must both pass, with no relaxed check; the other checks are only noted. The launcher with an argument exits 64. sudo refuses mcpack-agent each of these: the launcher with `x`, Node, a shell, `-E`, `NODE_OPTIONS=` on the command line, and `-u root`.
7. **Leg `flow` (CTO note 3):**
   - The TLS proxy runs as `mcpack-gate`, in front of the journal's approver socket. It checks the socket's owner before each request.
   - The approver runs as `mcpack-approver`. Its tokens and the throwaway certificate come over stdin.
   - Copy A starts as mcpack-agent through `sudo -n -u mcpack-gate <launcher>`. It must give the enforce pass line, `metrics().copy` mode `enforce` with nothing failed, and an active listener.
   - LA, from `/proc`: the gate's environment is exactly PATH and HOME. The upstream's environment is exactly PATH and `UPSTREAM_TOKEN`, with the file's value. No secret appears in any process's command line, or in any environment but the upstream's.
   - The agent's calls:
     - the lookup runs;
     - the unplanned refund gets `PLAN_REQUIRED`;
     - the plan is approved;
     - the small refund runs;
     - the large refund is held;
     - a check-back says held.
   - Copy B starts. Through the proxy:
     - the agent's MCP token gets 401 `invalid_token` (AP-6);
     - a token of the agent's own person sees `selfApproval: true`, and its decision is refused with `self_approval` (rule AR);
     - the approver lists the pending hold, and its view must be the sealed request: display, measure and target.
   - Copy A stops. Copy B takes the listener within 45 s, and requests in the gap get 502 with nothing sent. mcpack-agent can't list the socket's directory or bind in it (EACCES).
   - The approver approves: `executing`. A repeat gives `executing` or `completed`, and a deny gives `already_decided`.
   - Copy B's agent checks back and gets the stored result. Checking back again, directly and through `call_tool`, gives the same result.
   - Every request the proxy forwarded went to the gate uid's socket.
   - Ledger (`checkDelivery`): 3 deliveries, and the large refund ran on approval once, with only MCPack's two run keys.
   - Auditor:
     - `verifyEvidenceChain` from seq 1;
     - the hold's records in order: held, the self-approval refused, one approval (verified, not a self-approval, the digest shown), one `authorized` (`hold.run`), one `completed`, then `already_decided`;
     - `checkHoldArgHashes` on the real hold (m24);
     - a `hold.check_back` record for each check-back and one `plan.required`;
     - one `policyHash`;
     - `journal verify --json --checkpoints` finds no damage and 2 enforce writers with nothing failed.
8. **Self-test `--fault view-differs`:** the approver is shown 2,500 cents. The run must exit 1 with `FAIL  approver  the approver's view of the hold is the sealed request` and the detail `the view shows request {"tool":"issue_refund","args":{"amount":2500,…`.
9. **Leg `own-user` (T-J4 (i)):**
   - A client running as mcpack-gate starts the launcher. The startup must be refused, naming `ancestor_user` alone.
   - `gate.mjs --watch` from the same client must serve, with the watch line showing `ancestor_user fail`, `metrics().copy` mode `watch` with `ancestor_user` failed, and the writer record saying the same.
10. **Leg `service` (T-J4 (iii)):** a spike, described below.
11. **Leg `declared` (CTO note 2):**
    - A 0666 file is planted in Perl's privlib, which is named only in `code`. Startup must be refused by `mode`, naming the file, and the file is then removed.
    - The Perl deployment then starts through the grant. Its line must say `upstream declared` (code: the script's folder, privlib, archlib and perl-base), mode `enforce` with nothing failed, and `perl_echo` must answer.

Every leg ends with a scan: none of the four secrets may appear in any line any role printed.

## Spikes

- **T-J4 (iii), transient service:** the leg first runs `systemd-run --wait --collect --uid=mcpack-gate /usr/bin/true`.
  - If that fails, it prints `SPIKE OUTCOME: this runner can't start a transient system service …` and passes nothing; (iii) stays with the seams and the board's runs.
  - If it works, the leg is strict: the gate under the launcher must give the enforce pass line, `PPid` 1, and a working lookup.
  - The outcome is in the CI log.
- **macOS:** a separate job, `separate-user-macos-spike` (macos-15, job-level `continue-on-error`, the only one in `ci.yml`), runs:
  - `sysadminctl -addUser mcpack-gate` with a run-time password;
  - `sudo -u mcpack-gate id`;
  - `mcpack enforce check --gate-user mcpack-gate`.

  It prints `SPIKE OUTCOME` lines. A full macOS leg would need another layout: `/srv` is on the sealed system volume. It isn't attempted.

## Decisions

- **The approver puppet makes raw `node:https` requests with an explicit `ca` and `agent: false`.** `createApproverClient` uses `agent: false`, so global CA trust can't reach it, and `NODE_EXTRA_CA_CERTS` would be a new environment variable.
- **A watch copy uses its own journal (`watch-journal`).** A journal refuses a second configuration under one generation ("another configuration already runs as generation 1"), so the flow's journal can't be shared.
- **The flow removes its journal and ledger at the start.** It runs twice: once for real, then for the self-test.
- **The `installed` leg runs the installed command, not the repository's.** The check judges the Node and the package that run it, and the checkout belongs to the runner's user.
- **The Perl manifest is its own deployment (`mcpack-separate-user-perl`) with its own journal.** It has `planApproverRole` and empty `planCaps`. `config.upstreams` holds one upstream in this release.
- **The dry run passes MCPack's internal check seam (`startProxy(config, { enforceIo })`).** Account and policy reads answer as a correctly installed gate's. The launch facts and the path walk are real, with this user's files read as root's outside the private directory. The dry run never stages under `/tmp` or the repository.

## Gates (Node 22.23.3)

- `npm run build`, `typecheck` and `typecheck:test` pass. `check:invisible` passes after each staging: 865, 871 and 873 files clean.
- `npm run test:coverage`: 141 files and 6,815 tests passed. Statements 99.4% (22,085 of 22,218).
- `test/separate-user-harness.test.ts`: 28 tests pass, including the full Linux dry run (about 18 s). Every script refuses outside CI or as a non-root user with exit 2.
- `npx tsx test/harness/separate-user/self-check.ts`: all 4 items pass.
- Dry runs: the install passes. The `flow` leg passes its 43 PASS lines. `view-differs` exits 1 with its FAIL line. `declared` gives 7 PASS lines, its planted-file refusal included. `installed`, `own-user` and `service` say what only a runner can do.
- `npm run example:e2e` passes: 23 checks.
- YAML: Node has no YAML parser and no new dependency is allowed, so I parsed the file with Python's PyYAML (already on the machine, not a project dependency): 12 jobs. The Vitest file checks the job's text.
- Private-terms grep: 0 in every changed file.

## Not verified without a runner

- Whether the runner's sudo and OpenDoas accept the native forms (the board checkpoint).
- Whether OpenDoas installs.
- Whether doas's PATH for vector 14's probe matches the expected answer.
- Whether real sudo honours `sudoers_file=` from a staged `sudo.conf`.
- The runner's `nsswitch.conf` sudoers line and its own sudoers grants. The `installed` leg notes them; the gate's own `sudo` entry will be `unreadable`, because the gate can't read `/etc/sudoers`.
- `/home/runner`'s permissions after `o+x`.
- Whether `/opt`, `/srv` and Perl's library folders pass `owner` and `mode` on the runner image.
- systemd-run's behaviour.
- The real `ancestor_user` refusal text in the own-user leg.
- Whether sudo's `use_pty` leaves the stdio pipes alone.
- macOS `sysadminctl`.

The CTO should read the first real run for all of these.

## First runner run (2026-12-16, CI run on `c2c460e`, fix 8)

**Passed:** steps 1 to 10: OpenDoas; the four accounts; the native query forms (accepted); the install; the 26 sudo and doas cases, which agree with real sudo and OpenDoas, plus the `sudo.conf` case.

**Failed:** step 11, leg `installed`: `mcpack enforce check --gate-user mcpack-gate` said `owner pass; mode fail (/opt is writable by group or others)`. The `flow`, `view-differs`, `own-user`, `service` and `declared` steps were skipped.

**The `/opt` finding.** GitHub's ubuntu-24.04 image leaves `/opt` writable by group or others. On such a host any local user could swap `/opt/mcpack-gate`, so the check was right to refuse. The reference layout has `/opt` at 0755. The check is unchanged.

**The preparation.** `test/harness/separate-user/prepare-runner.sh` and three steps after "Install the gate": (1) `proof` prints the owner and mode of every directory the layout's trusted paths pass through, then requires the installed `mcpack enforce check` to say `mode fail` naming one of the directories the image leaves writable (none writable: it says so and passes, an extra proof, not a gate); (2) `tighten` runs `chmod go-w` on exactly those directories, naming each in the log and in `$GITHUB_STEP_SUMMARY`, and fails if any is still writable; (3) `trees` looks (`find -perm /022`, links aside) inside `/opt/mcpack-node`, `/opt/mcpack-gate`, `/opt/mcpack-perl` and Perl's three library folders (resolved by the interpreter, plus `/usr/share/perl/5.38.2`, `/usr/lib/x86_64-linux-gnu/perl/5.38.2`, `/usr/lib/x86_64-linux-gnu/perl-base`), lists any hit with its dpkg package and fails without tightening it: whether a hit is the image's or how Perl ships is the board's decision. No `src/` file, no check, no `continue-on-error`. `docs/enforce-mode.md` (reference layout) and `docs/enforce-live-run.md` (a pre-check before Step 5) now say it.

**Host assumptions re-read in the later legs (from the image's documented contents; none run):**
- Perl is `/usr/bin/perl`, 5.38.2 on ubuntu-24.04 (`/usr/share/perl/5.38.2`, `/usr/lib/x86_64-linux-gnu/perl/5.38.2`, `/usr/lib/x86_64-linux-gnu/perl-base`). The harness asks the interpreter, so the version folders aren't hardcoded; the OpenDoas step already lists `/usr/bin/perl`.
- The `declared` leg writes a 0666 file into one of those folders as root and removes it in `finally`; it needs them to be real directories, not read-only mounts (they're on the root filesystem).
- The `service` leg needs systemd as PID 1 (`/run/systemd/system`) and `/usr/bin/systemd-run`; the runner has both. If `systemd-run` fails it reports SPIKE OUTCOME (the one allowed spike).
- `/usr/bin/setpriv`, `/usr/bin/env`, `/usr/bin/sudo`, `/usr/bin/visudo` (`/usr/sbin/visudo`) are util-linux and sudo, present on the image.
- The checkout under `/home/runner/work` is not a trusted path; `setup-accounts.sh` gives o+x on its ancestors.
- `/srv` exists and is root's 0755 on the image; `stage` creates `/srv/mcpack-gate` and chowns it.

**Open for the next run:** which directories `proof` names (expected `/opt`, maybe `/usr/local` or `/srv`); whether `trees` finds anything in Perl's folders; whether `flow`, `own-user` (the real `ancestor_user` text), `service` (systemd-run as `mcpack-gate`) and `declared` pass; sudo's `use_pty` and the stdio pipes; the walk's order, since `proof` accepts any listed directory, not necessarily the first.

**Second run (CI run on `78a7d92`, fix 11).** Runner preparation 1 and 2 passed. Step 3 (`trees`) failed by design: 1,406 entries in `/usr/share/perl/5.38.2` at mode 777, package `perl-modules-5.38`. On the board's machine the same files are 644 (`feature.pm`) and 755 (`Carp`), so it is GitHub's image, not how Debian ships Perl. It also printed `echo: write error: Broken pipe` (a long listing piped into `head` under `set -o pipefail`). **CTO decision (fix 11): tighten image artefacts, named, with evidence.** `trees` now (1) proves it: each hit's owning package from `dpkg -S`, the package downloaded (`apt-get download`, the installed version) and its own listing read (`dpkg-deb -c`); every hit must be listed by every owner without group or other write, and a hit that no package owns, that its package does not list, or that its package ships writable fails the job with the paths (a board-level finding about declared programs), tightening nothing; (2) runs `chmod -R go-w` on exactly the trees with hits, one `TIGHTENED` line per tree with the count and the first 25 paths and their mode before (log and `$GITHUB_STEP_SUMMARY`); (3) re-checks with the same `find`, which must be empty. Like `proof` and `tighten` it now refuses to run outside a CI runner as root. The pipe into `head` is gone (`sed -n` on a file). Checked here with `dpkg` and `apt-get` stand-ins over a scratch tree (ships it clean: tightened; ships it writable, unowned, not listed: fails untouched); the real packages are first read on the runner.

**Third run (CI run 50245856468, fix 14).** `trees` failed in the proof's fetch: `apt-get download perl-modules-5.38=5.38.2-3.2ubuntu0.7` found no source, because the image's installed build had left the archive's index (a newer one replaced it). `trees` now runs `apt-get update` first, tries the installed version, and if the archive no longer has it reads the package's current candidate (`apt-cache policy`) instead, printing `proved against <candidate>, the installed <installed> is no longer in the archive` to the log and `$GITHUB_STEP_SUMMARY`. Every hit must still be listed by the candidate without group or other write; a hit it doesn't ship (or ships writable) fails the step naming the path, tightening nothing; with neither version fetchable it fails as before. Tighten and the `find -perm /022` re-check are unchanged. Stand-in tests (`id`, `dpkg`, `dpkg-deb`, `apt-get`, `apt-cache` on `PATH`, trees given as directory arguments, `prepare-runner.sh trees <dir>...`) cover exact version, candidate clean, candidate missing a hit, candidate writable, neither version.
