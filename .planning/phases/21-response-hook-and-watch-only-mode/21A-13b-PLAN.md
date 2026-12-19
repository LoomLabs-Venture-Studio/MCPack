---
phase: 21-response-hook-and-watch-only-mode
plan: 13b
type: execute
wave: 2
depends_on: ["21A-12a", "21A-13a"]
files_modified:
  - src/enforce/checks/upstream.ts
  - src/enforce/binary.ts
  - src/enforce/refused-names.ts
  - src/enforce/paths.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - test/enforce-upstream.test.ts
  - test/support/enforce.ts
autonomous: true
board_checkpoint: "Stop if a form the draft says to refuse can't be told from one it says to accept without running the program, or if the refused-name list needs an entry the draft doesn't list (record it and ask: the list only grows)."
requirements:
  - R-34
must_haves:
  truths:
    - "In enforce mode a proxy deployment needs a verifiable launch: `config.enforce.upstreamCode` required; `command` an absolute path; the program positively identified (the gate's own Node, or a file `upstreamCode` names itself); only the Node form or the native form accepted; anything else is an unsupported loader and fails `upstream` naming the upstream (§1.3 'A proxy upstream's launch chain')"
    - "The Node form: options up to the first non-option are the allow-list (no `-e`, `-p`, `-i`, `--test`, `--run`); the entry point, resolved against the upstream's `cwd` or the gate's, is a regular file `upstreamCode` names or inside a listed directory, never the private set"
    - "The native form: a regular file `upstreamCode` names itself with an ELF or Mach-O header whose name, as given and as resolved, isn't on the refused list (shells, `env`, other interpreters and runtimes, package runners, container clients, process wrappers such as `timeout`, the dynamic loader); a script is not native"
    - "The upstream's code trees are walked in full (the directory of every program `upstreamCode` names as a file, the entry point's directory, every `node_modules` up to `/`, each ancestor's `package.json`, the selected Node's `<prefix>/lib/node`, `$HOME`'s CommonJS folders when it gets a `HOME`); an argument that resolves to an existing path lies in the trusted set, `upstreamCode` or the private set"
---
<objective>
The `upstream` check and the proxy upstream's launch chain (§1.3 "A proxy upstream's launch chain"; §1.4 row `upstream`; A-10 R2 and R3; N19; B-21A-19 part, B-21A-25). The stub is deleted here.

Declined, as the draft records: holding the upstream's credentials back until the pins and the generation are checked (N18). Starting the upstream and its discovery must be side-effect-free: a documented trust assumption (21A-27c), not code.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-13b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-13b-enforce-upstream` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/proxy.ts (:241-256), `src/transport/upstream-stdio.ts` (:171-177 `shell: false`, PATH search, relative resolution), `src/backend.ts` (:571-578 discovery), `src/enforce/node-options.ts` and `names.ts` from 21A-13a, the hooks `addTrustedRoots` and `addPrivatePaths` from 21A-12a
Draft §1.3's chain (bullets in order: required `upstreamCode`; absolute `command`; working directory; positively identified; the Node form; the native form; anything else; root-controlled only; the code trees; the program's own arguments; the environment), §1.4's `upstream` row and §1.6's `upstream` detail texts, §1.11's EN list for `upstream` (including round 3).
</context>

<tasks>

