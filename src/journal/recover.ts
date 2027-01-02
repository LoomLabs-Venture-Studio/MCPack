/**
 * Streaming recovery, the torn tail and the damaged-journal refusal (ADR-001
 * §4.5; 19-FORMAT-DRAFT §2.6, §11.1; T-C1 … T-C3, T-C5; plan 19-04).
 *
 * **Reading.** The journal is read batch by batch through `FileOps.readAt`,
 * never whole: one header buffer, one payload buffer that grows to the
 * largest batch (at most 4 MiB), and one 1 MiB scan buffer, reused for the
 * whole file. Each batch is checked as {@link JournalChain.acceptBatch} says
 * (checksums and framing first) and handed to `onBatch`, then dropped.
 *
 * **A torn tail** (§2.6, ADR-001 §4.5) is the bytes from the first invalid
 * batch to the end of the file, and only when all of these hold:
 * - a valid batch comes before it (a non-empty journal whose first batch is
 *   invalid, as after a CRLF conversion, refuses);
 * - the batch is invalid the way a crash leaves one: a missing or unreadable
 *   header, or a payload that is cut short or fails its checksum. A batch
 *   whose checksums are valid was written whole, so anything wrong inside it
 *   (unknown flags, a chain break, duplicate keys, a repeated seq) is damage;
 * - it doesn't start inside the compaction snapshot the file opens with
 *   (`JournalChain.snapshotProblem`): a snapshot is flushed whole before it
 *   replaces the journal, so a crash never leaves part of one;
 * - no whole batch appears anywhere after it, at any byte offset: one whose
 *   header and payload pass their checksums, whatever its flags, format,
 *   limits or framing say. One that this version can't read is listed with
 *   the IDs of the records it can;
 * - it is at most one batch: 4 MiB of payload and its 44-byte header;
 * - when its header is readable: it is the next batch (its first seq follows
 *   the last good one) and only NUL bytes follow its declared end.
 *
 * **The search never takes a caller's text for a header.** Goals, tool names,
 * arguments and other strings a caller chose are in the payload as they are,
 * and a checksum has no key, so a valid one proves nothing about who wrote the
 * bytes. {@link BatchReader.findHeader} therefore also needs a byte that no
 * text holds ({@link TEXT_BYTE_MIN}) or, where the format number could be
 * text, other bytes that text can't put there ({@link textCanSpell}). A newer
 * format's header needs the first in any place ({@link isNewerFormat}).
 *
 * {@link recover} copies a torn tail to `quarantine/torn-<first seq>-<unix
 * ms>.bin` and `fsync`s the copy, then truncates the journal, `fsync`s it and
 * its directory, and returns the `gap` record for the caller to append before
 * serving. **Anything else refuses startup** with {@link JournalDamagedError}:
 * where the damage is, the discard list (every complete batch from the damage
 * on, with the calls, holds, approvals and quota changes it recorded, by ID
 * only), its digest, and both recovery commands (§11.1). The file is left
 * untouched. A file that ends before its snapshot does is damaged at its end
 * (`snapshot_incomplete`): the discard list is empty, and accepting the
 * truncation accepts the loss of the snapshot's missing records.
 *
 * The caller holds the write lock (or the presence lock exclusively).
 * {@link lookForNewerFormat} needs no lock: a start and the offline commands
 * ask it first, so an older copy that is started again and again beside a
 * newer one takes no lock from it.
 *
 * @since v2.0 (Phase 19)
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { canonicalise } from '../canonical.js';
import type { Digest } from '../crypto/digest.js';
import type { HashSetting } from '../state/store.js';
import { JournalChain, type BatchProblem, type ChainOptions, type SettingChange } from './chain.js';
import { batchChecksum } from './checksum.js';
import { createFileDurably } from './dir.js';
import type { FileOps } from './fileops.js';
import {
  BATCH_MAGIC,
  decodeHeader,
  decodePayload,
  decodeRecord,
  FRAME_PREFIX_BYTES,
  HEADER_BYTES,
  isUnknownPhase,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
  MAX_SEQ,
  type BatchHeader,
  type DecodedHeader,
  type HeaderProblem,
  type JournalRecord,
  type PayloadProblem,
  FORMAT_VERSION,
  READ_FORMATS,
} from './format.js';

/** The longest tail that can be a torn tail: one batch, its header and the 4 MiB payload limit (§2.6). @since v2.0 (Phase 19) */
export const TORN_TAIL_MAX_BYTES: number = HEADER_BYTES + MAX_PAYLOAD_BYTES;

/** The scan buffer: how much of the file is searched for batch markers per read. */
const SCAN_CHUNK = 1024 * 1024;

/**
 * The lowest byte a record's text can hold: canonical JSON escapes every
 * control character, and everything else in it is a space or above. A header
 * is taken for one only with a byte below it where it keeps the high half of
 * its format number (byte 5), so every format up to 8,191 is found and no
 * text is. Old payload can sit anywhere, right after the last good batch too
 * (an offline write stopped between its flush and its cut), so no place is
 * trusted on a checksum alone. For the search:
 * - in a payload, a marker can only be inside a string, and at least the
 *   string's closing quote and a bracket come after it, so bytes 4 and 5 are
 *   text, never the length before the next record;
 * - where the disk lost a block, NULs may follow a marker. If they start at
 *   byte 5, everything after byte 4 is NUL, the checksum too, and no byte 4
 *   makes that checksum right.
 */
const TEXT_BYTE_MIN = 0x20;

/**
 * Whether a caller's text in a torn batch can be what stands at `at` with a
 * marker and a right header checksum. Not with a control character in byte 5
 * ({@link TEXT_BYTE_MIN}). With text there, the rest tells: a real header has
 * a NUL in byte 27 (the top of its payload's length, under 16 MiB) and in
 * byte 35 (the top of its time), and checksums (bytes 36 to 43) that aren't
 * all NUL. Text has no NUL, so what follows it would have to put them there:
 * - a lost block runs on past the header, so the checksums are NUL too;
 * - the length before the next record can reach byte 27, but then that
 *   record's own text, 8 bytes or more of it, is in byte 35.
 */
