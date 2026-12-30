/**
 * Streaming recovery, the torn tail and the damaged-journal refusal (plan
 * 19-04, Task 2; ADR-001 §4.5; 19-FORMAT-DRAFT §2.6, §11.1):
 * - T-C1: a torn tail is quarantined, truncated and followed by a `gap` record;
 * - T-C2: mid-file corruption refuses, and the QA double spend is impossible;
 * - T-C3: whole-file damage (CRLF, a NUL region before valid batches) refuses;
 * - T-K1: duplicate keys in a record refuse;
 * - T-L4: a repeated seq or a chain fork refuses;
 * - JR-6: memory stays bounded by one batch over a 64 MiB journal;
 * - JR-7: the refusal names everything §11.1 lists, with a stable digest.
 * Everything runs under the OS temp directory, never a Windows drive.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalise } from '../src/canonical.js';
import type { Digest } from '../src/crypto/digest.js';
import { verifyJournal } from '../src/evidence/verify.js';
import { prepareRecord, type EvidenceBody, type UnchainedRecord } from '../src/journal/chain.js';
import { batchChecksum as crc } from '../src/journal/checksum.js';
import { createFileOps, JournalFailedError, nodeRawFs, type FileOps } from '../src/journal/fileops.js';
import { encodeBatch, encodeRecord, FORMAT_VERSION, HEADER_BYTES, MAX_PAYLOAD_BYTES, type JournalRecord, type StateRecord } from '../src/journal/format.js';
import {
  cutJournalTail,
  damagedJournalMessage,
  discardListAfter,
  discardListDigest,
  inspectJournal,
  JournalDamagedError,
  JournalNewerFormatError,
  newerFormatMessage,
  QUOTA_KEY_PREFIXES,
  recover,
  TORN_TAIL_MAX_BYTES,
  type RecoveredBatch,
  type RecoveryResult,
} from '../src/journal/recover.js';
import { faultFs } from './support/fault-fs.js';
import {
  append,
  callRecord,
  crlf,
  cut,
  eventRecord,
  firstCheckpoint,
  flipByte,
  formatOf,
  formatOneJournal,
  framesOf,
  JournalBuilder,
  keyedTag,
  nulOut,
  POLICY_HASH,
  reframe,
  SETTING,
  smallJournal,
  spliceBatch,
  stateRecord,
  T0,
  withHeader,
  withNewerBatch,
  writerRecord,
  type BuiltBatch,
} from './support/journal-builder.js';

const ROOT = mkdtempSync(join(tmpdir(), 'mcpack-journal-recovery-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ops: FileOps = createFileOps();
const NOW = 1_765_300_000_000;
const now = (): number => NOW;

let count = 0;
/** A fresh journal directory (0700, with quarantine/) holding `bytes` as its journal. */
function journalWith(bytes: Uint8Array, name = 'jd'): { dir: string; path: string } {
  const dir = join(ROOT, `${name}${++count}`);
  mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
  const path = join(dir, 'journal');
  writeFileSync(path, bytes, { mode: 0o600 });
  return { dir, path };
}

/** The rejection of `promise` (fails the test if it resolves). */
async function rejection<T = Error>(promise: Promise<unknown>): Promise<T> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as T,
  );
}

function quarantined(dir: string): string[] {
  return readdirSync(join(dir, 'quarantine'));
}

function sha384(text: string): Digest {
  return `sha384:${createHash('sha384').update(text, 'utf8').digest('hex')}`;
}

/** Appends the recovered gap record as the next batch, through the writer path. */
function appendGap(path: string, result: RecoveryResult, time: number): JournalRecord {
  const gap = result.gap;
  if (gap === null) throw new Error('no gap');
  const body: UnchainedRecord = { kind: 'evidence', record: { v: 0, ts: time, decisionId: 'gap_1', policyHash: POLICY_HASH, ...gap } as EvidenceBody };
  const { records } = result.chain.seal([prepareRecord(body, SETTING.alg)], { time, writer: 2 });
  appendFileSync(path, encodeBatch({ writer: 2, firstSeq: result.headSeq + 1, time, frames: records.map(encodeRecord) }));
  return records[0] as JournalRecord;
}

// ── T-C1 ─────────────────────────────────────────────────────────────────────

