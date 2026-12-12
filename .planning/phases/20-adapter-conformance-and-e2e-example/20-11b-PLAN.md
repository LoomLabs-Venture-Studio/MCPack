---
phase: 20-adapter-conformance-and-e2e-example
plan: 11b
type: execute
wave: 3
depends_on: []
files_modified:
  - src/approver/client.ts
  - src/approver/cli.ts
  - src/approver/socket-lookup.ts
  - src/approver/listener.ts
  - src/serve.ts
  - CHANGELOG.md
  - docs/approvals.md
  - test/approval-connector.test.ts
  - test/approver-api.test.ts
  - test/cli-approve.test.ts
  - test/multi-copy/approver-duty.multi.ts
autonomous: true
board_checkpoint: "Stop if the fixed network message, the close error's text, the precedence rules or the socket lookup rule of draft §5.5–§5.6 can't be built as signed, or if construction of createApproverClient would have to become asynchronous."
requirements:
  - REQ-v2-e2e-example
must_haves:
  truths:
    - "createApproverClient takes exactly one of socketPath, url and journal; journal must be absolute; POSIX only; construction stays synchronous (§5.5; D-20-23 (7))"
    - "With journal, the socket is found before each request by journalSocketFor's rule until found, then kept; the lookup counts against the request's timeoutMs"
    - "A socket that doesn't exist, or a journal that names none, is ApproverClientError 'network' with 'MCPack: no approver listener is listening at this socket yet; no token was sent.', in every mode; every other unsafe case stays 'unsafe_socket' (§5.5; open item 5; B-20-13)"
    - "listener.whenActive(signal?) resolves when active is true; close() rejects pending and later calls with the signed error; an aborted signal rejects with its reason; precedence and cleanup as §5.6 states"
---

<objective>
Q3's G and H, the two things an approver tool in another process needs: finding the socket from the journal, and waiting until a copy listens. Builds the signed draft (f011bf3) §5.5 and §5.6, open item 5 and B-20-13; D-20-23 (7).

The outline's 20-11 is split here and in 20-11a (`destroy()`). This plan is independent of 20-11a: 20-11a only calls the listener's `close()`, and this plan makes `close()` reject pending `whenActive()` calls.
</objective>

<context>
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTRACTS-DRAFT.md (§5.5, §5.6, §10 B-20-13, §11 open item 5)
@.planning/phases/20-adapter-conformance-and-e2e-example/20-CONTEXT.md (Q3; D-20-23 (7))
@.planning/phases/19-sealed-policy-shared-journal-evidence/19-FORMAT-DRAFT.md (§6.4, the socket lookup)

Line references are to `feat/20-conformance-e2e` at 576920b; rebase first.

**Shell rule.** Begin every command with `. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && `. Commit per task as `feat(20-11b): ...` / `test(20-11b): ...`.

**Timeouts.** Only a test whose subject is a timeout gets a short timeout. A test waiting for a standby copy to become active uses a test timeout of at least 30 s (the duty takeover takes up to 15 s of stillness).

**Test first.** Commit failing first: a missing socket reported as `network` (it is `unsafe_socket` on 576920b); `createApproverClient({ journal })` refused as an unknown key on 576920b.

**Latency.** Nothing here is on the call path.

