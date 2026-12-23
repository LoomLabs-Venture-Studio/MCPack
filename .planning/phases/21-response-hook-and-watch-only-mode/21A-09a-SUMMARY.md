---
phase: 21-response-hook-and-watch-only-mode
plan: 21A-09a
requirements: S1, A-13, A-25, A-17 (`EnforceConfig`), B-21A-1, B-21A-2, B-21A-3, B-21A-15, draft 0.3, 1.2, 1.10 (foundation), 2.9 (first and third bullets)
status: complete (awaiting CTO review)
---

# 21A-09a Summary: `config.enforce`, the derived mode, the seam

Branch `plan/21a-09a-config-enforce`, from `feat/21a-enforce-watch-meta` (`102c9b2`). Not pushed. **The board checkpoint did not fire:** no public option, environment variable or test-only public flag can enforce as the same user, and no test reaches enforce through one (section 3).

## Commits

| Commit | What |
|---|---|
| `44f49c3` | feat(21A-09a): `config.enforce`, the derived mode, `config.mode` refused, the stub registry and the internal seam, the test helper, the identity and admission changes, CHANGELOG (Tasks 1 and 2, source side) |
| `e306790` | test(21A-09a): the in-process tests that run a gated deployment through `assemble` call `assembleEnforcing` |
| `b9fe045` | test(21A-09a): harness servers and the multi-process children reach the seam; MODE tests (Tasks 2 and 3) |
| (this file) | docs(21A-09a): summary |

## 1. What changed

