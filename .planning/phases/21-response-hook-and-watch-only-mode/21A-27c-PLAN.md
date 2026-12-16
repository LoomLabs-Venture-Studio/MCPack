---
phase: 21-response-hook-and-watch-only-mode
plan: 27c
type: execute
wave: 5
depends_on: ["21A-15", "21A-20", "21A-24b", "21A-25", "21A-26", "21A-27b"]
files_modified:
  - docs/enforce-mode.md
  - docs/watch-mode.md
  - docs/journal.md
  - docs/approvals.md
  - docs/proxy.md
  - docs/evidence.md
  - docs/analytics.md
  - docs/index.md
  - mkdocs.yml
  - README.md
  - docs/docs.md
  - CHANGELOG.md
  - test/docs-links.test.ts
autonomous: true
board_checkpoint: "Stop before saying anything the board hasn't signed: the docs may not promise 21B's response hook, a cluster mode or Windows support, and may not say the separate-user check proves what the draft says it doesn't (the check reads what the machine says; a determined administrator can still lie to it)."
requirements:
  - R-34
  - FU-14
  - FU-15
  - REQ-v2-watch-mode
must_haves:
  truths:
    - "`docs/enforce-mode.md` explains the choice (config.enforce means enforce), the layout and the one grant (§1.3), the launcher, `secretFiles`, the Node option allow-list, `mcpack enforce check` with the 11 check IDs and their four statuses, `declared` and what it means, WSL and macOS, the developer-approver rule, and the startup lines and metrics; every command in it is paste-ready with real values"
    - "`docs/watch-mode.md` states what watch records and what it blocks (the §2.1 table), `wouldBe` and `cumulativeSkipped`, what is not predicted (cumulative quotas, plan admission), the `_meta` rules and the per-tool allow-list, the byte-identity scope of §3.9, and the progress relay; and says plainly that a same-user agent can bypass any gate, that watch is a record and not a block"
    - "`docs/proxy.md:63`'s sentence on `_meta` is rewritten to what 21A does; the other pages named in the file list carry only the changes 21A made (journal format 2, the generation fence, `argHash`, two sources holding, the legacy pass, the key-switch carried list, `toolError`, the progress relay, evidence `meta`, `destination`)"
    - "`README.md` and `docs/docs.md` stay byte-identical (`cmp`); README links to repo files are absolute GitHub URLs; the CHANGELOG's 'Upgrade notes (2.0.0 in progress)' lists each breaking change and known limit 21A made (the code plans added their own lines; this plan orders and completes them)"
