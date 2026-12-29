/**
 * The state slice of the accepted interface contracts, ADR-004 v0
 * (`.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md`, section "Contracts (v0)"):
 * `StateStore`, `CommitBatch`, `CommitResult`, `Versioned` and `RecoveryReport`, plus the `HoldEvent` shape written
 * in the same batch as the state change it describes (D-18-07, D-18-08). Every declaration below is copied word for
 * word from that block, with no shape change (D-18-14). The hash types and the `EvidenceRecord` union (which follows
 * `19-FORMAT-DRAFT.md` §3 as signed off by the board; 19-05, ADR-004 change log item 21) are declared in
 * `src/contracts.ts` since 20-14b, and re-exported here.
 * Types plus `as const` constants only; no runtime logic.
 *
 * @since v2.0 (Phase 18)
 */

import type { Digest } from '../contracts.js';

// ── Hashes and evidence: declared in src/contracts.ts (20-14b) ────────────────

export { CALLER_PHASES, GATE_PHASES, HASH_ALGS } from '../contracts.js';
export type {
  ApprovalEvidence,
  CallerEvidencePhase,
  CallerEvidenceRecord,
  ClockEvidence,
  Digest,
  EvidenceBase,
  EvidencePhase,
  EvidenceRecord,
  Facts,
  GateEvidencePhase,
  GateEvidenceRecord,
  HashAlg,
  HashSetting,
  KeyedDigest,
  Outcome,
  ToolRef,
  TruncatedFact,
} from '../contracts.js';

// ── Holds ─────────────────────────────────────────────────────────────────────

/**
 * A hold leaves 'pending' only once, by CAS (ADR-003 §5), so a call hold runs at most once automatically. 'approved' is
 * used by plan holds only. A call hold runs on approval: pending -> executing -> completed | failed | uncertain, or
 * pending -> refused | denied | expired | closed. An 'uncertain' hold is a dead letter (ADR-003 §5.10): it changes only
 * through a late result of its latest execution, or an explicit operator action: settle as done (-> completed), settle
 * as not done (-> not_done), or re-dispatch (-> executing, under a new execution). Nothing re-runs it automatically.
 */
export type HoldStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';

// ── Hold events (notification only, ADR-004 decision 11) ────────────────────

export type HoldEventType = 'hold.created' | 'hold.decided' | 'hold.completed' | 'hold.uncertain' | 'hold.expired';

/**
 * A notification. It carries no authority: nothing in MCPack accepts an event or changes state because of one.
 * Minimal on purpose: no arguments, facts, identities or results; a subscriber that needs them asks the approver API.
 * Delivered at least once, in `seq` order; `eventId` is stable across redeliveries.
 */
export interface HoldEvent {
  readonly v: 0;
  readonly eventId: string;
  readonly type: HoldEventType;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly status: HoldStatus;
  readonly approverRole: string;
  /** Journal sequence number of the state change the event reports. */
  readonly seq: number;
  readonly at: number;
}

// ── State (D8, ADR-001) ──────────────────────────────────────────────────────

export interface Versioned<T> {
  readonly version: number;
  readonly value: T;
}

export interface CommitBatch {
  /** key -> expected version (0 means the key must not exist). */
  readonly expect?: Readonly<Record<string, number>>;
  /** key -> new value, or null to delete. */
  readonly put: Readonly<Record<string, unknown | null>>;
  /** If set, the store refuses the batch (conflict 'notAfter') when the gate's time is at or past this as the batch is appended under the write lock. The gate's time never goes backwards: the system clock, never below the highest time the gate has used or read (D-18-51, which replaces ADR-001 §4.4's monotonic carry). Same units as the records' `expiresAt`. Every batch that reserves quota, starts a run or activates a plan carries it (ADR-003 §4, §5.4). */
  readonly notAfter?: number;
}

/**
 * `seq` (D-19-16; 19-07): the journal store's highest sequence number in the
 * batch, on results that report it ({@link TwoPhaseCommit.durable}); absent
 * from the in-memory store and from `commit`, whose answer stays `{ ok: true }`.
 */
export type CommitResult = { readonly ok: true; readonly seq?: number } | { readonly ok: false; readonly conflict: string };

