/**
 * Dead letters (ADR-003 §5.10; ADR-004 `DeadLetterView`, `DeadLetterAction`,
 * `ProofVerifier`, decision 10; 18-12): RD-1 to RD-16 in their single-copy
 * forms (RD-11 in its gate form: the build-mode handler context and a wrapped
 * server's `_meta`; the proxy form is 18-18's), and 18-12's carry items: a
 * late result after an operator settled the execution, an operation record
 * that outlives its dead letter, and the sweep at the dead letter's
 * retention end.
 *
 * A real gate over the in-memory store, with a gate clock the test moves by
 * hand. Runs that must become uncertain hang on a promise the test may
 * release; handler timeouts are 50 ms of real time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { OAuthError, OAuthErrorCode, Server, bearerAuthChallengeResponse } from '@modelcontextprotocol/server';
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
import { askProofVerifier, DEAD_LETTER_PAGE, DEAD_LETTER_PAGE_MAX, deadLetterRolesOf, PROOF_VERIFIER_TIMEOUT_MS } from '../src/approvals/dead-letter.js';
import type { DeadLetterAction, DeadLetterView, ProofVerifier } from '../src/approvals/dead-letter.js';
import { approverKeyOf } from '../src/approvals/rule-ar.js';
import { RUN_DEADLINE_MARGIN_MS } from '../src/approvals/run.js';
import { actionDigestOf, jsonDigest, signedAction, statementDigestOf } from '../src/approvals/statement.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import {
  actionKeyOf,
  createHoldStore,
  DEAD_LETTER_RETENTION_MS,
  deadLetterRetentionMs,
  holdKeyOf,
  requestKeyOf,
  RESULT_RETENTION_MS,
  resultKeyOf,
} from '../src/holds/hold-store.js';
import type { CallHoldRecord, StoredRequest } from '../src/holds/hold-store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { createIdentityRuntime } from '../src/identity/resolver.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import { configKeyProvider, keyCheckValue, loadDeploymentKeys } from '../src/keys/index.js';
import type { LoadedKey, LoadedKeyRing } from '../src/keys/provider.js';
import { planKeyOf } from '../src/plans/plan-store.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { isFencedBatch } from '../src/evidence/buffer.js';
import { JournalFailedError } from '../src/journal/fileops.js';
import { ANSWERS, runRoute } from '../src/approver/routes.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import type { OperationRecord } from '../src/pipeline/reserve.js';
import { bucketWidth, sumWindow } from '../src/pipeline/rolling.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CallerEvidenceRecord, HoldEvent, StateStore } from '../src/state/store.js';
import type { MCPackHandlerContext, ToolDefinition } from '../src/types.js';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal, unreadablePrincipals } from './support/gate-harness.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import { dedupingUpstream, testProofVerifier } from './support/proof-verifier.js';
import { journalEvidence, journalHome, key as jkey, lockTable, OPS as J_OPS, ring as jring, RULEBOOK as J_RULEBOOK, startGate } from './support/journal-gate.js';
import type { JournalGate } from './support/journal-gate.js';
import { MCPACK_EXIT } from '../src/journal/tool.js';

/** Over 1.2 s on a developer machine: room for a runner five times slower than that. */
const SLOW_TEST_TIMEOUT = 30_000;

const ISS = 'https://issuer.example.com';
const TENANT = 'corp/t1';
const person = (subject: string, extra: Partial<Principal> = {}): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant: TENANT, ...extra });
/** The caller (role agent); BOB approves (finance); CAROL approves plans (lead) and has no dead-letter role. */
const ALICE = person('person-a');
const BOB = person('person-b');
const CAROL = person('person-c');
/** The dead-letter role (ops), a second member of it, and the override role (ops-lead). */
const OPERATOR = person('person-d');
const OPERATOR_2 = person('person-g');
const OVERRIDER = person('person-e');

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 }, note: { type: 'string' } },
    required: ['invoice_id', 'amount'],
  },
  send_batch: { type: 'object', properties: { batch: { type: 'string' } }, required: ['batch'] },
  purge_cache: { type: 'object', properties: { region: { type: 'string' } }, required: ['region'] },
  sync_ledger: { type: 'object', properties: { ledger: { type: 'string' } }, required: ['ledger'] },
  note: { type: 'object', properties: { text: { type: 'string' } } },
};
const NAMES = Object.keys(SCHEMAS);

/**
 * `issue_refund`: dead letters for ops, overrides by ops-lead. `send_batch`:
 * retryable, kept 10 days, no override role. `purge_cache`: no dead-letter
 * role, so nobody may act. `sync_ledger`: a held tool that needs no plan.
 */
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance' },
      sideEffects: 'once',
      deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
      handlerTimeoutMs: 50,
    },
    send_batch: {
      needsPlan: true,
      effect: 'send',
      hold: { approvalThreshold: 0, approverRole: 'finance' },
      sideEffects: 'retryable',
      deadLetter: { role: 'ops', retentionDays: 10 },
      handlerTimeoutMs: 50,
    },
    purge_cache: { needsPlan: true, effect: 'purge', hold: { approvalThreshold: 0, approverRole: 'finance' }, sideEffects: 'once', handlerTimeoutMs: 50 },
    sync_ledger: {
      needsPlan: false,
      effect: 'sync',
      hold: { approvalThreshold: 0, approverRole: 'finance' },
      sideEffects: 'once',
      deadLetter: { role: 'ops', overrideRole: 'ops-lead' },
      handlerTimeoutMs: 50,
    },
    note: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: { issue_refund: { calls: 20, measure: 1_000_000 }, send_batch: { calls: 20 }, purge_cache: { calls: 20 } },
      maxExpiresInSeconds: 7 * 86_400,
    },
  },
};

const ROLES = {
  agent: { tools: ['issue_refund', 'send_batch', 'purge_cache', 'sync_ledger', 'note'] },
  finance: { tools: ['note'] },
  lead: { tools: ['note'] },
  ops: { tools: ['note'] },
  'ops-lead': { tools: ['note'] },
};

const ARGS: Record<string, Json> = {
  issue_refund: { invoice_id: 'inv-42', amount: 20_000 },
  send_batch: { batch: 'b-1' },
  purge_cache: { region: 'eu' },
  sync_ledger: { ledger: 'l-1' },
};

type Json = Record<string, unknown>;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;
const T0 = Date.UTC(2026, 11, 8, 9);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A test engine whose answer the test sets: allow or deny. */
function testEngine() {
  const state: { mode: 'allow' | 'deny' } = { mode: 'allow' };
  const engine: RiskEngine = {
    name: 'test-engine',
    version: '1',
    evaluateCall(ctx) {
      const base = { decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'test-engine', version: '1' }, scores: {} };
      return (state.mode === 'deny' ? { ...base, outcome: 'deny', rulesFired: [{ id: 'risk.deny' }] } : { ...base, outcome: 'allow', rulesFired: [] }) as Decision;
    },
  };
  return { engine, state };
}

/** A key ring with `active` and the retired keys given (a request-key rotation). */
function ringOf(active: LoadedKey, retired: readonly LoadedKey[] = []): LoadedKeyRing {
  const all = [active, ...retired];
  return Object.freeze({ active, retired: Object.freeze([...retired]), byId: (id: string) => all.find((k) => k.id === id) });
}
function keyOf(id: string): LoadedKey {
  const key = new Uint8Array(randomBytes(32));
  return Object.freeze({ id, key, checkValue: keyCheckValue(key) });
}

/** What two gates over one store share: the store, the clock, the keys and the role mapping (a restart, or a new policy). */
interface Shared {
  readonly memory: MemoryStateStore;
  readonly time: { t: number };
  readonly content: LoadedKeyRing;
  /** `principal` keys the pseudonyms in evidence and on holds (board Q6b; 19-05). */
  readonly keys: { request: LoadedKeyRing; principal: LoadedKeyRing };
  readonly roleMap: Record<string, string>;
  readonly clientRoles: Record<string, string>;
}

interface FixtureInput {
  readonly rulebook?: Rulebook;
  readonly callerStatus?: CallerStatusCheck;
  readonly riskEngine?: RiskEngine;
  readonly wrap?: (memory: MemoryStateStore) => StateStore;
  readonly backend?: { backend: GateOptions['backend']; toolDefinitions: readonly ToolDefinition[] };
  readonly proofVerifiers?: Record<string, ProofVerifier>;
  readonly proofVerifierTimeoutMs?: number;
  readonly selfApprovalRoles?: ReadonlySet<string>;
  readonly developerApprover?: boolean;
  /** Another gate's store, clock and keys. */
  readonly share?: Shared;
}

const gates: Gate[] = [];
const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const gate of gates.splice(0)) gate.destroy();
  for (const engine of engines.splice(0)) engine.destroy();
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

/** `memory` as a copy sees it that is held up just before its `nth` read of a key under `prefix`, until `meanwhile` is done. */
function heldUp(memory: MemoryStateStore, prefix: string, nth: number, meanwhile: () => Promise<void>): StateStore {
  let reads = 0;
  return {
    ...around(memory, async () => undefined),
    async get(key: string, o?: { readonly fresh?: boolean }) {
      if (key.startsWith(prefix) && (reads += 1) === nth) await meanwhile();
      return memory.get(key, o);
    },
  } as StateStore;
}

/** A real gate with the dead-letter rulebook; handlers record every call and can hang. */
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
  const engine = new MCPackEngine(built.toolDefinitions, { roles });
  engines.push(engine);
  const time = input.share?.time ?? { t: T0 };
  const shared: Shared = input.share ?? {
    memory: createMemoryStateStore({ clock: createGateClock({ wall: () => time.t }) }),
    time,
    content: testRing(),
    keys: { request: testRing(), principal: testRing() },
    roleMap: { 'person-a': 'agent', 'person-b': 'finance', 'person-c': 'lead', 'person-d': 'ops', 'person-e': 'ops-lead', 'person-g': 'ops', 'person-h': 'ops' },
    clientRoles: {},
  };
  const { memory, content, keys, roleMap, clientRoles } = shared;
  const options: GateOptions = {
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => clientRoles[p.clientId ?? ''] ?? roleMap[p.subject],
    backend: built.backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'dead-letter-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: input.wrap === undefined ? memory : input.wrap(memory),
    contentKey: () => content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    holdSweepMs: 0,
    ...(input.callerStatus === undefined ? {} : { callerStatus: input.callerStatus }),
    ...(input.riskEngine === undefined ? {} : { riskEngine: input.riskEngine }),
    ...(input.proofVerifiers === undefined ? {} : { proofVerifiers: input.proofVerifiers }),
    ...(input.proofVerifierTimeoutMs === undefined ? {} : { proofVerifierTimeoutMs: input.proofVerifierTimeoutMs }),
    ...(input.selfApprovalRoles === undefined ? {} : { selfApprovalRoles: input.selfApprovalRoles }),
    ...(input.developerApprover === undefined ? {} : { developerApprover: input.developerApprover }),
  };
  const gate = createGate(options);
  gates.push(gate);
  const signal = new AbortController().signal;
  const seen = new Set<string>();
  const f = {
    gate,
    options,
    shared,
    memory,
    content,
    keys,
    rulebook: rb,
    roleMap,
    clientRoles,
    calls,
    behave,
    now: () => time.t,
    advance(ms: number) {
      time.t += ms;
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
    async planHandle(tools: readonly string[] = ['issue_refund'], extra: Json = {}, principal: Principal = ALICE): Promise<string> {
      const reply = json(await gate.callTool(principal, 'declare_intent', { goal: 'run it', tools, ...extra }, signal));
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
    async stored(holdId: string): Promise<StoredRequest> {
      const record = await f.record(holdId);
      const found = (await memory.get<string>(requestKeyOf(holdKeyOf(content, holdId))))!;
      return JSON.parse(Buffer.from(open(keys.request, found.value, sealAd('request', holdId, record.contentHash))).toString()) as StoredRequest;
    },
    async op(holdId: string, index: number): Promise<OperationRecord | undefined> {
      return (await memory.get<OperationRecord>((await f.record(holdId)).executions[index]!.opKey))?.value;
    },
    async decide(approver: Principal, holdId: string) {
      const statementDigest = (await f.record(holdId)).statementDigest;
      return gate.approvals.decide(approver, holdId, { decision: 'approve', statementDigest });
    },
    /**
     * A dead letter: the tool's handler hangs (released later only if the
     * test says so), the hold is approved, and the run times out.
     */
    async deadLetter(opts: { tool?: string; args?: Json; principal?: Principal; approver?: Principal; plan?: Json; answer?: unknown } = {}) {
      const tool = opts.tool ?? 'issue_refund';
      const principal = opts.principal ?? ALICE;
      f.hang(tool, opts.answer);
      const handle = rb.tools[tool]!.needsPlan ? await f.planHandle([tool], opts.plan ?? {}, principal) : undefined;
      const args = { ...(opts.args ?? ARGS[tool]), ...(handle === undefined ? {} : { plan_handle: handle }) };
      const holdId = await f.held(tool, args, principal);
      expect(await f.decide(opts.approver ?? BOB, holdId)).toEqual({ ok: true, status: 'executing' });
      await f.settled();
      expect((await f.record(holdId)).status).toBe('uncertain');
      return { holdId, handle: handle! };
    },
    async plan(handle: string): Promise<PlanRecord> {
      return (await memory.get<PlanRecord>(planKeyOf(content, handle)))!.value;
    },
    view: (operator: Principal, holdId: string) => gate.approvals.deadLetter(operator, holdId),
    /** An action naming the latest execution and the current statement digest, unless it says otherwise. */
    async act(operator: Principal, holdId: string, action: Partial<DeadLetterAction> & Pick<DeadLetterAction, 'action'>) {
      const record = (await memory.get<CallHoldRecord>(holdKeyOf(content, holdId)))?.value;
      return gate.approvals.act(operator, holdId, {
        executionId: record?.executions.at(-1)?.id ?? 'exe_none',
        statementDigest: record?.statementDigest ?? 'sha384:none',
        ...action,
      } as DeadLetterAction);
    },
    /** The sweep, as the gate runs it (its timer is off in these tests). */
    sweep() {
      return createHoldStore({
        store: memory,
        contentKey: () => content,
        principalKey: () => keys.principal,
        requestKey: () => keys.request,
        now: () => time.t,
        deadLetterMs: (tool) => deadLetterRetentionMs(rb.tools[tool]),
      }).sweep();
    },
    async scan<T>(prefix: string): Promise<[string, T][]> {
      const out: [string, T][] = [];
      for await (const [key, entry] of memory.scan(prefix)) out.push([key, entry.value as T]);
      return out;
    },
    async evidence(phase?: string): Promise<CallerEvidenceRecord[]> {
      return (await f.scan<CallerEvidenceRecord>('evidence/')).map(([, v]) => v).filter((e) => phase === undefined || e.phase === phase);
    },
    /**
     * Evidence records written since the last call, of `phase` if given.
     * (Keys order by random decision IDs, not by time, so a test asks for
     * what is new.)
     */
    async fresh(phase?: string): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for (const [key, record] of await f.scan<CallerEvidenceRecord>('evidence/')) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (phase === undefined || record.phase === phase) out.push(record);
      }
      return out;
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

type Fixture = ReturnType<typeof fixture>;
const OVERRIDE = { action: 'settle_not_done', reason: 'the processor shows no charge' } as const;

/** The rolling window records of the person, by window width. */
async function rolling(f: Fixture): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const [, record] of await f.scan<WindowRecord>('rolling/')) {
    out.set(record.windowSeconds!, sumWindow(record, f.now(), record.windowSeconds!).measure);
  }
  return out;
}

