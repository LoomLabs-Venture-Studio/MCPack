---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-02
requirements: B-21A-5 (journal half), A-26 (format 2), §4 "Journal format 2"
status: complete (awaiting CTO review)
---

# 21A-02 Summary: journal format 2 and the newer-format refusal

Branch `plan/21a-02-journal-format-2`, from `feat/21a-enforce-watch-meta` (`efb445f`). Not pushed.

## Commits

| Commit | What |
|---|---|
| `75a253a` | feat(21A-02): format 2 written, 1 and 2 read, a newer format refused at startup and in the locked catch-up (Task 1) |
| `5b2f210` | feat(21A-02): `journal verify`, `accept-truncation`, `clock-reset`, `restore`, the switch's setting read and the kept-file check refuse a newer format (Task 2, source and in-process tests) |
| `af5fa3f` | test(21A-02): the Phase 20 build helper, the multi-copy scenarios, `journal-multi`'s checkout depth, the changelog line (Task 2, the rest) |
| (this file) | docs(21A-02): summary |

## 1. What changed and why

**Format 2 (`src/journal/format.ts`).** `FORMAT_VERSION` is 2 and is what `encodeBatch` writes, so the writer, the offline tools' batches and compaction's snapshot all write it (all three go through `encodeBatch`; nothing else was touched). New `READ_FORMATS = [1, 2]`; `decodeHeader` accepts those and returns `problem: 'format'` for anything else (0 included). Magic, layout and checksums are unchanged (§4).

**A newer format (`src/journal/recover.ts`).** A header above 2 (valid header checksum, so it was written so) is neither a torn tail nor damage:
- `recover` throws the new `JournalNewerFormatError` (`code` `MCPACK_JOURNAL_NEWER_FORMAT`, `format`, `offset`), whose message is exactly the §4 text from `newerFormatMessage(format)`. Not a `JournalDamagedError`; no discard list, no digest, nothing quarantined or truncated, the file untouched.
- `inspectJournal` returns the report with `damage.kind` `'newer_format'` (new `DamageKind`), `damage.description` and `message` the same text, and `discard`, `discardDigest` null. `damage` is deliberately non-null: every caller that only asks "did it verify" (`restore`, `clock-reset`, `checkBeforeJournal`, `verifyJournal`, the checkpoint compare) refuses by default. Callers that print the damage text got their own newer-format branch.

**The locked catch-up (`catch-up.ts`, `file-store.ts`).** `asCatchUpError` maps the new error to `CatchUpError('JOURNAL_NEWER_FORMAT', <text>)`; `catchUpFailure` keeps that code (`CatchUpFailureCode` gains `JOURNAL_NEWER_FORMAT`), so the copy enters the failed state as for damage, and a gated call gets D9's `journal.failed`. The unlocked reads (`readComplete`) are unchanged: a comment at the silent stop names Phase 22 as the owner of refusing there.

**The tool (`tool.ts`).** One helper, `refuseNewer`, writes the startup text to stderr as it stands (no `mcpack:` prefix, so the text is identical everywhere):
- `journal verify`: exit 3. Text mode: the summary line on stdout, the refusal on stderr in place of the damage, discard and option lines, no digest, no `accept-truncation` command. `--json`: the documented keys unchanged; `damage` is `{ offset, kind: 'newer_format', batch: null, afterSeq, description: <text> }`, with no `discard` and no `discardDigest`.
- `journal accept-truncation`: exit 1, nothing written. It reads the whole file through `inspectJournal` first, before the digest comparison: `discardListAfter` can't decode a newer batch, so it lists nothing for it and a truncation after the last verified batch would otherwise be offered with a valid digest and cut it.
- `journal clock-reset`: exit 1, nothing written. It checks `report.damage !== null` first, which a newer format now satisfies, so without its own branch it would have printed the damaged-journal text with exit 3; the plan asked for exit 1 and the startup text.
- `journal restore`: a newer-format backup refuses with exit 1; the plan's `stateText` words a newer-format journal in place.
- `readJournalSetting` (`switch.ts`) throws the text instead of reading the setting of the batches before it; `checkBeforeJournal` (`compaction.ts`) throws it for a kept file that holds a newer batch.

