---
phase: 21-response-hook-and-watch-only-mode
plan: 12a
type: execute
wave: 2
depends_on: ["21A-10"]
files_modified:
  - src/enforce/paths.ts
  - src/enforce/walk.ts
  - src/enforce/acl-macos.ts
  - src/enforce/checks/owner.ts
  - src/enforce/checks/mode.ts
  - src/enforce/check.ts
  - src/enforce/io.ts
  - src/keys/file-provider.ts
  - test/support/enforce.ts
  - test/enforce-paths.test.ts
autonomous: true
board_checkpoint: "Stop if a path the check must judge can't be classified as private or trusted from the snapshot alone, or if a platform rule (macOS ACL right names, WSL mounts) can't be implemented from the draft's text."
requirements:
  - R-34
must_haves:
  truths:
    - "The private set (the gate user's, no group or other access) and the trusted set (root's, not writable by group or others, under directories the same) are computed from the snapshot as §1.4 defines them; the code-tree walk and the 100,000-entry limit are built"
    - "`owner` and `mode` judge every path in both sets, every component as given and through every link hop (at most 40), a link judged by its owner and its parent, never its own mode bits; a private leaf that is a link fails; a link in a code tree is followed only into the trusted roots"
    - "WSL: both sets on Linux storage (`/proc/self/mountinfo`); macOS ACL allow entries judged as §1.4's `mode` row says; every unreadable input fails"