/**
 * The conflicts the journal store names (D-19-16; 19-07; logged for Phase 20,
 * ADR-004 change-log item 20). The in-memory store names the first five.
 *
 * - `version:<key>`: an `expect` version doesn't match the copy's view (its
 *   queued batches included), or a batch it depended on failed at the flush
 *   (the cascade, D-19-09): read again and retry.
 * - `notAfter`: the gate's time reached `notAfter`, checked when the batch is
 *   queued and again when it is appended under the write lock.
 * - `record_invalid`: a value with no JSON form, a lone surrogate, an
 *   evidence record or event of the wrong shape, or tags the hash setting
 *   doesn't allow.
 * - `record_too_large`, `batch_too_large`: past `PERSISTED_LIMITS` or the
 *   journal's batch limits.
 * - `durable_timeout`: not on disk within the durable-wait timeout (D-19-11);
 *   the batch stays queued and may still land.
 * - `cross_copy`: reserved for 19-08 (another copy's batch at the flush).
 * - `superseded` (21A-04): the copy learnt of a newer configuration generation
 *   (a `writer` record, or the `mcpack/writers` record a compaction writes in
 *   its place) and the batch is one the generation fence stops (an ordinary
 *   batch, an approver's decision or a dead-letter action that writes state,
 *   a plan refusal that takes a token; `isFencedBatch`). Nothing of it is
 *   written. Only the file store answers it.
 *
 * @since v2.0 (Phase 19)
 */
export type ConflictCode =
  | `version:${string}`
  | 'notAfter'
  | 'record_invalid'
  | 'record_too_large'
  | 'batch_too_large'
  | 'durable_timeout'
  | 'cross_copy'
  | 'superseded';

/**
 * Options of {@link StateStore.commit}. **[INTERNAL]**
 *
 * @since v2.0 (Phase 18); `onQueued` and `onLate` since Phase 19, `onLost` since Phase 21
 */
export interface CommitOptions {
  /** `false`: a post-dispatch record; resolves once queued and rides the next flush (ADR-001 §4.1). */
  readonly durable?: boolean;
  /**
   * D-19-09: called once the batch is validated against the copy's view (its
   * queued batches included) and queued, before it is on disk, with that
   * result. A store without a queue (the in-memory store) never calls it; its
   * commit settles at once.
   */
  readonly onQueued?: (result: CommitResult) => void;
  /**
   * Called when a batch whose commit was answered before it was on disk reaches the disk: one whose durable wait timed
   * out (`durable_timeout`; D-19-11), or a queued `durable: false` one (22-15).
   */
  readonly onLate?: () => void;
  /**
   * 21B (PR 5c): called when such a batch ends without reaching the disk, with the conflict that ended it: nothing of it
   * was written. `journal_failed` when the journal failed or closed first: then it isn't known. Each such batch ends
   * with exactly one call of `onLate` or `onLost`. A batch that puts nothing never calls either: it writes nothing.
   */
  readonly onLost?: (conflict: string) => void;
  /**
   * 21C (contracts §2.4): the store sets no durable wait for this batch: its commit is answered once the batch is on disk
   * or has ended without, never `durable_timeout`. For a settlement whose caller keeps its own time.
   */
  readonly untimed?: boolean;
}

/**
 * How a batch ended, for whoever waits for it (21C contracts §2.4, "Words"). **[INTERNAL]** Only `landed` releases an
 * answer that waits, or starts a tool.
 *
 * - `landed`: on disk, with everything it relied on.
 * - `lost`: another batch changed something it expected, and nothing of it was written. Read again and try again.
 * - `failed`: this copy won't write it.
 * - `unknown`: the wait is over and the batch is still queued. It may still land.
 *
 * @since v2.0 (Phase 21)
 */
export type BatchEnd = { readonly kind: 'landed' } | { readonly kind: 'lost' | 'failed' | 'unknown'; readonly conflict: string };

/**
 * Options of {@link StateStore.get}. **[INTERNAL]**
 *
 * - `fresh`: catch up on other copies first (19-08).
 * - `onDisk` (Phase 21): leave out what this copy only has queued. A plain read sees it, so that the copy's next batch
 *   can follow it, but it may never be written: what is told to a person comes from an `onDisk` read, or from a commit
 *   that expects what was read. A batch that another copy appended and may not have flushed is flushed first; when that
 *   isn't done within the durable wait, or fails, the read rejects. A key that isn't there is answered at once.
 *
 * @since v2.0 (Phase 21)
 */
export interface ReadOptions {
  readonly fresh?: boolean;
  readonly onDisk?: boolean;
}

/**
 * One key as {@link StateStore.getMany} read it. **[INTERNAL]**
 *
 * @since v2.0 (Phase 21)
 */
export interface KeyRead {
  /** What `expect` must name for this key; 0 when it is absent. */
  readonly version: number;
  /** Undefined when it is absent. */
  readonly value: unknown;
  /** This copy wrote what was read, an absence (a deletion) included, and it isn't on disk yet: it may never be. */
  readonly queued: boolean;
}

