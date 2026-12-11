---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-identity-surrogates
kind: fix (not a numbered plan)
status: complete
---

# 19-FIX-identity-surrogates Summary: lone UTF-16 surrogates refused in identity strings

A follow-up to 19-FIX-surrogates, decision 1 ("Token-path strings are not scanned"). The edge refuses a lone surrogate in a request body, but the caller's identity strings come from the verified token (or from configuration), and they go into every evidence record: issuer, subject, client ID, tenant, delegation hops, the person and budget keys, and the role that role mapping picks. A claim holding a lone surrogate (a JWT payload is JSON, so `"\ud800"` decodes to one) could make a record the journal's `canonicalJson` refuses, and a `tenant` with one already made hold admission throw. This fix refuses them where the principal is built, and where a role name is configured or chosen.

Commits on `fix/19-identity-surrogates` (from `feat/19-sealed-journal` at c4d25d2):
- `b0adae6` fix(19): refuse a verified principal with a lone UTF-16 surrogate
- `757bc17` fix(19): refuse a static principal or role name with a lone surrogate
- `0ec1571` test(19): lone surrogates in identity strings
- this summary

## Files

| File | Change | Status |
|---|---|---|
| `src/canonical.ts` | exports `hasLoneSurrogate` (the existing `/\p{Cs}/u`); `canonicalise` calls it | briefed (export only) |
| `src/identity/principal.ts` | `mapVerifiedToken` refuses a lone surrogate in each token string | briefed |
| `src/identity/resolver.ts` | `resolve` refuses a principal with one in any string | briefed |
| `src/identity/static.ts` | startup refusal for each static field and role name | briefed |
| `src/identity/role-mapping.ts` | startup refusal for a rule's role; a function's answer with one is no role | briefed |
| `test/identity-surrogates.test.ts` | new, 43 tests | briefed |

`src/identity/config.ts`, `src/transport/raw-scan.ts` and `packages/mcpack-oidc` are unchanged. The OIDC verifier needed no change: it hands `JSON.parse`d claims on as they are, and MCPack's identity layer is where every verifier's output is checked.

## What changed

1. **One detector.** `hasLoneSurrogate(value)` in `canonical.ts` is the regex `canonicalise` already used, now exported; the identity files import it. `raw-scan.ts` scans bytes for escapes, so it has no string detector to share. The journal's `canonicalJson` keeps its own copy until the Phase 20 merge.
2. **Tokens** (`principal.ts`). `mapVerifiedToken` returns `null` (the caller answers 401) for a lone surrogate in:
   - the subject, each hop's subject and issuer, the tenant label, the person claim (all through `isBoundedName`);
   - the client ID and each allowlisted claim's string value (through the new `isIdentityValue`, the byte cap plus this check);
   - any scope;
   - a PersonResolver's answer, with one warning that names no value: `… gave a person key with a lone (unpaired) UTF-16 surrogate, so the token was refused.`

   The issuer needs no check of its own: it must equal a trusted issuer URL, which `config.ts` keeps to printable ASCII. `budgetKey` and `userKey` are `JSON.stringify` output over checked strings. Every check runs before the PersonResolver is called, so the existing rule "a PersonResolver is called only for a token that passed every other check" still holds. A valid pair (an emoji) is accepted everywhere.
3. **Any resolved principal** (`resolver.ts`). After `isUsablePrincipal`, `resolve` refuses a principal with a lone surrogate in the issuer, subject, clientId, tenant, budgetKey or userKey, a hop's subject or issuer (or a hop that is a bare string), a scope, or a claim name or string value. For the default mapping this repeats what step 2 proved. What it adds is a custom `identity.resolver`, whose principal was checked only for shape. Over HTTP every refusal is the existing fixed `OAuthError(InvalidToken, 'The access token is invalid.')`, so the answer is byte for byte the 401 of any invalid token.
4. **The static principal** (`static.ts`), at startup, with a message that names the field and never the value:
   - `MCPack: the static principal's <issuer | subject | tenant | userKey | clientId> has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses.`
   - its role and `config.defaultRole` add ` Rename the role.`
   - `config.developerApprover.principal` goes through `validateStaticConfig`, so it gets the same message with the existing `config.developerApprover.principal: ` prefix.
5. **Role mapping** (`role-mapping.ts`).
   - Startup: `MCPack: config.roleMapping[<i>].role has a lone (unpaired) UTF-16 surrogate, which canonical JSON (RFC 8785) refuses. Rename the role.`, whether or not `config.roles` defines the name. It is checked after the Object.prototype check and before the "not defined" check.
   - Runtime: a mapping function's answer with a lone surrogate gives no role, so default deny. It never throws, and it warns once: `MCPack: the roleMapping function returned a role name with a lone (unpaired) UTF-16 surrogate, so the caller gets no role (no tools). Shown once.` This comes before the configured-role check, so a lone-surrogate answer always gets this warning, never "not a configured role".

