---
phase: 19-sealed-policy-shared-journal-evidence
plan: FIX-evidence-shape
kind: fix (not a numbered plan)
status: complete (CTO-reviewed 2026-12-09; see "CTO review")
---

# 19-FIX-evidence-shape Summary: evidence records must carry §3.1's fields

19-10 found it: 19-04's shape check (`checkEvidence` / `checkRecordShape` in `src/journal/format.ts`) required only `v`, `phase`, `seq`, `evidenceSeq`, `prev`, `evidencePrev` and `hash` (and a checkpoint's `reason` and `nextHash`), and `chain.ts`'s `policyHash` check let a missing one through. A journal whose evidence records lacked `policyHash`, `ts` or `decisionId` verified, so `accept-truncation` couldn't count on a recorded `policyHash` for its gap record. Now every field of 19-FORMAT-DRAFT §3.1 (signed off) is required with its type, caller and gate records are checked at the level §3.2 and §3.4 define, and a missing or ill-typed field is damage. Two smaller items ride along: writer 0 (documented, already accepted) and, at the CTO's request mid-task, the first-batch refusal's Option 2.

Commits on `fix/19-evidence-shape` (from `feat/19-sealed-journal` at c4d25d2):
- `8f86d30` fix(19): evidence records need every §3.1 field, and the caller or gate fields their phase defines
- `072b6cf` test(19): evidence shape: each required field, caller and gate fields, 19-05's builders, damage at startup
- `748660d` docs(19): writer 0, reserved for offline operator tools, needs no writer record
- `4eed51d` test(19): writer-0 batches verify and recover clean without a writer record
- `7107813` fix(19): first-batch damage offers a new history instead of --after-seq 0
- `063f666` docs(19): summary of the evidence-shape fix
- CTO review:
  - `6dcfd72` fix(19): caller records need argHash, planId, holdId and facts; rule IDs of at most 64 bytes
  - `353678c` fix(19): refuse a writer record whose writer is 0
  - `0ce0f0e` fix(19): first-batch damage drops the truncation's lines from the refusal
  - this summary's update

## Files

| File | Change | Status |
|---|---|---|
| `src/journal/format.ts` | the §3 shape checks; `isPolicyHash` (exported); writer 0 on `MAX_WRITER`; a `writer` record naming 0 refused | briefed |
| `src/journal/chain.ts` | `evidenceTagMismatch` requires `policyHash` through `isPolicyHash`; writer-0 comment on `maxWriter` | briefed |
| `src/evidence/verify.ts` | `verifyEvidenceChain`'s doc names the shape check (doc only) | briefed |
| `src/journal/recover.ts` | the first-batch refusal: Option 2, no truncation lines | **added by the CTO** mid-task |
| `test/journal-format.test.ts` | 8 new tests; 6 changed expectations (below) | briefed |
| `test/journal-recovery.test.ts` | 2 new tests; the CRLF and cut-first-batch refusals | briefed |
| `test/support/journal-builder.ts` | `forge()`: one evidence record chained by hand, none of the writer's checks | briefed |

## What changed

1. **§3.1, every evidence record** (`format.ts`). After the existing checks (`v` 0, one of the 13 phases, `seq` and `evidenceSeq`, the three digests):
   - `ts`: a non-negative safe integer (whole ms since the epoch);
   - `decisionId`: a non-empty string;
   - `policyHash`: `sha384:` and 96 lowercase hex digits, as §7 fixes it (`isPolicyHash`).

   Each problem has its own reason: `its evidence record has no ts`, or `its evidence record has an invalid ts; it must be whole ms since the epoch`, and so on. A property whose value is `undefined` counts as missing (canonical JSON leaves it out, so it never reaches the disk).
