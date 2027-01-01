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
 *
 * And settlements that the disk or another copy holds up for longer than the
 * durable wait (PR 5c): each is made once, however its first batch ends, and
 * nobody is told before it is on disk. An approval held up that long never runs
 * its call; in processes of their own: `test/multi-copy/late-approval.multi.ts`.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { connectClientBackend } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import { createHoldStore, holdKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import { createQuotas, createTurns } from '../src/pipeline/reserve.js';
import type { WindowRecord } from '../src/pipeline/rolling.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { createProxyBackend, readUpstreams } from '../src/proxy.js';
import type { ProxyUpstream } from '../src/proxy.js';
import type { ToolDefinition } from '../src/types.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, CommitOptions, CommitResult } from '../src/state/store.js';
import { UpstreamNotSentError } from '../src/transport/upstream-http.js';
import { textOf } from './support/counting-upstream.js';
import { key, lockTable, person, ring } from './support/journal-gate.js';

const FIXTURE = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
/** The tool as the gate names it, and as its server does. */
const TOOL = 'payments.issue_refund';
const OWN_NAME = 'issue_refund';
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
  /**
   * The durable wait (`durableWaitTimeoutMs`, else 2 s) never ends by itself: a batch of this copy is past it only
   * when the test says so (`expire`, `until`, `timedOut`). So a slow disk can't end it for a batch that has to land.
   */
  readonly testEndsWaits?: boolean;
  /** How long records that start no flush wait for one; default 20 ms. */
  readonly idleFlushMs?: number;
  /** A watch copy: its calls reserve nothing and have no handler timeout. */
  readonly mode?: 'watch';
}

/** A durable wait per copy that no test lasts, and no other timer has: its timers are that copy's durable waits. */
let heldWaitMs = 600_000;

/** The durable waits now running, by copy (its wait in ms); filled while `setTimeout` is watched. */
const heldWaits = new Map<ReturnType<typeof setTimeout>, { readonly ms: number; readonly end: () => void }>();
let watching = false;

/** Watch this test's timers for the durable waits of the copy whose wait is `ms`; `expire` ends them all now. */
function durableWaits(ms: number): { expire(): void } {
  if (!watching) {
    watching = true;
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    const spies = [
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number, ...args: []) => {
        const timer = set(fn, delay, ...args);
        if (delay !== undefined && delay > 500_000) heldWaits.set(timer, { ms: delay, end: fn });
        return timer;
      }) as typeof setTimeout),
      vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
        heldWaits.delete(timer as ReturnType<typeof setTimeout>);
        clear(timer);
      }),
    ];
    cleanups.push(() => {
      spies.forEach((spy) => spy.mockRestore());
      heldWaits.clear();
      watching = false;
    });
  }
  return {
    expire() {
      for (const [timer, wait] of heldWaits) {
        if (wait.ms !== ms) continue;
        clearTimeout(timer);
        wait.end();
      }
    },
  };
}