describe('T-C1: a torn tail is quarantined, truncated and followed by a gap record', () => {
  it('T-C1: a partial last batch: quarantined, truncated, gap returned; with the gap appended the journal verifies', async () => {
    const b = smallJournal(4);
    const full = b.bytes();
    const last = b.batches[4] as BuiltBatch;
    const { dir, path } = journalWith(cut(full, last.offset + 100));
    const seen: RecoveredBatch[] = [];
    const result = await recover(path, ops, { now, onBatch: (batch) => void seen.push(batch) });
    expect(result).toMatchObject({
      status: 'repaired',
      gap: { phase: 'gap', cause: 'torn_tail', lastGoodSeq: last.firstSeq - 1, discardedBytes: 100, quarantineFile: `quarantine/torn-${last.firstSeq}-${NOW}.bin` },
      batches: 4,
      headSeq: last.firstSeq - 1,
      bytes: last.offset,
    });
    expect(seen.map((s) => s.offset)).toEqual(b.batches.slice(0, 4).map((x) => x.offset));
    expect(statSync(path).size).toBe(last.offset);
    expect(readFileSync(join(dir, 'quarantine', `torn-${last.firstSeq}-${NOW}.bin`))).toEqual(Buffer.from(full.subarray(last.offset, last.offset + 100)));
    // The caller appends the gap record; the journal then verifies, with the gap visible.
    appendGap(path, result, T0 + 60_000);
    const again: RecoveredBatch[] = [];
    const clean = await recover(path, ops, { now, onBatch: (batch) => void again.push(batch) });
    expect(clean.status).toBe('clean');
    const gapRecord = again.at(-1)?.records[0];
    expect(gapRecord?.kind === 'evidence' && gapRecord.record).toMatchObject({ phase: 'gap', cause: 'torn_tail', seq: last.firstSeq, lastGoodSeq: last.firstSeq - 1, discardedBytes: 100 });
    expect(await verifyJournal(path)).toMatchObject({ damage: null, tornTail: null, headSeq: last.firstSeq });
  });

  it('T-C1: a NUL-filled last block, appended or in place of the last batch, is a torn tail', async () => {
    const b = smallJournal(3);
    const full = b.bytes();
    const last = b.batches[3] as BuiltBatch;
    // NULs after the last batch (a block the filesystem extended but never wrote).
    const tail = journalWith(append(full, new Uint8Array(4096)));
    const r1 = await recover(tail.path, ops, { now });
    expect(r1).toMatchObject({ status: 'repaired', headSeq: last.lastSeq, gap: { lastGoodSeq: last.lastSeq, discardedBytes: 4096 } });
    expect(statSync(tail.path).size).toBe(full.length);
    // The last batch's bytes all NUL.
    const nul = journalWith(nulOut(full, last.offset, last.length));
    const r2 = await recover(nul.path, ops, { now });
    expect(r2).toMatchObject({ status: 'repaired', headSeq: last.firstSeq - 1, gap: { discardedBytes: last.length } });
    expect(readFileSync(join(nul.dir, 'quarantine', `torn-${last.firstSeq}-${NOW}.bin`)).every((x) => x === 0)).toBe(true);
  });

  it('T-C1: a cut header, a header that fails its checksum, or a garbled payload followed only by NULs is a torn tail', async () => {
    const b = smallJournal(2);
    const full = b.bytes();
    const last = b.batches[2] as BuiltBatch;
    for (const bytes of [
      cut(full, last.offset + 20), // the header itself cut short
      flipByte(full, last.offset + 30), // a header byte garbled
      flipByte(full, last.length + last.offset - 1), // a payload byte garbled
      append(flipByte(full, last.offset + HEADER_BYTES + 5), new Uint8Array(512)), // garbled, then NULs
    ]) {
      const { path } = journalWith(bytes);
      const result = await recover(path, ops, { now });
      expect(result).toMatchObject({ status: 'repaired', headSeq: last.firstSeq - 1, gap: { lastGoodSeq: last.firstSeq - 1, discardedBytes: bytes.length - last.offset } });
      expect(statSync(path).size).toBe(last.offset);
    }
  });

  it('a clean journal, and an empty one, need no repair', async () => {
    const empty = journalWith(new Uint8Array(0));
    expect(await recover(empty.path, ops)).toMatchObject({ status: 'empty', batches: 0, headSeq: 0, head: null, setting: null, gap: null, bytes: 0 });
    const b = smallJournal(2, { writer: 7 });
    const { dir, path } = journalWith(b.bytes());
    const result = await recover(path, ops);
    expect(result).toMatchObject({
      status: 'clean', batches: 3, records: 10, headSeq: 10, evidenceSeq: 5, setting: SETTING, gap: null, maxWriter: 7,
      lastTime: T0 + 2000, maxTime: T0 + 2000, bytes: b.size,
    });
    expect(result.head).toBe(b.chain.head);
    expect(result.evidenceHead).toBe(b.chain.evidenceHead);
    expect(quarantined(dir)).toEqual([]);
  });

  it('catch-up resumes from an offset with its chain: only the new batches are read, and a torn tail behind them is repaired', async () => {
    const b = smallJournal(2);
    const { path } = journalWith(b.bytes());
    const first = await recover(path, ops);
    // Another copy appends two batches and dies in the middle of a third.
    b.add([callRecord(SETTING, 'dec_other_1')], { writer: 2 });
    const kept = b.add([callRecord(SETTING, 'dec_other_2')], { writer: 2 });
    const torn = b.add([callRecord(SETTING, 'dec_other_3')], { writer: 2 });
    appendFileSync(path, cut(b.bytes().subarray(first.bytes), torn.offset - first.bytes + 30));
    const seen: number[] = [];
    const result = await recover(path, ops, { now, resume: { offset: first.bytes, chain: first.chain }, onBatch: (x) => void seen.push(x.header.firstSeq) });
    expect(seen).toEqual([kept.firstSeq - 1, kept.firstSeq]);
    expect(result).toMatchObject({ status: 'repaired', headSeq: kept.lastSeq, maxWriter: 2, gap: { lastGoodSeq: kept.lastSeq, discardedBytes: 30 } });
    expect(result.chain).toBe(first.chain);
    expect(statSync(path).size).toBe(torn.offset);
  });

  it('inspectJournal reports a torn tail without repairing it; the default quarantine name uses the clock', async () => {
    const b = smallJournal(2);
    const bytes = cut(b.bytes(), (b.batches[2] as BuiltBatch).offset + 7);
    const { dir, path } = journalWith(bytes);
    expect(await inspectJournal(path, ops)).toMatchObject({ tornTail: { offset: (b.batches[2] as BuiltBatch).offset, bytes: 7 }, damage: null, message: null, headSeq: 6 });
    expect(statSync(path).size).toBe(bytes.length);
    const result = await recover(path, ops);
    expect(result.gap?.quarantineFile).toMatch(/^quarantine\/torn-7-\d{13}\.bin$/);
    expect(quarantined(dir)).toHaveLength(1);
  });
});

// ── T-C2 ─────────────────────────────────────────────────────────────────────

/** A cap of 20,000 spent in five 4,000 batches, then an approval: the QA repro's journal (F-3). */
function qaJournal(): { b: JournalBuilder; spends: BuiltBatch[] } {
  const b = new JournalBuilder({ writer: 3 });
  b.add([firstCheckpoint(), writerRecord(3)]);
  const key = `usage/${keyedTag('sha384', 'c1', '5a')}`;
  const spends: BuiltBatch[] = [];
  for (let i = 1; i <= 5; i += 1) {
    spends.push(b.add([stateRecord(key, { used: i * 4000, cap: 20_000 }), callRecord(SETTING, `dec_spend_${i}`, { extra: { facts: { amount: 4000 } } })]));
  }
  b.add([stateRecord('hold/h_refund', { status: 'approved' }), callRecord(SETTING, 'dec_approve_1', { phase: 'approval', holdId: 'h_refund' })]);
  return { b, spends };
}

/** A gate that starts from the journal and allows a spend only within the cap. */
async function startAndSpend(path: string, amount: number): Promise<number> {
  let used = 0;
  await recover(path, ops, {
    onBatch: (batch) => {
      for (const r of batch.records) if (r.kind === 'state' && r.key.startsWith('usage/')) used = (r.value as { used: number }).used;
    },
  });
  if (used + amount > 20_000) throw new Error('over the cap');
  return used + amount;
}