describe('run again when the tool is gone', () => {
  it('a dead letter of a tool that is gone, under role \'*\', is refused as tool_not_available: nothing runs and it stays uncertain', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const runs = f.calls.length;

    // A gate over the same store that no longer serves the tool. The rulebook and its hash are kept, so
    // that the tool check is what is reached.
    const names = NAMES.filter((name) => name !== 'issue_refund');
    const roles = snapshotRoleConfig({ ...ROLES, agent: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const restarted = createGate({ ...f.options, roles, toolNames: new Set(names) });
    gates.push(restarted);
    const record = (await f.memory.get<CallHoldRecord>(holdKeyOf(f.content, holdId)))!.value;
    const reply = await restarted.approvals.act(OPERATOR, holdId, {
      action: 'redispatch',
      executionId: record.executions.at(-1)!.id,
      statementDigest: record.statementDigest,
    });
    expect(reply).toEqual({ ok: true, status: 'uncertain', refusal: 'tool_not_available' });
    await restarted.runsIdle();
    expect(f.calls).toHaveLength(runs);
    expect((await f.memory.get<CallHoldRecord>(holdKeyOf(f.content, holdId)))!.value.executions).toHaveLength(1);
  });
});

// ─── The view ───

describe('the dead-letter view', () => {
  it('RD-1: a run that times out → uncertain; the sealed request stays; the view shows the request, the salts, the caller (Requester fields only) and role, the plan, policy hash and tenant, and the history; after the retention it still shows the digest and the history, and can be settled; hold.uncertain carries no request body', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const record = await f.record(holdId);
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeDefined();
    const view = (await f.view(OPERATOR, holdId))!;
    expect(view).toMatchObject({ holdId, tool: 'issue_refund', status: 'uncertain', statementDigest: record.statementDigest, role: 'agent', deadLetterUntil: record.deadLetterUntil });
    expect(record.deadLetterUntil).toBe(f.now() + DEAD_LETTER_RETENTION_MS);
    expect(view.request).toEqual({ tool: 'issue_refund', args: { amount: 20_000, invoice_id: 'inv-42' } });
    expect(view.caller).toEqual({ kind: 'verified', issuer: ISS, subject: 'person-a', clientId: 'person-a-app', delegation: [] });
    expect(view.statement).toMatchObject({ holdId, kind: 'call', tool: 'issue_refund', policyHash: record.policyHash, tenant: TENANT, planId: record.planId, approverRole: 'finance' });
    expect(statementDigestOf(view.statement!)).toBe(record.statementDigest);
    // The salts recompute the statement's salted digests.
    expect(jsonDigest({ salt: view.requestSalt, request: view.request })).toBe(view.statement!.requestDigest);
    expect(jsonDigest({ salt: view.requesterSalt, requester: view.caller })).toBe(view.statement!.requesterDigest);
    expect(view.plan).toMatchObject({ id: record.planId, tools: ['issue_refund'], used: { issue_refund: { calls: 1, measure: 20_000 } } });
    const [execution] = record.executions;
    expect(view.executions).toEqual([
      { id: execution!.id, attempt: 1, startedAt: execution!.startedAt, reservedAt: execution!.reservedAt, deadline: execution!.deadline, outcome: 'uncertain', errorClass: 'handler_timeout' },
    ]);
    expect(view.idempotencyKey).toMatch(/^mcpack-idk2-[A-Za-z0-9_-]{22}$/);
    expect(Object.isFrozen(view)).toBe(true);
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items.map((v) => v.holdId)).toEqual([holdId]);
    // hold.uncertain: a notification without a request body.
    const event = (await f.events()).find((e) => e.type === 'hold.uncertain' && e.holdId === holdId)!;
    expect(Object.keys(event).sort()).toEqual(['approverRole', 'at', 'eventId', 'holdId', 'kind', 'seq', 'status', 'type', 'v']);
    expect(JSON.stringify(event)).not.toContain('inv-42');

    // After the retention: the digest, the status and the history stay; it can still be settled.
    f.advance(DEAD_LETTER_RETENTION_MS);
    expect(await f.sweep()).toMatchObject({ deadLetters: 1, errors: 0 });
    const after = (await f.view(OPERATOR, holdId))!;
    expect(after).toEqual({
      holdId,
      tool: 'issue_refund',
      statementDigest: record.statementDigest,
      status: 'uncertain',
      plan: null,
      executions: view.executions,
      deadLetterUntil: record.deadLetterUntil,
    });
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
  });

  it('RD-2: an approver without the dead-letter role, an operator from another tenant, and a static operator read not_found; the caller acting as operator, through another client or a delegation hop, gets self_approval unless the rulebook allows it', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    for (const who of [BOB, CAROL, person('person-h', { tenant: 'corp/t2' }), testPrincipal({ kind: 'static', issuer: ISS, subject: 'person-d', tenant: TENANT })]) {
      expect(await f.view(who, holdId)).toBeUndefined();
      expect((await f.gate.approvals.deadLetters(who)).items).toEqual([]);
      expect(await f.act(who, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    }
    expect((await f.fresh('dead_letter')).map((e) => e.rulesFired[0]).sort()).toEqual([
      'dead_letter.not_verified',
      'dead_letter.role',
      'dead_letter.role',
      'dead_letter.tenant',
    ]);
    // The caller with the dead-letter role, through another OAuth client: a self-action.
    f.clientRoles['ops-console'] = 'ops';
    const selfOps = person('person-a', { clientId: 'ops-console' });
    expect(await f.view(selfOps, holdId)).toBeDefined();
    expect(await f.act(selfOps, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'self_approval' });
    // An operator whose delegation chain holds the caller.
    const delegated = person('person-h', { delegation: [{ issuer: ISS, subject: 'person-a' }] });
    f.roleMap['person-h'] = 'ops';
    expect(await f.act(delegated, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'self_approval' });
    expect((await f.fresh('dead_letter')).map((e) => e.rulesFired[0])).toEqual(['dead_letter.self_approval', 'dead_letter.self_approval']);
    expect((await f.record(holdId)).status).toBe('uncertain');

    // The rulebook allows it for ops: accepted, and the evidence says so.
    const g = fixture({ selfApprovalRoles: new Set(['ops']) });
    g.clientRoles['ops-console'] = 'ops';
    const other = await g.deadLetter();
    await g.fresh();
    expect(await g.act(selfOps, other.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect((await g.fresh('dead_letter'))[0]!.approval).toMatchObject({ decision: 'settle_done', selfApproval: true });
    // A static operator acts only where the developer approver is enabled.
    const h = fixture({ developerApprover: true });
    const third = await h.deadLetter();
    await h.fresh();
    const staticOps = testPrincipal({ kind: 'static', issuer: ISS, subject: 'person-d', tenant: TENANT });
    expect(await h.act(staticOps, third.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect((await h.fresh('dead_letter'))[0]!.approval!.approverKind).toBe('static');
  });

  it('RD-2: a caller\'s MCP token is refused (401) at the approver endpoint, where the dead-letter API is served; the operator\'s own approver token reaches the view', async () => {
    const server = await startIssuerServer();
    try {
      const a = server.addIssuer('a');
      const verifier = await createOidcVerifier({ issuers: [{ issuer: a.issuer, audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] }], allowInsecureLocalhost: true });
      const identity = snapshotIdentityConfig(
        {
          issuers: [{ issuer: a.issuer, namespace: 'a', tenant: { claim: 'tid' }, person: { claim: 'oid' } }],
          resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
          verifier,
        },
      );
      const runtime = createIdentityRuntime(identity);
      const callerToken = a.mint({}, { aud: AUDIENCE_MCP });
      const caller = await runtime.authenticate('mcp', `Bearer ${callerToken}`);
      const f = fixture();
      f.roleMap[caller.subject] = 'agent';
      // The approver, in the caller's tenant.
      const approver = testPrincipal({ kind: 'verified', issuer: a.issuer, subject: 'person-b', tenant: caller.tenant! });
      const { holdId } = await f.deadLetter({ principal: caller, approver });
      const refused = await runtime.authenticate('approver', `Bearer ${callerToken}`).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OAuthError);
      expect((refused as OAuthError).code).toBe(OAuthErrorCode.InvalidToken);
      expect(bearerAuthChallengeResponse(refused as OAuthError).status).toBe(401);
      const operator = await runtime.authenticate('approver', `Bearer ${a.mint({ sub: 'ops-1', oid: 'person-9', client_id: 'ops-app' }, { aud: AUDIENCE_APPROVER })}`);
      f.roleMap['ops-1'] = 'ops';
      expect((await f.view(operator, holdId))!.caller).toMatchObject({ subject: caller.subject, issuer: a.issuer });
    } finally {
      await server.close();
    }
  });

  it('the list pages by cursor (default 50, at most 100), skips what the operator may not see, past its tombstone or settled; an unusable operator sees nothing', async () => {
    const f = fixture();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push((await f.deadLetter({ args: { invoice_id: `inv-${100 + i}`, amount: 20_000 } })).holdId);
    const purge = await f.deadLetter({ tool: 'purge_cache' });
    const first = await f.gate.approvals.deadLetters(OPERATOR, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.next).toEqual(expect.any(String));
    const second = await f.gate.approvals.deadLetters(OPERATOR, { cursor: first.next!, limit: 2 });
    expect(second.next).toBeUndefined();
    expect([...first.items, ...second.items].map((v) => v.holdId).sort()).toEqual([...ids].sort());
    // A tool without a dead-letter role is in nobody's list.
    expect(await f.view(OPERATOR, purge.holdId)).toBeUndefined();
    // Odd filters take the default page.
    for (const filter of [undefined, { limit: 0 }, { limit: 2.5 }, { limit: 500 }, 'x' as never]) {
      expect((await f.gate.approvals.deadLetters(OPERATOR, filter)).items).toHaveLength(3);
    }
    expect([DEAD_LETTER_PAGE, DEAD_LETTER_PAGE_MAX]).toEqual([50, 100]);
    expect(await f.gate.approvals.deadLetters(null as never)).toEqual({ items: [] });
    expect(await f.view(null as never, ids[0]!)).toBeUndefined();
    expect(await f.view(OPERATOR, 42 as never)).toBeUndefined();
    // A settled dead letter leaves the list but keeps its view; a pending hold is no dead letter.
    expect(await f.act(OPERATOR, ids[0]!, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toHaveLength(2);
    expect((await f.view(OPERATOR, ids[0]!))!.status).toBe('completed');
    delete f.behave.issue_refund;
    const pending = await f.held('issue_refund', { invoice_id: 'inv-200', amount: 20_000, plan_handle: await f.planHandle() });
    expect(await f.view(OPERATOR, pending)).toBeUndefined();
    // A dead letter past its tombstone (before the sweep removes it) is gone from both.
    const record = await f.record(ids[1]!);
    const key = holdKeyOf(f.content, ids[1]!);
    const found = (await f.memory.get(key))!;
    await f.memory.commit({ expect: { [key]: found.version }, put: { [key]: { ...record, tombstoneUntil: f.now() } } });
    expect(await f.view(OPERATOR, ids[1]!)).toBeUndefined();
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items.map((v) => v.holdId)).toEqual([ids[2]]);
  });

  it('deadLetterRolesOf: the dead-letter role, plus the override role when set; none for a tool without deadLetter, an unknown tool, or no rulebook', () => {
    const f = fixture();
    expect(deadLetterRolesOf(f.rulebook, 'issue_refund')).toEqual(['ops', 'ops-lead']);
    expect(deadLetterRolesOf(f.rulebook, 'send_batch')).toEqual(['ops']);
    expect(deadLetterRolesOf(f.rulebook, 'purge_cache')).toEqual([]);
    expect(deadLetterRolesOf(f.rulebook, 'toString')).toEqual([]);
    expect(deadLetterRolesOf(undefined, 'issue_refund')).toEqual([]);
  });

  it('the view omits the statement when the plan it names is gone, and the request when it no longer opens or matches', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    const planKey = planKeyOf(f.content, handle);
    const plan = (await f.memory.get<PlanRecord>(planKey))!;
    // A changed plan scope rebuilds another statement: not the persisted one, so not shown.
    await f.memory.commit({ expect: { [planKey]: plan.version }, put: { [planKey]: { ...plan.value, expiresAt: plan.value.expiresAt + 1 } } });
    let view = (await f.view(OPERATOR, holdId))!;
    expect(view.statement).toBeUndefined();
    expect(view.request).toBeDefined();
    await f.memory.commit({ put: { [planKey]: null } });
    view = (await f.view(OPERATOR, holdId))!;
    expect([view.statement, view.plan]).toEqual([undefined, null]);
    // A request re-sealed with other arguments (as only the key holder could): unreadable.
    const key = requestKeyOf(holdKeyOf(f.content, holdId));
    const record = await f.record(holdId);
    const ad = sealAd('request', holdId, record.contentHash);
    const stored = await f.stored(holdId);
    const block = await new SealCounter(memorySealCounterStore()).reserve(f.keys.request.active, 1);
    await f.memory.commit({ put: { [key]: seal(f.keys.request, Buffer.from(JSON.stringify({ ...stored, args: { ...stored.args, amount: 1 } })), ad, block) } });
    view = (await f.view(OPERATOR, holdId))!;
    expect([view.request, view.caller, view.idempotencyKey]).toEqual([undefined, undefined, undefined]);
    // A plan-less dead letter: its statement has no plan scope.
    const ledger = await f.deadLetter({ tool: 'sync_ledger' });
    const ledgerView = (await f.view(OPERATOR, ledger.holdId))!;
    expect(ledgerView.statement).toMatchObject({ planId: null, planScope: null });
    expect(ledgerView.plan).toBeNull();
  });
});

// ─── Settling ───

describe('settling a dead letter', () => {
  it('RD-3: settle as done → the hold is completed, the reservation committed, the sealed request deleted; evidence names the operator and the result reference; the check-back returns the status', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    const record = await f.record(holdId);
    const answer = await f.act(OPERATOR, holdId, { action: 'settle_done', resultRef: 're_3Kx9:refund/42' });
    expect(answer).toEqual({ ok: true, status: 'completed' });
    const after = await f.record(holdId);
    expect(after.executions[0]).toMatchObject({ outcome: 'settled_done', finishedAt: f.now() });
    expect(after.tombstoneUntil).toBeDefined();
    expect((await f.op(holdId, 0))!.status).toBe('completed');
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
    const evidence = (await f.evidence('dead_letter')).at(-1)!;
    expect(evidence).toMatchObject({ outcome: 'allow', rulesFired: ['dead_letter.settled_done'], holdId, principalKey: record.principalKey });
    const action = signedAction({ resource: 'urn:mcpack:approver', holdId, statementDigest: record.statementDigest, action: 'settle_done', executionId: record.executions[0]!.id, resultRef: 're_3Kx9:refund/42', notAfter: record.deadLetterUntil! });
    expect(evidence.approval).toEqual({
      decision: 'settle_done',
      executionId: record.executions[0]!.id,
      resultRef: 're_3Kx9:refund/42',
      approverKey: approverKeyOf(f.keys.principal, OPERATOR),
      approverRole: 'ops',
      approverKind: 'verified',
      selfApproval: false,
      statementDigest: record.statementDigest,
      actionDigest: actionDigestOf(action),
    });
    expect((await f.events()).filter((e) => e.holdId === holdId).map((e) => `${e.type}:${e.status}`)).toContain('hold.completed:completed');
    expect(json(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toMatchObject({ status: 'completed', hold_id: holdId });
  });

  it('RD-4: settle as not done → the reservation is released (plan usage and caps drop by the call\'s charge), the hold is not_done, and the check-back says so', async () => {
    const f = fixture({ rulebook: { ...RULEBOOK, rollingCaps: [{ id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure: 1_000_000 }] } });
    const { holdId, handle } = await f.deadLetter();
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
    expect([...(await rolling(f)).values()]).toEqual([20_000]);
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 0, measure: 0 });
    expect([...(await rolling(f)).values()]).toEqual([0]);
    expect((await f.op(holdId, 0))!.status).toBe('released');
    expect((await f.record(holdId)).executions[0]!.outcome).toBe('settled_not_done');
    const back = json(await f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    expect(back.status).toBe('not_done');
    expect(back.message).toMatch(new RegExp(`^${HOLD_TEXTS.not_done.replace(/[.()]/g, '\\$&')}`));
    expect((await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.completed').map((e) => e.status)).toEqual(['not_done']);
  });

  it('RD-12: release window: charged at t, the hourly window rolls over, settle as not done: the current hourly window is unchanged, and the daily window that still holds t drops by the charge', async () => {
    const caps: Rulebook = {
      ...RULEBOOK,
      rollingCaps: [
        { id: 'refunds-hour', tools: ['issue_refund'], windowSeconds: 3_600, measure: 1_000_000 },
        { id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure: 1_000_000 },
      ],
    };
    const f = fixture({ rulebook: caps });
    const { holdId, handle } = await f.deadLetter({ plan: { expires_in_seconds: 86_400 } });
    f.advance(HOUR + bucketWidth(3_600));
    delete f.behave.issue_refund;
    // A charge in the current hour, on another invoice (under the threshold).
    expect(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-43', amount: 5_000, plan_handle: handle }))).toBe('done issue_refund');
    expect(await rolling(f)).toEqual(new Map([[3_600, 5_000], [86_400, 25_000]]));
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect(await rolling(f)).toEqual(new Map([[3_600, 5_000], [86_400, 5_000]]));
  });

  it('RD-15: settle as not done without proofRef by the dead-letter role → override_required; the override role without a reason, with a blank one or one over 500 characters → override_required; with a reason → accepted, recorded as an override with the reason escaped; nothing settles as not done by itself', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done' })).toEqual({ ok: false, reason: 'override_required' });
    expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done', reason: 'no charge' })).toEqual({ ok: false, reason: 'override_required' });
    for (const reason of [undefined, '   ', 'x'.repeat(501)]) {
      expect(await f.act(OVERRIDER, holdId, { action: 'settle_not_done', ...(reason === undefined ? {} : { reason }) })).toEqual({ ok: false, reason: 'override_required' });
    }
    expect((await f.evidence('dead_letter')).map((e) => e.rulesFired[0])).toEqual(Array(5).fill('dead_letter.override_required'));
    // Nothing settled it meanwhile: not the sweep, not time.
    f.advance(DAY);
    await f.sweep();
    expect((await f.record(holdId)).executions[0]!.outcome).toBe('uncertain');
    expect((await f.plan(handle)).used.issue_refund.calls).toBe(1);
    // 500 characters, one of them invisible: accepted, and shown escaped.
    const reason = `${'r'.repeat(499)}\u200b`;
    await f.fresh();
    expect(await f.act(OVERRIDER, holdId, { action: 'settle_not_done', reason })).toEqual({ ok: true, status: 'not_done' });
    const record = (await f.fresh('dead_letter'))[0]!;
    expect(record.rulesFired).toEqual(['dead_letter.settled_not_done', 'dead_letter.override']);
    expect(record.approval).toMatchObject({ decision: 'settle_not_done', override: true, reason: `${'r'.repeat(499)}\\u{200b}`, approverKey: approverKeyOf(f.keys.principal, OVERRIDER), approverRole: 'ops-lead' });
    expect(record.approval!.proofVerified).toBeUndefined();
    expect((await f.plan(handle)).used.issue_refund.calls).toBe(0);
  });

  it('RD-16: settle as not done with a proofRef, by the dead-letter role: a verifier that confirms → accepted with proofVerified; one that says no, throws, times out or answers oddly, or no verifier → override_required; the override role with a reason → an override with proofVerified false; after the retention only an override', async () => {
    const proof = testProofVerifier('confirm');
    const f = fixture({ proofVerifiers: { issue_refund: proof.verifier }, proofVerifierTimeoutMs: 20 });
    const confirmed = await f.deadLetter({ args: { invoice_id: 'inv-1', amount: 20_000 } });
    const view = (await f.view(OPERATOR, confirmed.holdId))!;
    expect(await f.act(OPERATOR, confirmed.holdId, { action: 'settle_not_done', proofRef: 'ch_123' })).toEqual({ ok: true, status: 'not_done' });
    expect(proof.calls.map((c) => c.input)).toEqual([{ tool: 'issue_refund', proofRef: 'ch_123', idempotencyKey: view.idempotencyKey, executionId: view.executions[0]!.id }]);
    const record = (await f.fresh('dead_letter'))[0]!;
    expect(record.rulesFired).toEqual(['dead_letter.settled_not_done', 'dead_letter.proof_verified']);
    expect(record.approval).toMatchObject({ proofRef: 'ch_123', proofVerified: true });
    expect(record.approval!.override).toBeUndefined();

    for (const mode of ['deny', 'throw', 'hang', 'odd'] as const) {
      proof.state.mode = mode;
      const { holdId } = await f.deadLetter({ args: { invoice_id: `inv-${mode.length}0`, amount: 20_000 } });
      await f.fresh();
      expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done', proofRef: 'ch_123' })).toEqual({ ok: false, reason: 'override_required' });
      expect((await f.fresh('dead_letter'))[0]!.approval).toMatchObject({ proofRef: 'ch_123', proofVerified: false });
      if (mode === 'hang') expect(proof.calls.at(-1)!.signal.aborted).toBe(true);
      if (mode === 'deny') {
        // The same proof by the override role, with a reason: an override, the proof unconfirmed.
        expect(await f.act(OVERRIDER, holdId, { action: 'settle_not_done', proofRef: 'ch_123', reason: 'processor says no charge' })).toEqual({ ok: true, status: 'not_done' });
        expect((await f.fresh('dead_letter'))[0]!.approval).toMatchObject({ override: true, proofVerified: false, reason: 'processor says no charge' });
      }
    }
    // No verifier for the tool.
    const ledger = await f.deadLetter({ tool: 'sync_ledger' });
    await f.fresh();
    expect(await f.act(OPERATOR, ledger.holdId, { action: 'settle_not_done', proofRef: 'ch_9' })).toEqual({ ok: false, reason: 'override_required' });
    expect((await f.fresh('dead_letter'))[0]!.approval).toMatchObject({ proofRef: 'ch_9', proofVerified: false });
    // After the retention the run's idempotency key is gone: nothing can be confirmed, the verifier isn't asked.
    proof.state.mode = 'confirm';
    const late = await f.deadLetter({ args: { invoice_id: 'inv-77', amount: 20_000 } });
    f.advance(DEAD_LETTER_RETENTION_MS);
    await f.sweep();
    const asked = proof.calls.length;
    await f.fresh();
    // A verifier that wasn't asked said nothing about the proof: neither record says that it did.
    expect(await f.act(OPERATOR, late.holdId, { action: 'settle_not_done', proofRef: 'ch_123' })).toEqual({ ok: false, reason: 'override_required' });
    const refused = (await f.fresh('dead_letter'))[0]!.approval!;
    expect([refused.proofRef, 'proofVerified' in refused]).toEqual(['ch_123', false]);
    expect(await f.act(OVERRIDER, late.holdId, { action: 'settle_not_done', proofRef: 'ch_123', reason: 'checked by hand' })).toEqual({ ok: true, status: 'not_done' });
    const settled = (await f.fresh('dead_letter'))[0]!.approval!;
    expect([settled.proofRef, settled.override, 'proofVerified' in settled]).toEqual(['ch_123', true, false]);
    expect(proof.calls).toHaveLength(asked);
  });

  it('the proof verifier is asked with a 5 s default timeout, and only true counts', async () => {
    expect(PROOF_VERIFIER_TIMEOUT_MS).toBe(5_000);
    const input = { tool: 't', proofRef: 'p', idempotencyKey: 'k', executionId: 'e' };
    expect(await askProofVerifier(async () => true, input)).toBe(true);
    expect(await askProofVerifier(async () => false, input)).toBe(false);
    expect(await askProofVerifier((() => { throw new Error('sync'); }) as unknown as ProofVerifier, input)).toBe(false);
    let frozen = false;
    expect(await askProofVerifier(async (seen) => ((frozen = Object.isFrozen(seen)), true), input)).toBe(true);
    expect(frozen).toBe(true);
  });

  it('a settle of an earlier uncertain execution while the latest runs: that execution alone, the hold still executing with its request; then a settle of the running one is stale_execution', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    const [first, second] = (await f.record(holdId)).executions;
    expect(second!.outcome).toBe('running');
    const running = (await f.view(OPERATOR, holdId))!;
    expect([running.status, running.executions[1]]).toEqual(['executing', expect.not.objectContaining({ errorClass: expect.anything() })]);
    expect(await f.act(OVERRIDER, holdId, { ...OVERRIDE, executionId: first!.id })).toEqual({ ok: true, status: 'executing' });
    const record = await f.record(holdId);
    expect(record.executions.map((e) => e.outcome)).toEqual(['settled_not_done', 'running']);
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeDefined();
    expect((await f.plan(handle)).used.issue_refund.calls).toBe(1);
    expect((await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.completed')).toEqual([]);
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', executionId: second!.id })).toEqual({ ok: false, reason: 'stale_execution' });
    await f.settled();
  });

  it('a settle finds the execution\'s operation record missing: the hold alone is settled; a store that refuses it otherwise is an error', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    await f.memory.commit({ put: { [(await f.record(holdId)).executions[0]!.opKey]: null } });
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect((await f.plan(handle)).used.issue_refund.calls).toBe(1);

    let refuse = false;
    const g = fixture({ wrap: (memory) => around(memory, async (batch) => (refuse && batch.put[Object.keys(batch.put).find((k) => k.startsWith('hold/'))!] !== undefined ? { ok: false, conflict: 'store_full' } : undefined)) });
    const other = await g.deadLetter();
    await g.memory.commit({ put: { [(await g.record(other.holdId)).executions[0]!.opKey]: null } });
    refuse = true;
    await expect(g.act(OPERATOR, other.holdId, { action: 'settle_done' })).rejects.toThrow(/the state store refused it/);
  });
});

// ─── Re-dispatch ───

describe('re-dispatching a dead letter', () => {
  it('RD-5: re-dispatch → a new execution ID; the upstream sees arguments byte-identical to the stored canonical request; dead_letter and authorized evidence before dispatch, hold.decided', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const stored = await f.stored(holdId);
    let seenAtRun: string[] = [];
    f.behave.issue_refund = async () => {
      seenAtRun = (await f.evidence()).filter((e) => e.holdId === holdId).map((e) => e.phase);
      return 'refunded';
    };
    const answer = await f.act(OPERATOR, holdId, { action: 'redispatch' });
    expect(answer).toEqual({ ok: true, status: 'executing', newExecutionId: expect.stringMatching(/^exe_[A-Za-z0-9_-]{22}$/) });
    const newId = (answer as { newExecutionId: string }).newExecutionId;
    await f.settled();
    const record = await f.record(holdId);
    expect(record.executions.map((e) => [e.id === newId, e.attempt, e.outcome])).toEqual([
      [false, 1, 'uncertain'],
      [true, 2, 'completed'],
    ]);
    expect(record.status).toBe('completed');
    expect(record.decided).toMatchObject({ decision: 'approve', approverRole: 'finance' });
    expect(f.calls).toHaveLength(2);
    expect(JSON.stringify(f.calls[1]!.args)).toBe(canonicalise(stored.args));
    expect(f.calls[1]!.ctx).toMatchObject({ trigger: 'approval', holdId, executionId: newId, attempt: 2, idempotencyKey: stored.idempotencyKey });
    expect(seenAtRun.filter((p) => p === 'dead_letter' || p === 'authorized').sort()).toEqual(['authorized', 'authorized', 'dead_letter']);
    const authorized = (await f.evidence('authorized')).find((e) => e.decisionId === f.calls[1]!.ctx.decisionId)!;
    expect(authorized.approval).toMatchObject({ decision: 'redispatch', executionId: record.executions[0]!.id, newExecutionId: newId, approverRole: 'ops' });
    expect((await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.decided').map((e) => e.status)).toEqual(['executing', 'executing']);
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('refunded');
  });

  it('RD-5: each of checks 2 to 7 refuses it with its reason (unreadable request, hook false or failing, plan expired, policy changed, tool not visible, over limits, rules changed); the hold stays uncertain and nothing runs', async () => {
    const hook = { answer: true as boolean | 'throw' };
    const risk = testEngine();
    const f = fixture({
      callerStatus: async () => {
        if (hook.answer === 'throw') throw new Error('directory down');
        return hook.answer;
      },
      riskEngine: risk.engine,
    });
    const letters: string[] = [];
    for (let i = 0; i < 6; i += 1) letters.push((await f.deadLetter({ args: { invoice_id: `inv-${10 + i}`, amount: 20_000 } })).holdId);
    const spent = await f.deadLetter({ args: { invoice_id: 'inv-30', amount: 20_000 }, plan: { limits: { issue_refund: { max_calls: 1 } } } });
    const runs = f.calls.length;
    const expectRefused = async (holdId: string, answer: unknown) => {
      expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual(answer);
      expect((await f.record(holdId)).status).toBe('uncertain');
      expect((await f.record(holdId)).executions).toHaveLength(1);
    };
    // Check 2: a request re-sealed with other arguments.
    const key = requestKeyOf(holdKeyOf(f.content, letters[0]!));
    const stored = await f.stored(letters[0]!);
    const block = await new SealCounter(memorySealCounterStore()).reserve(f.keys.request.active, 1);
    await f.memory.commit({ put: { [key]: seal(f.keys.request, Buffer.from(JSON.stringify({ ...stored, args: { ...stored.args, amount: 1 } })), sealAd('request', letters[0]!, (await f.record(letters[0]!)).contentHash), block) } });
    await expectRefused(letters[0]!, { ok: true, status: 'uncertain', refusal: 'request_unreadable' });
    // Check 3: the hook says no, then fails.
    hook.answer = false;
    await expectRefused(letters[1]!, { ok: true, status: 'uncertain', refusal: 'caller_inactive' });
    hook.answer = 'throw';
    await expectRefused(letters[1]!, { ok: false, reason: 'caller_check_unavailable' });
    hook.answer = true;
    // Check 5: the role mapping no longer shows the tool.
    f.roleMap['person-a'] = 'finance';
    await expectRefused(letters[2]!, { ok: true, status: 'uncertain', refusal: 'tool_not_available' });
    f.roleMap['person-a'] = 'agent';
    // Check 6: the plan's limit is spent by the first run.
    await expectRefused(spent.holdId, { ok: true, status: 'uncertain', refusal: 'over_limits' });
    // Check 7: the engine now denies.
    risk.state.mode = 'deny';
    await expectRefused(letters[3]!, { ok: true, status: 'uncertain', refusal: 'rules_changed' });
    risk.state.mode = 'allow';
    // Check 4: a new policy (another gate over the same store and keys).
    const changed: Rulebook = { ...RULEBOOK, planCaps: { '*': { ...RULEBOOK.planCaps['*']!, maxExpiresInSeconds: 6 * 86_400 } } };
    const g = fixture({ share: f.shared, rulebook: changed });
    expect(await g.act(OPERATOR, letters[4]!, { action: 'redispatch' })).toEqual({ ok: true, status: 'uncertain', refusal: 'policy_changed' });
    // Check 4: the plan expired (the dead letter outlives it).
    f.advance((await f.plan((await f.stored(letters[5]!)).planHandle!)).expiresAt - f.now());
    await expectRefused(letters[5]!, { ok: true, status: 'uncertain', refusal: 'plan_expired' });
    expect(f.calls.length + g.calls.length).toBe(runs);
    // Each refusal is recorded with its reason.
    const refusals = (await f.evidence('dead_letter')).filter((e) => e.outcome === 'deny').map((e) => e.rulesFired[0]);
    expect(refusals).toEqual(expect.arrayContaining(['hold.request_unreadable', 'hold.caller_inactive', 'caller.check_unavailable', 'hold.tool_not_available', 'hold.over_limits', 'hold.rules_changed', 'hold.policy_changed', 'hold.plan_expired']));
  });

  it('RD-6: budget across attempts: with room for one more call the re-dispatch is over_limits; with two, after any sequence of re-dispatches and settlements the charges equal the executions not settled as not done and never exceed the budget', async () => {
    // Room for exactly the first run: a re-dispatch has none; settling the latest as not done ends the hold.
    const f = fixture();
    const one = await f.deadLetter({ plan: { limits: { issue_refund: { max_calls: 1 } } } });
    expect(await f.act(OPERATOR, one.holdId, { action: 'redispatch' })).toEqual({ ok: true, status: 'uncertain', refusal: 'over_limits' });
    expect(await f.act(OVERRIDER, one.holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect(await f.act(OPERATOR, one.holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'already_decided' });
    expect((await f.plan(one.handle)).used.issue_refund.calls).toBe(0);

    // Room for two: execution 1 uncertain, execution 2 uncertain, a third has no room until
    // the operator settles the first as not done.
    const { holdId, handle } = await f.deadLetter({ args: { invoice_id: 'inv-2', amount: 20_000 }, plan: { limits: { issue_refund: { max_calls: 2 } } } });
    const used = async () => (await f.plan(handle)).used.issue_refund.calls;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    expect([await used(), (await f.record(holdId)).status]).toEqual([2, 'uncertain']);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: true, status: 'uncertain', refusal: 'over_limits' });
    const [first] = (await f.record(holdId)).executions;
    expect(await f.act(OVERRIDER, holdId, { ...OVERRIDE, executionId: first!.id })).toEqual({ ok: true, status: 'uncertain' });
    expect(await used()).toBe(1);
    f.behave.issue_refund = () => 'refunded';
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    const record = await f.record(holdId);
    expect(record.executions.map((e) => e.outcome)).toEqual(['settled_not_done', 'uncertain', 'completed']);
    const charged = record.executions.filter((e) => e.outcome !== 'settled_not_done').length;
    expect(await used()).toBe(charged);
    expect(charged).toBeLessThanOrEqual(2);
    expect((await f.plan(handle)).used.issue_refund.measure).toBe(charged * 20_000);
  });

  it('RD-7: an action carrying arguments or a request is rejected; naming an earlier execution, or a stale statement digest → stale_execution or stale_statement; two operators at once → one new execution; the same operator repeating → the same status, no second run', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const record = await f.record(holdId);
    const base = { executionId: record.executions[0]!.id, statementDigest: record.statementDigest };
    for (const body of [
      { ...base, action: 'redispatch', arguments: { amount: 1 } },
      { ...base, action: 'redispatch', request: { tool: 'issue_refund', args: {} } },
      { ...base, action: 'redispatch', resultRef: 'r1' },
      { ...base, action: 'settle_done', proofRef: 'p1' },
      { ...base, action: 'settle_done', resultRef: 'has space' },
      { ...base, action: 'settle_not_done', proofRef: 'x'.repeat(257) },
      { ...base, action: 'settle_not_done', reason: 42 },
      { ...base, action: 'redispatch', executionId: 7 },
      { ...base, action: 'rerun' },
      { ...base, action: 'redispatch', [Symbol('x')]: 1 },
      null,
      [base],
    ]) {
      await expect(f.gate.approvals.act(OPERATOR, holdId, body as never)).rejects.toThrow(TypeError);
    }
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch', statementDigest: 'sha384:stale' })).toEqual({ ok: false, reason: 'stale_statement' });
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch', executionId: 'exe_unknown' })).toEqual({ ok: false, reason: 'stale_execution' });
    // Two operators at once: one new execution.
    const both = await Promise.all([f.act(OPERATOR, holdId, { action: 'redispatch' }), f.act(OPERATOR_2, holdId, { action: 'redispatch' })]);
    expect(both.map((a) => (a.ok ? a.status : a.reason)).sort()).toEqual(['executing', 'stale_execution']);
    const won = both.find((a) => a.ok)!;
    const after = await f.record(holdId);
    expect(after.executions).toHaveLength(2);
    // The winner repeating it: the same status and execution, no second run; a re-dispatch naming the earlier one: stale.
    const winner = both[0]!.ok ? OPERATOR : OPERATOR_2;
    expect(await f.act(winner, holdId, { action: 'redispatch', executionId: base.executionId })).toEqual(won);
    expect(await f.act(OPERATOR_2 === winner ? OPERATOR : OPERATOR_2, holdId, { action: 'redispatch', executionId: base.executionId })).toEqual({ ok: false, reason: 'stale_execution' });
    await f.settled();
    expect(f.calls).toHaveLength(2);
    expect(await f.act(winner, holdId, { action: 'redispatch', executionId: base.executionId })).toEqual({ ...won, status: 'uncertain' });
    expect(f.calls).toHaveLength(2);
    // A settle repeated by the same operator: its status; by another: already_decided.
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect(await f.act(OPERATOR_2, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'already_decided' });
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'already_decided' });
  });

  it.each([
    // It used to answer request_deleted, request_unreadable and over_limits here.
    ['its own check for the request', 'hold-request/', 1, {}],
    ['reading the request to run it', 'hold-request/', 2, {}],
    ['the plan check, the plan having room for one more run', 'plan/', 1, { limits: { issue_refund: { max_calls: 2 } } }],
  ])('RD-7: two operators at once, the second held up at %s until the first one\'s run has ended: stale_execution, and no record says otherwise', async (_, prefix, nth, plan) => {
    const a = fixture();
    const { holdId } = await a.deadLetter({ plan });
    const b = fixture({ share: a.shared, wrap: (memory) => heldUp(memory, prefix, nth, async () => {
      delete a.behave['issue_refund'];
      first = await a.act(OPERATOR, holdId, { action: 'redispatch' });
      await a.settled();
      expect((await a.record(holdId)).status).toBe('completed');
    }) });
    let first: unknown;
    await a.fresh();
    const second = await b.act(OPERATOR_2, holdId, { action: 'redispatch' });
    expect(first).toMatchObject({ ok: true, status: 'executing' });
    expect(second).toEqual({ ok: false, reason: 'stale_execution' });
    await b.settled();
    expect([a.calls.length, b.calls.length]).toEqual([2, 0]);
    expect((await a.fresh('dead_letter')).map((r) => r.rulesFired).sort()).toEqual([['dead_letter.redispatched'], ['dead_letter.stale_execution']]);
  });

  it('RD-7: two operators at once, the second\'s caller check unavailable while the first one\'s run starts: stale_execution, not caller_check_unavailable', async () => {
    const a = fixture();
    const { holdId } = await a.deadLetter();
    let first: unknown;
    const b = fixture({
      share: a.shared,
      callerStatus: async () => {
        a.hang('issue_refund');
        first ??= await a.act(OPERATOR, holdId, { action: 'redispatch' });
        throw new Error('the check is down');
      },
    });
    await a.fresh();
    expect(await b.act(OPERATOR_2, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'stale_execution' });
    expect(first).toMatchObject({ ok: true, status: 'executing' });
    a.release();
    await a.settled();
    expect((await a.fresh('dead_letter')).map((r) => r.rulesFired).sort()).toEqual([['dead_letter.redispatched'], ['dead_letter.stale_execution']]);
  });

  it('two operators settling with proof at once, the second held up before its proof is checked: already_decided, not override_required', async () => {
    const proofVerifiers = { issue_refund: async () => true };
    const a = fixture({ proofVerifiers });
    const { holdId } = await a.deadLetter();
    const action = { action: 'settle_not_done', proofRef: 'ch_123' } as const;
    const b = fixture({ share: a.shared, proofVerifiers, wrap: (memory) => heldUp(memory, 'hold-request/', 1, async () => {
      expect(await a.act(OPERATOR, holdId, action)).toEqual({ ok: true, status: 'not_done' });
    }) });
    await a.fresh();
    expect(await b.act(OPERATOR_2, holdId, action)).toEqual({ ok: false, reason: 'already_decided' });
    expect((await a.fresh('dead_letter')).map((r) => r.rulesFired[0]).sort()).toEqual(['dead_letter.already_decided', 'dead_letter.settled_not_done']);
  });

  it('RD-14: a hold re-dispatched until it has 8 executions, with facts at their cap and a full delegation chain, stays under the record limit; a ninth is attempt_limit; every execution can still be settled, and the request goes when the latest is final', async () => {
    // Eight hops, the longest a hold's principal (2,048 bytes of JSON) leaves room for (21A-07b).
    const hops = Array.from({ length: 8 }, (_, i) => ({ issuer: ISS, subject: `${'h'.repeat(60)}-${i}` }));
    const caller = person('person-a', { delegation: hops });
    const f = fixture();
    const { holdId } = await f.deadLetter({ principal: caller });
    const key = holdKeyOf(f.content, holdId);
    const found = (await f.memory.get<CallHoldRecord>(key))!;
    const facts = { note: 'x'.repeat(1012) };
    expect(Buffer.byteLength(JSON.stringify(facts))).toBe(1023);
    await f.memory.commit({ expect: { [key]: found.version }, put: { [key]: { ...found.value, facts } } });
    for (let i = 1; i < 8; i += 1) {
      expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
      await f.settled();
    }
    const record = await f.record(holdId);
    expect(record.executions.map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Buffer.byteLength(JSON.stringify([key, record]))).toBeLessThan(16 * 1024);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'attempt_limit' });
    for (const [i, execution] of record.executions.entries()) {
      const latest = i === record.executions.length - 1;
      const answer = await (i % 2 === 0
        ? f.act(OPERATOR, holdId, { action: 'settle_done', executionId: execution.id })
        : f.act(OVERRIDER, holdId, { ...OVERRIDE, executionId: execution.id }));
      expect(answer).toEqual({ ok: true, status: latest ? 'not_done' : 'uncertain' });
      expect(await f.memory.get(requestKeyOf(key)) === undefined).toBe(latest);
    }
    const final = await f.record(holdId);
    expect(final.executions.map((e) => e.outcome)).toEqual(Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? 'settled_done' : 'settled_not_done')));
    expect(Buffer.byteLength(JSON.stringify([key, final]))).toBeLessThan(16 * 1024);
  });

  it('a plan-less dead letter re-dispatches without a plan bound: its start batch carries the retention\'s end alone', async () => {
    let notAfter: number | undefined;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (Object.values(batch.put).some((v) => (v as { status?: string } | null)?.status === 'executing')) notAfter = batch.notAfter;
        }),
    });
    const { holdId } = await f.deadLetter({ tool: 'sync_ledger' });
    const until = (await f.record(holdId)).deadLetterUntil;
    f.advance(2 * DAY);
    delete f.behave.sync_ledger;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    expect(notAfter).toBe(until);
    expect((await f.record(holdId)).status).toBe('completed');
  });

  it('refused actions before the checks: unknown and non-string hold IDs, an unusable operator, a bad attestation, and a tool without a dead-letter role; a hold that keeps changing gives up; a refused re-dispatch that can\'t be recorded is an error', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    expect(await f.act(OPERATOR, 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect(await f.gate.approvals.act(OPERATOR, 42 as never, { action: 'settle_done', executionId: 'x', statementDigest: 'sha384:y' })).toEqual({ ok: false, reason: 'not_found' });
    const records = (await f.evidence('dead_letter')).length;
    expect(await f.act(null as never, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence('dead_letter')).length).toBe(records);
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', attestation: 'not base64url!' })).toEqual({ ok: false, reason: 'attestation_invalid' });
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', attestation: 'A'.repeat(4097) })).toEqual({ ok: false, reason: 'attestation_too_large' });
    const purge = await f.deadLetter({ tool: 'purge_cache' });
    expect(await f.act(OPERATOR, purge.holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    // An operator the role mapping gives no role: refused, recorded with no role.
    await f.fresh();
    expect(await f.act(person('person-z'), holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.fresh('dead_letter'))[0]!.approval).toMatchObject({ approverRole: '', decision: 'settle_done' });
    // An attestation is carried unchanged.
    await f.fresh();
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', attestation: 'c2lnbmVk' })).toEqual({ ok: true, status: 'completed' });
    expect((await f.fresh('dead_letter'))[0]!.approval!.attestation).toBe('c2lnbmVk');

    // Another writer changes the hold just before every hold write, so each conflicts: the action gives up.
    let conflict = false;
    const g = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          const hold = Object.keys(batch.put).find((k) => k.startsWith('hold/'));
          if (conflict && hold !== undefined) await memory.commit({ put: { [hold]: (await memory.get(hold))!.value } });
        }),
    });
    const stuck = await g.deadLetter();
    conflict = true;
    await expect(g.act(OPERATOR, stuck.holdId, { action: 'settle_done' })).rejects.toThrow(/kept changing/);
    await expect(g.act(OVERRIDER, stuck.holdId, OVERRIDE)).rejects.toThrow(/kept changing/);
    await expect(g.act(OPERATOR, stuck.holdId, { action: 'redispatch' })).rejects.toThrow(/kept changing/);
    // The same with its operation record gone (the hold alone is settled, and conflicts).
    conflict = false;
    await g.memory.commit({ put: { [(await g.record(stuck.holdId)).executions[0]!.opKey]: null } });
    conflict = true;
    await expect(g.act(OPERATOR, stuck.holdId, { action: 'settle_done' })).rejects.toThrow(/kept changing/);
    expect((await g.record(stuck.holdId)).status).toBe('uncertain');

    // A re-dispatch refused at the checks whose record the store refuses.
    let refuseRecords = false;
    const h = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => (refuseRecords && Object.keys(batch.put).every((k) => k.startsWith('evidence/')) ? { ok: false, conflict: 'store_full' } : undefined)),
    });
    const spent = await h.deadLetter({ plan: { limits: { issue_refund: { max_calls: 1 } } } });
    refuseRecords = true;
    await expect(h.act(OPERATOR, spent.holdId, { action: 'redispatch' })).rejects.toThrow(/the state store refused it/);

    // A refused attempt whose record the store throws on: the answer is the same (best effort).
    let throwRecords = false;
    const k = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (throwRecords && Object.keys(batch.put).every((key) => key.startsWith('evidence/'))) throw new Error('disk gone');
        }),
    });
    const lost = await k.deadLetter();
    throwRecords = true;
    expect(await k.act(OPERATOR, lost.holdId, { action: 'settle_not_done' })).toEqual({ ok: false, reason: 'override_required' });
  });
});

