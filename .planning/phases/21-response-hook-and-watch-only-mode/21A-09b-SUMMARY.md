---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-09b
requirements: R-34, draft 1.5 (steps 1 to 5), 1.1 (when the check runs), 1.11 MODE (startup order), B-21A-7, B-21A-32, C21A-R2-12, plan check M5 and M6
status: complete (awaiting CTO review)
---

# 21A-09b Summary: the deep snapshot and the startup order

Branch `plan/21a-09b-startup-order`, from `feat/21a-enforce-watch-meta` (`e612533`). Not pushed. **The board checkpoint did not fire:** every nested value MCPack reads as data can be copied once without losing behaviour a caller relies on (section 3).

## Commits

| Commit | What |
|---|---|
| `8b2e7dc` | feat(21A-09b): the deep, once-only configuration snapshot and the startup order (both tasks, with their tests and the CHANGELOG line) |
| (this file) | docs(21A-09b): summary |

## 1. The startup steps, in order, as built

1. **Snapshot** (`snapshotConfig`, `src/backend.ts`, which now calls `deepenConfig`, `src/enforce/snapshot.ts`): the top-level own keys are read once; then `journal`, `keys` given as fields, `manifest`, `enforce`, `upstreams`, `evidence`, `developerApprover` and an inline `rulebook` are copied deep, each own key read once, into frozen null-prototype objects (arrays frozen, holes kept, a cycle kept as a cycle, nesting beyond 256 refused). Key bytes (`keys` as fields) are copied to a plain `Uint8Array`. Kept by reference: a key provider (`keys` with a `load` function), `evidence.sink` (and with it the checkpoint store), a risk engine, any function, and built-ins (`Date`, `RegExp`, `Map`, `Set`, `Promise`, `Error`, `ArrayBuffer`, views outside `keys`). A `fileKeyProvider`'s path is read once from the internal `WeakMap` (`fileKeyProviderPath`, `src/keys/file-provider.ts`, not exported from the package) into `snapshotFacts(snapshot).keyFilePath`, which 21A-12a reads. A snapshot given to `snapshotConfig` again is returned as it is.
2. **Unknown-key check, `config.mode` refusal, then `config.enforce` read once** into its frozen normalised copy, which replaces the raw value in the snapshot (`snapshotForStartup`, `src/serve.ts`). Build and wrap do this before any backend is touched; proxy before the upstream is read.
3. Proxy only: the upstream entry's shape (`readUpstreams`, now over the snapshot's copy).
4. **The check** (`checkAtStartup`): runs when `config.enforce`, a rulebook, a manifest or a risk engine is named (`startupCheckApplies`, a pure function of the snapshot; plan check M5), once per snapshot. In enforce mode a failing result refuses startup here; in watch the results are kept on the snapshot's startup record for 21A-10's report and nothing else happens. A deployment naming none of the four runs no check.
5. Proxy: the upstream starts (21A-13a puts the secret-file read between 4 and 5). Wrap: the wrapped server connects (its fallback `config.tools` is checked first, as before). Build: nothing starts.
6. `assemble` (it calls steps 2 and 4 again and both return at once, so a direct caller, MCPack's own tests, still gets them) and `startAssembled`: manifest, keys, fingerprint, journal, writer record, duties. A refusal stops what step 5 started.
7. The startup line is 21A-10's. Files created after the check (a missing journal directory, lock and heartbeat files, the approver socket) are this user's, 0700 or 0600, under checked directories: left as they are.

## 2. Decisions

- **Internal entry points.** `createMCPackServer`, `mcpack` and `createMCPackProxy` now call `startBuild`, `startWrap` and `startProxy` (exported from their modules, not from `index.ts`), which take `AssembleInternals` as a last argument. This is how tests put the check's seam through the real order without a public option. `AssembleInternals` is `assemble`'s test-only members, extracted so no entry file names the seam: the 09a source test (seam names only in `src/enforce/` and at most four lines of `serve.ts`) still passes with three.
- **Where each step lives.** `snapshotForStartup` and `checkAtStartup` are in `src/serve.ts` (they need `assertConfigKeys`, the mode and the check). The snapshot's per-snapshot record is a module `WeakMap`.
- **Sink and risk engine stay as 21A-03 and 21A-05 left them:** read once into frozen adapters by `readSink` and `readRiskEngine`, in `assemble`. I did not read them eagerly in the snapshot, to keep every existing refusal in its place; no check reads them yet. The sink's name, destination and its store's location and destination are tested to be read once from the snapshot on. Say if you want them read in step 1 (12b can ask for it).
- **Ordering of refusals:** a nested value that can't be read (a throwing getter) is now refused at step 1, before the unknown-key check.

## 3. Board checkpoint (did not fire)

Nothing MCPack reads from a data position has behaviour: `rulebook`, `journal`, `manifest`, `upstreams`, `developerApprover` and `evidence` are read through own keys (`readOptions`, `{ ...raw }`, `isPlainObject`), which a copy keeps. The values with behaviour are exactly the ones the draft keeps by reference. The `keys` classification uses the same test as `resolveKeyProvider` (an object with a `load` function).

## 4. Plan text against the draft (the draft won)

- The plan's acceptance says a proxy naming only a manifest "runs the check before its upstream starts (zero starts when a stub fails)". Under draft 1.1 the check in watch mode is a report and refuses nothing, so a failing stub there does not stop the upstream. Tested as: the check is called with zero starts, the upstream then starts, and a refusal at assembly stops it. Zero starts on a failing stub is tested in enforce mode.
- The plan names `test/serve.test.ts`, `test/startup-keys.test.ts` and the three mode test files; no file outside `files_modified` was changed, except `CHANGELOG.md` (the line you asked for, under "Phase 21 (in progress)").

## 5. Tests

30 new tests: `serve.test.ts` 12 (each own key read once through getters and through a counting Proxy, frozen and null-prototype, the caller's later mutation, behaviour by reference, key bytes, cycles, holes, nesting, unreadable getter text, unknown keys not copied, the sink's and store's fields read once, the key-file path fact and its absence from the public entry, a wrapped server that changes `config.journal` and `config.manifest` while it connects, `startupCheckApplies`); `proxy.test.ts` 8 (counting upstream: zero starts and no key loaded on a failed enforce check, no key file opened, the order check, start, keys with the seam, one check per snapshot, refusals before the start, manifest, rulebook or risk engine named, none named, a refusal at assembly stops the upstream); `wrap.test.ts` 5 and `build.test.ts` 4 (the same with a counting `connect` and a counting tool read); `startup-keys.test.ts` 2 (key bytes changed after the snapshot).

Against `e612533`'s `src/`: **26 of the 30 fail**. The 4 that pass pin behaviour kept as it was: assemble taking its own snapshot, the unchecked deployment running no check, a refusal at assembly freeing the wrapped server, and unknown-key values not copied.

## 6. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 780 files clean |
| `npm run test:coverage` | 121 files, 5,677 tests passed (one more test was added after); statements 99.41% (floor 99%); `snapshot.ts` 96% statements before its last tests |
| `npm run test:multi` | 21 files, 80 passed, 1 skipped (the prior-build test) |
| `npm run example:e2e` | PASS, all 30 checks |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| `latency-v2 --gated --quick` | exit 0, not judged. Gated N=1 HL 0.71 and 0.60 ms (limit 1.5), N=32 23.4 and 24.2 ms (20 at board limits; 150 at CI limits); ungated N=1 0.25 and 0.02 ms, N=32 0.02 and 1.69 ms. One repetition each; the call path is untouched, other plans were running |
| private-terms grep | 0 hits in all 13 changed files |

Not run here: the CI jobs that need Docker, the macOS jobs, the `MCPACK_E2E_FAULT` self-tests, the judged runs.

## 7. For later plans

- 21A-10: the check's results are on `STARTUPS.get(snapshot).results` (`src/serve.ts`); the report and the startup line go in `checkAtStartup`.
- 21A-12a: `snapshotFacts(snapshot).keyFilePath`.
- 21A-13a: the secret-file read goes in `startProxy` between `checkAtStartup` and `createProxyBackend`.
- 21A-17a: the tests I did not migrate in 09a still need `assembleEnforcing`; nothing here changes that.
