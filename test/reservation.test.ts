/**
 * Reservations, rolling caps and direct-call reconcile (18-09; ADR-003 §4,
 * §5.9; ADR-001 T-T1): QU-1 (100 concurrent calls against a quota of 10),
 * QU-2 (the rolling cap across plans), QU-3 (a timeout stays reserved), QU-4
 * (an operation-ID retry has one effect), QU-5 (a tool without a target keeps
 * its window per person and tool), GN-7 (a bytes measure), T-T1 (expiry at
 * commit). No sleeps synchronise anything: hanging calls are released by
 * the test and commits are awaited through the store.
 */
import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { GateHandlerContext } from '../src/backend.js';
import { PLAN_HINT_TEXTS, GENERIC_REFUSAL_TEXT, newDecisionId } from '../src/pipeline/refusals.js';
import { createQuotas, groupWindowCharges, OPERATION_RETENTION_MS, QUOTA_TEXTS, UNCERTAIN_RETENTION_MS, windowChargesOf } from '../src/pipeline/reserve.js';
import type { OperationRecord, WindowCharge } from '../src/pipeline/reserve.js';
import { addTo, bucketOf, bucketWidth, capHasRoom, EMPTY_WINDOW, prune, rollingCapsFor, sumWindow } from '../src/pipeline/rolling.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import { CallMemo, createPipeline, createReservationQueue, MAX_QUEUED_PER_PERSON, MAX_RESERVE_ATTEMPTS, onceFor } from '../src/pipeline/stages.js';
import type { PipelineHooks, PipelineOutcome, PlanLookup, ReservationQueue } from '../src/pipeline/stages.js';
import { sweepPlans } from '../src/plans/over-time.js';
import { principalDigest, PRINCIPAL_DIGESTS_KEPT } from '../src/plans/plan-store.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { createHoldStore } from '../src/holds/hold-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { MAX_ROLLING_CAPS_PER_TOOL, MAX_TARGET_ELEMENTS } from '../src/rulebook/target.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { KeyedDigest } from '../src/crypto/digest.js';
import type { LoadedKeyRing } from '../src/keys/provider.js';
import type { CallerEvidenceRecord, StateStore } from '../src/state/store.js';
import { HELD_TEXT, quotaFixture, testRing, textOf } from './support/counting-upstream.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const ALICE = testPrincipal({ subject: 'person-a', clientId: 'oauth-a1' });
const ALICE_2 = testPrincipal({ subject: 'person-a', clientId: 'oauth-a2' });
const BOB = testPrincipal({ subject: 'person-b' });

const SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: {
    type: 'object',
    properties: { table: { type: 'string' }, limit: { type: 'integer' } },
    required: ['table', 'limit'],
  },
  write_file: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
  },
  slow_job: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] },
  retry_job: { type: 'object', properties: { job: { type: 'string' } }, required: ['job'] },
  notify_team: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  read_report: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  free: { type: 'object', properties: { q: { type: 'string' } } },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    delete_rows: {
      needsPlan: true,
      effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$' },
    },
    write_file: {
      needsPlan: true,
      effect: 'write file',
      measure: { arg: '/content', of: 'bytes', unit: 'bytes' },
      target: { arg: '/path', canonicalise: ['trim', 'posixPath'], pattern: '^/workspace/.+' },
    },
    slow_job: { needsPlan: true, effect: 'run job', handlerTimeoutMs: 5 },
    retry_job: { needsPlan: true, effect: 'run job', handlerTimeoutMs: 5, sideEffects: 'retryable' },
    notify_team: {
      needsPlan: false,
      effect: 'notify',
      hold: { approvalThreshold: 3, windowSeconds: 3600, approverRole: 'lead' },
    },
    read_report: { needsPlan: false, effect: 'read', sideEffects: 'none', handlerTimeoutMs: 5 },
    free: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: {
        delete_rows: { calls: 10, measure: 1000 },
        write_file: { calls: 50, measure: 5_000_000 },
        slow_job: { calls: 5 },
        retry_job: { calls: 5 },
      },
      maxExpiresInSeconds: 3600,
    },
  },
  rollingCaps: [
    { id: 'rows.daily', tools: ['delete_rows'], windowSeconds: 86_400, measure: 1000 },
    { id: 'bytes.hourly', tools: ['write_file'], windowSeconds: 3600, measure: 12 },
    { id: 'reports.hourly', tools: ['read_report'], windowSeconds: 3600, calls: 2 },
    { id: 'others.only', tools: ['free'], windowSeconds: 60, calls: 0, roles: ['lead'] },
    { id: 'jobs.daily', tools: ['slow_job'], windowSeconds: 86_400, calls: 100 },
  ],
};

const DEC = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;
const plain = (text: string): string => text.replace(DEC, '');
const OVER = PLAN_HINT_TEXTS.over_limits;
const EXPIRED = PLAN_HINT_TEXTS.expired;

const fixture = (): QuotaFixture => quotaFixture({ schemas: SCHEMAS, rulebook: RULEBOOK });

async function planOf(f: QuotaFixture): Promise<PlanRecord[]> {
  const out: PlanRecord[] = [];
  for await (const [, entry] of f.memory.scan('plan/')) out.push(entry.value as PlanRecord);
  return out;
}

async function opsOf(f: QuotaFixture): Promise<OperationRecord[]> {
  const out: OperationRecord[] = [];
  for await (const [, entry] of f.memory.scan('op/')) out.push(entry.value as OperationRecord);
  return out;
}

async function evidenceOf(f: QuotaFixture): Promise<CallerEvidenceRecord[]> {
  const out: CallerEvidenceRecord[] = [];
  for await (const [, entry] of f.memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
  return out;
}

/**
 * Wait, commit by commit, until the first operation reaches `status` (at most
 * `commits` commits). The watcher is set before each check, so a commit that
 * lands in between is never missed.
 */
async function settledTo(f: QuotaFixture, status: OperationRecord['status'], commits = 8): Promise<void> {
  for (let i = 0; i < commits; i += 1) {
    const next = f.store.afterNextCommit();
    if ((await opsOf(f))[0]?.status === status) return;
    await next;
  }
}

const handleOf = async (f: QuotaFixture, principal: typeof ALICE, args: unknown): Promise<string> => {
  const reply = await f.declare(principal, args);
  expect(reply.status).toBe('approved');
  return reply.plan_handle as string;
};

const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy();
});