**Before this fix, at startup:** every configured string above was already refused, but only when the fingerprint ran `canonicalise`, with its generic message (`MCPack: canonicalise refuses a string with a lone (unpaired) UTF-16 surrogate.`). Steps 4 and 5 run earlier in `assemble`, so their messages now win. **At runtime** nothing refused them: `mapVerifiedToken` built a principal with a lone-surrogate subject (checked before the change).

## Where each identity string is checked

| String | Verified (token) | Custom resolver | Static / developer approver |
|---|---|---|---|
| issuer | exact match to a printable-ASCII URL | `resolve` | startup |
| subject, client ID | `mapVerifiedToken` | `resolve` | startup |
| tenant | label in `mapVerifiedToken` (the namespace is ASCII) | `resolve` | startup |
| delegation hop subject, issuer | `mapVerifiedToken` | `resolve` | none (always empty) |
| scopes | `mapVerifiedToken` | `resolve` | none (always empty) |
| person value / userKey | person value in `mapVerifiedToken`; `userKey` is its JSON | `resolve` | startup (`userKey`) |
| budgetKey | JSON of checked strings | `resolve` | JSON of checked strings |
| allowlisted claims | values in `mapVerifiedToken`; names are configuration (fingerprint) | `resolve` (names and values) | none (always empty) |
| role | rule roles at startup; a function's answer at runtime | same | startup |

## Cost

`runtime.resolve` with the default mapping on a token with two hops, three scopes and one allowlisted claim. Node 22.23.3, 200,000 calls × 7 rounds, the median round, three alternating A/B runs against the base tree:

| | base (c4d25d2) | this fix |
|---|---|---|
| ns per `resolve` | 1,833 / 2,034 / 1,876 | 2,822 / 2,515 / 2,512 |

About +0.65 µs per HTTP authentication (or approver request), of which about 0.1 µs is step 2 and about 0.55 µs is step 3, which rescans the longer `budgetKey`, `userKey` and issuer. A first version of step 3 built arrays with `Array.from` and cost +1.2 µs; it now uses plain loops. On the per-call path, only a role-mapping *function* adds one check, of its answer (a short role name); rules, the gate and stdio (whose principal is checked once at startup) are unchanged. Bearer verification is on the latency harness's measured path, and the change is well under its noise (below).

## Tests and gates

`test/identity-surrogates.test.ts` (43 tests). Each case runs four lone forms (a high, a low, a reversed pair, half of an emoji):
- **the detector** (1): lone forms found, valid pairs and U+D7FF, U+E000, U+FFFF, U+10000 and U+10FFFF not; `canonicalise` agrees;
- **`mapVerifiedToken`** (14):
  - each of 10 token fields refuses at both endpoints: subject, issuer, tenant label, hop subject, hop issuer, a later hop, a scope, the client ID, the person claim, an allowlisted claim;
  - an emoji in each maps, and the principal carries it and encodes;
  - a PersonResolver answer with one gives one fixed warning;
  - a refused token never reaches the PersonResolver;
- **a custom `identity.resolver`** (14): one in any of 13 principal strings is refused by `resolve` (HTTP and stdio) and by `authenticate` with the fixed `invalid_token` `OAuthError`; with an emoji in the same place the principal is handed on unchanged;
- **HTTP end to end** (1), with the identity kit's issuer server and the OIDC verifier:
  - all 40 tokens (10 fields × 4 forms) get a 401 **identical** (status, `WWW-Authenticate`, body) to the 401 for `Bearer not-a-token`;
  - no evidence record is written;
  - the same deployment then serves the default token and a token with an emoji in every field; its records encode with `canonicalJson` and hold no lone surrogate;
- **runtime role mapping** (2):
  - end to end, a mapping function that halves an emoji claim (`dept.slice(0, 1)`) gives no role: `Unknown tool: echo` twice, one warning, two `denied` records with `role: null` that encode;
  - unit, a configured role name with one returned by a function gives no role and one warning, while other answers still map;
- **startup** (11):
  - each static field (6) and the tenant namespace;
  - `defaultRole`;
  - the developer approver;
  - a rule's role, defined in `config.roles` or not;
  - an emoji in every static field and in a role name starts, serves a stdio call, and the records encode.

**Mutation check:** with `principal.ts` and `resolver.ts` reverted to the base, 25 of the 43 fail, the HTTP end-to-end test among them. The issuer row passes either way, because an untrusted issuer never matched.

Every surrogate in the test source is a `\u` escape (checked: the only non-ASCII characters left are `─`, `→` and `…` in comments).

