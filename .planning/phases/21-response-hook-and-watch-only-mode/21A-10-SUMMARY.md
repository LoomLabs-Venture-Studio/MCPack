---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-10
requirements: R-34, draft 1.6 (the three lines, the detail rendering, the metric, the writer record), 1.8 (last bullet: `journal verify`), B-21A-5 (record half), B-21A-14 (`copy` members), T-J4 (iv) and (vi)
status: complete (awaiting CTO review)
---

# 21A-10 Summary: the enforce report

Branch `plan/21a-10-report`, from `feat/21a-enforce-watch-meta` (`638e0bc`). Not pushed. **The board checkpoint did not fire:** the writer record changes in exactly the two ways the draft names (`mode` is `'enforce' | 'watch'`; `enforcement` is new), and a record of the old shape still reads (section 3).

## Commits

| Commit | What |
|---|---|
| `e6b95d3` | feat(21A-10): `src/enforce/report.ts` (the lines, the failure text, `enforcementOf`), the startup line in `startAssembled`, `copy.mode` and `copy.enforcement`, the writer record's `enforcement` and its shape check, CHANGELOG, and the tests |
| `eebeb60` | feat(21A-10): `mcpack journal verify`'s `writer:` lines and `writers` key, `docs/journal.md`, the verify tests |
| `bf36429` | test(21A-10): the end-to-end example allows the one mode line |
| (this file) | docs(21A-10): summary |

## 1. The three lines, as built

Rendered by `src/enforce/report.ts` from the check's results, written once per copy through the operator log (`evidenceIo.log`, else `console.error`: stderr, never stdout). Both columns are real output, with the stubs failing (`not built`) and with the test seam passing them.

