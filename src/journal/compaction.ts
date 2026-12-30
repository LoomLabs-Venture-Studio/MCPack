/**
 * Compaction (ADR-001 §4.6 steps 1–4, §4.5 step 2, §4.7 item 9, §8 decision
 * 9; ADR-004 decision 9 "Compaction restates the active setting"; ADR-003
 * §5.3, decision 5; D-19-20, D-19-27; red team RT-02; FU-08; plan 19-15).
 *
 * **What it does.** The copy holding the compaction duty replaces the
 * journal with a **snapshot** of the whole live state view
 * ({@link buildSnapshot}), in a new file that continues both chains. The
 * costly part runs **before the write lock** (option B, the 19-15 fix): every
 * state record's body digest and frame parts are prepared from the view
 * ({@link draftSnapshot}), in slices that yield to the event loop. Under the
 * lock the copy catches up on what was written meanwhile (the delta), builds
 * the snapshot from the view as it then is, and seals it, reusing the draft
 * for every value that didn't change; the result is byte for byte what a
 * snapshot built wholly under the lock is. The view is brought to the new
 * file right after the lock is released. The snapshot:
 * 1. Its first record is a `checkpoint` restatement linking to the replaced
 *    head (`prev`, `evidencePrev`), whose `nextHash` restates the active
 *    setting. Then every state key in key order, then the hold events some
 *    configured subscriber hasn't acknowledged. When the first batch would
 *    fill up before the carried list, the list comes right after the
 *    restatement instead ({@link sealSnapshot}).
 * 2. It is written to {@link SNAPSHOT_TEMP_FILE} and `fsync`ed; the journal is
 *    hard-linked to {@link KEPT_FILE}; the snapshot is renamed over the
 *    journal; the directory is `fsync`ed. (A crash between the link and the
 *    rename leaves two names on the old file: startup removes the extra one.)
 * 3. The kept file stays until it is no longer needed
 *    ({@link KeptFileState}): the sink has acknowledged every evidence record
 *    it holds (the drain reads them from it: evidence is never dropped
 *    unsent), and the checkpoint store holds a checkpoint at or after the
 *    restatement. Without a checkpoint store, and with nothing unsent, it is
 *    deleted at once, before the write lock is released.
 *
 *    **Only the compaction it belongs to deletes it** (I-1, 2026-12-10). The
 *    file has a fixed name, and a copy can stall between clearing the record
 *    and deleting the file (a `SIGSTOP`, a frozen cgroup) for long enough that
 *    another copy takes the duty over and compacts, making a new kept file
 *    with evidence not yet sent. So the deletion runs under the write lock,
 *    after catching up, and only while {@link COMPACTION_KEY} still names the
 *    same compaction (its restatement's seq, which every compaction raises)
 *    with nothing waiting (`kept: null`); otherwise the file is the newer
 *    compaction's and stays. The check reads the journal, not anything the
 *    copy remembers, so a settle in another copy or after a restart deletes
 *    the file as the compacting copy would.
 *
 *    **Never on a guess** (2026-12-27). A kept file found by startup, by a
 *    settle or by the next compaction is deleted only on a fact read from the
 *    two files ({@link keptFileStanding}): it is the journal this one's
 *    snapshot replaced and the record says nothing waits for it, or the
 *    journal holds everything in it. Any other one stays, with an operator
 *    line, and the next compaction gives it another name. One whose evidence
 *    the drain went past without sending (it was away or damaged then) is
 *    such a file too, whatever the sink acknowledged after it; and an I/O
 *    error on it decides nothing ({@link KeptFileUnreadableError}).
 * 4. **The raw-data deadline wins** (§8 decision 9): once the deleted sealed
 *    data it holds is {@link RAW_DATA_DEADLINE_MS} old, a kept file whose
 *    evidence the sink has is deleted even while the checkpoint store is
 *    unreachable, after an `alarm_gap` record naming the stretch the tamper
 *    alarm can no longer verify (from the store's last known checkpoint to the
 *    replaced head). A compaction made while the store is away takes the
 *    deployment's last known anchor (`mcpack/anchor`, 20-04) as its kept
 *    file's, so that stretch starts where the store really stopped.
 *
 * **What the snapshot holds** (§4.6 step 1): every state key, so nothing the
 * gate reads is lost (plans, holds and tombstones, the dedupe index, sealed
 * requests and results in retention, seal counters, reservations and
 * operations, usage windows, admission counters, duty epochs, the sink's
 * position, subscriber positions, the carried list, clock reset requests),
 * minus what it drops:
 * - closed plans, unless a dead letter refers to one (18-CARRY C7; RT-15);
 * - hold records made under a setting no longer active that are final and
 *   not carried (closed at a switch, approved plan holds, whose plans the
 *   switch closed, or old tombstones: no lookup can reach any of them), with
 *   their grants, actions, dedupe entries and the operation records of their
 *   runs (ADR-004 decision 9; the 19-15 fix);
 * - old-key usage windows that are spent, with their carried entries (Q5);
 * - sessions that have ended, which the sweep deletes too (21C);
 * - operation records past their retention (`keepUntil`), which the sweep
 *   deletes too (the 19-15 fix; ADR-001 §4.6);
 * - hold events every configured subscriber acknowledged (D-19-23);
 * - `writer` records: the highest writer number and the highest generation
 *   with its fingerprint are restated in {@link WRITERS_KEY}.
 * Deleted keys aren't carried over, which is what removes their bytes from
 * the disk once the kept file goes (ADR-003 §5.3). Evidence records aren't
 * restated: the sink holds them, and the evidence chain continues from the
 * replaced head.
 *
 * **Deterministic.** The snapshot is a pure function of the state at the
 * replaced head and the parameters recorded in its own {@link COMPACTION_KEY}
 * record, so a restart whose checkpoint store's latest predates the
 * snapshot rebuilds it from the kept file and compares
 * ({@link checkBeforeJournal}).
 *
 * **Triggers** (D-19-27, §6.1, not configurable):
 * - **size** (item 5, {@link SIZE_TRIGGER}, as the board decided on
 *   2026-12-10): the journal has reached {@link COMPACT_AT_BYTES} (100 MiB)
 *   and {@link COMPACT_SNAPSHOT_FACTOR} times the snapshot its file starts
 *   with, so a live state near or past the threshold can't make it compact on
 *   every tick;
 * - deleted sealed data is in it and {@link SEALED_DATA_COMPACTION_MS} passed
 *   since its file started;
 * - at least every {@link COMPACTION_INTERVAL_MS}.
 *
 * **FU-08:** no compaction starts while a kept file waits.
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:os';
import { join } from 'node:path';
import { canonicalise } from '../canonical.js';
import type { Digest, HashAlg } from '../crypto/digest.js';
import { RESERVE_FREE_BYTES } from '../evidence/buffer.js';
import { ANCHOR_KEY, readAnchorRecord, readLatestCheckpoint } from '../evidence/checkpoint.js';
import type { Checkpoint, CheckpointStore } from '../evidence/sink.js';
import { buildGateEvidence, evidenceKey } from '../state/records.js';
import type { CommitBatch, CommitResult, HashSetting, Versioned } from '../state/store.js';
import { CARRIED_KEY, COMPACTION_KEY, digestOf, JournalChain, JournalChainError, prepareRecord, recordBody, tagFits } from './chain.js';
import type { ChainOptions, ChainStart, FoundTag, PreparedRecord, StateTags, UnchainedRecord } from './chain.js';
import { refusedOnFence } from './duties.js';
import type { DutyHandle, DutyStopReason, DutyWork } from './duties.js';
import { JournalFailedError } from './fileops.js';
import { sessionSpent } from '../session/over-time.js';
import { SESSION_PREFIX } from '../session/store.js';
import type { FileOps } from './fileops.js';
import {
  BATCH_MAGIC,
  checkFrameLength,
  decodeHeader,
  decodePayload,
  decodeRecord,
  encodeBatch,
  encodeRecord,
  HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
  parseKeyedDigest,
} from './format.js';
import type { JournalRecord, WriterRecord } from './format.js';
import { inspectJournal } from './recover.js';
import { frameBound } from './writer.js';

// ─── Names and timings (§1, §6.1; [DOCUMENTED]) ─────────────────────────────────

/** The replaced journal, kept until it is no longer needed (§1). @since v2.0 (Phase 19) */
export const KEPT_FILE = 'journal.kept';

/** The snapshot while it is written, before the rename (removed at startup if a crash left it). @since v2.0 (Phase 19) */
export const SNAPSHOT_TEMP_FILE = 'journal.compact.tmp';

/** Compaction by size needs the journal at least this large (D-19-27; item 5: the board's 100 MiB). @since v2.0 (Phase 19) */
export const COMPACT_AT_BYTES = 100 * 1024 * 1024;

/** …and at least this many times the snapshot its file starts with (item 5). @since v2.0 (Phase 19) */
export const COMPACT_SNAPSHOT_FACTOR = 2;

/**
 * The size trigger's numbers. Only tests pass others ({@link CompactionDutyOptions.sizeTrigger}).
 *
 * @since v2.0 (Phase 19)
 */
export interface SizeTrigger {
  /** The journal has reached this size, */
  readonly atBytes: number;
  /** and this many times its snapshot. */
  readonly snapshotFactor: number;
}

/**
 * The size trigger (§6.1; item 5, as the board decided on 2026-12-10): 100 MiB
 * and twice the snapshot, with no time floor and no size cap. The alternatives
 * the board weighed are in the phase's COMPACTION-TRIGGER.md, not in code.
 *
 * @since v2.0 (Phase 19)
 */
export const SIZE_TRIGGER: SizeTrigger = Object.freeze({ atBytes: COMPACT_AT_BYTES, snapshotFactor: COMPACT_SNAPSHOT_FACTOR });

/** Compaction once this long after the file started while it holds deleted sealed data (D-19-27). @since v2.0 (Phase 19) */
export const SEALED_DATA_COMPACTION_MS = 60 * 60 * 1000;

/** At least this often (D-19-27; ADR-003 decision 5: at least daily). @since v2.0 (Phase 19) */
export const COMPACTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How long deleted sealed data may stay on disk in a kept file (§8 decision 9; ADR-003 decision 5). @since v2.0 (Phase 19) */
export const RAW_DATA_DEADLINE_MS = 24 * 60 * 60 * 1000;