describe('reservations', () => {
  it('QU-1: 100 concurrent calls against a quota of 10 give exactly 10 allowed calls and 10 effects', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'tidy', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 10 } } });
    const outcomes = await Promise.all(
      Array.from({ length: 100 }, (_, i) => f.call(ALICE, 'delete_rows', { table: `t${i}`, limit: 1, plan_handle: handle })),
    );
    const allowed = outcomes.filter((o) => o.outcome === 'allow');
    expect(allowed).toHaveLength(10);
    expect(f.upstream.effects).toHaveLength(10);
    // Every other call got the plan hint, and nothing else ran.
    for (const o of outcomes.filter((x) => x.outcome !== 'allow')) expect(plain(textOf(o))).toBe(OVER);
    expect((await planOf(f))[0]!.used.delete_rows).toEqual({ calls: 10, measure: 10 });
    // One authorized evidence record per allowed call, durable before dispatch.
    expect((await evidenceOf(f)).filter((e) => e.phase === 'authorized')).toHaveLength(10);
    expect((await opsOf(f)).every((op) => op.status === 'completed')).toBe(true);
  });

  it('QU-1: through the gate, with the quotas as its stage hooks, 100 concurrent calls give 10 effects', async () => {
    const names = ['delete_rows'];
    const effects: string[] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      {
        name: 'delete_rows',
        inputSchema: SCHEMAS.delete_rows as BuildToolDefinition['inputSchema'],
        handler: (args: Record<string, unknown>) => {
          effects.push(JSON.stringify(args));
          return 'deleted';
        },
      },
    ]);
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      { version: 1, tools: { delete_rows: RULEBOOK.tools.delete_rows! }, planApproverRole: 'lead', planCaps: { '*': { tools: { delete_rows: { calls: 10, measure: 1000 } }, maxExpiresInSeconds: 3600 } } },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const store = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({ store, contentKey: () => ring, rulebook: rb, policyHash: policyHash(rb) });
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles,
      roleOf: () => 'agent',
      backend,
      toolNames: new Set(names),
      serverInfo: { name: 'quota-test', version: '0.0.0' },
      schemas: new Map([['delete_rows', SCHEMAS.delete_rows!]]),
      rulebook: rb,
      policyHash: policyHash(rb),
      store,
      contentKey: () => ring,
      hooks: quotas.hooks,
    });
    const signal = new AbortController().signal;
    const reply = JSON.parse(textOf(await gate.callTool(ALICE, 'declare_intent', { goal: 'g', tools: ['delete_rows'] }, signal))) as { plan_handle: string };
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => gate.callTool(ALICE, 'delete_rows', { table: `t${i}`, limit: 1, plan_handle: reply.plan_handle }, signal)),
    );
    expect(results.filter((r) => r.isError !== true)).toHaveLength(10);
    expect(effects).toHaveLength(10);
  });

  it('QU-4: through the default gate, an operation ID MCPack names (its own option) reconciles a retry; without it every call is new, whatever the caller\'s _meta says', async () => {
    const names = ['delete_rows'];
    const effects: string[] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      {
        name: 'delete_rows',
        inputSchema: SCHEMAS.delete_rows as BuildToolDefinition['inputSchema'],
        handler: (args: Record<string, unknown>) => {
          effects.push(JSON.stringify(args));
          return `deleted ${effects.length}`;
        },
      },
    ]);
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      { version: 1, tools: { delete_rows: RULEBOOK.tools.delete_rows! }, planApproverRole: 'lead', planCaps: { '*': { tools: { delete_rows: { calls: 10, measure: 1000 } }, maxExpiresInSeconds: 3600 } } },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    // No hooks passed: the gate's own quotas are on by default.
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names),
      serverInfo: { name: 'quota-test', version: '0.0.0' },
      schemas: new Map([['delete_rows', SCHEMAS.delete_rows!]]), rulebook: rb, policyHash: policyHash(rb),
    });
    const signal = new AbortController().signal;
    const handle = (JSON.parse(textOf(await gate.callTool(ALICE, 'declare_intent', { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 3 } } }, signal))) as { plan_handle: string }).plan_handle;
    const args = { table: 'logs', limit: 1, plan_handle: handle };
    const named = { operationId: 'op-gate' };
    const first = await gate.callTool(ALICE, 'delete_rows', args, signal, named);
    expect(textOf(await gate.callTool(ALICE, 'delete_rows', args, signal, named))).toBe(textOf(first));
    expect(textOf(await gate.callTool(ALICE, 'call_tool', { name: 'delete_rows', arguments: args }, signal, named))).toBe(textOf(first));
    expect(effects).toHaveLength(1);
    // Without the key each call is a new operation, reserved against the plan: 2 more fit, the next is over.
    expect(textOf(await gate.callTool(ALICE, 'delete_rows', args, signal))).toBe('deleted 2');
    // The caller's `_meta` names no operation, even one holding MCPack's old key (21A-21b).
    expect(textOf(await gate.callTool(ALICE, 'delete_rows', args, signal, { callerMeta: { 'mcpack/operation-id': 'op-gate' } }))).toBe('deleted 3');
    expect(plain(textOf(await gate.callTool(ALICE, 'delete_rows', args, signal)))).toBe(OVER);
  });

  it('QU-2: plans each under the cap cannot together pass the per-person rolling cap, across plans and OAuth clients', async () => {
    const f = fixture();
    const a = await handleOf(f, ALICE, { goal: 'a', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 600 } } });
    const b = await handleOf(f, ALICE, { goal: 'b', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 600 } } });
    const c = await handleOf(f, ALICE_2, { goal: 'c', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 600 } } });
    expect((await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 600, plan_handle: a })).outcome).toBe('allow');
    // Plan B has room (600 of 600), but the person's rolling cap (1000 a day) does not.
    const refused = await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 600, plan_handle: b });
    expect(refused).toMatchObject({ stage: 6, rulesFired: ['quota.rolling_cap'] });
    expect(plain(textOf(refused))).toBe(GENERIC_REFUSAL_TEXT);
    // A second OAuth client of the same person shares the cap.
    expect((await f.call(ALICE_2, 'delete_rows', { table: 'logs', limit: 600, plan_handle: c })).rulesFired).toEqual(['quota.rolling_cap']);
    // Within the cap still runs; another person has their own.
    expect((await f.call(ALICE_2, 'delete_rows', { table: 'logs', limit: 400, plan_handle: c })).outcome).toBe('allow');
    const d = await handleOf(f, BOB, { goal: 'd', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 600 } } });
    expect((await f.call(BOB, 'delete_rows', { table: 'logs', limit: 600, plan_handle: d })).outcome).toBe('allow');
    expect(f.upstream.effects).toHaveLength(3);
    // The window rolls: a day later the cap has room again.
    f.advance(86_400_000 + bucketWidth(86_400));
    const e = await handleOf(f, ALICE, { goal: 'e', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 600 } } });
    expect((await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 600, plan_handle: e })).outcome).toBe('allow');
  });

  it('QU-2: a rolling cap on a tool without a plan refuses with the generic refusal; a cap for other roles does not apply', async () => {
    const f = fixture();
    for (let i = 0; i < 2; i += 1) expect((await f.call(ALICE, 'read_report', { id: `r${i}` })).outcome).toBe('allow');
    const third = await f.call(ALICE, 'read_report', { id: 'r3' });
    expect(third).toMatchObject({ stage: 9, rulesFired: ['quota.rolling_cap'] });
    expect(plain(textOf(third))).toBe(GENERIC_REFUSAL_TEXT);
    // 'others.only' allows no calls, but only for role lead.
    expect((await f.call(ALICE, 'free', { q: 'x' })).outcome).toBe('allow');
  });

  it('QU-3: an upstream timeout after success leaves the quota reserved; an operator release takes it back, recorded as evidence', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'one job', tools: ['slow_job'], limits: { slow_job: { max_calls: 1 } } });
    f.upstream.loseNext(1);
    const first = await f.call(ALICE, 'slow_job', { job: 'nightly', plan_handle: handle }, { operationId: 'op-qu3' });
    expect(plain(textOf(first))).toBe(QUOTA_TEXTS.uncertain);
    expect(first.result.isError).toBe(true);
    expect(f.upstream.effects).toHaveLength(1);
    expect((await opsOf(f))[0]!.status).toBe('uncertain');
    expect((await planOf(f))[0]!.used.slow_job).toEqual({ calls: 1, measure: 1 });
    // Still reserved: the plan has no room for another call.
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'nightly', plan_handle: handle })))).toBe(OVER);
    expect((await evidenceOf(f)).some((e) => e.phase === 'uncertain' && e.rulesFired[0] === 'quota.uncertain_timeout')).toBe(true);

    // Only an uncertain operation can be released; another principal's ID finds nothing.
    expect(await f.quotas.release({ principal: BOB, operationId: 'op-qu3', operator: 'ops-1' })).toBe(false);
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-qu3', operator: 'ops-1' })).toBe(true);
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-qu3', operator: 'ops-1' })).toBe(false);
    expect((await planOf(f))[0]!.used.slow_job).toEqual({ calls: 0, measure: 0 });
    const released = (await evidenceOf(f)).find((e) => e.rulesFired[0] === 'quota.operator_release')!;
    expect(released.facts?.operatorKey).toMatch(/^hmac-sha/);
    expect(JSON.stringify(released)).not.toContain('ops-1');
    // A retry of a released operation is refused and runs nothing.
    const retry = await f.call(ALICE, 'slow_job', { job: 'nightly', plan_handle: handle }, { operationId: 'op-qu3' });
    expect(retry.rulesFired).toEqual(['quota.operation_released']);
    expect(f.upstream.effects).toHaveLength(1);
    // The plan has room again.
    expect((await f.call(ALICE, 'slow_job', { job: 'nightly', plan_handle: handle })).outcome).toBe('allow');
  });

  it('QU-3: a thrown error is uncertain for a tool with effects, and failed and released for sideEffects none', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'job', tools: ['slow_job'], limits: { slow_job: { max_calls: 1 } } });
    f.upstream.throwNext(1);
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'x', plan_handle: handle })))).toBe(QUOTA_TEXTS.uncertain);
    expect((await planOf(f))[0]!.used.slow_job.calls).toBe(1);

    // read_report is sideEffects 'none': a timeout, a throw and an error result each fail and release.
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'read_report', { id: 'a' }, { operationId: 'op-read' })))).toBe(QUOTA_TEXTS.failed);
    f.upstream.throwNext(1);
    expect(plain(textOf(await f.call(ALICE, 'read_report', { id: 'b' })))).toBe(QUOTA_TEXTS.failed);
    f.upstream.failNext(1);
    expect(textOf(await f.call(ALICE, 'read_report', { id: 'c' }))).toBe('error read_report');
    // All three were released: the rolling cap of 2 calls still has room for two.
    expect((await f.call(ALICE, 'read_report', { id: 'd' })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'read_report', { id: 'e' })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'read_report', { id: 'f' })).rulesFired).toEqual(['quota.rolling_cap']);
    // A retry of the failed read returns its recorded answer; nothing runs again.
    const before = f.upstream.received.length;
    expect(plain(textOf(await f.call(ALICE, 'read_report', { id: 'a' }, { operationId: 'op-read' })))).toBe(QUOTA_TEXTS.failed);
    expect(f.upstream.received.length).toBe(before);
  });

  it('QU-4: a retry with the same operation ID returns the recorded outcome without a second effect or reservation', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'] });
    const first = await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 5, plan_handle: handle }, { operationId: 'op-1' });
    const again = await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 5, plan_handle: handle }, { operationId: 'op-1' });
    expect(textOf(again)).toBe(textOf(first));
    expect(again.rulesFired).toEqual(['quota.reconciled']);
    expect(f.upstream.effects).toHaveLength(1);
    expect((await planOf(f))[0]!.used.delete_rows).toEqual({ calls: 1, measure: 5 });
    // The same ID with other arguments is refused; another principal's same ID is a new operation.
    expect((await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 6, plan_handle: handle }, { operationId: 'op-1' })).rulesFired).toEqual([
      'quota.operation_mismatch',
    ]);
    const bob = await handleOf(f, BOB, { goal: 'g', tools: ['delete_rows'] });
    expect((await f.call(BOB, 'delete_rows', { table: 'logs', limit: 5, plan_handle: bob }, { operationId: 'op-1' })).rulesFired).toEqual([]);
    expect(f.upstream.effects).toHaveLength(2);
  });

  it('QU-4: after a timeout, the late result settles the operation and a retry returns it: one effect', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.hang();
    const first = await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle }, { operationId: 'op-late' });
    expect(plain(textOf(first))).toBe(QUOTA_TEXTS.uncertain);
    const settled = settledTo(f, 'completed');
    f.upstream.release();
    await settled;
    expect((await opsOf(f))[0]!.status).toBe('completed');
    const retry = await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle }, { operationId: 'op-late' });
    expect(textOf(retry)).toBe('ran slow_job {"job":"j"}');
    expect(f.upstream.effects).toHaveLength(1);
    expect((await planOf(f))[0]!.used.slow_job.calls).toBe(1);
  });

  it('QU-4: an uncertain retryable operation with no reply is completed by the retry, which an idempotent upstream applies once', async () => {
    const f = fixture();
    f.upstream.dedupe = true;
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'], limits: { retry_job: { max_calls: 1 } } });
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-lost' })))).toBe(
      QUOTA_TEXTS.uncertain,
    );
    // The plan is used up, but the retry reserves nothing new: it completes the pending operation.
    const retry = await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-lost' });
    expect(textOf(retry)).toBe('ran retry_job {"job":"j"}');
    expect(f.upstream.received.map((c) => c.operationId)).toEqual(['op-lost', 'op-lost']);
    expect(f.upstream.effects).toHaveLength(1);
    expect((await planOf(f))[0]!.used.retry_job.calls).toBe(1);
    expect((await opsOf(f))[0]).toMatchObject({ status: 'completed', attempt: 2 });
    // A third request gets the recorded result.
    expect(textOf(await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-lost' }))).toBe(textOf(retry));
    expect(f.upstream.received).toHaveLength(2);
  });

  it('QU-4: a retry while the operation is still running is refused and runs nothing', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'] });
    f.upstream.hang();
    const running = f.call(ALICE, 'delete_rows', { table: 'logs', limit: 1, plan_handle: handle }, { operationId: 'op-busy' });
    // Wait for the upstream to receive the call (the reservation committed first).
    while (f.upstream.received.length === 0) await Promise.resolve();
    const retry = await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 1, plan_handle: handle }, { operationId: 'op-busy' });
    expect(retry.rulesFired).toEqual(['quota.operation_in_flight']);
    expect(plain(textOf(retry))).toBe(GENERIC_REFUSAL_TEXT);
    f.upstream.release();
    expect((await running).outcome).toBe('allow');
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('QU-4: an uncertain operation whose plan expired is not dispatched again', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'], expires_in_seconds: 60 });
    f.upstream.loseNext(1);
    await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-exp' });
    f.advance(60_000);
    // As it expired, closed by the sweep, and dropped by a compaction.
    for (const then of ['expired', 'closed', 'dropped']) {
      if (then === 'closed') await sweepPlans(f.memory, { now: f.now() });
      if (then === 'dropped') for await (const [key] of f.memory.scan('plan/')) await f.memory.commit({ put: { [key]: null } });
      const retry = await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-exp' });
      expect([then, retry.rulesFired]).toEqual([then, ['plan.expired']]);
    }
    expect(f.upstream.received).toHaveLength(1);
  });

  it('QU-5: a tool without a target keeps its usage window per person and tool', async () => {
    const f = fixture();
    // Threshold 3 per hour, 1 per call: the 4th call by one person is held, whichever OAuth client sends it.
    for (const who of [ALICE, ALICE_2, ALICE]) expect((await f.call(who, 'notify_team', { message: 'hi' })).outcome).toBe('allow');
    const fourth = await f.call(ALICE_2, 'notify_team', { message: 'hi' });
    expect(fourth.outcome).toBe('hold');
    expect(f.holds[0]!.call.usage).toEqual({ usedInWindow: 3 });
    // Another person's window is separate.
    expect((await f.call(BOB, 'notify_team', { message: 'hi' })).outcome).toBe('allow');
    // A held call reserved nothing; an hour later the window is empty again.
    f.advance(3_600_000 + bucketWidth(3600));
    expect((await f.call(ALICE, 'notify_team', { message: 'hi' })).outcome).toBe('allow');
    expect(f.upstream.effects).toHaveLength(5);
  });

  it("GN-7: write_file's measure of:'bytes' counts 'é€' as 5 UTF-8 bytes against the plan and the rolling cap", async () => {
    const f = fixture();
    const a = await handleOf(f, ALICE, { goal: 'a', tools: ['write_file'], limits: { write_file: { max_measure: 9 } } });
    expect((await f.call(ALICE, 'write_file', { path: '/workspace/a', content: 'é€', plan_handle: a })).outcome).toBe('allow');
    expect((await planOf(f))[0]!.used.write_file).toEqual({ calls: 1, measure: 5 });
    // 5 + 5 > 9: over the plan.
    expect(plain(textOf(await f.call(ALICE, 'write_file', { path: '/workspace/a', content: 'é€', plan_handle: a })))).toBe(OVER);
    // A second plan has room, but the rolling cap is 12 bytes an hour: 5 + 5 fits, 15 does not.
    const b = await handleOf(f, ALICE, { goal: 'b', tools: ['write_file'], limits: { write_file: { max_measure: 100 } } });
    expect((await f.call(ALICE, 'write_file', { path: '/workspace/b', content: 'é€', plan_handle: b })).outcome).toBe('allow');
    const over = await f.call(ALICE, 'write_file', { path: '/workspace/b', content: 'é€', plan_handle: b });
    expect(over.rulesFired).toEqual(['quota.rolling_cap']);
    expect(f.upstream.effects).toHaveLength(2);
  });

  it('T-T1 (in-memory): a reservation held at the write lock across the plan expiry is refused by notAfter; nothing is dispatched', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 });
    const plan = (await planOf(f))[0]!;
    const paused = f.store.pauseNextCommit();
    const pending = f.call(ALICE, 'delete_rows', { table: 'logs', limit: 1, plan_handle: handle });
    await paused.reached;
    f.advance(plan.expiresAt - f.now() + 1);
    paused.go();
    const outcome = await pending;
    expect(outcome).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['plan.expired_at_commit'] });
    expect(plain(textOf(outcome))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toEqual([]);
    expect((await planOf(f))[0]!.used.delete_rows.calls).toBe(0);
    expect(await opsOf(f)).toEqual([]);
  });

  it('T-T1 (in-memory): a call at exactly expiresAt counts as expired', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 });
    const plan = (await planOf(f))[0]!;
    f.advance(plan.expiresAt - f.now());
    expect(f.now()).toBe(plan.expiresAt);
    expect(plain(textOf(await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 1, plan_handle: handle })))).toBe(EXPIRED);
    expect(f.upstream.received).toEqual([]);
  });
});

