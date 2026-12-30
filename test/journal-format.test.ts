/**
 * The journal format, both hash chains and the setting per seq (plan 19-04,
 * Task 1; 19-FORMAT-DRAFT §2.1–§2.4, signed off 2026-12-09):
 * - JR-1: every record kind round-trips, and each limit is refused at its edge;
 * - JR-2: checksum mismatches and unknown flags;
 * - JR-3: §2.4's hash input, pinned by fixed vectors computed independently;
 * - JR-4: the method computed per seq, switches, and the first record;
 * - JR-5: RFC 8785's own examples;
 * - T-I1: a state record altered with a valid CRC fails chain verification;
 * - verifyEvidenceChain (§10): a sink's records verified alone.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalise } from '../src/canonical.js';
import { batchChecksum } from '../src/journal/checksum.js';
import type { Digest } from '../src/crypto/digest.js';
import { verifyEvidenceChain } from '../src/evidence/verify.js';
import {
  bodyDigestOf,
  CARRIED_KEY,
  digestOf,
  evidenceTagMismatch,
  evidenceTags,
  hashInput,
  JournalChain,
  JournalChainError,
  prepareRecord,
  recordBody,
  recordHash,
  tagFits,
  zeroDigest,
  type BatchProblem,
  type StateTagSource,
  type UnchainedRecord,
} from '../src/journal/chain.js';
import {
  BATCH_MAGIC,
  checkRecordShape,
  decodeHeader,
  decodePayload,
  decodeRecord,
  encodeBatch,
  encodeRecord,
  EVIDENCE_PHASES,
  FORMAT_VERSION,
  hasDuplicateKey,
  HEADER_BYTES,
  isHashSetting,
  isPolicyHash,
  JournalLimitError,
  MAX_FRAME_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
  MAX_SEQ,
  parseDigest,
  parseKeyedDigest,
  READ_FORMATS,
  type ChainedEvidence,
  type EvidenceEnvelope,
  type JournalRecord,
  type StateRecord,
} from '../src/journal/format.js';
import { policyHash } from '../src/rulebook/validate.js';
import { ephemeralKeyRing } from '../src/keys/provider.js';
import { buildCallerEvidence, buildClockEvidence, buildGateEvidence, toolRefOf, type CallerEvidenceInput } from '../src/state/records.js';
import { CALLER_PHASES, GATE_PHASES, type ApprovalEvidence, type EvidenceRecord, type HashSetting } from '../src/state/store.js';
import {
  append,
  callRecord,
  digestTag,
  eventRecord,
  firstCheckpoint,
  flipByte,
  formatOf,
  formatOneJournal,
  framesOf,
  gateRecord,
  headerBytes,
  JournalBuilder,
  keyedTag,
  POLICY_HASH,
  reframe,
  restatement,
  SETTING,
  smallJournal,
  spliceBatch,
  stateRecord,
  switchCheckpoint,
  T0,
  withHeader,
  writerRecord,
  type BuiltBatch,
} from './support/journal-builder.js';

const S256: HashSetting = { alg: 'sha256', contentKeyId: 'c1', principalKeyId: 'p1' };
const S384_2: HashSetting = { alg: 'sha384', contentKeyId: 'c2', principalKeyId: 'p2' };

/** Verifies a whole in-memory journal with the chain; the first problem, or null. */
function verifyBytes(bytes: Uint8Array, chain = JournalChain.empty()): { problem: BatchProblem | string | null; chain: JournalChain } {
  let at = 0;
  while (at < bytes.length) {
    const h = decodeHeader(bytes.subarray(at, at + HEADER_BYTES));
    if (!h.ok) return { problem: h.problem, chain };
    const payload = bytes.subarray(at + HEADER_BYTES, at + HEADER_BYTES + h.header.payloadBytes);
    const p = decodePayload(h.header, payload);
    if (!p.ok) return { problem: p.problem, chain };
    const check = chain.acceptBatch(h.header, p.frames);
    if (!check.ok) return { problem: check.problem, chain };
    at += HEADER_BYTES + h.header.payloadBytes;
  }
  return { problem: null, chain };
}

function kindOf(result: { problem: BatchProblem | string | null }): string | null {
  const p = result.problem;
  return p === null ? null : typeof p === 'string' ? p : p.kind;
}

function evidenceOf(record: JournalRecord): ChainedEvidence & Record<string, unknown> {
  if (record.kind !== 'evidence') throw new Error('not evidence');
  return record.record as ChainedEvidence & Record<string, unknown>;
}

/** The records of a batch rebuilt with `change` applied to record `index` (hash left as is). */
function forged(batch: BuiltBatch, index: number, change: (r: Record<string, unknown>) => Record<string, unknown>): Uint8Array {
  const records = batch.records.map((r, i) => (i === index ? (change(structuredClone(r) as unknown as Record<string, unknown>) as unknown as JournalRecord) : r));
  return reframe(batch, framesOf(records));
}

/** Re-hashes a record under `alg` with its current links (a forger who recomputes hashes). */
function rehash(record: JournalRecord, alg: HashSetting['alg']): JournalRecord {
  const hash = recordHash(record, alg);
  return record.kind === 'evidence' ? { ...record, record: { ...record.record, hash } } : ({ ...record, hash } as JournalRecord);
}

// ── JR-1 ─────────────────────────────────────────────────────────────────────

describe('JR-1: every record kind round-trips; each limit is refused at its edge', () => {
  it('JR-1: state, event, writer and evidence records survive frame, batch, header and payload exactly', () => {
    const b = new JournalBuilder();
    const batch = b.add([firstCheckpoint(), writerRecord(1), stateRecord('usage/x', { used: 1, note: 'é€😀' }), eventRecord('hold_1'), callRecord(SETTING, 'dec_1')]);
    const bytes = b.bytes();
    const h = decodeHeader(bytes);
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    expect(h.header).toMatchObject({ writer: 1, firstSeq: 1, count: 5, payloadBytes: bytes.length - HEADER_BYTES, time: T0 });
    const p = decodePayload(h.header, bytes.subarray(HEADER_BYTES));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    const decoded = p.frames.map((f) => decodeRecord(f));
    expect(decoded.map((d) => (d.ok ? d.record : d))).toEqual(batch.records);
    expect(batch.records.map((r) => r.kind)).toEqual(['evidence', 'writer', 'state', 'event', 'evidence']);
    const event = batch.records[3] as Extract<JournalRecord, { kind: 'event' }>;
    expect(event.event.seq).toBe(event.seq);
    expect(verifyBytes(bytes).problem).toBeNull();
  });

  it('JR-1: a frame of 17,408 bytes is accepted, 17,409 refused when encoding and when reading', () => {
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [new Uint8Array(MAX_FRAME_BYTES)] })).not.toThrow();
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [new Uint8Array(MAX_FRAME_BYTES + 1)] })).toThrow(JournalLimitError);
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [new Uint8Array(0)] })).toThrow(/limit is 17408/);
    // A record whose canonical form is one byte over.
    const base = encodeRecord({ v: 0, kind: 'state', seq: 1, key: 'k', value: '', prev: zeroDigest('sha384'), hash: zeroDigest('sha384') }).length;
    const at = (n: number): StateRecord => ({ v: 0, kind: 'state', seq: 1, key: 'k', value: 'x'.repeat(n), prev: zeroDigest('sha384'), hash: zeroDigest('sha384') });
    expect(encodeRecord(at(MAX_FRAME_BYTES - base)).length).toBe(MAX_FRAME_BYTES);
    const err = (() => {
      try {
        encodeRecord(at(MAX_FRAME_BYTES - base + 1));
      } catch (e) {
        return e as JournalLimitError;
      }
      return null;
    })();
    expect(err?.limit).toBe('frame');
    expect(err?.message).toBe('MCPack: a journal record is 17409 bytes; the limit is 17408.');
    // Reading: a frame length of 17,409 with valid checksums is framing damage.
    const payload = Buffer.alloc(4 + MAX_FRAME_BYTES + 1);
    payload.writeUInt32LE(MAX_FRAME_BYTES + 1, 0);
    const header = { writer: 1, firstSeq: 1, count: 1, payloadBytes: payload.length, time: T0, payloadCrc: 0, headerCrc: 0 };
    for (const format of READ_FORMATS) {
      const crc = decodePayload({ ...header, format, payloadCrc: crcOf(payload) }, payload);
      expect(crc).toEqual({ ok: false, problem: 'framing' });
    }
  });

  it('JR-1: a payload of exactly 4 MiB is accepted and one byte more refused', () => {
    // 255 frames of 16,384 bytes and one of 15,360: 255 × 16,388 + 15,364 = 4,194,304.
    const frames = [...Array.from({ length: 255 }, () => new Uint8Array(16_384).fill(0x78)), new Uint8Array(15_360).fill(0x78)];
    const exact = encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames });
    expect(exact.length).toBe(HEADER_BYTES + MAX_PAYLOAD_BYTES);
    const h = decodeHeader(exact);
    expect(h.ok && h.header.payloadBytes).toBe(MAX_PAYLOAD_BYTES);
    if (h.ok) expect(decodePayload(h.header, exact.subarray(HEADER_BYTES)).ok).toBe(true);
    const over = [...frames.slice(0, -1), new Uint8Array(15_361)];
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: over })).toThrow(/payload is 4194305 bytes; the limit is 4194304/);
    expect(decodeHeader(headerBytes({ firstSeq: 1n, count: 1, payloadBytes: MAX_PAYLOAD_BYTES })).ok).toBe(true);
    expect(decodeHeader(headerBytes({ firstSeq: 1n, count: 1, payloadBytes: MAX_PAYLOAD_BYTES + 1 }))).toMatchObject({ ok: false, problem: 'limits' });
  });

  it('JR-1: 65,535 records are accepted and 65,536 refused; zero records refused', () => {
    const one = new Uint8Array([0x78]);
    const max = encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: Array.from({ length: MAX_RECORDS }, () => one) });
    const h = decodeHeader(max);
    expect(h.ok && h.header.count).toBe(MAX_RECORDS);
    if (h.ok) expect(decodePayload(h.header, max.subarray(HEADER_BYTES)).ok).toBe(true);
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: Array.from({ length: MAX_RECORDS + 1 }, () => one) })).toThrow(/1 to 65535 records, not 65536/);
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [] })).toThrow(JournalLimitError);
    expect(decodeHeader(headerBytes({ firstSeq: 1n, count: MAX_RECORDS + 1, payloadBytes: 10 }))).toMatchObject({ problem: 'limits' });
    expect(decodeHeader(headerBytes({ firstSeq: 1n, count: 0, payloadBytes: 10 }))).toMatchObject({ problem: 'limits' });
  });

  it('JR-1: seq 2^53 − 1 is the last seq a batch may hold; seq 0 and 2^53 are refused', () => {
    const one = new Uint8Array([0x78]);
    expect(decodeHeader(encodeBatch({ writer: 1, firstSeq: MAX_SEQ, time: T0, frames: [one] })).ok).toBe(true);
    expect(() => encodeBatch({ writer: 1, firstSeq: MAX_SEQ, time: T0, frames: [one, one] })).toThrow(/sequence numbers must run from 1 to 9007199254740991/);
    expect(() => encodeBatch({ writer: 1, firstSeq: 0, time: T0, frames: [one] })).toThrow(JournalLimitError);
    expect(decodeHeader(headerBytes({ firstSeq: BigInt(MAX_SEQ) - 1n, count: 2, payloadBytes: 10 })).ok).toBe(true);
    expect(decodeHeader(headerBytes({ firstSeq: BigInt(MAX_SEQ), count: 2, payloadBytes: 10 }))).toMatchObject({ problem: 'limits' });
    expect(decodeHeader(headerBytes({ firstSeq: 2n ** 53n, count: 1, payloadBytes: 10 }))).toMatchObject({ problem: 'limits' });
    expect(decodeHeader(headerBytes({ firstSeq: 0n, count: 1, payloadBytes: 10 }))).toMatchObject({ problem: 'limits' });
    expect(decodeHeader(headerBytes({ firstSeq: 1n, count: 1, payloadBytes: 10, time: 2n ** 53n }))).toMatchObject({ problem: 'limits' });
    // Writer numbers are unsigned 32-bit; times are non-negative safe integers.
    expect(() => encodeBatch({ writer: 2 ** 32, firstSeq: 1, time: T0, frames: [one] })).toThrow(/unsigned 32-bit/);
    expect(() => encodeBatch({ writer: -1, firstSeq: 1, time: T0, frames: [one] })).toThrow(JournalLimitError);
    expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: -1, frames: [one] })).toThrow(/time must be a non-negative safe integer/);
  });

  it('JR-1: a payload whose frames run short, overrun or leave bytes over is framing damage', () => {
    const frame = (n: number): Buffer => {
      const b = Buffer.alloc(4 + n, 0x78);
      b.writeUInt32LE(n, 0);
      return b;
    };
    const check = (payload: Buffer, count: number) =>
      decodePayload({ format: FORMAT_VERSION, writer: 1, firstSeq: 1, count, payloadBytes: payload.length, time: T0, payloadCrc: crcOf(payload), headerCrc: 0 }, payload);
    expect(check(frame(3), 1).ok).toBe(true);
    expect(check(frame(3), 2)).toEqual({ ok: false, problem: 'framing' }); // count says 2, one frame
    expect(check(Buffer.concat([frame(3), Buffer.from([1])]), 1)).toEqual({ ok: false, problem: 'framing' }); // a byte over
    expect(check(frame(3).subarray(0, 5), 1)).toEqual({ ok: false, problem: 'framing' }); // overruns
    expect(check(frame(0), 1)).toEqual({ ok: false, problem: 'framing' }); // an empty frame
    expect(check(Buffer.from([1, 0]), 1)).toEqual({ ok: false, problem: 'framing' }); // a short prefix
  });

  it('JR-1: a frame that is not a record says why, without quoting it', () => {
    const problem = (text: string | Uint8Array) => {
      const d = decodeRecord(typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
      return d.ok ? 'ok' : `${d.problem}: ${d.detail}`;
    };
    expect(problem(Uint8Array.of(0x7b, 0xff, 0x7d))).toBe('utf8: the frame is not valid UTF-8');
    expect(problem('{')).toBe('json: the frame is not valid JSON');
    expect(problem('{ "v":0}')).toBe('not_canonical: the record is not in canonical JSON form');
    expect(problem('{"v":1.0}')).toMatch(/^not_canonical/);
    expect(problem('{"s":"\\u0061"}')).toMatch(/^not_canonical/);
    expect(problem('{"s":"\\udead"}')).toMatch(/^not_canonical/); // a lone surrogate: RFC 8785 refuses it
    expect(problem('[]')).toBe('shape: the frame is not a JSON object');
    expect(problem('{"v":1}')).toBe('shape: the record has an unknown v');
    expect(problem('{"kind":"other","v":0}')).toBe('shape: the record has an unknown kind');
    const z = zeroDigest('sha384');
    const state = { v: 0, kind: 'state', seq: 1, key: 'k', value: 1, prev: z, hash: z };
    expect(problem(canonicalise(state, { undefinedMembers: 'omit' }))).toBe('ok');
    expect(problem(canonicalise({ ...state, extra: 1 }, { undefinedMembers: 'omit' }))).toBe('shape: a state record has other keys than §2.3 lists');
    expect(problem(canonicalise({ ...state, seq: 0 }, { undefinedMembers: 'omit' }))).toBe('shape: a state record has an invalid field');
    expect(problem(canonicalise({ ...state, key: 1 }, { undefinedMembers: 'omit' }))).toBe('shape: a state record has an invalid field');
    expect(problem(canonicalise({ ...state, prev: 'md5:00' }, { undefinedMembers: 'omit' }))).toMatch(/^shape/);
    expect(problem(canonicalise({ ...state, hash: `sha384:${'0'.repeat(95)}` }, { undefinedMembers: 'omit' }))).toMatch(/^shape/);
    const event = { v: 0, kind: 'event', seq: 2, event: { seq: 2 }, prev: z, hash: z };
    expect(problem(canonicalise(event, { undefinedMembers: 'omit' }))).toBe('ok');
    expect(problem(canonicalise({ ...event, event: { seq: 3 } }, { undefinedMembers: 'omit' }))).toMatch(/event's seq isn't the record's/);
    expect(problem(canonicalise({ ...event, more: 1 }, { undefinedMembers: 'omit' }))).toMatch(/an event record has other keys/);
    const writer = { v: 0, kind: 'writer', seq: 1, ts: 1, writer: 1, writerId: 'w', generation: null, fingerprint: 'f', manifest: null, mode: 'enforce', mcpack: 'x', node: 'n', prev: z, hash: z };
    expect(problem(canonicalise(writer, { undefinedMembers: 'omit' }))).toBe('ok');
    for (const bad of [{ writer: 2 ** 32 }, { writer: 1.5 }, { ts: -1 }, { generation: '7' }, { manifest: 1 }, { writerId: 1 }, { fingerprint: 1 }, { mode: 1 }, { mode: 'm' }, { mode: '' }, { mcpack: 1 }, { node: 1 }]) {
      expect(problem(canonicalise({ ...writer, ...bad }, { undefinedMembers: 'omit' }))).toBe('shape: a writer record has an invalid field');
    }
    expect(problem(canonicalise({ ...writer, extra: 1 }, { undefinedMembers: 'omit' }))).toMatch(/a writer record has other keys/);
    expect(problem(canonicalise({ ...writer, writer: 0 }, { undefinedMembers: 'omit' }))).toBe('shape: a writer record names writer 0, which is reserved for offline operator tools');
    const ev = { v: 0, seq: 1, ts: T0, phase: 'gap', decisionId: 'gap_1', policyHash: POLICY_HASH, cause: 'torn_tail', prev: z, evidenceSeq: 1, evidencePrev: z, hash: z };
    const envelope = (record: unknown, more: object = {}) => canonicalise({ v: 0, kind: 'evidence', record, ...more }, { undefinedMembers: 'omit' });
    expect(problem(envelope(ev))).toBe('ok');
    expect(problem(envelope(ev, { seq: 1 }))).toMatch(/an evidence envelope has other keys/);
    expect(problem(envelope([]))).toBe('shape: its evidence record is not an object');
    expect(problem(envelope({ ...ev, v: 1 }))).toBe('shape: its evidence record has an unknown v');
    // A reader takes a later version's phase (test/unknown-phases.test.ts), never one written another way.
    expect(problem(envelope({ ...ev, phase: 'other' }))).toBe('ok');
    expect(problem(envelope({ ...ev, phase: 'Gap' }))).toBe('shape: its evidence record has an invalid phase; it must be 1 to 32 characters of a-z and _');
    expect(problem(envelope({ ...ev, evidenceSeq: 0 }))).toBe('shape: its evidence record has an invalid seq or evidenceSeq');
    expect(problem(envelope({ ...ev, evidencePrev: 'x' }))).toBe('shape: its evidence record has an invalid evidencePrev');
    const cp = { ...ev, phase: 'checkpoint', reason: 'first', nextHash: SETTING };
    expect(problem(envelope(cp))).toBe('ok');
    expect(problem(envelope({ ...cp, reason: 'other' }))).toBe('shape: its checkpoint has an unknown reason');
    expect(problem(envelope({ ...cp, nextHash: { ...SETTING, alg: 'md5' } }))).toBe('shape: its checkpoint has an invalid nextHash (unknown method or key ID)');
    expect(problem(envelope({ ...cp, nextHash: { ...SETTING, contentKeyId: 'a b' } }))).toMatch(/invalid nextHash/);
    expect(problem(envelope({ ...cp, nextHash: { ...SETTING, extra: 1 } }))).toMatch(/invalid nextHash/);
  });

  // 21A-10 (contracts draft §1.6; A-8): the writer record keeps `mode` ('enforce' or 'watch') and gains `enforcement`;
  // the shape check takes exactly the new keys or exactly the old ones, and refuses an inconsistent report.
  describe('21A-10: the writer record\'s mode and enforcement', () => {
    const z = zeroDigest('sha384');
    const V0 = { v: 0, kind: 'writer', seq: 1, ts: 1, writer: 1, writerId: 'w', generation: null, fingerprint: 'f', manifest: null, mode: 'enforce', mcpack: 'x', node: 'n', prev: z, hash: z };
    const V1 = { ...V0, enforcement: { checked: true, failed: [] as string[] } };
    const problem = (record: object): string => {
      const d = decodeRecord(Buffer.from(canonicalise(record, { undefinedMembers: 'omit' }), 'utf8'));
      return d.ok ? 'ok' : `${d.problem}: ${d.detail}`;
    };
    const INVALID = 'shape: a writer record has an invalid field';
    const watch = (failed: unknown, checked: unknown = true) => ({ ...V1, mode: 'watch', enforcement: { checked, failed } });
    const idOf = (length: number, char = 'a') => char.repeat(length);

    it('accepts exactly the new keys or exactly the old, and no other mix', () => {
      expect(problem(V1)).toBe('ok');
      expect(problem(V0)).toBe('ok');
      expect(problem({ ...V0, mode: 'watch' })).toBe('ok');
      expect(problem({ ...V1, extra: 1 })).toMatch(/a writer record has other keys/);
      const { mode: _mode, ...noMode } = V1;
      expect(problem(noMode)).toMatch(/a writer record has other keys/);
      // The report itself is closed: exactly `checked` and `failed`.
      expect(problem({ ...V1, enforcement: { checked: true } })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: { checked: true, failed: [], more: 1 } })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: [] })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: null })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: { checked: 'yes', failed: [] } })).toBe(INVALID);
      expect(problem(watch('root'))).toBe(INVALID);
    });

    it('refuses a mode that is not enforce or watch, old keys or new', () => {
      for (const mode of ['', 'm', 'Enforce', 'WATCH', 'enforce ', 1, null]) {
        expect(problem({ ...V1, mode })).toBe(INVALID);
        expect(problem({ ...V0, mode })).toBe(INVALID);
      }
    });

    it('bounds failed: 16 IDs pass, 17 do not; an ID of 64 bytes passes, 65 does not; upper case, empty, repeated and foreign characters are refused', () => {
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `${'a'.repeat(1 + Math.floor(i / 5))}${'b'.repeat(i % 5)}_c`);
      expect(new Set(ids(17)).size).toBe(17);
      expect(problem(watch(ids(16)))).toBe('ok');
      expect(problem(watch(ids(17)))).toBe(INVALID);
      expect(problem(watch([idOf(64)]))).toBe('ok');
      expect(problem(watch([idOf(65)]))).toBe(INVALID);
      expect(problem(watch([idOf(64, '_')]))).toBe('ok');
      for (const bad of ['Root', 'ROOT', '', 'root1', 'ro-ot', 'ro ot', 'ro\nt', 'rôot', 'root\n']) expect(problem(watch([bad]))).toBe(INVALID);
      expect(problem(watch(['root', 'root']))).toBe(INVALID);
      expect(problem(watch(['root', 'launcher', 'root']))).toBe(INVALID);
      expect(problem(watch([1]))).toBe(INVALID);
      expect(problem(watch(null))).toBe(INVALID);
      expect(problem(watch({ length: 0 }))).toBe(INVALID);
    });

    it('enforce needs checked: true and nothing failed; watch takes any consistent report, checked or not, failed or not', () => {
      expect(problem({ ...V1, enforcement: { checked: false, failed: [] } })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: { checked: true, failed: ['root'] } })).toBe(INVALID);
      expect(problem({ ...V1, enforcement: { checked: false, failed: ['root'] } })).toBe(INVALID);
      expect(problem(watch([], false))).toBe('ok');
      expect(problem(watch([], true))).toBe('ok');
      expect(problem(watch(['ancestor_user', 'launcher', 'declaration'], true))).toBe('ok');
      // An open set: an ID this version doesn't know is kept, not refused.
      expect(problem(watch(['a_check_from_a_later_version']))).toBe('ok');
    });
  });
});