/** How often the compaction duty looks at the triggers and at a waiting kept file. @since v2.0 (Phase 19) */
export const COMPACTION_TICK_MS = 5_000;

/** Free space compaction wants beyond its estimate of the snapshot, so D9's reserve is never what it uses. @since v2.0 (Phase 19) */
export const COMPACTION_FREE_MARGIN_BYTES = 128 * 1024 * 1024;

/** While low free space keeps skipping compaction, its warning repeats at most this often (gate time). @since v2.0 (Phase 19) */
export const LOW_DISK_WARNING_MS = 60 * 60 * 1000;

/** While compaction keeps failing, its warning repeats at most this often (gate time). @since v2.0 (Phase 21B) */
export const FAILED_WARNING_MS = 60 * 60 * 1000;

/** State keys whose deletion leaves sealed data in the journal's bytes (ADR-003 §5.3): requests, results, kept results. */
export const SEALED_PREFIXES: readonly string[] = Object.freeze(['hold-request/', 'hold-result/', 'op/']);

// ─── MCPack's own state records (§2.3 `mcpack/`, [INTERNAL]) ─────────────────────

// The last compaction and its kept file. The chain reads a snapshot's end from it, so the key is defined there.
export { COMPACTION_KEY };

/** The highest writer number and generation, restated by every snapshot (writer records aren't). @since v2.0 (Phase 19) */
export const WRITERS_KEY = 'mcpack/writers';

/** Retired key IDs, so a snapshot doesn't forget them (ADR-004 decision 9: never reused). @since v2.0 (Phase 19) */
export const RETIRED_KEY = 'mcpack/retired';

/**
 * A kept file while it waits **[INTERNAL]**.
 *
 * @since v2.0 (Phase 19)
 */
export interface KeptFileState {
  /** The restatement's seq and evidenceSeq: the sink and the checkpoint store must reach them. */
  readonly restatementSeq: number;
  readonly evidenceSeq: number;
  /** The head the snapshot replaced (the kept file's last seq). */
  readonly replacedHeadSeq: number;
  /** The raw-data deadline (gate time). */
  readonly deadline: number;
  /**
   * The checkpoint store's latest seq as last read, or, read while the store
   * was away, the deployment's last known anchor (20-04; null: none known):
   * an `alarm_gap` names the stretch after it.
   */
  readonly anchoredSeq: number | null;
  /** Whether the sink keeps checkpoints. */
  readonly checkpoints: boolean;
}

/**
 * The value under {@link COMPACTION_KEY} **[INTERNAL]**: the snapshot's own
 * parameters (so it can be rebuilt) and its kept file.
 *
 * @since v2.0 (Phase 19)
 */
export interface CompactionRecord {
  readonly v: 0;
  /** The restatement's time: the snapshot's `now`. */
  readonly at: number;
  readonly restatementSeq: number;
  /** The snapshot's last record: until it is read, the file is damaged, not whole (chain.ts, module comment). */
  readonly throughSeq: number;
  /** Hold events at or before this seq were acknowledged by every configured subscriber and dropped. */
  readonly eventsFloor: number;
  readonly kept: KeptFileState | null;
}

/** The value under {@link WRITERS_KEY} **[INTERNAL]**. @since v2.0 (Phase 19) */
export interface WritersRecord {
  readonly v: 0;
  readonly maxWriter: number;
  readonly generation: number | null;
  readonly fingerprint: string | null;
}

/** The value under {@link RETIRED_KEY} **[INTERNAL]**. @since v2.0 (Phase 19) */
export interface RetiredRecord {
  readonly v: 0;
  readonly content: readonly string[];
  readonly principal: readonly string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A {@link CompactionRecord}, or undefined for anything else. @since v2.0 (Phase 19) */
export function readCompactionRecord(value: unknown): CompactionRecord | undefined {
  if (!isObject(value) || value['v'] !== 0 || !isCount(value['at']) || !isCount(value['restatementSeq'])) return undefined;
  if (!isCount(value['throughSeq']) || !isCount(value['eventsFloor'])) return undefined;
  const kept = value['kept'];
  if (kept !== null && !(isObject(kept) && isCount(kept['restatementSeq']) && isCount(kept['evidenceSeq']) && isCount(kept['deadline']))) return undefined;
  return value as unknown as CompactionRecord;
}

/** A {@link WritersRecord}, or undefined. @since v2.0 (Phase 19) */
export function readWritersRecord(value: unknown): WritersRecord | undefined {
  if (!isObject(value) || value['v'] !== 0 || !isCount(value['maxWriter'])) return undefined;
  return value as unknown as WritersRecord;
}

/** The retired key IDs a {@link RetiredRecord} lists (empty lists for anything else). @since v2.0 (Phase 19) */
export function readRetiredRecord(value: unknown): RetiredRecord {
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return isObject(value) ? { v: 0, content: list(value['content']), principal: list(value['principal']) } : { v: 0, content: [], principal: [] };
}

/**
 * The writers a journal prefix names: the previous {@link WritersRecord} with
 * every `writer` record and batch header after it folded in.
 *
 * @since v2.0 (Phase 19)
 */
export class WritersTally {
  #maxWriter = 0;
  #generation: number | null = null;
  #fingerprint: string | null = null;

  /** A restated record (a snapshot's). */
  restated(record: WritersRecord): void {
    this.#maxWriter = Math.max(this.#maxWriter, record.maxWriter);
    this.#generation_(record.generation, record.fingerprint);
  }

  /** A batch header's writer number. */
  header(writer: number): void {
    this.#maxWriter = Math.max(this.#maxWriter, writer);
  }

  /** A `writer` record. */
  writer(record: Pick<WriterRecord, 'writer' | 'generation' | 'fingerprint'>): void {
    this.#maxWriter = Math.max(this.#maxWriter, record.writer);
    this.#generation_(record.generation, record.fingerprint);
  }

  #generation_(generation: number | null, fingerprint: string | null): void {
    // As 19-07's startup check: the latest record with the highest generation names its fingerprint.
    if (generation !== null && (this.#generation === null || generation >= this.#generation)) {
      this.#generation = generation;
      this.#fingerprint = fingerprint;
    }
  }

  get maxWriter(): number {
    return this.#maxWriter;
  }

  get generation(): number | null {
    return this.#generation;
  }

  get fingerprint(): string | null {
    return this.#fingerprint;
  }

