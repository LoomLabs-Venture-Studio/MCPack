---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-surrogates
kind: fix (not a numbered plan)
status: complete
---

# 19-FIX-surrogates Summary: lone UTF-16 surrogates refused at ingress and in `canonicalise`

19-04 decision 5 ("Lone surrogates"). RFC 8785 §3.2.2.2 says a lone surrogate MUST stop the serialiser, and the journal's `canonicalJson` refuses one. But `canonicalise` (`src/canonical.ts`) escaped one as `JSON.stringify` does, and ingress accepted JSON escapes such as `"\ud800"`. So a caller's argument, under the `raw` profile or inside a fact, could produce an evidence record the journal can't write, and under board Q2 (a) every call's record is written before the call runs. This fix closes both ends. The two canonicalisers are **not** merged (Phase 20 carry item).

Commits on `fix/19-lone-surrogates` (from `feat/19-sealed-journal` at ba0f383):
- `a9d9810` fix(19): refuse lone UTF-16 surrogates in the raw ingress scan
- `12b1b57` fix(19): canonicalise refuses a string with a lone surrogate
- `c750cb8` test(19): lone surrogates at both edges, at startup, and the two canonicalisers
- `0a2c592` merge(19): `feat/19-sealed-journal` at 3ef1e4e (the ph2-timing fixture fix), a normal merge commit, no conflicts (CTO note)
- `926cbcc` test(19): a message cut inside a surrogate escape's hex digits
- this summary

## Files

| File | Change | Status |
|---|---|---|
| `src/transport/raw-scan.ts` | the refusal, the `lone_surrogate` reason, its doc bullet | **approved addition** (CTO, 2026-12-09) |
| `src/manifest/manifest.ts` | one branch: a clear startup error for that reason | **approved addition** (CTO, 2026-12-09) |
| `src/transport/ingress.ts` | the scan hook's doc lists the new refusal (doc only) | briefed |
| `src/canonical.ts` | `canonicalise` refuses a lone surrogate | briefed |
| `test/lone-surrogates.test.ts` | new, 34 tests | briefed |
| `test/raw-scan.test.ts` | P1-8's expectation (below) | changed expectation |

Why the two additions: the brief placed the raw-byte scan in `ingress.ts`, but the scan is `scanRawJson` in `raw-scan.ts`. `ingress.ts` holds only the hook type, the limits, the fixed bodies and the strict UTF-8 decode; none of them can refuse with a scan reason and a `denied` record (the hook is replaceable and reports only `'hook'`; a decode failure is a `Parse error` with no record). `manifest.ts` also calls `scanRawJson` and reads every reason except `too_deep` as "has the key … twice" or "a name refused anywhere", so the new reason needed its own message.

## What changed

1. **The edge** (`raw-scan.ts`). Inside any string, keys included, a `\u` escape of a surrogate is refused unless it is a high one followed at once by an escaped low one: a lone high, a lone low, a reversed pair, a high one before another escape, a backslash or the closing quote. Upper- and lower-case hex alike. A valid pair skips its 12 bytes.
   - **Both edges share it, confirmed.** `http-edge.ts` (`scanRefusal`, then `recordScanRefusal`) and `stdio.ts` (`scanRefusal`, then `refuseScanned`) pass the scan's own reason to `onScanRefused`; the gate's `scanRefused` writes `recordDenied` with `tool: null`, `known: false`, `rulesFired: ['raw_scan.lone_surrogate']` (19-05), then the fixed `-32600` (HTTP 400). No edge or gate edit.
   - **The scan's other callers:** the manifest (its own message, below); the approver listener, which answers its fixed `invalidRequest` for any scan refusal (unchanged).
   - **Only escapes can carry one.** A surrogate in raw bytes (`ED A0 80` …) is invalid UTF-8 and was already refused by the strict decode as `Parse error` (`ingress.test.ts`).
   - **Malformed input stays the parser's.** If a bad escape follows the high one, or the message ends inside the escape, the scan goes on as before and the parse refuses it. So the scan answers exactly as before except where a genuine unpaired escape is present.
   - **Cost:** nothing for messages without `\u` escapes. A 294-byte call scans in 708 ns; a 457-byte call with 60 escapes in 809 ns (microbenchmark, Node 22.23.3).
2. **The canonicaliser** (`canonical.ts`). `canonicalise` refuses a lone surrogate in a value or a key with a fixed `TypeError` that carries none of the input: `MCPack: canonicalise refuses a string with a lone (unpaired) UTF-16 surrogate.` The check is `/\p{Cs}/u`, as `canonicalJson` uses. Cost: +152 ns per call on a 16-string arguments object (1,743 to 1,896 ns).
3. **The manifest** (`manifest.ts`). `MCPack: the manifest file "<path>" has a string with a lone (unpaired) UTF-16 surrogate escape, which canonical JSON (RFC 8785) refuses.` Inside `parseManifest` the raw scan runs before `canonicalise`, so this is the message a manifest string gets; `canonicalise` at the manifest hash stays the backstop.