describe('T-C2: mid-file corruption', () => {
  it('T-C2: one byte flipped in batch k of n (k < n) refuses startup and leaves the file untouched', async () => {
    const b = smallJournal(6);
    const full = b.bytes();
    for (const k of [1, 2, 5]) {
      const batch = b.batches[k] as BuiltBatch;
      const damaged = flipByte(full, batch.offset + HEADER_BYTES + 10);
      const { dir, path } = journalWith(damaged);
      const err = await rejection<JournalDamagedError>(recover(path, ops, { now }));
      expect(err).toBeInstanceOf(JournalDamagedError);
      expect(err.code).toBe('MCPACK_JOURNAL_DAMAGED');
      expect(err.damage).toMatchObject({ offset: batch.offset, kind: 'payload_checksum', afterSeq: batch.firstSeq - 1, batch: { firstSeq: batch.firstSeq, lastSeq: batch.lastSeq, writer: 1 } });
      expect(err.message).toContain(`Damage: journal, byte offset ${batch.offset}: batch seq ${batch.firstSeq}–${batch.lastSeq} from writer 1 fails its checksum, and valid batches follow it.`);
      expect(err.discard.batches.map((x) => x.firstSeq)).toEqual(b.batches.slice(k + 1).map((x) => x.firstSeq));
      expect(readFileSync(path)).toEqual(Buffer.from(damaged));
      expect(quarantined(dir)).toEqual([]);
    }
  });

  it("T-C2: QA's double spend (36,000 against a 20,000 cap, one approval used twice) is impossible", async () => {
    const { b, spends } = qaJournal();
    const full = b.bytes();
    const clean = journalWith(full);
    // The cap holds on a sound journal: 20,000 spent, nothing more.
    await expect(startAndSpend(clean.path, 4000)).rejects.toThrow('over the cap');
    // A byte flipped in the second spend. Silently truncating there would leave 4,000 used and allow
    // 16,000 more: 36,000 in all, and the approval in the discarded tail could be used again.
    const second = spends[1] as BuiltBatch;
    const { path } = journalWith(flipByte(full, second.offset + HEADER_BYTES + 20));
    await expect(startAndSpend(path, 4000)).rejects.toBeInstanceOf(JournalDamagedError);
    await expect(startAndSpend(path, 16_000)).rejects.toBeInstanceOf(JournalDamagedError);
    // The operator sees exactly what a truncation would forget.
    const err = await rejection<JournalDamagedError>(recover(path, ops));
    expect(err.discard.batches).toHaveLength(4);
    expect(err.discard.batches.flatMap((x) => x.calls)).toEqual(['dec_spend_3', 'dec_spend_4', 'dec_spend_5']);
    expect(err.discard.batches.flatMap((x) => x.approvals)).toEqual(['dec_approve_1']);
    expect(err.discard.batches.flatMap((x) => x.quotaChanges)).toHaveLength(3);
    expect(err.message).toContain('3 calls, 0 holds, 1 approval, 1 quota change. IDs: mcpack journal verify');
  });
});

// ── T-C3 ─────────────────────────────────────────────────────────────────────

