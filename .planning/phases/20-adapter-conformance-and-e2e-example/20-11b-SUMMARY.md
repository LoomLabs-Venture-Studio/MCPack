---
phase: 20-adapter-conformance-and-e2e-example
plan: 11b
status: complete
board_checkpoint: not triggered (the fixed network message, the close error, the precedence rules and the socket lookup rule were built as signed; construction stays synchronous)
---
# 20-11b Summary: `createApproverClient({ journal })` and `listener.whenActive(signal?)`

Q3's G and H, built from the signed draft §5.5 and §5.6, open item 5 and B-20-13 (D-20-23 (7)). An approver tool in another process can now find the deployment's approver socket from the journal directory alone, and a deployment can wait for its listener without a retry loop.

**Commits** (`plan/20-11b-approver-client`, rebased on `feat/20-conformance-e2e` at `0ef46d0`):
- `7ac03c7` refactor(20-11b): `journalSocketFor` in its own module (`src/approver/socket-lookup.ts`), behaviour unchanged;
- `9b1504a` test(20-11b): the `{ journal }` client and a missing socket as `network`, failing first (Task 1);
- `56c5f44` feat(20-11b): the `{ journal }` option and B-20-13 (Task 1);
- `689257d` test(20-11b): `whenActive`, failing first (Task 2);
- `821b2a2` feat(20-11b): `whenActive`, docs and CHANGELOG (Task 2);
- this summary.

## Task 1: `createApproverClient({ journal })` and the missing socket

