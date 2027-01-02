/**
 * Run on approval (ADR-003 §5.4, §5.8; ADR-004 `CallerStatusCheck`, board
 * item 11; D-18-19, D-18-29; 18-11 task 2): H-1, H-4, H-8 to H-12, RA-1
 * (single copy), RA-2, RA-3, RA-5, RA-6 (state view), RA-8, RA-9 (in-memory
 * bytes), RA-12(a), FU-11 and GN-4, plus the run's handler context, wrap
 * mode's `_meta`, the per-person turn and the sweep of a run whose copy died.
 * MT-7 (21A-24a): a run's result has its `_meta` filtered before it is stored.
 *
 * A real gate over the in-memory store, with a gate clock the test moves by
 * hand. Handlers that must not answer hang on a promise the test releases;
 * handler timeouts are 50 ms of real time. Nothing else waits on a timer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend, createWrapBackend, EXECUTION_META_KEY, IDEMPOTENCY_META_KEY } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { canonicalise } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { memorySealCounterStore, open, seal, SealCounter, sealAd } from '../src/crypto/seal.js';
import { createGate } from '../src/gate.js';
import type { Gate, GateOptions } from '../src/gate.js';
import type { CallerStatusCheck } from '../src/approvals/caller-status.js';
import { callerStatusFor } from '../src/approvals/caller-status.js';
import { approverKeyOf } from '../src/approvals/rule-ar.js';
import type { ApprovalDecisionRequest } from '../src/approvals/rule-ar.js';
import { createRunner, RUN_DEADLINE_MARGIN_MS, RUN_FAILED_TEXT } from '../src/approvals/run.js';
import { holdStatement, jsonDigest, statementDigestOf } from '../src/approvals/statement.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { contentHashOf, createHoldStore, holdKeyOf, holdRulesDigestOf, requestKeyOf, resultKeyOf, TRUNCATED_RESULT_TEXT } from '../src/holds/hold-store.js';
import type { CallHoldRecord, StoredRequest, StoredResult } from '../src/holds/hold-store.js';
import { admissionKeyOfPerson, createPlanStore, planKeyOf, principalDigest, requesterOf } from '../src/plans/plan-store.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import { keyCheckValue } from '../src/keys/index.js';
import { GENERIC_REFUSAL_TEXT, newDecisionId, PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import type { OperationRecord } from '../src/pipeline/reserve.js';
import { CallMemo, createReservationQueue, MAX_QUEUED_PER_PERSON } from '../src/pipeline/stages.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { isToolAllowed, snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CallerEvidenceRecord, HoldEvent, StateStore } from '../src/state/store.js';
import type { MCPackHandlerContext, ToolDefinition } from '../src/types.js';
import { MCPACK_EXIT } from '../src/journal/tool.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';
import {
  BOB as J_BOB,
  LEAD as J_LEAD,
  RULEBOOK as J_RULEBOOK,
  journalEvidence,
  journalHome,
  key as jkey,
  ring as jring,
  startGate,
} from './support/journal-gate.js';
import type { JournalEvidence } from './support/journal-gate.js';

/** Over 1.2 s on a developer machine: room for a runner five times slower than that. */
const SLOW_TEST_TIMEOUT = 30_000;

const ISS = 'https://issuer.example.com';
const TENANT = 'corp/t1';
const person = (subject: string, extra: Partial<Principal> = {}): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT, ...extra });
/** The caller (role agent); BOB approves for finance, CAROL for lead. */
const ALICE = person('person-a');
const BOB = person('person-b');
const CAROL = person('person-c');

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  export_customers: { type: 'object', properties: { segment: { type: 'string' } }, required: ['segment'] },
  wire_funds: { type: 'object', properties: { amount: { type: 'integer', minimum: 0 } }, required: ['amount'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};
const NAMES = Object.keys(SCHEMAS);

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: {
        approvalThreshold: 10_000,
        when: [{ id: 'refund.flagged', arg: '/note', op: 'eq', value: 'flag' }],
        approverRole: 'finance',
      },
      sideEffects: 'once',
      handlerTimeoutMs: 50,
    },
    export_customers: {
      needsPlan: true,
      effect: 'export data',
      hold: { approvalThreshold: 0, approverRole: 'lead' },
      sideEffects: 'none',
      handlerTimeoutMs: 50,
    },
    wire_funds: { needsPlan: true, effect: 'wire', measure: { arg: '/amount', unit: 'USD cents' }, sideEffects: 'once', handlerTimeoutMs: 50 },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: {
        issue_refund: { calls: 20, measure: 1_000_000 },
        export_customers: { calls: 20 },
        wire_funds: { calls: 20, measure: 1_000_000 },
      },
      maxExpiresInSeconds: 7 * 86_400,
    },
  },
};

const ROLES = {
  agent: { tools: ['issue_refund', 'export_customers', 'wire_funds', 'note'] },
  finance: { tools: ['note'] },
  lead: { tools: ['note'] },
  blocked: { tools: ['issue_refund'] },
};

type Json = Record<string, unknown>;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');
const T0 = Date.UTC(2026, 11, 8, 9);
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A test engine whose answer the test sets: allow, deny, a hold for given rules and role, an error, or no answer. */
function testEngine() {
  const state: { mode: 'allow' | 'deny' | 'hold' | 'throw' | 'hang'; rules: string[]; role: string | undefined; scores: Record<string, number> } = {
    mode: 'allow', rules: ['risk.a'], role: 'finance', scores: {},
  };
  const engine: RiskEngine = {
    name: 'test-engine',
    version: '1',
    evaluateCall(ctx) {
      const base = { decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'test-engine', version: '1' }, scores: state.scores };
      switch (state.mode) {
        case 'deny':
          return { ...base, outcome: 'deny', rulesFired: [{ id: 'risk.deny' }] } as Decision;
        case 'hold':
          return { ...base, outcome: 'hold', rulesFired: state.rules.map((id) => ({ id })), hold: { reason: 'test', ...(state.role === undefined ? {} : { approverRole: state.role }) } } as Decision;
        case 'throw':
          throw new Error('engine broke');
        case 'hang':
          return new Promise<Decision>(() => undefined);
        default:
          return { ...base, outcome: 'allow', rulesFired: [] } as Decision;
      }
    },
  };
  return { engine, state };
}

interface FixtureInput {
  /** The rulebook; null for a gate without one. */
  readonly rulebook?: Rulebook | null;
  readonly callerStatus?: CallerStatusCheck;
  readonly riskEngine?: RiskEngine;
  readonly wrap?: (memory: MemoryStateStore) => StateStore;
  readonly requestRing?: ReturnType<typeof testRing>;
  readonly backend?: { backend: GateOptions['backend']; toolDefinitions: readonly ToolDefinition[] };
}

const gates: Gate[] = [];
const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const gate of gates.splice(0)) gate.destroy();
  for (const engine of engines.splice(0)) engine.destroy();
  vi.useRealTimers();
});

/** A wrapper store over `memory` that runs `before` ahead of each commit and keeps the gate clock. */
function around(memory: MemoryStateStore, before: (batch: CommitBatch) => Promise<{ ok: false; conflict: string } | void>): StateStore {
  return {
    durability: memory.durability,
    sharing: memory.sharing,
    clock: memory.clock,
    open: () => memory.open(),
    getMany: memory.getMany,
    get: (k, o) => memory.get(k, o),
    scan: (p, o) => memory.scan(p, o),
    close: () => memory.close(),
    async commit(batch, o) {
      const forced = await before(batch);
      if (forced !== undefined) return forced;
      return memory.commit(batch, o);
    },
  } as StateStore;
}

