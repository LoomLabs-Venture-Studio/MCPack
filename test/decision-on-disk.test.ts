/**
 * A decision is answered only from what is on disk (QA of PR #52; ADR-003 §5.2
 * rule 6): a decision that this copy only has queued is never told, shown or
 * listed as made, however its batch ends.
 *
 * Real gates over the journal's file store, two or three copies in one process
 * that share the journal's locks. `cut`: a copy can't take the write lock, so
 * what it queues waits. `kill`: it writes nothing more, and its locks go, as
 * when its process dies. In processes of their own, through the approver API
 * and its CLI too: `test/multi-copy/decision-on-disk.multi.ts`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StrictSchema } from '../src/canonical.js';
import type { ApproverClient } from '../src/approver/client.js';
import { runApprovalConnector } from '../src/approver/connector.js';
import type { DeadLetterAction } from '../src/approvals/dead-letter.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { open, sealAd } from '../src/crypto/seal.js';
import { EvidenceBuffer, guardApprovals } from '../src/evidence/buffer.js';
import { createHoldEventDelivery } from '../src/events/delivery.js';
import { HOLD_WEBHOOK_HEADERS, holdWebhookSignature } from '../src/events/webhook.js';
import { createGate } from '../src/gate.js';
import type { GateOptions } from '../src/gate.js';
import { HOLD_TEXTS } from '../src/holds/check-back.js';
import { holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { prepareJournalDir } from '../src/journal/dir.js';
import { createFileStateStore, journalFailedLine } from '../src/journal/file-store.js';
import { createFileOps, nodeRawFs } from '../src/journal/fileops.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, UNAVAILABLE_TEXT } from '../src/pipeline/refusals.js';
import type { PlanHoldRecord } from '../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { journalSlotStore } from '../src/serve.js';
import { createGateClock } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, HoldEvent } from '../src/state/store.js';
import type { ToolDefinition } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { key, lockTable, person, ring } from './support/journal-gate.js';
import { PowerCut } from './support/power-cut.js';
import { testProofVerifier } from './support/proof-verifier.js';

const TOOL = 'issue_refund';
const SCHEMA: StrictSchema = { type: 'object', properties: { amount: { type: 'integer', minimum: 0 } }, required: ['amount'] };
const RULEBOOK = {
  version: 1,
  planApproverRole: 'finance',
  planCaps: { '*': { tools: { [TOOL]: { calls: 5_000, measure: 1_000_000_000 } }, maxExpiresInSeconds: 86_400 } },
  admission: { openPlans: 50, pendingHolds: 50, perMinute: 10_000, burst: 10_000, deploymentWide: 10_000 },
  tools: {
    [TOOL]: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'cents' },
      hold: { approvalThreshold: 900_000_000, when: [{ id: 'refund.large', arg: '/amount', op: 'gt', value: 99 }], approverRole: 'finance' },
      sideEffects: 'once',
      handlerTimeoutMs: 60_000,
      deadLetter: { role: 'ops', overrideRole: 'lead' },
    },
  },
} as unknown as Rulebook;

const AGENT = person('agent-1');
const [FIN1, FIN2, FIN3] = [person('fin-1'), person('fin-2'), person('fin-3')];
/** Operator 1 or 2; one who settles as not done, without proof, has the override role. */
const operator = (n: 1 | 2, action?: DeadLetterAction['action']): Principal => person(`${action === 'settle_not_done' ? 'lead' : 'op'}-${n}`);
const keys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };

const UNAVAILABLE = { ok: false, reason: 'journal_unavailable' };
const DECIDED = { ok: false, reason: 'already_decided' };
/**
 * The durable wait of a copy whose test is about what it answers then; and one that no batch that lands outlasts.
 * Nothing that only sets a scene waits {@link SHORT}: one `fsync` of a slow disk can be longer.
 */
const SHORT = 300;
const LONG = 30_000;
/** As long as {@link LONG}, and a delay of its own, so that {@link shortFromNow} can tell its timers apart. */
const CUTTABLE = LONG + 1;
const TIMEOUT = 120_000;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Answer = 'refunded' | 'declined';

/**
 * From now until the returned call, a wait that a copy started with {@link CUTTABLE} begins is {@link SHORT}: for a
 * copy that must first set the scene with a real `fsync`, and only then answer after the short wait.
 */
function shortFromNow(): () => void {
  const real = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => real(run, ms === CUTTABLE ? SHORT : ms)) as typeof setTimeout);
  return () => spy.mockRestore();
}

/**
 * The copies of one deployment: one journal and its locks. `modelled`: on the disk of `support/power-cut.ts`, which drops
 * what wasn't fsynced; `after`: on what such a one leaves when the power goes now.
 */
