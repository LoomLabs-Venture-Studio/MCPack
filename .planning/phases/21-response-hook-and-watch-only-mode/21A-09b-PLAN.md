---
phase: 21-response-hook-and-watch-only-mode
plan: 09b
type: execute
wave: 2
depends_on: ["21A-09a"]
files_modified:
  - src/backend.ts
  - src/serve.ts
  - src/wrap.ts
  - src/build.ts
  - src/proxy.ts
  - src/enforce/snapshot.ts
  - test/serve.test.ts
  - test/wrap.test.ts
  - test/proxy.test.ts
  - test/build.test.ts
  - test/startup-keys.test.ts
  - src/keys/file-provider.ts
  - test/keys-file-provider.test.ts
autonomous: true
board_checkpoint: "None expected. Stop if a nested value MCPack reads can't be copied once without losing behaviour a caller relies on (the draft keeps objects with behaviour by reference)."
requirements:
  - R-34
must_haves:
  truths:
    - "The configuration snapshot is deep and made once: every nested data value MCPack reads (`journal`, `keys` given as fields, `manifest`, `enforce`, `upstreams`, `evidence`'s own fields, `developerApprover`, an inline `rulebook`) is copied with each own key read once into frozen null-prototype objects; objects with behaviour are kept by reference and the fields MCPack takes from them are read once and frozen (§1.5 step 1, B-21A-32)"
    - "The order is: snapshot and unknown-key check, the check (a failure in enforce mode starts nothing and reads no credential), then the upstream and secret files, `assemble` and `startAssembled`, then the startup line; build and wrap check unknown keys before the backend (§1.5, B-21A-7)"
    - "The check, the opening of the journal, keys and manifest, the fingerprint and serving read only the snapshot"
---
<objective>
The startup order and the deep snapshot (§1.5; C21A-R2-12; B-21A-7, B-21A-32).

The check's stubs still fail closed (21A-09a), so this plan can be built and tested before any real check exists: the order and the counting upstream's "zero starts" are what it proves.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-09b): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-09b-startup-order` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/backend.ts (:110-131 `snapshotConfig`: top-level keys only), `src/proxy.ts` (:335-340 today's order, :350-351 stop on refusal), `src/wrap.ts` (:68-78), `src/build.ts` (:47, :68), `src/serve.ts` (:577 `readOptions`, :580-596, :587 `config.journal` read after a wrapped server connected, :2217-2238)
Draft §1.5 in full (Today / With S1 / steps 1-5) and §1.11 MODE ("a failed enforce check starts no upstream", "a getter on `config.journal.dir`").
</context>

<tasks>

<task type="auto">
  <name>Task 1: The deep snapshot</name>
  <files>src/backend.ts, src/enforce/snapshot.ts, src/serve.ts, test/serve.test.ts, test/startup-keys.test.ts</files>
  <read_first>
    - Draft §1.5 step 1, completely: which values are data (copied) and which are behaviour (kept), and the fields read once from behaviour objects: `name`, `version`, the sink's `destination`, `checkpoints.location` and `checkpoints.destination`, a `fileKeyProvider`'s path, the file sink's directory
  </read_first>
  <action>
    Replace `snapshotConfig`'s top-level copy with a deep, once-only snapshot as described, in one module the three modes share. Data objects become frozen null-prototype copies (each own key read exactly once, through a descriptor read that doesn't run a getter twice); a key provider, sink, checkpoint store, risk engine, verifier, resolver or hook is kept by reference. The role, identity and tool snapshots keep their own copies, as today. Everything after this point (the check, journal and key opening, the fingerprint, serving) reads the snapshot, not `config`.
    - Record a `fileKeyProvider`'s path when it is made (a module-level `WeakMap` in `src/keys/file-provider.ts`, internal, not exported from `index.ts`), so the snapshot can read it once; 21A-12a only reads the `WeakMap` (plan check M6; the sink's directory is recorded by 21A-03).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/serve.test.ts test/startup-keys.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - A getter on `config.journal.dir` that answers differently on its second read changes nothing (the first value is used everywhere); the same for a nested `manifest`, `upstreams` entry and `evidence` field, and for a Proxy whose traps count reads (each own key read once).
    - A sink's `destination` getter, a store's `location`, and a `fileKeyProvider`'s path are each read once.
    - A mutation of the caller's object after startup changes nothing.
    - A `fileKeyProvider`'s path is read once from the `WeakMap`; the map is not reachable from the public entry (plan check M6).
  </acceptance_criteria>
  <done>What the check judged is what the journal opens.</done>
</task>

<task type="auto">
  <name>Task 2: The order of startup in all three modes</name>
  <files>src/proxy.ts, src/wrap.ts, src/build.ts, src/serve.ts, test/proxy.test.ts, test/wrap.test.ts, test/build.test.ts</files>
  <read_first>
    - Draft §1.5 steps 2 to 5 and the "Declined" paragraph in §1.3 (the upstream starts before the pins; that order stays)
  </read_first>
  <action>
    1. Proxy: snapshot and unknown-key check, then the check, then the upstream (the secret-file read is 21A-13a's, between the check and the start), then `assemble`, then the startup line. Wrap: snapshot (`readOptions`) before `connectClientBackend`, then the check, then the connect. Build: snapshot, check, assemble. The check's own call site is a function of the snapshot and the seam (21A-10 adds the report).
    2. A refusal at any later step stops what an earlier step started (`proxy.ts:350-351`, `wrap.ts:76-78`), as today.
    3. Files created after the check (a missing journal directory, lock and heartbeat files, the approver socket) are this user's, 0700 or 0600, under checked directories; leave that as is and note it.
    - Whether the check runs is a pure function of the snapshot: `config.enforce` given, or a rulebook, a manifest or a risk engine named; it is evaluated before any backend starts, never from `assemble`'s `gated` (today computed at `serve.ts:588`, after a proxy upstream started). A deployment with none of the four runs no check and logs no line (`checked: false`; N11 (a)) (plan check M5).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/proxy.test.ts test/wrap.test.ts test/build.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - MODE (with the counting upstream): a failed enforce check (a stub failing, no seam) starts no upstream (zero starts), connects no wrapped server and opens no key file or journal; with the seam, the order is observable and matches §1.5.
    - Wrap and build refuse an unknown key before the backend starts or connects.
    - A refusal at `assemble` stops the upstream the earlier step started.
    - A proxy deployment that names only a manifest runs the check before its upstream starts (a counting upstream: zero starts when a stub fails); a deployment with none of the four runs no check and logs no mode line (plan check M5).
  </acceptance_criteria>
  <done>Nothing starts, and no credential is read, until the check has spoken.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-09b-01 | Tampering | A getter gives the check one `journal.dir` and the opening another | mitigate | One deep snapshot, each own key read once |
| T-21A-09b-02 | Elevation | A proxy upstream runs, with credentials, before an enforce check refuses | mitigate | The check runs before anything starts or any credential is read |
</threat_model>

<success_criteria>
§1.5's order and snapshot are built, with the tests the draft names.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-09b-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
