---
phase: 20-adapter-conformance-and-e2e-example
plan: 12a
status: complete
board_checkpoint: not triggered (every command form, output, exit code and the helper's signature and refusals built as signed; the pins it prints are startup's, checked by starting each mode on them)
---
# 20-12a Summary: tool pins without a refusal (`mcpack manifest pins`, `manifestToolPins`; D-20-23 (6), contracts draft §5.2)

An operator no longer copies the manifest's `tools` entries out of a startup refusal. For proxy mode, `mcpack manifest pins --upstream <id> [--env NAME]... [--timeout-ms N] [--json] -- <command> [args...]` starts the upstream's command as proxy mode does, lists its tools and prints the array. For build and wrap mode, the code helper `manifestToolPins(tools, upstream)` computes the same entries from the tools in hand, and `mcpack manifest pins --tools <file> --upstream <local|wrap|id>` does it for a saved `tools/list`. Both pin through the function startup uses (`manifestToolEntry`), and the tests start each mode on what they print.

**Commits** (`plan/20-12a-manifest-pins`, rebased on `feat/20-conformance-e2e` at `226d115`):
- `122d1cd` test(20-12a): the manifest pins round trip, before the command (fails);
- `d4fe41a` feat(20-12a): manifestToolPins, the pins startup computes, for build and wrap mode (Task 1);
- `a4f6003` feat(20-12a): mcpack manifest pins, from a stdio command or a tools file (Task 2);
- `262d023` docs(20-12a): plan summary;
- the CTO's two changes before the merge:
  - `1d189e0` test(20-12a): an upstream's long JSON-RPC error message is cut to 256 bytes after escaping (fails);
  - `3e18582` fix(20-12a): an upstream's JSON-RPC error message is printed escaped and cut to 256 bytes;
  - `125059e` test(20-12a): a 30 s timeout for compaction's delta test;
- this summary's update.

## Task 1: `manifestToolPins` (`src/manifest/manifest.ts`, exported from `src/index.ts`)