function textCanSpell(bytes: Buffer, at: number): boolean {
  if ((bytes[at + 5] as number) < TEXT_BYTE_MIN) return false;
  return bytes[at + 27] !== 0 || bytes[at + 35] !== 0 || bytes.readBigUInt64LE(at + 36) === 0n;
}

/** The payload buffer's first size; it doubles as needed, up to one batch. */
const MIN_PAYLOAD_BUFFER = 64 * 1024;

// ── Results ──────────────────────────────────────────────────────────────────

/**
 * The `gap` record a repaired torn tail needs (§3.4), without what the
 * caller adds (`v`, `ts`, `decisionId`, `policyHash`) or the chain fields.
 *
 * @since v2.0 (Phase 19)
 */
export interface GapInput {
  readonly phase: 'gap';
  readonly cause: 'torn_tail';
  /** The last seq kept. */
  readonly lastGoodSeq: number;
  readonly discardedBytes: number;
  /** The quarantine file, relative to the journal directory. */
  readonly quarantineFile: string;
}

/**
 * A batch read during recovery, for the caller to apply to its state view.
 *
 * @since v2.0 (Phase 19)
 */
export interface RecoveredBatch {
  readonly offset: number;
  readonly header: BatchHeader;
  readonly records: readonly JournalRecord[];
}

/**
 * What a read of the journal found, damage or not.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalSummary {
  /** Valid batches and records read. */
  readonly batches: number;
  readonly records: number;
  /** The file's length (after a repair, the truncated length). */
  readonly bytes: number;
  readonly headSeq: number;
  readonly head: Digest | null;
  readonly evidenceSeq: number;
  readonly evidenceHead: Digest | null;
  /** The setting for the next record, and every change since the file's first record. */
  readonly setting: HashSetting | null;
  readonly history: readonly SettingChange[];
  /** The last and highest batch header times (the gate clock's high-water mark, D-19-18). */
  readonly lastTime: number | null;
  readonly maxTime: number | null;
  /** The highest writer number in a batch header. */
  readonly maxWriter: number | null;
}

/**
 * Outcome of {@link recover}.
 *
 * @since v2.0 (Phase 19)
 */
export interface RecoveryResult extends JournalSummary {
  readonly status: 'empty' | 'clean' | 'repaired';
  /** The chain after the last good batch, to continue writing from. */
  readonly chain: JournalChain;
  /** After a repair: the `gap` record to append before serving. */
  readonly gap: GapInput | null;
}

/**
 * What made a batch invalid: a header problem, a payload that runs past the
 * end of the file (`incomplete`), a payload problem, or a problem with the
 * batch's contents. `journal_lost` is `mcpack journal verify`'s only: an empty
 * journal beside a kept file.
 *
 * @since v2.0 (Phase 19)
 */
export type DamageKind = HeaderProblem | 'incomplete' | PayloadProblem | BatchProblem['kind'] | 'newer_format' | 'journal_lost';

/**
 * The first invalid batch of a journal that isn't a torn tail.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalDamage {
  /** Byte offset of the first invalid batch. */
  readonly offset: number;
  readonly kind: DamageKind;
  /** The batch's seq range and writer, when its header is readable. */
  readonly batch: { readonly firstSeq: number; readonly lastSeq: number; readonly writer: number } | null;
  /** The last good seq: a truncation keeps everything up to it. */
  readonly afterSeq: number;
  /** "batch seq 2040–2047 from writer 3 fails its checksum, and valid batches follow it". */
  readonly description: string;
}

/**
 * One complete batch a truncation would discard, IDs only (no arguments or
 * identities). Or, behind the damage, one that was written whole and that this
 * version can't read ({@link unreadableBecause}): then the IDs are those of
 * the records it can.
 *
 * @since v2.0 (Phase 19)
 */
export interface DiscardedBatch {
  readonly offset: number;
  readonly bytes: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly writer: number;
  readonly time: number;
  readonly payloadCrc: number;
  /** Decision IDs of call records (`authorized`, `completed`, `denied`, `uncertain`, `plan`). */
  readonly calls: readonly string[];
  /** Hold IDs of `held` and `expired` records. */
  readonly holds: readonly string[];
  /** Decision IDs of `approval` and `dead_letter` records. */
  readonly approvals: readonly string[];
  /** State keys of quota records written ({@link QUOTA_KEY_PREFIXES}). */
  readonly quotaChanges: readonly string[];
}

/**
 * Every whole batch a truncation after `afterSeq` would discard. Its
 * {@link discardListDigest} is what `accept-truncation` must be given.
 *
 * @since v2.0 (Phase 19)
 */
export interface DiscardList {
  readonly v: 1;
  /** The journal file's name in its directory. */
  readonly journal: string;
  readonly afterSeq: number;
  /** Where the file would be cut. */
  readonly truncateAt: number;
  /** The file's length when listed. */
  readonly fileBytes: number;
  readonly batches: readonly DiscardedBatch[];
}

/**
 * A read-only check of a journal ({@link inspectJournal}): the summary, and
 * a torn tail recovery would repair, or the damage that refuses startup.
 *
 * @since v2.0 (Phase 19)
 */
export interface JournalReport extends JournalSummary {
  readonly tornTail: { readonly offset: number; readonly bytes: number } | null;
  readonly damage: JournalDamage | null;
  readonly discard: DiscardList | null;
  readonly discardDigest: Digest | null;
  /**
   * The §11.1 refusal, when damaged. For a newer format (`damage.kind` is
   * `newer_format`): the newer-version text, with no discard list or digest.
   */
  readonly message: string | null;
}

/**
 * Options of {@link recover} and {@link inspectJournal}.
 *
 * @since v2.0 (Phase 19)
 */
