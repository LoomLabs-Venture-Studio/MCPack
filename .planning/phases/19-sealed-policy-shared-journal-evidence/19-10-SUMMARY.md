---
phase: 19-sealed-policy-shared-journal-evidence
plan: 10
status: complete, CTO-reviewed 2026-12-09; merged with feat/19-sealed-journal at 4479c5c (after 19-07) and gated on the merged tree
requirements: []
---

# 19-10 Summary: the `mcpack` operator bin

19-FORMAT-DRAFT §9 and §11.1 (signed off 2026-12-09, with the exit codes aligned to `mcpack-approve`); D-19-31; ADR-001 §4.5 ("Phase 19 fixes the command names"), §8 decision 3; T-C5. Wave 3, from `feat/19-sealed-journal` at ba0f383 (19-03 … 19-06).

Commits on `feature/19-10-mcpack-bin`:
- `69bdb06` feat(19-10): the mcpack bin: journal verify, restore and accept-truncation (Task 1)
- `7d13bc3` test(19-10): T-C5 and BIN-1 to BIN-4 for the mcpack journal commands (Task 1)
- `8e5890b` docs(19-10): docs/journal.md: recovering a damaged journal, and the mcpack command (Task 1)
- `9246ec0` feat(19-10): mcpack manifest hash and check (Task 2)
- `4851686` test(19-10): BIN-5 and BIN-6 for mcpack manifest hash and check (Task 2)
- `9bd44db` docs(19-10): the manifest commands in docs/journal.md (Task 2)
- `6d79bec` docs(19-10): summary of the mcpack operator bin
- After the CTO review (decisions below):
  - `d988089` feat(19-10): accept-truncation refuses --after-seq 0 (decision 3)
  - `bf665ce` feat(19-10): offline batches use the reserved writer number 0 (decision 4)
  - `5ebde58` test(19-10): --after-seq 0 refused; the gap batch under writer 0
  - `ed5c2fd` docs(19-10): writer 0, --after-seq 0 and startup validation in docs/journal.md
  - `25575a8` docs(19-10): summary with the CTO's review decisions
- After 19-07 merged (CTO):
  - `a096418` merge(19-10): `feat/19-sealed-journal` at 4479c5c (19-07 file store, evidence-shape fix, identity surrogates), a normal merge commit
  - `5d7c474` feat(19-10): verify matches the merged first-batch refusal; no policyHash guard
  - `a6a23e9` test(19-10): the merged first-batch refusal and the stricter evidence shape
  - this summary's update

## The merge with feat/19-sealed-journal (4479c5c)

