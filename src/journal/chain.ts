/**
 * Both hash chains, the two-level record hash and the hash setting for each
 * seq (19-FORMAT-DRAFT §2.4 **[PUBLIC, STABLE]**, §3.4; ADR-001 §4.4; ADR-004
 * decision 9; R-18, R-19; plan 19-04).
 *
 * **The hash input** (§2.4). With `H` the method computed for the record's
 * seq and `H(x)` written `<alg>:<lowercase hex>` over the UTF-8 of `x`:
 *
 * ```
 * body       = the record without seq, prev, evidenceSeq, evidencePrev and hash
 *              (an evidence record: the EvidenceRecord without them; other kinds
 *              keep v and kind in the body)
 * bodyDigest = H(canonical(body))
 * hash       = H(canonical(["mcpack-journal", 1, kind, seq, prev,
 *                           evidenceSeq | null, evidencePrev | null, bodyDigest]))
 * ```
 *
 * `canonical` is RFC 8785 ({@link canonicalise} with
 * `{ undefinedMembers: 'omit' }`). `bodyDigest` can be computed before the
 * write lock ({@link prepareRecord}); under it only the short second hash
 * remains ({@link JournalChain.seal}).
 *
 * **The chains.** Every record's `prev` is the previous record's `hash`
 * (R-18). Every evidence record's `evidencePrev` is the previous evidence
 * record's `hash`, and `evidenceSeq` counts evidence records only. The
 * deployment's first record is a `first` checkpoint at seq 1 whose `prev` and
 * `evidencePrev` are its method's all-zero digest; a compaction snapshot's file
 * starts with a `restatement` checkpoint that links to the head it replaces.
 *
 * **The setting for each seq** comes from the file's first checkpoint, which
 * is hashed under its own `nextHash`, and each later `switch` checkpoint, which
 * is hashed under the old setting and moves it from the next record on. A
 * switch may only keep or strengthen the method, and never reactivates a
 * retired key ID. Every tag a record carries must match the setting for its
 * seq; the only exceptions are `prev` and `evidencePrev` (checked by equality)
 * and state records of items on the `carried` list (red team RT-16).
 *
 * **Which tags are checked.** Evidence records field by field, as §3 defines
 * them: `principalKey` and `approval.approverKey` (principal key), `argHash`,
 * a hashed `tool` and truncated facts (content key), `approval.statementDigest`
 * and `approval.actionDigest` (the method). `policyHash` must be exactly as §7
 * fixes it, `sha384:` and 96 lowercase hex digits, whatever the setting's
 * method. State records' tags are found by the {@link StateTagSource} the store
 * supplies from the state formats it owns; without one, state values aren't
 * scanned, since a blind scan would let a caller's text that looks like a tag
 * make the gate refuse its own journal.
 *
 * **A snapshot is whole or it is damage** (21B). A file that opens with a
 * restatement opens with a compaction snapshot, whose {@link COMPACTION_KEY}
 * record names its last seq. The snapshot is flushed whole before it replaces
 * the journal, so no crash leaves part of one: until that seq is read, the
 * file may not end ({@link JournalChain.snapshotProblem}), and only the
 * snapshot's own writer's batches may follow, or the `gap` record of a
 * truncation an operator accepted there. A copy that starts takes a writer
 * number above every one in the file, so a batch written behind a snapshot
 * cut short always names another writer. Every reader follows this chain, so
 * the rule is here only.
 *
 * @since v2.0 (Phase 19)
 */
import { createHash } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import { HASH_ALGS, type Digest, type HashAlg } from '../crypto/digest.js';
import type { HashSetting } from '../state/store.js';
import {
  checkRecordShape,
  decodeRecord,
  HEX_LENGTH,
  isHashSetting,
  isPolicyHash,
  isUnknownPhase,
  parseDigest,
  parseKeyedDigest,
  RECORD_VERSION,
  type BatchHeader,
  type ChainedEvidence,
  type CheckpointReason,
  type EvidencePhaseName,
  type JournalRecord,
  type RecordKind,
  type RecordProblem,
  type WriterRecord,
} from './format.js';

// ── The hash recipe (§2.4, PUBLIC, STABLE) ───────────────────────────────────

/** The first element of every hash input. @since v2.0 (Phase 19) */
export const HASH_INPUT_LABEL = 'mcpack-journal';

/** The second element of every hash input: the journal format. @since v2.0 (Phase 19) */
export const HASH_INPUT_VERSION = 1;

/**
 * `H(text)`: `<alg>:` and the lowercase hex of the method's hash over the
 * UTF-8 of `text`.
 *
 * @since v2.0 (Phase 19)
 */
export function digestOf(alg: HashAlg, text: string): Digest {
  return `${alg}:${createHash(alg).update(text, 'utf8').digest('hex')}`;
}

/**
 * The all-zero digest that is the first record's `prev` and `evidencePrev`:
 * the method name, a colon and as many zeros as its hex output.
 *
 * @since v2.0 (Phase 19)
 */
export function zeroDigest(alg: HashAlg): Digest {
  return `${alg}:${'0'.repeat(HEX_LENGTH[alg])}`;
}

function isZeroDigest(value: string): boolean {
  const parsed = parseDigest(value);
  return parsed !== null && /^0+$/.test(parsed.hex);
}

const CHAIN_FIELDS: ReadonlySet<string> = new Set(['seq', 'prev', 'evidenceSeq', 'evidencePrev', 'hash']);