2. **§3.2, caller records** (the 9 caller phases), in §3.2's order:
   - `principalKey`: a keyed digest;
   - `role`: a string of at most 64 bytes, or `null`;
   - `argHash`: a keyed digest, or `null` (CTO review);
   - `outcome`: `allow`, `deny` or `hold`;
   - `rulesFired`: a list of at most 16 rule IDs, each a string of at most 64 bytes (the byte cap: CTO review);
   - `planId` and `holdId`: a string, or `null` (CTO review);
   - `facts`: an object, or `null` (CTO review);
   - **`ToolRef`**:
     - with `toolBytes`: `tool` a keyed digest and `toolBytes` a non-negative safe integer;
     - without it: a string of at most 128 bytes (the empty name included), or `null` on a `denied` record only.

     A name that looks like a digest is a name: only `toolBytes` marks a hashed one.

   No real record can exceed a limit: 19-05's `buildCallerEvidence` throws on a role over 64 bytes and a clear name over 128, and keeps the first 16 rules; every rule ID is at most 64 bytes (rulebook IDs through `readId` in `src/rulebook/validate.ts`, a risk engine's hits through `idOk`, MCPack's own are short literals). Optional fields (`delegation`, `args`, `scores`, `engine`, `upstream`, `approval`) aren't checked here; tags are `chain.ts`'s.
3. **§3.4, gate records** (`checkpoint`, `gap`, `alarm_gap`, `clock`):
   - **No caller field:** `principalKey`, `role`, `tool`, `toolBytes`, `argHash`, `args`, `outcome` or `rulesFired` is refused, `null` values included. That is §3.4's list, "arguments" read as `argHash` and `args`. It also keeps the profile and the upstream stamp honest: they tell a caller record by `'principalKey' in record`.
   - **Each phase's own field:** `checkpoint`'s `reason` and `nextHash` (as before); `gap`'s `cause`, one of the three; `alarm_gap`'s `unverifiable`, `{ fromSeq, throughSeq }` as seqs; `clock`'s `clock`, an object whose `event` is `raised`, `cleared` or `reset`.
   - Optional fields aren't checked.
4. **Where it bites.** All of these are `shape` problems, so:
   - a record on disk is **damage** (it was written whole, valid checksums): startup refuses, `inspectJournal` and `verifyJournal` report it, even in the last batch;
   - `seal` throws `JournalChainError` (a writer bug);
   - `verifyEvidenceChain` returns `problem: 'shape'` with `record N: <reason>.`.
