import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { filteredResult, isNotSent, toolFailure } from './backend.js';
import { createAnswerCheck } from './engine/answer-check.js';
import type { AnswerChecker } from './engine/answer-check.js';
import { hasResponseHook } from './engine/response.js';
import type { GateHandlerContext, ToolBackend } from './backend-types.js';
import { RESERVED_TOOLS } from './contracts.js';
import type { CallToolArguments, GateMode, Principal } from './contracts.js';
import type { MCPackEngine } from './core.js';
import { isUsablePrincipal, principalAtEntry } from './identity/resolver.js';
import { isToolAllowed } from './roles.js';
import type { RoleConfig, ToolCallResult, ToolDefinition } from './types.js';
import type { StrictSchema } from './canonical.js';
import type { Digest } from './crypto/digest.js';
import type { RiskEngine, RunEngineOptions } from './engine/risk-engine.js';
import type { NormalisedRulebook } from './rulebook/types.js';
import { createPipeline, createReservationQueue, forwardingNothing, judgeCallerMeta, reservedArgumentOf } from './pipeline/stages.js';
import { metaEvidenceOf } from './meta/evidence.js';
import { relayableProgressToken } from './meta/classify.js';
import type { MetaRuleView } from './meta/classify.js';
import { createRelayHost } from './meta/relay.js';
import type { ProgressChannel, ProgressRelay } from './meta/relay.js';
import type { CallerMeta, PipelineHooks, PlanLookup, StagedCall } from './pipeline/stages.js';
import { genericRefusal, isUnavailable, newDecisionId } from './pipeline/refusals.js';
import { ephemeralKeyRing } from './keys/provider.js';
import type { LoadedKeyRing } from './keys/provider.js';
import { D9_CAUSE_RULES } from './evidence/buffer.js';
import { callFacts, DEFAULT_EVIDENCE_PROFILE, rawArgs, withEvidenceProfile } from './evidence/profile.js';
import type { EvidenceProfile } from './evidence/profile.js';
import { DECLARE_INTENT_DEFINITION } from './plans/declare.js';
import { beforeTry, D9_RULES, callArgHash, createQuotas, idempotencyKeyOf, lostToAnother } from './pipeline/reserve.js';
import type { Quotas } from './pipeline/reserve.js';
import { DEFAULT_UNUSED_BURST, everyLimit } from './plans/admission.js';
import { sweepAdmission, sweepPlans } from './plans/over-time.js';
import { createAdmissionLine } from './plans/admission-line.js';
import { createPlanStore, expirePlansAtReset, principalDigest } from './plans/plan-store.js';
import { createHoldAdmission, createHoldPrediction } from './holds/admit.js';
import { createCheckBack, toConfirm } from './holds/check-back.js';
import { createHoldStore, deadLetterRetentionMs, lowerAnswers } from './holds/hold-store.js';
import { runLegacyPass } from './holds/legacy.js';
import type { LegacyReport } from './holds/legacy.js';
import { NO_UPSTREAM_BINDING } from './manifest/fingerprint.js';
import type { UpstreamBinding } from './manifest/fingerprint.js';
import type { SweepReport } from './holds/hold-store.js';
import { canPromptHold, heldHoldOf, holdIdOfState, holdPromptResult, mintHoldPromptState, servedRevision } from './holds/mrtr.js';
import type { HoldPromptCall, ServedProtocol } from './holds/mrtr.js';
import { createApprovalQueue } from './approvals/queue.js';
import type { ApprovalQueue } from './approvals/queue.js';
import { deadLetterRolesOf } from './approvals/dead-letter.js';
import type { ProofVerifier } from './approvals/dead-letter.js';
import { createRunner } from './approvals/run.js';
import type { RunContext } from './approvals/run.js';
import type { CallerStatusCheck } from './approvals/caller-status.js';
import { DEFAULT_APPROVER_RESOURCE } from './approvals/statement.js';
import type { HoldEventDeliveryStatus } from './events/delivery.js';
import type { PlanMetrics } from './plans/plan-store.js';
import type { UnusedBurstSetting } from './plans/admission.js';
import { commitsAtReset, hasSessions, lowerSessions, sweepSessions } from './session/over-time.js';
import type { ResetGuard, UnreadableSessions } from './session/over-time.js';
import { CLOCK_TOLERANCE_MS, createGateClock, createMemoryStateStore } from './state/memory-store.js';
import type { GateClock } from './state/memory-store.js';
import { buildCallerEvidence, buildClockEvidence, carryEvidenceShape, commitDenied, mapEvidence, toolRefOf, withoutEvidence, withRecords } from './state/records.js';
import type { CommitBatch, CommitResult, GateEvidenceRecord, StateStore } from './state/store.js';
import { NO_RULEBOOK_POLICY_HASH } from './pipeline/stages.js';
import { deepFreezeOwnKeys as deepFreeze } from './plain.js';

// The gate uses the low-level `Server`, not `McpServer`: McpServer dispatches
// only tools registered with it and answers any other name with its own error
// text, which would break the opaque `Unknown tool: <name>` denial and
// call_tool parity.

// ─── Standard surface ───────────────────────────────────────────────────────────

/**
 * The `call_tool` definition (ADR-002 §1; text from the Phase 16 spike).
 * Frozen.
 *
 * @since v2.0 (Phase 17)
 */
export const CALL_TOOL_DEFINITION: ToolDefinition = deepFreeze({
  name: 'call_tool',
  description:
    'Call a tool that you found with search_tools. Pass the tool name and an arguments object that matches the schema search_tools returned.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'arguments'],
    properties: {
      name: { type: 'string', description: 'Tool name returned by search_tools' },
      arguments: { type: 'object', description: 'Arguments for that tool, matching its schema from search_tools' },
    },
  },
});

/**
 * The one error for `call_tool` arguments of the wrong shape. Fixed: it says
 * nothing about other tools and echoes nothing the caller sent.
 *
 * @since v2.0 (Phase 17)
 */
export const CALL_TOOL_SHAPE_ERROR = 'call_tool requires {"name": string, "arguments": object}.';

/** The standard surface's names; never a user tool, never callable through callPath. */
const RESERVED: ReadonlySet<string> = new Set<string>(RESERVED_TOOLS);

/** A non-null, non-array object whose prototype is `Object.prototype` or `null`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parse `call_tool`'s arguments: exactly `name` (a string) and optionally
 * `arguments` (a plain object; left out means `{}`). Reads own data
 * properties only, so an inherited or accessor `name` counts as missing.
 * Any other key, or a value of the wrong type, gives `undefined`.
 *
 * The inner name is not checked here: a reserved, unknown or hidden name goes
 * on to the call path and gets the same `Unknown tool` answer as a direct call.
 *
 * @since v2.0 (Phase 17)
 */
export function parseCallToolArguments(raw: unknown): CallToolArguments | undefined {
  if (!isPlainObject(raw)) return undefined;
  let name: unknown;
  let args: unknown;
  for (const key of Reflect.ownKeys(raw)) {
    if (key !== 'name' && key !== 'arguments') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    if (!('value' in descriptor)) return undefined;
    if (key === 'name') name = descriptor.value;
    else args = descriptor.value;
  }
  if (typeof name !== 'string') return undefined;
  if (args === undefined) return { name, arguments: {} };
  if (!isPlainObject(args)) return undefined;
  return { name, arguments: args };
}

/**
 * Refuse user tools that take a name of the standard surface
 * (`search_tools`, `declare_intent`, `call_tool`; D-17-08). Startup check.
 *
 * @since v2.0 (Phase 17)
 */
export function assertNoReservedToolNames(names: Iterable<string>): void {
  for (const name of names) {
    if (RESERVED.has(name)) {
      throw new Error(
        `MCPack: tool name ${JSON.stringify(name)} is reserved by MCPack's standard tool surface. Rename the tool.`,
      );
    }
  }
}

/**
 * Refuse a tool whose input schema declares a reserved argument name,
 * `plan_handle` or `hold_id` (ADR-003 §2, D-18-17): the gate strips both from
 * every call, so the tool could never receive it. Startup check, for build,
 * wrap and proxy tools alike.
 *
 * @since v2.0 (Phase 18)
 */
export function assertNoReservedArguments(definitions: readonly ToolDefinition[]): void {
  for (const definition of definitions) {
    const reserved = reservedArgumentOf(definition.inputSchema);
    if (reserved !== undefined) {
      throw new Error(
        `MCPack: tool ${JSON.stringify(definition.name)} declares reserved argument ${JSON.stringify(reserved)}; rename it.`,
      );
    }
  }
}

/**
 * The one place MCPack's structural `ToolDefinition` becomes the SDK's `Tool`
 * (the `tools/list` answer). Each definition is copied, so the SDK never holds
 * MCPack's frozen objects. The cast is safe for definitions MCPack builds
 * (`search_tools`, `call_tool`); the SDK validates the answer it sends.
 */
export function toSdkTools(definitions: readonly ToolDefinition[]): Tool[] {
  return definitions.map((definition) => structuredClone(definition) as Tool);
}

/** The engine's text-only result as the SDK's result type. */
function toCallToolResult(result: ToolCallResult): CallToolResult {
  const content = result.content.map((item) => ({ type: 'text' as const, text: item.text }));
  return result.isError === true ? { content, isError: true } : { content };
}

// ─── Gate ───────────────────────────────────────────────────────────────────────

/**
 * What the gate is built from, once per process (D-17-05).
 *
 * - `roles`: the startup role snapshot (`snapshotRoleConfig`), the same one
 *   the engine was built with; `undefined` only for `allowAll: true`.
 * - `roleOf`: the caller's role; `undefined` (or a throw) means no role, which
 *   sees no tools when roles are configured.
 * - `toolNames`: the startup snapshot of callable names. A name outside it is
 *   refused even for a `'*'` role or `allowAll` (D-17-36). Copied.
 *
 * @since v2.0 (Phase 17)
 */