// ─── Retention, never automatic ───

describe('retention and the sweep', () => {
  it('RD-8: never automatic: time, sweeps, the end of the retention and of the tombstone, and a restart (another gate over the same store) start no run and settle nothing', async () => {
    const f = fixture();
    const { holdId, handle } = await f.deadLetter();
    const runs = f.calls.length;
    for (const step of [HOUR, DAY, DEAD_LETTER_RETENTION_MS]) {
      f.advance(step);
      await f.sweep();
      expect((await f.record(holdId)).executions.map((e) => e.outcome)).toEqual(['uncertain']);
    }
    const restarted = fixture({ share: f.shared });
    await restarted.sweep();
    await restarted.settled();
    expect(f.calls.length + restarted.calls.length).toBe(runs);
    expect((await f.plan(handle)).used.issue_refund.calls).toBe(1);
    f.advance(30 * DAY);
    expect((await restarted.sweep()).tombstones).toBe(1);
    expect(await f.memory.get(holdKeyOf(f.content, holdId))).toBeUndefined();
    expect(f.calls.length + restarted.calls.length).toBe(runs);
  });

  it('RD-9: after 7 days unsettled the request and salts are deleted, the hold stays an uncertain tombstone that can still be settled, a re-dispatch gets request_deleted; a rotated request key stays usable until then; the self-action check still holds; a re-dispatch\'s notAfter is the plan\'s expiry when that is the earlier', async () => {
    let notAfter: number | undefined;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (Object.values(batch.put).some((v) => (v as { status?: string } | null)?.status === 'executing')) notAfter = batch.notAfter;
        }),
    });
    const { holdId, handle } = await f.deadLetter({ plan: { expires_in_seconds: 3 * 86_400 } });
    const view = (await f.view(OPERATOR, holdId))!;
    const record = await f.record(holdId);
    // A request-key rotation: the old key, retired, still opens the dead letter's request.
    const old = f.keys.request.active;
    f.keys.request = ringOf(keyOf('req-2'), [old]);
    expect((await f.view(OPERATOR, holdId))!.idempotencyKey).toBe(view.idempotencyKey);
    // The hold's own expiry passed, the plan's not: a re-dispatch runs, bound by the plan's expiry, the earlier of the two here.
    f.advance(2 * DAY);
    expect(f.now()).toBeGreaterThan(record.expiresAt);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    expect(notAfter).toBe((await f.plan(handle)).expiresAt);
    const latest = await f.record(holdId);
    expect(latest.deadLetterUntil).toBe(f.now() + DEAD_LETTER_RETENTION_MS);

    // Not before the retention ends, then once.
    f.advance(DEAD_LETTER_RETENTION_MS - 1);
    expect((await f.sweep()).deadLetters).toBe(0);
    f.advance(1);
    await f.fresh();
    const events = (await f.events()).length;
    expect(await f.sweep()).toMatchObject({ deadLetters: 1, errors: 0 });
    expect((await f.sweep()).deadLetters).toBe(0);
    expect((await f.events()).length).toBe(events);
    const tomb = await f.record(holdId);
    expect(tomb.status).toBe('uncertain');
    expect(tomb.tombstoneUntil).toBe(f.now() + 86_400_000);
    expect(await f.memory.get(requestKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();
    const expired = (await f.fresh('dead_letter'))[0]!;
    expect(expired).toMatchObject({ rulesFired: ['dead_letter.retention_ended'], holdId, outcome: 'deny' });
    // Byte scan: no salt and no idempotency key anywhere in the store.
    const everything = JSON.stringify((await f.scan('')).map(([k, v]) => [k, v]));
    for (const secret of [view.requestSalt!, view.requesterSalt!, view.idempotencyKey!]) expect(everything).not.toContain(secret);
    expect(await f.scan('hold-request/')).toEqual([]);

    // Settling still works with the persisted digest; the self-action check still holds.
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'request_deleted' });
    f.clientRoles['ops-console'] = 'ops';
    expect(await f.act(person('person-a', { clientId: 'ops-console' }), holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'self_approval' });
    f.roleMap['person-h'] = 'ops';
    expect(await f.act(person('person-h', { delegation: [{ subject: 'person-a' }] }), holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'self_approval' });
    const execution = tomb.executions.at(-1)!.id;
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', executionId: execution, statementDigest: record.statementDigest })).toEqual({ ok: true, status: 'completed' });
    // Execution 1 is still uncertain and can be settled until the tombstone ends.
    expect(await f.act(OVERRIDER, holdId, { ...OVERRIDE, executionId: tomb.executions[0]!.id })).toEqual({ ok: true, status: 'completed' });
  });

  it.each(['issue_refund', 'sync_ledger'])('%s: the retention ends at deadLetterUntil by gate time, sweep or not: a millisecond before, the request is there; from then on the views and the list have what they have after the sweep, redispatch is request_deleted with nothing asked or run, and the verifier is not asked', async (tool) => {
    const proof = testProofVerifier('confirm');
    const callerStatus = vi.fn(async () => true);
    const f = fixture({ proofVerifiers: { [tool]: proof.verifier }, callerStatus });
    const { holdId } = await f.deadLetter({ tool, plan: { expires_in_seconds: 7 * 86_400 } });
    f.advance(DEAD_LETTER_RETENTION_MS - 1);
    expect((await f.view(OPERATOR, holdId))!).toMatchObject({ request: { tool }, idempotencyKey: expect.any(String) });
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items[0]!.request).toBeDefined();
    expect((await f.gate.approvals.get(BOB, holdId))!.statement).toBeDefined();

    f.advance(1);
    const view = (await f.view(OPERATOR, holdId))!;
    const listed = (await f.gate.approvals.deadLetters(OPERATOR)).items;
    const approverView = (await f.gate.approvals.get(BOB, holdId))!;
    for (const key of ['request', 'requestSalt', 'requesterSalt', 'idempotencyKey', 'caller', 'role', 'statement']) expect(view).not.toHaveProperty(key);
    expect(view.plan).toBeNull();
    for (const key of ['request', 'caller', 'statement']) expect(approverView).not.toHaveProperty(key);
    expect(approverView.plan).toBeNull();
    const [asked, runs, checked] = [proof.calls.length, f.calls.length, callerStatus.mock.calls.length];
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'request_deleted' });
    expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done', proofRef: 'ch_1' })).toEqual({ ok: false, reason: 'override_required' });
    expect([proof.calls.length, f.calls.length, callerStatus.mock.calls.length]).toEqual([asked, runs, checked]);
    // The sweep changes nothing an operator sees, and records the end once.
    await f.fresh();
    expect(await f.sweep()).toMatchObject({ deadLetters: 1, errors: 0 });
    expect((await f.sweep()).deadLetters).toBe(0);
    expect((await f.fresh('dead_letter')).map((e) => e.rulesFired)).toEqual([['dead_letter.retention_ended']]);
    expect(await f.view(OPERATOR, holdId)).toEqual(view);
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toEqual(listed);
    expect(await f.gate.approvals.get(BOB, holdId)).toEqual(approverView);
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
  });

  it('a re-dispatch that began before the end is request_deleted and runs nothing when the end passes while it is being checked', async () => {
    let pass = (): void => undefined;
    const f = fixture({ callerStatus: async () => (pass(), true) });
    const { holdId } = await f.deadLetter({ tool: 'sync_ledger' });
    f.advance(DEAD_LETTER_RETENTION_MS - 1);
    pass = () => f.advance(1);
    const runs = f.calls.length;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'request_deleted' });
    await f.settled();
    expect(f.calls).toHaveLength(runs);
    expect((await f.record(holdId)).executions).toHaveLength(1);
  });

  it('a re-dispatch whose end passes between its own check and the run\'s read of the request is request_deleted, and the hold stays as it was', async () => {
    let pass: (() => void) | undefined;
    const f = fixture({
      wrap: (memory) =>
        ({
          ...around(memory, async () => undefined),
          async get(key: string, o?: { readonly fresh?: boolean }) {
            if (key.startsWith('hold-request/') && pass !== undefined) {
              pass();
              pass = undefined;
            }
            return memory.get(key, o);
          },
        }) as StateStore,
    });
    const { holdId } = await f.deadLetter({ tool: 'sync_ledger' });
    f.advance(DEAD_LETTER_RETENTION_MS - 1);
    pass = () => f.advance(1);
    const before = await f.record(holdId);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'request_deleted' });
    expect(await f.record(holdId)).toEqual(before);
  });

  it('a re-dispatch queues no start batch once the end has passed, whichever read of its plan it passes at', async () => {
    const rulebook = { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, deadLetter: { role: 'ops', retentionDays: 1 } } } };
    let passed = 0;
    for (let nth = 1; nth <= 6; nth += 1) {
      let left = 0;
      let pass = (): void => undefined;
      const f = fixture({
        rulebook,
        wrap: (memory) =>
          ({
            ...around(memory, async () => undefined),
            async get(key: string, o?: { readonly fresh?: boolean }) {
              if (key.startsWith('plan/') && left > 0 && (left -= 1) === 0) pass();
              return memory.get(key, o);
            },
          }) as StateStore,
      });
      const { holdId } = await f.deadLetter({ plan: { expires_in_seconds: 3 * 86_400 } });
      f.advance(DAY - 1);
      pass = () => {
        passed += 1;
        f.advance(1);
      };
      left = nth;
      const before = passed;
      const answer = await f.act(OPERATOR, holdId, { action: 'redispatch' });
      await f.settled();
      if (passed === before) break;
      expect(answer).toEqual({ ok: false, reason: 'request_deleted' });
      expect((await f.record(holdId)).executions).toHaveLength(1);
    }
    expect(passed).toBeGreaterThan(1);
  });

  it('the proof verifier is not asked when the end passes while the request is being read', async () => {
    const proof = testProofVerifier('confirm');
    let pass: (() => void) | undefined;
    const f = fixture({
      proofVerifiers: { sync_ledger: proof.verifier },
      wrap: (memory) =>
        ({
          ...around(memory, async () => undefined),
          async get(key: string, o?: { readonly fresh?: boolean }) {
            const found = await memory.get(key, o);
            // The second read of the request is the verifier's own: the first only asks whether it is there.
            if (key.startsWith('hold-request/') && pass !== undefined) pass();
            return found;
          },
        }) as StateStore,
    });
    const { holdId } = await f.deadLetter({ tool: 'sync_ledger' });
    f.advance(DEAD_LETTER_RETENTION_MS - 1);
    let reads = 0;
    pass = () => {
      if ((reads += 1) === 2) f.advance(1);
    };
    const asked = proof.calls.length;
    expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done', proofRef: 'ch_1' })).toEqual({ ok: false, reason: 'override_required' });
    expect(reads).toBe(2);
    expect(proof.calls).toHaveLength(asked);
  });

  it.each([
    ['at the end: nothing runs', 0],
    ['a millisecond before the end: it runs', 1],
  ])('over the file store, a start batch queued before the end and appended %s', async (_, early) => {
    const home = await journalHome();
    const table = lockTable();
    const other = table.provider();
    const own = table.provider();
    let waiting = (): void => undefined;
    const rulebook = { ...J_RULEBOOK, tools: { ...J_RULEBOOK.tools, issue_refund: { ...J_RULEBOOK.tools.issue_refund!, deadLetter: { role: 'ops', retentionDays: 1 } } } };
    const g = await startGate(home, {
      keys: { content: jring(jkey('c1')), principal: jring(jkey('p1')), request: jring(jkey('r1')) },
      rulebook,
      store: {
        locks: {
          ...own,
          tryExclusive: (name) => {
            const got = own.tryExclusive(name);
            if (name === 'write' && !got) waiting();
            return got;
          },
        },
      },
    });
    try {
      g.hang('issue_refund');
      const plan = json(await g.call(ALICE, 'declare_intent', { goal: 'run it', tools: ['issue_refund'], expires_in_seconds: 3 * 86_400 }));
      const holdId = await g.held('issue_refund', { invoice_id: 'inv-7', amount: 12_345, plan_handle: plan.plan_handle });
      await g.decide(BOB, holdId);
      await vi.waitFor(async () => expect((await g.record(holdId))!.status).toBe('uncertain'), { timeout: 5_000 });
      await g.settled();
      const state = async (): Promise<unknown[]> => {
        const out: unknown[] = [];
        for (const prefix of ['hold/', 'plan/', 'op/', 'usage/', 'rolling/', 'hold-action/', 'hold-request/']) {
          for await (const [key, entry] of g.store.scan(prefix)) out.push([key, entry.value]);
        }
        return out;
      };
      const until = (await g.record(holdId))!.deadLetterUntil!;
      g.advance(until - 1 - home.clock.t);
      const before = await state();
      const runs = g.calls.length;
      // Another copy holds the write lock: the start batch is queued and waits for it.
      await vi.waitFor(() => expect(other.tryExclusive('write')).toBe(true));
      const queued = new Promise<void>((resolve) => (waiting = resolve));
      const answer = g.act(J_OPS, holdId, { action: 'redispatch' });
      await queued;
      g.advance(1 - early);
      other.release('write');
      if (early === 0) {
        expect(await answer).toEqual({ ok: false, reason: 'request_deleted' });
        await g.settled();
        expect(g.calls).toHaveLength(runs);
        // Still the dead letter it was, with the usage it had.
        expect(await state()).toEqual(before);
      } else {
        expect(await answer).toMatchObject({ ok: true, status: 'executing' });
        await g.settled();
        expect(g.calls).toHaveLength(runs + 1);
        expect((await g.record(holdId))!.executions).toHaveLength(2);
      }
    } finally {
      g.release();
      await g.close();
      await rm(home.root, { recursive: true, force: true });
    }
  }, SLOW_TEST_TIMEOUT);

  it('carry: a dead letter\'s operation outlives it: kept with a 10-day retention past the old 7-day record retention, settled then, and deleted with the hold\'s tombstone, its action log too', async () => {
    const proof = testProofVerifier('confirm');
    const f = fixture({ proofVerifiers: { send_batch: proof.verifier } });
    const { holdId, handle } = await f.deadLetter({ tool: 'send_batch' });
    const record = await f.record(holdId);
    expect(record.deadLetterUntil).toBe(f.now() + 10 * DAY);
    const opKey = record.executions[0]!.opKey;
    expect((await f.memory.get<OperationRecord>(opKey))!.value).toMatchObject({ status: 'uncertain', keepUntil: null });
    f.advance(8 * DAY);
    expect(await f.sweep()).toMatchObject({ deadLetters: 0, operations: 0, tombstones: 0 });
    expect(await f.memory.get(opKey)).toBeDefined();
    expect(await f.act(OPERATOR, holdId, { action: 'settle_not_done', proofRef: 'msg_77' })).toEqual({ ok: true, status: 'not_done' });
    expect((await f.plan(handle)).used.send_batch.calls).toBe(0);
    expect((await f.memory.get<OperationRecord>(opKey))!.value.status).toBe('released');
    expect(await f.memory.get(actionKeyOf(holdKeyOf(f.content, holdId)))).toBeDefined();
    // The tombstone ends: the hold goes with its operation and its action log.
    f.advance((await f.record(holdId)).tombstoneUntil! - f.now());
    expect(await f.sweep()).toMatchObject({ tombstones: 1, operations: 0 });
    expect(await f.memory.get(opKey)).toBeUndefined();
    expect(await f.scan('hold-action/')).toEqual([]);
    expect(await f.view(OPERATOR, holdId)).toBeUndefined();
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done', executionId: 'exe_x', statementDigest: 'sha384:x' })).toEqual({ ok: false, reason: 'not_found' });
    // A direct call's operator release never reaches a held call's operation.
    const g = fixture();
    const other = await g.deadLetter();
    const quotas = createQuotas({ store: g.memory, contentKey: () => g.content, rulebook: g.rulebook, policyHash: policyHash(g.rulebook), now: () => g.now() });
    const executionId = (await g.record(other.holdId)).executions[0]!.id;
    expect(await quotas.release({ principal: ALICE, operationId: executionId, operator: 'ops' })).toBe(false);
    expect((await g.op(other.holdId, 0))!.status).toBe('uncertain');
  });

  it('once a dead letter, always marked: deadLetterUntil stays on the record through a re-dispatch, a completion and a settle, until the tombstone deletes the record (18-14 adds the dead-letter role to such holds\' events)', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter({ plan: { expires_in_seconds: 86_400 } });
    const marked = async () => (await f.memory.get<CallHoldRecord>(holdKeyOf(f.content, holdId)))?.value.deadLetterUntil;
    const first = await marked();
    expect(first).toBe(f.now() + DEAD_LETTER_RETENTION_MS);
    f.advance(HOUR);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    expect(await marked()).toBe(first);
    await f.settled();
    // A later execution that becomes uncertain restarts the retention from then.
    expect(await marked()).toBe(f.now() + DEAD_LETTER_RETENTION_MS);
    const second = await marked();
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect(await marked()).toBe(second);
    // A re-dispatch that completes keeps it too.
    const other = await f.deadLetter({ args: { invoice_id: 'inv-9', amount: 20_000 }, plan: { expires_in_seconds: 86_400 } });
    delete f.behave.issue_refund;
    expect(await f.act(OPERATOR, other.holdId, { action: 'redispatch' })).toMatchObject({ ok: true });
    await f.settled();
    const done = await f.record(other.holdId);
    expect([done.status, done.deadLetterUntil]).toEqual(['completed', expect.any(Number)]);
    f.advance((await f.record(holdId)).tombstoneUntil! - f.now());
    await f.sweep();
    expect(await marked()).toBeUndefined();
  });

  it('RD-10 (Phase 18 form): retired content keys load since 19-15 (D-18-43 lifted; the switch forms are test/switch.test.ts); across a request-key rotation a dead letter is read and settled with its idempotency key unchanged, and a copy that lacks its key refuses a re-dispatch and can\'t list it', async () => {
    const fresh = (): Uint8Array => Uint8Array.from(randomBytes(32));
    const keys = {
      request: { active: { id: 'req-1', key: fresh() } },
      requestState: { active: { id: 'rs-1', key: fresh() } },
      content: { active: { id: 'ct-2', key: fresh() }, retired: [{ id: 'ct-1', key: fresh() }] },
      webhook: { active: { id: 'wh-1', key: fresh() } },
      principal: { active: { id: 'pr-1', key: fresh() } },
    };
    expect((await loadDeploymentKeys(configKeyProvider(keys))).content.retired.map((k) => k.id)).toEqual(['ct-1']);

    const f = fixture();
    const { holdId } = await f.deadLetter();
    const key = (await f.view(OPERATOR, holdId))!.idempotencyKey;
    const old = f.keys.request.active;
    // A copy that lacks the old request key: no request in the view, no listing, no re-dispatch; settling still works.
    f.keys.request = ringOf(keyOf('req-2'));
    const without = (await f.view(OPERATOR, holdId))!;
    expect([without.request, without.idempotencyKey, without.statementDigest]).toEqual([undefined, undefined, (await f.record(holdId)).statementDigest]);
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toEqual([]);
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: false, reason: 'request_key_unavailable' });
    // With the old key retired in the ring: read, the same key, and settled.
    f.keys.request = ringOf(keyOf('req-2'), [old]);
    expect((await f.view(OPERATOR, holdId))!.idempotencyKey).toBe(key);
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toHaveLength(1);
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
  });
});

