---
phase: 18-gate-pipeline-and-declared-plans
plan: 18
status: complete
requirements: [REQ-v2-proxy-upstreams, R-31]
decisions: [D-18-09, D-18-30, D-18-14, D-18-28, D-18-07, D-18-36]
---

# 18-18 Summary: proxy mode with one stdio upstream, `createMCPackProxy`

Branch `feature/18-18-proxy`, from `feat/18-gate-pipeline` at 92256c6. That branch then moved (18-16 merged, 76a6ec1) and was merged in with a merge commit (b44c4e5); no file overlapped. Node 22.23.3.

| Commit | What |
|---|---|
| 292ca0d | `feat(18-18): MCPack's own stdio transport for proxy upstreams` |
| d266d44 | `feat(18-18): share wrap mode's client backend with proxy mode` |
| a005a2f | `feat(18-18): evidence records name the proxy's upstream` |
| a68e339 | `feat(18-18): proxy mode with one stdio upstream, createMCPackProxy` |
| a9c6ee9 | `test(18-18): proxy mode: PX-1 to PX-5, RA-11 (proxy), RD-11 (_meta)` |
| b44c4e5 | `merge(18-18): bring in feat/18-gate-pipeline (18-16 merged)` |
| 79db48b | `docs(18-18): summary` |
| 7fe9bf3 | `feat(18-18): IE-2 allows PROXY_CLIENT_INFO by name (review round 1)` |
| ef015e7 | `test(18-18): no process outlives its proxy test (review round 1)` |
| (this) | `docs(18-18): review round 1 in the summary` |

Each commit, checked out alone in a scratch worktree, typechecks (source and tests).

## The config shape

```ts
await createMCPackProxy({
  roles, defaultRole, identity, rulebook, keys, /* … every MCPackConfig key */
  upstreams: [{
    id: 'tracker',            // a lowercase letter, then up to 63 of [a-z0-9_-]
    transport: 'stdio',       // required; 'http' is refused (PX-4)
    command: 'node',          // run without a shell; looked up on PATH, or a path
    args: ['server.js'],      // optional, strings
    env: ['TRACKER_TOKEN'],   // optional: names to copy from MCPack's env (D-18-30)
    cwd: 'services/tracker',  // optional; default MCPack's own
  }],
});
```

- `MCPackProxyConfig extends MCPackConfig { upstreams: readonly UpstreamConfig[] }`. The type allows a list, so several upstreams (v2.x) need no type change; this release refuses anything but one at run time.
- `PROXY_CONFIG_KEYS` = `MCPackConfig`'s keys plus `upstreams`. `name` and `version` come from the upstream's `initialize`, as in wrap mode, so they are refused rather than ignored. `tools` is refused too: proxy mode has no fallback list (decision 3).
- Entry keys: `id`, `transport`, `command`, `args`, `env`, `cwd`. Anything else is refused.

**Checked before anything is started** (`assertConfigKeys` and `readUpstreams`; each key read once, as in QA W8-L5):

| Case | Refusal |
|---|---|
| `upstreams` missing | `MCPack: proxy mode needs config.upstreams, holding exactly one upstream: [{ id, transport: 'stdio', command }].` |
| not an array | `MCPack: config.upstreams must be an array holding exactly one upstream, but it is <kind>.` |
| 0 or 2+ entries | `MCPack: config.upstreams must hold exactly one upstream, but it is empty` / `holds N` `; several upstreams arrive in v2.x.` |
| `transport: 'http'` | exactly `MCPack: HTTP upstreams arrive in a later release; use a stdio upstream.`, before anything else about the entry |
| other transports | `MCPack: config.upstreams[0].transport must be 'stdio', but it is …` |
| unknown entry key | `MCPack: config.upstreams[0] has the unknown key "x"; it accepts "id", "transport", "command", "args", "env", "cwd".` |
| bad `id` | `… .id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".` |
| empty `command`, or NUL | `… .command must be a non-empty string without NUL characters.` |
| `args` | `… .args must be an array of strings …` / `… .args[i] must be a string without NUL characters.` |
| `env` name | `… .env[i] is not a variable name: names match [A-Z_][A-Z0-9_]*. List the names of variables to copy from MCPack's environment, never their values.` |
| `cwd` | `… .cwd must be a non-empty string without NUL characters when given.` |

