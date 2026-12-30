/**
 * The journal file, format 1 (19-FORMAT-DRAFT §2.1–§2.3, signed off by the
 * board on 2026-12-09; ADR-001 §4.4 "Framing"; plan 19-04). Every batch is
 * written as format 3; formats 1 to 3 are read. Format 2 (21A, §4) differs from
 * format 1 only in the header's version number. Format 3 (2026-12-29) also lets
 * one record be longer than the others: the `carried` list ({@link CARRIED_KEY}).
 *
 * The journal is a sequence of **batches**, each valid only as a whole. All
 * integers are little-endian.
 *
 * - **Header** (44 bytes): `magic` `MCJ1` (0), `format` 1 to 3 (4), `flags` 0 (6),
 *   `writer` (8), `firstSeq` (12, u64), `count` (20), `payloadBytes` (24),
 *   `time` (28, u64, whole ms), `payloadCrc` (36), `headerCrc` (40, over bytes
 *   0–39). Both checksums are CRC-32 through {@link batchChecksum} (§2.5, the
 *   board's choice).
 * - **Payload**: `count` frames, each a 4-byte length then that many bytes of
 *   UTF-8 JSON in canonical form (RFC 8785, 19-FORMAT-DRAFT §2.4):
 *   {@link canonicalise} with `{ undefinedMembers: 'omit' }`, since records
 *   carry optional fields as `undefined`, which are left out. Frame *i* has
 *   sequence number `firstSeq + i`.
 * - **Limits**: at most 4 MiB of payload (`PERSISTED_LIMITS.batchBytes`),
 *   65,535 records, 17,408 bytes per frame (the 16 KiB record limit plus room
 *   for the chain fields), and every seq at most 2^53 − 1. In a format 3 batch
 *   the frame of the `carried` list may be as long as the batch allows.
 * - **Records** (§2.3): `state`, `event`, `writer` and `evidence`, each with
 *   exactly the keys §2.3 lists. The chain fields and their rules are
 *   `chain.ts`'s.
 *
 * Decoding never throws on bad bytes: it says what is wrong, so recovery can
 * tell a torn tail from damage (`recover.ts`). Encoding throws
 * {@link JournalLimitError} past a limit.
 *
 * @since v2.0 (Phase 19)
 */
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import { HASH_ALGS, type Digest, type HashAlg } from '../crypto/digest.js';
import { CALLER_PHASES, GATE_PHASES, type EvidencePhase, type HashSetting } from '../state/store.js';
import { batchChecksum } from './checksum.js';

// ── Constants ────────────────────────────────────────────────────────────────

/** `MCJ1`, the first four bytes of every batch. @since v2.0 (Phase 19) */
export const BATCH_MAGIC: Uint8Array = new Uint8Array([0x4d, 0x43, 0x4a, 0x31]);

/**
 * The journal format this module writes: every batch, snapshots and
 * compaction output included. Format 2 changed only this number (21A, §4), and
 * format 3 the length of one record ({@link LONG_CARRIED_FORMAT}):
 * `BATCH_MAGIC` and the layout are as in format 1, so older code refuses a
 * journal a newer format was written to. A later number must stay below 8,192:
 * recovery tells a newer header from a record's text by the number's high byte
 * (`recover.ts`).
 *
 * @since v2.0 (Phase 19; 2 from Phase 21, 3 from 2026-12-29)
 */
export const FORMAT_VERSION = 3;

/** The formats this module reads. A header above them is a newer MCPack's. @since v2.0 (Phase 21) */
export const READ_FORMATS: readonly number[] = Object.freeze([1, 2, 3]);

/** The first format whose `carried` list may be longer than {@link MAX_FRAME_BYTES}. @since v2.0 (Phase 22) */
const LONG_CARRIED_FORMAT = 3;

/** Batch header length. @since v2.0 (Phase 19) */
export const HEADER_BYTES = 44;

/** Most payload bytes in one batch: 4 MiB (`PERSISTED_LIMITS.batchBytes`). @since v2.0 (Phase 19) */
export const MAX_PAYLOAD_BYTES: number = PERSISTED_LIMITS.batchBytes;

/** Most records in one batch. @since v2.0 (Phase 19) */
export const MAX_RECORDS = 65_535;

/** Most bytes in one frame: the 16 KiB record limit plus room for the chain fields. One record may be longer: {@link CARRIED_KEY}. @since v2.0 (Phase 19) */
export const MAX_FRAME_BYTES = 17_408;

/**
 * The state key of the `carried` list (ADR-004 decision 9, red team RT-16;
 * board Q5): `{ "v": 0, "items": { "<id>": HashSetting } }`, an ID being a
 * hold ID or a window's state key. Its record is the only one whose frame may
 * be longer than {@link MAX_FRAME_BYTES}, up to what its batch holds, from
 * format 3 on: a key change lists every running limit by name. **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export const CARRIED_KEY = 'mcpack/carried';

/** Highest sequence number: 2^53 − 1. @since v2.0 (Phase 19) */
export const MAX_SEQ: number = Number.MAX_SAFE_INTEGER;

/**
 * Highest writer number (an unsigned 32-bit field).
 *
 * **Writer 0 is reserved for offline operator tools** (the `mcpack` bin's
 * `journal accept-truncation`, 19-10, and `journal clock-reset`, 19-14).
 * Their batches carry 0 in the header and write no `writer` record; copies
 * number themselves from 1, so a `writer` record naming 0 is refused. The
 * verifier never ties a batch's writer number to a `writer` record, so a
 * writer-0 batch verifies like any other, and it never raises
 * `JournalChain.maxWriter` above a copy's number.
 *
 * @since v2.0 (Phase 19)
 */