// ─── Late results, the idempotency key ───

describe('late results and the idempotency key', () => {
  it('RD-13: a run settled as not done, then its late success: charged again in its original window even past the cap; the hold completed; settlement.contradicted in evidence; the view flags it; a tool error after an effect is a dead letter, not failed', async () => {
    const f = fixture({ rulebook: { ...RULEBOOK, rollingCaps: [{ id: 'refunds-day', tools: ['issue_refund'], windowSeconds: 86_400, measure: 25_000 }] } });
    const { holdId, handle } = await f.deadLetter({ answer: 'late refund' });
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect([...(await rolling(f)).values()]).toEqual([0]);
    const waiting = f.behave.issue_refund!;
    delete f.behave.issue_refund;
    expect(textOf(await f.call(ALICE, 'issue_refund', { invoice_id: 'inv-43', amount: 9_000, plan_handle: handle }))).toBe('done issue_refund');
    f.behave.issue_refund = waiting;
    f.release();
    await f.settled();
    expect([...(await rolling(f)).values()]).toEqual([29_000]);
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 2, measure: 29_000 });
    const record = await f.record(holdId);
    expect(record.status).toBe('completed');
    expect(record.executions[0]).toMatchObject({ outcome: 'completed', errorClass: 'handler_timeout' });
    expect((await f.op(holdId, 0))!.status).toBe('completed');
    const late = (await f.evidence('completed')).find((e) => e.holdId === holdId)!;
    expect(late.rulesFired).toEqual(['hold.completed', 'settlement.contradicted']);
    expect(late.decisionId).toMatch(/\.late\.completed$/);
    expect((await f.view(OPERATOR, holdId))!.executions[0]).toMatchObject({ outcome: 'completed', contradicted: true });
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('late refund');

    // A tool error from a tool not declared effect-free: a dead letter, with the error kept for the operator.
    const g = fixture();
    g.behave.issue_refund = () => ({ content: [{ type: 'text', text: 'card declined' }], isError: true });
    const errorHold = await g.held('issue_refund', { ...ARGS.issue_refund, plan_handle: await g.planHandle() });
    await g.decide(BOB, errorHold);
    await g.settled();
    expect((await g.record(errorHold)).executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    expect(await g.memory.get(resultKeyOf(holdKeyOf(g.content, errorHold)))).toBeDefined();
    // Settling it as done drops the kept error: the check-back gives the status.
    expect(await g.act(OPERATOR, errorHold, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect(await g.memory.get(resultKeyOf(holdKeyOf(g.content, errorHold)))).toBeUndefined();
    expect(json(await g.call(ALICE, 'issue_refund', { hold_id: errorHold })).status).toBe('completed');
  });

  it('carry: a late result after an operator settled the execution goes to evidence only: after done, and an error after not done; the earlier execution of a later run is contradicted alone', async () => {
    const f = fixture();
    const done = await f.deadLetter({ answer: 'late answer' });
    expect(await f.act(OPERATOR, done.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    f.release();
    await f.settled();
    let record = await f.record(done.holdId);
    expect([record.status, record.executions[0]!.outcome]).toEqual(['completed', 'settled_done']);
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, done.holdId)))).toBeUndefined();
    expect((await f.op(done.holdId, 0))!.status).toBe('completed');
    expect((await f.plan(done.handle)).used.issue_refund.calls).toBe(1);
    let late = (await f.evidence('completed')).filter((e) => e.holdId === done.holdId);
    expect(late.map((e) => e.rulesFired)).toEqual([['hold.completed', 'hold.after_settled_done']]);

    const notDone = await f.deadLetter({ args: { invoice_id: 'inv-5', amount: 20_000 }, answer: { content: [{ type: 'text', text: 'declined' }], isError: true } });
    expect(await f.act(OVERRIDER, notDone.holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    f.release();
    await f.settled();
    record = await f.record(notDone.holdId);
    expect([record.status, record.executions[0]!.outcome]).toEqual(['not_done', 'settled_not_done']);
    expect((await f.op(notDone.holdId, 0))!.status).toBe('released');
    expect((await f.plan(notDone.handle)).used.issue_refund.calls).toBe(0);
    late = (await f.evidence('completed')).filter((e) => e.holdId === notDone.holdId);
    expect(late.map((e) => e.rulesFired)).toEqual([['hold.uncertain', 'hold.tool_error', 'hold.after_settled_not_done']]);

    // Execution 1 settled not done while execution 2 is uncertain; execution 1's late success:
    // charged again, completed, the hold unchanged.
    const earlier = await f.deadLetter({ args: { invoice_id: 'inv-6', amount: 20_000 }, answer: 'first finally' });
    const first = (await f.record(earlier.holdId)).executions[0]!.id;
    const keep = f.behave.issue_refund!;
    f.behave.issue_refund = () => new Promise(() => undefined);
    expect(await f.act(OPERATOR, earlier.holdId, { action: 'redispatch' })).toMatchObject({ ok: true });
    await f.settled();
    f.behave.issue_refund = keep;
    expect(await f.act(OVERRIDER, earlier.holdId, { ...OVERRIDE, executionId: first })).toEqual({ ok: true, status: 'uncertain' });
    expect((await f.plan(earlier.handle)).used.issue_refund.calls).toBe(1);
    f.release();
    await f.settled();
    record = await f.record(earlier.holdId);
    expect([record.status, ...record.executions.map((e) => e.outcome)]).toEqual(['uncertain', 'completed', 'uncertain']);
    expect((await f.plan(earlier.handle)).used.issue_refund.calls).toBe(2);
    expect((await f.evidence('completed')).filter((e) => e.holdId === earlier.holdId).map((e) => e.rulesFired)).toEqual([
      ['hold.completed', 'settlement.contradicted', 'hold.earlier_execution'],
    ]);
    // A non-result after an operator's settlement (here a second copy_died, with no answer) writes nothing (§4.3 (b)).
    const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.keys.request, now: () => f.now() });
    expect(await holds.executionParts({ holdId: done.holdId, executionId: (await f.record(done.holdId)).executions[0]!.id, outcome: 'uncertain', errorClass: 'copy_died', decisionId: 'dec_x', late: false, now: f.now() })).toBeUndefined();
  });

  it('RD-11: the first run and two re-dispatches see the same idempotency key in the handler context; the arguments are byte-identical and carry no key; an upstream that deduplicates by the key records one effect; the key is only in the dead-letter view, and gone after the retention', async () => {
    const f = fixture();
    const upstream = dedupingUpstream();
    let reply = false;
    f.behave.issue_refund = (args, ctx) => {
      const answer = upstream.apply(ctx.idempotencyKey, args);
      return reply ? answer : new Promise(() => undefined);
    };
    const handle = await f.planHandle();
    const answers: CallToolResult[] = [await f.call(ALICE, 'issue_refund', { ...ARGS.issue_refund, plan_handle: handle })];
    const holdId = (json(answers[0]!).hold_id as string);
    const canonical = canonicalise((await f.stored(holdId)).args);
    await f.decide(BOB, holdId);
    await f.settled();
    answers.push(await f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true });
    await f.settled();
    // While it is a dead letter, only its view shows the key.
    const shown = (await f.view(OPERATOR, holdId))!.idempotencyKey;
    reply = true;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true });
    await f.settled();
    answers.push(await f.call(ALICE, 'issue_refund', { hold_id: holdId }));
    expect(f.calls.map((c) => c.ctx.attempt)).toEqual([1, 2, 3]);
    const keys = new Set(f.calls.map((c) => c.ctx.idempotencyKey));
    expect(keys.size).toBe(1);
    const [key] = keys;
    expect(key).toMatch(/^mcpack-idk2-/);
    for (const c of f.calls) {
      expect(JSON.stringify(c.args)).toBe(canonical);
      expect(JSON.stringify(c.args)).not.toContain(key!);
    }
    expect(upstream.effects).toHaveLength(1);
    expect(textOf(answers[2]!)).toBe('effect 1');
    // Only the dead-letter view showed it: no answer to the agent, no event, no evidence.
    expect(shown).toBe(key);
    const records = JSON.stringify([answers, await f.events(), await f.evidence()]);
    expect(records).not.toContain(key!);
    // A dead letter past its retention has no key left.
    const other = await f.deadLetter({ args: { invoice_id: 'inv-8', amount: 20_000 } });
    const otherKey = (await f.view(OPERATOR, other.holdId))!.idempotencyKey!;
    f.advance(DEAD_LETTER_RETENTION_MS);
    await f.sweep();
    expect((await f.view(OPERATOR, other.holdId))!.idempotencyKey).toBeUndefined();
    expect(JSON.stringify((await f.scan('')).map(([k, v]) => [k, v]))).not.toContain(otherKey);
  });

  it('RD-11: in wrap mode the first run and a re-dispatch send the same key and their own execution IDs in MCPack\'s _meta, never in the arguments', async () => {
    const seen: { args: unknown; meta: Record<string, string> }[] = [];
    let reply = false;
    const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] })) as never }));
    server.setRequestHandler('tools/call', async (request) => {
      seen.push({ args: request.params.arguments, meta: request.params._meta as Record<string, string> });
      if (!reply) await new Promise(() => undefined);
      return { content: [{ type: 'text', text: 'wrapped ok' }] };
    });
    const wrapped = await createWrapBackend(server);
    const f = fixture({ backend: wrapped });
    const handle = await f.planHandle();
    const holdId = await f.held('issue_refund', { ...ARGS.issue_refund, plan_handle: handle });
    await f.decide(BOB, holdId);
    await f.settled();
    reply = true;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true });
    await f.settled();
    const executions = (await f.record(holdId)).executions;
    expect(seen.map((s) => s.meta[EXECUTION_META_KEY])).toEqual(executions.map((e) => e.id));
    expect(new Set(seen.map((s) => s.meta[IDEMPOTENCY_META_KEY])).size).toBe(1);
    expect(seen.map((s) => s.args)).toEqual([ARGS.issue_refund, ARGS.issue_refund]);
    expect(JSON.stringify(seen.map((s) => s.args))).not.toContain(seen[0]!.meta[IDEMPOTENCY_META_KEY]!);
    await wrapped.backend.close?.();
  });

  it('RD-11 (RT-11): across 10,000 holds no idempotency key is a function of its hold ID: every key differs, neighbours by hold ID included, and none is a hash of its hold ID under any label tried', async () => {
    const N = 10_000;
    const PER_PERSON = 32;
    const many: Rulebook = { ...RULEBOOK, admission: { openPlans: 32, pendingHolds: PER_PERSON, perMinute: 1_000_000, burst: 1_000_000, deploymentWide: 2 * N } };
    const f = fixture({ rulebook: many });
    const ids: string[] = [];
    for (let i = 0; i < N; i += 1) {
      const subject = `bulk-${Math.floor(i / PER_PERSON)}`;
      f.roleMap[subject] = 'agent';
      ids.push(await f.held('sync_ledger', { ledger: `l-${i}` }, person(subject)));
    }
    const keyOfHold = new Map<string, string>();
    for (const id of ids) keyOfHold.set(id, (await f.stored(id)).idempotencyKey);
    expect(new Set(keyOfHold.values()).size).toBe(N);
    // Neighbours by hold ID share the longest prefixes; their keys still differ.
    const sorted = [...ids].sort();
    for (let i = 1; i < sorted.length; i += 1) expect(keyOfHold.get(sorted[i]!)).not.toBe(keyOfHold.get(sorted[i - 1]!));
    const labels = ['', 'mcpack-idk2-', 'mcpack-idempotency-key-v1', 'idempotency', 'mcpack-hold', 'hold'];
    for (const [id, key] of keyOfHold) {
      const bits = key.slice('mcpack-idk2-'.length);
      for (const alg of ['sha256', 'sha384', 'sha512']) {
        for (const label of labels) {
          for (const input of [`${label}${id}`, `${label}\n${id}`, JSON.stringify([label, id])]) {
            expect(createHash(alg).update(input).digest().subarray(0, 16).toString('base64url')).not.toBe(bits);
          }
        }
      }
    }
  }, 120_000);
});

