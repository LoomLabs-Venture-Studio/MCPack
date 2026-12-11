---
phase: 20-adapter-conformance-and-e2e-example
plan: 06
status: complete
board_checkpoint: not triggered (the version is read through public SDK interfaces only; see Task 3)
---
# 20-06 Summary: ingress refusal texts, the `id` echo, and the served revision for the MRTR guard (D-20-17, carry 25, S3)

Every refusal MCPack's ingress edges send now says what was refused, in the signed texts of draft §6.1, and nothing more. A scan, hook or not-JSON-RPC refusal echoes the request's `id` when the top-level-only pass of §6.2 finds a plain one; scan and hook refusals carry the decision ID of their `denied` record. The HTTP edge refuses a JSON object that isn't JSON-RPC itself, as stdio does. The MRTR guard no longer calls the deprecated `Server.getNegotiatedProtocolVersion()`: the transport that built the instance reports the revision it serves.

**Commits** (`plan/20-06-ingress`, from `feat/20-conformance-e2e` at 576920b):
- `0b33feb` test(20-06): the 32 signed vectors, a seeded fuzz against a reference, the deep and no-recursion guards (Task 1, failing);
- `22ce41c` feat(20-06): the `id` echo (Task 1);
- `14fbad3` test(20-06): IG-10 to IG-18 and the old-text tests moved to the signed texts (Task 2, failing);
- `6d1b629` feat(20-06): the texts, the echo, the decision ID and the HTTP JSON-RPC check; CHANGELOG B-20-3 (Task 2);
- `950f6b7` fix(20-06): the served revision for the MRTR guard (Task 3);
- this summary.

## Task 1: the `id` echo (`src/transport/id-echo.ts`)

`echoRequestId(bytes)` is one forward pass over the raw bytes: function declarations only, no recursion, no decoding, nested values skipped by a depth counter with strings honoured. It returns the matched `id` bytes as text, or `null`, by the §6.2 grammar and rules 1 to 7 exactly. A step counter (`idEchoSteps()`, internal) counts one step per byte examined plus one per member.

`test/id-echo.test.ts`:
- **The 32 signed vectors**, built from byte values (vector 20's `0xC3 0xBC`, vector 28's `0xFF`; vector 5's newlines checked byte by byte). All give the signed answer; every vector except 29 and 30 is also refused by the raw scan, as the table assumes.
- **A seeded fuzz** (mulberry32, seed `0x20062026`, 100,000 inputs: valid requests with random ids, methods, params, `result`/`error` and extra members, then truncations, byte flips, inserted duplicate keys, escapes, commas and structural bytes, and swapped brackets). For each: the pass never throws, its steps stay under `3 × (length + 64)`, its answer equals an independent recursive-descent reference, and, where the input parses as JSON with unique unescaped keys, it equals rules 4 to 7 applied to the parsed object, using the `id`'s source text (`JSON.parse`'s reviver `context.source`). Tally: 34,779 refused by the scan, 65,221 not, 20,324 checked against parsed JSON, 11,218 echoed.
- **Depth:** a 4 MiB message nested 1,000,000 deep echoes `1` within the step bound; truncated or unclosed, `null`.
- **No recursion:** a source check that no function in the module calls itself and the module holds no arrow function.
- **Mutants** (run by hand, not committed): 16-digit numbers, escaped keys allowed, responses allowed, a trailing comma allowed, trailing bytes allowed, a non-string `method`, any byte in a string `id`, escapes ignored in strings: each fails the fuzz. Two survivors are equivalent: `depth <= 0` for `depth === 0` (depth never goes below zero), and dropping the early exit on a second `method` (the final count check refuses it).

## Task 2: the texts, the decision ID and the HTTP JSON-RPC check

**Bodies** (`src/transport/ingress.ts`). One builder emits `{"jsonrpc":"2.0","id":<id or null>,"error":{"code":<code>,"message":"<text> (decision dec_…)"}}`, no `error.data`. `INGRESS_TEXTS` holds §6.1's twelve texts, frozen. The fixed bodies keep their names (`PARSE_ERROR_BODY`, `TOO_LARGE_BODY`, `BATCH_REFUSED_BODY`, `FORBIDDEN_BODY`) with the new texts; `EMPTY_REQUEST_BODY` and `UNREADABLE_REQUEST_BODY` are new; `notJsonRpcBody(id)` and `scanRefusedBody(reason, id, decisionId)` build the rest. `INVALID_REQUEST_BODY` is gone (internal: `src/index.ts` exports no transport symbol). The 401, 404, 405, 415 and 500 answers are untouched, and IG-17 pins their bytes as at 576920b.