describe('T-C3: whole-file damage', () => {
  it('T-C3: a CRLF conversion refuses: the first batch is invalid', async () => {
    // Writer 10 puts an LF byte in every header.
    const b = smallJournal(3, { writer: 10 });
    const converted = crlf(b.bytes());
    expect(converted.length).toBeGreaterThan(b.size);
    const { path } = journalWith(converted);
    const err = await rejection<JournalDamagedError>(recover(path, ops));
    expect(err.damage).toMatchObject({ offset: 0, kind: 'header_checksum', afterSeq: 0, batch: null });
    // Nothing valid remains to keep, and the bin refuses --after-seq 0 (19-10): no truncation lines, and Option 2 is a
    // new history instead. The whole message, exactly.
    expect(err.message).toBe(
      [
        "MCPack: the journal is damaged and the gate won't start.",
        "  Damage: journal, byte offset 0: the journal's first batch has a header that fails its checksum, and no valid batch comes before it.",
        '  Option 1, restore from a backup, then start again:',
        `    mcpack journal restore ${dirname(path)} --from BACKUP_DIR`,
        "  Option 2, accepting a truncation, isn't available: the first batch is damaged, so nothing valid remains to keep.",
        '    To start a new history instead, stop every copy and move the journal directory away.',
      ].join('\n'),
    );
    for (const gone of ['--after-seq 0', 'accept-truncation', 'Accepting a truncation', 'Discard-list digest', 'IDs: mcpack journal verify']) {
      expect(err.message).not.toContain(gone);
    }
    // The error still carries the discard list and its digest, for mcpack journal verify.
    expect(err.discardDigest).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(readFileSync(path)).toEqual(Buffer.from(converted));
  });

  it('T-C3: a CRLF conversion that spares the first batch refuses too: valid batches follow the damage', async () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(), writerRecord(1)]);
    b.add([stateRecord('usage/a', { used: 1 })], { writer: 10 }); // an LF in this header
    for (let i = 0; i < 4; i += 1) b.add([callRecord(SETTING, `dec_${i}`)]);
    const converted = crlf(b.bytes());
    const err = await rejection<JournalDamagedError>(recover(journalWith(converted).path, ops));
    expect(err.damage).toMatchObject({ offset: (b.batches[1] as BuiltBatch).offset, afterSeq: 2 });
    expect(err.message).toMatch(/the batch after seq 2 has a header that fails its checksum, and valid batches follow it\./);
    expect(err.discard.batches.length).toBeGreaterThan(0);
  });

  it('T-C3: a NUL region followed by valid batches refuses', async () => {
    const b = smallJournal(4);
    const batch = b.batches[2] as BuiltBatch;
    const damaged = nulOut(b.bytes(), batch.offset, batch.length);
    const err = await rejection<JournalDamagedError>(recover(journalWith(damaged).path, ops));
    expect(err.damage).toMatchObject({ offset: batch.offset, kind: 'magic', afterSeq: batch.firstSeq - 1 });
    expect(err.message).toContain(`the batch after seq ${batch.firstSeq - 1} doesn't start with a batch marker, and valid batches follow it.`);
    expect(err.discard.batches.map((x) => x.offset)).toEqual([(b.batches[3] as BuiltBatch).offset, (b.batches[4] as BuiltBatch).offset]);
  });

  it('a batch at the payload limit torn in its last byte is one batch: the limit counts its header', async () => {
    expect(TORN_TAIL_MAX_BYTES).toBe(HEADER_BYTES + MAX_PAYLOAD_BYTES);
    const b = smallJournal(2);
    const frames = [...Array.from({ length: 255 }, () => new Uint8Array(16_384).fill(0x78)), new Uint8Array(15_360).fill(0x78)];
    const largest = encodeBatch({ writer: 1, firstSeq: (b.batches[2] as BuiltBatch).lastSeq + 1, time: T0, frames });
    expect(largest.length).toBe(TORN_TAIL_MAX_BYTES);
    const torn = append(b.bytes(), largest.subarray(0, largest.length - 1));
    expect(await recover(journalWith(torn).path, ops)).toMatchObject({ status: 'repaired', gap: { discardedBytes: largest.length - 1 } });
  });

  it('a tail longer than one batch, or bytes after a readable batch, refuse', async () => {
    const b = smallJournal(2);
    const full = b.bytes();
    const last = b.batches[2] as BuiltBatch;
    const long = append(full, new Uint8Array(TORN_TAIL_MAX_BYTES + 1).fill(0xab));
    const e1 = await rejection<JournalDamagedError>(recover(journalWith(long).path, ops));
    expect(e1.message).toContain(`the batch after seq ${last.lastSeq} doesn't start with a batch marker, and the damaged tail is ${TORN_TAIL_MAX_BYTES + 1} bytes, more than one batch (4 MiB).`);
    expect(e1.message).toContain('Accepting a truncation discards no acknowledged batches:\n    0 calls, 0 holds, 0 approvals, 0 quota changes.');
    // Exactly one batch of NULs, header and payload limit, is still a torn tail.
    expect(await recover(journalWith(append(full, new Uint8Array(TORN_TAIL_MAX_BYTES))).path, ops)).toMatchObject({ status: 'repaired', gap: { discardedBytes: TORN_TAIL_MAX_BYTES } });
    // A garbled payload with other bytes after its end.
    const trailing = append(flipByte(full, last.offset + HEADER_BYTES + 3), Buffer.from('more'));
    const e2 = await rejection<JournalDamagedError>(recover(journalWith(trailing).path, ops));
    expect(e2.damage.description).toBe(`batch seq ${last.firstSeq}–${last.lastSeq} from writer 1 fails its checksum, and bytes other than NUL follow its end`);
    // A readable header that isn't the next batch.
    const stray = spliceBatch(full, last, flipByte(withHeader(last.bytes, { firstSeq: BigInt(last.firstSeq + 3) }), HEADER_BYTES + 1));
    const e3 = await rejection<JournalDamagedError>(recover(journalWith(stray).path, ops));
    expect(e3.damage.description).toBe(`batch seq ${last.firstSeq + 3}–${last.lastSeq + 3} from writer 1 fails its checksum, and it isn't the batch after seq ${last.firstSeq - 1}`);
    // A first batch cut short.
    const first = await rejection<JournalDamagedError>(recover(journalWith(cut(full, 30)).path, ops));
    expect(first.damage).toMatchObject({ offset: 0, kind: 'short' });
    expect(first.damage.description).toBe("the journal's first batch is cut short (no complete header), and no valid batch comes before it");
    expect(first.message).not.toContain('--after-seq 0');
    expect(first.message).not.toContain('Accepting a truncation');
    expect(first.message).not.toContain('Discard-list digest');
    expect(first.message).toContain('nothing valid remains to keep.\n    To start a new history instead, stop every copy and move the journal directory away.');
    expect(first.message).toContain("no valid batch comes before it.\n  Option 1, restore from a backup, then start again:");
    // Damage after a valid batch keeps Option 2's command.
    expect(e1.message).toContain(`  Option 2, accept exactly the listed truncation, then start again:\n    mcpack journal accept-truncation `);
    expect(e1.message).toContain(` --after-seq ${last.lastSeq} --discard-digest sha384:`);
    expect(e1.message).not.toContain('new history');
    expect(e1.message).toContain('    Discard-list digest: sha384:');
  });

  it('valid batches are found after the damage at any offset, a marker straddling two scan chunks included', async () => {
    const b = smallJournal(3);
    const full = b.bytes();
    const at = (b.batches[2] as BuiltBatch).offset;
    // NULs from the damage to one megabyte less two bytes: the next marker straddles the scan's first two chunks.
    const bytes = Buffer.concat([full.subarray(0, at), new Uint8Array(1024 * 1024 - 2), full.subarray(at)]);
    const err = await rejection<JournalDamagedError>(recover(journalWith(bytes).path, ops));
    expect(err.damage).toMatchObject({ offset: at, kind: 'magic' });
    expect(err.discard.batches.map((x) => x.offset)).toEqual([at + 1024 * 1024 - 2, at + 1024 * 1024 - 2 + (b.batches[2] as BuiltBatch).length]);
    expect(err.discard.batches.map((x) => x.firstSeq)).toEqual([(b.batches[2] as BuiltBatch).firstSeq, (b.batches[3] as BuiltBatch).firstSeq]);
  });

  it('a complete batch with valid checksums is never a torn tail: flags, format, limits and framing at the end refuse', async () => {
    const b = smallJournal(2);
    const full = b.bytes();
    const last = b.batches[2] as BuiltBatch;
    const range = `batch seq ${last.firstSeq}–${last.lastSeq} from writer 1`;
    const cases: [Uint8Array, string][] = [
      [withHeader(last.bytes, { flags: 2 }), `${range} has unknown flags 0x0002`],
      [withHeader(last.bytes, { format: 0 }), `${range} has format 0, which this version doesn't read`],
    ];
    for (const [bytes, text] of cases) {
      const err = await rejection<JournalDamagedError>(recover(journalWith(spliceBatch(full, last, bytes)).path, ops));
      expect(err.damage.description).toBe(text);
      expect(err.message).toContain('Accepting a truncation discards no acknowledged batches:');
    }
    // A header outside the limits (zero records) with a valid checksum.
    const zero = Buffer.from(Uint8Array.from(last.bytes));
    zero.writeUInt32LE(0, 20);
    const limits = await rejection<JournalDamagedError>(recover(journalWith(spliceBatch(full, last, withHeader(zero, {}))).path, ops));
    expect(limits.damage.description).toBe(`the batch after seq ${last.firstSeq - 1} has a header outside the format's limits`);
    // Payload checksum valid, framing wrong: a frame length past the payload.
    const frames = framesOf(last.records);
    const payload = Buffer.from(Uint8Array.from(last.bytes.subarray(HEADER_BYTES)));
    payload.writeUInt32LE((frames[0] as Uint8Array).length + 1, 0);
    const bad = Buffer.concat([withHeader(last.bytes, {}).subarray(0, HEADER_BYTES), payload]);
    bad.writeUInt32LE(crc(payload), 36);
    const framing = await rejection<JournalDamagedError>(recover(journalWith(spliceBatch(full, last, withHeader(bad, {}))).path, ops));
    expect(framing.damage).toMatchObject({ kind: 'framing', description: `${range} has invalid framing` });
  });
});

// ── 21A-02: formats 1 to 3, and a newer format ─────────────────────────────

const NEWER_TEXT = (format: number): string =>
  `MCPack: the journal was written by a newer version of MCPack (format ${format}); this version reads formats 1, 2 and 3. Upgrade this copy or stop it.`;

