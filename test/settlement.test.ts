/**
 * Settlements that meet are all made (21B PR 5a; contracts draft 3.4, HU-O9):
 * calls that share a plan and a window and fail at the same instant all get
 * their usage back, each with its own final record.
 *
 * A real gate over the journal's file store and a stdio upstream that never
 * answers `issue_refund`; killing it fails every call in flight at once. Where
 * a test needs the tool's answer, a backend in this process gives it. Two
 * copies here share one journal and its locks in one process; in processes of
 * their own: `test/multi-copy/settlement.multi.ts`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import { createQuotas, createTurns } from '../src/pipeline/reserve.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import type { ToolDefinition } from '../src/types.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, CommitOptions, CommitResult } from '../src/state/store.js';
import { textOf } from './support/counting-upstream.js';
import { key, lockTable, person, ring } from './support/journal-gate.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
const TOOL = 'issue_refund';
const ALICE = person('person-a');
const BOB = person('person-b');
/** Calls that fail together (HU-O9). */
const CALLS = 128;
const TEST_TIMEOUT = 60_000;

const SCHEMA: StrictSchema = {
  type: 'object',
  properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } },
  required: ['invoice_id', 'amount'],
};

/** Refunds under one plan, one rolling cap and one cumulative window, held from 100; a failed one had no effect. */
const rulebook = (rule: object): Rulebook => ({
  version: 1,
  planApproverRole: 'finance',
  planCaps: { '*': { tools: { [TOOL]: { calls: 1_000, measure: 1_000_000 } }, maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'refunds-day', tools: [TOOL], windowSeconds: 86_400, calls: 1_000 }],
  admission: { openPlans: 50, pendingHolds: 50, perMinute: 10_000, burst: 10_000, deploymentWide: 10_000 },
  tools: {
    [TOOL]: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'cents' },
      hold: { approvalThreshold: 900_000, when: [{ id: 'refund.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' },
      sideEffects: 'none',
      handlerTimeoutMs: 60_000,
      ...rule,
    },
  },
}) as unknown as Rulebook;

/** The same tool with side effects: no answer in 50 ms leaves a call uncertain. */
const ONCE = { sideEffects: 'once', handlerTimeoutMs: 50, deadLetter: { role: 'ops', overrideRole: 'finance' } };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const keys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };

/** Where copies of one deployment keep their journal, and the locks they share. */
function home(): { readonly dir: string; readonly locks: ReturnType<typeof lockTable> } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-settle-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, locks: lockTable() };
}

interface CopyOptions {
  /** What each of its flushes takes on top. */
  readonly fsyncMs?: number;
  /** Changes to the tool's rule. */
  readonly rule?: object;
  /** What the tool answers, in this process; without it, a stdio upstream that never does. */
  readonly answer?: () => Promise<CallToolResult>;
}

