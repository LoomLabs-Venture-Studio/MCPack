---
phase: 21-response-hook-and-watch-only-mode
plan: 12b
type: execute
wave: 2
depends_on: ["21A-12a"]
files_modified:
  - src/manifest/manifest.ts
  - src/keys/file-provider.ts
  - src/evidence/file-sink.ts
  - src/serve.ts
  - src/approver/listener.ts
  - src/enforce/paths.ts
  - test/manifest.test.ts
  - test/evidence-sink.test.ts
  - test/approval-connector.test.ts
  - test/identity-approver.test.ts
  - test/enforce-paths.test.ts
autonomous: true
board_checkpoint: "Stop if the sink's check at startup changes what a drain does on a later open failure (the draft: that write fails and the drain retries; D9 follows if it lasts), or if refusing the temporary-directory socket needs a new option."
requirements:
  - R-34
  - FU-14
must_haves:
  truths:
    - "A file MCPack reads is opened `O_NOFOLLOW` and its descriptor checked by `fstat` before reading, as `fileKeyProvider` does: the key file and secret files in both modes, the manifest in enforce mode (today it checks only 'a regular file'); a failure refuses startup naming `owner` or `mode`"
    - "A reference file sink outside the journal is checked in both modes at startup, before the drain starts: its directory by `lstat` and by `fstat` on a descriptor opened `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (this user's, mode `& 0o077` zero); each file it reads or appends to opened `O_NOFOLLOW` and checked by `fstat` first; in enforce mode its directory is also in the private set (A-33)"
    - "An enforce copy refuses the approver socket's temporary-directory fallback with the fixed text; a given `socketPath`'s directory is held to the private set's rules (A-14, §1.9)"
---
<objective>
The file reads and opens MCPack itself makes (§1.4 "Each path" last sentence; A-33; §1.9's socket rules; B-21A-16, B-21A-36). T-J5 for the manifest.

The approval channel's documentation and the end-to-end approval from a third account are FU-14's other half: docs in 21A-27c, the test in the CI job (21A-25).
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-12b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-12b-enforce-reads` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/manifest/manifest.ts (:443-462, :452), `src/keys/file-provider.ts` (:55-77), `src/evidence/file-sink.ts` (:253-309 `prepare`, :309 appends following links, :320-330 `refresh`, :431), `src/serve.ts` (the startup site after step 4), `src/approver/listener.ts` (:19-30 rename failover, :151-166 the temporary-directory fallback, :612-624 loopback TCP)
Draft §1.4 "A reference file sink outside the journal" (A-33) in full, "Each path" last sentence, §1.9 first and second bullets.
</context>

<tasks>

<task type="auto">
  <name>Task 1: Descriptor-checked reads: manifest and the shared helper</name>
  <files>src/keys/file-provider.ts, src/manifest/manifest.ts, src/enforce/paths.ts, test/manifest.test.ts, test/enforce-paths.test.ts</files>
  <read_first>
    - Draft "Each path" last sentence; `checkStats` and `readKeyFile`
  </read_first>
  <action>
    Extract the key provider's `lstat`, `open(O_RDONLY | O_NOFOLLOW)`, descriptor `fstat` checks into one helper (`readCheckedFile`) that returns the bytes or a reason (a symbolic link; not a regular file; mode `<octal>`; not owned by the user running MCPack). The key provider keeps using it unchanged. The manifest read uses it in enforce mode (today only "a regular file", `manifest.ts:452`); a failure refuses startup naming `owner` or `mode`. 21A-13a uses the same helper for secret files.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/manifest.test.ts test/keys.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - A manifest that is a link, another user's, or mode 0644 refuses in enforce mode with the path named; in watch the manifest is read as today.
    - The key file's behaviour and messages are unchanged (existing key tests pass unmodified).
  </acceptance_criteria>
  <done>The files MCPack trusts are opened the way the key file always was.</done>
</task>

<task type="auto">
  <name>Task 2: The reference file sink and the approver socket</name>
  <files>src/evidence/file-sink.ts, src/serve.ts, src/approver/listener.ts, src/enforce/paths.ts, test/evidence-sink.test.ts, test/approval-connector.test.ts, test/identity-approver.test.ts, test/enforce-paths.test.ts</files>
  <read_first>
    - Draft A-33's two bullets and the "Not checked" sentence (a file replaced while held open is Phase 22's); §1.9's refusal text
  </read_first>
  <action>
    1. File sink: the directory check and the per-file open-and-`fstat` check as the must_have says, run at startup before the drain starts (today `prepare` runs at the first write), with `MCPack: the evidence file sink's <directory|file> <path> <reason>; see docs/evidence.md.` and the key file's reasons; a failure at a later open fails that write, so the drain retries and D9 follows if it lasts. `mkdir` keeps mode 0700. In enforce mode the directory joins the private set (21A-12a's hook), with every existing entry (its evidence files and `checkpoints.jsonl`) by the journal subdirectories' rule.
    2. Approver listener: past 103 bytes the socket falls back to `<tmpdir>/mcpack-<uid>/<deployment.id>.sock` (`listener.ts:151-166`); an enforce copy refuses it with `MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.` A given `socketPath`'s directory is added to the private set. A watch copy and the loopback TCP mode are unchanged (loopback stays for tests and same-user development).
    - The approver socket cannot be judged at startup: a given `socketPath` is an argument of `createApproverListener()` (`serve.ts:2803`), after the check ran, and is not in `config`. In enforce mode `createApproverListener` itself runs 21A-12a's `owner` and `mode` walk on the given path's directory through the seam, and refuses with `MCPack: the approver socket's directory <path> fails the enforce check: <the owner or mode detail of the draft's section 1.6 table>.` The draft gives no text for this refusal: the wording is a DOCUMENTED text to confirm with the CTO (plan check M7); watch copies and the loopback mode are unaffected.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/evidence-sink.test.ts test/approval-connector.test.ts test/identity-approver.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - Enforce mode: a sink directory with group access, a parent others can write, a link in it, or a file another user owns fails `owner` or `mode`. Both modes: a directory that is a link, a newest evidence file or `checkpoints.jsonl` that is a link or another user's refuses startup with its text; a link found at a later open fails that write and nothing else.
    - A 104-byte socket path refuses in enforce mode with the fixed text and falls back in watch; a given `socketPath` in a directory others can write fails the check.
    - The default sink in `<journal.dir>/evidence` needs no extra check beyond the private set's.
    - A `socketPath` whose directory others can write, or another user owns, makes `createApproverListener()` refuse in enforce mode with the text above and listen nothing; the same path is accepted in watch (plan check M7).
  </acceptance_criteria>
  <done>The sink and the approver socket can't be redirected by a planted link or a shared directory.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-12b-01 | Tampering | A planted file claims records the sink never held, so compaction's `journal.kept` waits on a lie | mitigate | Sink directory and files checked by descriptor, private set in enforce mode |
| T-21A-12b-02 | Info disclosure | A planted link sends raw evidence to another user's file | mitigate | `O_NOFOLLOW` opens and `fstat` before any read or append |
| T-21A-12b-03 | Spoofing | An approver token goes to a socket under a world-writable directory | mitigate | Temporary-directory fallback refused in enforce mode |
</threat_model>

<success_criteria>
A-33 and §1.9's socket rules built; the manifest is read as the key file is in enforce mode.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-12b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>

## CTO decision after the plan check (2026-12-16)

The refusal text `MCPack: the approver socket's directory <path> fails the enforce check: <detail>.` is approved (`21A-PLAN-CHECK.md`, CTO decision (c)).