`manifestToolPins(tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema?: unknown }[], upstream: string): readonly ManifestToolEntry[]`, as signed. It checks the upstream, then each tool in order, and returns `manifestToolEntry` of each, sorted by name (UTF-16 code unit, the manifest's own order) and frozen. Other members of a tool are ignored, so an SDK `Tool` from `client.listTools()` passes without a cast.

Refusals (`Error`, `MCPack: …`), naming the tool by position and never by value:

| Input | Text |
|---|---|
| upstream | `upstream must be "local" (build mode), "wrap" (wrap mode) or a proxy upstream's ID: a lowercase letter, then up to 63 lowercase letters, digits, "-" or "_".` |
| name | `tools[i].name must be a non-empty string, but it is <kind>.`; `… has a lone (unpaired) UTF-16 surrogate, …`; `… is longer than 128 bytes in UTF-8, …`; `… is an Object.prototype member name, …`; `… is reserved by MCPack's standard tool surface (search_tools, declare_intent, call_tool); …`; `… is also the name of tools[j]; each tool is listed once.` |
| description | `tools[i].description must be a string when given, but it is <kind>.` |
| inputSchema | `tools[i].inputSchema isn't JSON, …`; `… has a key|a string with a lone (unpaired) UTF-16 surrogate, …, so the manifest can't pin it.` |
| shape (beyond the signed list, deviation 6) | `tools must be an array …`; `tools[i] must be a tool object { name, description?, inputSchema? }, …`; `tools[i] could not be read.` |

Tests (`test/manifest.test.ts`, "manifestToolPins (§5.2)", 40): build mode's tools give exactly the entries startup prints for `"tools": []`, and the server starts on them; a wrapped SDK server listing five tools over three pages gives startup's entries, and `mcpack()` starts on them; code-unit order; ignored members; absent schema and description; 128-byte names; every refusal with a sentinel value that never appears in a message.

## Task 2: `mcpack manifest pins` (`src/manifest/pins.ts`, `src/journal/tool.ts`)

**From a command.** `pinsFromUpstream` starts the command through `UpstreamStdioTransport` with `upstreamEnv(--env names)` (`PATH` plus each name, D-18-30; no shell), connects an SDK client with proxy mode's client name, and reads every page of `tools/list` by `listAllTools`' rules: a raw request per page; a name already listed is skipped on a later page; stop on a missing, empty or repeated cursor or after `MAX_TOOL_LIST_PAGES` (1,000). It then pins through `manifestToolPins` and closes the client and the transport in `finally` (stdin end, `SIGTERM` after 2 s, `SIGKILL` after 2 s more). It returns only once the child has exited. A failed page is never taken for `[]`.

| Exit | When | Message (after `mcpack: `) |
|---|---|---|
| 3 | JSON-RPC error on a page | `the upstream answered tools/list (page p) with JSON-RPC error <code>: <its message>`: the upstream's own message, escaped as every printed line is, then cut past 256 UTF-8 bytes and ended with "…" (`PINS_UPSTREAM_MESSAGE_MAX_BYTES`; never inside a character or an escape) |
| 3 | Malformed list | `the upstream's answer to tools/list (page p) isn't a valid tools/list result` (the SDK's validator text, which quotes the answer, is not printed) |
| 3 | A tool `manifestToolPins` refuses | `the upstream's tools can't be pinned: tools[i]…` (`i` counts across pages) |
| 4 | Not started | `the upstream's command could not be started (ENOENT)` (the error code only, never the command line) |
| 4 | No handshake answer | `the upstream didn't answer the MCP initialize handshake within N ms` |
| 4 | Exited, closed or refused the handshake | `the upstream did not complete the MCP initialize handshake: it exited, closed its output or refused` |
| 4 | No page answer / stopped | `the upstream didn't answer tools/list (page p) within N ms`; `the upstream stopped before it answered tools/list (page p): …` |
| 4 | Client peer missing | `manifest pins with a command needs the optional peer dependency @modelcontextprotocol/client. …` |

**From a file.** `pinsFromFile`: unreadable is 4 (`the tools file "<path>" can't be read (<code>)`); not UTF-8, not JSON, not an array, or a refused tool is 3. Values are never echoed.

**Output.** Plain: `[`, one `asciiJson(entry, 0)` per line with commas, `]` (`[]` when empty), ASCII only (`\u` escapes the manifest reads back exactly). `--json`: `asciiJson({ upstream, tools })`. `asciiJson` gained an `indent` parameter (default 2, so its callers are unchanged).

**Parser.** `manifest pins` is the only command with no operand (`CommandSpec.operand: null`), the only one where `--` ends the options (the command after it reaches `run` as a fourth argument), and `--env` is the only option that may repeat (`REPEATABLE`). Before `--`, only `manifest pins` may appear. Usage errors (exit 2): `--upstream` missing or repeated; both forms; neither (no `--`); nothing or `''` after `--`; `--env`/`--timeout-ms` with `--tools`; a bad `--upstream`; an `--env` that isn't `[A-Z_][A-Z0-9_]*` (never echoed: `TOKEN=secret-value` is refused without it); `--timeout-ms` not a whole number 1 to 600,000. Every other command's operand and option handling is unchanged (tested: `--` before an operand, `--json` after it).

**Test upstream modes** (`test/support/proxy-upstream.mjs`): `paged` (three pages; page 3 repeats `echo` with another description and names cursor `p2` again), `endless`, `env-tools`, `duplicate-name`, `lone-surrogate`, `malformed-list`, `list-error`, `list-error-page-2`, `exit-on-list`, `silent`, `silent-list`. The existing modes are unchanged.

**Tests** (`test/cli-mcpack.test.ts`, BIN-8, 60). Each upstream run checks that every pid the fixture logged is gone when the command returns. Cleanups SIGKILL any survivor by PID. Acceptance, item by item:
- proxy-sdk-upstream: exit 0, and the printed array in a manifest starts `createMCPackProxy`;
- `paged`: all five tools (the page-3 repeat skipped, as startup skips it), and the proxy starts on them; `endless`: exactly 1,000 tools, and the proxy starts on them;
- exit 3: `list-error`, `list-error-page-2`, `malformed-list`, `lone-surrogate`, `duplicate-name`; and the upstream's message bounded: 256 bytes whole, 257 cut to 253 and "…", a 200 KB message with an ESC escaped first and cut between characters, an escape at the limit left out whole (the fixture reads the message from `--message-file`: a 200 KB argument passes Linux's 128 KiB per-argument limit);
- exit 4: a missing command; `silent` with `--timeout-ms 500`; `silent-list` (3,000 ms, so the handshake fits on a slow runner); `exit-early`, `error-on-initialize`, `exit-on-list`; the missing peer (nothing started);
- `stubborn` (ignores stdin end and `SIGTERM`): killed before the command returns, about 4 s;
- exit 2: 30 usage cases (repeated `--upstream`, missing `--`, both forms, …); other commands unchanged;
- `--env`: the child sees `PATH` and the named variables only; `isEnvName` matches `readUpstreams`' rule on 11 names;
- `--tools`: `local` entries equal `manifestToolPins` and `createMCPackServer` starts on them; `wrap`, `--json`, names outside ASCII; unreadable (ENOENT, EISDIR) 4; not UTF-8, not JSON, not an array, refused tools 3.

## Same pins as startup

Startup computes each entry with `manifestToolEntry` over the tools it lists (`listAllTools` in proxy and wrap mode, the configured tools in build mode). `manifestToolPins` calls that function on the same values, and `listEveryPage` follows `listAllTools`' rules. Checked by starting each mode on the printed pins: build (`--tools … local` and the helper), wrap (the helper over a three-page server), proxy (an SDK upstream, `paged` and `endless`), plus equality with startup's own refusal entries for build and wrap. A manifest pin that differed would stop startup with the drift refusal.

## Gates

Node 22.23.3, WSL 2, 2026-12-11, one chain after the last rebase, on `226d115` (8 cores, shared with other plans' suites: load average 6 to 7).

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Task 1 verify (`test/manifest.test.ts test/build.test.ts test/wrap.test.ts`) | Exit 0: 3 files, 318 tests |
| Task 2 verify (`test/cli-mcpack.test.ts test/manifest.test.ts`) | Exit 0: 2 files, 311 tests |
| `npm run test:coverage` | Exit 0: 100 files, 4,669 tests; statements 99.52% (floor 99%), branches 98.06%, functions 98.93%, lines 99.79%. `src/manifest/manifest.ts` and `src/journal/tool.ts` 100% statements; `src/manifest/pins.ts` 98.71% (a start error without a code, a read error without a code, the `client.close()` catch) |
| `npm run test:multi` (two suites drive the `mcpack` parser) | Exit 0: 18 files, 66 passed, 1 skipped |
| `npm run check:invisible` | Exit 0: 612 files clean |
| Private terms (`grep -c -i -f`) on all 10 files in the diff | 0 hits each |

Latency was not run locally (engineer rules); nothing on the call path changed.

One earlier chain, on `37eac5f`, failed one test outside this plan: `test/compaction.test.ts`, "batches written while the draft is built (the delta) are in the snapshot exactly once…", timed out at the default 5 s. Alone it passes in about 4.1 s (three runs of the file, 66 of 66 each). Under the full suite on a loaded machine it went past 5 s. This plan doesn't touch `src/journal/compaction.ts`. It passed in the chain above. At the CTO's request (`125059e`), that test now has an explicit 30 s timeout; nothing else in the file changed.

**After the CTO's two changes**, at `125059e` on the same base (`226d115`): `npm run typecheck`, `npm run typecheck:test` and `npm run build` exit 0; `npx vitest run test/cli-mcpack.test.ts test/compaction.test.ts` exit 0, 2 files, 246 tests; `npm run check:invisible` exit 0, 613 files clean; private terms 0 hits in each changed file. No full coverage run, as agreed.

## Deviations

1. **Accepted by the CTO (plan check n4):** `--timeout-ms` takes a whole number from 1 to 600,000. The signed text gives only the default (30,000).
2. **The timeout is per answer**: the handshake and each page get `--timeout-ms` each, not the run as a whole. This matches "didn't answer within"; a 1,000-page upstream can take longer than the limit in total.
3. **Files outside the plan's list**: `test/support/proxy-upstream.mjs`, new modes and the `--message-file` option only, for the acceptance items (paged, list errors, silent, and so on); `test/compaction.test.ts`, one test's timeout (approved by the CTO).
4. **`manifestToolEntry`'s parameter type widened** to `inputSchema?: unknown` (type only; the body is unchanged).
5. **New exports, not from `src/index.ts`**: `isManifestUpstream` (manifest.ts); `pinsFromUpstream`, `pinsFromFile`, `isEnvName`, `PINS_DEFAULT_TIMEOUT_MS`, `PINS_MAX_TIMEOUT_MS`, `PINS_UPSTREAM_MESSAGE_MAX_BYTES`, `PinsOutcome`, `UpstreamPinsOptions` (pins.ts); `asciiJson`'s `indent` parameter.
6. **Shape refusals beyond the signed list** in `manifestToolPins`: `tools` not an array, an element not an object, an element that throws when read. The signature already types these out; JavaScript callers get a named refusal instead of a `TypeError`.
7. **Classes the draft leaves open**: a handshake answered with a JSON-RPC error, an upstream that exits during `tools/list`, and a missing client package are exit 4 (the command "didn't answer"); a `--tools` file that isn't UTF-8 is exit 3 (it isn't JSON).
8. **The upstream's stderr is passed through**, as in proxy mode (documented in `docs/manifest.md`).
9. **The listing loop is a copy** of `listAllTools`' rules in `pins.ts`, rather than a change to `src/backend.ts`. Startup falls back to `[]` on a failed first page and pins must not, so sharing the loop would have meant changing proxy and wrap startup. Proxy mode's client name (`{ name: 'mcpack-proxy', version: '0.0.0' }`, not exported) is also duplicated. The proxy-start tests tie the two loops together.
10. **Other commands' refusals for the new options**: `--upstream`, `--env`, `--timeout-ms` and `--tools` given to another command now get `--X does not apply to <command>` instead of `Unknown option '--X'`; both are exit 2 (CHANGELOG notes it).

## ADR change log (for the Phase 20 revision)

- **New (D-20-23 (6), §5.2):** `mcpack manifest pins`, both forms, as signed; `--timeout-ms` 1 to 600,000 and per answer; exit 4 also for a refused handshake, an upstream that stops during listing and a missing client package; a failed page is never `[]`.
- **New:** `manifestToolPins` in the public API (`[PUBLIC, STABLE]`, since v2.0), with the shape refusals in deviation 6.
- **New (CTO decision):** in exit 3 for a JSON-RPC error, the upstream's own message is printed, escaped and cut to 256 UTF-8 bytes after escaping, ending with "…" when cut.

## For the CTO

- **Rebase:** four times, as the phase branch moved (`0ef46d0` 20-05a/b, `f064827` 20-11b, `37eac5f` 20-10, `226d115` 20-07a/b). `src/index.ts` merged cleanly each time: 20-05a's exports are in another block. `CHANGELOG.md` conflicted with 20-11b's and 20-10's entries in the same Phase 20 block; all were kept, theirs first, then this plan's. If the branch moves again before the merge, `CHANGELOG.md` is the likely conflict, resolved the same way.
- **20-12b** touches `src/journal/tool.ts` after this. This plan changed `OPTIONS`, `Values`, `CommandSpec` (`operand: string | null`, a fourth `run` argument), the duplicate-option check (`REPEATABLE`), `run()`'s operand handling, `GROUPS`, `MCPACK_USAGE` and the module comment.
- **Decided (CTO):** an upstream's JSON-RPC error message is printed, because it is the operator's own upstream and the only clue to why listing failed. It is escaped and cut to 256 bytes after escaping, ending with "…" when cut (`3e18582`). The SDK's validator output for a malformed list is still not printed.
