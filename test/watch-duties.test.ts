/**
 * Watch mode's duties, approver listener, approvals, clock alarm, metrics and analytics (21A-20; contracts draft 2.6, 2.8
 * and 2.9's last bullet; A-5, A-14; B-21A-13 and B-21A-14).
 *
 * Copies are built for real over a file journal in a temporary directory, in process (the locks are an in-process table
 * and the duties are driven by the test, as `duties.test.ts` does). An enforce generation writes first, then a watch
 * generation of the same deployment serves over what it left. The approver API's own refusals are in
 * `approver-api.test.ts` (21A-20's describe there).
 *
 * - WD-1: the listener duty is not taken; `createApproverListener()` resolves a listener that never binds.
 * - WD-2: drain, sweep, compaction and events run as in enforce.
 * - WD-3: `decide` and `act` answer `watch_mode`, for a call hold and a plan hold an enforce generation left.
 * - WD-4: `wouldDeny` and `wouldHold` in `decisions` and `plans`; analytics.
 * - WD-5: the clock alarm in watch.
 * - WD-6: usage windows, rolling caps and plan counters an enforce generation wrote are neither read nor changed.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { journalApproverSocketPath, WATCH_LISTENER_LINE, WATCH_LISTENER_MESSAGE } from '../src/approver/listener.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { LockMode, LockName, LockProvider } from '../src/journal/locks.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import type { EvidenceRecord } from '../src/state/store.js';
import type { EvidenceSink } from '../src/contracts.js';
import type { MCPackConfig } from '../src/types.js';
import { assembleEnforcing, HEALTHY_IO } from './support/enforce.js';
import { separateApprover, separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** OS locks between in-process copies: an exclusive lock excludes every other holder. */
function lockTable(): { provider(): LockProvider } {
  const holders = new Map<LockName, Map<LockProvider, LockMode>>();
  const on = (name: LockName): Map<LockProvider, LockMode> => {
    let map = holders.get(name);
    if (map === undefined) holders.set(name, (map = new Map()));
    return map;
  };
  return {
    provider() {
      const p: LockProvider = {
        tryExclusive(name) {
          const map = on(name);
          if ([...map.entries()].some(([holder]) => holder !== p)) return false;
          map.set(p, 'exclusive');
          return true;
        },
        tryShared(name) {
          const map = on(name);
          if ([...map.entries()].some(([holder, mode]) => mode === 'exclusive' && holder !== p)) return false;
          map.set(p, 'shared');
          return true;
        },
        release(name) {
          on(name).delete(p);
        },
        close() {
          for (const map of holders.values()) map.delete(p);
        },
      } as LockProvider;
      return p;
    },
  };
}

const num = { type: 'integer' };
const tools = (): BuildToolDefinition[] => [
  { name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' },
  { name: 'gated', description: 'Gated', inputSchema: { type: 'object', properties: { big: { type: 'boolean' } } }, handler: async () => 'ran' },
  { name: 'refund', description: 'Refund', inputSchema: { type: 'object', properties: { n: num }, required: ['n'] }, handler: async () => 'refunded' },
  { name: 'metered', description: 'Metered', inputSchema: { type: 'object', properties: { n: num }, required: ['n'] }, handler: async () => 'metered' },
  { name: 'capped', description: 'Capped', inputSchema: { type: 'object', properties: { n: num }, required: ['n'] }, handler: async () => 'capped' },
  { name: 'big_job', description: 'A job whose plan is always held', inputSchema: { type: 'object', properties: {} }, handler: async () => 'done' },
  {
    name: 'push', description: 'Push',
    inputSchema: { type: 'object', properties: { branch: { type: 'string', maxLength: 64 } }, required: ['branch'] },
    handler: async () => 'pushed',
  },
];

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    ping: { needsPlan: false },
    // A call hold: held when `big`.
    gated: { needsPlan: false, effect: 'gate', hold: { when: [{ id: 'gated.big', arg: '/big', op: 'eq', value: true }], approverRole: 'approver' } },
    // A plan, with caps of 2 calls and 50 units.
    refund: { needsPlan: true, measure: { arg: '/n', unit: 'u' } },
    // A usage window: held past 100 units in an hour.
    metered: { needsPlan: false, effect: 'e', measure: { arg: '/n', unit: 'u' }, hold: { approvalThreshold: 100, windowSeconds: 3600, approverRole: 'approver' } },
    // A rolling cap of 10 units a minute.
    capped: { needsPlan: false, measure: { arg: '/n', unit: 'u' } },
    // Unlisted in the plan caps: always held.
    big_job: { needsPlan: true },
    // A sensitive target: a plan for it without targets is denied.
    push: { needsPlan: true, target: { arg: '/branch', canonicalise: ['trim'], pattern: '^[a-z]+$', sensitive: true } },
  },
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { refund: { calls: 2, measure: 50 }, push: { calls: 2 } }, maxExpiresInSeconds: 86_400 } },
  rollingCaps: [{ id: 'cap10', tools: ['capped'], windowSeconds: 60, measure: 10 }],
} as Rulebook;

