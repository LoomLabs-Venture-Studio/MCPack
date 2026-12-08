---
phase: 18-gate-pipeline-and-declared-plans
plan: 13
status: complete
requirements: [R-25, R-27, FU-09]
decisions: [D-18-05, D-18-11, D-18-12, D-18-14, D-18-21, D-18-35, D-18-42]
---

# 18-13 Summary: the approver API (listener, routes), HoldView, and the served deployment's approvals

Branch `feature/18-13-approver-api`, from `feat/18-gate-pipeline` at 36f429b. Node 22.23.3.

| Commit | What |
|---|---|
| 5ad5085 | `feat(18-13): HoldView, and the approval queue's list and get` |
| d0d6488 | `test(18-13): HoldView (VW-1, VW-2, FU-09, HV-1)` |
| 79f08e8 | `feat(18-13): the approver API listener and routes; served-deployment wiring` |
| 6b38160 | `test(18-13): approver API (AP-6, AP-10, AP-12, CN-1, CN-2)` |
| aba33cb | `docs(18-13): summary` |
| a98cce4 | `fix(18-13): HoldView.requesterExact for recomputing requesterDigest` (review round 1) |
| c1596f5 | `test(18-13): requesterExact recomputes requesterDigest; an ordinary requester has none` (review round 1) |
| 4cde598 | `test(18-13): write invisible characters as \u escapes in the HoldView tests` (review round 1) |
| (this) | `docs(18-13): review round 1 in the summary` |

**Order.** Task 2's code comes first: the routes serve `HoldView` through the queue's `list` and `get`, so Task 1 depends on it. Each commit, checked out alone, typechecks (source and tests) and passes the suite; the two `feat` commits each dip below the coverage floor until their `test` commit follows.

## Task 2: HoldView

**`src/approver/hold-view.ts` (new).**
- **`HoldView`** (ADR-004 names): `statement`, `statementDigest`, `status`, `requester` and `requesterSalt`, `request`, `requestDisplay` and `requestSalt`, `plan`, `agentStatement`, `selfApproval`, `decided`, `refusal`; plus `holdId`, `kind` and `tool` (change log).
- **One source for the statement.** `readHoldView` rebuilds the statement with `holdStatement()` from the hold record, the salted digests in the sealed request and the plan's scope (a call hold's plan found through the sealed `plan_handle`; a plan hold's scope from its record), and shows it only when its digest equals the persisted `statementDigest`. The tests rebuild it from the view and get the persisted digest, for call holds, a hold with no plan and plan holds.
- **Shown in full, made visible.** The facts are shown as admission computed them (18-10): the target in full, composite parts as their own labelled facts (`target.repo`, `target.branch`), the measure and unit, the effect, `mixedScript`, `nonAscii`. Every other displayed string is escaped with `src/display.ts`: the requester's fields, the plan's targets (`plan.targets`), the agent's goal (`agentStatement`, never a fact) and `requestDisplay`. `request` and `statement` stay exact, for recomputing digests and signing.
- **While pending only.** The request, the requester and both salts appear only while the hold is pending and its statement verified. A final hold keeps its status, digest, decision and refusal; its statement can't be rebuilt once the sealed request is gone. A request sealed under a key this copy lacks, or a plan that is gone, is left out rather than refused.
- **`fitFacts`**: the one definition of "truncation only shrinks". Facts that fit come back unchanged. Only a string value whose JSON is longer than its `TruncatedFact` form (keyed hash under the content key, label `mcpack-fact-v1`, plus the UTF-8 length) is replaced, longest first, never a mandatory fact; undefined when they still don't fit (deny). Admission's facts are all mandatory today, so there it reduces to 18-10's "deny over 1 KiB" (deviation 5).

**`src/approvals/queue.ts`.**
- **`get(approver, holdId)`.** The view of a hold this approver may decide (rule AR rules 1 to 3, the same `actorRules` as decisions and dead letters); undefined otherwise, as for an unknown hold, a non-string ID or no usable principal.
- **`list(approver, { status?, cursor?, limit? })`.** The same filter over every `hold/` record, pages of 50 (at most 100), cursor = the last hold key's digest, as `deadLetters` does. Holds past their tombstone, and holds whose ID is sealed under a request key this copy lacks, are skipped. A `status` that isn't a `HoldStatus` is a `TypeError`; without one, every status. Reads write no evidence.
- **`selfApproval`** is rule 4 asked as an approval: true when this approver would get `self_approval` (false when `selfApprovalRoles` allows the role).