/** A real gate with the run rulebook; handlers record every call and can hang, fail or answer large. */
function fixture(input: FixtureInput = {}) {
  const calls: { tool: string; args: Json; ctx: MCPackHandlerContext }[] = [];
  const behave: Record<string, (args: Json, ctx: MCPackHandlerContext) => unknown> = {};
  let waiting: (() => void)[] = [];
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: (args: Record<string, unknown>, ctx: MCPackHandlerContext) => {
      calls.push({ tool: name, args, ctx });
      return behave[name] === undefined ? `done ${name}` : behave[name]!(args, ctx);
    },
  }));
  const built = input.backend ?? createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(input.rulebook ?? RULEBOOK, { tools: built.toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const withRulebook = input.rulebook !== null;
  const engine = new MCPackEngine(built.toolDefinitions, { roles });
  engines.push(engine);
  let t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = testRing();
  const request = input.requestRing ?? testRing();
  // The pseudonyms in evidence and on holds and plans (board Q6b; 19-05).
  const principal = testRing();
  const roleMap: Record<string, string> = { 'person-a': 'agent', 'person-b': 'finance', 'person-c': 'lead' };
  const options: GateOptions = {
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => roleMap[p.subject],
    backend: built.backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'run-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    ...(withRulebook ? { rulebook: rb, policyHash: policyHash(rb) } : {}),
    store: input.wrap === undefined ? memory : input.wrap(memory),
    contentKey: () => content,
    principalKey: () => principal,
    requestKey: () => request,
    holdSweepMs: 0,
    ...(input.callerStatus === undefined ? {} : { callerStatus: input.callerStatus }),
    ...(input.riskEngine === undefined ? {} : { riskEngine: input.riskEngine }),
  };
  const gate = createGate(options);
  gates.push(gate);
  const signal = new AbortController().signal;
  const f = {
    gate,
    options,
    memory,
    content,
    principal,
    request,
    rulebook: rb,
    roleMap,
    calls,
    behave,
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    /** From now on the tool's handler waits until {@link release}. */
    hang(tool: string, answer: unknown = `done ${tool}`) {
      behave[tool] = () => new Promise((resolve) => waiting.push(() => resolve(answer)));
    },
    release() {
      for (const go of waiting.splice(0)) go();
      waiting = [];
    },
    call: (principal: Principal, tool: string, args: Json) => gate.callTool(principal, tool, args, signal),
    async declare(principal: Principal, tools: readonly string[], extra: Json = {}): Promise<Json> {
      return json(await gate.callTool(principal, 'declare_intent', { goal: 'run it', tools, ...extra }, signal));
    },
    async planHandle(tools: readonly string[] = ['issue_refund'], extra: Json = {}, principal: Principal = ALICE): Promise<string> {
      const reply = await f.declare(principal, tools, extra);
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    async held(tool: string, args: Json, principal: Principal = ALICE): Promise<string> {
      const reply = json(await f.call(principal, tool, args));
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    async record(holdId: string): Promise<CallHoldRecord> {
      return (await memory.get<CallHoldRecord>(holdKeyOf(content, holdId)))!.value;
    },
    async decide(approver: Principal, holdId: string, decision: 'approve' | 'deny' = 'approve', extra: Partial<ApprovalDecisionRequest> = {}) {
      const statementDigest = (await f.record(holdId)).statementDigest;
      return gate.approvals.decide(approver, holdId, { decision, statementDigest, ...extra });
    },
    async plan(handle: string): Promise<PlanRecord> {
      return (await memory.get<PlanRecord>(planKeyOf(content, handle)))!.value;
    },
    async scan<T>(prefix: string): Promise<[string, T][]> {
      const out: [string, T][] = [];
      for await (const [key, entry] of memory.scan(prefix)) out.push([key, entry.value as T]);
      return out;
    },
    async evidence(): Promise<CallerEvidenceRecord[]> {
      return (await f.scan<CallerEvidenceRecord>('evidence/')).map(([, v]) => v);
    },
    async events(): Promise<HoldEvent[]> {
      return (await f.scan<HoldEvent>('outbox/')).map(([, v]) => v);
    },
    /** Wait for every run in flight, results arriving late included. */
    async settled() {
      for (let i = 0; i < 3; i += 1) {
        await tick();
        await gate.runsIdle();
      }
    },
  };
  return f;
}

const REFUND = (handle: string, extra: Json = {}): Json => ({ invoice_id: 'inv-42', amount: 20_000, plan_handle: handle, ...extra });

// ─── The run itself ───

describe('run on approval: the gate runs an approved hold once', () => {
  it('RA-5: the approval and authorized records are in the store before the upstream sees the call', async () => {
    const f = fixture();
    let holdId = '';
    let seen: string[] = [];
    f.behave.issue_refund = async () => {
      seen = (await f.evidence()).filter((e) => e.holdId === holdId).map((e) => e.phase).sort();
      return 'refunded';
    };
    holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(seen).toEqual(['approval', 'authorized', 'held']);
    // Once it ran, the completion record follows.
    expect((await f.evidence()).filter((e) => e.holdId === holdId).map((e) => e.phase).sort()).toEqual(['approval', 'authorized', 'completed', 'held']);
  });

  it('RA-8: the run happens under the caller\'s stored principal with its token long expired; evidence names the original principal and the approver; the handler gets trigger, IDs and the idk2 key', async () => {
    const caller = person('person-a', { tokenExpiresAt: Math.floor(T0 / 1000) - 86_400 });
    const f = fixture();
    let seenEvidence: CallerEvidenceRecord[] = [];
    f.behave.issue_refund = async () => {
      seenEvidence = await f.evidence();
      return 'refunded';
    };
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle(['issue_refund'], {}, caller)), caller);
    f.advance(3600_000 - 1);
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls).toHaveLength(1);
    const [{ ctx, args }] = f.calls as [(typeof f.calls)[number]];
    expect(args).toEqual({ amount: 20_000, invoice_id: 'inv-42' });
    expect(ctx).toMatchObject({ toolName: 'issue_refund', principal: caller, role: 'agent', trigger: 'approval', holdId, attempt: 1 });
    expect(ctx.idempotencyKey).toMatch(/^mcpack-idk2-[A-Za-z0-9_-]{22}$/);
    expect(ctx.executionId).toMatch(/^exe_[A-Za-z0-9_-]{22}$/);
    expect(Object.isFrozen(ctx)).toBe(true);
    // RA-5: both records were durable before the handler ran.
    const phases = seenEvidence.filter((e) => e.holdId === holdId).map((e) => e.phase).sort();
    expect(phases).toEqual(['approval', 'authorized', 'held']);
    const authorized = seenEvidence.find((e) => e.phase === 'authorized')!;
    expect(authorized.decisionId).toBe(ctx.decisionId);
    expect(authorized.principalKey).toBe(principalDigest(f.principal, caller));
    expect(authorized.approval!.approverKey).toBe(approverKeyOf(f.principal, BOB));
    expect(authorized.rulesFired).toEqual(['hold.run']);
    // The stored result, and the hold's final state; check-backs return it and never run it again.
    expect(textOf(await f.call(caller, 'issue_refund', { hold_id: holdId }))).toBe('refunded');
    expect(textOf(await f.call(caller, 'issue_refund', { hold_id: holdId }))).toBe('refunded');
    expect(f.calls).toHaveLength(1);
    const record = await f.record(holdId);
    expect(record).toMatchObject({ status: 'completed', decided: { decision: 'approve', approverRole: 'finance' } });
    expect(record.executions).toEqual([expect.objectContaining({ id: ctx.executionId, attempt: 1, outcome: 'completed' })]);
    // The idempotency key appears nowhere in the clear: not in the agent's answers, events or evidence.
    const everything = JSON.stringify([...(await f.scan('')).map(([k, v]) => [k, v])]);
    expect(everything).not.toContain(ctx.idempotencyKey!);
    const events = (await f.events()).filter((e) => e.holdId === holdId).map((e) => `${e.type}:${e.status}`).sort();
    expect(events).toEqual(['hold.completed:completed', 'hold.created:pending', 'hold.decided:executing']);
  });

  it('RA-6 (state view): the stored request is gone from the state view when the hold is final; the run charges only the hold\'s own plan, once (H-2, run part)', async () => {
    const f = fixture();
    const a = await f.planHandle();
    const b = await f.planHandle();
    const holdA = await f.held('issue_refund', REFUND(a));
    const holdB = await f.held('issue_refund', REFUND(b));
    expect(holdA).not.toBe(holdB);
    const plans = () => f.scan<PlanRecord>('plan/');
    expect(await f.decide(BOB, holdB)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const used = (await plans()).map(([, p]) => p.used.issue_refund!.calls).sort();
    expect(used).toEqual([0, 1]);
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdB)))).toBeUndefined();
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdA)))).toBeDefined();
    // Denied, refused and expired holds lose their stored request too.
    expect(await f.decide(BOB, holdA, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdA)))).toBeUndefined();
    expect((await f.scan('hold-request/')).length).toBe(0);
  });

  it('RA-2: an upstream timeout → uncertain, still charged, never run again; the check-back says so; the hold is a dead letter that keeps its request', async () => {
    const f = fixture();
    f.hang('issue_refund');
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    // While it runs, the check-back says approved and running.
    expect(plain(json(await f.call(ALICE, 'issue_refund', { hold_id: holdId })).message as string)).toMatch(/^HELD: This call was approved and is running/);
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('uncertain');
    expect(record.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'handler_timeout' });
    expect(record.deadLetterUntil).toBe(f.now() + 7 * 86_400_000);
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeDefined();
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
    const back = json(await f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    expect(back.status).toBe('uncertain');
    expect((await f.events()).filter((e) => e.type === 'hold.uncertain')).toEqual([expect.objectContaining({ holdId, status: 'uncertain' })]);
    // Nothing runs it again: the same approval repeated gets the status, another one already_decided,
    // and no sweep or time starts it.
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'uncertain' });
    f.roleMap['person-e'] = 'finance';
    expect(await f.decide(person('person-e'), holdId)).toEqual({ ok: false, reason: 'already_decided' });
    f.advance(86_400_000);
    await f.settled();
    expect(f.calls).toHaveLength(1);
    const op = (await f.memory.get<OperationRecord>(record.executions[0]!.opKey))!.value;
    expect(op.status).toBe('uncertain');
  });

  it('RA-12(a): execution 1 uncertain, an operator re-dispatch running, then execution 1\'s late result: it settles execution 1 only; the request stays; execution 2 past its deadline is swept uncertain', async () => {
    const f = fixture();
    f.hang('issue_refund', 'late refund');
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const key = holdKeyOf(f.content, holdId);
    const read = (await f.memory.get<CallHoldRecord>(key))!;
    expect(read.value.status).toBe('uncertain');
    // An operator re-dispatch (18-12) as it leaves the hold: a second execution running.
    const second = { ...read.value.executions[0]!, id: 'exe_second', attempt: 2, outcome: 'running' as const, deadline: f.now() + 1000, errorClass: undefined };
    await f.memory.commit({
      expect: { [key]: read.version },
      put: { [key]: { ...read.value, status: 'executing', executions: [read.value.executions[0]!, second] } },
    });
    f.release();
    await f.settled();
    const after = await f.record(holdId);
    expect(after.status).toBe('executing');
    expect(after.executions.map((e) => e.outcome)).toEqual(['completed', 'running']);
    expect(await f.memory.get(requestKeyOf(key))).toBeDefined();
    expect(await f.memory.get(resultKeyOf(key))).toBeUndefined();
    const late = (await f.evidence()).find((e) => e.phase === 'completed' && e.holdId === holdId)!;
    expect(late.rulesFired).toEqual(['hold.completed', 'hold.earlier_execution']);
    // Execution 2 never answers (its copy died): past its deadline the sweep marks it uncertain, a dead letter again.
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: () => f.now() });
    expect((await holds.sweep()).uncertain).toBe(0);
    f.advance(1000);
    expect((await holds.sweep()).uncertain).toBe(1);
    const swept = await f.record(holdId);
    expect(swept.status).toBe('uncertain');
    expect(swept.executions[1]).toMatchObject({ outcome: 'uncertain', errorClass: 'copy_died' });
    expect(await f.memory.get(requestKeyOf(key))).toBeDefined();
    expect(f.calls).toHaveLength(1);
  });

  it('a late result of the latest execution completes the hold: its result is stored and the request deleted', async () => {
    const f = fixture();
    f.hang('issue_refund', 'finally');
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await f.decide(BOB, holdId);
    await f.settled();
    expect((await f.record(holdId)).status).toBe('uncertain');
    f.release();
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('completed');
    expect(record.executions[0]).toMatchObject({ outcome: 'completed', errorClass: 'handler_timeout' });
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('finally');
    expect((await f.memory.get<OperationRecord>(record.executions[0]!.opKey))!.value.status).toBe('completed');
  });

  it('a late result that arrives while the timeout\'s own write waits at the lock settles after it: the hold ends completed', async () => {
    let held: Promise<void> | undefined;
    let go: (() => void) | undefined;
    let reached: (() => void) | undefined;
    const atLock = new Promise<void>((resolve) => (reached = resolve));
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          const marksUncertain = Object.values(batch.put).some((v) => (v as { status?: string } | null)?.status === 'uncertain');
          if (held === undefined && marksUncertain) {
            held = new Promise<void>((resolve) => (go = resolve));
            reached!();
            await held;
          }
        }),
    });
    f.hang('issue_refund', 'arrived late');
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await atLock;
    // The timeout's write is at the lock; the result arrives now.
    f.release();
    await tick();
    await tick();
    go!();
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('completed');
    expect(record.executions[0]).toMatchObject({ outcome: 'completed', errorClass: 'handler_timeout' });
    expect((await f.memory.get<OperationRecord>(record.executions[0]!.opKey))!.value.status).toBe('completed');
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('arrived late');
  });

  it('RA-3: a tool error result for a sideEffects none tool → failed, the check-back returns the stored error, usage released; for any other tool → uncertain (tool_error), a dead letter with the error stored', async () => {
    const f = fixture();
    f.behave.export_customers = () => ({ content: [{ type: 'text', text: 'export failed' }], isError: true });
    f.behave.issue_refund = () => ({ content: [{ type: 'text', text: 'card declined' }], isError: true });
    const exportPlan = await f.planHandle(['export_customers']);
    const exportHold = await f.held('export_customers', { segment: 'all', plan_handle: exportPlan });
    expect(await f.decide(CAROL, exportHold)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect((await f.record(exportHold)).status).toBe('failed');
    const back = await f.call(ALICE, 'export_customers', { hold_id: exportHold });
    expect(back).toEqual({ content: [{ type: 'text', text: 'export failed' }], isError: true });
    expect((await f.plan(exportPlan)).used.export_customers).toEqual({ calls: 0, measure: 0 });
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, exportHold)))).toBeUndefined();

    const refundPlan = await f.planHandle();
    const refundHold = await f.held('issue_refund', REFUND(refundPlan));
    expect(await f.decide(BOB, refundHold)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const record = await f.record(refundHold);
    expect(record.status).toBe('uncertain');
    expect(record.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, refundHold)))).toBeDefined();
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, refundHold)))).toBeDefined();
    expect((await f.plan(refundPlan)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
    expect(json(await f.call(ALICE, 'issue_refund', { hold_id: refundHold })).status).toBe('uncertain');
  });

  it('GN-4: export_customers (sideEffects none) times out → failed, no dead letter, no hold.uncertain event, usage released; a held export over 8 KiB is stored truncated as documented', async () => {
    const f = fixture();
    f.hang('export_customers');
    const handle = await f.planHandle(['export_customers']);
    const holdId = await f.held('export_customers', { segment: 'all', plan_handle: handle });
    expect(await f.decide(CAROL, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('failed');
    expect(record.deadLetterUntil).toBeUndefined();
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
    expect((await f.events()).some((e) => e.type === 'hold.uncertain')).toBe(false);
    expect((await f.plan(handle)).used.export_customers).toEqual({ calls: 0, measure: 0 });
    const back = await f.call(ALICE, 'export_customers', { hold_id: holdId });
    expect(back.isError).toBe(true);
    expect(plain(textOf(back))).toBe(RUN_FAILED_TEXT);
    // A late answer changes nothing: the read is over.
    f.release();
    await f.settled();
    expect((await f.record(holdId)).status).toBe('failed');

    // A large export: kept cut to 8 KiB, marked, with its full length.
    const g = fixture();
    const big = 'row,'.repeat(5000);
    g.behave.export_customers = () => big;
    const id = await g.held('export_customers', { segment: 'all', plan_handle: await g.planHandle(['export_customers']) });
    await g.decide(CAROL, id);
    await g.settled();
    const stored = (await g.memory.get<StoredResult>(resultKeyOf(holdKeyOf(g.content, id))))!.value;
    expect(stored.truncated).toBe(true);
    expect(stored.bytes).toBeGreaterThan(20_000);
    const result = await g.call(ALICE, 'export_customers', { hold_id: id });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8 * 1024);
    expect((result.content[1] as { text: string }).text).toBe(TRUNCATED_RESULT_TEXT(stored.bytes));
    expect((result.content[0] as { text: string }).text.startsWith('row,row,')).toBe(true);
  });
});