---
<objective>
`owner` and `mode`, and the sets they judge (§1.4's rows and its three paragraphs after the table: the private set, the trusted set, "Each path"; A-10; T-J5). The code trees that depend on a proxy upstream (`upstreamCode`, a second Node) are added by 21A-13b through a hook this plan provides.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-12a): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-12a-enforce-paths` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/journal/dir.ts (:31 `JOURNAL_SUBDIRS`, :107-119), `src/keys/file-provider.ts` (:55-77 `checkStats`, `readKeyFile`: the key file itself stays the provider's to check; core only records the provider's path in a `WeakMap` when it is made), `src/manifest/manifest.ts` (:443-462)
Draft §1.4 rows `owner` and `mode`, the three paragraphs "The private set", "The trusted set", "Each path", and the macOS install notes in §1.3 (Homebrew's prefix fails `owner`).
</context>

<tasks>

<task type="auto">
  <name>Task 1: The sets and the walk</name>
  <files>src/enforce/paths.ts, src/enforce/walk.ts, src/enforce/io.ts, src/keys/file-provider.ts, test/enforce-paths.test.ts</files>
  <read_first>
    - Draft "The private set" and "The trusted set" paragraphs word by word (the journal directory and every entry recursively; `fileKeyProvider`'s key-file directories; the manifest; each proxy upstream's `secretFiles` and their directories; `config.enforce.paths`; a reference file sink's directory outside the journal; and for the trusted set `process.execPath`, `launcher.wrapper`, `serviceFile`, each `PATH` directory, each proxy `command`, the code trees)
  </read_first>
  <action>
    1. `paths.ts` builds both sets from the snapshot and the seam: the private set including each journal subdirectory's entries (`quarantine`, `locks`, `duties`, `evidence`, `approver`), the key file's directories (the provider's path through a module-level `WeakMap` set when `fileKeyProvider` is made), the manifest, `secretFiles` and their directories (empty until 21A-13a), `config.enforce.paths`, and the directory and entries of a reference file sink outside the journal; the trusted set including the script's directory, every existing `node_modules` in the script's directory and each ancestor up to `/` (likewise from MCPack's package directory, found from `import.meta.url`), each ancestor's `package.json` when present, CommonJS's global folders (`$HOME/.node_modules`, `$HOME/.node_libraries`, `<prefix>/lib/node`). Provide `addTrustedRoots(...)` and `addPrivatePaths(...)` hooks for 21A-13a and 21A-13b.
    2. `walk.ts`: `lstat` every component as given; follow a link one hop at a time with `readlink` (at most 40 hops), judging each hop's target the same way; a code-tree listing at most 100,000 entries in all; a directory that can't be listed fails.
    3. No path is in both sets; a private path inside a code tree fails.
    - The trusted set the walk builds names all of: `process.execPath`, `launcher.wrapper`, `serviceFile`, each `PATH` directory, each proxy upstream's `command`, the script's directory and every ancestor's `node_modules` and `package.json`, MCPack's own package directory, the CommonJS global folders and each `upstreamCode` root (plan check m4). The `WeakMap` of key-file paths is read here, made in 21A-09b.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-paths.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - EN: both sets for a build-mode and a proxy configuration; every journal subdirectory's entries; the code-tree roots up to `/`; the entry limit (100,000 passes, 100,001 fails); an unlistable directory; an intermediate link whose target another user owns; 40 and 41 link hops.
    - `fileKeyProvider`'s path is recorded without exposing it publicly (a test reads `index.ts`'s exports).
    - A `PATH` directory another user can write fails; a code-tree link leading out of the trusted roots fails; a link inside them passes (plan check m4). The secret-file directory case moves to 21A-13a, where `secretFiles` exists.
  </acceptance_criteria>
  <done>The check knows exactly which paths it must judge, and how to walk them.</done>
</task>

<task type="auto">
  <name>Task 2: `owner` and `mode`</name>
  <files>src/enforce/checks/owner.ts, src/enforce/checks/mode.ts, src/enforce/acl-macos.ts, src/enforce/check.ts, src/enforce/io.ts, test/enforce-paths.test.ts</files>
  <read_first>
    - Draft §1.4 `owner` and `mode` rows (pass and fail columns), "Each path" (links: a link component must be root's, or among private parents the gate user's; its own mode bits are ignored; `/bin` as a root-owned 0777 link passes), and the macOS right names for write-class and the ignoring of `deny` entries
  </read_first>
  <action>
    1. `owner`: private paths the gate user's under components root's or the gate user's; trusted paths and every component above them root's; no private path in a code tree; on WSL each path's file system from `/proc/self/mountinfo` (Windows storage, `9p` or `drvfs`, fails); a private leaf that is a link fails; a code-tree link leading out of the trusted roots fails; a missing path fails (except the journal directory before creation, whose parent is checked); an unreadable path, listing or `mountinfo` fails.
    2. `mode`: private paths `mode & 0o077 === 0`; trusted paths and every component that isn't a link `mode & 0o022 === 0`; a world-writable component fails, sticky included (`/tmp`); macOS ACLs through `/bin/ls -lde`: no allow entry giving another user or group anything on a private path, none giving a write-class right on a trusted path or component (deny entries ignored); an ACL that can't be listed fails. On Linux the mode mask also covers named ACL entries (POSIX rule; not tested natively, §10).
    3. Delete both stubs. The fixed `<detail>` texts are 21A-10's.
    - For every seam member this plan introduces, add the healthy answer to `test/support/enforce.ts`'s `enforcing()` in this plan so the whole suite stays green while the shortcut still exists (plan check M3); 21A-15 only deletes the shortcut and adds the degrade helper and the guard.
    - The check takes its subject (user ID, group IDs, the files' expected owner) as an input: the gate passes the process's own, and 21A-15 passes `--gate-user`'s (plan check m2).
    - `owner` and `mode` results carry `paths` (the count printed in the startup line's `owner pass (12 paths)`) (plan check m5).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-paths.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - T-J5 through the seam: the manifest, a `paths` entry, a secret file's or the key file's directory with another owner or with group or other access; a launch-chain or code file not root's or writable by others; a component writable by others: each refused with the path named. The key file itself still refuses in both modes through its provider, as today.
    - A root-owned 0777 link component (`/bin`) passes; a link another user owns and a link in a group-writable parent fail; Homebrew-style prefix owned by a non-root administrator fails `owner`.
    - macOS ACLs on paths and components: none, deny only, allowing another a write-class right (each right name), allowing another anything on a private path, unreadable.
    - WSL marks and storage (`9p`, `drvfs` fail; ext4 passes).
  </acceptance_criteria>
  <done>Who owns and who can write every file the gate trusts or hides is judged.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-12a-01 | Tampering | The agent edits code, a launcher, the manifest or a key the gate trusts | mitigate | Both sets judged by owner and mode, links hop by hop |
| T-21A-12a-02 | Info disclosure | The journal or key files readable by the agent's user | mitigate | Private set: no group or other access, recursively |
| T-21A-12a-03 | Tampering | A planted link redirects a read or write | mitigate | Link rules: owner and parent judged, leaf not a link, targets followed only into trusted roots |
</threat_model>

<success_criteria>
`owner` and `mode` are real; the sets are built from the snapshot; 21A-12b, 21A-13a and 21A-13b extend them.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-12a-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