describe('reservation edges', () => {
  it('a store that fails the reservation batch gives the generic refusal and dispatches nothing', async () => {
    const f = fixture();
    const paused = f.store.pauseNextCommit();
    const pending = f.call(ALICE, 'free', { q: 'x' });
    await paused.reached;
    await f.memory.close();
    paused.go();
    const outcome = await pending;
    expect(outcome).toMatchObject({ stage: 9, rulesFired: ['quota.store_refused'] });
    expect(plain(textOf(outcome))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toEqual([]);
  });

  it('a result too large to keep is answered once, and a retry gets the fixed text', async () => {
    const f = fixture();
    const big = 'y'.repeat(9000);
    const first = await f.call(ALICE, 'free', { q: big }, { operationId: 'op-big' });
    expect(textOf(first)).toContain(big);
    expect(plain(textOf(await f.call(ALICE, 'free', { q: big }, { operationId: 'op-big' })))).toBe(QUOTA_TEXTS.notKept);
  });

  it('a tool without a rulebook entry records an operation MCPack named, with no handler timeout', async () => {
    const store = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({ store, contentKey: () => ring, rulebook: undefined, policyHash: 'sha384:x' });
    const dispatched: string[] = [];
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(),
      isVisible: () => true,
      hooks: quotas.hooks,
      dispatch: async (call) => {
        dispatched.push(call.tool);
        return { content: [{ type: 'text', text: 'ok' }] } as CallToolResult;
      },
    });
    const outcome = await pipeline({
      decisionId: 'dec_a', principal: ALICE, role: undefined, tool: 'anything', args: { a: 1 }, now: Date.now(),
      signal: new AbortController().signal, operationId: 'op-x',
    });
    expect(textOf(outcome)).toBe('ok');
    const again = await pipeline({
      decisionId: 'dec_b', principal: ALICE, role: undefined, tool: 'anything', args: { a: 1 }, now: Date.now(),
      signal: new AbortController().signal, operationId: 'op-x',
    });
    expect(again.rulesFired).toEqual(['quota.reconciled']);
    expect(dispatched).toEqual(['anything']);
  });

  it('an aborted request aborts the dispatch signal', async () => {
    const seen: boolean[] = [];
    const f = quotaFixture({
      schemas: SCHEMAS,
      rulebook: RULEBOOK,
    });
    const controller = new AbortController();
    controller.abort();
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(Object.entries(SCHEMAS)),
      isVisible: () => true,
      rulebook: f.rulebook,
      policyHash: policyHash(f.rulebook),
      hooks: f.quotas.hooks,
      dispatch: async (_call, signal) => {
        seen.push(signal.aborted);
        return { content: [{ type: 'text', text: 'ok' }] } as CallToolResult;
      },
    });
    await pipeline({ decisionId: 'dec_c', principal: ALICE, role: 'agent', tool: 'free', args: {}, now: f.now(), signal: controller.signal });
    expect(seen).toEqual([true]);
  });

  it('two concurrent calls with one new operation ID: one reserves, the other is refused', async () => {
    const f = fixture();
    const outcomes = await Promise.all([
      f.call(ALICE, 'free', { q: 'a' }, { operationId: 'op-twin' }),
      f.call(ALICE, 'free', { q: 'a' }, { operationId: 'op-twin' }),
    ]);
    expect(outcomes.map((o) => o.rulesFired.join()).sort()).toEqual(['', 'quota.operation_exists']);
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('a plan that changes between stage 6 and the reservation is checked again; past every attempt, the generic refusal', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'] });
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(Object.entries(SCHEMAS)),
      isVisible: () => true,
      rulebook: f.rulebook,
      policyHash: policyHash(f.rulebook),
      // A lookup that always answers with a stale view of the plan.
      plans: { check: async (q) => {
        const real = await f.plans.check(q);
        return real.ok ? { ok: true, plan: { ...real.plan, id: 'plan_stale' } } : real;
      } },
      hooks: f.quotas.hooks,
      dispatch: (call, signal) => f.upstream.dispatch(call, signal),
    });
    const outcome = await pipeline({
      decisionId: 'dec_s', principal: ALICE, role: 'agent', tool: 'delete_rows',
      args: { table: 'logs', limit: 1, plan_handle: handle }, now: f.now(), signal: new AbortController().signal,
    });
    expect(outcome).toMatchObject({ stage: 9, rulesFired: ['quota.contention'] });
    expect(f.upstream.received).toEqual([]);
  });

  it('a store failure while settling never loses the answer; a missing window record is skipped on release', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['delete_rows'] });
    f.upstream.hang();
    const pending = f.call(ALICE, 'delete_rows', { table: 'logs', limit: 1, plan_handle: handle });
    while (f.upstream.received.length === 0) await Promise.resolve();
    await f.memory.close();
    f.upstream.release();
    expect(textOf(await pending)).toBe('ran delete_rows {"limit":1,"table":"logs"}');

    // Release after the usage window record was removed (as compaction may do).
    const g = fixture();
    const h = await handleOf(g, ALICE, { goal: 'g', tools: ['slow_job'] });
    g.upstream.loseNext(1);
    await g.call(ALICE, 'slow_job', { job: 'j', plan_handle: h }, { operationId: 'op-gone' });
    const keys: string[] = [];
    for await (const [key] of g.memory.scan('rolling/')) keys.push(key);
    expect(keys).toHaveLength(1);
    expect((await g.memory.commit({ put: { [keys[0]!]: null } })).ok).toBe(true);
    expect(await g.quotas.release({ principal: ALICE, operationId: 'op-gone', operator: 'ops' })).toBe(true);
  });

  it('a reconcile whose claim the store refuses is refused and runs nothing', async () => {
    const f = fixture();
    f.upstream.loseNext(1);
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'] });
    await f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-claim' });
    const paused = f.store.pauseNextCommit();
    const pending = f.call(ALICE, 'retry_job', { job: 'j', plan_handle: handle }, { operationId: 'op-claim' });
    await paused.reached;
    await f.memory.close();
    paused.go();
    // The store's refusal is named as a call's commit names it (21A-fix16), not as a claim another retry took.
    expect((await pending).rulesFired).toEqual(['quota.store_refused']);
    expect(f.upstream.received).toHaveLength(1);
  });

  it.each([
    ['superseded', 'journal.superseded'],
    ['record_too_large', 'record_too_large'],
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:disk', 'journal.disk_low'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['durable_timeout', 'journal.durable_timeout'],
    ['journal_failed', 'journal.failed'],
    ['error', 'quota.store_refused'],
    // The operation's own version: another retry claimed it first.
    ['version of the operation', 'quota.operation_in_flight'],
  ])('a reconcile whose claim answers %s is refused under %s, as every committer maps it (21A-fix16; draft 1.7 part 4, 2.7)', async (conflict, rule) => {
    const memory = createMemoryStateStore();
    let refuse = false;
    const store: StateStore = {
      ...memory,
      get: memory.get.bind(memory),
      scan: memory.scan.bind(memory),
      commit: async (batch, opts) => {
        if (!refuse) return memory.commit(batch, opts);
        // The claim expects the operation record first.
        return { ok: false, conflict: conflict.startsWith('version') ? `version:${Object.keys(batch.expect ?? {})[0]}` : (conflict as never) };
      },
    };
    const schemas: Record<string, StrictSchema> = { pay: { type: 'object', properties: { amount: { type: 'integer' } }, required: ['amount'] } };
    const tools = [{ name: 'pay', inputSchema: schemas['pay'] as never }];
    const roles = snapshotRoleConfig({ agent: { tools: ['pay'] } }, ['pay'], { mode: 'enforce', allowAll: false });
    const rulebook = normaliseRulebook(
      { version: 1, tools: { pay: { needsPlan: false, effect: 'pay', sideEffects: 'retryable', measure: { arg: '/amount', unit: 'cents' } } }, planApproverRole: 'agent', planCaps: {} } as Rulebook,
      { tools, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const ring = testRing();
    const quotas = createQuotas({ store, rulebook, policyHash: policyHash(rulebook), contentKey: () => ring });
    const call = {
      decisionId: 'dec_first', principal: ALICE, role: 'agent', tool: 'pay', args: { amount: 10 }, canonicalArgs: '{"amount":10}',
      measure: 10, plan: undefined, now: 1_000, operationId: 'op-claim-conflict',
    };
    const first = await quotas.hooks.reserve(call);
    if (typeof first !== 'object' || first.kind !== 'reserved') throw new Error('expected a reservation');
    // The first attempt timed out: the operation is uncertain, and a retryable tool's retry reconciles.
    await first.settle({ kind: 'timeout' });
    refuse = true;
    expect(await quotas.hooks.reconcile({ ...call, decisionId: 'dec_retry', now: 2_000 })).toEqual({ kind: 'refused', rule });
  });

  it('a result that has no JSON form is answered but not kept', async () => {
    const store = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({ store, contentKey: () => ring, rulebook: undefined, policyHash: 'sha384:x' });
    const odd = { content: [{ type: 'text', text: 'odd' }], extra: 1n } as unknown as CallToolResult;
    const pipeline = createPipeline({ mode: 'enforce', schemas: new Map(), isVisible: () => true, hooks: quotas.hooks, dispatch: async () => odd });
    const run = (decisionId: string) =>
      pipeline({ decisionId, principal: ALICE, role: undefined, tool: 't', args: {}, now: Date.now(), signal: new AbortController().signal, operationId: 'op-odd' });
    expect((await run('dec_1')).result).toBe(odd);
    expect(textOf(await run('dec_2'))).toBe(`${QUOTA_TEXTS.notKept} (decision dec_2)`);
  });

  it('rolling windows: buckets, pruning, sums, releases and cap selection', () => {
    expect(bucketWidth(60)).toBe(1000);
    expect(bucketWidth(86_400)).toBe(1_350_000);
    const t = 10_000_000;
    const start = bucketOf(t, 3600);
    let w = addTo(EMPTY_WINDOW, start, { calls: 1, measure: 5 }, t, 3600, 'charge');
    w = addTo(w, start, { calls: 1, measure: 2 }, t, 3600, 'charge');
    expect(sumWindow(w, t, 3600)).toEqual({ calls: 2, measure: 7 });
    // A release never goes below zero, and a release into a missing bucket changes nothing.
    expect(sumWindow(addTo(w, start, { calls: 5, measure: 50 }, t, 3600, 'release'), t, 3600)).toEqual({ calls: 0, measure: 0 });
    expect(addTo(w, start - 60_000, { calls: 1, measure: 1 }, t, 3600, 'release')).toEqual(w);
    // A charge into a bucket that already left the window is dropped.
    expect(addTo(EMPTY_WINDOW, 0, { calls: 1, measure: 1 }, t, 60, 'charge')).toEqual({ v: 1, buckets: [], windowSeconds: 60 });
    // An earlier bucket sorts first.
    const two = addTo(w, start - bucketWidth(3600), { calls: 1, measure: 1 }, t, 3600, 'charge');
    expect(two.buckets[0]![0]).toBeLessThan(two.buckets[1]![0]);
    // After the window, the buckets are gone.
    const later = t + 3_600_000 + bucketWidth(3600) * 2;
    expect(sumWindow(w, later, 3600)).toEqual({ calls: 0, measure: 0 });
    expect(prune(w, later, 3600).buckets).toEqual([]);
    expect(prune(w, t, 3600)).toBe(w);
    expect(rollingCapsFor(undefined, 'x', 'y')).toEqual([]);
    const cap = { id: 'c', tools: ['x'], windowSeconds: 60, calls: 2, measure: 10, roles: ['r'] };
    expect(capHasRoom(cap, { calls: 1, measure: 5 }, 5)).toBe(true);
    expect(capHasRoom(cap, { calls: 2, measure: 0 }, 1)).toBe(false);
    expect(capHasRoom(cap, { calls: 0, measure: 6 }, 5)).toBe(false);
  });
});

