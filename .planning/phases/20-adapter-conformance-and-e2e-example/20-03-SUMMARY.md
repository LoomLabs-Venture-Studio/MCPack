---
phase: 20-adapter-conformance-and-e2e-example
plan: 03
status: complete
board_checkpoint: not triggered (no input both functions accepted changes bytes)
---
# 20-03 Summary: one canonicaliser (D-20-16, carry item 8)

MCPack now has one canonical-JSON function, `canonicalise` in `src/canonical.ts` (RFC 8785, JCS). The journal's `canonicalJson` is no longer a function of its own: `src/journal/format.ts` keeps the name as a one-line alias, `canonicalise(value, { undefinedMembers: 'omit' })`, marked for 20-14 to move its call sites and remove it. `grep -rn "function canonicalJson" src/` finds nothing. Where the two disagreed, the stricter refusal wins, and no input both accepted changes bytes, so no hash moved: not the policy hash, the manifest hash or its tool pins, the configuration fingerprint, a keyed digest, or a journal frame or chain.

A lone surrogate in configuration is now refused at startup by the field that holds it, never by its value.

**Commits** (`plan/20-03-canonical`, from `feat/20-conformance-e2e`):
- `776a4d2` test(20-03): the differential test, before the merge (Task 1);
- `fab4453` refactor(20-03): one canonicaliser; startup refusals name the field (Task 2);
- `ddd4d27` docs(20-03): CHANGELOG known limits;
- this summary.

## Task 1: the differential test at 1d5a611

`test/canonical-differential.test.ts` (commit `776a4d2`, before any change to `src/`) gives both functions the same inputs and classes each one. The inputs are:

- 120,000 seeded values (seed 20_0301; a mulberry32 generator, no new dependency): JSON values, and the same with `undefined` members and elements, holes, class instances, `Date`, `Map`, boxed primitives, typed arrays, `Buffer`, objects with other prototypes, `toJSON`, `__proto__` keys, functions, symbols, bigints, non-finite numbers and lone surrogates; every number edge (−0, 1e21, 1e-7, 5e-324, `MAX_SAFE_INTEGER` ± 1); escapes; and keys that sort differently by UTF-16 code unit and by code point;
- nesting at 1, 2, 31, 32, 63, 64, 65, 66, 100, 128, 512 and 1,000 levels, each with 12 leaves;
- the fixtures of `test/canonical.test.ts` (RS-6, its 500-value seed-18_01 corpus) and `test/journal-format.test.ts` (JR-3's pinned bodies, JR-5's RFC 8785 samples, numbers and refusals);
- a pinned digest: sha256 over the canonical text of every input both accept among 20,000 more (seed 20_0302): 18,339 inputs, `98b9f540…8a73`.

| Inputs | Both accept (byte differences) | Both refuse | Only `canonicalise` accepts | Only `canonicalJson` accepts |
|---|---|---|---|---|
| Seeded, 120,000 | 109,850 (**0**) | 5,837 | 3,398: a hole in 1,451, a non-plain object in 2,068; 905 of its texts aren't JSON | 915: all an undefined member; 23 have one under a name with a lone surrogate (in 22, that name is what `canonicalise` refused) |
| Nesting, 144 | 72 (**0**) | 36 | 24 | 12 |
| Fixtures, 556 | 537 (**0**) | 15 | 3 (JR-5's `Date`, `Map` and hole) | 1 (JR-5's undefined member) |

No input that both accepted got different bytes, so the board checkpoint was not triggered and Task 2 went ahead.

## The disagreements and how each was resolved

| At 1d5a611 | `canonicalise` | `canonicalJson` | Now |
|---|---|---|---|
| An array hole | skipped it and wrote text that isn't JSON (`[1,,3]`) | refused it (as `undefined`) | Refused in both forms: `MCPack: canonical JSON (RFC 8785) refuses an array with a hole.` |
| An object that isn't plain data (a class instance, `Date`, `Map`, `Set`, `RegExp`, `Error`, a boxed primitive, a typed array, `Buffer`, another prototype) | wrote its own enumerable properties, never `toJSON` (`{}` for a `Date`) | refused it | Refused in both forms: `… refuses an object that is not plain JSON data.` |
| An object member whose value is `undefined` | refused it | left it out, as `JSON.stringify` does | Decided by caller (below): refused by default (`… refuses an object member whose value is undefined.`); left out in the journal form |
| An undefined member whose name has a lone surrogate | refused it (it read the name first) | left it out before reading the name | Refused in both forms: the name is read first |