// ─── The evidence order of a re-dispatch (20-08; contracts draft §4.1, 19-FORMAT-DRAFT §3.5) ───

const homes: string[] = [];
afterEach(async () => {
  for (const root of homes.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A gate over a real journal (`test/support/journal-gate.ts`), with fixed key IDs. */
async function journalGate(options: { rulebook?: Rulebook; answer?: (tool: string) => unknown } = {}) {
  const home = await journalHome('mcpack-eo-dl-');
  homes.push(home.root);
  const keys = { content: jring(jkey('ct-1')), principal: jring(jkey('pr-1')), request: jring(jkey('req-1')) };
  const g = await startGate(home, { keys, ...options });
  return { home, keys, g };
}

/** Until the hold's latest execution has the outcome (the run's 50 ms handler timeout decides it), checked every 5 ms for up to 20 s. */
async function untilLatest(g: JournalGate, holdId: string, outcome: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline && (await g.record(holdId))?.executions.at(-1)?.outcome !== outcome) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect((await g.record(holdId))?.executions.at(-1)?.outcome).toBe(outcome);
}

describe('EO: a re-dispatch writes its dead_letter record before the new run\'s authorized record (B-20-5)', () => {
  it('EO-3: the dead_letter record (dead_letter.redispatched) comes directly before the new execution\'s authorized record, in the same batch; the chain and mcpack journal verify pass', async () => {
    const { home, keys, g } = await journalGate();
    const holdId = await g.deadLetter();
    expect(await g.act(J_OPS, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await untilLatest(g, holdId, 'uncertain');
    await g.close();
    const { records, chain, verifyExit } = await journalEvidence(home, keys);
    const mine = records.filter((r) => r.record['holdId'] === holdId);
    expect(mine.map((r) => r.record['phase'])).toEqual(['held', 'approval', 'authorized', 'uncertain', 'dead_letter', 'authorized', 'uncertain']);
    const redispatched = mine[4]!;
    const authorized = mine[5]!;
    expect(redispatched.record).toMatchObject({ outcome: 'allow', rulesFired: ['dead_letter.redispatched'] });
    expect(authorized.record).toMatchObject({ outcome: 'allow', rulesFired: ['hold.run'] });
    expect(authorized.record['evidenceSeq']).toBe((redispatched.record['evidenceSeq'] as number) + 1);
    expect(authorized.batch).toBe(redispatched.batch);
    expect(chain).toMatchObject({ ok: true });
    expect(verifyExit).toBe(MCPACK_EXIT.ok);
  }, 60_000);
});

// ─── Results after uncertain or an operator's settlement (20-08; contracts draft §4.3, B-20-6, B-20-12) ───

const toolError = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

/**
 * The dead-letter rulebook with slower runs: a sweep can mark a run
 * copy_died before its own timer fires. `purge_cache` declares
 * `sideEffects: 'none'` (so it has no dead-letter role), or, under
 * `purgeOnce`, is a once tool with the ops dead-letter role: a newer policy
 * another copy runs.
 */
function slowRuns(ms: number, purgeOnce = false): Rulebook {
  const purge = purgeOnce
    ? { ...RULEBOOK.tools.purge_cache!, deadLetter: { role: 'ops' }, handlerTimeoutMs: ms }
    : { ...RULEBOOK.tools.purge_cache!, sideEffects: 'none' as const, handlerTimeoutMs: ms };
  return { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools.issue_refund!, handlerTimeoutMs: ms }, purge_cache: purge } };
}

/** A hold approved whose run hangs (answering `answer` once released), then marked copy_died by the sweep past its deadline. */
async function swept(f: Fixture, timeoutMs: number, opts: { tool?: 'issue_refund' | 'purge_cache'; answer?: unknown; args?: Json } = {}) {
  const tool = opts.tool ?? 'issue_refund';
  f.hang(tool, opts.answer);
  const handle = await f.planHandle([tool]);
  const holdId = await f.held(tool, { ...(opts.args ?? ARGS[tool]), plan_handle: handle });
  expect(await f.decide(BOB, holdId)).toEqual({ ok: true, status: 'executing' });
  f.advance(timeoutMs + RUN_DEADLINE_MARGIN_MS);
  expect((await f.sweep()).uncertain).toBe(1);
  expect((await f.record(holdId)).executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'copy_died' });
  return { holdId, handle };
}

/** The text of the result stored for the hold, if any. */
async function storedText(f: Fixture, holdId: string): Promise<string | undefined> {
  const holds = createHoldStore({ store: f.memory, contentKey: () => f.content, requestKey: () => f.keys.request, now: () => f.now() });
  const key = holdKeyOf(f.content, holdId);
  const found = await f.memory.get<CallHoldRecord>(key);
  const result = await holds.readResult(holdId, { key, version: found!.version, record: found!.value });
  return result === undefined ? undefined : textOf(result);
}

/** The run's decision ID: its first authorized record's. */
async function runDecision(f: Fixture, holdId: string): Promise<string> {
  return (await f.evidence('authorized')).find((e) => e.holdId === holdId)!.decisionId;
}

describe('EO: results after uncertain and after an operator\'s settlement (§4.3)', () => {
  it('EO-guard: an earlier execution\'s late tool error adds hold.earlier_execution and leaves the latest\'s stored result; after the dead letter expired, no result is written', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter({ answer: toolError('first declined') });
    const first = await runDecision(f, holdId);
    // A re-dispatch whose tool error comes at once: the latest execution, a dead letter again, its error stored.
    f.behave.issue_refund = () => toolError('second declined');
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    const before = await f.record(holdId);
    expect(before.executions.map((e) => [e.outcome, e.errorClass])).toEqual([['uncertain', 'handler_timeout'], ['uncertain', 'tool_error']]);
    const result = await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)));
    expect(await storedText(f, holdId)).toBe('second declined');
    const events = (await f.events()).length;
    f.advance(HOUR);
    f.release();
    await f.settled();
    const after = await f.record(holdId);
    expect(after.executions.map((e) => [e.outcome, e.errorClass])).toEqual([['uncertain', 'tool_error'], ['uncertain', 'tool_error']]);
    expect([after.status, after.deadLetterUntil]).toEqual(['uncertain', before.deadLetterUntil]);
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)))).toEqual(result);
    expect((await f.events()).length).toBe(events);
    const late = (await f.evidence('uncertain')).filter((e) => e.holdId === holdId && e.decisionId === `${first}.late.uncertain`);
    expect(late.map((e) => e.rulesFired)).toEqual([['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain', 'hold.earlier_execution']]);

    // A dead letter past its retention: the sweep deleted its request and result; a late tool error writes none back.
    const g = fixture();
    const { holdId: expired } = await g.deadLetter({ answer: toolError('declined after expiry') });
    g.advance(DEAD_LETTER_RETENTION_MS);
    expect((await g.sweep()).deadLetters).toBe(1);
    const tomb = await g.record(expired);
    expect(tomb.tombstoneUntil).toBeDefined();
    const tombEvents = (await g.events()).length;
    g.release();
    await g.settled();
    expect(await g.memory.get(resultKeyOf(holdKeyOf(g.content, expired)))).toBeUndefined();
    const afterTomb = await g.record(expired);
    expect(afterTomb).toMatchObject({ status: 'uncertain', deadLetterUntil: tomb.deadLetterUntil, tombstoneUntil: tomb.tombstoneUntil, resultSeals: tomb.resultSeals });
    expect(afterTomb.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    expect((await g.events()).length).toBe(tombEvents);
    expect((await g.evidence('uncertain')).filter((e) => e.holdId === expired).map((e) => e.rulesFired)).toEqual(
      expect.arrayContaining([['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain']]),
    );
  });

  it('EO-settled: after settled_done and after settled_not_done, an on-time result (dropped before) and a late one each add one completed record <id>.late.completed with hold.after_settled_*; the execution, the hold and the operation stay as settled', async () => {
    const f = fixture({ rulebook: slowRuns(60_000) });
    // On time, after settled_done: a success.
    const done = await swept(f, 60_000, { answer: 'refunded after all' });
    expect(await f.act(OPERATOR, done.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    let events = (await f.events()).length;
    f.release();
    await f.settled();
    let record = await f.record(done.holdId);
    expect([record.status, record.executions[0]!.outcome]).toEqual(['completed', 'settled_done']);
    expect((await f.op(done.holdId, 0))!.status).toBe('completed');
    expect((await f.plan(done.handle)).used.issue_refund!.calls).toBe(1);
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, done.holdId)))).toBeUndefined();
    expect((await f.events()).length).toBe(events);
    expect((await f.evidence('completed')).filter((e) => e.holdId === done.holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(f, done.holdId)}.late.completed`, ['hold.completed', 'hold.after_settled_done']],
    ]);

    // On time, after settled_not_done: a tool error.
    const notDone = await swept(f, 60_000, { answer: toolError('declined'), args: { invoice_id: 'inv-5', amount: 20_000 } });
    expect(await f.act(OVERRIDER, notDone.holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    events = (await f.events()).length;
    f.release();
    await f.settled();
    record = await f.record(notDone.holdId);
    expect([record.status, record.executions[0]!.outcome]).toEqual(['not_done', 'settled_not_done']);
    expect((await f.op(notDone.holdId, 0))!.status).toBe('released');
    expect((await f.plan(notDone.handle)).used.issue_refund!.calls).toBe(0);
    expect((await f.events()).length).toBe(events);
    expect((await f.evidence('completed')).filter((e) => e.holdId === notDone.holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(f, notDone.holdId)}.late.completed`, ['hold.uncertain', 'hold.tool_error', 'hold.after_settled_not_done']],
    ]);

    // Late (after the run's own 50 ms timeout), after either settlement: the same record.
    const g = fixture();
    const lateDone = await g.deadLetter({ answer: 'late answer' });
    expect(await g.act(OPERATOR, lateDone.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    g.release();
    await g.settled();
    const lateNotDone = await g.deadLetter({ args: { invoice_id: 'inv-6', amount: 20_000 }, answer: toolError('declined late') });
    expect(await g.act(OVERRIDER, lateNotDone.holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    g.release();
    await g.settled();
    expect((await g.evidence('completed')).filter((e) => e.holdId === lateDone.holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(g, lateDone.holdId)}.late.completed`, ['hold.completed', 'hold.after_settled_done']],
    ]);
    expect((await g.evidence('completed')).filter((e) => e.holdId === lateNotDone.holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(g, lateNotDone.holdId)}.late.completed`, ['hold.uncertain', 'hold.tool_error', 'hold.after_settled_not_done']],
    ]);
  });

  it('EO-contradicted: after settled_not_done, an on-time success completes the execution and the hold (one hold.completed event, the result stored), carries settlement.contradicted, and is charged again (RD-13)', async () => {
    const f = fixture({ rulebook: slowRuns(60_000) });
    const { holdId, handle } = await swept(f, 60_000, { answer: 'refunded on time' });
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    expect((await f.op(holdId, 0))!.status).toBe('released');
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 0, measure: 0 });
    const completions = async () => (await f.events()).filter((e) => e.holdId === holdId && e.type === 'hold.completed').map((e) => e.status);
    expect(await completions()).toEqual(['not_done']);
    f.release();
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('completed');
    expect(record.executions[0]).toMatchObject({ outcome: 'completed', errorClass: 'copy_died' });
    expect((await f.op(holdId, 0))!.status).toBe('completed');
    expect((await f.plan(handle)).used.issue_refund).toEqual({ calls: 1, measure: 20_000 });
    expect((await completions()).sort()).toEqual(['completed', 'not_done']);
    expect((await f.evidence('completed')).filter((e) => e.holdId === holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(f, holdId)}.late.completed`, ['hold.completed', 'settlement.contradicted']],
    ]);
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('refunded on time');
  });

  it('EO-keep: after settled_done, a failed result from a sideEffects none tool leaves the charge kept (it used to release it)', async () => {
    // A none tool has no dead-letter role, so its operator acts through a copy under a newer policy that gives it one.
    // The run's own timer (the subject: 1.5 s) fires after the sweep and the operator; its failed answer comes late.
    const f = fixture({ rulebook: slowRuns(1_500) });
    const newer = fixture({ rulebook: slowRuns(1_500, true), share: f.shared });
    const { holdId, handle } = await swept(f, 1_500, { tool: 'purge_cache', answer: toolError('purge failed') });
    expect(await newer.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    expect((await f.plan(handle)).used.purge_cache!.calls).toBe(1);
    const evidence = (await f.evidence()).length;
    // The timeout: no answer, nothing recorded or released.
    await f.settled();
    expect((await f.evidence()).length).toBe(evidence);
    expect((await f.plan(handle)).used.purge_cache!.calls).toBe(1);
    f.release();
    await f.settled();
    expect((await f.plan(handle)).used.purge_cache!.calls).toBe(1);
    expect((await f.op(holdId, 0))!.status).toBe('completed');
    const record = await f.record(holdId);
    expect([record.status, record.executions[0]!.outcome]).toEqual(['completed', 'settled_done']);
    expect((await f.evidence('completed')).filter((e) => e.holdId === holdId).map((e) => [e.decisionId, e.rulesFired])).toEqual([
      [`${await runDecision(f, holdId)}.late.completed`, ['hold.failed', 'hold.after_settled_done']],
    ]);
  }, SLOW_TEST_TIMEOUT);

  it('a contradicted success after the settled hold\'s resultUntil (before its tombstoneUntil) stores a new result with a fresh resultUntil, which the sweep deletes on time; after the hold is gone it writes nothing', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter({ answer: 'refunded at last' });
    expect(await f.act(OVERRIDER, holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    const settled = await f.record(holdId);
    expect(settled.resultUntil!).toBeLessThan(settled.tombstoneUntil!);
    f.advance(settled.resultUntil! - f.now() + 1);
    await f.sweep();
    f.release();
    await f.settled();
    const record = await f.record(holdId);
    expect(record.status).toBe('completed');
    expect(record.resultUntil).toBe(f.now() + RESULT_RETENTION_MS);
    expect(textOf(await f.call(ALICE, 'issue_refund', { hold_id: holdId }))).toBe('refunded at last');
    f.advance(RESULT_RETENTION_MS - 1);
    await f.sweep();
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)))).toBeDefined();
    f.advance(1);
    await f.sweep();
    expect(await f.memory.get(resultKeyOf(holdKeyOf(f.content, holdId)))).toBeUndefined();

    // After the settled hold's tombstone: the hold, its operation and its keys are gone; the late success writes nothing.
    const g = fixture();
    const { holdId: gone } = await g.deadLetter({ answer: 'too late' });
    expect(await g.act(OVERRIDER, gone, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    g.advance((await g.record(gone)).tombstoneUntil! - g.now());
    expect((await g.sweep()).tombstones).toBe(1);
    const before = (await g.scan('')).map(([k]) => k).sort();
    g.release();
    await g.settled();
    expect((await g.scan('')).map(([k]) => k).sort()).toEqual(before);
  });
});

describe('EO: the new records on a real journal (§4.3)', () => {
  it('EO-journal: a late tool error after uncertain and a result after settled_done write their records into a chain that verifies, with one hold.uncertain event per execution', async () => {
    let next: unknown = 'done issue_refund';
    const { home, keys, g } = await journalGate({ answer: () => next });
    next = toolError('declined, late');
    const errored = await g.deadLetter();
    g.release();
    await g.settled();
    expect((await g.record(errored))?.executions[0]).toMatchObject({ outcome: 'uncertain', errorClass: 'tool_error' });
    next = 'refunded after all';
    const settled = await g.deadLetter({ invoice_id: 'inv-8', amount: 12_345 });
    expect(await g.act(J_OPS, settled, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    g.release();
    await g.settled();
    let uncertainEvents = 0;
    for await (const [, entry] of g.store.scan('outbox/')) {
      const event = entry.value as HoldEvent;
      if (event.type === 'hold.uncertain' && (event.holdId === errored || event.holdId === settled)) uncertainEvents += 1;
    }
    expect(uncertainEvents).toBe(2);
    await g.close();
    const { records, chain, verifyExit } = await journalEvidence(home, keys);
    const of = (holdId: string) => records.filter((r) => r.record['holdId'] === holdId).map((r) => [r.record['phase'], r.record['rulesFired']]);
    expect(of(errored).slice(-2)).toEqual([
      ['uncertain', ['hold.uncertain', 'hold.handler_timeout']],
      ['uncertain', ['hold.uncertain', 'hold.tool_error', 'hold.after_uncertain']],
    ]);
    expect(of(settled).slice(-2)).toEqual([
      ['dead_letter', ['dead_letter.settled_done']],
      ['completed', ['hold.completed', 'hold.after_settled_done']],
    ]);
    expect(chain).toMatchObject({ ok: true });
    expect(verifyExit).toBe(MCPACK_EXIT.ok);
  });
});

// ─── Principals from outside (draft §7; 20-07b) ─────────────────────────────────

describe('dead letters: an operator from outside goes through the identity check (draft §7)', () => {
  const APPROVALS_LINE = "MCPack: a caller of handle.approvals gave a principal over MCPack's identity limits; it was refused.";
  const limitLines = (warn: { mock: { calls: unknown[][] } }): unknown[] =>
    warn.mock.calls.map((call) => call[0]).filter((line) => typeof line === 'string' && line.includes('identity limits'));
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('an operator over the scope limit is answered by deadLetters, deadLetter and act as an unusable one: nothing seen, nothing settled, nothing recorded; the handle.approvals line is printed once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const over = Object.freeze({ ...OPERATOR, scopes: Object.freeze(Array.from({ length: 129 }, (_, i) => `scope-${i}`)) }) as Principal;
    // The operator, within the limits, sees the dead letter.
    expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toHaveLength(1);
    expect(await f.view(OPERATOR, holdId)).toBeDefined();
    const recorded = (await f.evidence('dead_letter')).length;
    expect(await f.gate.approvals.deadLetters(over)).toEqual({ items: [] });
    expect(await f.view(over, holdId)).toBeUndefined();
    expect(await f.act(over, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence('dead_letter')).length).toBe(recorded);
    expect((await f.record(holdId)).status).toBe('uncertain');
    expect(limitLines(warn)).toEqual([APPROVALS_LINE]);
    // Still the operator's to settle.
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
  });

  it('an operator with a lone surrogate is refused silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const lone = Object.freeze({ ...OPERATOR, userKey: 'person-d\uDC00' }) as Principal;
    expect(await f.gate.approvals.deadLetters(lone)).toEqual({ items: [] });
    expect(await f.view(lone, holdId)).toBeUndefined();
    expect(await f.act(lone, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.record(holdId)).status).toBe('uncertain');
    expect(limitLines(warn)).toEqual([]);
  });

  it.each(unreadablePrincipals(OPERATOR))(
    '20-RV-5 (#4): %s is answered by deadLetters, deadLetter and act as an unusable operator, never thrown; nothing is settled',
    async (_label, make) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const f = fixture();
      const { holdId } = await f.deadLetter();
      expect(await f.gate.approvals.deadLetters(make() as Principal)).toEqual({ items: [] });
      expect(await f.view(make() as Principal, holdId)).toBeUndefined();
      expect(await f.act(make() as Principal, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
      expect((await f.gate.approvals.deadLetters(OPERATOR)).items).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('20-RV-2 (m8): a plain, unfrozen operator within every limit is answered as its checked copy by deadLetters, deadLetter and act; over a limit, it is still refused', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const over = { ...OPERATOR, scopes: Array.from({ length: 129 }, (_, i) => `scope-${i}`) } as Principal;
    expect(await f.gate.approvals.deadLetters(over)).toEqual({ items: [] });
    expect(await f.act(over, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    const plain = { ...OPERATOR, scopes: [...OPERATOR.scopes] } as Principal;
    expect(Object.isFrozen(plain)).toBe(false);
    expect((await f.gate.approvals.deadLetters(plain)).items).toHaveLength(1);
    expect(await f.view(plain, holdId)).toBeDefined();
    expect(await f.act(plain, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
  });
});

// ─── 21A-05: one argHash form, toolError by origin, the execution ID bound (contracts draft §5.1, §5.3, §5.4) ───

describe('21A-05: a dead letter\'s records', () => {
  it('§5.1: a re-dispatch\'s dead_letter and authorized records carry the hold\'s content hash, as its held and completed records do', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const content = (await f.record(holdId)).contentHash;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await f.settled();
    const mine = (await f.evidence()).filter((e) => e.holdId === holdId);
    const hashes = (phase: string): (string | null)[] => mine.filter((e) => e.phase === phase).map((e) => e.argHash);
    expect(hashes('authorized')).toEqual([content, content]);
    expect(hashes('held')).toEqual([content]);
    expect(hashes('dead_letter')).toEqual([content]);
    expect(hashes('uncertain')).toEqual([content, content]);
  });

  it('§5.1: across a content-key switch the records name no hash (it was made under the earlier key), and link by holdId', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter({ answer: 'late answer' });
    const record = await f.record(holdId);
    const key = new Uint8Array(randomBytes(32));
    const next: LoadedKey = Object.freeze({ id: 'next', key, checkValue: keyCheckValue(key) });
    const switched: LoadedKeyRing = Object.freeze({
      active: next,
      retired: Object.freeze([f.content.active]),
      byId: (id: string) => (id === next.id ? next : f.content.byId(id)),
    });
    const holdKey = holdKeyOf(f.content, holdId);
    await f.memory.commit({ put: { [CARRIED_KEY]: { v: 0, items: { [holdKey]: { alg: 'sha384', contentKeyId: f.content.active.id, principalKeyId: 'p1' } } } } });
    const executionId = record.executions[0]!.id;
    const settle = async (contentKey: LoadedKeyRing) => {
      const holds = createHoldStore({ store: f.memory, contentKey: () => contentKey, requestKey: () => f.keys.request, now: () => f.now() });
      const parts = await holds.executionParts({
        holdId, executionId, outcome: 'completed', result: { content: [{ type: 'text', text: 'late answer' }] }, decisionId: 'dec_late', late: true, now: f.now(),
      });
      return parts!.evidence.map((e) => (e as CallerEvidenceRecord).argHash);
    };
    expect(await settle(switched)).toEqual([null]);
    expect(await settle(f.content)).toEqual([record.contentHash]);
  });

  it('§5.4: after an operator settled it, a late tool error sets toolError on the completed record, a late success does not; after uncertain, a tool error is an uncertain record without it', async () => {
    const f = fixture();
    const failed = await f.deadLetter({ answer: toolError('declined late') });
    expect(await f.act(OVERRIDER, failed.holdId, OVERRIDE)).toEqual({ ok: true, status: 'not_done' });
    f.release();
    await f.settled();
    const fine = await f.deadLetter({ args: { invoice_id: 'inv-5', amount: 20_000 }, answer: 'late answer' });
    expect(await f.act(OPERATOR, fine.holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    f.release();
    await f.settled();
    const completed = (id: string) => f.evidence('completed').then((all) => all.filter((e) => e.holdId === id));
    expect(await completed(failed.holdId)).toEqual([expect.objectContaining({ rulesFired: ['hold.uncertain', 'hold.tool_error', 'hold.after_settled_not_done'], toolError: true })]);
    expect(await completed(fine.holdId)).toEqual([expect.objectContaining({ rulesFired: ['hold.completed', 'hold.after_settled_done'] })]);
    expect((await completed(fine.holdId))[0]).not.toHaveProperty('toolError');

    const g = fixture();
    const late = await g.deadLetter({ answer: toolError('declined after uncertain') });
    g.release();
    await g.settled();
    const uncertain = (await g.evidence('uncertain')).filter((e) => e.holdId === late.holdId && e.rulesFired.includes('hold.after_uncertain'));
    expect(uncertain).toHaveLength(1);
    expect(uncertain[0]).not.toHaveProperty('toolError');
  });

  it('§5.3: an action\'s executionId is 1 to 64 bytes of [A-Za-z0-9_-], else a TypeError before anything is read or recorded', async () => {
    const f = fixture();
    const { holdId } = await f.deadLetter();
    const before = (await f.evidence()).length;
    for (const executionId of ['', 'a'.repeat(65), 'exe.one', 'exe one', 'exe\u00e9', 'exe/one']) {
      await expect(f.act(OPERATOR, holdId, { action: 'redispatch', executionId })).rejects.toThrow(TypeError);
    }
    expect((await f.evidence()).length).toBe(before);
    // At the bound and with every allowed character: a well-formed action naming no execution of the hold.
    for (const executionId of ['a', 'a'.repeat(64), 'Az09_-']) {
      expect(await f.act(OPERATOR, holdId, { action: 'redispatch', executionId })).toEqual({ ok: false, reason: 'stale_execution' });
    }
    // A minted ID passes.
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
  });
});

// ─── 21A-08b: D9 and the generation fence at a dead-letter action and a re-dispatch ───

describe('an operator action the journal can not take answers journal_unavailable (21A-08b)', () => {
  const CAUSES = ['evidence_unavailable:buffer', 'evidence_unavailable:disk', 'evidence_unavailable:failed', 'journal_failed', 'durable_timeout', 'superseded'] as const;
  const armed = { on: false };
  const landed: CommitBatch[] = [];
  afterEach(() => {
    armed.on = false;
    landed.length = 0;
  });
  /** Answers `cause` to every batch the fence covers once armed; a timed-out batch is kept, as the journal keeps it. */
  const failing = (cause: (typeof CAUSES)[number]) => (memory: MemoryStateStore): StateStore =>
    around(memory, async (batch) => {
      if (!armed.on || !isFencedBatch(batch)) return undefined;
      if (cause === 'journal_failed') throw new JournalFailedError({ op: 'append', code: 'EIO' } as never);
      if (cause === 'durable_timeout') landed.push(batch);
      return { ok: false, conflict: cause };
    });
  const UNAVAILABLE = { ok: false, reason: 'journal_unavailable' } as const;
  const route = async (f: ReturnType<typeof fixture>, holdId: string, action: Json) => {
    const record = await f.record(holdId);
    return runRoute(f.gate.approvals, OPERATOR, { name: 'action', holdId }, { executionId: record.executions.at(-1)!.id, statementDigest: record.statementDigest, ...action });
  };

  it.each(CAUSES)('%s: a settlement answers journal_unavailable (and 503 with the fixed body); the hold stays uncertain', async (cause) => {
    const f = fixture({ wrap: failing(cause) });
    const { holdId } = await f.deadLetter();
    const before = await f.record(holdId);
    armed.on = true;
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual(UNAVAILABLE);
    const answer = await route(f, holdId, { action: 'settle_done' });
    expect(answer).toBe(ANSWERS.journalUnavailable);
    expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
    expect(await f.record(holdId)).toEqual(before);
  });

  it.each(CAUSES)('%s: a re-dispatch answers journal_unavailable (and 503); nothing runs', async (cause) => {
    const f = fixture({ wrap: failing(cause) });
    const { holdId } = await f.deadLetter();
    const before = await f.record(holdId);
    const runs = f.calls.length;
    armed.on = true;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual(UNAVAILABLE);
    const answer = await route(f, holdId, { action: 'redispatch' });
    expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
    await f.settled();
    expect(f.calls).toHaveLength(runs);
    expect(await f.record(holdId)).toEqual(before);
  });

  // The `dead_letter` record of a re-dispatch whose check failed is evidence on its own, which no generation fences.
  it.each(CAUSES.filter((cause) => cause !== 'superseded'))('%s: a re-dispatch whose check fails answers journal_unavailable, not a throw', async (cause) => {
    let unwritable = false;
    const f = fixture({
      callerStatus: async () => false,
      wrap: (memory) =>
        around(memory, async () => {
          if (!unwritable) return undefined;
          if (cause === 'journal_failed') throw new JournalFailedError({ op: 'append', code: 'EIO' } as never);
          return { ok: false, conflict: cause };
        }),
    });
    // The dead letter is made without the hook: its first run on approval needs the caller to pass.
    const g = fixture({ share: f.shared });
    const { holdId } = await g.deadLetter();
    unwritable = true;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual(UNAVAILABLE);
    unwritable = false;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual({ ok: true, status: 'uncertain', refusal: 'caller_inactive' });
  });

  it('a settlement that finds no operation to settle answers the same (the hold alone is committed)', async () => {
    const f = fixture({ wrap: failing('superseded') });
    const { holdId } = await f.deadLetter();
    const op = (await f.record(holdId)).executions[0]!.opKey;
    await f.memory.commit({ expect: { [op]: (await f.memory.get(op))!.version }, put: { [op]: null } });
    armed.on = true;
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual(UNAVAILABLE);
    armed.on = false;
    expect(await f.act(OPERATOR, holdId, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
  });

  // With and without the execution's operation record: the settlement goes through the quotas, or is the hold's alone.
  it.each([
    ['record_too_large', true],
    ['batch_too_large', true],
    ['record_invalid', true],
    ['record_too_large', false],
    ['batch_too_large', false],
    ['record_invalid', false],
  ] as const)('%s (operation kept: %s): a settlement the journal refuses for what is in it is tried once and the operator told; a size is answered record_too_large (413) and recorded, an invalid record is an error (503)', async (cause, kept) => {
    let tried = 0;
    const f = fixture({
      wrap: (memory) =>
        around(memory, async (batch) => {
          if (!armed.on || !Object.keys(batch.put).some((k) => k.startsWith('hold/'))) return undefined;
          tried += 1;
          return { ok: false, conflict: cause };
        }),
    });
    const { holdId } = await f.deadLetter();
    const before = await f.record(holdId);
    if (!kept) await f.memory.commit({ put: { [before.executions[0]!.opKey]: null } });
    await f.fresh();
    armed.on = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const answer = f.act(OPERATOR, holdId, { action: 'settle_done' });
      if (cause === 'record_invalid') await expect(answer).rejects.toThrow('MCPack: the action could not be recorded: the state store refused it.');
      else expect(await answer).toEqual({ ok: false, reason: 'record_too_large' });
      expect(tried).toBe(1);
      expect(warn.mock.calls).toEqual([[`MCPack: a dead letter of "issue_refund" can't be settled: the journal refuses the record (${cause}). Trying again doesn't help.`]]);
      expect(await f.fresh('dead_letter')).toEqual(cause === 'record_invalid' ? [] : [expect.objectContaining({ outcome: 'deny', rulesFired: ['record_too_large'], holdId })]);
      expect((await route(f, holdId, { action: 'settle_done' })).status).toBe(cause === 'record_invalid' ? 503 : 413);
    } finally {
      warn.mockRestore();
    }
    expect(await f.record(holdId)).toEqual(before);
  });

  it('a refusal that only writes evidence is still written by a superseded copy', async () => {
    const f = fixture({ wrap: failing('superseded') });
    const { holdId } = await f.deadLetter();
    armed.on = true;
    expect(await f.act(BOB, holdId, { action: 'settle_done' })).toEqual({ ok: false, reason: 'not_found' });
    expect((await f.evidence('dead_letter')).length).toBeGreaterThan(0);
  });

  it('a re-dispatch start batch that lands late leaves an executing hold with nothing running; the sweep marks it uncertain at its deadline', async () => {
    const f = fixture({ wrap: failing('durable_timeout') });
    const { holdId } = await f.deadLetter();
    const runs = f.calls.length;
    armed.on = true;
    expect(await f.act(OPERATOR, holdId, { action: 'redispatch' })).toEqual(UNAVAILABLE);
    armed.on = false;
    expect(await f.memory.commit(landed[0]!)).toMatchObject({ ok: true });
    expect((await f.record(holdId)).status).toBe('executing');
    expect(f.calls).toHaveLength(runs);
    f.advance(2_000 + RUN_DEADLINE_MARGIN_MS + 60_000);
    await f.sweep();
    expect((await f.record(holdId)).status).toBe('uncertain');
    expect(f.calls).toHaveLength(runs);
  });
});
