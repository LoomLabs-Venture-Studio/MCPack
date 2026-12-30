/**
 * Dead letters: uncertain runs kept for an operator (ADR-003 §5.10; ADR-004
 * `DeadLetterView`, `DeadLetterAction`, `ProofVerifier`, decision 10; board
 * decision 2026-12-05; red team RT-13, RT-21, RT-22; QA NEW-M5, LOW-7).
 *
 * A call hold whose latest run's outcome is unknown is a **dead letter**: it
 * keeps its sealed request until its retention ends, and nothing ever runs it
 * again by itself. An operator lists and reads dead letters and takes one of
 * three explicit actions, each a single decision:
 *
 * - **Settle as done** (`settle_done`, an optional opaque `resultRef`): the
 *   execution becomes `settled_done` and its reservation is committed; if it
 *   is the latest, the hold becomes `completed`.
 * - **Settle as not done** (`settle_not_done`): the execution becomes
 *   `settled_not_done` and its reservation is released, into the windows it
 *   was charged to, never the current one; if it is the latest, the hold
 *   becomes `not_done`. It needs proof: a `proofRef` that the tool's
 *   {@link ProofVerifier} confirms, asked outside any write with the run's
 *   idempotency key. Without one (no verifier, `false`, a throw, no answer in
 *   5 s, or the request gone with its key), it is an **override**: only the
 *   tool's override role may make it, with a written reason of at most 500
 *   characters; else `override_required`. In proxy mode, the verifier isn't asked about a hold made for
 *   another tool server or account than today's (21D): it would look where the call never ran, find nothing and confirm.
 * - **Re-dispatch** (`redispatch`): the stored request runs once more under a
 *   new execution and the same idempotency key, through the run on approval's
 *   checks 2 to 7 (`src/approvals/run.ts`), with the earlier of the plan's
 *   expiry and the retention's end as the start batch's `notAfter`. It must name the latest execution, which
 *   must be uncertain (one that was never sent doesn't count as the latest:
 *   `decidingIndex`, 21B); at most `PERSISTED_LIMITS.attempts` executions
 *   (`attempt_limit`); not after the retention ended (`request_deleted`). A
 *   check that fails refuses the action with its reason (`ok: true`,
 *   `refusal`) and the hold stays uncertain; the earlier execution keeps its
 *   reservation until it is settled.
 *
 * **Who may see and act.** Rule AR's rules 1 to 4 (`actorRules`) with the
 * tool's dead-letter roles in place of the approver role: a verified operator
 * (a static one only with the developer approver), the caller's tenant, the
 * tool's `deadLetter.role` or `deadLetter.overrideRole` (no inheritance;
 * a tool without `deadLetter` has no operator, so its dead letters can only
 * expire), and for an action no overlap with the caller (`self_approval`).
 * Anyone else reads
 * `not_found`. Then: the current statement digest (`stale_statement`), the
 * named execution (`stale_execution` when the action may not act on it,
 * `already_decided` when it is settled or finished). The first action wins by
 * compare-and-set on the hold; the same action repeated by the same operator
 * gets the current status, except a re-dispatch whose run was never sent: it
 * starts a new run. An answer that says what another action or run did (a
 * repeat's status, `already_decided`, `stale_execution`, `attempt_limit`,
 * `request_deleted`, or a proof that can't be checked because the request is
 * gone) waits until that is on disk, for at most the durable wait, then it is
 * `journal_unavailable` (`src/approvals/on-disk.ts`); the views show the last
 * state on disk. The action carries no request: any other key, arguments
 * included, is a `TypeError`.
 *
 * **Records.** Every action, accepted or refused, writes a `dead_letter`
 * evidence record with the operator's keyed digest, role and kind, the
 * execution IDs, the statement digest, the `actionDigest` of its
 * {@link SignedAction}, and the references, override and reason. A settle
 * changes the hold, the execution's operation and its usage in one batch,
 * with a `hold.completed` event when the hold's status changes; a
 * re-dispatch's start batch carries its `dead_letter` and `authorized`
 * records and a `hold.decided` event. Accepted actions are kept on the hold's
 * action log (`hold-action/<d>`), outside the hold record, so a repeat can be
 * told from another operator's action.
 *
 * **After the retention** the sweep deletes the request (`src/holds/hold-store.ts`);
 * the view keeps the statement digest, the status and the history, and the
 * hold can still be settled (an override, for not done), never re-dispatched.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { DEFAULT_HASH_ALG } from '../crypto/digest.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { escapeForDisplay, jsonForDisplay } from '../display.js';
import type { PlanView } from '../engine/risk-engine.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { actionKeyOf, deadLetterEnded, decidingIndex, finalTimes, requestKeyOf, resultKeyOf, fittingArgHash } from '../holds/hold-store.js';
import type {
  BatchParts,
  CallHoldRecord,
  ExecutionErrorClass,
  HoldRefusal,
  HoldStore,
  ReadHold,
  StoredExecution,
  StoredRequest,
} from '../holds/hold-store.js';
import { isUsablePrincipal, principalAtEntry } from '../identity/resolver.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { planKeyOf, recordedCaller, requesterOf } from '../plans/plan-store.js';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { newDecisionId } from '../pipeline/refusals.js';
import { decisionUnavailable, refusedForGood, rejectionConflict } from '../evidence/buffer.js';
import type { RefusedForGood } from '../evidence/buffer.js';
import type { Quotas } from '../pipeline/reserve.js';
import type { NormalisedRulebook } from '../rulebook/types.js';
import { buildCallerEvidence, buildHoldEvent, takesEvidence, toolRefOf, UNCHAINED, withRecords } from '../state/records.js';
import type { ApprovalEvidence, EvidenceRecord, HoldEvent, HoldStatus, ReadOptions } from '../state/store.js';
import { callerStatusFor } from './caller-status.js';
import type { CallerStatusCheck } from './caller-status.js';
import { VIEW_READS_AGAIN, whetherOnDisk } from './on-disk.js';
import { actorRules, approverKeyOf, attestationRefusal } from './rule-ar.js';
import type { ApprovalRefusal, KnownApprovalRefusal } from './rule-ar.js';
import { finalRules, openStoredRequest } from './run.js';
import type { Runner } from './run.js';
import { actionDigestOf, holdStatement, signedAction, statementDigestOf } from './statement.js';
import type { HoldStatement, Requester } from './statement.js';

export type { ExecutionErrorClass };

/**
 * One run of a call hold as an operator sees it (ADR-004 `ExecutionRecord`):
 * the first run on approval (attempt 1) or a re-dispatch, each with its own
 * reservation. `reservedAt` is ADR-004's `chargedAt` (renamed, D-18-31).
 *
 * @since v2.0 (Phase 18)
 */
