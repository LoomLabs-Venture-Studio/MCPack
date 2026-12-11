---
phase: 19-sealed-policy-shared-journal-evidence
plan: 04
status: complete
requirements: [R-3, R-18, R-19]
---

# 19-04 Summary: the journal format, both hash chains and recovery

ADR-001 §4.4 (framing, chains, keyed hashes) and §4.5 (recovery, torn tail, refusal with both options); ADR-004 decision 9; 19-FORMAT-DRAFT §2 and §11.1 (signed off 2026-12-09). Wave 2, after 19-02 and 19-03. It writes no file store (19-07 does).

Commits on `feature/19-04-journal-format` (from `feat/19-sealed-journal` at cc90345):
- `3c9af95` feat(19-04): journal format, both hash chains and the setting per seq (Task 1)
- `6b1b476` merge(19-04): `feat/19-sealed-journal` at 8b78370 (19-05 evidence records, 19-06 manifest), a normal merge commit, no conflicts (CTO note)
- `c847d5b` feat(19-04): evidence phases from the record union; policyHash as §7 fixes it (after the merge)
- `fba2c2d` feat(19-04): streaming recovery, torn tail and the damaged-journal refusal (Task 2)
- this summary

## What was built

- **`src/journal/format.ts`** (§2.1–§2.3)
  - The 44-byte header exactly as §2.1: `MCJ1`, format 1, flags 0, writer, `firstSeq` (u64), count, `payloadBytes`, time (u64), `payloadCrc`, `headerCrc` over bytes 0–39. Both checksums are 19-03's `batchChecksum` (CRC-32, §2.5).
  - Frames: a 4-byte length, then canonical JSON. Limits: 4 MiB of payload, 65,535 records, 17,408 bytes a frame, every seq at most 2^53 − 1, an unsigned 32-bit writer, a safe-integer time. `encodeBatch` and `encodeRecord` throw `JournalLimitError` (`frame`, `payload`, `records`, `seq`, `writer`, `time`); decoding never throws and says what is wrong.
  - `decodeHeader` checks length, magic, `headerCrc`, then format, flags (anything but 0 is damage) and limits, and returns the fields as written when the checksum is valid. `decodePayload` checks `payloadCrc` and the framing.
  - **Records** (§2.3): `state`, `event`, `writer`, `evidence`, each with exactly §2.3's keys. `decodeRecord`: strict UTF-8, valid JSON, **no duplicate keys** (a raw scan after unescaping, `hasDuplicateKey`), the frame **byte-exact canonical**, and the shape (`event.seq` equals the record's; checkpoint `reason` and `nextHash`; phases from 19-05's `CALLER_PHASES` and `GATE_PHASES`). `checkRecordShape` is the same check for the writer.
  - **`canonicalJson`**: RFC 8785 (JCS). Keys sorted by UTF-16 code unit, numbers in ECMAScript form, strings as `JSON.stringify` escapes them. Refuses non-finite numbers, **lone surrogates** (RFC 8785 §3.2.2.2), and anything that isn't plain JSON data; a property whose value is `undefined` is left out, as `JSON.stringify` does.
  - Digest helpers: `parseDigest`, `parseKeyedDigest` (known method, lowercase hex of the method's length, key ID `[A-Za-z0-9_-]{1,32}`), `isHashSetting`.
- **`src/journal/chain.ts`** (§2.4 **[PUBLIC, STABLE]**, ADR-004 decision 9)
  - The hash recipe exactly as §2.4: `recordBody`, `bodyDigestOf`, `hashInput` (`["mcpack-journal", 1, kind, seq, prev, evidenceSeq | null, evidencePrev | null, bodyDigest]`), `recordHash`, `digestOf`, `zeroDigest`.
  - `JournalChain`, the verified state of a journal prefix:
    - both chain heads; the setting for the next seq and its history; retired content and principal key IDs; the carried list; batch counters (`lastTime`, `maxTime`, `maxWriter`);
    - **`acceptBatch(header, frames)`** checks, atomically: seq continuity (gap, repeat), header time (§2.1), each frame, each record's seq in place, both chains, each `hash` under the method for its seq, every tag, and the switch rules. On a problem nothing changes;
    - **`seal(prepared, { time, writer }, start?)`**, the writer path: assigns seq, `prev`, `evidenceSeq`, `evidencePrev` and `hash`, runs every rule `acceptBatch` runs (record shapes and header time included) and **changes nothing**: it returns `{ records, next }`, which the writer adopts only after the batch is fsynced. `prepareRecord` computes the body digest before the lock (§2.4's reason for two levels); events are digested at seal time because their body holds the seq.
  - **The setting per seq.** The file's first record must be a checkpoint, hashed under its own `nextHash`: `first` at seq 1 with all-zero `prev` and `evidencePrev` and `evidenceSeq` 1, or `restatement` at a later seq (a compaction snapshot) with non-zero links and `evidenceSeq` 2 or more. Every later checkpoint must be a `switch`: hashed under the old setting, the new one from the next record, never a weaker method, never a retired key ID made active again (per purpose). An all-zero `prev` anywhere but seq 1 is refused.
  - **Tags** (R-19): evidence records field by field, as 19-05's union has them. `principalKey` and `approval.approverKey` are checked against the principal key, `argHash`, a hashed `tool` (only with `toolBytes`) and truncated facts against the content key, and `approval.statementDigest` and `approval.actionDigest` against the method. `policyHash` must be `sha384:` + 96 hex digits (§7; deviation 1). An unknown method never matches.
  - **State records' tags** go through a `StateTagSource` the store supplies (`chainOptions.stateTags`); without one, state values aren't scanned (deviation 2). A state tag that doesn't fit is excused only if its item is on the batch's carried list (`mcpack/carried`, RT-16).
- **`src/journal/recover.ts`** (ADR-001 §4.5, §2.6, §11.1)
  - **Streaming**: one 44-byte header buffer, one payload buffer that doubles up to the largest batch, one 1 MiB scan buffer, reused for the whole file through `FileOps.readAt`. Each valid batch goes to `onBatch`, then is dropped.
  - **A torn tail** (all must hold, deviation 3):
    - a valid batch precedes it;
    - the batch is invalid the way a crash leaves one: no complete or readable header, or a payload cut short or failing its checksum. A batch whose checksums are valid was written whole, so anything wrong inside it is damage;
    - no complete batch appears anywhere after it, at any byte offset;
    - at most 4 MiB;
    - with a readable header: it is the next batch, and only NUL bytes follow its declared end.
  - `recover(journalPath, fileOps, { onBatch, chainOptions, now, resume })`:
    - a torn tail is copied to `quarantine/torn-<first seq>-<unix ms>.bin` and the copy fsynced; then the journal is truncated, fsynced, and its directory fsynced;
    - it returns the `gap` input (`phase: 'gap'`, `cause: 'torn_tail'`, `lastGoodSeq`, `discardedBytes`, `quarantineFile`) for the caller to append;
    - `resume: { offset, chain }` continues from an offset with an existing chain (catch-up, 19-08).
  - **Any other damage** throws `JournalDamagedError` (`code` `MCPACK_JOURNAL_DAMAGED`) with `damage`, `discard` and `discardDigest`, the message in §11.1's words (below), and the file untouched.
  - **The discard list**: every complete batch from the damage on, found at any offset, with offset, length, seq range, writer, time, `payloadCrc`, and IDs only:
    - calls: `decisionId` of `authorized`, `completed`, `denied`, `uncertain` and `plan`;
    - holds: `holdId` of `held` and `expired`;
    - approvals: `decisionId` of `approval` and `dead_letter`;
    - quota changes: state keys under `usage/`, `rolling/`, `admission/`, `plan/` and `op/`.
  - Its digest is `sha384:` + hex of SHA-384 over its canonical JSON. The list also binds `afterSeq`, `truncateAt` and the file's length.
  - For 19-10: `inspectJournal` (read-only: a torn tail is reported, damage returned with the message, not thrown), `discardListAfter(path, afterSeq)` (refuses a cut that isn't a verified batch boundary, code `MCPACK_TRUNCATION_POINT`; for the refusal's `--after-seq` it reproduces the refusal's list and digest exactly), `cutJournalTail` (copy, fsync, then truncate), `damagedJournalMessage`, `discardListDigest`.
- **`src/evidence/verify.ts`**
  - **`verifyEvidenceChain(records, { setting, after? })`** (§10, board-approved public export), checking a sink's records alone:
    - contiguous `evidenceSeq`, each `evidencePrev`, journal seqs increasing;
    - each `hash` under the setting for the record, and every tag;
    - `first` only at `evidenceSeq` 1, restatements repeating the setting, switches one way.
  - It never throws for bad records; it returns `{ ok: false, index, evidenceSeq, problem, message }`.
  - `verifyJournal(path)` **[INTERNAL]**: the whole-journal verifier for `mcpack journal verify`.
- **`test/support/journal-builder.ts`**
  - Valid journals through the production writer path (`prepareRecord`, `seal`, `encodeRecord`, `encodeBatch`), streamed to a file for large ones.
  - Damage on request: a byte flipped in batch k, a CRLF conversion, NUL regions, a torn last batch, a repeated seq, a fork, a batch rebuilt with valid CRCs (forged line), duplicate-key frames, and headers with any field.

**The damaged-journal message** (JR-7's real output, §11.1's words):

```
MCPack: the journal is damaged and the gate won't start.
  Damage: journal, byte offset 7402: batch seq 12–19 from writer 4 fails its checksum, and valid batches follow it.
  Accepting a truncation discards 4 acknowledged batches, seq 20–51 (writers 3 and 4):
    4 calls, 4 holds, 4 approvals, 4 quota changes. IDs: mcpack journal verify <dir>
    Discard-list digest: sha384:6c44ae6a…
  Option 1, restore from a backup, then start again:
    mcpack journal restore <dir> --from BACKUP_DIR
  Option 2, accept exactly the listed truncation, then start again:
    mcpack journal accept-truncation <dir> --after-seq 11 --discard-digest sha384:6c44ae6a…
```

The commands carry the real directory, seq and full digest; `BACKUP_DIR` stays the operator's to fill, as in §11.1.

## Tests

- **`test/journal-format.test.ts`** (38 tests):
  - **JR-1** (7): every kind round-trips; each limit at its edge, accepted and refused, when encoding and when reading (17,408 / 17,409-byte frames; a payload of exactly 4 MiB and one byte more; 65,535 / 65,536 records and zero; last seq 2^53 − 1; writer and time); framing; every record-shape refusal;
  - **JR-2** (2): a byte flipped in each header field fails `headerCrc`, in the payload `payloadCrc`; magic and short; unknown flags and format with a valid checksum;
  - **JR-3** (3): **fixed vectors**, written out by hand (body text, hash-input text) with digests computed once with `node:crypto` alone and pinned, for a sha384 first checkpoint, a state record, a caller record with a truncated fact, an event (`event.seq` in the body) and a sha256 first checkpoint. The production writer reproduces them; every body field, a key ID, a method tag, `prev` and `evidencePrev` changes the hash;
  - **JR-4** (9): the switch moves the method from the next record on (the announcement under the old method, the next `prev` with the old tag); an old-method hash and verify-only tags after it are refused, also by the writer; unknown methods in a tag and in `nextHash`; a weaker `nextHash`; retired content and principal key IDs; the all-zero `prev` only at seq 1; the file's first checkpoint; a restatement start; evidence-chain breaks; the carried list (dead letters keep old tags, nothing else may); `policyHash` forms and every evidence tag field;
  - **JR-5** (6): RFC 8785's own examples copied in: §3.2.2–§3.2.4 (the sample object, its text and its UTF-8 bytes), §3.2.3's sorting sample, every Appendix B number sample (NaN and Infinity refused); lone surrogates; non-JSON values; duplicate names by the raw scan;
  - **T-I1** (1): a state record altered with a valid CRC fails at its seq; with its hash also recomputed, the next record's link breaks;
  - batch rules (4): seq gap and repeat, records out of place, header time and the clock reset, `seal`'s atomicity;
  - **19-05's union** (1): records from `buildCallerEvidence`, `buildGateEvidence` and `buildClockEvidence` (a hashed tool, a raw-scan `denied` with `tool: null`, a clock and a gap record) with 19-06's `policyHash(null)` chain, read back and verify as a sink would; a pseudonym under the content key is refused;
  - `verifyEvidenceChain` (4): across a hash-method switch, in parts with `after`; deletion, reordering, editing; checkpoint and switch rules; option errors.
- **`test/journal-recovery.test.ts`** (25 tests):
  - **T-C1** (6): a partial last batch is quarantined (exact bytes), truncated and returns the gap; with the gap appended the journal verifies, gap visible. NUL-filled last blocks, appended and in place; a cut header, a garbled header, a garbled payload, garbled then NULs. Clean and empty journals; `resume` for catch-up; `inspectJournal` reports without repairing;
  - **T-C2** (2): one byte flipped in batch k of n, for three k: refused, file and quarantine untouched, the list exactly the later batches. QA's repro: a 20,000 cap spent in 4,000 steps, a byte flipped in the second spend. Startup refuses for any spend, so the 16,000 a silent truncation would allow (36,000 in all) and the approval in the tail can't be used; the list shows the three spends, the approval and the quota record;
  - **T-C3** (6): a CRLF conversion (first batch hit); a CRLF conversion sparing the first batch (valid batches follow); a NUL region before valid batches; a marker straddling two scan chunks; a tail over 4 MiB (exactly 4 MiB of NULs still repairs); bytes after a readable batch; a readable header that isn't the next batch; a first batch cut short; flags, format, limits and framing on the last batch;
  - **T-K1** (1): duplicate keys, plain and escaped, in a middle and in the last batch;
  - **T-L4** (2): a repeated seq from another writer after the last batch; a fork from an earlier head;
  - **JR-6** (1): a 64 MiB journal: no read longer than one batch, the file read exactly once, at most 8 distinct buffers, `arrayBuffers` peak under 16 MiB;
  - **JR-7** (4): the exact message (offset, seq range, writer, counts, writers 3 and 4, a directory with a space quoted, both commands with real values); the list's fields; the digest stable across runs and equal from `inspectJournal` and `discardListAfter`, changing when a batch is appended; `discardListAfter` refusals; singular forms;
  - repair faults (3): a failed quarantine write fails the journal and truncates nothing; a missing quarantine directory; the fsync order (quarantine directory, copy, journal, journal directory); `cutJournalTail`; a read error and a close error.

**Gates (Node 22.23.3), each plan verify command run whole:**

| | Test files | Tests | Statements | oidc package |
|---|---|---|---|---|
| Base 8b78370 (19-05's summary) | 73 | 3,287 | 99.86% (8,609 / 8,621) | 416 tests, 100% |
| Task 1 verify, before the merge (cc90345 + Task 1; `recover.ts` held out of the tree so the commit was gated as committed) | 70 | 3,181 | 99.85% (8,798 / 8,811) | 5 files, 416 tests, 100% (unchanged) |
| Task 2 verify and Task 1 verify, each run whole on the merged tree (the tree of `fba2c2d`) | 75 | 3,350 | 99.87% (9,476 / 9,488) | 5 files, 416 tests, 100% (unchanged) |

The 63 new tests are this plan's (38 format, 25 recovery); its 867 new statements are all covered. The named test files: `journal-format.test.ts` 38 passed, `journal-recovery.test.ts` 25 passed (the whole recovery file, the 64 MiB JR-6 case included, ran in about 3 s in the isolated runs; JR-6 has a 120 s timeout).

The four source files are at 100% statements, branches, functions and lines in the two test files. Typecheck, test typecheck and build pass. `npm run check:invisible` passes, and so does the privacy check.

## Deviations and choices for the CTO

1. **`policyHash` is checked as §7 fixes it, not against the setting's method.** ADR-004 decision 9 says every tag, `policyHash` included, matches the method for its seq; §7 (signed) fixes `policyHash` as `sha384:` + hex whatever the setting, and 19-06 implements that. Holding it to the setting would make a sha256 or sha512 deployment refuse its own journal. The verifier therefore requires exactly `sha384:` + 96 hex. **Decide:** keep §7 (and log the ADR change, item 38), or make `policyHash` follow the setting (19-06's code and §7 change).
2. **State records' tags are checked only through the store's `StateTagSource`.** A blind scan of state values for strings that look like tags would let a caller's text (a goal, a target, a fact) that reads `sha256:<hex>` make the gate refuse its own journal after a restart. Evidence records are checked field by field from §3. The state formats are 19-05's, 19-07's and 19-15's, so the store supplies the source (hold records with their carried ID; windows by key). The carried list's state key `mcpack/carried` and value `{ "v": 0, "items": { "<id>": HashSetting } }` are defined here **[INTERNAL]**. The listing rule: a new or changed entry must name the setting active at its seq, so it only excuses tags made before a switch that follows; a snapshot's first batch may restate older settings, never stronger ones. Carried exceptions are settled per batch, because state records come in key order and `hold/…` sorts before `mcpack/…`. `chain.ts` isn't in 19-15's files: **if 19-15 needs another shape, it needs `chain.ts` added.**
3. **The torn tail is stricter than §2.6's conditions,** which read "only if": necessary, not sufficient. Added, each refusing rather than truncating:
   - a valid batch must precede it (ADR-001 §4.5 lists "a non-empty file whose first batch is invalid"; this also refuses a crash during the very first write, which leaves the operator the accept-truncation option with `--after-seq 0`);
   - only crash-shaped damage (a batch with valid checksums is never torn: unknown flags, a chain break, duplicate keys, a repeat at the end all refuse, as T-J1 needs);
   - no complete batch of any seq after it;
   - with a readable header, it must be the next batch and only NULs may follow its declared end.
   **The 4 MiB bound is §2.6's literally:** at most 4,194,304 bytes. ADR-001 says "one maximum batch", which is 4 MiB plus the 44-byte header. So a batch whose payload is within 44 bytes of 4 MiB, torn in its last 44 bytes, refuses instead of repairing. **Decide:** keep, or use 4 MiB + 44.
4. **Residual (within ADR-001's definition):** a CRLF conversion that touches only the last batch, in its header, looks exactly like a torn last batch and is repaired as one: quarantined and shown by the `gap` record, not silently. Every other CRLF case refuses (first batch hit, or valid batches after the first hit), and T-C3 covers both.
5. **Lone surrogates.** RFC 8785 §3.2.2.2 says a lone surrogate MUST stop the serialiser, and the journal's `canonicalJson` refuses one. But:
   - `src/canonical.ts`'s `canonicalise` (rulebook policy hash, manifest hash, approvals) escapes them as `JSON.stringify` does;
   - ingress doesn't refuse them inside JSON escapes (`"\ud800"` decodes to one), so a caller's argument under the `raw` profile could produce a record the journal can't write.

   **Decide:** refuse lone surrogates at the edge (the raw scan) and use one canonicaliser. Neither file is in this plan; for now the writer would throw `TypeError` at `prepareRecord`.
6. **Frames must be byte-exact canonical** (§2.1 says "in canonical form"); a frame that parses but isn't canonical is damage.
7. **Writer record field types.** §2.3 names the fields only. `format.ts` validates:
   - `ts`, a non-negative safe integer;
   - `writer`, unsigned 32-bit;
   - `writerId`, `fingerprint`, `mode`, `mcpack` and `node`, strings;
   - `generation`, a non-negative safe integer or `null`;
   - `manifest`, a string or `null`.

   Writer fields aren't tag-checked (19-06's fingerprint and manifest hash are SHA-384).
8. **Header time after a clock reset:** §2.1 allows a lower time "right after a `clock` reset record". The batch holding the reset record and the next batch may both be lower. That is one batch of latitude, so 19-14 can stamp either.
9. **The §11.1 message for cases its example doesn't show** (the facts unchanged):
   - the Damage line's predicate names each damage kind;
   - an unreadable header is "the batch after seq N" or "the journal's first batch";
   - each reason a tail isn't torn has its words: "valid batches follow it", "no valid batch comes before it", "the damaged tail is N bytes, more than one batch (4 MiB)", "bytes other than NUL follow its end", "it isn't the batch after seq N";
   - an empty list reads "discards no acknowledged batches:" with zero counts;
   - singular forms are used;
   - the directory is single-quoted when it isn't a plain shell word (it is plain in §11.1's example, so that output is unchanged).
10. **The discard list includes the damaged batch when its checksums are valid** (content damage such as a repeat or a fork): it was written whole and acknowledged, and truncating discards it. It also binds `afterSeq`, `truncateAt` and the file's length, so any change to what would be cut changes the digest.
11. **`seal` doesn't mutate the chain** (the plan says only "assign seqs and chains"): a batch that fails to encode or to reach the disk leaves the writer's chain where it was.
12. **Additions beyond the plan's list:** `resume` on `recover` (19-08's catch-up repairs a dead writer's tail "as recovery does"), `inspectJournal`, `discardListAfter` and `cutJournalTail` (19-10), and `verifyJournal` in `verify.ts`. All internal.
13. **A double-fault window:** if the process dies after the truncation and before the caller appends the `gap` record, the next start sees a clean journal; only the quarantine file shows the tear (ADR-001: "a truncated file never verifies as clean"). Closing it needs the gap written at the cut point before truncating, which needs the caller's `ts`, `decisionId`, `policyHash` and writer number inside recovery: carried to 19-07.
14. **The merge (CTO note).** After merging 8b78370:
    - the phases come from 19-05's `CALLER_PHASES` and `GATE_PHASES`;
    - `policyHash` is held to 19-06's hex form;
    - a test chains records built by 19-05's builders, whose all-zero chain placeholders (`UNCHAINED`, `seq: 0`) `prepareRecord` strips.

    No conflicts; no file outside this plan changed.

## ADR change-log items (D-19-37)

Numbering continues from 19-03's items 33–36. No ADR was edited.

- **27 (made concrete):** ADR-001 §4.4's framing is format 1 as built:
  - the 44-byte header (§2.1);
  - frames of at most 17,408 bytes, 65,535 records, 4 MiB of payload, seq at most 2^53 − 1;
  - frames are byte-exact RFC 8785 JSON with no duplicate keys.
- **37. ADR-004 decision 9 "The method for each seq is computed".** The file's first record is a checkpoint hashed under its own `nextHash`: `first` at seq 1 with all-zero links, or `restatement` with non-zero links and `evidenceSeq` from 2. Every later checkpoint must be a `switch`; a switch that changes nothing is accepted. Retired key IDs are tracked per purpose.
- **38. ADR-004 decision 9 "Format" vs 19-FORMAT-DRAFT §7:** `policyHash` is SHA-384 hex whatever the setting, so it is excepted from "tags match the method for the seq" (deviation 1, pending the CTO).
- **39. ADR-004 decision 9 and RT-16, how tags are checked:**
  - evidence records field by field;
  - state records through the store's tag source;
  - the `carried` list's key, value and listing rule;
  - carried exceptions settled per batch.
- **40. ADR-001 §4.5 "Definition of a torn tail":**
  - the five conditions of deviation 3;
  - the 4 MiB bound as §2.6 words it;
  - the CRLF residual (deviation 4).
- **41. ADR-001 §4.5 "The refusal message":**
  - §11.1's text;
  - the discard list's contents and what counts as calls, holds, approvals and quota changes;
  - the digest as SHA-384 over its canonical JSON;
  - the commands `mcpack journal restore <dir> --from <backup>` and `mcpack journal accept-truncation <dir> --after-seq <n> --discard-digest <digest>` (the ADR's examples used `--journal <dir>`).
- **42. 19-FORMAT-DRAFT §2.4 "Canonical JSON":** lone surrogates are refused (RFC 8785 §3.2.2.2), and a property whose value is `undefined` is absent.
- **43. ADR-001 §4.4 (gate time):** a lower header time is accepted in the batch holding a clock reset record and in the next.

## Carry items

**For 19-07 (file store and startup):**
- **The writer path:**
  - `prepareRecord(unchained, setting.alg)` before the lock;
  - under the lock, `chain.seal(prepared, { time, writer })`, then `encodeRecord` each record, then `encodeBatch`, `appendAt` and `fsync`;
  - adopt `next` only after the fsync. On `JournalFailedError` keep the old chain (the copy is failed anyway).
- **Limits and errors:**
  - `JournalLimitError` with `limit: 'frame'` from `encodeRecord` is `record_too_large`;
  - split batches by `MAX_PAYLOAD_BYTES` and `MAX_RECORDS` before sealing;
  - a `JournalChainError` is a writer bug.
- **Evidence records:** pass 19-05's `EvidenceRecord` as `{ kind: 'evidence', record }`; its chain placeholders are stripped. Hash after `mapEvidence`'s upstream stamp and profile (19-05 carry).
- **Startup:**
  - create the journal file first (`createFileDurably`); `recover` refuses a missing one with `ENOENT`, and an empty file is an empty journal;
  - `onBatch` applies the state view;
  - `maxTime` is the gate clock's high-water mark (`observe()`, D-19-18);
  - `maxWriter` gives the next writer number;
  - `chain` continues the writes.
- **A repaired tail:** append the returned `gap` (add `v: 0`, `ts`, a `gap_…` `decisionId` and the `policyHash`) before serving. Consider closing the double-fault window of deviation 13.
- **Writer records** use deviation 7's field types; if they must differ, `format.ts` needs to be in 19-07's files.
- **Tags:** supply `chainOptions.stateTags` for hold records (with 19-15).

**For 19-08 (catch-up):** `recover(path, ops, { resume: { offset, chain } })` reads only the new batches, validates them as recovery does, and repairs a dead writer's torn tail under the lock. A refusal there puts the copy in the failed state (ADR-001 §4.5).

**For 19-09:** export `verifyEvidenceChain` and its types (`EvidenceChainOptions`, `EvidenceChainResult`, `EvidenceChainProblem`) from `src/index.ts`. They become **[PUBLIC, STABLE]** with that export; `src/index.ts` isn't in this plan's files. 19-09 exports `fileEvidenceSink` and the §10 evidence types, and SK-4 already uses the verifier.

**For 19-10 (the bin):**
- `mcpack journal verify`: `verifyJournal(path)` (or `inspectJournal`). The report has the summary (`batches`, `records`, `headSeq`, `evidenceSeq`, and `history` for "setting sha384 c3/p1 since seq 1"), a repairable `tornTail`, and `damage`, `discard`, `discardDigest` and `message`.
- `accept-truncation`:
  1. `discardListAfter(path, afterSeq)`; on a digest mismatch exit 1; `MCPACK_TRUNCATION_POINT` errors are usage or damage;
  2. `cutJournalTail(ops, path, fd, truncateAt, 'accepted-<after seq>-<ms>.bin')`;
  3. append a `gap` with `cause: 'accepted_truncation'` and `discarded: { fromSeq, throughSeq }`, through `seal`.
- The commands in the refusal are §11.1's: `mcpack journal restore <dir> --from …` and `mcpack journal accept-truncation <dir> --after-seq … --discard-digest …`.

**For 19-13 (checkpoints):** compare with `JournalChain`'s `headSeq`/`head`, `evidenceSeq`/`evidenceHead` and `history`.

**For 19-14 (clock reset):** the reset record may sit in the batch with the lower time or just before it (deviation 8).

**For 19-15 (compaction and switches):**
- the snapshot file starts with `seal([restatement, …], header, { seq, prev, evidenceSeq, evidencePrev })`;
- put the restated carried list in the snapshot's first batch;
- write `mcpack/carried` in the shape of deviation 2 and supply the `StateTagSource` (hold records and windows);
- T-S1's 2 GiB reopen is yours. The reader keeps offsets as JS numbers and reads by position, with no whole-file read.

**For the CTO (other owners):** lone surrogates at ingress and in `src/canonical.ts` (deviation 5).