/** The format's checksum (CRC-32, checksum.ts). */
function crcOf(bytes: Uint8Array): number {
  return batchChecksum(bytes);
}

// ── JR-2 ─────────────────────────────────────────────────────────────────────

describe('JR-2: a checksum mismatch makes the batch invalid; unknown flags are damage', () => {
  const batch = smallJournal(1).batches[1] as BuiltBatch;

  it('JR-2: a byte flipped in the header fails the header checksum; in the payload, the payload checksum', () => {
    expect(decodeHeader(batch.bytes).ok).toBe(true);
    for (const at of [4, 8, 12, 20, 24, 28, 36, 40, 43]) {
      expect(decodeHeader(flipByte(batch.bytes, at))).toEqual({ ok: false, problem: 'header_checksum' });
    }
    expect(decodeHeader(flipByte(batch.bytes, 0))).toEqual({ ok: false, problem: 'magic' });
    expect(decodeHeader(batch.bytes.subarray(0, 43))).toEqual({ ok: false, problem: 'short' });
    const h = decodeHeader(batch.bytes);
    if (!h.ok) throw new Error('header');
    for (const at of [HEADER_BYTES, HEADER_BYTES + 4, batch.length - 1]) {
      expect(decodePayload(h.header, flipByte(batch.bytes, at).subarray(HEADER_BYTES))).toEqual({ ok: false, problem: 'payload_checksum' });
    }
  });

  it('JR-2: unknown flags or format with a valid header checksum are refused, with the fields as written', () => {
    expect(decodeHeader(withHeader(batch.bytes, { flags: 2 }))).toEqual({
      ok: false,
      problem: 'flags',
      fields: { format: 3, flags: 2, writer: 1, firstSeq: batch.firstSeq, count: 4 },
    });
    expect(decodeHeader(withHeader(batch.bytes, { format: 4 }))).toMatchObject({ ok: false, problem: 'format', fields: { format: 4 } });
    expect(decodeHeader(withHeader(batch.bytes, { format: 0 }))).toMatchObject({ ok: false, problem: 'format', fields: { format: 0 } });
  });
});

// ── JR-3 ─────────────────────────────────────────────────────────────────────

describe('21A-02: journal format 3 is written, formats 1 to 3 are read (§4, A-26)', () => {
  it('every batch the code writes carries format 3, and nothing else in the header or framing changed', () => {
    expect(FORMAT_VERSION).toBe(3);
    expect([...READ_FORMATS]).toEqual([1, 2, 3]);
    const b = smallJournal(2);
    for (const batch of b.batches) {
      expect(formatOf(batch.bytes)).toBe(3);
      expect([...batch.bytes.subarray(0, 4)]).toEqual([...BATCH_MAGIC]);
      expect(decodeHeader(batch.bytes).ok).toBe(true);
    }
    // The same bytes, with format 1 in the header, decode to the same batch (both checksums cover the rest).
    const one = formatOneJournal(b.batches);
    const first = b.batches[1] as BuiltBatch;
    const as1 = one.subarray(first.offset, first.offset + first.length);
    expect(formatOf(as1)).toBe(1);
    expect(decodeHeader(as1).ok).toBe(true);
    expect(batchEqualAfterHeader(as1, first.bytes)).toBe(true);
  });

  it('formats 1 to 3 decode; 0 and anything above 3 are refused with the fields as written', () => {
    const batch = smallJournal(1).batches[1] as BuiltBatch;
    for (const format of [1, 2, 3]) expect(decodeHeader(withHeader(batch.bytes, { format })).ok).toBe(true);
    for (const format of [0, 4, 5, 65_535]) {
      expect(decodeHeader(withHeader(batch.bytes, { format }))).toMatchObject({ ok: false, problem: 'format', fields: { format } });
    }
  });
});

describe('format 3: only the carried list may be longer than 17,408 bytes, and only in a format 3 batch', () => {
  const digest = `sha384:${'a'.repeat(96)}` as const;
  const long = 'x'.repeat(MAX_FRAME_BYTES);
  const chained = { v: 0, seq: 1, prev: digest, hash: digest } as const;
  const text = '{"hash":"sha384:aa","key":"mcpack/carried","kind":"state",';
  const others: Record<string, unknown> = {
    'another state key': { ...chained, kind: 'state', key: 'usage/x', value: long },
    'a state key that starts like it': { ...chained, kind: 'state', key: 'mcpack/carried2', value: long },
    'a state value with its text': { ...chained, kind: 'state', key: 'k', value: `${text}${long}` },
    'an event': { ...chained, kind: 'event', event: { seq: 1, goal: `${text}${long}` } },
    'a writer record': { ...chained, kind: 'writer', writerId: long },
    'an evidence record': { v: 0, kind: 'evidence', record: { ...chained, key: 'mcpack/carried', goal: `${text}${long}` } },
  };
  const carried = { ...chained, kind: 'state', key: 'mcpack/carried', value: { v: 0, items: { [long]: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } } } };
  /** What a reader of `format` says of a batch that holds this one frame, its checksum right. */
  const read = (frame: Uint8Array, format: number) => {
    const payload = Buffer.concat([Buffer.alloc(4), frame]);
    payload.writeUInt32LE(frame.length, 0);
    return decodePayload({ format, writer: 1, firstSeq: 1, count: 1, payloadBytes: payload.length, time: T0, payloadCrc: crcOf(payload), headerCrc: 0 }, payload);
  };

  it('every other record that long is an error when written and damage when read, whatever text it holds', () => {
    for (const [what, record] of Object.entries(others)) {
      const frame = Buffer.from(canonicalise(record, { undefinedMembers: 'omit' }), 'utf8');
      expect(() => encodeRecord(record as JournalRecord), what).toThrow(/the limit is 17408/);
      expect(() => encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [frame] }), what).toThrow(/the limit is 17408/);
      for (const format of READ_FORMATS) expect(read(frame, format), what).toEqual({ ok: false, problem: 'framing' });
    }
  });

  it('the list is written and read in format 3, and is damage in formats 1 and 2', () => {
    const frame = encodeRecord(carried as unknown as JournalRecord);
    expect(frame.length).toBeGreaterThan(MAX_FRAME_BYTES);
    expect(encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [frame] }).length).toBe(HEADER_BYTES + 4 + frame.length);
    expect([1, 2, 3].map((format) => read(frame, format).ok)).toEqual([false, false, true]);
  });
});