// ─── Review round 1, batch B (R1-B) ─────────────────────────────────────────────

const REVIEW_SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: { type: 'object', properties: { table: { type: 'string' }, limit: { type: 'integer' } }, required: ['table', 'limit'] },
  refund: { type: 'object', properties: { invoice_id: { type: 'string' }, amount: { type: 'integer' } }, required: ['invoice_id', 'amount'] },
};
const REVIEW_RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    delete_rows: {
      needsPlan: true,
      effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$' },
    },
    refund: {
      needsPlan: false,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 5000, windowSeconds: 86_400, approverRole: 'lead' },
    },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { delete_rows: { calls: 10, measure: 1000 } }, maxExpiresInSeconds: 3600 } },
  rollingCaps: [{ id: 'rows.daily', tools: ['delete_rows'], windowSeconds: 86_400, measure: 1000 }],
};
const reviewFixture = (): QuotaFixture => quotaFixture({ schemas: REVIEW_SCHEMAS, rulebook: REVIEW_RULEBOOK });

describe('review round 1 (R1-B)', () => {
  it('R1-B-1: a negative measure is refused at stage 5; it never lowers the plan usage or the rolling cap', async () => {
    const f = reviewFixture();
    const handle = await handleOf(f, ALICE, { goal: 'x', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 1000 } } });
    const call = (limit: number) => f.call(ALICE, 'delete_rows', { table: 't', limit, plan_handle: handle });
    expect((await call(1000)).outcome).toBe('allow');
    expect((await call(1)).outcome).toBe('deny');
    const negative = await call(-1000);
    expect(negative).toMatchObject({ stage: 5, outcome: 'deny' });
    expect(plain(textOf(negative))).toBe(GENERIC_REFUSAL_TEXT);
    expect((await call(1000)).outcome).toBe('deny');
    expect((await planOf(f))[0]!.used.delete_rows).toEqual({ calls: 1, measure: 1000 });
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('R1-B-1: a negative measure cannot reset the cumulative approval threshold', async () => {
    const f = reviewFixture();
    const outcomes: string[] = [];
    for (const amount of [4500, -4500, 4500]) outcomes.push((await f.call(ALICE, 'refund', { invoice_id: 'inv-1', amount })).outcome);
    expect(outcomes).toEqual(['allow', 'deny', 'hold']);
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('R1-B-1: the usage and reservation hooks refuse a measure that is not a non-negative safe integer', async () => {
    const f = reviewFixture();
    const staged = (measure: number) =>
      Object.freeze({
        decisionId: 'dec_r1b1', principal: ALICE, role: 'agent', tool: 'refund',
        args: Object.freeze({ invoice_id: 'inv-1', amount: measure }), canonicalArgs: JSON.stringify({ amount: measure, invoice_id: 'inv-1' }),
        measure, plan: undefined, now: f.now(), operationId: 'dec_r1b1',
      });
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      expect(await f.quotas.hooks.usage(staged(bad))).toEqual({ ok: false, rule: 'measure.invalid' });
      expect(await f.quotas.hooks.reserve(staged(bad))).toEqual({ kind: 'refused', rule: 'measure.invalid' });
    }
    expect(await opsOf(f)).toEqual([]);
    expect((await f.quotas.hooks.usage(staged(0))).ok).toBe(true);
  });

  it('R1-B-1: a window change takes its direction from an explicit flag, never from a sign; usage never goes below zero', () => {
    const t = 10_000_000;
    const start = bucketOf(t, 3600);
    // A charge with a negative measure still charges its call and never lowers the bucket.
    const charged = addTo(EMPTY_WINDOW, start, { calls: 1, measure: -5 }, t, 3600, 'charge');
    expect(sumWindow(charged, t, 3600)).toEqual({ calls: 1, measure: 0 });
    const w = addTo(charged, start, { calls: 1, measure: 7 }, t, 3600, 'charge');
    expect(sumWindow(addTo(w, start, { calls: 0, measure: -100 }, t, 3600, 'charge'), t, 3600)).toEqual({ calls: 2, measure: 7 });
    // A release takes back, clamped at zero; a negative release takes nothing back.
    expect(sumWindow(addTo(w, start, { calls: 1, measure: 3 }, t, 3600, 'release'), t, 3600)).toEqual({ calls: 1, measure: 4 });
    expect(sumWindow(addTo(w, start, { calls: 9, measure: 99 }, t, 3600, 'release'), t, 3600)).toEqual({ calls: 0, measure: 0 });
    expect(sumWindow(addTo(w, start, { calls: -1, measure: -1 }, t, 3600, 'release'), t, 3600)).toEqual({ calls: 2, measure: 7 });
  });
});

describe('review round 1 (R1-B): operation records', () => {
  it('R1-B-4: a result is kept only for an operation ID MCPack set, sealed under the request key; without one nothing of it is stored (19-15: not even the record, deleted when it settles)', async () => {
    const f = fixture();
    const secret = 'canary-argument-7c1f';
    expect(textOf(await f.call(ALICE, 'free', { q: secret }))).toContain(secret);
    expect(await opsOf(f)).toEqual([]);

    const first = await f.call(ALICE, 'free', { q: secret }, { operationId: 'op-kept' });
    const kept = (await opsOf(f)).find((op) => op.result !== null)!;
    expect(kept.result).toMatch(/^aes256gcm:/);
    expect(JSON.stringify(kept)).not.toContain(secret);
    // The retry opens it and answers the recorded result.
    expect(textOf(await f.call(ALICE, 'free', { q: secret }, { operationId: 'op-kept' }))).toBe(textOf(first));
  });

  it('R1-B-4: a kept result whose seal no longer opens is answered with the fixed text', async () => {
    const f = fixture();
    await f.call(ALICE, 'free', { q: 'x' }, { operationId: 'op-moved' });
    for await (const [key, entry] of f.memory.scan('op/')) {
      const op = entry.value as OperationRecord;
      await f.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...op, result: 'aes256gcm:test:AAAA' } } });
    }
    expect(plain(textOf(await f.call(ALICE, 'free', { q: 'x' }, { operationId: 'op-moved' })))).toBe(QUOTA_TEXTS.notKept);
  });

  it('R1-B-4: the sweep deletes operation records past their retention and usage windows whose buckets all left the window', async () => {
    const f = fixture();
    const holds = createHoldStore({ store: f.memory, contentKey: () => testRing(), requestKey: () => testRing(), now: () => f.now() });
    const count = async (prefix: string): Promise<number> => {
      let n = 0;
      for await (const _ of f.memory.scan(prefix)) n += 1;
      return n;
    };
    expect((await f.call(ALICE, 'notify_team', { message: 'hi' })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'read_report', { id: 'r1' })).outcome).toBe('allow');
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle })))).toBe(QUOTA_TEXTS.uncertain);
    // 19-15: the two settled calls, named by their decision IDs, left no record; the uncertain one stays.
    const before = { ops: await count('op/'), usage: await count('usage/'), rolling: await count('rolling/') };
    expect(before).toEqual({ ops: 1, usage: 1, rolling: 2 });
    expect(await holds.sweep()).toMatchObject({ operations: 0, windows: 0, errors: 0 });

    // An hour later the hourly windows are empty and go; the daily one stays.
    f.advance(3_600_000 + bucketWidth(3600));
    expect(await holds.sweep()).toMatchObject({ operations: 0, windows: 2 });
    expect([await count('usage/'), await count('rolling/')]).toEqual([0, 1]);
    // After a day nothing settled is left for the sweep (holds.operations counts lower since 19-15); the uncertain one is kept 7 days.
    f.advance(OPERATION_RETENTION_MS);
    expect(await holds.sweep()).toMatchObject({ operations: 0, windows: 1 });
    expect((await opsOf(f)).map((op) => op.status)).toEqual(['uncertain']);
    f.advance(UNCERTAIN_RETENTION_MS);
    expect(await holds.sweep()).toMatchObject({ operations: 1 });
    expect(await count('op/')).toBe(0);
  });

  it('R1-B-4: the sweep leaves records without a retention or a window width, and a refused delete counts as nothing done', async () => {
    const f = fixture();
    const holds = createHoldStore({ store: f.memory, contentKey: () => testRing(), requestKey: () => testRing(), now: () => f.now() });
    expect((await f.call(ALICE, 'notify_team', { message: 'hi' })).outcome).toBe('allow');
    await f.memory.commit({ put: { 'rolling/odd': { v: 1, buckets: [] }, 'op/odd': { v: 1 } } });
    f.advance(UNCERTAIN_RETENTION_MS * 2);
    // A store that refuses every delete: nothing is swept, nothing is counted as done.
    const refusing = createHoldStore({
      store: { ...f.memory, commit: async () => ({ ok: false, conflict: 'version:x' }) },
      contentKey: () => testRing(), requestKey: () => testRing(), now: () => f.now(),
    });
    expect(await refusing.sweep()).toMatchObject({ operations: 0, windows: 0, errors: 0 });
    // A store that throws on delete: each failure is counted, and the sweep goes on.
    const throwing = createHoldStore({
      store: { ...f.memory, commit: async () => { throw new Error('store down'); } },
      contentKey: () => testRing(), requestKey: () => testRing(), now: () => f.now(),
    });
    // The call's own record was deleted when it settled (19-15), so only its window is swept.
    expect(await throwing.sweep()).toMatchObject({ operations: 0, windows: 0, errors: 1 });
    const report = await holds.sweep();
    expect(report).toMatchObject({ operations: 0, windows: 1 });
    // The record without a retention and the window without its width are left alone.
    expect((await f.memory.get('op/odd'))).toBeDefined();
    expect((await f.memory.get('rolling/odd'))).toBeDefined();
  });
});

