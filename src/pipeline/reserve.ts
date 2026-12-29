/**
 * Quotas: stage 9's reservation, the usage windows behind rolling caps and
 * cumulative thresholds, and direct-call reconcile (ADR-003 §3a, §4, §5.9;
 * REQ-v2-rolling-caps, REQ-v2-direct-call-reconcile).
 *
 * - **Usage before stage 6.** The call's canonical targets (one per element
 *   of an `each` target) are read and keyed; a target that fails its pattern
 *   is refused at stage 5. The cumulative window is keyed by (person, tool,
 *   target), or (person, tool) for a tool without a target (G8), and kept
 *   only for a tool with an `approvalThreshold`, in its hold window. Rolling
 *   caps are keyed by (person, cap). The person is `userKey`, so plans and
 *   OAuth clients of one person share them (SP-2).
 * - **One compare-and-set batch per call** (TM-11, `q09`): the plan's usage,
 *   every usage window and rolling cap the call touches, the operation record
 *   and the `authorized` evidence record, with `notAfter` = the plan's
 *   expiry. A batch that conflicts runs stages 6 to 9 again on fresh state,
 *   so parallel calls can't each pass a check.
 * - **Each target is charged the call's full measure**, so the engine's
 *   "measure plus the window's sum" sees every element's own total.
 * - **After the result:** `completed`, without waiting for `fsync`; one that
 *   another copy's compaction displaces before its flush is written again on
 *   the new file (22-15). No answer
 *   within the tool's `handlerTimeoutMs`, or a thrown error: `uncertain`, still
 *   reserved (TM-16); for `sideEffects: 'none'`, `failed` and released. So is
 *   MCPack's own abort failure when the caller cancels (20-FIX-2,
 *   `isNoAnswer`): a failure without an answer, never the tool's result. An
 *   HTTP upstream's call that was never sent (21B, `isNotSent`) is `failed` and
 *   released whatever the tool's `sideEffects`, unless an earlier attempt of the
 *   operation may have been sent: then it stays `uncertain` and charged. A
 *   tool error result of a `sideEffects: 'none'` tool is `failed` and
 *   released too. A result that arrives after the timeout settles the
 *   operation as `completed`; the settlements of one operation run in order,
 *   so it waits for the timeout's own write. A late success after an
 *   operator release is charged again and recorded as
 *   `settlement.contradicted` (ADR-003 decision 15).
 * - **Settlements that meet are all made** (21B, contracts draft 3.4). One that
 *   loses its compare-and-set is tried again until it commits; only another
 *   refusal of the journal, or the gate closing, ends it, and its usage then
 *   stays reserved. This copy's settlements that change the same plan or
 *   window take turns ({@link createTurns}), so they don't compete.
 * - **The person's session** (21C contracts §2.4), when sessions are in use ({@link SessionUse}). A tool joins it in the
 *   batch its dispatch waits for. An answer with something to remember is given only once that is on disk; until then
 *   its caller waits, at most {@link ANSWER_WAIT_MS}, and then gets a fixed text instead.
 * - **Reconcile.** Every reservation records an operation under its
 *   operation ID (the one MCPack set on the request, else the decision ID),
 *   keyed with the caller's principal. A request carrying the same ID gets
 *   the recorded outcome. An `uncertain` one runs again only for a tool with
 *   `sideEffects: 'retryable'`, only under the policy it was reserved under
 *   and while its plan is still approved and unexpired, with nothing
 *   reserved twice; any other gets the uncertain answer and waits for the
 *   operator (D-18-44). Every attempt of an operation MCPack named carries
 *   one idempotency key to the tool ({@link idempotencyKeyOf}). An operator
 *   release takes an `uncertain` operation's usage back, recorded as
 *   evidence.
 * - **Operation records** (D-18-44). A result is kept only when MCPack set
 *   the operation ID, sealed under the request key; a call without one keeps
 *   nothing of its result. A settled operation is kept
 *   {@link OPERATION_RETENTION_MS}, an uncertain or unfinished one
 *   {@link UNCERTAIN_RETENTION_MS}; the hold sweep deletes it after. A held
 *   call's execution has no retention of its own: it is kept as long as its
 *   hold and deleted with the hold's tombstone (18-12), and only a
 *   dead-letter action releases or commits it.
 * - **A hold's run** (18-11). Each execution of an approved hold is an
 *   operation of its own, named by its execution ID. Its reservation commits
 *   in the decision's batch (`reserve`'s `run` parts: the hold's move to
 *   `executing`, the grant, the `approval` record), and its `authorized`
 *   record carries the approval. Its settlement changes the operation and the
 *   hold in one batch ({@link Quotas.settleOperation}). The cumulative
 *   windows a re-dispatch's rules re-check leave out the hold's own earlier
 *   executions (FU-11); its rolling caps still count them.
 *
 * Keys are keyed digests under the content key; no target, person or
 * operation ID is stored raw.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { httpStatusOf, httpStatusWords, isNoAnswer, isNotSent, isWithheld, NOT_SENT_WORDS } from '../backend.js';
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal, SessionView } from '../contracts.js';
import { DEFAULT_HASH_ALG, keyedDigest } from '../crypto/digest.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { open, seal, SEAL_BLOCK, sealAd, SealCounter } from '../crypto/seal.js';
import type { SealBlock, SealedBlob } from '../crypto/seal.js';
import { fittingArgHash, stateSealCounterStore } from '../holds/hold-store.js';
import type { BatchParts, ExecutionParts } from '../holds/hold-store.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { ephemeralKeyRing, keyCheckValue, retiredRing } from '../keys/provider.js';
import { filterResultMeta } from '../meta/result.js';
import { CARRIED_KEY } from '../journal/chain.js';
import { carriedIds } from '../journal/compaction.js';
import type { LoadedKey, LoadedKeyRing } from '../keys/provider.js';
import { planKeyOf, principalDigest } from '../plans/plan-store.js';
import type { PlanRecord } from '../plans/plan-store.js';
import { targetOfCall } from '../rulebook/target.js';
import { sessionView } from '../session/record.js';
import type { SessionChange } from '../session/record.js';
import { joinSession, readSession, sessionNames } from '../session/store.js';
import type { SessionNames, SessionRead } from '../session/store.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import type { EvidenceProfile } from '../evidence/profile.js';
import { buildCallerEvidence, EVIDENCE_PREFIX, fitRecord, mergedCut, OUTBOX_PREFIX, takesEvidence, toolRefOf, withRecords } from '../state/records.js';
import { metaEvidenceOf } from '../meta/evidence.js';
import type { BuiltMetaEvidence, MetaJudgement } from '../meta/evidence.js';
import type {
  ApprovalEvidence,
  BatchEnd,
  CallerEvidencePhase,
  CallerEvidenceRecord,
  CommitBatch,
  CommitResult,
  EvidenceRecord,
  Facts,
  Outcome,
  StateStore,
  TwoPhaseCommit,
} from '../state/store.js';
import { JournalFailedError } from '../journal/fileops.js';
import { parseKeyedDigest } from '../journal/format.js';
import { D9_CAUSE_RULES, decisionUnavailable, evidenceUnavailable, rejectionConflict as rejectedWith } from '../evidence/buffer.js';
import { addTo, bucketOf, capHasRoom, EMPTY_WINDOW, rollingCapsFor, sumWindow } from './rolling.js';
import type { WindowRecord } from './rolling.js';
import { enforceView, MAX_RESERVE_ATTEMPTS, onceFor } from './stages.js';
import type { DurableOutcome, PipelineHooks, Reserved, ReserveOutcome, Settlement, StagedCall, UsageRead, UsageView } from './stages.js';

/** Largest result kept for a reconcile, as canonical JSON (bytes; G10). */
export const KEPT_RESULT_BYTES = 8 * 1024;
/** How long a settled operation (completed, failed or released) is kept for a reconcile (D-18-44). */
export const OPERATION_RETENTION_MS = 24 * 3600 * 1000;
/** How long an uncertain or unfinished operation is kept for the operator: as long as a dead letter (ADR-003 §5.10). */
export const UNCERTAIN_RETENTION_MS = 7 * 24 * 3600 * 1000;
/** Compare-and-set attempts of a reconcile's claim. */
const RECONCILE_ATTEMPTS = 16;
/** How often a settlement that keeps losing is still tried once the gate is closing; before that, until it commits. */
const CLOSING_ATTEMPTS = 16;
/** How often a settlement is tried again at once after losing, before it waits between tries. */
const EAGER_ATTEMPTS = 4;
/** The longest wait between two tries (ms): well past the journal's handoff window, so two copies fall out of step. */
const RETRY_WAIT_MS = 50;

/**
 * After this long in gate time, an answer's tool joins the session again before the answer is given (21C contracts §2.4):
 * the session then lasts at least 23 more hours after any answer.
 */
export const REJOIN_AFTER_MS = 3_600_000;
/** How long a caller waits, on the steady clock, for the record of an answer that must be on disk first (docs/contracts.md §3.6). */
export const ANSWER_WAIT_MS = 10_000;

/** Fixed answers. They carry no value from the call, the plan or the rulebook. */
export const QUOTA_TEXTS = Object.freeze({
  uncertain: 'Outcome unknown: the tool did not answer in time. It may have run, and its usage stays reserved.',
  failed: 'Failed: the tool did not answer.',
  notKept: 'Completed. The result was too large to keep.',
  withheld: "The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown. Don't call the tool again: what it does may already be done. Ask the operator.",
  /** The same for a tool with `sideEffects: 'none'`. */
  withheldNoEffects: "The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown. This tool changes nothing, so you can call it again later.",
});

// Labels of the keyed digests. Plan keys and principal digests come from
// plan-store (planKeyOf, principalDigest).
const USAGE_LABEL = 'mcpack-usage-window-v1';
const TARGET_LABEL = 'mcpack-target-v1';
const ROLLING_LABEL = 'mcpack-rolling-cap-v1';
const OPERATION_LABEL = 'mcpack-operation-v1';
export const CALL_ARGS_LABEL = 'mcpack-call-args-v1';
const OPERATOR_LABEL = 'mcpack-operator-v1';
const IDEMPOTENCY_LABEL = 'mcpack-idempotency-key-v1';

/**
 * How a settlement changes the operation's usage: not at all, taken back, or
 * charged again.
 *
 * @since v2.0 (Phase 18)
 */
export type UsageChange = 'keep' | 'release' | 'charge';

/**
 * What an approved hold's run adds to its reservation batch (18-11): the
 * decision's own parts (the hold's move to `executing`, the grant, the
 * `approval` record and the `hold.decided` event), the earlier of the hold's
 * and the plan's expiry, and the approval the `authorized` record carries.
 *
 * @since v2.0 (Phase 18)
 */
export interface RunReservation {
  readonly parts: BatchParts;
  readonly notAfter: number;
  /** Whether a dead letter's retention has ended, asked as the batch is queued: a re-dispatch then starts nothing. */
  ended(): boolean;
  readonly holdId: string;
  readonly approval: ApprovalEvidence;
  /** The hold's content hash: what the run's `authorized` record carries as `argHash` (contracts draft §5.1). */
  readonly contentHash: KeyedDigest;
  /**
   * Called when the batch reaches the disk after the run was refused because its durable wait timed out: the run never
   * starts, so this settles what the batch recorded. Never rejects; shutdown waits for it, and before it for the batch.
   */
  landedLate(): Promise<unknown>;
}

/**
 * One window an operation reserved in: the record's key, the bucket and the
 * window, and what was added.
 *
 * @since v2.0 (Phase 18)
 */
export interface WindowCharge {
  readonly key: string;
  readonly start: number;
  readonly windowSeconds: number;
  readonly calls: number;
  readonly measure: number;
}

/**
 * Window charges as an operation record stores them (R1-C-10): the windows
 * charged in one bucket of one width with one charge, whose keys share
 * `prefix`, each key once. A key is `prefix` plus an entry of `keys`; for a
 * keyed-digest key the prefix ends at its last `:`, so only the digest's hex
 * is repeated. So an `each` call with many targets fits its record.
 *
 * @since v2.0 (Phase 18)
 */