/** Whether two batches' bytes are equal after the header's format and header checksum (bytes 4–5 and 40–43). */
function batchEqualAfterHeader(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if ((i >= 4 && i < 6) || (i >= 40 && i < 44)) continue;
    if (a[i] !== b[i]) return false;
  }
  return true;
}

describe('JR-3: §2.4 hash input [PUBLIC, STABLE]', () => {
  // Fixed vectors: canonical text written out by hand, digests computed once with node:crypto alone
  // (not this module) and pinned here, so neither the recipe nor the canonicaliser can drift silently.
  const Z384 = `sha384:${'0'.repeat(96)}`;
  const Z256 = `sha256:${'0'.repeat(64)}`;
  const V = {
    v1BD: 'sha384:4a242bafa5028398984312a572930c61f4e76a2595538c4b5db0a2b348c2b7e2259b218a31417061a16a908a21d6cb66',
    v1H: 'sha384:5a6fcd01c0b31f4c6f21d0cbf805ffdc5ccbcb34ff2d9fb2cb3e52ec53dd341c7d43a3ea1cb95be1e5f65ab1637898ca',
    v2BD: 'sha384:a168cda40162d13675e7b2d15564f4b61f1e02de9095398652dfebea2bbc19dd3a54ab8d6705af37f7409c7f2f7c2f02',
    v2H: 'sha384:c1e6954e7fbabe8ffdbded257889236d18654557bf0f5bdaca91e2c07fc28a4e3d2616aebcad77029f0cfaa5bc61ba55',
    v3BD: 'sha384:ca9a50469eca47b693bdaa6138aef34fc9987973b1b1ffde4f0fba605b9a1846cd611514f5d8e1363d3f6121ba70c28f',
    v3H: 'sha384:af547aa5cca4eba0723af2a9f1a952195ff10dd6941ee71818e423e7aa7f6a38bc0b8958f98ee00cae2e85fa6a387637',
    v4BD: 'sha384:e1db207e910bad4b8013c0dd52db5c14db4d36a9008eea79e8c3aecc03956e659edf1ea44ba559f979c7a6243aa239cf',
    v4H: 'sha384:f7b31093b2b74832df00a4367e5f6687ff71950f6264ae2f44e9d14c2b524765e08e799cea0a45d9f5c226d608129fdb',
    v5BD: 'sha256:2a06cd120cd70a452f1524e13e4589db5b036204a191d5ea094b2fbd930b2247',
    v5H: 'sha256:568df32f4712975e9e9fdec5035ac81ba87ed3e351eb8f383853fd1a2bc8b459',
  } as const;
  const P = POLICY_HASH;

  const v1 = {
    v: 0, kind: 'evidence',
    record: { v: 0, ts: T0, phase: 'checkpoint', decisionId: 'cp_first', policyHash: P, reason: 'first', nextHash: SETTING, seq: 1, prev: Z384, evidenceSeq: 1, evidencePrev: Z384, hash: V.v1H },
  } as unknown as JournalRecord;
  const v2 = {
    v: 0, kind: 'state', seq: 2, key: `usage/hmac-sha384:c1:${'7e'.repeat(48)}`, value: { window: '2026-12-09', used: 4000 }, prev: V.v1H, hash: V.v2H,
  } as unknown as JournalRecord;
  const v3 = {
    v: 0, kind: 'evidence',
    record: {
      v: 0, seq: 3, ts: T0 + 1000, phase: 'authorized', decisionId: 'dec_v3', policyHash: P,
      principalKey: `hmac-sha384:p1:${'c3'.repeat(48)}`, role: 'support-agent', tool: 'refund_payment',
      argHash: `hmac-sha384:c1:${'a1'.repeat(48)}`, outcome: 'allow', rulesFired: [], planId: null, holdId: null,
      facts: { memo: { truncated: true, hash: `hmac-sha384:c1:${'b2'.repeat(48)}`, bytes: 2048 }, amount: 4200 },
      upstream: 'payments', prev: V.v2H, evidenceSeq: 2, evidencePrev: V.v1H, hash: V.v3H,
    },
  } as unknown as JournalRecord;
  const v4 = {
    v: 0, kind: 'event', seq: 4,
    event: { v: 0, eventId: 'evt_v4', type: 'hold.created', holdId: 'hold_v4', kind: 'call', status: 'pending', approverRole: 'finance-lead', seq: 4, at: T0 + 2000 },
    prev: V.v3H, hash: V.v4H,
  } as unknown as JournalRecord;
  const v5 = {
    v: 0, kind: 'evidence',
    record: { v: 0, ts: T0, phase: 'checkpoint', decisionId: 'cp_first', policyHash: P, reason: 'first', nextHash: S256, seq: 1, prev: Z256, evidenceSeq: 1, evidencePrev: Z256, hash: V.v5H },
  } as unknown as JournalRecord;

  it('JR-3: the body, its digest, the hash input and the hash of each vector are exactly as pinned', () => {
    const cases: [JournalRecord, 'sha256' | 'sha384', string, string, string, string][] = [
      [v1, 'sha384',
        `{"decisionId":"cp_first","nextHash":{"alg":"sha384","contentKeyId":"c1","principalKeyId":"p1"},"phase":"checkpoint","policyHash":"${P}","reason":"first","ts":1765270000000,"v":0}`,
        V.v1BD, `["mcpack-journal",1,"evidence",1,"${Z384}",1,"${Z384}","${V.v1BD}"]`, V.v1H],
      [v2, 'sha384',
        `{"key":"usage/hmac-sha384:c1:${'7e'.repeat(48)}","kind":"state","v":0,"value":{"used":4000,"window":"2026-12-09"}}`,
        V.v2BD, `["mcpack-journal",1,"state",2,"${V.v1H}",null,null,"${V.v2BD}"]`, V.v2H],
      [v3, 'sha384',
        `{"argHash":"hmac-sha384:c1:${'a1'.repeat(48)}","decisionId":"dec_v3","facts":{"amount":4200,"memo":{"bytes":2048,"hash":"hmac-sha384:c1:${'b2'.repeat(48)}","truncated":true}},"holdId":null,"outcome":"allow","phase":"authorized","planId":null,"policyHash":"${P}","principalKey":"hmac-sha384:p1:${'c3'.repeat(48)}","role":"support-agent","rulesFired":[],"tool":"refund_payment","ts":1765270001000,"upstream":"payments","v":0}`,
        V.v3BD, `["mcpack-journal",1,"evidence",3,"${V.v2H}",2,"${V.v1H}","${V.v3BD}"]`, V.v3H],
      [v4, 'sha384',
        `{"event":{"approverRole":"finance-lead","at":1765270002000,"eventId":"evt_v4","holdId":"hold_v4","kind":"call","seq":4,"status":"pending","type":"hold.created","v":0},"kind":"event","v":0}`,
        V.v4BD, `["mcpack-journal",1,"event",4,"${V.v3H}",null,null,"${V.v4BD}"]`, V.v4H],
      [v5, 'sha256',
        `{"decisionId":"cp_first","nextHash":{"alg":"sha256","contentKeyId":"c1","principalKeyId":"p1"},"phase":"checkpoint","policyHash":"${P}","reason":"first","ts":1765270000000,"v":0}`,
        V.v5BD, `["mcpack-journal",1,"evidence",1,"${Z256}",1,"${Z256}","${V.v5BD}"]`, V.v5H],
    ];
    for (const [record, alg, body, bodyDigest, input, hash] of cases) {
      expect(canonicalise(recordBody(record), { undefinedMembers: 'omit' })).toBe(body);
      expect(`${alg}:${createHash(alg).update(body).digest('hex')}`).toBe(bodyDigest);
      expect(bodyDigestOf(record, alg)).toBe(bodyDigest);
      const l = record.kind === 'evidence' ? record.record : { ...record, evidenceSeq: null, evidencePrev: null };
      expect(hashInput(record.kind, l.seq, l.prev, l.evidenceSeq, l.evidencePrev, bodyDigest as Digest)).toBe(input);
      expect(`${alg}:${createHash(alg).update(input).digest('hex')}`).toBe(hash);
      expect(recordHash(record, alg)).toBe(hash);
    }
    // The vectors are a valid journal, in two batches.
    const b1 = encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [v1, v2, v3].map(encodeRecord) });
    const b2 = encodeBatch({ writer: 1, firstSeq: 4, time: T0 + 1, frames: [v4].map(encodeRecord) });
    expect(verifyBytes(Buffer.concat([b1, b2])).problem).toBeNull();
    expect(verifyBytes(encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [encodeRecord(v5)] })).problem).toBeNull();
  });

  it('JR-3: the production writer path reproduces the vectors', () => {
    const b = new JournalBuilder();
    const batch = b.add([
      firstCheckpoint(SETTING, T0),
      stateRecord(`usage/hmac-sha384:c1:${'7e'.repeat(48)}`, { used: 4000, window: '2026-12-09' }),
      { kind: 'evidence', record: Object.fromEntries(Object.entries(evidenceOf(v3)).filter(([k]) => !['seq', 'prev', 'evidenceSeq', 'evidencePrev', 'hash'].includes(k))) as never },
      { kind: 'event', event: { v: 0, eventId: 'evt_v4', type: 'hold.created', holdId: 'hold_v4', kind: 'call', status: 'pending', approverRole: 'finance-lead', at: T0 + 2000 } },
    ]);
    expect(batch.records).toEqual([v1, v2, v3, v4]);
  });

  it('JR-3: changing any field of the body, a tag, prev or evidencePrev changes the hash', () => {
    const r = evidenceOf(v3);
    const base = recordHash(v3, 'sha384');
    const variants: Record<string, unknown>[] = [];
    for (const key of Object.keys(r)) {
      if (key === 'hash') continue;
      const value = r[key];
      const changed = typeof value === 'number' ? value + 1 : typeof value === 'string' ? `${value}x` : value === null ? 'x' : Array.isArray(value) ? ['x'] : { ...(value as object), x: 1 };
      variants.push({ ...r, [key]: changed });
    }
    variants.push({ ...r, principalKey: `hmac-sha384:p2:${'c3'.repeat(48)}` }); // a key ID swapped
    variants.push({ ...r, argHash: `hmac-sha512:c1:${'a1'.repeat(64)}` }); // a method relabelled
    variants.push({ ...r, prev: `sha384:${'1'.repeat(96)}` });
    variants.push({ ...r, evidencePrev: `sha384:${'1'.repeat(96)}` });
    variants.push({ ...r, facts: { ...(r['facts'] as object), amount: 4201 } }); // nested
    for (const variant of variants) {
      expect(recordHash({ v: 0, kind: 'evidence', record: variant } as unknown as JournalRecord, 'sha384')).not.toBe(base);
    }
    // The kind is in the hash input too, so a body can't move to another kind.
    expect(digestOf('sha384', hashInput('state', 3, V.v2H as Digest, 2, V.v1H as Digest, V.v3BD as Digest))).not.toBe(base);
    // State records: key, value and the envelope's v.
    const s = v2 as StateRecord;
    for (const variant of [{ ...s, key: `${s.key}x` }, { ...s, value: null }, { ...s, prev: Z384 }]) {
      expect(recordHash(variant as JournalRecord, 'sha384')).not.toBe(V.v2H);
    }
    // And the verifier sees it: a forged field with the old hash fails at that seq.
    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    const target = b.add([callRecord(SETTING, 'dec_1'), callRecord(SETTING, 'dec_2')]);
    const bad = spliceBatch(b.bytes(), target, forged(target, 1, (x) => ({ ...x, record: { ...(x['record'] as object), role: 'admin' } })));
    expect(verifyBytes(bad).problem).toEqual({ kind: 'hash', seq: 3, detail: "fails chain verification at seq 3 (its hash isn't the hash of its contents under sha384)" });
  });
});

// ── JR-4 ─────────────────────────────────────────────────────────────────────

