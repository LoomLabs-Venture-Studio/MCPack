---
phase: 18-gate-pipeline-and-declared-plans
plan: 01
status: complete
requirements: [REQ-v2-forward-canonical, R-7, R-16, R-31, FU-06]
---

# 18-01 Summary: raw-byte scan and canonical arguments

## What was built

- `src/transport/raw-scan.ts`: `scanRawJson(bytes, { maxDepth: 64 })`, an iterative streaming tokenizer that builds no objects. Refuses duplicate keys per object (compared after JSON unescaping), `__proto__`/`constructor`/`prototype` keys at any depth, and nesting deeper than 64. Malformed JSON is left to the strict parse that follows (it keeps its `-32700`).
- `src/transport/stdio.ts`, `src/transport/http-edge.ts`: both edges always run `scanRawJson` first at the existing D-17-10 hook, then the configurable hook (which can only add refusals). Refusal is the fixed `-32600` body with null ID; stdio keeps reading, HTTP answers 400.
- `src/transport/ingress.ts`: hook documentation updated.
- `src/canonical.ts`: `parseStrict` (own-property checks, null-prototype copies, unknown and prototype keys refused, strict types, NaN/infinities, unsafe integers, range and enum checks, depth 64), `canonicalise` (sorted keys, no whitespace), `stripReserved` (`plan_handle`, `hold_id`), `stripMcpackMeta` (`mcpack/` keys), `RESERVED_ARGUMENTS`. Exported for 18-07; not wired.

## Tests

- `test/raw-scan.test.ts`: RS-1, RS-2 (depth 1, 5, 64), RS-3, RS-4, RS-7, FU-06, ADR3-T7 (seven fuzz cases on stdio and HTTP), AV-4 (stdio, with a scan refusal alongside).
- `test/canonical.test.ts`: RS-5 (type confusion table), RS-6 (incl. a seeded 500-case property test), RA-11 (strip), CB-6 (strip).

## Deviations

- The raw scan is built into both edges rather than passed as the hook value, because `src/serve.ts` (outside this plan's files) passes `noopScan` explicitly. Building it in covers `serve()` without touching that file and makes the scan impossible to switch off.
- ADR-003 §5a's `denied` evidence record for a refused `tools/call` is not written here: the evidence store arrives with later Phase 18 plans.

## ADR-004 change log entries (D-18-14)

None.