/** One copy: a gate over the journal in `at`, and its own upstream. */
async function startCopy(at = home(), options: CopyOptions = {}) {
  const log = join(at.dir, `upstream-${randomBytes(4).toString('hex')}.log`);
  const { answer } = options;
  const upstream =
    answer === undefined
      ? await createProxyBackend(readUpstreams([{ id: 'payments', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, `--hang=${TOOL}`] }]))
      : { backend: { call: () => answer() }, toolDefinitions: [{ name: TOOL, description: 'Refund an invoice', inputSchema: SCHEMA }] as unknown as readonly ToolDefinition[] };
  cleanups.push(() => ('transport' in upstream ? upstream.backend.close?.() : undefined));
  const roles = snapshotRoleConfig({ agent: { tools: [TOOL] }, finance: { tools: [] }, ops: { tools: [] } }, [TOOL], { mode: 'enforce', allowAll: false });
  const definitions = upstream.toolDefinitions.filter((tool) => tool.name === TOOL);
  const rb = normaliseRulebook(rulebook(options.rule ?? {}), { tools: definitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const fsync = async (fd: number): Promise<void> => {
    if (options.fsyncMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.fsyncMs));
    return nodeRawFs.fsync(fd);
  };
  const fileOps = createFileOps({ ...nodeRawFs, fsync });
  // `cut`: this copy can't take the journal's write lock, so what it queues waits.
  const lock = { cut: false };
  const locks = at.locks.provider();
  const store = createFileStateStore({
    dir: await prepareJournalDir(join(at.dir, 'journal'), { fileOps }),
    fileOps,
    locks: { ...locks, tryExclusive: (name) => !(lock.cut && name === 'write') && locks.tryExclusive(name) },
    clock: createGateClock(),
    setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: policyHash(rb),
  });
  await store.open();
  const engine = new MCPackEngine(definitions, { roles });
  const gate = createGate({
    engine,
    roles,
    roleOf: (p) => (p.subject === 'person-a' ? 'agent' : 'finance'),
    backend: upstream.backend,
    toolNames: new Set([TOOL]),
    serverInfo: { name: 'settlement-test', version: '0.0.0' },
    schemas: new Map([[TOOL, SCHEMA]]),
    rulebook: rb,
    policyHash: policyHash(rb),
    store,
    contentKey: () => keys.content,
    principalKey: () => keys.principal,
    requestKey: () => keys.request,
    holdSweepMs: 0,
  });
  cleanups.push(async () => {
    gate.destroy();
    engine.destroy();
    await store.close();
  });
  const signal = new AbortController().signal;
  const call = async (principal: Principal, tool: string, args: Record<string, unknown>) => textOf(await gate.callTool(principal, tool, args, signal));
  const seen = (): { event: string; pid?: number }[] =>
    existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; pid?: number }) : [];
  const quotas = createQuotas({ store, contentKey: () => keys.content, principalKey: () => keys.principal, rulebook: rb, policyHash: policyHash(rb) });
  return {
    gate,
    store,
    call,
    lock,
    /** An operator's release of the one uncertain operation. */
    async release(): Promise<boolean> {
      const [operationId] = await this.uncertain();
      return operationId !== undefined && quotas.release({ principal: ALICE, operationId, operator: 'ops-1' });
    },
    /** The uncertain operations as this copy sees them, its own queued batches included. */
    async uncertain(): Promise<string[]> {
      const out: string[] = [];
      for await (const [, entry] of store.scan('op/', { fresh: true })) {
        const op = entry.value as { decisionId: string; status: string };
        if (op.status === 'uncertain') out.push(op.decisionId);
      }
      return out;
    },
    /** A held refund, approved: its run has started. */
    async approved(plan_handle: string): Promise<string> {
      const { hold_id } = JSON.parse(await call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 100, plan_handle })) as { hold_id: string };
      const { statementDigest } = await this.hold(hold_id);
      expect(await gate.approvals.decide(BOB, hold_id, { decision: 'approve', statementDigest })).toEqual({ ok: true, status: 'executing' });
      return hold_id;
    },
    hold: async (holdId: string) => (await store.get<CallHoldRecord>(holdKeyOf(keys.content, holdId), { fresh: true }))!.value,
    flushes: () => store.journalMetrics().flushes,
    async plan(): Promise<string> {
      return (JSON.parse(await call(ALICE, 'declare_intent', { goal: 'refund', tools: [TOOL] })) as { plan_handle: string }).plan_handle;
    },
    /** Resolves once the upstream holds `n` calls. */
    waiting: (n: number) => vi.waitFor(() => expect(seen().filter((e) => e.event === 'call')).toHaveLength(n), { timeout: 30_000, interval: 10 }),
    /** Kill the upstream: every call it holds fails at once. */
    kill: () => process.kill(seen().find((e) => e.event === 'start')!.pid!, 'SIGKILL'),
    /** The usage the plan and every window still count, the operations not settled, and the final records by rule. */
    async left() {
      const values = async <T>(prefix: string): Promise<T[]> => {
        const out: T[] = [];
        for await (const [, entry] of store.scan(prefix, { fresh: true })) out.push(entry.value as T);
        return out;
      };
      const final: Record<string, number> = {};
      const decisions = new Set<string>();
      await store.flush();
      for (const record of await store.readAfter(0, { limit: 1_000_000 })) {
        if (record.kind !== 'evidence' || record.record.phase !== 'completed') continue;
        const { decisionId, rulesFired } = record.record as unknown as CallerEvidenceRecord;
        final[rulesFired[0]!] = (final[rulesFired[0]!] ?? 0) + 1;
        decisions.add(decisionId);
      }
      const windows = [...(await values<WindowRecord>('usage/')), ...(await values<WindowRecord>('rolling/'))];
      return {
        plan: (await values<PlanRecord>('plan/')).map((plan) => plan.used[TOOL]),
        windows: windows.map((w) => w.buckets.reduce((sum, [, calls, measure]) => ({ calls: sum.calls + calls, measure: sum.measure + measure }), { calls: 0, measure: 0 })),
        unsettled: (await values<{ status: string }>('op/')).filter((op) => op.status === 'reserved').length,
        final,
        decisions: decisions.size,
      };
    },
  };
}