describe('21A-02: the journal format (§4, A-26)', () => {
  it('a Phase 20 journal (every batch format 1) is read, appended to in format 3, and verifies over both', async () => {
    const b = smallJournal(3);
    const phase20 = formatOneJournal(b.batches);
    expect(b.batches.map((x) => formatOf(x.bytes))).toEqual([3, 3, 3, 3]);
    expect([...b.batches].map((x) => formatOf(phase20.subarray(x.offset, x.offset + x.length)))).toEqual([1, 1, 1, 1]);
    const { path } = journalWith(phase20);
    const seen: number[] = [];
    const result = await recover(path, ops, { onBatch: (batch) => void seen.push(batch.header.firstSeq) });
    expect(result.status).toBe('clean');
    expect(seen).toHaveLength(4);
    // The next batch is written by today's writer: format 3, chained after format 1.
    const next = b.add([stateRecord(`usage/${keyedTag('sha384', 'c1', 'aa')}`, { used: 1 })]);
    expect(formatOf(next.bytes)).toBe(FORMAT_VERSION);
    appendFileSync(path, next.bytes);
    const report = await verifyJournal(path, { fileOps: ops });
    expect(report).toMatchObject({ damage: null, tornTail: null, batches: 5, message: null });
    const on = readFileSync(path);
    expect([0, 1, 2, 3, 4].map((i) => (b.batches[i] as BuiltBatch).offset).map((at) => on.readUInt16LE(at + 4))).toEqual([1, 1, 1, 1, 3]);
  });
});

describe('21A-02: a newer format is never damage and never a truncation (§4; CTO rounds 4 and 5)', () => {
  it('format 4 after format-3 batches refuses startup with the newer-version text; the file, its mtime and the directory are untouched; no truncation is offered', async () => {
    const { bytes } = withNewerBatch(smallJournal(3), 4);
    const { dir, path } = journalWith(bytes);
    const before = { bytes: readFileSync(path), mtime: statSync(path).mtimeMs, entries: readdirSync(dir).sort(), quarantined: quarantined(dir) };
    const error = await rejection<JournalNewerFormatError>(recover(path, ops));
    expect(error).toBeInstanceOf(JournalNewerFormatError);
    expect(error).not.toBeInstanceOf(JournalDamagedError);
    expect(error.message).toBe(NEWER_TEXT(4));
    expect(error.message).toBe(newerFormatMessage(4));
    expect(error).toMatchObject({ code: 'MCPACK_JOURNAL_NEWER_FORMAT', format: 4 });
    for (const word of ['truncation', 'accept-truncation', 'Discard-list', 'digest', 'restore']) expect(error.message).not.toContain(word);
    expect(readFileSync(path)).toEqual(before.bytes);
    expect(statSync(path).mtimeMs).toBe(before.mtime);
    expect(readdirSync(dir).sort()).toEqual(before.entries);
    expect(quarantined(dir)).toEqual(before.quarantined);
  });

  it('format 4 as the first batch refuses the same way; so does a higher number, named in the text', async () => {
    for (const format of [4, 5, 9]) {
      const b = new JournalBuilder();
      b.add([firstCheckpoint(), writerRecord(1)]);
      const first = b.batches[0] as BuiltBatch;
      const { path } = journalWith(withHeader(first.bytes, { format }));
      const error = await rejection<JournalNewerFormatError>(recover(path, ops));
      expect(error.message).toBe(NEWER_TEXT(format));
      expect(error).toMatchObject({ format, offset: 0 });
    }
  });

  it('inspectJournal reports it without a discard list, digest or damaged-journal text; what verified before it is counted', async () => {
    const { bytes, newer } = withNewerBatch(smallJournal(3), 4);
    const { path } = journalWith(bytes);
    const report = await inspectJournal(path, ops);
    expect(report).toMatchObject({
      batches: 4,
      headSeq: newer.firstSeq - 1,
      tornTail: null,
      discard: null,
      discardDigest: null,
      message: NEWER_TEXT(4),
      damage: { kind: 'newer_format', offset: newer.offset, batch: null, afterSeq: newer.firstSeq - 1, description: NEWER_TEXT(4) },
    });
    expect(JSON.stringify(report.message)).not.toContain('Option');
  });

  it('discardListAfter and the truncation commands never see it as a cut: the batch is no discard-list entry', async () => {
    const { bytes, newer } = withNewerBatch(smallJournal(3), 4);
    const { path } = journalWith(bytes);
    // The discard list can't decode the batch, so it lists nothing: the tools must refuse before they ask (tool.ts).
    const list = await discardListAfter(path, newer.firstSeq - 1, ops);
    expect(list.list.batches).toEqual([]);
    expect(list.truncateAt).toBe(newer.offset);
  });

  it('a newer-format batch behind damage, or behind a torn batch, is still the newer-format refusal: startup refuses, the file untouched', async () => {
    for (const mode of ['damage', 'torn'] as const) {
      const b = smallJournal(3);
      const target = b.batches[2] as BuiltBatch;
      const { bytes: withNewer, newer } = withNewerBatch(b, 4);
      const head = withNewer.subarray(0, target.offset);
      const damaged = mode === 'damage' ? flipByte(withNewer, target.offset + HEADER_BYTES + 9) : Buffer.concat([head, withNewer.subarray(target.offset, target.offset + 30), withNewer.subarray(newer.offset)]);
      const { path } = journalWith(damaged);
      const before = readFileSync(path);
      const error = await rejection<JournalNewerFormatError>(recover(path, ops));
      expect(error).toBeInstanceOf(JournalNewerFormatError);
      expect(error.message).toBe(NEWER_TEXT(4));
      const report = await inspectJournal(path, ops);
      expect(report).toMatchObject({ discard: null, discardDigest: null, message: NEWER_TEXT(4), damage: { kind: 'newer_format' } });
      expect(readFileSync(path)).toEqual(before);
    }
    // A newer header whose checksum is broken proves nothing: it stays damage.
    const b = smallJournal(3);
    const { bytes } = withNewerBatch(b, 4);
    const broken = flipByte(bytes, b.batches.at(-1)!.offset + 41);
    const err = await rejection<JournalDamagedError>(recover(journalWith(flipByte(broken, (b.batches[2] as BuiltBatch).offset + HEADER_BYTES + 9)).path, ops));
    expect(err).toBeInstanceOf(JournalDamagedError);
  });

  it('a header that fails its checksum is still a torn tail, whatever format it names; format 0 is still damage', async () => {
    const b = smallJournal(3);
    const last = b.batches[3] as BuiltBatch;
    // A torn header carrying format 4 in a cut-short tail: the header checksum can't vouch for the number.
    const torn = Buffer.concat([b.bytes().subarray(0, last.offset), flipByte(withHeader(last.bytes, { format: 4 }), 41).subarray(0, 60)]);
    const { dir, path } = journalWith(torn);
    const result = await recover(path, ops, { now });
    expect(result.status).toBe('repaired');
    expect(quarantined(dir)).toHaveLength(1);
    const zero = journalWith(spliceBatch(b.bytes(), last, withHeader(last.bytes, { format: 0 })));
    const damaged = await rejection<JournalDamagedError>(recover(zero.path, ops));
    expect(damaged).toBeInstanceOf(JournalDamagedError);
  });
});

// ── T-K1, T-L4 ───────────────────────────────────────────────────────────────

