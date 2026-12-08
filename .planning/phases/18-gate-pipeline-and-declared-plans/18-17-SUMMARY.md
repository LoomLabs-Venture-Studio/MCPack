---
phase: 18-gate-pipeline-and-declared-plans
plan: 17
status: complete
requirements: [REQ-v2-mrtr-optional, FU-10]
decisions: [D-18-02, D-18-06, D-18-13, D-18-14]
---

# 18-17 Summary: the optional MRTR hold prompt, the gate clock for requestState, and source hygiene

Branch `feature/18-17-mrtr`, from `feat/18-gate-pipeline` at 380a364; in review round 1 that branch, then at d2c544b (18-15 merged), was merged in (0776bdb). Node 22.23.3.

| Commit | What |
|---|---|
| c76706d | `chore(18-17): write invisible characters in three test sources as \u escapes` (Part B) |
| 2cc0fda | `chore(18-17): guard tracked sources against raw invisible characters` (Part B) |
| e54a4bf | `feat(18-17): holdPrompt config and the MRTR hold prompt` |
| a3dea76 | `test(18-17): MR-1 to MR-4, CB-3 and the gate clock for requestState` |
| b2eee1f | `docs(18-17): summary` |
| d67ec53 | `fix(18-17): remove checkBackFromRequestState` (review round 1) |
| c5f4833 | `fix(18-17): the requestState codec takes the clock and an explicit expiry` (review round 1) |
| 12c2ba3 | `fix(18-17): the prompt's requestState lasts as long as its hold` (review round 1) |
| fb08eca | `test(18-17): a prompt's state ends with a hold its plan cuts short` (review round 1) |
| 0776bdb | `merge(18-17): feat/18-gate-pipeline at d2c544b (18-15) into 18-17` (review round 1) |
| (this) | `docs(18-17): review round 1 in the summary` |

Each commit, checked out alone, typechecks (source and tests) and passes the suite (checked for e54a4bf in a scratch worktree: 61 files, 2,829 tests); the `feat` commit dips below the coverage floor until its `test` commit follows.

## How the SDK (2.4.0) exposes what MRTR needs

Checked against the installed SDK's declarations and runtime, and with throwaway probes (bare SDK `Server` behind `serveStdio` and `createMcpHandler`, SDK 2.x clients in both eras; not committed). Public interfaces only.

- **Retry material.** The SDK lifts `requestState` and `inputResponses` off every request's params before the handler runs. `ctx.mcpReq.requestState()` returns the raw string when no `ServerOptions.requestState.verify` hook is set; `ctx.mcpReq.inputResponses` holds the answers. MCPack sets no verify hook: with one, a bad state is a `-32602` protocol error, while the check-back must answer it as an unknown hold on its one path (CB-2, CB-5). MCPack's own codec (18-05) verifies.
- **The prompt.** `inputRequired({ inputRequests, requestState })` and `inputRequired.elicit({ message, requestedSchema })`, returned from the low-level `tools/call` handler (`HandlerResultTypeMap['tools/call']` includes `InputRequiredResult`). The SDK's seam checks it against the served era and the request's declared capabilities.
- **Protocol version and capabilities, per request.** On 2026-07-28 each request carries the envelope in `ctx.mcpReq.envelope`, under the exported keys `PROTOCOL_VERSION_META_KEY` and `CLIENT_CAPABILITIES_META_KEY`. The type `RequestMetaEnvelope` is `{}` in the public declarations, so MCPack reads the two keys as plain JSON. 2025-era requests carry no envelope.
- **Why the envelope is not enough (finding).** On a stdio connection that negotiated 2025-11-25, a client can put the envelope keys in `_meta` and the SDK still lifts them into `ctx.mcpReq.envelope`; nothing refuses the mismatch. If MCPack trusted them, the SDK's default-on legacy shim would turn the `InputRequiredResult` into a pushed `elicitation/create` form for that 2025 client (probe: the 2025 client was asked). So MCPack also requires the instance's era: `Server.getNegotiatedProtocolVersion()` must be 2026-07-28. The SDK's own seam decides "served modern" from the same field (`_negotiatedProtocolVersion`). That accessor is marked deprecated in 2.4 ("read the envelope instead"), but it is public and documented as remaining functional; it is the only public view of the instance era. Over HTTP, a request with the envelope is classified and served as a genuine 2026-07-28 request, so the two checks agree there.
- **Form capability.** Read the way the SDK's seam reads it: `elicitation.form` declared, or a bare `elicitation: {}` (no `form`, no `url`). A 2026-07-28 client without it would get the SDK's `-32021` error if prompted, so it gets `HeldResult`.
- **Client side.** An SDK 2.4 `Client` pinned to 2026-07-28 with `capabilities.elicitation` fulfils the prompt through its `elicitation/create` handler and retries by itself (`inputRequired.maxRounds`, default 10); manual mode is `inputRequired: { autoFulfill: false }` plus `allowInputRequired: true`.