  record(): WritersRecord {
    return { v: 0, maxWriter: this.#maxWriter, generation: this.#generation, fingerprint: this.#fingerprint };
  }
}

// ─── State tags (19-04's StateTagSource, for 19-15) ─────────────────────────────

const WINDOW_PREFIXES: readonly string[] = Object.freeze(['rolling/', 'usage/', 'admission/']);

/**
 * The tags in the state records MCPack's switches care about (ADR-004
 * decision 9; red team RT-16; board Q5), for the chain
 * (`ChainOptions.stateTags`): a hold record's `contentHash` (content key) and
 * `statementDigest` and `holdRulesDigest` (the method), and the keyed digest that names a usage
 * window, rolling cap or admission counter in its key (wherever it is after
 * the prefix: `admission/user/<digest>`). The carried ID is the
 * state key. Pseudonyms (principal key) are verified under any loaded
 * principal key instead (a principal-key switch closes and rewrites nothing),
 * so they aren't held to the setting here.
 *
 * @since v2.0 (Phase 19)
 */
export function switchStateTags(key: string, value: unknown): StateTags | null {
  if (key.startsWith('hold/')) {
    if (!isObject(value)) return null;
    const tags: FoundTag[] = [];
    if (typeof value['contentHash'] === 'string') tags.push({ field: 'contentHash', value: value['contentHash'], purpose: 'content' });
    if (typeof value['statementDigest'] === 'string') tags.push({ field: 'statementDigest', value: value['statementDigest'], purpose: 'digest' });
    // A `v: 2` call hold's digest of what each engine said (21A-16a): read by the method it names, as the statement's.
    if (typeof value['holdRulesDigest'] === 'string') tags.push({ field: 'holdRulesDigest', value: value['holdRulesDigest'], purpose: 'digest' });
    return tags.length === 0 ? null : { tags, carriedId: key };
  }
  const prefix = WINDOW_PREFIXES.find((p) => key.startsWith(p));
  if (prefix === undefined || value === null) return null;
  // The keyed digest that names it: `rolling/<digest>`, `usage/<digest>`, `admission/user/<digest>`.
  const rest = key.slice(prefix.length);
  const at = rest.indexOf('hmac-');
  const tag = at < 0 ? '' : rest.slice(at);
  // `admission/deployment` and other unkeyed names carry no tag.
  if (parseKeyedDigest(tag) === null) return null;
  return { tags: [{ field: 'key', value: tag, purpose: 'content' }], carriedId: key };
}

/** The chain options every file store and reader of the journal uses (19-15). @since v2.0 (Phase 19) */
export const JOURNAL_CHAIN_OPTIONS: ChainOptions = Object.freeze({ stateTags: switchStateTags });

/** The IDs of each list read, for as long as the store keeps that value: a call asks for them, and a list can hold 22,000. */
const IDS_OF_LIST = new WeakMap<object, ReadonlySet<string>>();

/**
 * The IDs on the `carried` list (ADR-004 decision 9, board Q5 (a)): state
 * keys of holds and windows made under a setting no longer active. Made once
 * for each value a store hands out: it is frozen, and a new list is a new value.
 *
 * @since v2.0 (Phase 19)
 */
export function carriedIds(value: unknown): ReadonlySet<string> {
  if (!isObject(value) || !isObject(value['items'])) return new Set();
  const items = value['items'];
  const known = IDS_OF_LIST.get(items);
  if (known !== undefined) return known;
  const ids = new Set(Object.keys(items));
  if (Object.isFrozen(items)) IDS_OF_LIST.set(items, ids);
  return ids;
}

/** Whether every tag `switchStateTags` finds in a state record fits `setting`. @since v2.0 (Phase 19) */
export function stateFits(key: string, value: unknown, setting: HashSetting): boolean {
  return (switchStateTags(key, value)?.tags ?? []).every((tag) => tagFits(tag, setting));
}

// ─── The snapshot (pure) ────────────────────────────────────────────────────────

/** What a snapshot is built from: the state at the replaced head. @since v2.0 (Phase 19) */
export interface SnapshotView {
  /** Every state key and its value (deletes aren't in it). */
  readonly state: ReadonlyMap<string, unknown>;
  /** The hold events in the outbox, in seq order, without their `seq`. */
  readonly events: readonly { readonly seq: number; readonly event: Readonly<Record<string, unknown>> }[];
  /** The writers the replaced journal names. */
  readonly writers: WritersRecord;
}

/** The replaced head (both chains). @since v2.0 (Phase 19) */
export interface ReplacedHead {
  readonly seq: number;
  readonly hash: Digest;
  readonly evidenceSeq: number;
  readonly evidenceHash: Digest;
}

/** The snapshot's parameters: everything that isn't state. @since v2.0 (Phase 19) */
export interface SnapshotParams {
  readonly head: ReplacedHead;
  /** The active setting, which the restatement restates. */
  readonly setting: HashSetting;
  /** The restatement's time (and every time-dependent drop's `now`). */
  readonly at: number;
  readonly policyHash: Digest;
  /** The restatement's decision ID (`cp_…`). */
  readonly decisionId: string;
  readonly eventsFloor: number;
  readonly kept: KeptFileState | null;
}

/** A built snapshot. @since v2.0 (Phase 19) */
export interface Snapshot {
  readonly records: readonly UnchainedRecord[];
  readonly compaction: CompactionRecord;
  /** State keys restated, and what was dropped. */
  readonly restated: number;
  readonly dropped: { readonly keys: number; readonly events: number };
}

const CURSOR_PREFIX = 'outbox-cursor/';

/** Whether a hold record is live, its status, plan, dedupe entry and its executions' operation records, or undefined for a value that isn't one. */
function holdOf(
  value: unknown,
): { readonly live: boolean; readonly status: string; readonly planId: string | null; readonly dedupeKey?: string; readonly executions: readonly string[] } | undefined {
  if (!isObject(value) || typeof value['status'] !== 'string') return undefined;
  const executions = Array.isArray(value['executions'])
    ? value['executions'].flatMap((e) => (isObject(e) && typeof e['opKey'] === 'string' ? [e['opKey']] : []))
    : [];
  return {
    live: value['kind'] === 'plan' ? value['status'] === 'pending' : LIVE_HOLD.has(value['status']),
    status: value['status'],
    planId: typeof value['planId'] === 'string' ? value['planId'] : null,
    ...(typeof value['dedupeKey'] === 'string' ? { dedupeKey: value['dedupeKey'] } : {}),
    executions,
  };
}

/**
 * Call hold statuses that can still change, or carry a dead letter (ADR-003 §5.10). A plan hold is decided once and
 * never runs: only a pending one is live, and an approved one is as final as a denied one.
 */
const LIVE_HOLD: ReadonlySet<string> = new Set(['pending', 'approved', 'executing', 'uncertain']);

/** A window record (rolling cap, usage) has no bucket left in its window at `now`. */
function windowSpent(value: unknown, now: number): boolean {
  if (!isObject(value) || !Array.isArray(value['buckets'])) return false;
  const seconds = value['windowSeconds'];
  if (typeof seconds !== 'number' || seconds <= 0) return false;
  const width = Math.max(1000, Math.ceil((seconds * 1000) / 64));
  return (value['buckets'] as unknown[]).every((b) => Array.isArray(b) && typeof b[0] === 'number' && b[0] + width <= now - seconds * 1000);
}

/**
 * The snapshot of `view` (module comment): its records, in the order they
 * are chained, and its {@link CompactionRecord}. Pure: the same view and
 * parameters give the same records.
 *
 * @since v2.0 (Phase 19)
 */
export function buildSnapshot(view: SnapshotView, params: SnapshotParams): Snapshot {
  const { setting, at } = params;
  const carried = new Map<string, HashSetting>();
  const carriedValue = view.state.get(CARRIED_KEY);
  if (isObject(carriedValue) && isObject(carriedValue['items'])) {
    for (const [id, item] of Object.entries(carriedValue['items'])) carried.set(id, item as HashSetting);
  }

  // Plans a dead letter refers to stay, closed or not (RT-15).
  const deadLetterPlans = new Set<string>();
  for (const [key, value] of view.state) {
    if (!key.startsWith('hold/')) continue;
    const hold = holdOf(value);
    if (hold?.status === 'uncertain' && hold.planId !== null) deadLetterPlans.add(hold.planId);
  }

  const drop = new Set<string>();
  for (const [key, value] of view.state) {
    if (key === COMPACTION_KEY || key === WRITERS_KEY) {
      drop.add(key);
    } else if (key.startsWith('plan/')) {
      if (isObject(value) && value['status'] === 'closed' && !deadLetterPlans.has(String(value['id']))) drop.add(key);
    } else if (key.startsWith('hold/')) {
      const hold = holdOf(value);
      // Made under a setting no longer active, final, and not carried: closed at a switch, a plan hold approved before it,
      // or a tombstone no lookup reaches. A live one is kept, and refused at the seal: every switch closes or carries it.
      if (hold !== undefined && !hold.live && !carried.has(key) && !stateFits(key, value, setting)) {
        const d = key.slice('hold/'.length);
        drop.add(key);
        for (const other of [`hold-request/${d}`, `hold-result/${d}`, `hold-action/${d}`]) drop.add(other);
        if (hold.dedupeKey !== undefined) drop.add(hold.dedupeKey);
        // Its executions' operation records (keepUntil null: the sweep deletes them with the tombstone, 19-15 fix).
        for (const opKey of hold.executions) drop.add(opKey);
      }
    } else if (
      WINDOW_PREFIXES.some((p) => key.startsWith(p)) &&
      !stateFits(key, value, setting) &&
      (windowSpent(value, at) || (key.startsWith('admission/') && !carried.has(key)))
    ) {
      // A window with nothing left, or (21A-18) an admission record under a retired key the carried list doesn't name:
      // nothing reads it (`carriedAdmission` reads only what is listed), and restating it under its old tag would not seal.
      // A pre-21A snapshot has none (that restatement was refused), so rebuilding one drops nothing.
      drop.add(key);
    } else if (key.startsWith('op/') && isObject(value) && typeof value['keepUntil'] === 'number' && value['keepUntil'] <= at) {
      // An operation record past its retention, which the sweep deletes too (19-15 fix; ADR-001 §4.6). Records
      // without one (a hold's executions) stay with their hold.
      drop.add(key);
    } else if (key.startsWith(SESSION_PREFIX) && sessionSpent(value, at)) {
      // A session that has ended, which the sweep deletes too (21C contracts §6.4). No journal from before 21C holds one.
      drop.add(key);
    }
  }
  // Grants of dropped holds (`hold-grant/<d>/<i>`).
  for (const key of view.state.keys()) {
    if (!key.startsWith('hold-grant/')) continue;
    const d = key.slice('hold-grant/'.length).split('/')[0]!;
    if (drop.has(`hold/${d}`)) drop.add(key);
  }

  const kept = [...view.state.keys()].filter((key) => !drop.has(key));
  const keptSet = new Set(kept);
  // The carried list: only items still in the state view (ADR-004 decision 9: dropped once it leaves).
  let carriedOut: unknown = undefined;
  if (view.state.has(CARRIED_KEY)) {
    const items: Record<string, HashSetting> = {};
    for (const [id, item] of [...carried].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (keptSet.has(id)) items[id] = item;
    }
    carriedOut = { v: 0, items };
  }

  const events = view.events.filter((e) => e.seq > params.eventsFloor);
  const stateKeys = [...kept.filter((key) => key !== CARRIED_KEY), ...(carriedOut === undefined ? [] : [CARRIED_KEY]), COMPACTION_KEY, WRITERS_KEY].sort();
  const start = params.head.seq + 1;
  const firstEventSeq = start + 1 + stateKeys.length;
  const throughSeq = firstEventSeq + events.length - 1;
  const compaction: CompactionRecord = { v: 0, at, restatementSeq: start, throughSeq, eventsFloor: params.eventsFloor, kept: params.kept };

  // Subscriber positions in the new numbering: after the last restated event they had acknowledged.
  const remap = (seq: number): number => {
    let out = start;
    events.forEach((e, i) => {
      if (e.seq <= seq) out = firstEventSeq + i;
    });
    return out;
  };

  const records: UnchainedRecord[] = [
    {
      kind: 'evidence',
      record: buildGateEvidence({ ts: at, phase: 'checkpoint', decisionId: params.decisionId, policyHash: params.policyHash, reason: 'restatement', nextHash: setting }) as never,
    },
  ];
  for (const key of stateKeys) {
    let value: unknown;
    if (key === COMPACTION_KEY) value = compaction;
    else if (key === WRITERS_KEY) value = view.writers;
    else if (key === CARRIED_KEY) value = carriedOut;
    else value = view.state.get(key);
    if (key.startsWith(CURSOR_PREFIX) && isObject(value) && isCount(value['seq'])) value = { ...value, seq: remap(value['seq']) };
    records.push({ kind: 'state', key, value });
  }
  for (const e of events) records.push({ kind: 'event', event: e.event });
  return { records, compaction, restated: stateKeys.length, dropped: { keys: drop.size, events: view.events.length - events.length } };
}

/** A snapshot sealed into batches. @since v2.0 (Phase 19) */
export interface SealedSnapshot {
  readonly batches: readonly { readonly records: readonly JournalRecord[]; readonly bytes: Uint8Array }[];
  /** The chain after the last batch: the new file's. */
  readonly chain: JournalChain;
  readonly bytes: number;
}

// ─── The draft (option B: the costly part before the write lock) ────────────────

/**
 * A state record's position-free parts, prepared before the write lock
 * (19-15 option B): its body digest (§2.4 `bodyDigest`, the costly hash of the
 * whole value), the body's canonical length (batch grouping), and the
 * canonical JSON of its key and value (its frame). Reused under the lock only
 * for the same value object, so a key the delta changed is prepared again.
 *
 * @since v2.0 (Phase 19)
 */
export interface PreparedState {
  /** The value it was prepared from: reused only while the record still holds this very object. */
  readonly value: unknown;
  readonly alg: HashAlg;
  readonly bodyDigest: Digest;
  /** UTF-8 bytes of the body's canonical JSON. */
  readonly bodyBytes: number;
  readonly keyJson: string;
  readonly valueJson: string;
}

/**
 * The draft of a snapshot: prepared state records by key.
 *
 * @since v2.0 (Phase 19)
 */
export type SnapshotDraft = ReadonlyMap<string, PreparedState>;

/**
 * One state record's prepared parts. The body is `{ v: 0, kind: 'state', key,
 * value }` (prepareRecord's), whose canonical JSON (RFC 8785, keys in code-unit
 * order) is assembled from the key's and the value's.
 *
 * @since v2.0 (Phase 19)
 */
export function prepareState(key: string, value: unknown, alg: HashAlg): PreparedState {
  const keyJson = canonicalise(key, { undefinedMembers: 'omit' });
  const valueJson = canonicalise(value, { undefinedMembers: 'omit' });
  const body = `{"key":${keyJson},"kind":"state","v":0,"value":${valueJson}}`;
  return { value, alg, bodyDigest: digestOf(alg, body), bodyBytes: Buffer.byteLength(body, 'utf8'), keyJson, valueJson };
}

/** Options of {@link draftSnapshot}. @since v2.0 (Phase 19) */
export interface DraftOptions {
  /** Work this long at most before yielding to the event loop, so this copy's calls go on meanwhile; default 4 ms. */
  readonly sliceMs?: number;
  /** The clock the slices are measured on; default `performance.now`. */
  readonly timer?: () => number;
}

/**
 * The draft of the state entries `entries` (module comment; 19-15 option B),
 * prepared in slices that yield to the event loop. Before the write lock: what
 * other copies (or this one) write meanwhile is the delta, folded in under the
 * lock by preparing again the records whose value changed.
 *
 * @since v2.0 (Phase 19)
 */
export async function draftSnapshot(entries: readonly (readonly [string, unknown])[], alg: HashAlg, options: DraftOptions = {}): Promise<SnapshotDraft> {
  const sliceMs = options.sliceMs ?? 4;
  const timer = options.timer ?? (() => performance.now());
  const draft = new Map<string, PreparedState>();
  let sliceStart = timer();
  for (const [key, value] of entries) {
    draft.set(key, prepareState(key, value, alg));
    if (timer() - sliceStart >= sliceMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = timer();
    }
  }
  return draft;
}

/** A sealed state record's frame from its prepared parts: its canonical JSON (keys in code-unit order), as encodeRecord writes it. */
function stateFrame(record: { readonly seq: number; readonly prev: string; readonly hash: string }, parts: PreparedState): Uint8Array {
  const text = `{"hash":${JSON.stringify(record.hash)},"key":${parts.keyJson},"kind":"state","prev":${JSON.stringify(record.prev)},"seq":${record.seq},"v":0,"value":${parts.valueJson}}`;
  const bytes = Buffer.from(text, 'utf8');
  checkFrameLength(bytes);
  return bytes;
}

/**
 * Seal a snapshot's records into batches within the limits (§2.1:
 * {@link MAX_RECORDS} records, {@link MAX_PAYLOAD_BYTES} bytes), the first
 * linked to the replaced head. With a `draft` (19-15 option B), a state record
 * whose value is the very object the draft prepared reuses its body digest and
 * frame parts; every other record is prepared here. The result is byte for
 * byte the same either way (`test/compaction.test.ts`, option B).
 *
 * **The carried list goes in the first batch.** The chain lets only the batch
 * that opens a file restate items under earlier settings, and excuses an old
 * tag only once its item is listed (RT-16). In key order the list may fall in
 * a later batch (over 4 MiB of holds and requests before it): then it goes
 * right after the restatement. Every other snapshot stays in key order, so one
 * an earlier build wrote is still rebuilt as it is ({@link checkBeforeJournal}).
 * The list fits there: a switch measures it before it announces one
 * (`FileStateStore.switchBytes`).
 *
 * @since v2.0 (Phase 19)
 */
export function sealSnapshot(
  records: readonly UnchainedRecord[],
  head: ReplacedHead,
  setting: HashSetting,
  time: number,
  writer: number,
  draft?: SnapshotDraft,
): SealedSnapshot {
  const start: ChainStart = { seq: head.seq + 1, prev: head.hash, evidenceSeq: head.evidenceSeq + 1, evidencePrev: head.evidenceHash };
  let chain = JournalChain.empty(JOURNAL_CHAIN_OPTIONS);
  const batches: { records: readonly JournalRecord[]; bytes: Uint8Array }[] = [];
  let total = 0;
  let group: PreparedRecord[] = [];
  /** The draft's parts of each record in `group` that used them (null for one prepared here). */
  let parts: (PreparedState | null)[] = [];
  let groupBytes = 0;
  const carriedAt = records.findIndex((r) => r.kind === 'state' && r.key === CARRIED_KEY && carriedIds(r.value).size > 0);
  const flush = (): void => {
    if (group.length === 0) return;
    const first = chain.headSeq === 0;
    const sealed = chain.seal(group, { time, writer }, first ? start : undefined);
    const frames = sealed.records.map((record, i) => {
      const p = parts[i];
      return p === null || p === undefined || record.kind !== 'state' ? encodeRecord(record) : stateFrame(record, p);
    });
    const bytes = encodeBatch({ writer, firstSeq: first ? start.seq : chain.headSeq + 1, time, frames });
    batches.push({ records: sealed.records, bytes });
    total += bytes.length;
    chain = sealed.next;
    group = [];
    parts = [];
    groupBytes = 0;
  };
  for (const [i, record] of records.entries()) {
    const drafted = record.kind === 'state' ? draft?.get(record.key) : undefined;
    let prepared: PreparedRecord;
    let bodyBytes: number;
    if (drafted !== undefined && record.kind === 'state' && drafted.value === record.value && drafted.alg === setting.alg) {
      prepared = { kind: 'state', body: { v: 0, kind: 'state', key: record.key, value: record.value }, alg: drafted.alg, bodyDigest: drafted.bodyDigest };
      bodyBytes = drafted.bodyBytes;
      parts.push(drafted);
    } else {
      prepared = prepareRecord(record, setting.alg);
      bodyBytes = Buffer.byteLength(canonicalise(prepared.body, { undefinedMembers: 'omit' }), 'utf8');
      parts.push(null);
    }
    const bytes = frameBound(bodyBytes + 64);
    if (group.length > 0 && (group.length + 1 > MAX_RECORDS || groupBytes + bytes > MAX_PAYLOAD_BYTES)) {
      if (batches.length === 0 && carriedAt >= i && carriedAt > 1) {
        const moved = [records[0]!, records[carriedAt]!, ...records.slice(1, carriedAt), ...records.slice(carriedAt + 1)];
        return sealSnapshot(moved, head, setting, time, writer, draft);
      }
      const last = parts.pop()!;
      flush();
      parts.push(last);
    }
    group.push(prepared);
    groupBytes += bytes;
  }
  flush();
  return { batches, chain, bytes: total };
}

// ─── Triggers ───────────────────────────────────────────────────────────────────

/** What the triggers look at. @since v2.0 (Phase 19) */
export interface CompactionStatus {
  /** The journal file's length. */
  readonly bytes: number;
  /** When the current file started (its first batch's time: for a compacted file, the compaction), or null for an empty journal. */
  readonly startedAt: number | null;
  /** The snapshot the current file starts with, in bytes; 0 for a file that doesn't start with one. */
  readonly snapshotBytes: number;
  /** The first deletion of sealed data in the current file (gate time), or null. */
  readonly sealedDeletedAt: number | null;
  /** Records written to the current file after its snapshot (or since its start, for a never-compacted file). */
  readonly recordsSinceSnapshot: number;
}

/**
 * Why a compaction is due now, or null (D-19-27). The size trigger compares
 * the journal with its own snapshot, so a large live state can't make it
 * compact on every tick (item 5).
 *
 * @since v2.0 (Phase 19)
 */
export function compactionDue(
  status: CompactionStatus,
  now: number,
  size: SizeTrigger = SIZE_TRIGGER,
): 'size' | 'sealed_data' | 'daily' | null {
  if (status.startedAt === null || status.recordsSinceSnapshot === 0) return null;
  if (status.bytes >= size.atBytes && status.bytes >= size.snapshotFactor * status.snapshotBytes) return 'size';
  if (status.sealedDeletedAt !== null && now - status.startedAt >= SEALED_DATA_COMPACTION_MS) return 'sealed_data';
  if (now - status.startedAt >= COMPACTION_INTERVAL_MS) return 'daily';
  return null;
}

/**
 * The raw-data deadline of a kept file made at `at` (§8 decision 9): its
 * oldest deleted sealed data plus {@link RAW_DATA_DEADLINE_MS}, or, without
 * any, the compaction's time plus it.
 *
 * @since v2.0 (Phase 19)
 */
export function keptFileDeadline(at: number, sealedDeletedAt: number | null): number {
  return Math.min(at, sealedDeletedAt ?? at) + RAW_DATA_DEADLINE_MS;
}

// ─── Startup: a checkpoint before the journal's first record (§4.5 step 2) ──────

/**
 * The refusal when the checkpoint store's latest checkpoint predates the
 * journal and nothing verifies the stretch (§11.1 style) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function keptFileRefusal(checkpointSeq: number, firstSeq: number, why: string): string {
  return (
    `MCPack: the checkpoint store's latest checkpoint is seq ${checkpointSeq}, before the journal's first record (seq ${firstSeq}, a compaction ` +
    `snapshot), and ${why}, so the journal can't be compared with it. Restore a backup of the journal directory taken with its ` +
    `${KEPT_FILE} file, or, if the loss is accepted, start over with an empty checkpoint store.`
  );
}

/** What startup knows of the snapshot that opens the journal. @since v2.0 (Phase 19) */
export interface SnapshotOnDisk {
  /** The restatement: the file's first record. */
  readonly restatement: Readonly<Record<string, unknown>> & { readonly seq: number; readonly prev: Digest; readonly evidenceSeq: number; readonly evidencePrev: Digest; readonly ts: number; readonly policyHash: Digest; readonly decisionId: string; readonly nextHash: HashSetting };
  /** The snapshot's records, the restatement first, as recovery read them. */
  readonly records: readonly JournalRecord[];
  /** Its {@link CompactionRecord}. */
  readonly compaction: CompactionRecord | undefined;
  /** Every `alarm_gap` record in the journal: its stretch. */
  readonly alarmGaps: readonly { readonly fromSeq: number; readonly throughSeq: number }[];
}

/**
 * Whether the snapshot whose restatement is `r` links to `latest`, the
 * checkpoint at the head it replaced: both chains (the evidence link when
 * `latest` names the evidence record right before it) and the setting.
 */
function linkOf(latest: Checkpoint, r: SnapshotOnDisk['restatement']): 'linked' | 'head' | 'evidence' | 'setting' {
  if (r.prev !== latest.head) return 'head';
  if (latest.evidenceSeq === r.evidenceSeq - 1 && r.evidencePrev !== latest.evidenceHead) return 'evidence';
  if (canonicalise(latest.setting, { undefinedMembers: 'omit' }) !== canonicalise(r.nextHash, { undefinedMembers: 'omit' })) return 'setting';
  return 'linked';
}

/**
 * Startup's comparison when the checkpoint store's latest checkpoint `latest`
 * predates the journal (ADR-001 §4.5 step 2, §4.6 step 4; T-C4 (d)):
 * - right before the snapshot: the restatement must link to it;
 * - else the kept file must verify from `latest` to the restatement's link
 *   (both chains, the setting at `latest.seq`) and rebuild exactly the
 *   snapshot's records;
 * - when `latest` predates the kept file too (it starts with an earlier
 *   snapshot, whose own kept file went at its raw-data deadline while the
 *   store was away: §8 decision 9), the kept file must instead hold exactly
 *   one `alarm_gap` record, naming exactly the stretch from `latest.seq + 1`
 *   to that earlier snapshot's replaced head, and still verify to the
 *   restatement's link and rebuild the snapshot (the fix of 2026-12-10: a
 *   restart was refused there);
 * - when `latest` is exactly that earlier snapshot's replaced head (an empty
 *   stretch; 20-04, R-2), the kept file's first record, that snapshot's
 *   restatement, must link to it as the first case requires of the journal's,
 *   and the kept file still verify and rebuild the snapshot;
 * - else, with no kept file, an `alarm_gap` record in the journal must name
 *   exactly the stretch from `latest.seq + 1` to the replaced head.
 * Throws the refusal otherwise. Resolves with how it verified.
 *
 * @since v2.0 (Phase 19)
 */
export async function checkBeforeJournal(
  input: { readonly dir: string; readonly fileOps: FileOps; readonly latest: Checkpoint; readonly snapshot: SnapshotOnDisk },
): Promise<'linked' | 'kept_file' | 'kept_file_after_alarm_gap' | 'kept_file_linked' | 'alarm_gap'> {
  const { latest, snapshot } = input;
  const r = snapshot.restatement;
  const replaced = r.seq - 1;
  const refuse = (why: string): never => {
    throw new Error(keptFileRefusal(latest.seq, r.seq, why));
  };
  if (latest.seq === replaced) {
    const link = linkOf(latest, r);
    if (link === 'head') refuse("the snapshot doesn't link to that checkpoint");
    if (link === 'evidence') refuse("the snapshot's evidence chain doesn't link to that checkpoint");
    if (link === 'setting') refuse('the snapshot restates another hash setting');
    return 'linked';
  }
  if (latest.seq > replaced) refuse('the checkpoint is inside the snapshot');
  const path = join(input.dir, KEPT_FILE);
  let exists = true;
  try {
    await input.fileOps.stat(path);
  } catch {
    exists = false;
  }
  if (!exists) {
    const named = snapshot.alarmGaps.some((g) => g.fromSeq === latest.seq + 1 && g.throughSeq === replaced);
    if (named) return 'alarm_gap';
    return refuse(
      snapshot.alarmGaps.length === 0
        ? `its ${KEPT_FILE} file is missing and no alarm_gap record names seq ${latest.seq + 1}–${replaced}`
        : `its ${KEPT_FILE} file is missing and the alarm_gap record names another stretch than seq ${latest.seq + 1}–${replaced}`,
    );
  }
  if (snapshot.compaction === undefined) return refuse("the snapshot's compaction record is missing");

  // The kept file: read whole, verified; the state view at its head.
  const state = new Map<string, unknown>();
  const events: { seq: number; event: Record<string, unknown> }[] = [];
  const writers = new WritersTally();
  let atLatest: { hash?: string; setting?: HashSetting; evidenceHash?: string } = {};
  let setting: HashSetting | null = null;
  // The seq of the kept file's first record when that is a snapshot's restatement (the chain starts a file after seq 1
  // with nothing else), and every alarm_gap record in it. inspectJournal hands onBatch only records the chain verified.
  let first = true;
  let snapshotAt: number | null = null;
  let keptRestatement: SnapshotOnDisk['restatement'] | null = null;
  const gaps: unknown[] = [];
  const report = await inspectJournal(path, input.fileOps, {
    chainOptions: JOURNAL_CHAIN_OPTIONS,
    onBatch: (batch) => {
      writers.header(batch.header.writer);
      for (const record of batch.records) {
        const seq = record.kind === 'evidence' ? record.record.seq : record.seq;
        if (first && record.kind === 'evidence' && record.record.phase === 'checkpoint' && (record.record as unknown as { reason?: unknown }).reason === 'restatement') {
          snapshotAt = seq;
          keptRestatement = record.record as unknown as SnapshotOnDisk['restatement'];
        }
        first = false;
        if (record.kind === 'state') {
          if (record.value === null) state.delete(record.key);
          else state.set(record.key, record.value);
          if (record.key === WRITERS_KEY) {
            const w = readWritersRecord(record.value);
            if (w !== undefined) writers.restated(w);
          }
        } else if (record.kind === 'event') {
          const { seq, ...event } = record.event as unknown as Record<string, unknown> & { seq: number };
          events.push({ seq: record.seq, event });
        } else if (record.kind === 'writer') {
          writers.writer(record as WriterRecord);
        } else {
          const ev = record.record as unknown as { phase: string; nextHash?: HashSetting; evidenceSeq: number; hash: string; unverifiable?: unknown };
          if (ev.phase === 'checkpoint' && ev.nextHash !== undefined) setting = ev.nextHash;
          if (ev.phase === 'alarm_gap') gaps.push(ev.unverifiable);
          if (ev.evidenceSeq === latest.evidenceSeq) atLatest = { ...atLatest, evidenceHash: ev.hash };
        }
        if (seq === latest.seq) atLatest = { ...atLatest, hash: record.kind === 'evidence' ? record.record.hash : record.hash, ...(setting === null ? {} : { setting }) };
      }
    },
  });
  if (report.damage?.kind === 'newer_format') throw new Error(report.message!);
  if (report.damage !== null || report.headSeq !== replaced || report.head !== r.prev) return refuse(`its ${KEPT_FILE} file doesn't verify up to the snapshot's link`);
  if (report.evidenceSeq !== r.evidenceSeq - 1 || report.evidenceHead !== r.evidencePrev) return refuse(`its ${KEPT_FILE} file's evidence chain doesn't reach the snapshot's link`);
  const keptFrom: number | null = snapshotAt; // set in onBatch, which the compiler doesn't follow
  const beforeKept = keptFrom !== null && latest.seq < keptFrom - 1;
  const atKept = keptFrom !== null && latest.seq === keptFrom - 1;
  if (beforeKept) {
    // §8 decision 9: the stretch from latest to the kept file's own snapshot can't be verified, and the settle that
    // deleted that snapshot's kept file at its deadline said so in the chain. Exactly one alarm_gap, naming exactly
    // that stretch; anything else (none, two, wider, narrower) is refused as before. The setting at latest.seq lies in
    // that stretch, so it isn't compared, as the journal's own alarm_gap (no kept file, above) doesn't compare it.
    const after = `its ${KEPT_FILE} file starts after it too (at seq ${keptFrom}, a snapshot) and`;
    const stretch = `seq ${latest.seq + 1}–${keptFrom - 1}`;
    if (gaps.length === 0) return refuse(`${after} no alarm_gap record in it names ${stretch}`);
    if (gaps.length > 1) return refuse(`${after} it holds more than one alarm_gap record`);
    const gap = gaps[0] as { fromSeq?: unknown; throughSeq?: unknown } | null | undefined;
    if (gap?.fromSeq !== latest.seq + 1 || gap.throughSeq !== keptFrom - 1) return refuse(`${after} its alarm_gap record names another stretch than ${stretch}`);
  } else if (atKept) {
    // 20-04 (R-2): latest is the earlier snapshot's replaced head, so nothing between them is unverifiable. The kept
    // file's first record, that snapshot's restatement, must link to it as the journal's must in the first case;
    // an alarm_gap is neither needed nor read (the first case doesn't read one either).
    const link = linkOf(latest, keptRestatement as unknown as SnapshotOnDisk['restatement']);
    const right = `its ${KEPT_FILE} file starts right after it (at seq ${keptFrom}, a snapshot) and`;
    if (link === 'head') return refuse(`${right} that snapshot doesn't link to it`);
    if (link === 'evidence') return refuse(`${right} that snapshot's evidence chain doesn't link to it`);
    if (link === 'setting') return refuse(`${right} that snapshot restates another hash setting`);
  } else {
    if (atLatest.hash !== latest.head) return refuse(`its ${KEPT_FILE} file has another record at seq ${latest.seq}`);
    if (atLatest.evidenceHash !== undefined && atLatest.evidenceHash !== latest.evidenceHead) return refuse(`its ${KEPT_FILE} file has another evidence record at ${latest.evidenceSeq}`);
    if (atLatest.setting === undefined || canonicalise(atLatest.setting, { undefinedMembers: 'omit' }) !== canonicalise(latest.setting, { undefinedMembers: 'omit' })) return refuse(`its ${KEPT_FILE} file's hash setting at seq ${latest.seq} differs`);
  }

  // The snapshot, rebuilt from the kept file with its recorded parameters.
  const rebuilt = buildSnapshot(
    { state, events, writers: writers.record() },
    {
      head: { seq: report.headSeq, hash: report.head as Digest, evidenceSeq: report.evidenceSeq, evidenceHash: report.evidenceHead as Digest },
      setting: r.nextHash,
      at: r.ts,
      policyHash: r.policyHash,
      decisionId: r.decisionId,
      eventsFloor: snapshot.compaction.eventsFloor,
      kept: snapshot.compaction.kept,
    },
  );
  const onDisk = snapshot.records.map((record) => canonicalise(recordBody(record), { undefinedMembers: 'omit' }));
  const expected = sealSnapshot(rebuilt.records, { seq: report.headSeq, hash: report.head as Digest, evidenceSeq: report.evidenceSeq, evidenceHash: report.evidenceHead as Digest }, r.nextHash, 0, 0)
    .batches.flatMap((b) => b.records)
    .map((record) => canonicalise(recordBody(record), { undefinedMembers: 'omit' }));
  if (onDisk.length !== expected.length || onDisk.some((body, i) => body !== expected[i])) {
    return refuse(`its ${KEPT_FILE} file doesn't reproduce the snapshot's records`);
  }
  return beforeKept ? 'kept_file_after_alarm_gap' : atKept ? 'kept_file_linked' : 'kept_file';
}

// ─── The kept file: what may delete it (2026-12-27) ─────────────────────────────

/** The drain's position (`SINK_POSITION_KEY` in `src/evidence/drain.ts`, which imports this module's side of the journal). */
const SINK_KEY = 'mcpack/sink';

/** A journal's first record when it opens with a compaction snapshot: the restatement's links. @since v2.0 (Phase 22) */
export interface OpeningRestatement {
  readonly seq: number;
  readonly prev: string;
  readonly evidenceSeq: number;
  readonly ts: number;
}

/**
 * What is known of a `journal.kept` found beside a journal **[INTERNAL]**:
 * - `waiting`, `settled`: it is the journal this one's snapshot replaced, and
 *   the compaction record says it waits, or that nothing waits for it (the
 *   sink has its evidence);
 * - `unrecorded`: it is that journal, but the compaction record is lost with
 *   the end of the snapshot (a truncation an operator accepted), so nothing
 *   says whether its evidence was sent;
 * - `in_journal`: the journal holds the record it ends with, so, by the hash
 *   chain, every record in it (a journal restored from it);
 * - `unknown`: none of these (left by another history of this journal, as
 *   after an older backup is restored, or damaged at its end), or the drain
 *   went past evidence it holds without sending it (the file was away or
 *   damaged then: `skipped` in the drain's stored position).
 *
 * Only `settled` and `in_journal` allow its deletion. A file that can't be
 * read has no standing: {@link KeptFileUnreadableError}.
 *
 * @since v2.0 (Phase 22)
 */
export type KeptFileStanding = 'waiting' | 'settled' | 'unrecorded' | 'in_journal' | 'unknown';

/** The error's code when it is one of the system's error names, else `internal error`: never its text, which can name a path. */
function errorName(error: unknown): string {
  const code = error instanceof JournalFailedError ? error.failure.code : isObject(error) ? error['code'] : undefined;
  return typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'internal error';
}

/**
 * The refusal when a kept file is there but can't be read **[DOCUMENTED]**.
 * An I/O error can pass, and it says nothing about the file's evidence, so
 * nothing is decided on it: startup is refused whatever the compaction record
 * says, and `mcpack journal verify` prints the same.
 *
 * @since v2.0 (Phase 22)
 */
export function keptFileUnreadableMessage(code: string): string {
  return (
    `MCPack: ${KEPT_FILE} (the journal from before the last compaction) is there but can't be read (${code}), so it isn't known whether its evidence ` +
    `was sent, and the gate won't start. Make it readable and start again, or, to go on without the evidence in it, move it out of the journal ` +
    `directory and keep it. See docs/journal.md (When journal.kept can't be read).`
  );
}

/** Reading the kept file failed with an I/O error ({@link keptFileUnreadableMessage}); `code` is the error's. @since v2.0 (Phase 22) */
export class KeptFileUnreadableError extends Error {
  readonly code: string;