describe('T-K1: duplicate keys in a journal record', () => {
  it('T-K1: duplicate keys, escaped ones included, refuse startup even in the last batch', async () => {
    const b = smallJournal(3);
    const full = b.bytes();
    for (const k of [1, 3]) {
      const batch = b.batches[k] as BuiltBatch;
      const record = batch.records[0] as StateRecord;
      for (const dup of [`"key":"${record.key}","key":"x",`, `"key":"${record.key}","k\\u0065y":"x",`]) {
        const text = canonicalise(record, { undefinedMembers: 'omit' }).replace(`"key":"${record.key}",`, dup);
        const frames = [Buffer.from(text, 'utf8'), ...framesOf(batch.records.slice(1))];
        const err = await rejection<JournalDamagedError>(recover(journalWith(spliceBatch(full, batch, reframe(batch, frames))).path, ops));
        expect(err.damage).toMatchObject({ kind: 'duplicate_key', offset: batch.offset });
        expect(err.damage.description).toBe(`batch seq ${batch.firstSeq}–${batch.lastSeq} from writer 1 has duplicate JSON keys in the record at seq ${batch.firstSeq}`);
      }
    }
  });
});

describe('T-L4: unserialised writers', () => {
  it('T-L4: a repeated seq refuses startup, wherever it is', async () => {
    const b = smallJournal(3);
    const last = b.batches[3] as BuiltBatch;
    // Another writer appended the same seqs after the last batch.
    const repeated = append(b.bytes(), reframe(last, framesOf(last.records), { writer: 2 }));
    const err = await rejection<JournalDamagedError>(recover(journalWith(repeated).path, ops));
    expect(err.damage).toMatchObject({ kind: 'seq_repeat', batch: { firstSeq: last.firstSeq, writer: 2 }, afterSeq: last.lastSeq });
    expect(err.message).toContain(`batch seq ${last.firstSeq}–${last.lastSeq} from writer 2 repeats seq ${last.firstSeq}–${last.lastSeq}.`);
    expect(err.message).toContain(`discards 1 acknowledged batch, seq ${last.firstSeq}–${last.lastSeq} (writer 2):`);
  });

  it('T-L4: a chain fork refuses startup: two writers chained from the same head', async () => {
    const b = smallJournal(2);
    const head = b.chain;
    const before = b.batches[2] as BuiltBatch;
    // Writer 2 chains from the head before writer 1's last batch; its seqs are renumbered to follow.
    const other = new JournalBuilder({ writer: 2, time: b.time });
    other.chain = head;
    const fork = other.add([callRecord(SETTING, 'dec_fork')]);
    const forged = fork.records.map((r) => (r.kind === 'evidence' ? { ...r, record: { ...r.record, prev: (before.records[0] as StateRecord).prev } } : r)) as JournalRecord[];
    const bytes = append(b.bytes(), reframe(fork, framesOf(forged)));
    const err = await rejection<JournalDamagedError>(recover(journalWith(bytes).path, ops));
    expect(err.damage).toMatchObject({ kind: 'fork', afterSeq: before.lastSeq });
    expect(err.damage.description).toBe(`batch seq ${fork.firstSeq} from writer 2 forks the chain at seq ${fork.firstSeq} (its prev isn't the hash of seq ${fork.firstSeq - 1})`);
  });
});

// ── JR-6 ─────────────────────────────────────────────────────────────────────

describe('JR-6: memory stays bounded by one batch', () => {
  it('JR-6: recovering a 64 MiB journal reads it batch by batch, with a fixed set of buffers', { timeout: 120_000 }, async () => {
    const dir = join(ROOT, 'big');
    mkdirSync(join(dir, 'quarantine'), { recursive: true, mode: 0o700 });
    const path = join(dir, 'journal');
    const fd = openSync(path, 'w', 0o600);
    const b = new JournalBuilder({ sink: (bytes) => void writeSync(fd, bytes) });
    b.add([firstCheckpoint(), writerRecord(1)]);
    const big = 'x'.repeat(15_000);
    let n = 0;
    while (b.size < 64 * 1024 * 1024) {
      const records: UnchainedRecord[] = [];
      for (let i = 0; i < 64; i += 1) records.push(stateRecord(`usage/k${n++}`, { blob: big }));
      b.add(records);
    }
    closeSync(fd);
    const size = statSync(path).size;
    expect(size).toBeGreaterThanOrEqual(64 * 1024 * 1024);

    const fault = faultFs(nodeRawFs);
    const buffers = new Set<ArrayBufferLike>();
    let largest = 0;
    let readBytes = 0;
    let peak = 0;
    const base = process.memoryUsage().arrayBuffers;
    fault.before('read', (...args) => {
      const buffer = args[1] as Uint8Array;
      const length = args[3] as number;
      buffers.add(buffer.buffer);
      largest = Math.max(largest, length);
      readBytes += length;
      peak = Math.max(peak, process.memoryUsage().arrayBuffers - base);
    });
    let records = 0;
    const result = await recover(path, createFileOps(fault.raw), { onBatch: (batch) => void (records += batch.records.length) });
    expect(result).toMatchObject({ status: 'clean', batches: b.batches.length, records: b.chain.records, bytes: size });
    expect(records).toBe(b.chain.records);
    // No read is longer than one batch, the whole file is read once, and the same few buffers are reused.
    expect(largest).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(readBytes).toBeLessThanOrEqual(size);
    expect(buffers.size).toBeLessThanOrEqual(8);
    expect(peak).toBeLessThan(16 * 1024 * 1024);
  });
});

// ── JR-7 ─────────────────────────────────────────────────────────────────────

/** Writers 3 and 4, with calls, holds, approvals and quota changes in every batch. */
function multiWriter(): JournalBuilder {
  const b = new JournalBuilder({ writer: 3 });
  b.add([firstCheckpoint(), writerRecord(3)]);
  b.add([writerRecord(4)], { writer: 4 });
  for (let i = 1; i <= 6; i += 1) {
    b.add(
      [
        stateRecord(`usage/${keyedTag('sha384', 'c1', i.toString(16).padStart(2, '0'))}`, { used: i }),
        stateRecord(`hold/h${i}`, { status: 'pending' }),
        stateRecord(`zz/other${i}`, 1),
        callRecord(SETTING, `dec_${i}`),
        callRecord(SETTING, `dec_${i}`, { phase: 'completed' }),
        callRecord(SETTING, `dec_h${i}`, { phase: 'held', holdId: `hold_${i}` }),
        callRecord(SETTING, `dec_a${i}`, { phase: 'approval', holdId: `hold_${i}` }),
        eventRecord(`hold_${i}`),
      ],
      { writer: i % 2 === 0 ? 4 : 3 },
    );
  }
  return b;
}