export interface ExecutionRecord {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  /** When its reservation was made: the rolling-cap windows it counts in, and the only ones a release or re-charge of it touches. */
  readonly reservedAt: number;
  /** Past this with no outcome recorded, the execution becomes `uncertain`. */
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  /** Present when the outcome is or was `uncertain`. */
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
  /** The run never left the gate, so it can't have happened: MCPack couldn't reach or verify the tool server. Proxy mode only, but for a run whose start was recorded too late. */
  readonly notSent?: true;
  /** The HTTP status the tool server answered with instead of a result; the run may have happened. HTTP upstreams only. */
  readonly httpStatus?: number;
  /**
   * An operator settled it as not done, and then its late success arrived: it
   * was charged again (`settlement.contradicted` in evidence; ADR-003 §5.4).
   */
  readonly contradicted?: true;
}

/**
 * One dead letter as an operator with the tool's dead-letter role sees it
 * (ADR-004 `DeadLetterView`): everything an external queue needs to re-run
 * it. Served only to that role, in the operator's tenant; never in events.
 *
 * Differences from ADR-004 v0 (change log, D-18-14): `holdId` and `tool` are
 * new (a view whose statement is gone still names its hold); `plan` is null
 * for a hold on a tool that needs no plan, and once the retention ended (the
 * plan's handle is kept only in the sealed request); executions carry
 * `contradicted`.
 *
 * @since v2.0 (Phase 18)
 */
export interface DeadLetterView {
  readonly holdId: string;
  readonly tool: string;
  /** Absent once the dead-letter retention has ended, when it can no longer be rebuilt; `statementDigest` is still there. */
  readonly statement?: HoldStatement;
  /** Persisted on the hold, so an action can carry it after the retention ends (QA LOW-7). */
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created: the `Requester` fields only. Absent once the retention ended. */
  readonly caller?: Requester;
  /** The caller's role as verified when the hold was created. Absent once the retention ended, or when it had none. */
  readonly role?: string;
  readonly plan: PlanView | null;
  /** The canonical request the hold runs. Absent once the retention ended. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  /** With `request`, recomputes `statement.requestDigest`. */
  readonly requestSalt?: string;
  /** With `caller`, recomputes `statement.requesterDigest`. */
  readonly requesterSalt?: string;
  readonly executions: readonly ExecutionRecord[];
  readonly deadLetterUntil: number;
  /**
   * The same on every run of the hold: `mcpack-idk2-` plus 128 random bits.
   * Never shown to the agent, in events or in evidence; only here. Absent
   * once the retention ended, with the request.
   */
  readonly idempotencyKey?: string;
}

/**
 * An operator's action on a dead letter (ADR-004 `DeadLetterAction`). Unknown
 * keys are rejected: an action never carries a request or arguments.
 *
 * @since v2.0 (Phase 18)
 */
export interface DeadLetterAction {
  readonly action: 'settle_done' | 'settle_not_done' | 'redispatch';
  /** The execution acted on; a re-dispatch must name the latest one that wasn't `notSent`, which must be `uncertain`. */
  readonly executionId: string;
  /** Must equal the hold's current statement digest. */
  readonly statementDigest: Digest;
  /** `settle_done` only: an opaque reference, for example an upstream transaction ID; `[A-Za-z0-9._:/-]`, 1 to 256 characters. Never verified. */
  readonly resultRef?: string;
  /** `settle_not_done` only: upstream proof the attempt had no effect, same format. It counts only if the tool's ProofVerifier confirms it. */
  readonly proofRef?: string;
  /** `settle_not_done` only, required for an override: at most 500 characters; recorded with invisible characters escaped. */
  readonly reason?: string;
  /** As in `ApprovalDecisionRequest`: opaque, base64url, at most 4 KiB. */
  readonly attestation?: string;
}

/** The values of {@link DeadLetterRefusal} this version answers: MCPack's own code uses this closed list. */
export type KnownDeadLetterRefusal = KnownApprovalRefusal | 'stale_execution' | 'request_deleted' | 'attempt_limit' | 'override_required';

/**
 * Why a dead-letter action was not recorded (ADR-004 `DeadLetterRefusal`). An open union: a later version may add a value.
 * A reader that meets one it doesn't know reads the hold again before deciding anything; an unknown value never means
 * that the call did not run (docs/contracts.md §6).
 *
 * @since v2.0 (Phase 18)
 */
export type DeadLetterRefusal = ApprovalRefusal | KnownDeadLetterRefusal;

/**
 * The answer to an action (ADR-004 `DeadLetterActionResponse`). `ok: true`:
 * the action was recorded; a re-dispatch reports its new execution, or
 * `refusal` when a check failed and the hold stays `uncertain`.
 *
 * @since v2.0 (Phase 18)
 */
export type DeadLetterActionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly newExecutionId?: string; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: DeadLetterRefusal };

/**
 * Optional, per tool (ADR-004 `ProofVerifier`; QA NEW-M5): confirms that an
 * operator's `proofRef` shows a run had no effect upstream, for example by
 * looking up the run's idempotency key there. Only `true` counts as proof;
 * `false`, a throw, or no answer before `signal` aborts (5 s) leaves settling
 * as not done an override. Called outside any store write. In proxy mode, never
 * called for a dead letter made for another tool server, address or credential
 * than this copy's: it would look at the wrong account. MCPack can't see a change
 * behind an own tool, a wrapped server, or the same address and credential. Then
 * the verifier is asked, may look at the new account, find nothing and confirm
 * wrongly: check the old account yourself.
 *
 * @since v2.0 (Phase 18)
 */
export type ProofVerifier = (
  input: { readonly tool: string; readonly proofRef: string; readonly idempotencyKey: string; readonly executionId: string },
  signal: AbortSignal,
) => Promise<boolean>;

