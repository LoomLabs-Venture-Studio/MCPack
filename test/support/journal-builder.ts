/**
 * Journals for the format and recovery tests (plan 19-04).
 *
 * {@link JournalBuilder} writes valid journals through the production code
 * (`prepareRecord`, `JournalChain.seal`, `encodeRecord`, `encodeBatch`), so
 * a valid journal here is one the writer would produce. The damage helpers
 * then break them the ways ADR-001 §7 names: a byte flipped in batch k, a CRLF
 * conversion, NUL regions, a torn last batch, a repeated seq, a chain fork, a
 * record rewritten with a valid CRC (a forged line), duplicate keys.
 */
import { writeFileSync } from 'node:fs';
import { canonicalise } from '../../src/canonical.js';
import type { HashAlg } from '../../src/crypto/digest.js';
import {
  JournalChain,
  prepareRecord,
  recordHash,
  type ChainOptions,
  type ChainStart,
  type UnchainedRecord,
} from '../../src/journal/chain.js';
import { batchChecksum } from '../../src/journal/checksum.js';
import {
  BATCH_MAGIC,
  decodeHeader,
  encodeBatch,
  encodeRecord,
  FORMAT_VERSION,
  HEADER_BYTES,
  type JournalRecord,
} from '../../src/journal/format.js';
import type { HashSetting } from '../../src/state/store.js';
import { callRecord, digestTag, firstCheckpoint, keyedTag, POLICY_HASH, SETTING, stateRecord, T0, unchainedEvidence as evidence } from '../../src/conformance/records.js';

// The record builders the suite's sample records need live in src/conformance/records.ts (D-20-06); re-exported here.
export { callRecord, digestTag, firstCheckpoint, keyedTag, POLICY_HASH, SETTING, stateRecord, T0 } from '../../src/conformance/records.js';

// ── Records ──────────────────────────────────────────────────────────────────

/** A switch announcement (hashed under the old setting; the new one applies from the next record). */
export function switchCheckpoint(next: HashSetting, ts = T0): UnchainedRecord {
  return evidence({ ts, phase: 'checkpoint', decisionId: 'cp_switch', policyHash: POLICY_HASH, reason: 'switch', nextHash: next });
}

/** The first record of a compaction snapshot. */
export function restatement(setting: HashSetting = SETTING, ts = T0): UnchainedRecord {
  return evidence({ ts, phase: 'checkpoint', decisionId: 'cp_restate', policyHash: POLICY_HASH, reason: 'restatement', nextHash: setting });
}

/** The state record with which a compaction snapshot says where it starts and ends. */
export function compactionRecord(restatementSeq: number, throughSeq: number): UnchainedRecord {
  return stateRecord('mcpack/compaction', { v: 0, at: T0, restatementSeq, throughSeq, eventsFloor: 0, kept: null });
}

/** A journal that is a compaction snapshot of four batches, seq 100–107, whose compaction record is in batch `recordIn` (0–3). */
export function smallSnapshot(recordIn: number): JournalBuilder {
  const b = new JournalBuilder({ writer: 3 });
  const start = { seq: 100, prev: digestTag('sha384', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'bb') };
  for (let i = 0; i < 4; i += 1) {
    const second = i === recordIn ? compactionRecord(100, 107) : stateRecord(`usage/b${i}`, { used: i });
    b.add([i === 0 ? restatement() : stateRecord(`usage/a${i}`, { used: i }), second], { ...(i === 0 ? { start } : {}), time: T0 });
  }
  return b;
}

export function eventRecord(holdId: string, at = T0): UnchainedRecord {
  return {
    kind: 'event',
    event: { v: 0, eventId: `evt_${holdId}`, type: 'hold.created', holdId, kind: 'call', status: 'pending', approverRole: 'finance-lead', at },
  };
}

/** A writer record in the shape unreleased `main` wrote before Phase 21 (no `enforcement`); `extra` replaces or adds members (21A-10). */
export function writerRecord(writer: number, ts = T0, extra: Partial<Extract<UnchainedRecord, { kind: 'writer' }>> = {}): UnchainedRecord {
  return {
    kind: 'writer',
    ts,
    writer,
    writerId: `w${writer}`,
    generation: 7,
    fingerprint: digestTag('sha384', 'f1'),
    manifest: digestTag('sha384', 'e2'),
    mode: 'enforce',
    mcpack: '2.0.0',
    node: '22.23.3',
    ...extra,
  };
}