export const MAX_WRITER = 0xffff_ffff;

/** The length prefix of each frame. @since v2.0 (Phase 19) */
export const FRAME_PREFIX_BYTES = 4;

/** `v` of every record in format 1. @since v2.0 (Phase 19) */
export const RECORD_VERSION = 0;

/** The record kinds (§2.3). @since v2.0 (Phase 19) */
export const RECORD_KINDS = ['state', 'event', 'writer', 'evidence'] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/** The 14 evidence phases (§3), from the evidence record union: caller records, then gate records. @since v2.0 (Phase 19) */
export const EVIDENCE_PHASES = [...CALLER_PHASES, ...GATE_PHASES] as const;
export type EvidencePhaseName = EvidencePhase;

/** How a phase is written: 1 to 32 characters of `[a-z_]` (docs/contracts.md §9.1), those of later versions included. */
const PHASE = /^[a-z_]{1,32}$/;

/**
 * Whether `phase` is well formed and none of {@link EVIDENCE_PHASES}: a later
 * version's. Anything else that isn't a known phase (another case, an odd
 * character, more than 32, not a string) is malformed, never "unknown".
 *
 * @since v2.0 (Phase 21)
 */
export function isUnknownPhase(phase: unknown): phase is string {
  return typeof phase === 'string' && PHASE.test(phase) && !(EVIDENCE_PHASES as readonly string[]).includes(phase);
}

/**
 * Which side a shape check serves ({@link checkRecordShape}). A `reader`
 * takes an evidence record of a phase a later version added
 * ({@link isUnknownPhase}); the `writer`, for every record this copy puts in
 * a journal, refuses one.
 *
 * @since v2.0 (Phase 21)
 */
export type ShapeSide = 'reader' | 'writer';

/** Why a `checkpoint` record was written (§3.4). @since v2.0 (Phase 19) */
export const CHECKPOINT_REASONS = ['first', 'switch', 'restatement'] as const;
export type CheckpointReason = (typeof CHECKPOINT_REASONS)[number];

/** A caller record's `outcome` (§3.2). */
const OUTCOMES: readonly unknown[] = ['allow', 'deny', 'hold'];

/** Why a `gap` record was written (§3.4). */
const GAP_CAUSES: readonly unknown[] = ['torn_tail', 'accepted_truncation'];

/** What a `clock` record reports (§3.4). */
const CLOCK_EVENTS: readonly unknown[] = ['raised', 'cleared', 'reset'];

/** A `start` record's lists (docs/contracts.md §9.1): non-empty strings, sorted, none twice. What a name means isn't judged. */
function isNameList(value: unknown): boolean {
  return Array.isArray(value) && value.every((name, i) => typeof name === 'string' && name !== '' && (i === 0 || (value[i - 1] as string) < name));
}

/**
 * The caller fields a gate record must not carry (§3.4: "No `principalKey`,
 * `role`, tool, arguments, `outcome` or `rulesFired`"; D-19-41). The evidence
 * profile and the upstream stamp tell a caller record by `principalKey`.
 */
const CALLER_FIELDS: readonly string[] = ['principalKey', 'role', 'tool', 'toolBytes', 'argHash', 'args', 'outcome', 'rulesFired'];

/** A policy hash as §7 fixes it: SHA-384 in lowercase hex, whatever the setting's method. */
const POLICY_HASH = /^sha384:[0-9a-f]{96}$/;

/**
 * Whether `value` is a policy hash as 19-FORMAT-DRAFT §7 fixes it: `sha384:`
 * and 96 lowercase hex digits, whatever the hash setting's method.
 *
 * @since v2.0 (Phase 19)
 */
export function isPolicyHash(value: unknown): value is Digest {
  return typeof value === 'string' && POLICY_HASH.test(value);
}

/** A key ID, as ADR-004 decision 9 fixes it. */
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

// ── Records (§2.3) ───────────────────────────────────────────────────────────

/** One key written, or deleted (`value: null`), by a `CommitBatch`. @since v2.0 (Phase 19) */
export interface StateRecord {
  readonly v: 0;
  readonly kind: 'state';
  readonly seq: number;
  readonly key: string;
  readonly value: unknown;
  readonly prev: Digest;
  readonly hash: Digest;
}

/** A hold-event outbox entry; `event.seq` equals the record's `seq`. @since v2.0 (Phase 19) */
export interface EventRecord {
  readonly v: 0;
  readonly kind: 'event';
  readonly seq: number;
  readonly event: { readonly seq: number } & object;
  readonly prev: Digest;
  readonly hash: Digest;
}

/** What a writer record says of the separate-OS-user check (§1.6). @since v2.0 (Phase 21) */
export interface WriterEnforcement {
  readonly checked: boolean;
  readonly failed: readonly string[];
}

/** The most failed-check IDs a writer record may name (§1.6's shape check; an ID is 1–64 bytes of `[a-z_]`). */
const WRITER_FAILED_MAX = 16;
const FAILED_ID = /^[a-z_]{1,64}$/;

/**
 * A copy opened the journal (ADR-001 §4.3, §4.7 item 10). The field types
 * are this module's reading of §2.3, which names the fields only.
 *
 * @since v2.0 (Phase 19)
 */