// ─── Checks 2 to 7 ───

describe('run on approval: the checks', () => {
  it('H-1: an approval after the plan became unusable (closed, or its expiry passed while the hold is live) → refused, plan_expired; nothing runs, nothing is charged; after the plan\'s own expiry the hold is expired first', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    const [[planKey, plan]] = (await f.scan<PlanRecord>('plan/')) as [[string, PlanRecord]];
    const found = (await f.memory.get(planKey))!;
    await f.memory.commit({ expect: { [planKey]: found.version }, put: { [planKey]: { ...plan, status: 'closed' } } });
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'plan_expired' });
    expect(f.calls).toHaveLength(0);
    expect(plain(json(await f.call(ALICE, 'issue_refund', { hold_id: holdId })).message as string)).toBe(PLAN_HINT_TEXTS.expired);

    const g = fixture();
    const h2 = await g.planHandle();
    const hold2 = await g.held('issue_refund', REFUND(h2));
    const [[key2, plan2]] = (await g.scan<PlanRecord>('plan/')) as [[string, PlanRecord]];
    await g.memory.commit({ expect: { [key2]: (await g.memory.get(key2))!.version }, put: { [key2]: { ...plan2, expiresAt: g.now() } } });
    expect(await g.decide(BOB, hold2)).toEqual({ ok: true, status: 'refused', refusal: 'plan_expired' });
    expect((await g.plan(h2)).used.issue_refund).toEqual({ calls: 0, measure: 0 });

    // The natural order: a hold never outlives its plan, so after the plan's expiry the hold has expired.
    const h3 = await g.planHandle(['issue_refund'], { expires_in_seconds: 60 });
    const hold3 = await g.held('issue_refund', REFUND(h3));
    g.advance(60_000);
    expect(await g.decide(BOB, hold3)).toEqual({ ok: false, reason: 'expired' });
    expect(g.calls).toHaveLength(0);
  });

  it('21A-19: an approval whose plan carries watch (a plan a watch copy approved) → refused, plan_expired, rule plan.watch_only; nothing runs, nothing is charged', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    const [[planKey, plan]] = (await f.scan<PlanRecord>('plan/')) as [[string, PlanRecord]];
    await f.memory.commit({ expect: { [planKey]: (await f.memory.get(planKey))!.version }, put: { [planKey]: { ...plan, watch: { wouldBe: null } } } });
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'plan_expired' });
    expect(f.calls).toHaveLength(0);
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 0, measure: 0 });
    expect((await f.evidence()).some((e) => e.rulesFired.includes('plan.watch_only'))).toBe(true);
  });

  it('H-4: an approval after a policy change → refused, policy_changed; nothing runs; the check-back tells the agent to declare a new plan', async () => {
    const f = fixture();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    // The same store and keys under a changed rulebook: another policy hash.
    const changed: Rulebook = { ...RULEBOOK, tools: { ...RULEBOOK.tools, note: { needsPlan: false, effect: 'note' } } };
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const toolDefinitions = NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as ToolDefinition['inputSchema'] }));
    const rb = normaliseRulebook(changed, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    expect(policyHash(rb)).not.toBe(f.options.policyHash);
    const g = createGate({ ...f.options, rulebook: rb, policyHash: policyHash(rb) });
    gates.push(g);
    const statementDigest = (await f.record(holdId)).statementDigest;
    expect(await g.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({
      ok: true,
      status: 'refused',
      refusal: 'policy_changed',
    });
    expect(f.calls).toHaveLength(0);
    expect(plain(json(await g.callTool(ALICE, 'issue_refund', { hold_id: holdId }, new AbortController().signal)).message as string)).toBe(
      PLAN_HINT_TEXTS.expired,
    );
  });

  it('H-8: the caller-status hook says false → refused, caller_inactive; nothing runs, nothing is charged; evidence has caller.inactive; the check-back gets the generic refusal', async () => {
    const f = fixture({ callerStatus: async () => false });
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
    expect(f.calls).toHaveLength(0);
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 0, measure: 0 });
    expect((await f.scan('op/')).length).toBe(0);
    const completed = (await f.evidence()).find((e) => e.phase === 'completed' && e.holdId === holdId)!;
    expect(completed.rulesFired).toEqual(['hold.caller_inactive', 'caller.inactive']);
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('H-9: the hook throws → caller_check_unavailable, no grant, the hold stays pending, evidence has caller.check_unavailable, nothing runs; once it recovers, a new approval decides normally', async () => {
    let broken = true;
    const f = fixture({
      callerStatus: async () => {
        if (broken) throw new Error('directory unreachable');
        return true;
      },
    });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: false, reason: 'caller_check_unavailable' });
    expect((await f.record(holdId)).status).toBe('pending');
    expect((await f.scan('hold-grant/')).length).toBe(0);
    expect((await f.evidence()).find((e) => e.phase === 'approval')!.rulesFired).toEqual(['caller.check_unavailable']);
    expect(f.calls).toHaveLength(0);
    broken = false;
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls).toHaveLength(1);
  });

  it('H-10: the hook gets the caller\'s stored principal, the tool and the stored role, never the approver\'s and never inside a commit; a hold changed while it ran → start again from check 1, one run', async () => {
    let committing = false;
    let bumped = false;
    const asked: [Principal, Json, boolean][] = [];
    let memoryRef: MemoryStateStore | undefined;
    let holdKey = '';
    const f = fixture({
      wrap: (memory) => {
        memoryRef = memory;
        return around(memory, async () => {
          committing = true;
          await Promise.resolve();
          committing = false;
        });
      },
      callerStatus: async (principal, call) => {
        asked.push([principal, { ...call }, committing]);
        if (!bumped) {
          // Another copy changes the hold while the hook runs.
          bumped = true;
          const read = (await memoryRef!.get(holdKey))!;
          await memoryRef!.commit({ expect: { [holdKey]: read.version }, put: { [holdKey]: read.value } });
        }
        return true;
      },
    });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    holdKey = holdKeyOf(f.content, holdId);
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(asked).toEqual([[ALICE, { tool: 'issue_refund', role: 'agent' }, false]]);
    expect(f.calls).toHaveLength(1);
    expect((await f.events()).filter((e) => e.type === 'hold.decided')).toHaveLength(1);
  });

  it('H-10: under 100 forced conflicts within 30 s the hook is called once for that decision; past 30 s it is asked again', async () => {
    let conflicts = 0;
    let asked = 0;
    let spread = false;
    let advance: (ms: number) => void = () => undefined;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          const starting = Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'));
          if (starting && conflicts < 100) {
            conflicts += 1;
            if (spread) advance(1000);
            return { ok: false, conflict: 'version:hold/forced' };
          }
        }),
      callerStatus: async () => {
        asked += 1;
        return true;
      },
    });
    advance = (ms) => f.advance(ms);
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    expect(conflicts).toBe(100);
    expect(asked).toBe(1);
    await f.settled();
    expect(f.calls).toHaveLength(1);

    // With every conflict a second of gate time apart, the answer is reused for 30 s, then asked again.
    const second = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-43' }));
    conflicts = 0;
    asked = 0;
    spread = true;
    expect(await f.decide(BOB, second)).toEqual({ ok: true, status: 'executing' });
    // 100 conflicts a second apart: asked at 0, 30, 60 and 90 s.
    expect(asked).toBe(4);
    await f.settled();
  });

  it('H-11: with no hook the call runs on approval, the caller\'s token long expired (the residual risk ADR-003 §5.4 documents)', async () => {
    const expired = person('person-a', { tokenExpiresAt: 1 });
    const f = fixture();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle(['issue_refund'], {}, expired)), expired);
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls.map((c) => c.ctx.principal)).toEqual([expired]);
  });

  it('H-12: the rules changed while pending: the engine now denies → rules_changed, nothing runs or is charged, the check-back has the fixed text; the same hold again runs; other rules or another role → rules_changed', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    const handle = await f.planHandle(['wire_funds']);
    const wire = (amount: number) => ({ amount, plan_handle: handle });
    const denied = await f.held('wire_funds', wire(100));
    const same = await f.held('wire_funds', wire(101));
    const otherRules = await f.held('wire_funds', wire(102));
    const otherRole = await f.held('wire_funds', wire(103));
    expect((await f.record(same)).holdRulesDigest).toBe(holdRulesDigestOf({ rules: null, engine: ['risk.a'] }));

    state.mode = 'deny';
    expect(await f.decide(BOB, denied)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    expect(plain(json(await f.call(ALICE, 'wire_funds', { hold_id: denied })).message as string)).toBe(
      'The rules changed after this call was approved, so it did not run.',
    );
    state.mode = 'hold';
    expect(await f.decide(BOB, same)).toEqual({ ok: true, status: 'executing' });
    state.rules = ['risk.a', 'risk.b'];
    expect(await f.decide(BOB, otherRules)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    state.rules = ['risk.a'];
    state.role = 'lead';
    expect(await f.decide(BOB, otherRole)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    await f.settled();
    expect(f.calls.map((c) => c.args.amount)).toEqual([101]);
    expect((await f.plan(handle)).used.wire_funds).toEqual({ calls: 1, measure: 101 });
  });

  it('H-12: a rule-engine re-check whose fired rules grew (the cumulative window moved while pending) → rules_changed; the hook saying no is caller_inactive, never rules_changed', async () => {
    const f = fixture();
    const handle = await f.planHandle();
    // Held for the flag alone: 6,000 is under the 10,000 threshold.
    const flagged = await f.held('issue_refund', REFUND(handle, { amount: 6_000, note: 'flag' }));
    expect((await f.record(flagged)).holdRulesDigest).toBe(holdRulesDigestOf({ rules: ['refund.flagged'] }));
    // Meanwhile 5,000 more on the same invoice ran: now the threshold fires too.
    expect(textOf(await f.call(ALICE, 'issue_refund', REFUND(handle, { amount: 5_000 })))).toBe('done issue_refund');
    expect(await f.decide(BOB, flagged)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });

    const g = fixture({ callerStatus: async () => false });
    const id = await g.held('issue_refund', REFUND(await g.planHandle()));
    expect(await g.decide(BOB, id)).toEqual({ ok: true, status: 'refused', refusal: 'caller_inactive' });
  });

  it('H-12: an engine timeout or error → engine_unavailable; the hold stays pending, and a later approval decides normally', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    const handle = await f.planHandle(['wire_funds']);
    const holdId = await f.held('wire_funds', { amount: 100, plan_handle: handle });
    state.mode = 'throw';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: false, reason: 'engine_unavailable' });
    expect((await f.record(holdId)).status).toBe('pending');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    state.mode = 'hang';
    const pending = f.decide(BOB, holdId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual({ ok: false, reason: 'engine_unavailable' });
    vi.useRealTimers();
    expect((await f.evidence()).filter((e) => e.phase === 'approval').map((e) => e.rulesFired[0])).toEqual([
      'approval.engine_unavailable',
      'approval.engine_unavailable',
    ]);
    state.mode = 'hold';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls).toHaveLength(1);
  });

  it('check 5 and check 6: the stored principal\'s current role can\'t see the tool → tool_not_available; the plan\'s limits spent → over_limits', async () => {
    const f = fixture();
    const handle = await f.planHandle(['issue_refund'], { limits: { issue_refund: { max_calls: 1 } } });
    const holdId = await f.held('issue_refund', REFUND(handle));
    f.roleMap['person-a'] = 'lead';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'tool_not_available' });
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe('Unknown tool: issue_refund');
    f.roleMap['person-a'] = 'agent';
    const second = await f.held('issue_refund', REFUND(handle, { invoice_id: 'inv-43' }));
    expect(textOf(await f.call(ALICE, 'issue_refund', REFUND(handle, { invoice_id: 'inv-44', amount: 10 })))).toBe('done issue_refund');
    expect(await f.decide(BOB, second)).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
    expect(plain(json(await f.call(ALICE, 'issue_refund', { hold_id: second })).message as string)).toBe(PLAN_HINT_TEXTS.over_limits);
  });

  it('check 2: a request sealed under a key this copy lacks → request_key_unavailable, pending; one that doesn\'t open or match → request_unreadable, never run', async () => {
    const f = fixture();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    const other = testRing();
    const g = createGate({ ...f.options, requestKey: () => ({ ...other, active: { ...other.active, id: 'other' }, byId: () => undefined }) });
    gates.push(g);
    const statementDigest = (await f.record(holdId)).statementDigest;
    expect(await g.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({
      ok: false,
      reason: 'request_key_unavailable',
    });
    expect((await f.record(holdId)).status).toBe('pending');

    // Another hold's sealed request copied into this one's place fails to open (associated data).
    const otherHold = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-43' }));
    const key = requestKeyOf(holdKeyOf(f.content, holdId));
    const copied = (await f.memory.get(requestKeyOf(holdKeyOf(f.content, otherHold))))!.value;
    await f.memory.commit({ expect: { [key]: (await f.memory.get(key))!.version }, put: { [key]: copied } });
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    // A request that is gone reads the same.
    const gone = requestKeyOf(holdKeyOf(f.content, otherHold));
    await f.memory.commit({ expect: { [gone]: (await f.memory.get(gone))!.version }, put: { [gone]: null } });
    expect(await f.decide(BOB, otherHold)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    expect(f.calls).toHaveLength(0);
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('a start batch the store refuses: record_too_large is a refused decision, any other refusal an error; the hold stays pending', async () => {
    let answer: string | undefined = 'record_too_large';
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (answer !== undefined && Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'))) return { ok: false, conflict: answer };
        }),
    });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: false, reason: 'record_too_large' });
    answer = 'batch_too_large';
    await expect(f.decide(BOB, holdId)).rejects.toThrow(/^MCPack: the approval could not be recorded/);
    expect((await f.record(holdId)).status).toBe('pending');
    answer = undefined;
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
  });
});