export interface WindowChargeGroup {
  readonly start: number;
  readonly windowSeconds: number;
  readonly calls: number;
  readonly measure: number;
  readonly prefix: string;
  readonly keys: readonly string[];
}

/**
 * Group window charges for an operation record: one group per bucket, width,
 * charge and key prefix, in the order each group is first seen.
 *
 * @since v2.0 (Phase 18)
 */
export function groupWindowCharges(charges: readonly WindowCharge[]): WindowChargeGroup[] {
  const groups = new Map<string, { start: number; windowSeconds: number; calls: number; measure: number; prefix: string; keys: string[] }>();
  for (const { key, start, windowSeconds, calls, measure } of charges) {
    const cut = key.lastIndexOf(':') + 1;
    const prefix = key.slice(0, cut);
    const id = JSON.stringify([start, windowSeconds, calls, measure, prefix]);
    let group = groups.get(id);
    if (group === undefined) {
      group = { start, windowSeconds, calls, measure, prefix, keys: [] };
      groups.set(id, group);
    }
    group.keys.push(key.slice(cut));
  }
  return [...groups.values()];
}

/**
 * The window charges an operation record's groups stand for, one per key,
 * group by group. Each window is charged or released on its own, so their
 * order doesn't matter.
 *
 * @since v2.0 (Phase 18)
 */
export function windowChargesOf(groups: readonly WindowChargeGroup[]): WindowCharge[] {
  return groups.flatMap(({ start, windowSeconds, calls, measure, prefix, keys }) =>
    keys.map((rest) => ({ key: `${prefix}${rest}`, start, windowSeconds, calls, measure })),
  );
}

/**
 * A stored operation (`op/<keyed digest>`).
 *
 * @since v2.0 (Phase 18)
 */
export interface OperationRecord {
  readonly v: 1;
  readonly status: 'reserved' | 'running' | 'completed' | 'failed' | 'uncertain' | 'released';
  readonly tool: string;
  readonly argHash: KeyedDigest;
  readonly decisionId: string;
  readonly planId: string | null;
  /** The policy the reservation was made under: a retry under another one doesn't run. */
  readonly policyHash: Digest;
  readonly attempt: number;
  /** The plan's expiry: a re-dispatch after it is refused. */
  readonly notAfter: number | null;
  readonly reservedAt: number;
  /**
   * Until when the record is kept; the hold sweep deletes it after (D-18-44).
   * Null for an execution of a held call (18-12): kept as long as its hold,
   * and deleted in the batch that deletes the hold's tombstone, so a dead
   * letter's operation always outlives the dead letter and a settlement at
   * any time it can be acted on finds the reservation to release or commit.
   */
  readonly keepUntil: number | null;
  readonly charges: {
    readonly plan: { readonly key: string; readonly tool: string; readonly measure: number } | null;
    /** Grouped: {@link windowChargesOf} gives one charge per window (R1-C-10). */
    readonly windows: readonly WindowChargeGroup[];
  };
  /**
   * The tool's result as canonical JSON sealed under the request key, kept
   * only when MCPack set the operation ID and it fits {@link KEPT_RESULT_BYTES};
   * null otherwise or before it.
   */
  readonly result: SealedBlob | null;
}

/** What `usage` read, for `reserve` to commit against. */
interface Snapshot {
  readonly ring: LoadedKeyRing;
  readonly windows: readonly {
    readonly key: string;
    readonly windowSeconds: number;
    readonly version: number;
    readonly record: WindowRecord;
  }[];
}

/**
 * Sessions in use (21C contracts §2.1, §2.4). Internal.
 *
 * @since v2.0 (Phase 21)
 */
export interface SessionUse {
  /** The engine checks answers: each answer of a tool then waits for its record, however soon it came. */
  readonly checksAnswers: boolean;
  /** The retired principal key under which startup found live sessions. */
  readonly olderKeyId?: string | undefined;
  /**
   * Called once for each answer that wasn't given: its record failed, for the reason `damaged` because the person's
   * session record can't be read, or wasn't on disk when the wait ended. What it throws is ignored.
   */
  withheld?(why: 'failed' | 'damaged' | 'slow', call: StagedCall): void;
  /** Called at each read of a session that gave none though the journal works. What it throws is ignored. */
  unreadable?(cause: UnreadableSession): void;
}

/**
 * Why a session couldn't be read: its record isn't one MCPack writes, or doesn't belong there (`record`: its state key),
 * or the read threw while the journal hasn't failed and the gate isn't closing.
 *
 * @since v2.0 (Phase 21)
 */
export type UnreadableSession = { readonly record: string } | { readonly error: unknown };

/**
 * What the quotas are built from, once per gate.
 *
 * @since v2.0 (Phase 18)
 */
export interface QuotaOptions {
  readonly store: StateStore;
  /** The content key ring; read on every use. */
  contentKey(): LoadedKeyRing;
  /**
   * The principal key ring (board Q6b; 19-FORMAT-DRAFT §4): the caller's and
   * the operator's pseudonyms in evidence; read on every use. Default: a
   * random per-process key (tests).
   */
  principalKey?(): LoadedKeyRing;
  /**
   * What evidence records disclose (19-05): the profile (`'raw'` adds the
   * arguments to `authorized` records) and a call's declared facts (the gate
   * passes `callFacts` of `src/evidence/profile.ts`; never asked under
   * `'minimal'`). Default: `'facts'` with no facts.
   */
  readonly evidence?: { readonly profile: EvidenceProfile; facts(call: StagedCall): Facts | null } | undefined;
  readonly rulebook: NormalisedRulebook | undefined;
  readonly policyHash: Digest;
  /** Gate time for settlements and releases; default `Date.now`. */
  now?(): number;
  /** The request key ring that seals kept results; read on every use. Default: a random per-process key. */
  requestKey?(): LoadedKeyRing;
  /** Seals for kept results (the gate passes the hold store's). Default: a counter of the quotas' own on the store. */
  takeSeals?(count: number): Promise<SealBlock>;
  /** This copy's upstream (21B draft §5.5): a retry never runs under a plan declared for another one. Default none. */
  binding?(): UpstreamBinding;
  /** Whether the gate is shutting down: a settlement that keeps losing is then given up. Default: never. */
  closing?(): boolean;
  /** Handed each settlement of a call or a run as it starts; settled once it is written or given up, never rejected. The gate's shutdown waits for these. */
  track?(settling: Promise<void>): void;
  /** Absent: nothing of a session is read or written, and no answer waits for the disk. */
  readonly sessions?: SessionUse | undefined;
}

/**
 * The stage hooks and the operator's release.
 *
 * @since v2.0 (Phase 18)
 */
export interface Quotas {
  readonly hooks: Required<Pick<PipelineHooks, 'reconcile' | 'usage' | 'usageAlone' | 'predictRecord' | 'reserve' | 'authorize'>> & Pick<PipelineHooks, 'session'>;
  /**
   * Stage 9 for an approved hold's run (18-11): the reservation, committed in
   * one batch with `run.parts`, under the earlier of `run.notAfter` and the
   * plan's expiry. `retry` on a version conflict (the hold, the plan or a
   * window moved: check again from the start).
   */
  reserveRun(call: StagedCall, snapshot: unknown, run: RunReservation): Promise<ReserveOutcome>;
  /**
   * Settle an operation (18-11, a hold's execution): one compare-and-set over
   * the operation record, its usage (`usage` of the record read) and the
   * parts `extra` adds, read fresh on every attempt, and tried again for as
   * long as another writer's batch comes first. False when `change` or
   * `extra` declines, or the batch can't commit; `'unavailable'` when the journal
   * couldn't take it (a D9 cause, a newer generation, a durable wait that timed
   * out, a failed journal). `throughTimeouts` (a run's own settlement, which
   * nobody waits for): a durable wait that timed out doesn't end it; once the
   * batch has landed it is done, and once it has lost it is tried again.
   */
  settleOperation(input: {
    readonly throughTimeouts?: boolean;
    readonly opKey: string;
    change(op: OperationRecord): OperationRecord | undefined;
    usage(before: OperationRecord): UsageChange;
    extra(before: OperationRecord, next: OperationRecord): Promise<ExecutionParts | undefined>;
    readonly now: number;
    /**
     * A run's answer from the tool, with sessions in use (21C contracts §2.4): when `extra` stores it for collection, the
     * same batch joins the tool to the person's session, with what the hook found. Otherwise nothing of it is written.
     */
    readonly session?: { readonly call: StagedCall; readonly found?: Extract<Settlement, { readonly kind: 'result' }>['found'] } | undefined;
  }): Promise<boolean | 'unavailable'>;
  /**
   * Commit the record of a check-back that hands out a stored answer, in one batch with the join of the tool to the
   * session of whoever gets it (21C contracts §2.4). `batch` expects the hold's version. Answers once it is on disk or has
   * ended without. Absent when sessions aren't in use.
   */
  handOut?(call: Pick<StagedCall, 'principal' | 'tool'>, batch: CommitBatch): Promise<CommitResult>;
  /**
   * The person's session as it stands now, this call's tool and data classes included: what the response hook sees (21C
   * contracts §1.4). Undefined when it can't be read, `damaged` when that is because of the record itself. Absent when
   * sessions aren't in use.
   */
  sessionNow?(call: StagedCall): Promise<SessionView | 'damaged' | undefined>;
  /**
   * Release an `uncertain` operation's usage (an operator action, recorded as
   * evidence with the operator's keyed digest). False when there is no such
   * operation or it isn't `uncertain`.
   */
  release(input: {
    readonly principal: Principal;
    readonly operationId: string;
    readonly operator: string;
    readonly now?: number;
  }): Promise<boolean>;
}

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const ignore = (): void => undefined;
/** Tell an operator, or count: a failure there changes nothing for the caller. */
const tell = (say: () => void): void => {
  try {
    say();
  } catch {
    // Nobody else to tell.
  }
};

/** A `completed` record's scores (21C contracts §5.1): what the answer scored, the 16 highest, equal ones by name. */
export function highestScores(scores: Readonly<Record<string, number>> | undefined): Readonly<Record<string, number>> | undefined {
  const names = Object.keys(scores ?? {});
  if (scores === undefined || names.length === 0) return undefined;
  names.sort((a, b) => scores[b]! - scores[a]! || (a < b ? -1 : 1));
  const kept = Object.create(null) as Record<string, number>;
  for (const name of names.slice(0, PERSISTED_LIMITS.scores).sort()) kept[name] = scores[name]!;
  return Object.freeze(kept);
}

/** The states a late result settles as completed; `released` is charged again. */
const LATE_SETTLES: ReadonlySet<OperationRecord['status']> = new Set(['reserved', 'running', 'uncertain', 'released']);

/**
 * The idempotency key of an operation MCPack named (D-18-44; ADR-003 §5.4):
 * the same for every attempt of one operation by one principal, so an
 * upstream that supports idempotency keys can deduplicate a retried run. A
 * keyed digest under the content key, so no one without the key can compute
 * it from the operation ID; `mcpack-idk1-` plus 128 bits in base64url.
 *
 * @since v2.0 (Phase 18)
 */
export function idempotencyKeyOf(ring: LoadedKeyRing, principal: Principal, operationId: string): string {
  const hex = keyedDigest(ring, IDEMPOTENCY_LABEL, utf8(canonicalise([principal.quotaKey, operationId]))).split(':')[2]!;
  return `mcpack-idk1-${Buffer.from(hex.slice(0, 32), 'hex').toString('base64url')}`;
}

/**
 * The keyed hash (content key) of a call's canonical arguments, as its
 * evidence records carry it: once per call, through its memo, for the
 * reconcile, every attempt of the reservation and the gate's `denied`
 * record (P1-7; 19-05).
 *
 * @since v2.0 (Phase 19)
 */
export function callArgHash(ring: LoadedKeyRing, call: StagedCall): KeyedDigest {
  return onceFor(call.memo, ring, 'args', () => keyedDigest(ring, CALL_ARGS_LABEL, utf8(call.canonicalArgs)));
}