describe('JR-4: the method for each seq is computed from the checkpoint history', () => {
  /** A sha256 deployment that switches to sha384 with new keys in batch 3. */
  function switched(): { b: JournalBuilder; sw: BuiltBatch; after: BuiltBatch } {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(S256), callRecord(S256, 'dec_1')]);
    const sw = b.add([callRecord(S256, 'dec_2'), switchCheckpoint(S384_2)]);
    const after = b.add([callRecord(S384_2, 'dec_3'), stateRecord('usage/a', 1)]);
    return { b, sw, after };
  }

  it('JR-4: a switch announced by a checkpoint moves the method from the next record on', () => {
    const { b, sw, after } = switched();
    const cp = evidenceOf(sw.records[1] as JournalRecord);
    expect(cp.hash).toMatch(/^sha256:[0-9a-f]{64}$/); // the announcement is hashed under the old method
    const next = evidenceOf(after.records[0] as JournalRecord);
    expect(next.prev).toBe(cp.hash); // its prev still carries the old tag
    expect(next.evidencePrev).toBe(cp.hash);
    expect(next.hash).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect((after.records[1] as StateRecord).hash).toMatch(/^sha384:/);
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain.history).toEqual([
      { fromSeq: 1, setting: S256, reason: 'first' },
      { fromSeq: 5, setting: S384_2, reason: 'switch' },
    ]);
    expect(chain.setting).toEqual(S384_2);
    expect(chain).toMatchObject({ headSeq: 6, evidenceSeq: 5, batches: 3, records: 6, maxWriter: 1, lastTime: T0 + 2000, maxTime: T0 + 2000 });
    expect(chain.evidenceHead).toBe(evidenceOf(after.records[0] as JournalRecord).hash);
  });

  it('JR-4: an evidence record out of place in the evidence chain is refused, even with its hash recomputed', () => {
    const { b, after } = switched();
    const bytes = b.bytes();
    const r = after.records[0] as JournalRecord;
    const redo = (change: Record<string, unknown>) => {
      const e = rehash({ ...r, record: { ...evidenceOf(r), ...change } } as JournalRecord, 'sha384');
      const s = rehash({ ...(after.records[1] as StateRecord), prev: linksHash(e) }, 'sha384');
      return verifyBytes(spliceBatch(bytes, after, reframe(after, framesOf([e, s])))).problem;
    };
    expect(redo({ evidenceSeq: 6 })).toEqual({ kind: 'evidence_seq', seq: 5, detail: 'breaks the evidence chain at seq 5 (evidenceSeq 6, expected 5)' });
    expect(redo({ evidencePrev: digestTag('sha256') })).toEqual({ kind: 'evidence_fork', seq: 5, detail: "breaks the evidence chain at seq 5 (its evidencePrev isn't the hash of evidence record 4)" });
    expect(parseDigest(1)).toBeNull();
    expect(parseDigest(`sha384:${'A'.repeat(96)}`)).toBeNull();
    expect(parseKeyedDigest(1)).toBeNull();
    expect(parseKeyedDigest('hmac-sha384:k1')).toBeNull();
    expect(parseKeyedDigest(`hmac-sha384:k1:${'a'.repeat(64)}`)).toBeNull();
    expect(parseKeyedDigest(keyedTag('sha512', 'k_1-x'))).toEqual({ alg: 'sha512', keyId: 'k_1-x', hex: '7e'.repeat(64) });
  });

  it('JR-4: a record after the switch hashed under the old method, or carrying a verify-only tag, is rejected', () => {
    const { b, after } = switched();
    const bytes = b.bytes();
    // The old method for the hash.
    const oldHash = spliceBatch(bytes, after, reframe(after, framesOf([rehash(after.records[0] as JournalRecord, 'sha256'), after.records[1] as JournalRecord])));
    expect(verifyBytes(oldHash).problem).toMatchObject({ kind: 'hash', seq: 5 });
    // A verify-only tag (the retired principal key, the old method), hash recomputed so only the tag is wrong.
    for (const [field, value] of [['principalKey', keyedTag('sha384', 'p1')], ['argHash', keyedTag('sha256', 'c2')], ['argHash', keyedTag('sha384', 'c1')]] as const) {
      const r = after.records[0] as JournalRecord;
      const retagged = rehash({ ...r, record: { ...evidenceOf(r), [field]: value } } as JournalRecord, 'sha384');
      const bad = spliceBatch(bytes, after, reframe(after, framesOf([retagged, rehash({ ...(after.records[1] as StateRecord), prev: linksHash(retagged) }, 'sha384')])));
      expect(verifyBytes(bad).problem).toEqual({ kind: 'tag', seq: 5, detail: `has a hash tag at seq 5 (${field}) that the hash setting for its seq doesn't allow` });
    }
    // The writer refuses to produce one.
    const writer = switched().b;
    expect(() => writer.add([callRecord(SETTING, 'dec_old')])).toThrow(JournalChainError);
    expect(() => writer.add([callRecord(SETTING, 'dec_old')])).toThrow(/has a hash tag at seq 7 \(principalKey\)/);
  });

  it('JR-4: an unknown method is rejected, in a tag and in nextHash', () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    // In a required field, an unknown method is a shape problem; in a field only the tag check reads, a tag problem.
    expect(() => b.add([callRecord(SETTING, 'd', { extra: { argHash: `hmac-sha1:c1:${'a'.repeat(40)}` } })])).toThrow(/its caller record has an invalid argHash; it must be a keyed digest, or null/);
    const approval = { approverKey: keyedTag('sha384', 'p1'), statementDigest: digestTag('sha384'), actionDigest: `sha1:${'a'.repeat(40)}` };
    expect(() => b.add([callRecord(SETTING, 'd', { extra: { approval } })])).toThrow(/\(approval\.actionDigest\)/);
    expect(() => b.add([callRecord(SETTING, 'd', { extra: { policyHash: `md5:${'a'.repeat(32)}` } })])).toThrow(/has an invalid policyHash; §7 fixes it as sha384:/);
    expect(() => b.add([switchCheckpoint({ ...SETTING, alg: 'sha3' as never })])).toThrow(/invalid nextHash \(unknown method or key ID\)/);
    expect(parseDigest(`sha1:${'a'.repeat(40)}`)).toBeNull();
    expect(parseKeyedDigest(`hmac-md5:k:${'a'.repeat(32)}`)).toBeNull();
    expect(tagFits({ field: 'x', value: 'sha384:zz', purpose: 'digest' }, SETTING)).toBe(false);
  });

  it('JR-4: a weaker nextHash, or a retired key ID made active again, is rejected', () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(SETTING)]);
    expect(() => b.add([switchCheckpoint({ ...SETTING, alg: 'sha256' })])).toThrow(/switches to a weaker hash method at seq 2 \(sha384 to sha256\)/);
    b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c2', principalKeyId: 'p2' })]);
    expect(() => b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c1', principalKeyId: 'p2' })])).toThrow(/reuses the retired content key ID "c1" at seq 3/);
    expect(() => b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c2', principalKeyId: 'p1' })])).toThrow(/reuses the retired principal key ID "p1" at seq 3/);
    b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c3', principalKeyId: 'p2' })]); // a new key, same method: fine
    expect(b.chain.setting).toEqual({ alg: 'sha512', contentKeyId: 'c3', principalKeyId: 'p2' });
    // Read back: the same rules hold for a forged batch.
    const bytes = b.bytes();
    const last = b.batches[2] as BuiltBatch;
    const weaker = rehash({ ...(last.records[0] as JournalRecord), record: { ...evidenceOf(last.records[0] as JournalRecord), nextHash: { ...SETTING, alg: 'sha256' } } } as unknown as JournalRecord, 'sha512');
    expect(verifyBytes(spliceBatch(bytes, last, reframe(last, framesOf([weaker])))).problem).toMatchObject({ kind: 'weaker_method', seq: 3 });
    const reuse = rehash({ ...(last.records[0] as JournalRecord), record: { ...evidenceOf(last.records[0] as JournalRecord), nextHash: { ...SETTING, alg: 'sha512' } } } as unknown as JournalRecord, 'sha512');
    expect(verifyBytes(spliceBatch(bytes, last, reframe(last, framesOf([reuse])))).problem).toMatchObject({ kind: 'retired_key', seq: 3 });
    // A principal-key switch alone keeps the content key.
    b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c3', principalKeyId: 'p3' })]);
    expect(() => b.add([switchCheckpoint({ alg: 'sha512', contentKeyId: 'c3', principalKeyId: 'p2' })])).toThrow(/retired principal key ID "p2"/);
  });

  it("JR-4: the first record's all-zero prev is accepted only at seq 1", () => {
    // seq 1 with a non-zero prev.
    const good = new JournalBuilder();
    const first = good.add([firstCheckpoint()]);
    const r = first.records[0] as JournalRecord;
    const nonZero = rehash({ ...r, record: { ...evidenceOf(r), prev: digestTag('sha384') } } as JournalRecord, 'sha384');
    expect(verifyBytes(reframe(first, framesOf([nonZero]))).problem).toMatchObject({ kind: 'first_prev', seq: 1 });
    // A restatement at seq 100 with an all-zero prev.
    const start = { seq: 100, prev: zeroDigest('sha384'), evidenceSeq: 40, evidencePrev: digestTag('sha384') };
    expect(() => new JournalBuilder().add([restatement()], { start })).toThrow(/has an all-zero prev at seq 100, which only seq 1 may have/);
    // A record in the middle of the file with an all-zero prev is a fork.
    const b = smallJournal(2);
    const mid = b.batches[1] as BuiltBatch;
    const zeroed = rehash({ ...(mid.records[0] as StateRecord), prev: zeroDigest('sha384') }, 'sha384');
    expect(verifyBytes(spliceBatch(b.bytes(), mid, reframe(mid, framesOf([zeroed, ...mid.records.slice(1)])))).problem).toMatchObject({ kind: 'fork', seq: 3 });
  });

  it('JR-4: a file must start with the right checkpoint, and later checkpoints can only announce a switch', () => {
    expect(() => new JournalBuilder().add([stateRecord('k', 1)])).toThrow(/doesn't start with a checkpoint record at seq 1/);
    expect(() => new JournalBuilder().add([switchCheckpoint(SETTING)])).toThrow(/starts with a checkpoint at seq 1 that isn't the deployment's first/);
    expect(() => new JournalBuilder().add([firstCheckpoint()], { start: { seq: 9, prev: digestTag('sha384'), evidenceSeq: 3, evidencePrev: digestTag('sha384', 'e1') } })).toThrow(/starts the file at seq 9 with a checkpoint that isn't a restatement/);
    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    expect(() => b.add([firstCheckpoint()])).toThrow(/has a first checkpoint at seq 2, where only a switch may appear/);
    expect(() => b.add([restatement()])).toThrow(/has a restatement checkpoint at seq 2/);
    // The first evidence record of a deployment is evidenceSeq 1 with an all-zero evidencePrev.
    const r = (b.batches[0] as BuiltBatch).records[0] as JournalRecord;
    const wrong = rehash({ ...r, record: { ...evidenceOf(r), evidenceSeq: 2 } } as JournalRecord, 'sha384');
    expect(verifyBytes(reframe(b.batches[0] as BuiltBatch, framesOf([wrong]))).problem).toMatchObject({ kind: 'evidence_seq', seq: 1 });
  });

  it('JR-4: a compaction snapshot starts its file with a restatement that links to the replaced head', () => {
    const start = { seq: 100, prev: digestTag('sha256', 'aa'), evidenceSeq: 40, evidencePrev: digestTag('sha256', 'bb') };
    const b = new JournalBuilder();
    const snap = b.add([restatement(SETTING), stateRecord('usage/a', 1)], { start });
    b.add([callRecord(SETTING, 'dec_after')]);
    expect(evidenceOf(snap.records[0] as JournalRecord)).toMatchObject({ seq: 100, prev: start.prev, evidenceSeq: 40, evidencePrev: start.evidencePrev });
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain).toMatchObject({ headSeq: 102, evidenceSeq: 41 });
    expect(chain.history).toEqual([{ fromSeq: 100, setting: SETTING, reason: 'restatement' }]);
    // Its evidence chain can't restart: evidenceSeq 1, or an all-zero evidencePrev, is refused.
    expect(() => new JournalBuilder().add([restatement()], { start: { ...start, evidenceSeq: 1 } })).toThrow(/impossible evidenceSeq or an all-zero evidencePrev/);
    expect(() => new JournalBuilder().add([restatement()], { start: { ...start, evidencePrev: zeroDigest('sha384') } })).toThrow(/impossible evidenceSeq/);
  });

  it('JR-4: dead letters on the carried list keep their old tags; nothing else may (RT-16)', () => {
    // The store's tag source: a hold record's contentHash, carried by hold ID.
    const stateTags: StateTagSource = (key, value) =>
      key.startsWith('hold/') ? { tags: [{ field: 'contentHash', value: (value as { contentHash: unknown }).contentHash, purpose: 'content' }], carriedId: key.slice(5) } : null;
    const S1: HashSetting = SETTING;
    const S2: HashSetting = { alg: 'sha384', contentKeyId: 'c2', principalKeyId: 'p1' };
    const hold = (id: string, setting: HashSetting) => stateRecord(`hold/${id}`, { status: 'uncertain', contentHash: keyedTag(setting.alg, setting.contentKeyId, 'cc') });
    const build = () => {
      const b = new JournalBuilder({ chainOptions: { stateTags } });
      b.add([firstCheckpoint(S1), hold('h1', S1), hold('h2', S1)]);
      // The switch batch: the carried list (under the setting still active), then the announcement.
      b.add([stateRecord(CARRIED_KEY, { v: 0, items: { h1: S1 } }), switchCheckpoint(S2)]);
      return b;
    };
    const b = build();
    b.add([hold('h1', S1)]); // a settled dead letter: old tag, listed
    b.add([hold('h3', S2)]); // a new hold under the new key
    expect(verifyBytes(b.bytes(), JournalChain.empty({ stateTags })).problem).toBeNull();
    expect(b.chain.carried.get('h1')).toEqual(S1);
    // A hold not on the list with an old tag, a new hold with an old tag, or a listing made after the switch: refused.
    expect(() => build().add([hold('h2', S1)])).toThrow(/has a hash tag at seq 6 \(contentHash\)/);
    expect(() => build().add([hold('h9', S1)])).toThrow(/\(contentHash\)/);
    expect(() => build().add([stateRecord(CARRIED_KEY, { v: 0, items: { h1: S1, h2: S1 } }), hold('h2', S1)])).toThrow(/lists a carried item at seq 6 under a hash setting that isn't active there/);
    // Without a tag source, state values aren't scanned at all.
    const plain = new JournalBuilder();
    plain.add([firstCheckpoint(S1), hold('h1', S1), switchCheckpoint(S2)]);
    expect(() => plain.add([hold('h2', S1)])).not.toThrow();
    // Read back with the tag source, the same journal is refused, with or without a carried ID to look up.
    expect(verifyBytes(plain.bytes(), JournalChain.empty({ stateTags })).problem).toMatchObject({ kind: 'tag', seq: 4 });
    const noCarry: StateTagSource = (key, value) => (key.startsWith('hold/') ? { tags: [{ field: 'contentHash', value: (value as { contentHash: unknown }).contentHash, purpose: 'content' }] } : null);
    expect(verifyBytes(plain.bytes(), JournalChain.empty({ stateTags: noCarry })).problem).toMatchObject({ kind: 'tag', seq: 4 });
    // The list can be emptied, and an invalid list is refused.
    const c = build();
    c.add([stateRecord(CARRIED_KEY, null)]);
    expect(c.chain.carried.size).toBe(0);
    for (const bad of [{ v: 1, items: {} }, { v: 0 }, { v: 0, items: { h1: { alg: 'md5' } } }, { v: 0, items: {}, more: 1 }, []]) {
      expect(() => build().add([stateRecord(CARRIED_KEY, bad)])).toThrow(/has an invalid carried list at seq 6/);
    }
    // A snapshot's first batch may restate older settings, never stronger ones.
    const start = { seq: 50, prev: digestTag('sha384'), evidenceSeq: 20, evidencePrev: digestTag('sha384', 'ee') };
    const snap = new JournalBuilder({ chainOptions: { stateTags } });
    snap.add([restatement(S2), stateRecord(CARRIED_KEY, { v: 0, items: { h1: S1 } }), hold('h1', S1)], { start });
    expect(() => snap.add([stateRecord(CARRIED_KEY, { v: 0, items: { h1: S1, h7: S1 } })])).toThrow(/lists a carried item/);
    const stronger = { alg: 'sha512' as const, contentKeyId: 'c9', principalKeyId: 'p9' };
    expect(() => new JournalBuilder({ chainOptions: { stateTags } }).add([restatement(S2), stateRecord(CARRIED_KEY, { v: 0, items: { h1: stronger } })], { start })).toThrow(/lists a carried item/);
  });

  it('JR-4: policyHash need only be well formed (§7 fixes it as SHA-384), and every evidence tag field is checked', () => {
    const S512: HashSetting = { alg: 'sha512', contentKeyId: 'c1', principalKeyId: 'p1' };
    const b = new JournalBuilder();
    b.add([firstCheckpoint(S512), callRecord(S512, 'dec_1')]);
    expect(evidenceOf((b.batches[0] as BuiltBatch).records[1] as JournalRecord)['policyHash']).toBe(POLICY_HASH);
    // Any other form is refused by the shape check: another method, Phase 18's base64url, upper case.
    for (const policyHash of [digestTag('sha512'), `sha384:${'S0'.repeat(32)}`, `sha384:${'AB'.repeat(48)}`, 7]) {
      expect(() => b.add([callRecord(S512, 'dec_p', { extra: { policyHash } })])).toThrow('(its evidence record has an invalid policyHash; §7 fixes it as sha384: and 96 lowercase hex digits)');
    }
    // The tag check requires it too, on its own (a record that skipped the shape check).
    expect(evidenceTagMismatch({ principalKey: keyedTag('sha384', 'p1') }, SETTING)).toBe('policyHash');
    expect(evidenceTagMismatch({ policyHash: POLICY_HASH, principalKey: keyedTag('sha384', 'p1') }, SETTING)).toBeNull();
    const tags = evidenceTags({
      principalKey: 'p', argHash: null, tool: 't', toolBytes: 300, facts: { a: 1, b: { truncated: true, hash: 'f' }, c: null },
      approval: { approverKey: 'a', statementDigest: 's', actionDigest: 'x' },
    });
    expect(tags.map((t) => `${t.field}:${t.purpose}`)).toEqual([
      'principalKey:principal', 'tool:content', 'facts:content',
      'approval.approverKey:principal', 'approval.statementDigest:digest', 'approval.actionDigest:digest',
    ]);
    const ok = { principalKey: keyedTag('sha384', 'p1'), tool: keyedTag('sha384', 'c1'), toolBytes: 300, facts: { b: { truncated: true, hash: keyedTag('sha384', 'c1'), bytes: 9 } }, approval: { approverKey: keyedTag('sha384', 'p1'), statementDigest: digestTag('sha384'), actionDigest: digestTag('sha384') } };
    const c = new JournalBuilder();
    c.add([firstCheckpoint()]);
    expect(() => c.add([callRecord(SETTING, 'dec_ok', { extra: ok })])).not.toThrow();
    for (const [extra, field] of [
      [{ tool: keyedTag('sha384', 'c2'), toolBytes: 300 }, 'tool'], // a hashed name under another content key
      [{ facts: { b: { truncated: true, hash: keyedTag('sha384', 'c2'), bytes: 9 } } }, 'facts'],
      [{ approval: { ...ok.approval, approverKey: keyedTag('sha384', 'c1') } }, 'approval.approverKey'],
      [{ approval: { ...ok.approval, actionDigest: digestTag('sha256') } }, 'approval.actionDigest'],
    ] as const) {
      expect(() => c.add([callRecord(SETTING, 'dec_bad', { extra })])).toThrow(`(${field})`);
    }
  });
});