export interface RecoveryOptions {
  /** Passed to the chain (the store's state tag source). */
  readonly chainOptions?: ChainOptions;
  /** Called with each valid batch, in order, before the next is read. */
  readonly onBatch?: (batch: RecoveredBatch) => void | Promise<void>;
  /** Unix ms for the quarantine file's name. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Continue from `offset` with `chain`, the state after the bytes before it,
   * instead of reading from the start: catch-up under the write lock (19-08)
   * reads only other copies' batches. `chain` is advanced in place.
   */
  readonly resume?: { readonly offset: number; readonly chain: JournalChain };
}

// ── The refusal ──────────────────────────────────────────────────────────────

/**
 * Startup refused: the journal is damaged beyond a torn tail (§11.1). The
 * message names the damage, the discard list's counts and digest, and both
 * commands with real values.
 *
 * @since v2.0 (Phase 19)
 */
export class JournalDamagedError extends Error {
  readonly code = 'MCPACK_JOURNAL_DAMAGED';
  readonly damage: JournalDamage;
  readonly discard: DiscardList;
  readonly discardDigest: Digest;

  constructor(message: string, damage: JournalDamage, discard: DiscardList, discardDigest: Digest) {
    super(message);
    this.name = 'JournalDamagedError';
    this.damage = damage;
    this.discard = discard;
    this.discardDigest = discardDigest;
  }
}

/**
 * A batch's format is above what this version reads: the work of a newer
 * MCPack, never damage and never a torn tail, so no truncation is offered
 * (21A, §4; CTO round 4). `format` is the number in the header.
 *
 * @since v2.0 (Phase 21)
 */
export class JournalNewerFormatError extends Error {
  readonly code = 'MCPACK_JOURNAL_NEWER_FORMAT';
  readonly format: number;
  readonly offset: number;

  constructor(format: number, offset: number) {
    super(newerFormatMessage(format));
    this.name = 'JournalNewerFormatError';
    this.format = format;
    this.offset = offset;
  }
}

/**
 * The refusal for a journal written by a newer MCPack, word for word as 21A
 * §4 gives it. Startup, `mcpack journal verify`, `accept-truncation` and the
 * other offline commands print it, and offer neither option of
 * {@link damagedJournalMessage}.
 *
 * @since v2.0 (Phase 21)
 */
export function newerFormatMessage(format: number): string {
  return `MCPack: the journal was written by a newer version of MCPack (format ${format}); this version reads formats ${andList(READ_FORMATS)}. Upgrade this copy or stop it.`;
}

/**
 * `sha384:` and the hex of SHA-384 over the canonical JSON of the list.
 *
 * @since v2.0 (Phase 19)
 */
export function discardListDigest(list: DiscardList): Digest {
  return `sha384:${createHash('sha384').update(canonicalise(list, { undefinedMembers: 'omit' }), 'utf8').digest('hex')}`;
}