/**
 * The store key of an operation record: a keyed digest of the principal's
 * quota key and the operation ID under the content key. A hold's execution
 * is the operation named by its execution ID (18-11).
 *
 * @since v2.0 (Phase 18)
 */
export function operationKeyOf(ring: LoadedKeyRing, principal: Principal, operationId: string): string {
  return `op/${keyedDigest(ring, OPERATION_LABEL, utf8(canonicalise([principal.quotaKey, operationId])))}`;
}

/**
 * A usable measure: a non-negative safe integer (D-18-39). Stage 5 refuses
 * any other; the quotas check again, so no usage ever moves the wrong way.
 */
const isMeasure = (measure: number): boolean => Number.isSafeInteger(measure) && measure >= 0;

const fixed = (text: string, decisionId: string): CallToolResult => ({
  content: [{ type: 'text', text: `${text} (decision ${decisionId})` }],
  isError: true,
});

/** The result's canonical JSON, if it is small enough to keep for a reconcile. */
function keptJson(result: CallToolResult): string | null {
  let json: string;
  try {
    json = canonicalise(result);
  } catch {
    return null;
  }
  return Buffer.byteLength(json, 'utf8') <= KEPT_RESULT_BYTES ? json : null;
}

/** Whether a record fits the store's record limit, as the store measures it. */
const fitsRecord = (key: string, value: unknown): boolean =>
  Buffer.byteLength(JSON.stringify([key, value]), 'utf8') <= PERSISTED_LIMITS.recordBytes;

/**
 * The rules of a refusal that D9 covers (19-FORMAT-DRAFT §11.2): the
 * journal didn't get the batch onto the disk within the durable-wait timeout
 * (D-19-11), or it is in the failed state. The caller gets the generic
 * refusal; the gate counts them in `metrics().decisions.refusedD9`. The
 * evidence buffer's own rules, decided before stage 9 (the buffer at its
 * limit, the disk nearly full), are `D9_CAUSE_RULES` in
 * `src/evidence/buffer.ts`; they stay there because the buffer importing
 * this module would close an import cycle through `journal/compaction.ts`.
 * The gate counts both in the same counter (carry 12).
 *
 * @since v2.0 (Phase 19)
 */
export const D9_RULES: Readonly<Record<string, string>> = Object.freeze({
  durable_timeout: 'journal.durable_timeout',
  journal_failed: 'journal.failed',
  // A batch the buffer refused at its commit names its cause (21A-08a; draft 2.7): the cause's own rule.
  [evidenceUnavailable('buffer')]: D9_CAUSE_RULES.buffer,
  [evidenceUnavailable('disk')]: D9_CAUSE_RULES.disk,
  [evidenceUnavailable('failed')]: D9_CAUSE_RULES.failed,
});

/** The rule of a call refused because a newer configuration generation began (draft 1.7, 2.7); the same text as `SUPERSEDED_RULE` in `serve.ts`. */
const SUPERSEDED_CALL_RULE = 'journal.superseded';

/**
 * The refusal a call's `authorized` commit answers for a conflict that isn't
 * a version or `notAfter` one (draft 2.7's table, first column): a record
 * past the limit, `superseded` (the draining check and the generation
 * fence), a D9 cause, a failed journal or a durable wait that timed out.
 * Anything else is the store's.
 */
function callCommitRule(conflict: string): string {
  if (conflict === 'record_too_large') return 'record_too_large';
  if (conflict === 'superseded') return SUPERSEDED_CALL_RULE;
  return D9_RULES[conflict] ?? 'quota.store_refused';
}

/** How the conflict of a batch that needs a damaged session record begins (21C contracts §6.3); the problem follows. */
const SESSION_DAMAGED = 'session_damaged:';

/** A store rejection as a conflict name: the journal's failed state, or any other error. */
function rejectionConflict(error: unknown): string {
  return error instanceof JournalFailedError ? 'journal_failed' : 'error';
}

/**
 * Commit in two phases through the store's `onQueued` option, which every
 * store wrapper passes on (D-19-09): `queued` settles once the batch is
 * validated and queued, `durable` once it is on disk. A store without a queue
 * (the in-memory store) settles both together, and so does a batch refused
 * before it was queued. A rejection becomes `journal_failed` or `error`.
 * `late` settles only after `durable` answered `durable_timeout`: how the
 * batch, still queued then, ended. `rides`: the batch starts no flush
 * (`durable: false`), and `durable` settles, with no limit, once the flush it
 * rides wrote it or it lost. `untimed`: `durable` settles only once the batch
 * has landed or ended without ({@link CommitOptions.untimed}).
 *
 * @since v2.0 (Phase 19)
 */
export function commitInTwo(store: StateStore, batch: CommitBatch, onLate?: () => void, rides = false, untimed = false): TwoPhaseCommit & { readonly late: Promise<CommitResult> } {
  let markQueued!: (result: CommitResult) => void;
  const queued = new Promise<CommitResult>((resolve) => (markQueued = resolve));
  let markLate!: (result: CommitResult) => void;
  const late = new Promise<CommitResult>((resolve) => (markLate = resolve));
  let inQueue = false;
  const answered = store
    .commit(batch, {
      ...(rides ? { durable: false } : {}),
      ...(untimed ? { untimed } : {}),
      onQueued: (result) => {
        inQueue = true;
        markQueued(result);
      },
      onLate: () => {
        onLate?.();
        markLate({ ok: true });
      },
      onLost: (conflict) => markLate({ ok: false, conflict }),
    })
    .catch((error: unknown): CommitResult => ({ ok: false, conflict: rejectionConflict(error) }));
  // A batch that rides is answered once it is queued; a store without a queue has applied it by then.
  const durable = rides ? answered.then((result) => (result.ok && inQueue ? late : result)) : answered;
  void durable.then(markQueued);
  return { queued, durable, late };
}

/**
 * Whether a settlement lost its compare-and-set to another batch: read again and retry. A conflict on a record that is
 * written once (evidence, an event) is not one: this settlement's own record is already there, and stays.
 */
export function lostToAnother(conflict: string): boolean {
  return conflict === 'cross_copy' || (conflict.startsWith('version:') && ![EVIDENCE_PREFIX, OUTBOX_PREFIX].some((prefix) => conflict.startsWith(`version:${prefix}`)));
}

/** How a batch ended (21C contracts §2.4, "Words"). */
function endOf(result: CommitResult): BatchEnd {
  if (result.ok) return { kind: 'landed' };
  const { conflict } = result;
  return { kind: conflict === 'durable_timeout' ? 'unknown' : lostToAnother(conflict) ? 'lost' : 'failed', conflict };
}

/** Before a try that follows `lost` losses: nothing for the first few, then a random time, so two copies fall out of step and neither spins. */
export async function beforeTry(lost: number): Promise<void> {
  if (lost > EAGER_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(RETRY_WAIT_MS, 2 ** (lost - EAGER_ATTEMPTS))));
}

/**
 * Turns over the records settlements share: `inTurn(keys, run)` runs once every earlier caller that named one of
 * `keys` is done. A caller takes its place on all its keys in one step, so it only ever waits for callers before it,
 * and no two can wait for each other. A key is forgotten once its last caller is done (`last`: the keys in use, for tests).
 *
 * @since v2.0 (Phase 21)
 */
export function createTurns(last = new Map<string, Promise<void>>()): <T>(keys: readonly string[], run: () => Promise<T>) => Promise<T> {
  return async (keys, run) => {
    let leave!: () => void;
    const mine = new Promise<void>((resolve) => (leave = resolve));
    const before = keys.map((key) => last.get(key));
    for (const key of keys) last.set(key, mine);
    try {
      await Promise.all(before);
      return await run();
    } finally {
      for (const key of keys) if (last.get(key) === mine) last.delete(key);
      leave();
    }
  };
}

/** Stage 9's answer to a conflict of the reservation batch (named by `opKey`). */
function reserveRefusal(conflict: string, opKey: string): Exclude<ReserveOutcome, boolean | Reserved> {
  if (conflict === `version:${opKey}`) return { kind: 'refused', rule: 'quota.operation_exists' };
  if (conflict.startsWith('version:') || lostToAnother(conflict)) return { kind: 'retry' };
  if (conflict === 'notAfter') return { kind: 'refused', rule: 'plan.expired_at_commit' };
  // A record past the limit (the 'raw' profile's arguments, a run's approval): named, for direct calls too (19-05).
  if (conflict === 'record_too_large') return { kind: 'refused', rule: 'record_too_large' };
  return { kind: 'refused', rule: callCommitRule(conflict) };
}

/** How a queued reservation ended, once on disk or not (D-19-09). */
function landedAs(result: CommitResult, opKey: string): DurableOutcome {
  if (result.ok) return { kind: 'ok' };
  const refusal = reserveRefusal(result.conflict, opKey);
  return refusal.kind === 'retry' ? refusal : { kind: 'refused', rule: refusal.kind === 'refused' ? refusal.rule : 'quota.store_refused' };
}

/** A random per-process request key ring, for quotas built without one. */
function randomRing(): LoadedKeyRing {
  const key = new Uint8Array(randomBytes(32));
  const active: LoadedKey = Object.freeze({ id: 'ephemeral', key, checkValue: keyCheckValue(key) });
  return Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
}

/**
 * Build the quotas.
 *
 * @since v2.0 (Phase 18)
 */