export interface WriterRecord {
  readonly v: 0;
  readonly kind: 'writer';
  readonly seq: number;
  /** The gate's time when the copy opened the journal, whole ms. */
  readonly ts: number;
  /** The copy's writer number, as in the headers of the batches it writes. */
  readonly writer: number;
  readonly writerId: string;
  /** The manifest's configuration generation; `null` without a manifest. */
  readonly generation: number | null;
  readonly fingerprint: string;
  /** The manifest hash; `null` without a manifest. */
  readonly manifest: string | null;
  /** `'enforce'` when `config.enforce` was given, else `'watch'` (21A-10; §1.6). */
  readonly mode: 'enforce' | 'watch';
  /**
   * The separate-OS-user check as this copy ran it, as `metrics().copy.enforcement`: IDs only, never a path or a
   * detail. Absent from a record written on unreleased `main` before Phase 21 ({@link WRITER_KEYS_V0}), whose `mode`
   * was always `'enforce'`; `mcpack journal verify` prints its report as `not recorded`.
   */
  readonly enforcement?: WriterEnforcement;
  /** MCPack's version. */
  readonly mcpack: string;
  /** Node's version. */
  readonly node: string;
  readonly prev: Digest;
  readonly hash: Digest;
}

/**
 * An evidence record as the journal chains it: the fields the chains need.
 * {@link checkRecordShape} also requires §3.1's other common fields (`ts`,
 * `decisionId`, `policyHash`), a caller record's own fields and `ToolRef`
 * (§3.2), and a gate record's phase field with no caller fields (§3.4).
 * Optional fields are carried as is, and so is every other field of a record
 * read back whose phase a later version added ({@link isUnknownPhase}): so
 * `phase` is any string here, and code compares it with the phases it handles.
 *
 * @since v2.0 (Phase 19)
 */
export type ChainedEvidence = {
  readonly v: 0;
  readonly seq: number;
  readonly phase: string;
  readonly prev: Digest;
  readonly evidenceSeq: number;
  readonly evidencePrev: Digest;
  readonly hash: Digest;
};

/** One evidence record in its envelope; the sink receives `record` only. @since v2.0 (Phase 19) */
export interface EvidenceEnvelope {
  readonly v: 0;
  readonly kind: 'evidence';
  readonly record: ChainedEvidence;
}

/** Any journal record. @since v2.0 (Phase 19) */
export type JournalRecord = StateRecord | EventRecord | WriterRecord | EvidenceEnvelope;

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * Thrown when a record or batch to be written passes a format limit. The
 * writer turns `frame` into a `record_too_large` conflict and splits batches
 * before `payload` or `records` (19-07).
 *
 * @since v2.0 (Phase 19)
 */
export class JournalLimitError extends Error {
  readonly code = 'MCPACK_JOURNAL_LIMIT';
  readonly limit: 'frame' | 'payload' | 'records' | 'seq' | 'writer' | 'time';

  constructor(limit: JournalLimitError['limit'], message: string) {
    super(`MCPack: ${message}`);
    this.name = 'JournalLimitError';
    this.limit = limit;
  }
}

// ── Canonical JSON: RFC 8785 (JCS) ───────────────────────────────────────────

/**
 * Whether valid JSON text has an object with the same key twice, compared
 * after unescaping (`"key"` duplicates `"key"`). A raw scan over the
 * text: `JSON.parse` keeps the last of two equal keys and can't tell.
 *
 * @since v2.0 (Phase 19)
 */
export function hasDuplicateKey(text: string): boolean {
  // Per open container: the keys seen so far for an object, null for an array.
  const open: (Set<string> | null)[] = [];
  let expectKey = false;
  const length = text.length;
  let i = 0;
  while (i < length) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      let j = i + 1;
      let escaped = false;
      while (j < length && text.charCodeAt(j) !== 0x22) {
        if (text.charCodeAt(j) === 0x5c) {
          escaped = true;
          j += 2;
        } else {
          j += 1;
        }
      }
      if (expectKey) {
        const key = escaped ? (JSON.parse(text.slice(i, j + 1)) as string) : text.slice(i + 1, j);
        const seen = open[open.length - 1] as Set<string>;
        if (seen.has(key)) return true;
        seen.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === 0x7b) {
      open.push(new Set());
      expectKey = true;
    } else if (c === 0x5b) {
      open.push(null);
    } else if (c === 0x7d || c === 0x5d) {
      open.pop();
      expectKey = false;
    } else if (c === 0x2c) {
      expectKey = open[open.length - 1] instanceof Set;
    }
    i += 1;
  }
  return false;
}

// ── Digests ──────────────────────────────────────────────────────────────────

/** Hex characters in each method's output. @since v2.0 (Phase 19) */
export const HEX_LENGTH: Readonly<Record<HashAlg, number>> = Object.freeze({ sha256: 64, sha384: 96, sha512: 128 });

const DIGEST = /^(sha256|sha384|sha512):([0-9a-f]+)$/;
const KEYED_DIGEST = /^hmac-(sha256|sha384|sha512):([A-Za-z0-9_-]{1,32}):([0-9a-f]+)$/;

/**
 * `<alg>:<hex>` split into its method and hex, if `value` is a well-formed
 * `Digest`: a known method and lowercase hex of that method's length.
 *
 * @since v2.0 (Phase 19)
 */