export interface GateOptions {
  readonly engine: MCPackEngine;
  readonly roles: RoleConfig | undefined;
  roleOf(principal: Principal): string | undefined;
  readonly backend: ToolBackend;
  readonly toolNames: ReadonlySet<string>;
  readonly serverInfo: { readonly name: string; readonly version: string };
  /** Each tool's input schema for stage 5 (Phase 18); a tool without one accepts any object. */
  readonly schemas?: ReadonlyMap<string, StrictSchema>;
  /** The normalised rulebook and its policy hash (18-06). */
  readonly rulebook?: NormalisedRulebook | undefined;
  readonly policyHash?: Digest | undefined;
  /** The gate's mode, from `config.enforce` (21A-09a; draft §0.3): what `CallContext.mode` and `PlanContext.mode` carry. Every caller says it; there is no default. */
  readonly mode: GateMode;
  /** `config.riskEngine`, run at stage 7 after the rule-only engine. */
  readonly riskEngine?: RiskEngine | undefined;
  /**
   * Internal (21C contracts §2.1): sessions are in use, and the engine's response hook with them; `log` prints the
   * operator's lines, and `olderKeyId` names the retired principal key under which the start found live sessions (§6.3).
   */
  readonly sessions?: { log(line: string): void; olderKeyId?(): string | undefined } | undefined;
  /** Stage 6's plan lookup; default: the gate's own plan store (18-08). A test may inject another. */
  readonly plans?: PlanLookup | undefined;
  /** The state store for plans, plan holds and admission counters; default a fresh in-memory store. */
  readonly store?: StateStore | undefined;
  /**
   * The content key ring (D-18-16), read on every use, so it may resolve after
   * startup loads the keys. Undefined (or a getter answering undefined): a
   * random per-process key, enough for the in-memory store.
   */
  readonly contentKey?: (() => LoadedKeyRing | undefined) | undefined;
  /**
   * The principal key ring (board Q6b; 19-FORMAT-DRAFT §4), read on every
   * use like `contentKey`: every pseudonym in evidence (`principalKey`,
   * `approval.approverKey`) and the caller's pseudonym on plans and holds.
   * Undefined: a random per-process key.
   */
  readonly principalKey?: (() => LoadedKeyRing | undefined) | undefined;
  /**
   * Internal (19-05): what evidence records may disclose (ADR-004 decision
   * 7), applied to every record the gate's store commits; default `'facts'`.
   */
  readonly evidenceProfile?: EvidenceProfile | undefined;
  /**
   * Internal (board Q1 (b), D-19-04): whether the gate keeps evidence;
   * default true. False for a role-only deployment (`serve.ts`: no journal,
   * no rulebook, no risk engine), which runs as v1.1 did: the gate's store
   * takes no evidence record ({@link withoutEvidence}), no module builds one,
   * and analytics get each call and denial at the decision that would have
   * recorded it (`engine.analyticsView.note`). Refused with a rulebook or a
   * risk engine.
   */
  readonly recordsEvidence?: boolean | undefined;
  /**
   * The request key ring (sealing held requests and results, 18-10), read on
   * every use like `contentKey`. Undefined: a random per-process key.
   */
  readonly requestKey?: (() => LoadedKeyRing | undefined) | undefined;
  /**
   * Internal (21B draft §5.5): the upstream this gate's holds and plans are bound to, read on every use, as it is made
   * once the keys load. Undefined (or a getter answering undefined): none, as in build and wrap mode.
   */
  readonly upstreamBinding?: (() => UpstreamBinding | undefined) | undefined;
  /**
   * Internal: how often the hold sweep runs (expire pending holds, delete
   * results past retention and tombstones past their end, operation records
   * past their retention and spent usage windows; then close expired plans,
   * delete ended sessions and the admission records that limit nobody), in ms; default 60,000; 0 disables it. Only with a
   * rulebook, a risk engine or a journal ({@link sweepFence}): engine holds and MCPack-named operations exist without a
   * rulebook too (R1-C-6), and so do the plans in a journal. In any other gate `declare_intent` lets go of what it stores.
   * Phase 19 moves sweeping onto the journal's compaction.
   */
  readonly holdSweepMs?: number | undefined;
  /** FU-12's burst setting for unused auto-approved plans; default 10 in one hour. */
  readonly unusedBurst?: UnusedBurstSetting | undefined;
  /** Hooks for stages 3, 8 and 9 (18-09, 18-10). */
  readonly hooks?: PipelineHooks | undefined;
  /**
   * The approver API's resource identifier (`identity.resources.approver`),
   * which hold statements and signed actions name (18-11). Default
   * `urn:mcpack:approver`.
   */
  readonly approverResource?: string | undefined;
  /** The caller-status hook (ADR-004 `CallerStatusCheck`), asked before an approved hold runs (18-11). */
  readonly callerStatus?: CallerStatusCheck | undefined;
  /** Internal: the caller-status hook's timeout, default 5 s. */
  readonly callerStatusTimeoutMs?: number | undefined;
  /** Accept a static approver principal (the developer approver, ADR-004 decision 10; 18-16). Default false. */
  readonly developerApprover?: boolean | undefined;
  /** Internal, for MCPack's own tests: roles exempt from rule AR's rule 4 (no self-approval; ADR-003 §5.2). Empty by default and not configurable, so self-approval is refused in 2.0. */
  readonly selfApprovalRoles?: ReadonlySet<string> | undefined;
  /**
   * A `ProofVerifier` per tool name (ADR-004; 18-12): confirms an operator's
   * proof that a dead letter's run had no effect. Without one for a tool,
   * settling its dead letters as not done is an override.
   */
  readonly proofVerifiers?: Readonly<Record<string, ProofVerifier>> | undefined;
  /** Internal: a proof verifier's timeout, default 5 s. */
  readonly proofVerifierTimeoutMs?: number | undefined;
  /**
   * Internal: the hold-event delivery duty's status, read on every call
   * (`src/serve.ts` starts the duty once the keys load; 18-15). Undefined, or
   * a getter answering undefined: no duty.
   */
  readonly holdEventStatus?: (() => HoldEventDeliveryStatus | undefined) | undefined;
  /**
   * `config.holdPrompt` (18-17; D-18-02): `'none'` (default) always answers a
   * hold with `HeldResult`; `'mrtr'` prompts a client that can show it
   * (`src/holds/mrtr.ts`) and runs a retry carrying the prompt's
   * `requestState` as the check-back.
   */
  readonly holdPrompt?: 'none' | 'mrtr' | undefined;
  /** The `requestState` key ring (18-17), read on every use like `contentKey`. Undefined: a random per-process key. */
  readonly requestStateKey?: (() => LoadedKeyRing | undefined) | undefined;
  /**
   * Internal (plan 19-12; ADR-001 §4.7 item 8; 19-FIX-duties I-2): the sweep
   * duty's fence, null when this copy doesn't hold the duty. With several
   * copies only the holder's timer sweeps (the others' ticks do nothing),
   * and every commit of its sweep carries the fence, read before each one
   * (`SweepOptions` in `src/holds/hold-store.ts`): a sweep stops once it
   * reads null. Undefined: this gate sweeps, unfenced (one copy).
   */
  readonly sweepFence?: (() => Readonly<Record<string, number>> | null) | undefined;
  /**
   * Internal (carry 27, D-20-18): told when a sweep commit is refused on the
   * sweep duty's fence (`SweepOptions.fenceRefused`), so the duty re-reads its
   * epoch record at once. Only with `sweepFence`.
   */
  readonly sweepFenceRefused?: ((fence: Readonly<Record<string, number>>) => void) | undefined;
  /** Internal (21C contracts §6.3): what this copy's sweep remembers of session records that nobody can read. Undefined: they are left. */
  readonly unreadableSessions?: UnreadableSessions | undefined;
  /**
   * Internal (plan 19-12; ADR-001 §4.7 items 2 and 10): asked before a read
   * that carries authority, `search_tools` and the check-back. It catches up
   * on other copies first, and answers false when this copy must not answer
   * (a higher configuration generation started): the generic refusal then.
   * Undefined: always answers.
   */
  readonly authorityRead?: (() => Promise<boolean>) | undefined;
}

/**
 * The transport-agnostic gate.
 *
 * - `newServer`: a fresh low-level `Server` for one connection or request,
 *   with only `tools/list` and `tools/call`. The principal is an argument;
 *   nothing is read from `initialize`, client info, session IDs or headers,
 *   except the protocol revision the MRTR guard reads, which the transport
 *   reports (`opts.protocol`, 20-06).
 * - `callTool`: exactly what the `tools/call` handler does, for a name and
 *   its raw arguments.
 * - `listTools`: the standard surface, the same for every caller.
 *
 * A principal handed to `callTool` (and so to `newServer`'s handlers) or
 * `scanRefused` goes through the identity check (draft §7): only its checked,
 * deep-frozen copy is used, one MCPack made or admitted is used as it is, and
 * one that fails is refused as an unusable principal, with an operator line
 * once per process when it is over a limit.
 *
 * @since v2.0 (Phase 17)
 */
