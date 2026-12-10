/**
 * The state slice of the accepted interface contracts, ADR-004 v0
 * (`.planning/phases/16-sdk2-identity-spike/ADR-004-interface-contracts-v0.md`, section "Contracts (v0)"):
 * `StateStore`, `CommitBatch`, `CommitResult`, `Versioned` and `RecoveryReport`, plus the `EvidenceRecord` and
 * `HoldEvent` shapes written in the same batch as the state change they describe (D-18-07, D-18-08). Every
 * declaration below is copied word for word from that block, with no shape change (D-18-14), except the evidence
 * record union, which follows `19-FORMAT-DRAFT.md` §3 as signed off by the board (19-05; ADR-004 change log item 21).
 * Types plus `as const` constants only; no runtime logic.
 *
 * @since v2.0 (Phase 18)
 */

// ── Hashes (R-19: every persisted hash names its method) ──────────────────────

/** Hash methods, weakest first. A switch may only stay on the same method or move to a stronger one (ADR-004 decision 9). Default sha384; sha256 can still be chosen. */
export const HASH_ALGS = ['sha256', 'sha384', 'sha512'] as const;
export type HashAlg = typeof HASH_ALGS[number];

/**
 * Unkeyed hash that names its method: `<alg>:<lowercase hex>`, for example `sha384:9f2c…`.
 * Used for chain links, checkpoint heads and policy hashes. The type checks only the method prefix.
 */
export type Digest = `${HashAlg}:${string}`;

/**
 * Keyed hash (HMAC with a deployment key) that names its method and key: `hmac-<alg>:<keyId>:<lowercase hex>`,
 * for example `hmac-sha384:k2:51ab…`. `keyId` matches [A-Za-z0-9_-]{1,32} and names the key; it is never the key
 * or derived from it. The type checks only the method prefix.
 */
export type KeyedDigest = `hmac-${HashAlg}:${string}:${string}`;

/** A hash setting: the method, and the content and principal key IDs, used for every new hash (ADR-004 decision 9). Each key ID matches [A-Za-z0-9_-]{1,32}, checked at runtime. */
export interface HashSetting {
  readonly alg: HashAlg;
  readonly contentKeyId: string;
  readonly principalKeyId: string;
}

// ── Decisions and facts ───────────────────────────────────────────────────────

export type Outcome = 'allow' | 'deny' | 'hold';

/** A fact value too long to keep the facts under PERSISTED_LIMITS.factsBytes: stored as a keyed hash (content key) of the value plus its UTF-8 byte length, the same way as an over-long tool name (ADR-001 §4.6). */
export interface TruncatedFact {
  readonly truncated: true;
  readonly hash: KeyedDigest;
  readonly bytes: number;
}

/** Facts the gate computed, at most PERSISTED_LIMITS.factsBytes serialized, with control, BiDi and invisible format characters escaped. Only values longer than their TruncatedFact form are replaced, longest first, never a mandatory fact such as the target; if they still don't fit, the call is denied, not held. A HoldStatement binds a truncated fact by its keyed hash. */
export type Facts = Readonly<Record<string, string | number | boolean | TruncatedFact>>;

// ── Holds ─────────────────────────────────────────────────────────────────────

/**
 * A hold leaves 'pending' only once, by CAS (ADR-003 §5), so a call hold runs at most once automatically. 'approved' is
 * used by plan holds only. A call hold runs on approval: pending -> executing -> completed | failed | uncertain, or
 * pending -> refused | denied | expired | closed. An 'uncertain' hold is a dead letter (ADR-003 §5.10): it changes only
 * through a late result of its latest execution, or an explicit operator action: settle as done (-> completed), settle
 * as not done (-> not_done), or re-dispatch (-> executing, under a new execution). Nothing re-runs it automatically.
 */
export type HoldStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';

