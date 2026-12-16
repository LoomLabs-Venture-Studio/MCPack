---
phase: 21-response-hook-and-watch-only-mode
plan: 25
type: execute
wave: 4
depends_on: ["21A-15", "21A-13b", "21A-14", "21A-24b"]
files_modified:
  - .github/workflows/ci.yml
  - test/harness/separate-user/setup-accounts.sh
  - test/harness/separate-user/install-fixture.sh
  - test/harness/separate-user/policy-vectors.ts
  - test/harness/separate-user/probe.sh
  - test/harness/separate-user/enforce-example.ts
  - test/harness/separate-user/tls-proxy.ts
  - test/harness/separate-user/self-check.ts
  - test/separate-user-harness.test.ts
autonomous: false
board_checkpoint: "The CI job itself is the evidence the board sees for sameUserCheckReady (item 1 of Q14). Stop and report if either native query form (`sudo -n -l -U ... -u mcpack-gate`, `doas -C <file> -u mcpack-gate`) isn't accepted by the runner's tools: the draft's first step makes that a failure. A macOS or transient-service leg that can't be made to work is reported as the spike's outcome, not forced. OpenDoas not installable on the runner is a stop, not a skipped set of rows."
requirements:
  - R-34
  - FU-14
  - FU-15
must_haves:
  truths:
    - "A new CI job `separate-user` (Linux) creates `mcpack-gate`, `mcpack-agent` and `mcpack-approver`, and for the vectors only `mcpack-admin` in the groups `mcpack-admins` and `mcpack-wheel`; installs the example's code, Node's link target and the reference launcher root-owned; places the private files and the upstream's secret file (`mcpack-gate`, 0600, in a 0700 directory); adds §1.3's one grant and its `secure_path` default; runs the example's agent as `mcpack-agent`"
    - "T-J4 (i): the gate started by a client of its own user over a private fixture of that user's: with `config.enforce` refused naming `ancestor_user`; without it, watch with the report in the line, the metric and the writer record. T-J4 (ii): the reference launcher started through the grant: enforce. T-J4 (iii): a service account started by a root-owned unit (a transient service where the runner allows it, else the seams and the board's runs)"
    - "The privilege readers are compared with real `sudo` and `doas` for every vector but the parser-only rows (10, 11, 13, 16, 20, 26, 28, 29), on isolated policies (`--policy-root`), the gate user named by `--gate-user`, each native query naming the gate as its target; vector 3 both with and without `secure_path`; environment verdicts by a root-owned probe for vectors 3, 5, 12, 14, 23 and 27; agreements asserted vector by vector; the deliberate difference (vector 24) asserted apart, in its direction; any other difference fails the job"
    - "The enforce example flow in the job: an approval from a third account (`mcpack-approver`) through a TLS-terminating proxy whose backend is the gate's Unix socket; a caller's MCP token and a self-approval refused (AP-6); a listener failover between two copies never sends a token to anything but the gate"
    - "The first step of the job runs both native query forms against vector 3 and fails if either isn't accepted"
---
<objective>
The `separate-user` CI job (§1.11: the CI job paragraph, T-J4 (i)-(iii), the LA tests run natively, the approval from a third account (§1.9, FU-14); N13's CI part; Q14's evidence items 1 and 2). This is the evidence for `sameUserCheckReady`; it can't be reproduced on a developer machine without root, so the engineer builds it on a dedicated branch and iterates in CI. **A push cancels the running CI** (memory: git and shell hygiene): batch changes, push once per attempt.