/** A gate evidence record (gap, alarm_gap, clock). */
export function gateRecord(phase: 'gap' | 'alarm_gap' | 'clock', fields: Record<string, unknown>, ts = T0): UnchainedRecord {
  return evidence({ ts, phase, decisionId: `${phase}_1`, policyHash: POLICY_HASH, ...fields });
}

// ── The builder ──────────────────────────────────────────────────────────────

/** One batch the builder wrote. `bytes` is empty when the builder streams to a sink. */
export interface BuiltBatch {
  readonly offset: number;
  readonly bytes: Uint8Array;
  readonly length: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly writer: number;
  readonly time: number;
  readonly records: readonly JournalRecord[];
}

function seqOf(record: JournalRecord): number {
  return record.kind === 'evidence' ? record.record.seq : record.seq;
}

function algOf(records: readonly UnchainedRecord[]): HashAlg {
  const first = records[0];
  if (first?.kind === 'evidence') {
    const next = (first.record as { nextHash?: HashSetting }).nextHash;
    if (next !== undefined) return next.alg;
  }
  return 'sha384';
}

/**
 * Builds a journal batch by batch. Header times start at {@link T0} and rise
 * by a second per batch unless given.
 */
export class JournalBuilder {
  chain: JournalChain;
  readonly batches: BuiltBatch[] = [];
  writer: number;
  time: number;
  #size = 0;
  readonly #sink: ((bytes: Uint8Array) => void) | undefined;

  constructor(options: { readonly chainOptions?: ChainOptions; readonly writer?: number; readonly time?: number; readonly sink?: (bytes: Uint8Array) => void } = {}) {
    this.chain = JournalChain.empty(options.chainOptions);
    this.writer = options.writer ?? 1;
    this.time = options.time ?? T0;
    this.#sink = options.sink;
  }

  /** The journal's length so far. */
  get size(): number {
    return this.#size;
  }

  /** The setting for the next record. */
  get setting(): HashSetting {
    return this.chain.setting ?? SETTING;
  }

  /** Chains `records` as the next batch, through the production writer path. */
  add(records: readonly UnchainedRecord[], options: { readonly writer?: number; readonly time?: number; readonly start?: ChainStart } = {}): BuiltBatch {
    const alg = this.chain.setting?.alg ?? algOf(records);
    const writer = options.writer ?? this.writer;
    const time = options.time ?? this.time;
    const { records: sealed, next } = this.chain.seal(
      records.map((r) => prepareRecord(r, alg)),
      { time, writer },
      options.start,
    );
    const batch = this.raw(sealed, { writer, time });
    this.chain = next;
    return batch;
  }

  /**
   * Chains one evidence record (`v` 0 unless given, no chain fields) by hand as the next batch: valid links and a valid
   * hash, but none of the writer's checks, as a buggy writer or a forger with the method could put it on disk. The
   * builder's chain doesn't move, so it is the journal's last batch.
   */
  forge(record: Record<string, unknown>, options: { readonly writer?: number; readonly time?: number } = {}): BuiltBatch {
    const chained = {
      v: 0,
      ...record,
      seq: this.chain.headSeq + 1,
      prev: this.chain.head,
      evidenceSeq: this.chain.evidenceSeq + 1,
      evidencePrev: this.chain.evidenceHead,
    };
    const hash = recordHash({ v: 0, kind: 'evidence', record: chained } as unknown as JournalRecord, this.setting.alg);
    return this.raw([{ v: 0, kind: 'evidence', record: { ...chained, hash } } as unknown as JournalRecord], options);
  }