/** Let every pending store operation finish: macrotask turns, no timers. */
const quiesce = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('review round 1 (R1-B): operation-ID retries and late results', () => {
  it('R1-B-3: an uncertain operation of a tool that is not retryable is not run again; the retry gets the uncertain answer', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'pay', plan_handle: handle }, { operationId: 'op-once' })))).toBe(QUOTA_TEXTS.uncertain);
    const retry = await f.call(ALICE, 'slow_job', { job: 'pay', plan_handle: handle }, { operationId: 'op-once' });
    expect(plain(textOf(retry))).toBe(QUOTA_TEXTS.uncertain);
    expect(retry.rulesFired).toEqual(['quota.reconciled']);
    expect(f.upstream.received).toHaveLength(1);
    expect(f.upstream.effects).toHaveLength(1);
    expect((await opsOf(f))[0]).toMatchObject({ status: 'uncertain', attempt: 1 });
  });

  it('R1-B-3: a retry re-checks the policy hash and the plan before it runs again', async () => {
    // The policy the operation was reserved under is not the gate's any more.
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'] });
    f.upstream.loseNext(1);
    await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-policy' });
    for await (const [key, entry] of f.memory.scan('op/')) {
      await f.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as OperationRecord), policyHash: 'sha384:other' } } });
    }
    const changed = await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-policy' });
    expect(changed).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['quota.policy_changed'] });
    expect(plain(textOf(changed))).toBe(GENERIC_REFUSAL_TEXT);
    // The plan was closed after the operation was reserved.
    const g = fixture();
    const h = await handleOf(g, ALICE, { goal: 'g', tools: ['retry_job'] });
    g.upstream.loseNext(1);
    await g.call(ALICE, 'retry_job', { job: 'a', plan_handle: h }, { operationId: 'op-plan' });
    for await (const [key, entry] of g.memory.scan('plan/')) {
      await g.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as PlanRecord), status: 'closed' } } });
    }
    const closed = await g.call(ALICE, 'retry_job', { job: 'a', plan_handle: h }, { operationId: 'op-plan' });
    expect(closed).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['plan.not_usable'] });
    expect(plain(textOf(closed))).toBe(GENERIC_REFUSAL_TEXT);
    // Compacted away entirely: refused the same way.
    for await (const [key] of g.memory.scan('plan/')) await g.memory.commit({ put: { [key]: null } });
    expect((await g.call(ALICE, 'retry_job', { job: 'a', plan_handle: h }, { operationId: 'op-plan' })).rulesFired).toEqual(['plan.not_usable']);
    expect([f.upstream.received.length, g.upstream.received.length]).toEqual([1, 1]);
  });

  it('21A-16b: a retry whose plan is a v: 1 one the first start missed is refused plan.legacy (the reconcile\'s own plan check), and runs nothing again', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'] });
    f.upstream.loseNext(1);
    await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-legacy' });
    for await (const [key, entry] of f.memory.scan('plan/')) {
      await f.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as PlanRecord), v: 1 } } });
    }
    const legacy = await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-legacy' });
    expect(legacy).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['plan.legacy'] });
    expect(plain(textOf(legacy))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toHaveLength(1);
  });

  it('21A-19: a retry whose plan carries watch (a plan a watch copy approved) is refused plan.watch_only (the reconcile\'s own plan check), and runs nothing again', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'] });
    f.upstream.loseNext(1);
    await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-watch' });
    for await (const [key, entry] of f.memory.scan('plan/')) {
      await f.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as PlanRecord), watch: { wouldBe: null } } } });
    }
    const refused = await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-watch' });
    expect(refused).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['plan.watch_only'] });
    expect(plain(textOf(refused))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toHaveLength(1);
  });

  it('R1-B-3: a late result that arrives while the timeout is still being recorded settles the operation as completed', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.hang();
    const running = f.call(ALICE, 'slow_job', { job: 'race', plan_handle: handle }, { operationId: 'op-race' });
    while (f.upstream.received.length === 0) await Promise.resolve();
    // Hold the timeout's write at the lock; the late result arrives meanwhile.
    const paused = f.store.pauseNextCommit();
    await paused.reached;
    f.upstream.release();
    await quiesce();
    paused.go();
    expect(plain(textOf(await running))).toBe(QUOTA_TEXTS.uncertain);
    await quiesce();
    expect((await opsOf(f))[0]!.status).toBe('completed');
    expect((await evidenceOf(f)).some((e) => e.rulesFired.includes('quota.completed_late'))).toBe(true);
    // The retry gets the late result.
    expect(textOf(await f.call(ALICE, 'slow_job', { job: 'race', plan_handle: handle }, { operationId: 'op-race' }))).toBe(
      'ran slow_job {"job":"race"}',
    );
  });

  it('R1-B-3: through the gate, an operation MCPack named carries one idempotency key to the handler on every attempt; other calls carry none', async () => {
    const names = ['pay', 'refund'];
    const seen: { tool: string; key: string | undefined; keys: string[] }[] = [];
    const applied = new Set<string>();
    let hangFirst = true;
    const handler = (tool: string) => (_args: Record<string, unknown>, ctx: GateHandlerContext) => {
      const key = (ctx as GateHandlerContext & { readonly idempotencyKey?: string }).idempotencyKey;
      seen.push({ tool, key, keys: Object.keys(ctx).sort() });
      if (hangFirst) {
        hangFirst = false;
        return new Promise<string>(() => undefined);
      }
      // An upstream that deduplicates by the key applies each key once.
      if (key !== undefined) applied.add(key);
      return `${tool} ok`;
    };
    const schema = { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] } as const;
    const { backend, toolDefinitions } = createBuildBackend(
      names.map((name) => ({ name, inputSchema: schema as BuildToolDefinition['inputSchema'], handler: handler(name) })),
    );
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      {
        version: 1,
        tools: {
          pay: { needsPlan: false, effect: 'pay', handlerTimeoutMs: 5, sideEffects: 'retryable' },
          refund: { needsPlan: false, effect: 'refund' },
        },
        planApproverRole: 'lead',
        planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 } },
      },
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names),
      serverInfo: { name: 'idempotency', version: '0.0.0' },
      schemas: new Map(names.map((n) => [n, schema as StrictSchema])), rulebook: rb, policyHash: policyHash(rb),
    });
    const signal = new AbortController().signal;
    const meta = { operationId: 'op-pay-1' };
    expect(plain(textOf(await gate.callTool(ALICE, 'pay', { to: 'shop' }, signal, meta)))).toBe(QUOTA_TEXTS.uncertain);
    expect(textOf(await gate.callTool(ALICE, 'pay', { to: 'shop' }, signal, meta))).toBe('pay ok');
    expect(textOf(await gate.callTool(ALICE, 'call_tool', { name: 'refund', arguments: { to: 'shop' } }, signal, { operationId: 'op-refund' }))).toBe('refund ok');
    expect(textOf(await gate.callTool(ALICE, 'refund', { to: 'shop' }, signal))).toBe('refund ok');
    expect(textOf(await gate.callTool(BOB, 'pay', { to: 'shop' }, signal, meta))).toBe('pay ok');
    const [first, second, named, unnamed, other] = seen;
    expect(first!.key).toMatch(/^mcpack-idk1-[A-Za-z0-9_-]{22}$/);
    expect(second!.key).toBe(first!.key);
    expect(named!.key).toMatch(/^mcpack-idk1-/);
    expect(named!.key).not.toBe(first!.key);
    // A call the agent sent without MCPack's operation ID has no key, and the context keeps its four keys.
    expect(unnamed!.key).toBeUndefined();
    expect(unnamed!.keys).toEqual(['principal', 'role', 'signal', 'toolName']);
    // Another principal's same operation ID is another operation with another key.
    expect(other!.key).not.toBe(first!.key);
    expect(JSON.stringify(first!.key)).not.toContain('op-pay-1');
    expect(applied.size).toBe(3);
    gate.destroy();
  });

  it('R1-B-13: a late success after an operator release is charged again and recorded as settlement.contradicted', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'], limits: { slow_job: { max_calls: 1 } } });
    f.upstream.hang();
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle }, { operationId: 'op-13' })))).toBe(QUOTA_TEXTS.uncertain);
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-13', operator: 'ops-1' })).toBe(true);
    expect((await planOf(f))[0]!.used.slow_job).toEqual({ calls: 0, measure: 0 });
    const daily = async (): Promise<number> => {
      for await (const [, entry] of f.memory.scan('rolling/')) return sumWindow(entry.value as never, f.now(), 86_400).calls;
      return -1;
    };
    expect(await daily()).toBe(0);
    f.upstream.release();
    await quiesce();
    expect((await opsOf(f))[0]!.status).toBe('completed');
    // The charge is back, even though it takes the plan to its limit again.
    expect((await planOf(f))[0]!.used.slow_job).toEqual({ calls: 1, measure: 1 });
    expect(await daily()).toBe(1);
    const late = (await evidenceOf(f)).filter((e) => e.rulesFired.includes('settlement.contradicted'));
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({ phase: 'completed', outcome: 'allow', rulesFired: ['quota.completed_late', 'settlement.contradicted'] });
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle })))).toBe(OVER);
  });
});


describe('review round 1 (R1-B): edges', () => {
  it('R1-B-4: a result that cannot be sealed is answered but not kept', async () => {
    const store = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({
      store, contentKey: () => ring, rulebook: undefined, policyHash: 'sha384:x', takeSeals: () => Promise.reject(new Error('no seals')),
    });
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(), isVisible: () => true, hooks: quotas.hooks,
      dispatch: async () => ({ content: [{ type: 'text', text: 'done' }] }) as CallToolResult,
    });
    const run = (decisionId: string) =>
      pipeline({ decisionId, principal: ALICE, role: undefined, tool: 't', args: {}, now: Date.now(), signal: new AbortController().signal, operationId: 'op-noseal' });
    expect(textOf(await run('dec_1'))).toBe('done');
    expect(textOf(await run('dec_2'))).toBe(`${QUOTA_TEXTS.notKept} (decision dec_2)`);
  });

  it('R1-B-13: a charge again skips a window whose record is gone and whose bucket has left the window', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.hang();
    await f.call(ALICE, 'slow_job', { job: 'j', plan_handle: handle }, { operationId: 'op-gone-window' });
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-gone-window', operator: 'ops-1' })).toBe(true);
    for await (const [key] of f.memory.scan('rolling/')) await f.memory.commit({ put: { [key]: null } });
    f.advance(2 * 86_400_000);
    f.upstream.release();
    await quiesce();
    expect((await opsOf(f))[0]!.status).toBe('completed');
    expect((await planOf(f))[0]!.used.slow_job.calls).toBe(1);
    let windows = 0;
    for await (const _ of f.memory.scan('rolling/')) windows += 1;
    expect(windows).toBe(0);
  });

  it('R1-B-3: a retry claim held at the write lock across the plan expiry is refused by notAfter; one whose plan moved checks again', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['retry_job'], expires_in_seconds: 60 });
    f.upstream.loseNext(2);
    await f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-late-claim' });
    await f.call(ALICE, 'retry_job', { job: 'b', plan_handle: handle }, { operationId: 'op-moved-plan' });
    // The plan expires while the claim waits at the lock.
    const paused = f.store.pauseNextCommit();
    const late = f.call(ALICE, 'retry_job', { job: 'a', plan_handle: handle }, { operationId: 'op-late-claim' });
    await paused.reached;
    const plan = (await planOf(f))[0]!;
    f.advance(plan.expiresAt - f.now());
    paused.go();
    expect((await late).rulesFired).toEqual(['plan.expired_at_commit']);
    // A fresh plan: it changes while the claim waits, so the claim checks it again and then runs.
    const g = fixture();
    g.upstream.dedupe = true;
    const h = await handleOf(g, ALICE, { goal: 'g', tools: ['retry_job'] });
    g.upstream.loseNext(1);
    await g.call(ALICE, 'retry_job', { job: 'b', plan_handle: h }, { operationId: 'op-moved-plan' });
    const held = g.store.pauseNextCommit();
    const retry = g.call(ALICE, 'retry_job', { job: 'b', plan_handle: h }, { operationId: 'op-moved-plan' });
    await held.reached;
    for await (const [key, entry] of g.memory.scan('plan/')) {
      await g.memory.commit({ expect: { [key]: entry.version }, put: { [key]: { ...(entry.value as PlanRecord), goal: 'moved' } } });
    }
    held.go();
    expect(textOf(await retry)).toBe('ran retry_job {"job":"b"}');
    expect(g.upstream.received).toHaveLength(2);
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

/** A tool name of the largest persisted size (`toolNameBytes`). */
const WIDE = `notify_${'a'.repeat(PERSISTED_LIMITS.toolNameBytes - 'notify_'.length)}`;
const MAX = Number.MAX_SAFE_INTEGER;
const WIDE_SCHEMA: StrictSchema = {
  type: 'object',
  properties: { to: { type: 'array', items: { type: 'string', maxLength: 16 } }, amount: { type: 'integer', minimum: 0 } },
  required: ['to', 'amount'],
};
/**
 * The largest operation record a rule can make (R1-C-10): a plan, a threshold
 * window per target, and every rolling cap allowed, each of its own width.
 */
const worstRulebook = (extra: { readonly handlerTimeoutMs?: number } = {}): Rulebook => ({
  version: 1,
  tools: {
    [WIDE]: {
      needsPlan: true,
      effect: 'notify',
      measure: { arg: '/amount', unit: 'units' },
      target: { arg: '/to', each: true, canonicalise: [], pattern: '^t-[0-9]{1,4}$' },
      // An 11-digit width that still leaves a 13-digit bucket start.
      hold: { approvalThreshold: MAX, windowSeconds: 99_999_999_999, approverRole: 'lead' },
      ...extra,
    },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { [WIDE]: { calls: 5, measure: MAX } }, maxExpiresInSeconds: 3600 } },
  rollingCaps: Array.from({ length: MAX_ROLLING_CAPS_PER_TOOL }, (_, j) => ({
    id: `cap-${j}`, tools: [WIDE], windowSeconds: 86_400 + j, calls: 1_000, measure: MAX,
  })),
});
const recipients = (n: number): string[] => Array.from({ length: n }, (_, i) => `t-${i}`);
const all = (n: number, value: number): number[] => Array.from({ length: n }, () => value);
const worstFixture = (extra?: { readonly handlerTimeoutMs?: number }): QuotaFixture =>
  quotaFixture({ schemas: { [WIDE]: WIDE_SCHEMA }, rulebook: worstRulebook(extra) });

