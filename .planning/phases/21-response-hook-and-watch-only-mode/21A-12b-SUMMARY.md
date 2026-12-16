---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-12b
requirements: R-34, FU-14 (the socket half), draft 1.4 ("Each path", last sentence; A-33), 1.9 (the socket rules; A-14), B-21A-16, B-21A-36, T-J5
status: complete (awaiting CTO review)
---

# 21A-12b Summary: the files MCPack opens itself, the file sink and the approver socket's directory

Branch `plan/21a-12b-own-reads`, from `0961ba1`. Not pushed. **The board checkpoint did not fire.** The sink's startup check adds nothing to a later open failure: that write rejects with the refusal and the drain retries it, as for any sink failure (D9 follows if it lasts). Refusing the temporary-directory socket needed no option.

## Commits

| Commit | What |
|---|---|
| `6590a5b` | `readCheckedFile` (the key provider's `lstat`, `O_NOFOLLOW` open and descriptor `fstat`, as one helper in `src/keys/file-provider.ts`); the manifest in enforce mode reads through it; test manifests that enforce are written private |
| `0ecab37` | the sink's directory and file checks (startup and every open); the socket's fallback refusal and `socketPath` directory check; CHANGELOG |
| `fb4922e` | `test/approver-socket-enforce.test.ts` |
| `530f580` | the two long-journal-path multi-process tests run as watch copies |
| (this file) | docs summary |

## Decisions (each on the draft)

1. **Manifest (draft 1.4 "Each path").** `loadManifest(file, { enforce })` and `sealManifest(config, { enforce })`; `assemble` passes `mode === 'enforce'`. A link or another user's file is `owner`, group or other bits `mode`: `MCPack: the manifest file fails the enforce check <owner|mode>: <detail>.`, the detail being 12a's own text (1.6). A directory is still "isn't a regular file", a missing file "can't be read (ENOENT)". Watch is unchanged. The key file's messages and behaviour are unchanged (its tests pass unmodified); the helper reads synchronously.
2. **Sink (A-33).** `fileSinkStartupCheck(sink)` (internal, a `WeakMap` like the reopen) runs in `openJournal` right after the sink is built, before its checkpoint store is read and before the drain exists, in both modes, for a sink given as `config.evidence.sink`: directory by `lstat` then `fstat` on an `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` descriptor, then the newest evidence file and `checkpoints.jsonl`. A missing directory or file passes (the sink makes it, 0700 and 0600). Every open of a file the sink reads or appends to (`prepare`, new files, the checkpoint tail, its torn cut, its append) goes through `openChecked`: `O_NOFOLLOW` (a 4th, optional `noFollow` argument of `FileSinkIo.open`, so string flags and the existing seams stay) then `fstat`. `sinkRefusal` text: `MCPack: the evidence file sink's <directory|file> <path> <reason>; see docs/evidence.md.` with the key file's reasons (symlink, not a regular file / directory, group or other access with the mode, another owner). The default sink (under the journal) is not startup-checked: 12a's private set judges it in enforce mode. In enforce mode a given sink's directory was already in the private set (12a); nothing added there.
3. **Socket.** `APPROVER_SOCKET_UNDER_TMPDIR` is the draft's text, thrown by `createApproverListener` when an enforce copy with a journal has no `socketPath` and `journalSocketPath(journal.dir)` is over 103 bytes. A given absolute `socketPath`'s directory is judged by `src/enforce/socket.ts` (`judgeSocketDirectory`): 12a's `judgePaths` with the directory as a private leaf (may be missing: its parent is judged), `owner` first, then `mode`, rendered with `ownerDetail` and `modeDetail`, in CTO decision (c)'s text. It runs before anything listens, through the seam the gate was assembled with (`rememberEnforceSeam`, so `serve.ts` names the seam on no new line: EN-9f allows four). Watch and loopback TCP: untouched. A relative or non-string `socketPath` is the listener's own refusal.

## Files outside `files_modified`, and why

- `src/enforce/socket.ts` (new): the walk of the socket's directory; it needs `owner.ts` and `mode.ts`, which import `paths.ts`, so it can't live there.
- Test support and migration, forced by the new checks (an enforcing start reads real files): `test/support/enforce.ts` (`enforcing()` makes a test's manifest private, and honours a seam the test gives), `test/support/copy-runner.ts`, `test/support/journal-process.ts`, `test/multi-copy/{d9-faults,destroy,evidence-review}.multi.ts` (manifests written 0600), `test/enforce-accounts.test.ts`, `test/fingerprint.test.ts` (same), `test/evidence-sink.test.ts`, `test/evidence-sink-torn-tail.test.ts`, `test/checkpoints.test.ts` (seeded sink files written 0600), `test/multi-copy/approver-duty.multi.ts` (the two tests whose journal path is over 103 bytes run as watch copies: an enforce copy now refuses that fallback).
- `test/approver-socket-enforce.test.ts` (new): the socket tests; building a deployment with a journal and the approver API in the plan's named files was heavier than a new file.
- `CHANGELOG.md`: one entry under "### Phase 21 (in progress)".

## New tests fail at `0961ba1`

22 new tests fail with `src/` restored to `0961ba1`: manifest 2, `enforce-paths` 4, `evidence-sink` 8, `approver-socket-enforce` 8 (the file can't load). The rest of the 28 new ones (watch and default behaviour) pass either way, as they should.

## Concerns for the CTO

1. **The no-journal approver default is still `<tmpdir>/mcpack-<uid>/approver.sock`.** The draft names only the journal's fallback, so an enforce copy with no journal (no rulebook, no risk engine) still listens there. Say if that should refuse too.
2. **A sink file replaced while held open** stays Phase 22's (the draft's R4). Not touched.
3. **Existing sink directories** with group or other access now refuse startup. CHANGELOG says `chmod 600` and `chmod 700`.
4. The helper opens the key file synchronously (`readFileSync` in an async `load`); once, at startup.

## CTO follow-up

An enforce copy now refuses any approver socket under the temporary directory, the no-journal default included, in the one place that decides the path (`createApproverListener`), with the fallback's text; watch and loopback TCP are unchanged. Concern 1 is closed.

## Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 823 files clean |
| `npm run test:coverage` | 126 files, 6,205 tests passed; statements 99.39% |
| `npm run test:multi` | 23 files, 87 passed, 1 skipped (the existing environment skip) |
| `npm run example:e2e` | all 30 checks in 1.6 s |
| `rc18-self-check` / `rc19-self-check` | 90 passed / 83 passed, 0 failed |
| Private terms (`grep -c -i -f`) | 0 in every changed file |