Nothing MRTR needs is missing from the SDK; one accessor is deprecated (decision 1 below).

## Part A: plan 18-17

**`src/holds/mrtr.ts` (new).**
- `MRTR_PROTOCOL_VERSION = '2026-07-28'`: the only revision prompted; a later one gets `HeldResult` until MCPack is checked against it.
- `HOLD_PROMPT_MESSAGE`: fixed, ASCII, no hold ID and nothing the caller sent: "HELD: this call is waiting for a person to approve it. An approver will decide; if they approve, MCPack runs the call once, by itself. Continue to check on it now or later. Your answer here never approves the call."
- `HOLD_PROMPT_SCHEMA` (frozen): `{ type: 'object', properties: { continue: { type: 'boolean', default: true } } }`, no `required` (D-18-06). The SDK gets a fresh copy per prompt.
- `HOLD_PROMPT_INPUT_KEY = 'mcpack_hold'`: the prompt's one input request.
- `canPromptHold(negotiated, envelope)`: the three checks above.
- `heldHoldId(result)`: the hold ID of a stage-8 `HeldResult` (the gate's own JSON); undefined for an admission refusal or anything else.
- `mintHoldPromptState` / `holdIdOfState`: the 18-05 codec with `now` required (the gate clock). A state that names no hold of this principal (another principal's, unknown key, tampered, expired, not a string) gives `''`, which the check-back answers as an unknown hold.
- `holdPromptResult(requestState)`: the `InputRequiredResult`.

**`src/gate.ts`.**
- `GateOptions.holdPrompt` (`'none' | 'mrtr'`, default `'none'`) and `GateOptions.requestStateKey` (read on every use; a random per-process ring without deployment keys, like the content and request keys).
- **Wire handler.** Only with `'mrtr'`: the request's raw `requestState` goes to the call path in a per-request `HoldPromptCall`. When the call path reports a fresh stage-8 hold and `canPromptHold(server.getNegotiatedProtocolVersion(), ctx.mcpReq.envelope)`, the answer is the prompt with a state minted on the gate clock; otherwise the `HeldResult` as before. With `'none'` the path is the old one plus two conditionals.
- **Call path.** A request carrying a `requestState` is exactly the documented check-back: the pipeline runs with only `{ hold_id }`, decoded on the gate clock. So stage 2 (role) and stage 3 (check-back) run as for an agent's check-back, and nothing else the request carries is read: not its arguments, not `inputResponses` (MR-3). The same for `call_tool`'s inner call. A retry's answer is never prompted again: while the hold is pending it is the `HeldResult` with the `hold_id`, so the agent can check back later and an impatient user can't burn the client's rounds.
- `checkBackFromRequestState` (18-10, "for 18-17") is not used: it calls the check-back directly and skips stage 2. Going through the pipeline keeps stages 2 and 3 identical by construction. It stays for CB-5's unit test (decision 3).

**`src/serve.ts`.** `'holdPrompt'` in `CONFIG_KEYS` (after `developerApprover`); `readHoldPrompt` refuses anything but `undefined`, `'none'` or `'mrtr'` at startup (`MCPack: config.holdPrompt must be 'none' or 'mrtr', but it is …`); the gate gets `holdPrompt` and `requestStateKey`; the key slot (now a `KeySlot` type) gains `requestState`, filled by `startAssembled` from `keys.requestState`.

**`src/types.ts`.** `MCPackConfig.holdPrompt?: 'none' | 'mrtr'`, documented.

**Not changed:** `src/holds/check-back.ts`, `src/crypto/request-state.ts`, `src/transport/*`.

**R1-B-7 (gate clock for requestState).** Every `requestState` creation and verification in `src/` now reads the gate clock: the gate mints and decodes only through `mrtr.ts`, whose functions take `now` as a required argument, from the gate's `now()`. Nothing else in `src/` calls the codec. The codec itself still falls back to `Date.now` when a caller leaves `now` out (decision 4).

## Part B: source hygiene

- `test/holds.test.ts:385` (U+202E), `test/http-edge.test.ts:1126` and `test/ingress.test.ts:246` (U+FEFF): each raw character, inside a string or template literal, is now its `\u` escape; the runtime strings are unchanged. The three files pass (277 tests).
- `scripts/check-invisible-chars.mjs` (Node built-ins only): lists tracked files with `git ls-files -z`, keeps those under `src/`, `test/`, `examples/`, `docs/`, `scripts/` and `packages/<name>/{src,test}/` (prefix match in JS, no pathspec globs), skips files with a NUL byte (binary), and prints `file:line:column U+XXXX NAME` per raw U+202A–U+202E, U+2066–U+2069, U+200B–U+200F, U+2060, U+00AD or U+FEFF, exiting 1. With file arguments it checks exactly those (used to test it). `.planning/` is out of scope.
- `package.json`: `"check:invisible": "node scripts/check-invisible-chars.mjs"` (scripts only).
- `.github/workflows/ci.yml`: one step in `core`, "Check sources for raw invisible characters", after the README/docs `cmp` and before install (it needs no dependencies).
- Checked: on 380a364 the guard fails naming exactly the three lines above; on the branch it passes on the whole tree, itself included (174 files); a fixture with all 17 characters gives 17 hits; a binary file and an escaped `\u202E` pass.
- **Slip, caught by the guard.** My first version of the script had the character class written as raw characters (my editing tool decoded the `\u` escapes I wrote). The guard didn't see it until the script was tracked; once committed it flagged its own line 44. I rebuilt the line with escapes (the backslash produced in code, then checked byte by byte) and amended that local, unpushed commit, so no commit on the branch carries the raw characters. Every file I wrote was then checked with the guard and for non-ASCII bytes.
- Not changed: the same string in `test/holds.test.ts:385` also holds a visible Cyrillic U+0430 (a deliberate look-alike for the mixed-script test). It is not in the guard's set.

## Tests

`test/mrtr.test.ts` (new, 50 tests): unit tests of the module, then real SDK clients over MCPack's stdio transport and HTTP edge against one served deployment (build mode, rulebook, deployment keys, the test memory store with a hand-moved gate clock started in 2031, far from the wall clock). Every client asserts the era it negotiated (F-7). Approvals go through `handle.approvals` with a verified approver.

| ID | What |
|---|---|
| MR-1 | Left out and `'none'`: a 2026-07-28 client with form elicitation gets `HeldResult` and is never asked (stdio, HTTP); a `requestState` with a forged `{ approved: true }` is ignored: the same pending hold, nothing runs. |
| MR-2 | The prompt's shape (unit and over both transports): `input_required`, one `elicitation/create` under `mcpack_hold`, the fixed message, the schema exactly, no `required`, a `rs1.rs-1.…` state; the hold pending, evidence `held` only. One Accept (with or without `content`) is enough: asked once, the retry is the check-back. Approved while the form is open: the one Accept returns the stored result, one run. Through `call_tool` the same. Without deployment keys (a risk engine holds, no rulebook) the prompt and its check-back use the per-process `requestState` key. An unheld call is never prompted; a hold refused at admission (over 8 KiB) gets the generic refusal, not a prompt. |
| MR-3 | A forged `{ approved: true, continue: true }` through the form, and forged raw retries (extra keys, `decision: 'approve'`, decline, cancel; `inputResponses` without a state) all produce zero effects: no run, the hold pending, evidence `held` only. |
| MR-4 | Never prompted, always `HeldResult`: SDK 2.x in legacy mode declaring elicitation (stdio, HTTP), SDK 1.x declaring elicitation (stdio; HTTP where the 1.x version has a Streamable HTTP client), a 2026-07-28 client without elicitation or with URL elicitation only (stdio, HTTP), and a 2025 stdio connection forging the 2026 envelope keys in `_meta`. |
| CB-3 | The retry and the `hold_id` check-back give the same answer (decision IDs aside) for pending, completed and denied, over both transports; the retry's arguments are not read. A state that names no hold of this caller (another principal's genuine state, across transports; tampered; unknown key ID; garbage; a state sent to another tool) gets the unknown-hold answer, the same as a garbage `hold_id`. A caller whose role can't see the tool gets `Unknown tool`, as with a check-back (stage 2 first). |
| R1-B-7 | (Updated in review round 1.) The state's `exp` is its hold's expiry on the gate clock (24 h for a hold without a plan; the plan's 1 h when the plan cuts the hold short, over both transports); past the codec's 10 minutes the retry still checks back; one millisecond before the hold's expiry too; at it, the unknown-hold answer (a `hold_id` check-back then reads `expired`); a new call on the same pending hold gets a state that ends with the hold, not 24 h from now. Unit: the cap at 24 h from now, and mint and read use the clock reading they are given. |
| Config | `holdPrompt` of `'MRTR'`, `true`, `1`, `null`, `{}` or `''` stops startup with the message; `'none'` and `'mrtr'` start. |

Two mutation checks, reverted: dropping the instance-era check fails the forged-envelope MR-4 test and two unit rows; minting on `Date.now` instead of the gate clock fails ten tests.

Config-key pins updated: `test/serve.test.ts` (W6-L1 list and message) and `test/wrap.test.ts` (W6-L1 message).

## Deviations

1. **No change to `src/holds/check-back.ts` or `src/crypto/request-state.ts`.** The gate decodes through `mrtr.ts` with the gate clock and routes the retry through the pipeline; neither file needed a change.
2. **Two test files beyond `test/mrtr.test.ts`**, both config-key pins (allowed): `test/serve.test.ts` and `test/wrap.test.ts`.
3. **The guard commit was amended** (local, unpushed) to remove the raw characters it introduced; see Part B.

## Decisions for the CTO

1. **Deprecated SDK accessor.** The MR-4 guarantee on stdio depends on `Server.getNegotiatedProtocolVersion()` (deprecated in SDK 2.4, public, documented as remaining functional). Alternatives: record the negotiated revision in MCPack's own stdio transport (`src/transport/stdio.ts`, not done), or ask upstream for a non-deprecated view of the served era. If a later 2.x removes it, the CI "latest 2.x" job's typecheck fails, not silently.
2. **State lifetime vs. the model's view.** With the prompt, the model never sees the `hold_id` until the retry. The state lives the codec's 10 minutes (ADR-001 §5). Answering the form later gets the unknown-hold answer; calling the tool again with the same arguments recovers while the hold is pending (dedupe returns the same hold, with a fresh prompt). Should the state live as long as the hold (up to 24 h)? It carries only the hold ID, bound to the principal, and a check-back only reads.
3. **`checkBackFromRequestState`** (18-10) is now unused in `src/` (it skips stage 2). Remove it in a later cleanup? That needs an edit to `test/check-back.test.ts` (CB-5).
4. **The codec's `Date.now` fallback.** `encodeRequestState`/`decodeRequestState` still default `now` to `Date.now`. Every `src/` caller passes the gate clock. Making `now` required needs edits to `test/seal.test.ts` and `test/check-back.test.ts` (outside this plan's files).
5. **`requestState` on any era.** With `'mrtr'`, a request carrying a `requestState` is a check-back on any era (it only reads, and the state is HMAC-bound to the principal). A 2025 client is never issued one; one it sends anyway gets check-back answers, never a prompt.

## ADR-004 change log for Phase 20 (D-18-14)

Item 2 of the phase list, made concrete:
- `MCPackConfig.holdPrompt?: 'none' | 'mrtr'`, default `'none'`.
- The prompt: `InputRequiredResult` with `inputRequests.mcpack_hold` = form `elicitation/create`, a fixed message, `requestedSchema` `{ type: 'object', properties: { continue: { type: 'boolean', default: true } } }` (no `required`), and `requestState` in the 18-05 wire form `rs1.<keyId>.<payload>.<mac>`, minted on the gate clock, expiring with its hold (the hold's `expires_at`, at most 24 h from now; updated in review round 1). The codec takes `now` (required) and either `ttlMs` (default 10 minutes) or an explicit `expiresAt` (`RequestStateExpiry`).
- Who is prompted: the instance serves 2026-07-28, the request's envelope names 2026-07-28, and its capabilities declare form elicitation. Everyone else gets `HeldResult`.
- A retry carrying the `requestState` is the check-back with only `hold_id` (stages 2 and 3); its answer is never a prompt; `inputResponses` are never read.
- ADR-003 §5.9 note: "MRTR is optional" holds; add that a still-pending retry answers `HeldResult` (the agent gets the `hold_id`), and the 2025-stdio envelope finding above.

## Public API additions

- `MCPackConfig.holdPrompt?: 'none' | 'mrtr'` (the only one; `src/holds/mrtr.ts` and the gate options are internal, nothing new in `src/index.ts`).
- On the wire, with `'mrtr'`: the `InputRequiredResult` above (input key `mcpack_hold`, the message and schema).
- Developer tooling: `npm run check:invisible`.

## Doc changes needed (README and docs untouched here)

- Configuration reference: `holdPrompt` (values, default, who gets the form, that the answer never approves).
- Holds / check-back section: the MRTR option, what the user and the agent see, the retry being a check-back, the state lasting as long as its hold (answer the form any time before the hold expires), 2025 clients and clients without form elicitation always getting `HeldResult`, approval only by an approver (the MCPack log is the record, D-18-08).
- 2.0 upgrade notes (18-21): `holdPrompt` is new and off by default.
- Contributor notes: `npm run check:invisible`, and that invisible or BiDi characters in sources must be `\u` escapes (Trojan Source).

## Carry items

- Landed: "18-17: `requestState` callers pass the gate clock (R1-B-7)" and "Hygiene (CTO, 18-13 review): raw invisible characters ... CI guard". Both can leave `18-CARRY.md` (not edited here).
- New, for the CTO: decisions 1 to 5 above.

## Gates (Node 22.23.3, branch head)

| Gate | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run typecheck:test` | pass |
| `npm run build` | pass |
| `cmp README.md docs/docs.md` | pass |
| `npm run check:invisible` (whole tree) | pass: 176 files clean |
| `npx vitest run test/mrtr.test.ts` | 50 passed |
| `npm run test:coverage` | 62 files, 2,879 tests pass; statements 99.82% (the branch was at 99.82%); `src/holds/mrtr.ts` 100% in every column; `gate.ts` and `serve.ts` 100% statements |
| `npm --prefix packages/mcpack-oidc run test:coverage` | 5 files, 416 tests pass; 100% statements (unchanged) |
| The plan's verify loop (CB-3, MR-1 to MR-4 present) | pass |
| `npx tsx test/harness/ph2-timing.ts` | exit 0, verdict PASS (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged (one sample per cell): gated N=1 0.462 ms, N=32 24.757 ms; ungated N=1 0.161 ms, N=32 1.158 ms |

**Latency, base vs. branch.** The machine was not idle (load average about 1.5; another engineer's work shares it), and the gated N=32 quick sample is above its 20 ms board limit. Four alternating quick runs of the base (380a364) and the branch head, back to back: gated N=32 base 23.5 / 24.3 / 22.7 / 32.6 ms, head 24.7 / 23.1 / 23.8 / 24.0 ms; gated N=1 base 0.30 / 0.44 / 0.34 / 0.37 ms, head 0.28 / 0.25 / 0.49 / 0.36 ms; ungated cells within noise. So the N=32 figure is the base's on this machine, not this plan's. With the default `'none'`, MRTR adds two conditionals to the wire handler and one to the call path; with `'mrtr'`, an unheld call adds one `requestState()` read and one small object. The board's judged 15-repetition run on an idle machine (18-21) is the measurement that counts.

## Review round 1 (CTO review)

The CTO approved the hygiene commits and the MRTR path, with three fixes. Decisions on the five open items:

1. **Deprecated `getNegotiatedProtocolVersion()`: kept.** MR-4 fails loudly if an SDK upgrade drops it. Carried by the CTO to Phase 20: record the negotiated version in MCPack's own transports.
2. **State lifetime: fixed (12c2ba3).** See below.
3. **`checkBackFromRequestState`: removed (d67ec53).**
4. **The codec's `Date.now` fallback: removed (c5f4833).**
5. **A `requestState` on any era is a check-back under `'mrtr'`: accepted** as is.

**d67ec53, `checkBackFromRequestState` removed.** It called the check-back hook directly and skipped stage 2. `src/holds/check-back.ts` loses it and its two imports. CB-5 (`test/check-back.test.ts`) now decodes the state the way the gate does (`holdIdOfState` on the fixture's gate clock) and asks the hook: the own state, another principal's genuine state, a stolen state and a tampered one, as before.

**c5f4833, the codec takes the clock and an explicit expiry.** In `src/crypto/request-state.ts`, `encodeRequestState(ring, holdId, principal, options: RequestStateExpiry)` and `decodeRequestState(ring, state, principal, { now })` both require `now`; nothing in the file reads the wall clock (R1-B-7). `RequestStateExpiry` is `{ now, ttlMs? }` (default 10 minutes, for any other caller) or `{ now, expiresAt }` (exclusive). `test/seal.test.ts`: every call passes a fixed gate-clock reading; new tests for the explicit expiry (decodes until exactly `expiresAt`, past the 10-minute default; an expiry at or before `now` never decodes), plus five `@ts-expect-error` pins: no `now` to encode, no `now` with `expiresAt`, `ttlMs` and `expiresAt` together, no `now` to decode, and `{}` to decode. If any of these stops being an error, the test typecheck fails.

**12c2ba3, the prompt's state lasts as long as its hold.** `heldHoldOf` (was `heldHoldId`) reads `hold_id` and `expires_at` from the stage-8 `HeldResult`. One without a readable expiry is not prompted. `mintHoldPromptState(ring, holdId, principal, now, holdExpiresAt)` mints with `expiresAt = min(holdExpiresAt, now + DEFAULT_HOLD_TTL_MS)` (24 h). The gate passes the hold's expiry through `HoldPromptCall.held`. Tests: past 10 minutes and up to a millisecond before the hold's expiry the retry checks back to the hold; at the expiry it gets the unknown-hold answer, the same as a garbage `hold_id`. A new call on the same pending hold gets a state that ends with the hold, not 24 h from that call. Mutation check: minting with the 10-minute default fails both lifetime tests.

**fb08eca, a plan cuts the state short.** A plan-gated `deploy` tool in the test fixture whose hold ends with its 1-hour plan: the state's expiry is that hour, over stdio and HTTP; a retry at the hour gets the unknown-hold answer.

**Note on CB-3 at the end.** Once the hold's expiry passes, the retry and an explicit `hold_id` check-back differ: the retry's state has expired, so it gets the unknown-hold answer; a `hold_id` check-back before the sweep reads `expired`. Until then they give the same answer. This follows the CTO's rule for fix 2.

**0776bdb, merge of `feat/18-gate-pipeline` at d2c544b (18-15).** A normal merge commit, no rebase. The conflicts in `src/gate.ts`, `src/serve.ts`, `src/types.ts`, `test/serve.test.ts` and `test/wrap.test.ts` were all adjacent additions. Both sides kept, 18-15's first: `holdEvents` and `holdPrompt` in `CONFIG_KEYS`, `MCPackConfig` and the config-key pins; `holdEventStatus` beside `holdPrompt` and `requestStateKey` in `GateOptions`; `readHoldEvents` and `readHoldPrompt` both run at assembly; the key slot is `KeySlot` (with `requestState`) next to 18-15's shared store and `HoldEventSlot`. The suite passed on the merge result before it was committed (64 files, 2,943 tests).

**Public API.** Unchanged by this round: `RequestStateExpiry`, `heldHoldOf` and `mintHoldPromptState` are internal (`src/index.ts` exports none of `src/crypto`, `src/holds/mrtr.ts` or `src/holds/check-back.ts`'s helpers).

**ADR-004 change log addition (D-18-14).** The MRTR `requestState` expires with its hold (at most 24 h); the codec takes `now` and an optional explicit expiry (for the Phase 20 move of the codec types into `contracts.ts`).

### Gates, round 1 (Node 22.23.3, merged head 0776bdb)

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| `cmp README.md docs/docs.md` | pass |
| `npm run check:invisible` (whole tree, 18-15's files included) | pass: 182 files clean |
| The plan's verify loop; `npx vitest run test/mrtr.test.ts` | pass; 52 passed |
| `npm run test:coverage` | 64 files, 2,943 tests pass; statements 99.83%; `src/crypto` and `src/holds/mrtr.ts` 100% in every column |
| `npm --prefix packages/mcpack-oidc run test:coverage` | 5 files, 416 tests pass; 100% statements |
| `npx tsx test/harness/ph2-timing.ts` | exit 0, verdict PASS |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0, not judged: gated N=1 0.532 ms, N=32 22.917 ms; ungated N=1 0.1 ms, N=32 0.058 ms |

Latency against the new base d2c544b, three alternating quick runs on the same machine (load about 1.1 to 1.35): gated N=32 base 22.6 / 22.9 / 24.5 ms, head 24.1 / 24.8 / 23.6 ms; gated N=1 base 0.39 / 0.30 / 0.49 ms, head 0.37 / 0.42 / 0.38 ms; ungated cells are single samples of 0.05 to 1.8 ms on both. Within noise. Nothing in this round touches an unheld call; the gated N=32 quick figure above 20 ms is the base's on this machine. The judged run is 18-21's.