describe('review round 1 (R1-C)', () => {
  it('R1-C-10: at MAX_TARGET_ELEMENTS the worst-case each call is reserved through the gate and its operation record fits; one more element is refused', async () => {
    // The longest key ID (32 characters) for every keyed digest in the record.
    const active = Object.freeze({ ...testRing().active, id: 'k'.repeat(32) });
    const ring = Object.freeze({ active, retired: Object.freeze([]), byId: (id: string) => (id === active.id ? active : undefined) });
    const ran: number[] = [];
    const inFlight: [string, OperationRecord][] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      {
        name: WIDE,
        inputSchema: WIDE_SCHEMA as BuildToolDefinition['inputSchema'],
        // The operation record is read while the call runs: settled, named by its decision ID, it is deleted (19-15).
        handler: async (args: Record<string, unknown>) => {
          ran.push((args.to as unknown[]).length);
          inFlight.push(...(await ops()));
          return 'sent';
        },
      },
    ]);
    const names = [WIDE];
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(worstRulebook(), { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.UTC(2026, 11, 7, 12) }) });
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names),
      serverInfo: { name: 'worst-case', version: '0.0.0' },
      schemas: new Map([[WIDE, WIDE_SCHEMA]]), rulebook: rb, policyHash: policyHash(rb), store, contentKey: () => ring, holdSweepMs: 0,
    });
    const signal = new AbortController().signal;
    const plan = JSON.parse(textOf(await gate.callTool(ALICE, 'declare_intent', { goal: 'notify', tools: [WIDE] }, signal))) as Record<string, string>;
    expect(plan.status).toBe('approved');
    const call = (n: number) => gate.callTool(ALICE, WIDE, { to: recipients(n), amount: MAX, plan_handle: plan.plan_handle }, signal);
    const ops = async (): Promise<[string, OperationRecord][]> => {
      const out: [string, OperationRecord][] = [];
      for await (const [key, entry] of store.scan('op/')) out.push([key, entry.value as OperationRecord]);
      return out;
    };

    expect(textOf(await call(MAX_TARGET_ELEMENTS))).toBe('sent');
    const [[opKey, op]] = inFlight as [[string, OperationRecord]];
    expect(Buffer.byteLength(JSON.stringify([opKey, op]), 'utf8')).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    // One window group for the targets and one per rolling cap; one charge per key, each key once.
    expect(op.charges.windows).toHaveLength(1 + MAX_ROLLING_CAPS_PER_TOOL);
    const charges = windowChargesOf(op.charges.windows);
    expect(charges).toHaveLength(MAX_TARGET_ELEMENTS + MAX_ROLLING_CAPS_PER_TOOL);
    expect(new Set(charges.map((c) => c.key)).size).toBe(charges.length);
    expect(charges.every((c) => c.key.includes(`:${active.id}:`) && c.measure === MAX && c.calls === 1)).toBe(true);
    // One more element is refused before anything is read or reserved.
    expect(plain(textOf(await call(MAX_TARGET_ELEMENTS + 1)))).toBe(GENERIC_REFUSAL_TEXT);
    expect(ran).toEqual([MAX_TARGET_ELEMENTS]);
    expect(await ops()).toHaveLength(0);
    gate.destroy();
  });

  it('R1-C-10: one element over the cap is a stage-5 refusal (target.too_many); at the cap the worst-case call is reserved at stage 9', async () => {
    const f = worstFixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: [WIDE] });
    const over = await f.call(ALICE, WIDE, { to: recipients(MAX_TARGET_ELEMENTS + 1), amount: MAX, plan_handle: handle });
    expect(over).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['target.too_many'] });
    expect(await f.call(ALICE, WIDE, { to: recipients(MAX_TARGET_ELEMENTS), amount: MAX, plan_handle: handle })).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('R1-C-10: the bound: the largest record any rule makes fits at MAX_TARGET_ELEMENTS and not one target more; the grouping is lossless', () => {
    const id = 'k'.repeat(32);
    const key = (prefix: string, i: number): string => `${prefix}hmac-sha384:${id}:${i.toString(16).padStart(96, 'f')}`;
    const tool = 't'.repeat(PERSISTED_LIMITS.toolNameBytes);
    const chargesFor = (targets: number): WindowCharge[] => [
      ...Array.from({ length: targets }, (_, i) => ({ key: key('usage/', i), start: MAX, windowSeconds: MAX, calls: 1, measure: MAX })),
      // Every rolling cap in a group of its own (its own width).
      ...Array.from({ length: MAX_ROLLING_CAPS_PER_TOOL }, (_, j) => ({ key: key('rolling/', j), start: MAX, windowSeconds: MAX - 1 - j, calls: 1, measure: MAX })),
    ];
    const size = (targets: number): number => {
      const op: OperationRecord = {
        v: 1, status: 'uncertain', tool, argHash: key('', 1_000_000) as KeyedDigest, decisionId: `dec_${'A'.repeat(22)}`, planId: `plan_${'A'.repeat(22)}`,
        policyHash: `sha384:${'A'.repeat(64)}`, attempt: MAX, notAfter: MAX, reservedAt: MAX, keepUntil: MAX,
        charges: { plan: { key: key('plan/', 2_000_000), tool, measure: MAX }, windows: groupWindowCharges(chargesFor(targets)) },
        result: null,
      };
      return Buffer.byteLength(JSON.stringify([key('op/', 3_000_000), op]), 'utf8');
    };
    expect(size(MAX_TARGET_ELEMENTS)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    expect(size(MAX_TARGET_ELEMENTS + 1)).toBeGreaterThan(PERSISTED_LIMITS.recordBytes);
    expect(MAX_TARGET_ELEMENTS).toBeGreaterThanOrEqual(128);
    // Lossless: the same charges come back, one per key, whatever the keys look like.
    const mixed: WindowCharge[] = [
      ...chargesFor(2),
      { key: 'plain-key', start: 1, windowSeconds: 60, calls: 1, measure: 0 },
      { key: key('usage/', 99), start: MAX, windowSeconds: MAX, calls: 1, measure: MAX },
    ];
    const groups = groupWindowCharges(mixed);
    expect(groups.map((g) => g.keys.length)).toEqual([3, ...all(MAX_ROLLING_CAPS_PER_TOOL, 1), 1]);
    const byKey = (list: WindowCharge[]): WindowCharge[] => [...list].sort((a, b) => a.key.localeCompare(b.key));
    expect(byKey(windowChargesOf(groups))).toEqual(byKey(mixed));
  });

  it('R1-C-10: an operator release takes back every window of a many-target operation, and a late success charges them all again', async () => {
    const f = worstFixture({ handlerTimeoutMs: 5 });
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: [WIDE] });
    const measures = async (prefix: string): Promise<number[]> => {
      const out: number[] = [];
      for await (const [, entry] of f.memory.scan(prefix)) {
        const window = entry.value as WindowRecord;
        out.push(sumWindow(window, f.now(), window.windowSeconds!).measure);
      }
      return out;
    };
    f.upstream.hang();
    const uncertain = await f.call(ALICE, WIDE, { to: recipients(MAX_TARGET_ELEMENTS), amount: 7, plan_handle: handle }, { operationId: 'op-many' });
    expect(plain(textOf(uncertain))).toBe(QUOTA_TEXTS.uncertain);
    expect(await measures('usage/')).toEqual(all(MAX_TARGET_ELEMENTS, 7));
    expect(await measures('rolling/')).toEqual(all(MAX_ROLLING_CAPS_PER_TOOL, 7));
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-many', operator: 'ops-1' })).toBe(true);
    expect(await measures('usage/')).toEqual(all(MAX_TARGET_ELEMENTS, 0));
    expect(await measures('rolling/')).toEqual(all(MAX_ROLLING_CAPS_PER_TOOL, 0));
    expect((await planOf(f))[0]!.used[WIDE]).toEqual({ calls: 0, measure: 0 });
    f.upstream.release();
    await quiesce();
    expect((await opsOf(f))[0]!.status).toBe('completed');
    expect(await measures('usage/')).toEqual(all(MAX_TARGET_ELEMENTS, 7));
    expect(await measures('rolling/')).toEqual(all(MAX_ROLLING_CAPS_PER_TOOL, 7));
    expect((await planOf(f))[0]!.used[WIDE]).toEqual({ calls: 1, measure: 7 });
  });
});

// ─── P1-1: the per-person reservation queue (D-18-46) ───────────────────────────

const NOTE_SCHEMA: StrictSchema = {
  type: 'object',
  properties: { amount: { type: 'integer', minimum: 0 }, currency: { type: 'string', maxLength: 16 }, note: { type: 'string', maxLength: 64 } },
  required: ['amount', 'currency'],
};
/** The latency workload's rule (18-19): a plan, a measure, a target, a threshold window, a denyIf and a rolling cap. */
const queueRulebook = (): Rulebook => ({
  version: 1,
  tools: {
    record_note: {
      needsPlan: true,
      effect: 'record payment note',
      measure: { arg: '/amount', unit: 'cents' },
      target: { arg: '/currency', canonicalise: ['trim', 'casefold'], pattern: '^[a-z]{3}$' },
      hold: { approvalThreshold: 1_000_000_000, windowSeconds: 3600, approverRole: 'lead' },
      denyIf: [{ id: 'negative-amount', arg: '/amount', op: 'lt', value: 0 }],
      sideEffects: 'once',
    },
    held_note: { needsPlan: false, effect: 'note', hold: { approvalThreshold: 0, windowSeconds: 3600, approverRole: 'lead' } },
    free: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { record_note: { calls: 1000, measure: 1_000_000 } }, maxExpiresInSeconds: 3600 } },
  rollingCaps: [{ id: 'notes.hourly', tools: ['record_note'], windowSeconds: 3600, calls: 1000 }],
});
const QUEUE_SCHEMAS: Record<string, StrictSchema> = {
  record_note: NOTE_SCHEMA,
  held_note: { type: 'object', properties: { note: { type: 'string' } } },
  free: { type: 'object', properties: { q: { type: 'string' } } },
};
const noteArgs = (i: number, handle: string): Record<string, unknown> => ({ amount: i, currency: 'usd', note: `n${i}`, plan_handle: handle });

/** Calls in each window record under `prefix`. */
async function windowCalls(store: StateStore, prefix: string, now: number): Promise<number[]> {
  const out: number[] = [];
  for await (const [, entry] of store.scan(prefix)) {
    const window = entry.value as WindowRecord;
    out.push(sumWindow(window, now, window.windowSeconds!).calls);
  }
  return out;
}

/** The fixture's plan store, quotas and upstream, behind a pipeline with a queue the test watches. */
function queueFixture(hooks: PipelineHooks = {}, plans?: (f: QuotaFixture) => PlanLookup): {
  readonly f: QuotaFixture;
  readonly queue: ReservationQueue;
  call(principal: typeof ALICE, tool: string, args: unknown): Promise<PipelineOutcome>;
} {
  const f = quotaFixture({ schemas: QUEUE_SCHEMAS, rulebook: queueRulebook() });
  const queue = createReservationQueue();
  const pipeline = createPipeline({
    mode: 'enforce',
    schemas: new Map(Object.entries(QUEUE_SCHEMAS)),
    isVisible: () => true,
    rulebook: f.rulebook,
    policyHash: policyHash(f.rulebook),
    plans: plans?.(f) ?? f.plans,
    hooks: { ...f.quotas.hooks, ...hooks },
    dispatch: (call, signal) => f.upstream.dispatch(call, signal),
    queue,
  });
  const signal = new AbortController().signal;
  return {
    f,
    queue,
    call: (principal, tool, args) =>
      pipeline({ decisionId: newDecisionId(), principal, role: 'agent', tool, args, now: f.now(), signal }),
  };
}

/**
 * The default gate (its own plan store, quotas, holds and pipeline) with the
 * workload's rule, over a memory store that counts lost compare-and-sets.
 */