function deployment(options: { readonly modelled?: boolean; readonly after?: { readonly journal: string; readonly disk?: PowerCut | undefined } } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcpack-decided-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, 'journal');
  if (options.modelled === true) mkdirSync(journal, { mode: 0o700 });
  if (options.after !== undefined) PowerCut.restore(options.after.disk!.cut(), options.after.journal, journal);
  const disk = options.modelled === true ? new PowerCut([journal]) : undefined;
  const table = lockTable();
  /** The runs of each hold, over every copy. */
  const runs = new Map<string, number>();
  const start = async (durableWaitTimeoutMs = SHORT, answer: () => Answer = () => 'refunded', options: { readonly gate?: Partial<GateOptions>; readonly served?: boolean } = {}) => {
    const roles = snapshotRoleConfig({ agent: { tools: [TOOL] }, finance: { tools: [] }, ops: { tools: [] }, lead: { tools: [] } }, [TOOL], { mode: 'enforce', allowAll: false });
    const definitions = [{ name: TOOL, description: 'Refund', inputSchema: SCHEMA }] as unknown as readonly ToolDefinition[];
    const rb = normaliseRulebook(RULEBOOK, { tools: definitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
    // `sync`: this copy's flushes wait for it before their fsync, and count in `syncing`; `write`: the same before their
    // writes, in `writes`. `late`: its clock is this many ms ahead. `reads`: called before each read of the gate's. `tool`:
    // what the tool answers, instead of `answer`.
    const state: {
      cut: boolean; dead: boolean; failsFsync: boolean; sync?: Promise<void> | undefined; syncing: number; write?: Promise<void> | undefined; writes: number;
      late: number; reads?: ((key: string) => unknown) | undefined; tool?: Promise<Answer> | undefined;
    } = { cut: false, dead: false, failsFsync: false, syncing: 0, writes: 0, late: 0 };
    const view = disk?.view();
    const raw = view?.raw ?? nodeRawFs;
    const writing = new Set<Promise<unknown>>();
    /** What the store tells the operator. */
    const lines: string[] = [];
    const alive = <A extends unknown[], T>(run: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
      if (state.dead) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      const done = run(...args);
      writing.add(done);
      return done.finally(() => writing.delete(done));
    };
    const fsync = async (fd: number): Promise<void> => {
      state.syncing += 1;
      await state.sync;
      if (state.failsFsync) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return raw.fsync(fd);
    };
    const write: typeof raw.write = async (...args) => {
      state.writes += 1;
      await state.write;
      return raw.write(...args);
    };
    const fileOps = createFileOps({ ...raw, write: alive(write), fsync: alive(fsync) });
    const locks = table.provider();
    const clock = createGateClock({ wall: () => Date.now() + state.late });
    const store = createFileStateStore({
      dir: await prepareJournalDir(journal, { fileOps }),
      fileOps,
      locks: { ...locks, tryExclusive: (name) => !((state.cut || state.dead) && name === 'write') && locks.tryExclusive(name) },
      clock,
      setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
      identity: { generation: 1, fingerprint: `sha384:${'f'.repeat(96)}`, manifest: null, mode: 'enforce' },
      policyHash: policyHash(rb),
      durableWaitTimeoutMs,
      closeTimeoutMs: 1_000,
      log: (line) => lines.push(line),
    });
    await store.open();
    const engine = new MCPackEngine(definitions, { roles });
    // `served`: the gate's commits and its approvals go through the guards that a served copy has for a failed journal.
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    const gateStore = options.served === true ? journalSlotStore({ store }, clock, buffer) : store;
    const gate = createGate({
      mode: 'enforce',
      engine,
      roles,
      roleOf: (p) => (p.subject.startsWith('fin') ? 'finance' : p.subject.startsWith('op') ? 'ops' : p.subject.startsWith('lead') ? 'lead' : 'agent'),
      backend: {
        call: async (_tool: string, _args: unknown, ctx: { readonly holdId?: string }) => {
          if (ctx.holdId !== undefined) runs.set(ctx.holdId, (runs.get(ctx.holdId) ?? 0) + 1);
          const text = (await state.tool) ?? answer();
          return { content: [{ type: 'text', text }], ...(text === 'declined' ? { isError: true } : {}) };
        },
      } as never,
      toolNames: new Set([TOOL]),
      serverInfo: { name: 'decided-test', version: '0.0.0' },
      schemas: new Map([[TOOL, SCHEMA]]),
      rulebook: rb,
      policyHash: policyHash(rb),
      store: { ...gateStore, get: async (name, o) => (await state.reads?.(name), gateStore.get(name, o)) },
      contentKey: () => keys.content,
      principalKey: () => keys.principal,
      requestKey: () => keys.request,
      holdSweepMs: 0,
      ...options.gate,
    });
    const stop = async (): Promise<void> => {
      gate.destroy();
      engine.destroy();
      await store.close({ timeoutMs: state.dead ? 0 : 1_000 });
      locks.close();
    };
    cleanups.push(stop);
    /** As a process that dies: what it was writing is written or not, nothing after it is, and then its locks go. */
    const kill = async (): Promise<void> => {
      state.dead = true;
      void view?.kill();
      await Promise.allSettled([...writing]);
      locks.close();
    };
    const call = async (tool: string, args: Record<string, unknown>) => textOf(await gate.callTool(AGENT, tool, args, new AbortController().signal));
    const approvals = options.served === true ? guardApprovals(gate.approvals, buffer) : gate.approvals;
    return {
      gate,
      store,
      state,
      lines,
      disk: view!,
      stop,
      kill,
      declare: async (args: object = {}) => JSON.parse(await call('declare_intent', { goal: 'refund', tools: [TOOL], ...args })) as { plan_handle: string; hold_id?: string },
      /** What the agent is answered to a call under a plan, without the decision's ID. */
      ask: async (plan_handle: string, amount = 100): Promise<string> => (await call(TOOL, { amount, plan_handle })).replace(/^([^{].*) \(decision .*/, '$1'),
      /** Another `amount` is another hold: the same call again gets the hold that is still pending. */
      hold: async (plan_handle: string, amount = 100): Promise<string> => (JSON.parse(await call(TOOL, { amount, plan_handle })) as { hold_id: string }).hold_id,
      /** The hold's record: with this copy's queued writes, or as another copy finds it. */
      record: async (holdId: string, onDisk = false) => (await store.get<CallHoldRecord>(holdKeyOf(keys.content, holdId), { fresh: true, onDisk }))!.value,
      async decide(by: Principal, holdId: string, decision: 'approve' | 'deny') {
        const { statementDigest } = await this.record(holdId);
        return approvals.decide(by, holdId, { decision, statementDigest });
      },
      async act(by: 1 | 2, holdId: string, action: DeadLetterAction['action'], executionId: string) {
        const { statementDigest } = await this.record(holdId);
        return approvals.act(operator(by, action), holdId, { action, executionId, statementDigest, ...(action === 'settle_not_done' ? { reason: 'no effect seen' } : {}) });
      },
      /** Operator `by`, without the override role, settles `executionId` as not done, with a proof. */
      async prove(by: 1 | 2, holdId: string, executionId: string) {
        const { statementDigest } = await this.record(holdId);
        return approvals.act(operator(by), holdId, { action: 'settle_not_done', executionId, statementDigest, proofRef: 'ref-1' });
      },
      /** What the agent is told when it checks back. */
      told: (holdId: string): Promise<string> => call(TOOL, { hold_id: holdId }),
      /** What an approver and an operator are shown of the hold. */
      async shown(holdId: string) {
        const view = await approvals.get(FIN1!, holdId);
        const dead = await approvals.deadLetter(operator(1), holdId);
        return {
          view: view?.status,
          decided: view?.decided?.decision,
          reviewable: view?.statement !== undefined && view.request !== undefined,
          pending: (await approvals.list(FIN1!, { status: 'pending' })).holds.some((h) => h.holdId === holdId),
          runs: dead?.executions.map((e) => e.outcome),
          deadListed: (await approvals.deadLetters(operator(1))).items.some((d) => d.holdId === holdId),
        };
      },
      /** Resolves once this copy has a decision on the hold queued. */
      queued: (holdId: string) =>
        vi.waitFor(async () => expect((await store.get(holdKeyOf(keys.content, holdId)))!.version).toBeLessThan(0), { timeout: 20_000, interval: 1 }),
    };
  };
  return { dir, journal, disk, start, runs };
}
type Copy = Awaited<ReturnType<ReturnType<typeof deployment>['start']>>;

/**
 * `copy` knows that all there is now is on disk. A view flushes what another copy wrote, within the copy's durable wait:
 * with {@link SHORT}, one slow `fsync` would fail a view whose test is about something else.
 */
async function settledFor(copy: Copy): Promise<void> {
  await copy.store.catchUp();
  await copy.store.flushRead();
}

/** A hold that the copy `copy` can decide, and `other` watches. */
async function held(wait?: number, answer?: () => Answer, modelled = false) {
  const d = deployment({ modelled });
  const other = await d.start(LONG);
  const copy = await d.start(wait, answer);
  const holdId = await other.hold((await other.declare()).plan_handle);
  if (!modelled) await settledFor(copy);
  return { d, other, copy, holdId };
}

/**
 * The same, a dead letter: its approved run ended in an error. `run`: that run. A third copy, with the long wait,
 * makes it; `copy` starts afterwards.
 */
async function deadLetter(wait?: number, modelled = false) {
  const d = deployment({ modelled });
  const other = await d.start(LONG);
  const maker = await d.start(LONG, () => 'declined');
  const holdId = await other.hold((await other.declare()).plan_handle);
  expect(await maker.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
  await maker.gate.workIdle();
  const { status, executions } = await other.record(holdId);
  expect(status).toBe('uncertain');
  const copy = await d.start(wait, () => 'declined');
  return { d, other, copy, holdId, run: executions[0]!.id };
}

const PENDING = { view: 'pending', decided: undefined, reviewable: true, pending: true, runs: undefined, deadListed: false };

describe('the store', () => {
  it('a batch that puts nothing resolves once what it expects is on disk, takes no lock and writes nothing', async () => {
    const copy = await deployment().start(SHORT);
    const { store, state } = copy;
    // Only the scene: on a slow disk the short wait ends first, and the batch lands all the same.
    await store.commit({ put: { a: 1, gone: 1 } });
    await store.flush();
    const at = async (name: string) => (await store.get(name))?.version ?? 0;
    const { flushes } = store.journalMetrics();
    state.cut = true;
    // Nothing of it is queued: at once.
    expect(await store.commit({ expect: { a: await at('a'), none: 0 }, put: {} })).toEqual({ ok: true });
    expect(await store.commit({ expect: { a: 0 }, put: {} })).toEqual({ ok: false, conflict: 'version:a' });
    // Queued: a write, a delete and a second write over the first.
    void store.commit({ put: { a: 2 } });
    void store.commit({ put: { gone: null } });
    void store.commit({ put: { b: 1 } });
    expect([(await store.get('a'))?.value, (await store.get('a', { onDisk: true }))?.value, await store.get('gone'), (await store.get('gone', { onDisk: true }))?.value]).toEqual([2, 1, undefined, 1]);
    expect(await store.get('b', { onDisk: true, fresh: true })).toBeUndefined();
    const listed = async (onDisk: boolean) => {
      const out: string[] = [];
      for await (const [name, { value }] of store.scan('', { onDisk })) if (['a', 'b', 'gone'].includes(name)) out.push(`${name}=${String(value)}`);
      return out;
    };
    expect([await listed(false), await listed(true)]).toEqual([['a=2', 'b=1'], ['a=1', 'gone=1']]);
    const all = { a: await at('a'), b: await at('b'), gone: 0 };
    expect(await store.commit({ expect: all, put: {} })).toEqual({ ok: false, conflict: 'durable_timeout' });
    expect(store.journalMetrics().flushes).toBe(flushes);
    state.cut = false;
    await store.flush();
    expect(await store.commit({ expect: all, put: {} })).toEqual({ ok: true });
  }, TIMEOUT);

  it('it waits for every batch, and names the key of one that is never written', async () => {
    const d = deployment();
    const [other, copy] = [await d.start(LONG), await d.start(LONG)];
    await other.store.commit({ put: { x: 1, y: 1 } });
    const at = async (name: string) => (await copy.store.get(name, { fresh: true }))!.version;
    copy.state.cut = true;
    const x = await at('x');
    void copy.store.commit({ expect: { x }, put: { x: 2 } });
    void copy.store.commit({ put: { z: 1 } });
    const both = copy.store.commit({ expect: { x: await at('x'), z: await at('z') }, put: {} });
    const landed = copy.store.commit({ expect: { z: await at('z') }, put: {} });
    await other.store.commit({ put: { x: 3 } });
    copy.state.cut = false;
    expect(await both).toEqual({ ok: false, conflict: 'version:x' });
    expect(await landed).toEqual({ ok: true });
  }, TIMEOUT);

  it('it waits for the last of them when they are flushed one after another', async () => {
    const { store, state } = await deployment().start(LONG);
    const gates = [0, 1].map(() => {
      let open!: () => void;
      return { shut: new Promise<void>((resolve) => (open = resolve)), open };
    });
    const reached = (n: number) => vi.waitFor(() => expect(state.syncing).toBe(n), { timeout: 20_000, interval: 1 });
    state.syncing = 0;
    state.sync = gates[0]!.shut;
    const first = store.commit({ put: { a: 1 } });
    await reached(1);
    const second = store.commit({ put: { b: 1 } });
    let settled = false;
    const asked = store.commit({ expect: { a: (await store.get('a'))!.version, b: (await store.get('b'))!.version }, put: {} }).finally(() => (settled = true));
    state.sync = gates[1]!.shut;
    gates[0]!.open();
    expect(await first).toEqual({ ok: true });
    await reached(2);
    expect(settled).toBe(false);
    gates[1]!.open();
    expect([await second, await asked]).toEqual([{ ok: true }, { ok: true }]);
  }, TIMEOUT);
});

describe('an answer that a hold is decided', () => {
  const ASKED = [
    ['its repeat', FIN1, 'same'],
    ["another approver's approval", FIN2, 'approve'],
    ["another approver's denial", FIN2, 'deny'],
  ] as const;

  describe.each(['approve', 'deny'] as const)("while this copy's '%s' is queued", (first) => {
    it.each(ASKED)('%s: journal_unavailable while it waits; the view and the lists show the hold as pending; if the copy dies, another approver decides', async (_, by, asks) => {
      const { d, copy, holdId } = await held();
      const decision = asks === 'same' ? first : asks;
      copy.state.cut = true;
      expect(await copy.decide(FIN1!, holdId, first)).toEqual(UNAVAILABLE);
      expect(await copy.decide(by!, holdId, decision)).toEqual(UNAVAILABLE);
      expect(await copy.shown(holdId)).toEqual(PENDING);
      await copy.kill();
      const next = await d.start(LONG);
      expect(await next.shown(holdId)).toEqual(PENDING);
      expect(await next.decide(FIN3!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
      await next.gate.workIdle();
      expect(d.runs.get(holdId)).toBe(1);
    }, TIMEOUT);

    it.each(ASKED)('%s waits for it, and is answered once it lands', async (_, by, asks) => {
      const { d, copy, other, holdId } = await held(LONG);
      copy.state.cut = true;
      const decided = copy.decide(FIN1!, holdId, first);
      await copy.queued(holdId);
      let settled = false;
      const asked = copy.decide(by!, holdId, asks === 'same' ? first : asks).finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      copy.state.cut = false;
      const status = first === 'approve' ? 'executing' : 'denied';
      expect([await decided, await asked]).toEqual([{ ok: true, status }, asks === 'same' ? { ok: true, status } : DECIDED]);
      await copy.gate.workIdle();
      expect((await other.record(holdId)).status).toBe(first === 'approve' ? 'completed' : 'denied');
      expect(d.runs.get(holdId) ?? 0).toBe(first === 'approve' ? 1 : 0);
    }, TIMEOUT);

    it.each(ASKED)("%s is decided afresh when another copy's decision comes first", async (_, by, asks) => {
      const { copy, other, holdId } = await held(LONG);
      copy.state.cut = true;
      const decided = copy.decide(FIN1!, holdId, first);
      await copy.queued(holdId);
      const asked = copy.decide(by!, holdId, asks === 'same' ? first : asks);
      expect(await other.decide(FIN3!, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
      copy.state.cut = false;
      expect([await decided, await asked]).toEqual([DECIDED, DECIDED]);
      expect((await other.record(holdId)).decided).toMatchObject({ decision: 'deny' });
    }, TIMEOUT);
  });

  it('journal_unavailable when the disk fails under it', async () => {
    const { copy, holdId } = await held(LONG);
    copy.state.cut = true;
    const decided = copy.decide(FIN1!, holdId, 'deny');
    await copy.queued(holdId);
    const asked = Promise.all([copy.decide(FIN1!, holdId, 'deny'), copy.decide(FIN2!, holdId, 'approve')]);
    copy.state.failsFsync = true;
    copy.state.cut = false;
    expect([await decided, ...(await asked)]).toEqual([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
    // The copy says once that it is the one to stop.
    expect(copy.lines).toEqual([journalFailedLine(copy.store.writerNumber, { op: 'fsync', code: 'EIO', message: 'EIO' })]);
    expect(copy.lines[0]).toBe(
      `MCPack: the journal's flush failed (EIO). This copy (writer ${copy.store.writerNumber}, pid ${process.pid}) stopped writing and keeps the write lock: ` +
        'every copy on this journal refuses gated calls until this one is stopped.',
    );
  }, TIMEOUT);

  it('a write that fails: the same line, with its cause; one that fails while the copy closes, whose lock then goes, is not said', async () => {
    const [failing, closing] = [await deployment().start(LONG), await deployment().start(LONG)];
    for (const { state } of [failing, closing]) state.write = Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
    for (const { state } of [failing, closing]) state.write!.catch(() => undefined);
    await expect(failing.store.commit({ put: { a: 1 } })).rejects.toThrow('write: ENOSPC');
    expect(failing.lines).toEqual([expect.stringMatching(/^MCPack: a write to the journal failed \(ENOSPC: no space left on device, write\)\. This copy /)]);
    void closing.store.commit({ put: { a: 1 } }, { durable: false }).catch(() => undefined);
    await closing.store.close();
    expect(closing.lines).toEqual([]);
  }, TIMEOUT);

  it('the end of a run is told and shown once it is on disk, and the hold is running until then', async () => {
    const t = await held(LONG);
    const { copy, holdId } = t;
    // The run's end can't be written: the lock is cut from inside the tool.
    const cut = await t.d.start(CUTTABLE, () => ((cutter.state.cut = true), 'refunded'));
    const cutter: Copy = cut;
    expect(await cut.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await vi.waitFor(async () => expect((await cut.record(holdId)).status).toBe('completed'), { timeout: 20_000 });
    expect(await cut.shown(holdId)).toMatchObject({ view: 'executing', decided: 'approve', pending: false });
    const restore = shortFromNow();
    cleanups.push(restore);
    expect(await cut.decide(FIN1!, holdId, 'approve')).toEqual(UNAVAILABLE);
    restore();
    cut.state.cut = false;
    await cut.gate.workIdle();
    for (const by of [cut, copy]) expect(await by.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'completed' });
    expect(await cut.shown(holdId)).toMatchObject({ view: 'completed' });
  }, TIMEOUT);

  it("a plan hold: its approval is not told or shown while it is queued; one that ends for its plan is expired only on disk", async () => {
    const { copy, other } = await held();
    const planHold = async () => (await other.declare({ limits: { [TOOL]: { max_calls: 6_000 } } })).hold_id!;
    const [approved, gone] = [await planHold(), await planHold()];
    const shown = async (holdId: string) => {
      const view = await copy.gate.approvals.get(FIN1!, holdId);
      return [view?.status, view?.decided?.decision, view?.statement !== undefined];
    };
    const { planKey } = (await other.record(gone)) as unknown as PlanHoldRecord;
    expect(await other.store.commit({ put: { [planKey]: null } })).toEqual({ ok: true });
    await settledFor(copy);
    copy.state.cut = true;
    expect(await copy.decide(FIN1!, approved, 'approve')).toEqual(UNAVAILABLE);
    expect([await copy.decide(FIN1!, approved, 'approve'), await copy.decide(FIN2!, approved, 'deny'), await shown(approved)]).toEqual([UNAVAILABLE, UNAVAILABLE, ['pending', undefined, true]]);
    expect([await copy.decide(FIN1!, gone, 'approve'), await shown(gone)]).toEqual([UNAVAILABLE, ['pending', undefined, true]]);
    copy.state.cut = false;
    await copy.store.flush();
    expect([await copy.decide(FIN1!, approved, 'approve'), await shown(approved)]).toEqual([{ ok: true, status: 'approved' }, ['approved', 'approve', false]]);
    expect([await copy.decide(FIN1!, gone, 'approve'), (await shown(gone))[0]]).toEqual([DECIDED, 'expired']);
  }, TIMEOUT);

  it('a connector whose decision is only queued is shown the hold as pending at the retry, and presents it again', async () => {
    const { d, copy, holdId } = await held();
    let by: Copy = copy;
    const { approvals } = { approvals: { get: (id: string) => by.gate.approvals.get(FIN1!, id) } };
    const presented: string[] = [];
    const secret = Buffer.alloc(32, 7);
    const connector = runApprovalConnector({
      connector: { present: async (view: { readonly status: string }) => (presented.push(view.status), { decision: 'approve' }) } as never,
      client: {
        getHold: approvals.get,
        listHolds: (filter: object) => by.gate.approvals.list(FIN1!, filter),
        decide: (id: string, request: never) => by.gate.approvals.decide(FIN1!, id, request),
      } as unknown as ApproverClient,
      receiver: { keyRing: { active: { id: 'wh-1', key: secret } } as never },
    });
    const events: HoldEvent[] = [];
    for await (const [, entry] of copy.store.scan('outbox/', { fresh: true })) if ((entry.value as HoldEvent).holdId === holdId) events.push({ ...(entry.value as HoldEvent), seq: entry.version });
    // Each delivery is signed at a time of its own, as the gate's redeliveries are: the same signature again is a replay.
    let sent = 0;
    const deliver = (missed = 0) => {
      const body = Buffer.from(JSON.stringify({ events: missed > 0 ? [] : events, missed }), 'utf8');
      const timestamp = Math.floor(Date.now() / 1000) + (sent += 1);
      const headers = { [HOLD_WEBHOOK_HEADERS.timestamp]: String(timestamp), [HOLD_WEBHOOK_HEADERS.keyId]: 'wh-1', [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(secret, timestamp, body) };
      return connector.receive({ headers, body });
    };
    copy.state.cut = true;
    expect([await deliver(), await deliver(), await deliver(1)]).toEqual([500, 500, 500]);
    expect(presented).toEqual(['pending', 'pending', 'pending']);
    await copy.kill();
    by = await d.start(LONG);
    expect(await deliver()).toBe(204);
    await by.gate.workIdle();
    expect([presented.length, (await by.record(holdId)).status, d.runs.get(holdId)]).toEqual([4, 'completed', 1]);
  }, TIMEOUT);
});

describe('an answer that a hold is expired', () => {
  /** Past the time of every hold made under {@link brief}. */
  const OVER = 61_000;
  /** Copies `a` and `b` that can decide a hold with a minute left, and `other`. */
  const brief = async (waits: readonly [number, number], options?: { readonly served?: boolean }) => {
    const d = deployment();
    const [other, a, b] = [await d.start(LONG), await d.start(waits[0], undefined, options), await d.start(waits[1])];
    const { plan_handle } = await other.declare({ expires_in_seconds: 60 });
    const holdId = await other.hold(plan_handle);
    for (const copy of [a, b]) await settledFor(copy);
    return { d, other, a, b, plan_handle, holdId };
  };

  it("journal_unavailable while another copy's approval, made in time, is on its way to the disk; then it lands and runs", async () => {
    const { d, other, a, b, holdId } = await brief([SHORT, LONG]);
    let open!: () => void;
    b.state.write = new Promise<void>((resolve) => (open = resolve));
    const { writes } = b.state;
    const approved = b.decide(FIN1!, holdId, 'approve');
    await vi.waitFor(() => expect(b.state.writes).toBeGreaterThan(writes), { timeout: 20_000, interval: 1 });
    a.state.late = b.state.late = OVER;
    expect(await a.decide(FIN2!, holdId, 'deny')).toEqual(UNAVAILABLE);
    expect((await a.gate.approvals.get(FIN2!, holdId))?.status).toBe('pending');
    // The agent isn't told either that it expired and did not run.
    expect(await said(a, holdId)).toBe('held');
    open();
    expect(await approved).toEqual({ ok: true, status: 'executing' });
    await b.gate.workIdle();
    await settledFor(a);
    expect(await a.decide(FIN2!, holdId, 'deny')).toEqual(DECIDED);
    expect([(await other.record(holdId)).status, d.runs.get(holdId)]).toEqual(['completed', 1]);
  }, TIMEOUT);

  it("journal_unavailable while another copy's denial, made in time, is still queued; expired once that is on disk", async () => {
    const { other, a, b, plan_handle, holdId } = await brief([SHORT, SHORT]);
    const second = await other.hold(plan_handle, 101);
    a.state.cut = b.state.cut = true;
    expect(await b.decide(FIN1!, holdId, 'deny')).toEqual(UNAVAILABLE);
    a.state.late = b.state.late = OVER;
    for (const id of [holdId, second]) expect(await a.decide(FIN2!, id, 'approve')).toEqual(UNAVAILABLE);
    b.state.cut = false;
    await b.store.flush();
    a.state.cut = false;
    await a.store.flush();
    expect([(await other.record(holdId)).status, (await other.record(second)).status]).toEqual(['denied', 'expired']);
    expect(await a.decide(FIN2!, holdId, 'approve')).toEqual(DECIDED);
    const third = await brief([LONG, LONG]);
    third.a.state.late = OVER;
    expect(await third.a.decide(FIN2!, third.holdId, 'approve')).toEqual({ ok: false, reason: 'expired' });
    expect((await third.other.record(third.holdId)).status).toBe('expired');
  }, TIMEOUT);

  it.each([['a gate alone', false], ['a served copy', true]] as const)('journal_unavailable after the disk failed under an approval made in time, which the next copy finds (%s)', async (_, served) => {
    const { d, a, holdId } = await brief([SHORT, SHORT], { served });
    a.state.failsFsync = true;
    expect(await a.decide(FIN1!, holdId, 'approve')).toEqual(UNAVAILABLE);
    a.state.late = OVER;
    expect(await a.decide(FIN2!, holdId, 'deny')).toEqual(UNAVAILABLE);
    await a.kill();
    expect((await (await d.start(LONG)).record(holdId)).status).toBe('executing');
  }, TIMEOUT);

  it('a plan hold: the same', async () => {
    const { other, a } = await brief([SHORT, SHORT]);
    const holdId = (await other.declare({ limits: { [TOOL]: { max_calls: 6_000 } }, expires_in_seconds: 60 })).hold_id!;
    a.state.cut = true;
    a.state.late = OVER;
    expect(await a.decide(FIN1!, holdId, 'approve')).toEqual(UNAVAILABLE);
    expect(await other.decide(FIN2!, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
    a.state.cut = false;
    await settledFor(a);
    expect(await a.decide(FIN1!, holdId, 'approve')).toEqual(DECIDED);
  }, TIMEOUT);
});

describe('a view whose hold is decided between its reads', () => {
  /** Runs `then` once, when the copy is about to read the hold's request: after it read the hold itself. */
  const between = (copy: Copy, holdId: string, then: () => Promise<unknown>): void => {
    copy.state.reads = async (name) => {
      if (name !== requestKeyOf(holdKeyOf(keys.content, holdId))) return;
      copy.state.reads = undefined;
      await then();
    };
  };

  it.each(['get', 'list', "list of 'pending'"] as const)('a hold (%s): shown as it is after the decision', async (how) => {
    const { other, copy, holdId } = await held(LONG);
    between(copy, holdId, () => other.decide(FIN3!, holdId, 'deny'));
    const { approvals } = copy.gate;
    const seen = how === 'get' ? [(await approvals.get(FIN1!, holdId))!] : (await approvals.list(FIN1!, how === 'list' ? {} : { status: 'pending' })).holds;
    expect(copy.state.reads).toBeUndefined();
    expect(seen.map((v) => [v.status, v.decided?.decision])).toEqual(how === "list of 'pending'" ? [] : [['denied', 'deny']]);
  }, TIMEOUT);

  it('a dead letter, alone and in the list', async () => {
    const { other, copy, holdId, run } = await deadLetter(LONG);
    const second = await other.hold((await other.declare()).plan_handle, 101);
    expect(await copy.decide(FIN1!, second, 'approve')).toEqual({ ok: true, status: 'executing' });
    await copy.gate.workIdle();
    between(copy, holdId, () => other.act(1, holdId, 'settle_done', run));
    expect((await copy.gate.approvals.deadLetter(operator(1), holdId))?.status).toBe('completed');
    const secondRun = (await other.record(second)).executions[0]!.id;
    between(copy, second, () => other.act(1, second, 'settle_done', secondRun));
    expect((await copy.gate.approvals.deadLetters(operator(1))).items).toEqual([]);
    expect(copy.state.reads).toBeUndefined();
  }, TIMEOUT);

  it('one whose request is gone though it is pending is read again three times, then shown as read', async () => {
    const { copy, holdId } = await held(LONG);
    const holdKey = holdKeyOf(keys.content, holdId);
    expect(await copy.store.commit({ put: { [requestKeyOf(holdKey)]: null } })).toEqual({ ok: true });
    let reads = 0;
    copy.state.reads = (name) => void (reads += name === holdKey ? 1 : 0);
    const view = await copy.gate.approvals.get(FIN1!, holdId);
    expect([view?.status, view?.statement, reads]).toEqual(['pending', undefined, 4]);
  }, TIMEOUT);
});

describe("an answer about a dead letter's action", () => {
  const ACTIONS = [
    ['settle_done', 'completed'],
    ['settle_not_done', 'not_done'],
    ['redispatch', 'executing'],
  ] as const;

  it.each(ACTIONS)('%s: journal_unavailable while it is queued, to its operator and to another; the view shows the dead letter', async (action, _status) => {
    const { d, copy, holdId, run } = await deadLetter();
    const dead = { view: 'uncertain', runs: ['uncertain'], deadListed: true };
    copy.state.cut = true;
    expect(await copy.act(1, holdId, action, run)).toEqual(UNAVAILABLE);
    for (const [by, what] of [[1, action], [2, action], [2, 'settle_done'], [2, 'redispatch']] as const) expect(await copy.act(by, holdId, what, run)).toEqual(UNAVAILABLE);
    expect(await copy.shown(holdId)).toMatchObject(dead);
    await copy.kill();
    const next = await d.start(LONG);
    expect(await next.shown(holdId)).toMatchObject(dead);
    expect(await next.act(2, holdId, 'settle_done', run)).toEqual({ ok: true, status: 'completed' });
  }, TIMEOUT);

  it.each(ACTIONS)('%s: its repeat and another action wait for it, and are answered once it lands', async (action, status) => {
    const { copy, holdId, run } = await deadLetter(LONG);
    copy.state.cut = true;
    const acted = copy.act(1, holdId, action, run);
    await copy.queued(holdId);
    const asked = Promise.all([copy.act(1, holdId, action, run), copy.act(2, holdId, 'settle_not_done', run), copy.act(2, holdId, 'redispatch', run)]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    copy.state.cut = false;
    const [repeat, settle, again] = await asked;
    expect([await acted, repeat]).toMatchObject([{ ok: true, status }, { ok: true, status }]);
    if (action === 'redispatch') expect([settle, again]).toEqual([{ ok: true, status: expect.any(String) as string }, { ok: false, reason: 'stale_execution' }]);
    else expect([settle, again]).toEqual([DECIDED, DECIDED]);
  }, TIMEOUT);

  it("a settlement that loses to another copy's: its repeat is decided afresh", async () => {
    const { copy, other, holdId, run } = await deadLetter(LONG);
    copy.state.cut = true;
    const acted = copy.act(1, holdId, 'settle_done', run);
    await copy.queued(holdId);
    const asked = copy.act(1, holdId, 'settle_done', run);
    expect(await other.act(2, holdId, 'settle_not_done', run)).toEqual({ ok: true, status: 'not_done' });
    copy.state.cut = false;
    expect([await acted, await asked]).toEqual([DECIDED, DECIDED]);
  }, TIMEOUT);

  it('a last attempt that is only queued is not told as spent', async () => {
    const { copy, other, holdId, run } = await deadLetter();
    const record = await copy.record(holdId);
    copy.state.cut = true;
    const executions = Array.from({ length: 8 }, (_, i) => ({ ...record.executions[0]!, attempt: i + 1, id: i === 7 ? run : `exe_${i}` }));
    void copy.store.commit({ put: { [holdKeyOf(keys.content, holdId)]: { ...record, executions } } }).catch(() => undefined);
    expect(await copy.act(1, holdId, 'redispatch', run)).toEqual(UNAVAILABLE);
    expect(await other.act(1, holdId, 'redispatch', run)).toMatchObject({ ok: true, status: 'executing' });
  }, TIMEOUT);

  it('a request that a queued batch deletes is not told as deleted, and is still shown', async () => {
    const { copy, other, holdId, run } = await deadLetter();
    copy.state.cut = true;
    void copy.store.commit({ put: { [requestKeyOf(holdKeyOf(keys.content, holdId))]: null } }).catch(() => undefined);
    expect(await copy.act(1, holdId, 'redispatch', run)).toEqual(UNAVAILABLE);
    // The tool has no verifier, so what becomes of the request changes nothing for a proof.
    expect(await copy.prove(2, holdId, run)).toEqual({ ok: false, reason: 'override_required' });
    expect((await copy.gate.approvals.deadLetter(operator(1), holdId))?.request).toMatchObject({ tool: TOOL });
    expect(await other.act(1, holdId, 'redispatch', run)).toMatchObject({ ok: true, status: 'executing' });
  }, TIMEOUT);

  describe('a proof for an older run, while the settlement of the newest, which deletes the request, is queued', () => {
    /** A dead letter with two uncertain runs; every copy has the verifier `proof`. */
    const twoRuns = async (wait: number) => {
      const d = deployment();
      const proof = testProofVerifier('confirm');
      const start = (ms: number) => d.start(ms, () => 'declined', { gate: { proofVerifiers: { [TOOL]: proof.verifier } } });
      const [other, copy] = [await start(LONG), await start(wait)];
      const holdId = await other.hold((await other.declare()).plan_handle);
      expect(await other.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
      await other.gate.workIdle();
      const older = (await other.record(holdId)).executions[0]!.id;
      expect(await other.act(1, holdId, 'redispatch', older)).toMatchObject({ ok: true });
      await other.gate.workIdle();
      const { status, executions } = await other.record(holdId);
      expect([status, ...executions.map((e) => e.outcome)]).toEqual(['uncertain', 'uncertain', 'uncertain']);
      /** What the journal records of the settlements as not done: the first rule, and whether the proof was confirmed. */
      const recorded = async () => {
        const out: unknown[] = [];
        for await (const [, { value }] of other.store.scan('evidence/', { fresh: true })) {
          const { rulesFired, approval } = value as CallerEvidenceRecord;
          if (approval?.decision === 'settle_not_done') out.push([rulesFired[0], approval.proofVerified]);
        }
        return out;
      };
      return { other, copy, holdId, older, newest: executions[1]!.id, proof, recorded };
    };
    const CONFIRMED = [['dead_letter.settled_not_done', true]];

    it('journal_unavailable, and nothing is recorded about the proof; the next copy asks the verifier', async () => {
      const { other, copy, holdId, older, newest, proof, recorded } = await twoRuns(SHORT);
      copy.state.cut = true;
      expect(await copy.act(1, holdId, 'settle_done', newest)).toEqual(UNAVAILABLE);
      expect(await copy.prove(2, holdId, older)).toEqual(UNAVAILABLE);
      expect(proof.calls).toHaveLength(0);
      await copy.kill();
      expect(await other.prove(2, holdId, older)).toEqual({ ok: true, status: 'uncertain' });
      expect([proof.calls.length, await recorded()]).toEqual([1, CONFIRMED]);
    }, TIMEOUT);

    it('the verifier is asked once that settlement lost to another copy', async () => {
      const { other, copy, holdId, older, newest, proof, recorded } = await twoRuns(LONG);
      copy.state.cut = true;
      const settled = copy.act(1, holdId, 'settle_done', newest);
      await copy.queued(holdId);
      const proved = copy.prove(2, holdId, older);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await other.act(2, holdId, 'redispatch', newest)).toMatchObject({ ok: true, status: 'executing' });
      await other.gate.workIdle();
      copy.state.cut = false;
      expect([await settled, await proved]).toEqual([{ ok: true, status: 'uncertain' }, { ok: true, status: 'uncertain' }]);
      expect([proof.calls.length, await recorded()]).toEqual([1, CONFIRMED]);
    }, TIMEOUT);
  });
});

/** What an agent is told at its check-back: the status, and `running` for a held call that was approved. */
const said = async (copy: Copy, holdId: string): Promise<string> => {
  // As a served copy does before it answers a check-back.
  await copy.store.catchUp();
  const text = await copy.told(holdId);
  if (!text.startsWith('{')) return text.replace(/ \(decision .*/, '');
  const { status, message } = JSON.parse(text) as { status: string; message: string };
  return message.startsWith(HOLD_TEXTS.running) ? 'running' : status;
};

/** The IDs of the holds that `copy` only has queued. */
async function queuedHolds(copy: Copy): Promise<string[]> {
  const out: string[] = [];
  for await (const [name, { value, version }] of copy.store.scan('hold/')) {
    const { sealedId, contentHash } = value as CallHoldRecord;
    if (version < 0) out.push(Buffer.from(open(keys.request, sealedId!, sealAd('request', `id:${name}`, contentHash))).toString('utf8'));
  }
  return out;
}

describe("the agent's check-back", () => {
  it('a decision that is only queued is not told: the hold is held until it is on disk, and it can still be approved and run', async () => {
    const { d, copy, holdId } = await held();
    copy.state.cut = true;
    expect(await copy.decide(FIN1!, holdId, 'deny')).toEqual(UNAVAILABLE);
    expect(await said(copy, holdId)).toBe('held');
    await copy.kill();
    const next = await d.start(LONG);
    expect(await next.decide(FIN2!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await next.gate.workIdle();
    expect(d.runs.get(holdId)).toBe(1);
  }, TIMEOUT);

  it("an operator's settlement that is only queued is not told: the outcome is unknown until it is on disk", async () => {
    const { copy, holdId, run } = await deadLetter();
    copy.state.cut = true;
    expect(await copy.act(1, holdId, 'settle_not_done', run)).toEqual(UNAVAILABLE);
    expect(await said(copy, holdId)).toBe('uncertain');
    copy.state.cut = false;
    await copy.store.flush();
    expect(await said(copy, holdId)).toBe('not_done');
  }, TIMEOUT);

  it('every other change of a hold: told as the hold is on disk, then as it was changed', async () => {
    const { other, copy } = await held();
    const { plan_handle } = await other.declare();
    const changes: [Partial<CallHoldRecord>, string][] = [
      [{ status: 'executing' }, 'running'],
      [{ status: 'refused', refusal: 'rules_changed' }, 'refused'],
      [{ status: 'refused', refusal: 'caller_inactive' }, 'Refused.'],
      [{ status: 'expired', refusal: 'upstream_changed' }, 'expired'],
      [{ status: 'closed' }, 'closed'],
      [{ status: 'completed' }, 'completed'],
      [{ status: 'failed' }, 'failed'],
    ];
    for (const [i, [change, then]] of changes.entries()) {
      const holdId = await other.hold(plan_handle, 200 + i);
      const name = holdKeyOf(keys.content, holdId);
      const found = (await copy.store.get<CallHoldRecord>(name, { fresh: true }))!;
      copy.state.cut = true;
      void copy.store.commit({ expect: { [name]: found.version }, put: { [name]: { ...found.value, ...change } } });
      expect(await said(copy, holdId), JSON.stringify(change)).toBe('held');
      copy.state.cut = false;
      await copy.store.flush();
      expect(await said(copy, holdId), JSON.stringify(change)).toBe(then);
    }
  }, TIMEOUT);

  it('a hold that is only queued is unknown until it is on disk, and the same call again does not name it', async () => {
    const d = deployment();
    const copy = await d.start(CUTTABLE);
    const { plan_handle } = await copy.declare();
    // Takes the block of seals that the next one uses too.
    await copy.hold(plan_handle);
    copy.state.cut = true;
    const back = shortFromNow();
    // The first call is refused after the wait; the second finds the hold it left queued.
    const asked = [await copy.ask(plan_handle, 101), await copy.ask(plan_handle, 101)];
    const [holdId] = await queuedHolds(copy);
    const told = await said(copy, holdId!);
    back();
    expect(asked).toEqual([UNAVAILABLE_TEXT, UNAVAILABLE_TEXT]);
    expect(told).toBe('Refused.');
    copy.state.cut = false;
    await copy.store.flush();
    expect([await said(copy, holdId!), await copy.hold(plan_handle, 101)]).toEqual(['held', holdId]);
  }, TIMEOUT);

  it("a run that ends between the check-back's two reads: its result, never that it is no longer kept", async () => {
    let answer!: (text: Answer) => void;
    const { copy, holdId } = await held(LONG);
    copy.state.tool = new Promise((resolve) => (answer = resolve));
    expect(await copy.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    let reads = 0;
    copy.state.reads = async (name) => {
      if (name !== holdKeyOf(keys.content, holdId) || (reads += 1) !== 2) return;
      copy.state.reads = undefined;
      answer('refunded');
      await vi.waitFor(async () => expect((await copy.record(holdId, true)).status).toBe('completed'), { timeout: 20_000, interval: 5 });
    };
    expect(await said(copy, holdId)).toBe('refunded');
    expect(reads).toBe(2);
  }, TIMEOUT);

  it("a stored result is handed out as before: once the run's end is on disk, and the call is running until then", async () => {
    let copy!: Copy;
    const { d, other, holdId } = await held();
    copy = await d.start(CUTTABLE, () => ((copy.state.cut = true), 'refunded'));
    expect(await copy.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    await copy.queued(holdId);
    const back = shortFromNow();
    expect([await said(copy, holdId), await said(other, holdId)]).toEqual(['running', 'running']);
    back();
    copy.state.cut = false;
    await copy.store.flush();
    expect([await said(copy, holdId), await said(other, holdId)]).toEqual(['refunded', 'refunded']);
  }, TIMEOUT);
});

describe('the same call again, and a call under a plan', () => {
  it('a hold that is only queued: if its copy dies, the next copy makes a new one, for there never was one', async () => {
    const d = deployment();
    const copy = await d.start(CUTTABLE);
    const { plan_handle } = await copy.declare();
    await copy.hold(plan_handle);
    copy.state.cut = true;
    const back = shortFromNow();
    expect([await copy.ask(plan_handle, 101), await copy.ask(plan_handle, 101)]).toEqual([UNAVAILABLE_TEXT, UNAVAILABLE_TEXT]);
    back();
    const [queued] = await queuedHolds(copy);
    await copy.kill();
    const next = await d.start(LONG);
    const holdId = await next.hold(plan_handle, 101);
    expect([holdId === queued, await said(next, queued!), await said(next, holdId)]).toEqual([false, 'Refused.', 'held']);
  }, TIMEOUT);

  it('a hold whose batch lands while the same call waits is named', async () => {
    const copy = await deployment().start(LONG);
    const { plan_handle } = await copy.declare();
    await copy.hold(plan_handle);
    copy.state.cut = true;
    const first = copy.hold(plan_handle, 101);
    await vi.waitFor(async () => expect(await queuedHolds(copy)).toHaveLength(1), { timeout: 20_000, interval: 1 });
    const again = copy.hold(plan_handle, 101);
    copy.state.cut = false;
    expect(await again).toBe(await first);
  }, TIMEOUT);

  /** A plan above the caps, held for an approver, and a call that needs no hold of its own. */
  const heldPlan = (copy: Copy) => copy.declare({ limits: { [TOOL]: { max_calls: 6_000 } } }) as Promise<{ plan_handle: string; hold_id: string }>;
  const SMALL = 1;

  it("an approver's denial of a plan that is only queued is not told: the plan waits for approval until it is on disk, and another approver can still approve it", async () => {
    const { d, copy, other } = await held();
    const { plan_handle, hold_id } = await heldPlan(other);
    await settledFor(copy);
    copy.state.cut = true;
    expect(await copy.decide(FIN1!, hold_id, 'deny')).toEqual(UNAVAILABLE);
    expect(await copy.ask(plan_handle, SMALL)).toBe(PLAN_HINT_TEXTS.pending);
    await copy.kill();
    const next = await d.start(LONG);
    expect(await next.decide(FIN2!, hold_id, 'approve')).toEqual({ ok: true, status: 'approved' });
    expect(await next.ask(plan_handle, SMALL)).toBe('refunded');
    const denied = await heldPlan(other);
    expect(await next.decide(FIN1!, denied.hold_id, 'deny')).toEqual({ ok: true, status: 'denied' });
    expect(await next.ask(denied.plan_handle, SMALL)).toBe(PLAN_HINT_TEXTS.invalid);
  }, TIMEOUT);

  it("an approver's approval of a plan that is only queued starts nothing: a call waits for it, and is refused", async () => {
    let ran = 0;
    const { copy, other } = await held(undefined, () => ((ran += 1), 'refunded'));
    const { plan_handle, hold_id } = await heldPlan(other);
    await settledFor(copy);
    copy.state.cut = true;
    expect(await copy.decide(FIN1!, hold_id, 'approve')).toEqual(UNAVAILABLE);
    expect(await copy.ask(plan_handle, SMALL)).toBe(GENERIC_REFUSAL_TEXT);
    // Another approver denies it first: the approval, and the call with it, are lost.
    expect(await other.decide(FIN2!, hold_id, 'deny')).toEqual({ ok: true, status: 'denied' });
    copy.state.cut = false;
    await copy.store.flush();
    await settledFor(copy);
    expect([await copy.ask(plan_handle, SMALL), ran]).toEqual([PLAN_HINT_TEXTS.invalid, 0]);
  }, TIMEOUT);
});

/** The durable wait of a copy that must flush the journal within it, on a slow runner too, while another holds the write lock. */
const FLUSHES = 2_000;
/** The journal file's path ends so, and its directory's doesn't. */
const JOURNAL = '/journal/journal';

/** Does `work`, which `copy` appends and doesn't flush: it stays before its fsync with the write lock, until it is killed. */
async function unflushed(copy: Copy, work: Promise<unknown>): Promise<void> {
  cleanups.push(copy.kill);
  await copy.disk.hold(JOURNAL).reached;
  work.catch(() => undefined);
}

/** Every flush of `copy` hangs, until it is released or the test ends. */
function hangs(copy: Copy): { release(): void } {
  cleanups.push(copy.kill);
  return copy.disk.hold(JOURNAL);
}

describe("another copy's batch that is appended but not flushed", () => {
  /** What the power leaves now, as the only copy of a new start finds it. */
  const afterCut = async (d: ReturnType<typeof deployment>): Promise<Copy> => deployment({ after: d }).start(LONG);

  it('a denial is told to the agent, answered and shown only once it is flushed: it is there after a power cut', async () => {
    const asks: [string, (copy: Copy, holdId: string) => Promise<unknown>, unknown][] = [
      ['the check-back', said, 'denied'],
      ['another decision', (copy, holdId) => copy.decide(FIN2!, holdId, 'approve'), DECIDED],
      ['a repeat', (copy, holdId) => copy.decide(FIN1!, holdId, 'deny'), { ok: true, status: 'denied' }],
      ['the view', async (copy, holdId) => (await copy.gate.approvals.get(FIN1!, holdId))?.status, 'denied'],
      ['the list', async (copy) => (await copy.gate.approvals.list(FIN1!)).holds.map((h) => h.status), ['denied']],
    ];
    for (const [what, ask, answer] of asks) {
      const { d, other, copy, holdId } = await held(FLUSHES, undefined, true);
      const denying = other.decide(FIN1!, holdId, 'deny');
      await unflushed(other, denying);
      expect(await ask(copy, holdId), what).toEqual(answer);
      expect((await (await afterCut(d)).record(holdId)).status, what).toBe('denied');
    }
  }, TIMEOUT);

  it('a hold that the same call names again, and the denial of a plan that a call uses, are flushed first too; while that hangs, neither is told', async () => {
    for (const hanging of [false, true]) {
      const { d, other, copy } = await held(hanging ? SHORT : FLUSHES, undefined, true);
      const { plan_handle } = await other.declare();
      const plan = await other.declare({ limits: { [TOOL]: { max_calls: 6_000 } } });
      await settledFor(copy);
      const made = other.hold(plan_handle, 101);
      await unflushed(other, made);
      const hang = hanging ? hangs(copy) : undefined;
      const answer = await copy.ask(plan_handle, 101);
      if (hanging) expect(answer).toBe(UNAVAILABLE_TEXT);
      else expect((await (await afterCut(d)).record((JSON.parse(answer) as { hold_id: string }).hold_id)).status).toBe('pending');
      hang?.release();
      await other.kill();
      const third = await d.start(LONG);
      const denying = third.decide(FIN1!, plan.hold_id!, 'deny');
      await unflushed(third, denying);
      await copy.store.catchUp();
      if (hanging) hangs(copy);
      expect(await copy.ask(plan.plan_handle, 1)).toBe(hanging ? GENERIC_REFUSAL_TEXT : PLAN_HINT_TEXTS.invalid);
      if (!hanging) expect(await (await afterCut(d)).ask(plan.plan_handle, 1)).toBe(PLAN_HINT_TEXTS.invalid);
    }
  }, TIMEOUT);

  it("an operator's settlement: the same, for the check-back, another action, a repeat and the views", async () => {
    const asks: [string, (copy: Copy, holdId: string, run: string) => Promise<unknown>, unknown][] = [
      ['the check-back', said, 'not_done'],
      ['another action', (copy, holdId, run) => copy.act(2, holdId, 'settle_done', run), DECIDED],
      ['a repeat', (copy, holdId, run) => copy.act(1, holdId, 'settle_not_done', run), { ok: true, status: 'not_done' }],
      ['the view', async (copy, holdId) => (await copy.gate.approvals.deadLetter(operator(1), holdId))?.executions.map((e) => e.outcome), ['settled_not_done']],
    ];
    for (const [what, ask, answer] of asks) {
      const { d, other, copy, holdId, run } = await deadLetter(FLUSHES, true);
      const settling = other.act(1, holdId, 'settle_not_done', run);
      await unflushed(other, settling);
      expect(await ask(copy, holdId, run), what).toEqual(answer);
      expect((await (await afterCut(d)).record(holdId)).status, what).toBe('not_done');
    }
  }, TIMEOUT);

  it('while the flush hangs, nobody is told: the agent hears what was so before, a decision is journal_unavailable, and a view fails', async () => {
    const { other, copy, holdId } = await held(SHORT, undefined, true);
    const denying = other.decide(FIN1!, holdId, 'deny');
    await unflushed(other, denying);
    const hanging = copy.disk.hold(JOURNAL);
    expect(await said(copy, holdId)).toBe('held');
    expect(await copy.decide(FIN2!, holdId, 'approve')).toEqual(UNAVAILABLE);
    await expect(copy.gate.approvals.get(FIN1!, holdId)).rejects.toThrow('MCPack: ');
    await expect(copy.gate.approvals.list(FIN1!)).rejects.toThrow('MCPack: ');
    // What this copy knows to be on disk is still answered.
    expect(await copy.gate.approvals.get(FIN1!, 'hold_unknown')).toBeUndefined();
    hanging.release();
    await copy.store.flushRead();
    expect(await said(copy, holdId)).toBe('denied');
    expect(await copy.decide(FIN2!, holdId, 'approve')).toEqual(DECIDED);
  }, TIMEOUT);

  it("while it hangs, the agent hears what was so before a run's start or end, or an operator's action", async () => {
    const approve = await held(SHORT, undefined, true);
    await unflushed(approve.other, approve.other.decide(FIN1!, approve.holdId, 'approve'));
    hangs(approve.copy);
    expect(await said(approve.copy, approve.holdId)).toBe('held');
    for (const action of ['settle_done', 'redispatch'] as const) {
      const { other, copy, holdId, run } = await deadLetter(SHORT, true);
      await unflushed(other, other.act(1, holdId, action, run));
      hangs(copy);
      expect(await said(copy, holdId), action).toBe('uncertain');
    }
    // The run's end leaves a dead letter.
    const d = deployment({ modelled: true });
    const [other, copy] = [await d.start(LONG, () => 'declined'), await d.start(SHORT)];
    const holdId = await other.hold((await other.declare()).plan_handle);
    let end!: (text: Answer) => void;
    other.state.tool = new Promise((resolve) => (end = resolve));
    expect(await other.decide(FIN1!, holdId, 'approve')).toEqual({ ok: true, status: 'executing' });
    const ending = other.disk.hold(JOURNAL);
    cleanups.push(other.kill);
    end('declined');
    await ending.reached;
    hangs(copy);
    expect(await said(copy, holdId)).toBe('running');
  }, TIMEOUT);

  it('what another copy deleted counts too; answers that wait at the same time share a flush, and one that is known needs none', async () => {
    const { d, other, copy, holdId } = await held(FLUSHES, undefined, true);
    await other.store.commit({ put: { gone: 1 } });
    await copy.store.catchUp();
    const flushes = () => copy.disk.synced.filter((path) => path === join(d.journal, 'journal')).length;
    await copy.store.flushRead();
    await unflushed(other, other.store.commit({ put: { gone: null } }));
    await copy.store.catchUp();
    const before = flushes();
    expect(await copy.store.commit({ expect: { gone: 0 }, put: {} })).toEqual({ ok: true });
    expect(flushes()).toBe(before + 1);
    expect([await copy.store.untilOnDisk(copy.store.headSeq), (await copy.store.get(holdKeyOf(keys.content, holdId), { onDisk: true }))!.version > 0, flushes()]).toEqual([true, true, before + 1]);
    await other.kill();
    const third = await d.start(LONG);
    await third.decide(FIN1!, holdId, 'deny');
    await Promise.all(Array.from({ length: 20 }, () => copy.gate.approvals.get(FIN1!, holdId)));
    expect(flushes()).toBe(before + 2);
  }, TIMEOUT);

  it('a hold event is delivered only once its batch is flushed: a webhook hears of nothing that a power cut undoes', async () => {
    const { d, other, copy, holdId } = await held(FLUSHES, undefined, true);
    const heard: string[] = [];
    // So many of the next flushes are too late.
    let late = 0;
    const { store } = copy;
    const events = createHoldEventDelivery(
      store,
      [{ name: 'hook', scope: { tenant: FIN1!.tenant!, roles: ['finance'] }, deliver: async (delivery) => (heard.push(...delivery.events.map((e) => `${e.holdId} ${e.status}`)), { ackedThroughSeq: delivery.events.at(-1)?.seq ?? 0 }) }],
      { contentKey: () => keys.content, now: () => Date.now(), pollIntervalMs: 60_000, tail: { catchUp: () => store.catchUp(), readAfter: (seq, o) => store.readAfter(seq, o), untilOnDisk: async (seq) => (late -= 1) < 0 && store.untilOnDisk(seq) } },
    );
    cleanups.push(() => events.stop());
    await events.poll();
    await vi.waitFor(() => expect(heard).toEqual([`${holdId} pending`]));
    const denying = other.decide(FIN1!, holdId, 'deny');
    await unflushed(other, denying);
    // The flush hangs: the event waits, and what follows it too.
    const hanging = copy.disk.hold(JOURNAL);
    await events.poll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard).toEqual([`${holdId} pending`]);
    hanging.release();
    await events.poll();
    await vi.waitFor(() => expect(heard).toEqual([`${holdId} pending`, `${holdId} denied`]));
    expect((await (await afterCut(d)).record(holdId)).status).toBe('denied');
    // One that is late keeps back those after it, though they are flushed: the next poll has both, in order.
    await other.kill();
    const third = await d.start(LONG);
    const { plan_handle } = await third.declare();
    const more = [`${await third.hold(plan_handle, 101)} pending`, `${await third.hold(plan_handle, 102)} pending`];
    late = 1;
    await events.poll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(heard.slice(2)).toEqual([]);
    await events.poll();
    await vi.waitFor(() => expect(heard.slice(2)).toEqual(more));
  }, TIMEOUT);

  describe('a journal that another copy compacted, dying before the new file\'s name was on disk', () => {
    const compacted = async () => {
      const t = await held(FLUSHES, undefined, true);
      const { d, other } = t;
      cleanups.push(other.kill);
      const inode = () => statSync(join(d.journal, 'journal')).ino;
      const before = inode();
      let naming = other.disk.hold(d.journal);
      void other.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} }).catch(() => undefined);
      for (await naming.reached; inode() === before; await naming.reached) {
        const next = other.disk.hold(d.journal);
        naming.release();
        naming = next;
      }
      await other.kill();
      return t;
    };

    it('a decision that is answered there is still there after a power cut', async () => {
      const { d, copy, holdId } = await compacted();
      expect(await copy.decide(FIN1!, holdId, 'deny')).toEqual({ ok: true, status: 'denied' });
      expect((await (await afterCut(d)).record(holdId)).status).toBe('denied');
      // Once is enough: the next commit flushes the file alone.
      const named = () => copy.disk.synced.filter((path) => path === d.journal).length;
      const once = named();
      await copy.store.commit({ put: { a: 1 } });
      expect(named()).toBe(once);
    }, TIMEOUT);

    it('when its name cannot be flushed, nothing is written or answered there', async () => {
      const { d, copy, holdId } = await compacted();
      const size = statSync(join(d.journal, 'journal')).size;
      copy.disk.failSync(d.journal);
      expect(await copy.decide(FIN1!, holdId, 'deny')).toEqual(UNAVAILABLE);
      expect([copy.store.journalMetrics().state, statSync(join(d.journal, 'journal')).size]).toEqual(['failed', size]);
      expect(copy.lines).toEqual([expect.stringMatching(/^MCPack: the flush of the journal's folder failed \(.+\)\. This copy \(writer \d+, pid \d+\) stopped writing/)]);
      expect((await (await afterCut(d)).record(holdId)).status).toBe('pending');
    }, TIMEOUT);
  });
});

/**
 * Random orders of two copies' decisions, actions and views with lock holds and kills. The durable wait is so short
 * that many batches land after their answer. Every answer and view that says that something was decided is checked
 * against the journal as a third copy reads it at that moment: what is there then survives the copy that said it.
 */
describe('no answer is contradicted by the journal', () => {
  const HOMES = 25;
  const HOLDS = 42;

  /** mulberry32: a seed's own order, the same on every run. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  it(`${HOMES * HOLDS} random orders of decisions, lock holds and kills over two copies`, async () => {
    const told: Record<string, number> = {};
    for (let home = 1; home <= HOMES; home += 1) {
      const rand = random(home);
      const pick = <T>(of: readonly T[]): T => of[Math.floor(rand() * of.length)]!;
      const d = deployment();
      const observer = await d.start(LONG, () => 'declined');
      const tool = (): Answer => (rand() < 0.5 ? 'declined' : 'refunded');
      // As long as a few of this disk's flushes, so that some batches land in time and some after their answer.
      const from0 = performance.now();
      for (let i = 0; i < 5; i += 1) await observer.store.commit({ put: { warm: i } });
      const wait = Math.min(LONG, Math.max(4, Math.ceil((performance.now() - from0) / 2)));
      const copies = [await d.start(wait, tool), await d.start(wait, tool)];
      const { plan_handle } = await observer.declare();
      for (let n = 0; n < HOLDS; n += 1) {
        const holdId = await observer.hold(plan_handle, 100 + n);
        const at = `seed ${home}, hold ${n}`;
        const asked: Promise<void>[] = [];
        const said: string[] = [];
        /** What a copy answers; undefined when it died first or couldn't flush in time, so nobody was told. */
        const from = async <T>(copy: Copy, answer: Promise<T>): Promise<T | undefined> => {
          let failed = false;
          const got = await answer.catch((error: unknown) => {
            failed = true;
            // A view whose hold another copy changed, and whose flush took longer than the few ms of the wait here.
            if (!copy.state.dead && !String(error).includes("the journal's disk didn't answer in time")) throw error;
          });
          return copy.state.dead || failed ? undefined : (got as T);
        };
        const check = async (what: string, copy: Copy): Promise<void> => {
          const by = pick([FIN1!, FIN2!]);
          if (what === 'view') {
            const view = await from(copy, copy.gate.approvals.get(by, holdId));
            const list = await from(copy, copy.gate.approvals.list(by, { status: 'pending', limit: 100 }));
            if (view === undefined || list === undefined) return;
            const now = await observer.record(holdId);
            if (view.status !== 'pending' || !list.holds.some((h) => h.holdId === holdId)) expect(now.decided, `${at}: shown as ${view.status}`).toBeDefined();
            if (view.decided !== undefined) expect(now.decided).toMatchObject({ decision: view.decided.decision });
            return;
          }
          if (what === 'act') {
            const run = (await observer.record(holdId)).executions.at(-1);
            if (run === undefined) return;
            const action = pick(['settle_done', 'settle_not_done', 'redispatch'] as const);
            const answer = await from(copy, copy.act(pick([1, 2] as const), holdId, action, run.id));
            if (answer === undefined) return;
            const now = await observer.record(holdId);
            const outcome = now.executions.find((e) => e.id === run.id)!.outcome;
            const tag = answer.ok ? `${action} ok` : answer.reason;
            told[tag] = (told[tag] ?? 0) + 1;
            if (answer.ok && action === 'redispatch' && answer.newExecutionId !== undefined) expect(now.executions.map((e) => e.id), `${at}: ${tag}`).toContain(answer.newExecutionId);
            if (answer.ok && action !== 'redispatch') expect(outcome, `${at}: ${tag}`).toBe(action === 'settle_done' ? 'settled_done' : 'settled_not_done');
            if (!answer.ok && answer.reason === 'already_decided') expect(['uncertain', 'running'], `${at}: ${tag}`).not.toContain(outcome);
// It was the last run, and uncertain: only a newer run makes it stale.
            if (!answer.ok && answer.reason === 'stale_execution' && run.outcome === 'uncertain') expect(now.executions.at(-1)!.id, `${at}: ${tag}`).not.toBe(run.id);
            if (!answer.ok && answer.reason === 'attempt_limit') expect(now.executions.length, `${at}: ${tag}`).toBe(8);
            return;
          }
          const decision = what as 'approve' | 'deny';
          const answer = await from(copy, copy.decide(by, holdId, decision));
          if (answer === undefined) return;
          const now = await observer.record(holdId);
          const tag = answer.ok ? `${decision} ok` : answer.reason;
          told[tag] = (told[tag] ?? 0) + 1;
          if (answer.ok) {
            expect(now.decided, `${at}: ${decision} answered ${answer.status}`).toMatchObject({ decision });
            said.push(decision);
          } else if (answer.reason === 'already_decided') expect(now.decided, `${at}: ${tag}`).toBeDefined();
          else expect(answer.reason).toBe('journal_unavailable');
        };
        // One hold in three is a dead letter from the start.
        if (n % 3 === 0) {
          expect(await observer.decide(FIN3!, holdId, 'approve'), at).toEqual({ ok: true, status: 'executing' });
          await observer.gate.workIdle();
        }
        // The decisions; then, for a run that ended in an error, the operators' actions.
        for (const kinds of [['approve', 'approve', 'deny', 'view', 'act'], ['act', 'act', 'act', 'act', 'view', 'approve']]) {
          if ((kinds[0] === 'act') !== ((await observer.record(holdId)).status === 'uncertain')) continue;
          for (let step = 5 + Math.floor(rand() * 6); step > 0; step -= 1) {
            const copy = copies[rand() < 0.5 ? 0 : 1]!;
            const roll = rand();
            if (roll < 0.25) copy.state.cut = !copy.state.cut;
            else if (roll < 0.3 && !copy.state.dead) await copy.kill();
            else {
              if (!copy.state.dead) asked.push(check(pick(kinds), copy));
              if (rand() < 0.6) await new Promise((resolve) => setTimeout(resolve, Math.floor(rand() * 1.5 * wait)));
            }
          }
          for (const copy of copies) copy.state.cut = false;
          await Promise.all(asked);
          for (const [i, copy] of copies.entries()) {
            if (!copy.state.dead) await copy.store.flush().then(() => copy.gate.workIdle());
            else copies[i] = await d.start(wait, tool);
          }
        }
        const end = await observer.record(holdId);
        for (const decision of said) expect(end.decided, `${at}: the end`).toMatchObject({ decision });
        expect(d.runs.get(holdId) ?? 0, `${at}: runs`).toBeLessThanOrEqual(end.decided?.decision === 'approve' ? end.executions.length : 0);
      }
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
    // Every kind of answer came up, so the checks above were made.
    for (const tag of ['approve ok', 'deny ok', 'already_decided', 'journal_unavailable', 'settle_done ok', 'redispatch ok']) expect(told[tag], tag).toBeGreaterThan(0);
  }, 600_000);
});