/** One copy: a gate over the journal in `at`, and its own upstream. */
async function startCopy(at = home(), options: CopyOptions = {}) {
  const log = join(at.dir, `upstream-${randomBytes(4).toString('hex')}.log`);
  const { answer } = options;
  let invoked = 0;
  const upstream =
    answer === undefined
      ? await createProxyBackend((readUpstreams([{ id: 'payments', transport: 'stdio', command: process.execPath, args: [FIXTURE, `--log=${log}`, `--hang=${OWN_NAME}`] }]) as ProxyUpstream))
      : { backend: { call: () => ((invoked += 1), answer()) }, toolDefinitions: [{ name: TOOL, description: 'Refund an invoice', inputSchema: SCHEMA }] as unknown as readonly ToolDefinition[] };
  cleanups.push(() => ('transport' in upstream ? upstream.backend.close?.() : undefined));
  const roles = snapshotRoleConfig({ agent: { tools: [TOOL] }, finance: { tools: [] }, ops: { tools: [] } }, [TOOL], { mode: 'enforce', allowAll: false });
  const definitions = upstream.toolDefinitions.filter((tool) => tool.name === TOOL);
  const rb = normaliseRulebook(rulebook(options.rule ?? {}), { tools: definitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  // This copy's flushes, the journal's write lock held, wait for `write` before they write anything, and for `sync`
  // before their fsync; `waiting` counts them. `fails`: they end in EIO.
  const disk: { write?: Promise<unknown> | undefined; sync?: Promise<unknown> | undefined; waiting: number; fails: boolean } = { waiting: 0, fails: false };
  const held = async (by: Promise<unknown> | undefined): Promise<void> => {
    if (by === undefined) return;
    disk.waiting += 1;
    await by;
  };
  const write: typeof nodeRawFs.write = async (...args) => {
    await held(disk.write);
    return nodeRawFs.write(...args);
  };
  const fsync = async (fd: number): Promise<void> => {
    if (options.fsyncMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.fsyncMs));
    await held(disk.sync);
    if (disk.fails) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return nodeRawFs.fsync(fd);
  };
  const fileOps = createFileOps({ ...nodeRawFs, write, fsync });
  const waitMs = options.testEndsWaits === true ? (heldWaitMs -= 1) : undefined;
  const waits = waitMs === undefined ? undefined : durableWaits(waitMs);
  // `cut`: this copy can't take the journal's write lock, so what it queues waits.
  const lock = { cut: false };
  const locks = at.locks.provider();
  const store = createFileStateStore({
    durableWaitTimeoutMs: 30_000,
    dir: await prepareJournalDir(join(at.dir, 'journal'), { fileOps }),
    fileOps,
    locks: { ...locks, tryExclusive: (name) => !(lock.cut && name === 'write') && locks.tryExclusive(name) },
    clock: createGateClock(),
    setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
    identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
    policyHash: policyHash(rb),
    ...(waitMs === undefined ? {} : { durableWaitTimeoutMs: waitMs, closeTimeoutMs: 5_000 }),
    ...(options.idleFlushMs === undefined ? {} : { idleFlushMs: options.idleFlushMs }),
  });
  await store.open();
  const engine = new MCPackEngine(definitions, { roles });
  const gate = createGate({
    mode: 'enforce',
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
    ...(options.mode === undefined ? {} : { mode: options.mode }),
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
    engine,
    /** Compact the journal now, as the compaction duty does once it is due; no file is kept, as if the sink had everything. */
    async compact(afterDraft?: () => Promise<void>): Promise<void> {
      await store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: 1_000_000, seq: 1_000_000 } } });
      expect(await store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {}, ...(afterDraft === undefined ? {} : { afterDraft }) })).toMatchObject({ done: true, keptFile: false });
    },
    lock,
    disk,
    /** How often the tool was called, with `answer`: the calls' reservations are on disk by then. */
    invoked: () => invoked,
    /** Ends the durable wait of whatever of this copy is waiting, and resolves once one has ended. */
    timedOut: () =>
      vi.waitFor(
        () => {
          waits?.expire();
          expect(store.journalMetrics().durableTimeouts).toBeGreaterThan(0);
        },
        { timeout: 20_000, interval: 5 },
      ),
    /** `done`, ending every durable wait of this copy until it settles. */
    async until<T>(done: Promise<T>): Promise<T> {
      let settled = false;
      const end = () => void (settled = true);
      done.then(end, end);
      while (!settled) {
        waits?.expire();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return done;
    },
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
    /** What the plan still counts, as this copy sees it. */
    async used() {
      const out: unknown[] = [];
      for await (const [, entry] of store.scan('plan/')) out.push((entry.value as PlanRecord).used[TOOL]);
      return out;
    },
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
      await store.catchUp();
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

  it(`they take turns, so none of them loses to another: ${CALLS} settlements, ${CALLS} tries`, async () => {
    const copy = await startCopy();
    const { answers } = await inFlight(copy);
    let tries = 0;
    beforeSettling(copy.store, async () => void (tries += 1));
    copy.kill();
    await answers();
    expect(tries).toBe(CALLS);
    expect((await copy.left()).final).toEqual({ 'quota.failed_error': CALLS });
  }, TEST_TIMEOUT);

  it("a call that succeeded starts no flush of its own: its record waits for the next one", async () => {
    const copy = await startCopy(home(), { answer: async () => DONE, idleFlushMs: 600_000 });
    const plan_handle = await copy.plan();
    for (let i = 1; i <= 3; i += 1) {
      const before = copy.flushes();
      expect(await copy.call(ALICE, TOOL, { invoice_id: `inv-${i}`, amount: 2, plan_handle })).toBe('refunded');
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Its reservation's flush, which carried the record of the call before it.
      expect(copy.flushes() - before).toBe(1);
      expect((await copy.store.readAfter(0, { limit: 1_000_000 })).filter((r) => r.kind === 'evidence' && r.record.phase === 'completed')).toHaveLength(i - 1);
    }
    expect((await copy.left()).final).toEqual({ 'quota.completed': 3 });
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

  it('four times at once, then after a wait that doubles up to 50 ms, a random part of it', async () => {
    const copy = await startCopy(home(), { answer: async () => FAILED });
    const plan_handle = await copy.plan();
    const seen = rival(copy.store, 12);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const timers = vi.spyOn(globalThis, 'setTimeout');
    cleanups.push(() => vi.restoreAllMocks());
    await copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    await copy.gate.settlementsIdle();
    expect(seen.lost).toBe(12);
    // The other timers here are whole numbers of milliseconds, or longer.
    expect(timers.mock.calls.map(([, ms]) => ms!).filter((ms) => [1, 2, 4, 8, 16, 25].includes(ms))).toEqual([1, 2, 4, 8, 16, 25, 25, 25]);
  }, TEST_TIMEOUT);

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

describe('a settlement held up for longer than the durable wait', () => {
  const ONE = { calls: 1, measure: 2 };
  const OTHERS = { calls: 1, measure: 5 };
  /** What a backend answers for a call that never left the gate. */
  const unsent = async (): Promise<CallToolResult> => {
    class Unreachable extends Client {
      override async callTool(): Promise<never> {
        throw new UpstreamNotSentError('unreachable');
      }
    }
    const transport = {
      onmessage: undefined as ((message: unknown) => void) | undefined,
      async start() {},
      async close() {},
      async send({ id, method, params }: { id?: number; method?: string; params?: { protocolVersion?: string } }) {
        const result = method === 'initialize' ? { protocolVersion: params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' } } : { tools: [{ name: TOOL, inputSchema: SCHEMA }] };
        if (id !== undefined) queueMicrotask(() => this.onmessage?.({ jsonrpc: '2.0', id, result }));
      },
    };
    const { backend } = await connectClientBackend(new Unreachable({ name: 'gate', version: '1.0.0' }), transport as never, { noTools: 'no tools', defaultServerInfo: { name: 'fake', version: '0' } });
    return backend.call(TOOL, {}, Object.freeze({ toolName: TOOL, principal: ALICE, role: 'agent', signal: new AbortController().signal }));
  };

  /** Two copies on one journal, and a call or a run of `copy` whose tool has yet to answer. */
  const inFlight = async (kind: 'call' | 'run' | 'released', rule: object = {}) => {
    const at = home();
    const tool = later<CallToolResult>();
    const other = await startCopy(at, { answer: async () => DONE, rule, testEndsWaits: true });
    const copy = await startCopy(at, { answer: () => tool.promise, rule, testEndsWaits: true });
    const plan_handle = await other.plan();
    if (kind === 'run') return { other, copy, tool, plan_handle, holdId: await copy.approved(plan_handle), told: undefined };
    const told = copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    if (kind === 'call') {
      // Its reservation is on disk: the other copy's next batch comes after it.
      await vi.waitFor(() => expect(copy.invoked()).toBe(1), { timeout: 20_000 });
      expect((await other.left()).plan).toEqual([ONE]);
    } else {
      expect(await told).toMatch(/^Outcome unknown/);
      expect(await other.release()).toBe(true);
    }
    // Only what the settlement itself waits for counts from here on.
    expect(copy.store.journalMetrics().durableTimeouts).toBe(0);
    return { other, copy, tool, plan_handle, holdId: undefined, told };
  };

  const CASES = [
    ['a failed call', 'call', {}, async () => FAILED, /^card declined$/, NOTHING, 'quota.failed'],
    ['a call that was never sent', 'call', {}, unsent, /^Not run: the tool server could not be reached\. Nothing was sent\. \(/, NOTHING, 'quota.failed_not_sent'],
    ['a failed run on approval', 'run', {}, async () => FAILED, undefined, NOTHING, 'hold.failed'],
    ['a run on approval that was never sent', 'run', {}, unsent, undefined, NOTHING, 'hold.failed'],
    ["a late success after an operator's release, charged again", 'released', ONCE, async () => DONE, undefined, ONE, 'quota.completed_late'],
  ] as const;
  const plus = (a: typeof NOTHING, b: typeof NOTHING) => ({ calls: a.calls + b.calls, measure: a.measure + b.measure });

  it.each(CASES)('%s: its batch then loses to another copy\'s, and it is made again, once', async (_, kind, rule, answers, text, left, record) => {
    const { other, copy, tool, plan_handle, holdId, told } = await inFlight(kind, rule);
    // The other copy's reservation has the lock, and is still to be written.
    const slow = later<void>();
    other.disk.write = slow.promise;
    const second = other.call(ALICE, TOOL, { invoice_id: 'inv-2', amount: 5, plan_handle });
    await vi.waitFor(() => expect(other.disk.waiting).toBeGreaterThan(0), { timeout: 20_000 });
    tool.resolve(await answers());
    await copy.timedOut();
    // The caller is answered by now, and is told nothing that isn't on disk.
    if (text !== undefined) expect(await told).toMatch(text);
    other.disk.write = undefined;
    slow.resolve();
    expect(await second).toBe('refunded');
    await copy.gate.settlementsIdle();
    expect(copy.store.journalMetrics().conflicts.crossCopy).toBeGreaterThan(0);
    const after = await other.left();
    expect(after.plan).toEqual([plus(left, OTHERS)]);
    expect(after.windows).toEqual([plus(left, OTHERS), plus(left, OTHERS)]);
    expect(after.final).toEqual({ 'quota.completed': 1, [record]: 1, ...(kind === 'released' ? { 'quota.operator_release': 1 } : {}) });
    expect(after.unsettled).toBe(0);
    if (holdId !== undefined) expect((await other.hold(holdId)).status).toBe('failed');
  }, TEST_TIMEOUT);

  it.each(CASES)('%s: its batch lands late, and nothing is made again', async (_, kind, rule, answers, text, left, record) => {
    const { other, copy, tool, holdId, told } = await inFlight(kind, rule);
    let tries = 0;
    beforeSettling(copy.store, async () => void (tries += 1));
    copy.lock.cut = true;
    tool.resolve(await answers());
    await copy.timedOut();
    if (text !== undefined) expect(await told).toMatch(text);
    let idle = false;
    void copy.gate.workIdle().then(() => (idle = true));
    // Well past the wait: still the one batch, the other copy sees nothing of it, and a shutdown would wait for it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([tries, idle]).toEqual([1, false]);
    expect((await other.left()).final).not.toHaveProperty([record]);
    copy.lock.cut = false;
    await copy.gate.settlementsIdle();
    expect(tries).toBe(1);
    const after = await other.left();
    expect(after).toMatchObject({ plan: [left], windows: [left, left], unsettled: 0 });
    expect(after.final).toEqual({ [record]: 1, ...(kind === 'released' ? { 'quota.operator_release': 1 } : {}) });
    if (holdId !== undefined) expect((await other.hold(holdId)).status).toBe('failed');
  }, TEST_TIMEOUT);

  it.each(['the disk fails', 'the store closes'])('its batch is never written because %s: it ends, and the whole usage stays reserved', async (why) => {
    const { other, copy, tool, told } = await inFlight('call');
    let tries = 0;
    beforeSettling(copy.store, async () => void (tries += 1));
    copy.lock.cut = true;
    tool.resolve(FAILED);
    await copy.timedOut();
    expect(await told).toBe('card declined');
    if (why === 'the store closes') {
      await copy.store.close({ timeoutMs: 50 });
    } else {
      copy.disk.fails = true;
      copy.lock.cut = false;
    }
    await copy.gate.settlementsIdle();
    expect(tries).toBe(1);
    // A failed copy keeps the lock, and nobody knows whether its last batch is written: only its own view is asked then.
    expect(await (why === 'the store closes' ? other : copy).used()).toEqual([ONE]);
  }, TEST_TIMEOUT);

  // A call refused because its reservation wasn't on disk in time stays charged once the batch lands, as uncertain.
  it('a late reservation\'s uncertain record is itself held up, then loses: it is made again', async () => {
    const copy = await startCopy(home(), { answer: async () => DONE, testEndsWaits: true });
    const plan_handle = await copy.plan();
    let tries = 0;
    const commit = copy.store.commit;
    const uncertain = (batch: CommitBatch): boolean => Object.keys(batch.put).some((k) => /^evidence\/.*\/uncertain$/.test(k));
    Object.assign(copy.store, {
      commit: async (batch: CommitBatch, opts?: CommitOptions) => {
        if (!uncertain(batch) || (tries += 1) > 1) return commit(batch, opts);
        // As the store answers a batch that isn't on disk in time and then loses to another copy's.
        const op = Object.keys(batch.put).find((k) => k.startsWith('op/'))!;
        setTimeout(() => opts!.onLost!(`version:${op}`), 50);
        return { ok: false, conflict: 'durable_timeout' };
      },
    });
    copy.lock.cut = true;
    expect(await copy.until(copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle }))).toMatch(/^Refused/);
    copy.lock.cut = false;
    await vi.waitFor(async () => expect(await copy.uncertain()).toHaveLength(1), { timeout: 20_000 });
    await copy.gate.settlementsIdle();
    expect(tries).toBe(2);
  }, TEST_TIMEOUT);

  // Only MCPack's own code names an operation, so no caller reaches this in 2.0.
  it('a retry\'s claim that lands after its caller was refused: the operation is uncertain again, still charged once, and the next retry runs', async () => {
    let answers = 0;
    const copy = await startCopy(home(), { testEndsWaits: true, rule: { ...ONCE, sideEffects: 'retryable' }, answer: () => ((answers += 1) === 1 ? new Promise<never>(() => undefined) : Promise.resolve(DONE)) });
    const plan_handle = await copy.plan();
    const attempt = async () => textOf(await copy.gate.callTool(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle }, new AbortController().signal, { operationId: 'op-1' }));
    expect(await attempt()).toMatch(/^Outcome unknown/);
    // Its record rides the next flush: on disk before the lock is lost.
    await copy.gate.settlementsIdle();
    await copy.store.flush();
    copy.lock.cut = true;
    expect(await copy.until(attempt())).toMatch(/^Refused/);
    copy.lock.cut = false;
    // The first attempt's record, then the claim's: it was never sent, and the first attempt may have run.
    const records = async () => (await copy.store.readAfter(0, { limit: 1_000_000 })).filter((r) => r.kind === 'evidence' && r.record.phase === 'uncertain');
    await vi.waitFor(async () => expect(await records()).toHaveLength(2), { timeout: 20_000 });
    expect(await copy.uncertain()).toHaveLength(1);
    expect(answers).toBe(1);
    expect(await attempt()).toBe('refunded');
    expect(answers).toBe(2);
    await copy.gate.settlementsIdle();
    expect(await copy.left()).toMatchObject({ plan: [ONE], windows: [ONE, ONE], unsettled: 0, final: { 'quota.completed': 1 } });
  }, TEST_TIMEOUT);

  it('an operator who was told journal_unavailable is the one to act again: the action is not made again behind them', async () => {
    const { other, copy, tool, plan_handle, holdId } = await inFlight('run', ONCE);
    await vi.waitFor(async () => expect((await copy.hold(holdId!)).status).toBe('uncertain'), { timeout: 20_000 });
    const slow = later<void>();
    other.disk.write = slow.promise;
    const second = other.call(ALICE, TOOL, { invoice_id: 'inv-2', amount: 5, plan_handle });
    await vi.waitFor(() => expect(other.disk.waiting).toBeGreaterThan(0), { timeout: 20_000 });
    const act = async () => {
      const { executions, statementDigest } = await copy.hold(holdId!);
      return copy.gate.approvals.act(BOB, holdId!, { action: 'settle_not_done', executionId: executions[0]!.id, statementDigest, reason: 'no effect seen' });
    };
    expect(await copy.until(act())).toEqual({ ok: false, reason: 'journal_unavailable' });
    other.disk.write = undefined;
    slow.resolve();
    await second;
    await copy.store.flush();
    expect((await other.hold(holdId!)).status).toBe('uncertain');
    expect((await other.left()).plan).toEqual([{ calls: 2, measure: 105 }]);
    expect(await act()).toEqual({ ok: true, status: 'not_done' });
    expect((await other.left()).plan).toEqual([OTHERS]);
    tool.resolve(DONE);
  }, TEST_TIMEOUT);

  it('two copies that hold each other up in turn, 24 failed calls each: all the usage is given back, once', async () => {
    const at = home();
    // The first copy's 24 calls fail together, then 12 of the second's, then its other 12.
    const tools = [later<CallToolResult>(), later<CallToolResult>(), later<CallToolResult>()];
    let calls = 0;
    const first = await startCopy(at, { answer: () => tools[0]!.promise, testEndsWaits: true });
    const second = await startCopy(at, { answer: () => tools[1 + (calls++ % 2)]!.promise, testEndsWaits: true });
    const plan_handle = await first.plan();
    const told = [first, second].flatMap((copy, c) => Array.from({ length: 24 }, (_, i) => copy.call(ALICE, TOOL, { invoice_id: `inv-${c}${i}`, amount: 2, plan_handle })));
    await vi.waitFor(() => expect([first.invoked(), second.invoked()]).toEqual([24, 24]), { timeout: 30_000 });
    expect((await first.left()).plan).toEqual([{ calls: 48, measure: 96 }]);
    // The first can't have the lock: its releases wait past the durable wait, and half of the second's are written first.
    first.lock.cut = true;
    tools[0]!.resolve(FAILED);
    tools[1]!.resolve(FAILED);
    await first.timedOut();
    await vi.waitFor(async () => expect((await second.left()).final).toEqual({ 'quota.failed': 12 }), { timeout: 20_000 });
    // Then the second can't, with its other half: the first's have lost, and are made again in front of them.
    second.lock.cut = true;
    tools[2]!.resolve(FAILED);
    await second.timedOut();
    first.lock.cut = false;
    await first.gate.settlementsIdle();
    second.lock.cut = false;
    expect(new Set(await Promise.all(told))).toEqual(new Set(['card declined']));
    await second.gate.settlementsIdle();
    for (const copy of [first, second]) expect(copy.store.journalMetrics().conflicts.crossCopy).toBeGreaterThan(0);
    expect(await first.left()).toEqual({ plan: [NOTHING], windows: [NOTHING, NOTHING], unsettled: 0, final: { 'quota.failed': 48 }, decisions: 48 });
  }, TEST_TIMEOUT);
});

/**
 * An approval's start batch that isn't on disk within the durable wait: the approver is told `journal_unavailable`, and
 * nothing runs then, however the batch ends (21B, late approvals).
 */
describe('an approval that lands after its approver was told journal_unavailable', () => {
  const UNAVAILABLE = { ok: false, reason: 'journal_unavailable' };
  // A call that ran before the hold was made stays charged, so usage given back twice would show.
  const FIRST = { calls: 1, measure: 2 };
  const WITH_HELD = { calls: 2, measure: 102 };

  /** Two copies on one journal, and a hold that `copy`'s approver decides; `ran`: how often the tool was called for it. */
  const pending = async (rule: object = {}, answer: () => Promise<CallToolResult> = async () => DONE) => {
    const at = home();
    const other = await startCopy(at, { answer, rule, testEndsWaits: true });
    const copy = await startCopy(at, { answer, rule, testEndsWaits: true });
    const plan_handle = await copy.plan();
    expect(await copy.call(ALICE, TOOL, { invoice_id: 'inv-0', amount: 2, plan_handle })).toBe('refunded');
    const { hold_id: holdId } = JSON.parse(await copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 100, plan_handle })) as { hold_id: string };
    const decide = async (by: typeof copy, decision: 'approve' | 'deny' = 'approve') =>
      by.gate.approvals.decide(BOB, holdId, { decision, statementDigest: (await by.hold(holdId)).statementDigest });
    const checkBack = (by: typeof copy) => by.call(ALICE, TOOL, { hold_id: holdId });
    const ran = () => copy.invoked() + other.invoked() - 1;
    /** What the plan and both windows count, as the other copy reads them. */
    const charged = async (usage: typeof FIRST) => expect(await other.left()).toMatchObject({ plan: [usage], windows: [usage, usage] });
    /** The other copy's sweep, once the run's deadline has passed. */
    const sweepLater = () =>
      createHoldStore({ store: other.store, contentKey: () => keys.content, principalKey: () => keys.principal, requestKey: () => keys.request, now: () => other.gate.now() + 60_000 }).sweep();
    return { other, copy, holdId, decide, checkBack, ran, charged, sweepLater };
  };

  /** The hold's evidence and events in the journal, in order, as `phase: rules` and `type: status`. */
  const story = async (by: Awaited<ReturnType<typeof startCopy>>, holdId: string) => {
    await by.store.flush();
    await by.store.catchUp();
    const evidence: string[] = [];
    const events: string[] = [];
    for (const entry of await by.store.readAfter(0, { limit: 1_000_000 })) {
      const { record } = entry as unknown as { record?: CallerEvidenceRecord };
      const { event } = entry as unknown as { event?: { holdId: string; type: string; status: string } };
      if (entry.kind === 'evidence' && record!.holdId === holdId && record!.phase !== 'held') evidence.push(`${record!.phase}: ${record!.rulesFired.join(' ')}`);
      if (entry.kind === 'event' && event!.holdId === holdId && event!.type !== 'hold.created') events.push(`${event!.type}: ${event!.status}`);
    }
    return { evidence, events };
  };

  const STARTED = ['approval: approval.approved', 'authorized: hold.run'];
  const NEVER_SENT = 'completed: hold.failed call.not_sent journal.durable_timeout';

  describe.each([['none', {}], ['once', ONCE]] as const)('a tool with sideEffects: %s', (_, rule) => {
    it.each(['the write lock', 'the disk'])('%s is held up: the hold ends as never sent, its usage given back once, and the tool is never called', async (what) => {
      const { other, copy, holdId, decide, checkBack, ran, charged } = await pending(rule);
      const slow = later<void>();
      if (what === 'the disk') copy.disk.write = slow.promise;
      else copy.lock.cut = true;
      expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
      // A shutdown waits for how the batch ends.
      let idle = false;
      void copy.gate.workIdle().then(() => (idle = true));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(idle).toBe(false);
      copy.disk.write = undefined;
      copy.lock.cut = false;
      slow.resolve();
      await copy.gate.workIdle();

      const hold = await other.hold(holdId);
      expect(hold).toMatchObject({ status: 'failed', decided: { decision: 'approve' }, executions: [{ attempt: 1, outcome: 'failed', notSent: true }] });
      await charged(FIRST);
      expect(await other.left()).toMatchObject({ unsettled: 0, final: { 'hold.failed': 1 } });
      expect(await story(other, holdId)).toEqual({ evidence: [...STARTED, NEVER_SENT], events: ['hold.decided: executing', 'hold.completed: failed'] });
      for (const by of [copy, other]) {
        expect(await checkBack(by)).toMatch(/^Not run: the approval reached the disk too late\. Nothing was sent, and its usage was given back\. This approval is used up: call the tool again to ask for a new one\. \(decision dec_/);
        expect(await decide(by)).toEqual({ ok: true, status: 'failed' });
      }
      expect(ran()).toBe(0);
    }, TEST_TIMEOUT);
  });

  it.each([['approve', 'completed', 1, WITH_HELD], ['deny', 'denied', 0, FIRST]] as const)("another copy's %s lands first: the late approval is never written, and that decision stands", async (decision, status, runs, usage) => {
    const { other, copy, holdId, decide, ran, charged } = await pending();
    copy.lock.cut = true;
    expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
    expect((await other.hold(holdId)).status).toBe('pending');
    expect(await decide(other, decision)).toEqual({ ok: true, status: decision === 'approve' ? 'executing' : 'denied' });
    copy.lock.cut = false;
    await copy.gate.workIdle();
    await other.gate.workIdle();
    expect(copy.store.journalMetrics().conflicts.crossCopy).toBeGreaterThan(0);
    const hold = await other.hold(holdId);
    expect([hold.status, hold.executions.length, ran()]).toEqual([status, runs, runs]);
    await charged(usage);
    expect((await story(other, holdId)).evidence.filter((e) => e.startsWith('approval'))).toHaveLength(1);
  }, TEST_TIMEOUT);

  it("two copies approve at once, and one loses within the wait: one run, and a shutdown has nothing left to wait for", async () => {
    const { other, copy, decide, ran, charged } = await pending();
    const slow = later<void>();
    other.disk.write = slow.promise;
    const first = decide(other);
    await vi.waitFor(() => expect(other.disk.waiting).toBeGreaterThan(0), { timeout: 20_000 });
    const second = decide(copy);
    // The second is queued behind the first copy's lock before that copy writes.
    await vi.waitFor(() => expect(heldWaits.size).toBe(2), { timeout: 20_000 });
    other.disk.write = undefined;
    slow.resolve();
    expect(await first).toEqual({ ok: true, status: 'executing' });
    expect(await second).toMatchObject({ ok: true });
    expect(copy.store.journalMetrics().conflicts.crossCopy).toBeGreaterThan(0);
    await other.gate.workIdle();
    await copy.gate.workIdle();
    expect(ran()).toBe(1);
    await charged(WITH_HELD);
  }, TEST_TIMEOUT);

  it('it never lands: the hold is still pending, and another copy approves and runs it once', async () => {
    const { other, copy, holdId, decide, ran, charged } = await pending();
    copy.lock.cut = true;
    expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
    await copy.store.close({ timeoutMs: 50 });
    await copy.gate.workIdle();
    expect((await other.hold(holdId)).status).toBe('pending');
    await charged(FIRST);
    expect(await decide(other)).toEqual({ ok: true, status: 'executing' });
    await other.gate.workIdle();
    expect((await other.hold(holdId)).status).toBe('completed');
    expect(ran()).toBe(1);
    await charged(WITH_HELD);
  }, TEST_TIMEOUT);

  const LATER = [
    ['nothing else', undefined, 'failed', 0, FIRST, ['hold.completed: failed']],
    ['the sweep, at the deadline', 'sweep', 'failed', 0, FIRST, ['hold.uncertain: uncertain', 'hold.completed: failed']],
    ['an operator who settles it as not done', 'settle_not_done', 'not_done', 0, FIRST, ['hold.uncertain: uncertain', 'hold.completed: not_done']],
    ['an operator who settles it as done', 'settle_done', 'completed', 0, WITH_HELD, ['hold.uncertain: uncertain', 'hold.completed: completed']],
    ['an operator who runs it again', 'redispatch', 'completed', 1, WITH_HELD, ['hold.uncertain: uncertain', 'hold.decided: executing', 'hold.completed: completed']],
  ] as const;

  it.each(LATER)('between its landing and its settlement comes %s: at most one run, and its usage is given back once', async (_, act, status, runs, usage, events) => {
    const { other, copy, holdId, decide, checkBack, ran, charged, sweepLater } = await pending(ONCE);
    const settling = later<void>();
    beforeSettling(copy.store, () => settling.promise);
    copy.lock.cut = true;
    expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
    // The approval is only queued, so its repeat is answered as it was, and the agent isn't told of it. Neither copy runs anything.
    expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
    const told = await copy.until(checkBack(copy));
    expect([told.includes('"status":"held"'), told.includes('approved and is running')]).toEqual([true, false]);
    expect((await other.hold(holdId)).status).toBe('pending');
    copy.lock.cut = false;
    await vi.waitFor(async () => expect((await other.hold(holdId)).status).toBe('executing'), { timeout: 20_000 });
    for (const by of [copy, other]) {
      expect(await decide(by)).toEqual({ ok: true, status: 'executing' });
      expect(await checkBack(by)).toContain('approved and is running');
    }
    expect(ran()).toBe(0);
    if (act !== undefined) await sweepLater();
    if (act !== undefined && act !== 'sweep') {
      const { status: swept, executions, statementDigest } = await other.hold(holdId);
      expect(swept).toBe('uncertain');
      const answer = await other.gate.approvals.act(BOB, holdId, { action: act, executionId: executions[0]!.id, statementDigest, ...(act === 'settle_not_done' ? { reason: 'no effect seen' } : {}) });
      expect(answer).toMatchObject({ ok: true });
      await other.gate.workIdle();
    }
    settling.resolve();
    await copy.gate.workIdle();
    expect((await other.hold(holdId)).status).toBe(status);
    expect(ran()).toBe(runs);
    await charged(usage);
    expect((await story(other, holdId)).events).toEqual(['hold.decided: executing', ...events]);
    // The settlement is made once: nothing moves after it.
    await sweepLater();
    expect((await other.hold(holdId)).status).toBe(status);
    await charged(usage);
  }, TEST_TIMEOUT);

  it('the copy closes as it lands: nothing runs, and the hold is uncertain at its deadline, its usage charged', async () => {
    const { other, copy, holdId, decide, ran, charged, sweepLater } = await pending(ONCE);
    copy.lock.cut = true;
    expect(await copy.until(decide(copy))).toEqual(UNAVAILABLE);
    copy.gate.startClosing();
    const closed = copy.store.close({ timeoutMs: 20_000 });
    copy.lock.cut = false;
    await closed;
    await copy.gate.workIdle();
    expect((await other.hold(holdId)).status).toBe('executing');
    await sweepLater();
    expect((await other.hold(holdId)).status).toBe('uncertain');
    expect(ran()).toBe(0);
    await charged(WITH_HELD);
  }, TEST_TIMEOUT);

  it("an operator's run again: the hold is the same dead letter again, only the unsent run's usage is given back, and the operator can run it again", async () => {
    let answers = 0;
    // The call before the hold is answered, the first run never, and the run again is.
    const { other, copy, holdId, decide, ran, charged } = await pending(ONCE, () => ((answers += 1) === 2 ? new Promise<never>(() => undefined) : Promise.resolve(DONE)));
    expect(await decide(copy)).toEqual({ ok: true, status: 'executing' });
    await vi.waitFor(async () => expect((await other.hold(holdId)).status).toBe('uncertain'), { timeout: 20_000 });
    await copy.gate.settlementsIdle();
    const dead = await other.hold(holdId);
    const again = () => copy.gate.approvals.act(BOB, holdId, { action: 'redispatch', executionId: dead.executions[0]!.id, statementDigest: dead.statementDigest });
    copy.lock.cut = true;
    expect(await copy.until(again())).toEqual(UNAVAILABLE);
    copy.lock.cut = false;
    await copy.gate.settlementsIdle();
    const after = await other.hold(holdId);
    expect(after).toMatchObject({ status: 'uncertain', deadLetterUntil: dead.deadLetterUntil, executions: [dead.executions[0], { attempt: 2, outcome: 'failed', notSent: true }] });
    expect(ran()).toBe(1);
    await charged(WITH_HELD);
    const { evidence, events } = await story(other, holdId);
    expect(evidence.slice(-3)).toEqual(['dead_letter: dead_letter.redispatched', 'authorized: hold.run', NEVER_SENT]);
    expect(events.slice(-2)).toEqual(['hold.decided: executing', 'hold.uncertain: uncertain']);

    expect(await again()).toMatchObject({ ok: true, status: 'executing' });
    await vi.waitFor(async () => expect((await other.hold(holdId)).status).toBe('completed'), { timeout: 20_000 });
    expect(ran()).toBe(2);
    await charged({ calls: 3, measure: 202 });
  }, TEST_TIMEOUT);
});

/**
 * A success is answered once its record is queued, and the record rides the next flush (22-15). A compaction between the
 * two writes every record again under a new version, so the queued batch loses.
 */
describe('a success whose record is still queued when the journal is compacted', () => {
  const ONE = { calls: 1, measure: 2 };

  /** A call of `copy` whose tool has yet to answer. */
  const running = async (options: CopyOptions = {}) => {
    const at = home();
    const tool = later<CallToolResult>();
    const other = await startCopy(at, { answer: async () => DONE });
    const copy = await startCopy(at, { answer: () => tool.promise, ...options });
    const plan_handle = await other.plan();
    const told = copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    await vi.waitFor(async () => {
      await other.store.catchUp();
      expect((await other.store.readAfter(0, { limit: 1_000_000 })).filter((r) => r.kind === 'evidence' && r.record.phase === 'authorized')).toHaveLength(1);
    });
    let tries = 0;
    beforeSettling(copy.store, async () => void (tries += 1));
    /** The tool answers, and so does the call: its record is queued. */
    const answer = async (): Promise<void> => {
      tool.resolve(DONE);
      expect(await told).toBe('refunded');
    };
    return { other, copy, answer, tries: () => tries };
  };
  /** Such a call, answered: its record is queued behind a lock it can't have. */
  const answered = async (options: CopyOptions = {}) => {
    const { other, copy, answer, tries } = await running(options);
    copy.lock.cut = true;
    await answer();
    expect((await other.left()).final).toEqual({});
    return { other, copy, tries };
  };

  it.each([1, 2])('another copy compacts it %i time(s) first: the record is written on the new file, once, and the usage stays charged', async (times) => {
    const { other, copy, tries } = await answered();
    for (let i = 0; i < times; i += 1) {
      await other.compact();
      // The queued batch meets the new file, loses, and is queued again on it.
      await copy.store.catchUp();
      await vi.waitFor(() => expect(tries()).toBe(i + 2));
    }
    let idle = false;
    void copy.gate.settlementsIdle().then(() => (idle = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A shutdown, or a copy being replaced, waits until it is on disk.
    expect(idle).toBe(false);
    copy.lock.cut = false;
    await copy.gate.settlementsIdle();
    expect(tries()).toBe(times + 1);
    expect(await other.left()).toEqual({ plan: [ONE], windows: [ONE, ONE], unsettled: 0, final: { 'quota.completed': 1 }, decisions: 1 });
    // The call counts once in the copy's own usage figures, however often its record was queued.
    expect(copy.engine.analyticsView.events().filter((event) => event.type === 'call')).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('this copy compacts it: the queued record stays valid, and is written once', async () => {
    const { other, copy, answer, tries } = await running({ idleFlushMs: 600_000 });
    // Queued between the snapshot's draft and the write lock, and nothing flushes it before.
    await copy.compact(answer);
    expect((await other.left()).final).toEqual({});
    await copy.store.flush();
    await copy.gate.settlementsIdle();
    expect(tries()).toBe(1);
    expect(await other.left()).toEqual({ plan: [ONE], windows: [ONE, ONE], unsettled: 0, final: { 'quota.completed': 1 }, decisions: 1 });
  }, TEST_TIMEOUT);

  it('a watch copy\'s call, which reserves nothing: its record names no other, so it lands on the new file as it was queued', async () => {
    const { other, copy, answer, tries } = await running({ mode: 'watch' });
    // It has no handler timeout: it counts as unanswered until its tool answers.
    expect(copy.gate.undecided()).toBe(1);
    copy.lock.cut = true;
    await answer();
    expect(copy.gate.undecided()).toBe(0);
    await other.compact();
    await copy.store.catchUp();
    copy.lock.cut = false;
    await vi.waitFor(async () => expect((await other.left()).decisions).toBe(1), { timeout: 20_000 });
    expect(tries()).toBe(1);
  }, TEST_TIMEOUT);

  it('the store closes before it can be written: it ends, never made again, and the usage stays charged, as after a crash', async () => {
    const { other, copy, tries } = await answered();
    await copy.store.close({ timeoutMs: 50 });
    await copy.gate.settlementsIdle();
    expect(tries()).toBe(1);
    expect(await other.left()).toEqual({ plan: [ONE], windows: [ONE, ONE], unsettled: 1, final: {}, decisions: 0 });
  }, TEST_TIMEOUT);
});

describe('a check-back never hands out a result that is not on disk', () => {
  const RESULT = 'card declined';
  /** Two copies on one journal, and an approved run of `copy` whose tool has yet to answer. */
  const running = async (rule: object = {}) => {
    const at = home();
    const tool = later<CallToolResult>();
    const options = { answer: () => tool.promise, rule, testEndsWaits: true };
    const [copy, other] = [await startCopy(at, options), await startCopy(at, options)];
    const plan_handle = await copy.plan();
    const holdId = await copy.approved(plan_handle);
    // The other copy knows that the run's start is on disk, so what it answers below is about the run's end.
    await other.store.catchUp();
    await other.store.flushRead();
    const settled = async (by = copy) => void (await vi.waitFor(async () => expect((await by.hold(holdId)).status).toBe('failed'), { timeout: 20_000 }));
    return { copy, other, tool, plan_handle, holdId, settled, ask: (by = copy) => by.call(ALICE, TOOL, { hold_id: holdId }) };
  };
  /** The check-backs recorded so far: one record each. */
  const asked = async (by: Awaited<ReturnType<typeof startCopy>>): Promise<number> => {
    await by.store.catchUp();
    const records = await by.store.readAfter(0, { limit: 1_000_000 });
    return records.filter((r) => r.kind === 'evidence' && (r.record as unknown as CallerEvidenceRecord).rulesFired?.[0] === 'hold.check_back').length;
  };

  it('its settlement is queued, or written without its fsync: "approved and running" from the copy that ran it and from another; the result once it is on disk', async () => {
    for (const stage of ['write', 'sync'] as const) {
      const { copy, other, tool, settled, ask } = await running();
      const slow = later<void>();
      copy.disk[stage] = slow.promise;
      tool.resolve(FAILED);
      // This copy's view has the settlement; the other one's, only once it is written.
      await settled();
      if (stage === 'sync') await settled(other);
      const answers = [ask(), ask(other)];
      for (const answer of await copy.until(other.until(Promise.all(answers)))) expect(answer).toContain(HOLD_TEXTS.running);
      copy.disk[stage] = undefined;
      slow.resolve();
      await copy.gate.settlementsIdle();
      // The other copy sees what is written once its own queued record is.
      await other.store.flush();
      await other.store.catchUp();
      expect([await ask(), await ask(other)]).toEqual([RESULT, RESULT]);
      expect(await asked(copy)).toBe(4);
    }
  }, TEST_TIMEOUT);

  it('the fsync of its settlement fails: "approved and running", and the usage is still charged', async () => {
    const { copy, tool, settled, ask } = await running();
    const slow = later<void>();
    copy.disk.sync = slow.promise;
    tool.resolve(FAILED);
    await settled();
    const answer = ask();
    copy.disk.fails = true;
    slow.resolve();
    expect(await answer).toContain(HOLD_TEXTS.running);
    expect(await ask()).toContain(HOLD_TEXTS.running);
  }, TEST_TIMEOUT);

  it('its settlement loses to another copy\'s batch while the check-back waits behind it: "approved and running", and the result once it is made again', async () => {
    const { copy, other, tool, plan_handle, settled, ask } = await running();
    // The settlement's second try waits, so whatever is answered before it is about the one that lost.
    const again = later<void>();
    let tries = 0;
    beforeSettling(copy.store, async () => ((tries += 1) > 1 ? again.promise : undefined));
    copy.lock.cut = true;
    tool.resolve(FAILED);
    await settled();
    const asking = ask();
    // The other copy's call moves the plan first.
    expect(await other.call(ALICE, TOOL, { invoice_id: 'inv-2', amount: 5, plan_handle })).toBe(RESULT);
    copy.lock.cut = false;
    expect(await asking).toContain(HOLD_TEXTS.running);
    again.resolve();
    await copy.gate.settlementsIdle();
    expect(await ask()).toBe(RESULT);
  }, TEST_TIMEOUT);

  it('a hold that moves before every record of the check-back: read again 64 times, then "approved and running"', async () => {
    const { copy, tool, settled, holdId, ask } = await running();
    tool.resolve(FAILED);
    await settled();
    await copy.gate.settlementsIdle();
    const commit = copy.store.commit;
    const key = holdKeyOf(keys.content, holdId);
    let moved = 0;
    let times = 64;
    Object.assign(copy.store, {
      commit: async (batch: CommitBatch, opts?: CommitOptions) => {
        if (batch.expect?.[key] !== undefined && moved < times) {
          moved += 1;
          await commit({ put: { [key]: (await copy.store.get(key))!.value } });
        }
        return commit(batch, opts);
      },
    });
    expect(await ask()).toContain(HOLD_TEXTS.running);
    expect([moved, await asked(copy)]).toEqual([64, 0]);
    [moved, times] = [0, 63];
    expect(await ask()).toBe(RESULT);
    expect([moved, await asked(copy)]).toEqual([63, 1]);
    // 127 records to write, one after another.
  }, 5 * TEST_TIMEOUT);

  it('every other check-back is answered as before, on disk or not: held, running, and uncertain', async () => {
    const { copy, tool, ask, plan_handle, holdId } = await running(ONCE);
    await vi.waitFor(async () => expect((await copy.hold(holdId)).status).toBe('uncertain'), { timeout: 20_000 });
    const { hold_id } = JSON.parse(await copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 100, plan_handle })) as { hold_id: string };
    copy.lock.cut = true;
    // Each waits the durable wait for its own record, and then answers.
    expect(await copy.until(ask())).toContain(HOLD_TEXTS.uncertain);
    expect(JSON.parse(await copy.until(copy.call(ALICE, TOOL, { hold_id })))).toMatchObject({ status: 'held', hold_id });
    copy.lock.cut = false;
    tool.resolve(DONE);
  }, TEST_TIMEOUT);
});

describe('when a settlement ends without being made', () => {
  const RESERVED = { plan: [{ calls: 1, measure: 2 }], windows: [{ calls: 1, measure: 2 }, { calls: 1, measure: 2 }], unsettled: 1, final: {}, decisions: 0 };
  /** A tool that never answers, given 50 ms. */
  const SILENT = { answer: () => new Promise<never>(() => undefined), rule: { handlerTimeoutMs: 50 }, testEndsWaits: true };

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
    TEST_TIMEOUT,
  );

  it('the gate is closing: one that keeps losing is given up after a few more tries, and the whole usage stays reserved', async () => {
    const copy = await startCopy(home(), SILENT);
    const plan_handle = await copy.plan();
    const seen = rival(copy.store, Number.POSITIVE_INFINITY);
    const call = copy.call(ALICE, TOOL, { invoice_id: 'inv-1', amount: 2, plan_handle });
    // Open, it doesn't stop at 16 tries.
    // Each try is a flush.
    await vi.waitFor(() => expect(seen.lost).toBeGreaterThan(20), { timeout: 60_000 });
    const lost = seen.lost;
    copy.gate.startClosing();
    expect(await call).toMatch(/^Failed: the tool did not answer\./);
    expect(seen.lost - lost).toBeLessThanOrEqual(17);
    expect(await copy.left()).toEqual(RESERVED);
  }, 3 * TEST_TIMEOUT);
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

  it('a caller that comes once the first is done still waits for the one after it', async () => {
    const last = new Map<string, Promise<void>>();
    const inTurn = createTurns(last);
    const [one, two] = [later<void>(), later<void>()];
    const ran: string[] = [];
    const first = inTurn(['a'], () => one.promise);
    const second = inTurn(['a'], async () => {
      ran.push('second in');
      await two.promise;
      ran.push('second out');
    });
    one.resolve();
    await first;
    await vi.waitFor(() => expect(ran).toEqual(['second in']));
    const third = inTurn(['a'], async () => void ran.push('third'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toEqual(['second in']);
    two.resolve();
    await Promise.all([second, third]);
    expect(ran).toEqual(['second in', 'second out', 'third']);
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