describe('JR-4 (21A-23, MT-6): `meta` tags', () => {
  it('evidenceTags reads meta.hash and each redacted tag under the content key, nothing from values; a tag under another key, or a redacted entry that is not a tag, is refused', () => {
    const tags = evidenceTags({
      principalKey: 'p', argHash: null, tool: 't', facts: null,
      meta: { received: ['a', 'b', 'c'], dropped: 0, hash: 'h', values: { a: 'looks like a tag' }, redacted: { c: { truncated: true, hash: 'r2' }, b: { truncated: true, hash: 'r1' } } },
    });
    expect(tags.map((t) => `${t.field}:${t.purpose}:${String(t.value)}`)).toEqual([
      'principalKey:principal:p', 'meta.hash:content:h', 'meta.redacted:content:r1', 'meta.redacted:content:r2',
    ]);
    // A null hash (nothing forwarded) is no tag.
    expect(evidenceTags({ principalKey: 'p', meta: { received: [], dropped: 2, hash: null } }).map((t) => t.field)).toEqual(['principalKey']);

    const ok = { meta: { received: ['a', 'b'], dropped: 0, hash: keyedTag('sha384', 'c1'), values: { a: keyedTag('sha384', 'c2') }, redacted: { b: { truncated: true, hash: keyedTag('sha384', 'c1'), bytes: 9 } } } };
    const c = new JournalBuilder();
    c.add([firstCheckpoint()]);
    expect(() => c.add([callRecord(SETTING, 'dec_meta_ok', { extra: ok })])).not.toThrow();
    for (const [meta, field] of [
      [{ ...ok.meta, hash: keyedTag('sha384', 'c2') }, 'meta.hash'],
      [{ ...ok.meta, hash: keyedTag('sha384', 'p1') }, 'meta.hash'],
      [{ ...ok.meta, redacted: { b: { truncated: true, hash: keyedTag('sha384', 'c2'), bytes: 9 } } }, 'meta.redacted'],
      [{ ...ok.meta, redacted: { b: 'not a tag' } }, 'meta.redacted'],
    ] as const) {
      expect(() => c.add([callRecord(SETTING, 'dec_meta_bad', { extra: { meta } })])).toThrow(`(${field})`);
    }
  });
});

function linksHash(record: JournalRecord): Digest {
  return record.kind === 'evidence' ? record.record.hash : record.hash;
}

// ── JR-5 ─────────────────────────────────────────────────────────────────────

describe('JR-5: RFC 8785 (JCS) examples canonicalise exactly', () => {
  it('JR-5: §3.2.2–§3.2.4: the sample object, its text and its UTF-8 bytes', () => {
    // §3.2.2's input, as the RFC prints it.
    const input = String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50,
                  2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`;
    const out = canonicalise(JSON.parse(input), { undefinedMembers: 'omit' });
    // §3.2.3's result (line wrap removed).
    expect(out).toBe(String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`);
    // §3.2.4's bytes.
    const hex = `7b 22 6c 69 74 65 72 61 6c 73 22 3a 5b 6e 75 6c 6c 2c 74 72
      75 65 2c 66 61 6c 73 65 5d 2c 22 6e 75 6d 62 65 72 73 22 3a
      5b 33 33 33 33 33 33 33 33 33 2e 33 33 33 33 33 33 33 2c 31
      65 2b 33 30 2c 34 2e 35 2c 30 2e 30 30 32 2c 31 65 2d 32 37
      5d 2c 22 73 74 72 69 6e 67 22 3a 22 e2 82 ac 24 5c 75 30 30
      30 66 5c 6e 41 27 42 5c 22 5c 5c 5c 5c 5c 22 2f 22 7d`;
    expect(Buffer.from(out, 'utf8').toString('hex')).toBe(hex.replace(/\s+/g, ''));
  });

  it('JR-5: §3.2.3: property names sort by UTF-16 code unit', () => {
    const input = String.raw`{
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis"
    }`;
    // Values in the order the canonical text holds them (a parsed object would put "1" first).
    const out = [...canonicalise(JSON.parse(input), { undefinedMembers: 'omit' }).matchAll(/:"([^"]*)"/g)].map((m) => m[1]);
    expect(out).toEqual([
      'Carriage Return',
      'One',
      'Control',
      'Latin Small Letter O With Diaeresis',
      'Euro Sign',
      'Emoji: Grinning Face',
      'Hebrew Letter Dalet With Dagesh',
    ]);
    expect(canonicalise({ ab: 1, a: 2, '': 3, aa: 4 }, { undefinedMembers: 'omit' })).toBe('{"":3,"a":2,"aa":4,"ab":1}');
  });

  it('JR-5: Appendix B: every number sample serialises as the RFC gives it, and NaN and Infinity are refused', () => {
    const samples: [string, string | null][] = [
      ['0000000000000000', '0'],
      ['8000000000000000', '0'],
      ['0000000000000001', '5e-324'],
      ['8000000000000001', '-5e-324'],
      ['7fefffffffffffff', '1.7976931348623157e+308'],
      ['ffefffffffffffff', '-1.7976931348623157e+308'],
      ['4340000000000000', '9007199254740992'],
      ['c340000000000000', '-9007199254740992'],
      ['4430000000000000', '295147905179352830000'],
      ['7fffffffffffffff', null],
      ['7ff0000000000000', null],
      ['44b52d02c7e14af5', '9.999999999999997e+22'],
      ['44b52d02c7e14af6', '1e+23'],
      ['44b52d02c7e14af7', '1.0000000000000001e+23'],
      ['444b1ae4d6e2ef4e', '999999999999999700000'],
      ['444b1ae4d6e2ef4f', '999999999999999900000'],
      ['444b1ae4d6e2ef50', '1e+21'],
      ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
      ['3eb0c6f7a0b5ed8d', '0.000001'],
      ['41b3de4355555553', '333333333.3333332'],
      ['41b3de4355555554', '333333333.33333325'],
      ['41b3de4355555555', '333333333.3333333'],
      ['41b3de4355555556', '333333333.3333334'],
      ['41b3de4355555557', '333333333.33333343'],
      ['becbf647612f3696', '-0.0000033333333333333333'],
      ['43143ff3c1cb0959', '1424953923781206.2'],
    ];
    for (const [ieee, json] of samples) {
      const value = Buffer.from(ieee, 'hex').readDoubleBE(0);
      if (json === null) expect(() => canonicalise(value, { undefinedMembers: 'omit' })).toThrow('MCPack: canonical JSON (RFC 8785) refuses a non-finite number.');
      else expect(canonicalise(value, { undefinedMembers: 'omit' })).toBe(json);
    }
  });

  it('JR-5: §3.2.2.2: a lone surrogate stops the serialiser, in a value and in a name; pairs are fine', () => {
    const LONE_REFUSED = 'MCPack: canonical JSON (RFC 8785) refuses a string with a lone (unpaired) UTF-16 surrogate.';
    expect(() => canonicalise('\udead', { undefinedMembers: 'omit' })).toThrow(LONE_REFUSED);
    expect(() => canonicalise({ ['a\ud800']: 1 }, { undefinedMembers: 'omit' })).toThrow(LONE_REFUSED);
    expect(() => canonicalise(['\udc00x'], { undefinedMembers: 'omit' })).toThrow(LONE_REFUSED);
    // In the name of a member that is left out too: the name is read first (D-20-16).
    expect(() => canonicalise({ ['a\ud800']: undefined }, { undefinedMembers: 'omit' })).toThrow(LONE_REFUSED);
    expect(canonicalise('\ud83d\ude00', { undefinedMembers: 'omit' })).toBe('"😀"');
  });

  it('JR-5: anything that is not JSON data is refused; an undefined property is left out', () => {
    const refused: readonly (readonly [unknown, string])[] = [
      [undefined, 'a value of type undefined'],
      [() => 1, 'a value of type function'],
      [Symbol('s'), 'a value of type symbol'],
      [1n, 'a value of type bigint'],
      [new Date(0), 'an object that is not plain JSON data'],
      [new Map(), 'an object that is not plain JSON data'],
      [[1, , 2], 'an array with a hole'],
      [[undefined], 'a value of type undefined'],
    ];
    for (const [value, what] of refused) {
      expect(() => canonicalise(value, { undefinedMembers: 'omit' })).toThrow(`MCPack: canonical JSON (RFC 8785) refuses ${what}.`);
    }
    expect(canonicalise({ a: undefined, b: 1 }, { undefinedMembers: 'omit' })).toBe('{"b":1}');
    expect(canonicalise(Object.assign(Object.create(null) as object, { z: true, y: false }), { undefinedMembers: 'omit' })).toBe('{"y":false,"z":true}');
    expect(canonicalise(JSON.parse('{"__proto__":{"a":1}}'), { undefinedMembers: 'omit' })).toBe('{"__proto__":{"a":1}}');
    expect(canonicalise(-0, { undefinedMembers: 'omit' })).toBe('0');
  });

  it('JR-5: §3.1: duplicate property names are found by the raw scan, after unescaping', () => {
    expect(hasDuplicateKey('{"a":1,"a":2}')).toBe(true);
    expect(hasDuplicateKey('{"key":1,"k\\u0065y":2}')).toBe(true);
    expect(hasDuplicateKey('{"a":{"a":1},"b":[{"a":1},{"a":2}]}')).toBe(false);
    expect(hasDuplicateKey('{"a":[{"x":1,"x":2}]}')).toBe(true);
    expect(hasDuplicateKey('{"a":"\\"a\\":1,","b":"{\\"a\\""}')).toBe(false);
    expect(hasDuplicateKey('{"a":1,"b":{"c":2},"a":3}')).toBe(true);
    expect(hasDuplicateKey('["a","a"]')).toBe(false);
    expect(hasDuplicateKey('{"a":"a","b":"a"}')).toBe(false);
  });
});

// ── T-I1 ─────────────────────────────────────────────────────────────────────

describe('T-I1: state tamper', () => {
  it('T-I1: a state record altered with a recomputed valid CRC fails chain verification', () => {
    const b = smallJournal(3);
    const bytes = b.bytes();
    expect(verifyBytes(bytes).problem).toBeNull();
    const target = b.batches[2] as BuiltBatch;
    // Refill a spent quota: the value changes, the record's hash doesn't, both checksums are valid.
    const tampered = spliceBatch(bytes, target, forged(target, 0, (r) => ({ ...r, value: { used: 0 } })));
    const h = decodeHeader(tampered.subarray(target.offset));
    expect(h.ok).toBe(true);
    if (h.ok) expect(decodePayload(h.header, tampered.subarray(target.offset + HEADER_BYTES, target.offset + HEADER_BYTES + h.header.payloadBytes)).ok).toBe(true);
    const { problem, chain } = verifyBytes(tampered);
    expect(problem).toEqual({ kind: 'hash', seq: target.firstSeq, detail: `fails chain verification at seq ${target.firstSeq} (its hash isn't the hash of its contents under sha384)` });
    expect(chain.headSeq).toBe(target.firstSeq - 1); // the batch was refused whole
    // A forger who also recomputes that record's hash breaks the next record's link instead.
    const rehashed = target.records.map((r, i) => (i === 0 ? rehash({ ...(r as StateRecord), value: { used: 0 } }, 'sha384') : r));
    const fork = spliceBatch(bytes, target, reframe(target, framesOf(rehashed)));
    expect(verifyBytes(fork).problem).toMatchObject({ kind: 'fork', seq: target.firstSeq + 1 });
  });
});

// ── Batch rules and the writer path ──────────────────────────────────────────