**The `id`.** Only the four scan reasons, the hook and not-JSON-RPC call `echoRequestId`, and only on that refusal, so the normal path never runs it. On both transports the echo is read before anything waits, so a refused message's bytes aren't held while its record commits.

**The decision ID.**
- `gate.scanRefused(principal, reason)` returns `Promise<string>`: a fresh `newDecisionId()` every time, also with no usable principal, no evidence or a failing store; with evidence, the `denied` record (`raw_scan.<reason>`) carries that ID and is committed before the answer, as before.
- stdio: `onScanRefused(reason)` returns `string | Promise<string>`; the line is written after it settles, in order, as before. HTTP: `onScanRefused` resolves to the ID before the answer is built.
- Absent, throwing or rejecting callbacks get a fresh ID and are reported as before (stdio `onerror`; HTTP the one warning). `answerDecisionId` also replaces any value that isn't a well-formed decision ID with a fresh one, silently, so nothing but a decision ID reaches the answer (deviation 3).
- `serve.ts` needed no change: its two `onScanRefused` lines already return `gate.scanRefused(…)`.

**HTTP, not JSON-RPC.** `checkBody` runs the SDK's `parseJSONRPCMessage` after the array and object checks. A failure answers −32600, 400, the not-JSON-RPC text, the §6.2 `id`, no decision ID. JSON that isn't an object gets the same text with `id` null (it was `Invalid Request`).
- **The double parse (plan step 4):** the edge still passes the parsed body to the SDK as `parsedBody`, and the SDK's HTTP transport validates `parsedBody` with `JSONRPCMessageSchema.parse` itself; it has no public way to take a message already checked. So a valid request is schema-checked twice. The check costs about 0.6 µs per `tools/call` (a micro-benchmark of `parseJSONRPCMessage` on a refund call with nested arguments, 200,000 runs, while the test suite ran). The latency harness wasn't run locally, per the brief; CI's `latency` job judges it.

**Tests.** New: IG-10 (`test/ingress.test.ts`: texts equal a copy of the signed table; no text has a digit outside `UTF-8`, `UTF-16` and `JSON-RPC 2.0`; member order; `answerDecisionId`), IG-11 to IG-15 on stdio and IG-11 to IG-17 on HTTP (every row with code, status, exact text, `id` and suffix; the decision ID's sources; vectors 1, 29 and 30, and 5 on HTTP; hostile ids: control bytes, DEL, U+202E and U+200B as UTF-8 bytes, 129 bytes, an object, an array; a seeded sentinel property test, 400 stdio messages and 300 HTTP bodies, that finds the sentinel in no answer outside an echoed `id` and checks every echo; non-JSON-RPC objects over HTTP; the five unchanged answers), IG-18 (`test/evidence-records.test.ts`: the answer's decision ID is the record's, on stdio and HTTP through the assembled surfaces, and `scanRefused`'s return). `test/support/ingress-answers.ts` holds the signed texts and the matchers, written out independently of `src/`. All IG tests failed at `14fbad3` except IG-17, which pins bytes that didn't change.

**Old-text tests.** Every test that quoted an old text now quotes the new one. Two assertions changed meaning, as the echo requires: stdio IG-8 and stdio ADR3-T7 asserted "no line has id 2"; a refused request with id 2 now gets a refusal with id 2, so they assert that the refusal is the only line with that id. Two literals in the failing commit were wrong and are fixed in `6d1b629`: a 21-character test decision ID, and a "no digit in any text" check that the signed texts themselves break (`UTF-16`, `JSON-RPC 2.0`).

**CHANGELOG.** "Upgrade notes", new "Phase 20" block: B-20-3 as signed (texts, the HTTP check, the `id`, decision IDs, the HTTP body texts, who must change). The known limit on batches quoted the old text; it now quotes the new one.

## Task 3: the served revision (S3)

**What the plan assumed, and what the SDK offers.** The plan named "the per-request revision a transport carries, which `Server.connect` binds for the 2026-07-28 revision". That is `perRequestClassificationOf(transport)`, documented "Package-internal … Not public API", reading the private `_classification`. And `serveStdio` binds a modern stdio connection with the internal `setNegotiatedProtocolVersion(server, revision)`: `Transport.setProtocolVersion` is never called there, so recording only that would have broken MR-2 on stdio.

