---
phase: 19-sealed-policy-shared-journal-evidence
plan: 02
status: complete
board_checkpoint: signed off 2026-12-09
---
# 19-02 Summary: the board signs off the format and configuration draft

The CTO walked the board through `19-FORMAT-DRAFT.md` in nine plain-language steps (the journal directory; the journal file and its chains; evidence records; the five keys; the manifest; configuration and defaults; `handle.metrics()`; the `mcpack` bin; exports and messages). The board signed it off on 2026-12-09.

**Choices at sign-off**
- **Checksum:** §2.5 option (a), CRC-32 through `zlib.crc32` (ADR-001 §4.4's CRC32C wording is updated in Phase 20). 19-03 confirms `zlib.crc32` on Node 22.13.0.
- **Exports:** `verifyEvidenceChain` is added; `memoryCheckpointStore` is dropped (an in-memory checkpoint store gives no rollback protection; it stays test-internal, 19-13).
- **Exit codes (CTO recommendation, accepted):** the `mcpack` bin uses `mcpack-approve`'s convention: 0 done, 1 refused, 2 usage error, 3 damage or mismatch, 4 I/O. Plans 19-10 and 19-14 were updated to match.
- **Board-visible items 7 and 8 accepted:** `node:sqlite`'s ExperimentalWarning on Node 22, and the CI additions (Docker, loop-mounted test filesystems, a test-only C program for disk-failure simulation, a macOS job, a weekly soak job); no npm dependency.

**Items still open for later checkpoints:** board-visible item 9 (`enforceReady` and the proposed `sameUserCheckReady` guard) and item 10 (the deployment requirements in the docs), both at 19-18.