// ─── RA-1: at most once ───

describe('RA-1 (single copy): at most once', () => {
  it('RA-1: two approvers at once, with 100 concurrent check-backs → one upstream effect and one executing transition', async () => {
    const f = fixture({ rulebook: { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, hold: { ...RULEBOOK.tools.issue_refund!.hold!, alsoApprovedBy: ['lead'] } } } } });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    const statementDigest = (await f.record(holdId)).statementDigest;
    const decide = (who: Principal) => f.gate.approvals.decide(who, holdId, { decision: 'approve', statementDigest });
    const checkBacks = Array.from({ length: 100 }, () => f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    const answers = await Promise.all([decide(BOB), decide(CAROL)]);
    await Promise.all(checkBacks);
    expect(answers.map((a) => (a.ok ? a.status : a.reason)).sort()).toEqual(['already_decided', 'executing']);
    await f.settled();
    expect(f.calls).toHaveLength(1);
    expect((await f.events()).filter((e) => e.type === 'hold.decided' && e.status === 'executing')).toHaveLength(1);
    expect((await f.scan('hold-grant/')).length).toBe(1);
  });

  /**
   * Takes away the two records a start batch also expects but that a hold can be without: its dedupe entry and the
   * person's admission record. What is left to stop a second run is the hold's version and its grant.
   */
  const withoutSideRecords = async (f: ReturnType<typeof fixture>, holdId: string): Promise<void> => {
    const { dedupeKey, userKey } = await f.record(holdId);
    for (const key of [dedupeKey, admissionKeyOfPerson(userKey)]) {
      await f.memory.commit({ expect: { [key]: (await f.memory.get(key))!.version }, put: { [key]: null } });
    }
  };

  it('RA-1: the hold\'s version and its grant stop the second of two approvers at once, with no other record of the hold to conflict on → one run', async () => {
    const f = fixture({ rulebook: { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, hold: { ...RULEBOOK.tools.issue_refund!.hold!, alsoApprovedBy: ['lead'] } } } } });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await withoutSideRecords(f, holdId);
    const answers = await Promise.all([f.decide(BOB, holdId), f.decide(CAROL, holdId)]);
    expect(answers.map((a) => (a.ok ? a.status : a.reason)).sort()).toEqual(['already_decided', 'executing']);
    await f.settled();
    expect(f.calls).toHaveLength(1);
    expect((await f.record(holdId)).executions).toHaveLength(1);
  });

  it('RA-1: a denial that lands while the start batch waits at the lock → the hold\'s version stops the batch; nothing runs', async () => {
    let gate: (() => void) | undefined;
    let reached: (() => void) | undefined;
    const atLock = new Promise<void>((resolve) => (reached = resolve));
    const f = fixture({
      rulebook: { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, hold: { ...RULEBOOK.tools.issue_refund!.hold!, alsoApprovedBy: ['lead'] } } } },
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (gate === undefined && Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'))) {
            const waiting = new Promise<void>((resolve) => (gate = resolve));
            reached!();
            await waiting;
          }
        }),
    });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await withoutSideRecords(f, holdId);
    const approval = f.decide(BOB, holdId);
    await atLock;
    expect(await f.decide(CAROL, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    gate!();
    expect(await approval).toEqual({ ok: false, reason: 'already_decided' });
    await f.settled();
    expect(f.calls).toHaveLength(0);
    expect((await f.record(holdId)).status).toBe('denied');
  });

  it('RA-1: a stale budget: another writer spends the plan\'s last unit while the start batch waits at the lock → it conflicts, re-checks, refuses with over_limits; the total never exceeds the budget', async () => {
    let gate: (() => void) | undefined;
    let reached: (() => void) | undefined;
    const atLock = new Promise<void>((resolve) => (reached = resolve));
    let paused = false;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (!paused && Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'))) {
            paused = true;
            reached!();
            await new Promise<void>((resolve) => (gate = resolve));
          }
        }),
    });
    const handle = await f.planHandle(['issue_refund'], { limits: { issue_refund: { max_calls: 1 } } });
    const holdId = await f.held('issue_refund', REFUND(handle));
    const decision = f.decide(BOB, holdId);
    await atLock;
    // Another copy spends the plan's only call.
    const [[planKey, plan]] = (await f.scan<PlanRecord>('plan/')) as [[string, PlanRecord]];
    await f.memory.commit({
      expect: { [planKey]: (await f.memory.get(planKey))!.version },
      put: { [planKey]: { ...plan, used: { ...plan.used, issue_refund: { calls: 1, measure: 500 } } } },
    });
    gate!();
    expect(await decision).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 500 });
    expect(f.calls).toHaveLength(0);
  });

  it('RA-1: a start batch that reaches the lock past the hold\'s expiry is refused by notAfter; the next pass finds it expired', async () => {
    let advance: (ms: number) => void = () => undefined;
    let moved = false;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (!moved && Object.keys(batch.put).some((k) => k.startsWith('hold-grant/'))) {
            moved = true;
            advance(600_000);
          }
        }),
    });
    advance = (ms) => f.advance(ms);
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle(['issue_refund'], { expires_in_seconds: 600 })));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: false, reason: 'expired' });
    expect(moved).toBe(true);
    expect((await f.record(holdId)).status).toBe('expired');
    expect(f.calls).toHaveLength(0);
  });
});

// ─── RA-9: nothing unkeyed derived from the arguments ───

describe('RA-9 (in-memory bytes)', () => {
  it('RA-9: after held calls with low-entropy arguments are approved, denied and expired, the store holds no raw argument outside the declared facts, no unkeyed digest of an argument, request or requester, and no salt', async () => {
    const f = fixture();
    const handle = await f.planHandle(['issue_refund'], { expires_in_seconds: 3600 });
    const cases = [
      { invoice_id: 'inv-7', amount: 12_345 },
      { invoice_id: 'inv-8', amount: 15_000 },
      { invoice_id: 'inv-9', amount: 18_200 },
    ];
    const ids: string[] = [];
    const salts: string[] = [];
    for (const args of cases) {
      const id = await f.held('issue_refund', { ...args, plan_handle: handle });
      ids.push(id);
      const record = await f.record(id);
      const sealed = (await f.memory.get<string>(requestKeyOf(holdKeyOf(f.content, id))))!.value;
      const stored = JSON.parse(Buffer.from(open(f.request, sealed, sealAd('request', id, record.contentHash))).toString()) as StoredRequest;
      salts.push(stored.requestSalt, stored.requesterSalt, stored.idempotencyKey);
    }
    expect(await f.decide(BOB, ids[0]!)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(await f.decide(BOB, ids[1]!, 'deny')).toEqual({ ok: true, status: 'denied' });
    f.advance(3600_000);
    expect(await f.decide(BOB, ids[2]!)).toEqual({ ok: false, reason: 'expired' });

    const all = await f.scan<unknown>('');
    const text = JSON.stringify(all);
    // No salt and no idempotency key in the clear.
    for (const salt of salts) expect(text).not.toContain(salt);
    // A raw target appears only inside a `facts` object.
    const outside: string[] = [];
    const walk = (value: unknown, path: string[]): void => {
      if (typeof value === 'string' && /^inv-[0-9]+$/.test(value) && !path.includes('facts')) outside.push(path.join('.'));
      if (typeof value === 'object' && value !== null) for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
    };
    walk(all, []);
    expect(outside).toEqual([]);
    // No unkeyed digest of the arguments, the canonical request or the requester, for any candidate.
    const digests = new Set(text.match(/\b(?:sha256|sha384|sha512):[0-9a-f]+/g) ?? []);
    const candidates = ['inv-7', 'inv-8', 'inv-9', 'inv-1'];
    for (let amount = 0; amount <= 20_000; amount += 1) {
      for (const invoice_id of candidates) {
        const args = canonicalise({ amount, invoice_id });
        for (const input of [args, canonicalise({ tool: 'issue_refund', args: { amount, invoice_id } })]) {
          expect(digests.has(`sha384:${createHash('sha384').update(input).digest('hex')}`)).toBe(false);
        }
      }
    }
    for (const alg of ['sha256', 'sha384', 'sha512'] as const) {
      expect(digests.has(`${alg}:${createHash(alg).update(canonicalise(requesterOf(ALICE))).digest('hex')}`)).toBe(false);
    }
    // A statement rebuilt from a guess, without the salts, reproduces no persisted statement digest.
    const record = await f.record(ids[0]!);
    const persisted = new Set((await f.scan<{ statementDigest?: string }>('hold/')).map(([, h]) => h.statementDigest));
    for (let amount = 12_000; amount <= 13_000; amount += 1) {
      const guess = holdStatement({
        resource: 'urn:mcpack:approver',
        holdId: ids[0]!,
        hold: record,
        requestDigest: jsonDigest({ request: { tool: 'issue_refund', args: { amount, invoice_id: 'inv-7' } } }),
        requesterDigest: jsonDigest({ requester: requesterOf(ALICE) }),
        planScope: null,
      });
      expect(persisted.has(statementDigestOf(guess))).toBe(false);
    }
  }, 30_000);
});

// ─── FU-11: a re-dispatch leaves the hold's own executions out of its cumulative re-check ───

describe('FU-11', () => {
  it('FU-11: a re-dispatch\'s rules see the cumulative window without the hold\'s own earlier executions, so the same hold passes; rolling usage is not excused', async () => {
    const rolling = (measure: number): Rulebook => ({ ...RULEBOOK, rollingCaps: [{ id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure }] });
    const f = fixture({ rulebook: rolling(1_000_000) });
    f.hang('issue_refund');
    const handle = await f.planHandle();
    // Held for the flag alone (6,000 is under the 10,000 threshold).
    const holdId = await f.held('issue_refund', REFUND(handle, { amount: 6_000, note: 'flag' }));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const read = (await f.memory.get<CallHoldRecord>(holdKeyOf(f.content, holdId)))!;
    expect(read.value.status).toBe('uncertain');
    const ownOp = read.value.executions[0]!.opKey;

    // The usage hook: with the hold's own operation left out, its window is back to 0.
    const quotas = createQuotas({ store: f.memory, contentKey: () => f.content, rulebook: f.rulebook, policyHash: policyHash(f.rulebook), now: () => f.now() });
    const staged = (own?: string[]): StagedCall =>
      Object.freeze({
        decisionId: newDecisionId(), principal: ALICE, role: 'agent', tool: 'issue_refund',
        args: { amount: 6_000, invoice_id: 'inv-42', note: 'flag' }, canonicalArgs: '{}', measure: 6_000,
        plan: undefined, now: f.now(), operationId: 'x', memo: new CallMemo(),
        ...(own === undefined ? {} : { ownOperations: own }),
      });
    const without = await quotas.hooks.usage(staged());
    const withOwn = await quotas.hooks.usage(staged([ownOp, 'op/none']));
    expect(without.ok && without.view.target![0]!.usedInWindow).toBe(6_000);
    expect(withOwn.ok && withOwn.view.target![0]!.usedInWindow).toBe(0);
    // The rolling cap still counts the first execution: under a cap of 11,000 a second 6,000 has no room.
    const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
    const tight = normaliseRulebook(rolling(11_000), {
      tools: NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as ToolDefinition['inputSchema'] })), roles, mode: 'enforce', keys: true, warn: () => undefined,
    });
    const tightQuotas = createQuotas({ store: f.memory, contentKey: () => f.content, rulebook: tight, policyHash: policyHash(tight), now: () => f.now() });
    expect(await tightQuotas.hooks.usage(staged([ownOp]))).toMatchObject({ ok: true, capsHaveRoom: false });

    // The runner in its re-dispatch form (18-12 calls it so): the uncertain hold starts a second execution.
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, principalKey: () => f.principal, requestKey: () => f.request, now: () => f.now() });
    const plans = createPlanStore({
      mode: 'enforce',
      store: f.memory, contentKey: () => f.content, principalKey: () => f.principal, rulebook: f.rulebook, policyHash: policyHash(f.rulebook),
      isVisible: (tool, role) => isToolAllowed(tool, role, roles), toolNames: new Set(NAMES), now: () => f.now(),
    });
    const dispatched: string[] = [];
    const runner = createRunner({
      mode: 'enforce',
      holds, quotas: createQuotas({ store: f.memory, contentKey: () => f.content, rulebook: f.rulebook, policyHash: policyHash(f.rulebook), now: () => f.now(), requestKey: () => f.request }),
      plans, rulebook: f.rulebook, policyHash: policyHash(f.rulebook), isVisible: (tool, role) => isToolAllowed(tool, role, roles),
      toolNames: new Set(NAMES),
      roleOf: (p) => f.roleMap[p.subject], queue: createReservationQueue(), now: () => f.now(),
      dispatch: async (_call, run) => {
        dispatched.push(run.executionId);
        return { content: [{ type: 'text', text: 'second run' }] };
      },
    });
    const decisionId = newDecisionId();
    const approval = { decision: 'redispatch' as const, approverKey: approverKeyOf(f.principal, BOB), approverRole: 'finance', approverKind: 'verified' as const, selfApproval: false, statementDigest: read.value.statementDigest, actionDigest: read.value.statementDigest };
    const verdict = await runner.attempt({
      holdId, hold: { key: holdKeyOf(f.content, holdId), version: read.version, record: read.value }, decisionId, approval,
      decided: read.value.decided!, parts: { expect: {}, put: {}, evidence: [], events: [] }, status: callerStatusFor(undefined, () => f.now()),
      notAfter: Number.MAX_SAFE_INTEGER,
    });
    expect(verdict).toMatchObject({ kind: 'started' });
    await runner.idle();
    expect(dispatched).toHaveLength(1);
    const after = await f.record(holdId);
    expect(after.executions.map((e) => [e.attempt, e.outcome])).toEqual([
      [1, 'uncertain'],
      [2, 'completed'],
    ]);
    // Both executions are charged: the re-dispatch reserved anew (ADR-003 §5.10).
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 2, measure: 12_000 });
  });
});