- **The mode is derived** (`src/enforce/config.ts`: `modeOf`): `config.enforce` given is `'enforce'`, else `'watch'`. `config.mode` is gone from the type and the key list; a configuration that names it (any value, an `undefined` or `null` included) is refused with the draft's text before anything else (`assertConfigKeys`, so proxy mode refuses it before spawning the upstream). `resolveGateMode` is removed. `Assembled.mode` is a `GateMode`.
- **`EnforceConfig`** (public type in `src/types.ts`, exported from `src/index.ts`, text of draft 1.2) and `readEnforceConfig`: read once, in both modes, into a frozen copy that replaces `config.enforce` for the rest of `assemble` (so the fingerprint and the check see the copy). Bounds: unknown keys refused at each level; `command` 1-64 elements of 1-4,096 bytes; `env` at most 64 names of `[A-Za-z_][A-Za-z0-9_]{0,127}`, each value at most 4,096 bytes, 64 KiB in all; every path absolute and at most 4,096 bytes; no lone surrogate, no NUL; `paths` at most 64; `upstreamCode` 1-16; `windowsSideTrusted` only `true`. Getters are read once and inherited keys ignored.
- **The mode reaches** `CallContext.mode` (`stages.ts`), `CallContext.mode` of a run on approval (`run.ts`), `PlanContext.mode` (`plan-store.ts`), through new optional `mode` members of `GateOptions`, `PipelineConfig`, `RunnerOptions` and `PlanStoreOptions` (default `'enforce'`, for a gate built directly); the writer record's `mode` (it already took `assembled.mode`); and the fingerprint: `mode` and `enforce`, the sha384 of the canonical JSON of `config.enforce` (null without it). The three hard-coded `'enforce'` sites are gone.
- **The static principal over HTTP is refused in every mode** (`assertStaticAllowed` lost its `mode`): `allowStaticOverHttp: true` now gets `MCPack: the static principal is never run over HTTP, in any mode, even with identity.allowStaticOverHttp: true. Configure identity.verifier so HTTP callers present verified tokens.` The refusal without the flag is unchanged.
- **Admission no longer reads a mode** (`gated`, `assertStoreAllowed`, `assertSealed` lost the `mode` test and parameter; `snapshotIdentityConfig` and `createIdentityRuntime` lost theirs). `snapshotRoleConfig` and `normaliseRulebook` keep their `mode` option, which `assemble` fixes at `'enforce'` (`ADMISSION_MODE`, draft 2.9: the completeness rule is enforce's in both modes).
- **The check's entry point** (`src/enforce/check.ts`): `runEnforceCheck` returns one result per check ID in 1.4's order, each a stub that fails (`not built`) unless `io.unbuiltChecksPass === true`. `assemble` runs it first after the key check and the config read, only when `config.enforce` is given (N11 (a)), and refuses on any `fail`: `MCPack: the separate-OS-user check failed: root, privileges, ...` (21A-10 replaces the text and the watch report). The types are named `EnforceCheckResult`, `EnforceCheckId` and `EnforceCheckStatus`: `CheckResult` is already declared in the conformance suite, and `test/contracts.test.ts` forbids one name declared twice.

## 2. Decisions the plan left to me

- **Env's 64 KiB** counts names and values together ("64 KiB in all"). The boundary test pins 65,536 passing and 65,537 refused.
- **`launcher.cwd`, `command` and `env` are required** by the reader (the type requires them); `PATH` and `HOME` being present is 21A-13a's. **`declaration` may be missing** at read (draft 1.4: the `declaration` check fails on "not given"); its statements may be any boolean.
- **No watch report yet.** In watch mode the check does not run at all, so its results go nowhere (21A-10 adds the report).
- **`createIdentityRuntime(identity, opts)`** takes `opts` optional now.
- **`metrics().copy.mode` is not added here.** The plan's acceptance says 21A-10 adds the metric and that `assemble`'s output carries the mode; the MODE tests read it through a child op `mode` (`started.mode`) and the writer records.

## 3. How the seam is kept private (the board checkpoint)

`EnforceIo` (`src/enforce/io.ts`, `@since v2.0 (Phase 21)`, marked [INTERNAL]) is an optional member, `enforceIo`, of the same internal input of `assemble` as `journalIo` and `evidenceIo`. It is out of the public surface the way `src/state/test-only.ts` is:
- `package.json` `exports` is still `.` and `./conformance` only (pinned by `test/state-store.test.ts` SS-8 and again in `test/enforce-config.test.ts` EN-9f), so `dist/serve.js` and `dist/enforce/io.js` can't be imported by a consumer (checked from an installed pack: `ERR_PACKAGE_PATH_NOT_EXPORTED` for both).
- `src/index.ts` re-exports nothing from `src/enforce/` but the type `EnforceConfig` (a test reads the source). `createMCPackServer`, `mcpack` and `createMCPackProxy` build `assemble`'s input themselves and never forward a caller's value; `config.enforce` and the top level refuse `enforceIo` and `unbuiltChecksPass` as unknown keys.
- No environment variable and no process flag is read in `src/enforce/` (a test greps it). The seam's names appear in no `src/` file but `src/enforce/{check,io}.ts` and four lines of `src/serve.ts` (a test counts them), and in no public type, no `src/types.ts`, `build.ts`, `wrap.ts`, `proxy.ts` or `conformance/`.
- `unbuiltChecksPass` is the only member, and only `true` itself passes the stubs (`1` does not). Each check plan adds its members and deletes its stub; 21A-15 deletes this member and asserts none is left.
- Gate 9, from a scratch package that installs the packed `dist`: `Object.keys` of `@llvs/mcpack` matching `/enforce|seam|test/i` is `[]` (15 exports); `./conformance` the same. `dist/serve.d.ts` and `dist/enforce/io.d.ts` mention the seam, as `dist/serve.d.ts` mentions `journalIo`; neither is reachable.

## 4. The migration: what the 163 uses turned out to be

Most of the 163 occurrences of `mode: 'enforce'` are not `config.mode`. They are options of internals that keep their `mode`: `snapshotRoleConfig` and `normaliseRulebook` (about 90, every `{ mode: 'enforce', allowAll }` and `mode: 'enforce', keys: true`), `WriterIdentity.mode` (about 20), and `CallContext.mode` and `PlanContext.mode` fixtures (about 10). Those stay. What changed:
- **Removed parameters** (about 110 call sites in 8 files): `snapshotIdentityConfig`, `createIdentityRuntime` and `assertStaticAllowed` no longer take a mode (`ENFORCE` constants and `{ mode: 'enforce' }` arguments deleted); `assertStoreAllowed` (12 uses in `test/state-store.test.ts`). The tests of `resolveGateMode` (identity-mapping, identity-static, the inherited-mode test, the watch-refusal rows) are deleted: `config.mode` is tested in `test/enforce-config.test.ts` and `test/serve.test.ts`. Their watch-mode `assertStoreAllowed` rows asserted that watch skips the guard; the opposite is now tested (EN-9d).
- **Tests of a gated deployment through `assemble`** (29 files, 77 calls) call `assembleEnforcing` (`test/support/enforce.ts`: `config.enforce` from `enforceFixture()` unless the test gave its own, and the seam). The gated ones were found by logging, in a scratch copy of `assemble`, every call that had a rulebook, a risk engine or a journal. The harness servers `latency-gated`, `latency-variants`, `rc18-server` and `rc19-server` do the same. The copy and restart children (`copy-runner.ts`, `journal-process.ts`) pass `config.enforce` and `enforceIo` to the built `assemble`; `CopyTweak.mode: 'watch'` runs a copy without them, and a prior-build copy (the sixth argument) keeps the old-shape configuration, with neither.
- **Not migrated, because the other engineer owns them or they use the public API:** `test/duties.test.ts`, `test/compaction.test.ts`, `test/cli-approve.test.ts` (their `mode: 'enforce'` is `WriterIdentity`, unchanged; `duties` and `cli-approve` call `assemble` with a gated config and still run, labelled watch, judged as enforce), `test/multi-copy/{d9-faults,destroy,evidence-review}.multi.ts` children (same), `compaction-kept`, `duties-review` and `sweep-review` (their `mode: 'enforce'` is `WriterIdentity`: nothing to do), `test/proxy.test.ts` and the tests that go through `createMCPackServer` (the public API can't reach the seam). They need `assembleEnforcing` when 21A-17a makes the pipeline follow the label; I'd list that in 17a's task. `test/support/{journal-gate,journal-builder,counting-upstream,conformance-references}.ts` and `test/harness/{ph2-timing,journal-soak}.ts` set `mode` only on `WriterIdentity`, `snapshotRoleConfig` and `normaliseRulebook`: unchanged. `examples/e2e` and `src/conformance/seeded.ts` set no `config.mode`: unchanged (21A-24b moves the example to watch).
- `grep -rn -E "mode: ?['\"]enforce['\"]" test examples src` finds no use as a configuration value.

## 5. Tests

- `test/enforce-config.test.ts` (34): the mode derivation; `config.mode` refused (every value, `assemble`, build, wrap, proxy); every bound (64/65, 4,096/4,097, 64 KiB exactly, lone surrogate, NUL, relative path, unknown keys, required members, declaration shape, getters read once); the stub registry (order, fail closed, `1` is not `true`); startup with and without the seam; N11 (a); admission in both modes (journal required, memory store, inline rulebook, completeness); the static principal over HTTP in four deployments; the seam guard (source greps, exports, no env var, unknown keys, the built `dist`).
- `test/fingerprint.test.ts`: the mode and the digest, another `config.enforce` another fingerprint, key order not one, no value held beyond the digest.
- `test/multi-copy/generations.multi.ts` MODE (3 tests, two real copies each, 120 s, intervals timed with `performance.now()`): one generation in two modes is refused in both orders; a watch generation superseded by an enforce one and the reverse: the older copy drains with a run in flight, takes no new call, the counting upstream sees none of its calls after the newer writer record, it exits 75 once the run settles, and the writer records read `[1, olderMode], [2, newerMode]`. 21A-17a repeats the compaction case.
- **New tests against `102c9b2`'s `src/`** (a worktree with the new tests and helpers copied in): `enforce-config.test.ts` fails at import (all 34), `serve.test.ts` fails at import, and 20 tests fail in `fingerprint` (3: the new one, the two edited), `identity-static` (1), `state-store` (2), `wrap` (5) and `file-store` (9: they now call `assembleEnforcing`). The 3 MODE tests fail there too, with the 5 older ones in the file, which fail only because the child now sends the new configuration.

## 6. Gates (Node 22.23.3)

| Gate | Result |
|---|---|
| `npm run build`, `typecheck`, `typecheck:test` | clean |
| `npm run check:invisible` | 774 files clean |
| `npm run test:coverage` | 121 files, 5,646 tests passed; statements 99.42% (floor 99%); `src/enforce` 100% statements, 98.46% branches |
| `npm run test:multi` | 21 files, 80 passed, 1 skipped (the prior-build test, whose commit isn't fetched locally) |
| `npm run example:e2e` | PASS, all 30 checks |
| `ph2-timing` | PASS (3 repeats) |
| `rc18-self-check`, `rc19-self-check` | 90 and 83 passed, 0 failed |
| `journal-soak --quick` | PASS (100,000 calls, 1 compaction, journal 101.5 MiB against 132, memory growth 76.7 MiB against 256) |
| `latency-v2 --gated --quick` | exit 0, not judged: gated N=1 HL 0.055 ms (limit 1.5), N=32 HL 26.6 ms (limit 20 at board limits; 150 at CI limits); ungated N=1 -0.181 ms, N=32 0.293 ms. The machine was loaded by other plans' runs; 21A-03 measured N=32 at 23.3 ms |
| private-terms grep | 0 hits in all 61 changed files |
| Gate 9 (installed pack) | no export matches `/enforce|seam|test/i`; deep imports refused |

Not run here: the CI jobs that need Docker, the loop-mounted ext4 and the `fsync` shim, the macOS jobs, the 11 `MCPACK_E2E_FAULT` self-tests, the judged runs.

## 7. Files outside `files_modified`, and concerns

- Outside the list: `src/gate.ts` (the `mode` option and its plumbing to the pipeline, runner and plan store), `src/identity/resolver.ts`, `src/state/test-only.ts`, `src/enforce/` is new as the plan says; tests: every file above that is not in the list (the migration), `test/support/enforce.ts`, `test/support/journal-process.ts`, `CHANGELOG.md` (two lines under "Phase 21 (in progress)", the breaking change said plainly).
- `docs/contracts.md` and `src/contracts.ts` are unchanged: `EnforceConfig` lives in `src/types.ts` and is 27b's to put in the page.
- **Concern, for 17a.** From here a gated deployment without `config.enforce` is labelled watch and judged as enforce; every test that wants enforce after 17a must use the helper. The ones I left are listed in section 4.
- **Concern.** `docs/enforce-mode.md`, named in the refusal text, doesn't exist yet (27c).