/** Default time a proof verifier has to answer (ADR-004 `ProofVerifier`). */
export const PROOF_VERIFIER_TIMEOUT_MS = 5_000;
/** Dead letters per page by default, and at most. */
export const DEAD_LETTER_PAGE = 50;
export const DEAD_LETTER_PAGE_MAX = 100;
/** Compare-and-set passes of one action before it gives up, as for a decision. */
export const DEAD_LETTER_ATTEMPTS = 128;

/** The operator line of a settlement the journal refuses for what is in it. */
export function settleRefusedLine(tool: string, conflict: RefusedForGood): string {
  return `MCPack: a dead letter of ${jsonForDisplay(tool)} can't be settled: the journal refuses the record (${conflict}). Trying again doesn't help.`;
}

/** The answer when the journal can't take an action (D9, a newer generation, an unresolved commit): the hold is unchanged. */
const JOURNAL_UNAVAILABLE: DeadLetterActionResponse = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

/**
 * What the dead-letter actions are built from, once per gate.
 *
 * @since v2.0 (Phase 18)
 */
export interface DeadLetterOptions {
  readonly holds: HoldStore;
  readonly runner: Runner;
  readonly quotas: Quotas;
  /** The dead-letter and override roles are the tool's `deadLetter` (the current rulebook). */
  readonly rulebook: NormalisedRulebook | undefined;
  /** The operator's role: the deployment's role mapping; must not throw. */
  roleOf(principal: Principal): string | undefined;
  readonly resource: string;
  readonly developerApprover?: boolean | undefined;
  /** Internal, for MCPack's own tests: roles exempt from rule AR's rule 4 (no self-approval; ADR-003 §5.2). Empty by default and not configurable, so self-approval is refused in 2.0. The queue's set. */
  readonly selfApprovalRoles: ReadonlySet<string>;
  readonly callerStatus?: CallerStatusCheck | undefined;
  readonly callerStatusTimeoutMs?: number | undefined;
  /** This copy's tool servers, which a hold's binding is compared with before a verifier is asked. Required: without it one would be asked about any account. */
  binding(): UpstreamBinding;
  /** A proof verifier per tool name. */
  readonly proofVerifiers?: Readonly<Record<string, ProofVerifier>> | undefined;
  readonly proofVerifierTimeoutMs?: number | undefined;
  /** The gate clock's alarm (D-18-51; the queue's `clockRefuses`): every action is refused with `clock_unavailable` while it is true. */
  clockRefuses?(): boolean;
}

/**
 * The dead-letter half of the approval queue (ADR-004 `ApprovalQueue`).
 *
 * @since v2.0 (Phase 18)
 */
export interface DeadLetters {
  deadLetters(
    operator: Principal,
    filter?: { readonly cursor?: string; readonly limit?: number },
  ): Promise<{ readonly items: readonly DeadLetterView[]; readonly next?: string }>;
  deadLetter(operator: Principal, holdId: string): Promise<DeadLetterView | undefined>;
  act(operator: Principal, holdId: string, action: DeadLetterAction): Promise<DeadLetterActionResponse>;
}

/** One accepted action, on the hold's action log. */
interface RecordedAction {
  readonly action: DeadLetterAction['action'];
  readonly executionId: string;
  readonly newExecutionId?: string;
  readonly operatorKey: KeyedDigest;
  readonly operatorRole: string;
  readonly at: number;
}

/** A hold's action log (`hold-action/<d>`). */
interface ActionLog {
  readonly v: 1;
  readonly actions: readonly RecordedAction[];
}

/** A dead letter as read: a call hold that has been one, with its retention end. */
interface DeadHold extends ReadHold {
  readonly until: number;
}

/** An action as parsed: every field checked for its type and format. */
interface ParsedAction {
  readonly action: DeadLetterAction['action'];
  readonly executionId: string;
  readonly statementDigest: unknown;
  readonly resultRef?: string;
  readonly proofRef?: string;
  readonly reason?: unknown;
  readonly attestation?: unknown;
}

const COMMON_KEYS = ['action', 'executionId', 'statementDigest', 'attestation'] as const;
const ACTION_KEYS: Readonly<Record<DeadLetterAction['action'], ReadonlySet<string>>> = Object.freeze({
  settle_done: new Set<string>([...COMMON_KEYS, 'resultRef']),
  settle_not_done: new Set<string>([...COMMON_KEYS, 'proofRef', 'reason']),
  redispatch: new Set<string>(COMMON_KEYS),
});
/** A result or proof reference (ADR-004 `ApprovalEvidence.resultRef`): ASCII, so characters are bytes. */
const REF = new RegExp(`^[A-Za-z0-9._:/-]{1,${PERSISTED_LIMITS.resultRefBytes}}$`);
/** An execution ID as an action names it (contracts draft §5.3): 1 to 64 bytes of `[A-Za-z0-9_-]`; MCPack mints `exe_` and 22 base64url characters. */
const EXECUTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHAPE_ERROR =
  'MCPack: a dead-letter action must be { action: "settle_done" | "settle_not_done" | "redispatch", executionId, statementDigest, ' +
  'resultRef? (settle_done), proofRef? and reason? (settle_not_done), attestation? }, with nothing else.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parse an action; anything else, including a request or arguments, is a `TypeError`. */
function parseAction(raw: unknown): ParsedAction {
  if (!isRecord(raw)) throw new TypeError(SHAPE_ERROR);
  const action = raw.action;
  if (action !== 'settle_done' && action !== 'settle_not_done' && action !== 'redispatch') throw new TypeError(SHAPE_ERROR);
  const allowed = ACTION_KEYS[action];
  if (Reflect.ownKeys(raw).some((key) => typeof key !== 'string' || !allowed.has(key))) throw new TypeError(SHAPE_ERROR);
  const ref = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !REF.test(value)) throw new TypeError(SHAPE_ERROR);
    return value;
  };
  if (typeof raw.executionId !== 'string' || !EXECUTION_ID.test(raw.executionId)) throw new TypeError(SHAPE_ERROR);
  const resultRef = ref(raw.resultRef);
  const proofRef = ref(raw.proofRef);
  if (raw.reason !== undefined && typeof raw.reason !== 'string') throw new TypeError(SHAPE_ERROR);
  return {
    action,
    executionId: raw.executionId,
    statementDigest: raw.statementDigest,
    ...(resultRef === undefined ? {} : { resultRef }),
    ...(proofRef === undefined ? {} : { proofRef }),
    ...(raw.reason === undefined ? {} : { reason: raw.reason }),
    ...(raw.attestation === undefined ? {} : { attestation: raw.attestation }),
  };
}

