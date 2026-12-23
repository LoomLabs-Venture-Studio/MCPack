---
phase: 21-response-hook-and-watch-only-mode
plan: 10
type: execute
wave: 2
depends_on: ["21A-02", "21A-09b"]
files_modified:
  - src/enforce/check.ts
  - src/enforce/report.ts
  - src/serve.ts
  - src/journal/format.ts
  - src/journal/file-store.ts
  - src/journal/tool.ts
  - src/metrics.ts
  - src/types.ts
  - src/index.ts
  - test/enforce-report.test.ts
  - test/journal-format.test.ts
  - test/cli-mcpack.test.ts
  - test/metrics.test.ts
  - test/multi-copy/generations.multi.ts
autonomous: true
board_checkpoint: "Stop if the writer record's `enforcement` can't be added without changing a field other than the two the draft names (`mode` becomes `'enforce' | 'watch'`; `enforcement` is new), or if an old writer record shape can't still be read."
requirements:
  - R-34
must_haves:
  truths:
    - "In enforce mode a failed check refuses startup with every failed check in table order, in the exact text of §1.6; with all passing, one startup line to stderr (never stdout) per copy, ending with the tamper alarm word (`remote`, `local (not off-machine)` or `none`)"
    - "In watch mode, for a gated deployment (a rulebook, a manifest or a risk engine in the configuration), the check still runs as a report and one startup line says which checks failed; a deployment the check didn't run for logs no mode line; there is no hourly line"
    - "`metrics().copy` gains `mode` and `enforcement { checked, failed }`; `failed` holds IDs in table order, empty in enforce mode"
    - "The writer record keeps `mode` ('enforce' or 'watch') and gains `enforcement { checked, failed }`; the shape check accepts exactly the new keys or exactly the old (`WRITER_KEYS_V0`, `mode` always 'enforce', reported as `not recorded`) and refuses an inconsistent report (§1.6)"
    - "`mcpack journal verify` prints one `writer:` line per writer record and a `writers` key in `--json` (§1.8)"
---
<objective>
The report: the three log lines, the metric and the writer record's `enforcement` (§1.6; v1 section 0.4 item 3; A-8, A-17's metrics; B-21A-5's record half, B-21A-14's `copy` members). T-J4 (iv) and (vi).

The runner, the statuses and the fail-closed stubs are 21A-09a's; this plan gives them their texts and their record. The `wouldDeny` and `wouldHold` members are 21A-20's.
</objective>