**Tests: `test/hold-view.test.ts` (18).**
- `VW-1` (4): a 605-character target in full in the facts and `requestDisplay`, no truncated fact; `acct-42` against `acct-4\u200b2`, distinguishable (`\u{200b}`) with different digests; U+202E and U+0085 in the arguments, the goal, the plan's targets, a delegation hop and the target all escaped in every display field, while `request` stays exact and recomputes `requestDigest`; a goal saying "5 cents" for 250,000 leaves `measure: 250000` and the goal only as `agentStatement`.
- `VW-2` (3): `fitFacts` over 600 seeded cases (never bigger, at most 1 KiB or undefined, mandatory untouched, only values longer than their truncated form, the right hash and length, longest first, undefined only when even full truncation can't fit); the all-mandatory case; through hold admission, 24 targets around the 1 KiB line: held ones fit untruncated, the rest get the generic refusal with `hold.facts_unshowable`.
- `FU-09` (1): `prod-db` (false, false), with a Cyrillic `о` (true, true), all-Cyrillic (false, true), and a composite with one mixed part.
- `HV-1` (1): `target.repo` and `target.branch` as separate facts, no `target`; `org / app` + `main` against `org` + `app / main` differ in facts, digest and display, and nothing shows the joined form.
- The statement and view (5): the call-hold digest, `requesterDigest` from `requesterOf`, `planScope`, and a decision carrying the view's digest; a hold with no plan; a plan hold (its role per D-18-33, scope, requester, no request, the goal escaped; after approval only status, digest and decision); pending-only parts after a denial and in `holdView` directly; unreadable parts (request key swapped, plans deleted).
- Visibility (4): another role or tenant, the caller, a static approver without the developer approver, an unfrozen principal and `null` see nothing; with it, a static approver with the role sees the hold; the `selfApproval` flag both ways; paging, the status filter, its `TypeError`, tombstones; an unreadable target gets the generic refusal and no view.

## Task 1: the listener, the routes, and the served deployment

**`src/approver/listener.ts` (new): `startApproverListener`.**
- **A Unix socket by default.** Default path `<os tmpdir>/mcpack-<uid>/approver.sock`, or an absolute `socketPath` of at most 103 bytes.
  - The directory is created with mode 0700 when missing (one level, never recursively). An existing one must be a real directory (not a symlink) owned by this user with no group or other bits; otherwise startup is refused and nothing is created.
  - A file already at the path is removed only if it is a socket and a connection to it is refused (`ECONNREFUSED`). A live socket, any other connection error, or a non-socket file refuses startup and stays.
  - The socket is set to 0600 after listening; if that fails, the listener closes and startup is refused. Node removes the socket on `close()`.
- **Loopback TCP only when asked** (`tcp: { host?, port? }`; 127.0.0.0/8, `::1` or `localhost`; port 0 by default). `Host` and `Origin` are validated (default: the loopback names; `allowedHosts`/`allowedOrigins` for a proxy's public name). Any other host is refused, naming the TLS-through-a-proxy route (deviation 3).
- **POSIX only.** On Windows: `MCPack: the approver API is POSIX-only in this release (named pipes are planned).`, before any other check (the served path checks `process.platform` first too).
- **Each request**, in order, every refusal a fixed body that repeats nothing from the request:
  1. on TCP, `Host` and then `Origin` (403); on the socket, any `Origin` (403);
  2. the route (404, 405 with `Allow`);
  3. for a POST, `Content-Type: application/json` (415) and the declared length (413);
  4. `Authorization: Bearer` only, before any body byte: the developer approver's token (scheme case-insensitive, constant-time comparison) when enabled, else the identity hook with endpoint `'approver'` (its own audience); any failure, or no usable principal, is 401 with `Bearer error="invalid_token"`;
  5. the body: read with the limit enforced while reading (default 64 KiB; 413), strict UTF-8, the raw scan (duplicate keys, `__proto__`, `constructor`, `prototype`, depth) and a JSON object (400); an abandoned body drops the connection;
  6. the route, as that principal.
- Timeouts 30 s / 15 s. Nothing is logged; errors carry a system error code at most.
- **The developer approver's token file** (`readDeveloperToken`): checked with `lstat` (regular file, not a symlink, owned by this user, no group or other bits), opened with `O_NOFOLLOW` and checked again on the descriptor, and holding one token of 43 to 512 base64url characters. Read once at listener start; no error repeats it.

**`src/approver/routes.ts` (new).** `matchRoute` and `runRoute` for the six routes of ADR-004 decision 10.
- Lists take only `status`/`cursor`/`limit` (`status` on holds only), each once; `limit` is 1 to 100. Item routes take no query; a hold ID segment must match `[A-Za-z0-9_-]{1,128}` and is never percent-decoded.
- A decision body may carry only `decision`, `statementDigest`, `attestation` (deviation 7).
- `REFUSAL_STATUS` is decision 10's table. A refusal answers its status with the queue's own `{ ok: false, reason }`; `ok: true` is 200 (including `status: 'refused'`).
- The queue's `MCPack:` `TypeError` is 400; anything else it throws is 503 `{"error":"unavailable"}` (deviation 8). Answers carry `Cache-Control: no-store` and `nosniff`.

**`src/serve.ts`, `src/types.ts`, `src/index.ts`.**
- New config keys, validated at startup:
  - `callerStatus`: a function.
  - `proofVerifiers`: an object of functions, each named tool in the tool list with a rulebook `deadLetter`; copied to a frozen null-prototype object.
  - `developerApprover: { principal, tokenFile }`: the principal passes the static checks with its role in `roles`; refused whenever `identity.resources.mcp` is set.

  All three reach `createGate`, with `approverResource: identity.resources.approver`.
- The role mapping recognises the developer approver by object identity, so only the listener's principal gets its role.
- `handle.approvals` is the gate's queue.
- `createApproverListener(options)`: refused on Windows, then refused without `identity.verifier` plus `identity.resources.approver`, unless the developer approver is configured.
- `build.ts` and `wrap.ts` needed no change: their accepted keys derive from `CONFIG_KEYS`.

**Tests: `test/approver-api.test.ts` (34).**
- **The listener (11):** directory created 0700, socket 0600 and removed on close; the default path; directory refusals (mode 755, symlink, a file, a missing parent, another owner through the env stub); the leftover, live and foreign files at the path; `CN-1` (the env stub, and `process.platform` stubbed through the served path, before option checks); loopback TCP with Host, Origin and `Origin: null` refusals, a proxy host, `::1`, five non-loopback hosts refused, `EADDRINUSE`; 14 option refusals; a failed `chmod` closing the listener; `EACCES` on the path (skipped as root); an abandoned body; `Origin` on the socket.
- **`AP-6` (3):** an MCP-audience token is 401 at the approver API while an approver token is served; a token with both audiences is 401 at the approver API and at the MCP endpoint (`createHttpListener().fetch`), where the MCP token is served; no token, Basic, a cookie, an untrusted issuer and a bare `Bearer` get the fixed 401, and the hold stays pending.
- **Routes (5):** lists by role, page and status; the view and its 404s; an approval running once with the attestation in evidence; 11 unknown paths, 5 wrong methods, 415, 413 (declared and chunked), 9 malformed bodies and 8 bad queries, with nothing decided; dead-letter list, view and actions (400, 409, 403, 200).
- **`CN-2` (5):** the table equals decision 10's; every refusal through both POST routes, `TypeError` 400, three other failures 503 with no detail; through the listener 404, 409, 400, 413, 403, 200, 409, 200 (`refused`, `caller_inactive`) and 410; a failing caller-status hook 503 with the hook's text withheld; a store refusing the decision 503, the hold unchanged.
- **`AP-10` (single copy, 1):** BOB and DAVE decide the same hold at once, for approve/approve, approve/deny and deny/approve: one 200, one 409 `already_decided`, one decision recorded, and the call runs only for winning approvals.
- **`AP-12` (server side, 5):**
  - Without the developer approver, a custom resolver's static principal is 401 at the API, and the queue answers `not_found` and lists nothing.
  - With it, its token approves over the socket (`approverKind: 'static'`) and over loopback TCP; four wrong forms are 401, and a lowercase `bearer` is accepted.
  - It is refused at startup with `identity.resources.mcp`.
  - Five bad token files are refused (mode 644, a short token, a missing file, a symlink, a directory), the token never in the message; another owner's file is refused; five malformed configurations are refused.
- **The served deployment (4):** `handle.approvals` is the gate's frozen queue with six methods; `proofVerifiers` lets ops settle as not done with a confirmed proof; seven startup refusals for `callerStatus` and `proofVerifiers`; the listener refused without a verifier and approver resource.
- **Existing tests updated:** `test/serve.test.ts` and `test/wrap.test.ts` pin the accepted keys; `test/build.test.ts` and `test/wrap.test.ts` pin the surface's keys.

## The carry items (18-CARRY.md)

1. **`ApprovalQueue` on the handle** (ADR-004 decision 6). `handle.approvals`, with `list`, `get`, `decide`, `deadLetters`, `deadLetter` and `act`.
2. **`config.callerStatus`.** Passed to the gate; AP-14's two cases go end to end through the API (200 `caller_inactive`, 503 `caller_check_unavailable`).
3. **`config.proofVerifiers`.** Passed to the gate, checked against the tools and their `deadLetter`.
4. **The statement's resource.** Statements now name `identity.resources.approver` when it is configured (tested through the API), else `urn:mcpack:approver`.
5. **Status mapping.** A malformed body or action is 400; each refusal takes decision 10's status; a store error or "kept changing" is 503 with no detail.
6. **Hold-event delivery in `serve.ts`.** Not touched, as instructed.

## Deviations, and decisions for the CTO

1. **Commits by dependency** (above).
2. **The developer approver's server side is built here.** AP-12's server half needs an enable switch, and 18-16's files (`src/bin`, `src/approver/cli.ts`, `package.json`, docs) can't add one.
   - **Shape.** `config.developerApprover: { principal: StaticPrincipalConfig, tokenFile }`. The operator writes the token file; the server reads it at listener start under the key-file rules.
   - **Where it is accepted.** Only by the approver listener, which in this release is always local (the socket, or opt-in loopback). It is never accepted for an HTTP deployment: `identity.resources.mcp`, which HTTP serving requires, refuses it at startup.
   - **For the CTO:** confirm the shape. The alternative is the server writing a fresh token into the socket directory.
   - **For 18-16:** the CLI can import `readDeveloperToken`'s checks and the default socket path rule from `src/approver/listener.ts`.
3. **No direct TLS.** A non-loopback host is refused; "TLS otherwise" is met by a TLS-terminating proxy in front of a loopback listener (`allowedHosts` naming the public host). Direct TLS would add `node:https` options and a test certificate. CTO: is that wanted in Phase 18?
4. **The requester's escaped fields against `requesterDigest`.** Decision 10 escapes the requester's fields in the view, and the view does. But 18-10 and 18-11 digest the exact requester (`requesterOf` in `src/plans/plan-store.ts`), so for an identity containing an invisible character the digest can't be recomputed from the view. That happens only for an IdP-issued subject with such a character; every normal identity recomputes, as the tests show.
   - **Recommendation:** let `requesterOf` escape the strings, so the digest covers what is shown, as for facts. That is a one-function change in `src/plans/plan-store.ts`, outside this plan's files, so it isn't made.
5. **`fitFacts` is not called by admission.** Every fact admission computes is mandatory, so the rule reduces to admission's existing "deny over 1 KiB". An optional fact would be routed through `fitFacts` in `src/holds/admit.ts`.
6. **`HoldView` shape.** The change-log entries below. Also, a plan hold's `decided` is its latest role's decision; earlier roles' decisions are not listed.
7. **A decision body with an unknown key is 400 at the API.** ADR-004 states unknown-key refusal only for `DeadLetterAction`; `queue.decide` itself still ignores extra keys.
8. **400 only for the queue's own `MCPack:` `TypeError`s.** Any other throw, a programming error included, is 503.
9. **`Origin` on the socket is refused** (403): browsers can't reach a socket, so an `Origin` means a bridge.
10. **Refusals before the body is read close the connection without the MCP edge's linger** (approver bodies are at most 64 KiB). A client still uploading may see a reset instead of the answer.
11. **`list` without `status` lists every status** until the tombstone; ADR-004's example query shows `status=pending`.
12. **`handle.destroy()` doesn't close approver listeners**, as for HTTP listeners; the caller closes them.
13. **One copy.** A second process at the same socket path is refused (`another process is listening`); the duty-lock form is Phase 19's.

## ADR-004 change log for Phase 20 (D-18-14)

- **`HoldView`.**
  - New: `holdId`, `kind`, `tool`.
  - `statement` is optional (absent once the sealed request is gone).
  - `plan` is nullable (no plan, or gone) and its targets are escaped.
  - `decided` is the latest decision (a plan hold's latest role).
  - `requester` is escaped: what a screen renders.
  - New: `requesterExact`, the exact `Requester` fields. It is present only when escaping changed at least one field, with `requester`'s visibility (pending, statement verified). It is for recomputing `statement.requesterDigest` with `requesterSalt`, never for rendering. The digest stays over the exact identity (review round 1).
- **`ApprovalQueue`.** `list` and `get` are implemented: `status` is optional (every status without it) and anything else is a `TypeError`; pages of 50, at most 100; the cursor is opaque. The queue is `MCPackHandle.approvals`.
- **Decision 10, the listener.**
  - The default socket path, with the 0700 directory created or refused.
  - Loopback TCP opt-in; no direct TLS in Phase 18.
  - `Origin` refused on the socket.
  - Fixed 400, 401, 403, 404, 405, 413 and 415 bodies.
  - 400 for a malformed body, action or query, and for unknown decision keys; 503 for store failures.
  - Change-log item 8 (named pipes deferred) stands.
- **Decision 10, the developer approver.** `config.developerApprover { principal, tokenFile }`, refused with `identity.resources.mcp`.
- **`TruncatedFact.hash`.** The keyed hash label is `mcpack-fact-v1`, under the content key.

## Public API additions

- **Config keys:** `callerStatus` (`CallerStatusCheck`), `proofVerifiers` (`{ [tool]: ProofVerifier }`), `developerApprover` (`DeveloperApproverConfig`).
- **Handle:** `MCPackHandle.approvals` (`ApprovalQueue`, with `list` and `get` new on it).
- **Surface:** `MCPackServer.createApproverListener(options?)`, which resolves to a listening `MCPackApproverListener` (`address`, `close()`).
- **Types from the package entry:** `HoldView`, `ApproverListenerOptions`, `MCPackApproverListener`, `DeveloperApproverConfig`.
- No new dependencies or environment variables.

## Doc changes needed (18-15 / 18-21; README and docs untouched here)

- **An approver API section.**
  - Where it listens: the socket default and its 0700 directory, loopback opt-in, TLS through a proxy, POSIX only.
  - The six routes and the status table.
  - Bearer tokens for `identity.resources.approver` only.
  - A loopback port can be taken first by a local process (TM-62).
- **`HoldView` for approval screens.** Render `requestDisplay`, never `request`; `agentStatement` is the agent's, untrusted; what `mixedScript`/`nonAscii` mean; the statement digest is what to echo and may be signed (attestation shown as unverified).
- **The three new config keys.** For `developerApprover`: the token file rules, local only, never with HTTP serving, and TM-64's residual risk (same-user processes can read the file).
- **`handle.approvals`** for embedding applications.
- **2.0 upgrade notes:** `MCPackServer` gains `createApproverListener` and `MCPackHandle` gains `approvals` (code that builds or key-checks these objects changes); the new keys and types.

## Carry items

- **Hold-event delivery and webhooks in `serve.ts`:** the separate task (18-14's carry).
- **CTO decisions:** taken in review round 1 (below).
- **18-16:** reuse the listener's token-file checks and default socket path; the CLI's own socket checks (owner, not a symlink, 0700 directory) before it sends a token.
- **Phase 19:**
  - the listener as a single duty under duty locks across copies;
  - AP-10's two-copy form;
  - `list` scans every `hold/` record per page (an index would help, as for `deadLetters`).
- **Board-visible item 5** (the approver Unix socket) is now concrete; 18-21 presents it, with the developer approver's config.

## Gates (Node 22.23.3, branch head)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 61 files, 2,828 tests pass (2,776 before, plus 52).
  - Statements 99.82% (6,896 / 6,908; branch baseline 99.81%), branches 98.63% (5,352 / 5,426), functions 99.63%, lines 100%.
  - Of the 12 uncovered statements, 1 is new: `listener.ts`'s last-resort `catch` (every step answers for itself). The other 11 are in files this plan doesn't touch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- Both verify loops pass: AP-6, AP-10, AP-12, CN-1, CN-2 and VW-1, VW-2, FU-09, HV-1 are present, and both test files pass (52 tests).
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats of 1,000 calls per class).
- `npx tsx test/harness/latency-v2.ts --gated --quick` exits 0 (not judged):
  - Gp′ − B1′ HL: 0.397 ms (N=1), 22.387 ms (N=32).
  - G0′ − B1′ HL: 0.071 ms (N=1), 0.499 ms (N=32).
  - 18-12's quick runs were 0.349 to 0.538 and 22.257 to 23.005 ms. Nothing here is on a call's path.
- The privacy grep over tracked files and every commit message prints nothing. There are no absolute local paths.

## Review round 1 (CTO review)

Approved apart from one fix. The CTO's decisions:

1. **Developer approver shape** (`{ principal, tokenFile }`, refused whenever `identity.resources.mcp` is set): accepted. 18-16 builds `mcpack-approve` on it.
2. **No direct TLS in Phase 18:** accepted; ADR-004 allows TLS "directly or through a proxy". Direct TLS is carried as a later option.
3. **The requester digest gap:** fixed in `src/approver/hold-view.ts`, not by changing `requesterOf`. The digest stays over the exact identity, as ADR-004 defines it.
4. **Unknown keys in a decision body → 400:** accepted.

### What changed

1. **`HoldView.requesterExact`** (a98cce4), mirroring `request` / `requestDisplay`.
   - `requester` stays escaped: what a screen renders.
   - `requesterExact` holds the exact `Requester` fields, as `requesterOf` gives them (the shape holds digest), frozen.
   - It is present only when escaping changed at least one field (compared as canonical JSON). It has `requester`'s visibility: only while the hold is pending and its statement verified.
   - It is documented as exact, for recomputing `statement.requesterDigest` with `requesterSalt`, and never for rendering. Without it, `requester` is exact and recomputes the digest itself.
   - The view test's display helper leaves `requesterExact` out with the other exact parts, in the same commit, so the commit passes alone.
2. **Raw invisible characters in the test source** (4cde598). Found while checking this round's files: nine lines of `test/hold-view.test.ts` held raw U+202E (BiDi override) and U+200B in string and regex literals since d0d6488, instead of `\u` escapes; the summary held one U+200B.
   - The strings are the same at run time, so no test changed. The source no longer carries BiDi controls ("Trojan Source").
   - A scan of every file this plan changed finds no other raw invisible character.

### Tests (c1596f5)

- **`test/hold-view.test.ts`, new.** `requesterExact: a requester that escaping changes also comes exact, and the exact form recomputes requesterDigest; an ordinary requester has none and recomputes it itself`.
  - A caller whose subject and client ID hold U+200B: `requester` shows `\u{200b}`, and `requesterExact` equals `requesterOf(caller)`.
  - `jsonDigest({ salt: requesterSalt, requester: requesterExact })` equals `statement.requesterDigest`; the escaped form's doesn't.
  - Frozen, and never in the displayed fields.
  - The same for a plan hold by that caller.
  - An ordinary requester has no `requesterExact`, and `requester` recomputes the digest directly.
  - Absent once the hold is decided.
- **`test/hold-view.test.ts`, changed.**
  - VW-1's U+202E delegation hop is exact in `requesterExact` and recomputes the digest.
  - The pending-only, unreadable-part and ordinary-requester checks also assert that `requesterExact` is absent.

### Gates (Node 22.23.3, head 4cde598)

- `npm run typecheck`, `npm run typecheck:test` and `npm run build` pass. `cmp README.md docs/docs.md` reports no difference.
- `npm run test:coverage`: 61 files, 2,829 tests pass (one new).
  - Statements 99.82% (6,902 / 6,914), branches 98.63% (5,354 / 5,428), functions 99.64% (1,108 / 1,112), lines 100%.
  - The same 12 uncovered statements as before: `listener.ts`'s last-resort `catch`, and 11 in files this plan doesn't touch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100% statements (unchanged).
- Both verify loops pass; the two test files pass (53 tests).
- `npx tsx test/harness/ph2-timing.ts` exits 0 (PASS, 3 repeats).
- `npx tsx test/harness/latency-v2.ts --gated --quick`, two runs, both exit 0. Quick runs are not judged.

  | Run | Gp′ − B1′ HL, N=1 | N=32 | G0′ − B1′ HL, N=1 | N=32 |
  |---|---|---|---|---|
  | 1 | 0.314 ms | 22.655 ms | 0.14 ms | 2.96 ms |
  | 2 | 0.344 ms | 23.488 ms | 0.179 ms | 0.22 ms |

  Run 1's ungated N=32 figure is above the board's 2 ms line; run 2 measures 0.22 ms, and the first round's run measured 0.499 ms. Quick runs are noisy at N=32 and not judged. Nothing in this round is on a call's path: `requesterExact` is built only when an approver reads a view.

- The privacy grep over tracked files and every commit message prints nothing. There are no absolute local paths.