- **`docs/journal.md`** (add/add): 19-07's text first, then this plan's two sections ("Recovering a damaged journal", "The `mcpack` command"). Three small edits to 19-07's text: the Status note now leaves only `mcpack journal clock-reset` for later; the directory layout lists `journal.damaged-<unix ms>` and `journal.restore.tmp` and says `quarantine/` also holds accepted truncations; startup step 6 links to the recovery section. This plan's first-batch paragraph now matches the merged refusal.
- **`package.json`** merged cleanly; this plan's change is still the one added `bin` line.
- **The stricter §3 shape check** (evidence records need every §3.1 field and their phase's caller or gate fields; a `writer` record may not name writer 0): every journal the tests build and every gap record `accept-truncation` writes passes it. Two things changed with it (`5d7c474`, `a6a23e9`):
  - every evidence record now carries a `policyHash`, so the exit-3 guard for a kept prefix without one is unreachable and removed, with its test (a journal without one can no longer be built);
  - the startup refusal for first-batch damage now offers a new history instead of `--after-seq 0` (in the words `verify` used) and drops the truncation's list; `verify`'s text for that case now drops the list too (its `--json` is unchanged), and the test types `--after-seq 0` with the list's real digest, which is refused (exit 1).

## What was built

- **`src/bin/mcpack.ts`**: a thin shim, as `mcpack-approve`'s: `process.exitCode = await runMcpackCli(process.argv.slice(2), { stdout, stderr, stdin })`. First line `#!/usr/bin/env node`. `package.json` gains `"mcpack": "dist/bin/mcpack.js"` beside `mcpack-approve` (one added line).
- **`src/journal/tool.ts`**: `runMcpackCli(argv, io)` (strict `node:util` `parseArgs`, every usage error before anything is read), the journal commands, and the offline helpers 19-14 reuses:
  - `withCopiesStopped(root, ops, body)`: `prepareJournalDir` (this user's, mode 0700, as at startup), `openJournalLocks`, `tryExclusive('presence')`, `'busy'` when a copy holds it, the locks closed after;
  - `readChain(ops, fd, end)`: the verified chain of `[0, end)` and the last `policyHash` recorded;
  - `appendOfflineBatch(ops, path, fd, chain, records, at, now)`: seals one batch after `chain` under writer 0, writes it at `at`, `fsync`s, cuts the file after it, `fsync`s, `fsync`s the directory;
  - `OFFLINE_WRITER` (0) **[DOCUMENTED]**: the writer number reserved for offline operator tools; their batches carry it with no `writer` record, and copies number themselves from 1 (CTO decision 4).
- **`src/manifest/cli.ts`**: `manifestHash(file)` and `manifestCheck(file)` returning an outcome (`ok` with text and JSON, `invalid`, `io`) that `tool.ts` prints; `checkRulebookShape(manifest, where)`.

### The CLI surface

```
mcpack journal verify <dir> [--json]
mcpack journal restore <dir> --from <backup dir> [--yes]
mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]
mcpack manifest hash <file>
mcpack manifest check <file> [--json]
mcpack --help | -h
mcpack --version
```

Exit codes (`MCPACK_EXIT`, §9 as signed): 0 done or clean; 1 refused (a copy running, a digest mismatch, no `--yes` and no terminal, a declined confirmation, `--after-seq 0`, an `--after-seq` that isn't a verified batch end, nothing after `--after-seq`); 2 usage error; 3 damage, mismatch or invalid input (verify, restore's backup, manifest hash and check, no policy hash for the gap record); 4 I/O or permission error (a missing directory, journal or manifest; a directory that isn't this user's with mode 0700; any `FileOps` failure).

- **`journal verify`**: `inspectJournal` (the 19-04 verifier), read-only, no lock. The §9 summary line (`journal: 18,224 records in 2,113 batches, seq 1–18224, evidence 1–6031; setting sha384 c3/p1 since seq 1`, `, then … since seq N` per switch), then `damage: none`, or the damage line in §11.1's words, the discard list in §11.1's words, every discarded batch with its seq range, writer, offset, time and IDs (calls, holds, approvals, quota changes), the digest, and both commands with real values (the same lines and digest the startup refusal prints). For first-batch damage (`afterSeq` 0), Option 2 says a truncation isn't available and offers a new history (stop every copy, move the directory away). An incomplete last batch adds a `tail:` line and exits 0. The journal's (device, inode) is compared before and after the read; a replaced file (compaction) is read again, at most 3 times, then exit 4.
- **`journal verify --json`** **[PUBLIC, STABLE]**: `records`, `batches`, `seq` (`{ first, last }` or null), `evidenceSeq` (same), `settings` (`[{ fromSeq, alg, contentKeyId, principalKeyId, reason }]`), `tail` (`{ offset, bytes, afterSeq }` or null), `damage` (null, or `JournalDamage` plus `discardDigest` and `discard`, the list exactly as its digest covers it). ASCII only (`\u` escapes).
- **`journal restore`**: refuses without `--yes` and no terminal (before reading anything); the directory must exist; `--from` must hold a `journal` and not be the journal directory; presence lock exclusive. Then: a stale `journal.restore.tmp` is removed; the backup's journal is copied to it (mode 0600, directory `fsync`ed) and `fsync`ed; the **copy** is verified (damaged or empty: exit 3, copy removed); the plan is printed (the backup, the current journal's state, the checkpoint-store warning of §9); confirmation; the journal is hard-linked as `journal.damaged-<ms>` and the copy renamed over `journal` (both directory-`fsync`ed). A `journal` exists at every step.
- **`journal accept-truncation`**: refuses `--after-seq 0` (exit 1, `NOTHING_TO_KEEP`: nothing valid would remain; restore a backup or start a new history) before anything else; refuses without `--yes` and no terminal; presence lock exclusive; `discardListAfter` recomputes the list (a truncation-point error: exit 1); **exit 1 unless the digest is the one given** (the recomputed digest is printed with a pointer to `verify`); exit 1 when nothing follows `--after-seq`; `readChain` gives the chain and the last `policyHash` (none: exit 3). The plan (§11.1's discard line and counts, the bytes, the quarantine file, the gap's range) is printed; confirmation; then:
  1. `[cut, end)` is copied to `quarantine/accepted-<after seq>-<ms>.bin` and `fsync`ed;
  2. one batch under writer 0 holding the `gap` record (`cause: 'accepted_truncation'`, `lastGoodSeq`, `discardedBytes`, `discarded: { fromSeq, throughSeq }` when complete batches were listed, `quarantineFile`, `decisionId` `gap_<22 base64url>`, `ts` the gate time, `policyHash` the last recorded) is written **at the cut point** and `fsync`ed;
  3. the file is cut after it, `fsync`ed, and the directory `fsync`ed.
- **`manifest hash <file>`**: a bounded read (an open error: exit 4; not a regular file: exit 3), `parseManifest(bytes, JSON-quoted path)` (19-06's validation and hash), one line: the hash.
- **`manifest check <file> [--json]`**: as `hash`, plus `checkRulebookShape`; text: the hash, `deployment: <id>, generation <n>`, the evidence profile, the tool count by upstream, the rulebook (version, rule count, plan approver role) or `none`, the hook versions or `none`, and a line saying what startup still checks. `--json` **[PUBLIC, STABLE]**: `hash`, `deployment` (`{ id, generation }`), `profile`, `tools` (count), `rulebook` (`{ version, rules }` or null), `hooks`.
- **Terminal safety**: every line printed (stdout and stderr) goes through `forTerminal`, `mcpack-approve`'s function (control, BiDi and invisible characters as `\u{…}`, backslashes kept so printed commands paste), duplicated in `tool.ts` so the bin doesn't load the approver modules. `--json` is ASCII.
- **`docs/journal.md`**: its own sections (19-07 writes the rest): "Recovering a damaged journal" with both options, and "The `mcpack` command" (commands, confirmation, exit codes, escaping, verify's output and `--json` keys, the manifest commands and `check --json`'s keys).

## Tests

`test/cli-mcpack.test.ts`, 112 tests, every run through `cli()`, which fails on any raw control, BiDi or invisible character in stdout or stderr. Journals under `os.tmpdir()`.

- **T-C5** (3): a byte flipped mid-file and a CRLF conversion (sparing the first batch), with 19-04's builders: the refusal from `recover()` names the damage, the list, the digest and both commands; its accept-truncation line, split and run as printed with `--yes`, exits 0, quarantines the exact bytes, and the journal then recovers clean with one gap batch (writer 0 and no `writer` record, the journal's highest writer number still the copies' 1, the gate time, `policyHash` the journal's, the range `afterSeq + 1 … last listed seq`); `verify` prints the same command and digest before, and exits 0 after. One more complete batch appended: exit 1, the journal and quarantine unchanged.
- **accept-truncation** (7): the `fsync` order (quarantine directory, quarantine file, journal after the gap write, journal after the cut, directory); an injected `ftruncate` failure after the gap write leaves a journal the next start refuses with `afterSeq` at the gap's seq (never a clean journal without its gap); `--after-seq 0` (a CRLF-converted first batch, the refusal's command as printed) refused with exit 1 before anything is read, with or without `--yes`, and `verify`'s Option 2 replaced by the new-history advice; a gap naming bytes only (a > 4 MiB garbage tail lists no batch); truncation points inside a batch, past damage, and nothing following; no `policyHash` (exit 3); a missing directory or journal, mode 0755, `fsync`/read/`lstat` faults (exit 4).
- **BIN-1** (9): clean (exact §9 text, exit 0); `--json` keys equal `JOURNAL_VERIFY_JSON_KEYS` **and** the keys of the JSON example under "`journal verify --json`" in `docs/journal.md`; damaged (exact text, exit 3; `--json` damage equals the refusal's damage, digest and list); several writers and an ID-less batch; an incomplete last batch (exit 0, `tail`); empty, no valid batch, a hash switch, 1,002 records, singulars; journal strings with ESC, U+202E and U+200B escaped in text and `\u`-escaped (and recoverable) in JSON, an argument with ESC; a file replaced once (read again, 2 opens) and every time (exit 4); system, unexpected and non-Error failures (exit 4).
- **BIN-2** (5): a valid backup restores over a damaged journal (exact text; the journal is the backup, mode 0600; `journal.damaged-<NOW>` is the old file, same inode; no temp left; recovers clean); a damaged and an empty backup exit 3 with nothing changed; a backup with an incomplete last batch, a clean current journal, no current journal; a stale temp file; a missing directory or backup journal (4), `--from` the journal directory (2), `fsync` failures before and after the copy exists (4; the journal untouched; the next restore replaces the copy left behind).
- **BIN-3** (4, the child-process ones with 30 s): restore and accept-truncation exit 1 with `COPY_RUNNING` while a child process holds the shared presence lock (as a copy does, through `node:sqlite`), nothing changed; once it exits, the same command succeeds; verify runs while it's held; without `--yes` and with no stdin or a non-terminal stdin, both exit 1 before reading anything (not even the lock directory is created); on a terminal, "no", "y" and end-of-input refuse (exit 1, nothing changed) and " yes " goes ahead.
- **BIN-4** (29): 26 usage errors (exit 2, exact messages), including bad `--after-seq` and `--discard-digest` forms; `--version` is `package.json`'s version; `--help`/`-h` anywhere; the exit codes; a failing stderr; the bin shim (imported with a mocked `process.argv`).
- **BIN-5** (2): the CLI's hash equals `assemble`'s `manifest.hash` for the file and for a reformatted copy (compact, keys reversed), each assembled in enforce mode with a production store; invalid (3) and missing (4).
- **BIN-6** (53): every SL-6 content case (39) from `test/manifest.test.ts` (unknown and missing keys at each level, duplicates plain, escaped and in arrays, `__proto__`/`constructor`/`prototype`, deployment IDs, generations, format, profile, hook versions, rulebook type, tools type, names, upstreams, digests, a repeated pin, an array manifest) exits 3 with stderr starting `mcpack: <path> ` and ending with the file; too large, not UTF-8, not JSON, too deep, a directory (3) and a missing file (4); 11 rulebook shape cases with their paths; a valid manifest (exact text; `--json` keys equal `MANIFEST_CHECK_JSON_KEYS` and the documented example's); no rulebook, hooks or tools; an escaped approver role.

## Gates (Node 22.23.3), each plan verify command run whole

| Tree | Verify | Test files | Tests | Statements | oidc package |
|---|---|---|---|---|---|
| Base ba0f383 (19-04's summary) | — | 75 | 3,350 | 99.87% (9,476 / 9,488) | 5 files, 416 tests, 100% |
| Task 1, as committed (`8e5890b`) | Task 1's | 76 | 3,404 | 99.87% (9,839 / 9,851) | 5 files, 416 tests, 100% (unchanged) |
| Task 2 = final (`9bd44db`) | Task 1's and Task 2's | 76 | 3,462 | 99.87% (9,940 / 9,952) | 5 files, 416 tests, 100% (unchanged) |
| After the CTO review (`ed5c2fd`) | Task 1's and Task 2's | 76 | 3,462 | 99.87% (9,941 / 9,953) | 5 files, 416 tests, 100% (unchanged) |
| Merged with 4479c5c, adapted (`a6a23e9`) | Task 1's and Task 2's | 80 | 3,604 | 99.66% (10,908 / 10,945) | 5 files, 416 tests, 100% (unchanged) |

The new statements (`tool.ts`, `manifest/cli.ts`, the shim) are 100% covered; the uncovered statements are the base's. The named file before the merge: T-C5 3, accept-truncation 7, BIN-1 9, BIN-2 5, BIN-3 4, BIN-4 29, BIN-5 2, BIN-6 53 (112); after it, accept-truncation 6 (111).

Two test strings were first committed with a raw U+202E and U+200B (as `4e4a3a2`, with the docs commit `b2c4302` after it), which `check:invisible` refuses. I reset those two unpushed commits (`git reset --soft`), wrote the characters as `\u` escapes, committed them again as `7d13bc3` and `8e5890b`, and reran Task 1's verify on the committed tree. Nothing was pushed. Also on each committed tree: `npm run check:invisible`, `npm run typecheck:test`, `cmp README.md docs/docs.md`, and the privacy check. `npm pack --dry-run` lists `dist/bin/mcpack.js` (663 B), whose first line is `#!/usr/bin/env node`.

**On the merged tree (`a6a23e9`), one chain joined with `&&`, exit 0** (Node 22.23.3, no judged-run marker):
- typecheck, test typecheck, build; `test/cli-mcpack.test.ts` 111 passed;
- `npm run test:coverage`: 80 files, 3,604 tests, 99.66% statements (10,908 / 10,945). The 37 uncovered statements are the merged base's (19-07's own tree: 10,400 / 10,437, 37 uncovered); `tool.ts` and `manifest/cli.ts` are at 100%;
- the oidc package: 5 files, 416 tests, 100% (581 / 581), unchanged;
- the `bin` check and every test ID (T-C5, BIN-1 … BIN-6); `npm run check:invisible` (233 files clean); `cmp README.md docs/docs.md`;
- `npm run test:multi`: 1 file, 5 tests passed;
- `npx tsx test/harness/ph2-timing.ts`: **PASS** (1,000 calls per class, 3 repeats);
- `npx tsx test/harness/latency-v2.ts --gated --quick`: exit 0; a quick run is "not judged (CI unbounded)" by design (gated N=1 half-life 0.443 ms, N=32 25.6 ms; ungated 0.163 ms and 2.124 ms; the judged run is 19-16's, on an idle machine);
- `npx tsx test/harness/rc18-self-check.ts`: 90 passed, 0 failed;
- `npm pack --dry-run` lists `dist/bin/mcpack.js` (663 B); its first line is `#!/usr/bin/env node`.

## Deviations and choices, with the CTO's decisions (review 2026-12-09)

All deviations were accepted. Decisions 1–6 of the review are marked **CTO:** below.

1. **T-C5's "refuses with exit 2"** is exit 1: §9 (signed) makes a digest mismatch "1 Refused", and the plan's own action text says exit 1. The test says why.
2. **`verify --json` has seven keys**, the plan's six plus **`tail`** (an incomplete last batch). `verify` runs while copies write ("reads complete batches only"), so a write in progress must not read as damage: it exits 0, and `tail` reports it. `BIN-1` binds the keys to `docs/journal.md`'s example. **CTO (1): kept**, an additive documented field; exit 0 for an incomplete last batch.
3. **`verify --checkpoints <file>` (in §9's table) is not implemented.** The `checkpoints.jsonl` format and the `Checkpoint` compare are 19-09's and 19-13's and don't exist yet; no later plan has `src/bin/mcpack.ts` or `src/journal/tool.ts` in its files. Today the flag is a usage error. **CTO (2): moves to 19-13**, whose plan gains the bin files (carry item).
4. **`manifest check`'s rulebook checks are structural, written in `src/manifest/cli.ts`** (only known keys; version 1; every `tools` key a pinned tool, not an `Object.prototype` name, with an object value; `planApproverRole` a non-empty string; the types of `planCaps`, `rollingCaps`, `admission`), in `normaliseRulebook`'s words and paths. `normaliseRulebook` itself needs every tool's input schema and the role config, which a manifest doesn't hold (a role name is refused when the roles are unknown). The alternative, a shape-only mode in `src/rulebook/validate.ts`, needs that file. **CTO (5): accepted**; `docs/journal.md` says `check` is structural and the full validation happens at startup.
5. **BIN-6 and a missing manifest:** every SL-6 content case exits 3 with its path; a missing or unreadable file exits 4 (§9's I/O code), a directory 3.
6. **The gap record is written before the cut**, not after (19-04's carry said cut, then append). Writing it at the cut point first means an interruption leaves a journal the next start refuses again, never one that verifies clean without its gap: 19-04's deviation 13 window, closed for accepted truncations. 19-07 may want the same for the torn-tail gap.
7. **`--after-seq 0`** (offered by the startup refusal when the first batch is damaged, as by a CRLF conversion). First built as "quarantine everything, leave an empty journal, no gap record". **CTO (3): changed** to a refusal (exit 1, `NOTHING_TO_KEEP`): "--after-seq 0 keeps nothing: when the journal's first batch is damaged, nothing valid remains to keep. Restore a backup with mcpack journal restore, or stop every copy and move the journal directory away to start a new history; nothing was changed". It is checked before anything is read. `verify` replaces Option 2 with the same advice. Since the merge, the startup refusal does too (the evidence-shape fix), and both leave out the truncation's list there.
8. **The offline batch's writer number.** First built as `maxWriter + 1` with no `writer` record. **CTO (4): changed** to the reserved **writer 0** (`OFFLINE_WRITER`) **[DOCUMENTED]**, with no `writer` record, for every offline operator tool (19-14's `clock-reset` too). Checked without touching them: 19-04's `format.ts` and `chain.ts` accept writer 0 without a `writer` record (`decodeHeader` reads any unsigned 32-bit writer, `encodeBatch` allows 0, and the chain never ties a header's writer to a `writer` record; it only tracks `maxWriter`, which writer 0 never raises). T-C5 proves it end to end.
9. **The gap's `policyHash`** is the last one an evidence record before the cut carries. **Observation:** `format.ts`'s evidence shape check didn't require §3.1's common fields (`policyHash`, `ts`, `decisionId`). **CTO (6): routed** to a separate fix, merged in 4479c5c; with it every evidence record carries one, so the exit-3 guard for a missing one was removed after the merge.
10. **Nothing after `--after-seq`** refuses (exit 1). §11.1's "behind the checkpoint store" refusal points at accept-truncation, but the offline tool can't know the store's range; 19-13 decides what the command does there (carry).
11. **Truncation-point errors exit 1** (refused, nothing changed), including "damaged before `--after-seq`" (arguably 3): the given values don't describe this journal, as with a digest mismatch.
12. **Restore order:** copy, verify the copy, hard-link the old journal as `journal.damaged-<ms>`, rename the copy over `journal`, so a `journal` always exists and a crash never leaves a partial one (§9 says "moves the current one …, copies the backup in"). It adds a transient **`journal.restore.tmp`** to §1's layout (documented). Restore also refuses an empty backup (3) and `--from` equal to the journal directory (2), and prints the current journal's state (so restoring over a clean journal is visible).
13. **Confirmation:** without `--yes` and no terminal, both refuse before reading anything; on a terminal the plan is printed (stdout), the prompt goes to stderr, and only "yes" (trimmed) goes ahead.
14. **The writing commands run `prepareJournalDir`** (exit 4 for another user's or a non-0700 directory, which also stops a root-run tool from leaving root-owned files), and never create the journal directory.
15. **Output details:** counts use thousands separators, as §9's example (`18,224 records`), bytes too; §9's example's trailing `exit 0` is read as an annotation, not output; a relative `<dir>` is resolved against the working directory.
16. **Node 22's `ExperimentalWarning`** for SQLite appears on stderr for restore and accept-truncation (board item 7, accepted); documented. The shebang must stay `#!/usr/bin/env node`, so no flag can silence it.
17. **No ADR was edited** (D-19-37).

## ADR change-log items (D-19-37)

Numbering continues from 19-04's 37–43; plans merging in parallel may collide, so renumber at the phase gate.

- **44. ADR-001 §4.5 "Phase 19 fixes the command names":** `mcpack journal verify <dir> [--json]`, `mcpack journal restore <dir> --from <backup dir> [--yes]`, `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest> [--yes]` (the ADR's examples used `--journal <dir>`); exit codes 0–4 as §9; the writing commands refuse while any copy holds the presence lock and need `--yes` or a terminal's "yes".
- **45. ADR-001 §4.5 accepting a truncation:** the gap record (`accepted_truncation`, `lastGoodSeq`, `discardedBytes`, `discarded`, `quarantineFile`) is written at the cut point and `fsync`ed before the file is cut; its batch carries writer 0 (item 49), the gate time, and the last recorded `policyHash`. `--after-seq 0` is refused: when the first batch is damaged, a truncation keeps nothing, and the options are a backup or a new history.
- **46. ADR-001 §4.5 restoring a backup:** the backup's journal is copied and the copy verified before anything changes; the old journal is kept by a hard link and the copy renamed over it; `journal.restore.tmp` joins §1's layout as a transient file (a documented addition, CTO).
- **47. 19-FORMAT-DRAFT §9 `journal verify`:** the `--json` shape (seven keys, `tail` added, an additive documented field); an incomplete last batch is not damage (exit 0); the file identity is compared around the read and the read repeated up to 3 times; for first-batch damage, Option 2 is a new history; `--checkpoints` moves to 19-13.
- **48. 19-FORMAT-DRAFT §9 `manifest check`:** the offline rulebook checks are the structural ones of deviation 4, and the full validation happens at startup; the `--json` shape (`hash`, `deployment`, `profile`, `tools`, `rulebook`, `hooks`).
- **49. 19-FORMAT-DRAFT §2.1 `writer` (ADR-001 §4.4, §4.7 item 10), [DOCUMENTED] addition:** writer number 0 is reserved for offline operator tools (`accept-truncation`, `clock-reset`); their batches carry it with no `writer` record. Copies number themselves from 1, so a batch under writer 0 is never a copy's.

## Carry items

- **19-07:** merged; `docs/journal.md` was resolved as planned. Writer 0 is now refused in a `writer` record (the evidence-shape fix), so no copy can take it. Still open: consider writing the torn-tail gap at the cut point before truncating (deviation 6).
- **19-14 (clock-reset):** use `withCopiesStopped`, `readChain` and `appendOfflineBatch` (it replaces everything after `at`: quarantine a torn tail first, or refuse). Its batch carries **writer 0** (`OFFLINE_WRITER`) with no `writer` record, as accept-truncation's does. Add the command to `COMMANDS`, `MCPACK_USAGE` and the docs' table.
- **19-13:** `verify --checkpoints <file>` (CTO decision 2: the CTO adds `src/bin/mcpack.ts` and `src/journal/tool.ts` to 19-13's plan); add the flag to `OPTIONS` and `journal verify`'s options, compare with the local `checkpoints.jsonl`, and extend `JournalVerifyJson` additively. Also what accept-truncation does for the "behind the checkpoint store" refusal (deviation 10).
- **19-18 (or whoever owns the files):**
  - `docs/manifest.md` (19-06 carry): remove the "Status" note and the "Getting the hash" interim section now that `mcpack manifest hash` ships, and point to the command reference in `docs/journal.md`; add `docs/manifest.md` (and `docs/journal.md`, if 19-07 hasn't) to the `mkdocs.yml` nav. Neither file is in this plan.
  - CHANGELOG and README: the new `mcpack` bin.
- **19-04's evidence shape check and the first-batch refusal:** done by the evidence-shape fix, merged in 4479c5c.