<task type="auto">
  <name>Task 1: Identification: forms, header and refused names</name>
  <files>src/enforce/checks/upstream.ts, src/enforce/binary.ts, src/enforce/refused-names.ts, src/enforce/io.ts, test/enforce-upstream.test.ts</files>
  <read_first>
    - Draft §1.3's "Positively identified", "The Node form", "The native form" and "Anything else" bullets; the refused-names list verbatim (it is [DOCUMENTED] and only grows; export it for the docs plan)
  </read_first>
  <action>
    1. `binary.ts` reads the first bytes of a command through the seam and says ELF, Mach-O or neither (a `#!` script is neither).
    2. `refused-names.ts`: the list in the draft, matched against the name as given and as resolved (so a link named `server` to `timeout` fails), including `python*`, `ld-linux*`, `ld64.so*`.
    3. `upstream` judges each upstream before it starts: `command` relative or bare fails; the Node form (resolved `command` is `process.execPath`, or a file named `node` that `upstreamCode` names itself; options via the allow-list; the first non-option is the entry point; relative entry points resolved against the working directory (`cwd` when given and in the trusted or private set, else the gate's, which `launcher` verified); the entry point must be a regular file `upstreamCode` names or inside a listed directory); the native form as the must_have says; anything else fails as an unsupported loader. Fixed detail texts are 21A-10's.
    4. `upstreams[].env` naming a launch-sensitive variable other than `HOME` fails. In watch the check runs as a report.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-upstream.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - EN, each through the seam: `upstreamCode` missing in a proxy deployment; a relative or bare `command` (`node`, `./node`); each form passing; each refused loader and option (`--import=…`, `--require=…`, `--env-file=…`, `--test`, `--run`, `--openssl-config`, `-e`); a relative entry point (`server.js`, `../../home/agent/server.js`) resolved against the upstream's `cwd` and against the gate's; an entry point in the private set; `upstreams[].env` naming `NODE_OPTIONS`.
    - A native executable inside a listed directory but not named itself fails; the same file named itself passes; `timeout`, `env`, `nice` and `ld-linux-x86-64.so.2` named in `upstreamCode` still fail; `timeout 10 /usr/bin/python3 <a private-set file>` is refused by name before its arguments are judged.
  </acceptance_criteria>
  <done>What a proxy upstream runs is something MCPack can name and verify.</done>
</task>

<task type="auto">
  <name>Task 2: The upstream's code trees and arguments</name>
  <files>src/enforce/checks/upstream.ts, src/enforce/paths.ts, test/enforce-upstream.test.ts</files>
  <read_first>
    - Draft §1.3 "The upstream's code trees" bullets and "The program's own arguments"; §1.4's trusted-set paragraph's last sentence
  </read_first>
  <action>
    Feed the trusted set (21A-12a's hooks) with every tree the bullets list, then let `owner` and `mode` judge them: the directory of every program `upstreamCode` names as a file and the directory of the entry point, walked in full; for the Node form every existing `node_modules` in the entry point's directory and each ancestor up to `/` and each ancestor's `package.json`; the selected Node's `<prefix>/lib/node` (two levels above the resolved `command`), whether or not it is the gate's; `$HOME/.node_modules` and `$HOME/.node_libraries` when the upstream gets a `HOME`. An argument after the entry point (every argument of the native form) that resolves to an existing path must lie in the trusted set, `upstreamCode` or the private set; one that is another user's fails.
    - For every seam member this plan introduces, add the healthy answer to `test/support/enforce.ts`'s `enforcing()` in this plan so the whole suite stays green while the shortcut still exists (plan check M3); 21A-15 only deletes the shortcut and adds the degrade helper and the guard.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-upstream.test.ts test/enforce-paths.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - A library folder `/opt/node_modules` an agent can write, above an `upstreamCode` root, fails; a second Node (`/opt/node20/bin/node`, named in `upstreamCode`) with an agent-writable `/opt/node20/lib/node` fails and passes once that folder is root's; `upstreamCode: ['/opt/mcpack-upstream/server.js']` with an agent-owned sibling `helper.mjs` or `package.json` fails; an agent-owned `package.json` in an ancestor of the entry point, and of the gate's script, fails; an argument another user owns fails.
    - The stubs of checks whose plans haven't landed remain; `unbuiltChecksPass` is deleted only by 21A-15 (plan check M2).
  </acceptance_criteria>
  <done>The upstream's code, libraries and arguments are root's or declared, never the agent's.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-13b-01 | Elevation | An upstream wrapper (`timeout python3 -c …`) runs agent code as the gate's user | mitigate | Positive identification, refused names, wrappers refused even when named |
| T-21A-13b-02 | Elevation | A library folder or `package.json` the agent can write changes what the upstream loads | mitigate | The trees above are walked in full |
| T-21A-13b-03 | Info disclosure | The upstream's start or discovery acts at its service | accept | Trust assumption, documented (N18); MCPack can't check what an upstream does |
</threat_model>

<success_criteria>
The proxy upstream's launch is verifiable in enforce mode; everything else is refused and reported in watch.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-13b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