const NOTHING = { calls: 0, measure: 0 };
const FAILED: CallToolResult = { content: [{ type: 'text', text: 'card declined' }], isError: true };
const DONE: CallToolResult = { content: [{ type: 'text', text: 'refunded' }] };

/** A promise the test settles. */
function later<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `change` sees each batch that settles a call or a hold (its evidence is written after the dispatch) before the store does. */
function beforeSettling(store: FileStateStore, change: (batch: CommitBatch, commit: FileStateStore['commit']) => Promise<CommitResult | void>): void {
  const commit = store.commit;
  const settles = (batch: CommitBatch): boolean => Object.keys(batch.put).some((k) => /^evidence\/.*\/(completed|uncertain|dead_letter)$/.test(k));
  Object.assign(store, { commit: async (batch: CommitBatch, opts?: CommitOptions) => (settles(batch) ? await change(batch, commit) : undefined) ?? commit(batch, opts) });
}

/** Another writer moves the plan just before each settlement that changes it, `times` times in a row: each of those tries loses. */
function rival(store: FileStateStore, times: number): { lost: number } {
  const seen = { lost: 0 };
  beforeSettling(store, async (batch, commit) => {
    const plan = Object.keys(batch.put).find((k) => k.startsWith('plan/'));
    if (plan === undefined || seen.lost >= times) return;
    seen.lost += 1;
    await commit({ put: { [plan]: (await store.get(plan))!.value } });
  });
  return seen;
}

describe('HU-O9: calls that fail together', () => {
  /** `CALLS` direct calls in flight on `copy`; resolves with their answers. */
  const inFlight = async (copy: Awaited<ReturnType<typeof startCopy>>) => {
    const plan_handle = await copy.plan();
    const calls = Promise.all(Array.from({ length: CALLS }, (_, i) => copy.call(ALICE, TOOL, { invoice_id: `inv-${i}`, amount: 2, plan_handle })));
    await copy.waiting(CALLS);
    return { answers: () => calls };
  };

  it(`${CALLS} calls of one plan and one rolling cap that fail at the same instant all get their usage back, each with its completed record`, async () => {
    const copy = await startCopy();
    const { answers } = await inFlight(copy);
    expect((await copy.left()).plan).toEqual([{ calls: CALLS, measure: 2 * CALLS }]);
    copy.kill();
    for (const answer of await answers()) expect(answer).toMatch(/^Failed: the tool did not answer\./);
    expect(await copy.left()).toEqual({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'quota.failed_error': CALLS }, decisions: CALLS });
  }, TEST_TIMEOUT);

  it('they share the flushes of the journal: on a disk that takes 100 ms, not one flush each', async () => {
    const copy = await startCopy(home(), { fsyncMs: 100 });
    const { answers } = await inFlight(copy);
    const before = copy.flushes();
    copy.kill();
    await answers();
    expect(copy.flushes() - before).toBeLessThanOrEqual(4);
    expect((await copy.left()).final).toEqual({ 'quota.failed_error': CALLS });
  }, TEST_TIMEOUT);

  it(`${CALLS} approved runs that fail at the same instant: every hold is failed and every charge given back`, async () => {
    const copy = await startCopy();
    const plan_handle = await copy.plan();
    const holds: string[] = [];
    for (let i = 0; i < CALLS; i += 1) holds.push(await copy.approved(plan_handle));
    await copy.waiting(CALLS);
    expect((await copy.left()).plan).toEqual([{ calls: CALLS, measure: 100 * CALLS }]);
    copy.kill();
    await copy.gate.runsIdle();
    for (const holdId of holds) expect((await copy.hold(holdId)).status).toBe('failed');
    expect(await copy.left()).toEqual({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'hold.failed': CALLS }, decisions: CALLS });
  }, TEST_TIMEOUT);
});