/**
 * What the gate records about an approver's decision (ADR-003 §5.2), or an operator's dead-letter action (ADR-003 §5.10;
 * the approver fields then name the operator and the dead-letter role). Carried into the 'approval' or 'dead_letter'
 * evidence record and the 'authorized' record of the run it starts.
 */
export interface ApprovalEvidence {
  readonly decision: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on, and for a re-dispatch the new execution it started. */
  readonly executionId?: string;
  readonly newExecutionId?: string;
  /** 'settle_done' only: an opaque reference from the operator, for example an upstream transaction ID; [A-Za-z0-9._:/-], at most PERSISTED_LIMITS.resultRefBytes. Never verified. */
  readonly resultRef?: string;
  /** 'settle_not_done' only: the operator's reference to upstream proof that the attempt had no effect; same format as resultRef. */
  readonly proofRef?: string;
  /** 'settle_not_done' with a proofRef: whether the tool's ProofVerifier confirmed it (QA NEW-M5). Only a confirmed proofRef counts as proof. */
  readonly proofVerified?: boolean;
  /** True for 'settle_not_done' without a confirmed proofRef: an override by the rulebook's override role, with `reason` (ADR-003 §5.10; board decision on red team RT-13). */
  readonly override?: boolean;
  /** The operator's written reason for an override, at most PERSISTED_LIMITS.overrideReasonChars, invisible characters escaped. */
  readonly reason?: string;
  /** Pseudonymous: keyed hash (principal key) of the approver's user key, never the raw subject. */
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  /** 'static' only for the developer approver, where the deployment explicitly enabled it (ADR-004 decision 10). */
  readonly approverKind: 'verified' | 'static';
  /** True only when the rulebook allowed self-approval for this approver role and approver and caller overlapped. */
  readonly selfApproval: boolean;
  /** Digest of the HoldStatement the approver reviewed and may have signed. Safe to persist: its only argument-derived input is the salted requestDigest (QA F-13). */
  readonly statementDigest: Digest;
  /** Digest, in the active method, of the RFC 8785 canonical JSON of the SignedAction the gate built from this decision or action. An attestation that signs it binds exactly this decision (ADR-004 decision 12). */
  readonly actionDigest: Digest;
  /** Opaque, copied unchanged from the decision; never parsed or verified by MCPack; base64url only, at most PERSISTED_LIMITS.attestationBytes UTF-8 bytes (ADR-004 decision 12). */
  readonly attestation?: string;
}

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

// ── Evidence (19-FORMAT-DRAFT §3, signed off 2026-12-09) ─────────────────────

/** Phases of a caller record: a decision about someone's request (19-FORMAT-DRAFT §3.2). */
export const CALLER_PHASES = ['authorized', 'completed', 'denied', 'held', 'uncertain', 'expired', 'plan', 'approval', 'dead_letter'] as const;
export type CallerEvidencePhase = typeof CALLER_PHASES[number];

/** Phases of a gate record: about the gate, with no caller (19-FORMAT-DRAFT §3.4; D-19-41). */
export const GATE_PHASES = ['checkpoint', 'gap', 'alarm_gap', 'clock'] as const;
export type GateEvidencePhase = typeof GATE_PHASES[number];

/** Both lists, 13 values. `'clock'` was a Phase 18 addition (D-18-51). */
export type EvidencePhase = CallerEvidencePhase | GateEvidencePhase;

/**
 * What a `'clock'` evidence record carries (D-18-51; 19-FORMAT-DRAFT §3.4): the gate's clock alarm raised (the system
 * clock more than 5 s behind the gate's high-water mark) or cleared (within 5 s again), or an operator's reset (board
 * Q8, 19-14). Times are whole milliseconds since the epoch.
 */
export interface ClockEvidence {
  readonly event: 'raised' | 'cleared' | 'reset';
  /**
   * The system clock's reading. For `'reset'` (19-14, CL-4): the time every
   * copy's clock drops to, the system clock but never earlier than the reset
   * request's time, so no earlier than any expiry the reset moved.
   */
  readonly wall: number;
  /** The gate's high-water mark: the gate's time, which held there. Also the record's `ts`. */
  readonly highWater: number;
  /** `highWater - wall`: how far the system clock was behind; 0 when it had caught up. */
  readonly stepMs: number;
  /** `'reset'` only: the plans and holds expired at the old high-water mark before the reset (19-14). */
  readonly expiredAtReset?: number;
}