/** A record's chain fields, wherever its kind keeps them. */
interface Links {
  readonly seq: number;
  readonly prev: Digest;
  readonly evidenceSeq: number | null;
  readonly evidencePrev: Digest | null;
  readonly hash: Digest;
}

function linksOf(record: JournalRecord): Links {
  if (record.kind === 'evidence') {
    const r = record.record;
    return { seq: r.seq, prev: r.prev, evidenceSeq: r.evidenceSeq, evidencePrev: r.evidencePrev, hash: r.hash };
  }
  return { seq: record.seq, prev: record.prev, evidenceSeq: null, evidencePrev: null, hash: record.hash };
}

/**
 * The record's body (§2.4): for an evidence record the `EvidenceRecord`, for
 * the other kinds the record itself, without `seq`, `prev`, `evidenceSeq`,
 * `evidencePrev` and `hash`. A null-prototype object.
 *
 * @since v2.0 (Phase 19)
 */
export function recordBody(record: JournalRecord): Record<string, unknown> {
  const source = (record.kind === 'evidence' ? record.record : record) as unknown as Record<string, unknown>;
  const body = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!CHAIN_FIELDS.has(key)) body[key] = source[key];
  }
  return body;
}

/**
 * `bodyDigest = H(canonical(body))`.
 *
 * @since v2.0 (Phase 19)
 */
export function bodyDigestOf(record: JournalRecord, alg: HashAlg): Digest {
  return digestOf(alg, canonicalise(recordBody(record), { undefinedMembers: 'omit' }));
}

/**
 * The canonical text that `hash` is `H` of: `["mcpack-journal", 1, kind,
 * seq, prev, evidenceSeq | null, evidencePrev | null, bodyDigest]`.
 *
 * @since v2.0 (Phase 19)
 */
export function hashInput(
  kind: RecordKind,
  seq: number,
  prev: Digest,
  evidenceSeq: number | null,
  evidencePrev: Digest | null,
  bodyDigest: Digest,
): string {
  return canonicalise([HASH_INPUT_LABEL, HASH_INPUT_VERSION, kind, seq, prev, evidenceSeq, evidencePrev, bodyDigest], { undefinedMembers: 'omit' });
}

/**
 * The record's `hash` under `alg`, recomputed from its fields (§2.4).
 *
 * @since v2.0 (Phase 19)
 */
export function recordHash(record: JournalRecord, alg: HashAlg, bodyDigest: Digest = bodyDigestOf(record, alg)): Digest {
  const l = linksOf(record);
  return digestOf(alg, hashInput(record.kind, l.seq, l.prev, l.evidenceSeq, l.evidencePrev, bodyDigest));
}

// ── Tags ─────────────────────────────────────────────────────────────────────

/**
 * A method's place in `HASH_ALGS`, weakest first: a switch may only keep or
 * raise it (ADR-004 decision 9).
 *
 * @since v2.0 (Phase 19)
 */
export function methodRank(alg: HashAlg): number {
  return HASH_ALGS.indexOf(alg);
}

const rank = methodRank;

/**
 * Whether two hash settings are the same method and key IDs.
 *
 * @since v2.0 (Phase 19)
 */
export function sameSetting(a: HashSetting, b: HashSetting): boolean {
  return a.alg === b.alg && a.contentKeyId === b.contentKeyId && a.principalKeyId === b.principalKeyId;
}

/**
 * What a tagged value must match: the method (`digest`), or the method and
 * the content or principal key ID.
 *
 * @since v2.0 (Phase 19)
 */
export type TagPurpose = 'digest' | 'content' | 'principal';

/**
 * A tagged value found in a record. `field` names where, for messages; it
 * never quotes the value.
 *
 * @since v2.0 (Phase 19)
 */
export interface FoundTag {
  readonly field: string;
  readonly value: unknown;
  readonly purpose: TagPurpose;
}

/**
 * The tags of one state record, and the `carried` list entry that may excuse
 * them (a hold ID or a window's state key; RT-16, Q5).
 *
 * @since v2.0 (Phase 19)
 */
export interface StateTags {
  readonly tags: readonly FoundTag[];
  readonly carriedId?: string;
}

/**
 * Finds the tags in a state record. Supplied by the store, which owns the
 * state formats; `null` when the record carries none. **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export type StateTagSource = (key: string, value: unknown) => StateTags | null;

/**
 * Whether a tagged value matches a setting: a well-formed digest of the
 * setting's method, or a keyed digest of its method under the content or
 * principal key ID. An unknown method never matches.
 *
 * @since v2.0 (Phase 19)
 */