- **The option.** `journal?: string` (the draft's comment), in `OPTION_KEYS`. Exactly one of `socketPath`, `url` and `journal`, else `MCPack: createApproverClient needs exactly one of socketPath, url and journal.` A relative or non-string `journal` is `MCPack: the approver client journal must be an absolute path.`; on `win32`, the POSIX-only message. Construction reads nothing (a test checks the lookup isn't called).
- **Finding the socket.** Before each request until found, `journalSocketFor(journal)` (moved to `src/approver/socket-lookup.ts`, so `client.ts` doesn't import the CLI; `cli.ts` imports and re-exports it, so `test/duties.test.ts` is unchanged). A path, once given, is kept for the client's life. One lookup runs at a time: requests that arrive while it runs share it, so a polling tool can't stack full journal reads (T-20-11b-03).
- **`timeoutMs`.** The request's one timer now starts after the token and covers the lookup, the socket check and HTTP. Once it has fired, nothing is sent: the request checks before opening the connection. For `socketPath` this moves the socket check (two `lstat`s) inside the timer; for `url` nothing changes.
- **B-20-13.** In `checkSocket`, an `lstat` of the socket failing with `ENOENT` throws `network` with `MCPack: no approver listener is listening at this socket yet; no token was sent.` A journal that names no socket throws the same. Every other failure stays `unsafe_socket`, including `ENOTDIR` (a new test case) and a failing `lstat` of the directory. `mcpack-approve` prints the new text and still exits 1.

Tests (`test/approval-connector.test.ts`, the journal block skipped on Windows; the lookup is spied on with `vi.mock`, calling through):
- a short journal path finds `<journal>/approver/approver.sock` while the journal's listener record names another socket (so no record was used); three requests, one lookup;
- a long path (over 103 bytes) finds the record's socket; after the journal file is deleted, two more requests still reach it with no further lookup;
- before any listener ran (no journal, then a journal with no record): `network` with the fixed text, nothing sent; the request after the record appears succeeds; three lookups, then none. The short-path variant keeps its path from the first lookup and succeeds once the socket appears;
- a lookup still running at `timeoutMs` (50 ms, held open by the test) is `timeout`; released afterwards, nothing is sent;
- `socketPath` to a missing file, and to a file in a missing directory: `network`; a symlink, another user's socket, a 0755 directory, `ENOTDIR`: `unsafe_socket`;
- `journal` with `socketPath` or `url`, relative, a number, and on `win32`: refused at construction. No message holds the token or a path.

`test/cli-approve.test.ts`: CLI-1's missing socket now expects the new text (exit 1), and `--journal` on a directory whose listener hasn't run gets it too.

## Task 2: `listener.whenActive(signal?)`

- **The type.** `MCPackApproverListener.whenActive(signal?: AbortSignal): Promise<void>` in `src/types.ts`, with the draft's comment and its rules.
- **One implementation** (`activeWaiters` in `src/approver/listener.ts`) for both listeners:
  - at the call: closed rejects with `Error('MCPack: the approver listener closed before this copy listened.')`, then active resolves, then an aborted signal rejects with `signal.reason`; otherwise it waits;
  - after the call the first event decides; settling deletes the waiter and removes the abort listener.
- **Without a journal** the listener is active until `close()`, which rejects later calls.
- **With a journal** the listener wakes its waiters at the end of every `start` and `beat` (the one place `bound` is set) when it is active. Nothing is polled. `close()` sets `closing` and rejects the pending calls at once. A call after a duty loss waits again.
- **`src/serve.ts` is unchanged**: both listeners it returns carry `whenActive`.
- **Docs.** `docs/approvals.md` ("Several copies" and "The approver client") covers `whenActive`, the `journal` option, the missing socket as `network`, and an approver tool in another process. The CHANGELOG has both entries.

Tests (`test/approver-api.test.ts`, skipped on Windows; a duty host the test switches):
- without a journal: resolves at once, also with an aborted signal; after `close()`, rejects with the close error, also with an aborted signal; the same through `servingSurface`'s listener;
- a standby waits; taking the duty binds and resolves it; a duty loss then a new call waits again; the old promise stays resolved;
- holding the duty while a live socket keeps the path: still waiting; the beat that binds wakes it;
- `close()` rejects two pending calls and every later one (a closed listener wins over an already-aborted signal);
- abort before the call and after it (a given reason and the default `AbortError`); activation first, then abort; abort then close; close then abort;
- the abort listener count is 0 after every kind of settling (a wrapped `addEventListener`/`removeEventListener`).

`test/multi-copy/approver-duty.multi.ts` adds one test in real processes, with a long journal path:
- the client made from `journal` alone gets `network` before any copy runs;
- copy A's `whenActive()` resolves;
- copy B's stays pending while the client finds A's socket from the journal record;
- after A closes, B's resolves with `active: true` at the per-deployment path, and the client's kept path reaches B.

## Interpretation, for the CTO

§5.6 orders the close error before an already-aborted signal, and says an active listener resolves at once. It doesn't order active against an already-aborted signal. The code puts the listener's state first, so an active listener resolves even with an aborted signal; the signal only bounds a wait. The type comment, the docs and a test pin this.

## Files outside `files_modified`, and why

- `src/types.ts`: `MCPackApproverListener` is declared there; the plan's Task 2 adds the method to it.
- `test/support/copy-runner.ts`: the child process gains a `whenActive` command (five lines), so the multi-copy test can wait on a standby copy's listener.

## Notes

- **`handle.destroy()` and pending `whenActive()` calls.** The draft says `close()` rejects them, "including through `destroy()`". On this branch `destroy()` doesn't call the listener's `close()`: 20-11a makes it do so. Until then, a standby's pending call stays pending after `destroy()`. `docs/approvals.md` already describes the behaviour with 20-11a merged, which comes first in the outline's order for that file.
- **Windows.** No existing approver test skips on Windows (CI doesn't run there). The new socket blocks use `describe.skipIf(process.platform === 'win32')`; the construction checks (`win32` refusals) run everywhere.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11), after rebasing on `feat/20-conformance-e2e` at `0ef46d0` (20-05a and 20-05b merged; 20-07b not yet):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 1's verify (`approval-connector`, `cli-approve`, `approver-api` tests) | Exit 0. `src/approver/client.ts` and `socket-lookup.ts` at 100% statements |
| `npm run test:coverage` | Exit 0: 99 files, 4,445 tests passed; statements 99.52% (floor 99%), branches 98.04%, functions 98.95%, lines 99.78% |
| `npm run test:multi` (after `npm run build`) | Exit 0: 18 files, 66 passed, 1 skipped |
| `npm run check:invisible` | Exit 0: 605 files clean |
| Private terms (`grep -c -i -f ~/mcpack-local/private-terms.txt`, every file in the diff) | 0 hits in all 12 files |

The latency harness wasn't run (engineer rules); nothing here is on the call path.