**Undefined members, by caller.** Every former `canonicalise` caller (arguments, keyed digests, the policy hash, rulebook targets, the manifest hash and pins, the configuration fingerprint, statements, holds, plans, reservations, evidence profiles, the stages) refused them and keeps refusing them: the default, `undefinedMembers: 'refuse'`. Every former `canonicalJson` caller (journal frames, both chains, compaction, recovery, the file store, checkpoints, the file sink) writes records whose optional fields may be `undefined`, and keeps leaving them out: `canonicalJson` passes `'omit'`. So each caller keeps its own behaviour, and no input either side accepted changes bytes.

**One set of refusal texts.** Every refusal is a `TypeError` with one fixed text that carries none of the input: `MCPack: canonical JSON (RFC 8785) refuses` followed by `a string with a lone (unpaired) UTF-16 surrogate`, `a non-finite number`, `an array with a hole`, `an object that is not plain JSON data`, `an object member whose value is undefined`, or `a value of type undefined|function|symbol|bigint`. They replace `MCPack: canonicalise accepts only JSON values.`, `MCPack: canonicalise refuses a string with a lone (unpaired) UTF-16 surrogate.` and the journal's `… refuses a string with a lone surrogate.` No code in `src/` matched on those texts (checked: `src/approver/routes.ts` maps any `TypeError` starting `MCPack: ` to 400, as before).

## Task 2: the merge, checked

The differential test now checks the merged function against copies of both functions as they were at 1d5a611, on the same inputs:

- by default it writes exactly what `canonicalise` wrote, for every input `canonicalise` accepted except one with a hole or a non-plain object, which it refuses;
- in the journal form it writes exactly what `canonicalJson` wrote, for every input `canonicalJson` accepted except one with an undefined member named with a lone surrogate, which it refuses;
- on every input both accepted, it writes the same bytes in both forms: **0 differences** on 109,850 seeded inputs, 72 nested and 537 fixtures; the pinned digest of the 18,339-input corpus is unchanged;
- whatever either refused for a hole or a non-plain object, it refuses in both forms; it accepts nothing both refused; every refusal matches the fixed texts above.

Newly refused, seeded: a hole in 1,451 inputs, a non-plain object in 2,068, an omitted member named with a lone surrogate in 23. Two mutations of the merged function (letting holes through; writing −0 as `-0`) each fail four or five of the six tests.

**The test suites, compared call by call.** As an extra check, a temporary build of `canonicalise` (removed before commit) ran the copies at 1d5a611 beside every call and logged any call where the merged result differed. Across the unit suite without the differential test (at least 566,000 default-form and 306,000 journal-form calls) and `npm run test:multi` (at least 112,000 and 1,303,000, in child processes too), no call changed bytes and none was newly refused. The only newly refused calls anywhere were the differential test's own inputs. So no caller in the tests passes holes, class instances or omitted lone-surrogate names.

## Hashes: unchanged