/** Fields every evidence record has (19-FORMAT-DRAFT §3.1). */
export interface EvidenceBase {
  readonly v: 0;
  /** Journal sequence number. */
  readonly seq: number;
  /** The gate's time, whole ms since the epoch. */
  readonly ts: number;
  readonly phase: EvidencePhase;
  /** `dec_…` for calls; a plan, hold, `clk_`, `gap_` or `cp_` ID for others. */
  readonly decisionId: string;
  /** The rulebook in force. */
  readonly policyHash: Digest;
  /** The previous record's `hash`, method name included; after a switch it still carries the old tag. Only the deployment's very first record has an all-zero `prev`: the method name, a colon, then zeros as long as its hex output (96 for sha384). A snapshot's first record links to the head of the journal it replaces. */
  readonly prev: Digest;
  /** Evidence-only chain (ADR-001 §4.4): this record's position among evidence records alone, contiguous and never restarted, not even by compaction. */
  readonly evidenceSeq: number;
  /** The `hash` of the previous evidence record, method name included; after a switch it still carries the old tag, as `prev` does. The sink receives only evidence records, so this is the chain it can verify by itself. All-zero only on the deployment's very first record, as for `prev`. */
  readonly evidencePrev: Digest;
  /** Covers every field, both links and method names included, so a method name can't be swapped without breaking either chain (19-FORMAT-DRAFT §2.4). */
  readonly hash: Digest;
}

/**
 * How a caller record names the tool (19-FORMAT-DRAFT §3.2). A reader tells a hashed name from a real one only by
 * `toolBytes`, never by the name's text, because tool names may contain colons.
 *
 * - the name itself, at most `PERSISTED_LIMITS.toolNameBytes` (128) UTF-8 bytes;
 * - an over-long or unknown name: its keyed hash under the content key, and its UTF-8 byte length (ADR-001 §4.6);
 * - `null`, only on a `denied` record: a message refused before it was parsed (the raw scan; D-19-41, carry C6).
 */
export type ToolRef =
  | { readonly tool: string; readonly toolBytes?: never }
  | { readonly tool: KeyedDigest; readonly toolBytes: number }
  | { readonly tool: null; readonly toolBytes?: never; readonly phase: 'denied' };

/** A decision about someone's request (19-FORMAT-DRAFT §3.2). */
export type CallerEvidenceRecord = EvidenceBase & {
  readonly phase: CallerEvidencePhase;
  /** Pseudonymous (QA L-14): HMAC of the caller's budget key under the principal key, `hmac-sha384:<principal key ID>:<hex>` (board Q6b; §4). */
  readonly principalKey: KeyedDigest;
  /** The caller's role when decided, at most `PERSISTED_LIMITS.roleBytes` (64) bytes; null = no role (board Q6a). On `approval` and `dead_letter` records, the role of the hold's caller as stored with the hold; the approver's is `approval.approverRole`. */
  readonly role: string | null;
  readonly delegation?: readonly string[];
  /** Keyed hash of the canonical arguments under the content key. Null when there are none, or they never parsed. */
  readonly argHash: KeyedDigest | null;
  /** The arguments, only under the `'raw'` evidence profile (ADR-004 decision 7). */
  readonly args?: unknown;
  readonly outcome: Outcome;
  /** At most 16 rule IDs of at most 64 bytes. */
  readonly rulesFired: readonly string[];
  readonly scores?: Readonly<Record<string, number>>;
  readonly planId: string | null;
  readonly holdId: string | null;
  readonly engine?: { readonly name: string; readonly version: string };
  /** Proxy mode: the upstream's configured ID; wrap mode: `'wrap'`; absent in build mode, and on records about no upstream tool (a plan's `declare_intent`, a hashed name). Added when the record is committed (D-19-39). */
  readonly upstream?: string;
  /** The facts the evidence profile discloses (ADR-004 decision 7): null under `'minimal'`; the rulebook's declared facts under `'facts'` and `'raw'`, or null on a record with none to give (a refusal before the arguments parsed, a plan). */
  readonly facts: Facts | null;
  /** On `approval` and `dead_letter` records, and on the `authorized` record of a call run on approval or re-dispatched: who decided, and the opaque attestation unchanged (ADR-004 decisions 10 and 12). */
  readonly approval?: ApprovalEvidence;
} & ToolRef;

