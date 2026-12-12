---
phase: 20-adapter-conformance-and-e2e-example
plan: 12b
status: complete
board_checkpoint: not triggered (the key file's shape, key IDs, mode, output and exit codes of §5.3, and readFileSinkRecords' signature and rules of §5.4, built as signed; no runtime dependency)
---
# 20-12b Summary: `mcpack keys init`, `readFileSinkRecords` and §3.5's sink script (Q3 C and E; contracts draft §5.3, §5.4, §3.5)

An operator makes a deployment's key file with one command, `mcpack keys init <file>`, and reads a file sink's records back with one call, `readFileSinkRecords(dir)`, in the order `verifyEvidenceChain` takes them. §3.5's sink script runs as signed from a plain `node` process against the built package: it exits 1, with S3 alone not checked and every other check passing. MCPack's own conformance test runs it where `check-engine.mjs` runs.

**Commits** (`plan/20-12b-sink-script`, rebased on `feat/20-conformance-e2e` at `47d71a1`):
- `4b6a01e` test(20-12b): keys init's file starts a deployment; the reader drops a torn last line and rejects a torn middle line (fails);
- `f09ee11` feat(20-12b): mcpack keys init, a key file without hand-written JSON (Task 1, §5.3);
- `addbc85` feat(20-12b): readFileSinkRecords, and §3.5's sink script (Task 2, §5.4, §3.5);
- this summary.

## Task 1: `mcpack keys init <file> [--json]` (`src/keys/init.ts`, `src/journal/tool.ts`)

**The file.** The five purposes in `KEY_PURPOSES` order, each `{ "active": { "id", "key" }, "retired": [] }`, with key IDs `r1`, `s1`, `c1`, `w1`, `p1` (`INITIAL_KEY_IDS`) and 32 bytes from `randomBytes` as base64url (43 characters). One purpose per line, as 19-FORMAT-DRAFT §4 shows the file. `fileKeyProvider` loads it unchanged.

