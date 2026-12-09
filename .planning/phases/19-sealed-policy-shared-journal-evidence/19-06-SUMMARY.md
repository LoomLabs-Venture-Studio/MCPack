---
phase: 19-sealed-policy-shared-journal-evidence
plan: 06
status: complete in scope; three test files outside files_modified need the CTO's approval (below)
requirements: [REQ-v2-sealed-rulebook, REQ-v2-deployment-manifest]
---
# 19-06 Summary: the sealed manifest and the configuration fingerprint

The gate now runs only a reviewed manifest. `config.manifest = { file, hash }` names one JSON file. It holds the deployment ID and generation, the rulebook, the evidence profile, the code-hook versions and a pin for every served tool. The gate refuses to start on any other bytes, on a tool that differs from its pin, or on a code hook without a version. Enforce mode refuses an inline rulebook outside the test store. `policyHash` is `sha384:` + lowercase hex. The configuration fingerprint covers every ADR-001 §4.7 item 10 input, plus the manifest hash and the webhook (and principal) key IDs, and is on the assembly for 19-07's `writer` record.

## Commits (branch `feature/19-06-manifest`, from 891b460)

| Commit | What |
|---|---|
| `0245545` feat(19-06) | the sealed manifest: loading by hash, tool pins, hook versions; `policyHash` in hex |
| `ee87084` test(19-06) | SL-1 to SL-6; the policy hash in hex |
| `20b40d1` docs(19-06) | `docs/manifest.md` |
| `221cd0c` feat(19-06) | the configuration fingerprint |
| `0b95abf` test(19-06) | FP-1 and FP-2 |
| (this) docs(19-06) | this summary |

## What changed