Spikes, reported in the summary whatever the outcome: macOS user creation in CI (`sysadminctl`) and a transient system service for T-J4 (iii). **OpenDoas is not a spike** (draft section 1.11 requires it installed for the job; rows 14 to 19 and 24 are native `doas` comparisons): installing it is the job's required first step, and if it can't be installed the plan stops and reports (plan check M9).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-25): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-25-separate-user-ci` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@.github/workflows/ci.yml (the `core`, `journal-multi` and `e2e-example` jobs for style), `test/fixtures/enforce/mcpack-gate-launcher` (21A-13a), `SUDO_VECTORS` exported by 21A-14, `examples/e2e/` (21A-24b), `src/approver/listener.ts` (:19-30 socket replaced by rename, :612-624 loopback stays for tests), `src/approver/connector.ts`
Draft §1.11 from "The launcher and `secretFiles`" to the end of the CI job paragraph, §1.3 "The grant" and the layout, §1.9, §10's items on `sudo`, `doas` and the native queries.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The harness and the comparison with the real tools</name>
  <files>test/harness/separate-user/setup-accounts.sh, test/harness/separate-user/install-fixture.sh, test/harness/separate-user/policy-vectors.ts, test/harness/separate-user/probe.sh, test/harness/separate-user/self-check.ts, test/separate-user-harness.test.ts</files>
  <read_first>
    - Draft §1.11's native-comparison paragraph in full: the fixture accounts, the queries, the probe, the recording of each native question beside MCPack's verdict
  </read_first>
  <action>
    1. `setup-accounts.sh` and `install-fixture.sh` create the accounts and install the root-owned code, Node's link target, the launcher, the grant and the private files; run only in CI (refuse to run unless `CI=true` and root; they change `/etc`).
    2. `policy-vectors.ts` imports `SUDO_VECTORS` (21A-14), and for each compared vector builds an isolated policy (a fresh `/etc/sudoers` or `doas.conf` holding only that vector, the system's own files restored after, trapped), runs MCPack's reader with `--policy-root` and `--gate-user mcpack-gate`, then the native query (`sudo -n -l -U <subject> -u mcpack-gate <command> [<argument>]` as root, `-g mcpack-gate` for vector 8; `doas -C <file> -u mcpack-gate <command> [<argument>]` as the subject), and for vectors 3, 5, 12, 14, 23 and 27 the probe run (`sudo -n -u mcpack-gate <L>` with `-E` and a `NODE_OPTIONS=…` argument where the line allows, or `doas -u mcpack-gate <L>`, with `NODE_OPTIONS`, `PATH` and `HOME` set to markers; verdict `fail` when a marker arrives). It writes the table of vector, native question, native answer and MCPack's verdict to the job summary. Vector 24's deliberate difference is asserted in its direction; any other difference fails.
    3. `self-check.ts`: the harness's own checks that don't need root: the vector table equals §1.4's (ID, line, result), the parser-only set is exactly 10, 11, 13, 16, 20, 26, 28, 29, and the query builders produce the documented argument lists. `test/separate-user-harness.test.ts` runs them in the core job.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/separate-user-harness.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The core job's test passes without root; the scripts refuse to run outside CI.
    - In the CI run: every compared vector agrees as the draft says; vector 3 fails without `secure_path` (the `PATH` marker reaches the probe) and passes with it; vector 24 differs in the stated direction; no other difference.
    - If `doas`' own `PATH` handling makes vector 14 fail the probe, the job reports it and the CTO decides (§10 names it).
  </acceptance_criteria>
  <done>The reader's verdicts are checked against the real tools on isolated policies.</done>
</task>

<task type="auto">
  <name>Task 2: The job: enforce through the launcher, the same-user start, approvals from a third account</name>
  <files>.github/workflows/ci.yml, test/harness/separate-user/enforce-example.ts, test/harness/separate-user/tls-proxy.ts</files>
  <read_first>
    - Draft T-J4 (i)-(iii) rows, §1.9's third bullet, §1.11's paragraph on the enforce example; `docs/enforce-mode.md` doesn't exist yet: the grant and layout come from §1.3
  </read_first>
  <action>
    1. `ci.yml`: add `separate-user` (`ubuntu-24.04`, Node 22.13.0, a timeout), with the first step the two native query forms against vector 3, then accounts, install, the LA tests as `mcpack-agent` (Node's environment exactly `PATH` and `HOME`; an argument exits 64; the secret in the upstream's environment, in no process's `/proc/<pid>/cmdline`), the vector comparison, then T-J4 (i)-(iii). The runner's own passwordless `sudo` is an administrator's right (FU-15) and the agent never runs as the runner, so the declaration is true.
    2. `enforce-example.ts` runs the example's agent as `mcpack-agent` against the gate started through the grant (`sudo -n -u mcpack-gate /usr/local/sbin/mcpack-gate-launcher`), asserts `metrics().copy.mode === 'enforce'` and the startup line, runs the example's flow in enforce (a hold, an approval, one delivery), and captures the writer record via `mcpack journal verify`. The same flow started as the agent's own user: refused naming `ancestor_user` with `config.enforce`, watch without it.
    3. `tls-proxy.ts`: a TLS-terminating proxy (a certificate generated at run time; no key literal in the repository) run as the gate's user with **the same socket** as its backend; an approval from `mcpack-approver` through it succeeds; a caller's MCP token and a self-approval are refused (AP-6); a listener failover between two copies (the socket replaced by rename) never sends a token to anything but the gate.
    4. T-J4 (iii): try a transient `systemd-run` unit as root for a service account; if the runner can't, record that and cover (iii) through the seams and the board's runs. Try a macOS leg only as a spike: report the result, don't gate the job on it.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/separate-user-harness.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - The `separate-user` job is green on the phase branch's head (record the run URL in the summary); T-J4 (i) and (ii) pass; (iii) passes or its fallback is recorded.
    - The job's log shows the three startup lines and the metric; no secret value appears in any log or `cmdline`.
    - No other CI job changes.
    - The enforce example flow runs the example's own auditor, including 21A-05's four-way `argHash` equality line, and fails if that line is skipped (plan check m24).
  </acceptance_criteria>
  <done>A gate started by an unprivileged agent through one grant enforces, and the same agent starting it itself doesn't.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-25-01 | Elevation | The reader approves a policy the real tool would let the agent abuse | mitigate | Each vector compared with real `sudo` and `doas`; probe for environments |
| T-21A-25-02 | Info disclosure | A fixture secret or key literal committed | mitigate | Everything generated at run time; the harness greps its own outputs |
| T-21A-25-03 | Elevation | The harness's `/etc` edits leave a grant behind on a runner | mitigate | Trapped restore; CI-only guard; the runner is discarded |
</threat_model>

<success_criteria>
Q14 items 1 and 2 have their evidence: the job green, and T-J2, T-J4 (i)-(vii), T-J5 and T-J6 passing across this plan and 21A-11 to 21A-15.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-25-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-14's review): add `/etc/sudo.conf` to the native comparison's inputs if the harness can stage it; at the least, one case where `sudo.conf` names `sudoers_policy sudoers.so sudoers_file=<staged file>` and the staged file grants the launcher with arguments: real sudo uses the staged file, and the check must say `unreadable`, never `pass`.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (board decision Q3, `21-CONTEXT.md`): build the `separate-user` job's layout to the reference layout as decided: `HOME` `/srv/mcpack-gate` root's, mode 0755; the gate's private files (journal directory, key file, approver socket directory, any token file) in `/srv/mcpack-gate/private/`, the gate user's, mode 0700. The job asserts the layout passes `owner` and `mode` as built (no relaxed check). 21A-24b runs the example in watch mode, so this layout is first built here. Also cover a declared program (`config.enforce.declaredPrograms`, 21A-13c): one upstream started through a real interpreter on the runner, reported `upstream declared`, with its `code` folders judged.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-24b's review): the example now runs in watch; these moved here, listed in `21A-24b-SUMMARY.md`: the approver steps, the hold and check-back flow, the ledger check for the run on approval, and the audit of a hold's records (`checkHoldArgHashes` is ready for the four-way `argHash` line). The four ledger faults now act on the large refund, and `view-differs` now means the auditor reading the large refund's record with a wrong amount; this job must keep a real approver-view check (the approver's view differing from the sealed request is caught).
</cto_notes>