**Writing it.** `open` with `O_CREAT | O_EXCL | O_WRONLY` and mode 0600, `fchmod` 0600 on the open handle, `writeFile`, `fsync`, close, then `fsync` the directory. `O_EXCL` also refuses a symbolic link at the path, dangling or not, so nothing is written through one. The parent directory is never created. If any step after the create fails (the `fchmod`, the write, the `fsync`, the close or the directory `fsync`), the file this run created is removed, so the operator can run the command again; its keys were never shown. A directory `fsync` refused with `EINVAL` (a filesystem that can't) is skipped, as the file sink skips it.

**Output** (key IDs only; a test checks each of the five keys against both streams):
- plain: `wrote <absolute file> (mode 600): request r1, requestState s1, content c1, webhook w1, principal p1`;
- `--json`: `{ "file", "keyIds": { "request": "r1", … } }`, through `asciiJson` (the keys of `docs/journal.md`'s example, checked).

| Exit | When | Message (after `mcpack: `) |
|---|---|---|
| 0 | Written | (stdout above) |
| 1 | Anything at the path: a file, a directory or a symbolic link (`EEXIST`) | `"<file>" already exists, and keys init never overwrites a file: nothing was changed` |
| 1 | Windows | `keys init is POSIX only, like fileKeyProvider, which reads the file it writes: on Windows supply keys as config fields or through a KeyProvider` |
| 2 | Usage | `keys needs a command: init`; `unknown command "keys make"; keys' command is init`; `keys init takes one key file`; `the key file must not be empty`; `--yes does not apply to keys init`; … |
| 4 | Missing directory (`ENOENT`) | `there is no directory "<dir>" for the key file: create it first; nothing was written` |
| 4 | Other create errors | `the key file "<file>" could not be created (<code>): nothing was written` |
| 4 | A step after the create | `the key file "<file>" could not be written (<code>), so it was removed: no key file was made`, or `…, and it could not be removed: remove it before running keys init again` |

Usage errors are checked before the platform, so a usage error on Windows is still 2. The platform is injected through `McpackCliIo.platform` (`@internal`, default `process.platform`), as `mcpack-approve` injects its environment.

**Parser.** `keys init` is a `CommandSpec` with operand `'key file'` and option `json`; `GROUPS` gains `keys` (`init`). Nothing else in 20-12a's parser changed. The two group-level usage texts now list it: `a command is needed: …; manifest hash, check or pins; keys init` and `unknown command "…"; the commands are journal, manifest and keys` (CHANGELOG notes both). `MCPACK_USAGE` gains the command, `--json`'s list and the exit-status cases.

**Tests.**
- `test/keys.test.ts`, KI-1 to KI-7:
  - KI-1: the file `keys init` writes loads through `fileKeyProvider` (the five IDs, 32-byte keys) and starts a durable deployment (rulebook, manifest, journal); its evidence verifies under `c1`/`p1`;
  - KI-2: the shape, purposes in order, base64url of 32 bytes, one purpose per line; two runs share none of their ten keys;
  - KI-3: mode 0600, a regular file of this user's, under umask 000, 077 and 0277 (a mutation without the `fchmod` fails it with 0400);
  - KI-4: never overwrites: the same path twice is refused with the bytes unchanged; a symbolic link (to the key file, or dangling) and a directory are refused, and nothing is written through the link;
  - KI-5: a missing directory (exit 4, nothing created); a path through a file (`ENOTDIR`);
  - KI-6: Windows refused, nothing written;
  - KI-7: through an I/O seam, each step after the create failing (`chmod`, `writeFile`, `sync`, `close`, the directory's `sync`) removes the file and closes every handle; the next run succeeds; `EINVAL` on the directory is skipped; an unlink that fails says to remove the file; an error without a code is named by its kind.
- `test/cli-mcpack.test.ts`: BIN-4 gains the `keys` usage cases and lists `keys init` in `--help`; BIN-9 (5 tests) checks the plain and `--json` output, no key on either stream, exit 1 for an existing file (bytes unchanged, also with `--json`), exit 4 for a missing directory and exit 1 on `win32`.

## Task 2: `readFileSinkRecords` and §3.5's script

**`readFileSinkRecords(dir, options?)`** (`src/evidence/file-sink-reader.ts`, exported from `src/index.ts`), as §5.4 signs it:
- every `evidence-<16 digits>.jsonl` in `dir` (the sink's own pattern, `EVIDENCE_FILE`, now exported from `file-sink.ts`: the only change there), in name order, one parsed record per line; other files (`checkpoints.jsonl`, other digit counts, other names) are never read;
- only the newest file's final line without `\n` is dropped, even when it is a whole object (the sink would cut it at its next open);
- any other line that isn't a JSON object rejects: `MCPack: line <n> of the evidence file "<path>" isn't a JSON object.` No `cause` is kept for it, since the parser's message can quote the line;
- a missing `dir`: `MCPack: the evidence directory "<dir>" doesn't exist.`; another `readdir` error: `… can't be read (<code>).`; a file that can't be read: `MCPack: the evidence file "<path>" can't be read (<code>).` These keep the system error as `cause`;
- no evidence files: `[]`;
- `afterEvidenceSeq`: a safe integer from 0, else `TypeError` `MCPack: readFileSinkRecords' afterEvidenceSeq must be a whole number from 0, but it is <kind and value>.`; records whose `evidenceSeq` is a number at or below it are dropped; records without a numeric one are kept;
- the result is a frozen array of the parsed records.

**§3.5's script** (`test/fixtures/conformance/check-sink.mjs`): the signed text, word for word, with a comment header. `test/conformance.test.ts` replaces 20-09b's `it.todo` (`TODO(20-12b)`) with the real test. It runs the script with `process.execPath` (no Vitest environment, no `NODE_OPTIONS`) against the built package, with `TMPDIR` set to a directory the test removes, since the script makes its storage under `os.tmpdir()`. It asserts:
- exit 1 and nothing on stderr;
- `file: not ok (evidence_sink; conformance suite 1, adr004-v1)`;
- `NOT CHECKED S3 …: not run: options.fault was not given`, then `PASS` for I1 to I5, O1 to O3, S1, S2, B1 and B2, in that order.

It fails with "run npm run build first" when `dist/evidence/file-sink-reader.js` is missing or older than its source, as `builtConformance` does for `dist/conformance/`.

**Tests** (`test/evidence-sink.test.ts`, FR-1 to FR-7):
- FR-1: the newest file's torn last line is dropped (the sink writing three records over two files);
- FR-2: a torn line in the middle rejects by file and line, with a sentinel absent from the message and the stack;
- FR-3: a served deployment's records, through more than two files, read back equal to the files and pass `verifyEvidenceChain`; from `afterEvidenceSeq: 5` the rest verify with `after`; the public export is the module's;
- FR-4: name order (files created newest first), CRLF lines, an older file's unended whole last line kept, the newest's dropped, an older file torn at its end rejected (line 3);
- FR-5: nine kinds of bad line (array, string, number, `null`, empty, not JSON, two values, a BOM, bytes that aren't UTF-8), each in the newest and in an older file: rejected by line, no sentinel, no `cause`;
- FR-6: missing directory, a file as `dir` (`ENOTDIR`), empty directory, ignored names, an evidence name that is a directory (`EISDIR`);
- FR-7: `afterEvidenceSeq` 0, absent, 2 and 100; `-1`, `1.5`, `'3'`, `NaN`, `Infinity`, `2**53` and `null` refused; bad `options` and `dir` refused.

## Gates

Node 22.23.3, WSL 2, 2026-12-11, one chain at `addbc85` on `47d71a1` (8 cores shared with other plans; load average 0.7 at the start, 4.0 at the end).

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 1 verify (`test/keys.test.ts test/cli-mcpack.test.ts test/startup-keys.test.ts`) | Exit 0: 3 files, 232 tests |
| Task 2 verify (`test/evidence-sink.test.ts test/conformance.test.ts test/conformance-sink.test.ts`, with `test/keys.test.ts` and `test/cli-mcpack.test.ts`) | Exit 0: 5 files, 323 tests |
| `npm run test:coverage` | Exit 0: 104 files, 4,844 tests; statements 99.45% (floor 99%), branches 97.99%, functions 98.8%, lines 99.76%. `src/journal/tool.ts` and `src/evidence/file-sink.ts` 100% statements; `src/keys/init.ts` 98.07% (line 68); `src/evidence/file-sink-reader.ts` 97.82% (line 44) |
| `npm run test:multi` (after the build; this plan touches the file sink) | Exit 0: 19 files, 67 passed, 1 skipped |
| `npm run check:invisible` | Exit 0: 632 files clean |
| Private terms (`grep -c -i -f`) on all 13 files in the diff | 0 hits each |
| The built bin, by hand (umask 077) | `keys init`: exit 0, mode 600; again: exit 1; a missing directory: exit 4 |
| `node test/fixtures/conformance/check-sink.mjs` (built package) | Exit 1: S3 `NOT CHECKED`, the other 12 checks `PASS`, nothing on stderr |

Latency was not run locally (engineer rules); nothing on the call path changed.

## Deviations

1. **The script's test is in `test/conformance.test.ts`, not `test/conformance-sink.test.ts`.** The plan named the latter. Draft §3.5 (binding) says "the same file", `test/conformance.test.ts`, also runs the plain `node` script, 20-09b left the `it.todo` there, and the CTO's brief said to replace it. `test/conformance-sink.test.ts` (20-09a's) is unchanged.
2. **Beyond the signed text, in `keys init`:**
   - a file this run created but couldn't finish is removed;
   - `EINVAL` from the directory `fsync` is skipped;
   - the printed `file` is the resolved absolute path;
   - usage errors come before the Windows refusal.
   §5.3 says none of these either way.
3. **Beyond the signed text, in the reader:**
   - an empty line, bytes that aren't UTF-8, and a BOM are "not a JSON object" (rejected);
   - `dir` and the `options` object are validated (`TypeError`);
   - the result is frozen.
   An older file's last line without `\n` that parses as a JSON object is kept, by the draft's letter (only the newest file's is dropped; only non-objects are rejected). The plan's "a torn last line of an older file rejects" holds for a torn line, which never parses (FR-4).
4. **`McpackCliIo.platform`** (`@internal`, optional) is new, for the Windows test.
5. **The group-level usage texts changed** (they list `keys`). They are output text ([DOCUMENTED]); the CHANGELOG says so, and BIN-4's expectations were updated.
6. **The failing-first commit holds both tasks' tests**, so `typecheck:test` failed between `f09ee11` and `addbc85` (only on the not-yet-exported `readFileSinkRecords`).
7. **KI-1 awaits `destroy()`**, after the rebase on 20-11a.

## For the CTO

- **Rebase:** once, on `47d71a1` (20-11a), mid-Task 1; clean. My CHANGELOG bullets come after 20-11a's and 20-09b's, at the end of the Phase 20 notes.
- **Coverage gaps, both defensive:** `file-sink-reader.ts` line 44 (`codeOf` for an error without a system code; `readdir` and `readFile` always give one) and `init.ts` line 68 (the default `unlink`, reached only when a real write fails after the create; KI-7 covers it through the seam).
- **20-13a** can use both: `mcpack keys init` for the example's key file, `readFileSinkRecords` plus `verifyEvidenceChain` to show the evidence.