/** A gate record: about the gate, with no caller, tool, arguments, outcome or rules (19-FORMAT-DRAFT §3.4; D-19-41). */
export type GateEvidenceRecord = EvidenceBase &
  (
    | {
        /** The deployment's first record, a hash or key switch (startup only), or the first record of a compaction snapshot; also appended to the checkpoint store. */
        readonly phase: 'checkpoint';
        readonly reason: 'first' | 'switch' | 'restatement';
        readonly nextHash: HashSetting;
      }
    | {
        /** A torn tail repaired, an operator-accepted truncation, or decisions D9's watch branch couldn't record. */
        readonly phase: 'gap';
        readonly cause: 'torn_tail' | 'accepted_truncation' | 'unrecorded';
        readonly lastGoodSeq?: number;
        readonly discardedBytes?: number;
        readonly discarded?: { readonly fromSeq: number; readonly throughSeq: number };
        readonly quarantineFile?: string;
        /** `'unrecorded'`: a lower bound on unrecorded decisions (D9). */
        readonly gapCount?: number;
      }
    | {
        /** Compaction's kept file was deleted at the raw-data deadline while the checkpoint store was unreachable (ADR-001 §4.6, board decision 9). */
        readonly phase: 'alarm_gap';
        readonly unverifiable: { readonly fromSeq: number; readonly throughSeq: number };
      }
    | {
        /** The clock alarm changed (D-18-51), or an operator's reset (board Q8). */
        readonly phase: 'clock';
        readonly clock: ClockEvidence;
      }
  );

/** ADR-004's `EvidenceRecord` as the union its Consequences section asks for (19-FORMAT-DRAFT §3). Sinks receive these objects exactly. */
export type EvidenceRecord = CallerEvidenceRecord | GateEvidenceRecord;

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
  /** If set, the store refuses the batch (conflict 'notAfter') when the gate's time is at or past this as the batch is appended under the write lock. The gate's time never goes backwards: the system clock, never below the highest time the gate has used or read (D-18-51, which replaces ADR-001 §4.4's monotonic carry). Same units as the records' `expiresAt`. Every batch that reserves budget, starts a run or activates a plan carries it (ADR-003 §4, §5.4). */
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
  | 'cross_copy';

/**
 * Options of {@link StateStore.commit}. **[INTERNAL]**
 *
 * @since v2.0 (Phase 18); `onQueued` and `onLate` since Phase 19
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
  /** D-19-11: called when a batch whose durable wait timed out (`durable_timeout`) reaches the disk after all. */
  readonly onLate?: () => void;
}

/**
 * Options of {@link StateStore.scan} (D-19-16): `fresh` catches up on other
 * copies first (19-08; one copy has nothing to catch up on).
 *
 * @since v2.0 (Phase 19)
 */
export interface ScanOptions {
  readonly limit?: number;
  readonly fresh?: boolean;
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
 * the copy's next batch). `open` takes the shared presence lock, then the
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
  get<T>(key: string, opts?: { readonly fresh?: boolean }): Promise<Versioned<T> | undefined>;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  scan(prefix: string, opts?: ScanOptions): AsyncIterable<readonly [string, Versioned<unknown>]>;
  close(): Promise<void>;
}