export function createQuotas(opts: QuotaOptions): Quotas {
  const { store, rulebook } = opts;
  // A role-only deployment's store takes no evidence (D-19-04): build none.
  const records = takesEvidence(store);
  const policy = opts.policyHash;
  const clock = opts.now ?? ((): number => Date.now());

  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
  const digest = (ring: LoadedKeyRing, label: string, value: unknown): KeyedDigest =>
    keyedDigest(ring, label, utf8(typeof value === 'string' ? value : canonicalise(value)));
  const opKeyOf = operationKeyOf;
  // A call's argument hash and operation key: once per call, through its memo, for the reconcile
  // and every attempt of the reservation (P1-7).
  const argHashOf = callArgHash;
  const callOpKeyOf = (ring: LoadedKeyRing, call: StagedCall): string =>
    onceFor(call.memo, ring, 'op', () => opKeyOf(ring, call.principal, call.operationId));
  const { sessions } = opts;
  // Its join is in the batch a dispatch waits for: without evidence there is no such batch.
  if (sessions !== undefined && !records) throw new Error('MCPack: internal: sessions need a store that keeps evidence.');

  // ─── Kept results (D-18-44) ──────────────────────────────────────────────────

  let ownRing: LoadedKeyRing | undefined;
  const requestKey = (): LoadedKeyRing => opts.requestKey?.() ?? (ownRing ??= randomRing());
  const counter = new SealCounter(stateSealCounterStore(store));
  let ownBlock: SealBlock | undefined;
  const takeSeal = async (): Promise<SealBlock> => {
    if (opts.takeSeals !== undefined) return opts.takeSeals(1);
    const key = requestKey().active;
    if (ownBlock === undefined || ownBlock.remaining < 1 || ownBlock.keyId !== key.id || ownBlock.checkValue !== key.checkValue) {
      ownBlock = await counter.reserve(key, SEAL_BLOCK);
    }
    return ownBlock.split(1);
  };
  /** The result sealed for its operation, or null when it isn't kept (too large, no JSON form, no seal). */
  const sealResult = async (opKey: string, argHash: KeyedDigest, result: CallToolResult): Promise<SealedBlob | null> => {
    const json = keptJson(result);
    if (json === null) return null;
    try {
      const block = await takeSeal();
      return seal(requestKey(), utf8(json), sealAd('result', opKey, argHash), block);
    } catch {
      return null;
    }
  };
  /**
   * A kept result, or undefined when none is kept or its seal doesn't open. Its `_meta` is filtered at delivery
   * (21A-24a; contracts draft 3.7): a result kept before Phase 21 was kept as the tool answered it.
   */
  const openResult = (opKey: string, op: OperationRecord): CallToolResult | undefined => {
    if (op.result === null) return undefined;
    try {
      const plain = open(requestKey(), op.result, sealAd('result', opKey, op.argHash));
      return filterResultMeta(JSON.parse(Buffer.from(plain).toString('utf8')) as CallToolResult);
    } catch {
      return undefined;
    }
  };

  // Evidence (19-05): pseudonyms under the principal key, the decided role, the call's declared facts
  // (once per call, never under 'minimal'), and under 'raw' the arguments on `authorized` records.
  let ownPrincipalRing: LoadedKeyRing | undefined;
  const principalRing = (): LoadedKeyRing => opts.principalKey?.() ?? (ownPrincipalRing ??= ephemeralKeyRing());
  const profile = opts.evidence?.profile ?? 'facts';
  const factsOf = (ring: LoadedKeyRing, call: StagedCall): Facts | null =>
    opts.evidence === undefined || profile === 'minimal' ? null : onceFor(call.memo, ring, 'facts', () => opts.evidence!.facts(call));
  /** Under `raw`, a fresh copy of the call's canonical arguments for its `authorized` record. */
  const argsOf = (call: StagedCall): { readonly args?: unknown } =>
    profile === 'raw' ? { args: JSON.parse(call.canonicalArgs) as unknown } : {};
  /**
   * A live call's `meta` for its `authorized` record (contracts draft 3.5), from the gate's judgement of its `_meta`:
   * none when the request had none, or under `minimal`, which drops it; `values` and `redacted` only under `raw`.
   */
  const metaOf = (ring: LoadedKeyRing, judged: MetaJudgement | undefined): { readonly meta?: BuiltMetaEvidence } =>
    judged === undefined || profile === 'minimal' ? {} : { meta: metaEvidenceOf(judged, ring, profile === 'raw') };

  const evidence = (
    ring: LoadedKeyRing,
    input: {
      readonly phase: CallerEvidencePhase;
      readonly decisionId: string;
      readonly principal: Principal;
      readonly role: string | null | undefined;
      readonly tool: string;
      readonly argHash: KeyedDigest | null;
      readonly outcome: Outcome;
      /** The first rule fired; none for a call of a tool with no rule (19-05). */
      readonly rule?: string;
      readonly planId: string | null;
      readonly now: number;
      readonly facts?: Facts | null;
      /** Rules fired after `rule`. */
      readonly also?: readonly string[];
      readonly args?: unknown;
      readonly holdId?: string;
      readonly approval?: ApprovalEvidence;
      /** On a call's `authorized` record: stage 7's scores (contracts draft §5.2). */
      readonly scores?: Readonly<Record<string, number>> | undefined;
      /** On a `completed` record: the tool's own result was an error (contracts draft §5.4). */
      readonly toolError?: boolean;
      /** A watch call's `authorized` record (contracts draft 2.2): what enforce would have done, and the fields that say how it was cut. */
      readonly wouldBe?: CallerEvidenceRecord['wouldBe'];
      readonly cumulativeSkipped?: CallerEvidenceRecord['cumulativeSkipped'];
      readonly cut?: readonly string[];
      /** A live call's `authorized` record only (contracts draft 3.5): its `meta`; an omission adds `'meta'` to `cut`. */
      readonly meta?: BuiltMetaEvidence;
    },
  ): EvidenceRecord => {
    const cut = input.meta?.omitted === true ? mergedCut(input.cut, 'meta') : input.cut;
    return buildCallerEvidence({
      ts: input.now,
      phase: input.phase,
      decisionId: input.decisionId,
      principalKey: principalDigest(principalRing(), input.principal),
      role: input.role ?? null,
      ...toolRefOf(ring, input.tool),
      argHash: input.argHash,
      ...(input.args === undefined ? {} : { args: input.args }),
      outcome: input.outcome,
      rulesFired: input.rule === undefined ? [] : [input.rule, ...(input.also ?? [])],
      ...(input.scores === undefined ? {} : { scores: input.scores }),
      planId: input.planId,
      holdId: input.holdId ?? null,
      policyHash: policy,
      facts: input.facts ?? null,
      ...(input.approval === undefined ? {} : { approval: input.approval }),
      ...(input.toolError === true ? { toolError: true as const } : {}),
      ...(input.meta === undefined ? {} : { meta: input.meta.meta }),
      ...(input.wouldBe === undefined ? {} : { wouldBe: input.wouldBe }),
      ...(input.cumulativeSkipped === undefined ? {} : { cumulativeSkipped: input.cumulativeSkipped }),
      ...(cut === undefined ? {} : { cut }),
    });
  };

  /**
   * A call's own `authorized` record, fitted to the record limit by steps 1 to 5 (contracts draft §5.3): it loses
   * only `meta` details and `scores`, never its arguments or its rule. Still too large, it is the store that refuses
   * it (`record_too_large`), so the call doesn't run.
   */
  const fitted = (record: EvidenceRecord, kind: 'enforce' | 'denied' = 'enforce'): EvidenceRecord =>
    fitRecord(store, record as CallerEvidenceRecord, kind).record;

  // ─── Usage (before stage 6) ──────────────────────────────────────────────────

  /**
   * `alone` (a watch copy, 21A-17b; contracts draft 2.5): nothing is read or kept for the call but its keyed target
   * hashes. Every stored usage is taken as zero, so the cumulative window is 0, a rolling cap is judged on this call's
   * measure alone, and no snapshot is made to reserve against.
   */
  const usageOf = async (call: StagedCall, alone: boolean): Promise<UsageRead> => {
    const rule = ruleOf(call.tool);
    if (rule === undefined) return { ok: true, view: {}, snapshot: undefined, capsHaveRoom: true };
    // Refused at stage 5 with the generic refusal, before any usage is read.
    if (!isMeasure(call.measure)) return { ok: false, rule: 'measure.invalid' };
    const ring = opts.contentKey();
    // Each keyed digest once per call, whatever the attempt (P1-3).
    const keyed = (name: string, label: string, value: unknown): KeyedDigest =>
      onceFor(call.memo, ring, name, () => digest(ring, label, value));
    let targets: readonly string[] | undefined;
    if (rule.target !== undefined) {
      const found = targetOfCall(rule.target, call.args);
      if (!found.ok) return { ok: false, rule: `target.${found.reason}` };
      targets = [...new Set(found.keys)];
    }
    // FU-11: a hold's run leaves its own earlier executions out of the cumulative windows its
    // rules re-check, for the part of their charge still inside the window.
    const own = call.ownOperations === undefined || alone ? undefined : new Map<string, number>();
    for (const opKey of alone ? [] : (call.ownOperations ?? [])) {
      const op = (await store.get<OperationRecord>(opKey, { fresh: true }))?.value;
      if (op === undefined || op.status === 'released' || op.status === 'failed') continue;
      for (const charge of windowChargesOf(op.charges.windows)) {
        if (!charge.key.startsWith('usage/')) continue;
        const live = sumWindow({ v: 1, buckets: [[charge.start, charge.calls, charge.measure]] }, call.now, charge.windowSeconds);
        own!.set(charge.key, (own!.get(charge.key) ?? 0) + live.measure);
      }
    }
    const windows: { key: string; windowSeconds: number; version: number; record: WindowRecord }[] = [];
    // Q5 (a), 19-15: after a content-key switch, the windows the switch carried under a retired key count too,
    // until they end. Charges go to the active key's window only; an old one only ever shrinks, so it needs no expect.
    const carried = alone || ring.retired.length === 0 ? undefined : carriedIds((await store.get(CARRIED_KEY))?.value);
    const olderKeys = (prefix: string, label: string, value: unknown): string[] => {
      if (carried === undefined || carried.size === 0) return [];
      const keys: string[] = [];
      for (const retired of ring.retired) {
        const key = `${prefix}${digest(retiredRing(ring, retired.id)!, label, value)}`;
        if (carried.has(key)) keys.push(key);
      }
      return keys;
    };
    const older = async (keys: readonly string[], windowSeconds: number): Promise<{ calls: number; measure: number }> => {
      let calls = 0;
      let measure = 0;
      for (const key of keys) {
        const got = await store.get<WindowRecord>(key, { fresh: true });
        if (got === undefined) continue;
        const sum = sumWindow(got.value, call.now, windowSeconds);
        calls += sum.calls;
        measure += Math.max(0, sum.measure - (own?.get(key) ?? 0));
      }
      return { calls, measure };
    };
    const read = async (key: string, windowSeconds: number, old: readonly string[] = []): Promise<number> => {
      if (alone) return 0;
      const got = await store.get<WindowRecord>(key, { fresh: true });
      const record = got?.value ?? EMPTY_WINDOW;
      windows.push({ key, windowSeconds, version: got?.version ?? 0, record });
      const used = sumWindow(record, call.now, windowSeconds).measure;
      const mine = own === undefined ? used : Math.max(0, used - (own.get(key) ?? 0));
      return mine + (await older(old, windowSeconds)).measure;
    };

    // The cumulative window behind the approval threshold.
    let view: UsageView = {};
    const hold = rule.hold;
    const tracked = hold?.approvalThreshold !== undefined ? hold.windowSeconds : undefined;
    const person = call.principal.userKey;
    if (targets !== undefined) {
      const entries: { hash: KeyedDigest; usedInWindow: number }[] = [];
      for (const target of targets) {
        const used =
          tracked === undefined
            ? 0
            : await read(
                `usage/${keyed(`usage\n${target}`, USAGE_LABEL, [person, call.tool, target])}`,
                tracked,
                olderKeys('usage/', USAGE_LABEL, [person, call.tool, target]),
              );
        entries.push({ hash: keyed(`target\n${target}`, TARGET_LABEL, [call.tool, target]), usedInWindow: used });
      }
      view = { target: entries };
    } else if (tracked !== undefined) {
      view = {
        usedInWindow: await read(`usage/${keyed('usage', USAGE_LABEL, [person, call.tool, null])}`, tracked, olderKeys('usage/', USAGE_LABEL, [person, call.tool, null])),
      };
    }

    // The per-person rolling caps.
    let capsHaveRoom = true;
    for (const cap of rollingCapsFor(rulebook, call.tool, call.role)) {
      if (alone) {
        if (!capHasRoom(cap, { calls: 0, measure: 0 }, call.measure)) capsHaveRoom = false;
        continue;
      }
      const key = `rolling/${keyed(`rolling\n${cap.id}`, ROLLING_LABEL, [person, cap.id])}`;
      await read(key, cap.windowSeconds);
      const entry = windows[windows.length - 1]!;
      const now = sumWindow(entry.record, call.now, cap.windowSeconds);
      const old = await older(olderKeys('rolling/', ROLLING_LABEL, [person, cap.id]), cap.windowSeconds);
      if (!capHasRoom(cap, { calls: now.calls + old.calls, measure: now.measure + old.measure }, call.measure)) capsHaveRoom = false;
    }
    const snapshot: Snapshot | undefined = alone ? undefined : { ring, windows };
    return { ok: true, view: Object.freeze(view), snapshot, capsHaveRoom };
  };
  const usage = (call: StagedCall): Promise<UsageRead> => usageOf(call, false);

  // ─── Settling ────────────────────────────────────────────────────────────────

  /**
   * Settlements of this copy that change the same plan or window go one after another, so they never compete. A turn
   * lasts until the batch is queued, never until it is on disk: the next one reads the queued usage, and all of them
   * share the next flush.
   */
  const inTurn = createTurns();

  /**
   * One compare-and-set: change the operation record and, as `usage` says
   * for the record it read, take its usage back from the plan and every
   * window, or charge it again. The evidence record goes in the same batch.
   * Tried again until it commits ({@link attempts}). Resolves once it is on
   * disk; `onQueued` is called before that, once it is queued, and
   * `onStalled` when that takes longer than the durable wait. Only for an
   * answer without a session part: its caller isn't told of a failure.
   */
  const update = async (
    opKey: string,
    change: (record: OperationRecord) => OperationRecord | undefined,
    usage: (before: OperationRecord) => UsageChange,
    record: ((before: OperationRecord, next: OperationRecord) => EvidenceRecord) | undefined,
    now: number,
    onQueued?: () => void,
    drop?: (next: OperationRecord) => boolean,
    onStalled?: () => void,
  ): Promise<OperationRecord | undefined> => {
    // Best effort: a store failure here never loses the caller's answer.
    try {
      return (await attempts({ opKey, change, usage, record, now, onQueued, drop, onStalled }))?.next;
    } catch {
      return undefined;
    }
  };

  /** What a settlement changes ({@link update}); `extra` adds a hold's parts. */
  interface Change {
    /** Undefined for a call that reserved nothing: only its `session` part is settled. */
    readonly opKey: string | undefined;
    change(record: OperationRecord): OperationRecord | undefined;
    usage(before: OperationRecord): UsageChange;
    readonly record?: ((before: OperationRecord, next: OperationRecord) => EvidenceRecord) | undefined;
    readonly now: number;
    readonly onQueued?: (() => void) | undefined;
    /**
     * Called when a batch isn't on disk within the durable wait: whoever waits is answered now, as if the settlement
     * had not been made, and it goes on until the batch has landed or lost. Without it a timed-out wait ends the
     * settlement: an operator's action, whose operator is told and acts again.
     */
    readonly onStalled?: (() => void) | undefined;
    extra?(before: OperationRecord, next: OperationRecord): Promise<ExecutionParts | undefined>;
    readonly drop?: ((next: OperationRecord) => boolean) | undefined;
    /**
     * The session part of an answer (21C contracts §2.4). A direct call's comes with the call's `completed` record and is
     * settled even when the operation is gone or another attempt's: somebody gets the answer. A run's has no `completed`
     * (`extra` gives its record), and is left out unless `extra` stores the answer for collection.
     */
    readonly session?: { readonly names: SessionNames; readonly change: SessionChange; completed?(): EvidenceRecord } | undefined;
  }

  /** How a settlement ended, with the operation as changed once that is on disk. */
  interface Settled {
    readonly end: BatchEnd;
    readonly next?: OperationRecord | undefined;
  }

  /**
   * Tells which windows had ended when the content key changed: named under a retired key, and not on the list of what
   * the change carried (Q5 (a)). Nothing reads one again and the journal takes no write of it, so there is nothing to
   * give back or charge.
   */
  const endedBeforeKeyChange = async (charges: readonly WindowCharge[]): Promise<(key: string) => boolean> => {
    const active = opts.contentKey().active.id;
    const old = (key: string): boolean => parseKeyedDigest(key.slice(key.indexOf('/') + 1))?.keyId !== active;
    if (!charges.some((charge) => old(charge.key))) return () => false;
    const carried = carriedIds((await store.get(CARRIED_KEY))?.value);
    return (key) => old(key) && !carried.has(key);
  };

  /** One read of a person's session; a damaged one, or a journal that can't be read, fails the batch that needs it (§2.4, §6.3). */
  const readPerson = async (names: SessionNames): Promise<SessionRead | Extract<BatchEnd, { readonly conflict: string }>> => {
    try {
      const read = await readSession(store, names, { now: clock });
      if (read.kind === 'read') return read;
      tell(() => sessions?.unreadable?.({ record: read.key }));
      return { kind: 'failed', conflict: `${SESSION_DAMAGED}${read.problem}` };
    } catch (error: unknown) {
      const conflict = rejectionConflict(error);
      // A closed store at shutdown is no surprise.
      if (conflict !== 'journal_failed' && opts.closing?.() !== true) tell(() => sessions?.unreadable?.({ error }));
      return { kind: 'failed', conflict };
    }
  };
  /** Whose session, and what joins it: a call's, or a check-back's that hands out an answer. */
  type Joins = Pick<StagedCall, 'principal' | 'tool' | 'memo' | 'session'>;
  const personOf = (call: Joins): SessionNames => {
    const ring = principalRing();
    return onceFor(call.memo, ring, 'session', () => sessionNames(ring, call.principal.userKey, sessions?.olderKeyId));
  };
  const reachOf = (call: Joins): SessionChange => ({ tool: call.tool, classes: ruleOf(call.tool)?.dataClasses ?? [] });

  /** What a dispatch's batch carries of the session, and the gate time of its join: an answer an hour later joins again. */
  interface DispatchPart {
    readonly expect: Readonly<Record<string, number>>;
    readonly put: CommitBatch['put'];
    readonly at: number | undefined;
  }
  const NO_PART: DispatchPart = Object.freeze({ expect: Object.freeze({}), put: Object.freeze({}), at: undefined });

  /**
   * Before a tool runs (§2.4): it joins the person's session in the batch its dispatch waits for. `queue` builds that
   * batch and queues it, in the person's turn, and never waits for the disk. The batch expects the session's versions when
   * it writes it, or when what was read is itself only queued. A call whose session has all of it on disk already needs
   * neither: no turn, nothing expected.
   */
  const joining = async <T>(call: Joins, queue: (part: DispatchPart) => Promise<T>): Promise<T | Extract<BatchEnd, { readonly conflict: string }>> => {
    if (sessions === undefined) return queue(NO_PART);
    const change = reachOf(call);
    const seen = call.session;
    if (seen !== undefined && !seen.queued && Object.keys(joinSession(seen, change).put).length === 0) return queue({ ...NO_PART, at: seen.now });
    const names = personOf(call);
    return inTurn([names.active.key], async () => {
      const read = await readPerson(names);
      if (read.kind !== 'read') return read;
      const { put } = joinSession(read, change);
      return queue({ expect: read.queued || Object.keys(put).length > 0 ? read.versions : {}, put, at: read.now });
    });
  };

  /**
   * The same for a run on approval, whose check 7 read the session and may have taken a while (§2.4): its start batch
   * always expects what that read found, so a session that has changed since makes the run check again.
   */
  const starting = <T>(call: StagedCall, queue: (part: DispatchPart) => Promise<T>): Promise<T> => {
    if (sessions === undefined) return queue(NO_PART);
    const seen = call.session;
    if (seen === undefined) throw new Error('MCPack: internal: a run starts only with the session its checks read.');
    return inTurn([seen.names.active.key], () => queue({ expect: seen.versions, put: joinSession(seen, reachOf(call)).put, at: seen.now }));
  };

  const handOut = async (call: Joins, batch: CommitBatch): Promise<CommitResult> => {
    const sent = await joining(call, async ({ expect, put }) => {
      const { queued, durable } = commitInTwo(store, { ...batch, expect: { ...batch.expect, ...expect }, put: { ...batch.put, ...put } });
      await queued;
      return { durable };
    });
    return 'durable' in sent ? sent.durable : { ok: false, conflict: sent.conflict };
  };

  /**
   * One try, up to the batch being queued: `shares` when it changes usage or a session and doesn't hold the turn for
   * the session, plan and windows it names, else the record as changed and how the batch ends (`landed`, and `late` once
   * that wait timed out). Undefined when there is nothing to settle.
   */
  const attempt = async (
    settlement: Change,
    inItsTurn: boolean,
  ): Promise<{ readonly shares: readonly string[] } | { readonly next?: OperationRecord; readonly landed: Promise<CommitResult>; readonly late?: Promise<CommitResult> } | undefined> => {
    const { opKey, change, usage, record, now, onQueued, extra, drop, session } = settlement;
    const got = opKey === undefined ? undefined : await store.get<OperationRecord>(opKey, { fresh: true });
    const changed = got === undefined ? undefined : change(got.value);
    if (opKey === undefined || got === undefined || changed === undefined) return session?.completed === undefined ? undefined : inItsTurn ? queueSession(session) : { shares: [session.names.active.key] };
    const mode = usage(got.value);
    const { plan } = got.value.charges;
    const charged = mode === 'keep' ? [] : windowChargesOf(got.value.charges.windows);
    if ((mode !== 'keep' || session !== undefined) && !inItsTurn) {
      return { shares: [...(session === undefined ? [] : [session.names.active.key]), ...(mode === 'keep' || plan === null ? [] : [plan.key]), ...charged.map((charge) => charge.key)] };
    }
    // A kept result that would push the record past its limit isn't kept.
    const next = changed.result === null || fitsRecord(opKey, changed) ? changed : { ...changed, result: null };
    const added = extra === undefined ? undefined : await extra(got.value, next);
    if (extra !== undefined && added === undefined) return undefined;
    const expect: Record<string, number> = { ...added?.expect, [opKey]: got.version };
    // A record nothing can read again is deleted in the batch that settles it (19-15; ADR-001 §4.6).
    const put: Record<string, unknown> = { ...added?.put, [opKey]: drop?.(next) === true ? null : next };
    if (mode !== 'keep') {
      // A charge again records what happened: past the plan's limit or a cap if need be (ADR-003 §5.4).
      if (plan !== null) {
        const found = await store.get<PlanRecord>(plan.key, { fresh: true });
        const used = found?.value.used[plan.tool];
        if (found !== undefined && used !== undefined) {
          expect[plan.key] = found.version;
          const back = mode === 'release';
          put[plan.key] = {
            ...found.value,
            used: {
              ...found.value.used,
              [plan.tool]: {
                calls: back ? Math.max(0, used.calls - 1) : used.calls + 1,
                measure: back ? Math.max(0, used.measure - plan.measure) : used.measure + plan.measure,
              },
            },
          };
        }
      }
      // Only the windows the operation was charged to, in the buckets it was charged in (SP-3).
      const gone = await endedBeforeKeyChange(charged);
      for (const charge of charged) {
        if (gone(charge.key)) continue;
        const found = await store.get<WindowRecord>(charge.key, { fresh: true });
        if (found === undefined && mode === 'release') continue;
        const window = addTo(
          found?.value ?? EMPTY_WINDOW,
          charge.start,
          { calls: charge.calls, measure: charge.measure },
          now,
          charge.windowSeconds,
          mode,
        );
        if (found === undefined && window.buckets.length === 0) continue;
        expect[charge.key] = found?.version ?? 0;
        put[charge.key] = window;
      }
    }
    if (session !== undefined && (session.completed !== undefined || added?.collectable === true)) return queueSession(session, { expect, put }, next, added);
    const evidence = [...(record === undefined || !records ? [] : [record(got.value, next)]), ...(added?.evidence ?? [])];
    const batch = withRecords({ expect, put }, { evidence, events: added?.events ?? [] });
    // The answer of a call still in flight, its usage kept, changes only that call's own record, which no other
    // settlement touches: it starts no flush and rides the next one. Only a compaction by another copy, which writes
    // every record again under a new version, makes it lose there (22-15).
    const rides = onQueued !== undefined && mode === 'keep' && (got.value.status === 'reserved' || got.value.status === 'running');
    const { queued, durable, late } = commitInTwo(store, batch, undefined, rides);
    if ((await queued).ok) onQueued?.();
    return { next, landed: durable, late };
  };

  /**
   * The last step of a try with a session part, in its turn: read the person's session, merge, and queue one batch with
   * whatever else the settlement changes. It always expects what it read, whether or not it writes it, starts a flush,
   * and has no time limit from the store: its caller keeps the time ({@link answerOnDisk}).
   */
  const queueSession = async (
    { names, change, completed }: NonNullable<Change['session']>,
    rest: { readonly expect: Record<string, number>; readonly put: Record<string, unknown> } = { expect: {}, put: {} },
    next?: OperationRecord,
    added?: BatchParts,
  ): Promise<{ readonly next?: OperationRecord; readonly landed: Promise<CommitResult>; readonly late?: Promise<CommitResult> }> => {
    const read = await readPerson(names);
    if (read.kind !== 'read') return { landed: Promise.resolve({ ok: false, conflict: read.conflict }) };
    const batch = { expect: { ...rest.expect, ...read.versions }, put: { ...rest.put, ...joinSession(read, change).put } };
    const written = { evidence: [...(completed === undefined ? [] : [completed()]), ...(added?.evidence ?? [])], events: added?.events ?? [] };
    const { queued, durable, late } = commitInTwo(store, withRecords(batch, written), undefined, false, true);
    await queued;
    return { ...(next === undefined ? {} : { next }), landed: durable, late };
  };

  /**
   * A settlement that loses to another writer's batch is tried again on fresh state until it commits (contracts draft
   * 21B 3.4). It ends early only when the journal refuses it for another reason or the gate is closing: its usage then
   * stays reserved, as after a crash. A batch that lost was never written, so nothing is given back or charged twice.
   * One not on disk within the durable wait may still land, so nothing more is tried until the store says how it ended.
   */
  const attempts = (settlement: Change): Promise<Settled | undefined> => {
    const settling = tryUntilMade(settlement);
    if (settlement.onStalled !== undefined) opts.track?.(settling.then(ignore, ignore));
    return settling;
  };
  const tryUntilMade = async (settlement: Change): Promise<Settled | undefined> => {
    let shares: readonly string[] | undefined;
    let closingAttempts = 0;
    for (let lost = 0; ; ) {
      const tried = await (shares === undefined ? attempt(settlement, false) : inTurn(shares, () => attempt(settlement, true)));
      if (tried === undefined) return undefined;
      if ('shares' in tried) {
        shares = tried.shares;
        continue;
      }
      let committed = await tried.landed;
      if (!committed.ok && committed.conflict === 'durable_timeout' && settlement.onStalled !== undefined && tried.late !== undefined) {
        settlement.onStalled();
        committed = await tried.late;
      }
      const end = endOf(committed);
      if (end.kind === 'landed') return { end, next: tried.next };
      if (end.kind !== 'lost') return { end };
      if (opts.closing?.() === true && (closingAttempts += 1) >= CLOSING_ATTEMPTS) return { end };
      // Outside the turn.
      await beforeTry((lost += 1));
    }
  };

  /** What an answer adds to the session: its tool with its data classes, and what the hook found. */
  const changeOf = (call: StagedCall, { scores, unscreened }: NonNullable<Extract<Settlement, { readonly kind: 'result' }>['found']> = {}): SessionChange => ({
    ...reachOf(call),
    ...(scores === undefined ? {} : { scores }),
    ...(unscreened === undefined ? {} : { unscreened }),
  });

  /**
   * The session part an answer of the tool has, if any (21C contracts §2.4): always when the engine checks answers, else
   * only when it came more than an hour after its dispatch joined. A gate time before the dispatch's counts as late, and
   * so does a dispatch that joined nothing. MCPack's own texts never have one, a withheld answer's included.
   */
  const sessionPart = (call: StagedCall, settlement: Settlement, joinedAt: number | undefined, now: number, completed: () => EvidenceRecord): Change['session'] => {
    if (sessions === undefined || settlement.kind !== 'result' || isNoAnswer(settlement.result) || isWithheld(settlement.result)) return undefined;
    const late = joinedAt === undefined || now < joinedAt || now - joinedAt > REJOIN_AFTER_MS;
    return sessions.checksAnswers || late ? { names: personOf(call), change: changeOf(call, settlement.found), completed } : undefined;
  };

  /**
   * Nobody gets an answer before what MCPack must remember about it is on disk (21C contracts §2.4). The tool's answer once
   * `settlement` has landed; the fixed text at once when it failed, or when {@link ANSWER_WAIT_MS} are over: then it goes
   * on without the caller. `ended` settles, and never rejects, once the settlement has.
   */
  const answerOnDisk = (call: StagedCall, result: CallToolResult, settlement: Change): { readonly answer: Promise<CallToolResult>; readonly ended: Promise<unknown> } => {
    const ended = attempts({ ...settlement, onStalled: ignore }).then(
      (settled) => (settled?.end.kind === 'landed' ? 'landed' : settled?.end.conflict.startsWith(SESSION_DAMAGED) === true ? 'damaged' : 'failed'),
      () => 'failed' as const,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<'slow'>((resolve) => {
      timer = setTimeout(resolve, ANSWER_WAIT_MS, 'slow');
      timer.unref();
    });
    const answer = Promise.race([ended, slow]).then((how) => {
      clearTimeout(timer);
      if (how === 'landed') return result;
      tell(() => sessions?.withheld?.(how, call));
      return fixed(ruleOf(call.tool)?.sideEffects === 'none' ? QUOTA_TEXTS.withheldNoEffects : QUOTA_TEXTS.withheld, call.decisionId);
    });
    return { answer, ended };
  };

  /**
   * The settle function of a committed reservation (or a reconcile claim)
   * for one operation. Its settlements run one at a time, in order, so a
   * late result never reads the record before the timeout's own write.
   * `attempt` is the operation record's: 1 when no earlier attempt can have
   * been sent. `joinedAt`: when its dispatch joined the person's session.
   */
  const settler = (
    ring: LoadedKeyRing,
    call: StagedCall,
    opKey: string,
    argHash: KeyedDigest,
    planId: string | null,
    sideEffects: NormalisedToolRule['sideEffects'],
    attempt: number,
    joinedAt?: number,
  ): Reserved['settle'] => {
    const note =
      (phase: CallerEvidencePhase, outcome: Outcome, rule: string, now: number, also?: readonly string[], toolError = false, scores?: Readonly<Record<string, number>>) =>
      (): EvidenceRecord =>
        evidence(ring, {
          phase, decisionId: call.decisionId, principal: call.principal, role: call.role, tool: call.tool, argHash, outcome, rule, planId, now,
          facts: factsOf(ring, call),
          scores,
          ...(also === undefined ? {} : { also }),
          ...(toolError ? { toolError } : {}),
        });
    // By origin (contracts draft §5.4): the tool's own error answer, never a failure MCPack made itself.
    const toolErrorOf = (result: CallToolResult): boolean => result.isError === true && !isNoAnswer(result);
    // Only an operation ID MCPack set can be asked again, so only then is a result kept (D-18-44).
    const keeps = call.operationId !== call.decisionId;
    /**
     * 19-15 (CTO decision; ADR-001 §4.6 "committed and reconciled op: records
     * are pruned"): an operation named by its decision ID that settles as
     * completed or failed is deleted in its settlement's batch. No request can
     * name it again (only MCPack sets an operation ID, D-18-44), and nothing
     * reads a settled record. Uncertain and reserved records stay (TM-16), so
     * do released ones, MCPack-named ones (for their retention) and a hold's
     * executions (`keepUntil: null`).
     */
    const settledAway = (next: OperationRecord): boolean =>
      !keeps && next.keepUntil !== null && (next.status === 'completed' || next.status === 'failed');
    const kept = (result: CallToolResult): Promise<SealedBlob | null> =>
      keeps ? sealResult(opKey, argHash, result) : Promise.resolve(null);
    const mine = (op: OperationRecord): boolean => op.decisionId === call.decisionId;

    /**
     * Answers with its return value, or earlier through `answer`: once a batch the caller needn't wait for is queued, or
     * when a batch isn't on disk within the durable wait. The settlement then goes on without the caller.
     */
    const settleOne = async (settlement: Settlement, answer: (result: CallToolResult | undefined) => void): Promise<CallToolResult | undefined> => {
      const now = clock();
      const settled = now + OPERATION_RETENTION_MS;
      if (settlement.kind === 'late') {
        // A result after the timeout: the operation completed. It stays
        // reserved; after an operator release it is charged again, and the
        // evidence says the release was contradicted (ADR-003 decision 15).
        const result = await kept(settlement.result);
        await update(
          opKey,
          (op) => (mine(op) && LATE_SETTLES.has(op.status) ? { ...op, status: 'completed', result, keepUntil: settled } : undefined),
          (op) => (op.status === 'released' ? 'charge' : 'keep'),
          (before) =>
            note('completed', 'allow', 'quota.completed_late', now, before.status === 'released' ? ['settlement.contradicted'] : undefined, toolErrorOf(settlement.result))(),
          now,
          () => answer(undefined),
          settledAway,
          () => answer(undefined),
        );
        return undefined;
      }
      // MCPack's own abort failure (20-FIX-2: the caller cancelled) is no answer from the tool: it settles below as a
      // dispatch that failed without an answer, never as the tool's result.
      if (settlement.kind === 'result' && !isNoAnswer(settlement.result)) {
        const failed = sideEffects === 'none' && settlement.result.isError === true;
        const result = await kept(settlement.result);
        const change = (op: OperationRecord): OperationRecord | undefined => (mine(op) ? { ...op, status: failed ? 'failed' : 'completed', result, keepUntil: settled } : undefined);
        const usage = (): UsageChange => (failed ? 'release' : 'keep');
        const { found } = settlement;
        const completed = note(
          'completed', failed ? 'deny' : 'allow', failed ? 'quota.failed' : 'quota.completed', now, found?.rules, toolErrorOf(settlement.result), highestScores(found?.scores),
        );
        const session = sessionPart(call, settlement, joinedAt, now, () => fitted(completed(), 'denied'));
        if (session !== undefined) {
          const waiting = answerOnDisk(call, settlement.result, { opKey, change, usage, now, drop: settledAway, session });
          answer(await waiting.answer);
          await waiting.ended;
          return undefined;
        }
        await update(
          opKey,
          change,
          usage,
          completed,
          now,
          () => answer(settlement.result),
          settledAway,
          () => answer(settlement.result),
        );
        return settlement.result;
      }
      // No answer in time, a thrown error, or MCPack's own abort failure.
      const unanswered = settlement.kind === 'result' ? settlement.result : undefined;
      const reason = unanswered === undefined ? undefined : isNotSent(unanswered);
      const status = unanswered === undefined ? undefined : httpStatusOf(unanswered);
      const unsent = reason === undefined ? undefined : ['call.not_sent'];
      const rule = settlement.kind === 'timeout' ? 'timeout' : 'error';
      // Never sent, and no earlier attempt was (21B draft 3.4): it can't have run, whatever the tool's side effects.
      const neverSent = reason !== undefined && attempt === 1;
      if (neverSent || sideEffects === 'none') {
        const cause = neverSent ? 'not_sent' : rule;
        // The usage is given back only by that commit, so only once it is on disk does the text say so.
        const text = (released: boolean): CallToolResult =>
          neverSent
            ? fixed(`Not run: ${NOT_SENT_WORDS[reason]}. Nothing was sent${released ? ', and its usage was given back' : ''}.`, call.decisionId)
            : fixed(status === undefined ? QUOTA_TEXTS.failed : `Failed: ${httpStatusWords(status)}.`, call.decisionId);
        const released = await update(
          opKey,
          (op) => (mine(op) ? { ...op, status: 'failed', result: null, keepUntil: settled } : undefined),
          () => 'release',
          note('completed', 'deny', `quota.failed_${cause}`, now, unsent),
          now,
          undefined,
          settledAway,
          () => answer(text(false)),
        );
        return text(released !== undefined);
      }
      const unknown = fixed(
        status === undefined ? QUOTA_TEXTS.uncertain : `Outcome unknown: ${httpStatusWords(status)}. The call may have run, and its usage stays reserved.`,
        call.decisionId,
      );
      await update(
        opKey,
        (op) => (mine(op) ? { ...op, status: 'uncertain', keepUntil: now + UNCERTAIN_RETENTION_MS } : undefined),
        () => 'keep',
        note('uncertain', 'allow', `quota.uncertain_${rule}`, now, unsent),
        now,
        undefined,
        undefined,
        () => answer(unknown),
      );
      return unknown;
    };

    // settleOne never rejects (update and kept catch), so the chain never breaks.
    let queue: Promise<unknown> = Promise.resolve();
    return (settlement: Settlement): Promise<CallToolResult | undefined> =>
      new Promise((answer, fail) => {
        // The next one waits until this one has ended, not only until its caller is answered.
        queue = queue.then(() => settleOne(settlement, answer)).then(answer, fail);
      });
  };

  // ─── A call with nothing to reserve (board Q2 (a); 19-05) ────────────────────

  /**
   * A call of a tool without a rulebook entry, and without an operation ID
   * MCPack set: nothing to reserve and no handler timeout, but its
   * `authorized` record is durable before it runs, and a `completed` record
   * follows its answer without waiting for the disk (`durable: false`). A
   * record the store refuses refuses the call. A dispatch that throws still
   * gets its `completed` record, then rejects the call as before. With
   * sessions in use its batch also carries the join; one that loses to another
   * change of the session is joined again, without judging the call again.
   */
  const authorizeUnreserved = async (call: StagedCall): Promise<ReserveOutcome> => {
    const ring = opts.contentKey();
    const argHash = argHashOf(ring, call);
    // A watch call (21A-17a; contracts draft 2.2): what enforce would have done rides on its `authorized` record, the
    // rules that decided it first; the record is fitted by steps 1 to 7, so its core always fits. A strict-parse
    // failure has no facts to give.
    const watch = call.watch;
    const wouldRules = watch?.rulesFired ?? [];
    // The plan the call presented and would have used, as an enforce copy's records name it (board decision 5,
    // 2026-12-19): the one stage 6 found usable, set on the call once the plan check and the rolling caps passed. A
    // tool without a rulebook entry never has one, so an enforce call on this path still names none.
    const planId = call.plan?.id ?? null;
    const record = (phase: 'authorized' | 'completed', now: number, args: { readonly args?: unknown; readonly toolError?: boolean; readonly rule?: string; readonly also?: readonly string[] | undefined; readonly scores?: Readonly<Record<string, number>> | undefined }): EvidenceRecord =>
      evidence(ring, {
        phase, decisionId: call.decisionId, principal: call.principal, role: call.role, tool: call.tool, argHash,
        outcome: 'allow', planId, now, facts: watch?.wouldBe?.stage === 'arguments' ? null : factsOf(ring, call), ...args,
        // Stage 7's scores belong to the call's `authorized` record; its `completed` has the answer's own.
        ...(phase === 'authorized'
          ? {
              scores: call.scores,
              ...(wouldRules.length === 0 ? {} : { rule: wouldRules[0]!, also: wouldRules.slice(1) }),
              ...(watch?.wouldBe === undefined ? {} : { wouldBe: watch.wouldBe }),
              ...(watch?.cumulativeSkipped === undefined ? {} : { cumulativeSkipped: watch.cumulativeSkipped }),
              ...(watch?.rulesCapped === true ? { cut: ['rulesFired'] } : {}),
              // What the gate forwarded of the caller's `_meta` (in watch, with what enforce would have dropped).
              ...metaOf(ring, call.meta),
            }
          : {}),
      });
    const authorized = fitted(record('authorized', call.now, argsOf(call)), watch === undefined ? 'enforce' : 'denied');
    let joinedAt: number | undefined;
    for (let lost = 0; ; ) {
      const sent = await joining(call, async ({ expect, put, at }) => {
        const { queued, durable } = commitInTwo(store, withRecords({ expect, put }, { evidence: [authorized] }));
        await queued;
        return { at, durable };
      });
      const end = 'durable' in sent ? endOf(await sent.durable) : sent;
      if (end.kind === 'landed') {
        joinedAt = 'at' in sent ? sent.at : undefined;
        break;
      }
      if (end.kind !== 'lost') return { kind: 'refused', rule: callCommitRule(end.conflict) };
      if ((lost += 1) >= MAX_RESERVE_ATTEMPTS) return { kind: 'refused', rule: 'quota.contention' };
      await beforeTry(lost);
    }
    return {
      kind: 'reserved',
      timeoutMs: undefined,
      settle: async (settlement) => {
        // The tool's own error answer sets the flag; a thrown dispatch has no answer (§5.4).
        const toolError = settlement.kind === 'result' && settlement.result.isError === true && !isNoAnswer(settlement.result);
        const unsent = settlement.kind === 'result' && isNotSent(settlement.result) !== undefined;
        const now = clock();
        // The settlement has no rule of its own on this path, so the hook's first one leads.
        const [first, ...also] = (settlement.kind === 'result' ? settlement.found?.rules : undefined) ?? [];
        const completed = record('completed', now, {
          ...(toolError ? { toolError } : {}),
          ...(unsent ? { rule: 'call.not_sent' } : first === undefined ? {} : { rule: first, also }),
          ...(settlement.kind === 'result' ? { scores: highestScores(settlement.found?.scores) } : {}),
        });
        const session = sessionPart(call, settlement, joinedAt, now, () => fitted(completed, 'denied'));
        if (session !== undefined && settlement.kind === 'result') {
          return answerOnDisk(call, settlement.result, { opKey: undefined, change: () => undefined, usage: () => 'keep', now, session }).answer;
        }
        await store.commit(withRecords({ put: {} }, { evidence: [completed] }), { durable: false }).catch(() => undefined);
        if (settlement.kind === 'error') throw settlement.error;
        // No handler timeout, so no 'timeout' and no 'late' settlement.
        return settlement.kind === 'timeout' ? undefined : settlement.result;
      },
    };
  };

  /**
   * A watch copy's `'record'` prediction (21A-17b; contracts draft 5.3): whether the `authorized` record enforce would write
   * for this call fits, built from enforce's own fields (its rule, `quota.reserved` for a rulebook tool, and the plan it
   * names; its arguments, facts and scores) and none of watch's, then fitted by steps 1 to 5.
   */
  const enforceRecordFits = (call: StagedCall): boolean => {
    if (!records) return true;
    const ring = opts.contentKey();
    const record = evidence(ring, {
      phase: 'authorized', decisionId: call.decisionId, principal: call.principal, role: call.role, tool: call.tool,
      argHash: argHashOf(ring, call), outcome: 'allow',
      ...(ruleOf(call.tool) === undefined ? {} : { rule: 'quota.reserved' }),
      planId: call.plan?.id ?? null, now: call.now, facts: factsOf(ring, call), scores: call.scores, ...argsOf(call),
      // Its `meta` as enforce judges the keys: enforce's forwarded set and count, and no `wouldDrop`.
      ...metaOf(ring, call.meta === undefined ? undefined : enforceView(call.meta)),
    });
    return fitRecord(store, record as CallerEvidenceRecord, 'enforce').fits;
  };

  // ─── Stage 9 ─────────────────────────────────────────────────────────────────

  /**
   * A direct call's reservation, or a retry's claim, landed after its durable wait timed out (D-19-11): the call was
   * refused and never dispatched, but what the operation reserved stays charged, as uncertain, for an operator to
   * release (TM-16) or, for a tool safe to run twice, another retry.
   */
  const landedLate = (ring: LoadedKeyRing, call: StagedCall, opKey: string, argHash: KeyedDigest, planId: string | null): void => {
    const now = clock();
    void update(
      opKey,
      (op) =>
        op.decisionId === call.decisionId && (op.status === 'reserved' || op.status === 'running')
          ? { ...op, status: 'uncertain', keepUntil: now + UNCERTAIN_RETENTION_MS }
          : undefined,
      () => 'keep',
      () =>
        evidence(ring, {
          phase: 'uncertain', decisionId: call.decisionId, principal: call.principal, role: call.role, tool: call.tool, argHash,
          outcome: 'allow', rule: D9_RULES['durable_timeout']!, planId, now, facts: factsOf(ring, call),
        }),
      now,
      undefined,
      undefined,
      ignore,
    );
  };

  /**
   * Stage 9. `queuedOnly` (the pipeline's hook, D-19-09): answer once the batch
   * is queued, with the reservation's `durable` promise for stage 9 to wait on
   * outside the person's turn. Otherwise (an approved hold's run) answer once
   * it is on disk.
   */
  const reserve = async (call: StagedCall, raw?: unknown, run?: RunReservation, queuedOnly = false): Promise<ReserveOutcome> => {
    const rule = ruleOf(call.tool);
    // A tool without a rulebook entry has nothing to reserve and no handler
    // timeout; only an operation ID MCPack set is recorded, for reconcile.
    // Its `authorized` record is still durable before it runs (board Q2 (a)),
    // unless the deployment keeps no evidence (D-19-04): then it just runs.
    if (rule === undefined && call.operationId === call.decisionId) return records ? authorizeUnreserved(call) : true;
    if (!isMeasure(call.measure)) return { kind: 'refused', rule: 'measure.invalid' };
    const snapshot = raw as Snapshot | undefined;
    const ring = snapshot?.ring ?? opts.contentKey();
    // Two hashes, named apart (contracts draft §5.1): the operation's argument hash, which the operation record
    // stores, the reconcile compares and the sealed result binds, and the one a run's `authorized` record carries
    // (the hold's content hash, as every record of a held call does).
    const argHash = argHashOf(ring, call);
    const evidenceArgHash = run === undefined ? argHash : fittingArgHash(ring, run.contentHash, DEFAULT_HASH_ALG);
    const opKey = callOpKeyOf(ring, call);
    const expect: Record<string, number> = { [opKey]: 0 };
    const put: Record<string, unknown> = {};
    let notAfter: number | undefined;
    let planCharge: OperationRecord['charges']['plan'] = null;

    // The plan's usage.
    if (call.plan !== undefined && call.planHandle !== undefined) {
      const planKey = planKeyOf(ring, call.planHandle, call.memo);
      const found = await store.get<PlanRecord>(planKey, { fresh: true });
      const plan = found?.value;
      const limit = plan?.limits[call.tool];
      const used = plan?.used[call.tool];
      if (
        found === undefined || plan === undefined || limit === undefined || used === undefined ||
        plan.id !== call.plan.id || plan.status !== 'approved' ||
        used.calls + 1 > limit.calls || used.measure + call.measure > limit.measure
      ) {
        // Changed since stage 6: run the plan checks again on fresh state.
        return { kind: 'retry' };
      }
      expect[planKey] = found.version;
      put[planKey] = { ...plan, used: { ...plan.used, [call.tool]: { calls: used.calls + 1, measure: used.measure + call.measure } } };
      notAfter = plan.expiresAt;
      planCharge = { key: planKey, tool: call.tool, measure: call.measure };
    }

    // Every window the call touches, under the versions stage 7 decided on.
    const windows: WindowCharge[] = [];
    for (const entry of snapshot?.windows ?? []) {
      const start = bucketOf(call.now, entry.windowSeconds);
      expect[entry.key] = entry.version;
      put[entry.key] = addTo(entry.record, start, { calls: 1, measure: call.measure }, call.now, entry.windowSeconds, 'charge');
      windows.push({ key: entry.key, start, windowSeconds: entry.windowSeconds, calls: 1, measure: call.measure });
    }

    const op: OperationRecord = {
      v: 1,
      status: 'reserved',
      tool: call.tool,
      argHash,
      decisionId: call.decisionId,
      planId: call.plan?.id ?? null,
      policyHash: policy,
      attempt: 1,
      notAfter: notAfter ?? null,
      reservedAt: call.now,
      // A hold's execution lives as long as its hold (18-12); a direct call by retention.
      keepUntil: run === undefined ? call.now + UNCERTAIN_RETENTION_MS : null,
      charges: { plan: planCharge, windows: groupWindowCharges(windows) },
      result: null,
    };
    put[opKey] = op;
    // Once per call, whatever the attempt (P1-7); keyed by the plan it names.
    const authorizedOf = (): EvidenceRecord =>
      run === undefined
        ? onceFor(call.memo, ring, `authorized\n${op.planId}\n${JSON.stringify(call.scores ?? null)}`, () =>
            fitted(evidence(ring, {
              phase: 'authorized',
              decisionId: call.decisionId,
              principal: call.principal,
              role: call.role,
              tool: call.tool,
              argHash,
              outcome: 'allow',
              rule: 'quota.reserved',
              planId: op.planId,
              now: call.now,
              facts: factsOf(ring, call),
              scores: call.scores,
              ...argsOf(call),
              ...metaOf(ring, call.meta),
            })),
          )
        : // A hold's run: the record names the hold and carries the approval (ADR-004 decision 12); its role is the
          // caller's stored one, never the approver's (board Q6a).
          evidence(ring, {
            phase: 'authorized',
            decisionId: call.decisionId,
            principal: call.principal,
            role: call.role,
            tool: call.tool,
            argHash: evidenceArgHash,
            outcome: 'allow',
            rule: 'hold.run',
            planId: op.planId,
            now: call.now,
            facts: factsOf(ring, call),
            ...argsOf(call),
            holdId: run.holdId,
            approval: run.approval,
          });
    // None without evidence (D-19-04).
    const authorized = records ? authorizedOf() : undefined;
    if (run !== undefined) {
      Object.assign(expect, run.parts.expect, { [opKey]: 0 });
      Object.assign(put, run.parts.put, { [opKey]: op });
      notAfter = notAfter === undefined ? run.notAfter : Math.min(notAfter, run.notAfter);
    }
    const batch: CommitBatch = notAfter === undefined ? { expect, put } : { expect, put, notAfter };
    // Durable before dispatch (ADR-003 §4): an approved hold's run waits for the disk here; the pipeline's
    // call waits outside the person's turn (D-19-09). A run's own records come first: the approval that starts it,
    // or a re-dispatch's dead_letter record, then its authorized record, in this one batch (20-08; 19-FORMAT-DRAFT §3.5).
    const queue = async (part: DispatchPart): Promise<(ReturnType<typeof commitInTwo> & { readonly at: number | undefined }) | 'ended'> => {
      // A dead letter's retention may have ended during the checks, or while the run waited for its person's turn:
      // nothing is queued, and the action reads it again. No `await` may come between this and the queueing. What is
      // left: `notAfter` doesn't hold the retention end (ADR-003 §5.10 gives it the plan's expiry alone), so a batch
      // queued before the end and appended after it (the write lock, group commit) still runs. It runs only if it is on
      // disk within `journal.durableWaitTimeoutMs` (2 s by default, at most 60 s); later, it is settled as never sent.
      // A timer enforces that wait, so the code sets no bound for a copy that is stopped or whose event loop stalls.
      if (run?.ended() === true) return 'ended';
      const two = commitInTwo(
        store,
        withRecords({ ...batch, expect: { ...expect, ...part.expect }, put: { ...put, ...part.put } }, {
          evidence: authorized === undefined ? [] : run === undefined ? [authorized] : [...run.parts.evidence, authorized],
          events: run?.parts.events ?? [],
        }),
        run === undefined ? () => landedLate(ring, call, opKey, argHash, op.planId) : undefined,
      );
      if (sessions !== undefined) await two.queued;
      return { ...two, at: part.at };
    };
    const committed = await (run === undefined ? joining(call, queue) : starting(call, queue));
    if (committed === 'ended') return { kind: 'retry' };
    if ('conflict' in committed) return reserveRefusal(committed.conflict, opKey);
    const answer = await (queuedOnly ? committed.queued : committed.durable);
    if (!answer.ok) {
      // A run's start that may still land: whoever approved it is told that it wasn't taken.
      if (run !== undefined && answer.conflict === 'durable_timeout') {
        const settled = committed.late.then((ended) => (ended.ok ? run.landedLate() : undefined)).then(ignore, ignore);
        opts.track?.(settled);
      }
      return reserveRefusal(answer.conflict, opKey);
    }
    return {
      kind: 'reserved',
      timeoutMs: rule?.handlerTimeoutMs,
      settle: settler(ring, call, opKey, argHash, op.planId, rule?.sideEffects ?? 'once', op.attempt, committed.at),
      ...(queuedOnly ? { durable: committed.durable.then((result) => landedAs(result, opKey)) } : {}),
    };
  };

  // ─── Reconcile ───────────────────────────────────────────────────────────────

  const reconcile: Quotas['hooks']['reconcile'] = async (call) => {
    const ring = opts.contentKey();
    const opKey = callOpKeyOf(ring, call);
    const argHash = argHashOf(ring, call);
    const rule = ruleOf(call.tool);
    const refused = (name: string) => ({ kind: 'refused' as const, rule: name });
    for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt += 1) {
      const found = await store.get<OperationRecord>(opKey, { fresh: true });
      if (found === undefined) return undefined;
      const op = found.value;
      if (op.tool !== call.tool || op.argHash !== argHash) return refused('quota.operation_mismatch');
      switch (op.status) {
        case 'completed':
          return { kind: 'recorded', result: openResult(opKey, op) ?? fixed(QUOTA_TEXTS.notKept, call.decisionId) };
        case 'failed':
          return { kind: 'recorded', result: openResult(opKey, op) ?? fixed(QUOTA_TEXTS.failed, call.decisionId) };
        case 'released':
          return refused('quota.operation_released');
        case 'reserved':
        case 'running':
          return refused('quota.operation_in_flight');
        default:
          break;
      }
      // Uncertain. Only a tool that is safe to run twice runs again (D-18-44);
      // any other keeps its uncertain answer and waits for the operator.
      if (rule?.sideEffects !== 'retryable') return { kind: 'recorded', result: fixed(QUOTA_TEXTS.uncertain, call.decisionId) };
      // What the first attempt ran under must still hold: the policy, then the plan.
      if (op.policyHash !== policy) return refused('quota.policy_changed');
      const expect: Record<string, number> = { [opKey]: found.version };
      const charge = op.charges.plan;
      if (charge !== null) {
        const planFound = await store.get<PlanRecord>(charge.key, { fresh: true });
        const plan = planFound?.value;
        if (
          planFound === undefined || plan === undefined || plan.id !== op.planId || plan.status !== 'approved' ||
          plan.policyHash !== policy || !plan.tools.includes(call.tool)
        ) {
          return refused('plan.not_usable');
        }
        if (call.now >= plan.expiresAt) return refused('plan.expired');
        // A plan written before 21A that the first start's pass missed (contracts draft 4, A-26).
        if (plan.v === 1) return refused('plan.legacy');
        // Nor one declared for another tool server or credential (21B draft §5.5), as stage 6 refuses it.
        if ((opts.binding?.().compare(plan.binding) ?? 'same') !== 'same') return refused('plan.upstream_changed');
        // A plan a watch copy approved is never used by an enforcing one (21A-19; contracts draft 2.3).
        if (plan.watch !== undefined) return refused('plan.watch_only');
        // The claim commits only against the plan as checked.
        expect[charge.key] = planFound.version;
      }
      // Claim it and dispatch again; nothing is reserved twice.
      const claimed: OperationRecord = {
        ...op,
        status: 'running',
        decisionId: call.decisionId,
        attempt: op.attempt + 1,
        keepUntil: call.now + UNCERTAIN_RETENTION_MS,
      };
      const authorized = onceFor(call.memo, ring, `authorized-reconcile\n${op.planId}\n${JSON.stringify(call.scores ?? null)}`, () =>
        fitted(evidence(ring, {
          phase: 'authorized',
          decisionId: call.decisionId,
          principal: call.principal,
          role: call.role,
          tool: call.tool,
          argHash,
          outcome: 'allow',
          rule: 'quota.reconcile',
          planId: op.planId,
          now: call.now,
          facts: factsOf(ring, call),
          scores: call.scores,
          ...argsOf(call),
          // A live call: it forwards the caller's `_meta` again, so its record says what (contracts draft 3.5); fitted
          // as a call's own `authorized` record is, by steps 1 to 5.
          ...metaOf(ring, call.meta),
        }), 'enforce'),
      );
      const batch: CommitBatch = { expect, put: { [opKey]: claimed } };
      const committed = await commitInTwo(store, withRecords(op.notAfter === null ? batch : { ...batch, notAfter: op.notAfter }, { evidence: [authorized] }), () =>
        landedLate(ring, call, opKey, argHash, op.planId),
      ).durable;
      if (committed.ok) {
        return {
          kind: 'reserved',
          timeoutMs: rule.handlerTimeoutMs,
          settle: settler(ring, call, opKey, argHash, op.planId, rule.sideEffects, claimed.attempt),
        };
      }
      if (committed.conflict === 'notAfter') return refused('plan.expired_at_commit');
      // The plan moved between the check and the claim: check again.
      if (charge !== null && committed.conflict === `version:${charge.key}`) continue;
      // The operation moved: another retry claimed it first.
      if (committed.conflict.startsWith('version:')) return refused('quota.operation_in_flight');
      // Anything else as a call's `authorized` commit answers it (draft 1.7 part 4, 2.7's table; 21A-fix16): a record past
      // the limit, a newer generation, D9's causes, a failed journal, a durable wait that timed out, else the store's.
      return refused(callCommitRule(committed.conflict));
    }
    return refused('quota.contention');
  };

  // ─── Operator release ────────────────────────────────────────────────────────

  const release: Quotas['release'] = async ({ principal, operationId, operator, now = clock() }) => {
    const ring = opts.contentKey();
    const opKey = opKeyOf(ring, principal, operationId);
    const done = await update(
      opKey,
      // A held call's execution (kept with its hold) is settled only by a dead-letter action (18-12).
      (op) =>
        op.status === 'uncertain' && op.keepUntil !== null ? { ...op, status: 'released', keepUntil: now + OPERATION_RETENTION_MS } : undefined,
      () => 'release',
      (_before, op) =>
        evidence(ring, {
          phase: 'completed',
          decisionId: `${op.decisionId}.release`,
          principal,
          // An operator's action: no role is kept for it (the operation record keeps none, within its R1-C-10 bound).
          role: null,
          tool: op.tool,
          argHash: op.argHash,
          outcome: 'deny',
          rule: 'quota.operator_release',
          planId: op.planId,
          now,
          // The operator's pseudonym, under the principal key like every pseudonym in evidence (19-FORMAT-DRAFT §4).
          facts: { operatorKey: digest(principalRing(), OPERATOR_LABEL, operator) },
        }),
      now,
    );
    return done !== undefined;
  };

  const settleOperation: Quotas['settleOperation'] = async ({ opKey, change, usage: change2, extra, now, throughTimeouts, session: answered }) => {
    // As `update`, best effort, but a commit the journal couldn't take is named: an operator's action is answered
    // `journal_unavailable` for it (draft 2.7's table), not retried or read as the hold having moved.
    let end: BatchEnd | undefined;
    try {
      const session = sessions === undefined || answered === undefined ? undefined : { names: personOf(answered.call), change: changeOf(answered.call, answered.found) };
      end = (await attempts({ opKey, change, usage: change2, extra, now, onStalled: throughTimeouts === true ? ignore : undefined, session }))?.end;
    } catch (error: unknown) {
      return rejectedWith(error) === 'journal_failed' ? 'unavailable' : false;
    }
    if (end?.kind === 'landed') return true;
    return end !== undefined && decisionUnavailable(end.conflict) ? 'unavailable' : false;
  };

  const sessionNow = async (call: StagedCall): Promise<SessionView | 'damaged' | undefined> => {
    const read = await readPerson(personOf(call));
    if (read.kind !== 'read') return read.conflict.startsWith(SESSION_DAMAGED) ? 'damaged' : undefined;
    // Joined again, as its settlement will be: a session that ended while the tool ran shows this call all the same.
    return sessionView(joinSession(read, reachOf(call)).record, read.now);
  };

  return {
    ...(sessions === undefined ? {} : { sessionNow, handOut }),
    hooks: Object.freeze({
      reconcile,
      usage,
      usageAlone: (call: StagedCall) => usageOf(call, true),
      predictRecord: enforceRecordFits,
      ...(sessions === undefined
        ? {}
        : {
            session: async (call: StagedCall) => {
              const read = await readPerson(personOf(call));
              return read.kind === 'read' ? { ok: true as const, read } : { ok: false as const, rule: callCommitRule(read.conflict) };
            },
          }),
      reserve: (call: StagedCall, raw?: unknown) => reserve(call, raw, undefined, true),
      // A watch copy's calls (21A-17a): every tool takes the unreserved path; none without evidence (D-19-04).
      authorize: (call: StagedCall): ReserveOutcome | Promise<ReserveOutcome> => (records ? authorizeUnreserved(call) : true),
    }),
    reserveRun: (call, snapshot, run) => reserve(call, snapshot, run),
    settleOperation,
    release,
  };
}