function queueGate(opts: { readonly contentKey?: LoadedKeyRing; readonly principalKey?: LoadedKeyRing; readonly sessions?: boolean; readonly wrap?: (memory: MemoryStateStore) => StateStore } = {}): {
  readonly store: StateStore;
  readonly effects: string[];
  conflicts(): number;
  declare(maxCalls: number): Promise<string>;
  call(args: Record<string, unknown>): Promise<CallToolResult>;
  plans(): Promise<PlanRecord[]>;
  destroy(): void;
} {
  const names = Object.keys(QUEUE_SCHEMAS);
  const effects: string[] = [];
  const { backend, toolDefinitions } = createBuildBackend(
    names.map((name) => ({
      name,
      inputSchema: QUEUE_SCHEMAS[name] as BuildToolDefinition['inputSchema'],
      handler: async (args: Record<string, unknown>) => {
        effects.push(JSON.stringify(args));
        return 'noted';
      },
    })),
  );
  const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(queueRulebook(), { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  const memory = createMemoryStateStore();
  const inner = opts.wrap?.(memory) ?? memory;
  let conflicts = 0;
  const store: StateStore = {
    ...inner,
    commit: async (batch, commitOpts) => {
      const result = await inner.commit(batch, commitOpts);
      if (!result.ok) conflicts += 1;
      return result;
    },
  };
  const gate = createGate({
    mode: 'enforce',
    engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names),
    serverInfo: { name: 'queue-test', version: '0.0.0' },
    schemas: new Map(Object.entries(QUEUE_SCHEMAS)), rulebook: rb, policyHash: policyHash(rb), store, holdSweepMs: 0,
    ...(opts.contentKey === undefined ? {} : { contentKey: () => opts.contentKey! }),
    ...(opts.principalKey === undefined ? {} : { principalKey: () => opts.principalKey! }),
    ...(opts.sessions === true ? { sessions: { log: () => undefined } } : {}),
  });
  const signal = new AbortController().signal;
  return {
    store,
    effects,
    conflicts: () => conflicts,
    declare: async (maxCalls) => {
      const reply = await gate.callTool(
        ALICE, 'declare_intent',
        { goal: 'notes', tools: ['record_note'], limits: { record_note: { max_calls: maxCalls } }, targets: { record_note: ['usd'] } },
        signal,
      );
      return (JSON.parse(textOf(reply)) as { plan_handle: string }).plan_handle;
    },
    call: (args) => gate.callTool(ALICE, 'record_note', args, signal),
    plans: async () => {
      const out: PlanRecord[] = [];
      for await (const [, entry] of store.scan('plan/')) out.push(entry.value as PlanRecord);
      return out;
    },
    destroy: () => gate.destroy(),
  };
}

describe('P1-1: the per-person reservation queue (D-18-46)', () => {
  it('regression: 32 concurrent plan-gated calls by one person on one plan all run, none refused, none losing a compare-and-set; the usage is counted exactly 32 times', async () => {
    const g = queueGate();
    const handle = await g.declare(32);
    const results = await Promise.all(Array.from({ length: 32 }, (_, i) => g.call(noteArgs(i, handle))));
    expect(results.filter((r) => r.isError === true).map((r) => textOf(r))).toEqual([]);
    expect(g.effects).toHaveLength(32);
    // Without turns the k-th caller needed k attempts: 496 lost compare-and-sets.
    expect(g.conflicts()).toBe(0);
    expect((await g.plans())[0]!.used.record_note).toEqual({ calls: 32, measure: (31 * 32) / 2 });
    expect(await windowCalls(g.store, 'usage/', Date.now())).toEqual([32]);
    expect(await windowCalls(g.store, 'rolling/', Date.now())).toEqual([32]);
    g.destroy();
  });

  it('regression: more concurrent calls by one person than MAX_RESERVE_ATTEMPTS all run; none is refused for contention', async () => {
    const g = queueGate();
    const count = MAX_RESERVE_ATTEMPTS + 32;
    const handle = await g.declare(count);
    // Without turns every caller past attempt 64 got the generic refusal (quota.contention).
    const results = await Promise.all(Array.from({ length: count }, (_, i) => g.call(noteArgs(i, handle))));
    expect(results.filter((r) => r.isError === true)).toHaveLength(0);
    expect((await g.plans())[0]!.used.record_note!.calls).toBe(count);
    expect(g.conflicts()).toBe(0);
    g.destroy();
  });

  it('past MAX_QUEUED_PER_PERSON waiting calls, the next gets the generic refusal; other people and calls with nothing shared never wait', async () => {
    const { f, queue, call } = queueFixture();
    const handle = await handleOf(f, ALICE, { goal: 'notes', tools: ['record_note'], limits: { record_note: { max_calls: 300 } } });
    const bobHandle = await handleOf(f, BOB, { goal: 'notes', tools: ['record_note'] });
    // ALICE's first call holds her turn at its reservation commit.
    const paused = f.store.pauseNextCommit();
    const first = call(ALICE, 'record_note', noteArgs(0, handle));
    await paused.reached;
    expect(queue.size).toBe(1);
    const waiting = Array.from({ length: MAX_QUEUED_PER_PERSON }, (_, i) => call(ALICE, 'record_note', noteArgs(i + 1, handle)));
    const full = await call(ALICE, 'record_note', noteArgs(999, handle));
    expect(full).toMatchObject({ stage: 6, outcome: 'deny', rulesFired: ['quota.queue_full'] });
    expect(plain(textOf(full))).toBe(GENERIC_REFUSAL_TEXT);
    // Another person, and a tool with nothing shared to reserve against, run meanwhile.
    expect((await call(BOB, 'record_note', noteArgs(1, bobHandle))).outcome).toBe('allow');
    expect((await call(ALICE, 'free', { q: 'x' })).outcome).toBe('allow');
    expect(f.upstream.effects.map((e) => e.tool)).toEqual(['record_note', 'free']);
    paused.go();
    const outcomes = await Promise.all([first, ...waiting]);
    expect(outcomes.filter((o) => o.outcome !== 'allow')).toEqual([]);
    expect(queue.size).toBe(0);
    const used = (await planOf(f)).map((p) => p.used.record_note!.calls).sort((a, b) => a - b);
    expect(used).toEqual([1, MAX_QUEUED_PER_PERSON + 1]);
  });

  it("a slow tool's run, a hold, a refusal and a thrown error never hold the turn; the queue empties", async () => {
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const { f, queue, call } = queueFixture(
      {
        // A hold admission that takes its time: stage 8 runs after the turn.
        admitHold: async () => {
          await admitted;
          return { content: [{ type: 'text', text: HELD_TEXT }] };
        },
      },
      (fixture) => ({
        check: async (q) => {
          if (q.handle === 'pln_throws') throw new Error('lookup broke');
          return fixture.plans.check(q);
        },
      }),
    );
    const handle = await handleOf(f, ALICE, { goal: 'notes', tools: ['record_note'], limits: { record_note: { max_calls: 3 } } });

    // A run that hangs: the same person's next call is reserved and dispatched meanwhile.
    f.upstream.hang();
    const slow = call(ALICE, 'record_note', noteArgs(1, handle));
    while (f.upstream.received.length < 1) await Promise.resolve();
    expect(queue.size).toBe(0);
    const next = call(ALICE, 'record_note', noteArgs(2, handle));
    while (f.upstream.received.length < 2) await Promise.resolve();
    expect((await planOf(f))[0]!.used.record_note).toEqual({ calls: 2, measure: 3 });

    // A held call waits for its admission outside the turn.
    const holding = call(ALICE, 'held_note', { note: 'n' });
    while (queue.size > 0 || f.upstream.received.length < 2) await Promise.resolve();
    const third = call(ALICE, 'record_note', noteArgs(3, handle));
    while (f.upstream.received.length < 3) await Promise.resolve();

    // A refusal (over the plan's limits) and a thrown error end the turn.
    expect(plain(textOf(await call(ALICE, 'record_note', noteArgs(4, handle))))).toBe(OVER);
    expect(queue.size).toBe(0);
    await expect(call(ALICE, 'record_note', noteArgs(5, 'pln_throws'))).rejects.toThrow('lookup broke');
    expect(queue.size).toBe(0);

    f.upstream.release();
    admit();
    expect((await Promise.all([slow, next, third])).map((o) => o.outcome)).toEqual(['allow', 'allow', 'allow']);
    expect(await holding).toMatchObject({ stage: 8, outcome: 'hold' });
    expect(queue.size).toBe(0);
  });

  it('the queue: turns in arrival order, a free turn at once, the person forgotten once every call has left', async () => {
    const queue = createReservationQueue();
    const order: string[] = [];
    expect(queue.enter('p')).toBe(true);
    expect(queue.enter('q')).toBe(true);
    const second = queue.enter('p') as Promise<void>;
    const third = queue.enter('p') as Promise<void>;
    void second.then(() => order.push('second'));
    void third.then(() => order.push('third'));
    expect(queue.size).toBe(2);
    queue.leave('q');
    queue.leave('p');
    await second;
    expect(order).toEqual(['second']);
    queue.leave('p');
    await third;
    expect(order).toEqual(['second', 'third']);
    queue.leave('p');
    expect(queue.size).toBe(0);
    // A leave without a turn changes nothing.
    queue.leave('nobody');
    expect(queue.size).toBe(0);
  });
});

// ─── P1-3: keyed digests once per call ──────────────────────────────────────────

/** A content key ring that counts its HMACs: a keyed digest reads the active key once. */
function countingRing(id = 'count'): { readonly ring: LoadedKeyRing; hmacs(): number } {
  const base = testRing();
  let reads = 0;
  const active = Object.freeze({
    id,
    checkValue: base.active.checkValue,
    get key(): Uint8Array {
      reads += 1;
      return base.active.key;
    },
  });
  const ring: LoadedKeyRing = Object.freeze({ active, retired: Object.freeze([]), byId: (k: string) => (k === id ? active : undefined) });
  return { ring, hmacs: () => reads };
}

describe('P1-3: keyed digests once per call', () => {
  it.each([false, true])('a plan-gated call computes each keyed digest once (6; was 10), the plan key again on every call; sessions: %s', async (sessions) => {
    const { ring, hmacs } = countingRing();
    const person = countingRing('person');
    const g = queueGate({ contentKey: ring, principalKey: person.ring, sessions });
    const handle = await g.declare(10);
    for (let i = 1; i <= 3; i += 1) {
      const before = hmacs();
      const named = person.hmacs();
      expect((await g.call(noteArgs(i, handle))).isError).toBeFalsy();
      // Plan key, usage window, target, rolling cap, call arguments, operation. The principal's
      // digest is kept since declare_intent; the plan key is never kept across calls.
      expect(hmacs() - before).toBe(6);
      // The session's name, under the other ring: stage 7 and stage 9 both need it.
      expect(person.hmacs() - named).toBe(sessions ? 1 : 0);
    }
    g.destroy();
  });

  it('principal digests are kept across calls by key check value, key ID and quota key, bounded and least recently used first out', () => {
    const { ring, hmacs } = countingRing('kept');
    const principal = (n: number) => testPrincipal({ subject: `person-${n}` });
    const first = principalDigest(ring, principal(0));
    expect(hmacs()).toBe(1);
    expect(principalDigest(ring, principal(0))).toBe(first);
    expect(hmacs()).toBe(1);
    // Another key under the same ID, and the same key under another ID, are other entries.
    const other = countingRing('kept');
    expect(principalDigest(other.ring, principal(0))).not.toBe(first);
    expect(other.hmacs()).toBe(1);
    const renamed: LoadedKeyRing = Object.freeze({ ...ring, active: Object.freeze({ id: 'renamed', key: testRing().active.key, checkValue: ring.active.checkValue }) });
    expect(principalDigest(renamed, principal(0))).toMatch(/^hmac-sha384:renamed:/);
    // Bounded: filling the cache drops the least recently used entry, not one just used.
    const filled = hmacs();
    for (let n = 1; n <= PRINCIPAL_DIGESTS_KEPT; n += 1) {
      principalDigest(ring, principal(n));
      if (n === PRINCIPAL_DIGESTS_KEPT / 2) principalDigest(ring, principal(0));
    }
    expect(hmacs() - filled).toBe(PRINCIPAL_DIGESTS_KEPT);
    const touched = hmacs();
    expect(principalDigest(ring, principal(0))).toBe(first);
    expect(hmacs()).toBe(touched);
    expect(principalDigest(ring, principal(1))).toMatch(/^hmac-sha384:kept:/);
    expect(hmacs()).toBe(touched + 1);
  });

  it('the call memo makes each value once per ring, however often the rings take turns; without a memo every use makes it', () => {
    const memo = new CallMemo();
    const a = testRing();
    const b = testRing();
    let made = 0;
    const make = (): number => (made += 1);
    expect(memo.once(a, 'x', make)).toBe(1);
    expect(memo.once(a, 'x', make)).toBe(1);
    expect(memo.once(a, 'y', make)).toBe(2);
    expect(memo.once(b, 'x', make)).toBe(3);
    expect(memo.once(a, 'x', make)).toBe(1);
    expect(memo.once(b, 'x', make)).toBe(3);
    expect(onceFor(undefined, a, 'x', make)).toBe(4);
    expect(onceFor(undefined, a, 'x', make)).toBe(5);
    expect(onceFor(memo, a, 'x', make)).toBe(1);
  });
});

// ─── P1-7: built once per call, not once per attempt ────────────────────────────

describe('P1-7: the argument hash, operation key and authorized record once per call', () => {
  it.each([false, true])('a reservation that another writer makes conflict three times still computes 6 digests and builds one authorized record; sessions: %s', async (sessions) => {
    const { ring, hmacs } = countingRing();
    const attempts: { opKeys: string[]; authorized: unknown }[] = [];
    let interfere = 3;
    // Another writer bumps the rolling-cap record just before each of the first three reservation commits.
    const wrap = (memory: MemoryStateStore): StateStore => ({
      ...memory,
      commit: async (batch, commitOpts) => {
        const keys = Object.keys(batch.put);
        const opKeys = keys.filter((k) => k.startsWith('op/'));
        const rolling = keys.find((k) => k.startsWith('rolling/'));
        if (rolling !== undefined && opKeys.length > 0) {
          attempts.push({ opKeys, authorized: batch.put[keys.find((k) => k.endsWith('/authorized'))!] });
          if (interfere > 0) {
            interfere -= 1;
            const current = await memory.get(rolling);
            expect((await memory.commit({ put: { [rolling]: current?.value ?? EMPTY_WINDOW } })).ok).toBe(true);
          }
        }
        return memory.commit(batch, commitOpts);
      },
    });
    const g = queueGate({ contentKey: ring, wrap, sessions });
    const handle = await g.declare(10);
    const before = hmacs();
    expect((await g.call(noteArgs(1, handle))).isError).toBeFalsy();
    expect(attempts).toHaveLength(4);
    expect(g.conflicts()).toBe(3);
    // Every attempt committed the same operation key and the very same authorized record.
    expect(new Set(attempts.flatMap((a) => a.opKeys)).size).toBe(1);
    expect(attempts.every((a) => a.authorized === attempts[0]!.authorized)).toBe(true);
    expect(attempts[0]!.authorized).toMatchObject({ phase: 'authorized', rulesFired: ['quota.reserved'] });
    // As many keyed digests as a call that never conflicted (was 6 plus 2 per extra attempt).
    expect(hmacs() - before).toBe(6);
    expect(g.effects).toHaveLength(1);
    expect((await g.plans())[0]!.used.record_note!.calls).toBe(1);
    g.destroy();
  });
});

// ─── P1-9: the timed dispatch ───────────────────────────────────────────────────

describe('P1-9: the timed dispatch: one timer, no extra promise', () => {
  const TIMED: Rulebook = {
    version: 1,
    tools: { timed_job: { needsPlan: false, effect: 'run job', handlerTimeoutMs: 4321 } },
    planApproverRole: 'lead',
    planCaps: {},
  };
  const timedSchemas = { timed_job: { type: 'object', properties: { job: { type: 'string' } } } } as Record<string, StrictSchema>;

  it("sets one timer of the tool's handler timeout and clears it with the answer; the request's abort listener goes too", async () => {
    const f = quotaFixture({ schemas: timedSchemas, rulebook: TIMED });
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const controller = new AbortController();
      const pipeline = createPipeline({
        mode: 'enforce',
        schemas: new Map(Object.entries(timedSchemas)), isVisible: () => true, rulebook: f.rulebook, policyHash: policyHash(f.rulebook),
        hooks: f.quotas.hooks, dispatch: (call, signal) => f.upstream.dispatch(call, signal),
      });
      const outcome = await pipeline({
        decisionId: newDecisionId(), principal: ALICE, role: 'agent', tool: 'timed_job', args: { job: 'j' }, now: f.now(), signal: controller.signal,
      });
      expect(outcome.outcome).toBe('allow');
      const timers = set.mock.calls.map((args, k) => [args[1], set.mock.results[k]!.value] as const).filter(([ms]) => ms === 4321);
      expect(timers).toHaveLength(1);
      expect(clear.mock.calls.some(([handle]) => handle === timers[0]![1])).toBe(true);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      // Without a handler timeout (a tool without a rulebook entry, under an operation ID) there is no timer at all.
      set.mockClear();
      const store = createMemoryStateStore();
      const ring = testRing();
      const quotas = createQuotas({ store, contentKey: () => ring, rulebook: undefined, policyHash: 'sha384:x' });
      const bare = createPipeline({ mode: 'enforce', schemas: new Map(), isVisible: () => true, hooks: quotas.hooks, dispatch: async () => ({ content: [] }) });
      await bare({ decisionId: newDecisionId(), principal: ALICE, role: undefined, tool: 't', args: {}, now: Date.now(), signal: controller.signal, operationId: 'op-untimed' });
      expect(set).not.toHaveBeenCalled();
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  it('a dispatch that throws at once rejects the call, and no timeout settles the operation after it', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(Object.entries(SCHEMAS)), isVisible: () => true, rulebook: f.rulebook, policyHash: policyHash(f.rulebook),
      plans: f.plans, hooks: f.quotas.hooks,
      dispatch: () => {
        throw new Error('dispatch broke');
      },
    });
    await expect(
      pipeline({ decisionId: newDecisionId(), principal: ALICE, role: 'agent', tool: 'slow_job', args: { job: 'j', plan_handle: handle }, now: f.now(), signal: new AbortController().signal }),
    ).rejects.toThrow('dispatch broke');
    // Past the tool's 5 ms handler timeout, the operation is still as reserved: nothing settled it as a timeout.
    await new Promise((done) => setTimeout(done, 30));
    expect((await opsOf(f)).map((op) => op.status)).toEqual(['reserved']);
    expect((await evidenceOf(f)).map((e) => e.phase).filter((phase) => phase !== 'plan')).toEqual(['authorized']);
  });

  it('an error after the timeout changes nothing: the operation stays uncertain', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    let fail!: (error: Error) => void;
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(Object.entries(SCHEMAS)), isVisible: () => true, rulebook: f.rulebook, policyHash: policyHash(f.rulebook),
      plans: f.plans, hooks: f.quotas.hooks,
      dispatch: () => new Promise<CallToolResult>((_resolve, reject) => (fail = reject)),
    });
    const outcome = await pipeline({
      decisionId: newDecisionId(), principal: ALICE, role: 'agent', tool: 'slow_job', args: { job: 'j', plan_handle: handle }, now: f.now(), signal: new AbortController().signal,
    });
    expect(plain(textOf(outcome))).toBe(QUOTA_TEXTS.uncertain);
    await settledTo(f, 'uncertain');
    fail(new Error('too late'));
    await quiesce();
    expect((await opsOf(f)).map((op) => op.status)).toEqual(['uncertain']);
  });
});