export interface Gate {
  newServer(
    principal: Principal | null | undefined,
    opts?: {
      readonly implicitHandle?: string;
      /** The protocol the instance serves, from its transport (20-06): the MRTR guard reads it. */
      readonly protocol?: ServedProtocol;
    },
  ): Server;
  callTool(
    principal: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
    opts?: {
      readonly implicitHandle?: string;
      /**
       * The request's `_meta` as the SDK hands it to the wire handler (`ctx.mcpReq._meta`, its envelope keys already
       * lifted; contracts draft 3.1). Judged once, where the tool resolves (for `call_tool`, the inner tool) and by that
       * tool's `meta` rule, in the gate's mode; anything but a plain object is none. Nothing read from it can set an
       * operation ID, an idempotency key or an execution ID: MCPack's own keys go on the outgoing `_meta` last.
       */
      readonly callerMeta?: unknown;
      /**
       * Internal (21A-22; draft 3.4): the request's `notify` and the tokens relaying on its connection, given by the
       * wire handler only. A call whose `callerMeta` carries a relayable `progressToken` takes a relay slot from them.
       */
      readonly progress?: ProgressChannel;
      /**
       * Internal (21A-21b; draft 3.1): the operation ID MCPack's own code names for this call; a retry carrying it
       * reconciles (ADR-003 §5.9). Only MCPack's code and tests set it; the wire handler never does.
       */
      readonly operationId?: string;
      /** Internal (18-17): the wire request's MRTR material, only with `holdPrompt: 'mrtr'`. */
      readonly prompt?: HoldPromptCall;
    },
  ): Promise<CallToolResult>;
  listTools(): ToolDefinition[];
  readonly engine: MCPackEngine;
  /** Plan counters: refusals by rule (`plan.above_cap_limit`, ...), unused bursts (FU-12). */
  planMetrics(): PlanMetrics;
  /** Hold-sweep counters: sweeps run, ticks skipped while one ran, failures, and what the sweeps did. */
  holdMetrics(): HoldMetrics;
  /**
   * The hold-event delivery duty's status (`config.holdEvents`; 18-15): what
   * it has read, and per subscriber what is queued, missed, acknowledged,
   * delivered and failed. Undefined when no duty runs.
   */
  holdEventMetrics(): HoldEventDeliveryStatus | undefined;
  /**
   * The clock alarm (D-18-51): alarms raised, whether one is active, how far
   * the system clock is behind the gate's time now and at most, the actions
   * refused and the hold sweeps paused while one was active. Reads the gate's
   * time first, so the state is current.
   */
  clockMetrics(): ClockMetrics;
  /** Internal: the gate clock (ADR-001 §4.4; D-18-51), which the hold-event delivery duty reads too. */
  now(): number;
  /**
   * Internal (19-14; CL-1): at a clean shutdown, before the journal's store
   * closes. Every clock record the gate decided (and logged) but hasn't
   * written is handed to the store now, in order, each its last try (a
   * record waiting for its D-19-18 retry gets it here), so the store's close
   * drain writes them; the write in flight is waited for. With `failed` (the
   * store is in the failed state) nothing is tried. Resolves once each is
   * written or refused, or `timeoutMs` (the close deadline) passed; whatever
   * isn't confirmed written is counted in `clockMetrics().recordsLost` and
   * named in the result. After it, a new clock record is counted as lost.
   */
  settleClockRecords(options: { readonly timeoutMs: number; readonly failed: boolean }): Promise<ClockSettled>;
  /**
   * Internal (19-14; FU-07; board Q8 (a)): a clock reset's expiry, run by the
   * copy that processes an operator's reset request, before the reset. The
   * hold sweep runs at `mark`, the old high-water mark, whatever the clock
   * alarm: every hold past its expiry at `mark` expires with its normal
   * `expired` records and events, and what the sweep deletes at `mark` is
   * deleted. Every plan expiring in (`to`, `mark`] gets `to` (the request's
   * time; the gate resets to no earlier), so it stays expired
   * ({@link expirePlansAtReset}). Every batch
   * also expects `guard`, the request's version: once another copy processed
   * the request, nothing more is written. Resolves with the plans and holds
   * it expired.
   *
   * Then, when the journal holds sessions (21C contracts §6.4): every stored
   * answer is lowered ({@link lowerAnswers}), and after that every session
   * ({@link lowerSessions}), so a start that stops in between never leaves an
   * answer that outlives its session. Each batch has ended before the next is
   * sent. Rejects when one failed, or isn't known to be on disk in time.
   * `log`: the operator's, for a reset that takes long.
   */
  expireAtMark(input: { readonly mark: number; readonly to: number; readonly guard: ResetGuard; readonly log?: (line: string) => void }): Promise<number>;
  /**
   * Internal (21A-16b; contracts draft 4, A-26; 21B draft §5.5): the startup pass ({@link runLegacyPass}), run once the
   * journal is open and before serving. Ends every hold and plan made for another tool server or credential
   * (`hold.upstream_changed`, `plan.upstream_changed`), and every `v: 1` call hold `pending` or `approved` (`hold.legacy`), `v: 1` plan hold `pending` and `v: 1`
   * plan not closed (`plan.legacy`), each with its record and its person's limits given back, one batch each; one whose
   * record can't be made, since a key changed, ends without either. Holds `executing` or `uncertain` are left to
   * settle. It also counts what it leaves but the rulebook in force blocks: items made under another one, and dead letters
   * that no role may settle (an enforcing copy only).
   *
   * Rejects when a batch is refused for a reason other than another copy having ended the record, and with what
   * `stopIfSuperseded` throws once this copy has read a higher configuration generation.
   */
  legacyPass(stopIfSuperseded?: () => void): Promise<LegacyReport>;
  /**
   * Internal (19-14; CTO decision 2): the open plans (approved or pending)
   * and pending holds created after `at` and still unexpired then. After a
   * clock reset to `at`, these were created during the jump: their expiry is
   * later than `at` plus their own lifetime (`expiresAt − createdAt`), which a
   * reset leaves as it was. Read-only; plan IDs and hold IDs only (`(unreadable)`
   * for a hold whose sealed ID doesn't open), never their contents.
   */
  openCreatedAfter(at: number): Promise<{ readonly plans: readonly string[]; readonly holds: readonly string[] }>;
  /** Internal (19-07): this gate's tool-call decisions, for `metrics().decisions` (§8). */
  decisionMetrics(): DecisionMetrics;
  /** Internal (19-07): what the gate counts for `metrics().records` (§8): shortened facts and `record_too_large` refusals. */
  recordMetrics(): RecordMetrics;
  /**
   * The in-process approval contract (ADR-004 `ApprovalQueue`; 18-11): decide
   * a hold as a verified approver. Never exposed over MCP.
   */
  readonly approvals: ApprovalQueue;
  /** Internal: resolves once every run on approval in flight has written its outcome (tests). */
  runsIdle(): Promise<void>;
  /** Internal (19-FIX-duties N-3): resolves once no hold sweep runs; the sweep duty's stop waits for it. */
  sweepIdle(): Promise<void>;
  /**
   * Internal (19-05; carry C6): record a message the ingress scan refused
   * before it was parsed (`reason`: the raw scan's, or `'hook'` for the
   * deployment's scan hook) as a tool-less `denied` record of `principal`,
   * the static or verified caller. Resolves, once it is committed or failed,
   * to the decision ID the refusal's answer carries: always a fresh one, and
   * the record's (20-06). Never rejects. Nothing is recorded for a caller that
   * is no usable principal; without evidence (D-19-04), no record, and a
   * tool-less refusal is no analytics event.
   */
  scanRefused(principal: Principal | null | undefined, reason: string): Promise<string>;
  /** Stop the gate's timers (the hold sweep). Idempotent. */
  destroy(): void;
  /**
   * Internal (20-11a; draft §5.1 step 1): the closing flag. From now on
   * `callTool` refuses every call before it looks at the caller or the name
   * (the generic refusal, rule {@link CLOSING_RULE}, recorded while evidence
   * is on and the principal is usable), and `approvals.decide` and
   * `approvals.act` answer `journal_unavailable`. Idempotent; never undone.
   */
  startClosing(): void;
  /** Internal (20-11a; §5.1 step 8): from now on a closing refusal, or a refused scan, is no longer recorded. */
  stopRecording(): void;
  /** Internal (20-11a): whether {@link Gate.startClosing} was called. */
  isClosing(): boolean;
  /**
   * Internal (20-11a; §5.1 step 2): resolves once nothing the gate took
   * before it started closing is in flight: no call in `callTool`, no
   * decision or dead-letter action, no run on approval, and no tool answer
   * of a reserved call or a run still to come or still being recorded, a
   * late one (after the handler timeout) included (20-RV-2). A settlement
   * whose caller was answered already is such work until it is written or
   * given up (21B, PR 5c).
   */
  workIdle(): Promise<void>;
  /** Internal (21B, PR 5c; §5.1 step 8): resolves once no settlement of a call or a run is still being written or tried again. */
  settlementsIdle(): Promise<void>;
  /**
   * Internal (22-15): the calls and runs dispatched that have no outcome yet: the tool hasn't answered and its handler
   * timeout hasn't passed. One without a handler timeout (a watch copy's call, a tool without a rulebook entry) counts
   * until its tool answers.
   */
  undecided(): number;
  /**
   * Internal (22-23): called once, as a copy begins to drain; resolves once every call, decision and dead-letter action
   * the gate took before has its answer. One whose record is on its way to the disk isn't dispatched yet, so
   * {@link Gate.undecided} doesn't count it, and it runs once the record is there. Those taken later are refused, and
   * hold nothing back.
   */
  takenIdle(): Promise<void>;
  /**
   * Internal (22-15): resolves once every call and run dispatched has its tool's answer, a late one included, and every
   * settlement is written or given up. Never, while a tool doesn't answer: its waiter sets a bound.
   */
  outcomesIdle(): Promise<void>;
  /** Internal (21C contracts §6.5): the end of shutdown's step 2: a response hook still running is aborted, its answer marked. */
  endChecks(): void;
  /**
   * Internal (21C contracts §6.5): resolves once every answer the hook was asked about before this moment is settled: on
   * disk and given, or withheld. At once when no answer is checked.
   */
  checksSettled(): Promise<void>;
  /** Internal: `metrics().responses`; undefined when sessions aren't in use. */
  readonly responseMetrics: AnswerChecker['metrics'] | undefined;
}

/**
 * The rule of a call refused because its copy is shutting down (20-11a;
 * draft §5.1 step 1) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 20)
 */
export const CLOSING_RULE = 'gate.closing';

/**
 * Internal (20-11a): a count of work in flight, and a wait for it to reach
 * zero (shutdown's step 2 waits on the gate's and on the dispatched calls').
 *
 * @since v2.0 (Phase 20)
 */
export interface WorkCount {
  readonly count: number;
  enter(): void;
  leave(): void;
  /** Resolves once the count is 0 (at once when it is). */
  idle(): Promise<void>;
}

/**
 * Internal (20-11a): a {@link WorkCount}.
 *
 * @since v2.0 (Phase 20)
 */
export function createWorkCount(): WorkCount {
  let count = 0;
  let waiting: (() => void)[] = [];
  return {
    get count() {
      return count;
    },
    enter() {
      count += 1;
    },
    leave() {
      count -= 1;
      if (count > 0 || waiting.length === 0) return;
      const woken = waiting;
      waiting = [];
      for (const wake of woken) wake();
    },
    idle() {
      return count === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiting.push(resolve));
    },
  };
}

/** How often a check-back whose hold moved before its record landed is made again (21B, PR 5c); as often as a call's reservation. */
const CHECK_BACK_ATTEMPTS = 64;

/** A decision or dead-letter action on a closing copy (20-11a; §5.1 step 1): the draining answer, the approver API's 503. */
const CLOSING_APPROVAL = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

/**
 * What {@link Gate.settleClockRecords} did: the clock records not confirmed
 * written, and why (`failed`: the store had failed and they weren't tried;
 * `timeout`: the close deadline passed; `refused`: the store refused them);
 * `cause` is null when none was lost.
 *
 * @since v2.0 (Phase 19)
 */
export interface ClockSettled {
  readonly lost: number;
  readonly cause: 'failed' | 'timeout' | 'refused' | null;
}

/**
 * Counters of the hold sweep (18-10). `errors` counts sweeps that failed and
 * records a sweep skipped after a failure; nothing from the records is logged.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldMetrics {
  readonly sweeps: number;
  readonly skipped: number;
  readonly errors: number;
  readonly expired: number;
  /** Executing holds the sweep marked uncertain: their copy died past the run's deadline (18-11). */
  readonly uncertain: number;
  /** Dead letters whose retention ended unsettled: their request deleted, the hold a tombstone (18-12). */
  readonly deadLetters: number;
  readonly results: number;
  readonly tombstones: number;
  /**
   * Operation records the sweep deleted past their retention (D-18-44). Since
   * 19-15 an operation named by its decision ID is deleted when it completes
   * or fails, not here, so this counts MCPack-named, released and uncertain ones.
   */
  readonly operations: number;
  /** Usage-window and rolling-cap records deleted once every bucket left the window. */
  readonly windows: number;
}

/**
 * The clock alarm's counters (D-18-51), beside the other operator metrics.
 * Nothing from a record or a caller is in them.
 *
 * @since v2.0 (Phase 18)
 */
export interface ClockMetrics {
  /** Alarms raised since the gate started: the system clock fell more than 5 s behind the gate's time. */
  readonly alarms: number;
  /** Whether the alarm is active now. */
  readonly active: boolean;
  /** How far the system clock is behind the gate's time now, in ms; 0 when it isn't. */
  readonly stepMs: number;
  /** The largest backward step seen, within the 5 s tolerance or beyond it, in ms. */
  readonly largestStepMs: number;
  /** Approval decisions, dead-letter actions, plan-gated calls and `declare_intent` calls refused while it was active. */
  readonly refusals: number;
  /** Hold-sweep ticks skipped while it was active: nothing expires or is decided then. */
  readonly sweepsPaused: number;
  /**
   * `raised` and `cleared` records the store refused twice, when written and
   * once more with the next batch (19-14; D-19-18); and, at a clean shutdown,
   * those not confirmed written by the close deadline or not tried because
   * the store had failed (CL-1). `metrics().clock.recordsLost` (draft §9).
   */
  readonly recordsLost: number;
}