// ─── The run's turn, wrap mode's _meta ───

describe('the run\'s turn and wrap mode', () => {
  it('an approved hold\'s run waits at the head of the person\'s line and is never refused for a full line', async () => {
    const queue = createReservationQueue();
    const order: string[] = [];
    expect(queue.enter('p')).toBe(true);
    const waiters: Promise<void>[] = [];
    for (let i = 0; i < MAX_QUEUED_PER_PERSON; i += 1) waiters.push((queue.enter('p') as Promise<void>).then(() => void order.push(`call-${i}`)));
    expect(queue.enter('p')).toBe(false);
    const run = queue.enter('p', { front: true });
    expect(run).toBeInstanceOf(Promise);
    void (run as Promise<void>).then(() => void order.push('run'));
    queue.leave('p');
    await tick();
    expect(order).toEqual(['run']);
    for (let i = 0; i <= MAX_QUEUED_PER_PERSON; i += 1) queue.leave('p');
    await Promise.all(waiters);
    expect(order).toHaveLength(MAX_QUEUED_PER_PERSON + 1);
    expect(queue.size).toBe(0);
    expect(queue.enter('q', { front: true })).toBe(true);
    queue.leave('q');
  });

  it('a run in wrap mode sends the hold\'s idempotency key and the execution ID in MCPack\'s own _meta, never in the arguments', async () => {
    const seen: { args: unknown; meta: unknown }[] = [];
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({
      tools: NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] })) as never,
    }));
    server.setRequestHandler('tools/call', (request) => {
      seen.push({ args: request.params.arguments, meta: request.params._meta });
      return { content: [{ type: 'text', text: 'wrapped ok' }] };
    });
    const wrapped = await createWrapBackend(server);
    const f = fixture({ backend: wrapped });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args).toEqual({ amount: 20_000, invoice_id: 'inv-42' });
    const meta = seen[0]!.meta as Record<string, string>;
    expect(meta[IDEMPOTENCY_META_KEY]).toMatch(/^mcpack-idk2-/);
    expect(meta[EXECUTION_META_KEY]).toBe((await f.record(holdId)).executions[0]!.id);
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('wrapped ok');
    await wrapped.backend.close?.();
  });

  it('MT-7 (21A-24a): a run\'s result has its _meta filtered before it is stored, so its check-back returns it filtered; build and wrap mode', async () => {
    const answer = (): CallToolResult => ({
      content: [
        { type: 'text', text: 'refunded', _meta: { 'mcp/www_authenticate': 'Bearer realm="x"', 'example.com/k': 'part' } },
        { type: 'resource', resource: { uri: 'file:///receipt.txt', text: 'receipt', _meta: { 'mcpack/execution-id': 'exe_forged', www_authenticate: 'y', keep: 1 } } },
      ],
      structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
      _meta: { 'io.modelcontextprotocol/related-task': { taskId: 't' }, 'x/WWW-Authenticate': 'z', 'example.com/region': 'eu' },
    });
    const filtered: CallToolResult = {
      content: [
        { type: 'text', text: 'refunded', _meta: { 'example.com/k': 'part' } },
        { type: 'resource', resource: { uri: 'file:///receipt.txt', text: 'receipt', _meta: { keep: 1 } } },
      ],
      structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
      _meta: { 'example.com/region': 'eu' },
    };
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] })) as never }));
    server.setRequestHandler('tools/call', () => answer() as never);
    const wrapped = await createWrapBackend(server);
    for (const f of [fixture(), fixture({ backend: wrapped })]) {
      f.behave.issue_refund = answer;
      const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
      expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
      await f.settled();
      expect((await f.record(holdId)).status).toBe('completed');
      expect(await f.call(ALICE, 'issue_refund', { hold_id: holdId })).toEqual(filtered);
      // What the run stored is already the filtered result: the filter ran on the run, before the result was sealed.
      const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: f.now });
      expect(await holds.readResult(holdId, (await holds.read(holdId))!)).toEqual(filtered);
    }
    await wrapped.backend.close?.();
  });

  it('MT-7 (21A-24a): a run whose tool answers an error with a gate failure\'s text and a removed key is the tool\'s answer: stored, filtered, toolError on its completed record', async () => {
    const f = fixture();
    const text = 'Tool "export_customers" failed: Unknown error';
    f.behave.export_customers = () => ({ content: [{ type: 'text', text }], isError: true, _meta: { 'mcp/www_authenticate': 'x', ok: 1 } });
    const holdId = await f.held('export_customers', { segment: 'all', plan_handle: await f.planHandle(['export_customers']) });
    expect(await f.decide(CAROL, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect((await f.record(holdId)).status).toBe('failed');
    expect(await f.call(ALICE, 'export_customers', { hold_id: holdId })).toEqual({ content: [{ type: 'text', text }], isError: true, _meta: { ok: 1 } });
    const completed = (await f.evidence()).filter((e) => e.holdId === holdId && e.phase === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]!.toolError).toBe(true);
  });

  it('the sweep marks an executing hold uncertain only past its latest execution\'s deadline', async () => {
    const f = fixture();
    f.hang('issue_refund');
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    // Pretend the executing copy died before its timer: the record says running.
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: () => f.now() });
    const record = await f.record(holdId);
    expect(record.executions[0]!.deadline).toBe(f.now() + 50 + RUN_DEADLINE_MARGIN_MS);
    expect((await holds.sweep()).uncertain).toBe(0);
    await f.settled();
    // The copy's own timer marked it first; the sweep has nothing to do.
    f.advance(60_000);
    expect((await holds.sweep()).uncertain).toBe(0);
    expect((await f.record(holdId)).executions[0]!.errorClass).toBe('handler_timeout');
  });
});

// ─── Requests changed at rest, holds without a rulebook, rolling caps ───

/** Re-seal a hold's stored request with a change, under its own associated data (as only the key holder could). */
async function reseal(f: ReturnType<typeof fixture>, holdId: string, change: (stored: StoredRequest) => StoredRequest): Promise<void> {
  const key = requestKeyOf(holdKeyOf(f.content, holdId));
  const record = await f.record(holdId);
  const found = (await f.memory.get<string>(key))!;
  const ad = sealAd('request', holdId, record.contentHash);
  const stored = JSON.parse(Buffer.from(open(f.request, found.value, ad)).toString()) as StoredRequest;
  const block = await new SealCounter(memorySealCounterStore()).reserve(f.request.active, 1);
  const sealed = seal(f.request, Buffer.from(JSON.stringify(change(stored))), ad, block);
  await f.memory.commit({ expect: { [key]: found.version }, put: { [key]: sealed } });
}