/** A path as one shell word: as is when plain, else single-quoted. */
function shellWord(path: string): string {
  return /^[A-Za-z0-9_/.,:@%+=-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

function seqRange(first: number, last: number): string {
  return first === last ? `seq ${first}` : `seq ${first}–${last}`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function andList(items: readonly number[]): string {
  return items.length === 1 ? `${items[0]}` : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Distinct IDs across the batches. */
function distinct(batches: readonly DiscardedBatch[], pick: (b: DiscardedBatch) => readonly string[]): number {
  const all = new Set<string>();
  for (const b of batches) for (const id of pick(b)) all.add(id);
  return all.size;
}

/**
 * The damaged-journal refusal, word for word as §11.1 gives it. When the
 * first batch is damaged (`afterSeq` 0), a truncation would keep nothing and
 * `mcpack journal accept-truncation` refuses `--after-seq 0` (19-10): the
 * truncation's lines (what it discards, its digest) are left out, and
 * Option 2 gives the advice `mcpack journal verify` prints instead, a new
 * history. Option 1 is the same in both.
 *
 * @since v2.0 (Phase 19)
 */
export function damagedJournalMessage(journalPath: string, damage: JournalDamage, list: DiscardList, digest: Digest): string {
  const dir = shellWord(dirname(journalPath));
  const opening = [
    "MCPack: the journal is damaged and the gate won't start.",
    `  Damage: ${list.journal}, byte offset ${damage.offset}: ${damage.description}.`,
  ];
  const restore = ['  Option 1, restore from a backup, then start again:', `    mcpack journal restore ${dir} --from BACKUP_DIR`];
  if (damage.afterSeq === 0) {
    return [
      ...opening,
      ...restore,
      "  Option 2, accepting a truncation, isn't available: the first batch is damaged, so nothing valid remains to keep.",
      '    To start a new history instead, stop every copy and move the journal directory away.',
    ].join('\n');
  }
  const batches = list.batches;
  let discards: string;
  if (batches.length === 0) {
    discards = 'discards no acknowledged batches:';
  } else {
    const first = Math.min(...batches.map((b) => b.firstSeq));
    const last = Math.max(...batches.map((b) => b.lastSeq));
    const writers = [...new Set(batches.map((b) => b.writer))].sort((a, b) => a - b);
    discards =
      `discards ${count(batches.length, 'acknowledged batch', 'acknowledged batches')}, ${seqRange(first, last)} ` +
      `(${writers.length === 1 ? 'writer' : 'writers'} ${andList(writers)}):`;
  }
  const counts = [
    count(distinct(batches, (b) => b.calls), 'call', 'calls'),
    count(distinct(batches, (b) => b.holds), 'hold', 'holds'),
    count(distinct(batches, (b) => b.approvals), 'approval', 'approvals'),
    count(distinct(batches, (b) => b.quotaChanges), 'quota change', 'quota changes'),
  ].join(', ');
  return [
    ...opening,
    `  Accepting a truncation ${discards}`,
    `    ${counts}. IDs: mcpack journal verify ${dir}`,
    `    Discard-list digest: ${digest}`,
    ...restore,
    '  Option 2, accept exactly the listed truncation, then start again:',
    `    mcpack journal accept-truncation ${dir} --after-seq ${damage.afterSeq} --discard-digest ${digest}`,
  ].join('\n');
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** A batch whose checksums and framing are valid; from {@link BatchReader.whole}, whose checksums are. */
interface CompleteBatch {
  readonly header: BatchHeader;
  readonly frames: readonly Uint8Array[];
}

/**
 * The journal's reader: reused buffers, so memory stays at about one batch
 * whatever the file's size (JR-6).
 */
class BatchReader {
  readonly #ops: FileOps;
  readonly #fd: number;
  readonly size: number;
  readonly #header = Buffer.alloc(HEADER_BYTES);
  #payload: Buffer = Buffer.alloc(0);
  #scan: Buffer | null = null;

  constructor(ops: FileOps, fd: number, size: number) {
    this.#ops = ops;
    this.#fd = fd;
    this.size = size;
  }

  async header(offset: number): Promise<DecodedHeader> {
    const n = await this.#ops.readAt(this.#fd, this.#header, offset);
    return n < HEADER_BYTES ? { ok: false, problem: 'short' } : decodeHeader(this.#header);
  }

  /** `length` bytes at `offset`, in the payload buffer (valid until the next call). */
  async payload(offset: number, length: number): Promise<Uint8Array> {
    if (this.#payload.length < length) {
      let size = Math.max(MIN_PAYLOAD_BUFFER, this.#payload.length);
      while (size < length) size *= 2;
      this.#payload = Buffer.allocUnsafe(Math.min(size, MAX_PAYLOAD_BYTES));
    }
    const view = this.#payload.subarray(0, length);
    await this.#ops.readAt(this.#fd, view, offset);
    return view;
  }

  /** Up to one scan chunk at `offset`, in the scan buffer (valid until the next call). What a file cut meanwhile no longer holds reads as NUL. */
  async chunk(offset: number): Promise<Buffer> {
    this.#scan ??= Buffer.allocUnsafe(SCAN_CHUNK);
    const view = this.#scan.subarray(0, Math.min(SCAN_CHUNK, this.size - offset));
    view.fill(0, await this.#ops.readAt(this.#fd, view, offset));
    return view;
  }

  /** The batch at `offset` if its header, checksums and framing are valid. */
  async complete(offset: number): Promise<CompleteBatch | { readonly problem: HeaderProblem | 'incomplete' | PayloadProblem; readonly header?: BatchHeader; readonly decoded?: DecodedHeader }> {
    const decoded = await this.header(offset);
    if (!decoded.ok) return { problem: decoded.problem, decoded };
    const header = decoded.header;
    if (offset + HEADER_BYTES + header.payloadBytes > this.size) return { problem: 'incomplete', header };
    const payload = await this.payload(offset + HEADER_BYTES, header.payloadBytes);
    const frames = decodePayload(header, payload);
    if (!frames.ok) return { problem: frames.problem, header };
    return { header, frames: frames.frames };
  }

  /**
   * The batch at `offset` when it was written whole, which its two checksums
   * tell, whatever its flags, format, limits and framing say: its header's
   * fields as written and its frames up to where the framing breaks. Else
   * null, and for a payload over the limit: no tail that holds one is short
   * enough to be a torn one.
   */
  async whole(offset: number): Promise<CompleteBatch | null> {
    const decoded = await this.header(offset);
    if (!decoded.ok && decoded.fields === undefined) return null;
    const h = this.#header;
    const header: BatchHeader = {
      format: h.readUInt16LE(4),
      writer: h.readUInt32LE(8),
      firstSeq: Number(h.readBigUInt64LE(12)),
      count: h.readUInt32LE(20),
      payloadBytes: h.readUInt32LE(24),
      time: Number(h.readBigUInt64LE(28)),
      payloadCrc: h.readUInt32LE(36),
      headerCrc: h.readUInt32LE(40),
    };
    if (header.payloadBytes > MAX_PAYLOAD_BYTES || offset + HEADER_BYTES + header.payloadBytes > this.size) return null;
    const payload = await this.payload(offset + HEADER_BYTES, header.payloadBytes);
    if (batchChecksum(payload) !== header.payloadCrc) return null;
    const view = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
    const frames: Uint8Array[] = [];
    for (let at = 0; at + FRAME_PREFIX_BYTES <= view.length; ) {
      const end = at + FRAME_PREFIX_BYTES + view.readUInt32LE(at);
      if (end > view.length) break;
      frames.push(view.subarray(at + FRAME_PREFIX_BYTES, end));
      at = end;
    }
    return { header, frames };
  }

  /**
   * The next batch header at or after `from`, at any byte offset, or null: a
   * marker, bytes that can't be text ({@link textCanSpell}) and a
   * valid header checksum. Everything is checked in the scan buffer, so bytes
   * full of markers cost no more reads than any others. Each chunk after the
   * first starts 43 bytes before the previous one ended, so a header that
   * straddles two is found. With `newerOnly`, the next header of a newer
   * format: every other one is passed over in the same reads.
   */
  async findHeader(from: number, newerOnly = false): Promise<{ readonly offset: number; readonly decoded: DecodedHeader } | null> {
    for (let at = from; at + HEADER_BYTES <= this.size; at += SCAN_CHUNK - (HEADER_BYTES - 1)) {
      const chunk = await this.chunk(at);
      for (let i = chunk.indexOf(BATCH_MAGIC); i >= 0 && i + HEADER_BYTES <= chunk.length; i = chunk.indexOf(BATCH_MAGIC, i + 1)) {
        if (textCanSpell(chunk, i)) continue;
        const decoded = decodeHeader(chunk.subarray(i, i + HEADER_BYTES));
        if (newerOnly ? newerFormatIn(decoded, at + i) !== null : decoded.ok || decoded.problem !== 'header_checksum') return { offset: at + i, decoded };
      }
    }
    return null;
  }

  /** Whether every byte in [from, size) is NUL. */
  async allNul(from: number): Promise<boolean> {
    for (let at = from; at < this.size; ) {
      const chunk = await this.chunk(at);
      for (const byte of chunk) if (byte !== 0) return false;
      at += chunk.length;
    }
    return true;
  }
}

function isComplete(value: Awaited<ReturnType<BatchReader['complete']>>): value is CompleteBatch {
  return 'frames' in value;
}

/** The first invalid batch the forward scan met. */
interface Invalid {
  readonly offset: number;
  readonly kind: DamageKind;
  readonly header: BatchHeader | null;
  readonly decoded: DecodedHeader | null;
  readonly problem: BatchProblem | null;
}

/** Reads valid batches from `offset`; stops at the first invalid one, or at the end of a file that ends inside its snapshot. */
async function scanForward(reader: BatchReader, chain: JournalChain, onBatch: RecoveryOptions['onBatch'], start = 0): Promise<Invalid | null> {
  let offset = start;
  while (offset < reader.size) {
    const batch = await reader.complete(offset);
    if (!isComplete(batch)) {
      return { offset, kind: batch.problem, header: batch.header ?? null, decoded: batch.decoded ?? null, problem: null };
    }
    const check = chain.acceptBatch(batch.header, batch.frames);
    if (!check.ok) return { offset, kind: check.problem.kind, header: batch.header, decoded: null, problem: check.problem };
    await onBatch?.({ offset, header: batch.header, records: check.records });
    offset += HEADER_BYTES + batch.header.payloadBytes;
  }
  const cut = chain.snapshotProblem;
  if (cut === null) return null;
  const problem: BatchProblem = { kind: 'snapshot_incomplete', seq: null, detail: `is missing: ${cut}` };
  return { offset, kind: problem.kind, header: null, decoded: null, problem };
}

/** Beside each listed batch, never in it: the list's digest covers every field of the list. */
const LATER_PHASES = new WeakMap<DiscardedBatch, readonly string[]>();

/**
 * The phases this version doesn't know among a listed batch's evidence, one
 * entry per record.
 *
 * @since v2.0 (Phase 21)
 */
export function unknownPhasesOf(batch: DiscardedBatch): readonly string[] {
  return LATER_PHASES.get(batch) ?? [];
}

/** Beside each listed batch that this version can't read, as {@link LATER_PHASES} is. */
const UNREADABLE = new WeakMap<DiscardedBatch, string>();

/**
 * Why this version can't read a listed batch that was written whole ("has
 * unknown flags 0x0008"), or null when it can. Such a batch may have recorded
 * more than its entry names.
 *
 * @since v2.0 (Phase 22)
 */
export function unreadableBecause(batch: DiscardedBatch): string | null {
  return UNREADABLE.get(batch) ?? null;
}

/** The phases whose records count as calls, holds and approvals in a discard list. */
const CALL_PHASES: ReadonlySet<string> = new Set(['authorized', 'completed', 'denied', 'uncertain', 'plan']);
const HOLD_PHASES: ReadonlySet<string> = new Set(['held', 'expired']);
const APPROVAL_PHASES: ReadonlySet<string> = new Set(['approval', 'dead_letter']);

/**
 * State key prefixes of quota records (Phase 18's state view: usage and
 * rolling windows, admission counters, plans and what they have used,
 * operations and their reservations). **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export const QUOTA_KEY_PREFIXES: readonly string[] = Object.freeze(['usage/', 'rolling/', 'admission/', 'plan/', 'op/']);

function describeBatch(offset: number, batch: CompleteBatch): DiscardedBatch {
  const calls = new Set<string>();
  const holds = new Set<string>();
  const approvals = new Set<string>();
  const quota = new Set<string>();
  const later: string[] = [];
  for (const frame of batch.frames) {
    const decoded = decodeRecord(frame);
    if (!decoded.ok) continue;
    const record = decoded.record;
    if (record.kind === 'state') {
      if (QUOTA_KEY_PREFIXES.some((prefix) => record.key.startsWith(prefix))) quota.add(record.key);
    } else if (record.kind === 'evidence') {
      const e = record.record as unknown as Readonly<Record<string, unknown>>;
      const decisionId = e['decisionId'];
      const holdId = e['holdId'];
      if (isUnknownPhase(record.record.phase)) later.push(record.record.phase);
      if (CALL_PHASES.has(record.record.phase) && typeof decisionId === 'string') calls.add(decisionId);
      if (HOLD_PHASES.has(record.record.phase) && typeof holdId === 'string') holds.add(holdId);
      if (APPROVAL_PHASES.has(record.record.phase) && typeof decisionId === 'string') approvals.add(decisionId);
    }
  }
  const h = batch.header;
  const listed: DiscardedBatch = {
    offset,
    bytes: HEADER_BYTES + h.payloadBytes,
    firstSeq: h.firstSeq,
    lastSeq: h.firstSeq + h.count - 1,
    writer: h.writer,
    time: h.time,
    payloadCrc: h.payloadCrc,
    calls: [...calls],
    holds: [...holds],
    approvals: [...approvals],
    quotaChanges: [...quota],
  };
  LATER_PHASES.set(listed, later);
  return listed;
}

/** A batch of a format above what this version reads. */
interface NewerBatch {
  readonly format: number;
  readonly offset: number;
}

/**
 * Whether a header's format number is a newer MCPack's: above what this
 * version writes, and one no text spells (below 8,192, {@link TEXT_BYTE_MIN}).
 *
 * @since v2.0 (Phase 21)
 */
export function isNewerFormat(format: number): boolean {
  return format > FORMAT_VERSION && format >>> 8 < TEXT_BYTE_MIN;
}

/** The newer format a header names, if it does. Its checksum is valid ({@link decodeHeader}). */
function newerFormatIn(decoded: DecodedHeader | null, offset: number): NewerBatch | null {
  if (decoded === null || decoded.ok || decoded.problem !== 'format' || decoded.fields === undefined) return null;
  return isNewerFormat(decoded.fields.format) ? { format: decoded.fields.format, offset } : null;
}

/** Whether a header's numbers, whose checksum is valid, can name a batch's records: its seq range and time are within the format's limits. */
function namesRecords({ firstSeq, count, time }: BatchHeader): boolean {
  return count >= 1 && count <= MAX_RECORDS && firstSeq >= 1 && firstSeq <= MAX_SEQ - count + 1 && time <= MAX_SEQ;
}

/** The batches a search found ({@link batchesFrom}). */
interface FoundBatches {
  /** For the discard list: every complete batch, and each unreadable one whose header names its records. */
  readonly batches: readonly DiscardedBatch[];
  /** Whether one of them is complete. */
  readonly complete: boolean;
  /** The first batch behind `from` that was written whole and that this version can't read. */
  readonly unreadable: Invalid | null;
  readonly newer: NewerBatch | null;
}

/**
 * Every whole batch at or after `from`, and the first header of a newer
 * format outside the complete ones, found at any byte offset. A header whose
 * batch isn't complete doesn't say where the next one starts (bytes may be
 * missing from its payload), so the search goes on right after its first byte.
 * An unreadable batch at `from` itself is the damage, which the refusal
 * describes, so it isn't listed.
 */
async function batchesFrom(reader: BatchReader, from: number): Promise<FoundBatches> {
  const batches: DiscardedBatch[] = [];
  let complete = false;
  let unreadable: Invalid | null = null;
  let newer: NewerBatch | null = null;
  for (let at = from; ; ) {
    const found = await reader.findHeader(at);
    if (found === null) return { batches, complete, unreadable, newer };
    const { offset } = found;
    const newerHere = newerFormatIn(found.decoded, offset);
    newer ??= newerHere;
    const batch = await reader.complete(offset);
    if (isComplete(batch)) {
      batches.push(describeBatch(offset, batch));
      complete = true;
      at = offset + HEADER_BYTES + batch.header.payloadBytes;
      continue;
    }
    at = offset + 1;
    if (offset === from || newerHere !== null) continue;
    const whole = await reader.whole(offset);
    if (whole === null) continue;
    const invalid: Invalid = { offset, kind: batch.problem, header: batch.header ?? null, decoded: batch.decoded ?? null, problem: null };
    unreadable ??= invalid;
    if (!namesRecords(whole.header)) continue;
    const listed = describeBatch(offset, whole);
    UNREADABLE.set(listed, predicateOf(invalid));
    batches.push(listed);
  }
}

function makeDiscardList(journalPath: string, afterSeq: number, truncateAt: number, size: number, batches: readonly DiscardedBatch[]): DiscardList {
  return { v: 1, journal: basename(journalPath), afterSeq, truncateAt, fileBytes: size, batches };
}

const TEAR_KINDS: ReadonlySet<DamageKind> = new Set<DamageKind>(['short', 'magic', 'header_checksum', 'incomplete', 'payload_checksum']);

const PREDICATE: Readonly<Partial<Record<DamageKind, string>>> = {
  short: 'is cut short (no complete header)',
  magic: "doesn't start with a batch marker",
  header_checksum: 'has a header that fails its checksum',
  limits: "has a header outside the format's limits",
  incomplete: 'is cut short (its payload runs past the end of the file)',
  payload_checksum: 'fails its checksum',
  framing: 'has invalid framing',
};

/** "batch seq A–B from writer W", or the batch's place when its header can't be read. */
function subjectOf(invalid: Invalid, afterSeq: number): { text: string; batch: JournalDamage['batch'] } {
  let fields: { firstSeq: number; count: number; writer: number } | null = invalid.header;
  const decoded = invalid.decoded;
  if (fields === null && decoded !== null && !decoded.ok && decoded.fields !== undefined) {
    const f = decoded.fields;
    if (f.count >= 1 && f.count <= MAX_RECORDS && f.firstSeq >= 1 && f.firstSeq <= MAX_SEQ - f.count + 1) fields = f;
  }
  if (fields === null) {
    return { text: invalid.offset === 0 ? "the journal's first batch" : `the batch after seq ${afterSeq}`, batch: null };
  }
  const batch = { firstSeq: fields.firstSeq, lastSeq: fields.firstSeq + fields.count - 1, writer: fields.writer };
  return { text: `batch ${seqRange(batch.firstSeq, batch.lastSeq)} from writer ${batch.writer}`, batch };
}

function predicateOf(invalid: Invalid): string {
  if (invalid.problem !== null) return invalid.problem.detail;
  const decoded = invalid.decoded;
  if (invalid.kind === 'format' && decoded !== null && !decoded.ok && decoded.fields !== undefined) {
    return `has format ${decoded.fields.format}, which this version doesn't read`;
  }
  if (invalid.kind === 'flags' && decoded !== null && !decoded.ok && decoded.fields !== undefined) {
    return `has unknown flags 0x${decoded.fields.flags.toString(16).padStart(4, '0')}`;
  }
  return PREDICATE[invalid.kind] as string;
}

/** The tail's verdict: torn, or the damage with its discard list. */
type TailVerdict =
  | { readonly torn: true; readonly newer?: undefined; readonly offset: number; readonly bytes: number }
  | { readonly torn: false; readonly newer?: undefined; readonly damage: JournalDamage; readonly list: DiscardList; readonly digest: Digest; readonly message: string }
  | { readonly torn: false; readonly newer: NewerBatch };

async function judgeTail(journalPath: string, reader: BatchReader, invalid: Invalid, chain: JournalChain): Promise<TailVerdict> {
  const at = invalid.offset;
  const afterSeq = chain.headSeq;
  // A newer MCPack's batch is neither a torn tail nor damage: no discard list, no digest, nothing to accept (21A, §4).
  // Behind damage or a torn tail too: a newer batch that follows is never cut by a truncation.
  // The batch's own header is judged first: one of a newer format is that, however long the tail.
  const own = newerFormatIn(invalid.decoded, at);
  if (own !== null) return { torn: false, newer: own };
  const { batches, complete, unreadable, newer } = await batchesFrom(reader, at);
  if (newer !== null) return { torn: false, newer };
  const tail = reader.size - at;
  let why: string | null = null;
  if (TEAR_KINDS.has(invalid.kind)) {
    if (at === 0) why = 'no valid batch comes before it';
    else if (chain.snapshotProblem !== null) why = chain.snapshotProblem;
    else if (complete) why = 'valid batches follow it';
    else if (tail > TORN_TAIL_MAX_BYTES) why = `the damaged tail is ${tail} bytes, more than one batch (4 MiB)`;
    else if (invalid.header !== null && invalid.header.firstSeq !== afterSeq + 1) why = `it isn't the batch after seq ${afterSeq}`;
    else if (invalid.header !== null && !(await reader.allNul(at + HEADER_BYTES + invalid.header.payloadBytes))) {
      why = 'bytes other than NUL follow its end';
    } else if (unreadable !== null) why = `a whole batch follows it, at byte offset ${unreadable.offset}, that ${predicateOf(unreadable)}`;
    if (why === null) return { torn: true, offset: at, bytes: tail };
  }
  const subject = subjectOf(invalid, afterSeq);
  const description = `${subject.text} ${predicateOf(invalid)}${why === null ? '' : `, and ${why}`}`;
  const damage: JournalDamage = { offset: at, kind: invalid.kind, batch: subject.batch, afterSeq, description };
  const list = makeDiscardList(journalPath, afterSeq, at, reader.size, batches);
  const digest = discardListDigest(list);
  return { torn: false, damage, list, digest, message: damagedJournalMessage(journalPath, damage, list, digest) };
}

function summaryOf(chain: JournalChain, bytes: number): JournalSummary {
  return {
    batches: chain.batches,
    records: chain.records,
    bytes,
    headSeq: chain.headSeq,
    head: chain.head,
    evidenceSeq: chain.evidenceSeq,
    evidenceHead: chain.evidenceHead,
    setting: chain.setting,
    history: chain.history,
    lastTime: chain.lastTime,
    maxTime: chain.maxTime,
    maxWriter: chain.maxWriter,
  };
}

/** Runs `body` with the journal open, closing it after; a close error never hides the body's error. */
async function withJournal<T>(ops: FileOps, journalPath: string, flags: 'r' | 'r+', body: (reader: BatchReader, fd: number) => Promise<T>): Promise<T> {
  const fd = await ops.open(journalPath, flags);
  let result: T;
  try {
    const { size } = await ops.stat(journalPath);
    result = await body(new BatchReader(ops, fd, size), fd);
  } catch (error) {
    await ops.close(fd).catch(() => undefined);
    throw error;
  }
  await ops.close(fd);
  return result;
}

/**
 * Copies `[offset, end of file)` to `quarantine/<name>` and `fsync`s the copy,
 * then truncates the journal at `offset`, `fsync`s it and its directory. The
 * copy is durable before anything is cut. Resolves with the quarantine file's
 * path relative to the journal directory. Also for `accept-truncation`
 * (19-10, `accepted-<after seq>-<unix ms>.bin`).
 *
 * @since v2.0 (Phase 19)
 */
export async function cutJournalTail(
  ops: FileOps,
  journalPath: string,
  fd: number,
  offset: number,
  quarantineName: string,
): Promise<string> {
  const dir = dirname(journalPath);
  const relative = `quarantine/${quarantineName}`;
  const { size } = await ops.stat(journalPath);
  const reader = new BatchReader(ops, fd, size);
  const qfd = await createFileDurably(ops, join(dir, relative));
  try {
    for (let at = offset; at < size; ) {
      const chunk = await reader.chunk(at);
      await ops.appendAt(qfd, chunk, at - offset);
      at += chunk.length;
    }
    await ops.fsync(qfd);
  } catch (error) {
    await ops.close(qfd).catch(() => undefined);
    throw error;
  }
  await ops.close(qfd);
  await ops.ftruncate(fd, offset);
  await ops.fsync(fd);
  await ops.fsyncDir(dir);
  return relative;
}

/**
 * Recovery before accepting calls (ADR-001 §4.5): reads the journal batch by
 * batch, hands each valid batch to `onBatch`, repairs a torn tail (quarantine,
 * truncate, and a `gap` record returned for the caller to append), and throws
 * {@link JournalDamagedError} for any other damage, leaving the file
 * untouched. The journal must exist (an empty file is an empty journal).
 *
 * @since v2.0 (Phase 19)
 */
export async function recover(journalPath: string, fileOps: FileOps, options: RecoveryOptions = {}): Promise<RecoveryResult> {
  return withJournal(fileOps, journalPath, 'r+', async (reader, fd) => {
    const chain = options.resume?.chain ?? JournalChain.empty(options.chainOptions);
    const invalid = await scanForward(reader, chain, options.onBatch, options.resume?.offset);
    if (invalid === null) {
      return { ...summaryOf(chain, reader.size), status: reader.size === 0 ? 'empty' : 'clean', chain, gap: null };
    }
    const afterSeq = chain.headSeq;
    const verdict = await judgeTail(journalPath, reader, invalid, chain);
    if (verdict.newer !== undefined) throw new JournalNewerFormatError(verdict.newer.format, verdict.newer.offset);
    if (!verdict.torn) throw new JournalDamagedError(verdict.message, verdict.damage, verdict.list, verdict.digest);
    const now = options.now ?? Date.now;
    const quarantineFile = await cutJournalTail(fileOps, journalPath, fd, verdict.offset, `torn-${afterSeq + 1}-${now()}.bin`);
    const gap: GapInput = { phase: 'gap', cause: 'torn_tail', lastGoodSeq: afterSeq, discardedBytes: verdict.bytes, quarantineFile };
    return { ...summaryOf(chain, verdict.offset), status: 'repaired', chain, gap };
  });
}

/** How often a look reads again when the file was replaced meanwhile. */
const LOOK_ATTEMPTS = 3;

/**
 * The refusal {@link recover} would give because a newer MCPack wrote in this
 * journal, found by reading only and without a lock, or null. A start and the
 * offline commands ask before they take one: a supervisor restarts an older
 * copy for ever, and one that reads the journal under the write lock to learn
 * this keeps the newer copy from writing meanwhile.
 *
 * **Where it looks:** the file's first header (a newer version's compaction
 * rewrites the whole file in its format), then its last 4 MiB and 44 bytes,
 * the longest batch: a newer version is alone when it begins, so every batch
 * after its first is of its format too. So a look costs the same however long
 * the journal is, a few milliseconds. The next format must keep to that: until
 * its first compaction, a header of it starts in those last bytes, so no longer
 * batch and no reserved space ends the file (docs/journal.md).
 *
 * **It never refuses a journal `recover` would open.** In those bytes a
 * header is found as behind a torn batch: by its marker and checksum and by
 * a byte no text holds ({@link TEXT_BYTE_MIN}), so nothing in an older
 * batch's payload is taken for one, whole, torn or damaged. And `recover`
 * refuses for such a header wherever it is. What a look can't tell is null:
 * a file that can't be read, or one replaced under each of its reads.
 * Anything but a regular file isn't opened: opening a FIFO waits for a writer.
 * The read under the lock decides then, as it does for a batch written since.
 *
 * @since v2.0 (Phase 22)
 */
export async function lookForNewerFormat(journalPath: string, fileOps: FileOps): Promise<JournalNewerFormatError | null> {
  try {
    for (let attempt = 0; attempt < LOOK_ATTEMPTS; attempt += 1) {
      const before = await fileOps.stat(journalPath);
      if (!before.isFile()) return null;
      const newer = await withJournal(fileOps, journalPath, 'r', async (reader) => {
        const first = newerFormatIn(await reader.header(0), 0);
        if (first !== null) return first;
        const found = await reader.findHeader(Math.max(0, reader.size - TORN_TAIL_MAX_BYTES), true);
        return found === null ? null : newerFormatIn(found.decoded, found.offset);
      });
      if (newer === null) return null;
      // Of a file that was replaced (a compaction, a restored backup) it says nothing about the journal there now.
      const after = await fileOps.stat(journalPath);
      if (before.dev === after.dev && before.ino === after.ino) return new JournalNewerFormatError(newer.format, newer.offset);
    }
  } catch {
    // Whoever reads the journal under the lock meets the same error and reports it.
  }
  return null;
}

/**
 * The read-only form of {@link recover}, for `mcpack journal verify`
 * (19-10): the same checks, nothing written. A torn tail is reported, not
 * repaired; damage is reported with its discard list, digest and the §11.1
 * message, not thrown.
 *
 * @since v2.0 (Phase 19)
 */
export async function inspectJournal(journalPath: string, fileOps: FileOps, options: Omit<RecoveryOptions, 'now'> = {}): Promise<JournalReport> {
  return withJournal(fileOps, journalPath, 'r', async (reader) => {
    const chain = JournalChain.empty(options.chainOptions);
    const invalid = await scanForward(reader, chain, options.onBatch);
    const base = { ...summaryOf(chain, reader.size), tornTail: null, damage: null, discard: null, discardDigest: null, message: null };
    if (invalid === null) return base;
    const verdict = await judgeTail(journalPath, reader, invalid, chain);
    if (verdict.torn) return { ...base, tornTail: { offset: verdict.offset, bytes: verdict.bytes } };
    if (verdict.newer !== undefined) {
      // Not damage to repair: `damage` is set so a caller that only asks "is it intact" refuses, but it carries no discard list or digest.
      const message = newerFormatMessage(verdict.newer.format);
      const damage: JournalDamage = { offset: verdict.newer.offset, kind: 'newer_format', batch: null, afterSeq: chain.headSeq, description: message };
      return { ...base, damage, message };
    }
    return { ...base, damage: verdict.damage, discard: verdict.list, discardDigest: verdict.digest, message: verdict.message };
  });
}

/**
 * The discard list of a truncation after `afterSeq`, recomputed for
 * `mcpack journal accept-truncation` (19-10), which proceeds only if its
 * digest equals the one the refusal printed. The journal must verify up to
 * `afterSeq`, which must end a batch (0: cut everything). Throws an `Error`
 * with code `MCPACK_TRUNCATION_POINT` otherwise.
 *
 * @since v2.0 (Phase 19)
 */
export async function discardListAfter(
  journalPath: string,
  afterSeq: number,
  fileOps: FileOps,
  options: Pick<RecoveryOptions, 'chainOptions'> = {},
): Promise<{ readonly list: DiscardList; readonly digest: Digest; readonly truncateAt: number }> {
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw truncationPointError(`--after-seq must be a whole number from 0, not ${afterSeq}.`);
  return withJournal(fileOps, journalPath, 'r', async (reader) => {
    const chain = JournalChain.empty(options.chainOptions);
    let at = 0;
    while (chain.headSeq < afterSeq) {
      if (at >= reader.size) throw truncationPointError(`the journal ends at seq ${chain.headSeq}, before seq ${afterSeq}.`);
      const batch = await reader.complete(at);
      if (!isComplete(batch) || !chain.acceptBatch(batch.header, batch.frames).ok) {
        throw truncationPointError(`the journal is damaged after seq ${chain.headSeq}, before seq ${afterSeq}; a truncation keeps only verified batches.`);
      }
      at += HEADER_BYTES + batch.header.payloadBytes;
      if (chain.headSeq > afterSeq) {
        throw truncationPointError(`seq ${afterSeq} is inside the batch that ends at seq ${chain.headSeq}; truncate after a batch's last seq.`);
      }
    }
    const list = makeDiscardList(journalPath, afterSeq, at, reader.size, (await batchesFrom(reader, at)).batches);
    return { list, digest: discardListDigest(list), truncateAt: at };
  });
}

/** An `--after-seq` that isn't a verified batch boundary. */
function truncationPointError(text: string): Error {
  return Object.assign(new Error(`MCPack: ${text}`), { code: 'MCPACK_TRUNCATION_POINT' });
}