describe('a settlement that loses is made again', () => {
  const LOST = 40;

  it('a failed call and a failed run on approval, 40 losses in a row each', async () => {
    const copy = await startCopy(home(), { answer: async () => FAILED });
    const plan_handle = await copy.plan();
    const direct = rival(copy.store, LOST);
    expect(await copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle })).toBe('card declined');
    await vi.waitFor(async () => expect((await copy.left()).final).toEqual({ 'quota.failed': 1 }), { timeout: 20_000 });
    expect(direct.lost).toBe(LOST);
    const run = rival(copy.store, LOST);
    const holdId = await copy.approved(plan_handle);
    await copy.gate.runsIdle();
    expect(run.lost).toBe(LOST);
    expect((await copy.hold(holdId)).status).toBe('failed');
    expect(await copy.left()).toMatchObject({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'quota.failed': 1, 'hold.failed': 1 } });
  }, TEST_TIMEOUT);

  it('a dead letter settled as not done, an operator\'s release, and the late result that contradicts it, 40 losses in a row each', async () => {
    const late = later<CallToolResult>();
    const copy = await startCopy(home(), { answer: () => late.promise, rule: ONCE });
    const plan_handle = await copy.plan();
    const holdId = await copy.approved(plan_handle);
    await vi.waitFor(async () => expect((await copy.hold(holdId)).status).toBe('uncertain'), { timeout: 20_000 });
    const action = rival(copy.store, LOST);
    const { executions, statementDigest } = await copy.hold(holdId);
    expect(await copy.gate.approvals.act(BOB, holdId, { action: 'settle_not_done', executionId: executions[0]!.id, statementDigest, reason: 'no effect seen' })).toEqual({ ok: true, status: 'not_done' });
    expect(action.lost).toBe(LOST);
    expect(await copy.left()).toMatchObject({ plan: [NOTHING], windows: [NOTHING, NOTHING] });

    const direct = await startCopy(home(), { answer: () => late.promise, rule: ONCE });
    expect(await direct.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle: await direct.plan() })).toMatch(/^Outcome unknown/);
    const release = rival(direct.store, LOST);
    expect(await direct.release()).toBe(true);
    expect(release.lost).toBe(LOST);
    expect(await direct.left()).toMatchObject({ plan: [NOTHING], windows: [NOTHING, NOTHING] });
    const charge = rival(direct.store, LOST);
    late.resolve(DONE);
    const ONE = { calls: 1, measure: 2 };
    await vi.waitFor(async () => expect(await direct.left()).toMatchObject({ plan: [ONE], windows: [ONE, ONE], final: { 'quota.operator_release': 1, 'quota.completed_late': 1 } }), { timeout: 20_000 });
    expect(charge.lost).toBe(LOST);
  }, TEST_TIMEOUT);

  it('a timeout\'s release that keeps losing while the late result arrives: given back once, and the late result changes nothing', async () => {
    const late = later<CallToolResult>();
    const copy = await startCopy(home(), { answer: () => late.promise, rule: { handlerTimeoutMs: 50 } });
    const seen = rival(copy.store, LOST);
    const call = copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle: await copy.plan() });
    await vi.waitFor(() => expect(seen.lost).toBeGreaterThan(5), { timeout: 20_000 });
    late.resolve(DONE);
    expect(await call).toMatch(/^Failed: the tool did not answer\./);
    expect(seen.lost).toBe(LOST);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await copy.left()).toEqual({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'quota.failed_timeout': 1 }, decisions: 1 });
  }, TEST_TIMEOUT);

  it('a queued batch another copy\'s write displaces is made again, once: a tool error\'s release, and a late result after the other copy\'s operator release', async () => {
    const at = home();
    const answer = later<CallToolResult>();
    const other = await startCopy(at, { answer: async () => DONE });
    const plan_handle = await other.plan();
    const failing = await startCopy(at, { answer: () => answer.promise });
    const call = failing.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    await vi.waitFor(async () => expect((await other.left()).plan).toEqual([{ calls: 1, measure: 2 }]));
    // The release is queued behind the lock (its caller is answered) while the other copy's call moves the plan and the windows.
    failing.lock.cut = true;
    answer.resolve(FAILED);
    expect(await call).toBe('card declined');
    expect(await other.call(ALICE, TOOL, { invoice_id: 'inv-2', amount: 5, plan_handle })).toBe('refunded');
    failing.lock.cut = false;
    const OTHERS = { calls: 1, measure: 5 };
    await vi.waitFor(async () => expect(await other.left()).toEqual({ plan: [OTHERS], windows: [OTHERS, OTHERS], unsettled: 0, final: { 'quota.completed': 1, 'quota.failed': 1 }, decisions: 2 }));
    expect(failing.store.journalMetrics().conflicts.crossCopy).toBeGreaterThan(0);

    const late = later<CallToolResult>();
    const slow = await startCopy(at, { answer: () => late.promise, rule: ONCE });
    // This rulebook has another policy hash, so it needs its own plan.
    const slowPlan = await slow.plan();
    expect(await slow.call(ALICE, TOOL, { invoice_id: 'inv-3', amount: 7, plan_handle: slowPlan })).toMatch(/^Outcome unknown/);
    slow.lock.cut = true;
    late.resolve(DONE);
    // The late result is queued: this copy's own view has it, the journal doesn't yet.
    await vi.waitFor(async () => expect(await slow.uncertain()).toHaveLength(0));
    expect(await other.release()).toBe(true);
    slow.lock.cut = false;
    const windows = { calls: 2, measure: 12 };
    await vi.waitFor(async () => {
      const left = await other.left();
      expect(left.windows).toEqual([windows, windows]);
      expect(left.final).toEqual({ 'quota.completed': 1, 'quota.failed': 1, 'quota.operator_release': 1, 'quota.completed_late': 1 });
    });
    // And the other way round: once the late result is in, there is nothing left to release.
    expect(await other.release()).toBe(false);
  }, TEST_TIMEOUT);
});