export function parseDigest(value: unknown): { readonly alg: HashAlg; readonly hex: string } | null {
  if (typeof value !== 'string') return null;
  const m = DIGEST.exec(value);
  if (m === null) return null;
  const alg = m[1] as HashAlg;
  const hex = m[2] as string;
  return hex.length === HEX_LENGTH[alg] ? { alg, hex } : null;
}

/**
 * `hmac-<alg>:<keyId>:<hex>` split, if `value` is a well-formed `KeyedDigest`.
 *
 * @since v2.0 (Phase 19)
 */
export function parseKeyedDigest(value: unknown): { readonly alg: HashAlg; readonly keyId: string; readonly hex: string } | null {
  if (typeof value !== 'string') return null;
  const m = KEYED_DIGEST.exec(value);
  if (m === null) return null;
  const alg = m[1] as HashAlg;
  const hex = m[3] as string;
  return hex.length === HEX_LENGTH[alg] ? { alg, keyId: m[2] as string, hex } : null;
}

/**
 * Whether `value` is a well-formed `HashSetting` with exactly its three keys.
 *
 * @since v2.0 (Phase 19)
 */
export function isHashSetting(value: unknown): value is HashSetting {
  if (!isPlainObject(value) || !hasExactKeys(value, SETTING_KEYS)) return false;
  return (
    (HASH_ALGS as readonly unknown[]).includes(value['alg']) &&
    typeof value['contentKeyId'] === 'string' &&
    KEY_ID.test(value['contentKeyId']) &&
    typeof value['principalKeyId'] === 'string' &&
    KEY_ID.test(value['principalKeyId'])
  );
}

// ── Record encoding and decoding ─────────────────────────────────────────────