/** An override's reason as recorded: 1 to 500 characters with something written, invisible characters escaped; else undefined. */
function overrideReason(reason: unknown): string | undefined {
  if (typeof reason !== 'string' || reason.trim() === '' || [...reason].length > PERSISTED_LIMITS.overrideReasonChars) return undefined;
  return escapeForDisplay(reason);
}

/**
 * Ask a proof verifier once, failing closed: only `true` is proof; `false`,
 * anything else, a throw or no answer in time is not. Never throws.
 *
 * @since v2.0 (Phase 18)
 */
export async function askProofVerifier(
  verifier: ProofVerifier,
  input: { readonly tool: string; readonly proofRef: string; readonly idempotencyKey: string; readonly executionId: string },
  timeoutMs: number = PROOF_VERIFIER_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const answer = Promise.resolve().then(() => verifier(Object.freeze({ ...input }), controller.signal));
    answer.catch(() => undefined);
    const result = await Promise.race([answer, timeout]);
    if (result === 'timeout') controller.abort();
    return result === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** How a view is read: the last state on disk. An action reads what this copy has queued too, because its batch follows it. */
const ON_DISK = Object.freeze({ onDisk: true });

/** The public form of a stored execution: without its operation key, flagged when a late success contradicted "not done". */
function publicExecution(execution: StoredExecution, contradicted: boolean): ExecutionRecord {
  return Object.freeze({
    id: execution.id,
    attempt: execution.attempt,
    startedAt: execution.startedAt,
    reservedAt: execution.reservedAt,
    deadline: execution.deadline,
    outcome: execution.outcome,
    ...(execution.errorClass === undefined ? {} : { errorClass: execution.errorClass }),
    ...(execution.finishedAt === undefined ? {} : { finishedAt: execution.finishedAt }),
    ...(execution.notSent === undefined ? {} : { notSent: execution.notSent }),
    ...(execution.httpStatus === undefined ? {} : { httpStatus: execution.httpStatus }),
    ...(contradicted ? { contradicted: true as const } : {}),
  });
}

const eventId = (): string => `evt_${randomBytes(16).toString('base64url')}`;

/**
 * The roles that may act on a tool's dead letters: the rulebook's
 * `deadLetter.role`, plus `deadLetter.overrideRole` when set; none for a tool
 * without `deadLetter`, whose dead letters nobody may act on (fail closed).
 * Hold-event delivery adds the same roles to a dead letter's audience (18-14).
 *
 * @since v2.0 (Phase 18)
 */
export function deadLetterRolesOf(rulebook: NormalisedRulebook | undefined, tool: string): readonly string[] {
  const rule = rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool]!.deadLetter : undefined;
  if (rule === undefined) return [];
  return rule.overrideRole === undefined ? [rule.role] : [rule.role, rule.overrideRole];
}

/**
 * Build the dead-letter actions.
 *
 * @since v2.0 (Phase 18)
 */