const T0 = 1_900_000_000_000;

interface Copy {
  readonly assembled: Assembled;
  readonly surface: ReturnType<typeof servingSurface>;
  readonly log: string[];
  readonly call: (tool: string, args?: Record<string, unknown>) => Promise<{ readonly isError?: boolean; readonly text: string }>;
}

async function deployment(options: { readonly holdEvents?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-wd-'));
  dirs.push(root);
  const table = lockTable();
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  const clock = { wall: T0 };
  /** Every record any copy's sink was given, in order. */
  const sunk: EvidenceRecord[] = [];
  /** Hold events each copy's subscriber was handed. */
  const delivered: { readonly copy: number; readonly holdId: string; readonly type: string }[] = [];
  const signal = new AbortController().signal;
  let n = 0;
  const start = async (mode: 'enforce' | 'watch', generation: number, io: { journalIo?: JournalIo; evidenceIo?: EvidenceIo } = {}): Promise<Copy> => {
    n += 1;
    const copyNumber = n;
    const file = join(root, `manifest-${n}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1,
        deployment: { id: 'wd-test', generation },
        evidence: { profile: 'facts' },
        hooks: {},
        rulebook: RULEBOOK,
        tools: tools().map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    const sink: EvidenceSink = {
      name: 'collect',
      destination: 'test:watch-duties',
      write: async (batch: readonly EvidenceRecord[]) => {
        sunk.push(...batch);
        return { ackedThroughSeq: batch.at(-1)!.evidenceSeq };
      },
      close: async () => undefined,
    };
    const config: MCPackConfig = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      identity: stdioWithApproverApi('agent'),
      keys,
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 },
      roleMapping: separateApproverMapping('approver'),
      evidence: { sink },
      ...(options.holdEvents === true
        ? {
            holdEvents: {
              subscribers: [
                {
                  name: 'approvers',
                  scope: { tenant: 'local', roles: ['approver'] },
                  deliver: async ({ events }: { readonly events: readonly { readonly holdId: string; readonly type: string; readonly seq: number }[] }) => {
                    for (const e of events) delivered.push({ copy: copyNumber, holdId: e.holdId, type: e.type });
                    return { ackedThroughSeq: events.at(-1)?.seq ?? 0 };
                  },
                },
              ],
            },
          }
        : {}),
    };
    const log: string[] = [];
    const input = {
      ...createBuildBackend(tools()),
      serverInfo: { name: 'wd-test', version: '1.0.0' },
      holdSweepMs: 10,
      journalIo: {
        allowTmpfsForTests: true,
        locks: table.provider(),
        exit: () => undefined,
        duties: { timers: false },
        approverHealthTimeoutMs: 200,
        wall: () => clock.wall,
        ...io.journalIo,
      },
      evidenceIo: { log: (line: string) => void log.push(line), ...io.evidenceIo },
    };
    const assembled = await startAssembled(mode === 'enforce' ? assembleEnforcing(config, input) : assemble(config, { ...input, enforceIo: HEALTHY_IO }));
    const surface = servingSurface(assembled);
    cleanups.push(async () => {
      await assembled.handle.destroy();
      await assembled.journal?.close();
    });
    return {
      assembled,
      surface,
      log,
      call: async (tool, args = {}) => {
        const result = await assembled.gate.callTool(assembled.stdioPrincipal, tool, args, signal);
        return { ...(result.isError === true ? { isError: true } : {}), text: ((result.content as { text?: string }[]) ?? []).map((c) => c.text ?? '').join('') };
      },
    };
  };
  return { root, clock, sunk, delivered, start };
}

const json = (r: { readonly text: string }): Record<string, unknown> => JSON.parse(r.text) as Record<string, unknown>;
const callers = (records: readonly EvidenceRecord[]) => records.filter((r): r is Extract<EvidenceRecord, { principalKey: unknown }> => 'principalKey' in r);

// ─── WD-1: the listener ──────────────────────────────────────────────────────

describe('WD-1: a watch copy\'s approver listener never listens (draft 2.6, A-14, B-21A-13)', () => {
  it('createApproverListener() resolves, binds nothing, stays inactive; whenActive() rejects at once with the exact text; the operator hears once', async () => {
    const d = await deployment();
    const watch = await d.start('watch', 1);
    const listener = await watch.surface.createApproverListener();
    expect(listener.active).toBe(false);
    const socketPath = journalApproverSocketPath(join(d.root, 'journal'), 'wd-test', { uid: process.getuid?.(), tmpdir: tmpdir() });
    expect(listener.address).toEqual({ socketPath });
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(join(d.root, 'journal', 'approver'))).toBe(false);
    // Rejected at once: an unaborted signal is not waited for.
    const waited = await Promise.race([
      listener.whenActive(new AbortController().signal).then(() => 'resolved', (error: Error) => error.message),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 1_000)),
    ]);
    expect(waited).toBe("MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.");
    expect(WATCH_LISTENER_MESSAGE).toBe(waited);
    await expect(listener.whenActive()).rejects.toThrow(WATCH_LISTENER_MESSAGE);
    // Closing is harmless, and the answer stays.
    await listener.close();
    await expect(listener.whenActive()).rejects.toThrow(WATCH_LISTENER_MESSAGE);
    // A second one is no error either (nothing is held), and the operator line is logged once.
    await watch.surface.createApproverListener();
    expect(watch.log.filter((line) => line === WATCH_LISTENER_LINE)).toHaveLength(1);
    expect(WATCH_LISTENER_LINE).toBe("MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.");
    // The duty is not taken, and the metrics section says so.
    expect(watch.assembled.handle.metrics().duties!.listener.held).toBe(false);
    expect(watch.assembled.handle.metrics().approverListener).toEqual({ active: false });
  });

  it('the options are checked as enforce checks them, and tcp is answered with the address it would have had', async () => {
    const d = await deployment();
    const watch = await d.start('watch', 1);
    await expect(watch.surface.createApproverListener({ socketPath: 'relative.sock' })).rejects.toThrow('absolute path');
    await expect(watch.surface.createApproverListener({ bogus: 1 } as never)).rejects.toThrow('unknown key');
    const tcp = await watch.surface.createApproverListener({ tcp: { host: '127.0.0.1', port: 0 } });
    expect(tcp.address).toEqual({ host: '127.0.0.1', port: 0 });
    expect(tcp.active).toBe(false);
  });

  it('an enforce copy of the same deployment still listens, as before', async () => {
    const d = await deployment();
    const enforce = await d.start('enforce', 1);
    const listener = await enforce.surface.createApproverListener();
    cleanups.push(() => listener.close());
    await vi.waitFor(() => expect(listener.active).toBe(true));
    await expect(listener.whenActive()).resolves.toBeUndefined();
    expect(enforce.log.filter((line) => line === WATCH_LISTENER_LINE)).toEqual([]);
  });
});

// ─── WD-2 and WD-3: duties, and what an enforce generation left ──────────────

describe('WD-2, WD-3: duties run as in enforce; holds an enforce generation left', () => {
  async function generations() {
    const d = await deployment({ holdEvents: true });
    const enforce = await d.start('enforce', 1);
    const call = json(await enforce.call('gated', { big: true }));
    expect(call.status).toBe('held');
    const plan = json(await enforce.call('declare_intent', { goal: 'a job', tools: ['big_job'], limits: { big_job: { max_calls: 1 } } }));
    expect(plan.status).toBe('held');
    await enforce.assembled.handle.destroy();
    await enforce.assembled.journal?.close();
    const watch = await d.start('watch', 2);
    return { d, enforce, watch, callHold: call.hold_id as string, planHold: plan.hold_id as string };
  }

  it('WD-2: drain, sweep, compaction and events are held by a watch copy; the listener is not', async () => {
    const g = await generations();
    const duties = g.watch.assembled.handle.metrics().duties!;
    expect(['drain', 'sweep', 'compaction', 'events'].map((name) => [name, duties[name as 'drain'].held])).toEqual([
      ['drain', true], ['sweep', true], ['compaction', true], ['events', true],
    ]);
    expect(duties.listener.held).toBe(false);
  });

  it('WD-2: the drain delivers a forwarded call\'s records to the sink, and compaction runs at its trigger', async () => {
    const d = await deployment();
    const watch = await d.start('watch', 1);
    expect((await watch.call('ping')).text).toBe('pong');
    // A call watch would have refused is forwarded, and its records go the same way.
    expect((await watch.call('refund', { n: 1 })).text).toBe('refunded');
    await vi.waitFor(() => expect(callers(d.sunk).filter((r) => r.phase === 'completed').map((r) => r.tool)).toEqual(['ping', 'refund']), { timeout: 10_000, interval: 20 });
    expect(callers(d.sunk).find((r) => r.phase === 'authorized' && r.tool === 'refund')).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'plan' } });
    expect(watch.assembled.handle.metrics().evidence!.sinkWrites).toBeGreaterThan(0);
    // The daily trigger, by the injected system clock: the compaction duty compacts.
    expect(watch.assembled.handle.metrics().journal!.compactions).toBe(0);
    d.clock.wall = T0 + 25 * 3_600_000;
    await watch.assembled.journal!.compaction()!.tick();
    expect(watch.assembled.handle.metrics().journal!.compactions).toBe(1);
    expect((await watch.call('ping')).text).toBe('pong');
  });

  it('WD-3: a call hold and a plan hold an enforce generation left are listed; decide and act are refused watch_mode, before anything is written', async () => {
    const g = await generations();
    const approver = separateApprover('local');
    const queue = g.watch.assembled.handle.approvals;
    expect((await queue.list(approver)).holds.map((h) => h.holdId).sort()).toEqual([g.callHold, g.planHold].sort());
    const head = g.watch.assembled.handle.metrics().journal!.headSeq;
    const refusal = { ok: false, reason: 'watch_mode' };
    for (const holdId of [g.callHold, g.planHold, 'hold_unknown']) {
      for (const decision of ['approve', 'deny'] as const) {
        expect(await queue.decide(approver, holdId, { decision, statementDigest: `sha384:${'a'.repeat(96)}` as never })).toEqual(refusal);
      }
      expect(await queue.act(approver, holdId, { action: 'settle_done', resultRef: 'r' } as never)).toEqual(refusal);
    }
    expect(g.watch.assembled.handle.metrics().journal!.headSeq).toBe(head);
    // Both are still pending, as before.
    expect((await queue.list(approver)).holds.map((h) => h.status)).toEqual(['pending', 'pending']);
  });

  it('WD-3: the holds expire at their deadline in a watch copy, and the events are delivered', async () => {
    const g = await generations();
    await vi.waitFor(() => expect(g.watch.assembled.handle.metrics().duties!.sweep.held).toBe(true));
    g.d.clock.wall = T0 + 25 * 3_600_000;
    await vi.waitFor(() => expect(g.watch.assembled.handle.metrics().holds.expired).toBe(2), { timeout: 10_000, interval: 20 });
    // The events duty runs in the watch copy (copy 2: the enforce generation was copy 1): the expiries reach the subscriber.
    await vi.waitFor(
      () => expect(g.d.delivered.filter((e) => e.copy === 2 && e.type === 'hold.expired').map((e) => e.holdId).sort()).toEqual([g.callHold, g.planHold].sort()),
      { timeout: 10_000, interval: 20 },
    );
    expect((await g.watch.assembled.handle.approvals.list(separateApprover('local'))).holds.map((h) => h.status)).toEqual(['expired', 'expired']);
  });
});

// ─── WD-4: metrics and analytics ─────────────────────────────────────────────

describe('WD-4: wouldDeny and wouldHold (draft 2.8, A-5, B-21A-14)', () => {
  const script = async (copy: Copy): Promise<void> => {
    expect((await copy.call('ping')).text).toBe('pong');
    // Enforce: refused (no plan). Watch: forwarded, wouldBe deny.
    await copy.call('refund', { n: 1 });
    // Enforce: held. Watch: forwarded, wouldBe hold.
    await copy.call('gated', { big: true });
    // Refused in both modes: a role rule... here an unknown key, which the always-on checks refuse.
    await copy.call('ping', { __proto__: 1, constructor: { x: 1 } });
    // Plans: one enforce would hold, one it would deny (a sensitive target without targets), one it approves.
    await copy.call('declare_intent', { goal: 'a job', tools: ['big_job'], limits: { big_job: { max_calls: 1 } } });
    await copy.call('declare_intent', { goal: 'push', tools: ['push'] });
    await copy.call('declare_intent', { goal: 'refund', tools: ['refund'] });
  };

  it('WD-4: a watch copy counts forwarded calls as allowed and, beside them, what enforce would have denied and held; plans the same; held stays 0', async () => {
    const d = await deployment();
    const watch = await d.start('watch', 1);
    await script(watch);
    const m = watch.assembled.handle.metrics();
    expect(m.decisions).toEqual({ allowed: 3, denied: 1, held: 0, refusedD9: 0, refusedClock: 0, wouldDeny: 1, wouldHold: 1 });
    expect(m.plans).toMatchObject({ approved: 3, held: 0, wouldDeny: 1, wouldHold: 1 });
    expect(Object.keys(m.decisions)).toEqual(['allowed', 'denied', 'held', 'refusedD9', 'refusedClock', 'wouldDeny', 'wouldHold']);
    expect(m.v).toBe(1);
  });

  it('WD-4: an enforce copy counts the same script as refusals and holds, and both new members are 0', async () => {
    const d = await deployment();
    const enforce = await d.start('enforce', 1);
    await script(enforce);
    const m = enforce.assembled.handle.metrics();
    expect(m.decisions).toMatchObject({ allowed: 1, held: 1, wouldDeny: 0, wouldHold: 0 });
    expect(m.decisions.denied).toBeGreaterThanOrEqual(2);
    expect(m.plans).toMatchObject({ approved: 1, held: 1, wouldDeny: 0, wouldHold: 0 });
  });

  it('WD-4: analytics: a forwarded call is a `call` event whatever wouldBe says, and a refusal is a `denial` event', async () => {
    const d = await deployment();
    const watch = await d.start('watch', 1);
    await script(watch);
    const { calls, denials } = watch.assembled.handle.getAnalytics();
    expect(calls.map((c) => c.tool)).toEqual(['ping', 'refund', 'gated']);
    expect(denials.map((e) => e.tool)).toEqual(['ping']);
  });
});

// ─── WD-5: the clock alarm ───────────────────────────────────────────────────

describe('WD-5: the clock alarm in watch (draft 2.6)', () => {
  /** The same alarm in a mode: raised by a minute's step back, a plan-gated call, a plan, a sweep, then cleared. */
  async function alarm(mode: 'enforce' | 'watch') {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = await deployment();
    const copy = await d.start(mode, 1);
    expect((await copy.call('ping')).text).toBe('pong');
    d.clock.wall = T0 - 60_000;
    expect(copy.assembled.handle.metrics().clock).toMatchObject({ alarms: 1, active: true });
    const plan = await copy.call('declare_intent', { goal: 'refund', tools: ['refund'] });
    const gated = await copy.call('refund', { n: 1 });
    const free = await copy.call('ping');
    await vi.waitFor(() => expect(copy.assembled.handle.metrics().clock.sweepsPaused).toBeGreaterThan(0), { timeout: 10_000, interval: 20 });
    const raised = copy.assembled.handle.metrics();
    d.clock.wall = T0;
    expect(copy.assembled.handle.metrics().clock).toMatchObject({ alarms: 1, active: false });
    await vi.waitFor(() => expect(callers(d.sunk).length + d.sunk.filter((r) => 'clock' in r).length).toBeGreaterThan(0), { timeout: 10_000, interval: 20 });
    await vi.waitFor(() => expect(d.sunk.filter((r) => 'clock' in r).map((r) => (r as unknown as { clock: { event: string } }).clock.event)).toEqual(['raised', 'cleared']), {
      timeout: 10_000,
      interval: 20,
    });
    return { copy, plan, gated, free, raised, d };
  }

  it('WD-5: raised, cleared and recorded as in enforce; sweeps pause; a plan is refused; a plan-gated call is forwarded with wouldBe deny clock, counted in neither refusal counter', async () => {
    const w = await alarm('watch');
    // The one refusal counted is the plan's (enforce counts it, and a watch copy refuses a plan); the call isn't.
    expect(w.raised.clock).toMatchObject({ alarms: 1, active: true, refusals: 1 });
    expect(w.raised.clock.sweepsPaused).toBeGreaterThan(0);
    expect(w.raised.decisions).toMatchObject({ refusedClock: 0, wouldDeny: 1, allowed: 3 });
    expect(w.plan.text).toMatch(/^CLOCK_UNAVAILABLE: /);
    expect(w.plan.isError).toBe(true);
    expect(w.gated.text).toBe('refunded');
    expect(w.free.text).toBe('pong');
    expect(callers(w.d.sunk).find((r) => r.phase === 'authorized' && r.tool === 'refund')).toMatchObject({
      wouldBe: { outcome: 'deny', stage: 'clock' },
      rulesFired: ['clock.unavailable'],
    });
  });

  it('WD-5: the same in enforce, for comparison: the call and the plan are refused and counted', async () => {
    const e = await alarm('enforce');
    expect(e.raised.clock).toMatchObject({ alarms: 1, active: true });
    expect(e.raised.clock.refusals).toBe(2);
    expect(e.raised.decisions.refusedClock).toBe(1);
    expect(e.plan.text).toMatch(/^CLOCK_UNAVAILABLE: /);
    expect(e.gated.text).toMatch(/^CLOCK_UNAVAILABLE: /);
    expect(e.gated.isError).toBe(true);
    expect(e.raised.decisions.wouldDeny).toBe(0);
  });
});

// ─── WD-6: a journal an enforce generation used ──────────────────────────────

describe('WD-6: usage windows, rolling caps and plan counters an enforce generation wrote (draft 2.9)', () => {
  it('WD-6: watch\'s decisions neither read them nor change them; a live enforce plan is checked alone, its used read as zero', async () => {
    const d = await deployment();
    const enforce = await d.start('enforce', 1);
    const plan = json(await enforce.call('declare_intent', { goal: 'refunds', tools: ['refund'] }));
    expect(plan.status).toBe('approved');
    const handle = plan.plan_handle as string;
    // Charge: a usage window (60 of 100), a rolling cap (8 of 10), a plan (40 of 50).
    expect((await enforce.call('metered', { n: 60 })).text).toBe('metered');
    expect((await enforce.call('capped', { n: 8 })).text).toBe('capped');
    expect((await enforce.call('refund', { n: 40, plan_handle: handle })).text).toBe('refunded');
    // Enforce would refuse or hold the next of each.
    expect(json(await enforce.call('metered', { n: 60 })).status).toBe('held');
    expect((await enforce.call('capped', { n: 8 })).isError).toBe(true);
    expect((await enforce.call('refund', { n: 40, plan_handle: handle })).isError).toBe(true);
    const store = enforce.assembled.journal!.store()!;
    const stateOf = async (from: typeof store): Promise<string> => {
      const out: [string, unknown][] = [];
      for (const prefix of ['usage/', 'rolling/', 'plan/', 'admission/']) for await (const [key, entry] of from.scan(prefix)) out.push([key, entry.value]);
      // The file store hands values back with keys in its own order: compare them with keys sorted.
      return JSON.stringify(out.sort(([a], [b]) => (a < b ? -1 : 1)), (_key, value: unknown) =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
          : value,
      );
    };
    const before = await stateOf(store);
    expect(JSON.parse(before)).not.toEqual([]);
    await enforce.assembled.handle.destroy();
    await enforce.assembled.journal?.close();

    const watch = await d.start('watch', 2);
    const watchStore = watch.assembled.journal!.store()!;
    const reads: string[] = [];
    const realGet = watchStore.get.bind(watchStore);
    vi.spyOn(watchStore, 'get').mockImplementation(((key: string, opts?: never) => (reads.push(key), realGet(key, opts))) as never);
    // Each passes alone: a window of 60, a rolling cap of 8, a plan of 40, none carrying `wouldBe` (they are allowed).
    expect((await watch.call('metered', { n: 60 })).text).toBe('metered');
    expect((await watch.call('capped', { n: 8 })).text).toBe('capped');
    expect((await watch.call('refund', { n: 40, plan_handle: handle })).text).toBe('refunded');
    await vi.waitFor(() => expect(callers(d.sunk).filter((r) => r.phase === 'authorized' && r.tool === 'refund')).toHaveLength(2), { timeout: 10_000, interval: 20 });
    const mine = callers(d.sunk).filter((r) => r.phase === 'authorized').slice(-3);
    for (const record of mine) expect(record.wouldBe).toBeUndefined();
    // A decision reads a window by its key; only the sweep scans these prefixes (to delete what expired with its window).
    expect(reads.filter((key) => /^(usage|rolling|op)\//.test(key))).toEqual([]);
    expect(await stateOf(watchStore)).toBe(before);
    expect(watch.assembled.handle.metrics().decisions).toMatchObject({ allowed: 3, denied: 0, wouldDeny: 0, wouldHold: 0 });
  });
});