**Enforce, pass** (the reference file sink's store, so the alarm is `local`):

```
MCPack: enforce mode: the separate-OS-user check passed: root pass; privileges pass; ancestor_user pass; owner pass; mode pass; launcher pass; upstream pass; sudo pass; wsl pass; developer_approver pass; declaration pass. Tamper alarm: local (not off-machine).
```

**Enforce, fail** (a startup refusal, not a log line):

```
MCPack: config.enforce is given, but the separate-OS-user check failed: root (not built); privileges (not built); ancestor_user (not built); owner (not built); mode (not built); launcher (not built); upstream (not built); sudo (not built); wsl (not built); developer_approver (not built); declaration (not built). MCPack doesn't fall back to watch mode: fix these, or remove config.enforce to run in watch mode. See docs/enforce-mode.md.
```

**Watch, pass:**

```
MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. The separate-OS-user check as enforce mode would run it: root pass; privileges pass; ancestor_user pass; owner pass; mode pass; launcher pass; upstream pass; sudo pass; wsl pass; developer_approver pass; declaration pass. Tamper alarm: none. See docs/enforce-mode.md.
```

**Watch, fail** (what a gated watch deployment prints on this branch until 21A-11 to 21A-14 replace the stubs):

```
MCPack: watch mode (config.enforce isn't given): this copy records what enforce mode would do and blocks nothing on risk. The separate-OS-user check as enforce mode would run it: root fail (not built); privileges fail (not built); ancestor_user fail (not built); owner fail (not built); mode fail (not built); launcher fail (not built); upstream fail (not built); sudo fail (not built); wsl fail (not built); developer_approver fail (not built); declaration fail (not built). Tamper alarm: none. See docs/enforce-mode.md.
```

The draft's own example (`owner pass (12 paths)`, `sudo unreadable (config.enforce.declaration covers it)`) is a golden test, word for word.

## 2. What changed, and decisions

- **`src/enforce/report.ts`** (new): `enforcePassLine`, `enforceFailText`, `watchLine`, `enforcementOf`, `neutralise`, `UNREADABLE_WORDING`. `EnforceCheckResult` gains `paths?: number` (21A-12a sets it; `pass (N paths)` prints when present). `enforceRefusal` (09a's interim) is deleted from `check.ts`; `checkAtStartup` uses `enforceFailText`.
- **Where the line is written:** `startAssembled`, after the journal and the evidence sink are up (so the alarm word is the sink's checkpoint store, which startup has already verified or refused: T-J4 (v)), before hold events and serving. A keyless deployment (nothing to open) writes it before its early return. `Assembled` gains `enforcement` and `enforcementResults`.
- **The alarm word** is the store's `location`: `remote`, `local (not off-machine)` (the reference file sink's store, or any local one) or `none` (no store). No store changes the mode.
- **A detail** is the fixed text the failing check supplied (21A-11 to 21A-14 own the texts and escape their paths with `escapeForDisplay`). `neutralise` makes one more pass that escapes control and invisible characters but leaves backslashes alone, so a path a check already escaped isn't doubled.
- **`metrics().copy`** gains `mode` and `enforcement { checked, failed }`; the arrays are frozen.
- **The writer record:** `checkWriter` accepts exactly the new keys or exactly `WRITER_KEYS_V0` (the old set, kept as it was), `mode` must be `enforce` or `watch` in both shapes, and `failed` has at most 16 IDs of 1 to 64 bytes of `[a-z_]`, no repeats; `enforce` needs `checked: true` and `failed: []`; `watch` takes any consistent report. A real watch copy with all stubs failing writes `failed` as 11 IDs.
- **`journal verify`:** one `writer:` line per writer record, after the `journal:` summary (`writer: writer 3, generation 7, mode watch, failed ancestor_user launcher declaration`; `failed none`; `check not run`; `report not recorded` for an old record), and `writers` last in `--json` (`seq`, `writer`, `generation`, `mode`, `enforcement` or `null`). Existing lines and exit codes are unchanged except that every journal with a writer record now has these lines.

## 3. Board checkpoint (did not fire), and deviations from the plan text

- Two fields change in the record, none other. An old record (the 14 old keys) reads, and `mode` was `enforce` or `watch` before too. Not read any more: a record whose `mode` is some other string (the old check took any string; none is written outside tests).
- **The tamper alarm in watch is not always `none`.** The plan task says "`none` otherwise and always in watch"; its own acceptance criterion and the draft (T-J4 (iv): "watch, `Tamper alarm: remote`") say the store decides in both modes. The draft wins; the alarm follows the store in watch too.
- **CHANGELOG:** the line is under "### Phase 21 (in progress)" as the task said, not "Upgrade notes".
- **Types:** `WriterRecord.enforcement` is optional (absent in an old record) where the draft's block shows it required; `WriterIdentity.enforcement` is optional and defaults to `{ checked: mode === 'enforce', failed: [] }`, so the 20-odd test sites that build an identity needed no edit. Production always passes it.
- **`1 path`:** the count is singular for one path; the draft shows only `12 paths`.

## 4. Files outside `files_modified`

- `docs/journal.md`: `test/cli-mcpack.test.ts` reads the `journal verify --json` key list from it; the new key and the `writer:` lines are documented there.
- `examples/e2e/run.ts`: its "no MCPack: line" check now allows exactly one mode line (and fails on two). The check's printed text is unchanged on purpose: CI's `stderr-error-line` self-test and `docs/walkthrough.md` quote it. All 11 `MCPACK_E2E_FAULT` runs still exit 1 with their own FAIL line.
- Tests: `test/{build,wrap,proxy,enforce-config}.test.ts` (the refusal's new text), `test/{clock-reset,d9,destroy}.test.ts` (their log collectors skip the new line), `test/file-store.test.ts` (the identity default), `test/support/journal-builder.ts` (`writerRecord` takes members to replace). `src/enforce/check.ts` changed by two lines and one deleted function; `src/enforce/io.ts` not at all.
- Not touched, for 21A-27b or 27c: `docs/contracts.md` (§13.1 has no `copy` block; the draft's §13.4 doesn't exist yet) and `docs/enforce-mode.md`, which the lines name.

## 5. Tests

- New: `test/enforce-report.test.ts` (15: the draft's lines word for word, every status, the refusal's order, `neutralise`, `enforcementOf`, and real starts over a journal: enforce with the file sink and with a remote store, watch gated, watch with a remote store (T-J4 (iv)), watch with the stubs passed, an ungated start with no line, no hourly line over two hours of faked timers, stderr and not stdout), 4 writer-shape tests in `journal-format.test.ts` (both key sets, every mode, 16/17 IDs, 64/65 bytes, upper case, empty, repeated, foreign characters, `enforce` with `checked: false` or a failure, `watch` with `checked: true` and failures accepted), 1 in `file-store.test.ts`, 1 in `cli-mcpack.test.ts` (old and new records, text and `--json`), and `generations.multi.ts`'s MODE test reads each real copy's `enforcement` (enforce `{ true, [] }`, watch all 11 IDs).
- **Against `638e0bc`'s `src/`:** `enforce-report.test.ts` (15) and `enforce-config.test.ts` (34) fail at import; 18 tests fail in `cli-mcpack`, `journal-format`, `file-store` and `metrics`; 4 fail in `build`, `wrap` and `proxy` (the refusal's text). The MODE test reads a built `dist`, so it was checked only on the new code.

## 6. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `build`, `typecheck`, `typecheck:test` | clean |
| `check:invisible` | 788 files clean (a raw U+202E in `enforce-report.test.ts` was written as an escape in the last commit; the gate had been run before the file reached its final form) |
| `test:coverage` | 122 files, 5,727 tests passed; statements 99.42% (floor 99%) |
| `test:multi` | 21 files, 80 passed, 1 skipped (the prior-build test, as before) |
| `example:e2e` | PASS, all 30 checks; the 11 fault runs each exit 1 |
| `rc19-self-check` | 82 passed, **1 failed: A30**. A30 fails the same way at `638e0bc` (built and run in a scratch worktree): the check's hold line reads `rules -` where the harness expects `rules deploy.prod`. Not caused by this plan; 09b's summary reported 83 passed |
| private-terms grep | 0 in every changed file |

Record sizes: `enforcement` adds 44 bytes of JSON to a passing record, 164 for a watch copy with all 11 checks failing, 1,115 at the shape check's limit (16 IDs of 64 bytes).

## 7. For later plans

- 21A-11 to 21A-14: supply `detail` as the draft's fixed text with paths through `escapeForDisplay`; set `paths` for `owner` and `mode` (21A-12a).
- 21A-27b: the `copy` block of §13.1 and the new §13.4 in `docs/contracts.md`; 27c: `docs/enforce-mode.md`.
- Tests that capture every operator line of a gated start now see the mode line first; three did and were adjusted.