/**
 * Tool-call decisions (19-07; 19-FORMAT-DRAFT §8 `decisions`): every call
 * through the call path, direct or through `call_tool`, counted once by its
 * outcome. `refusedD9` and `refusedClock` are refusals also counted in
 * `denied`: evidence couldn't be recorded (D9: the buffer at its limit, the
 * disk nearly full, the journal failed or too slow), or the clock alarm
 * refused a plan-gated call. `metrics().decisions` is this, as it is.
 *
 * @since v2.0 (Phase 19)
 */
export interface DecisionMetrics {
  readonly allowed: number;
  readonly denied: number;
  readonly held: number;
  readonly refusedD9: number;
  readonly refusedClock: number;
  /** Watch mode (21A-20): calls forwarded that enforce mode would have denied, and would have held; also counted in `allowed`. 0 in an enforce copy. */
  readonly wouldDeny: number;
  readonly wouldHold: number;
}

/**
 * The gate's part of `metrics().records` (19-07; §8; ADR-001 §4.6): fact
 * values committed as a `TruncatedFact`, calls refused because their records
 * wouldn't fit at hold time (stage 8) and at decision time (stage 9, and an
 * approver's decision).
 *
 * @since v2.0 (Phase 19)
 */
export interface RecordMetrics {
  readonly truncatedFacts: number;
  /** Calls and plans refused `record_too_large` at hold admission (a plan hold's since 20-RV-2). */
  readonly recordTooLargeAtHold: number;
  /** Calls refused `record_too_large` at stage 9 or at an approver's decision, and plans for the plan's own record (20-RV-5). */
  readonly recordTooLargeAtDecision: number;
}

/**
 * Rules of a D9 refusal: the store's at stage 9 (`D9_RULES`, `src/pipeline/reserve.ts`) and the evidence buffer's
 * before it (`D9_CAUSE_RULES`, `src/evidence/buffer.ts`). The gate counts them all itself (carry 12).
 */
const D9_REFUSALS: ReadonlySet<string> = new Set([...Object.values(D9_RULES), ...Object.values(D9_CAUSE_RULES)]);

/** Default interval of the hold sweep. */
export const DEFAULT_HOLD_SWEEP_MS = 60_000;

/**
 * `store`, with each batch passed through `change` as it is committed: the
 * clock records' retry rides the next batch (D-19-18). The clock reset's sweep
 * commits through `commitsAtReset` and takes the rest from here. Keeps the
 * store's gate clock, which the gate and `notAfter` read.
 *
 * Exported for tests only; never part of the public API.
 *
 * @since v2.0 (Phase 19)
 */
export function changingBatches(store: StateStore, change: (batch: CommitBatch) => CommitBatch): StateStore {
  const changed: StateStore = {
    durability: store.durability,
    sharing: store.sharing,
    open: () => store.open(),
    get: (key, opts) => store.get(key, opts),
    getMany: (keys, opts) => store.getMany(keys, opts),
    commit: (batch, opts) => store.commit(change(batch), opts),
    scan: (prefix, opts) => store.scan(prefix, opts),
    close: () => store.close(),
  };
  const clock: unknown = (store as { readonly clock?: unknown }).clock;
  return clock === undefined ? changed : Object.assign(changed, { clock });
}

/**
 * The gate's time (ADR-001 §4.4; D-18-51): the store's own gate clock when it
 * has one, the clock its `notAfter` checks use, else a fresh one. Plans,
 * quotas, holds and the pipeline all read it, never `Date.now`. A store clock
 * without `alarm` (one written before D-18-51) is used as it is, with no
 * alarm: its own rule keeps its time from going backwards. The gate never
 * resets its clock: the file store does, on a clock reset record (19-14).
 */
function gateClockOf(store: StateStore): Omit<GateClock, 'reset'> {
  const clock = (store as { readonly clock?: Partial<GateClock> }).clock;
  if (typeof clock?.now !== 'function' || typeof clock.observe !== 'function') return createGateClock();
  if (typeof clock.alarm === 'function') return clock as GateClock;
  const { now, observe } = clock as Pick<GateClock, 'now' | 'observe'>;
  return Object.freeze({ now: () => now.call(clock), observe: (ts: number) => observe.call(clock, ts), alarm: () => undefined });
}

/**
 * Build the gate. Everything heavy (engine, roles, backend, the name
 * snapshot) is captured here once; `newServer` only constructs a `Server` and
 * two handlers. Throws if a tool takes a reserved name.
 *
 * Every tool call, direct or through `call_tool`, goes through one call path
 * with one refusal condition: no usable principal, a reserved name, a name
 * outside the snapshot, or a name the caller's role can't see. Each refusal
 * returns exactly `Unknown tool: <name>`; each with a caller writes one
 * `denied` record, which analytics count as a denial (19-11).
 *
 * A usable principal is what the identity hook itself accepts: a principal
 * MCPack made, or the checked, deep-frozen copy it makes of one given here
 * (`principalAtEntry`). `undefined`, `null` (the IdentityResolver's refusal
 * value), a non-object, or one missing a required field or over an identity
 * limit is no principal, on every method, `search_tools` included.
 *
 * @since v2.0 (Phase 17)
 */