- The differential result above: identical bytes on every input both accepted.
- No pinned value was edited, and all pass: JR-3's frame vectors and both chains (`test/journal-format.test.ts`), `NO_RULEBOOK_POLICY_HASH` (`test/pipeline.test.ts`) and the differential corpus digest. These are the suite's only literal hash pins; the policy hash, manifest, fingerprint and keyed-digest tests (`test/rulebook.test.ts`, `test/manifest.test.ts`, `test/fingerprint.test.ts`, …) compute their expected values through `canonicalise` and pass unchanged.
- The rc19 test deployment (`test/harness/rc19-server.ts`; there is no checked-in rc19 hash, so it was captured before the merge, at `776a4d2`, whose `src/` is 1d5a611's):
  - a fresh deployment made by the merged code has the same manifest hash, `sha384:73e2ef3fe1811368f0b7dcf4d9a2786f31d81f5af70196054bcd4874e78ebee16e4cb847bae2acd019006e96041d76ae`, the same `manifest.json` bytes (sha256 `6e24d2dd…95ce`) and the same policy hash in its records, `sha384:058f2245dff4cc1d6e40ed1e97a63b195998849f3cc1d5507a2cccb220e600b7c0d666ce26299b33332c2a5d31953473`;
  - the merged code started as a second writer on the pre-merge deployment's journal, in place: the journal refuses a copy whose configuration fingerprint differs ("another configuration already runs as generation 1"), so the fingerprint is unchanged too. `mcpack journal verify` (merged code) then read the journal, with frames from both, as undamaged, both chains continuous and its checkpoint matching;
  - a control: a *copy* of the pre-merge deployment under another path is refused with that message by the pre-merge code as well as the merged code, so the fingerprint depends on the deployment's path (as before), not on the merge.

## Startup refusals that name the field

| Source | Example refusal |
|---|---|
| `config.rulebook` | `MCPack: config.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.` (a key: `config.rulebook.tools has a key with …`) |
| The manifest file | `MCPack: manifest.rulebook.tools.echo.effect has a string with a lone (unpaired) UTF-16 surrogate escape, which canonical JSON (RFC 8785) refuses (in the manifest file "…").` Also keys and `manifest.tools[0].name`. Text that doesn't parse, or a duplicate key whose last value hides the escape, keeps the file-level refusal. |
| A served tool's `inputSchema` the manifest pins | `MCPack: tool "echo" has a string with a lone (unpaired) UTF-16 surrogate at inputSchema.properties.text.description, which canonical JSON (RFC 8785) refuses, so the manifest can't pin it.` |
| `identity.issuers` | `MCPack: identity.issuers[0].claims[1] of issuer "https://issuer.example" has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.` Also `person.claim`, `tenant.claim`, `person.version`. |
| `roleMapping` | `MCPack: config.roleMapping[1].when.subject has a lone (unpaired) UTF-16 surrogate, …` Also `when.issuer`, `when.tenant`, `when.scopesAll[i]`/`scopesAny[i]`, `when.claims.<claim>`. |
| `roles` | `MCPack: a role name in config.roles has a lone (unpaired) UTF-16 surrogate, … Rename the role.`; `config.roles.agent.tools[1]`, `….inherits[0]`, a v1 list's `config.roles.agent[0]` |
| `identity.static`, `config.defaultRole`, `config.developerApprover.principal`, a role-mapping `role` | Already named (19-FIX-identity-surrogates), unchanged; a mapped role that `config.roles` also defines is now refused at `config.roles` first |

Each has a startup test in `test/canonical.test.ts` ("startup: a lone surrogate in configuration is refused by the field holding it"), which also checks the message carries no lone surrogate. Every one of these inputs was refused at startup before too, by the configuration fingerprint, the policy hash or the manifest's pins, with the generic text (probed before the change for an issuer's claims, person and tenant claims, a role name, a `tools` entry and a role-mapping `subject`; the rest by reading `src/manifest/fingerprint.ts`): only the message changed, and no configuration that started before is refused now.

## Callers

`grep -rn "canonicalise\|canonicalJson" src/` before the change: `canonicalise` in `src/rulebook/validate.ts`, `src/rulebook/target.ts`, `src/manifest/fingerprint.ts`, `src/manifest/manifest.ts`, `src/approver/hold-view.ts`, `src/approvals/run.ts`, `src/approvals/statement.ts`, `src/holds/admit.ts`, `src/plans/plan-store.ts`, `src/pipeline/reserve.ts`, `src/evidence/profile.ts`, `src/pipeline/stages.ts`, `src/canonical.ts`; `canonicalJson` in `src/evidence/file-sink.ts`, `src/journal/compaction.ts`, `src/journal/chain.ts`, `src/journal/file-store.ts`, `src/journal/recover.ts`, `src/evidence/checkpoint.ts`, `src/journal/format.ts`. **No call site changed**: the `canonicalise` callers get the default, and the `canonicalJson` callers get the alias. `src/manifest/manifest.ts` and `src/rulebook/validate.ts` changed only to name the field.

One behaviour change follows from the stricter refusal, in `src/pipeline/reserve.ts`'s `keptJson` (unchanged code): a build-mode tool result holding a value that isn't plain JSON data, such as a `Date` in `structuredContent` (the SDK's `isCallToolResult` accepts one), is no longer kept for a retry of the same operation. Before, it was kept as `canonicalise` wrote it (`{}` for a `Date`), which isn't what the client received. Results from wrap and proxy mode come off the wire and are always plain.

## Files outside `files_modified`, and why

- `src/identity/config.ts`, `src/identity/role-mapping.ts`, `src/roles.ts`: the plan's truth "a lone surrogate in configuration is refused at startup with a message that names the field" names identity strings. These were refused only by the configuration fingerprint (`src/manifest/fingerprint.ts`), with the generic text, after the snapshots that know each field's path. Each check sits in the existing snapshot validator, as 19-FIX did for the static principal and the mapped role. CHANGELOG listed these as a known limit.
- `test/lone-surrogates.test.ts`: it asserted the old texts (the canonicaliser's message, the rulebook's and the manifest's file-level refusals) and called the merge a carry item. Only expectations and wording changed.
- `test/identity-surrogates.test.ts`: one case mapped a role that `config.roles` defines with a lone surrogate in its name and expected the role mapping's refusal; `config.roles` is read first and now refuses the name itself (`MCPack: a role name in config.roles has a lone (unpaired) UTF-16 surrogate, … Rename the role.`). The case now expects that; the case without the role in `config.roles` still expects `config.roleMapping[1].role`.
- `CHANGELOG.md` (its own commit, `ddd4d27`, so it can be dropped): the known limits "A tool result holding a lone surrogate isn't kept" (adds the non-plain case above) and "Some startup refusals don't name the field" (now only `config.riskEngine`'s name and version).

## Gates

Task 2's verify command, step by step, on this machine (Node 22.23.3, WSL 2, 2026-12-11):

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| `npm run test:coverage` | Exit 0: 97 files, 4,208 tests passed; statements 99.51% (floor 99%), branches 97.94%, functions 98.94%, lines 99.77%. `src/canonical.ts`, `src/journal/format.ts`, `src/identity/config.ts` and `src/identity/role-mapping.ts` are fully covered |
| `npm run test:multi` | Exit 0: 17 files, 62 passed, 1 skipped |
| `latency-v2.ts --gated --reps 15 --limits ci` | Exit 0, PASS (below) |
| `latency-v2.ts --durable --reps 15 --limits ci` | Exit 0, PASS (below) |
| `npm run check:invisible` | Exit 0 |

The first coverage run in the chain failed one test: `test/identity-surrogates.test.ts` expected the role mapping's refusal for a role that `config.roles` defines with a lone surrogate in its name, which `config.roles` now refuses first ("Files outside", above). After that expectation changed, the file passed 43 of 43 and the coverage run above passed in full. The other steps ran once each; none was rerun. After the last edit, `npm run typecheck:test` and `npm run check:invisible` were run again on the committed tree: exit 0.

## Latency

These are the same two commands as CI's `latency` job (`.github/workflows/ci.yml`), run here rather than on CI's runner: this machine (Intel i7-14700KF, 24 logical cores, WSL 2, ext4) was shared with two other plans' test suites and two review agents (load average 2 to 3.4), and its `fsync` is about 18 times slower than the runner's. The pre-merge rc19 control and `mcpack journal verify` ran during the gated step's first 40 seconds (runs 1 to 6 of 90). HL is the Hodges–Lehmann paired p99 difference, with its 95% CI.

| Step, variant | N | This run: HL (95% CI) | Limit | Verdict | Phase 19 CI (run 48572487318, `66638ac`): HL |
|---|---|---|---|---|---|
| Gated, Gp′ − B1′ | 1 | 1.19 ms (1.168–1.209) | 150 ms | PASS | 1.543 ms |
| Gated, Gp′ − B1′ | 32 | 14.949 ms (14.573–15.349) | 150 ms | PASS | 18.879 ms |
| Gated, G0′ − B1′ | 1 | 0.759 ms (0.732–0.79) | 50 ms | PASS | 1.018 ms |
| Gated, G0′ − B1′ | 32 | 0.919 ms (0.634–1.174) | 50 ms | PASS | 1.963 ms |
| Durable, G0′d − B1′ | 1 | 8.311 ms (7.937–10.646) | 62.827 ms | PASS | 1.622 ms (limit 50.71) |
| Durable, G0′d − B1′ | 32 | 12.983 ms (12.041–15.542) | 62.827 ms | PASS | 11.096 ms |
| Durable, Gp′d − B1′ | 1 | 8.546 ms (8.31–8.858) | 162.827 ms | PASS | 2.044 ms (limit 150.71) |
| Durable, Gp′d − B1′ | 32 | 20.555 ms (18.901–23.318) | 162.827 ms | PASS | 22.508 ms |

- **F** (`fsync_p99`): 6.4136 ms here, 0.3552 ms on the Phase 19 runner, so the durable limits are 50 or 150 ms plus 12.827 ms. The durable N=1 cells are higher than CI's by about one `fsync` (each call waits for its own); at N=32, where calls share a flush, they are close to CI's.
- **Reported cells** (never judged, D-19-45), no call refused in any: two copies − B1′ 15.435 ms (N=1) and 12.938 ms (N=32), within the one-copy line; T-M9 lock wait over ½F, handoff within; one-busy-one-idle not starved (overtakes p99 1), with the one-copy caller's p99 between 24 and 638 ms across the five repetitions, which follows the machine's load from the other suites.
- What the merge adds to a call's path is small: `canonicalise` on the arguments now checks each object's prototype (the journal's function already did) and, for an `undefined` element only, whether it is a hole. Neither is measurable against these limits.
- CI runs both steps on the branch's pull request; the judged run is at phase close (D-20-20).

## Deviations

1. **`undefined` members are an option, not one rule.** The plan said to decide them by what each caller needs today, with no byte change for any input either accepted. Refusing them everywhere would refuse journal records with optional fields; leaving them out everywhere would loosen arguments and every hash input. So `canonicalise` takes `{ undefinedMembers: 'refuse' | 'omit' }` (a new exported type, `CanonicalOptions`, not exported from `src/index.ts`).
2. **`canonicalJson` stays as a one-line alias** in `src/journal/format.ts` (a `const`, so `grep "function canonicalJson"` finds nothing), marked for 20-14, as the plan allowed: it keeps 21 call sites in 7 journal and evidence files unchanged.
3. **Files outside `files_modified`** (above): three source files for the identity strings, two test files whose expectations named the old texts, and `CHANGELOG.md`.
4. **New exports from `src/canonical.ts`** (not from `src/index.ts`): `CanonicalOptions`, `findLoneSurrogate`, `LoneSurrogateAt`, `fieldPath`.
5. **The lone-name count.** Task 1's header said 22 of the 915 had an undefined member under a lone-surrogate name; it counted the inputs where `canonicalise` refused for that name. The merged check counts every input that has one: 23 (in one, `canonicalise` reached another undefined member first). The header now gives both.

## ADR change log (for the Phase 20 revision)

- **Item 42 (19-04), amended:** "Canonical JSON refuses lone surrogates; `undefined` is absent" becomes: one canonical JSON function, `canonicalise` (D-20-16), refuses a lone surrogate in any string or name (also the name of a member it leaves out), a non-finite number, an array hole, an object that isn't plain data, and `undefined`, functions, symbols and bigints. An object member whose value is `undefined` is refused, except in the journal's form (`undefinedMembers: 'omit'`), where it is absent, as before.
- **Item 131 (19-FIX-surrogates, 19-FIX-identity-surrogates), amended:** lone surrogates are refused at the raw scan, in `canonicalise` (now the only canonicaliser), in verified principals (401) and in role-mapping answers (no role); at startup, one in configuration is refused by its field path, never its value: the rulebook (`config.rulebook.…`), the manifest file (`manifest.…`), a pinned tool's `inputSchema`, `identity.issuers` (claims, person claim, tenant claim, resolver version), `identity.static`, `roleMapping` (conditions and the mapped role) and `roles` (names, `tools`, `inherits`).
- **New:** ADR-001's canonical JSON (and 19-FORMAT-DRAFT §2.4) names `canonicalise` as the one function for arguments, digests, the policy hash, the manifest, the fingerprint and the journal; the merge left every byte as it was.

## For the CTO

- **Residuals, not fixed here:** a lone surrogate in `config.riskEngine`'s name or version is refused at startup with the generic text (probed). By code reading (not run): a proxy upstream's `command`, `args` or `cwd` with one is not checked by `readUpstreams`; with keys, the fingerprint's keyed route digest refuses it with the generic text; without keys, it isn't refused. A tool name with one starts without a manifest (probed). A tool description with one is pinned through `sha384Hex` over UTF-8, which replaces it with U+FFFD, so it is never refused.
- **No depth limit** in `canonicalise` or `findLoneSurrogate` (as before in both functions): input past the stack throws `RangeError`. On the call path, arguments pass the raw scan's 64-level limit first; configuration is the operator's.
- **20-14** removes the `canonicalJson` alias and moves its call sites.