## Every caller of `canonicalise`

Startup (each now refuses with `canonicalise`'s message):
- the rulebook's policy hash (`serve.ts` through `policyHash`): **tested**;
- the manifest hash (`manifest.ts`): behind the scan, which refuses first (**tested** at load and through `assemble`);
- a manifest's tool pins (`manifestToolEntry`, the `inputSchema` hash): a tool schema with a lone surrogate is refused where pins are computed; the message doesn't name the tool (decision 3);
- the fingerprint's route, role-mapping and identity config (`fingerprint.ts`).

Runtime:
- `parseStrict`'s `const` comparison catches the throw: `not_const`;
- stage 5's canonical arguments, the rulebook's target keys (`target.ts`), the check-back arguments, plan requests, hold admission's size check, the run on approval, the hold view, truncated facts: all come from request arguments, which the edge now refuses first. If one ever got through, the throw rejects the call before dispatch (fails closed), but writes no `denied` record;
- `keptJson` (`reserve.ts`) catches: a **tool result** holding a lone surrogate is no longer kept for a reconcile (it was kept as escaped text). That is the existing "no JSON form" case. Behaviour change, noted;
- the idempotency and operation keys over `[budgetKey, operationId]`: `budgetKey` is `JSON.stringify` output, so already escaped; the operation ID comes from the request;
- the approval statement digest (`jsonDigest`): the hold's facts (request arguments) and `tenant`, a **token claim** (decision 1).

## Tests and gates

`test/lone-surrogates.test.ts` (34 tests):
- **the raw scan** (23): 13 lone cases refused (high, low, reversed pair, at a string's end, before another high, before a non-surrogate escape, before an escaped backslash, before raw UTF-8, upper-case hex, in a key, a nested key, the tool name, the method), each valid JSON that `JSON.parse` alone would accept; 7 paired or look-alike cases pass and the journal encodes them; bad escapes and cut strings, each answer pinned; a seeded property test over 5,000 well-formed messages built from pair, lone and escape pieces: refused **exactly** when the parsed message holds a lone surrogate (1,000 to 4,000 of each); the other reasons unchanged;
- **stdio and HTTP** (2): every lone case is answered with the fixed `-32600` (HTTP 400); one `denied` record each, `tool: null`, `rulesFired: ['raw_scan.lone_surrogate']`, no `args`, with the static caller's role `agent` and one principal key on stdio, the mapped role `finance` on HTTP; `canonicalJson` encodes each record; nothing authorized;
- **a valid emoji end to end** (2), both transports, sent as two escapes (a client transport or fetch that escapes every non-ASCII unit) and as UTF-8, under the `raw` profile (a sealed manifest): the handler gets the emoji, and the `authorized` records carry it in a form `canonicalJson` encodes;
- **`canonicalise`** (2): values, keys, arrays, deep inside, null-prototype objects, one fixed message; pairs and U+D7FF, U+E000, U+FFFF encoded as before;
- **startup** (2): a rulebook string with a lone surrogate is refused by `assemble` (with a pair it starts); a manifest string, at `loadManifest` and through `assemble` (with a pair it loads);
- **the cross-check** (3), below.

Every surrogate in the test source is a `\u` escape.

**Gates** (Node 22.23.3, the merged tree at `926cbcc`, each run whole):

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| `cmp README.md docs/docs.md` | identical |
| `npm run check:invisible` | clean |
| `npm run test:coverage` | 76 files, 3,384 tests, **99.87% statements (9,503 / 9,515)**, branches 98.77% |
| `npm --prefix packages/mcpack-oidc run test:coverage` | 5 files, 416 tests, 100% statements |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |
| `npx tsx test/harness/ph2-timing.ts` | exit 0, **PASS** (1,000 calls per class, 3 repeats) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0 (not judged: quick run, n = 1) |

Against 19-04's figures (75 files, 3,350 tests, 9,476 / 9,488): +1 file, +34 tests, +27 statements, all covered (12 uncovered, as before). `raw-scan.ts` and `canonical.ts` are at 100% statements, branches, functions and lines.

**Latency, quick mode** (HL against B1′, one sample per run, so not judged). An A/B with the base (`3ef1e4e`), three alternating runs each, plus this tree's two gate runs:

| Cell (board limit) | base | this fix |
|---|---|---|
| Gp′ N=32 (20 ms) | 23.6 to 27.9 ms | 23.1 to 26.8 ms |
| Gp′ N=1 (1.5 ms) | 0.19 to 0.28 ms | 0.24 to 0.43 ms |
| G0′ N=32 (2 ms) | 1.4 to 2.9 ms | 1.6 to 4.9 ms |
| G0′ N=1 (1 ms) | 0.20 to 0.43 ms | 0.07 to 0.35 ms |

The ranges overlap; the fix adds about 0.15 µs per `canonicalise` and nothing to the scan of a message without `\u` escapes. The base is over 20 ms at Gp′ N=32 in quick mode on this machine, as 18-11 and 18-14 recorded (21.8 to 24.8 ms). Only a judged run can rule on the limits.

## The cross-check

On accepted inputs the two canonicalisers **agree byte for byte**: 5,000 seeded JSON values (strings from pieces covering every escape JSON writes, U+2028 and U+2029, BMP and astral characters, the code points around the surrogate range; numbers with their own ECMAScript forms, RFC 8785 Appendix B and neighbours; plain and null-prototype objects, keys including `__proto__`) and their JSON round trips, RFC 8785 §3.2.2's sample, and the boundary numbers. On 2,000 values with a lone surrogate placed inside (a value or a key, at a random depth), **both refuse**. The generator is `test/canonical.test.ts`'s mulberry32, copied (it is file-local there) and widened.

Outside accepted inputs they still differ (unchanged here; none of these comes out of `JSON.parse`), for the Phase 20 merge:

| Input | `canonicalise` | `canonicalJson` |
|---|---|---|
| a member whose value is `undefined` | throws | leaves it out |
| a sparse array `[, 1]` | `[,1]`, **not valid JSON** | throws |
| `Date`, `Map`, a boxed string, a class instance | `{}`, `{"0":"x"}`, own fields | throws (not plain data) |
| a bigint | `JSON.stringify`'s own `TypeError` | `MCPack: …` `TypeError` |

## Changed test expectations

- **`test/raw-scan.test.ts`, P1-8** ("answers exactly as the scan before it, on 20,000 generated messages"). Its reference is the pre-P1-8 scan, kept verbatim, which predates this refusal. A mutation of its `😀` key (`\u83d\ude00`: a bad escape, then a lone low surrogate) made the new scan answer `lone_surrogate` where the reference found a `prototype` key later. Now a `lone_surrogate` answer must be for a message that doesn't parse or decodes to a lone surrogate (an independent check: strict UTF-8, `JSON.parse`, `/\p{Cs}/u` over every string and key); every other answer must still equal the reference's. The reference and the generator are unchanged. A full-suite run with the change (a scratch copy) showed this as the **only** expectation that moved, of 3,383 tests.

## Decisions for the CTO

1. **Token-path strings are not scanned.** The edge scans request bodies, but some caller strings come from the verified token:
   - `role`: whatever `config.roleMapping` returns, written verbatim into every record. A mapping that echoes a claim could carry a lone surrogate (a JWT payload is JSON, so `"\ud800"` decodes to one) and give a record the journal can't write.
   - `tenant` goes into the hold statement digest through `canonicalise`, so hold admission now throws for such a principal (fails closed before dispatch; it used to be escaped).
   - Issuer, subject and client ID reach records only through `budgetKey`, which is escaped `JSON.stringify` output.

   **Decide:** refuse lone surrogates in verified principals (the identity layer's principal checks) and treat a role-mapping result holding one as no role (as `roleFor` treats a non-string). Neither file is in this fix.
2. **Tool results are not scanned** (build handlers; wrapped and proxied upstreams). Today no evidence record holds a result (`completed` carries `argHash` and facts), and a kept result for a reconcile is now dropped when it holds one. If a later plan puts results, or digests over their canonical JSON, into records, they need the same rule.
3. **Generic startup messages.** A tool schema pinned in a manifest (`manifestToolEntry`) or a config string in the fingerprint gets `canonicalise`'s message, which names neither the tool nor the field. Naming them means wrapping those call sites (`manifest.ts` beyond the approved branch, `fingerprint.ts`). **Decide:** leave as is, or a follow-up.
4. **Which reason a record names.** A message with a lone surrogate and a duplicate or forbidden key gets the reason the scan meets first, as with the other reasons today.

## ADR change log (D-19-37)

No ADR edited. 19-04 decision 5 is half settled: lone surrogates are refused at the edge (and in `canonicalise`); "one canonicaliser" is the Phase 20 carry item below.

## Carry items

- **Phase 20: merge `canonicalise` and the journal's `canonicalJson` into one canonicaliser** (19-04 decision 5). Until then `test/lone-surrogates.test.ts`'s cross-check guards their agreement on accepted inputs; the merge must settle the four differences above (RFC 8785's behaviour is `canonicalJson`'s), including `canonicalise`'s invalid output for a sparse array.
- Decisions 1 to 3, if taken, as follow-ups.