export function createGate(opts: GateOptions): Gate {
  const engine = opts.engine;
  const roles = opts.roles;
  const backend = opts.backend;
  const roleOf = opts.roleOf;
  const toolNames: ReadonlySet<string> = new Set(opts.toolNames);
  assertNoReservedToolNames(toolNames);
  const serverInfo = { name: opts.serverInfo.name, version: opts.serverInfo.version };

  const listTools = (): ToolDefinition[] => [engine.searchToolDefinition, DECLARE_INTENT_DEFINITION, CALL_TOOL_DEFINITION];
  const isVisible = (tool: string, role: string | undefined): boolean => isToolAllowed(tool, role, roles);
  // A configured engine's hold.approverRole must be a configured role (20-05a, B-20-11); none under allowAll.
  const engineOptions: RunEngineOptions = Object.freeze({ roles: new Set(roles === undefined ? [] : Object.keys(roles)) });

  // search_tools advertises plan_handle on the tools that need a plan (ADR-003 §6, D-18-17).
  const rulebook = opts.rulebook;
  const mode: GateMode = opts.mode;
  /** A tool's caller `_meta` allow-list, if its rule has one (draft 3.3): what enforce forwards besides the trace keys. */
  const metaRuleOf = (tool: string): MetaRuleView | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
  if (rulebook !== undefined) {
    engine.advertisePlanHandle(Object.keys(rulebook.tools).filter((tool) => rulebook.tools[tool]!.needsPlan));
  }
  let fallbackRing: LoadedKeyRing | undefined;
  const contentKey = (): LoadedKeyRing => opts.contentKey?.() ?? (fallbackRing ??= ephemeralKeyRing());
  let fallbackPrincipalRing: LoadedKeyRing | undefined;
  const principalKey = (): LoadedKeyRing => opts.principalKey?.() ?? (fallbackPrincipalRing ??= ephemeralKeyRing());
  // Every evidence record any module writes passes the profile as the store commits it (19-05).
  const profile = opts.evidenceProfile ?? DEFAULT_EVIDENCE_PROFILE;
  // Metrics (19-07): the decisions, and what the records committed show (§8).
  const decisionCounts = { allowed: 0, denied: 0, held: 0, refusedD9: 0, refusedClock: 0, wouldDeny: 0, wouldHold: 0 };
  const recordCounts = { truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 };
  // Shutdown (20-11a; draft §5.1): 'refusing' from step 1 (every new call refused, the refusal recorded), 'quiet'
  // from step 8 (nothing more recorded). The work taken before it is counted, so step 2 can wait for it.
  let closing: 'open' | 'refusing' | 'quiet' = 'open';
  const work = createWorkCount();
  /** The calls, decisions and dead-letter actions among it, counted anew from a drain's start ({@link Gate.takenIdle}). */
  let taken = createWorkCount();
  const take = (): (() => void) => {
    const mine = taken;
    mine.enter();
    work.enter();
    return () => {
      mine.leave();
      work.leave();
    };
  };
  /** The settlements among it: shutdown's step 8 waits for these alone. */
  const settlements = createWorkCount();
  /** What a copy replaced by a newer configuration finishes (22-15): each dispatched call and run until its tool's answer is settled, and every settlement. */
  const outcomes = createWorkCount();
  /** Those of them with no outcome yet. */
  const undecided = createWorkCount();
  /** Calls in hold admission (stage 8), and the rule of the refusal admission recorded for each. */
  const admitting = new Map<string, string | undefined>();
  // Board Q1 (b), D-19-04: only a deployment with no rulebook and no risk engine (and no journal, which
  // serve.ts checks) may run without evidence.
  const records = opts.recordsEvidence !== false;
  if (!records && (rulebook !== undefined || opts.riskEngine !== undefined)) {
    throw new Error('MCPack: internal: a gate with a rulebook or a risk engine keeps evidence (D-19-04).');
  }
  const base = opts.store ?? createMemoryStateStore();
  // Without evidence, the store leaves every evidence record out and the view hears of decisions from the
  // gate (D-19-04). With it, analytics' calls and denials are read from the records this store commits (19-11, D-19-33).
  const shaped = records
    ? withEvidenceProfile(
          mapEvidence(base, (record) => {
            if (!('principalKey' in record)) return record;
            if (record.facts !== null) {
              for (const value of Object.values(record.facts)) if (typeof value === 'object' && value !== null) recordCounts.truncatedFacts += 1;
            }
            if (record.phase === 'denied' && admitting.has(record.decisionId)) admitting.set(record.decisionId, record.rulesFired[0]);
            return record;
          }),
          profile,
        )
    : withoutEvidence(base);
  const composed = records ? engine.analyticsView.observe(shaped) : shaped;
  // D-19-18: a clock record whose write failed is retried once, with the next batch any module commits.
  // The wrappers change no record, so the store keeps how records are stamped and profiled (`fitRecord` measures it).
  const store = carryEvidenceShape(
    shaped,
    records
      ? changingBatches(composed, (batch) => {
          retryClockRecords();
          return batch;
        })
      : composed,
  );
  const clock = gateClockOf(store);
  const policy = opts.policyHash ?? NO_RULEBOOK_POLICY_HASH;
  const ruleOf = (tool: string) => (rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined);

  // The clock alarm (D-18-51), watched on every read of the gate's time: one warning and one
  // 'clock' evidence record when it raises, and again when it clears; the counters are clockMetrics().
  const clockState = { alarms: 0, active: false, stepMs: 0, largestStepMs: 0, refusals: 0, sweepsPaused: 0, recordsLost: 0 };
  // The records are written one at a time, in order, best effort (no notAfter: they reserve and start
  // nothing). D-19-18: a record whose write fails waits for the next batch any module commits and is written
  // again then, once; a second failure is counted (recordsLost). A durable-wait timeout is no failure: the
  // batch stays queued. 19-14 (CL-1): at a clean shutdown, settleClockRecords hands every record still
  // waiting to the store before it closes, so a record the gate logged is never left behind.
  /** Records decided and not yet handed to the store, in order; `retry`: their write failed once already. */
  const clockQueue: { readonly record: GateEvidenceRecord; readonly retry: boolean }[] = [];
  /** Records whose write failed once, waiting for the next batch. */
  let clockRetries: GateEvidenceRecord[] = [];
  /** The write in flight: whether it was written. */
  let clockCurrent: Promise<boolean> | null = null;
  /** Set at shutdown: nothing more is written one at a time or retried; settleClockRecords accounts for the rest. */
  let clockSettling = false;
  const commitClock = async (record: GateEvidenceRecord): Promise<boolean> => {
    try {
      const result = await composed.commit(withRecords({ put: {} }, { evidence: [record] }));
      return result.ok || result.conflict === 'durable_timeout';
    } catch {
      return false;
    }
  };
  /** The next record in order, once the one before it is written or failed. */
  const pumpClock = (): void => {
    if (clockCurrent !== null || clockSettling) return;
    const next = clockQueue.shift();
    if (next === undefined) return;
    const current = commitClock(next.record);
    clockCurrent = current;
    void current.then((written) => {
      clockCurrent = null;
      if (clockSettling) return;
      if (!written) {
        if (next.retry) clockState.recordsLost += 1;
        else clockRetries.push(next.record);
      }
      pumpClock();
    });
  };
  /** Records waiting for their retry go first, so the journal keeps the alarm's order. */
  const queueRetries = (): void => {
    for (const record of clockRetries) clockQueue.push({ record, retry: true });
    clockRetries = [];
  };
  /** The next batch is being committed: the records waiting for their retry are written with it. */
  const retryClockRecords = (): void => {
    if (clockRetries.length === 0) return;
    queueRetries();
    pumpClock();
  };
  const writeClockRecord = (record: GateEvidenceRecord): void => {
    // After shutdown began there is no store to write it to.
    if (clockSettling) {
      clockState.recordsLost += 1;
      return;
    }
    queueRetries();
    clockQueue.push({ record, retry: false });
    pumpClock();
  };
  const clockChanged = (active: boolean, highWater: number, stepMs: number): void => {
    clockState.active = active;
    if (active) {
      clockState.alarms += 1;
      console.warn(
        `MCPack: clock alarm: the system clock is ${stepMs} ms behind the gate's time (the tolerance is ${CLOCK_TOLERANCE_MS} ms). ` +
          'Approval decisions, dead-letter actions, plan-gated calls and declare_intent are refused until it catches up; holds stay pending.',
      );
    } else {
      console.warn(`MCPack: clock alarm cleared: the system clock is within ${CLOCK_TOLERANCE_MS} ms of the gate's time again.`);
    }
    // Without evidence (D-19-04), the warning is all.
    if (!records) return;
    const event = { event: active ? ('raised' as const) : ('cleared' as const), wall: highWater - stepMs, highWater, stepMs };
    writeClockRecord(buildClockEvidence({ clock: event, policyHash: policy }));
  };
  const now = (): number => {
    const t = clock.now();
    const step = clock.alarm();
    const stepMs = step?.stepMs ?? 0;
    clockState.stepMs = stepMs;
    if (stepMs > clockState.largestStepMs) clockState.largestStepMs = stepMs;
    if ((step?.active === true) !== clockState.active) clockChanged(!clockState.active, t, stepMs);
    return t;
  };
  /** Whether the alarm refuses a time-sensitive action now (as of the action's own read of the time); counted. */
  const clockRefuses = (): boolean => {
    if (!clockState.active) return false;
    clockState.refusals += 1;
    return true;
  };
  // Holds and the check-back are live by default (18-10).
  let fallbackRequestRing: LoadedKeyRing | undefined;
  const requestKey = (): LoadedKeyRing => opts.requestKey?.() ?? (fallbackRequestRing ??= ephemeralKeyRing());
  // The MRTR hold prompt (18-17): off unless 'mrtr'; its requestState key, like the others.
  const promptHolds = opts.holdPrompt === 'mrtr';
  let fallbackStateRing: LoadedKeyRing | undefined;
  const requestStateKey = (): LoadedKeyRing => opts.requestStateKey?.() ?? (fallbackStateRing ??= ephemeralKeyRing());
  // A dead letter keeps its request for its tool's retention (ADR-003 §5.10; 18-12).
  const deadLetterMs = (tool: string): number =>
    deadLetterRetentionMs(rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined);
  const holdStore = createHoldStore({ store, contentKey, principalKey, requestKey, now, deadLetterMs });
  const binding = (): UpstreamBinding => opts.upstreamBinding?.() ?? NO_UPSTREAM_BINDING;
  // What hold statements and signed actions name (18-11).
  const resource = opts.approverResource ?? DEFAULT_APPROVER_RESOURCE;
  // Sessions (21C contracts §2.1): what happens to a tool's answer, and what the quotas tell of the ones they withhold.
  const answers =
    opts.sessions === undefined
      ? undefined
      : createAnswerCheck({
          engine: hasResponseHook(opts.riskEngine) ? opts.riskEngine : undefined,
          sessionNow: (call) => quotas.sessionNow!(call),
          log: opts.sessions.log,
          olderKeyId: opts.sessions.olderKeyId,
          damaged: opts.unreadableSessions?.met,
        });
  // Kept results are sealed under the request key, from the hold store's seal block (D-18-44).
  const quotas: Quotas = createQuotas({
    sessions: answers?.use,
    store,
    contentKey,
    principalKey,
    // The declared facts of a call's records, bounded (`src/evidence/profile.ts`).
    evidence: { profile, facts: (call) => callFacts(ruleOf(call.tool), call, contentKey()) },
    rulebook,
    policyHash: opts.policyHash ?? NO_RULEBOOK_POLICY_HASH,
    now,
    requestKey,
    takeSeals: (count) => holdStore.takeSeals(count),
    binding,
    closing: () => closing !== 'open',
    track: (settling) => {
      work.enter();
      settlements.enter();
      outcomes.enter();
      void settling.then(() => {
        settlements.leave();
        outcomes.leave();
        work.leave();
      });
    },
  });
  /** Whether the sweep below is this gate's: with holds, operations or a journal. */
  const swept = rulebook !== undefined || opts.riskEngine !== undefined || opts.sweepFence !== undefined;
  // New plans and new holds change the same records, so they stand in one line.
  const line = createAdmissionLine();
  const planStore = createPlanStore({
    store,
    line,
    contentKey,
    principalKey,
    evidenceProfile: profile,
    rulebook,
    policyHash: opts.policyHash ?? NO_RULEBOOK_POLICY_HASH,
    mode,
    riskEngine: opts.riskEngine,
    engineOptions,
    isVisible,
    toolNames,
    unusedBurst: opts.unusedBurst,
    unswept: !swept,
    binding,
    now,
    clockRefuses,
    // `declare_intent` asks the journal's question first, as a call does (draft 2.3 row 0).
    journalRefuses: () => opts.hooks?.journal?.(),
    holds: { resource, sealRequest: (holdId, contentHash, plaintext) => holdStore.sealRequest(holdId, contentHash, plaintext) },
  });
  const holdAdmission = {
    rulebook,
    policyHash: opts.policyHash ?? NO_RULEBOOK_POLICY_HASH,
    approverResource: resource,
    evidenceProfile: profile,
    roles: roles === undefined ? [] : Object.keys(roles),
    binding,
    line,
  };
  const admitHold = createHoldAdmission(holdStore, holdAdmission);
  const checkBack = createCheckBack(holdStore);
  // Plan 19-12: the check-back carries authority (a stored result), so it reads after a catch-up, and a
  // superseded copy answers it with the generic refusal.
  const authorityRead = opts.authorityRead;
  const holdHooks: PipelineHooks = {
    admitHold,
    // A watch copy's stage 8 (21A-17b): the checks that need no stored state, nothing sealed or stored.
    predictHold: createHoldPrediction(holdStore, holdAdmission),
    checkBack:
      authorityRead === undefined
        ? checkBack
        : async (input) => ((await authorityRead()) ? checkBack(input) : genericRefusal(input.decisionId)),
  };

  // The hold sweep: one unref'd timer with a rulebook or a risk engine (whose holds and MCPack-named
  // operations need it too; R1-C-6) or a journal, one sweep at a time (Phase 19: the journal's compaction).
  const sweepCounts = { sweeps: 0, skipped: 0, errors: 0, expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0 };
  /** The sweep running now, settled once it has counted. */
  let sweeping: Promise<void> | undefined;
  const countSweep = (report: SweepReport): void => {
    sweepCounts.expired += report.expired;
    sweepCounts.uncertain += report.uncertain;
    sweepCounts.deadLetters += report.deadLetters;
    sweepCounts.results += report.results;
    sweepCounts.tombstones += report.tombstones;
    sweepCounts.operations += report.operations;
    sweepCounts.windows += report.windows;
    sweepCounts.errors += report.errors;
  };
  const sweepMs = opts.holdSweepMs ?? DEFAULT_HOLD_SWEEP_MS;
  const admissionLimits = everyLimit(rulebook);
  const sweepTimer =
    swept && sweepMs > 0
      ? setInterval(() => {
          // Plan 19-12: with several copies, only the sweep duty's holder sweeps; the others' ticks do nothing.
          const fence = opts.sweepFence;
          if (fence !== undefined && fence() === null) return;
          if (sweeping !== undefined) {
            sweepCounts.skipped += 1;
            return;
          }
          // D-18-51: nothing expires or is decided while the clock alarm is active; the first tick after it clears sweeps.
          const at = now();
          if (clockState.active) {
            clockState.sweepsPaused += 1;
            return;
          }
          // Its commits carry the duty's fence (19-FIX-duties I-2): a copy that lost the duty commits nothing.
          const duty = fence === undefined ? {} : { fence, ...(opts.sweepFenceRefused === undefined ? {} : { fenceRefused: opts.sweepFenceRefused }) };
          sweeping = holdStore
            .sweep(duty)
            .then((report) => {
              countSweep(report);
              // Then the plans that have expired (ADR-003 §3): after the holds, so that a plan's own hold is ended first.
              return sweepPlans(store, { now: at, ...duty });
            })
            .then(() => {
              // Then the sessions that have ended (21C contracts §6.4), under the same fence.
              return sweepSessions(store, { now: at, ...duty, ...(opts.unreadableSessions === undefined ? {} : { unreadable: opts.unreadableSessions }) });
            })
            // Then the admission records of people whom nothing limits any more.
            .then(() => sweepAdmission(store, { now: at, limits: admissionLimits, burst: opts.unusedBurst ?? DEFAULT_UNUSED_BURST, ...duty }))
            .catch(() => {
              sweepCounts.errors += 1;
            })
            .finally(() => {
              sweepCounts.sweeps += 1;
              sweeping = undefined;
            });
        }, sweepMs)
      : undefined;
  sweepTimer?.unref();

  /** The caller's role; a role mapping that throws or returns a non-string gives no role (fail closed). */
  const roleFor = (principal: Principal): string | undefined => {
    try {
      const role: unknown = roleOf(principal);
      return typeof role === 'string' ? role : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The opaque refusal. Analytics count a denial from its `denied` record
   * (19-11), so a request with no usable principal, which has no caller to
   * record, is no denial there.
   */
  const deny = (name: string): CallToolResult => ({ content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true });

  /**
   * The `denied` record of a refusal the gate answers (board Q2 (a); 19-05):
   * the caller's pseudonym and role; the tool, a name outside the snapshot
   * as its keyed hash (`known: false`), or none for a message refused before
   * it parsed; and once the arguments parsed, their hash, the declared facts
   * and, under `raw`, a copy. Committed, durable, before the refusal is sent;
   * a store that refuses it changes nothing about the answer. Without
   * evidence (D-19-04), no record: analytics get the refusal as its record
   * would have given it (19-11).
   */
  const recordDenied = async (input: {
    readonly principal: Principal;
    readonly role: string | undefined;
    readonly decisionId: string;
    readonly tool: string | null;
    readonly known: boolean;
    readonly rulesFired: readonly string[];
    readonly call?: StagedCall | undefined;
    /** Stage 7's scores, only for a refusal at stage 7 (contracts draft 5.2); never for stage 8 or 9. */
    readonly scores?: Readonly<Record<string, number>> | undefined;
    /** Stage 7: an engine's own cap dropped hits, so `rulesFired` is not every hit (contracts draft 5.3). */
    readonly rulesCapped?: boolean | undefined;
    /**
     * The caller's `_meta` as the gate judged it, on a refusal from stage 2 on (contracts draft 3.5): nothing is
     * forwarded, so the record's `meta` has a null `hash` and every key counted in `dropped`. Never on `tool.unknown`,
     * `call_tool.shape` or a refusal before the name is read.
     */
    readonly meta?: CallerMeta | undefined;
    /** The versions the record is written against ({@link commitDenied}); what comes back says whether it landed. */
    readonly expect?: Readonly<Record<string, number>> | undefined;
    /**
     * A check-back that hands out a run's stored result: with sessions in use, the record's batch joins the tool to the
     * caller's session (21C contracts §2.4).
     */
    readonly handsOut?: boolean | undefined;
  }): Promise<CommitResult | undefined> => {
    const ring = contentKey();
    const { call } = input;
    if (!records) {
      engine.analyticsView.note({
        phase: 'denied',
        outcome: 'deny',
        tool: input.tool === null ? null : toolRefOf(ring, input.tool, input.known).tool,
        role: input.role ?? null,
        ts: call?.now ?? now(),
        rulesFired: input.rulesFired,
      });
      return undefined;
    }
    const argsRefused = profile === 'raw' && call !== undefined && input.rulesFired.includes('record_too_large');
    const record = buildCallerEvidence({
      ts: call?.now ?? now(),
      phase: 'denied',
      decisionId: input.decisionId,
      principalKey: principalDigest(principalKey(), input.principal),
      role: input.role ?? null,
      ...(input.tool === null ? { tool: null } : toolRefOf(ring, input.tool, input.known)),
      argHash: call === undefined ? null : callArgHash(ring, call),
      // A call refused because its own `authorized` record wouldn't fit was refused for its arguments: they are in no
      // record (contracts draft 5.3), and the record says so.
      ...(call !== undefined && profile === 'raw' && !argsRefused ? { args: rawArgs(call) } : {}),
      outcome: 'deny',
      rulesFired: input.rulesFired,
      ...(input.scores === undefined ? {} : { scores: input.scores }),
      ...(input.rulesCapped === true || argsRefused ? { cut: Object.freeze([...(argsRefused ? ['args'] : []), ...(input.rulesCapped === true ? ['rulesFired'] : [])]) } : {}),
      planId: call?.plan?.id ?? null,
      holdId: null,
      policyHash: policy,
      facts: call === undefined || profile === 'minimal' ? null : callFacts(ruleOf(call.tool), call, ring),
      ...(input.meta === undefined || profile === 'minimal' ? {} : { meta: metaEvidenceOf(forwardingNothing(input.meta), ring, profile === 'raw').meta }),
    });
    const { expect, principal, tool } = input;
    const { handOut } = quotas;
    return input.handsOut !== true || handOut === undefined || tool === null
      ? commitDenied(store, record, expect)
      : commitDenied(store, record, expect, (batch) => handOut({ principal, tool }, batch));
  };

  /**
   * Send an allowed call to the backend with its frozen handler context; a throw becomes the tool's failure. The
   * result comes back with its `_meta` filtered (draft 3.7). Analytics count the call from its `completed` record
   * (19-11), whatever the tool answered (without evidence, from the pipeline's dispatch below).
   */
  const toBackend = async (
    call: StagedCall,
    ctx: GateHandlerContext,
    callerKeys?: Readonly<Record<string, unknown>>,
  ): Promise<CallToolResult> => {
    try {
      // A fresh copy of the arguments: the backend never holds the pipeline's frozen object. A call
      // that went straight to dispatch already has its own copy, as sent (P1-5).
      // A watch call goes on as sent (21A-17a, B-21A-24): the copy its always-on checks made, or none when the request had no `arguments`.
      const args =
        call.watch !== undefined
          ? call.watch.forward
          : call.argsAsSent === true
            ? (call.args as Record<string, unknown>)
            : (JSON.parse(call.canonicalArgs) as Record<string, unknown>);
      // The caller's `_meta` keys the rules let through (21A-21b; draft 3.1, 3.2), only on a live call that has some.
      const result = await (callerKeys === undefined || Object.keys(callerKeys).length === 0
        ? backend.call(call.tool, args, ctx)
        : backend.call(call.tool, args, ctx, callerKeys));
      // The result's `_meta` (21A-24a; draft 3.7, A-15), filtered here, where every backend call passes (the live
      // dispatch, a call without a settler, the run on approval), before anything else reads the result; whether it is
      // MCPack's own no-answer failure is read from the original first. The response hook gets a copy of this
      // filtered result: a direct call's once it came in time, a run's when it will be stored (`checkAnswer`).
      return filteredResult(result);
    } catch (error: unknown) {
      return toolFailure(call.tool, error);
    }
  };

  /** Stage 8 as `admit`, watched: a refusal it records is a denial, not a hold (metrics). */
  const withAdmissionWatch = (hooks: PipelineHooks, admit: NonNullable<PipelineHooks['admitHold']>): PipelineHooks => ({
    ...hooks,
    admitHold: async (call, decision, runs) => {
      admitting.set(call.decisionId, undefined);
      let result: CallToolResult | undefined;
      try {
        return (result = await admit(call, decision, runs));
      } finally {
        const refused = admitting.get(call.decisionId);
        admitting.delete(call.decisionId);
        if (refused !== undefined) {
          decisionCounts.denied += 1;
          if (refused === 'record_too_large') recordCounts.recordTooLargeAtHold += 1;
        } else if (result !== undefined && isUnavailable(result)) {
          // A commit that didn't resolve (draft 2.7): no record, and the call isn't held now; counted as not run.
          decisionCounts.denied += 1;
        } else {
          decisionCounts.held += 1;
        }
      }
    },
  });

  // One person's turns (D-18-46), shared by the pipeline and the run on approval (18-11).
  const queue = createReservationQueue();
  // §15.1 step 2 (20-RV-2): a reserved call's or run's answer is work in flight from its dispatch until its records are
  // committed, so a result that comes after the handler timeout is written before the final drain fixes its target.
  const trackAnswer = (answered: Promise<void>, decided: Promise<void>): void => {
    work.enter();
    outcomes.enter();
    void answered.then(() => {
      outcomes.leave();
      work.leave();
    });
    undecided.enter();
    void decided.then(undecided.leave);
  };
  const pipeline = createPipeline({
    // The gate clock: every stage reads the call's time from it, once per call (R1-A-14, R1-C-7).
    now,
    // A watch call is never refused for the alarm: it reads the alarm without counting a refusal (draft 2.6).
    clockRefuses: mode === 'watch' ? () => clockState.active : clockRefuses,
    schemas: opts.schemas ?? new Map(),
    isVisible,
    rulebook,
    policyHash: opts.policyHash,
    mode,
    riskEngine: opts.riskEngine,
    engineOptions,
    plans: opts.plans ?? planStore,
    queue,
    // D-19-04: without evidence, a call with nothing to reserve goes straight to dispatch.
    recordsEvidence: records,
    // Reservations (18-09), holds and the check-back (18-10) are on by default; a test may replace any hook.
    // Stage 8 always has one: an admitHold given as undefined keeps the gate's own.
    hooks: withAdmissionWatch({ ...quotas.hooks, ...holdHooks, ...opts.hooks }, opts.hooks?.admitHold ?? admitHold),
    track: trackAnswer,
    checkAnswer: answers?.check,
    dispatch: (call: StagedCall, signal: AbortSignal): Promise<CallToolResult> => {
      // An operation MCPack named carries its idempotency key on every attempt
      // (D-18-44; ADR-003 §5.4), so a tool whose upstream supports one can
      // deduplicate a retried run. A call without MCPack's operation ID has
      // none, and only MCPack's own code names one (the `operationId` option,
      // never the caller's `_meta`; 21A-21b), so nothing the agent sends can
      // carry one (RA-11). The caller's keys the rules let through go on
      // beside it, MCPack's own written last (draft 3.1).
      const named = call.operationId !== call.decisionId;
      const answer = toBackend(
        call,
        Object.freeze({
          toolName: call.tool,
          principal: call.principal,
          role: call.role,
          signal,
          ...(named ? { idempotencyKey: idempotencyKeyOf(contentKey(), call.principal, call.operationId) } : {}),
          // The progress relay starts here, at dispatch (draft 3.4); a live call whose token got a slot only.
          ...(call.meta?.relay === undefined ? {} : { reportProgress: call.meta.relay.report }),
        }),
        call.meta?.forwarded,
      );
      if (records) return answer;
      // Without evidence (D-19-04): the call counts once the tool has answered, as its `completed` record
      // (outcome allow, at the gate time it settled) would have, whatever the tool answered (19-11). toBackend
      // answers every backend failure as the tool's own, so the answer always comes.
      return answer.then((result) => {
        engine.analyticsView.note({
          phase: 'completed', outcome: 'allow', tool: toolRefOf(contentKey(), call.tool).tool, role: call.role ?? null, ts: now(),
          rulesFired: isNotSent(result) === undefined ? [] : ['call.not_sent'],
        });
        return result;
      });
    },
  });

  // The run on approval (18-11): checks 2 to 7 and the start batch, then the gate runs the stored
  // request itself with the hold's idempotency key, under the caller's stored principal and role.
  // A run and a re-dispatch send none of the caller's `_meta`: the sealed request holds none (draft 3.6), and
  // toBackend is given no caller keys here, so only MCPack's two keys go out.
  const runner = createRunner({
    holds: holdStore,
    quotas,
    plans: opts.plans ?? planStore,
    rulebook,
    policyHash: opts.policyHash ?? NO_RULEBOOK_POLICY_HASH,
    binding,
    mode,
    riskEngine: opts.riskEngine,
    engineOptions,
    isVisible,
    toolNames,
    roleOf: (principal) => roleFor(principal),
    queue,
    now,
    track: trackAnswer,
    checkAnswer: answers?.check,
    dispatch: (call: StagedCall, run: RunContext, signal: AbortSignal): Promise<CallToolResult> =>
      toBackend(
        call,
        Object.freeze({
          toolName: call.tool,
          principal: call.principal,
          role: call.role,
          signal,
          idempotencyKey: run.idempotencyKey,
          trigger: 'approval' as const,
          holdId: run.holdId,
          executionId: run.executionId,
          attempt: run.attempt,
          decisionId: run.decisionId,
        }),
      ),
  });
  const approvals = createApprovalQueue({
    holds: holdStore,
    runner,
    roleOf: (principal) => roleFor(principal),
    resource,
    developerApprover: opts.developerApprover,
    selfApprovalRoles: opts.selfApprovalRoles,
    callerStatus: opts.callerStatus,
    callerStatusTimeoutMs: opts.callerStatusTimeoutMs,
    // Dead letters (18-12): settlements release or commit through the quotas.
    quotas,
    rulebook,
    binding,
    proofVerifiers: opts.proofVerifiers,
    proofVerifierTimeoutMs: opts.proofVerifierTimeoutMs,
    clockRefuses,
  });

  // An approver's decision refused because the run's records wouldn't fit: `record_too_large` at decision time (§8).
  // A closing gate (20-11a; §5.1 step 1) decides and acts on nothing, before anything is read; what it took before
  // is counted, since a decision or a re-dispatch may still start a run.
  const countedApprovals: ApprovalQueue = Object.freeze({
    ...approvals,
    decide: async (...args: Parameters<ApprovalQueue['decide']>) => {
      if (closing !== 'open') return CLOSING_APPROVAL;
      const done = take();
      try {
        const response = await approvals.decide(...args);
        if (!response.ok && response.reason === 'record_too_large') recordCounts.recordTooLargeAtDecision += 1;
        return response;
      } finally {
        done();
      }
    },
    act: async (...args: Parameters<ApprovalQueue['act']>) => {
      if (closing !== 'open') return CLOSING_APPROVAL;
      const done = take();
      try {
        return await approvals.act(...args);
      } finally {
        done();
      }
    },
  });

  // The progress relay's tables (draft 3.4), one set per copy.
  const relays = createRelayHost();
  /**
   * A relay slot for a live call whose `_meta` carries a `progressToken` the classification would relay (draft 3.2
   * rules 1, 2a and 5: among the first 32 keys, canonical, relayable), else none: a token it drops takes no slot.
   */
  const takeRelay = (
    caller: Principal,
    callerMeta: unknown,
    progress: ProgressChannel | undefined,
    signal: AbortSignal,
  ): ProgressRelay | undefined => {
    if (progress === undefined) return undefined;
    const token = relayableProgressToken(callerMeta);
    return token === undefined ? undefined : relays.take(caller.quotaKey, token, progress, signal);
  };

  /**
   * The single call path for a direct call and for `call_tool`'s inner call:
   * stage 1's identity check, the name snapshot, then the pipeline.
   *
   * With the MRTR hold prompt (18-17), a request carrying a `requestState` is
   * exactly the documented check-back, the tool with only `hold_id`, the hold
   * ID decoded from the state on the gate clock (`''`, an unknown hold, when it
   * names none); nothing else the request carries is read (MR-3). A fresh
   * call held at stage 8 is recorded on `prompt`, with its hold's expiry, for
   * the wire handler.
   */
  const callPath = async (
    principal: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
    operationId?: string,
    prompt?: HoldPromptCall,
    callerMeta?: unknown,
    progress?: ProgressChannel,
  ): Promise<CallToolResult> => {
    const caller = isUsablePrincipal(principal) ? principal : undefined;
    const role = caller === undefined ? undefined : roleFor(caller);
    // No usable principal: no caller to record (stage 1).
    if (caller === undefined) {
      decisionCounts.denied += 1;
      return deny(name);
    }
    const decisionId = newDecisionId();
    if (RESERVED.has(name) || !toolNames.has(name)) {
      decisionCounts.denied += 1;
      await recordDenied({ principal: caller, role, decisionId, tool: name, known: false, rulesFired: ['tool.unknown'] });
      return deny(name);
    }
    const retry = prompt !== undefined && prompt.requestState !== undefined;
    // The caller's `_meta`, judged once here, where the tool resolved (draft 3.1): by this tool's rule, in this mode.
    // The relay slot is taken first, so the call's `_meta` counts a token that got none (draft 3.4); a check-back
    // relays nothing. It is released when the call settles or aborts, and on every exit before dispatch.
    const relay = retry ? undefined : takeRelay(caller, callerMeta, progress, signal);
    let outcome: Awaited<ReturnType<typeof pipeline>>;
    let meta: CallerMeta | undefined;
    const decide = () =>
      pipeline({
        decisionId,
        principal: caller,
        role,
        tool: name,
        args: retry ? { hold_id: holdIdOfState(requestStateKey(), prompt.requestState, caller, now()) } : args,
        signal,
        // Without MCPack's operation ID, the pipeline uses the fresh decision ID.
        ...(operationId === undefined ? {} : { operationId }),
        ...(meta === undefined ? {} : { meta }),
      });
    try {
      meta = callerMeta === undefined ? undefined : judgeCallerMeta(callerMeta, metaRuleOf(name), mode, relay);
      outcome = await decide();
    } finally {
      relay?.close();
    }
    // Every refusal's record, before it is answered (stage 8 writes its own and is counted there).
    if (outcome.outcome === 'allow') {
      decisionCounts.allowed += 1;
      // A watch copy forwarded it; what enforce would have done is counted beside (21A-20, A-5).
      if (outcome.wouldBe === 'deny') decisionCounts.wouldDeny += 1;
      else if (outcome.wouldBe === 'hold') decisionCounts.wouldHold += 1;
    }
    if (outcome.outcome === 'deny') {
      decisionCounts.denied += 1;
      if (outcome.rulesFired.some((rule) => D9_REFUSALS.has(rule))) decisionCounts.refusedD9 += 1;
      if (outcome.rulesFired.includes('clock.unavailable')) decisionCounts.refusedClock += 1;
      if (outcome.stage === 9 && outcome.rulesFired.includes('record_too_large')) recordCounts.recordTooLargeAtDecision += 1;
      for (let attempt = 1; ; attempt += 1) {
        const asRead = toConfirm(outcome.result);
        const recorded = await recordDenied({
          principal: caller, role, decisionId, tool: name, known: true, rulesFired: outcome.rulesFired, call: outcome.call,
          scores: outcome.stage === 7 ? outcome.call?.scores : undefined, rulesCapped: outcome.rulesCapped, meta,
          expect: asRead === undefined ? undefined : { [asRead.key]: asRead.version },
          handsOut: asRead?.stored,
        });
        if (asRead === undefined || recorded?.ok === true) break;
        // A run's stored result, or that a pending hold's time is over, goes out only once this record's landing shows
        // it: it expects the hold as it was read. The hold moved, or the session a result joins: the check-back is made
        // again (it runs nothing). Anything else: not known.
        if (recorded === undefined || !lostToAnother(recorded.conflict) || attempt === CHECK_BACK_ATTEMPTS) return asRead.unconfirmed;
        if (answers !== undefined) await beforeTry(attempt);
        outcome = await decide();
      }
    }
    if (outcome.stage === 2) return deny(name);
    if (prompt !== undefined && !retry && outcome.stage === 8) {
      const held = heldHoldOf(outcome.result);
      if (held !== undefined) prompt.held = { ...held, principal: caller };
    }
    return outcome.result;
  };

  /** declare_intent, direct or through call_tool: the same path and the same answer. */
  const declareIntent = (principal: Principal | null | undefined, args: unknown): Promise<CallToolResult> => {
    if (!isUsablePrincipal(principal)) return Promise.resolve(deny('declare_intent'));
    return planStore.declare({ decisionId: newDecisionId(), principal, role: roleFor(principal), args });
  };

  /** `callTool` on a gate that isn't closing (the call is counted as the gate's work). */
  const callOpen = async (
    given: Principal | null | undefined,
    name: string,
    args: unknown,
    signal: AbortSignal,
    callOpts?: Parameters<Gate['callTool']>[4],
  ): Promise<CallToolResult> => {
    // Draft §7: from here on only the checked copy; one MCPack made or admitted is a WeakSet lookup.
    const principal = principalAtEntry(given, 'a caller of createGate');
    // MCPack's own operation ID, from its own option only (21A-21b; draft 3.1): never read from the caller's `_meta`.
    const named = callOpts?.operationId;
    const operationId = typeof named === 'string' && named.length > 0 && named.length <= 128 ? named : undefined;
    const callerMeta = callOpts?.callerMeta;
    const progress = callOpts?.progress;
    if (name === 'search_tools') {
      if (!isUsablePrincipal(principal)) return deny(name);
      // Plan 19-12: what a role may see is authority; a superseded copy (old roles) answers nothing.
      if (authorityRead !== undefined && !(await authorityRead())) return genericRefusal(newDecisionId());
      const result = await engine.searchTools(args, {
        role: roleFor(principal),
        owner: principal.quotaKey,
        implicitHandle: callOpts?.implicitHandle,
      });
      return toCallToolResult(result);
    }
    if (name === 'declare_intent') return declareIntent(principal, args);
    if (name === 'call_tool') {
      const inner = parseCallToolArguments(args);
      if (inner === undefined) {
        decisionCounts.denied += 1;
        if (isUsablePrincipal(principal)) {
          await recordDenied({
            principal, role: roleFor(principal), decisionId: newDecisionId(), tool: 'call_tool', known: true, rulesFired: ['call_tool.shape'],
          });
        }
        return { content: [{ type: 'text', text: CALL_TOOL_SHAPE_ERROR }], isError: true };
      }
      // declare_intent is the one standard tool reachable as an inner name, with
      // the same validation and result as a direct call (D-18-01).
      if (inner.name === 'declare_intent') return declareIntent(principal, inner.arguments);
      // The SDK drops an own top-level "__proto__" key from a direct call's
      // arguments while it parses the request; drop it here too, so both paths
      // see the same arguments (CT-4). Deeper ones are refused at stage 5, and
      // MCPack's transports refuse the key anywhere before the SDK (ADR-003 §5a).
      let innerArgs = inner.arguments;
      if (Object.hasOwn(innerArgs, '__proto__')) {
        innerArgs = { ...innerArgs };
        Reflect.deleteProperty(innerArgs, '__proto__');
      }
      // An inner call that omits `arguments` is a call that omits them, as a direct call is (21A-17a, B-21A-24).
      const omitted = isPlainObject(args) && args['arguments'] === undefined;
      // The outer request's `_meta` is the inner call's, judged by the inner tool's rule (draft 3.1).
      return callPath(principal, inner.name, omitted ? undefined : innerArgs, signal, operationId, callOpts?.prompt, callerMeta, progress);
    }
    return callPath(principal, name, args, signal, operationId, callOpts?.prompt, callerMeta, progress);
  };

  /**
   * A call on a closing gate (20-11a; draft §5.1 step 1): the generic refusal, decided before the caller or the
   * name is looked at. Recorded until step 8, with evidence on, as a tool-less `denied` record of rule
   * {@link CLOSING_RULE}, when the principal passes the identity check.
   */
  const refuseClosing = async (given: Principal | null | undefined): Promise<CallToolResult> => {
    const decisionId = newDecisionId();
    decisionCounts.denied += 1;
    if (records && closing === 'refusing') {
      const principal = principalAtEntry(given, 'a caller of createGate');
      if (isUsablePrincipal(principal)) {
        await recordDenied({ principal, role: roleFor(principal), decisionId, tool: null, known: false, rulesFired: [CLOSING_RULE] });
      }
    }
    return genericRefusal(decisionId);
  };

  // The closing flag first (§5.1 step 1), before the identity check: a closing copy does no other work for a call.
  const callTool: Gate['callTool'] = (given, name, args, signal, callOpts) => {
    if (closing !== 'open') return refuseClosing(given);
    const done = take();
    return callOpen(given, name, args, signal, callOpts).finally(done);
  };

  const newServer: Gate['newServer'] = (principal, serverOpts) => {
    const implicitHandle = serverOpts?.implicitHandle;
    const protocol = serverOpts?.protocol;
    const server = new Server({ ...serverInfo }, { capabilities: { tools: { listChanged: true } } });
    // The tokens relaying on this connection (draft 3.4): one set per SDK server, so over HTTP, one request's.
    const activeTokens = new Set<string>();
    // The standard surface changed with declare_intent (D-18-01): tell a client
    // that may have cached the old list, where the connection allows a push.
    server.oninitialized = () => {
      server.sendToolListChanged().catch(() => undefined);
    };
    server.setRequestHandler('tools/list', () => ({ tools: toSdkTools(listTools()) }));
    // The SDK asks low-level tools/call handlers to project their results for
    // the connection's era (SEP-2106): a non-object structuredContent gains a
    // JSON text block, and on the 2025 era is wrapped as { result }. Results
    // without structuredContent (every denial, the shape error, the failure
    // text) pass unchanged. No user tool's outputSchema is ever advertised in
    // tools/list, so the advertised schema is undefined.
    //
    // The MRTR hold prompt (18-17), only with holdPrompt 'mrtr': the request's
    // requestState (raw: MCPack's codec verifies it, not an SDK verify hook,
    // so a bad state gets the unknown-hold answer) goes to the call path; a
    // fresh call held at stage 8 is answered with the prompt when this request
    // can show it (MR-4), else with its HeldResult.
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const prompt: HoldPromptCall | undefined = promptHolds ? { requestState: ctx.mcpReq.requestState() } : undefined;
      // The request's `_meta` as the SDK hands it, its envelope keys lifted (21A-21b; draft 3.1); never an operation ID.
      const callerMeta: unknown = ctx.mcpReq._meta;
      const result = await callTool(
        principal,
        request.params.name,
        request.params.arguments,
        ctx.mcpReq.signal,
        {
          implicitHandle,
          callerMeta,
          progress: { notify: (notification) => ctx.mcpReq.notify(notification), active: activeTokens },
          ...(prompt === undefined ? {} : { prompt }),
        },
      );
      const held = prompt?.held;
      // The served revision comes from the transport that built this instance (20-06, S3).
      if (held !== undefined && canPromptHold(servedRevision(protocol, ctx.mcpReq.envelope), ctx.mcpReq.envelope)) {
        return holdPromptResult(mintHoldPromptState(requestStateKey(), held.holdId, held.principal, now(), held.expiresAt));
      }
      return server.projectCallToolResult(result, undefined);
    });
    return server;
  };

  return {
    newServer,
    callTool,
    listTools,
    engine,
    planMetrics: () => planStore.metrics(),
    holdMetrics: () => Object.freeze({ ...sweepCounts }),
    holdEventMetrics: () => opts.holdEventStatus?.(),
    clockMetrics: () => {
      now();
      return Object.freeze({ ...clockState });
    },
    now,
    settleClockRecords({ timeoutMs, failed }) {
      clockSettling = true;
      const waiting = [...clockQueue.map((item) => item.record), ...clockRetries];
      clockQueue.length = 0;
      clockRetries = [];
      // The write in flight is waited for; the rest are handed to the store now, in order, each its last try,
      // unless the store has failed: then they can't be written and aren't tried.
      const handed: Promise<boolean>[] = clockCurrent === null ? [] : [clockCurrent];
      if (!failed) for (const record of waiting) handed.push(commitClock(record));
      const unhanded = failed ? waiting.length : 0;
      return new Promise<ClockSettled>((resolve) => {
        const written = handed.map(() => false);
        let left = handed.length;
        let done = false;
        const finish = (timedOut: boolean): void => {
          if (done) return;
          done = true;
          clearTimeout(deadline);
          const lost = unhanded + written.filter((ok) => !ok).length;
          clockState.recordsLost += lost;
          resolve(Object.freeze({ lost, cause: lost === 0 ? null : failed ? 'failed' : timedOut ? 'timeout' : 'refused' }));
        };
        // Bounded: a stalled fsync or a store that never answers doesn't hold shutdown past its close deadline.
        const deadline = setTimeout(() => finish(true), timeoutMs);
        deadline.unref();
        if (left === 0) finish(false);
        handed.forEach((write, i) => {
          void write.then((ok) => {
            written[i] = ok;
            left -= 1;
            if (left === 0) finish(false);
          });
        });
      });
    },
    async expireAtMark({ mark, to, guard, log }) {
      // Every batch also expects the request's version, so a copy that lost the race writes nothing more (CL-4).
      const { commit, check } = commitsAtReset(store, guard);
      const guarded: StateStore = { ...changingBatches(store, (batch) => batch), commit };
      // The hold sweep at the old mark, whatever the alarm: its normal expired records and events (FU-07). Without
      // the sweep duty's fence (19-FIX-duties I-2): it runs before the duties start, and the request's version guards it.
      const report = await createHoldStore({ store: guarded, contentKey, principalKey, requestKey, now: () => mark, deadLetterMs }).sweep({ loweredFrom: mark });
      sweepCounts.sweeps += 1;
      countSweep(report);
      check(); // The sweep counts an error and goes on.
      const expired = report.expired + (await expirePlansAtReset(guarded, contentKey(), { mark, to }));
      if (await hasSessions(store)) {
        await lowerAnswers(store, contentKey(), { mark, to }, guard);
        await lowerSessions(store, { mark, to }, guard, log);
      }
      return expired;
    },
    legacyPass: (stopIfSuperseded) =>
      runLegacyPass({
        store, holds: holdStore, now, binding: binding(), stopIfSuperseded,
        // A watch copy approves and settles nothing and refuses no call, so its rulebook blocks nothing either.
        ...(mode === 'watch' ? {} : { rules: { policyHash: policy, deadLetterRoles: (tool: string) => deadLetterRolesOf(rulebook, tool) } }),
      }),
    async openCreatedAfter(at) {
      const after = (record: { readonly createdAt?: unknown; readonly expiresAt?: unknown }): boolean =>
        typeof record.createdAt === 'number' && record.createdAt > at && typeof record.expiresAt === 'number' && record.expiresAt > at;
      const plans: string[] = [];
      for await (const [, entry] of store.scan('plan/')) {
        const plan = entry.value as { readonly id?: unknown; readonly status?: unknown; readonly createdAt?: unknown; readonly expiresAt?: unknown };
        if (plan.status !== 'closed' && after(plan) && typeof plan.id === 'string') plans.push(plan.id);
      }
      const holds: string[] = [];
      for await (const [key, entry] of store.scan('hold/')) {
        const hold = entry.value as Parameters<typeof holdStore.holdIdOf>[1] & { readonly status?: unknown; readonly createdAt?: unknown; readonly expiresAt?: unknown };
        if (hold.status !== 'pending' || !after(hold)) continue;
        try {
          holds.push(holdStore.holdIdOf(key, hold));
        } catch {
          holds.push('(unreadable)');
        }
      }
      return { plans, holds };
    },
    decisionMetrics: () => Object.freeze({ ...decisionCounts }),
    // A plan refused at admission for its records' size: its hold's records count at hold time (20-RV-2), the plan's
    // own record at decision time, as a call's records at stage 9 do (20-RV-5).
    recordMetrics: () => {
      const plans = planStore.metrics();
      const atDecision = plans.recordTooLargeAtDecision;
      return Object.freeze({
        ...recordCounts,
        recordTooLargeAtHold: recordCounts.recordTooLargeAtHold + (plans.refusals.record_too_large ?? 0) - atDecision,
        recordTooLargeAtDecision: recordCounts.recordTooLargeAtDecision + atDecision,
      });
    },
    approvals: countedApprovals,
    runsIdle: () => runner.idle(),
    sweepIdle: () => sweeping ?? Promise.resolve(),
    scanRefused: async (given, reason) => {
      const decisionId = newDecisionId();
      // From shutdown's step 8 (20-11a) nothing is recorded: the journal is closing.
      if (closing === 'quiet') return decisionId;
      const principal = principalAtEntry(given, 'a caller of createGate');
      if (!isUsablePrincipal(principal)) return decisionId;
      await recordDenied({
        principal, role: roleFor(principal), decisionId, tool: null, known: false, rulesFired: [`raw_scan.${reason}`],
      });
      return decisionId;
    },
    destroy: () => clearInterval(sweepTimer),
    startClosing: () => {
      if (closing === 'open') closing = 'refusing';
    },
    stopRecording: () => {
      closing = 'quiet';
    },
    isClosing: () => closing !== 'open',
    workIdle: async () => {
      // A decision that finishes may start a run; a run starts no decision.
      do {
        await work.idle();
        await runner.idle();
      } while (work.count > 0);
    },
    settlementsIdle: () => settlements.idle(),
    undecided: () => undecided.count,
    takenIdle: () => {
      const before = taken;
      taken = createWorkCount();
      return before.idle();
    },
    outcomesIdle: () => outcomes.idle(),
    endChecks: () => answers?.endChecks(),
    checksSettled: async () => answers?.settled(),
    responseMetrics: answers?.metrics,
  };
}