// ─── 19-15: operation records deleted when they settle (CTO decision 1) ──────

describe('19-15: operation records named by their decision ID are deleted when they settle', () => {
  it('19-15: completed and failed (an error result, a timeout, a throw, a late result) leave no record, their evidence written; in flight, uncertain, released and MCPack-named records stay', async () => {
    const f = fixture();
    const statuses = async () => (await opsOf(f)).map((op) => op.status).sort();
    // Completed.
    expect((await f.call(ALICE, 'notify_team', { message: 'a' })).outcome).toBe('allow');
    expect(await opsOf(f)).toEqual([]);
    // Failed, read_report being sideEffects 'none': an error result, a timeout and a throw.
    f.upstream.failNext(1);
    expect(textOf(await f.call(ALICE, 'read_report', { id: 'x' }))).toBe('error read_report');
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'read_report', { id: 'y' })))).toBe(QUOTA_TEXTS.failed);
    f.upstream.throwNext(1);
    expect(plain(textOf(await f.call(ALICE, 'read_report', { id: 'z' })))).toBe(QUOTA_TEXTS.failed);
    expect(await opsOf(f)).toEqual([]);
    // The settlements' evidence is written all the same (in the batch that deleted the record).
    const settledEvidence = (await evidenceOf(f)).filter((e) => e.rulesFired.some((r) => r.startsWith('quota.completed') || r.startsWith('quota.failed')));
    expect(settledEvidence.length).toBeGreaterThanOrEqual(4);
    // In flight: the record exists until it settles.
    f.upstream.hang();
    const running = f.call(ALICE, 'notify_team', { message: 'b' });
    while (f.upstream.received.length < 5) await Promise.resolve();
    expect((await opsOf(f)).map((op) => op.status)).toEqual(['reserved']);
    f.upstream.release();
    expect((await running).outcome).toBe('allow');
    expect(await opsOf(f)).toEqual([]);
    // Uncertain (no reply from a tool with effects): kept for the operator; a late result then completes and deletes it.
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.hang();
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'late', plan_handle: handle })))).toBe(QUOTA_TEXTS.uncertain);
    expect(await statuses()).toEqual(['uncertain']);
    f.upstream.release();
    await quiesce();
    expect(await opsOf(f)).toEqual([]);
    expect((await evidenceOf(f)).some((e) => e.rulesFired.includes('quota.completed_late'))).toBe(true);
    // Released by an operator: kept for its retention.
    f.upstream.loseNext(1);
    expect(plain(textOf(await f.call(ALICE, 'slow_job', { job: 'lost', plan_handle: handle })))).toBe(QUOTA_TEXTS.uncertain);
    const [uncertain] = await opsOf(f);
    expect(await f.quotas.release({ principal: ALICE, operationId: uncertain!.decisionId, operator: 'ops-1' })).toBe(true);
    // MCPack-named (an operation ID set): kept for its retention, with its result.
    expect((await f.call(ALICE, 'notify_team', { message: 'c' }, { operationId: 'op-named' })).outcome).toBe('allow');
    expect(await statuses()).toEqual(['completed', 'released']);
  });
});

// ─── 21A-05: toolError by origin on the reserved paths (contracts draft §5.4) ───

describe('21A-05: toolError on the reserved settlement and a direct call\'s late completion', () => {
  const completedOf = async (f: QuotaFixture, tool: string): Promise<CallerEvidenceRecord[]> =>
    (await evidenceOf(f)).filter((e) => e.tool === tool && e.phase === 'completed');

  it('a tool\'s own error answer sets it: allow for a tool with side effects, deny (quota.failed) for sideEffects none', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'job', tools: ['slow_job'] });
    f.upstream.failNext(1);
    await f.call(ALICE, 'slow_job', { job: 'x', plan_handle: handle });
    f.upstream.failNext(1);
    await f.call(ALICE, 'read_report', { id: 'a' });
    expect(await completedOf(f, 'slow_job')).toEqual([expect.objectContaining({ outcome: 'allow', rulesFired: ['quota.completed'], toolError: true })]);
    expect(await completedOf(f, 'read_report')).toEqual([expect.objectContaining({ outcome: 'deny', rulesFired: ['quota.failed'], toolError: true })]);
  });

  it('a success, a throw MCPack saw no answer for, and a timeout never set it; an uncertain record never carries it', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'job', tools: ['slow_job'] });
    await f.call(ALICE, 'slow_job', { job: 'ok', plan_handle: handle });
    f.upstream.throwNext(1);
    await f.call(ALICE, 'slow_job', { job: 'threw', plan_handle: handle });
    f.upstream.throwNext(1);
    await f.call(ALICE, 'read_report', { id: 'b' });
    f.upstream.loseNext(1);
    await f.call(ALICE, 'read_report', { id: 'c' });
    const all = await evidenceOf(f);
    expect(all.filter((e) => 'toolError' in e)).toEqual([]);
    expect(all.some((e) => e.phase === 'uncertain')).toBe(true);
    expect(all.filter((e) => e.phase === 'completed').map((e) => e.rulesFired[0]).sort()).toEqual(['quota.completed', 'quota.failed_error', 'quota.failed_timeout']);
  });

  it('a late result that is an error sets it on quota.completed_late', async () => {
    const f = fixture();
    const handle = await handleOf(f, ALICE, { goal: 'g', tools: ['slow_job'] });
    f.upstream.hang();
    const running = f.call(ALICE, 'slow_job', { job: 'race', plan_handle: handle }, { operationId: 'op-race' });
    while (f.upstream.received.length === 0) await Promise.resolve();
    const paused = f.store.pauseNextCommit();
    await paused.reached;
    f.upstream.failNext(1);
    f.upstream.release();
    await quiesce();
    paused.go();
    await running;
    await quiesce();
    expect((await completedOf(f, 'slow_job')).filter((e) => e.rulesFired.includes('quota.completed_late'))).toEqual([
      expect.objectContaining({ outcome: 'allow', toolError: true }),
    ]);
  });
});