describe('JR-7: the refusal message', () => {
  it('JR-7: names the offset, seq range and writer, lists the discard counts, prints the digest and both commands with real values', async () => {
    const b = multiWriter();
    const k = b.batches[3] as BuiltBatch;
    const { dir, path } = journalWith(flipByte(b.bytes(), k.offset + HEADER_BYTES + 40), 'payments ');
    const err = await rejection<JournalDamagedError>(recover(path, ops));
    const after = b.batches.slice(4);
    const digest = err.discardDigest;
    expect(digest).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(digest).toBe(sha384(canonicalise(err.discard, { undefinedMembers: 'omit' })));
    expect(digest).toBe(discardListDigest(err.discard));
    const q = `'${dir}'`; // the directory has a space, so the commands quote it
    expect(err.message).toBe(
      [
        "MCPack: the journal is damaged and the gate won't start.",
        `  Damage: journal, byte offset ${k.offset}: batch seq ${k.firstSeq}–${k.lastSeq} from writer 4 fails its checksum, and valid batches follow it.`,
        `  Accepting a truncation discards 4 acknowledged batches, seq ${(after[0] as BuiltBatch).firstSeq}–${(after[3] as BuiltBatch).lastSeq} (writers 3 and 4):`,
        `    4 calls, 4 holds, 4 approvals, 4 quota changes. IDs: mcpack journal verify ${q}`,
        `    Discard-list digest: ${digest}`,
        '  Option 1, restore from a backup, then start again:',
        `    mcpack journal restore ${q} --from BACKUP_DIR`,
        '  Option 2, accept exactly the listed truncation, then start again:',
        `    mcpack journal accept-truncation ${q} --after-seq ${k.firstSeq - 1} --discard-digest ${digest}`,
      ].join('\n'),
    );
    // The list itself: IDs only, by batch.
    expect(err.discard).toMatchObject({ v: 1, journal: 'journal', afterSeq: k.firstSeq - 1, truncateAt: k.offset, fileBytes: b.size });
    expect(err.discard.batches[0]).toEqual({
      offset: (after[0] as BuiltBatch).offset,
      bytes: (after[0] as BuiltBatch).length,
      firstSeq: (after[0] as BuiltBatch).firstSeq,
      lastSeq: (after[0] as BuiltBatch).lastSeq,
      writer: 3,
      time: (after[0] as BuiltBatch).time,
      payloadCrc: Buffer.from((after[0] as BuiltBatch).bytes).readUInt32LE(36),
      calls: ['dec_3'],
      holds: ['hold_3'],
      approvals: ['dec_a3'],
      quotaChanges: [`usage/${keyedTag('sha384', 'c1', '03')}`],
    });
    expect(QUOTA_KEY_PREFIXES).toEqual(['usage/', 'rolling/', 'admission/', 'plan/', 'op/']);
  });

  it('JR-7: the digest is stable for the same journal, the same from verify and accept-truncation, and changes with the journal', async () => {
    const b = multiWriter();
    const k = b.batches[4] as BuiltBatch;
    const damaged = flipByte(b.bytes(), k.offset + 50);
    const { path } = journalWith(damaged);
    const e1 = await rejection<JournalDamagedError>(recover(path, ops));
    const e2 = await rejection<JournalDamagedError>(recover(path, ops));
    expect(e2.discardDigest).toBe(e1.discardDigest);
    expect(e2.message).toBe(e1.message);
    const report = await inspectJournal(path, ops);
    expect(report).toMatchObject({ discardDigest: e1.discardDigest, message: e1.message, damage: e1.damage, tornTail: null, headSeq: k.firstSeq - 1 });
    const listed = await discardListAfter(path, k.firstSeq - 1, ops);
    expect(listed).toEqual({ list: e1.discard, digest: e1.discardDigest, truncateAt: k.offset });
    // One more batch appended: another list, another digest.
    appendFileSync(path, (b.batches[1] as BuiltBatch).bytes);
    const e3 = await rejection<JournalDamagedError>(recover(path, ops));
    expect(e3.discardDigest).not.toBe(e1.discardDigest);
    expect((await discardListAfter(path, k.firstSeq - 1, ops)).digest).toBe(e3.discardDigest);
    // Cutting earlier lists more.
    const earlier = await discardListAfter(path, (b.batches[1] as BuiltBatch).lastSeq, ops);
    expect(earlier.list.batches.map((x) => x.firstSeq).slice(0, 2)).toEqual([(b.batches[2] as BuiltBatch).firstSeq, (b.batches[3] as BuiltBatch).firstSeq]);
    expect((await discardListAfter(path, 0, ops)).truncateAt).toBe(0);
  });

  it('discardListAfter refuses a cut that is not a verified batch boundary', async () => {
    const b = smallJournal(3);
    const { path } = journalWith(flipByte(b.bytes(), (b.batches[2] as BuiltBatch).offset + 60));
    const code = async (afterSeq: number) => (await rejection<Error & { code?: string }>(discardListAfter(path, afterSeq, ops)));
    expect((await code(-1)).message).toBe('MCPack: --after-seq must be a whole number from 0, not -1.');
    expect((await code(1.5)).code).toBe('MCPACK_TRUNCATION_POINT');
    expect((await code(3)).message).toBe("MCPack: seq 3 is inside the batch that ends at seq 6; truncate after a batch's last seq.");
    expect((await code(10)).message).toBe('MCPack: the journal is damaged after seq 6, before seq 10; a truncation keeps only verified batches.');
    const short = journalWith(smallJournal(1).bytes());
    expect((await rejection(discardListAfter(short.path, 99, ops))).message).toBe('MCPack: the journal ends at seq 6, before seq 99.');
  });

  it('the message counts in the singular and names one writer', () => {
    const one = { offset: 0, bytes: 1, firstSeq: 9, lastSeq: 9, writer: 5, time: 0, payloadCrc: 0, calls: ['a'], holds: ['h'], approvals: ['x'], quotaChanges: ['usage/q'] };
    const list = { v: 1 as const, journal: 'journal', afterSeq: 7, truncateAt: 10, fileBytes: 20, batches: [one, { ...one, writer: 6, firstSeq: 10, lastSeq: 12 }, { ...one, writer: 8 }] };
    const message = damagedJournalMessage('/var/lib/mcpack/payments/journal', { offset: 10, kind: 'hash', batch: null, afterSeq: 7, description: 'x' }, list, 'sha384:00' as Digest);
    expect(message).toContain('discards 3 acknowledged batches, seq 9–12 (writers 5, 6 and 8):\n    1 call, 1 hold, 1 approval, 1 quota change. IDs: mcpack journal verify /var/lib/mcpack/payments\n');
    expect(damagedJournalMessage('/var/lib/mcpack/payments/journal', { offset: 10, kind: 'hash', batch: null, afterSeq: 7, description: 'x' }, { ...list, batches: [one] }, 'sha384:00' as Digest)).toContain(
      'discards 1 acknowledged batch, seq 9 (writer 5):',
    );
  });
});

