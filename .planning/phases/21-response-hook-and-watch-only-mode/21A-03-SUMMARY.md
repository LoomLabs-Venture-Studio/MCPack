---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-03
decision: A-27, A-32 (contracts draft §1.7)
items: B-21A-6, B-21A-30, B-21A-35
status: complete (awaiting CTO review)
---

# 21A-03 Summary: fingerprint 2 and `destination`

Branch `plan/21a-03-fingerprint-destination`, from `feat/21a-enforce-watch-meta` (`efb445f`). Not pushed.

## Commits

| Commit | What |
|---|---|
| `b736e8d` | feat(21A-03): required `destination` on `EvidenceSink` and `CheckpointStore` (Task 1: contracts, the contract blocks of `docs/contracts.md`, startup checks, `fileEvidenceSink`, every in-repo sink and store, tests, CHANGELOG) |
| `0c3b9fe` | feat(21A-03): `fingerprint: 2` (Task 2: the evidence member, forwarded environment, secret-file digests, `evidenceFingerprint`, proxy plumbing, tests, MODE tests, CHANGELOG) |
| (this file) | docs(21A-03): summary |

## 1. What changed and why

### `destination` (A-32, B-21A-35)
- `src/contracts.ts`: `EvidenceSink.destination` and `CheckpointStore.destination`, required `readonly string`, `@since v2.0 (Phase 21)`. The same two blocks in `docs/contracts.md` (word for word; `test/contracts.test.ts` passes).
- `src/evidence/sink.ts`: `readDestination` checks 1 to 512 UTF-8 bytes, no lone surrogate (`hasLoneSurrogate`), no NUL. Messages: `MCPack: config.evidence.sink.destination must be a string of 1 to 512 UTF-8 bytes, without a lone surrogate or a NUL, but it is <kind>.` and the same with `config.evidence.sink.checkpoints.destination`. The refusal names the kind of the value, never its content. Read once into the frozen adapter. It runs in `readEvidenceConfig`, so it is the same in every mode (there is one mode in the code today).
- Order of checks in `readSink`: name, `write`/`close`, then the store (its shape, then its destination), then the sink's destination, so every existing refusal text stands.
- `src/evidence/file-sink.ts`: `destination` is `file:` plus `resolve(dir)`; the store's is `file:` plus the resolved path of `checkpoints.jsonl`. The resolved directory is recorded in a module `WeakMap` (`fileSinkDirectory(sink)`, internal), as the reopen is. `fileEvidenceSink` refuses a `dir` whose checkpoints destination would pass 512 bytes (`MCPack: fileEvidenceSink's dir is too long: …`).
- `fencedCheckpoints` (`src/serve.ts`) and the conformance suite's observed sink and name check carry a `destination`. No conformance check was added; `SUITE_VERSION` is still 1 and every reference report is unchanged.

### `fingerprint: 2` (A-27, B-21A-6, B-21A-30)
Input members now: `fingerprint: 2`, `mode: 'enforce'` and `enforce: null` (fixed until 21A-09a), then the old members, with `checkpointStore` replaced by `evidence`.
- `evidence` (null without a journal): `sink { name, destination, directory }` (`directory` only for MCPack's own file sink), `checkpoints { destination | null, declared, location | null }` (`declared` = `config.evidence.sink` given), `d9 { bufferLimitBytes, reserveFreeBytes }`, `durableWaitTimeoutMs`.
- Route (keyed digest, label unchanged `mcpack-fingerprint-route-v1`): gains `environment` (name to value, as `upstreamEnv` built it; `{}` when none is given) and `secretFiles` (sorted by name: `name`, `path`, `digest` = `keyedDigest(content, 'mcpack-secret-file-v1', bytes)`; empty until 21A-13a). The route is hashed keyed, so no value is held; a test greps the input.
- `FingerprintOptions` now: `hashAlg`, `evidence`, `forwardedEnv`, `secretFiles`. `checkpointLocation` is removed (it was never passed).
- `src/serve.ts`: `evidenceFingerprint(assembled)` (internal, exported for tests) builds the member from the journal setup (a default sink is built the way `openJournal` builds it, so the values agree); `startAssembled` passes it and the forwarded environment to `configFingerprint`. The environment comes in through `assemble`'s `input.upstream.forwardedEnv`, is kept in a `WeakMap` keyed by the gate and deleted as soon as the fingerprint is made (also on the keyless return).
- `src/proxy.ts`: `createProxyBackend` builds `upstreamEnv` once, starts the child with it, and returns it frozen as `forwardedEnv`; `createMCPackProxy` passes it to `assemble`.

## 2. Decisions the plan left to me

- **The reserve is `reserveFreeBytes` only.** Draft §1.7 says "`bufferLimitBytes` and the free-space reserve". `EvidenceBuffer` also has a `reserveBytes` (1 MiB, no config, a test seam), which I left out. Say if you want it in.
- **Where the digest of a secret file is computed.** `fingerprint.ts` takes `{ name, path, bytes }` and digests inside the route (it has the keys), so 21A-13a only has to hand over the bytes it read.
- **`directory` is the `resolve()`d path, not the `realpath`.** `destination` carries the same path.
- **`declared` lives in `checkpoints`,** as the draft puts it beside the store; the default sink and a declared `fileEvidenceSink` over the same folder differ only there.
- **Lone-surrogate check** uses the existing `hasLoneSurrogate` (the lib target has no `isWellFormed`).

## 3. Tests

Every new test failed on the base (stashing `src/`: 11 in-process tests and both MODE tests fail).

- `test/evidence-sink.test.ts`: the `destination` startup checks (each bad value, 512 bytes passing in ASCII and in 2-byte characters, read-once getter on both), the two `file:` forms, the long-directory refusal; `evidenceFingerprint` for the default sink, a declared custom sink, none without a journal; in-process refusals by `sameGenerationRefusal(1)` for a declared `fileEvidenceSink` over the default folder, another sink name, destination, buffer limit, free-space reserve and durable wait; the same configuration starts again.
- `test/fingerprint.test.ts`: golden member names and the evidence member's canonical form; each evidence field alone changes the fingerprint (11 variants, all distinct); forwarded environment (value, unset, `PATH`; no value, no plain hash in the input; the route digest equals the keyed digest of the stated canonical route); secret files (name, path, bytes, order-insensitive, label, no bytes or plain hash in the input; ignored without a route).
- `test/proxy.test.ts`: `createProxyBackend` returns `forwardedEnv` (`PATH` first, only listed names that are set, frozen); `createMCPackProxy` with keys hands `configFingerprint` that environment, and without keys hands it none. This file now `vi.mock`s `fingerprint.js` as a pass-through spy.
- `test/multi-copy/generations.multi.ts` (two real copies each): MODE, one copy running and eight others each differing in one member (forwarded value, sink name, sink destination, store destination with both `remote`, store location, buffer limit, free-space reserve, durable wait) are refused with `sameGenerationRefusal(3)`; the same one starts. MODE 2: the reference file sink in another directory; declared against the default over the same folder. `copy-runner.ts` gained `StartOptions.tweak`.
- Existing tests that had started copies of one generation under different sinks or durable waits: they now raise the generation, as an operator must (listed in section 5).

## 4. Gates

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | clean |
| `npm run test:coverage` | 116 files, 5,278 tests passed; All files 99.41% statements (floor 99%); `fingerprint.ts` 100%, `file-sink.ts` 99.63%, `sink.ts` 99.2%, `serve.ts` 98.36% |
| `npx vitest run test/contracts.test.ts` | passes (inside the run above) |
| `npm run check:invisible` | 751 files clean |
| `npm run test:multi` | 19 files, 69 passed, 1 skipped (see section 6 for what CI adds) |
| `npm run example:e2e` | PASS, all 30 checks |
| `latency-v2 --gated --quick --limits ci` | exit 0 (N=1 gated HL 0.008 ms, N=32 23.3 ms against 150; not judged, quick) |
| `latency-v2 --durable --quick --limits ci` | exit 0 (not judged, quick) |
| private-terms grep over the changed files | 0 hits |

Flakes seen only under load from the other plans' runs (load average up to 18), each passing alone and on the base at the same speed: `test/compaction.test.ts` "anything but exactly one alarm_gap" (5 s timeout under coverage; 2.3 s alone on both the base and this branch); `compaction-kept.multi.ts` T3b (`commit refused` once in the full run; 3 of 3 alone, and the next full `test:multi` was green). The first run of the quick latency gate passed; no rerun was needed.

## 5. Files outside the plan's `files_modified` (and why)

- `src/conformance/sink.ts`: the observed sink and the name check need a `destination` (core's own startup check now requires one).
- `test/types.test.ts`: its frozen copies of the sink and store shapes (`EvidenceSink0`, `CheckpointStore0`) gain the field; a deliberate shape change.
- `test/multi-copy/destroy.multi.ts`, `test/d9.test.ts`, `test/metrics.test.ts`: their inline sinks and stores gained a `destination`.
- `test/support/copy-runner.ts`: `StartOptions.tweak` for the MODE tests.
- `CHANGELOG.md`: two lines under "Upgrade notes (2.0.0 in progress)".
- Tests that start copies of one generation under another sink, store or durable wait, now with another generation (the new rule): `test/clock-reset.test.ts` (same `durableWaitTimeoutMs: 60_000` on the copies of five tests), `test/checkpoints.test.ts` (CK-3, two tests: generation 2 once the store is declared or the default sink replaces a plain one; the helper's manifest is per generation), `test/file-store.test.ts` (FS-4 and the retry test: generation 2 for the 100 ms wait), `test/destroy.test.ts` (the restart after a custom sink), `test/evidence-sink.test.ts` (the repaired-torn-tail restart), `test/multi-copy/evidence-review.multi.ts` (I-9: copy A enables checkpoints at generation 2, and copy B beside it uses A's sink, with its own `enableAtSeq` read at its start and no append delay; B used to be a sink with no store).

## 6. Not run, and concerns

- **Not run:** the CI `journal-multi` job's Docker, loop-mounted 32 MiB ext4 and `fsync` EIO shim; the macOS jobs; the 11 `MCPACK_E2E_FAULT` self-test faults (only the plain `example:e2e`); the judged latency runs (the board's method).
- **For review, I-9.** B's startup beside A's slow extend is now its own extend with the journal head read at that moment. It passed, but the test now shows less of the original picture (B no longer starts without a store). The alternative would be a deployment where B is the same generation but never extends; there is no such configuration while checkpoints are declared.
- **The `directory` and `destination` of the default file sink depend on `journal.dir` as given** (resolved, not real-path): moving a journal directory by a symlink changes the fingerprint, so does the same path spelled with `..`. A real-path would need an async read before the fingerprint; say if you want it.
- **Operators.** Every journal written by earlier 2.0 code (`fingerprint: 1`) needs a new generation (B-21A-6), and so does any change of sink, store, forwarded variable, durable wait or buffer limit (the CHANGELOG says so).

## CTO review (2026-12-16)

Approved, with four decisions on the items above:
- **D9:** only `bufferLimitBytes` and `reserveFreeBytes`, as §1.7 says; `EvidenceBuffer`'s own `reserveBytes` stays out.
- **I-9:** the reshaped test is accepted: the property it guards (a copy beside a slow extend takes nothing over) still holds.
- **Path spelling:** `path.resolve`, not `realpath`, is accepted (the draft says "resolved"). It fails closed: a different spelling refuses the second copy. The operator docs (21A-27c) will say to give every copy the same spelling of `journal.dir`.
- **`proxy.test.ts`'s spy mock:** accepted.

Merge with 21A-02 (`e2bd4a0`): `copy-runner.ts` now passes the prior build's `dist` as the copy script's sixth argument and the tweak JSON as the seventh.