describe('when a settlement ends without being made', () => {
  const RESERVED = { plan: [{ calls: 1, measure: 2 }], windows: [{ calls: 1, measure: 2 }, { calls: 1, measure: 2 }], unsettled: 1, final: {}, decisions: 0 };
  /** A tool that never answers, given 50 ms. */
  const SILENT = { answer: () => new Promise<never>(() => undefined), rule: { handlerTimeoutMs: 50 } };

  it.each(['durable_timeout', 'evidence_unavailable:disk', 'superseded', 'record_too_large', 'version:evidence/dec_x/completed', 'throws'])(
    'the journal refuses it (%s): one try, the caller\'s answer as before, and the whole usage stays reserved',
    async (conflict) => {
      const copy = await startCopy(home(), SILENT);
      const plan_handle = await copy.plan();
      let tries = 0;
      beforeSettling(copy.store, async () => {
        tries += 1;
        if (conflict === 'throws') throw new Error('io');
        return { ok: false, conflict };
      });
      expect(await copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle })).toMatch(/^Failed: the tool did not answer\./);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tries).toBe(1);
      expect(await copy.left()).toEqual(RESERVED);
    },
  );

  it('the gate is closing: one that keeps losing is given up after a few more tries, and the whole usage stays reserved', async () => {
    const copy = await startCopy(home(), SILENT);
    const plan_handle = await copy.plan();
    const seen = rival(copy.store, Number.POSITIVE_INFINITY);
    const call = copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    // Open, it doesn't stop at 16 tries.
    await vi.waitFor(() => expect(seen.lost).toBeGreaterThan(20), { timeout: 20_000 });
    const lost = seen.lost;
    copy.gate.startClosing();
    expect(await call).toMatch(/^Failed: the tool did not answer\./);
    expect(seen.lost - lost).toBeLessThanOrEqual(17);
    expect(await copy.left()).toEqual(RESERVED);
  }, TEST_TIMEOUT);
});

describe('createTurns', () => {
  it('callers that name the same keys in any order run one at a time, in arrival order, and never wait for each other; no key is kept', async () => {
    const last = new Map<string, Promise<void>>();
    const inTurn = createTurns(last);
    const KEYS = ['plan', 'day', 'week', 'target'];
    const busy = new Set<string>();
    const order = new Map<string, number[]>(KEYS.map((k) => [k, []]));
    await Promise.all(
      Array.from({ length: 500 }, async (_, i) => {
        // Every rotation and its reverse, of one to four keys.
        const rotated = [...KEYS.slice(i % 4), ...KEYS.slice(0, i % 4)].slice(0, 1 + (i % 3) + (i % 2));
        const keys = i % 2 === 0 ? rotated : rotated.reverse();
        const run = inTurn(keys, async () => {
          for (const k of keys) {
            expect(busy.has(k)).toBe(false);
            busy.add(k);
            order.get(k)!.push(i);
          }
          for (let n = 0; n < i % 5; n += 1) await Promise.resolve();
          for (const k of keys) busy.delete(k);
          if (i % 7 === 0) throw new Error('failed');
        });
        await (i % 7 === 0 ? expect(run).rejects.toThrow('failed') : run);
      }),
    );
    for (const ran of order.values()) expect(ran).toEqual([...ran].sort((a, b) => a - b));
    expect(last.size).toBe(0);
  });

  it('callers that share no key do not wait', async () => {
    const inTurn = createTurns();
    const held = later<void>();
    const first = inTurn(['a'], () => held.promise);
    expect(await inTurn(['b'], async () => 'ran')).toBe('ran');
    held.resolve();
    await first;
  });
});