**Task 1: manifest, sealing, tool pins, hex policy hash**
- `src/manifest/manifest.ts` (new):
  - `loadManifest(file)` reads at most 4 MiB + 1 byte from a regular file, decodes strict UTF-8 (a BOM is accepted) and runs the ingress raw scan (`scanRawJson`: duplicate keys after unescaping, `__proto__`/`constructor`/`prototype`, nesting over 64). It then validates §5.2 (unknown keys refused at every level, required `mcpackManifest`, `deployment`, `rulebook`, `tools`; ID, generation, profile, hook-version and digest rules; each (upstream, name) once).
  - Every refusal names the JSON path and the file. A small locator walks the (already parsed) text to give the raw scan's duplicate or prototype key its path.
  - `hash` = `sha384:<hex>` of `canonicalise(parsed file)`.
  - Also: `parseManifest(bytes, label)` (for 19-10's bin), `readManifestConfig`, `sealManifest`, `manifestToolEntry`, `checkToolSurface`, `checkHookVersions`, and the type `ToolSource`.
- `assemble` (`src/serve.ts`), in the §5.4 order:
  1. `config.manifest` is validated, the file is read and its hash compared, before the store guard. `config.rulebook` beside it is refused.
  2. The store guard sees the manifest's rulebook.
  3. `assertSealed` runs right after the store guard: in enforce mode, outside the test store, an inline `config.rulebook` is refused, and so is a risk engine without a manifest.
  4. The manifest's rulebook goes through `normaliseRulebook` with path `manifest.rulebook`.
  5. The tool pins are checked against the served definitions, before the engine adds `plan_handle`, under `input.upstream.id` (proxy), else `input.toolUpstream` (`'wrap'`, set in `src/wrap.ts`), else `'local'`.
  6. With a manifest, every code hook needs a `hooks` version.
- `Assembled` gains `manifest`, `roles` and `toolSource`. `src/proxy.ts` passes its validated upstream entry (ID plus route) to `assemble`.
- `policyHash(rulebook | null)` is hex (`src/rulebook/validate.ts`). `Assembled.policyHash` is the rulebook's, `null`'s with a risk engine and no rulebook, else undefined. Every served gate now gets a hex hash (`policyHash(null)` when there's no rulebook and no risk engine), so none falls back to the base64url constant (deviation 6).
- `RulebookContext.path` (default `config.rulebook`) names the rulebook in every refusal, including the two "no entry in …tools" messages.
- `MCPackConfig.manifest`, `ManifestConfig` (exported from `src/index.ts`), and `'manifest'` in `CONFIG_KEYS`.
- `docs/manifest.md`: operator guide, with the `mcpack manifest hash` workflow (bin in 19-10) and an interim way to read the hash from the startup refusal.

**Task 2: configuration fingerprint** (`src/manifest/fingerprint.ts`)
- `configFingerprint(source, keys, options?)` = `sha384:<hex>` of the canonical JSON of `fingerprintInput(...)`. The input holds:
  - `generation`, `policyHash` and `hashAlg` (default `sha384`);
  - `keys`: for `request`, `requestState`, `content`, `webhook` and `principal`, the active and retired key IDs, each with `keyCheckValue(key bytes)`, recomputed from the bytes; retired keys sorted; `principal` is `null` until 19-05 adds the purpose;
  - `approvers`: the rulebook's approver, also-approved-by, dead-letter and override roles and the plan approver roles; the caller-status hook with its 5 s timeout; the developer approver's principal, role and token file;
  - `roleMapping` (digest of roles, `allowAll`, `defaultRole` and the rules, or `'code'`);
  - `identity` (digest of the issuers, sorted, with claims sorted; the audiences; the static principal; the verifier and resolvers as `'code'`, with a person resolver's version);
  - `routes` (digest of `'local'`, `'wrap'` or the proxy route: command, args, variable names, cwd);
  - `deployment`, `checkpointStore` (default `null`), `evidenceProfile`, `hooks`, `engine` (the risk engine's own name and version) and `manifest` (its hash).
- `Assembled.fingerprint` is set by `assemble` for a deployment without keys, and by `startAssembled` once the keys load (before any duty starts).

## Tests and gates

New: `test/manifest.test.ts` (95 tests), `test/fingerprint.test.ts` (11 tests), and 2 new tests in `test/rulebook.test.ts`.
- **SL-1:** inline rulebook refused on a non-test store, accepted on the test store; risk engine without a manifest refused outside tests; manifest rulebook accepted; through a public entry point the store guard still answers first until 19-07.
- **SL-2:** exact mismatch message; formatting, tabs/CRLF and key reversal keep the hash; value changes don't.
- **SL-3:** missing, extra, changed schema and changed description, each in build, wrap (SDK `Server`) and proxy mode (the existing fixture upstream, 30 s timeout), with the exact entry to paste. Also: multi-drift; the paste workflow from `"tools": []`; the digest taken before `plan_handle`.
- **SL-4:** hex shape; risk-engine-only equals `sha384(null)`.
- **SL-5:** `roleMapping`, `callerStatus`, `riskEngine`, identity resolver and person resolver, each refused without a version and accepted with one.
- **SL-6:** unknown keys at 5 levels, missing keys, duplicates (plain, escaped, in arrays, in bracketed rulebook keys), the 3 prototype names (including escaped), bad IDs, generations 0 / −1 / 1.5 / "7" / 2^53, over 4 MiB, and 17 more shape cases, each with its path and the file.
- **FP-1, FP-2:** as the plan states. Also: generation, policy hash and key IDs held equal across variants; a hook version alone with the manifest hash fixed; the check value recomputed from the bytes; no key bytes in any of hex, base64 or base64url.

| Gate (Node 22.23.3) | In the worktree | With the proposed out-of-list patch applied |
|---|---|---|
| `npm run typecheck`, `typecheck:test`, `build` | pass | pass |
| `npx vitest run` manifest, rulebook, fingerprint | 187 passed | 187 passed |
| `npm run test:coverage` | 12 failed, 3,176 passed (the out-of-list tests below) | **69 files, 3,188 passed; 99.83% statements** (baseline 99.83%; `manifest.ts`, `fingerprint.ts`, `serve.ts`, `validate.ts` at 100%) |
| oidc `test:coverage` | 416 passed, 100% (unchanged) | same |
| Plan verify commands (Task 1, Task 2) | stop at `test:coverage` | **both exit 0** |
| `check:invisible`, `cmp README.md docs/docs.md`, privacy check | pass | pass |
| `npx tsx test/harness/rc18-self-check.ts` (after `npm run build`) | 90 passed, 0 failed (unchanged: its inline rulebooks run on the test store) | same |

## Changed test expectations

- `test/rulebook.test.ts` RB-10: the policy hash shape is now `/^sha384:[0-9a-f]{96}$/` (it was base64url, `/^sha384:[A-Za-z0-9_-]{64}$/`). Reason: D-19-05, §7. No other test pins a policy hash: the rest compare computed values with computed values. `test/pipeline.test.ts:274` compares with `NO_RULEBOOK_POLICY_HASH` itself and is unchanged.
- **Outside `files_modified`, not edited; proposed patch at `../19-06-out-of-list.patch` (beside the worktree), verified in a scratch copy:**
  - `test/serve.test.ts`, 6 tests (W6-L1 "pins the accepted keys" and the 5 "assemble refuses …" cases): `BUILD_ACCEPTS` and `declared` gain `"manifest"`. Reason: §6.1 puts `manifest` on `MCPackConfig`, so the accepted-key list grows.
  - `test/wrap.test.ts`, 5 tests (W6-L1 "refuses …"): `WRAP_ACCEPTS` gains `"manifest"`. Same reason.
  - `test/approver-api.test.ts` CN-2 ("a store that refuses the decision is 503"). Its `failingStore` wraps the test store in a store that claims `durability: 'durable', sharing: 'host'` and uses an inline rulebook. Under board Q3 (b) that is outside the test store, so it is refused. The patch seals the rulebook in a manifest for `failing: true` deployments only (a `sealedManifest(tools)` helper, `hooks.roleMapping` for its mapping function). The test's assertions are unchanged.

## Deviations

1. **Three test files outside `files_modified`** (above). The plan's files list didn't include them; the plan's own requirements force the edits.
2. **`src/build.ts` is listed but unchanged.** Build mode needs nothing: `'local'` is the default tool upstream.
3. **"Outside tests" is decided after the store guard, by inference.** Past `assertStoreAllowed` with a rulebook or risk engine, a memory or process-shared store can only be the test store. This avoids editing `src/state/test-only.ts` (not in the list) and is fail-closed. A store that merely claims to be durable is treated as production (hence CN-2). I considered and rejected exempting any store injected into `assemble`: it would depend on every public entry point passing a flag (fail-open by omission).
4. **Order with the store guard.** Manifest read and hash check come before the store guard; the sealing refusals come after it, so Phase 18's store-guard tests (`state-store.test.ts`, `proxy.test.ts`, `rulebook.test.ts:725`) keep their messages. Until 19-07, a public entry point with a rulebook or risk engine still meets the store guard first, so the unsealed refusal is reached only through `assemble` with a non-memory store.
5. **Messages added where §11.1 has none:**
   - `UNSEALED_RISK_ENGINE` (risk engine without a manifest);
   - `RULEBOOK_BESIDE_MANIFEST` (both set);
   - the `config.manifest.*` and file-parsing texts;
   - several drifts in one message (`tool surface drift in N entries:` with one line each). A single drift uses §11.1's exact form.
   - Full 96-digit digests are printed where §11.1 abbreviates with `…`.
6. **`NO_RULEBOOK_POLICY_HASH` in `src/pipeline/stages.ts` is still base64url** (the file is 19-05's, not in my list). It is reached only when `createGate`/`createPipeline` are called without a policy hash, which `assemble` no longer does, so only tests and harnesses reach it. Recommended one-line fix: `.digest('hex')`, in 19-05.
7. **Choices where the format is silent:**
   - a tool without `inputSchema` pins the digest of `null`, and a schema is hashed in its JSON form (`undefined` members dropped);
   - `rulebook` is a required manifest key (`null` allowed);
   - a `hooks` entry for a hook that isn't configured is accepted;
   - the manifest hash covers the parsed file as written, so an omitted `evidence` and `{ "profile": "facts" }` hash differently.
8. **Fingerprint additions:** the risk engine's own name and version, and `FingerprintOptions` (`hashAlg`, `checkpointLocation`) for inputs that don't exist yet.
9. **Fingerprint computed in `assemble` when there are no keys.** `test/startup-keys.test.ts` KP-8 pins that `startAssembled` returns the same object without keys.

## For the CTO to decide

1. **Approve the three out-of-list test edits** (the patch), or choose another fix for CN-2 (for example a test-only way to mark a wrapper as the test store, which would add a second way past the guard).
2. **The route digest includes `args`.** They may carry secrets (the proxy refusals never print them). They enter only an unkeyed sha384 over a larger canonical object, never stored in clear, but a low-entropy secret could in principle be guessed offline from a stored fingerprint. Options: keep as is; drop `args`; or key the route digest.
3. **The two added refusal texts** (deviation 5), since §11.1 is board-signed. They follow its style and drop no facts.

## ADR change log (D-19-37: no ADR edited)

For the Phase 20 revision, continuing `19-CONTEXT.md`'s numbering:
- **Item 24 (configuration), implemented:** `MCPackConfig.manifest: ManifestConfig { file, hash }`. Deployment ID, generation, profile and hook versions live in the manifest.
- **Item 26 (`policyHash` in hex), implemented**, including `policyHash(null)` for a risk engine without a rulebook.
- **New, ADR-001 §4.7 item 10:** the fingerprint input list made concrete as above. It adds the manifest hash, the `principal` purpose, the risk engine's name and version, and code as `'code'` plus its version. A verifier's key locations are covered through the issuer URL its discovery starts from.
- **New, ADR-004 "not in v0" (configuration shape, sealing):** sealing is the manifest. "Authorized-path schemas" (REQ-v2-deployment-manifest) means the tool pins.

## Public API added

- `MCPackConfig.manifest?: ManifestConfig`.
- The type `ManifestConfig` (`{ file: string; hash: Digest }`), exported.
- Behaviour:
  - inline rulebooks refused in enforce mode (board-visible item 2);
  - `policyHash` in hex (item 13);
  - the new refusals.
- Internal only (`assemble` and `src/manifest/*` aren't exported): `Assembled.manifest`, `.roles`, `.toolSource` and `.fingerprint`; `assemble`'s `toolUpstream` input and the route fields on `upstream`; `RulebookContext.path`.

## Carry items

**19-05 (merges after this):**
- `src/wrap.ts`: both plans edit the same `assemble(...)` line. Once wrap passes `upstream: { id: 'wrap' }`, `toolUpstream: 'wrap'` becomes redundant (`input.upstream.id` wins); keep it or drop it.
- The evidence profile is `assembled.manifest?.manifest.evidence.profile ?? 'facts'`; type it as your `EvidenceProfile`.
- Switch `NO_RULEBOOK_POLICY_HASH` to hex (deviation 6).
- Once `DeploymentKeys` has `principal`, the cast in `keyRefs` can go; the fingerprint already covers it.
- My additions to `Assembled`, `MCPackConfig`, `CONFIG_KEYS` and `index.ts` sit at the ends of their blocks.

**19-07:**
- The writer record takes `started.fingerprint` and `manifest.deployment.generation`. Pass the journal's active hash method and the checkpoint location through `FingerprintOptions`, or recompute with `configFingerprint`.
- When the store guard becomes the journal requirement, replace the inference in `assertSealed` with an explicit test-store check, and decide where `config.journal.dir is required…` goes relative to the unsealed refusals.
- Add a public-entry-point SL-1 test (inline rulebook plus journal gives `UNSEALED_RULEBOOK`).
- §5.4 step 6 (generation checks) is yours.

**19-10:**
- `mcpack manifest hash|check` should call `parseManifest(bytes, label)` / `loadManifest` for the same validation and hash.
- When the bin ships, remove the "Status" note and the "Getting the hash" interim section from `docs/manifest.md`.
- Add `docs/manifest.md` to the `mkdocs.yml` nav (not in my files; today the page builds but isn't linked).

**Docs / CHANGELOG (owner of the 2.0 upgrade notes):** inline rulebooks are refused in enforce mode; every policy hash changed encoding once.