describe('batches: seq continuity, header time, record numbering, atomicity', () => {
  it('a batch that skips or repeats seqs is refused, and nothing in it is applied', () => {
    const b = smallJournal(2);
    const bytes = b.bytes();
    const last = b.batches[2] as BuiltBatch;
    const skip = spliceBatch(bytes, last, reframe(last, framesOf(last.records), { firstSeq: last.firstSeq + 5 }));
    expect(verifyBytes(skip).problem).toEqual({ kind: 'seq_gap', seq: null, detail: `skips seq ${last.firstSeq}\u2013${last.firstSeq + 4}` });
    const one = spliceBatch(bytes, last, reframe(last, framesOf(last.records), { firstSeq: last.firstSeq + 1 }));
    expect(verifyBytes(one).problem).toMatchObject({ detail: `skips seq ${last.firstSeq}` });
    const repeat = append(bytes, last.bytes);
    expect(verifyBytes(repeat).problem).toEqual({ kind: 'seq_repeat', seq: null, detail: `repeats seq ${last.firstSeq}\u2013${last.lastSeq}` });
    // Records numbered other than their place in the batch.
    const renumbered = spliceBatch(bytes, last, reframe(last, framesOf(last.records), { firstSeq: last.firstSeq }));
    expect(verifyBytes(renumbered).problem).toBeNull();
    const swapped = spliceBatch(bytes, last, reframe(last, framesOf([last.records[1] as JournalRecord, last.records[0] as JournalRecord, ...last.records.slice(2)])));
    expect(verifyBytes(swapped).problem).toEqual({ kind: 'seq', seq: last.firstSeq, detail: `numbers a record ${last.firstSeq + 1} where seq ${last.firstSeq} belongs` });
  });

  it('header times never go backwards, except in a batch with a clock reset record and the one after it', () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint()], { time: T0 + 10_000 });
    expect(() => b.add([stateRecord('a', 1)], { time: T0 })).toThrow(/has header time 1765270000000, before the previous batch's 1765270010000/);
    b.add([stateRecord('a', 1)], { time: T0 + 10_000 }); // equal is fine
    b.add([gateRecord('clock', { clock: { event: 'reset', wall: T0, highWater: T0 + 10_000, stepMs: 10_000 } })], { time: T0 + 1 });
    b.add([stateRecord('b', 1)], { time: T0 });
    expect(() => b.add([stateRecord('c', 1)], { time: T0 - 1 })).toThrow(/before the previous batch's/);
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain).toMatchObject({ lastTime: T0, maxTime: T0 + 10_000 });
    // A clock record that isn't a reset grants nothing.
    const c = new JournalBuilder();
    c.add([firstCheckpoint()], { time: T0 + 10_000 });
    expect(() => c.add([gateRecord('clock', { clock: { event: 'raised' } })], { time: T0 })).toThrow(/before the previous batch's/);
    // Read back, a lower time after an ordinary batch is refused the same way.
    const early = encodeBatch({ writer: 1, firstSeq: 2, time: T0, frames: framesOf([rehash({ v: 0, kind: 'state', seq: 2, key: 'k', value: 1, prev: c.chain.head as Digest, hash: c.chain.head as Digest }, 'sha384')]) });
    expect(verifyBytes(append(c.bytes(), early)).problem).toEqual({ kind: 'time', seq: null, detail: "has header time 1765270000000, before the previous batch's 1765270010000" });
  });

  it('seal changes nothing when it throws, and the chain moves only when the writer adopts next', () => {
    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    const before = b.chain;
    expect(() => before.seal([prepareRecord(stateRecord('a', 1), 'sha384'), prepareRecord(switchCheckpoint({ ...SETTING, alg: 'sha256' }), 'sha384')], { time: T0 + 5000, writer: 1 })).toThrow(JournalChainError);
    expect(before.headSeq).toBe(1);
    const { records, next } = before.seal([prepareRecord(stateRecord('a', 1), 'sha384')], { time: T0 + 5000, writer: 4 });
    expect(before.headSeq).toBe(1);
    expect(next).toMatchObject({ headSeq: 2, head: (records[0] as StateRecord).hash, maxWriter: 4, batches: 2 });
    // A body digested under another method is re-digested for the seq's method.
    const other = before.seal([prepareRecord(stateRecord('a', 1), 'sha512')], { time: T0 + 5000, writer: 1 });
    expect(other.records).toEqual(records);
    const call = callRecord(SETTING, 'dec_x');
    expect(before.seal([prepareRecord(call, 'sha256')], { time: T0, writer: 1 }).records).toEqual(before.seal([prepareRecord(call, 'sha384')], { time: T0, writer: 1 }).records);
    expect(prepareRecord({ kind: 'state', key: 'k', value: 1, seq: 9, prev: 'x', hash: 'y' } as UnchainedRecord, 'sha384').body).toEqual(Object.assign(Object.create(null), { v: 0, kind: 'state', key: 'k', value: 1 }));
    expect(JournalChain.empty()).toMatchObject({ headSeq: 0, head: null, evidenceSeq: 0, evidenceHead: null, setting: null, history: [], batches: 0, records: 0, lastTime: null, maxTime: null, maxWriter: null });
    // An invalid record shape is a writer bug, refused before it reaches the disk.
    expect(() => before.seal([prepareRecord({ kind: 'evidence', record: { v: 0, phase: 'nope' } } as unknown as UnchainedRecord, 'sha384')], { time: T0, writer: 1 })).toThrow(/has an invalid record at seq 2 \(its evidence record has an unknown phase\)/);
    const err = (() => {
      try {
        before.seal([prepareRecord(switchCheckpoint({ ...SETTING, alg: 'sha256' }), 'sha384')], { time: T0, writer: 1 });
      } catch (e) {
        return e as JournalChainError;
      }
      return null;
    })();
    expect(err?.code).toBe('MCPACK_JOURNAL_CHAIN');
    expect(err?.message).toBe('MCPack: internal: the journal would refuse this batch: it switches to a weaker hash method at seq 2 (sha384 to sha256).');
    expect(isHashSetting({ ...SETTING })).toBe(true);
    expect(isHashSetting(null)).toBe(false);
  });

  it('a first record that is not a checkpoint is refused when read', () => {
    const z = zeroDigest('sha384');
    const record = { v: 0, kind: 'state', seq: 1, key: 'k', value: 1, prev: z, hash: z } as StateRecord;
    const bytes = encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [encodeRecord(rehash(record, 'sha384'))] });
    expect(verifyBytes(bytes).problem).toMatchObject({ kind: 'first_record', seq: 1 });
    const dup = Buffer.from(canonicalise(record, { undefinedMembers: 'omit' }).replace('"key":"k",', '"key":"k","key":"k",'));
    expect(verifyBytes(encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [dup] })).problem).toEqual({
      kind: 'duplicate_key', seq: 1, detail: 'has duplicate JSON keys in the record at seq 1',
    });
    const shape = Buffer.from(canonicalise({ ...record, v: 2 }, { undefinedMembers: 'omit' }));
    expect(verifyBytes(encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [shape] })).problem).toEqual({
      kind: 'shape', seq: 1, detail: 'has an invalid record at seq 1 (the record has an unknown v)',
    });
  });
});

// ── 19-05's evidence records ─────────────────────────────────────────────────

describe("19-05's evidence record union chains and verifies as built", () => {
  it('caller and gate records from the evidence builders, with the hex policy hash, round-trip and verify', () => {
    expect(EVIDENCE_PHASES).toEqual([...CALLER_PHASES, ...GATE_PHASES]);
    expect(EVIDENCE_PHASES).toHaveLength(14);
    const policy = policyHash(null);
    expect(policy).toMatch(/^sha384:[0-9a-f]{96}$/);
    const caller = (extra: Partial<CallerEvidenceInput>): EvidenceRecord =>
      buildCallerEvidence({
        ts: T0, phase: 'authorized', decisionId: 'dec_b', policyHash: policy,
        principalKey: keyedTag('sha384', 'p1', 'c3'), role: 'support-agent', argHash: keyedTag('sha384', 'c1', 'a1'),
        outcome: 'allow', rulesFired: ['r1'], planId: null, holdId: null, facts: { amount: 1, memo: { truncated: true, hash: keyedTag('sha384', 'c1', 'b2'), bytes: 300 } },
        tool: 'refund_payment', upstream: 'wrap',
        ...extra,
      } as CallerEvidenceInput);
    const records: EvidenceRecord[] = [
      buildGateEvidence({ ts: T0, phase: 'checkpoint', decisionId: 'cp_1', policyHash: policy, reason: 'first', nextHash: SETTING }),
      caller({}),
      caller({ decisionId: 'dec_hashed', tool: keyedTag('sha384', 'c1', 'e5'), toolBytes: 300 } as Partial<CallerEvidenceInput>),
      caller({ decisionId: 'dec_scan', phase: 'denied', outcome: 'deny', tool: null, argHash: null, facts: null, role: null } as Partial<CallerEvidenceInput>),
      buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + 9000, stepMs: 9000 }, policyHash: policy }),
      buildGateEvidence({ ts: T0, phase: 'gap', decisionId: 'gap_1', policyHash: policy, cause: 'torn_tail', lastGoodSeq: 4, discardedBytes: 10, quarantineFile: 'quarantine/torn-5-1.bin' }),
    ];
    const b = new JournalBuilder();
    b.add(records.map((record) => ({ kind: 'evidence', record }) as UnchainedRecord));
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain.evidenceSeq).toBe(6);
    // The sink's view: the records alone.
    const sink = (b.batches[0] as BuiltBatch).records.map(evidenceOf);
    expect(sink.map((r) => [r.phase, r.seq, r.evidenceSeq])).toEqual(records.map((r, i) => [r.phase, i + 1, i + 1]));
    expect(verifyEvidenceChain(sink, { setting: SETTING })).toMatchObject({ ok: true, records: 6 });
    // A pseudonym under the content key instead of the principal key is refused (board Q6b).
    expect(() => b.add([{ kind: 'evidence', record: caller({ principalKey: keyedTag('sha384', 'c1', 'c3') }) }])).toThrow('(principalKey)');
  });
});

// ── verifyEvidenceChain (§10, T-C6's verifier) ───────────────────────────────