**Merge order.**
- `src/approver/listener.ts`: this plan only, in Phase 20.
- `src/serve.ts`: a small change at most (the listener's `whenActive` for the duty-backed listener). If you touch it, merge after 20-11a, before 20-14a.
</context>

<tasks>

<task type="auto">
  <name>Task 1: createApproverClient({ journal }) and the missing socket</name>
  <files>src/approver/client.ts, src/approver/cli.ts, src/approver/socket-lookup.ts, CHANGELOG.md, test/approval-connector.test.ts, test/cli-approve.test.ts</files>
  <read_first>
    - Draft §5.5, B-20-13, open item 5
    - `src/approver/client.ts:52-70` (options), `:265-290` (`checkSocket`), `:296-330` (construction)
    - `src/approver/cli.ts:440-464` (`journalSocketFor`)
    - `src/approver/listener.ts:156-164` (the long-path rule, which the client must not compute)
  </read_first>
  <action>
    1. Move `journalSocketFor` into `src/approver/socket-lookup.ts`, so `client.ts` doesn't import the CLI module; `cli.ts` imports it from there. Behaviour unchanged.
    2. Add `journal?: string` to `ApproverClientOptions` and `OPTION_KEYS`, with the draft's comment. Exactly one of `socketPath`, `url`, `journal`, else `MCPack: createApproverClient needs exactly one of socketPath, url and journal.`. `journal` must be an absolute path; on Windows the POSIX-only error. Construction does no I/O.
    3. Before each request until found: `journalSocketFor(journal)`. When it gives a path, keep it for the client's life. When it gives none, the request fails `network` with the fixed message and nothing is sent. The lookup's time counts against the request's `timeoutMs`.
    4. In `checkSocket`, an `lstat` of the socket failing with `ENOENT` gives `network` with `MCPack: no approver listener is listening at this socket yet; no token was sent.`, in every mode. Every other failure stays `unsafe_socket`. `mcpack-approve` keeps its exit codes for each error code; update its tests to the new code where they matched `unsafe_socket` for a missing socket.
    5. Update the header comment ("exactly one of `socketPath` and `url`") and the CHANGELOG: B-20-13; the new option (additive).
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npx vitest run test/approval-connector.test.ts test/cli-approve.test.ts test/approver-api.test.ts</automated>
  </verify>
  <acceptance_criteria>
    - Tests:
      - a short journal path finds `<journal>/approver/approver.sock` with no journal read;
      - a long journal path (over 103 bytes) finds the socket the listener duty's record names, read from the journal;
      - before any listener ran, a request fails `network` with the fixed message, sends nothing, and a later request finds the socket once the listener is up;
      - once found, the journal isn't read again (spy on the lookup);
      - `socketPath` to a missing file: `network`; to a symlink or another user's socket: `unsafe_socket`;
      - `journal` with `socketPath`, a relative `journal`, and `journal` on `win32` each throw at construction.
    - No error message holds the token.
  </acceptance_criteria>
  <done>An approver tool can find the socket from the journal alone.</done>
</task>

<task type="auto">
  <name>Task 2: whenActive</name>
  <files>src/approver/listener.ts, src/serve.ts, docs/approvals.md, test/approver-api.test.ts, test/multi-copy/approver-duty.multi.ts</files>
  <read_first>
    - Draft §5.6
    - `src/approver/listener.ts:584-598` (the listener without a journal), `:805-822` (the duty-backed listener; `active` at :817-819)
    - The `MCPackApproverListener` type
  </read_first>
  <action>
    1. Add `whenActive(signal?: AbortSignal): Promise<void>` to `MCPackApproverListener` and both listeners, with the draft's comment.
       - Already active: resolves at once.
       - Else it waits for `active` to become true. The duty-backed listener notifies waiters when it binds after taking the duty; poll nothing.
       - A resolved promise stays resolved. A new call after a duty loss waits again.
       - `close()` rejects pending and later calls with `Error('MCPack: the approver listener closed before this copy listened.')`.
       - An aborted signal rejects with `signal.reason`.
       - At the call: a closed listener rejects with the close error before an already-aborted signal is looked at. After the call, the first event decides.
       - The abort listener is removed when the promise settles.
    2. `docs/approvals.md`: `whenActive` and `{ journal }`, with a short example of an approver tool in another process.
  </action>
  <verify>
    <automated>. "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm use 22.23.3 >/dev/null && npm run typecheck && npm run typecheck:test && npm run build && npx vitest run test/approver-api.test.ts && npm run test:multi && npm run test:coverage && npm run check:invisible</automated>
  </verify>
  <acceptance_criteria>
    - Tests:
      - without a journal: resolves at once; after `close()`, rejects with the close error;
      - a standby copy's `whenActive()` resolves after the holder stops and this copy binds (multi-copy);
      - abort before and after the call; close and abort together at the call (close wins);
      - after settling, the signal has no listener left (count with a wrapped `addEventListener`/`removeEventListener`).
    - `npm run test:multi` green; `npm run test:coverage` ≥ 99% statements.
  </acceptance_criteria>
  <done>An approver tool can wait for the listener without retry loops.</done>
</task>

</tasks>

<threat_model>
| Threat ID | Category | Component | Disposition | Mitigation |
|---|---|---|---|---|
| T-20-11b-01 | Spoofing | A socket planted at the computed path receives the approver's token | mitigate | The path comes from the journal's record or the fixed short path; `checkSocket`'s owner, symlink and mode checks run before each request |
| T-20-11b-02 | Info disclosure | A missing socket's error leaks the token or the journal's contents | mitigate | A fixed message; nothing sent |
| T-20-11b-03 | Denial of service | A large journal makes every request slow | accept | The lookup runs until found, then the path is kept (§5.5 "The cost") |
</threat_model>

<success_criteria>
Q3's G and H are built; the end-to-end example (20-13a) can approve from its own process with `{ journal }` and `whenActive()`.
</success_criteria>

<output>
After completion, create `.planning/phases/20-adapter-conformance-and-e2e-example/20-11b-SUMMARY.md`.
</output>