**CI and test helpers.**
- `test/support/prior-build.ts`: `priorBuildDist()` extracts a58cc87 with `git archive` into `<tmp>/mcpack-prior-build-<full hash>/`, links this checkout's `node_modules`, builds with this checkout's `tsc`, writes a `complete` marker, and renames the finished directory into place (a second process uses the first's build). It returns the `dist/` URL (trailing slash). Commit missing: `null` locally (tests `ctx.skip()`), a thrown error naming `fetch-depth: 0` when `CI` is set (not `''` or `false`).
- `copy-runner.ts`: `StartOptions.dist`, passed as an extra argument the child prefers to `cfg.dist`. `journal-process.ts`: `start({ dist })`. The child script is unchanged otherwise: it sends no `mode` (it doesn't exist before 21A-09a), so the same configuration runs on a58cc87. 21A-09a must keep that for the prior-build child.
- `.github/workflows/ci.yml`: `fetch-depth: 0` on `journal-multi`'s checkout only.

## 2. Decisions

- **`damage` set for a newer format in `JournalReport`** (rather than a separate field): see above. Rests on §4 "everywhere the journal is opened".
- **The JSON shape for a newer format.** The plan says the text goes "under the field that carries the damage text today" and that there are "no `damage`, `discard` or `discardDigest` fields". Both can't hold literally (the damage text lives in `damage.description`). I kept the documented key `damage` (keys are pinned by `JOURNAL_VERIFY_JSON_KEYS` and `docs/journal.md`) and left out the `discard` and `discardDigest` members. **CTO, 2026-12-16: the plan's two conditions conflict; the documented `damage` key is kept.**
- **Exit codes.** `verify`: 3 (`MCPACK_EXIT.invalid`, what damage gets). `accept-truncation`, `restore`, `clock-reset`: 1 (`MCPACK_EXIT.refused`).
- **Extra `format 0` case.** Format 0 stays damage (only `> FORMAT_VERSION` is "newer").

- **A newer batch behind damage or a torn batch (CTO, 2026-12-16, deviation from the plan).** `judgeTail` now scans every header at or after the first invalid batch (`newerFormatFrom`); a header with a valid checksum and a format above `READ_FORMATS` makes the verdict the newer-format refusal, so startup, `verify` and `accept-truncation` refuse and offer no truncation. A header with a broken checksum stays damage or torn. Tests in `journal-recovery.test.ts` (damage, torn, broken-checksum cases) and `cli-mcpack.test.ts`.

## 3. Tests

New or changed (each new test failed on the base, `efb445f`'s `src/`; shown with `git checkout efb445f -- src`: 16 in-process tests failed, and 4 of the 6 multi tests):
- `test/journal-format.test.ts`: every batch format 2 and the layout unchanged; formats 1 and 2 decode; 0 and 3+ refused with fields as written. The old "format 2 is refused" assertion became 3.
- `test/journal-recovery.test.ts`: a Phase 20 (format 1) journal read, appended to in format 2, verified over both; format 3 after format-2 batches, and as the first batch, and numbers 4 and 9: startup refuses with the exact text, file bytes, mtime and directory unchanged, no truncation words; `inspectJournal` without discard or digest; a torn header naming format 3 is still a torn tail; format 0 is damage; the discard-list gap the tools guard against.
- `test/catch-up.test.ts`: every batch the store writes is format 2; a newer batch makes the locked catch-up fail the copy with `JOURNAL_NEWER_FORMAT` and write nothing, a fresh read stops silently (the Phase 22 limit, asserted so it's noticed when Phase 22 changes it), a new copy refuses at startup.
- `test/compaction.test.ts`: a journal of format-1 batches takes format-2 batches, and compaction's snapshot and later batches are all format 2; `checkBeforeJournal` with a newer kept file.
- `test/switch.test.ts`: `readJournalSetting` refuses a newer format.
- `test/cli-mcpack.test.ts`: `verify` (text and `--json`, exit 3, stderr, no offers), `verify` over formats 1 and 2, `accept-truncation` with the digest of the empty list and with others (exit 1, bytes and mtime unchanged, quarantine empty), `clock-reset`, `restore`.
- `test/multi-copy/format2.multi.ts` (6 tests): the helper (missing commit throws under `CI`, null elsewhere; a built dist loads); the old copy refused at startup on a journal whose first batch is format 2 (no truncation offered) and where format 2 follows format 1 (empty discard list); the old copy paused while a 21A copy writes, and while it compacts, then resumed: its call returns an error, the journal is byte-identical, no later batch is its writer's, the upstream sees nothing from it.

`test/compaction.test.ts`, `test/switch.test.ts`, `test/support/journal-process.ts`, `CHANGELOG.md` and `.github/workflows/ci.yml` aren't all in the plan's `files_modified`: the first two hold the compaction and switch tests the plan's "a test per caller" asks for; `journal-process.ts` is in the list; the changelog line is the plan's CHANGELOG rule.

## 4. Figures and gates (Node 22.23.3, in this worktree)

| Gate | Result |
|---|---|
| `npm run build` | clean |
| `npm run typecheck`, `npm run typecheck:test` | clean |
| `npm run test:coverage` | 116 files, **5,282 tests** passed; statements **99.43%** (18,087 of 18,190), branches 97.8%, functions 98.65%, lines 99.79% (floor 99%) |
| `npm run check:invisible` | 751 files clean |
| `npm run test:multi` (after `npm run build`) | 20 files, 73 passed, 1 skipped: T-D1's full-volume case (no loop-mounted ext4 at `/mnt/mcpack-d9`; CI mounts it). Docker and the `fsync` EIO shim cases ran. Run twice, both green |
| Quick latency, gated (`latency-v2.ts --gated --quick`) | exit 0, not judged (quick run). G'p minus B1': N=1 HL 0.766 ms, N=32 HL 68.103 ms; ungated G0' minus B1': N=1 HL -0.286 ms, N=32 HL 0.611 ms. No rerun needed |
| Quick latency, durable (`--durable --quick`) | exit 0, not judged. G0'd minus B1': N=1 17.519 ms, N=32 24.483 ms; Gp'd: N=1 18.379 ms, N=32 35.302 ms (limits 85-104 ms) |
| `journal-soak.ts --quick` | PASS (100,000 calls, 1 compaction, 101.5 MiB largest journal against 132.0) |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| Private-terms grep over every changed file | 0 hits |

Other engineers' plans ran on this machine at the same time; no gate needed a rerun. The prior build (tsc of a58cc87) takes about 20 s once per machine, then is reused.

## 5. Things to look at

1. **The old copy holds the write lock after it fails.** A pre-21A copy that meets a format-2 batch fails closed and keeps the write lock until it exits (Phase 19's rule, T-J1), so a 21A copy's writes wait on it and fail until the old copy is stopped. The multi test kills it before checking that the 21A copy serves again. This is consistent with §4's "stop every older copy first"; the upgrade note in the changelog says so. `docs/journal.md` is 21A-18's and 27c's.
2. **The unlocked-read limit** stays as the draft says (Phase 22); the test asserts it.
3. **`catch-up.ts` coverage** is 94.11% statement for that file (lines 166 and 226, both pre-existing and exercised by the multi suites); the 99% floor is the global figure.