  /**
   * Chains `records` by hand as the next batch, as a later version's copy would: valid links and hashes, evidence
   * phases of its own included, which this version's writer refuses. The chain moves on by the reader's rules, so
   * the builder goes on after it; a batch the reader refuses throws.
   */
  later(records: readonly Extract<UnchainedRecord, { kind: 'state' | 'evidence' }>[], options: { readonly writer?: number; readonly time?: number } = {}): BuiltBatch {
    const chain = this.chain;
    let [seq, prev, evidenceSeq, evidencePrev] = [chain.headSeq, chain.head, chain.evidenceSeq, chain.evidenceHead];
    const sealed = records.map((record) => {
      const links = { seq: (seq += 1), prev };
      const { kind } = record;
      const open = kind === 'evidence' ? { v: 0, kind, record: { ...record.record, ...links, evidenceSeq: (evidenceSeq += 1), evidencePrev } } : { v: 0, ...record, ...links };
      const hash = recordHash(open as unknown as JournalRecord, this.setting.alg);
      prev = hash;
      if (kind === 'evidence') evidencePrev = hash;
      return (kind === 'evidence' ? { ...open, record: { ...(open as { record: object }).record, hash } } : { ...open, hash }) as unknown as JournalRecord;
    });
    const batch = this.raw(sealed, options);
    const header = decodeHeader(batch.bytes);
    const check = header.ok ? chain.acceptBatch(header.header, sealed.map(encodeRecord)) : undefined;
    if (check?.ok !== true) throw new Error(`the reader refuses the later version's batch: ${check === undefined ? 'its header' : check.problem.detail}`);
    return batch;
  }

  /** Frames already-chained records as the next batch, bypassing the chain (forged lines, forks, repeats). */
  raw(records: readonly JournalRecord[], options: { readonly writer?: number; readonly time?: number; readonly firstSeq?: number } = {}): BuiltBatch {
    return this.rawFrames(records.map(encodeRecord), records, { ...options, firstSeq: options.firstSeq ?? seqOf(records[0] as JournalRecord) });
  }

  /** Frames raw frame bytes as the next batch (duplicate keys and other non-canonical frames). */
  rawFrames(
    frames: readonly Uint8Array[],
    records: readonly JournalRecord[],
    options: { readonly writer?: number; readonly time?: number; readonly firstSeq: number },
  ): BuiltBatch {
    const writer = options.writer ?? this.writer;
    const time = options.time ?? this.time;
    const bytes = encodeBatch({ writer, firstSeq: options.firstSeq, time, frames });
    const batch: BuiltBatch = {
      offset: this.#size,
      bytes: this.#sink === undefined ? bytes : new Uint8Array(0),
      length: bytes.length,
      firstSeq: options.firstSeq,
      lastSeq: options.firstSeq + frames.length - 1,
      writer,
      time,
      records: this.#sink === undefined ? records : [],
    };
    this.#sink?.(bytes);
    this.batches.push(batch);
    this.#size += bytes.length;
    this.time = time + 1000;
    return batch;
  }

  /** The whole journal. */
  bytes(): Uint8Array {
    return Buffer.concat(this.batches.map((b) => b.bytes));
  }

  writeTo(path: string): Uint8Array {
    const bytes = this.bytes();
    writeFileSync(path, bytes, { mode: 0o600 });
    return bytes;
  }
}

/** A small valid journal: the first checkpoint, then `batches` more batches of a call, a quota change and a hold. */
export function smallJournal(batches = 4, options: { readonly writer?: number } = {}): JournalBuilder {
  const b = new JournalBuilder({ writer: options.writer ?? 1 });
  b.add([firstCheckpoint(), writerRecord(b.writer)]);
  for (let i = 1; i <= batches; i += 1) {
    b.add([
      stateRecord(`usage/${keyedTag('sha384', 'c1', i.toString(16).padStart(2, '0'))}`, { used: i * 4000 }),
      callRecord(SETTING, `dec_${i}`),
      callRecord(SETTING, `dec_h${i}`, { phase: 'held', holdId: `hold_${i}` }),
      eventRecord(`hold_${i}`),
    ]);
  }
  return b;
}

// ── Damage ───────────────────────────────────────────────────────────────────

/** A copy with the byte at `at` flipped (every bit). */
export function flipByte(bytes: Uint8Array, at: number): Uint8Array {
  const out = Uint8Array.from(bytes);
  out[at] = (out[at] as number) ^ 0xff;
  return out;
}