const SETTING_KEYS: readonly string[] = ['alg', 'contentKeyId', 'principalKeyId'];
const STATE_KEYS: readonly string[] = ['hash', 'key', 'kind', 'prev', 'seq', 'v', 'value'];
const EVENT_KEYS: readonly string[] = ['event', 'hash', 'kind', 'prev', 'seq', 'v'];
/** A writer record written before Phase 21 (unreleased `main`): without `enforcement`; still read (§1.6; B-21A-5). */
const WRITER_KEYS_V0: readonly string[] = [
  'fingerprint',
  'generation',
  'hash',
  'kind',
  'manifest',
  'mcpack',
  'mode',
  'node',
  'prev',
  'seq',
  'ts',
  'v',
  'writer',
  'writerId',
];
/** A writer record as Phase 21 writes it: the old keys and `enforcement` (sorted, as {@link hasExactKeys} compares). */
const WRITER_KEYS: readonly string[] = [...WRITER_KEYS_V0, 'enforcement'].sort();
const ENVELOPE_KEYS: readonly string[] = ['kind', 'record', 'v'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` has exactly `keys` (sorted) as its own keys. */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Why a frame isn't a record. @since v2.0 (Phase 19) */
export type RecordProblem = 'utf8' | 'json' | 'duplicate_key' | 'not_canonical' | 'shape';

/** Outcome of {@link decodeRecord}. `detail` never quotes the record's content. @since v2.0 (Phase 19) */
export type DecodedRecord =
  | { readonly ok: true; readonly record: JournalRecord }
  | { readonly ok: false; readonly problem: RecordProblem; readonly detail: string };

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function shapeProblem(detail: string): DecodedRecord {
  return { ok: false, problem: 'shape', detail };
}

/** Whether the chain fields every non-evidence record carries are well formed. */
function chainFieldsOk(record: Record<string, unknown>): boolean {
  return isSeq(record['seq']) && parseDigest(record['prev']) !== null && parseDigest(record['hash']) !== null;
}

/**
 * The writer record's `mode` and report (§1.6): `mode` is `'enforce'` or `'watch'`; `failed` holds at most
 * {@link WRITER_FAILED_MAX} IDs, each 1–64 bytes of `[a-z_]`, no repeats; `'enforce'` needs `checked: true` and
 * `failed: []`. A record without `enforcement` (the old keys) has only its `mode` checked.
 */
function checkWriterMode(record: Record<string, unknown>): boolean {
  const mode = record['mode'];
  if (mode !== 'enforce' && mode !== 'watch') return false;
  if (!Object.hasOwn(record, 'enforcement')) return true;
  const report = record['enforcement'];
  if (!isPlainObject(report) || !hasExactKeys(report, ['checked', 'failed'])) return false;
  const failed = report['failed'];
  if (typeof report['checked'] !== 'boolean' || !Array.isArray(failed) || failed.length > WRITER_FAILED_MAX) return false;
  if (!failed.every((id) => typeof id === 'string' && FAILED_ID.test(id)) || new Set(failed).size !== failed.length) return false;
  return mode === 'watch' || (report['checked'] === true && failed.length === 0);
}

function checkWriter(record: Record<string, unknown>): boolean {
  const generation = record['generation'];
  const manifest = record['manifest'];
  const writer = record['writer'];
  return (
    isTime(record['ts']) &&
    typeof writer === 'number' &&
    Number.isInteger(writer) &&
    writer >= 0 &&
    writer <= MAX_WRITER &&
    typeof record['writerId'] === 'string' &&
    (generation === null || isTime(generation)) &&
    typeof record['fingerprint'] === 'string' &&
    (manifest === null || typeof manifest === 'string') &&
    checkWriterMode(record) &&
    typeof record['mcpack'] === 'string' &&
    typeof record['node'] === 'string'
  );
}

/** A non-negative safe integer (a byte length). */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Why a required field is missing or ill-typed, or `null`. A property whose
 * value is `undefined` counts as missing: canonical JSON leaves it out, so it
 * never reaches the disk.
 */
function fieldProblem(record: Record<string, unknown>, subject: string, field: string, ok: (value: unknown) => boolean, rule: string): string | null {
  const value = record[field];
  if (value === undefined) return `${subject} has no ${field}`;
  return ok(value) ? null : `${subject} has an invalid ${field}; ${rule}`;
}

/**
 * §3.2's `ToolRef`: a name of at most 128 bytes without `toolBytes`; a hashed
 * name (a keyed digest) with its byte length in `toolBytes`; or `null`, only on
 * a `denied` record and without `toolBytes`. A reader tells a hashed name from
 * a real one only by `toolBytes`, so a name that looks like a digest is a name.
 */
function toolRefProblem(record: Record<string, unknown>): string | null {
  const tool = record['tool'];
  if (tool === undefined) return 'its caller record has no tool';
  if (record['toolBytes'] !== undefined) {
    return parseKeyedDigest(tool) !== null && isCount(record['toolBytes'])
      ? null
      : "its caller record has a hashed tool that isn't a keyed digest with its byte length in toolBytes";
  }
  if (tool === null) return record['phase'] === 'denied' ? null : 'its caller record has tool null, which only a denied record may have';
  if (typeof tool !== 'string') return 'its caller record has an invalid tool; it must be a name, a keyed digest with toolBytes, or null on a denied record';
  if (Buffer.byteLength(tool, 'utf8') > PERSISTED_LIMITS.toolNameBytes) {
    return `its caller record names a tool of more than ${PERSISTED_LIMITS.toolNameBytes} bytes in clear; a longer name is hashed, with toolBytes`;
  }
  return null;
}

/** A string, or null (`planId`, `holdId`). */
function isStringOrNull(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

/** A rule ID as it can reach a record: a string of at most 64 bytes. */
function isRuleId(value: unknown): boolean {
  return typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= PERSISTED_LIMITS.ruleIdBytes;
}

/**
 * A caller record's required fields (§3.2), in its order: `principalKey`,
 * `role`, `argHash`, `outcome`, `rulesFired`, `planId`, `holdId`, `facts`,
 * then the `ToolRef`. Optional fields (`delegation`, `args`, `scores`,
 * `engine`, `upstream`, `approval`) aren't checked here; tags are `chain.ts`'s.
 *
 * Every limit is one no real record can exceed: 19-05's builder throws on a
 * role over 64 bytes and a clear name over 128, and keeps the first 16 rules;
 * every rule ID is at most 64 bytes (rulebook IDs by `readId` in
 * `src/rulebook/validate.ts`, a risk engine's by `idOk`, MCPack's own are
 * short literals).
 */
function checkCaller(record: Record<string, unknown>): string | null {
  const subject = 'its caller record';
  return (
    fieldProblem(record, subject, 'principalKey', (v) => parseKeyedDigest(v) !== null, 'it must be a keyed digest, hmac-<alg>:<key ID>:<hex>') ??
    fieldProblem(
      record,
      subject,
      'role',
      (v) => v === null || (typeof v === 'string' && Buffer.byteLength(v, 'utf8') <= PERSISTED_LIMITS.roleBytes),
      `it must be a string of at most ${PERSISTED_LIMITS.roleBytes} bytes, or null`,
    ) ??
    fieldProblem(record, subject, 'argHash', (v) => v === null || parseKeyedDigest(v) !== null, 'it must be a keyed digest, or null') ??
    fieldProblem(record, subject, 'outcome', (v) => OUTCOMES.includes(v), 'it must be allow, deny or hold') ??
    fieldProblem(
      record,
      subject,
      'rulesFired',
      (v) => Array.isArray(v) && v.length <= PERSISTED_LIMITS.rulesFired && v.every(isRuleId),
      `it must be a list of at most ${PERSISTED_LIMITS.rulesFired} rule IDs of at most ${PERSISTED_LIMITS.ruleIdBytes} bytes`,
    ) ??
    fieldProblem(record, subject, 'planId', isStringOrNull, 'it must be a string, or null') ??
    fieldProblem(record, subject, 'holdId', isStringOrNull, 'it must be a string, or null') ??
    fieldProblem(record, subject, 'facts', (v) => v === null || isPlainObject(v), 'it must be an object, or null') ??
    toolRefProblem(record)
  );
}

/**
 * A gate record (§3.4; D-19-41): no caller fields, and the field each phase
 * is written with (`reason` and `nextHash`, `cause`, `unverifiable`, `clock`).
 * Optional fields aren't checked.
 */
function checkGate(record: Record<string, unknown>): string | null {
  for (const field of CALLER_FIELDS) {
    if (record[field] !== undefined) return `its gate record carries the caller field ${field}; gate records name no caller (§3.4)`;
  }
  switch (record['phase']) {
    case 'checkpoint':
      if (!(CHECKPOINT_REASONS as readonly unknown[]).includes(record['reason'])) return 'its checkpoint has an unknown reason';
      if (!isHashSetting(record['nextHash'])) return 'its checkpoint has an invalid nextHash (unknown method or key ID)';
      return null;
    case 'gap':
      return GAP_CAUSES.includes(record['cause']) ? null : 'its gap record has a missing or unknown cause';
    case 'alarm_gap': {
      const range = record['unverifiable'];
      return isPlainObject(range) && isSeq(range['fromSeq']) && isSeq(range['throughSeq'])
        ? null
        : 'its alarm_gap record has a missing or invalid unverifiable range';
    }
    case 'start': {
      const start = record['start'];
      if (!isPlainObject(start)) return 'its start record has a missing or invalid start';
      if (start['mode'] !== 'enforce' && start['mode'] !== 'watch') return 'its start record has a missing or unknown mode';
      if (start['generation'] !== null && !isTime(start['generation'])) return 'its start record has a missing or invalid generation';
      for (const field of ['stdioServers', 'declaration']) {
        if (!isNameList(start[field])) return `its start record has a missing or invalid ${field}; it must be a sorted list of names, none twice`;
      }
      return null;
    }
    default: {
      // 'clock', the last of the 14 phases.
      const clock = record['clock'];
      return isPlainObject(clock) && CLOCK_EVENTS.includes(clock['event']) ? null : 'its clock record has a missing or invalid clock event';
    }
  }
}

/**
 * An evidence record's shape: §3.1's common fields, each required with its
 * type (a missing or ill-typed one is damage), then the caller fields (§3.2)
 * or the gate fields (§3.4) by phase. For a reader, a phase a later version
 * added has the common fields only: nothing here says what its others hold.
 */
function checkEvidence(record: unknown, side: ShapeSide): string | null {
  if (!isPlainObject(record)) return 'its evidence record is not an object';
  if (record['v'] !== RECORD_VERSION) return 'its evidence record has an unknown v';
  const later = isUnknownPhase(record['phase']);
  if (later && side === 'writer') return 'its evidence record has an unknown phase';
  if (!later && !(EVIDENCE_PHASES as readonly unknown[]).includes(record['phase'])) {
    return 'its evidence record has an invalid phase; it must be 1 to 32 characters of a-z and _';
  }
  if (!isSeq(record['seq']) || !isSeq(record['evidenceSeq'])) return 'its evidence record has an invalid seq or evidenceSeq';
  for (const field of ['prev', 'evidencePrev', 'hash']) {
    if (parseDigest(record[field]) === null) return `its evidence record has an invalid ${field}`;
  }
  const subject = 'its evidence record';
  const common =
    fieldProblem(record, subject, 'ts', isTime, 'it must be whole ms since the epoch') ??
    fieldProblem(record, subject, 'decisionId', (v) => typeof v === 'string' && v.length > 0, 'it must be a non-empty string') ??
    fieldProblem(record, subject, 'policyHash', isPolicyHash, '§7 fixes it as sha384: and 96 lowercase hex digits');
  if (common !== null || later) return common;
  return (CALLER_PHASES as readonly unknown[]).includes(record['phase']) ? checkCaller(record) : checkGate(record);
}

/**
 * The shape check of a parsed frame, also run on records the writer chains:
 * exactly §2.3's keys, with the types the chains rely on; for an evidence
 * record, every §3.1 common field with its type, then the caller (§3.2) or
 * gate (§3.4) fields its phase requires. A missing or ill-typed field is a
 * `shape` problem: damage when read, a writer bug when sealed. `side` decides
 * one thing, an evidence phase this version doesn't know ({@link ShapeSide});
 * state, event and writer records are closed on both.
 *
 * @since v2.0 (Phase 19)
 */
export function checkRecordShape(value: unknown, side: ShapeSide): DecodedRecord {
  if (!isPlainObject(value)) return shapeProblem('the frame is not a JSON object');
  if (value['v'] !== RECORD_VERSION) return shapeProblem('the record has an unknown v');
  switch (value['kind']) {
    case 'state':
      if (!hasExactKeys(value, STATE_KEYS)) return shapeProblem('a state record has other keys than §2.3 lists');
      if (!chainFieldsOk(value) || typeof value['key'] !== 'string') return shapeProblem('a state record has an invalid field');
      break;
    case 'event': {
      if (!hasExactKeys(value, EVENT_KEYS)) return shapeProblem('an event record has other keys than §2.3 lists');
      const event = value['event'];
      if (!chainFieldsOk(value) || !isPlainObject(event) || event['seq'] !== value['seq']) {
        return shapeProblem("an event record has an invalid field, or its event's seq isn't the record's");
      }
      break;
    }
    case 'writer':
      if (!hasExactKeys(value, WRITER_KEYS) && !hasExactKeys(value, WRITER_KEYS_V0)) return shapeProblem('a writer record has other keys than §2.3 lists');
      if (!chainFieldsOk(value) || !checkWriter(value)) return shapeProblem('a writer record has an invalid field');
      // Offline operator tools write under writer 0 and never write a writer record; copies number themselves from 1.
      if (value['writer'] === 0) return shapeProblem('a writer record names writer 0, which is reserved for offline operator tools');
      break;
    case 'evidence': {
      if (!hasExactKeys(value, ENVELOPE_KEYS)) return shapeProblem('an evidence envelope has other keys than §2.3 lists');
      const problem = checkEvidence(value['record'], side);
      if (problem !== null) return shapeProblem(problem);
      break;
    }
    default:
      return shapeProblem('the record has an unknown kind');
  }
  return { ok: true, record: value as unknown as JournalRecord };
}

/**
 * One frame's bytes as a record: strict UTF-8, valid JSON, no duplicate keys
 * (a raw scan, ADR-001 §4.5), exactly its canonical form, and §2.3's shape,
 * as a reader takes it.
 * The chain fields' values are checked by `chain.ts`.
 *
 * @since v2.0 (Phase 19)
 */
export function decodeRecord(frame: Uint8Array): DecodedRecord {
  let text: string;
  try {
    text = strictUtf8.decode(frame);
  } catch {
    return { ok: false, problem: 'utf8', detail: 'the frame is not valid UTF-8' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'json', detail: 'the frame is not valid JSON' };
  }
  if (hasDuplicateKey(text)) return { ok: false, problem: 'duplicate_key', detail: 'the record has duplicate JSON keys' };
  let canonical: string;
  try {
    canonical = canonicalise(parsed, { undefinedMembers: 'omit' });
  } catch {
    canonical = '';
  }
  if (canonical !== text) return { ok: false, problem: 'not_canonical', detail: 'the record is not in canonical JSON form' };
  return checkRecordShape(parsed, 'reader');
}

/** How the `carried` list's frame starts: its canonical form, up to its kind. */
const CARRIED_FRAME = new RegExp(`^\\{"hash":"[a-z0-9]{1,16}:[0-9a-f]{1,128}","key":"${CARRIED_KEY}","kind":"state",`);
const CARRIED_FRAME_START_BYTES = 256;

/**
 * Whether a frame may be this long in a batch of `format`: up to
 * {@link MAX_FRAME_BYTES}, or, from format 3 on, any length its batch holds when
 * it is the `carried` list's. That is told by the frame's first bytes, which
 * are the record's own hash and key: no text a caller chose comes before them,
 * and {@link decodeRecord} takes a frame in its canonical form only.
 */
function frameLengthOk(frame: Uint8Array, format: number): boolean {
  if (frame.length < 1) return false;
  if (frame.length <= MAX_FRAME_BYTES) return true;
  if (format < LONG_CARRIED_FORMAT) return false;
  return CARRIED_FRAME.test(Buffer.from(frame.buffer, frame.byteOffset, CARRIED_FRAME_START_BYTES).toString('latin1'));
}

/** Throws the `frame` limit for a frame this module can't write ({@link frameLengthOk}). @since v2.0 (Phase 22) */
export function checkFrameLength(frame: Uint8Array): void {
  if (!frameLengthOk(frame, FORMAT_VERSION)) {
    throw new JournalLimitError('frame', `a journal record is ${frame.length} bytes; the limit is ${MAX_FRAME_BYTES}.`);
  }
}

/**
 * A record's frame bytes: the UTF-8 of its canonical JSON. Throws
 * {@link JournalLimitError} (`frame`) above {@link MAX_FRAME_BYTES}, except
 * for the `carried` list, which only its batch limits ({@link encodeBatch}).
 *
 * @since v2.0 (Phase 19)
 */
export function encodeRecord(record: JournalRecord): Uint8Array {
  const bytes = Buffer.from(canonicalise(record, { undefinedMembers: 'omit' }), 'utf8');
  checkFrameLength(bytes);
  return bytes;
}

// ── Batches ──────────────────────────────────────────────────────────────────

/**
 * A batch header whose checksum and fields are valid.
 *
 * @since v2.0 (Phase 19)
 */
export interface BatchHeader {
  /** One of {@link READ_FORMATS}. */
  readonly format: number;
  readonly writer: number;
  readonly firstSeq: number;
  readonly count: number;
  readonly payloadBytes: number;
  readonly time: number;
  readonly payloadCrc: number;
  readonly headerCrc: number;
}

/**
 * Why 44 bytes aren't a usable header. The first three mean the header itself
 * can't be trusted (a torn tail may be one); the others come from a header
 * whose checksum is valid, so it was written that way (damage).
 *
 * @since v2.0 (Phase 19)
 */
export type HeaderProblem = 'short' | 'magic' | 'header_checksum' | 'format' | 'flags' | 'limits';

/** Outcome of {@link decodeHeader}. @since v2.0 (Phase 19) */
export type DecodedHeader =
  | { readonly ok: true; readonly header: BatchHeader }
  | {
      readonly ok: false;
      readonly problem: HeaderProblem;
      /** For `format`, `flags` and `limits`: the fields as written (the checksum is valid). */
      readonly fields?: { readonly format: number; readonly flags: number; readonly writer: number; readonly firstSeq: number; readonly count: number };
    };

/**
 * The header in the first 44 bytes of `bytes`. Checks, in order: length,
 * magic, `headerCrc`, `format`, `flags` (anything but 0 is damage, §2.1) and
 * the limits (`count` 1–65,535, `payloadBytes` at most 4 MiB, `firstSeq` from
 * 1 and the batch's last seq at most 2^53 − 1, `time` a safe integer).
 *
 * @since v2.0 (Phase 19)
 */
export function decodeHeader(bytes: Uint8Array): DecodedHeader {
  if (bytes.length < HEADER_BYTES) return { ok: false, problem: 'short' };
  for (let i = 0; i < BATCH_MAGIC.length; i += 1) {
    if (bytes[i] !== BATCH_MAGIC[i]) return { ok: false, problem: 'magic' };
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  const headerCrc = view.readUInt32LE(40);
  if (batchChecksum(view.subarray(0, 40)) !== headerCrc) return { ok: false, problem: 'header_checksum' };
  const format = view.readUInt16LE(4);
  const flags = view.readUInt16LE(6);
  const writer = view.readUInt32LE(8);
  const firstSeqBig = view.readBigUInt64LE(12);
  const count = view.readUInt32LE(20);
  const payloadBytes = view.readUInt32LE(24);
  const timeBig = view.readBigUInt64LE(28);
  const fields = { format, flags, writer, firstSeq: Number(firstSeqBig), count };
  if (!READ_FORMATS.includes(format)) return { ok: false, problem: 'format', fields };
  if (flags !== 0) return { ok: false, problem: 'flags', fields };
  const maxSeq = BigInt(MAX_SEQ);
  if (
    count < 1 ||
    count > MAX_RECORDS ||
    payloadBytes > MAX_PAYLOAD_BYTES ||
    firstSeqBig < 1n ||
    firstSeqBig + BigInt(count) - 1n > maxSeq ||
    timeBig > maxSeq
  ) {
    return { ok: false, problem: 'limits', fields };
  }
  return {
    ok: true,
    header: { format, writer, firstSeq: Number(firstSeqBig), count, payloadBytes, time: Number(timeBig), payloadCrc: view.readUInt32LE(36), headerCrc },
  };
}

/** Why a payload doesn't match its header. @since v2.0 (Phase 19) */
export type PayloadProblem = 'payload_checksum' | 'framing';

/** Outcome of {@link decodePayload}. `frames` are views into the payload, not copies. @since v2.0 (Phase 19) */
export type DecodedPayload =
  | { readonly ok: true; readonly frames: readonly Uint8Array[] }
  | { readonly ok: false; readonly problem: PayloadProblem };

/**
 * The frames of a payload: its checksum must match `header.payloadCrc`, and
 * it must hold exactly `header.count` frames of 1 to 17,408 bytes, filling it
 * exactly. `payload` is `header.payloadBytes` long. In a format 3 batch the
 * `carried` list's frame may be longer; any other longer frame is damage.
 *
 * @since v2.0 (Phase 19)
 */
export function decodePayload(header: BatchHeader, payload: Uint8Array): DecodedPayload {
  if (batchChecksum(payload) !== header.payloadCrc) return { ok: false, problem: 'payload_checksum' };
  const view = Buffer.from(payload.buffer, payload.byteOffset, payload.length);
  const frames: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; i < header.count; i += 1) {
    if (at + FRAME_PREFIX_BYTES > payload.length) return { ok: false, problem: 'framing' };
    const length = view.readUInt32LE(at);
    at += FRAME_PREFIX_BYTES;
    if (length < 1 || at + length > payload.length) return { ok: false, problem: 'framing' };
    const frame = payload.subarray(at, at + length);
    if (!frameLengthOk(frame, header.format)) return { ok: false, problem: 'framing' };
    frames.push(frame);
    at += length;
  }
  if (at !== payload.length) return { ok: false, problem: 'framing' };
  return { ok: true, frames };
}

/**
 * One batch's bytes: the header and the length-prefixed frames. Throws
 * {@link JournalLimitError} past any limit: 1–65,535 frames of 1–17,408
 * bytes (the `carried` list's may be longer), at most 4 MiB of payload, `firstSeq` from 1 with the last seq at
 * most 2^53 − 1, an unsigned 32-bit writer and a safe-integer time.
 *
 * @since v2.0 (Phase 19)
 */
export function encodeBatch(input: {
  readonly writer: number;
  readonly firstSeq: number;
  readonly time: number;
  readonly frames: readonly Uint8Array[];
}): Uint8Array {
  const { writer, firstSeq, time, frames } = input;
  if (!Number.isInteger(writer) || writer < 0 || writer > MAX_WRITER) {
    throw new JournalLimitError('writer', `a batch's writer number must be an unsigned 32-bit integer, but it is ${writer}.`);
  }
  if (!isTime(time)) throw new JournalLimitError('time', `a batch's time must be a non-negative safe integer, but it is ${time}.`);
  if (frames.length < 1 || frames.length > MAX_RECORDS) {
    throw new JournalLimitError('records', `a batch holds 1 to ${MAX_RECORDS} records, not ${frames.length}.`);
  }
  if (!isSeq(firstSeq) || firstSeq > MAX_SEQ - (frames.length - 1)) {
    throw new JournalLimitError('seq', `a batch's sequence numbers must run from 1 to ${MAX_SEQ}.`);
  }
  let payloadBytes = 0;
  for (const frame of frames) {
    checkFrameLength(frame);
    payloadBytes += FRAME_PREFIX_BYTES + frame.length;
  }
  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    throw new JournalLimitError('payload', `a batch's payload is ${payloadBytes} bytes; the limit is ${MAX_PAYLOAD_BYTES}.`);
  }
  const out = Buffer.alloc(HEADER_BYTES + payloadBytes);
  let at = HEADER_BYTES;
  for (const frame of frames) {
    out.writeUInt32LE(frame.length, at);
    out.set(frame, at + FRAME_PREFIX_BYTES);
    at += FRAME_PREFIX_BYTES + frame.length;
  }
  out.set(BATCH_MAGIC, 0);
  out.writeUInt16LE(FORMAT_VERSION, 4);
  out.writeUInt16LE(0, 6);
  out.writeUInt32LE(writer, 8);
  out.writeBigUInt64LE(BigInt(firstSeq), 12);
  out.writeUInt32LE(frames.length, 20);
  out.writeUInt32LE(payloadBytes, 24);
  out.writeBigUInt64LE(BigInt(time), 28);
  out.writeUInt32LE(batchChecksum(out.subarray(HEADER_BYTES)), 36);
  out.writeUInt32LE(batchChecksum(out.subarray(0, 40)), 40);
  return out;
}