**Gates** (Node 22.23.3, the tree at `0ec1571`, each run whole):

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| `cmp README.md docs/docs.md` | identical |
| `npm run check:invisible` | clean (221 files) |
| `npm run test:coverage` | 77 files, 3,427 tests, **99.87% statements (9,545 / 9,557)**, branches 98.78% (7,317 / 7,407) |
| `npm --prefix packages/mcpack-oidc run test:coverage` | 5 files, 416 tests, 100% statements (581 / 581) |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/ph2-timing.ts` | exit 0, **PASS** (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (not judged: quick run, n = 1) |

Against 19-FIX-surrogates (76 files, 3,384 tests, 9,503 / 9,515): +1 file, +43 tests, +42 statements, all covered (12 uncovered, as before). `canonical.ts`, `principal.ts`, `resolver.ts` and `role-mapping.ts` are at 100% statements, branches and functions. `static.ts` is at 100% statements, with one branch uncovered, as before: `assertStaticAllowed`'s `mode === 'enforce'` can't be false while enforce is the only mode.

**Latency, quick mode** (HL against B1′, one sample per run, so not judged), two runs: the first before step 3's loop rewrite, the second at `0ec1571`:

| Cell (board limit) | 19-FIX-surrogates (base and fix ranges) | this fix |
|---|---|---|
| Gp′ N=32 (20 ms) | 23.1 to 27.9 ms | 25.8, 25.1 ms |
| Gp′ N=1 (1.5 ms) | 0.19 to 0.43 ms | 0.29, 0.30 ms |
| G0′ N=32 (2 ms) | 1.4 to 4.9 ms | 3.98, 2.69 ms |
| G0′ N=1 (1 ms) | 0.07 to 0.43 ms | 0.14, 0.24 ms |

Within the ranges 19-FIX-surrogates recorded. Gp′ N=32 is over 20 ms in quick mode on this machine, at the base too (18-11, 18-14, 19-FIX-surrogates). Only a judged run can rule on the limits.

## Changed test expectations

None. Every existing test passed unchanged: 3,427 = 3,384 + the 43 new ones.

## Decisions for the CTO

1. **Configured strings still under the generic startup message.** These are refused at startup only by the fingerprint's `canonicalise`, so there is no runtime hole, but the message names neither the field nor the place:
   - a role name in `config.roles` (`roles.ts`, not in this fix's files);
   - a role-mapping rule's conditions (`when.issuer`, `tenant`, `subject`, `scopesAll`, `scopesAny`, claim values; `role-mapping.ts`);
   - the identity configuration's claim names (allowlist, tenant claim, person claim) and a PersonResolver's version (`config.ts`).

   With a lone surrogate, none of these can match a principal any more. **Decide:** leave them (19-FIX-surrogates decision 3 is the same question), or a follow-up. The brief named only role names and the static principal, so I kept to those.
2. **Step 3 runs for every principal.** For the default mapping it is provably redundant: `mapVerifiedToken` checked every source string, and the static principal was checked at startup. It costs about 0.55 µs per HTTP authentication. I kept it on because it is the simpler rule ("`resolve` never hands on a principal with a lone surrogate, whoever resolved it") and it guards any field a later change adds to `mapVerifiedToken`. **Decide:** keep, or run it only when `identity.resolver` is set.
3. **The runtime "configured role with a lone surrogate" branch can't be reached in a running server**, because the fingerprint refuses such a name in `config.roles` at startup. In a server, a function's lone-surrogate answer is never a configured role, so it was already no role before this fix; what changed there is the warning. The branch is defence in depth (unit-tested), and it becomes the only guard if decision 1 moves that check out of the fingerprint.

## Noticed, not changed

- **`check:invisible` misses raw private-use and noncharacter code points.** Its class (`FLAGGED` in `scripts/check-invisible-chars.mjs`) covers soft hyphen, zero-width characters, bidi controls, the word joiner and the BOM. While writing the tests, my tool decoded the *valid* `\u` escapes into raw characters, including U+E000 (private use, invisible in most fonts) and U+FFFF (a noncharacter). Lone surrogates stayed escaped because they can't be encoded. The check passed the staged file anyway. I caught it by listing the code points and restored the escapes before committing. A wider class (`\p{Co}`, the noncharacters) would catch this.
- **Scopes have no byte cap.** `mapVerifiedToken` caps every other identity string at 256 bytes (QA W3-L2), but not scopes. They don't go into evidence records today.
- **The gate's `isUsablePrincipal` doesn't check for lone surrogates.** Every runtime principal reaches the gate through `resolve` (HTTP, the approver listener) or is checked at startup (stdio, the developer approver), so nothing gets past. A principal handed to `createGate` directly, as some tests do, isn't checked.

## ADR change log (D-19-37)

No ADR edited. This settles 19-FIX-surrogates decision 1 as briefed: a verified principal with a lone surrogate is refused (HTTP 401), and a role-mapping answer with one is no role.

## Carry items

- 19-FIX-surrogates' Phase 20 carry item stands: merge `canonicalise` and `canonicalJson`. `hasLoneSurrogate` then becomes the one detector.
- Decisions 1 and 2, if taken, as follow-ups.