describe('verifyEvidenceChain: a sink verifies its own records', () => {
  /** Evidence records only, as a sink receives them, across a switch and a restatement. */
  function sinkRecords(): { all: Record<string, unknown>[]; b: JournalBuilder } {
    const b = new JournalBuilder();
    b.add([firstCheckpoint(S256), stateRecord('usage/a', 1), callRecord(S256, 'dec_1')]);
    b.add([callRecord(S256, 'dec_2'), stateRecord('usage/a', 2), switchCheckpoint(S384_2)]);
    b.add([callRecord(S384_2, 'dec_3'), eventRecord('h')]);
    const all = b.batches.flatMap((x) => x.records).filter((r): r is EvidenceEnvelope => r.kind === 'evidence').map((r) => r.record as unknown as Record<string, unknown>);
    return { all, b };
  }

  it('checks evidenceSeq, evidencePrev and hash across a hash-method switch, from the records alone', () => {
    const { all } = sinkRecords();
    expect(all.map((r) => r['evidenceSeq'])).toEqual([1, 2, 3, 4, 5]);
    const result = verifyEvidenceChain(all, { setting: S256 });
    expect(result).toEqual({ ok: true, records: 5, last: { evidenceSeq: 5, hash: all[4]?.['hash'] }, setting: S384_2 });
    // In two parts, the second continuing from the first.
    const first = verifyEvidenceChain(all.slice(0, 3), { setting: S256 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(verifyEvidenceChain(all.slice(3), { setting: first.setting, after: first.last as { evidenceSeq: number; hash: Digest } })).toMatchObject({ ok: true, records: 2 });
    // A part starting mid-chain without `after` checks what it can.
    expect(verifyEvidenceChain(all.slice(3), { setting: S256 })).toMatchObject({ ok: true, setting: S384_2 });
    expect(verifyEvidenceChain([], { setting: S256 })).toEqual({ ok: true, records: 0, last: null, setting: S256 });
  });

  it('detects a deleted, reordered or edited record, and a wrong setting', () => {
    const { all } = sinkRecords();
    const v = (records: unknown[], setting = S256) => verifyEvidenceChain(records, { setting });
    expect(v([all[0], all[2], all[3], all[4]])).toMatchObject({ ok: false, index: 1, evidenceSeq: 3, problem: 'evidence_seq' });
    expect(v([all[0], all[2], all[1]])).toMatchObject({ ok: false, index: 1, problem: 'evidence_seq' });
    expect(v([all[0], { ...all[1], role: 'admin' }])).toMatchObject({ ok: false, index: 1, problem: 'hash', message: "evidence record 2 (input 1) has a hash that isn't the hash of its contents under sha256." });
    expect(v([all[0], { ...all[1], evidencePrev: digestTag('sha256') }])).toMatchObject({ problem: 'evidence_prev' });
    expect(v(all, S384_2)).toMatchObject({ ok: false, index: 0, problem: 'evidence_prev' });
    expect(v(all, { ...S256, contentKeyId: 'c9' })).toMatchObject({ ok: false, index: 0, problem: 'setting' });
    expect(v([{ ...all[0], seq: 2 }])).toMatchObject({ problem: 'evidence_prev' });
    expect(v([all[0], { ...all[1], seq: 1 }])).toMatchObject({ problem: 'seq_order' });
    expect(v([{ x: 1 }])).toMatchObject({ ok: false, index: 0, evidenceSeq: null, problem: 'shape' });
    expect(v([null])).toMatchObject({ problem: 'shape', evidenceSeq: null });
    expect(v([{ ...all[0], v: 1 }])).toMatchObject({ problem: 'shape', evidenceSeq: 1 });
    // A tag the setting doesn't allow (hash recomputed, so only the tag is wrong).
    const retag = (r: Record<string, unknown>, field: string, value: string, alg: HashSetting['alg']) => {
      const record = { ...r, [field]: value };
      return { ...record, hash: recordHash({ v: 0, kind: 'evidence', record } as unknown as JournalRecord, alg) };
    };
    expect(v([all[0], retag(all[1] as Record<string, unknown>, 'principalKey', keyedTag('sha256', 'p9'), 'sha256')])).toMatchObject({ problem: 'tag', message: "evidence record 2 (input 1) has a hash tag (principalKey) that the hash setting for it doesn't allow." });
    // A value canonical JSON refuses.
    expect(v([all[0], { ...all[1], role: '\ud800' }])).toMatchObject({ problem: 'hash', message: 'evidence record 2 (input 1) holds a value canonical JSON refuses.' });
  });

  it('enforces checkpoint rules: first only at evidenceSeq 1, restatements repeat the setting, switches one way', () => {
    const { all } = sinkRecords();
    const v = (records: unknown[], setting = S256) => verifyEvidenceChain(records, { setting });
    const first = all[0] as Record<string, unknown>;
    const asGap = { ...first, phase: 'gap', cause: 'torn_tail' };
    expect(v([{ ...asGap, hash: recordHash({ v: 0, kind: 'evidence', record: asGap } as unknown as JournalRecord, 'sha256') }])).toMatchObject({ problem: 'checkpoint', message: "evidence record 1 (input 0) is evidenceSeq 1 but not the deployment's first checkpoint." });
    // A restatement mid-stream must restate the setting in force.
    const b = new JournalBuilder();
    b.add([firstCheckpoint(SETTING)]);
    const start = { seq: 10, prev: digestTag('sha384'), evidenceSeq: 2, evidencePrev: (b.batches[0] as BuiltBatch).records.map((r) => evidenceOf(r).hash)[0] as Digest };
    const snap = new JournalBuilder();
    snap.add([restatement(SETTING), callRecord(SETTING, 'dec_s')], { start });
    const records = [evidenceOf((b.batches[0] as BuiltBatch).records[0] as JournalRecord), ...(snap.batches[0] as BuiltBatch).records.map(evidenceOf)];
    expect(verifyEvidenceChain(records, { setting: SETTING })).toMatchObject({ ok: true, records: 3 });
    const wrongRestate = new JournalBuilder();
    wrongRestate.add([restatement(S384_2)], { start });
    expect(verifyEvidenceChain([records[0], evidenceOf((wrongRestate.batches[0] as BuiltBatch).records[0] as JournalRecord)], { setting: SETTING })).toMatchObject({ ok: false, index: 1, problem: 'setting' });
    // A 'first' checkpoint later on.
    const firstAgain = { ...first, evidenceSeq: 6, seq: 99, evidencePrev: all[4]?.['hash'] };
    expect(v([...all, { ...firstAgain, hash: recordHash({ v: 0, kind: 'evidence', record: firstAgain } as unknown as JournalRecord, 'sha384') }])).toMatchObject({ ok: false, index: 5, problem: 'checkpoint' });
    // Switches: weaker, retired keys.
    const sw = (prev: Record<string, unknown>, next: HashSetting, alg: HashSetting['alg']) => {
      const record = { v: 0, ts: T0, phase: 'checkpoint', decisionId: 'cp', policyHash: POLICY_HASH, reason: 'switch', nextHash: next, seq: (prev['seq'] as number) + 1, prev: prev['hash'], evidenceSeq: (prev['evidenceSeq'] as number) + 1, evidencePrev: prev['hash'] };
      return { ...record, hash: recordHash({ v: 0, kind: 'evidence', record } as unknown as JournalRecord, alg) };
    };
    const last = all[4] as Record<string, unknown>;
    expect(v([...all, sw(last, { ...S384_2, alg: 'sha256' }, 'sha384')])).toMatchObject({ problem: 'weaker_method', index: 5 });
    expect(v([...all, sw(last, { ...S384_2, contentKeyId: 'c1' }, 'sha384')])).toMatchObject({ problem: 'retired_key', message: 'evidence record 6 (input 5) reuses the retired content key ID "c1".' });
    expect(v([...all, sw(last, { ...S384_2, principalKeyId: 'p1' }, 'sha384')])).toMatchObject({ problem: 'retired_key' });
    expect(v([...all, sw(last, { ...S384_2, alg: 'sha512' }, 'sha384')])).toMatchObject({ ok: true, setting: { ...S384_2, alg: 'sha512' } });
  });

  it('throws only for invalid options', () => {
    expect(() => verifyEvidenceChain([], { setting: { alg: 'md5' } as never })).toThrow('MCPack: verifyEvidenceChain needs { setting }');
    expect(() => verifyEvidenceChain([], undefined as never)).toThrow(TypeError);
    expect(() => verifyEvidenceChain([], { setting: SETTING, after: { evidenceSeq: 0, hash: digestTag('sha384') } })).toThrow(/after must be/);
    expect(() => verifyEvidenceChain([], { setting: SETTING, after: { evidenceSeq: 1, hash: 'x' as Digest } })).toThrow(/after must be/);
  });
});

// ── §3 evidence shape (fix: evidence records must carry §3.1's fields) ──────

describe('§3 evidence shape: every common field required; caller and gate fields by phase', () => {
  const D = digestTag('sha384', '9e');
  /** A valid caller record body (no chain fields), as 19-05's builder makes one. */
  const CALLER: Record<string, unknown> = {
    v: 0, ts: T0, phase: 'authorized', decisionId: 'dec_s', policyHash: POLICY_HASH,
    principalKey: keyedTag('sha384', 'p1', 'c3'), role: 'support-agent', tool: 'refund_payment',
    argHash: keyedTag('sha384', 'c1', 'a1'), outcome: 'allow', rulesFired: [], planId: null, holdId: null, facts: { amount: 1 },
  };
  /** Valid gate record bodies, one per phase. */
  const GATES: Record<string, Record<string, unknown>> = {
    checkpoint: { v: 0, ts: T0, phase: 'checkpoint', decisionId: 'cp_s', policyHash: POLICY_HASH, reason: 'switch', nextHash: SETTING },
    gap: { v: 0, ts: T0, phase: 'gap', decisionId: 'gap_s', policyHash: POLICY_HASH, cause: 'torn_tail' },
    alarm_gap: { v: 0, ts: T0, phase: 'alarm_gap', decisionId: 'gap_a', policyHash: POLICY_HASH, unverifiable: { fromSeq: 3, throughSeq: 9 } },
    clock: { v: 0, ts: T0, phase: 'clock', decisionId: 'clk_s', policyHash: POLICY_HASH, clock: { event: 'raised', wall: T0, highWater: T0 + 9000, stepMs: 9000 } },
    start: { v: 0, ts: T0, phase: 'start', decisionId: 'wr_s', policyHash: POLICY_HASH, start: { mode: 'enforce', generation: 7, stdioServers: ['files'], declaration: ['stdioServersTrustedAsGate'] } },
  };
  const GAP = GATES['gap'] as Record<string, unknown>;

  /** The shape check's verdict on `body` with valid chain fields added: 'ok', or its detail. */
  const shapeOf = (body: Record<string, unknown>): string => {
    const [r, w] = (['reader', 'writer'] as const).map((side) => checkRecordShape({ v: 0, kind: 'evidence', record: { ...body, seq: 2, prev: D, evidenceSeq: 2, evidencePrev: D, hash: D } }, side));
    expect(w).toEqual(r); // The two sides differ only on a later version's phase, and no body here has one.
    return r!.ok ? 'ok' : r!.detail;
  };

  /**
   * `body` with `change` is refused everywhere, with `detail`: by the shape check, by the writer (a writer bug), by the
   * reader when forged onto the disk with valid links and hash (damage at its seq), and by a sink's verifier.
   */
  const refusedEverywhere = (body: Record<string, unknown>, change: Record<string, unknown>, detail: string): void => {
    const record = { ...body, ...change };
    expect(shapeOf(record)).toBe(detail);
    const w = new JournalBuilder();
    w.add([firstCheckpoint()]);
    expect(() => w.add([{ kind: 'evidence', record } as unknown as UnchainedRecord])).toThrow(`has an invalid record at seq 2 (${detail})`);
    const b = new JournalBuilder();
    b.add([firstCheckpoint()]);
    b.forge(record);
    expect(verifyBytes(b.bytes()).problem).toEqual({ kind: 'shape', seq: 2, detail: `has an invalid record at seq 2 (${detail})` });
    const sink = b.batches.flatMap((x) => x.records).map(evidenceOf);
    expect(verifyEvidenceChain(sink, { setting: SETTING })).toMatchObject({ ok: false, index: 1, problem: 'shape', message: `record 1: ${detail}.` });
  };

  it('the valid bodies pass, for every phase', () => {
    for (const phase of CALLER_PHASES) expect(shapeOf({ ...CALLER, phase })).toBe('ok');
    for (const body of Object.values(GATES)) expect(shapeOf(body)).toBe('ok');
    expect(isPolicyHash(POLICY_HASH)).toBe(true);
    expect(isPolicyHash(policyHash(null))).toBe(true);
  });

  it('§3.1: a record missing ts, decisionId, policyHash, phase or v, or with one of the wrong type, is refused with its reason', () => {
    const invalid = (field: string, rule: string) => `its evidence record has an invalid ${field}; ${rule}`;
    const cases: [string, unknown[], string][] = [
      ['ts', [undefined], 'its evidence record has no ts'],
      ['ts', [-1, 1.5, 2 ** 53, `${T0}`, null, true], invalid('ts', 'it must be whole ms since the epoch')],
      ['decisionId', [undefined], 'its evidence record has no decisionId'],
      ['decisionId', ['', 7, null, ['dec_1']], invalid('decisionId', 'it must be a non-empty string')],
      ['policyHash', [undefined], 'its evidence record has no policyHash'],
      [
        'policyHash',
        [null, 7, digestTag('sha512'), digestTag('sha256'), `sha384:${'AB'.repeat(48)}`, `sha384:${'S0'.repeat(32)}`, `sha384:${'4b'.repeat(47)}`, keyedTag('sha384', 'c1')],
        invalid('policyHash', '§7 fixes it as sha384: and 96 lowercase hex digits'),
      ],
      ['phase', [undefined, 'Other', 7, null], invalid('phase', 'it must be 1 to 32 characters of a-z and _')],
      ['v', [undefined, 1, '0', null], 'its evidence record has an unknown v'],
    ];
    for (const body of [CALLER, GAP]) {
      for (const [field, values, detail] of cases) {
        for (const value of values) refusedEverywhere(body, { [field]: value }, detail);
      }
    }
    // Every phase needs them, the deployment's first checkpoint included.
    for (const phase of CALLER_PHASES) expect(shapeOf({ ...CALLER, phase, policyHash: undefined })).toBe('its evidence record has no policyHash');
    for (const body of Object.values(GATES)) expect(shapeOf({ ...body, ts: undefined })).toBe('its evidence record has no ts');
    const z = zeroDigest('sha384');
    const { policyHash: _p, ...noPolicy } = evidenceOf(new JournalBuilder().add([firstCheckpoint()]).records[0] as JournalRecord);
    const bytes = encodeBatch({ writer: 1, firstSeq: 1, time: T0, frames: [encodeRecord(rehash({ v: 0, kind: 'evidence', record: { ...noPolicy, prev: z, evidencePrev: z } } as unknown as JournalRecord, 'sha384'))] });
    expect(verifyBytes(bytes).problem).toEqual({ kind: 'shape', seq: 1, detail: 'has an invalid record at seq 1 (its evidence record has no policyHash)' });
  });

  it('§3.2: a caller record needs principalKey, role, argHash, outcome, rulesFired, planId, holdId and facts, with their types', () => {
    const invalid = (field: string, rule: string) => `its caller record has an invalid ${field}; ${rule}`;
    const cases: [string, unknown[], string][] = [
      ['principalKey', [undefined], 'its caller record has no principalKey'],
      ['principalKey', [null, 7, 'p1', digestTag('sha384'), `hmac-sha384:p1:${'c3'.repeat(47)}`, `hmac-md5:p1:${'c3'.repeat(16)}`], invalid('principalKey', 'it must be a keyed digest, hmac-<alg>:<key ID>:<hex>')],
      ['role', [undefined], 'its caller record has no role'],
      ['role', [7, ['admin'], 'r'.repeat(65), 'é'.repeat(33)], invalid('role', 'it must be a string of at most 64 bytes, or null')],
      ['outcome', [undefined], 'its caller record has no outcome'],
      ['outcome', [null, 'maybe', 'ALLOW', 1], invalid('outcome', 'it must be allow, deny or hold')],
      ['rulesFired', [undefined], 'its caller record has no rulesFired'],
      ['argHash', [undefined], 'its caller record has no argHash'],
      ['argHash', [7, 'a1', digestTag('sha384'), `hmac-sha384:c1:${'a1'.repeat(47)}`, {}], invalid('argHash', 'it must be a keyed digest, or null')],
      ['rulesFired', [undefined], 'its caller record has no rulesFired'],
      [
        'rulesFired',
        [null, 'r1', [1], ['r1', null], Array.from({ length: 17 }, (_, i) => `r${i}`), ['r'.repeat(65)], ['r1', 'é'.repeat(33)]],
        invalid('rulesFired', 'it must be a list of at most 16 rule IDs of at most 64 bytes'),
      ],
      ['planId', [undefined], 'its caller record has no planId'],
      ['planId', [7, ['pln_1'], {}, false], invalid('planId', 'it must be a string, or null')],
      ['holdId', [undefined], 'its caller record has no holdId'],
      ['holdId', [7, ['hold_1'], {}, true], invalid('holdId', 'it must be a string, or null')],
      ['facts', [undefined], 'its caller record has no facts'],
      ['facts', [7, 'amount', [], [{ amount: 1 }], false], invalid('facts', 'it must be an object, or null')],
    ];
    for (const [field, values, detail] of cases) {
      for (const value of values) refusedEverywhere(CALLER, { [field]: value }, detail);
    }
    for (const phase of CALLER_PHASES) {
      for (const field of ['principalKey', 'role', 'argHash', 'outcome', 'rulesFired', 'planId', 'holdId', 'facts', 'tool']) {
        expect(shapeOf({ ...CALLER, phase, [field]: undefined })).toBe(`its caller record has no ${field}`);
      }
    }
    // The edges the builder allows pass.
    for (const change of [
      { role: null }, { role: '' }, { role: 'r'.repeat(64) }, { role: 'é'.repeat(32) },
      { outcome: 'deny' }, { outcome: 'hold' }, { rulesFired: Array.from({ length: 16 }, (_, i) => `r${i}`) },
      // A rule ID of exactly 64 bytes, as the rulebook (readId) and a risk engine (idOk) allow.
      { rulesFired: ['r'.repeat(64), 'é'.repeat(32)] },
      { argHash: null }, { planId: 'pln_1' }, { holdId: 'hold_1' }, { planId: '' }, { facts: null }, { facts: {} },
    ]) {
      expect(shapeOf({ ...CALLER, ...change })).toBe('ok');
    }
  });

  it("§3.2: the ToolRef rules: a name of at most 128 bytes, a hashed name with toolBytes, null only on a denied record", () => {
    const hashed = "its caller record has a hashed tool that isn't a keyed digest with its byte length in toolBytes";
    refusedEverywhere(CALLER, { tool: undefined }, 'its caller record has no tool');
    for (const tool of ['x'.repeat(129), 'é'.repeat(65)]) {
      refusedEverywhere(CALLER, { tool }, 'its caller record names a tool of more than 128 bytes in clear; a longer name is hashed, with toolBytes');
    }
    for (const tool of [7, {}, ['refund_payment'], true]) {
      refusedEverywhere(CALLER, { tool }, 'its caller record has an invalid tool; it must be a name, a keyed digest with toolBytes, or null on a denied record');
    }
    for (const phase of CALLER_PHASES.filter((p) => p !== 'denied')) {
      expect(shapeOf({ ...CALLER, phase, tool: null })).toBe('its caller record has tool null, which only a denied record may have');
    }
    refusedEverywhere(CALLER, { tool: null }, 'its caller record has tool null, which only a denied record may have');
    for (const change of [
      { toolBytes: 300 }, // a clear name with toolBytes
      { tool: null, toolBytes: 0, phase: 'denied' },
      { tool: keyedTag('sha384', 'c1'), toolBytes: -1 },
      { tool: keyedTag('sha384', 'c1'), toolBytes: 1.5 },
      { tool: keyedTag('sha384', 'c1'), toolBytes: '300' },
      { tool: keyedTag('sha384', 'c1'), toolBytes: null },
      { tool: digestTag('sha384'), toolBytes: 300 },
    ]) {
      refusedEverywhere(CALLER, change, hashed);
    }
    // Accepted: the empty name (an approval on an unknown hold), exactly 128 bytes, a name that only looks like a digest,
    // a hashed name of any length, and null on a denied record (a raw-scan refusal).
    for (const change of [
      { tool: '' }, { tool: 'x'.repeat(128) }, { tool: 'é'.repeat(64) }, { tool: keyedTag('sha384', 'c1') },
      { tool: keyedTag('sha384', 'c1'), toolBytes: 0 }, { tool: keyedTag('sha384', 'c1'), toolBytes: Number.MAX_SAFE_INTEGER },
      { tool: null, phase: 'denied' },
    ]) {
      expect(shapeOf({ ...CALLER, ...change })).toBe('ok');
    }
  });

  it('§3.4: a gate record carrying a caller field is refused, whatever its phase; each phase needs its own field', () => {
    const callerFields: Record<string, unknown[]> = {
      principalKey: [keyedTag('sha384', 'p1')], role: ['support-agent', null], tool: ['refund_payment', null, ''], toolBytes: [300],
      argHash: [keyedTag('sha384', 'c1'), null], args: [{ amount: 1 }, null], outcome: ['allow'], rulesFired: [[], ['r1']],
    };
    for (const body of Object.values(GATES)) {
      for (const [field, values] of Object.entries(callerFields)) {
        for (const value of values) {
          expect(shapeOf({ ...body, [field]: value })).toBe(`its gate record carries the caller field ${field}; gate records name no caller (§3.4)`);
        }
      }
    }
    // Phase 18's clock record carried placeholders for them; read back, the reader refuses one.
    refusedEverywhere(GATES['clock'] as Record<string, unknown>, { principalKey: keyedTag('sha384', 'p1'), tool: '', outcome: 'allow', rulesFired: [] }, 'its gate record carries the caller field principalKey; gate records name no caller (§3.4)');
    refusedEverywhere(GAP, { role: null }, 'its gate record carries the caller field role; gate records name no caller (§3.4)');
    // Each phase's own field.
    for (const cause of [undefined, 'other', null]) refusedEverywhere(GAP, { cause }, 'its gap record has a missing or unknown cause');
    for (const cause of ['torn_tail', 'accepted_truncation']) expect(shapeOf({ ...GAP, cause })).toBe('ok');
    // 21A-08a: the watch branch's cause is gone; a record that names it is refused like any unknown cause.
    refusedEverywhere(GAP, { cause: 'unrecorded' }, 'its gap record has a missing or unknown cause');
    const alarm = GATES['alarm_gap'] as Record<string, unknown>;
    for (const unverifiable of [undefined, null, [], { fromSeq: 0, throughSeq: 9 }, { fromSeq: 3 }, { fromSeq: 3, throughSeq: '9' }]) {
      expect(shapeOf({ ...alarm, unverifiable })).toBe('its alarm_gap record has a missing or invalid unverifiable range');
    }
    const clock = GATES['clock'] as Record<string, unknown>;
    for (const value of [undefined, null, 'raised', {}, { event: 'other' }]) {
      expect(shapeOf({ ...clock, clock: value })).toBe('its clock record has a missing or invalid clock event');
    }
    for (const event of ['raised', 'cleared', 'reset']) expect(shapeOf({ ...clock, clock: { event, wall: T0, highWater: T0, stepMs: 0 } })).toBe('ok');
    const start = GATES['start'] as { readonly start: Record<string, unknown> };
    for (const value of [undefined, null, 'enforce', []]) expect(shapeOf({ ...start, start: value })).toBe('its start record has a missing or invalid start');
    const started = (change: Record<string, unknown>): Record<string, unknown> => ({ ...start, start: { ...start.start, ...change } });
    for (const mode of [undefined, 'Enforce', true]) expect(shapeOf(started({ mode }))).toBe('its start record has a missing or unknown mode');
    for (const generation of [undefined, '7', 1.5, -1]) expect(shapeOf(started({ generation }))).toBe('its start record has a missing or invalid generation');
    for (const field of ['stdioServers', 'declaration']) {
      const detail = `its start record has a missing or invalid ${field}; it must be a sorted list of names, none twice`;
      for (const value of [undefined, null, 'files', { 0: 'files' }, [7], [''], ['b', 'a'], ['a', 'a']]) expect(shapeOf(started({ [field]: value }))).toBe(detail);
      refusedEverywhere(started({ [field]: ['b', 'a'] }), {}, detail);
    }
    // Watch mode, no manifest, no server; and a statement or a member of a later version (§0.2).
    expect(shapeOf(started({ mode: 'watch', generation: null, stdioServers: [], declaration: [] }))).toBe('ok');
    expect(shapeOf(started({ declaration: ['aLaterStatement', 'stdioServersTrustedAsGate'], later: 1 }))).toBe('ok');
    const checkpoint = GATES['checkpoint'] as Record<string, unknown>;
    expect(shapeOf({ ...checkpoint, reason: undefined })).toBe('its checkpoint has an unknown reason');
    expect(shapeOf({ ...checkpoint, nextHash: undefined })).toBe('its checkpoint has an invalid nextHash (unknown method or key ID)');
  });

  it("every record 19-05's builders make passes: chained, read back, and verified as a sink would", () => {
    const content = ephemeralKeyRing();
    const setting: HashSetting = { alg: 'sha384', contentKeyId: content.active.id, principalKeyId: 'p1' };
    const policy = policyHash(null);
    const approval: ApprovalEvidence = {
      decision: 'approve', approverKey: keyedTag('sha384', 'p1', 'ab'), approverRole: 'finance-lead', approverKind: 'verified',
      selfApproval: false, statementDigest: digestTag('sha384', '5d'), actionDigest: digestTag('sha384', 'ad'), attestation: 'c2lnbmVk',
    };
    const base: CallerEvidenceInput = {
      ts: T0, phase: 'authorized', decisionId: 'dec_b', policyHash: policy, principalKey: keyedTag('sha384', 'p1', 'c3'),
      role: 'support-agent', tool: 'refund_payment', argHash: keyedTag('sha384', content.active.id, 'a1'), outcome: 'allow',
      rulesFired: [], planId: null, holdId: null, facts: { amount: 4200 },
    };
    const caller = (extra: Record<string, unknown>): EvidenceRecord => buildCallerEvidence({ ...base, ...extra } as CallerEvidenceInput);
    const callers: EvidenceRecord[] = CALLER_PHASES.flatMap((phase) => [
      caller({ phase, decisionId: `dec_${phase}` }),
      caller({ phase, decisionId: `dec_${phase}_long`, ...toolRefOf(content, 't'.repeat(129)) }), // an over-long name, hashed
      caller({ phase, decisionId: `dec_${phase}_unknown`, ...toolRefOf(content, 'unknown_tool', false) }), // an unknown name, hashed
      caller({ phase, decisionId: `dec_${phase}_minimal`, role: null, argHash: null, facts: null }), // the minimal profile
    ]);
    const special: EvidenceRecord[] = [
      // A raw-scan refusal: no tool, no arguments (gate.ts scanRefused).
      caller({ phase: 'denied', decisionId: 'dec_scan', outcome: 'deny', tool: null, argHash: null, facts: null, role: null, rulesFired: ['raw_scan.duplicate_key'] }),
      // An approval or dead-letter attempt on an unknown hold: tool '' (CTO-accepted convention).
      caller({ phase: 'approval', decisionId: 'dec_unknown_hold', tool: '', role: null, outcome: 'deny', approval }),
      caller({ phase: 'dead_letter', decisionId: 'dec_dl', holdId: 'hold_1', approval: { ...approval, decision: 'settle_done', executionId: 'ex_1', resultRef: 'txn:1' } }),
      // Every optional field: the raw profile's args, delegation, scores, engine, upstream (wrap mode), an approval.
      caller({
        phase: 'authorized', decisionId: 'dec_full', args: { amount: 4200, memo: 'é€😀' }, delegation: ['["https://idp.example","agent-7"]'],
        scores: { 'risk.amount': 0.42 }, engine: { name: 'rules', version: '1.0.0' }, upstream: 'wrap', planId: 'pln_1', holdId: 'hold_1', approval,
        facts: { amount: 4200, memo: { truncated: true, hash: keyedTag('sha384', content.active.id, 'b2'), bytes: 2048 } },
      }),
      // The builder's limits: a 64-byte role, a 128-byte name, 17 rules kept as 16, a hashed empty name.
      caller({ decisionId: 'dec_limits', role: 'r'.repeat(64), tool: 't'.repeat(128), rulesFired: Array.from({ length: 17 }, (_, i) => `rule.${i}`) }),
      caller({ decisionId: 'dec_empty', ...toolRefOf(content, '', false) }),
    ];
    const gates: EvidenceRecord[] = [
      buildGateEvidence({ ts: T0, phase: 'checkpoint', decisionId: 'cp_switch', policyHash: policy, reason: 'switch', nextHash: setting }),
      buildGateEvidence({ ts: T0, phase: 'gap', decisionId: 'gap_t', policyHash: policy, cause: 'torn_tail', lastGoodSeq: 4, discardedBytes: 10, quarantineFile: 'quarantine/torn-5-1.bin' }),
      buildGateEvidence({ ts: T0, phase: 'gap', decisionId: 'gap_a', policyHash: policy, cause: 'accepted_truncation', discarded: { fromSeq: 5, throughSeq: 9 }, quarantineFile: 'quarantine/accepted-4-1.bin' }),
      buildGateEvidence({ ts: T0, phase: 'alarm_gap', decisionId: 'gap_k', policyHash: policy, unverifiable: { fromSeq: 2, throughSeq: 8 } }),
      buildGateEvidence({ ts: T0, phase: 'start', decisionId: 'wr_k', policyHash: policy, start: { mode: 'watch', generation: null, stdioServers: [], declaration: [] } }),
      buildClockEvidence({ clock: { event: 'raised', wall: T0, highWater: T0 + 9000, stepMs: 9000 }, policyHash: policy }),
      buildClockEvidence({ clock: { event: 'cleared', wall: T0 + 9000, highWater: T0 + 9000, stepMs: 0 }, policyHash: policy }),
      buildClockEvidence({ clock: { event: 'reset', wall: T0, highWater: T0 + 60_000, stepMs: 60_000, expiredAtReset: 2 }, policyHash: policy }),
    ];
    const built = [...callers, ...special, ...gates];
    expect(callers).toHaveLength(36);
    for (const record of built) expect(shapeOf(record as unknown as Record<string, unknown>)).toBe('ok');
    // Chained by the production writer path after the first checkpoint, read back and verified.
    const first = buildGateEvidence({ ts: T0, phase: 'checkpoint', decisionId: 'cp_first', policyHash: policy, reason: 'first', nextHash: setting });
    const b = new JournalBuilder();
    b.add([{ kind: 'evidence', record: first } as UnchainedRecord]);
    b.add(built.map((record) => ({ kind: 'evidence', record }) as UnchainedRecord));
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain.evidenceSeq).toBe(built.length + 1);
    const sink = b.batches.flatMap((x) => x.records).map(evidenceOf);
    expect(verifyEvidenceChain(sink, { setting })).toMatchObject({ ok: true, records: built.length + 1 });
    // A compaction snapshot's restatement passes too.
    const restated = buildGateEvidence({ ts: T0, phase: 'checkpoint', decisionId: 'cp_restate', policyHash: policy, reason: 'restatement', nextHash: setting });
    const snap = new JournalBuilder();
    snap.add([{ kind: 'evidence', record: restated } as UnchainedRecord], { start: { seq: 100, prev: digestTag('sha384'), evidenceSeq: 40, evidencePrev: digestTag('sha384', 'ee') } });
    expect(verifyBytes(snap.bytes()).problem).toBeNull();
  });
});

// ── Writer 0 (reserved for offline operator tools) ───────────────────────────

describe('writer 0: offline operator tools write batches with no writer record', () => {
  it("a batch from writer 0 with no writer record verifies, and leaves maxWriter at the copies' highest", () => {
    const b = smallJournal(2); // writer 1, with its writer record
    b.add([gateRecord('gap', { cause: 'accepted_truncation', discarded: { fromSeq: 12, throughSeq: 19 }, quarantineFile: 'quarantine/accepted-11-1.bin' })], { writer: 0 });
    b.add([gateRecord('clock', { clock: { event: 'reset', wall: T0, highWater: b.time, stepMs: b.time - T0, expiredAtReset: 0 } }, T0)], { writer: 0, time: T0 });
    b.add([callRecord(SETTING, 'dec_after')], { time: T0 + 1 }); // the copy carries on after the reset
    const records = b.batches.flatMap((x) => x.records);
    expect(records.filter((r) => r.kind === 'writer').map((r) => (r as Extract<JournalRecord, { kind: 'writer' }>).writer)).toEqual([1]);
    expect(b.batches.map((x) => x.writer)).toEqual([1, 1, 1, 0, 0, 1]);
    const { problem, chain } = verifyBytes(b.bytes());
    expect(problem).toBeNull();
    expect(chain.maxWriter).toBe(1);
    // A journal whose batches after the first are all writer 0 verifies too.
    const offline = new JournalBuilder();
    offline.add([firstCheckpoint(), writerRecord(1)]);
    offline.add([gateRecord('gap', { cause: 'torn_tail', lastGoodSeq: 2, discardedBytes: 7 })], { writer: 0 });
    expect(verifyBytes(offline.bytes())).toMatchObject({ problem: null, chain: { maxWriter: 1 } });
  });

  it('a writer record naming writer 0 is refused: offline tools never write one, and copies number themselves from 1', () => {
    const reason = 'a writer record names writer 0, which is reserved for offline operator tools';
    // The writer refuses to produce one, in the first batch or later.
    expect(() => new JournalBuilder({ writer: 0 }).add([firstCheckpoint(), writerRecord(0)])).toThrow(`has an invalid record at seq 2 (${reason})`);
    const b = smallJournal(1);
    expect(() => b.add([writerRecord(0)], { writer: 0 })).toThrow(JournalChainError);
    // Read back, a writer-0 record with a valid hash is damage at its seq.
    const z = b.chain.head as Digest;
    const forgedWriter = rehash({ v: 0, kind: 'writer', seq: b.chain.headSeq + 1, ts: T0, writer: 0, writerId: 'w0', generation: 7, fingerprint: digestTag('sha384', 'f1'), manifest: null, mode: 'enforce', mcpack: '2.0.0', node: '22.23.3', prev: z, hash: z }, 'sha384');
    b.raw([forgedWriter], { writer: 0 });
    expect(verifyBytes(b.bytes()).problem).toEqual({ kind: 'shape', seq: b.chain.headSeq + 1, detail: `has an invalid record at seq ${b.chain.headSeq + 1} (${reason})` });
    // Writer 1 is the lowest a copy may record.
    expect(() => new JournalBuilder().add([firstCheckpoint(), writerRecord(1)])).not.toThrow();
  });
});
