---
phase: 18-gate-pipeline-and-declared-plans
plan: 22
subsystem: startup
tags: [keys, async-startup, d-18-03, d-18-28, r-22]
requires: [18-02, 18-03]
provides:
  - "MCPackConfig.keys?: DeploymentKeysConfig | KeyProvider, in CONFIG_KEYS (build and wrap allow-lists)"
  - "startAssembled(assembled, { keyLoadTimeoutMs? }) -> Promise<Assembled> with frozen keys"
  - "createMCPackServer(config): Promise<MCPackServer> (was MCPackServer)"
affects: [18-05, 18-06, 18-21]
key-files:
  created:
    - test/startup-keys.test.ts
  modified:
    - src/types.ts
    - src/serve.ts
    - src/build.ts
    - src/wrap.ts
    - test/build.test.ts
    - CHANGELOG.md
---

# 18-22 Summary: deployment keys in the config, async startup

## What was built
- `MCPackConfig.keys?: DeploymentKeysConfig | KeyProvider`. `keys` is in `CONFIG_KEYS`, so `BUILD_CONFIG_KEYS` and `WRAP_CONFIG_KEYS` accept it and a misspelling such as `key` is refused by the allow-list.
- `assemble()` stays synchronous. It resolves `config.keys` to a provider (a value with a `load` function is used as a `KeyProvider`; anything else goes through `configKeyProvider`, so malformed key fields are refused before the engine exists) and records it as `Assembled.keyProvider`.
- `startAssembled(assembled, { keyLoadTimeoutMs? })` in `src/serve.ts` awaits `loadDeploymentKeys(provider, timeout)` (default `DEFAULT_KEY_LOAD_TIMEOUT_MS`, 10 s) and returns a new frozen assembly with `keys` set. Without `keys` it returns the assembly unchanged. On failure it destroys the engine and rethrows; the caller closes its backend (wrap mode already does, so a rejected `mcpack()` releases the wrapped server).
- `createMCPackServer` is now `async` and awaits `startAssembled`. `mcpack()` was already async and now awaits the same step. The store guard (18-02) stays inside `assemble()`, so it still runs before the engine exists.
- `src/index.ts` needed no change: the key types and providers were already exported by 18-03.

## Public API change (D-18-28, board-approved)
- Before: `function createMCPackServer(config: MCPackServerConfig): MCPackServer` (refusals thrown synchronously).
- After: `async function createMCPackServer(config: MCPackServerConfig): Promise<MCPackServer>` (refusals reject the Promise).
- `mcpack(server, config): Promise<MCPackServer>` is unchanged in signature; its config now also accepts `keys`.
- CHANGELOG upgrade notes record both.

## Tests
`test/startup-keys.test.ts` (16 cases):
- KP-8: `keys` in both allow-lists; config fields and a `KeyProvider` start both modes; `key` refused in both modes; malformed fields refused before the engine exists; no keys means no load; the started assembly holds frozen keys.
- KP-5 end to end: a throwing provider and a never-resolving provider (fake timers, rejects at exactly 10 s, not before) reject both `createMCPackServer` and `mcpack`; the engine is destroyed, no surface is returned (so no listener can open), and the wrapped server can be wrapped again; a custom timeout in `startAssembled`.
- T-18-22-01: canary scan over message, stack and JSON of every startup refusal in both modes (short canary key in config fields, and a provider whose own error carries the canary).
- KP-9: in both modes, 100 `search_tools` requests over stdio after startup; the provider's `load` ran exactly 4 times (once per purpose).

## Gates
typecheck, typecheck:test, build: pass. `npm run test:coverage`: 40 files, 2284 tests pass; statements 99.88 %, branches 99.23 %. Plan verify command: pass (including `packages/mcpack-oidc` test:coverage, 416 tests, 100 % statements). `packages/mcpack-oidc` typecheck:test: pass. `packages/mcpack-embeddings` does not call the changed API (it imports only the `EmbeddingProvider` type); its test suite cannot load in this worktree because `@huggingface/transformers` is not installed there, which this plan did not touch.

## ADR-004 change log entries (D-18-14)
- Item 3 (keys config, from 18-03) now reaches the running gate: `MCPackConfig.keys` accepts `DeploymentKeysConfig | KeyProvider`.
- New: `createMCPackServer` returns `Promise<MCPackServer>` (D-18-28). Startup is one async step: setup checks, then the key load with a 10 s timeout; a failure rejects before anything is served.

## Deviations
- **Scope expansion (approved by the CTO, 2026-12-07).** The async change broke synchronous callers in files that were not in `files_modified`. These were added and updated: `test/eras.test.ts`, `test/serve.test.ts`, `test/wrap.test.ts`, `test/passthrough.test.ts`, `test/identity-http.test.ts`, `test/oauth-renewal.test.ts`, `test/harness/fu02-server.ts`, `test/harness/latency-variants.ts` (await the call; sync `toThrow` becomes `rejects.toThrow`; the expected accepted-key lists in serve and wrap tests now include `keys`); `README.md` and `docs/docs.md` (same edit, still byte-identical); `docs/semantic-search.md`; `packages/mcpack-oidc/README.md`; comment-only `src/roles.ts` and `CLAUDE.md`.
- `mcpack()` was already async, so its callers needed no change.
- `src/index.ts` is listed in `files_modified` but needed no change.