---
<objective>
The operator documents (§9; G21A-13; B-21A-35 to 37's prose). Written after the behaviour is built and the CI job is green, so every command in it was run.

Nothing here promises 21B, Phase 22 or 2.1 items beyond one line each under "Not in 2.0 yet".
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-27c): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-27c-operator-docs` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@docs/ (the existing pages and their tone), `mkdocs.yml`, `CHANGELOG.md` ("Upgrade notes (2.0.0 in progress)"), `test/harness/separate-user/` (21A-25: the grant and layout as built), `test/fixtures/enforce/` (the launcher)
Draft §9 in full, §1.3, §1.6 to §1.11, §2.1, §2.5, §2.8, §3.9, §6 (the product text for the startup lines).
</context>

<tasks>

<task type="auto">
  <name>Task 1: enforce-mode.md and watch-mode.md</name>
  <files>docs/enforce-mode.md, docs/watch-mode.md, mkdocs.yml</files>
  <read_first>
    - The draft sections listed in the context; the built check's own report text (run `mcpack enforce check` against the fixture and copy the real output)
  </read_first>
  <action>
    Write both pages. Every command and every sample output comes from a real run (paste the run's output; the account names are the CI harness's). The pages carry the draft's honesty about limits: what `declared` means, what the check can't see, what watch can't predict, that nothing here defends against a same-user agent in watch.
    - `docs/enforce-mode.md` also states, each from the draft (plan check M23): the trust assumption of N18 (the gate user's account is the boundary, and what the check can't see); upstreams of different trust belong behind different gates; rehearsals and the watch-to-enforce move (a new generation, copies stopped first); N14; N20 and the `UNAVAILABLE` text; that evidence files are not to be rotated by hand; the section-10 items marked unverified (WSL's own account rules say 'unverified' until 21A-28 answers them).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/docs-links.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && grep -c "mcpack enforce check" docs/enforce-mode.md</automated>
  </verify>
  <acceptance_criteria>
    - Every check ID and status in the draft appears once, with what causes it; every startup line of §1.6 appears verbatim.
    - mkdocs nav includes both pages; no private term; no invisible character.
  </acceptance_criteria>
  <done>An operator can set up enforce and read watch from these two pages.</done>
</task>

<task type="auto">
  <name>Task 2: The existing pages, README, CHANGELOG</name>
  <files>docs/journal.md, docs/approvals.md, docs/proxy.md, docs/evidence.md, docs/analytics.md, docs/index.md, README.md, docs/docs.md, CHANGELOG.md, test/docs-links.test.ts</files>
  <read_first>
    - `docs/proxy.md` around line 63; the CHANGELOG's upgrade notes as the code plans left them
  </read_first>
  <action>
    Update each page with only what 21A changed (list in the must_haves). README gets the watch/enforce choice in its quick start and the new pages' links as absolute GitHub URLs; copy it to `docs/docs.md` (`cmp` must pass). Order the CHANGELOG's upgrade notes by importance: `config.mode` removal, `ApprovalRefusal` `'watch_mode'`, journal format 2 (a Phase 20 copy can't read it; the notes say so and name no downgrade steps, because none is in the signed draft: moving back means restoring a backup made before the upgrade), `Principal` limits, `toolError`, required `wouldDeny` and `wouldHold`, the `_meta` behaviour change (RA-11 reversed), the legacy pass, the key-switch limit. `test/docs-links.test.ts` (new, small): every relative link in `docs/*.md` resolves to a file in the nav or the tree.
    - Page-by-page checklist (plan check M23): `docs/journal.md` gains stopping older copies before the first 21A start, journal format 2, and a 'Switching keys' section (the key-switch limit of 21A-18); `docs/evidence.md:296` and `:300` lose the 'unrecorded' calls-continue text (D9 refuses in both modes now; `SwitchReport.unrecorded` stays described where it concerns key switches); `docs/approvals.md` gets the late-hold note (a hold made by one holder set, `hold.approvers_incompatible`); `docs/proxy.md:63` is rewritten for the `_meta` rule (RA-11 reversed) and the passthrough page of 21A-21b's tests agrees.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/docs-links.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && cmp README.md docs/docs.md</automated>
  </verify>
  <acceptance_criteria>
    - Each breaking change and known limit the code plans' summaries recorded appears in the CHANGELOG once (a checklist in the summary).
    - `cmp README.md docs/docs.md` passes; `docs/proxy.md` no longer says `_meta` is dropped.
  </acceptance_criteria>
  <done>The docs describe 2.0 as built, with its breaking changes listed.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-27c-01 | Repudiation | The docs overstate what the check or watch gives | mitigate | Draft's limits restated; every command run; board stop on anything unsigned |
</threat_model>

<success_criteria>
Operators have the pages the draft's §9 lists, and the CHANGELOG is complete for 21A.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-27c-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

<cto_notes>
- CTO, 2026-12-16 (from 21A-03's review): the default sink's `directory` and `destination` come from `journal.dir` resolved with `path.resolve`, not `realpath`. The operator docs say to give every copy of a deployment the same spelling of `journal.dir`: a symlinked or `..`-spelled path is a different fingerprint, so the second copy is refused.
- CTO, 2026-12-16 (from 21A-21a's review): the rulebook's `meta` list refuses `progressToken`, `traceparent`, `tracestate` and `baggage` in any letter case. Say so where the allow-list is documented.
- CTO, 2026-12-16 (from 21A-08a's review): `docs/evidence.md` (about lines 296 and 300) still describes watch mode's `unrecorded` gap; D9's watch branch is deleted, so rewrite those lines.
</cto_notes>

<cto_notes>
- CTO, 2026-12-16 (from 21A-14's review), for `docs/enforce-mode.md`:
  - macOS's stock `/etc/sudoers` has `Defaults env_keep += "HOME MAIL"`, and the `sudo` check doesn't model order, so a later `env_keep -= HOME` can't undo it: the operator must remove `HOME` from that stock line before a launcher grant passes. Say so in the macOS steps, with the exact edit (`visudo`).
  - A custom launcher, like the reference one, must drop the caller's environment (`env -i`), set `umask 077` and `cd` to the gate's working directory: the `sudo` check treats `CWD=*`, `closefrom_override`, `preserve_groups` and `umask=0777` as neutral because the reference launcher does those three things.
  - `/etc/sudo.conf` naming a policy other than `/etc/sudoers` (another policy plugin, `sudoers_policy` with arguments, `Path plugin_dir`) is `unreadable`, as a `sudoers:` source other than `files` is: the operator declares `agentCannotBecomeGateUser`. `Set developer_mode` on fails.
  - The reader is stricter than the draft in four places, each fail-closed: `env_file`, `restricted_env_file` and `runchroot` fail a launcher grant, and `env_check` counts like `env_keep`. List them with the refused constructs.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-12a's review), for `docs/enforce-mode.md` and `docs/journal.md`: the check also runs in watch, as a report, and walks the trusted and private sets at every start (about 40 ms on a small tree, up to about a second at 100,000 entries, mostly `node_modules`); a journal under `/tmp` fails `mode` (a world-writable component), which in watch is only reported. Say both where watch mode and `journal.dir` are described.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-11's review): document the container-runtime group list `privileges` refuses (from `src/enforce/checks/privileges.ts`) and the detail texts 21A-11 added beyond §1.6 (three for `ancestor_user`, one for `/run/WSL`).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-13a's review), for `docs/enforce-mode.md`:
  - `config.enforce.launcher.command` must not contain `--`: Node never reports it, so a command naming it never matches and the `launcher` check fails every start. The script's path is absolute, so `--` is never needed.
  - The launcher must be started directly (by `sudo`, `doas` or the service manager, which `exec` it through its `#!/bin/sh` line), never as `bash <launcher>`: bash started that way runs the caller's `BASH_ENV` file before the launcher's `env -i`. The service file's `ExecStart` names the launcher itself.
  - Node rejects the `--name value` spelling of `--max-old-space-size`, `--max-semi-space-size` and `--stack-size`; write `--name=value`.
  - The two refusal reasons 21A-13a added for a secret file beyond the draft's list: `isn't UTF-8` and `can't be read (<code>)`.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-15's review): rewrite `CHANGELOG.md`'s Phase 21 section once, so it describes what shipped (21A-09a's line still says every check is a stub; later plans added lines rather than rewriting). In `docs/enforce-mode.md`, say that `mcpack enforce check` judges declarations only from `config.enforce` (the command has no flag to declare one, so on WSL `wsl` fails there unless the configuration it reads declares `windowsSideTrusted`), and that run unprivileged it reads `sudo` as `unreadable` (listed, not a failure); run as root it reads `sudoers`.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-21b's review), for the `_meta` docs: in watch the upstream receives the caller's `_meta` as sent (MCPack's own keys aside), values included, credentials too, and a request's bare `www_authenticate` or `x/WWW-Authenticate` key is forwarded (the host-action rule, §3.7, applies to results going back to the client). In enforce only the rulebook's allow-listed keys pass. Say so where watch is described, so operators don't put secrets in `_meta` expecting watch to strip them.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (board decisions): (1) Q3: the reference layout's `HOME` `/srv/mcpack-gate` is root's 0755 and the private files live in `/srv/mcpack-gate/private/` (gate user's, 0700); rewrite the layout and every command that creates it, and say why (Node's `$HOME/.node_modules` and `$HOME/.node_libraries` are code folders, checked present or not); add a one-line amendment note to the draft's layout text. (2) Q1 and Q2: document the refused list as built (categories, `*` and `+` forms) and the strict native test, including that an Intel-only program on Apple Silicon (Rosetta) is refused. (3) Declared programs (`config.enforce.declaredPrograms`, 21A-13c): a section on when to use it, that the check reports `declared` (the operator's word, not MCPack's), how to list a runtime's code folders (`perl -V`, `python3 -c 'import sys; print(sys.path)'`), that loader variables such as `PERL5LIB` and `PYTHONPATH` aren't judged, and that the protection is only as good as the folders listed.
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-13c's review): the declared-programs section must say what a declaration doesn't check (the draft's amendment lists it): paths written inside an option (`-I/some/lib`, `--path=/x`), a declared Node's options, and the interpreter on a `#!` script's first line; the operator writes those arguments in root's config and must list every such folder in `code`. `mcpack enforce check` doesn't run `upstream` (§1.8), and the startup line shows only `upstream declared`, as for `wsl`: say where an auditor sees which program was declared (the sealed config).
</cto_notes>
<cto_notes>
- CTO, 2026-12-16 (from 21A-27b's review): `docs/contracts.md` names `docs/enforce-mode.md` only inside fixed texts and doesn't link it, since the page didn't exist; once this plan writes it, link it from `docs/contracts.md` §13.4 and §9.10 and add it to `mkdocs.yml`'s nav. Appendix B.5 lists 18 places the code is stricter than the draft, with file cites: the operator docs describe the code, so use that list.
</cto_notes>