**How the version reaches the gate, through public interfaces only:**
- The factory both `serveStdio` and `createMcpHandler` call gets `McpRequestContext.era` (`'legacy' | 'modern'`, public). `gate.newServer(principal, { implicitHandle?, protocol? })` takes a `ServedProtocol` (`src/holds/mrtr.ts`): `{ era, negotiated?: () => string | undefined }`.
- **Modern (2026-07-28):** the served revision is the request's own envelope claim (`ctx.mcpReq.envelope`, `PROTOCOL_VERSION_META_KEY`), which the SDK checked before it built (HTTP) or bound (stdio) the instance. Over HTTP an instance serves exactly that request.
- **Legacy (2025) on stdio:** `MCPackStdioTransport.setProtocolVersion(version)` records what `initialize` negotiated; the SDK's `Server._oninitialize` calls it through `serveStdio`'s connection channel. `serve.ts` passes `negotiated: () => transport.negotiatedProtocolVersion`.
- **Legacy over HTTP:** no handshake on a per-request instance, so no revision, and no prompt, as before.
- `servedRevision(protocol, envelope)` turns that into the `negotiated` argument of `canPromptHold`, which keeps both checks. Its doc names the new source. A server built without `protocol` (in-memory, tests) has no revision and never prompts.
- The `getNegotiatedProtocolVersion` call and its comment are gone. A guard test in `test/mrtr.test.ts` scans `src/` for `.getNegotiatedProtocolVersion(` (failed before, passes now), beside unit tests of `servedRevision` and of the transport's recording.
- `src/transport/http-edge.ts` needed no Task 3 change: the HTTP factory in `serve.ts` passes `{ era: ctx.era }`.

MR-1 to MR-4 pass unchanged on stdio and HTTP, including the 2025 stdio connection that forges the 2026 envelope keys (still `HeldResult`), SDK 1.x clients and legacy-mode SDK 2.x clients. Task 3 is one commit; its guard test was run and seen failing before the change.

## Gates

On this machine (Node 22.23.3, WSL 2, 2026-12-11). Each ran once and passed; none was rerun. The latency harness wasn't run, per the brief.

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 (after each task) |
| Task 1 verify (`test/id-echo.test.ts`) | Exit 0, 41 tests |
| Task 2 verify (seven files) | Exit 0, 488 tests |
| Full suite after Task 2 (`npx vitest run`) | Exit 0: 98 files, 4,342 tests |
| Task 3 verify (`mrtr`, `check-back`, `wrap`, `proxy`) | Exit 0, 250 tests |
| `npm run test:coverage` | Exit 0: 98 files, 4,352 tests passed; statements 99.52% (floor 99%), branches 98%, functions 98.89%, lines 99.79%. `id-echo.ts`, `ingress.ts`, `stdio.ts` and `mrtr.ts` fully covered; the one uncovered spot in each of `gate.ts` (:591) and `http-edge.ts` (:822) predates this plan |
| `npm run check:invisible` | Exit 0, 589 files clean |
| `npx tsx test/harness/rc18-self-check.ts` | Exit 0, 90 passed, 0 failed |
| `npm run test:multi` | Exit 0: 17 files, 64 passed, 1 skipped (run as a precaution: `gate.scanRefused` writes the `denied` record; no journal, duty or evidence code changed) |

## Deviations

1. **Files outside the plan's lists.** `test/raw-scan.test.ts` (in Task 2's verify command, not its file list): its ADR3-T7 and RS-4 tests quoted `INVALID_REQUEST_BODY`. `test/support/ingress-answers.ts` (new): the signed texts and matchers, shared by six test files. Not touched though listed: `src/serve.ts` in Task 2 (types flowed through), `src/transport/http-edge.ts` in Task 3 (the era comes from the factory context).
2. **Task 3's source of the revision** (above): the era from `McpRequestContext` plus the envelope claim, not "the per-request revision a transport carries", which is package-internal. No private field is read, so I judged the board checkpoint not triggered.
3. **A callback value that isn't a decision ID** gets a fresh one, silently. The draft covers absent, throwing and rejecting callbacks only; the gate always returns a well-formed ID.
4. **Old-test assertions changed by the echo** (stdio IG-8 and ADR3-T7, above).

## For the CTO

- The HTTP edge now schema-checks every valid request once more than before (the SDK checks `parsedBody` again); about 0.6 µs, not judged here.
- The prompt decision on a modern instance now rests on the request's own claim; with one modern revision (2026-07-28), that equals what the SDK bound. If the SDK adds a second modern revision, revisit `servedRevision`.
- `docs/` and `README.md` quote none of the texts (checked); the full table lives in the CHANGELOG note and the draft.
