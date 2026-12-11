---
phase: 20-adapter-conformance-and-e2e-example
plan: 07a
status: complete
board_checkpoint: not triggered (Task 3's stop went to the CTO, who ruled it within the signed draft; no signed limit, the order copy-check-freeze, a refusal's wire text or an operator line changed; no call fails after admission)
---
# 20-07a Summary: the identity limits (draft §7, carry item 14)

`PERSISTED_LIMITS` has the eight signed identity limits, and every principal MCPack takes from a token, a custom `identity.resolver` or a static configuration goes through one check, `admitPrincipal` in `src/identity/limits.ts`. The check reads each field once into a copy, checks the copy against every limit, deep-freezes it, and hands on only the copy. A principal over a limit is refused, never cut down. MCPack's own principals (the token mapping's, the static principal) are admitted when they are made, so they pass again without a copy. A token whose principal would be over a limit gets today's 401 `invalid_token` at both endpoints, and the operator sees the signed line once per issuer. Held calls are held, or refused `record_too_large` at admission. The journal writer refuses no batch, which needed a one-line fix in `src/holds/admit.ts` (Task 3).

**Commits** (`plan/20-07-identity`, started from `feat/20-conformance-e2e` at 576920b; rebased onto 4eabe56, 0ef46d0 and then 37eac5f, so these are the hashes on 37eac5f):
- `ac2bed4` test(20-07a): the identity limits at their edges, before the check (Task 1);
- `5e3b84f` feat(20-07a): the eight identity limits and the one check on principals (Task 1);
- `72f3185` test(20-07a): tokens, static principals, the claims allowlist and resolvers held to the identity limits (Task 2);
- `876e3c0` feat(20-07a): MCPack's own principals and custom resolvers pass the identity check (Task 2);
- `9f75096` docs(20-07a): upgrade note for the identity limits (B-20-4's parts here);
- `4bda81e` test(20-07a): the worst-case held call, held or refused at admission, never by the writer (Task 3);
- `5f52c84` fix(20-07a): hold admission measures the sealed request as the writer does (Task 3);
- `3742168` docs(20-07a): known limit: a held call's practical size, measured;
- `fbe66bd` docs(20-07a): summary;
- `06c64cd` test(20-07a): the lower edges as pairs: required strings, kind, optional empties (the CTO's review, m9: ID-L-16);
- `9448192` docs(20-07a): summary after the rebase onto 0ef46d0;
- this update (20-07b's key counting moves (a), below).

Each `test` commit was seen to fail before its `feat` or `fix` commit: Task 1's because `limits.js` was missing and the `PERSISTED_LIMITS` exact-value test failed; Task 2's 19 new tests; Task 3's boundary pair (b).

## The check, for 20-07b (`src/identity/limits.ts`)

| Export | What it does |
|---|---|
| `admitPrincipal(value: unknown, onOverLimit?: () => void): Principal \| undefined` | An admitted principal comes back as it is. Anything else must be a frozen object; its fields are read once each, into a copy, in this order: kind, issuer, subject, clientId, tenant, delegation, scopes, budgetKey, userKey, tokenExpiresAt, claims. The copy is checked and deep-frozen (claims as a null-prototype object), added to the admitted set and returned. Over a byte or count limit: `onOverLimit()` is called, then `undefined`. Malformed (a wrong type, an empty required string, a hole, a lone surrogate, a non-finite number, a claim value that isn't a string, finite number or boolean): `undefined` with no call. Unknown fields, and a hop's fields other than `subject` and `issuer`, are dropped. |
| `isAdmittedPrincipal(value): value is Principal` | Membership in the admitted set (a `WeakSet`): for 20-07b's `isUsablePrincipal` |
| `scopesWithinLimits(scopes: readonly string[]): boolean` | The three scope limits, for the token mapping's early check |
| `type PrincipalSource` | `'the identity resolver' \| 'a caller of handle.approvals' \| 'a caller of createGate'` |
| `warnOverLimitOnce(source: PrincipalSource): void` | Prints `MCPack: <source> gave a principal over MCPack's identity limits; it was refused.` once per process per source |

Array lengths are checked before any element is read, so a length of 1e9 is refused as over the limit, not walked. The copy and the check are one pass. A value is read once and only the copy is checked, so a getter or a shallow-frozen input with mutable arrays can't change what was checked (ID-L-12, ID-L-13).

## Task 1: the eight limits

`PERSISTED_LIMITS` gains `principalScopes` 128, `scopeBytes` 256, `principalScopesBytes` 4,096 (UTF-8 of `JSON.stringify(scopes)`), `issuerBytes` 2,048, `tenantBytes` 289, `principalKeyBytes` 2,048 (`budgetKey`, and `userKey`), `principalClaims` 64 and `claimNameBytes` 256. A claim value is held to 256 bytes too, as the token mapping already did, and a hop's subject and issuer to `subjectBytes`. `test/contracts.test.ts` has the `PHASE_20_PENDING` map in 20-05a's shape (`{ PERSISTED_LIMITS: '§7' }`). The word-for-word test skips the declaration; a new test parses ADR-004 v0's block and asserts that every v0 key keeps its value and the eight new keys have exactly the signed values. `test/identity-limits.test.ts` (ID-L-1 to ID-L-16) tests every limit at its edge as an at-limit and over-limit pair (m9), with multibyte characters there, scopes JSON grown by escapes, malformed fields, holes (also with `Array.prototype` polluted), lone surrogates in every string, the deep copy and freeze, getters read once, the cache, and the three operator lines. ID-L-16 (m9) pairs the lower edges: each required string (issuer, subject, `budgetKey`, `userKey`, a hop's subject and issuer) passes at one character and is refused empty; `kind` passes as `verified` or `static` only; an empty `clientId`, tenant or scope is admitted. When 0ef46d0 brought 20-05a's own `PHASE_20_PENDING` entries (`RESERVED_RULE_PREFIXES`, `RESERVED_RULE_IDS`, `'§2.1 rule 8'`), the rebase merged the two maps and loosened this plan's section-format check to allow text after the section number.

## Task 2: where principals enter

| Source | Check | Refusal | Operator line |
|---|---|---|---|
| A token (the default mapping) | The scope limits right after the lone-surrogate check, before the PersonResolver is asked; then `admitPrincipal` on the built principal (issuer, keys, claims) | `null`: 401 `invalid_token`, "The access token is invalid.", at the MCP and the approver endpoint | `MCPack: a token from issuer "<issuer>" was refused: its principal is over MCPack's identity limits (PERSISTED_LIMITS; …). Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).`, once per process per issuer, the issuer through `escapeForDisplay`; only configured issuers enter the set |
| A custom `identity.resolver` | `admitPrincipal` replaces `isUsablePrincipal` and the lone-surrogate walk (`carriesLoneSurrogate` removed); only the copy is used, the static-transport checks included | The same 401 | `MCPack: the identity resolver gave a principal over MCPack's identity limits; it was refused.`, once per process |
| `identity.static`, `config.developerApprover.principal` | `readStaticConfig` refuses a derived `budgetKey` over 2,048 bytes; `createStaticPrincipal` admits its result | Startup: `MCPack: the static principal's budgetKey (the JSON of its issuer, tenant, subject and clientId) is 2049 bytes long; it may be at most 2048 bytes (UTF-8, PERSISTED_LIMITS.principalKeyBytes). JSON writes a control character as six bytes: shorten these fields, or take the control characters out.` (the developer approver's prefixed `MCPack: config.developerApprover.principal: `) | n/a |
| `identity.issuers[].claims` | More than 64 distinct names; a name over 256 bytes | Startup: `MCPack: identity.issuers[0].claims of issuer "<issuer>" names 65 claims; a principal holds at most 64 (PERSISTED_LIMITS.principalClaims), so every token carrying them would be refused.`; `MCPack: identity.issuers[0].claims[1] of issuer "<issuer>" is 257 bytes long; claim names are at most 256 bytes (UTF-8, PERSISTED_LIMITS.claimNameBytes).` (never the name) | n/a |

`isUsablePrincipal` was left unchanged here; 20-07b makes it mean "made or admitted by MCPack". Over real HTTP (`test/identity-http.test.ts`), tokens with 129 scopes, a 257-byte scope or 4,097 bytes of scopes get 401 at the MCP endpoint and at an approver listener on a Unix socket. At the limits, both endpoints serve. The lines printed are exactly one per issuer.

## Task 3: the worst-case held call

On the journal store (`test/support/journal-gate.ts`; `issue_refund` above 10,000 is held for `finance`), every principal passed through `admitPrincipal` first. The 8 KiB case is a canonical `{ tool, args }` of exactly 8,192 bytes.

| Principal | JSON | Small arguments (79 B) | Held request of 8 KiB |
|---|---|---|---|
| Every identity limit at its maximum (issuer 2,048, clientId 256, tenant 289, 8 hops, 128 scopes in 4,096 B, keys 2,048, 64 claims) | 48,419 B | `record_too_large` | `record_too_large` |
| The same without claims | 15,228 B | `record_too_large` | `record_too_large` |
| 4,096 bytes of scopes | 4,392 B | held | `record_too_large` |
| 4,096 bytes of scopes and 8 hops | 8,703 B | held | `record_too_large` |
| 4,096 bytes of scopes, 8 hops and 2,048-byte keys | 12,680 B | `record_too_large` | `record_too_large` |
| 64 claims at their limits | 33,461 B | `record_too_large` | `record_too_large` |
| An ordinary principal | 298 B | held | `record_too_large` |

These tests ran under the gate's default evidence profile, `'facts'`, so a run's authorized record carried no arguments; 20-07b runs them under `'raw'`, which the estimate models, with the same outcomes. The test asserts the signed property for every cell (the CTO's ruling; the plan's "held" for the largest principal with small arguments was dropped). Each call is held, or refused `record_too_large` at admission. A refusal writes its `denied` record and no hold, sealed request or `hold.created` event. The writer's `conflicts.recordTooLarge` and `batchTooLarge` stay 0. `recordTooLargeAtDecision` stays 0. Each hold, approved with a 4 KiB attestation (the largest an approver may give), runs once and completes. The journal reopens over what was written.

**The practical limits**, each pinned as a boundary pair:

- **(a)** With an ordinary principal (298 B of JSON), a held request of **7,364 bytes** is held and 7,365 is refused. Since 20-07b counts the authorized record's key, it is **7,302** held and 7,303 refused. This is set by the worst-case `authorized` record, which carries the arguments as under `raw` with about 9 KB of maximum-size fields (a 4 KiB attestation, 16 rules and scores). A principal 1,000 bytes larger in `userKey` left it unchanged. Delegation hops count there too: with 8 hops at their limit, 3,157 bytes (measured, not pinned).
- **(b)** With tiny arguments, a principal of **11,449 bytes** of JSON is held and 11,450 is refused. This is set by the sealed request, which holds the arguments and the whole principal (base64url of AES-GCM, about 4/3), so the figure is the same whichever fields hold the bytes: keys over 4,096 bytes of scopes and 8 hops, or claims (both tested). Arguments and principal share that room: with 4,096 bytes of scopes, a request of up to 7,136 bytes (measured, not pinned).

At every boundary, the hold approved with a 4 KiB attestation ran once. No realistic token comes near (b). `heldRequestBytes` (8 KiB) itself never binds first: a request between 7,365 bytes and 8 KiB is refused `record_too_large`, and only one over 8 KiB gets `hold.request_too_large`.

**Found and fixed: the writer refused some batches.** Admission checked the sealed request as `JSON.stringify(value)`. The file store measures `JSON.stringify([key, value])` (`recordBytes`, `src/journal/file-store.ts:641`), and the `hold-request/hmac-…` key is about 125 bytes. A sealed request within that margin passed admission and was refused at commit, about 130 bytes of principal or arguments above (b), and above 7,136 with 4,096 bytes of scopes. A probe saw 17 such refusals. Admission then answered `record_too_large` (`admit.ts:583`). The batch was atomic, so the caller saw the signed refusal and nothing was written in part, but the limit failed closed at the writer. `5f52c84` counts the key (`recordBytesOf`), so admission refuses exactly the calls the writer did. (b) failed before the fix and passes after; no other test changed.

## Files outside `files_modified`, and why

- `src/holds/admit.ts` (`5f52c84`, one check and its helper): the plan's done criterion, "the limits fail closed at admission, never at the writer", was false without it (above). No limit, refusal text or caller outcome changed. `worstHold` and `worstAuthorized` still don't count their keys. They bound records written later at their worst case, with larger margins (sha512 digests with 32-byte key IDs, 64-byte IDs, `MAX_SAFE_INTEGER` times). Counting the evidence key in `worstAuthorized` would move (a) by about 70 bytes and refuse calls that run today, so I left that decision to the CTO. The CTO ruled that the signed property wins; 20-07b counts both keys ((a) moves by 62 bytes; the measured margins are in `20-07b-SUMMARY.md`).
- `test/identity-approver.test.ts`: two assertions expected a custom resolver's principal to be handed on as the same object (`toBe`); §7 hands on a copy (`toEqual`).

## Gates

On this machine (Node 22.23.3, WSL 2), 2026-12-11, after `38f43bc`, on 576920b:

| Step | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | Exit 0 |
| Plan verify: `npx vitest run test/admission.test.ts test/holds.test.ts` | 2 files, 69 tests passed |
| `npm run test:coverage` | Exit 0: 98 files, 4,331 tests passed; statements 99.5% (floor 99%), branches 97.99%, functions 98.89%, lines 99.78%. `src/identity/limits.ts`, `principal.ts`, `config.ts` and `resolver.ts` are fully covered; `static.ts` has one uncovered branch (:112), which was already uncovered |
| `npm run check:invisible` | 588 files clean |
| `npm run test:multi` | Not run: no journal, duty or evidence path changed (the fix is admission's pre-check) |
| Latency harness | Not run locally (as instructed); principals made by MCPack stay on the cached path |

**Trial merge** onto the phase branch as it is now (`4eabe56`, with 20-08), in a detached scratch worktree since removed: no conflicts (`CHANGELOG.md` auto-merged), both typechecks exit 0, and 98 files, 4,345 tests passed.

**Rebases.** Onto 4eabe56 (20-08): clean. Onto 0ef46d0 (20-05a, 20-05b, 20-06, 20-15a): two conflicts, `test/contracts.test.ts` (both plans' `PHASE_20_PENDING`, above) and, in 20-07b's commit, `scanRefused` in `src/gate.ts` (20-06 made it return a decision ID). Onto 37eac5f (20-11b, 20-10): clean, `listener.ts` and `gate.ts` merged with both sides. After the rebase, with 20-07b on top, all gates pass; the figures are in `20-07b-SUMMARY.md`.

## Deviations

1. `src/holds/admit.ts` and `test/identity-approver.test.ts` (above).
2. **A delegation hop given as a bare string** is now refused from a custom resolver even when it holds a valid pair: §7 makes hops objects `{ subject, issuer? }`. `test/identity-surrogates.test.ts` expects that for that one case.
3. **A non-frozen principal** is still refused before the copy (today's "unusable" rule, which existing tests rely on). A frozen one with mutable arrays is copied, so the copy is what's used.
4. The `principalKeyBytes` comment says `budgetKey`, not the draft's `quotaKey`: the rename is 20-14's. The `PERSISTED_LIMITS` JSDoc engine sentence is also left to 20-14.
5. The claims limits apply to the allowlist only and count distinct names (65 entries with one duplicate start). `person.claim` and `tenant.claim` names never enter a principal and aren't held to them.
6. Task 3's largest principal keeps ALICE's subject (the journal gate maps roles by subject; a 256-byte subject only makes it larger, and its row is refused anyway).
7. ID-L-14 loads a fresh copy of `limits.ts` (`vi.resetModules`), so "once per process" doesn't depend on test order.

## For 20-15

The signed §7 sentence "a call with arguments near 8 KiB **and a large principal**" understates it: arguments near 8 KiB are refused for any principal, an ordinary one included ((a) above). `docs/contracts.md` should say "for any principal". This corrects the wording, not the rule.

## For the CTO

- **`principalKeyBytes` shadows `issuerBytes` for tokens.** `budgetKey` and `userKey` both contain the issuer, so a configured issuer within the rest of a key's JSON (tenant, subject and client ID, or the person value; tens of bytes) of 2,048 bytes has every token refused by the key limit, though it passes `issuerBytes` (IM-10: 2,049 refused, 1,500 maps). The line names the issuer either way. Nothing refuses such an issuer at startup.
- **(a) and (b) move with the record formats.** Both are pinned, so a change that grows or shrinks a hold or evidence record fails the test; the CHANGELOG line has to move with it (the test file says so).
- Malformed principals are refused silently. Only byte and count limits print a line, so a resolver returning garbage is seen as 401s alone, as before.