export function createDeadLetters(opts: DeadLetterOptions): DeadLetters {
  const { holds, runner, quotas, rulebook, resource } = opts;
  const { store } = holds;
  // A role-only deployment's store takes no evidence (D-19-04): no refusal record is built. Holds need a rulebook or a
  // risk engine, so such a deployment only ever refuses here.
  const recording = takesEvidence(store);
  const { selfApprovalRoles } = opts;
  const developerApprover = opts.developerApprover === true;

  /** A tool's `deadLetter` rule, and the roles that may act on its dead letters. */
  const deadLetterRule = (tool: string) =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool]!.deadLetter : undefined;
  const rolesOf = (tool: string): readonly string[] => deadLetterRolesOf(rulebook, tool);

  /** A call hold that is or was a dead letter, unless unknown or past its tombstone. */
  const readDeadLetter = async (holdId: string, now: number, how: Pick<ReadOptions, 'onDisk'> = {}): Promise<DeadHold | undefined> => {
    const read = await holds.read(holdId, { ...how, fresh: true });
    const until = read?.record.deadLetterUntil;
    if (read === undefined || until === undefined) return undefined;
    if (read.record.tombstoneUntil !== undefined && now >= read.record.tombstoneUntil) return undefined;
    return { ...read, until };
  };

  const readLog = async (holdKey: string, how: Pick<ReadOptions, 'onDisk'> = {}): Promise<{ readonly version: number; readonly log: ActionLog }> => {
    const found = await store.get<ActionLog>(actionKeyOf(holdKey), { ...how, fresh: true });
    return { version: found?.version ?? 0, log: found?.value ?? { v: 1, actions: [] } };
  };

  /** The stored request, when it is still there and opens. */
  const storedOf = async (holdId: string, read: ReadHold, how: Pick<ReadOptions, 'onDisk'> = {}): Promise<StoredRequest | undefined> => {
    const opened = await openStoredRequest(holds, holdId, read, how);
    return opened.kind === 'ok' ? opened.stored : undefined;
  };

  /** Rule AR's rules 1 to 4 for an operator (rule 4 only for an action). */
  const operatorRules = (ring: LoadedKeyRing, operator: Principal, role: string | undefined, record: CallHoldRecord, self: boolean) =>
    actorRules({
      ring,
      actor: operator,
      role,
      roles: rolesOf(record.tool),
      tenant: record.tenant,
      callerKeys: record.callerKeys,
      self,
      developerApprover,
      selfApprovalRoles,
      prefix: 'dead_letter',
    });

  // ─── The view ────────────────────────────────────────────────────────────────

  /** The hold's plan as an engine sees it, found by the plan handle in its sealed request. */
  const planOf = async (ring: LoadedKeyRing, stored: StoredRequest, planId: string | null): Promise<PlanView | undefined> => {
    if (stored.planHandle === null || planId === null) return undefined;
    const plan = (await store.get<PlanRecord>(planKeyOf(ring, stored.planHandle), { ...ON_DISK, fresh: true }))?.value;
    if (plan?.id !== planId) return undefined;
    return Object.freeze({ id: plan.id, tools: plan.tools, limits: plan.limits, used: plan.used, targets: plan.targets, expiresAt: plan.expiresAt });
  };

  const viewOf = async (ring: LoadedKeyRing, holdId: string, read: DeadHold): Promise<DeadLetterView> => {
    const { record } = read;
    const stored = await storedOf(holdId, read, ON_DISK);
    const plan = stored === undefined ? undefined : await planOf(ring, stored, record.planId);
    // The statement, rebuilt as the approver saw it (src/approvals/statement.ts), only when it is the persisted one.
    let statement: HoldStatement | undefined;
    if (stored !== undefined && (record.planId === null || plan !== undefined)) {
      const rebuilt = holdStatement({
        resource,
        holdId,
        hold: record,
        requestDigest: stored.requestDigest,
        requesterDigest: stored.requesterDigest,
        planScope: plan === undefined ? null : { tools: plan.tools, limits: plan.limits, targets: plan.targets, expiresAt: plan.expiresAt },
      });
      if (statementDigestOf(rebuilt) === record.statementDigest) statement = rebuilt;
    }
    const { log } = await readLog(read.key, ON_DISK);
    const notDone = new Set(log.actions.filter((a) => a.action === 'settle_not_done').map((a) => a.executionId));
    return Object.freeze({
      holdId,
      tool: record.tool,
      ...(statement === undefined ? {} : { statement }),
      statementDigest: record.statementDigest,
      status: record.status,
      ...(stored === undefined
        ? {}
        : {
            caller: requesterOf(stored.principal) as unknown as Requester,
            ...(stored.role === null ? {} : { role: stored.role }),
          }),
      plan: plan ?? null,
      ...(stored === undefined
        ? {}
        : {
            request: Object.freeze({ tool: stored.tool, args: stored.args }),
            requestSalt: stored.requestSalt,
            requesterSalt: stored.requesterSalt,
          }),
      executions: Object.freeze(record.executions.map((e) => publicExecution(e, notDone.has(e.id) && e.outcome === 'completed'))),
      deadLetterUntil: read.until,
      ...(stored === undefined ? {} : { idempotencyKey: stored.idempotencyKey }),
    });
  };

  /** The view, if the operator may see it; read again when the hold was settled between its reads: `uncertain`, but its request gone before its retention ended. */
  const viewFor = async (ring: LoadedKeyRing, operator: Principal, role: string | undefined, holdId: string, first: DeadHold | undefined, now: number): Promise<DeadLetterView | undefined> => {
    let read = first;
    for (let again = 0; ; again += 1) {
      if (read === undefined || !operatorRules(ring, operator, role, read.record, false).ok) return undefined;
      const view = await viewOf(ring, holdId, read);
      const gone = read.record.tombstoneUntil !== undefined || deadLetterEnded(read.record, holds.now());
      if (view.status !== 'uncertain' || view.request !== undefined || gone || again === VIEW_READS_AGAIN) return view;
      read = await readDeadLetter(holdId, now, ON_DISK);
    }
  };

  const deadLetter: DeadLetters['deadLetter'] = async (given, holdId) => {
    // Draft §7: only the checked copy from here on; one that fails is answered as an unusable operator.
    const operator = principalAtEntry(given, 'a caller of handle.approvals');
    if (typeof holdId !== 'string' || !isUsablePrincipal(operator)) return undefined;
    const now = holds.now();
    const ring = holds.contentKey();
    return viewFor(ring, operator, opts.roleOf(operator), holdId, await readDeadLetter(holdId, now, ON_DISK), now);
  };

  const deadLetters: DeadLetters['deadLetters'] = async (given, filter) => {
    const operator = principalAtEntry(given, 'a caller of handle.approvals');
    if (!isUsablePrincipal(operator)) return { items: [] };
    const now = holds.now();
    const ring = holds.contentKey();
    const role = opts.roleOf(operator);
    const wanted = isRecord(filter) ? filter.limit : undefined;
    const limit = typeof wanted === 'number' && Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, DEAD_LETTER_PAGE_MAX) : DEAD_LETTER_PAGE;
    const cursor = isRecord(filter) && typeof filter.cursor === 'string' ? filter.cursor : undefined;
    const items: DeadLetterView[] = [];
    let last: string | undefined;
    for await (const [key, entry] of store.scan('hold/', { ...ON_DISK, fresh: true })) {
      const position = key.slice('hold/'.length);
      if (cursor !== undefined && position <= cursor) continue;
      const record = entry.value as CallHoldRecord | PlanHoldRecord;
      // Uncertain call holds in the operator's tenant that the operator's role may act on.
      if (record.kind !== 'call' || record.status !== 'uncertain' || record.deadLetterUntil === undefined) continue;
      if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) continue;
      if (!operatorRules(ring, operator, role, record, false).ok) continue;
      if (items.length === limit) return { items, next: last! };
      let holdId: string;
      try {
        holdId = holds.holdIdOf(key, record);
      } catch {
        // Its ID is sealed under a request key this copy lacks: it can't be named here.
        continue;
      }
      const view = await viewFor(ring, operator, role, holdId, { key, version: entry.version, record, until: record.deadLetterUntil }, now);
      if (view?.status !== 'uncertain') continue;
      items.push(view);
      last = position;
    }
    return { items };
  };

  // ─── Actions ─────────────────────────────────────────────────────────────────

  type Context = {
    readonly holdId: string;
    readonly read: DeadHold | undefined;
    readonly ring: LoadedKeyRing;
    readonly operator: Principal;
    readonly role: string | undefined;
    readonly decisionId: string;
    readonly now: number;
    readonly action: ParsedAction;
  };

  /** The `dead_letter` evidence record of an action. */
  const deadLetterRecord = (ctx: Context, outcome: 'allow' | 'deny', rules: readonly string[], approval: ApprovalEvidence): EvidenceRecord => {
    const record = ctx.read?.record;
    return buildCallerEvidence({
      ts: ctx.now,
      phase: 'dead_letter',
      decisionId: ctx.decisionId,
      // The hold's caller and role as stored with it (board Q6a); for an action on no known dead letter, the operator's own pseudonym and no role.
      ...(record === undefined ? { principalKey: approval.approverKey, rulesFired: rules } : recordedCaller(holds.principalKey(), record.principalKey, rules)),
      role: record?.callerRole ?? null,
      ...(record === undefined ? { tool: '' } : toolRefOf(ctx.ring, record.tool)),
      // 19-15: a dead letter carried across a content-key switch names no argument hash in evidence (ADR-004 decision 9).
      argHash: record === undefined ? null : fittingArgHash(ctx.ring, record.contentHash, DEFAULT_HASH_ALG),
      outcome,
      planId: record?.planId ?? null,
      holdId: record === undefined ? null : ctx.holdId,
      policyHash: record?.policyHash ?? UNCHAINED,
      facts: record?.facts ?? null,
      approval,
    });
  };

  /** What a refused or accepted action records about the operator and the action. */
  const evidenceOf = (ctx: Context, extra: Partial<ApprovalEvidence> & Pick<ApprovalEvidence, 'selfApproval' | 'actionDigest'>): ApprovalEvidence => {
    const { action } = ctx;
    return {
      decision: action.action,
      executionId: action.executionId,
      ...(action.resultRef === undefined ? {} : { resultRef: action.resultRef }),
      ...(action.proofRef === undefined ? {} : { proofRef: action.proofRef }),
      approverKey: approverKeyOf(holds.principalKey(), ctx.operator),
      approverRole: ctx.role ?? '',
      approverKind: ctx.operator.kind,
      statementDigest: ctx.read?.record.statementDigest ?? UNCHAINED,
      ...extra,
    };
  };

  /**
   * A refused action: one `dead_letter` record naming the operator and the
   * rule; the hold is unchanged. Best effort, as for a refused decision; an
   * operator that is no usable principal, or a deployment without evidence
   * (D-19-04), has nothing to record. `expect`: written only while the hold is
   * at this version; true when it isn't, and nothing was written.
   */
  const recordRefusal = async (rule: string, ctx: Context, extra: Partial<ApprovalEvidence>, expect: Readonly<Record<string, number>> = {}): Promise<boolean> => {
    if (!recording || !isUsablePrincipal(ctx.operator)) return false;
    const approval = evidenceOf(ctx, { selfApproval: false, actionDigest: UNCHAINED, ...extra });
    const committed = await store.commit(withRecords({ expect, put: {} }, { evidence: [deadLetterRecord(ctx, 'deny', [rule], approval)] })).catch(() => undefined);
    return committed?.ok === false && Object.keys(expect).some((key) => committed.conflict === `version:${key}`);
  };

  const refused = async (reason: KnownDeadLetterRefusal, rule: string, ctx: Context, extra: Partial<ApprovalEvidence> = {}): Promise<DeadLetterActionResponse> => {
    await recordRefusal(rule, ctx, extra);
    return { ok: false, reason };
  };

  /**
   * A refusal found in something read after the hold (its request, its plan, the caps). Undefined when the hold moved
   * meanwhile, as when another operator's run started or ended first: the reason was that run's doing, so it is neither
   * answered nor recorded, and the action is decided again from a fresh read (RD-7).
   */
  const refusedAsRead = async (
    reason: KnownDeadLetterRefusal,
    rule: string,
    ctx: Context & { readonly read: DeadHold },
    extra: Partial<ApprovalEvidence> = {},
  ): Promise<DeadLetterActionResponse | undefined> =>
    (await recordRefusal(rule, ctx, extra, { [ctx.read.key]: ctx.read.version })) ? undefined : { ok: false, reason };

  /** The named execution's refusal, if this action may not act on it. */
  const executionRefusal = (record: CallHoldRecord, action: ParsedAction): 'stale_execution' | 'already_decided' | undefined => {
    const at = record.executions.findIndex((e) => e.id === action.executionId);
    const execution = record.executions[at];
    // Unknown, or (for a re-dispatch) not the latest: not one it may act on.
    if (execution === undefined || (action.action === 'redispatch' && at !== decidingIndex(record.executions))) return 'stale_execution';
    if (execution.outcome === 'uncertain') return undefined;
    return execution.outcome === 'running' ? 'stale_execution' : 'already_decided';
  };

  /**
   * The verifier that may be asked about a hold: its tool's, while the hold is for the tool server and account of today. For
   * another one, or when nothing says which (a hold from before bindings), there is none (21D). It is the hold's own server
   * that counts, not its plan's others: the verifier looks up this one call.
   */
  const verifierOf = ({ record }: DeadHold): ProofVerifier | undefined =>
    opts.proofVerifiers !== undefined && Object.hasOwn(opts.proofVerifiers, record.tool) && opts.binding().compare(record) === 'same' ? opts.proofVerifiers[record.tool] : undefined;

  /**
   * Whether the tool's verifier confirms the proof; false without one that may be asked (ADR-003 RD-16). Undefined when there is
   * one and it wasn't asked, because the request (its key) is gone or can't be read: that says nothing about the proof.
   */
  const verifyProof = async (holdId: string, read: DeadHold, proofRef: string, executionId: string): Promise<boolean | undefined> => {
    const tool = read.record.tool;
    const verifier = verifierOf(read);
    if (verifier === undefined) return false;
    const stored = await storedOf(holdId, read);
    // The retention may have ended during that read: nothing is asked with a key that counts as deleted.
    if (stored === undefined || deadLetterEnded(read.record, holds.now())) return undefined;
    return askProofVerifier(verifier, { tool, proofRef, idempotencyKey: stored.idempotencyKey, executionId }, opts.proofVerifierTimeoutMs);
  };

  /**
   * A settlement the journal refuses for what is in it: answered at once, since a new try gets the same answer, with one
   * operator line. No refusal says that a record is invalid, so that one is an error, as for any batch the store refuses.
   */
  const cantSettle = async (ctx: Context & { readonly read: DeadHold }, conflict: RefusedForGood): Promise<DeadLetterActionResponse> => {
    console.warn(settleRefusedLine(ctx.read.record.tool, conflict));
    if (conflict === 'record_invalid') throw new Error('MCPack: the action could not be recorded: the state store refused it.');
    return refused('record_too_large', 'record_too_large', ctx);
  };

  /**
   * Settle one execution: the hold, the execution's operation and its usage,
   * the action log and the records, in one compare-and-set batch. Undefined
   * when the hold or the operation moved meanwhile: act again from a fresh read.
   */
  const settle = async (
    ctx: Context & { readonly read: DeadHold },
    log: { readonly version: number; readonly log: ActionLog },
    recorded: RecordedAction,
    approval: ApprovalEvidence,
    rules: readonly string[],
  ): Promise<DeadLetterActionResponse | undefined> => {
    const { read, now } = ctx;
    const { key, version, record } = read;
    const done = ctx.action.action === 'settle_done';
    const at = record.executions.findIndex((e) => e.id === ctx.action.executionId);
    const execution = record.executions[at]!;
    const latest = at === decidingIndex(record.executions);
    let next: CallHoldRecord = {
      ...record,
      executions: record.executions.map((e, i) => (i === at ? { ...e, outcome: done ? 'settled_done' : 'settled_not_done', finishedAt: now } : e)),
    };
    const put: Record<string, unknown> = { [actionKeyOf(key)]: { v: 1, actions: [...log.log.actions, recorded] } satisfies ActionLog };
    const events: HoldEvent[] = [];
    if (latest) {
      // The hold follows its latest execution: final, its request and any kept error result deleted;
      // a check-back then gives the status.
      const status = done ? 'completed' : 'not_done';
      next = { ...next, status, ...finalTimes(record, now, holds.resultRetentionMs, holds.tombstoneMarginMs) };
      put[requestKeyOf(key)] = null;
      put[resultKeyOf(key)] = null;
      events.push(buildHoldEvent({ eventId: eventId(), type: 'hold.completed', holdId: ctx.holdId, kind: 'call', status, approverRole: record.approverRole, at: now }));
    }
    put[key] = next;
    const parts: BatchParts = {
      expect: { [key]: version, [actionKeyOf(key)]: log.version },
      put,
      evidence: [deadLetterRecord(ctx, 'allow', rules, approval)],
      events,
    };
    const op = await store.get(execution.opKey, { fresh: true });
    if (op === undefined) {
      // No operation to settle (none was kept): the hold alone.
      const committed = await store.commit(withRecords({ expect: parts.expect, put }, parts)).catch((error: unknown) => {
        if (rejectionConflict(error) === 'journal_failed') return { ok: false as const, conflict: 'journal_failed' };
        throw error;
      });
      if (committed.ok) return { ok: true, status: next.status };
      if (committed.conflict.startsWith('version:')) return undefined;
      if (decisionUnavailable(committed.conflict)) return JOURNAL_UNAVAILABLE;
      if (refusedForGood(committed.conflict)) return cantSettle(ctx, committed.conflict);
      throw new Error('MCPack: the action could not be recorded: the state store refused it.');
    }
    // An uncertain execution's operation is still reserved (they change together, and nothing but
    // this action releases a hold's operation). Done commits the reservation; not done releases it
    // into the windows it was charged to, never the current one (red team RT-13). It is tried again only while the
    // hold and its log are as this action was decided on; once either moved, the action is decided again.
    const asDecided = async (of: string, expected: number): Promise<boolean> => ((await store.get(of, { fresh: true }))?.version ?? 0) === expected;
    const ok = await quotas.settleOperation({
      opKey: execution.opKey,
      now,
      change: (o) => ({ ...o, status: done ? 'completed' : 'released' }),
      usage: () => (done ? 'keep' : 'release'),
      extra: async () => ((await asDecided(key, version)) && (await asDecided(actionKeyOf(key), log.version)) ? parts : undefined),
    });
    if (ok === 'unavailable') return JOURNAL_UNAVAILABLE;
    if (typeof ok === 'string') return cantSettle(ctx, ok);
    return ok ? { ok: true, status: next.status } : undefined;
  };

  const act: DeadLetters['act'] = async (given, holdId, raw) => {
    const operator = principalAtEntry(given, 'a caller of handle.approvals');
    const action = parseAction(raw);
    const decisionId = newDecisionId();
    // One caller-status answer per action, reused across its retries (ADR-003 §5.4).
    const status = callerStatusFor(opts.callerStatus, () => holds.now(), { timeoutMs: opts.callerStatusTimeoutMs });
    // A re-dispatch's new execution, named before its evidence is written.
    const newExecutionId = action.action === 'redispatch' ? `exe_${randomBytes(16).toString('base64url')}` : undefined;
    // The verifier's answer, once it was asked: kept across the action's retries.
    let proof: boolean | undefined;
    for (let attempt = 0; attempt < DEAD_LETTER_ATTEMPTS; attempt += 1) {
      const now = holds.now();
      const ring = holds.contentKey();
      const role = isUsablePrincipal(operator) ? opts.roleOf(operator) : undefined;
      // D-18-51: while the clock alarm is active nothing is settled or re-dispatched. Before the hold
      // is read, so the answer is the same for every hold ID.
      if (opts.clockRefuses?.() === true) {
        return refused('clock_unavailable', 'dead_letter.clock_unavailable', { holdId: String(holdId), read: undefined, ring, operator, role, decisionId, now, action });
      }
      const read = typeof holdId === 'string' ? await readDeadLetter(holdId, now) : undefined;
      const ctx: Context = { holdId: String(holdId), read, ring, operator, role, decisionId, now, action };
      if (read === undefined) return refused('not_found', 'dead_letter.unknown_hold', ctx);
      const { record } = read;
      const actor = operatorRules(ring, operator, role, record, true);
      if (!actor.ok) return refused(actor.reason, actor.rule, ctx);
      const badAttestation = attestationRefusal(action.attestation);
      if (badAttestation !== undefined) return refused(badAttestation, `dead_letter.${badAttestation}`, ctx);

      // The first action wins; the same action by the same operator gets the current status. A re-dispatch whose run was
      // never sent did nothing, so it is no repeat: the next one starts a new run (21B draft 3.4).
      const log = await readLog(read.key);
      const operatorKey = approverKeyOf(holds.principalKey(), operator);
      const repeat = log.log.actions.find(
        (a) =>
          a.action === action.action && a.executionId === action.executionId && a.operatorKey === operatorKey && a.operatorRole === actor.role &&
          !record.executions.some((e) => e.id === a.newExecutionId && e.notSent === true),
      );
      const stale = repeat === undefined ? executionRefusal(record, action) : undefined;
      const requestKey = requestKeyOf(read.key);
      // A re-dispatch runs the stored request, and a proof is checked with its key.
      const needsRequest = action.action === 'redispatch' || (action.proofRef !== undefined && proof === undefined && verifierOf(read) !== undefined);
      // Past the retention the request counts as deleted, swept or not: the hold's own record says so.
      const ended = deadLetterEnded(record, holds.now());
      const noRequest = needsRequest && (ended || (await store.get(requestKey, { fresh: true })) === undefined);
      const spent = action.action === 'redispatch' && record.executions.length >= PERSISTED_LIMITS.attempts;
      // Each of these says what an earlier action or run did, so the batches it was read from must be on disk.
      if (repeat !== undefined || stale !== undefined || spent || noRequest) {
        const said = await whetherOnDisk(store, { [read.key]: read.version, [actionKeyOf(read.key)]: log.version, ...(noRequest && !ended ? { [requestKey]: 0 } : {}) });
        if (said === 'unavailable') return JOURNAL_UNAVAILABLE;
        if (said === 'read_again') continue;
      }
      if (repeat !== undefined) {
        return { ok: true, status: record.status, ...(repeat.newExecutionId === undefined ? {} : { newExecutionId: repeat.newExecutionId }) };
      }
      if (stale !== undefined) return refused(stale, `dead_letter.${stale}`, ctx);
      if (action.statementDigest !== record.statementDigest) return refused('stale_statement', 'dead_letter.stale_statement', ctx);

      const signed = signedAction({
        resource,
        holdId: ctx.holdId,
        statementDigest: record.statementDigest,
        action: action.action,
        executionId: action.executionId,
        ...(action.resultRef === undefined ? {} : { resultRef: action.resultRef }),
        notAfter: read.until,
      });
      const base = {
        selfApproval: actor.selfApproval,
        actionDigest: actionDigestOf(signed),
        approverRole: actor.role,
        ...(action.attestation === undefined ? {} : { attestation: action.attestation as string }),
      };
      const recorded: RecordedAction = {
        action: action.action,
        executionId: action.executionId,
        ...(newExecutionId === undefined ? {} : { newExecutionId }),
        operatorKey,
        operatorRole: actor.role,
        at: now,
      };
      const settleCtx = { ...ctx, read };

      if (action.action === 'settle_done') {
        const answer = await settle(settleCtx, log, recorded, evidenceOf(ctx, base), ['dead_letter.settled_done']);
        if (answer !== undefined) return answer;
        continue;
      }

      if (action.action === 'settle_not_done') {
        // Proof counts only when the tool's verifier confirms it, asked once per action outside any write.
        if (action.proofRef !== undefined) proof ??= await verifyProof(ctx.holdId, read, action.proofRef, action.executionId);
        const proofFields = proof === undefined ? {} : { proofVerified: proof };
        let rules = ['dead_letter.settled_not_done', 'dead_letter.proof_verified'];
        let override = {};
        if (proof !== true) {
          // An override: only the tool's override role, only with a written reason.
          const reason = overrideReason(action.reason);
          if (deadLetterRule(record.tool)?.overrideRole !== actor.role || reason === undefined) {
            // A proof that couldn't be checked may be one whose request another operator's action just deleted.
            const answer = await refusedAsRead('override_required', 'dead_letter.override_required', settleCtx, proofFields);
            if (answer !== undefined) return answer;
            continue;
          }
          rules = ['dead_letter.settled_not_done', 'dead_letter.override'];
          override = { override: true, reason };
        }
        const answer = await settle(settleCtx, log, recorded, evidenceOf(ctx, { ...base, ...proofFields, ...override }), rules);
        if (answer !== undefined) return answer;
        continue;
      }

      // A re-dispatch: the stored request once more, under the run on approval's checks 2 to 7.
      if (spent) return refused('attempt_limit', 'dead_letter.attempt_limit', ctx);
      if (noRequest) {
        const answer = await refusedAsRead('request_deleted', 'dead_letter.request_deleted', settleCtx);
        if (answer !== undefined) return answer;
        continue;
      }
      const approval = evidenceOf(ctx, { ...base, newExecutionId: newExecutionId! });
      const verdict = await runner.attempt({
        holdId: ctx.holdId,
        hold: read,
        decisionId,
        approval,
        parts: {
          expect: { [actionKeyOf(read.key)]: log.version },
          put: { [actionKeyOf(read.key)]: { v: 1, actions: [...log.log.actions, recorded] } satisfies ActionLog },
          evidence: [deadLetterRecord(ctx, 'allow', ['dead_letter.redispatched'], approval)],
          events: [],
        },
        status,
        // The dead letter's own hold expiry has passed and doesn't bound it (QA LOW-7): the plan's does, and the retention's end.
        notAfter: Math.min(record.planExpiresAt ?? Number.MAX_SAFE_INTEGER, read.until),
        executionId: newExecutionId,
        lost: attempt,
      });
      switch (verdict.kind) {
        case 'retry':
          continue;
        case 'refuse': {
          // The journal couldn't take the run's reservation: the hold stays uncertain (draft 2.7), or, if the batch lands
          // late, is uncertain again once the run is settled as never sent (`src/approvals/run.ts`).
          if (verdict.reason === 'journal_unavailable') return JOURNAL_UNAVAILABLE;
          const answer = await refusedAsRead(verdict.reason, verdict.rule, settleCtx, { actionDigest: base.actionDigest });
          if (answer !== undefined) return answer;
          continue;
        }
        case 'started':
          return { ok: true, status: 'executing', newExecutionId: verdict.executionId };
        default: {
          // A check failed: recorded, nothing runs, the hold stays uncertain. Only against the hold as it was checked:
          // once it moved, what failed may be another operator's run (as in refusedAsRead).
          const why = deadLetterRecord(ctx, 'deny', finalRules(verdict), evidenceOf(ctx, base));
          const committed = await store.commit(withRecords({ expect: { [read.key]: read.version }, put: {} }, { evidence: [why] })).catch((error: unknown) => {
            if (rejectionConflict(error) === 'journal_failed') return { ok: false as const, conflict: 'journal_failed' };
            throw error;
          });
          if (!committed.ok && committed.conflict === `version:${read.key}`) continue;
          if (!committed.ok && decisionUnavailable(committed.conflict)) return JOURNAL_UNAVAILABLE;
          if (!committed.ok) throw new Error('MCPack: the action could not be recorded: the state store refused it.');
          return { ok: true, status: record.status, refusal: verdict.refusal };
        }
      }
    }
    throw new Error('MCPack: the action could not be recorded: the hold kept changing; try again.');
  };

  return Object.freeze({ deadLetters, deadLetter, act });
}