/**
 * Options of {@link StateStore.scan} (D-19-16): `fresh` and `onDisk` as in
 * {@link ReadOptions}.
 *
 * @since v2.0 (Phase 19); `onDisk` since Phase 21
 */
export interface ScanOptions extends ReadOptions {
  readonly limit?: number;
}

/**
 * A commit in two phases (D-19-09): `queued` settles once the batch is
 * validated and queued, `durable` once it is on disk (or its durable wait
 * timed out). A conflict found at validation settles both with it.
 *
 * @since v2.0 (Phase 19)
 */
export interface TwoPhaseCommit {
  readonly queued: Promise<CommitResult>;
  readonly durable: Promise<CommitResult>;
}

export interface RecoveryReport {
  readonly records: number;
  /** This copy's writer number, one more than the highest `writer` record in the journal, recorded when it opened (ADR-001 §4.3). Every batch it writes carries it. Diagnostic only: with several copies writer numbers interleave; sequence continuity and the chain detect an unserialised writer. */
  readonly epoch: number;
  /** Operator-set configuration generation, which only goes up, recorded in this copy's `writer` record. Lower than the journal's highest: `open` refuses. Higher: older copies drain their in-flight runs on approval and exit (ADR-001 §4.7 item 10). */
  readonly configGeneration: number;
  /** Fingerprint of this copy's configuration (generation, policy hash, hash method and key IDs with a key check value per key, request-key IDs, requestState and webhook key IDs, approver rules, and digests of the role mapping, identity configuration and upstream routes; ADR-001 §4.7 item 10), recorded in its `writer` record. The same generation with a different fingerprint: `open` refuses and evicts no one. */
  readonly configFingerprint: Digest;
  /** Bytes of a defined torn tail that were quarantined and truncated; 0 if none. A gap record is written when this is non-zero. */
  readonly tornTailBytes: number;
  /** Where the quarantined bytes were copied, relative to the journal directory. */
  readonly quarantineFile?: string;
}

/**
 * Plans, holds, approvals, reservations and rolling-cap counters, shared by
 * every copy of a deployment (ADR-001 §4.7). `commit` is an atomic
 * compare-and-set batch: it takes the OS write lock for the batch, catches up
 * on other copies' batches, checks `expect` against that head, and resolves
 * only once the batch is durable (unless `durable: false`, used for
 * post-dispatch records, which are queued in order and become durable with
 * the copy's next batch). A batch that puts nothing asks whether what it
 * expects is on disk: it writes nothing and takes no lock, and resolves once
 * this copy's queued batches that wrote those versions have ended, and what
 * another copy wrote of them is flushed; at once when that is known
 * (`durable_timeout` past the durable wait, `version:<key>` when a queued one
 * wasn't written). `open` takes the shared presence lock, then the
 * write lock to recover before the gate accepts calls. It repairs only a
 * defined torn tail and rejects every other kind of damage (ADR-001 §4.5). A
 * short write or an fsync error puts the copy's store in a failed state in
 * which every commit rejects. Enforce mode refuses a store whose sharing is
 * 'process', except in tests.
 */
export interface StateStore {
  readonly durability: 'memory' | 'durable';
  /** Which copies of a deployment may share this store. 'process': one copy only (memory store). 'host': every copy on one machine with a local filesystem (file store). 'cluster': copies on several machines (a later shared-store adapter). */
  readonly sharing: 'process' | 'host' | 'cluster';
  open(): Promise<RecoveryReport>;
  /** May be one catch-up behind other copies; `fresh` catches up first. A stale read can only make a later commit conflict. */
  get<T>(key: string, opts?: ReadOptions): Promise<Versioned<T> | undefined>;
  /**
   * Several state keys at one instant, in the order given: after at most one catch-up, and with nothing in between, so a
   * batch that moves a value from one key to another is seen whole or not at all. `fresh` as in {@link get}; without it,
   * a miss catches up first, as there. A copy whose journal failed answers what it has, as there: only a commit tells.
   * It refuses the keys of evidence records and outbox entries. @since v2.0 (Phase 21)
   */
  getMany(keys: readonly string[], opts?: Pick<ReadOptions, 'fresh'>): Promise<readonly KeyRead[]>;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  scan(prefix: string, opts?: ScanOptions): AsyncIterable<readonly [string, Versioned<unknown>]>;
  /** `timeoutMs`: how long a durable store may wait for its write lock and queued batches before it stops waiting, releases what it can and returns (20-RV-10: the shutdown's time left); default the store's own bound. */
  close(options?: { readonly timeoutMs?: number }): Promise<void>;
}
