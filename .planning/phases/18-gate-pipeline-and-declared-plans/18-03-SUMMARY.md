---
phase: 18-gate-pipeline-and-declared-plans
plan: 03
subsystem: keys
tags: [keys, key-provider, d-18-03, r-22, adr-001-s5, adr-004-dec-9]
requires: []
provides:
  - "KeyPurpose, KeyRing, KeyProvider types; DeploymentKeysConfig config shape"
  - "configKeyProvider(keys), fileKeyProvider({ path })"
  - "loadDeploymentKeys(provider, timeoutMs = 10 s) -> frozen DeploymentKeys with key check values and byId lookup"
affects: [18-05, 18-22]
key-files:
  created:
    - src/keys/provider.ts
    - src/keys/config-provider.ts
    - src/keys/file-provider.ts
    - src/keys/index.ts
    - test/keys.test.ts
  modified:
    - src/index.ts
---

# 18-03 Summary: deployment keys

## What was built
- `src/keys/provider.ts`: types, `KEY_PURPOSES`, `KEY_BYTES` (32), `keyCheckValue` (HMAC-SHA-384 of a fixed label under the key, first 16 bytes, base64url), and `loadDeploymentKeys`. It loads the four purposes once, in parallel, under one timeout with an `AbortSignal` passed to the provider. Every key ID must match `/^[A-Za-z0-9_-]{1,32}$/`, every key must be 32 bytes, and IDs must be unique within a ring. Key bytes are copied, and the result is frozen.
- `configKeyProvider`: keys as config fields, given as bytes or base64/base64url text. Unknown purposes are refused.
- `fileKeyProvider`: a JSON file in the same shape. It refuses the file if `lstat` shows a symlink or a non-regular file, if `mode & 0o077` is not 0, or if the owner is not `process.getuid()`. It then opens the file with `O_NOFOLLOW` and checks the open descriptor again before reading. It refuses on Windows. The file is read once.
- Public exports from `src/index.ts`: `configKeyProvider` and `fileKeyProvider`, plus the types. `loadDeploymentKeys` is exported from `src/keys/index.ts` for 18-22's startup step. It is not exported publicly.

## Key-byte hygiene (T-18-03-01)
Refusals name the provider, the purpose and the key ID only. A provider's own error text is not repeated, and no `cause` is attached. A JSON parse error does not repeat the parser's message. KP-6 checks the message, stack and JSON form of every refusal for canary key bytes in base64, base64url, hex and latin1.

## Tests
KP-1 to KP-7 in `test/keys.test.ts` (11 cases).

## ADR-004 change log entries (D-18-14)
- Item 3 (already listed in 18-CONTEXT): new `KeyProvider`, `KeyRing`, `KeyPurpose` types and the `keys` config. This plan also adds `KeyEntryConfig`, `KeyRingConfig` and `DeploymentKeysConfig` (config shape: keys as bytes or base64/base64url text), plus the internal `LoadedKeyRing`/`DeploymentKeys` with a per-key `checkValue`. The key check value is HMAC-SHA-384 over the label `mcpack-key-check-value-v1`, truncated to 16 bytes (ADR-001 §4.7 item 10).

## Deviations
None.