export function tagFits(tag: FoundTag, setting: HashSetting): boolean {
  if (tag.purpose === 'digest') return parseDigest(tag.value)?.alg === setting.alg;
  const keyed = parseKeyedDigest(tag.value);
  const keyId = tag.purpose === 'content' ? setting.contentKeyId : setting.principalKeyId;
  return keyed !== null && keyed.alg === setting.alg && keyed.keyId === keyId;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The tags of an evidence record (§3), field by field.
 *
 * @since v2.0 (Phase 19)
 */
export function evidenceTags(record: Readonly<Record<string, unknown>>): FoundTag[] {
  const tags: FoundTag[] = [];
  if (record['principalKey'] !== undefined) tags.push({ field: 'principalKey', value: record['principalKey'], purpose: 'principal' });
  if (record['argHash'] !== undefined && record['argHash'] !== null) tags.push({ field: 'argHash', value: record['argHash'], purpose: 'content' });
  // A reader tells a hashed tool name from a real one only by `toolBytes` (ADR-004 decision 9).
  if (record['toolBytes'] !== undefined) tags.push({ field: 'tool', value: record['tool'], purpose: 'content' });
  const facts = record['facts'];
  if (isPlainObject(facts)) {
    for (const name of Object.keys(facts).sort()) {
      const fact = facts[name];
      // Facts hold strings, numbers and booleans; an object is a TruncatedFact.
      if (typeof fact === 'object' && fact !== null) {
        tags.push({ field: 'facts', value: (fact as Record<string, unknown>)['hash'], purpose: 'content' });
      }
    }
  }
  const approval = record['approval'];
  if (isPlainObject(approval)) {
    tags.push({ field: 'approval.approverKey', value: approval['approverKey'], purpose: 'principal' });
    tags.push({ field: 'approval.statementDigest', value: approval['statementDigest'], purpose: 'digest' });
    tags.push({ field: 'approval.actionDigest', value: approval['actionDigest'], purpose: 'digest' });
  }
  // A caller record's `meta` (21A-23; Phase 21 contracts draft 3.5): its hash of the forwarded keys, and each
  // `redacted` value's TruncatedFact, under the content key; nothing from `values`, which holds caller scalars only.
  // Every `redacted` entry is a gate tag: one that isn't a keyed hash is a writer bug, refused at commit.
  const meta = record['meta'];
  if (isPlainObject(meta)) {
    if (meta['hash'] !== undefined && meta['hash'] !== null) tags.push({ field: 'meta.hash', value: meta['hash'], purpose: 'content' });
    const redacted = meta['redacted'];
    if (isPlainObject(redacted)) {
      for (const name of Object.keys(redacted).sort()) {
        const tag = redacted[name];
        tags.push({ field: 'meta.redacted', value: isPlainObject(tag) ? tag['hash'] : tag, purpose: 'content' });
      }
    }
  }
  return tags;
}

/**
 * The first evidence tag that doesn't fit `setting`, or `null`. Also refuses
 * a missing `policyHash`, or one that isn't `sha384:` and 96 lowercase hex
 * digits (§7 fixes its method, so it isn't held to the setting's). The shape
 * check ({@link checkRecordShape}) already requires it on every evidence
 * record; it is required here too so this check holds on its own.
 *
 * A record of a phase a later version added has no tag this version can judge:
 * its `approval`, `facts` or `argHash` need not be what they are here. Its hash
 * covers them as they are. Only a reader gets this far with one.
 *
 * @since v2.0 (Phase 19)
 */
export function evidenceTagMismatch(record: Readonly<Record<string, unknown>>, setting: HashSetting): string | null {
  if (!isPolicyHash(record['policyHash'])) return 'policyHash';
  if (isUnknownPhase(record['phase'])) return null;
  for (const tag of evidenceTags(record)) {
    if (!tagFits(tag, setting)) return tag.field;
  }
  return null;
}

// ── Problems ─────────────────────────────────────────────────────────────────

/**
 * What can be wrong with a record that decodes.
 *
 * @since v2.0 (Phase 19)
 */
export type ChainProblemKind =
  | 'seq'
  | 'first_record'
  | 'first_prev'
  | 'fork'
  | 'evidence_seq'
  | 'evidence_fork'
  | 'hash'
  | 'tag'
  | 'checkpoint'
  | 'weaker_method'
  | 'retired_key'
  | 'carried';

/**
 * A chain problem. `detail` completes "batch seq A–B from writer W …" and
 * never quotes record content.
 *
 * @since v2.0 (Phase 19)
 */
export interface ChainProblem {
  readonly kind: ChainProblemKind;
  readonly seq: number;
  readonly detail: string;
}

/**
 * What can be wrong with a batch whose framing is valid: its place in the
 * file (`seq_gap`, `seq_repeat`; `snapshot_incomplete`: before the end of the
 * snapshot that opens it), its header time, a record that doesn't decode, or a
 * chain problem.
 *
 * @since v2.0 (Phase 19)
 */
export interface BatchProblem {
  readonly kind: 'seq_gap' | 'seq_repeat' | 'time' | 'snapshot_incomplete' | RecordProblem | ChainProblemKind;
  /** The record at fault, when there is one. */
  readonly seq: number | null;
  /** Completes "batch seq A–B from writer W …"; never quotes record content. */
  readonly detail: string;
}

/**
 * Thrown by {@link JournalChain.seal} for records the verifier would refuse:
 * a programming error in the writer, never a caller's.
 *
 * @since v2.0 (Phase 19)
 */
export class JournalChainError extends Error {
  readonly code = 'MCPACK_JOURNAL_CHAIN';
  readonly problem: BatchProblem;

  constructor(problem: BatchProblem) {
    super(`MCPack: internal: the journal would refuse this batch: it ${problem.detail}.`);
    this.name = 'JournalChainError';
    this.problem = problem;
  }
}

function seqRange(first: number, last: number): string {
  return first === last ? `seq ${first}` : `seq ${first}–${last}`;
}

const RECORD_PROBLEM_TEXT: Readonly<Record<RecordProblem, string>> = {
  utf8: "a record that isn't valid UTF-8",
  json: "a record that isn't valid JSON",
  duplicate_key: 'duplicate JSON keys in the record',
  not_canonical: "a record that isn't in canonical JSON form",
  shape: 'an invalid record',
};

// ── The chain state ──────────────────────────────────────────────────────────

/**
 * The state key of the `carried` list (ADR-004 decision 9, red team RT-16;
 * board Q5): `{ "v": 0, "items": { "<id>": HashSetting } }`, an ID being a
 * hold ID or a window's state key. **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export const CARRIED_KEY = 'mcpack/carried';

/**
 * The state key of the last compaction's record (`CompactionRecord`,
 * compaction.ts): in a snapshot it names the snapshot's first and last seq.
 * **[INTERNAL]**
 *
 * @since v2.0 (Phase 19)
 */
export const COMPACTION_KEY = 'mcpack/compaction';

/**
 * Where the setting changed: from `fromSeq` on, `setting` is active.
 *
 * @since v2.0 (Phase 19)
 */
export interface SettingChange {
  readonly fromSeq: number;
  readonly setting: HashSetting;
  readonly reason: CheckpointReason;
}

/**
 * Options of a {@link JournalChain}.
 *
 * @since v2.0 (Phase 19)
 */
export interface ChainOptions {
  /** Finds tags in state records; without it, state values aren't checked for tags. */
  readonly stateTags?: StateTagSource;
}

/** A state tag that didn't fit the setting for its seq: excused only if its item is on the batch's carried list. */
interface DeferredTag {
  readonly seq: number;
  readonly tag: FoundTag;
  readonly carriedId: string | undefined;
}

/** The snapshot that opens the file, while its last record hasn't been read. */
interface OpenSnapshot {
  readonly fromSeq: number;
  /** Its last seq; null until its {@link COMPACTION_KEY} record is read. */
  readonly throughSeq: number | null;
  readonly writer: number;
}

/** The last seq of the snapshot starting at `fromSeq`, if its compaction record is in `records`. */
function snapshotEnd(records: readonly JournalRecord[], fromSeq: number): number | null {
  for (const record of records) {
    if (record.kind !== 'state' || record.key !== COMPACTION_KEY || !isPlainObject(record.value)) continue;
    const through = record.value['throughSeq'];
    if (record.value['restatementSeq'] === fromSeq && typeof through === 'number' && through >= record.seq) return through;
  }
  return null;
}

/** Whether a batch is the offline tool's `gap` record of an accepted truncation (tool.ts). */
function acceptsTruncation(records: readonly JournalRecord[]): boolean {
  const first = records[0];
  return first?.kind === 'evidence' && first.record.phase === 'gap' && (first.record as unknown as Record<string, unknown>)['cause'] === 'accepted_truncation';
}

interface ChainData {
  /** The next record's seq; null while no record is chained. */
  nextSeq: number | null;
  head: Digest | null;
  nextEvidenceSeq: number | null;
  evidenceHead: Digest | null;
  /** The setting for `nextSeq`; null while no record is chained. */
  setting: HashSetting | null;
  history: readonly SettingChange[];
  retiredContent: ReadonlySet<string>;
  retiredPrincipal: ReadonlySet<string>;
  carried: ReadonlyMap<string, HashSetting>;
  /** True while chaining the batch that opens a file with a restatement (the snapshot may restate older carried settings). */
  snapshotBatch: boolean;
  /** The snapshot that opens the file, until its last record is read or its loss accepted; else null. */
  snapshot: OpenSnapshot | null;
  batches: number;
  records: number;
  lastTime: number | null;
  maxTime: number | null;
  maxWriter: number | null;
  /** The previous batch held a clock reset record, so this batch's time may be lower (§2.1, §3.4). */
  afterReset: boolean;
}

/** Outcome of {@link JournalChain.acceptBatch}. @since v2.0 (Phase 19) */
export type BatchCheck =
  | { readonly ok: true; readonly records: readonly JournalRecord[]; readonly clockReset: boolean }
  | { readonly ok: false; readonly problem: BatchProblem };

/**
 * A record ready to chain: its body and, except for events (whose body holds
 * the seq), its body digest, computed before the write lock (§2.4).
 *
 * @since v2.0 (Phase 19)
 */
export interface PreparedRecord {
  readonly kind: RecordKind;
  readonly body: Readonly<Record<string, unknown>>;
  readonly alg: HashAlg;
  readonly bodyDigest: Digest | null;
}

/**
 * An evidence record without its chain fields.
 *
 * @since v2.0 (Phase 19)
 */
export type EvidenceBody = { readonly v: 0; readonly phase: EvidencePhaseName } & object;

/**
 * A record before it is chained: no `seq`, `prev`, `evidenceSeq`,
 * `evidencePrev` or `hash` (and no `event.seq`).
 *
 * @since v2.0 (Phase 19)
 */
export type UnchainedRecord =
  | { readonly kind: 'state'; readonly key: string; readonly value: unknown }
  | { readonly kind: 'event'; readonly event: object }
  | ({ readonly kind: 'writer' } & Omit<WriterRecord, 'v' | 'kind' | 'seq' | 'prev' | 'hash'>)
  | { readonly kind: 'evidence'; readonly record: EvidenceBody };

/**
 * The body of a record and, except for an event, its digest under `alg`
 * (the method the writer expects for the seq it will get). Run before the
 * write lock; {@link JournalChain.seal} recomputes the digest if the seq's
 * method turns out to differ.
 *
 * @since v2.0 (Phase 19)
 */
export function prepareRecord(record: UnchainedRecord, alg: HashAlg): PreparedRecord {
  const body = Object.create(null) as Record<string, unknown>;
  if (record.kind === 'evidence') {
    const source = record.record as Record<string, unknown>;
    for (const key of Object.keys(source)) if (!CHAIN_FIELDS.has(key)) body[key] = source[key];
  } else {
    body['v'] = RECORD_VERSION;
    const source = record as Record<string, unknown>;
    for (const key of Object.keys(source)) if (!CHAIN_FIELDS.has(key)) body[key] = source[key];
  }
  const bodyDigest = record.kind === 'event' ? null : digestOf(alg, canonicalise(body, { undefinedMembers: 'omit' }));
  return { kind: record.kind, body, alg, bodyDigest };
}

/** Where a file's chain starts when it doesn't start at seq 1: a compaction snapshot links to the head it replaces. */
export interface ChainStart {
  readonly seq: number;
  readonly prev: Digest;
  readonly evidenceSeq: number;
  readonly evidencePrev: Digest;
}

function isClockReset(record: JournalRecord): boolean {
  if (record.kind !== 'evidence' || record.record.phase !== 'clock') return false;
  const clock = (record.record as unknown as Record<string, unknown>)['clock'];
  return isPlainObject(clock) && clock['event'] === 'reset';
}

/**
 * The verified state of a journal prefix: both chain heads, the setting for
 * the next seq and its history, the retired key IDs, the carried list, and
 * the batch counters. It verifies batches read from disk
 * ({@link JournalChain.acceptBatch}) and chains new ones
 * ({@link JournalChain.seal}) by the same rules. Both are atomic: a batch is
 * applied whole or not at all.
 *
 * @since v2.0 (Phase 19)
 */
export class JournalChain {
  #s: ChainData;
  readonly #options: ChainOptions;

  private constructor(data: ChainData, options: ChainOptions) {
    this.#s = data;
    this.#options = options;
  }

  /** The chain of an empty journal. */
  static empty(options: ChainOptions = {}): JournalChain {
    return new JournalChain(
      {
        nextSeq: null,
        head: null,
        nextEvidenceSeq: null,
        evidenceHead: null,
        setting: null,
        history: [],
        retiredContent: new Set(),
        retiredPrincipal: new Set(),
        carried: new Map(),
        snapshotBatch: false,
        snapshot: null,
        batches: 0,
        records: 0,
        lastTime: null,
        maxTime: null,
        maxWriter: null,
        afterReset: false,
      },
      options,
    );
  }

  /** The last chained seq; 0 when empty. */
  get headSeq(): number {
    return this.#s.nextSeq === null ? 0 : this.#s.nextSeq - 1;
  }

  /** The last record's hash; null when empty. */
  get head(): Digest | null {
    return this.#s.head;
  }

  /** The last evidence record's `evidenceSeq`; 0 when there is none. */
  get evidenceSeq(): number {
    return this.#s.nextEvidenceSeq === null ? 0 : this.#s.nextEvidenceSeq - 1;
  }

  /** The last evidence record's hash; null when there is none. */
  get evidenceHead(): Digest | null {
    return this.#s.evidenceHead;
  }

  /** The setting for the next record; null when empty. */
  get setting(): HashSetting | null {
    return this.#s.setting;
  }

  /** Every setting change, the file's first checkpoint first. */
  get history(): readonly SettingChange[] {
    return this.#s.history;
  }

  /** The carried list in force. */
  get carried(): ReadonlyMap<string, HashSetting> {
    return this.#s.carried;
  }

  /** Batches and records chained. */
  get batches(): number {
    return this.#s.batches;
  }

  get records(): number {
    return this.#s.records;
  }

  /** The last batch's header time, and the highest seen (the gate clock's high-water mark, D-19-18). */
  get lastTime(): number | null {
    return this.#s.lastTime;
  }

  get maxTime(): number | null {
    return this.#s.maxTime;
  }

  /**
   * The highest writer number in a batch header. Writer 0, reserved for
   * offline operator tools, needs no `writer` record and never raises it
   * above a copy's number (copies number themselves from 1; `MAX_WRITER`).
   */
  get maxWriter(): number | null {
    return this.#s.maxWriter;
  }

  /**
   * What is wrong if nothing more of the journal can be read: the file opens
   * with a compaction snapshot whose last record isn't in this prefix (module
   * comment). Null when there is no snapshot, or it is whole. Never quotes
   * record content.
   */
  get snapshotProblem(): string | null {
    const open = this.#s.snapshot;
    if (open === null) return null;
    const range = open.throughSeq === null ? `seq ${open.fromSeq} on; the record naming its last seq can't be read` : seqRange(open.fromSeq, open.throughSeq);
    return (
      `the compaction snapshot the journal opens with (${range}) isn't whole: its records after seq ${this.headSeq}, ` +
      "and the plans, holds, quotas and finished runs in them, can't be read; if there is a journal.kept, restore it first " +
      '(docs/journal.md, When the compaction snapshot is damaged)'
    );
  }

  #fork(): JournalChain {
    return new JournalChain({ ...this.#s }, this.#options);
  }

  /**
   * Verifies one decoded batch against this prefix and, if it passes, applies
   * it: seq continuity (no gap, no repeat), header time never lower than the
   * previous batch's (except in a batch holding a clock reset record or the
   * one right after it), no other writer's batch before the end of the
   * snapshot that opens the file, each frame a valid record (no duplicate keys,
   * canonical), each record's seq in place, both chains, each `hash`, the
   * setting for each seq and every tag. On a problem nothing changes.
   */
  acceptBatch(header: BatchHeader, frames: readonly Uint8Array[]): BatchCheck {
    const s = this.#s;
    const lastSeq = header.firstSeq + header.count - 1;
    if (s.nextSeq !== null && header.firstSeq !== s.nextSeq) {
      const expected = s.nextSeq;
      return header.firstSeq > expected
        ? { ok: false, problem: { kind: 'seq_gap', seq: null, detail: `skips ${seqRange(expected, header.firstSeq - 1)}` } }
        : { ok: false, problem: { kind: 'seq_repeat', seq: null, detail: `repeats ${seqRange(header.firstSeq, Math.min(lastSeq, expected - 1))}` } };
    }
    const records: JournalRecord[] = [];
    for (let i = 0; i < frames.length; i += 1) {
      const seq = header.firstSeq + i;
      const decoded = decodeRecord(frames[i] as Uint8Array);
      if (!decoded.ok) {
        const extra = decoded.problem === 'shape' ? ` (${decoded.detail})` : '';
        return { ok: false, problem: { kind: decoded.problem, seq, detail: `has ${RECORD_PROBLEM_TEXT[decoded.problem]} at seq ${seq}${extra}` } };
      }
      const got = linksOf(decoded.record).seq;
      if (got !== seq) return { ok: false, problem: { kind: 'seq', seq, detail: `numbers a record ${got} where seq ${seq} belongs` } };
      records.push(decoded.record);
    }
    const timeProblem = this.#timeProblem(header.time, records);
    if (timeProblem !== null) return { ok: false, problem: timeProblem };
    const early = this.#earlyProblem(header.writer, records);
    if (early !== null) return { ok: false, problem: early };
    const fork = this.#fork();
    const deferred: DeferredTag[] = [];
    for (const record of records) {
      const problem = fork.#accept(record, undefined, deferred);
      if (problem !== null) return { ok: false, problem };
    }
    const problem = fork.#settleDeferred(deferred);
    if (problem !== null) return { ok: false, problem };
    fork.#noteBatch(header, records);
    this.#s = fork.#s;
    return { ok: true, records, clockReset: records.some(isClockReset) };
  }

  /**
   * Chains prepared records as the next batch, under the write lock: assigns
   * each its seq, `prev` and, for evidence, `evidenceSeq` and `evidencePrev`,
   * then its `hash` under the setting for its seq, and checks every rule
   * {@link acceptBatch} checks, the record shapes and the header time
   * included, and refuses an evidence phase this version doesn't know, which
   * acceptBatch takes. Throws {@link JournalChainError} if one fails.
   *
   * Changes nothing: it returns the records and the chain after them. The
   * writer adopts `next` only once the batch is written and fsynced, so a
   * batch that fails to encode or to reach the disk leaves the chain as it
   * was. `start` is for an empty chain that doesn't begin at seq 1 (a
   * compaction snapshot).
   */
  seal(
    prepared: readonly PreparedRecord[],
    header: Pick<BatchHeader, 'time' | 'writer'>,
    start?: ChainStart,
  ): { readonly records: readonly JournalRecord[]; readonly next: JournalChain } {
    const fork = this.#fork();
    const records: JournalRecord[] = [];
    const deferred: DeferredTag[] = [];
    for (const p of prepared) {
      const record = fork.#build(p, start);
      const seq = linksOf(record).seq;
      const shaped = checkRecordShape(record, 'writer');
      if (!shaped.ok) throw new JournalChainError({ kind: 'shape', seq, detail: `has an invalid record at seq ${seq} (${shaped.detail})` });
      const problem = fork.#accept(record, linksOf(record).hash, deferred);
      if (problem !== null) throw new JournalChainError(problem);
      records.push(record);
    }
    const problem = fork.#settleDeferred(deferred) ?? this.#timeProblem(header.time, records) ?? this.#earlyProblem(header.writer, records);
    if (problem !== null) throw new JournalChainError(problem);
    fork.#noteBatch(header, records);
    return { records, next: fork };
  }

  /** A header time lower than the previous batch's, outside a clock reset (§2.1). */
  #timeProblem(time: number, records: readonly JournalRecord[]): BatchProblem | null {
    const s = this.#s;
    if (s.lastTime === null || time >= s.lastTime || s.afterReset || records.some(isClockReset)) return null;
    return { kind: 'time', seq: null, detail: `has header time ${time}, before the previous batch's ${s.lastTime}` };
  }

  /** Another writer's batch before the snapshot that opens the file is whole, unless an operator accepted its loss (module comment). */
  #earlyProblem(writer: number, records: readonly JournalRecord[]): BatchProblem | null {
    const open = this.#s.snapshot;
    if (open === null || writer === open.writer || acceptsTruncation(records)) return null;
    return { kind: 'snapshot_incomplete', seq: null, detail: `comes too early: ${this.snapshotProblem}` };
  }

  /** Follows the snapshot that opens the file to its last record, or to the truncation accepted inside it. */
  #followSnapshot(writer: number, records: readonly JournalRecord[]): void {
    const s = this.#s;
    const open = s.snapshotBatch ? { fromSeq: linksOf(records[0] as JournalRecord).seq, throughSeq: null, writer } : s.snapshot;
    if (open === null) return;
    const throughSeq = open.throughSeq ?? snapshotEnd(records, open.fromSeq);
    const ended = writer !== open.writer || (throughSeq !== null && this.headSeq >= throughSeq);
    s.snapshot = ended ? null : { ...open, throughSeq };
  }

  /** The batch counters and the snapshot's end, after a batch is chained. */
  #noteBatch(header: Pick<BatchHeader, 'time' | 'writer'>, records: readonly JournalRecord[]): void {
    const s = this.#s;
    s.batches += 1;
    s.records += records.length;
    s.lastTime = header.time;
    s.maxTime = s.maxTime === null ? header.time : Math.max(s.maxTime, header.time);
    s.maxWriter = s.maxWriter === null ? header.writer : Math.max(s.maxWriter, header.writer);
    s.afterReset = records.some(isClockReset);
    this.#followSnapshot(header.writer, records);
    s.snapshotBatch = false;
  }

  /** Builds one record from a prepared body: its links and its hash under the setting for its seq. */
  #build(p: PreparedRecord, start: ChainStart | undefined): JournalRecord {
    const s = this.#s;
    const seq = s.nextSeq ?? start?.seq ?? 1;
    const first = s.nextSeq === null;
    const own = first && p.kind === 'evidence' ? (p.body['nextHash'] as HashSetting | undefined) : undefined;
    const setting = s.setting ?? (isHashSetting(own) ? own : null);
    // A first record that isn't a checkpoint is refused by #accept; hash it under any method meanwhile.
    const alg: HashAlg = setting?.alg ?? p.alg;
    const prev = s.head ?? (first && start !== undefined ? start.prev : zeroDigest(alg));
    const body = p.body;
    if (p.kind === 'evidence') {
      const evidenceSeq = s.nextEvidenceSeq ?? start?.evidenceSeq ?? 1;
      const evidencePrev = s.evidenceHead ?? start?.evidencePrev ?? zeroDigest(alg);
      const bodyDigest = p.alg === alg && p.bodyDigest !== null ? p.bodyDigest : digestOf(alg, canonicalise(body, { undefinedMembers: 'omit' }));
      const hash = digestOf(alg, hashInput('evidence', seq, prev, evidenceSeq, evidencePrev, bodyDigest));
      return { v: 0, kind: 'evidence', record: { ...body, seq, prev, evidenceSeq, evidencePrev, hash } as unknown as ChainedEvidence };
    }
    const full: Record<string, unknown> = { ...body };
    if (p.kind === 'event') full['event'] = { ...(body['event'] as object), seq };
    const digest = p.alg === alg && p.bodyDigest !== null ? p.bodyDigest : digestOf(alg, canonicalise(full, { undefinedMembers: 'omit' }));
    const hash = digestOf(alg, hashInput(p.kind, seq, prev, null, null, digest));
    return { ...full, seq, prev, hash } as unknown as JournalRecord;
  }

  #settleDeferred(deferred: readonly DeferredTag[]): ChainProblem | null {
    for (const d of deferred) {
      const carried = d.carriedId === undefined ? undefined : this.#s.carried.get(d.carriedId);
      if (carried === undefined || !tagFits(d.tag, carried)) {
        return { kind: 'tag', seq: d.seq, detail: `has a hash tag at seq ${d.seq} (${d.tag.field}) that the hash setting for its seq doesn't allow` };
      }
    }
    return null;
  }

  /**
   * Verifies one record against the state and applies it. `known` is the
   * hash `seal` just computed, so it isn't computed twice.
   */
  #accept(record: JournalRecord, known: Digest | undefined, deferred: DeferredTag[]): ChainProblem | null {
    const s = this.#s;
    const l = linksOf(record);
    const seq = l.seq;
    const evidence = record.kind === 'evidence' ? (record.record as unknown as Readonly<Record<string, unknown>> & ChainedEvidence) : null;
    const first = s.nextSeq === null;
    const fail = (kind: ChainProblemKind, detail: string): ChainProblem => ({ kind, seq, detail });

    // The setting for this seq: the file's first record is hashed under its own nextHash.
    let setting: HashSetting;
    if (first) {
      if (evidence === null || evidence.phase !== 'checkpoint') return fail('first_record', `doesn't start with a checkpoint record at seq ${seq}`);
      const reason = evidence['reason'];
      if (seq === 1 && reason !== 'first') return fail('first_record', "starts with a checkpoint at seq 1 that isn't the deployment's first");
      if (seq !== 1 && reason !== 'restatement') return fail('first_record', `starts the file at seq ${seq} with a checkpoint that isn't a restatement`);
      setting = evidence['nextHash'] as HashSetting;
    } else {
      setting = s.setting as HashSetting;
    }
    const alg = setting.alg;

    // The main chain.
    if (first) {
      if (seq === 1 && l.prev !== zeroDigest(alg)) return fail('first_prev', "has a first record whose prev isn't its method's all-zero digest");
      if (seq !== 1 && isZeroDigest(l.prev)) return fail('first_prev', `has an all-zero prev at seq ${seq}, which only seq 1 may have`);
    } else if (l.prev !== s.head) {
      return fail('fork', `forks the chain at seq ${seq} (its prev isn't the hash of seq ${seq - 1})`);
    }

    // The evidence chain.
    if (evidence !== null) {
      const evidenceSeq = evidence.evidenceSeq;
      const evidencePrev = evidence.evidencePrev;
      if (s.nextEvidenceSeq === null) {
        if (seq === 1 && (evidenceSeq !== 1 || evidencePrev !== zeroDigest(alg))) {
          return fail('evidence_seq', "has a first evidence record whose evidenceSeq isn't 1 or whose evidencePrev isn't its method's all-zero digest");
        }
        if (seq !== 1 && (evidenceSeq < 2 || evidenceSeq > seq || isZeroDigest(evidencePrev))) {
          return fail('evidence_seq', `starts the file's evidence chain at seq ${seq} with an impossible evidenceSeq or an all-zero evidencePrev`);
        }
      } else if (evidenceSeq !== s.nextEvidenceSeq) {
        return fail('evidence_seq', `breaks the evidence chain at seq ${seq} (evidenceSeq ${evidenceSeq}, expected ${s.nextEvidenceSeq})`);
      } else if (evidencePrev !== s.evidenceHead) {
        return fail('evidence_fork', `breaks the evidence chain at seq ${seq} (its evidencePrev isn't the hash of evidence record ${evidenceSeq - 1})`);
      }
    }

    // The record's own hash, under the method for its seq.
    const hash = known ?? recordHash(record, alg);
    if (hash !== l.hash) return fail('hash', `fails chain verification at seq ${seq} (its hash isn't the hash of its contents under ${alg})`);

    // Tags.
    if (evidence !== null) {
      const field = evidenceTagMismatch(evidence, setting);
      if (field !== null) return fail('tag', `has a hash tag at seq ${seq} (${field}) that the hash setting for its seq doesn't allow`);
    } else if (record.kind === 'state' && this.#options.stateTags !== undefined) {
      const found = this.#options.stateTags(record.key, record.value);
      for (const tag of found?.tags ?? []) {
        if (!tagFits(tag, setting)) deferred.push({ seq, tag, carriedId: found?.carriedId });
      }
    }

    // A checkpoint after the file's first record can only announce a switch.
    let next: HashSetting | null = null;
    if (evidence !== null && evidence.phase === 'checkpoint' && !first) {
      const reason = evidence['reason'] as CheckpointReason;
      if (reason !== 'switch') return fail('checkpoint', `has a ${reason} checkpoint at seq ${seq}, where only a switch may appear`);
      next = evidence['nextHash'] as HashSetting;
      if (rank(next.alg) < rank(alg)) return fail('weaker_method', `switches to a weaker hash method at seq ${seq} (${alg} to ${next.alg})`);
      if (next.contentKeyId !== setting.contentKeyId && s.retiredContent.has(next.contentKeyId)) {
        return fail('retired_key', `reuses the retired content key ID "${next.contentKeyId}" at seq ${seq}`);
      }
      if (next.principalKeyId !== setting.principalKeyId && s.retiredPrincipal.has(next.principalKeyId)) {
        return fail('retired_key', `reuses the retired principal key ID "${next.principalKeyId}" at seq ${seq}`);
      }
    }

    // The carried list (RT-16).
    if (record.kind === 'state' && record.key === CARRIED_KEY) {
      const problem = this.#applyCarried(record.value, setting, seq);
      if (problem !== null) return problem;
    }

    // Apply.
    s.nextSeq = seq + 1;
    s.head = hash;
    if (evidence !== null) {
      s.nextEvidenceSeq = evidence.evidenceSeq + 1;
      s.evidenceHead = hash;
    }
    if (first) {
      s.setting = setting;
      s.history = [{ fromSeq: seq, setting, reason: evidence?.['reason'] as CheckpointReason }];
      s.snapshotBatch = seq !== 1;
    } else if (next !== null) {
      if (next.contentKeyId !== setting.contentKeyId) s.retiredContent = new Set([...s.retiredContent, setting.contentKeyId]);
      if (next.principalKeyId !== setting.principalKeyId) s.retiredPrincipal = new Set([...s.retiredPrincipal, setting.principalKeyId]);
      s.setting = next;
      s.history = [...s.history, { fromSeq: seq + 1, setting: next, reason: 'switch' }];
    }
    return null;
  }

  /**
   * A write of the carried list. Removing items is always allowed. A new or
   * changed item must name the setting active at this seq, so it can only
   * excuse tags made before a switch that follows; in the batch that opens a
   * snapshot, it may restate any setting no stronger than the active one.
   */
  #applyCarried(value: unknown, setting: HashSetting, seq: number): ChainProblem | null {
    const s = this.#s;
    if (value === null) {
      s.carried = new Map();
      return null;
    }
    const invalid: ChainProblem = { kind: 'carried', seq, detail: `has an invalid carried list at seq ${seq}` };
    if (!isPlainObject(value) || value['v'] !== 0 || !isPlainObject(value['items']) || Object.keys(value).length !== 2) return invalid;
    const items = value['items'];
    const next = new Map<string, HashSetting>();
    for (const id of Object.keys(items)) {
      const item = items[id];
      if (!isHashSetting(item)) return invalid;
      const old = s.carried.get(id);
      if (old === undefined || !sameSetting(old, item)) {
        const allowed = sameSetting(item, setting) || (s.snapshotBatch && rank(item.alg) <= rank(setting.alg));
        if (!allowed) {
          return { kind: 'carried', seq, detail: `lists a carried item at seq ${seq} under a hash setting that isn't active there` };
        }
      }
      next.set(id, item);
    }
    s.carried = next;
    return null;
  }
}