  constructor(cause: unknown) {
    const code = errorName(cause);
    super(keptFileUnreadableMessage(code), { cause });
    this.name = 'KeptFileUnreadableError';
    this.code = code;
  }
}

/** Runs `read` on the kept file open for reading; an I/O error is a {@link KeptFileUnreadableError}. */
async function withKeptFile<T>(path: string, fileOps: FileOps, read: (fd: number, size: number) => Promise<T>): Promise<T> {
  let fd: number | undefined;
  try {
    fd = await fileOps.open(path, 'r');
    return await read(fd, (await fileOps.stat(path)).size);
  } catch (error: unknown) {
    throw error instanceof KeptFileUnreadableError ? error : new KeptFileUnreadableError(error);
  } finally {
    if (fd !== undefined) await fileOps.close(fd).catch(() => undefined);
  }
}

/** The end of a file searched first for its last batch; a batch is at most {@link MAX_PAYLOAD_BYTES} and its header. */
const TAIL_BYTES = 64 * 1024;

/**
 * The last record of the kept file at `path`, read from the file's end: its
 * batch must end where the file does and pass its checksums. Null for
 * anything else; {@link KeptFileUnreadableError} when it can't be read.
 *
 * @since v2.0 (Phase 22)
 */
export function lastKeptRecord(path: string, fileOps: FileOps): Promise<{ readonly seq: number; readonly hash: string } | null> {
  return withKeptFile(path, fileOps, async (fd, size) => {
    for (const most of [TAIL_BYTES, HEADER_BYTES + MAX_PAYLOAD_BYTES]) {
      const tail = Buffer.alloc(Math.min(size, most));
      await fileOps.readAt(fd, tail, size - tail.length);
      for (let end = tail.length; end > 0; ) {
        const at = tail.subarray(0, end).lastIndexOf(BATCH_MAGIC);
        if (at < 0) break;
        end = at + BATCH_MAGIC.length - 1;
        const decoded = decodeHeader(tail.subarray(at, at + HEADER_BYTES));
        if (!decoded.ok || at + HEADER_BYTES + decoded.header.payloadBytes !== tail.length) continue;
        const payload = decodePayload(decoded.header, tail.subarray(at + HEADER_BYTES));
        const last = payload.ok ? decodeRecord(payload.frames[payload.frames.length - 1]!) : undefined;
        if (last?.ok !== true) return null;
        return last.record.kind === 'evidence' ? last.record.record : last.record;
      }
    }
    return null;
  });
}

/** The `evidenceSeq` the kept file at `path` starts with; 0 when its first batch is damaged, so nothing counts as before it. */
function firstKeptEvidence(path: string, fileOps: FileOps): Promise<number> {
  return withKeptFile(path, fileOps, async (fd) => {
    const head = Buffer.alloc(HEADER_BYTES);
    await fileOps.readAt(fd, head, 0);
    const decoded = decodeHeader(head);
    if (!decoded.ok) return 0;
    const bytes = Buffer.alloc(decoded.header.payloadBytes);
    await fileOps.readAt(fd, bytes, HEADER_BYTES);
    const payload = decodePayload(decoded.header, bytes);
    const first = payload.ok ? decodeRecord(payload.frames[0]!) : undefined;
    return first?.ok === true && first.record.kind === 'evidence' ? first.record.record.evidenceSeq : 0;
  });
}

/** Whether a journal that opens with `opening` continues the one that ends with `last`: the same record, by its hash. @since v2.0 (Phase 22) */
export function continues(opening: OpeningRestatement | null, last: { readonly seq: number; readonly hash: string } | null): opening is OpeningRestatement {
  return opening !== null && last !== null && opening.seq === last.seq + 1 && opening.prev === last.hash;
}

/**
 * What is known of the kept file at `path` ({@link KeptFileStanding}), from
 * the file and the journal alone: nothing a copy remembers. The caller holds
 * the write lock and has caught up.
 *
 * @since v2.0 (Phase 22)
 */
export async function keptFileStanding(input: {
  readonly path: string;
  readonly fileOps: FileOps;
  /** The journal's first record; null when it doesn't open with a snapshot. */
  readonly opening: OpeningRestatement | null;
  /** The journal's {@link COMPACTION_KEY} record. */
  readonly record: CompactionRecord | undefined;
  /** The highest `evidenceSeq` the drain went past without sending it (`skipped` in its stored position); 0 for none. */
  readonly skippedThrough: number;
  /** The hash of the journal's record at a seq; null when the file doesn't hold it. */
  readonly hashAt: (seq: number) => Promise<string | null>;
}): Promise<KeptFileStanding> {
  const { opening, record, skippedThrough } = input;
  const last = await lastKeptRecord(input.path, input.fileOps);
  if (last === null) return 'unknown';
  if (continues(opening, last)) {
    // What was skipped before this file began isn't in it.
    if (skippedThrough > 0 && skippedThrough >= (await firstKeptEvidence(input.path, input.fileOps))) return 'unknown';
    if (record === undefined) return 'unrecorded';
    return record.kept === null ? 'settled' : 'waiting';
  }
  return (await input.hashAt(last.seq)) === last.hash ? 'in_journal' : 'unknown';
}

/**
 * The state records a journal lost with its compaction record, for the first
 * start after the truncation that cut them, when the kept file is the replaced
 * journal (`unrecorded`):
 * - the compaction record, waiting for the kept file: from then on it is
 *   settled, or waits, as after any compaction. `throughSeq` and `eventsFloor`
 *   went with the snapshot's end, and nothing reads them from here; it doesn't
 *   wait for the checkpoint store, as a snapshot that isn't whole can't be
 *   rebuilt from the file;
 * - the sink's position as the kept file last recorded it (the snapshot's keys
 *   are in order, so the truncation cut it too), so the drain sends the rest
 *   from that file. In a file damaged inside, the last one before the damage:
 *   the sink acknowledged at least that. None when it has none: a position is
 *   never made up, and the drain starts at the first evidence record there is
 *   (`src/evidence/drain.ts`).
 *
 * @since v2.0 (Phase 22)
 */
export async function lostCompactionState(input: {
  readonly path: string;
  readonly fileOps: FileOps;
  readonly opening: OpeningRestatement;
}): Promise<readonly (UnchainedRecord & { readonly kind: 'state' })[]> {
  const { opening } = input;
  let sent: unknown = null;
  await inspectJournal(input.path, input.fileOps, {
    chainOptions: JOURNAL_CHAIN_OPTIONS,
    onBatch: ({ records }) => {
      for (const r of records) if (r.kind === 'state' && r.key === SINK_KEY) sent = r.value;
    },
  }).catch((error: unknown) => {
    throw new KeptFileUnreadableError(error);
  });
  const kept: KeptFileState = {
    restatementSeq: opening.seq,
    evidenceSeq: opening.evidenceSeq,
    replacedHeadSeq: opening.seq - 1,
    deadline: keptFileDeadline(opening.ts, null),
    anchoredSeq: null,
    checkpoints: false,
  };
  const value: CompactionRecord = { v: 0, at: opening.ts, restatementSeq: opening.seq, throughSeq: opening.seq, eventsFloor: 0, kept };
  return [{ kind: 'state', key: COMPACTION_KEY, value }, ...(sent === null ? [] : [{ kind: 'state' as const, key: SINK_KEY, value: sent }])];
}

/**
 * The refusal when the journal is empty or missing but a kept file is there
 * (§11.1 style) **[DOCUMENTED]**: not a first start, whatever the journal's
 * size says. Startup throws it and changes nothing; `mcpack journal verify`
 * prints it.
 *
 * @since v2.0 (Phase 22)
 */
export function journalLostMessage(missing: boolean): string {
  return (
    `MCPack: the journal is ${missing ? 'missing' : 'empty'}, but its ${KEPT_FILE} (the journal from before the last compaction) is there, so this ` +
    `isn't a first start and the gate won't start: a new history would forget every plan, hold and quota, and the evidence in ${KEPT_FILE} may not ` +
    `have been sent. Nothing was changed. Stop every copy, then restore ${KEPT_FILE} or a backup, or, if the loss is accepted, move the journal ` +
    `directory away to start a new history. See docs/journal.md (When the journal is empty or missing).`
  );
}

/**
 * The operator line of the start that finds the compaction record lost beside
 * its kept file ({@link lostCompactionState}) **[DOCUMENTED]**: once, as that
 * start writes the record again.
 *
 * @since v2.0 (Phase 22)
 */
export const KEPT_FILE_UNRECORDED_LINE =
  `MCPack: warning: the journal lost the record of its last compaction (an accepted truncation), so it isn't known whether the evidence in ${KEPT_FILE} ` +
  'was sent. The file stays until the evidence sink has all of it: what the sink had not acknowledged by that compaction is sent from it, as far as ' +
  'it can be read. ' +
  'See docs/journal.md (A kept file whose evidence may not be sent).';

/**
 * The operator line of every start that finds a kept file whose evidence may
 * not be sent (`unknown`) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 22)
 */
export const KEPT_FILE_UNKNOWN_LINE =
  `MCPack: warning: it isn't known whether the evidence in ${KEPT_FILE} was sent: the file isn't the journal that this one's last compaction replaced, ` +
  `or it is damaged, or it was away or damaged when its evidence was due. It stays; the next compaction renames it ${KEPT_FILE}-<unix ms>. See docs/journal.md (A kept file whose evidence may not be sent).`;

/**
 * The operator line when a compaction gives such a kept file another name
 * **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 22)
 */
export function keptFileSetAsideLine(name: string): string {
  return (
    `MCPack: warning: compaction renamed ${KEPT_FILE} to ${name}, as it isn't known whether its evidence was sent. MCPack neither reads nor ` +
    'deletes that file, deleted data in it included: check it, then move it away. See docs/journal.md (A kept file whose evidence may not be sent).'
  );
}

// ─── The duty ───────────────────────────────────────────────────────────────────

/** What the compaction duty needs of the file store. @since v2.0 (Phase 19) */
export interface CompactingStore {
  get<T>(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<T> | undefined>;
  commit(batch: CommitBatch): Promise<CommitResult>;
  catchUp(): Promise<void>;
  /** The triggers' inputs, as of this copy's view. */
  compactionStatus(): CompactionStatus;
  /** Compact now (module comment); resolves with the outcome. */
  compact(options: CompactOptions): Promise<CompactOutcome>;
  /**
   * Delete the kept file of the compaction whose restatement is at
   * `expectedRestatementSeq` (and `fsync` the directory), once its record says
   * nothing waits for it (I-1, module comment): under the write lock, after
   * catching up, and only while {@link COMPACTION_KEY} still names that
   * compaction with `kept: null` and the file is that compaction's
   * ({@link keptFileStanding}). Resolves false when there is no file, or
   * when the record names another compaction or still waits, or the file is
   * another one (it is left).
   */
  deleteKeptFile(expectedRestatementSeq: number): Promise<boolean>;
  /** Free bytes on the journal's filesystem. */
  freeBytes(): Promise<number>;
}

/** Options of one compaction. @since v2.0 (Phase 19) */
export interface CompactOptions {
  /** Hold events at or before this seq every configured subscriber acknowledged. */
  readonly eventsFloor: number;
  /** Whether the sink keeps checkpoints (the kept file waits for one). */
  readonly checkpoints: boolean;
  /** The checkpoint store's latest seq as last read. */
  readonly anchoredSeq: number | null;
  /**
   * The duty's fence: the compaction is skipped if the duty was lost (`lost_duty`: the fence's record, checked under
   * the write lock after catching up, is under another version; the duty reports it, carry 28).
   */
  readonly fence: Readonly<Record<string, number>>;
  /**
   * Internal (tests, option B): runs after the draft, before the write lock is asked for. What it writes is the
   * delta the snapshot folds in under the lock.
   */
  readonly afterDraft?: () => Promise<void>;
}

/** @since v2.0 (Phase 19) */
export type CompactOutcome =
  | { readonly done: true; readonly restatementSeq: number; readonly keptFile: boolean; readonly bytes: number }
  | { readonly done: false; readonly reason: 'kept_waiting' | 'lost_duty' | 'unavailable' | 'nothing' };

/** Options of {@link createCompactionDuty}. @since v2.0 (Phase 19) */
export interface CompactionDutyOptions {
  readonly store: CompactingStore;
  /** The sink's checkpoint store, when it keeps one. */
  readonly checkpoints?: CheckpointStore;
  readonly deployment: string;
  /** The configured hold-event subscribers' names (D-19-23). */
  readonly subscribers: () => readonly string[];
  /** The gate's time. */
  readonly gateNow: () => number;
  readonly policyHash: Digest;
  /** How long a checkpoint-store read may take; default 10 s. */
  readonly readTimeoutMs?: number;
  /** Run the tick timer; default true. Tests call {@link CompactionDuty.tick}. */
  readonly timers?: boolean;
  readonly tickMs?: number;
  /** Internal (tests): the size trigger's numbers; default {@link SIZE_TRIGGER}. */
  readonly sizeTrigger?: SizeTrigger;
  readonly log?: (line: string) => void;
}

/** The compaction duty's work, and its tick for tests. @since v2.0 (Phase 19) */
export interface CompactionDuty extends DutyWork {
  /** One look at the kept file and the triggers. */
  tick(): Promise<void>;
  /** Whether the duty is held. */
  readonly held: boolean;
  /**
   * The tick running now, if any (20-11a: a shutdown waits for a compaction
   * in progress to its end, as the store can't close under it).
   */
  inProgress(): Promise<void> | undefined;
}

/**
 * The operator line when a kept file stays past its deadline because the
 * sink hasn't acknowledged the evidence in it **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function keptPastDeadlineLine(acked: number, needed: number): string {
  return (
    `MCPack: warning: compaction's kept file (${KEPT_FILE}) is past its raw-data deadline, but the evidence sink has acknowledged ` +
    `evidence only through ${acked} of the ${needed - 1} it holds; it is kept until the sink has them, and no compaction runs meanwhile.`
  );
}

/**
 * The operator line when a kept file nothing waits for couldn't be deleted
 * **[DOCUMENTED]**: by a compaction that needed none (before it releases the
 * write lock, I-1, once the snapshot replaced the journal), or by the settle
 * once its record is cleared. Neither fails for it: the file stays until the
 * next compaction or the next start deletes it.
 *
 * @since v2.0 (Phase 19)
 */
export function keptFileNotDeletedLine(error: unknown): string {
  const why = error instanceof KeptFileUnreadableError ? error.code : error instanceof Error ? error.message : String(error);
  return (
    `MCPack: warning: compaction couldn't delete its kept file (${KEPT_FILE}), which nothing waits for (${why}). ` +
    `The replaced journal, deleted data included, stays on disk until the next compaction or the next start deletes it.`
  );
}

/**
 * The operator line when a compaction is due but the journal's filesystem
 * hasn't the room it needs, so the duty skips it **[DOCUMENTED]**. Logged
 * once when that starts, then at most once every {@link LOW_DISK_WARNING_MS}
 * while it lasts; a compaction that finds room again ends it (review,
 * 2026-12-10: the skip was silent while the journal kept growing).
 *
 * @since v2.0 (Phase 19)
 */
export function compactionLowDiskLine(freeBytes: number, journalBytes: number): string {
  const mib = (n: number): string => `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB`;
  return (
    `MCPack: warning: compaction is due but skipped: the journal's filesystem has ${mib(freeBytes)} free, and compaction needs ` +
    `the journal's size (${mib(journalBytes)}) plus ${mib(COMPACTION_FREE_MARGIN_BYTES)}. The journal keeps growing until there is room; ` +
    `with under ${mib(RESERVE_FREE_BYTES)} free, gated calls are refused. Free some space or move the journal to a larger disk. ` +
    `This warning repeats at most once an hour while it lasts.`
  );
}

/**
 * Why a compaction failed, for the operator: the chain rule that refused the
 * snapshot, a file error's code, or `internal error`. Always one of a fixed
 * set of names, never the error's own text, which can name a path or a record.
 */
function failureReason(error: unknown): string {
  if (error instanceof JournalChainError) return `chain rule ${error.problem.kind}`;
  return errorName(error);
}

/**
 * The operator line when a due compaction failed **[DOCUMENTED]**. Logged at
 * the first failure, then at most once every {@link FAILED_WARNING_MS} while
 * it lasts (until 21B a failing compaction said nothing, so one that failed
 * at every attempt went unnoticed); {@link COMPACTED_AGAIN_LINE} ends it.
 *
 * @since v2.0 (Phase 21B)
 */
export function compactionFailedLine(error: unknown): string {
  return (
    `MCPack: warning: the journal couldn't be compacted (${failureReason(error)}). It keeps growing, and deleted data stays in the file ` +
    `until a compaction succeeds; MCPack keeps trying. See docs/journal.md (compaction).`
  );
}

/** The operator line when a compaction succeeds after {@link compactionFailedLine} **[DOCUMENTED]**. @since v2.0 (Phase 21B) */
export const COMPACTED_AGAIN_LINE = 'MCPack: the journal is compacted again.';

/** The `mcpack/sink` position's evidenceSeq (19-09), 0 for none. */
function sinkEvidenceSeq(value: unknown): number {
  return isObject(value) && isCount(value['evidenceSeq']) ? value['evidenceSeq'] : 0;
}

/**
 * The compaction duty (19-12 wires it; this is its work): every tick it
 * catches up, settles a waiting kept file, and otherwise compacts when a
 * trigger is due (module comment). Its commits and the compaction carry the
 * duty's fence; one refused on the fence's key (another copy restated the
 * duty's record, or claimed the duty) is reported to the duty
 * ({@link DutyHandle.fenceRefused}), which reads its record again at once,
 * as for the other duties (carry 28, 20-10; carry 27, D-20-18). A refusal
 * for another reason isn't reported.
 *
 * @since v2.0 (Phase 19)
 */
export function createCompactionDuty(options: CompactionDutyOptions): CompactionDuty {
  const { store } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const timeoutMs = options.readTimeoutMs ?? 10_000;
  let duty: DutyHandle | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | null = null;
  let warned = false;
  /** When the low-disk warning was last logged (gate time), or null when compaction last found room. */
  let lowDiskWarnedAt: number | null = null;
  /** When the failed-compaction warning was last logged (gate time), or null once this copy compacted after it. */
  let failedWarnedAt: number | null = null;

  /** The checkpoint store's latest seq (null: none), or undefined when it doesn't answer in time. */
  const latestSeq = async (): Promise<number | null | undefined> => {
    const cps = options.checkpoints;
    if (cps === undefined) return null;
    try {
      return (await readLatestCheckpoint(cps, { deployment: options.deployment, timeoutMs }))?.seq ?? null;
    } catch {
      return undefined;
    }
  };

  /** Deletes the settled kept file (I-1: only its own compaction's); a failure is logged, and the next compaction or start deletes it. */
  const deleteKept = async (restatementSeq: number): Promise<void> => {
    await store.deleteKeptFile(restatementSeq).catch((error: unknown) => log(keptFileNotDeletedLine(error)));
  };

  /**
   * The deployment's last known anchor (20-04), and its record's version for a compare-and-set (0: none): read
   * afresh, as another copy's drain may have recorded one since this tick caught up.
   */
  const recordedAnchor = async (): Promise<{ readonly seq: number | null; readonly version: number }> => {
    const found = await store.get(ANCHOR_KEY, { fresh: true });
    return { seq: readAnchorRecord(found?.value), version: found?.version ?? 0 };
  };

  /** A commit under the duty's fence; refused on the fence's key, it is reported to the duty (carry 28). */
  const fencedCommit = async (held: DutyHandle, fence: Readonly<Record<string, number>>, batch: CommitBatch): Promise<CommitResult> => {
    const result = await store.commit(batch);
    if (refusedOnFence(fence, result)) held.fenceRefused(fence);
    return result;
  };

  const settleKept = async (record: CompactionRecord, version: number, held: DutyHandle, fence: Readonly<Record<string, number>>): Promise<void> => {
    const kept = record.kept!;
    const acked = sinkEvidenceSeq((await store.get('mcpack/sink'))?.value) >= kept.evidenceSeq;
    const latest = await latestSeq();
    // Read after the store's answer, so the window to the commits below stays short.
    const recorded = await recordedAnchor();
    // The latest checkpoint known: the store's answer; while it gives none, the highest of this kept file's and the
    // deployment's last known anchor (20-04). Never above what the store held (a compare-and-append store only grows).
    const known = typeof latest === 'number' ? latest : highest(isCount(kept.anchoredSeq) ? kept.anchoredSeq : null, recorded.seq);
    // What this copy learned becomes the last known anchor, in whatever this settle commits.
    const learned: { readonly expect: Readonly<Record<string, number>>; readonly put: Readonly<Record<string, unknown>> } =
      known !== null && known > (recorded.seq ?? -1) ? { expect: { [ANCHOR_KEY]: recorded.version }, put: { [ANCHOR_KEY]: { v: 0, seq: known } } } : { expect: {}, put: {} };
    // 20-04 (R-2): a checkpoint at the replaced head anchors the kept file, as startup's comparison links the
    // snapshot to one there (`linked`, `kept_file_linked`): the stretch between them is empty.
    const anchored = !kept.checkpoints || (known !== null && known >= kept.replacedHeadSeq);
    const now = options.gateNow();
    if (acked && anchored) {
      const written = await fencedCommit(held, fence, {
        expect: { ...fence, [COMPACTION_KEY]: version, ...learned.expect },
        put: { [COMPACTION_KEY]: { ...record, kept: null }, ...learned.put },
      });
      // I-1: this compaction's file only; if this copy stalls here and another compacts meanwhile, the new file stays.
      if (written.ok) await deleteKept(record.restatementSeq);
      return;
    }
    // Remember a newer anchor: an alarm_gap names the stretch after the latest checkpoint known.
    if (known !== null && known !== kept.anchoredSeq && known < kept.restatementSeq) {
      await fencedCommit(held, fence, {
        expect: { ...fence, [COMPACTION_KEY]: version, ...learned.expect },
        put: { [COMPACTION_KEY]: { ...record, kept: { ...kept, anchoredSeq: known } }, ...learned.put },
      });
      return;
    }
    if (now < kept.deadline) return;
    if (!acked) {
      if (!warned) log(keptPastDeadlineLine(sinkEvidenceSeq((await store.get('mcpack/sink'))?.value), kept.evidenceSeq));
      warned = true;
      return;
    }
    // §8 decision 9: the deadline wins over the checkpoint store; the alarm_gap names what it can no longer verify.
    const gap = buildGateEvidence({
      ts: now,
      phase: 'alarm_gap',
      decisionId: `gap_${randomBytes(16).toString('base64url')}`,
      policyHash: options.policyHash,
      unverifiable: { fromSeq: (known ?? 0) + 1, throughSeq: kept.replacedHeadSeq },
    } as never);
    // The anchor goes on to the next compaction, which may run while the store is still away (20-04).
    const written = await fencedCommit(held, fence, {
      expect: { ...fence, [COMPACTION_KEY]: version, ...learned.expect },
      put: { [COMPACTION_KEY]: { ...record, kept: null }, [evidenceKey(gap)]: gap, ...learned.put },
    });
    if (written.ok) await deleteKept(record.restatementSeq);
  };

  const tick = async (): Promise<void> => {
    const held = duty;
    const fence = held?.fence();
    if (held === undefined || fence === null || fence === undefined) return;
    await store.catchUp();
    const found = await store.get(COMPACTION_KEY);
    const record = readCompactionRecord(found?.value);
    if (record?.kept !== null && record !== undefined) {
      await settleKept(record, found!.version, held, fence);
      return;
    }
    warned = false;
    const status = store.compactionStatus();
    if (compactionDue(status, options.gateNow(), options.sizeTrigger) === null) return;
    try {
      await compactNow(held, fence, status);
    } catch (error: unknown) {
      // Stopped, or the duty lost, while it ran: not a failure to report.
      if (duty !== held) return;
      const now = options.gateNow();
      if (failedWarnedAt !== null && now - failedWarnedAt < FAILED_WARNING_MS) return;
      log(compactionFailedLine(error));
      failedWarnedAt = now;
    }
  };

  /** A due compaction: skipped without room, else made. Throws when it fails; one another copy made first, or a lost duty, is an outcome. */
  const compactNow = async (held: DutyHandle, fence: Readonly<Record<string, number>>, status: CompactionStatus): Promise<void> => {
    // Room for the snapshot (at most the journal's size) beyond D9's reserve. Without it the compaction is skipped,
    // which the operator hears about: once when it starts, then at most hourly while it lasts.
    const free = await store.freeBytes();
    if (free < status.bytes + COMPACTION_FREE_MARGIN_BYTES) {
      const now = options.gateNow();
      if (lowDiskWarnedAt === null || now - lowDiskWarnedAt >= LOW_DISK_WARNING_MS) {
        log(compactionLowDiskLine(free, status.bytes));
        lowDiskWarnedAt = now;
      }
      return;
    }
    lowDiskWarnedAt = null;
    const retention = await outboxFloor(store, options.subscribers());
    const latest = await latestSeq();
    const outcome = await store.compact({
      eventsFloor: retention,
      checkpoints: options.checkpoints !== undefined,
      // The store's answer; while it gives none, the deployment's last known anchor (20-04), not nothing: an alarm_gap
      // from seq 1 at this kept file's deadline would refuse the next start.
      anchoredSeq: typeof latest === 'number' ? latest : latest === undefined ? (await recordedAnchor()).seq : null,
      fence,
    });
    // Refused on the fence under the write lock: reported, as a refused commit is (carry 28).
    if (!outcome.done && outcome.reason === 'lost_duty') held.fenceRefused(fence);
    if (outcome.done && failedWarnedAt !== null) {
      log(COMPACTED_AGAIN_LINE);
      failedWarnedAt = null;
    }
  };

  const runTick = (): Promise<void> => {
    running ??= tick()
      .catch(() => undefined)
      .finally(() => {
        running = null;
      });
    return running;
  };

  return {
    start(handle) {
      duty = handle;
      if (options.timers !== false) {
        timer = setInterval(() => void runTick(), options.tickMs ?? COMPACTION_TICK_MS);
        timer.unref();
      }
    },
    async stop(_reason: DutyStopReason) {
      duty = undefined;
      clearInterval(timer);
      timer = undefined;
      await running;
    },
    tick: runTick,
    get held() {
      return duty !== undefined;
    },
    inProgress: () => running ?? undefined,
  };
}

/** The higher of two seqs, null for none. */
const highest = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

/**
 * The hold events every configured subscriber acknowledged (D-19-23): the
 * lowest stored position; every event with none configured.
 */
async function outboxFloor(store: Pick<CompactingStore, 'get'>, names: readonly string[]): Promise<number> {
  // No subscriber configured: no one will read an event (D-19-23: positions of unconfigured subscribers are ignored).
  if (names.length === 0) return Number.MAX_SAFE_INTEGER;
  let floor = Number.POSITIVE_INFINITY;
  for (const name of names) {
    const value = (await store.get(`${CURSOR_PREFIX}${encodeURIComponent(name)}`))?.value;
    floor = Math.min(floor, isObject(value) && isCount(value['seq']) ? value['seq'] : 0);
  }
  return floor;
}
