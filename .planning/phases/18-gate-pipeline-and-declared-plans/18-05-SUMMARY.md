---
phase: 18-gate-pipeline-and-declared-plans
plan: 05
subsystem: crypto, display
tags: [sealing, digests, request-state, display, r-6, r-22, r-23, fu-09, fu-10]
requires: [18-03]
provides:
  - "seal/open (aes256gcm:<keyId>:<b64url>), sealAd, SealCounter over SealCounterStore, memorySealCounterStore"
  - "keyedDigest/verifyKeyedDigest (hmac-<alg>:<keyId>:<hex>), saltedDigest (128-bit salt)"
  - "encodeRequestState/decodeRequestState (HMAC-SHA-384, hold_id only, bound to budgetKey, 10 min TTL)"
  - "escapeForDisplay, requestDisplay, isMixedScript"
affects: [18-11, 18-12, 18-13, 18-15]
key-files:
  created:
    - src/crypto/seal.ts
    - src/crypto/digest.ts
    - src/crypto/request-state.ts
    - src/display.ts
    - test/seal.test.ts
    - test/display.test.ts
---

# 18-05 Summary: sealing, digests, requestState codec, display escaping

## What was built
- `src/crypto/seal.ts`: AES-256-GCM, fresh random 96-bit nonce per seal, associated data `["mcpack-seal-v1", purpose, holdId, contentHash]`. `open` uses the active or a retired key named in the blob; every failure is one `SealOpenError` (`code: 'request_unreadable'`). `seal` only uses the active key and needs a `SealBlock` reserved under it. `SealCounter` keeps one counter per key under `seal-counter:<keyId>`, reserves blocks all-or-nothing by compare-and-set (default 4,096, limit 2^32), never gives seals back, warns once at half the limit and refuses past it (`SealLimitError`).
- `src/crypto/digest.ts`: `keyedDigest(ring, label, bytes, alg = sha384)` with a length-prefixed domain label; `verifyKeyedDigest` under any ring key; `saltedDigest(bytes, salt?)` returning the base64url salt with the `Digest`.
- `src/crypto/request-state.ts`: `rs1.<keyId>.<payload>.<mac>`; payload is `{hold_id, exp}`; the MAC covers key ID, payload and the principal's `budgetKey` (never written into the state). Tampered, other-principal, unknown/wrong-key and expired states all decode to `undefined`.
- `src/display.ts`: escapes Cc (C0, DEL, C1), Cf (BiDi, zero-width, BOM, tags), Zl/Zp, non-ASCII spaces, lone surrogates, CGJ, variation selectors and Hangul fillers as `\u{hex}`; backslashes doubled so a literal escape can't pass for one. `requestDisplay` = `JSON.stringify` plus the same escapes. `isMixedScript` via `\p{Script=…}` classes, ignoring Common/Inherited; Han/Hiragana/Katakana count as one; unlisted scripts count as "other".

## Tests
`test/seal.test.ts`: RA-7, RA-13 (single copy), SE-1 (1e5 seals: no repeated nonce, chi-square on first byte), SE-2, AV-1, AV-2, AV-3, plus codec expiry, digest, counter-contention cases. `test/display.test.ts`: SE-3 (escape table incl. U+202E, U+0085, U+200B), SE-4, plus requestDisplay and script-grouping cases.

## ADR-004 change-log entries (D-18-14)
- `HashAlg`, `Digest`, `KeyedDigest`, `SealedBlob` are declared in `src/crypto/` (identical to ADR-004) because `contracts.ts` is outside this plan; they move into `contracts.ts` at the Phase 20 revision.
- New internal `SealCounterStore` (get + compare-and-set of one integer), the slice of `StateStore` the seal counter needs; 18-02's store adapts to it.
- `requestState` wire form `rs1.<keyId>.<payload>.<mac>` with `exp` (10-minute default TTL, ADR-001 §5) alongside `hold_id`.

## Deviations
- The plan's AV-1..3 meanings (requestState tamper, other principal, wrong key) are used; the red-team catalog's older AV-1..3 (transport/approver socket cases) are different tests and are not covered here.
- The principal binding uses `budgetKey` as the plan says (ADR rename to `quotaKey` is Phase 20).