/** A copy converted the way a text-mode transfer does: every LF becomes CR LF. */
export function crlf(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (const byte of bytes) {
    if (byte === 0x0a) out.push(0x0d);
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** A copy with `[from, from + length)` overwritten by NUL bytes. */
export function nulOut(bytes: Uint8Array, from: number, length: number): Uint8Array {
  const out = Uint8Array.from(bytes);
  out.fill(0, from, from + length);
  return out;
}

/** The first `length` bytes. */
export function cut(bytes: Uint8Array, length: number): Uint8Array {
  return Uint8Array.from(bytes.subarray(0, length));
}

/** A copy with `extra` appended. */
export function append(bytes: Uint8Array, extra: Uint8Array): Uint8Array {
  return Buffer.concat([bytes, extra]);
}

/** A copy with `batch`'s bytes replaced by `replacement` (which may be longer or shorter). */
export function spliceBatch(bytes: Uint8Array, batch: BuiltBatch, replacement: Uint8Array): Uint8Array {
  return Buffer.concat([bytes.subarray(0, batch.offset), replacement, bytes.subarray(batch.offset + batch.length)]);
}

/** A batch's bytes rebuilt from new frames, with valid checksums (a forged line). */
export function reframe(batch: BuiltBatch, frames: readonly Uint8Array[], options: { readonly firstSeq?: number; readonly writer?: number; readonly time?: number } = {}): Uint8Array {
  return encodeBatch({ writer: options.writer ?? batch.writer, firstSeq: options.firstSeq ?? batch.firstSeq, time: options.time ?? batch.time, frames });
}

/** The canonical frames of a batch's records. */
export function framesOf(records: readonly JournalRecord[]): Uint8Array[] {
  return records.map((r) => Buffer.from(canonicalise(r, { undefinedMembers: 'omit' }), 'utf8'));
}

/**
 * 44 header bytes with any fields and a valid header checksum (for limits a
 * writer would never produce).
 */
export function headerBytes(fields: {
  readonly magic?: Uint8Array;
  readonly format?: number;
  readonly flags?: number;
  readonly writer?: number;
  readonly firstSeq: bigint;
  readonly count: number;
  readonly payloadBytes: number;
  readonly time?: bigint;
  readonly payloadCrc?: number;
}): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  h.set(fields.magic ?? BATCH_MAGIC, 0);
  h.writeUInt16LE(fields.format ?? FORMAT_VERSION, 4);
  h.writeUInt16LE(fields.flags ?? 0, 6);
  h.writeUInt32LE(fields.writer ?? 1, 8);
  h.writeBigUInt64LE(fields.firstSeq, 12);
  h.writeUInt32LE(fields.count, 20);
  h.writeUInt32LE(fields.payloadBytes, 24);
  h.writeBigUInt64LE(fields.time ?? BigInt(T0), 28);
  h.writeUInt32LE(fields.payloadCrc ?? 0, 36);
  h.writeUInt32LE(batchChecksum(h.subarray(0, 40)), 40);
  return h;
}

/** A batch's bytes with header fields changed and both checksums made valid again. */
export function withHeader(batch: Uint8Array, change: { readonly flags?: number; readonly format?: number; readonly time?: bigint; readonly firstSeq?: bigint }): Uint8Array {
  const out = Buffer.from(Uint8Array.from(batch));
  if (change.format !== undefined) out.writeUInt16LE(change.format, 4);
  if (change.flags !== undefined) out.writeUInt16LE(change.flags, 6);
  if (change.firstSeq !== undefined) out.writeBigUInt64LE(change.firstSeq, 12);
  if (change.time !== undefined) out.writeBigUInt64LE(change.time, 28);
  out.writeUInt32LE(batchChecksum(out.subarray(0, 40)), 40);
  return out;
}

// ── Formats ──────────────────────────────────────────────────────────────────

/** The header's format byte of the batch at the start of `bytes`. */
export function formatOf(bytes: Uint8Array): number {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).readUInt16LE(4);
}

/**
 * The journal as Phase 20 wrote it: every batch format 1. Only the header's version number differs from what the
 * writer produces now (21A, §4), so this is the real format-1 shape, built from today's batches.
 */
export function formatOneJournal(batches: readonly BuiltBatch[]): Uint8Array {
  return Buffer.concat(batches.map((batch) => withHeader(batch.bytes, { format: 1 })));
}

/**
 * `b`'s journal followed by one more batch, correctly chained, whose header names `format` (a newer MCPack's batch
 * when above {@link FORMAT_VERSION}). The builder moves on, so the batch is its last.
 */
export function withNewerBatch(b: JournalBuilder, format = FORMAT_VERSION + 1): { readonly bytes: Uint8Array; readonly newer: BuiltBatch } {
  const before = b.bytes();
  const newer = b.add([stateRecord(`usage/${keyedTag('sha384', 'c1', 'ee')}`, { used: 1 })]);
  return { bytes: Buffer.concat([before, withHeader(newer.bytes, { format })]), newer };
}