No refusal repeats a command, an argument, an `env` entry or a directory, because they may carry secrets (an `env` entry written as `NAME=value`, a `--token=` argument). Only the transport value and key names are echoed.

**After the upstream started.** Every other refusal stops the child before the promise rejects, and its PID is gone by then:

| Case | Refusal |
|---|---|
| spawn failure | `MCPack: upstream "<id>" could not be started (ENOENT).` (Node's code only; no cause attached, because Node's spawn error lists the arguments) |
| exit, closed output or an error answer before the handshake completes | `MCPack: upstream "<id>" did not complete the MCP initialize handshake: it exited, closed its output or refused.` |
| no tools | `MCPack: no tools found on upstream "<id>".` |
| anything `assemble` or `startAssembled` refuses | the usual text: reserved names, reserved arguments (`assertNoReservedArguments` runs on the upstream's list, tested), roles, identity, the D-18-07 store guard, keys |

## The env approach: (a), an MCPack-owned stdio client transport

`src/transport/upstream-stdio.ts`, `UpstreamStdioTransport implements Transport` (the SDK's public interface, from the required peer `@modelcontextprotocol/server`; nothing from `core`).

**Why (a), not (b).** Option (b) would override every `DEFAULT_INHERITED_ENV_VARS` name with `undefined`:
- **It depends on the SDK's internals staying as they are**: the merge order of `{ ...getDefaultEnvironment(), ...env }`, the exported list matching what `getDefaultEnvironment` reads, and Node skipping `undefined` values (documented in Node). A later 2.x that adds a source of defaults would leak silently on every platform CI doesn't run.
- **The SDK spawns through `cross-spawn`**, which on Windows runs `.cmd`, `.bat` and shebang commands through `cmd.exe /d /s /c`: a shell, which D-18-30's "nothing else" and `shell: false` are meant to exclude.
- **The SDK's `close()` doesn't wait for the child**: it resolves after sending `SIGKILL` without awaiting exit. `destroy()` and the startup-failure paths need "the PID is gone", and the tests assert it.

Option (a) costs one file (about 360 lines with docs, 100% covered). It builds the child's environment itself and owns the shutdown.

**What it does:**
- Spawns with exactly the env it is given, nothing merged, `shell: false`, stdio `['pipe', 'pipe', 'inherit']`, `windowsHide`.
- Reads newline-delimited JSON-RPC at the `Buffer` level: `\r` stripped, empty lines skipped, a pending-line buffer that grows geometrically up to `UPSTREAM_MAX_MESSAGE_BYTES` (10 MiB, the SDK's own default) and is released after a large message.
- A message over the limit closes the transport and stops the child. A line that isn't strict UTF-8, JSON or a JSON-RPC message (the SDK's `parseJSONRPCMessage`) is reported through `onerror` with a fixed text, never its content, and skipped.
- `close()` ends stdin, sends `SIGTERM` after `UPSTREAM_CLOSE_GRACE_MS` (2 s), then `SIGKILL` after `UPSTREAM_TERM_GRACE_MS` (2 s), and resolves only once the child has exited. These are the SDK's own grace values.
- A child that exits by itself closes the transport once, after the rest of its output is read. That wait is bounded by the close grace, in case a grandchild still holds stdout.
- A spawn failure rejects `start()` with `UpstreamStartError`, which carries Node's code only.

**One SDK fact this relies on.** An SDK 2.4 `Client` that isn't given `versionNegotiation` runs the plain 2025 `initialize` (mode `'legacy'` is the default) and sends no `server/discover` probe. That matters because the SDK's `'auto'` mode probes in place on any transport other than its own base `StdioClientTransport`, and servers that exit on a pre-`initialize` request would die. Wrap mode's client has no negotiation option either; proxy mode keeps it so (carry item: modern-only upstreams).

**The environment** (`upstreamEnv`, D-18-30): `PATH`, then each listed name, copied from `process.env` when set. A listed but unset name is skipped, `PATH` itself is skipped when unset, and duplicates are kept once. Nothing else reaches the child.

## What changed

- **`src/transport/upstream-stdio.ts` (new).** The transport above.
- **`src/backend.ts`.** `createWrapBackend`'s client half became `connectClientBackend(inner, transport, { fallbackTools?, noTools, defaultServerInfo, connectError? })`. Wrap and proxy share:
  - the paged tools/list snapshot with `notifications/tools/list_changed` ignored;
  - forwarding with only MCPack's own `_meta` (`mcpack/idempotency-key`, `mcpack/execution-id`);
  - `WRAP_CALL_TIMEOUT_MS`, the result checks and `close`.

  `loadClientClass(importClient, missing)` loads the optional peer with each mode's message. `createWrapBackend` keeps its texts, order and `mcpack-wrap` default; the wrap, wrap-backend, dead-letter, serve and passthrough suites pass unchanged. `readOnce` and `ownKeysOnce` are exported (internal) for the upstream snapshot.
- **`src/proxy.ts` (new).**
  - `readUpstreams` and `upstreamEnv`.
  - `createProxyBackend(upstream)`: the transport plus a `Client` named `mcpack-proxy`, through `connectClientBackend`. On any failure the child is stopped before the rejection. The backend's `close` closes the client, then the transport.
  - `createMCPackProxy(config)`: the snapshot, the key and entry checks, the backend, then `assemble(…, { configKeys: PROXY_CONFIG_KEYS, upstream })` and `startAssembled`. Any refusal closes the backend.
- **`src/serve.ts`.**
  - `PROXY_CONFIG_KEYS` beside `WRAP_CONFIG_KEYS`.
  - `assertConfigKeys` (the `readOptions` text, so proxy mode checks before spawning).
  - `assemble`'s optional `input.upstream: { id }`, which wraps the store with `withUpstreamEvidence`.
- **`src/state/store.ts`, `src/state/records.ts`.** `EvidenceRecord.upstream?: string`, and `withUpstreamEvidence(store, upstreamOf)` (decision 1).
- **`src/types.ts`, `src/index.ts`.** `UpstreamConfig` and `MCPackProxyConfig`; `createMCPackProxy` exported.
- **`test/serve.test.ts`.** The W6-L1 key pin now covers `PROXY_CONFIG_KEYS`.

## Tests: `test/proxy.test.ts` (77)

**The upstreams.**
- `test/support/proxy-upstream.mjs`: plain JavaScript, no SDK, started with `process.execPath`; it starts in tens of milliseconds. It logs `start` (with its PID), every `tools/call` (arguments, their JSON as received, `_meta`), `sigterm` and `stdin-end` to a file the test reads.
  - Tools: `echo`, `env_report`, `die` (exits without answering), `issue_refund`, `note`.
  - Modes: `exit-early`, `exit-on-initialize`, `error-on-initialize`, `no-tools`, `reserved-argument`, `reserved-name`, `stubborn`; and `--fail-first=<tool>`.
- `test/support/proxy-sdk-upstream.mjs`: a real SDK 2.x `Server` on the SDK's `StdioServerTransport`.

**PX tests.**
- **PX-1.** Over `serveStdio` with roles:
  - the server name and version come from the upstream;
  - `tools/list` is the standard surface, and `search_tools` finds role tools and never `note`;
  - calls reach the upstream, directly and through `call_tool`;
  - `note` (out of role) is `Unknown tool: note` both ways, and the upstream never sees it.

  Also: a real SDK 2.x stdio server as the upstream (its PID gone after `destroy()`); `name`, `version` and `tools` refused before spawning; the key set.
- **PX-2.** Two entries and `[]` refused with the v2.x wording, nothing spawned; a missing or non-array `upstreams` refused too.
- **PX-3.**
  - The parent sets `HOME`, `USER`, `SHELL`, `TERM` and `LOGNAME`, plus a listed and an unlisted variable, with the listed name given twice and an unset name listed. The child's `Object.keys(process.env)` is exactly `['MCPACK_PX_LISTED', 'PATH']`.
  - `HOME` and `TERM` arrive only when listed.
  - With no `PATH` in the parent, the child has an empty env.
  - Eight invalid names are refused without being repeated and nothing is spawned: lowercase, a leading digit, a dash, `NAME=value`, empty, non-ASCII, a number, null.
  - Also a non-array `env`, and `upstreamEnv` itself.
- **PX-5.**
  - A random canary under a new name and under `HOME` is absent from the whole child env (keys and values) when not listed. Listing the new name brings in that one only; listing `HOME` brings in that one only.
  - A refusal after spawn (no tools), with the canary listed and in an argument, repeats neither in the message, stack or cause, and the child is gone.
- **PX-4.**
  - The exact message for `transport: 'http'`, with a `url`, without an `id`, and with an invalid `id` and extra keys; nothing spawned.
  - `sse`, a missing transport and a number get the stdio-only refusal.

**RA-11 and RD-11.** These run in enforce mode with a rulebook, through `createProxyBackend`, then `assemble` with `createTestMemoryStateStore()` (D-18-07, D-18-36), then `startAssembled` and `servingSurface`, over stdio. `issue_refund` is held from 10,000 and its target is canonicalised (`trim`, `casefold`) with `onVariant: 'forward'`.
- **RA-11 (proxy), direct.** Direct and `call_tool` calls with `'  INV-7 '` and `'Inv-8'` reach the upstream as exactly `{"amount":500,"invoice_id":"inv-7"}` and `{"amount":600,"invoice_id":"inv-8"}`.
  - The caller's `_meta` forges `mcpack/idempotency-key`, `mcpack/execution-id` and `mcpack/operation-id`, plus another key. The upstream gets no `_meta` at all, and nothing forged appears anywhere in its log.
- **RA-11 (proxy), run on approval.** A held call with the forged `_meta` is approved. The run's `_meta` holds exactly MCPack's two keys: an `mcpack-idk2-…` idempotency key and an `exe_…` ID. Its arguments are canonical, and the check-back returns the upstream's answer.
- **RD-11 (_meta).** The first run returns a tool error (`sideEffects: 'once'`), leaving an uncertain dead letter; the operator re-dispatches.
  - The upstream's two `_meta` execution IDs equal the first execution and `newExecutionId`.
  - Both carry the one key the dead-letter view shows (`mcpack-idk2-…`).
  - The arguments are byte-identical and canonical, and the key is not in them.
- **Upstream ID in evidence.** Every `issue_refund` record carries `upstream: 'payments'` and stays frozen: `authorized`, `approval`, `completed` and the rest. A unit test checks `withUpstreamEvidence`:
  - only `evidence/` records whose tool the upstream serves are stamped (`declare_intent` and other keys are not);
  - the clock is kept when present and absent otherwise;
  - a batch with nothing to stamp passes through as the same object.

**Startup failures, lifecycle and the transport.**
- **Startup failures.**
  - ENOENT names only the upstream and the code, not the command or a `--token=` argument; so does a missing `cwd`, with nothing spawned.
  - `exit-early`, `exit-on-initialize` and `error-on-initialize` give the handshake refusal, with the PID gone when the promise rejects.
  - These also stop the child before the promise rejects: no tools, a reserved argument, a reserved name, a `defaultRole` that isn't a role, and enforce mode with a rulebook on the in-memory store.
  - A start failure without a code; the shared client half rethrowing an unmapped connect failure (wrap's path); a missing client peer, refused before anything is spawned.
- **Lifecycle.**
  - `destroy()`: the PID is gone, and the upstream was asked through stdin end, not signalled.
  - Death mid-run: `Tool "die" failed: …`, then `Tool "echo" failed: …`. The gate stays up, `search_tools` works, and the upstream is not restarted (one `start` in its log).
  - A stubborn upstream ignoring stdin end and `SIGTERM` is `SIGKILL`ed. `close()` resolves with the PID gone, and the log shows `stdin-end` and `sigterm`.
- **The transport.**
  - Framing across reads, CRLF, empty lines and a 40 KB message; the skip errors, which never repeat the line.
  - An over-long message closes the transport and stops the child, and nothing sent while closing is read.
  - An `onmessage` that throws (a non-`Error`) is reported.
  - The `start`/`send`/`close` order rules.
  - Exit by itself; a grandchild holding stdout (`onclose` after the grace; the grandchild is then killed by the test); `SIGTERM` stopping a child that ignores stdin end; EPIPE on send.
  - Spawn errors carry the code only.

**Process hygiene.** Spawned-process tests have 30 s timeouts. Only the grace and escalation tests use short graces (100 to 200 ms), because their subject is that timeout. Every env change is restored in `afterEach`.
- No process outlives its test (review round 1). After each test's cleanups, every fixture upstream that logged a start must have a PID that is gone; `destroy()` stops a child in the background.
- The grandchild that holds a child's stdout writes its PID to a file in the test's temp dir. The test kills it and asserts it is gone; a cleanup registered before anything starts does the same if the test fails part way.
- Three back-to-back runs left no fixture or grandchild process alive.

## Decisions and deviations (for the CTO)

1. **The upstream ID in evidence goes through a store wrapper, not the builders.**
   - Evidence is built at 12 `buildEvidenceRecord` sites in 6 modules (hold store, quotas, plan store, hold admission, approval queue, dead letters), each with its own options. Threading an upstream ID through them was not a small additive change.
   - Every one of them commits through the gate's single store, so `assemble`, given `input.upstream`, wraps that store. `withUpstreamEvidence` adds `upstream` to each `evidence/` record whose `tool` the upstream serves, as a new frozen object, before the inner store's `commit`. It forwards everything else, including the gate clock.
   - Build and wrap mode never get the wrapper, and no builder changed. Phase 19's journal would hash the stamped record, because stamping happens before `commit`.
   - Files: `src/state/store.ts` (field), `src/state/records.ts` (wrapper), `src/serve.ts` (3 hunks). It is its own commit (a005a2f), so it reverts cleanly if you prefer threading or no field.
   - Hold events (outbox) don't carry the upstream.
2. **RA-11 and RD-11 are tested through `createProxyBackend` + `assemble`, not `createMCPackProxy`.** Enforce mode with a rulebook needs the test-only store, which only `assemble` takes; adding a `store` option to the public entry point would widen the API. `createMCPackProxy` itself refuses enforce plus rulebook on the memory store (tested), as build mode does until Phase 19.
3. **No `tools` fallback in proxy mode.** Wrap mode accepts `tools` when a wrapped server's first tools/list page fails. For a spawned upstream, an empty or failing list is a startup failure (the brief's "no tools"), so `tools` is refused.
4. **`transport` is required.** No default to `'stdio'`, so the entry reads the same when HTTP arrives.
5. **The `id` format** is `^[a-z][a-z0-9_-]{0,63}$`. Neither ADR-002 nor ADR-004 names one. Lowercase only, so evidence never holds two spellings of one upstream.
6. **The handshake refusal is one fixed text.** It doesn't distinguish "exited" from "answered with an error" and drops the SDK's error, which could carry the upstream's own error text. The upstream's stderr (inherited) is where its reason appears.
7. **`PROXY_CLIENT_INFO` is on IE-2's allow-list** (review round 1). IE-2's static guard flags any identifier containing `clientinfo` under `src/`. The first version renamed the constant (`PROXY_IMPLEMENTATION`) to get past it, which hid the exception. It is `PROXY_CLIENT_INFO` again, and `HANDSHAKE_ALLOWED` in `test/guards.test.ts` names it for `src/proxy.ts`, beside `WRAP_CLIENT_INFO`. It is the name and version the proxy's client sends to the upstream, and the fallback server info; nothing reads it back.
8. **stderr is always inherited.** There is no option, as the brief says "defaults to inherit". A `stderr: 'inherit' | 'ignore'` entry key is an easy later addition (carry).
9. **RD-11's first run ends with a tool error, not a handler timeout.** The gate form uses a 50 ms timeout. The tool-error path (`once` gives an uncertain dead letter) reaches the same re-dispatch with no timing in the test.
10. **Upstream lines that aren't JSON-RPC are skipped, not fatal,** as in the SDK. They are reported through the transport's `onerror`, which the SDK `Client` drops. A request whose reply was mangled waits like any unanswered request: the caller's timeout governs, or `handlerTimeoutMs` for a tool with a rulebook entry. An over-long message is fatal.

## ADR-004 change log for Phase 20 (D-18-14)

- `EvidenceRecord.upstream?: string`: optional, proxy mode only; the configured ID of the upstream that serves `tool`. Absent in build and wrap mode and on records about no upstream tool. Added when the record is committed (`withUpstreamEvidence`, accepted in review round 1).
- **Phase 19 note:** the journal must hash an evidence record after the stamp. `withUpstreamEvidence` wraps the store, so the journal's `commit` receives the stamped record and assigns the chain fields and `hash` over it, `upstream` included. A journal that hashed records elsewhere, before `commit`, would leave `upstream` outside the hash.
- Item 6 (`upstreams` config, D-18-09) and item 17 (`upstreams[].env: string[]`, D-18-30), now concrete:
  - `UpstreamConfig { id; transport: 'stdio'; command; args?; env?; cwd? }`;
  - `MCPackProxyConfig extends MCPackConfig { upstreams: readonly UpstreamConfig[] }` (exactly one in Phase 18);
  - the id format; the name pattern `[A-Z_][A-Z0-9_]*`; `PATH` always copied when set.
- ADR-002 §2's proxy mode gets its entry point: `createMCPackProxy(config): Promise<MCPackServer>` (async, D-18-28).
- The upstream wire: the same `_meta` keys as wrap mode (`mcpack/idempotency-key`, `mcpack/execution-id`), and never anything of the caller.

## Public API additions

From `src/index.ts`:
- `createMCPackProxy(config: MCPackProxyConfig): Promise<MCPackServer>`;
- types `MCPackProxyConfig` and `UpstreamConfig`.

Internal exports, not public: `PROXY_CONFIG_KEYS`, `assertConfigKeys`, `connectClientBackend`, `loadClientClass`, `ClientBackend`, `readOnce`, `ownKeysOnce`, `withUpstreamEvidence`, `readUpstreams`, `upstreamEnv`, `createProxyBackend`, `ProxyBackend`, `ProxyUpstream`, `PROXY_PEER_MISSING`, `HTTP_UPSTREAM_REFUSED`, `UpstreamStdioTransport`, `UpstreamStdioOptions`, `UpstreamStartError`, `UPSTREAM_MAX_MESSAGE_BYTES`, `UPSTREAM_CLOSE_GRACE_MS`, `UPSTREAM_TERM_GRACE_MS`.

No new dependency (root `package.json` unchanged), and no env var of MCPack's own. README and `docs/docs.md` are untouched (proxy docs are 18-21's).

## Gates (Node 22.23.3; first on the merged tree b44c4e5, then again after review round 1 at ef015e7)

- `npm run typecheck`, `npm run typecheck:test`, `npm run build`, `cmp README.md docs/docs.md`, and `npm run check:invisible` (190 files clean): pass.
- `npm run test:coverage`: 66 files, 3,049 tests pass; statements 99.84% (7,761/7,773). The branch was 99.83%; `proxy.ts` and `upstream-stdio.ts` have no uncovered statement or branch.
- `npm --prefix packages/mcpack-oidc run test:coverage`: 416 tests, 100%.
- The plan's whole verify loop, with the PX-1, PX-2, PX-3, PX-5, PX-4, RA-11 and RD-11 greps: exit 0.
- `npx tsx test/harness/ph2-timing.ts`: exit 0, PASS (3 repeats).
- `npx tsx test/harness/latency-v2.ts --gated --quick`: exit 0, not judged (quick, one sample, shared machine).
  - Gp′: N=1 0.335 ms, N=32 24.897 ms (after review round 1: 0.691 / 23.142 ms).
  - G0′: N=1 0.206 ms, N=32 1.091 ms (after review round 1: 0.368 / 1.509 ms).
  - The same quick run on the phase head without this plan (76a6ec1) gave Gp′ N=32 24.367 to 24.941 ms, so the N=32 figure is the machine.
  - The harness is build mode; this plan adds nothing to its hot path (the evidence wrapper exists only in proxy mode).
- The privacy grep over `git ls-files` prints nothing, and commit messages were checked the same way. No absolute local paths.

## Review round 1 (CTO)

**Fixes.**
1. **IE-2 (required).** `PROXY_IMPLEMENTATION` is renamed back to `PROXY_CLIENT_INFO`, and `HANDSHAKE_ALLOWED` in `test/guards.test.ts` gains `['src/proxy.ts', new Set(['PROXY_CLIENT_INFO'])]`, with a doc bullet beside `WRAP_CLIENT_INFO`'s: the name and version the proxy's client sends to the upstream, and the fallback server info; nothing reads it back. The constant's own doc says the same and points at the guard. Commit 7fe9bf3; `test/guards.test.ts` was edited for this entry only.
2. **No process outlives its test (nit).** The grandchild test now learns the PID from a file in its own temp dir, kills the grandchild in the test and asserts it is gone, with a safety-net cleanup registered before anything starts. Every fixture upstream's PID must also be gone after its test's cleanups. Commit ef015e7.

**Decisions answered.**
- The upstream ID in evidence through `withUpstreamEvidence`: accepted. It is recorded above as an ADR-004 change-log item, with the Phase 19 note that the journal hashes the record after the stamp.
- RA-11 and RD-11 through `createProxyBackend` + `assemble` with the test-only store: accepted (D-18-07, D-18-36).
- No `tools` fallback, `transport` required, the id format, the fixed handshake refusal text, and inherited stderr: accepted.

**Scratch worktree.** The scratchpad worktree detached at 92256c6 (later moved to 76a6ec1) was mine, for the coverage and latency baselines. It was removed with `git worktree remove` before the first summary commit; `git worktree list` shows only the main checkout and this branch's.

**Gates after the fixes** (Node 22.23.3, ef015e7):
- typecheck, typecheck:test, build, `cmp`, and `check:invisible` (190 files): pass.
- test:coverage: 66 files, 3,049 tests, 99.84% statements (7,761/7,773); `proxy.ts` and `upstream-stdio.ts` have no uncovered statement or branch.
- oidc: 416 tests, 100%.
- The plan's verify loop and ID greps: exit 0.
- `ph2-timing`: PASS. `latency-v2 --gated --quick`: exit 0, not judged.
- Three runs of `test/proxy.test.ts`: 77 each, no leftover processes.

## Carry items

- **18-21 docs (proxy mode):**
  - README and `docs/docs.md` summary and a proxy page: the config and its refusals;
  - D-18-30's env rule ("name variables, never values"; `PATH` always; nothing else, not even `HOME`);
  - stderr inherited; no shell;
  - no restart after an upstream dies;
  - the D-18-07 store guard applying to a proxy with a rulebook.
  - The 2.0 upgrade notes and the board-visible list's item 4 gain `createMCPackProxy`, `MCPackProxyConfig` and `UpstreamConfig`.
- **Auto-restart** of an upstream that exits after startup: not in Phase 18. Calls fail closed as `Tool "<name>" failed: …` until the deployment is restarted. Restart policy, back-off, in-flight calls and evidence of the restart are a later phase's design.
- **Windows env notes:**
  - D-18-30 gives a Windows upstream only `PATH`. Many Windows programs need `SYSTEMROOT` (Node's own networking and crypto do), often `TEMP`/`TMP`, `USERPROFILE` and `APPDATA`, so the docs must say to list them.
  - `.cmd` and `.bat` shims (`npx`) can't be started without a shell (Node refuses them since CVE-2024-27980), so the docs say `node.exe` plus a script.
  - `process.env` lookups are case-insensitive on Windows (`Path` is found as `PATH`).
  - PX-3 and PX-5 run on Linux CI only.
- **Lowercase variable names** (`http_proxy`, `no_proxy`) can't be listed under the board's `[A-Z_][A-Z0-9_]*`. Say so in the docs, or take it to the board if users need them.
- **Grandchildren.** `SIGKILL` reaches the upstream process only. An upstream started through a wrapper that forks (shell scripts, some launchers) can leave its own child behind. Killing a process group (`detached` plus `kill(-pid)`, POSIX) is a later option with its own trade-offs.
- **Modern-only upstreams.** The proxy's client runs the 2025 `initialize` (the SDK default, no probe). An upstream that serves only 2026-07-28 is refused at the handshake. MCPack-side negotiation that is safe for servers that exit on a pre-`initialize` request (the SDK solves this only on its own base transport) is a later item.
- **Startup timeout.** An upstream that never answers `initialize` holds startup for the SDK's 60 s default request timeout. Consider an explicit startup timeout.
- **Diagnostics.** Malformed upstream lines and transport errors go to the transport's `onerror`, which the SDK `Client` drops. Consider an operator metric (with the board-later `handle.metrics()` item).
- **Several upstreams (v2.1).** `withUpstreamEvidence`'s `upstreamOf(tool)` becomes a real map. Decide tool-name collisions across upstreams and whether hold events carry the upstream.
- **`stderr` option** (`'inherit' | 'ignore'`) on the entry, if users need to separate the upstream's logs.
- **HTTP upstreams** (later release, D-18-09).