<context>
@.planning/phases/21-response-hook-and-watch-only-mode/21A-CONTRACTS-DRAFT.md (signed 2026-12-16; it binds this plan: where this plan and the draft differ, the draft wins)
@.planning/phases/21-response-hook-and-watch-only-mode/21-CONTEXT.md (the board's answers and decisions)
@.planning/phases/21-response-hook-and-watch-only-mode/21A-PLAN-OUTLINE.md (waves, merge order for shared files, the questions the CTO answered)

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `type(21A-10): ...` (type: feat, fix, refactor, test, docs, chore); never `git commit -a`.

**Branch.** `plan/21a-10-enforce-report` from `feat/21a-enforce-watch-meta`, in its own worktree. Rebase on the phase branch before merging; merge into it without asking (D-21-01). The phase PR's merge into `main` stops for the board.

**Rules every plan keeps.**
- No new npm dependency. No new environment variable (the draft adds none; any other needs the board).
- No secret-shaped literals in tests, even fake ones: build them at run time (GitHub push protection rejects them).
- Grep every changed file against `~/mcpack-local/private-terms.txt`: `git diff --name-only feat/21a-enforce-watch-meta... | xargs -r grep -n -i -f ~/mcpack-local/private-terms.txt` finds 0 hits.
- Short test timeouts only for tests whose subject is a timeout; every multi-process test gets at least 30 s. Time every interval with `performance.now()`, never `Date.now()` (the board's WSL2 wall clock steps back about 2.6 s every 32 s).
- Test first: each behaviour gets a test that fails on the phase branch's head before the change; commit on green only; the 99% statement floor holds.
- CHANGELOG: one line under "Upgrade notes (2.0.0 in progress)" for each B-21A item this plan lands (keep both sides on a conflict). A rule ID written for the first time goes into `docs/evidence-rules.md` and `test/evidence-vocabulary.test.ts` in this plan.
- Where the code can't be built as the draft says, or a signed format or decision would change, stop and report to the CTO. Don't decide.
@src/journal/format.ts (:154-174 `WriterRecord`, :338-352 `WRITER_KEYS`, :393-411 `checkWriter`, :407 `mode` is any string today), `src/journal/file-store.ts` (:1540-1552, :1549), `src/journal/tool.ts` (the `verify` report), `src/metrics.ts` (:34 `copy`), `src/serve.ts` (:1791 hash method, the startup line site after step 4)
Draft §1.6 in full (the lines, the `<detail>` table, the metric, the writer record and its shape check), §1.8's last bullet, T-J4 (iv) and (vi) in §1.11.
</context>

<tasks>

<task type="auto">
  <name>Task 1: The three lines and the detail texts</name>
  <files>src/enforce/report.ts, src/enforce/check.ts, src/serve.ts, test/enforce-report.test.ts</files>
  <read_first>
    - Draft §1.6 "Enforce mode, startup line", "a failed check", "Watch mode, startup line" and the `<detail>` table (every ID's fixed texts)
  </read_first>
  <action>
    1. `report.ts` renders the three lines exactly as the draft shows them, from the results: pass, fail, declared (printed as `declared`), unreadable (`unreadable (config.enforce.declaration covers it)` style as the draft shows for `sudo`), with the count after `owner` and `mode` where the draft shows it (`owner pass (12 paths)`). Details are the fixed texts of the table, operator paths display-escaped (`src/display.ts`), no secret and no environment value.
    2. The enforce refusal replaces 21A-09a's interim text: `MCPack: config.enforce is given, but the separate-OS-user check failed: <id> (<detail>); <id> (<detail>). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.`
    3. The watch line is printed once when the check ran (a gated deployment); the stderr write goes through MCPack's logger path, never stdout. In watch the stubs' `not built` failures are shown until their plans land; that is expected on the phase branch.
    4. The tamper alarm word: `remote` for a verified remote checkpoint store, `local (not off-machine)` for the reference file sink's store, `none` otherwise and always in watch. No store changes the mode (T-J4 (iv), (vi)).
    - The `unreadable` wording is one exact string for both statuses the draft allows it for (`sudo` and `ancestor_user`): `unreadable (config.enforce.declaration covers it)`, as the draft's example line shows (plan check m6). The check result type gains `paths?: number`, set by 21A-12a for `owner` and `mode`; until then `(12 paths)` is the golden test's fixed fixture count (plan check m5).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/enforce-report.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Golden tests for each line, with every status in the line and every `<detail>` text; the order of IDs is the table's.
    - T-J4 (iv): a verified remote store and the same user, without `config.enforce`: watch, `Tamper alarm: remote`; (vi): the reference file sink's store: `local (not off-machine)`, mode unchanged.
    - Nothing is written to stdout in a stdio deployment (a test reads both streams); a non-gated deployment logs no mode line.
  </acceptance_criteria>
  <done>The operator sees exactly which checks failed and why enforce isn't available.</done>
</task>

<task type="auto">
  <name>Task 2: The metric and the writer record</name>
  <files>src/metrics.ts, src/types.ts, src/index.ts, src/journal/format.ts, src/journal/file-store.ts, src/journal/tool.ts, test/metrics.test.ts, test/journal-format.test.ts, test/cli-mcpack.test.ts, test/multi-copy/generations.multi.ts</files>
  <read_first>
    - Draft §1.6 "The metric" and "The writer record", the shape-check bullets, B-21A-5
  </read_first>
  <action>
    1. `MCPackMetrics.copy` gains `mode: GateMode` and `enforcement: { checked: boolean; failed: readonly string[] }` (required, `v` stays 1; `failed` is an open set of IDs).
    2. `WriterRecord` keeps `mode` (now `'enforce' | 'watch'`) and gains `enforcement`. `checkWriter` accepts exactly the new key set or exactly `WRITER_KEYS_V0` (an old record: `mode` 'enforce', report shown as `not recorded`), and refuses: a `mode` other than the two; `failed` over 16 IDs, an ID outside 1-64 bytes of `[a-z_]` or a repeat; `mode: 'enforce'` with `checked: false` or a non-empty `failed`. `failed` holds IDs only, never a path or detail.
    3. `mcpack journal verify` adds one `writer:` line per writer record in the file (`writer 3, generation 7, mode watch, failed ancestor_user launcher declaration`; `report not recorded` for an old one) and a `writers` array in `--json`. Existing `verify` lines and exit codes don't change.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npx vitest run test/journal-format.test.ts test/metrics.test.ts test/cli-mcpack.test.ts && npm run typecheck && npm run typecheck:test && npm run build && npm run test:coverage && npm run check:invisible && npm run test:multi</automated>
  </verify>
  <acceptance_criteria>
    - Each refused shape in the list is a test; an old record reads and prints `not recorded`; the metric and the record agree with the startup line for the same start (enforce, watch gated, watch ungated: `checked: false`).
    - `journal verify` output over a journal with an old and a new writer record, text and `--json`.
    - The writer record of a copy started through the seam in enforce mode has `checked: true, failed: []`.
    - Boundary tests of the shape check: `failed` with 16 and 17 IDs; an ID of 64 and 65 bytes; an upper-case, an empty and a repeated ID; `mode: 'watch'` with `checked: true` and a non-empty `failed` accepted (plan check m6).
  </acceptance_criteria>
  <done>The report is in the log, the metric and the journal, and they agree.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-21A-10-01 | Repudiation | The operator can't tell why a deployment runs in watch | mitigate | The failed IDs in the line, the metric and the writer record |
| T-21A-10-02 | Info disclosure | A detail leaks a path with control characters or an environment value | mitigate | Fixed texts, display-escaped paths, IDs only in the record |
| T-21A-10-03 | Tampering | An inconsistent report is written to the signed record | mitigate | The shape check refuses it |
</threat_model>

<success_criteria>
§1.6's lines, metric and record are built and tested; the check's real checks arrive in 21A-11 to 21A-14.
</success_criteria>

<output>
After completion, create `.planning/phases/21-response-hook-and-watch-only-mode/21A-10-SUMMARY.md`: what changed, each decision the plan made (with the draft section it rests on), any deviation (none may change a signed format), the figures measured (record sizes, timings) and the CI results.
</output>