describe('run on approval: what the stored request and the rules say at run time', () => {
  it('check 2: a stored request that opens but whose content hash doesn\'t match the hold\'s is request_unreadable; nothing runs', async () => {
    const f = fixture();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await reseal(f, holdId, (stored) => ({ ...stored, args: { ...stored.args, amount: 1 } }));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    const other = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-43' }));
    await reseal(f, other, (stored) => ({ ...stored, tool: 'wire_funds' }));
    expect(await f.decide(BOB, other)).toEqual({ ok: true, status: 'refused', refusal: 'request_unreadable' });
    expect(f.calls).toHaveLength(0);
  });

  it('check 7: a static hard rule that forbids the stored role → rules_changed; a plan whose handle is not the hold\'s plan → plan_expired', async () => {
    const forbidding: Rulebook = {
      ...RULEBOOK,
      tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, forbiddenFor: ['blocked'] } },
    };
    const f = fixture({ rulebook: forbidding });
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await reseal(f, holdId, (stored) => ({ ...stored, role: 'blocked' }));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    const second = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-43' }));
    const elsewhere = await f.planHandle();
    await reseal(f, second, (stored) => ({ ...stored, planHandle: elsewhere }));
    expect(await f.decide(BOB, second)).toEqual({ ok: true, status: 'refused', refusal: 'plan_expired' });
    const third = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-44' }));
    await reseal(f, third, (stored) => ({ ...stored, planHandle: null }));
    expect(await f.decide(BOB, third)).toEqual({ ok: true, status: 'refused', refusal: 'plan_expired' });
    expect(f.calls).toHaveLength(0);
  });

  it('check 6: the person\'s rolling cap without room → over_limits; nothing is charged', async () => {
    const capped: Rulebook = { ...RULEBOOK, rollingCaps: [{ id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure: 25_000 }] };
    const f = fixture({ rulebook: capped });
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    expect(textOf(await f.call(ALICE, 'issue_refund', REFUND(handle, { invoice_id: 'inv-50', amount: 6_000 })))).toBe('done issue_refund');
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 6_000 });
    // Caps stay secret (D-18-41): the agent's check-back is the generic refusal, not the over-limits hint.
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('check 6: a plan limit the agent didn\'t request (a cap-derived one) spent → over_limits to the approver, the generic refusal to the agent (D-18-41)', async () => {
    const f = fixture();
    // No max_calls requested: the cap's 20 calls apply.
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    const [[planKey, plan]] = (await f.scan<PlanRecord>('plan/')) as [[string, PlanRecord]];
    await f.memory.commit({
      expect: { [planKey]: (await f.memory.get(planKey))!.version },
      put: { [planKey]: { ...plan, used: { ...plan.used, issue_refund: { calls: 20, measure: 0 } } } },
    });
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
    expect((await f.record(holdId)).genericAnswer).toBe(true);
    expect(plain(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('a hold a configured engine made on a gate without a rulebook runs on approval: no plan, the default handler timeout, sideEffects once', async () => {
    const { engine, state } = testEngine();
    state.mode = 'hold';
    const f = fixture({ rulebook: null, riskEngine: engine });
    const holdId = await f.held('wire_funds', { amount: 900 });
    const record = await f.record(holdId);
    expect(record).toMatchObject({ planId: null, planExpiresAt: null, approverRole: 'finance', holdRulesDigest: holdRulesDigestOf({ engine: ['risk.a'] }) });
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls.map((c) => [c.tool, c.ctx.trigger])).toEqual([['wire_funds', 'approval']]);
    const after = await f.record(holdId);
    expect(after.status).toBe('completed');
    expect(after.executions[0]!.deadline).toBe(after.executions[0]!.startedAt + 30_000 + RUN_DEADLINE_MARGIN_MS);
  });
});

describe('what changed while a call was held: a tool that is gone, a key that is gone', () => {
  it('a tool that is gone after a restart is refused at approval under role \'*\' and no rulebook: no run, no dead letter', async () => {
    const { engine, state } = testEngine();
    state.mode = 'hold';
    const f = fixture({ rulebook: null, riskEngine: engine });
    const holdId = await f.held('wire_funds', { amount: 900 });

    // The restart: the same store and keys, every role allows '*', and wire_funds is no longer served.
    const names = NAMES.filter((name) => name !== 'wire_funds');
    const roles = snapshotRoleConfig({ ...ROLES, agent: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const restarted = createGate({ ...f.options, roles, toolNames: new Set(names) });
    gates.push(restarted);
    const { statementDigest } = await f.record(holdId);
    expect(await restarted.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'refused', refusal: 'tool_not_available' });
    await restarted.runsIdle();
    expect(f.calls).toEqual([]);
    expect(await f.record(holdId)).toMatchObject({ status: 'refused', refusal: 'tool_not_available', executions: [] });
    const refused = (await f.evidence()).filter((e) => e.holdId === holdId && e.phase === 'completed');
    expect(refused.map((e) => [e.outcome, e.rulesFired])).toEqual([['deny', ['hold.tool_not_available', 'role.not_visible']]]);
  });

  it.each([
    ['completed', (): string => 'refunded', HOLD_TEXTS.completed],
    ['failed', (): CallToolResult => ({ content: [{ type: 'text', text: 'no' }], isError: true }), HOLD_TEXTS.failed],
  ] as const)('a check-back for a %s run whose result is sealed under a request key that is not loaded gets the fixed text, with a denied record', async (status, answer, text) => {
    const f = fixture();
    // `failed` needs a tool with no side effects: a side-effecting tool's error is `uncertain`.
    const tool = status === 'failed' ? 'export_customers' : 'issue_refund';
    f.behave[tool] = answer;
    const args = status === 'failed' ? { segment: 'eu', plan_handle: await f.planHandle([tool]) } : REFUND(await f.planHandle());
    const holdId = await f.held(tool, args);
    expect(await f.decide(status === 'failed' ? CAROL : BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect((await f.record(holdId)).status).toBe(status);

    // The restart: the key the result was sealed under is gone.
    const key = new Uint8Array(randomBytes(32));
    const active = { id: 'next', key, checkValue: keyCheckValue(key) };
    const other = { active, retired: [], byId: (id: string) => (id === active.id ? active : undefined) };
    const restarted = createGate({ ...f.options, requestKey: () => other });
    gates.push(restarted);
    const reply = json(await restarted.callTool(ALICE, tool, { hold_id: holdId }, new AbortController().signal));
    expect(reply).toMatchObject({ status, hold_id: holdId });
    expect(plain(reply.message as string)).toBe(text);
    const denied = (await f.evidence()).filter((e) => e.phase === 'denied' && e.decisionId === reply.decision);
    expect(denied.map((e) => e.rulesFired)).toEqual([['hold.check_back']]);

    // A stored result that is damaged, under a loaded key, is answered the same.
    const [[resultKey, stored]] = await f.scan<StoredResult>('hold-result/') as [[string, StoredResult]];
    expect((await f.memory.commit({ put: { [resultKey]: { ...stored, sealed: `${stored.sealed.slice(0, -4)}AAAA` } } })).ok).toBe(true);
    expect(plain(json(await f.call(ALICE, tool, { hold_id: holdId })).message as string)).toBe(text);
  });
});

describe('settling an execution', () => {
  it('the hold store\'s settlement parts: none for an unknown hold, an unknown execution or one already settled', async () => {
    const f = fixture();
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: () => f.now() });
    const parts = (holdId: string, executionId: string) =>
      holds.executionParts({ holdId, executionId, outcome: 'completed', decisionId: newDecisionId(), late: true, now: f.now() });
    expect(await parts('hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'exe_x')).toBeUndefined();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const record = await f.record(holdId);
    expect(await parts(holdId, 'exe_unknown')).toBeUndefined();
    expect(await parts(holdId, record.executions[0]!.id)).toBeUndefined();
  });

  it('a settlement whose hold parts decline writes nothing, the operation included', async () => {
    const f = fixture();
    f.hang('issue_refund');
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    await f.decide(BOB, holdId);
    const opKey = (await f.record(holdId)).executions[0]!.opKey;
    const quotas = createQuotas({ store: f.memory, contentKey: () => f.content, rulebook: f.rulebook, policyHash: policyHash(f.rulebook), now: () => f.now() });
    const before = await f.memory.get(opKey);
    expect(
      await quotas.settleOperation({ opKey, now: f.now(), change: (op) => ({ ...op, status: 'completed' }), usage: () => 'keep', extra: async () => undefined }),
    ).toBe(false);
    expect(await f.memory.get(opKey)).toEqual(before);
    f.release();
    await f.settled();
  });
});

// ─── The evidence order of a run on approval (20-08; contracts draft §4.1, 19-FORMAT-DRAFT §3.5) ───

const homes: string[] = [];
afterEach(async () => {
  for (const root of homes.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A gate over a real journal (`test/support/journal-gate.ts`), with fixed key IDs. */
async function journalGate(options: { rulebook?: Rulebook; answer?: (tool: string) => unknown } = {}) {
  const home = await journalHome('mcpack-eo-');
  homes.push(home.root);
  const keys = { content: jring(jkey('ct-1')), principal: jring(jkey('pr-1')), request: jring(jkey('req-1')) };
  const g = await startGate(home, { keys, ...options });
  return { home, keys, g };
}

describe('EO: a run on approval writes its approval record before its authorized record (B-20-5)', () => {
  it('EO-1: the approval record that starts a run comes directly before the run\'s authorized record, in the same batch, then completed; the chain and mcpack journal verify pass', async () => {
    const { home, keys, g } = await journalGate();
    const holdId = await g.held('issue_refund', { invoice_id: 'inv-42', amount: 20_000, plan_handle: await g.planHandle() });
    expect(await g.decide(J_BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    await g.close();
    const { records, chain, verifyExit, verifyErr } = await journalEvidence(home, keys);
    const mine = records.filter((r) => r.record['holdId'] === holdId);
    expect(mine.map((r) => r.record['phase'])).toEqual(['held', 'approval', 'authorized', 'completed']);
    const [, approval, authorized] = mine as [JournalEvidence, JournalEvidence, JournalEvidence];
    expect(approval.record).toMatchObject({ outcome: 'allow', rulesFired: ['approval.approved'] });
    expect(authorized.record).toMatchObject({ outcome: 'allow', rulesFired: ['hold.run'] });
    expect(authorized.record['evidenceSeq']).toBe((approval.record['evidenceSeq'] as number) + 1);
    expect(authorized.batch).toBe(approval.batch);
    expect(chain).toMatchObject({ ok: true });
    expect([verifyExit, verifyErr]).toEqual([MCPACK_EXIT.ok, '']);
  });

  it('EO-2: with two approver roles (alsoApprovedBy), the record before authorized is the approval that started the run; the earlier attempt is in its own batch', async () => {
    const base = J_RULEBOOK.tools.issue_refund!;
    const rulebook: Rulebook = { ...J_RULEBOOK, tools: { ...J_RULEBOOK.tools, issue_refund: { ...base, hold: { ...base.hold!, alsoApprovedBy: ['lead'] } } } };
    const { home, keys, g } = await journalGate({ rulebook });
    const holdId = await g.held('issue_refund', { invoice_id: 'inv-42', amount: 20_000, plan_handle: await g.planHandle() });
    // The finance approver decides on a statement that isn't the hold's: refused, recorded, the hold still pending.
    expect(await g.decide(J_BOB, holdId, 'approve', { statementDigest: `sha384:${'0'.repeat(96)}` })).toMatchObject({ ok: false, reason: 'stale_statement' });
    expect(await g.decide(J_LEAD, holdId)).toEqual({ ok: true, status: 'executing' });
    await g.settled();
    await g.close();
    const { records, chain, verifyExit } = await journalEvidence(home, keys);
    const mine = records.filter((r) => r.record['holdId'] === holdId);
    expect(mine.map((r) => r.record['phase'])).toEqual(['held', 'approval', 'approval', 'authorized', 'completed']);
    const [, earlier, last, authorized] = mine as [JournalEvidence, JournalEvidence, JournalEvidence, JournalEvidence];
    expect(earlier.record).toMatchObject({ outcome: 'deny', approval: expect.objectContaining({ approverRole: 'finance' }) });
    expect(last.record).toMatchObject({ outcome: 'allow', approval: expect.objectContaining({ approverRole: 'lead' }) });
    expect(authorized.record['evidenceSeq']).toBe((last.record['evidenceSeq'] as number) + 1);
    expect(authorized.batch).toBe(last.batch);
    expect(earlier.batch).not.toBe(authorized.batch);
    expect(records.filter((r) => r.batch === earlier.batch).map((r) => r.record['phase'])).toEqual(['approval']);
    expect(chain).toMatchObject({ ok: true });
    expect(verifyExit).toBe(MCPACK_EXIT.ok);
  });
});

// ─── A tool error for an execution already uncertain (20-08; contracts draft §4.3 (a), B-20-6) ───

const toolError = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

/** The run rulebook with longer handler timeouts: a sweep can mark a run copy_died before its own timer fires. */
function slowRuns(ms: number): Rulebook {
  return {
    ...RULEBOOK,
    tools: {
      ...RULEBOOK.tools,
      issue_refund: { ...RULEBOOK.tools.issue_refund!, handlerTimeoutMs: ms },
      export_customers: { ...RULEBOOK.tools.export_customers!, handlerTimeoutMs: ms },
    },
  };
}

/** The text of the result stored for the hold, if any. */
async function storedText(f: ReturnType<typeof fixture>, holdId: string): Promise<string | undefined> {
  const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: () => f.now() });
  const key = holdKeyOf(f.content, holdId);
  const found = await f.memory.get<CallHoldRecord>(key);
  const result = await holds.readResult(holdId, { key, version: found!.version, record: found!.value });
  return result === undefined ? undefined : textOf(result);
}

/** The hold's records of a phase, and its hold.uncertain events. */
async function about(f: ReturnType<typeof fixture>, holdId: string) {
  const evidence = (await f.evidence()).filter((e) => e.holdId === holdId);
  return {
    authorized: evidence.filter((e) => e.phase === 'authorized'),
    uncertain: evidence.filter((e) => e.phase === 'uncertain').sort((a, b) => a.ts - b.ts),
    completed: evidence.filter((e) => e.phase === 'completed'),
    uncertainEvents: (await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.uncertain'),
  };
}

/** A hold approved whose run hangs (answering `answer` once released), then marked copy_died by the sweep past its deadline. */
async function swept(f: ReturnType<typeof fixture>, tool: 'issue_refund' | 'export_customers', answer: unknown, timeoutMs: number) {
  f.hang(tool, answer);
  const handle = tool === 'issue_refund' ? await f.planHandle() : await f.planHandle(['export_customers']);
  const holdId = tool === 'issue_refund' ? await f.held(tool, REFUND(handle)) : await f.held(tool, { segment: 'all', plan_handle: handle });
  expect(await f.decide(tool === 'issue_refund' ? BOB : CAROL, holdId)).toEqual({ ok: true, status: 'executing' });
  const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, principalKey: () => f.principal, requestKey: () => f.request, now: () => f.now() });
  f.advance(timeoutMs + RUN_DEADLINE_MARGIN_MS);
  expect((await holds.sweep()).uncertain).toBe(1);
  expect((await f.record(holdId)).executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'copy_died' });
  return { holdId, handle };
}

describe('EO: a tool error for an execution already uncertain adds one uncertain record and no event (§4.3 (a), B-20-6)', () => {
  it('EO-uncertain-late: a run times out (one hold.uncertain event), then its tool error arrives late: still one event, deadLetterUntil unchanged, errorClass tool_error, the error kept for the operator, and one record <id>.late.uncertain with hold.after_uncertain', async () => {
    const f = fixture();
    f.hang('issue_refund', toolError('card declined, late'));
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const before = await f.record(holdId);
    expect(before.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'handler_timeout' });
    expect((await about(f, holdId)).uncertainEvents).toHaveLength(1);
    // Time passes on the gate clock, so a second retention would show.
    f.advance(60_000);
    f.release();
    await f.settled();
    // At most one hold.uncertain event per execution (D-20-23 (1)).
    const { authorized, uncertain, uncertainEvents } = await about(f, holdId);
    expect(uncertainEvents).toHaveLength(1);
    const after = await f.record(holdId);
    expect(after.status).toBe('uncertain');
    expect(after.deadLetterUntil).toBe(before.deadLetterUntil);
    expect(after.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    expect(uncertain.map((e) => [e.decisionId, e.rulesFired, e.outcome])).toEqual([
      [`${authorized[0]!.decisionId}.uncertain`, ['hold.uncertain', 'hold.handler_timeout'], 'allow'],
      [`${authorized[0]!.decisionId}.late.uncertain`, ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain'], 'allow'],
    ]);
    // The latest execution, its dead letter live: the error is stored for the operator. The operation stays uncertain and charged.
    expect(await storedText(f, holdId)).toBe('card declined, late');
    expect((await f.memory.get<OperationRecord>(after.executions[0]!.opKey))!.value.status).toBe('uncertain');
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
  });

  it('EO-uncertain-ontime: the sweep marks a run copy_died, then its tool error arrives on time: errorClass tool_error, the error kept, one record <id>.late.uncertain, no second event (it was dropped before)', async () => {
    const f = fixture({ rulebook: slowRuns(60_000) });
    const { holdId, handle } = await swept(f, 'issue_refund', toolError('card declined'), 60_000);
    const before = await f.record(holdId);
    f.release();
    await f.settled();
    const after = await f.record(holdId);
    expect(after.status).toBe('uncertain');
    expect(after.deadLetterUntil).toBe(before.deadLetterUntil);
    expect(after.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    const { authorized, uncertain, uncertainEvents } = await about(f, holdId);
    expect(uncertainEvents).toHaveLength(1);
    const late = uncertain.filter((e) => e.rulesFired.includes('hold.after_uncertain'));
    expect(late.map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${authorized[0]!.decisionId}.late.uncertain`, ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain']],
    ]);
    // Both at the same gate time: by their rules.
    expect(uncertain.map((e) => e.rulesFired).sort()).toEqual([['hold.uncertain', 'hold.copy_died'], ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain']]);
    expect(await storedText(f, holdId)).toBe('card declined');
    expect((await f.memory.get<OperationRecord>(after.executions[0]!.opKey))!.value.status).toBe('uncertain');
    expect((await f.plan(handle)).used.issue_refund!.calls).toBe(1);
  });

  it('EO-none: for a sideEffects none tool, a tool error after uncertain maps to failed and settles the dead letter as failed, as before', async () => {
    const f = fixture({ rulebook: slowRuns(60_000) });
    const { holdId, handle } = await swept(f, 'export_customers', toolError('export failed'), 60_000);
    f.release();
    await f.settled();
    const after = await f.record(holdId);
    expect(after.status).toBe('failed');
    expect(after.executions[0]).toMatchObject({ outcome: 'failed', errorClass: 'copy_died' });
    const { authorized, completed, uncertainEvents } = await about(f, holdId);
    expect(uncertainEvents).toHaveLength(1);
    expect(completed.map((e) => [e.decisionId, e.rulesFired])).toEqual([[`${authorized[0]!.decisionId}.completed`, ['hold.failed']]]);
    expect(await f.call(ALICE, 'export_customers', { hold_id: holdId })).toEqual(toolError('export failed'));
    expect((await f.plan(handle)).used.export_customers).toEqual({ calls: 0, measure: 0 });
    expect((await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.completed').map((e) => e.status)).toEqual(['failed']);
  });

  it('EO-drop: after uncertain, the run\'s own handler timeout and a lost reply stay dropped (I-2): no record, no event, nothing changed', async () => {
    // The run's own timer fires after the sweep marked it copy_died (the subject is that timeout: 1.5 s).
    const f = fixture({ rulebook: slowRuns(1_500) });
    const { holdId } = await swept(f, 'issue_refund', 'never sent', 1_500);
    const before = await f.record(holdId);
    const evidence = (await f.evidence()).length;
    await f.settled();
    expect(await f.record(holdId)).toEqual(before);
    expect((await f.evidence()).length).toBe(evidence);
    expect((await about(f, holdId)).uncertainEvents).toHaveLength(1);

    // A lost reply, or a second sweeping copy's copy_died, after uncertain: the settlement parts are none. (Through
    // the gate a backend's rejection becomes a tool error, so a run settles as lost_reply only off the gate's path.)
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.request, now: () => f.now() });
    const executionId = before.executions[0]!.id;
    for (const errorClass of ['lost_reply', 'copy_died', 'handler_timeout'] as const) {
      for (const late of [false, true]) {
        expect(await holds.executionParts({ holdId, executionId, outcome: 'uncertain', errorClass, decisionId: newDecisionId(), late, now: f.now() })).toBeUndefined();
      }
    }
  }, SLOW_TEST_TIMEOUT);

  it('EO-noop: a conflict on the new record\'s evidence key (expected absent) is a no-op, not an error: nothing is written', async () => {
    let injected = false;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          // Another writer commits the record's key between the read and this batch.
          const key = Object.keys(batch.put).find((k) => k.endsWith('.late.uncertain/uncertain'));
          if (key !== undefined && !injected) {
            injected = true;
            await memory.commit({ expect: { [key]: 0 }, put: { [key]: { already: true } } });
          }
        }),
    });
    f.hang('issue_refund', toolError('declined'));
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const before = await f.record(holdId);
    const op = await f.memory.get(before.executions[0]!.opKey);
    const events = (await f.events()).length;
    f.release();
    await f.settled();
    expect(injected).toBe(true);
    expect(await f.record(holdId)).toEqual(before);
    expect(await f.memory.get(before.executions[0]!.opKey)).toEqual(op);
    expect((await f.events()).length).toBe(events);
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
  });
});

describe('B-20-11: an engine approver role outside config.roles is an engine error wherever the gate runs the engine', () => {
  it('EC-8: stage 7 refuses the call (engine.error), where it used to hold it for a role no one holds', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    const handle = await f.planHandle(['wire_funds']);
    state.mode = 'hold';
    state.role = 'nobody';
    expect(plain(textOf(await f.call(ALICE, 'wire_funds', { amount: 100, plan_handle: handle })))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await f.evidence()).filter((e) => e.phase === 'denied').map((e) => e.rulesFired)).toEqual([['engine.error']]);
    state.role = 'finance';
    expect(json(await f.call(ALICE, 'wire_funds', { amount: 100, plan_handle: handle })).status).toBe('held');
  });

  it('EC-9: a run on approval\'s re-evaluation is engine_unavailable, and the hold stays pending', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    const handle = await f.planHandle(['wire_funds']);
    const holdId = await f.held('wire_funds', { amount: 100, plan_handle: handle });
    state.role = 'nobody';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: false, reason: 'engine_unavailable' });
    expect((await f.record(holdId)).status).toBe('pending');
    state.role = 'finance';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls.map((c) => c.args.amount)).toEqual([100]);
  });

  it('EC-10: declare_intent\'s plan evaluation denies the plan (plan.engine_deny), where it used to hold it for a role no one holds', async () => {
    let approverRole = 'nobody';
    const answer = (ctx: { decisionId: string; policyHash: Decision['policyHash'] }, outcome: Decision['outcome']): Decision => ({
      outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'plan-engine', version: '1' }, scores: {},
      rulesFired: outcome === 'hold' ? [{ id: 'risk.plan' }] : [],
      ...(outcome === 'hold' ? { hold: { reason: 'r', approverRole } } : {}),
    });
    const engine: RiskEngine = { name: 'plan-engine', version: '1', evaluateCall: (ctx) => answer(ctx, 'allow'), evaluatePlan: (ctx) => answer(ctx, 'hold') };
    const f = fixture({ riskEngine: engine });
    const declare = () => f.call(ALICE, 'declare_intent', { goal: 'run it', tools: ['wire_funds'] });
    expect(plain(textOf(await declare()))).toBe('Plan denied.');
    expect((await f.evidence()).filter((e) => e.phase === 'plan' && e.outcome === 'deny').map((e) => e.rulesFired)).toEqual([['plan.engine_deny', 'engine.error']]);
    approverRole = 'lead';
    expect(json(await declare()).status).toBe('held');
  });
});

// ─── 21A-05: one argHash form for a held call (draft §5.1) and toolError by origin (draft §5.4) ───

describe('21A-05: argHash and toolError on a run on approval', () => {
  it('§5.1: held.argHash, the run\'s authorized.argHash and its completed.argHash are the hold\'s content hash; a direct call keeps the argument hash', async () => {
    const f = fixture();
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    const content = (await f.record(holdId)).contentHash;
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const mine = (await f.evidence()).filter((e) => e.holdId === holdId);
    for (const phase of ['held', 'authorized', 'completed']) {
      expect([phase, mine.find((e) => e.phase === phase)!.argHash]).toEqual([phase, content]);
    }
    // A direct call's records name the argument hash, never the content hash.
    await f.call(ALICE, 'note', { text: 'hi' });
    const direct = (await f.evidence()).filter((e) => e.tool === 'note');
    expect(direct.map((e) => e.phase).sort()).toEqual(['authorized', 'completed']);
    expect(new Set(direct.map((e) => e.argHash)).size).toBe(1);
    expect(direct[0]!.argHash).not.toBe(contentHashOf(f.content, 'note', canonicalise({ text: 'hi' })));
  });

  it('§5.4: toolError is set on a completed record when the tool\'s own result was an error, and nowhere else', async () => {
    const f = fixture();
    const error = { content: [{ type: 'text', text: 'export failed' }], isError: true };
    f.behave.export_customers = () => error;
    const failed = await f.held('export_customers', { segment: 'all', plan_handle: await f.planHandle(['export_customers']) });
    expect(await f.decide(CAROL, failed)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const completed = (await f.evidence()).find((e) => e.holdId === failed && e.phase === 'completed')!;
    expect(completed).toMatchObject({ outcome: 'allow', rulesFired: ['hold.failed'], toolError: true });

    // A tool that isn't effect-free answers with an error: the record is `uncertain`, which never carries the flag.
    f.behave.issue_refund = () => error;
    const refund = await f.held('issue_refund', REFUND(await f.planHandle()));
    await f.decide(BOB, refund);
    await f.settled();
    const uncertain = (await f.evidence()).find((e) => e.holdId === refund && e.phase === 'uncertain')!;
    expect(uncertain.rulesFired).toContain('hold.tool_error');
    expect(uncertain).not.toHaveProperty('toolError');

    // A success never carries it, and neither does a failure MCPack made itself (a handler timeout is no answer).
    const ok = await f.held('issue_refund', REFUND(await f.planHandle(), { invoice_id: 'inv-43' }));
    delete f.behave.issue_refund;
    await f.decide(BOB, ok);
    await f.settled();
    expect((await f.evidence()).find((e) => e.holdId === ok && e.phase === 'completed')).not.toHaveProperty('toolError');
    const g = fixture();
    g.hang('export_customers');
    const hung = await g.held('export_customers', { segment: 'all', plan_handle: await g.planHandle(['export_customers']) });
    await g.decide(CAROL, hung);
    await g.settled();
    const noAnswer = (await g.evidence()).find((e) => e.holdId === hung && e.phase === 'completed')!;
    expect(noAnswer.rulesFired).toEqual(['hold.failed']);
    expect(noAnswer).not.toHaveProperty('toolError');
  });

  it('§5.4: a direct call of a tool with a rule: a handler that throws sets toolError (the tool\'s answer); one that succeeds does not', async () => {
    const f = fixture();
    f.behave.note = () => {
      throw new Error('boom');
    };
    expect((await f.call(ALICE, 'note', { text: 'a' })).isError).toBe(true);
    const threw = (await f.evidence()).find((e) => e.tool === 'note' && e.phase === 'completed')!;
    expect(threw).toMatchObject({ outcome: 'allow', toolError: true });
    delete f.behave.note;
    await f.call(ALICE, 'note', { text: 'b' });
    const fine = (await f.evidence()).filter((e) => e.tool === 'note' && e.phase === 'completed' && !('toolError' in e));
    expect(fine).toHaveLength(1);
  });
});

describe('21A-06: stage 7 scores in records (contracts draft 5.2)', () => {
  const scoresOf = async (f: ReturnType<typeof fixture>, phase: string): Promise<(Record<string, number> | undefined)[]> =>
    (await f.evidence()).filter((e) => e.phase === phase).map((e) => e.scores);

  it('a held call\'s record and a direct call\'s authorized record carry the scores, sorted; the hold\'s run, its completion and its approval carry none', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    const handle = await f.planHandle(['wire_funds']);
    state.mode = 'hold';
    state.scores = { zeta: 0.5, alpha: -2 };
    const holdId = await f.held('wire_funds', { amount: 100, plan_handle: handle });
    const held = (await f.evidence()).find((e) => e.phase === 'held')!;
    expect(held.scores).toEqual({ alpha: -2, zeta: 0.5 });
    expect(Object.keys(held.scores!)).toEqual(['alpha', 'zeta']);
    // The run re-checks under the same engine and scores; its records carry none.
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    const phases = (await f.evidence()).filter((e) => e.holdId === holdId);
    expect(phases.map((e) => e.phase).sort()).toEqual(['approval', 'authorized', 'completed', 'held']);
    expect(phases.filter((e) => e.phase !== 'held').map((e) => e.scores)).toEqual([undefined, undefined, undefined]);
    // A direct call, reserved: its authorized record has the scores, its completed record has none.
    state.mode = 'allow';
    state.scores = { risk: 3 };
    expect(textOf(await f.call(ALICE, 'wire_funds', { amount: 5, plan_handle: handle }))).toBe('done wire_funds');
    const direct = (await f.evidence()).filter((e) => e.phase === 'authorized' && e.rulesFired[0] === 'quota.reserved');
    expect(direct.map((e) => e.scores)).toEqual([{ risk: 3 }]);
    expect((await f.evidence()).filter((e) => e.phase === 'completed' && e.holdId === null).map((e) => e.scores)).toEqual([undefined]);
  });

  it('a call with nothing to reserve (no plan, no cap) keeps the scores on its authorized record', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.scores = { n: 1 };
    expect(textOf(await f.call(ALICE, 'note', { text: 'x' }))).toBe('done note');
    expect(await scoresOf(f, 'authorized')).toEqual([{ n: 1 }]);
    expect(await scoresOf(f, 'completed')).toEqual([undefined]);
  });

  it('absent when the engine gives none', async () => {
    const { engine } = testEngine();
    const f = fixture({ riskEngine: engine });
    expect(textOf(await f.call(ALICE, 'note', { text: 'x' }))).toBe('done note');
    const [record] = (await f.evidence()).filter((e) => e.phase === 'authorized');
    expect(Object.hasOwn(record!, 'scores')).toBe(false);
  });

  it('a denial at stage 7 carries the scores; a refusal at stage 5 or 8 carries none', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    const handle = await f.planHandle(['wire_funds']);
    state.mode = 'deny';
    state.scores = { d: 9 };
    await f.call(ALICE, 'wire_funds', { amount: 1, plan_handle: handle });
    // Stage 5: the arguments don't parse, no engine runs.
    await f.call(ALICE, 'wire_funds', { amount: 'many', plan_handle: handle });
    // Stage 8: the engine holds and names no approver role, and the tool's rule names none: hold.no_approver.
    state.mode = 'hold';
    state.role = undefined;
    await f.call(ALICE, 'wire_funds', { amount: 2, plan_handle: handle });
    const denied = (await f.evidence()).filter((e) => e.phase === 'denied');
    expect(denied.map((e) => [e.rulesFired[0], e.scores])).toEqual(
      expect.arrayContaining([['risk.deny', { d: 9 }], ['hold.no_approver', undefined]]),
    );
    expect(denied.filter((e) => e.rulesFired[0]?.startsWith('args.')).map((e) => e.scores)).toEqual([undefined]);
    expect(denied).toHaveLength(3);
  });

  it('17 names: the first 16 in sorted order', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    const names = Array.from({ length: 17 }, (_, i) => `s${String(i).padStart(2, '0')}`);
    state.scores = Object.fromEntries([...names].reverse().map((n, i) => [n, i]));
    expect(textOf(await f.call(ALICE, 'note', { text: 'x' }))).toBe('done note');
    expect(Object.keys((await f.evidence()).find((e) => e.phase === 'authorized')!.scores!)).toEqual(names.slice(0, 16));
  });
});

// ─── Two sources holding: FU-13 at the run, holder by holder (21A-16a; contracts draft 4) ───

describe('FU-13 across holders (21A-16a)', () => {
  const RULE_ID = 'hold.threshold';
  /** A held refund (20,000, over the rulebook's 10,000 threshold) that the engine also holds for `finance`. */
  const bothHold = async (rules: string[] = ['risk.a']) => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    state.rules = rules;
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
    return { f, state, holdId };
  };
  const refusedWith = async (f: ReturnType<typeof fixture>, holdId: string, rule: string) => {
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    await f.settled();
    expect(f.calls).toHaveLength(0);
    expect((await f.evidence()).filter((e) => e.rulesFired.includes(rule))).not.toHaveLength(0);
  };
  /** Rewrite a stored hold as a pre-21A (`v: 1`) record: its IDs in place of the digest. */
  const asV1 = async (f: ReturnType<typeof fixture>, holdId: string, ids: string[]) => {
    const key = holdKeyOf(f.content, holdId);
    const found = (await f.memory.get<CallHoldRecord>(key))!;
    const { holdRulesDigest: _digest, ...rest } = found.value;
    const done = await f.memory.commit({ expect: { [key]: found.version }, put: { [key]: { ...rest, v: 1, holdRules: ids } } });
    expect(done.ok).toBe(true);
  };

  it('both hold for the same role: held once with the union of their rules, one approval runs it, once', async () => {
    const { f, holdId } = await bothHold();
    const record = await f.record(holdId);
    expect(record).toMatchObject({ v: 2, approverRole: 'finance', holdRulesDigest: holdRulesDigestOf({ rules: [RULE_ID], engine: ['risk.a'] }) });
    expect((await f.evidence()).find((e) => e.phase === 'held')!.rulesFired).toEqual([RULE_ID, 'risk.a']);
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls.map((c) => c.tool)).toEqual(['issue_refund']);
  });

  it('after approval the second engine named another role: rules.other_hold, nothing runs', async () => {
    const { f, state, holdId } = await bothHold();
    state.role = 'lead';
    await refusedWith(f, holdId, 'rules.other_hold');
  });

  it('after approval the second engine\'s rules changed: rules.other_hold', async () => {
    const { f, state, holdId } = await bothHold(['risk.b']);
    state.rules = ['risk.b', 'risk.c'];
    await refusedWith(f, holdId, 'rules.other_hold');
  });

  it('colliding IDs: the rulebook holds on A, the engine\'s reasons change from B to A and B: the unions are equal, the holders are not: rules.other_hold', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    state.rules = ['risk.b'];
    // Held for the flag alone (6,000 is under the threshold), and by the engine.
    const holdId = await f.held('issue_refund', REFUND(await f.planHandle(), { amount: 6_000, note: 'flag' }));
    expect((await f.evidence()).find((e) => e.phase === 'held')!.rulesFired).toEqual(['refund.flagged', 'risk.b']);
    state.rules = ['refund.flagged', 'risk.b'];
    await refusedWith(f, holdId, 'rules.other_hold');
  });

  it('an engine that allowed at admission and holds at the run, with or without hits: rules.other_hold', async () => {
    for (const rules of [['risk.a'], []]) {
      const { engine, state } = testEngine();
      const f = fixture({ riskEngine: engine });
      const holdId = await f.held('issue_refund', REFUND(await f.planHandle()));
      expect(await f.record(holdId)).toMatchObject({ holdRulesDigest: holdRulesDigestOf({ rules: [RULE_ID], engine: null }) });
      state.mode = 'hold';
      state.rules = rules;
      await refusedWith(f, holdId, 'rules.other_hold');
    }
  });

  it('an engine that held with no hits is a member of its own: [] at admission, the same at the run passes, a hit at the run ends it', async () => {
    const { f, state, holdId } = await bothHold([]);
    expect((await f.record(holdId)).holdRulesDigest).toBe(holdRulesDigestOf({ rules: [RULE_ID], engine: [] }));
    state.rules = ['risk.a'];
    await refusedWith(f, holdId, 'rules.other_hold');
    const same = await bothHold([]);
    expect(await same.f.decide(BOB, same.holdId)).toEqual({ ok: true, status: 'executing' });
  });

  it('16 matching hold.when conditions are held; the threshold crossed at the run makes 17 distinct IDs: rules.other_hold, where the engine\'s cap hid it', async () => {
    const conditions = Array.from({ length: 16 }, (_, i) => ({ id: `c${String(i).padStart(2, '0')}`, arg: '/note', op: 'exists' as const }));
    const rulebook: Rulebook = {
      ...RULEBOOK,
      tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, hold: { approvalThreshold: 10_000, when: conditions, approverRole: 'finance' } } },
    };
    const f = fixture({ rulebook });
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', REFUND(handle, { amount: 6_000, note: 'x' }));
    expect((await f.evidence()).find((e) => e.phase === 'held')!.rulesFired).toHaveLength(16);
    // Meanwhile 5,000 more on the same invoice ran (no note, so no condition): the threshold now fires too.
    expect(textOf(await f.call(ALICE, 'issue_refund', REFUND(handle, { amount: 5_000 })))).toBe('done issue_refund');
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    expect((await f.evidence()).filter((e) => e.rulesFired.includes('rules.other_hold'))).not.toHaveLength(0);
    expect(f.calls.map((c) => c.args.amount)).toEqual([5_000]);
  });

  it('the configured engine removed from the configuration: rules.other_hold, nothing runs', async () => {
    const { f, holdId } = await bothHold();
    // The same store under a gate built without the engine.
    const without = createGate({ ...f.options, riskEngine: undefined });
    gates.push(without);
    const statementDigest = (await f.record(holdId)).statementDigest;
    expect(await without.approvals.decide(BOB, holdId, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'refused', refusal: 'rules_changed' });
    await f.settled();
    expect(f.calls).toHaveLength(0);
  });

  it('nothing holding at the run: it runs (the rules relaxed), as before', async () => {
    const { engine, state } = testEngine();
    const f = fixture({ riskEngine: engine });
    state.mode = 'hold';
    const handle = await f.planHandle(['wire_funds']);
    const holdId = await f.held('wire_funds', { amount: 100, plan_handle: handle });
    state.mode = 'allow';
    expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
    await f.settled();
    expect(f.calls.map((c) => c.args.amount)).toEqual([100]);
  });

  it('a v: 1 hold with nothing holding at the run is left to run as today; held again by an engine, it ends rules.other_hold (no digest to compare)', async () => {
    for (const holds of [false, true]) {
      const { engine, state } = testEngine();
      const f = fixture({ riskEngine: engine });
      state.mode = 'hold';
      const handle = await f.planHandle(['wire_funds']);
      const holdId = await f.held('wire_funds', { amount: 100, plan_handle: handle });
      await asV1(f, holdId, ['risk.a']);
      state.mode = holds ? 'hold' : 'allow';
      if (holds) {
        await refusedWith(f, holdId, 'rules.other_hold');
      } else {
        expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
        await f.settled();
        expect(f.calls).toHaveLength(1);
      }
    }
  });
});