// ── Faults during repair ─────────────────────────────────────────────────────

describe('repair faults: the copy is durable before anything is cut', () => {
  it('a quarantine copy that fails leaves the journal whole; so does a missing quarantine directory', async () => {
    const b = smallJournal(2);
    const torn = cut(b.bytes(), (b.batches[2] as BuiltBatch).offset + 9);
    const { path } = journalWith(torn);
    const fault = faultFs(nodeRawFs).fail('write', 'EIO');
    const err = await rejection(recover(path, createFileOps(fault.raw), { now }));
    expect(err).toBeInstanceOf(JournalFailedError);
    expect(fault.calls.ftruncate).toBe(0);
    expect(readFileSync(path)).toEqual(Buffer.from(torn));
    const missing = journalWith(torn);
    rmSync(join(missing.dir, 'quarantine'), { recursive: true });
    expect((await rejection<NodeJS.ErrnoException>(recover(missing.path, ops, { now }))).code).toBe('ENOENT');
    expect(statSync(missing.path).size).toBe(torn.length);
  });

  it('a truncation is fsynced, file then directory, after the quarantine copy', async () => {
    const b = smallJournal(2);
    const { dir, path } = journalWith(cut(b.bytes(), (b.batches[2] as BuiltBatch).offset + 9));
    const fault = faultFs(nodeRawFs);
    await recover(path, createFileOps(fault.raw), { now });
    const q = join(dir, 'quarantine', `torn-7-${NOW}.bin`);
    expect(fault.fsynced).toEqual([join(dir, 'quarantine'), q, path, dir]);
    expect(fault.calls.ftruncate).toBe(1);
    // cutJournalTail on its own, for accept-truncation.
    const other = journalWith(b.bytes());
    const fd = await ops.open(other.path, 'r+');
    expect(await cutJournalTail(ops, other.path, fd, (b.batches[2] as BuiltBatch).offset, 'accepted-6-1.bin')).toBe('quarantine/accepted-6-1.bin');
    await ops.close(fd);
    expect(statSync(other.path).size).toBe((b.batches[2] as BuiltBatch).offset);
    expect(existsSync(join(other.dir, 'quarantine', 'accepted-6-1.bin'))).toBe(true);
  });

  it('a read error during recovery is reported, and the journal is closed', async () => {
    const { path } = journalWith(smallJournal(1).bytes());
    const fault = faultFs(nodeRawFs).fail('read', 'EIO');
    expect((await rejection<NodeJS.ErrnoException>(recover(path, createFileOps(fault.raw)))).code).toBe('EIO');
    expect(fault.calls.close).toBe(1);
    const failing = faultFs(nodeRawFs).fail('close', 'EBADF');
    expect((await rejection<NodeJS.ErrnoException>(recover(path, createFileOps(failing.raw)))).code).toBe('EBADF');
  });
});

// ── Evidence shape at startup, and writer 0 ──────────────────────────────────

describe('evidence shape at startup: a record missing a §3.1 field is damage', () => {
  it('an evidence record without policyHash, ts or decisionId refuses startup and fails verify; the file is untouched', async () => {
    for (const [field, reason] of [
      ['policyHash', 'its evidence record has no policyHash'],
      ['ts', 'its evidence record has no ts'],
      ['decisionId', 'its evidence record has no decisionId'],
      ['principalKey', 'its caller record has no principalKey'],
    ] as const) {
      const b = smallJournal(2);
      const body = (callRecord(SETTING, 'dec_bad') as { readonly record: Record<string, unknown> }).record;
      // Valid links and hash, valid checksums: written whole, so damage, never a torn tail, even as the last batch.
      const bad = b.forge({ ...body, [field]: undefined });
      const bytes = b.bytes();
      const { dir, path } = journalWith(bytes);
      const err = await rejection<JournalDamagedError>(recover(path, ops, { now }));
      expect(err).toBeInstanceOf(JournalDamagedError);
      expect(err.damage).toMatchObject({ offset: bad.offset, kind: 'shape', afterSeq: bad.firstSeq - 1, batch: { firstSeq: bad.firstSeq, lastSeq: bad.firstSeq, writer: 1 } });
      expect(err.damage.description).toBe(`batch seq ${bad.firstSeq} from writer 1 has an invalid record at seq ${bad.firstSeq} (${reason})`);
      expect(err.message).toContain(`--after-seq ${bad.firstSeq - 1} --discard-digest`);
      expect(readFileSync(path)).toEqual(Buffer.from(bytes));
      expect(quarantined(dir)).toEqual([]);
      expect(await verifyJournal(path)).toMatchObject({ damage: err.damage, message: err.message, tornTail: null, headSeq: bad.firstSeq - 1 });
    }
  });
});

describe("a gap record with the watch branch's cause (21A-08a)", () => {
  it("an `unrecorded` gap refuses startup like any unknown cause, and verify names it; the file is untouched", async () => {
    const b = smallJournal(2);
    const gap = { v: 0, ts: T0, phase: 'gap', decisionId: 'gap_unrecorded', policyHash: POLICY_HASH, cause: 'unrecorded', gapCount: 3 };
    const bad = b.forge(gap);
    const bytes = b.bytes();
    const { path } = journalWith(bytes);
    const err = await rejection<JournalDamagedError>(recover(path, ops, { now }));
    expect(err).toBeInstanceOf(JournalDamagedError);
    expect(err.damage.description).toBe(`batch seq ${bad.firstSeq} from writer 1 has an invalid record at seq ${bad.firstSeq} (its gap record has a missing or unknown cause)`);
    expect(readFileSync(path)).toEqual(Buffer.from(bytes));
    expect(await verifyJournal(path)).toMatchObject({ damage: err.damage });
  });
});

describe('writer 0 at startup: offline operator tools write no writer record', () => {
  it("a batch from writer 0 with no writer record recovers clean and verifies; maxWriter stays the copies' highest", async () => {
    const b = smallJournal(2, { writer: 3 }); // writer 3, with its writer record
    const gap = { v: 0, ts: T0, phase: 'gap', decisionId: 'gap_accepted', policyHash: POLICY_HASH, cause: 'accepted_truncation', discarded: { fromSeq: 11, throughSeq: 14 } };
    const offline = b.add([{ kind: 'evidence', record: gap as EvidenceBody }], { writer: 0 });
    expect(offline.writer).toBe(0);
    const { path } = journalWith(b.bytes());
    expect(await recover(path, ops, { now })).toMatchObject({ status: 'clean', maxWriter: 3, headSeq: offline.lastSeq, gap: null });
    expect(await verifyJournal(path)).toMatchObject({ damage: null, tornTail: null, headSeq: offline.lastSeq });
  });
});