5. **`policyHash` in `chain.ts`.** `evidenceTagMismatch` returns `'policyHash'` for a missing one too, through the same `isPolicyHash`; its local regex is gone. The shape check runs first everywhere, so on the read and write paths a malformed `policyHash` is now reported as a shape problem with §7's rule, not as "a hash tag the setting doesn't allow".
6. **Writer 0.** The verifier never required a `writer` record for a batch's writer number, for any writer: `decodeHeader` reads any u32, and the chain tracks only `maxWriter`. So writer 0 needed no code. It is documented on `MAX_WRITER` and `JournalChain.maxWriter`, matching 19-10's `OFFLINE_WRITER` wording ("copies number themselves from 1"), and pinned by tests. I didn't add a second `OFFLINE_WRITER` constant; 19-10 owns it in `src/journal/tool.ts`. A `writer` record naming writer 0 is refused (CTO review): `a writer record names writer 0, which is reserved for offline operator tools`.
7. **First-batch damage (CTO addition).** When `afterSeq` is 0, no truncation is available and the bin refuses `--after-seq 0`. So the startup refusal leaves out the truncation's lines ("Accepting a truncation discards …", its counts line, "Discard-list digest", the last three in the CTO review), and Option 2 prints `mcpack journal verify`'s own two lines (19-10's `optionLines`), indented as the startup message is. The whole message:
   ```
   MCPack: the journal is damaged and the gate won't start.
     Damage: journal, byte offset 0: the journal's first batch has a header that fails its checksum, and no valid batch comes before it.
     Option 1, restore from a backup, then start again:
       mcpack journal restore <dir> --from BACKUP_DIR
     Option 2, accepting a truncation, isn't available: the first batch is damaged, so nothing valid remains to keep.
       To start a new history instead, stop every copy and move the journal directory away.
   ```
   The error still carries the discard list and its digest. Every other case is unchanged (JR-7's exact text still holds).

## Tests

`test/journal-format.test.ts`, new (7):
- **the valid bodies** pass for every phase; `isPolicyHash` accepts `policyHash(null)`;
- **§3.1**: `ts`, `decisionId`, `policyHash`, `phase` and `v`, missing and with each wrong type (29 values), on a caller and a gate record. Each is refused in four places with the exact reason:
  - the shape check;
  - the writer, at `seal`;
  - the reader, when `forge()` puts it on disk with valid links and hash: a `shape` problem at seq 2;
  - `verifyEvidenceChain`.

  Every phase needs them, and so does a deployment's first checkpoint;
- **§3.2**: `principalKey`, `role`, `argHash`, `outcome`, `rulesFired`, `planId`, `holdId` and `facts`, missing and ill-typed (a 65-byte rule ID included), refused in all four places. A missing one is refused on every caller phase. The edges pass: `role` null, empty or 64 bytes; 16 rules; a 64-byte rule ID; `argHash`, `planId`, `holdId` and `facts` null; an empty `planId`; empty `facts`;
- **`ToolRef`**:
  - refused, each in all four places: no tool, a clear name over 128 bytes (ASCII and multi-byte), a non-string tool, `null` outside `denied` (every other phase), `toolBytes` with a clear name, with `null`, or with a bad length;
  - accepted: `''`, exactly 128 bytes, a digest-looking name, a hashed name of length 0 or 2^53 − 1, `null` on `denied`;
- **§3.4**: every caller field, `null` included, on every gate phase. Phase 18's clock placeholders, forged on disk, are refused. Each phase's own field is checked;
- **19-05's builders**: every record they make passes the shape check, chains through the production writer path, reads back and verifies as a sink would:
  - every caller phase × (clear name, an over-long name and an unknown name hashed by the real `toolRefOf` with an `ephemeralKeyRing`, the minimal profile);
  - the raw-scan refusal, `tool: ''` on an unknown hold, a dead letter;
  - every optional field (`args`, `delegation`, `scores`, `engine`, `upstream: 'wrap'`, `approval`, a truncated fact);
  - the builder's limits (17 rules kept as 16);
  - every gate phase and gap cause, all three clock events, and a restatement in a snapshot;
- **writer 0**: an accepted-truncation gap and a clock reset from writer 0 between writer 1's batches verify. The only `writer` record is writer 1's, and `maxWriter` stays 1;
- **a `writer` record naming writer 0** (CTO review): refused by the writer, in the first batch and later, and as damage at its seq when read back with a valid hash; JR-1's writer-record checks include it.

`test/journal-recovery.test.ts`, new (2):
- an evidence record without `policyHash`, `ts`, `decisionId` or `principalKey`, as the last batch, refuses startup as `shape` damage, with the exact description and Option 2 at the previous seq. The file and the quarantine are untouched, and `verifyJournal` reports the same damage and message;
- a writer-0 gap batch after writer 3's recovers clean (`maxWriter` 3) and verifies.

Changed (CTO addition): the CRLF refusal's whole message, exactly, without any truncation line or `--after-seq 0`; the cut first batch likewise; damage after a valid batch keeps the digest line and Option 2's command.

**Changed expectations** (`journal-format.test.ts`, in `8f86d30`):
- JR-1's minimal `gap` record gains the common fields and a `cause`;
- JR-4: a malformed `policyHash` (`md5:`, sha512, base64url, upper case, a number) is now a shape refusal with §7's rule, not `(policyHash)` as a tag. `evidenceTagMismatch` is tested directly for a missing one;
- JR-4: the `tool` tag case used `toolBytes` on a clear name (now a shape refusal); it uses a hashed name under another content key, so it still tests the tag;
- `verifyEvidenceChain`'s "evidenceSeq 1 but not the first checkpoint" case relabelled a checkpoint as `authorized` (now refused for its missing caller fields first); it relabels it as a `gap`;
- JR-4 (CTO review, `6dcfd72`): an `hmac-sha1` `argHash` is now a shape refusal (a required field); the unknown-method tag case moves to `approval.actionDigest`, which only the tag check reads.

## Gates (Node 22.23.3, the tree of `0ce0f0e`, one `&&` chain)

| Gate | Result |
|---|---|
| `npm run typecheck`, `npm run typecheck:test`, `npm run build` | pass |
| `cmp README.md docs/docs.md` | identical |
| `npm run check:invisible` | 220 files clean |
| `npm run test:coverage` | 76 files, **3,394 tests**, **99.87% statements (9,547 / 9,559)**, branches 98.78% (7,339 / 7,429). `format.ts`, `chain.ts`, `recover.ts` and `verify.ts` at 100% on every measure |
| `npm --prefix packages/mcpack-oidc run test:coverage` | 5 files, 416 tests, 100% statements (581 / 581) |
| `npx tsx test/harness/ph2-timing.ts` | PASS (3 repeats of 1,000 calls per class) |
| `npx tsx test/harness/latency-v2.ts --gated --quick` | exit 0; verdicts "not judged (quick run, CI unbounded)", as designed |
| `npx tsx test/harness/rc18-self-check.ts` | 90 passed, 0 failed |

Against the base (c4d25d2: 3,384 tests, 9,503 / 9,515): 10 new tests, and the 44 new statements are all covered. Before the CTO review (`7107813`): 3,393 tests, 9,539 / 9,551, the same gates passing. The privacy check prints nothing for the tracked files and every commit message. Each intermediate commit passed the typecheck, the test typecheck and the two journal test files.

**A probe of real records** (CTO review, not committed). In this tree nothing runs the shape check on records the gate builds until 19-07 wires the file store. So once, `buildCallerEvidence`, `buildGateEvidence` and `mapEvidence`'s output were temporarily wrapped to log any record `checkRecordShape` refuses, and the whole suite ran (3,394 tests). There were 13 refusals, all test placeholders: `policyHash: 'sha384:x'` (`reservation.test.ts`, `declare-intent.test.ts`) and a plain digest as `principalKey` (`proxy.test.ts`). None involved `argHash`, `planId`, `holdId`, `facts`, a rule ID or a `ToolRef`. The probe was reverted; `src/state/records.ts` is unchanged.

The latency harness exercises no code this fix touches: the shape check runs only in the journal's `seal` and `acceptBatch`, which no runtime path calls until 19-07 wires the file store.

## Decisions raised for the CTO (all settled in the CTO review below)

1. **"Any other unknown writer still fails, as before": not so.** No writer ever failed for lacking a `writer` record (you confirmed it for writer 0). Existing tests write batches from writers 2, 4 and 10 with no `writer` record. So there is no test for it, and nothing was tightened. Requiring one would need rules for:
   - the first batch (the checkpoint comes before the writer record);
   - compaction (a snapshot drops older copies' writer records);
   - catch-up.

   **Decide:** leave it (as 19-10 assumes), or plan it with 19-07 and 19-15.
2. **`ts` must be non-negative.** The brief said "a safe integer". I used the writer record's `ts` rule and the header time's range (u64): a non-negative safe integer. **Decide:** keep, or allow negatives.
3. **What isn't required on caller records:**
   - `argHash`, `planId`, `holdId` and `facts` are non-optional in §3.2's type but outside the brief's list, so they aren't required ("without over-tightening"); a non-null `argHash` and truncated facts are still tag-checked;
   - each rule ID's 64-byte limit isn't checked: the builder doesn't enforce it (rulebook validation and the risk engine do), so checking it could refuse a record the builder makes.

   **Decide** whether to require the four fields: every builder call already supplies them.
4. **Gate records, beyond the brief's list:**
   - I check each gate phase's required field (`cause`, `unverifiable`, `clock.event`), as the checkpoint's already were, not their optional fields or `clock`'s numbers;
   - the forbidden set is §3.4's list. `planId`, `holdId`, `facts`, `delegation`, `scores`, `engine`, `upstream` and `approval` on a gate record aren't refused; D-19-41's "no caller fields" could be read to include them.

   **Decide:** keep, strip the phase fields, or widen the forbidden set.
5. **A `writer` record naming writer 0** is still accepted (no copy should write one). Not tightened; say if it should be.
6. **For 19-10:** after this fix, every verified prefix starts with a checkpoint that carries a valid `policyHash`. So `readChain` always finds one for `--after-seq` ≥ 1, and the "no recorded policyHash, exit 3" path is reachable only at `--after-seq 0`, which the bin refuses first. It can stay as a backstop.
7. **The first-batch message** uses 19-10's `verify` wording, not the brief's paraphrase, so startup and `verify` print the same advice. The "Accepting a truncation discards …" and digest lines still print for `afterSeq` 0 (you said to keep the rest). The counts tell the operator what is lost, but next to "isn't available" they may read oddly. **Decide:** keep, or drop those two lines too when `afterSeq` is 0.

## Merge notes

- **19-10:** its `accept-truncation` gap record comes from `buildGateEvidence` with `ts`, `decisionId`, `policyHash` and `cause`, so it passes. Its `optionLines` duplicates the new startup text; one shared helper could follow.
- **19-07:** the file store runs `checkRecordShape` and `evidenceTagMismatch` on every committed evidence record (`record_invalid`). Its store-contract and file-store fixtures use `buildCallerEvidence`, so they should pass; any hand-made evidence it commits now needs §3's fields. Run its tests after the merge.
- No ADR edited. For the Phase 20 change log: §3.1's fields are required on read and write; the caller and gate shape levels are those above; writer 0 is reserved for offline tools with no `writer` record (19-10), and a `writer` record naming it is refused; rule IDs in evidence are at most 64 bytes (PERSISTED_LIMITS.ruleIdBytes, now checked on read).

## CTO review (2026-12-09)

**Accepted as they are:**
1. No rule requiring a `writer` record for writers 1 and up; the CTO carries the question to 19-08.
2. `ts` a non-negative safe integer.
4. Gate records: the forbidden set is §3.4's list exactly, and each phase's required field is checked.
6. 19-10's "no recorded policyHash, exit 3" path stays as a backstop.

**Changed:**
- **(3) The §3.2 fields marked required** (`6dcfd72`). `argHash` (a keyed digest or null), `planId` and `holdId` (a string or null) and `facts` (an object or null) are required on caller records. **The rule-ID cap applies:** rulebook validation already caps every rulebook ID at 64 bytes (`readId` in `src/rulebook/validate.ts`, used for condition and rolling-cap IDs, the rulebook's only IDs). A risk engine's hits are refused past 64 bytes (`idOk`), and MCPack's own IDs are short literals. So each rule ID in `rulesFired` must be at most 64 bytes, and nothing is carried to 19-07. The probe above found no real record that fails.
- **(5) A `writer` record naming writer 0 is refused** (`353678c`). 19-07's file store numbers copies from 1 (the highest number seen, at least 0, plus 1), so no copy writes one.
- **(7) First-batch damage** (`0ce0f0e`): the refusal drops "Accepting a truncation discards …", its counts line ("… IDs: mcpack journal verify <dir>") and "Discard-list digest". It keeps the Damage line, Option 1 and the new-history advice. The counts line goes too: it continues the "Accepting a truncation" sentence. Every other case is unchanged.

**Not done, as instructed:** no merge of the phase branch and no push; the CTO merges this branch.
