/**
 * `handle.destroy()` (plan 20-11a; 20-CONTRACTS-DRAFT §5.1, §5.6, §9; B-20-2):
 * the call (one promise, never a rejection, the invalid-option line), step 1
 * (a closing copy takes no new work, with or without a journal), steps 2 to 8
 * in order within the one bound, the other callers, and `metrics()` after it.
 *
 * Bounds are measured with `performance.now()` (the WSL2 wall clock steps
 * back) and checked with generous slack; only a test about a bound itself uses
 * a small `timeoutMs`.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANSWERS, runRoute } from '../src/approver/routes.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { JournalRecord } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, servingSurface, startAssembled } from '../src/serve.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import { EVIDENCE_PREFIX } from '../src/state/records.js';
import type { CallerEvidenceRecord, Digest, EvidenceRecord, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { EvidenceConfig, JournalConfig, MCPackApproverListener, MCPackConfig } from '../src/types.js';

const dirs: string[] = [];
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function tempDir(prefix = 'mcpack-destroy-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// ─── Deployments ─────────────────────────────────────────────────────────────────

/** The signed operator line (§5.1 "An invalid timeoutMs") [DOCUMENTED]. */
const INVALID_LINE = 'MCPack: destroy() was given an invalid timeoutMs; it used 5000 ms.';

const REFUSED = /^Refused\. \(decision (dec_[A-Za-z0-9_-]+)\)$/;

const RULEBOOK = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: {},
  tools: {
    ping: { needsPlan: false },
    slow: { needsPlan: false },
    refund: { needsPlan: false, effect: 'refund an invoice', hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once', handlerTimeoutMs: 60_000 },
  },
} as Rulebook;

/** A latch a handler or a sink waits on. */
function latch(): { readonly wait: Promise<void>; open(): void; readonly entered: number; enter(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  const l = {
    wait,
    open: () => open(),
    entered: 0,
    enter: () => void (l.entered += 1),
  };
  return l;
}

interface Tools {
  readonly calls: { count: number };
  /** `slow` and `refund` wait on these while set. */
  slowGate?: ReturnType<typeof latch>;
  refundGate?: ReturnType<typeof latch>;
  readonly definitions: BuildToolDefinition[];
}

function tools(): Tools {
  const t: Tools = {
    calls: { count: 0 },
    definitions: [],
  };
  const handler = (gate: () => ReturnType<typeof latch> | undefined) => async (): Promise<string> => {
    t.calls.count += 1;
    const g = gate();
    if (g !== undefined) {
      g.enter();
      await g.wait;
    }
    return 'done';
  };
  t.definitions.push(
    { name: 'ping', description: 'Ping the service', inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } } }, handler: handler(() => undefined) },
    { name: 'slow', description: 'Slow work', inputSchema: { type: 'object', properties: {} }, handler: handler(() => t.slowGate) },
    { name: 'refund', description: 'Refund an invoice', inputSchema: { type: 'object', properties: { invoice: { type: 'string', maxLength: 16 } } }, handler: handler(() => t.refundGate) },
  );
  return t;
}

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

/** A sink the test drives: up or down, an acknowledgement held back by a latch, a close held back by one. */
function testSink(): EvidenceSink & { up: boolean; seen: number[]; writes: number; hold?: ReturnType<typeof latch>; closeGate?: ReturnType<typeof latch>; closed: number } {
  const sink = {
    name: 'test-sink',
    up: true,
    seen: [] as number[],
    writes: 0,
    closed: 0,
    hold: undefined as ReturnType<typeof latch> | undefined,
    closeGate: undefined as ReturnType<typeof latch> | undefined,
    write: async (batch: readonly EvidenceRecord[]) => {
      sink.writes += 1;
      if (sink.hold !== undefined) {
        sink.hold.enter();
        await sink.hold.wait;
      }
      if (!sink.up) throw new Error('sink down');
      for (const r of batch) if (!sink.seen.includes(r.evidenceSeq)) sink.seen.push(r.evidenceSeq);
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    },
    close: async () => {
      sink.closed += 1;
      if (sink.closeGate !== undefined) {
        sink.closeGate.enter();
        await sink.closeGate.wait;
      }
    },
  };
  return sink;
}

const DEVELOPER: Principal = { kind: 'static', issuer: 'static', subject: 'dev', tenant: 'local', userKey: JSON.stringify(['static', 'dev']), budgetKey: 'dev' } as Principal;

interface Deployment {
  readonly started: Assembled;
  readonly tools: Tools;
  readonly logs: string[];
  readonly root: string;
  readonly journalDir: string | undefined;
  readonly approver: Principal;
  readonly store: StateStore | undefined;
}

interface DeploymentOptions {
  /** A journal (default); false: the test memory store in its place (evidence, no journal); 'none': roles only. */
  readonly journal?: boolean | 'none';
  readonly evidence?: EvidenceConfig;
  readonly evidenceIo?: EvidenceIo;
  readonly journalIo?: JournalIo;
  readonly journalConfig?: Partial<JournalConfig>;
  /** Log lines to console.error instead of the test's log. */
  readonly console?: boolean;
}

async function deployment(options: DeploymentOptions = {}): Promise<Deployment> {
  const root = await tempDir();
  const t = tools();
  const logs: string[] = [];
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  const developer = { issuer: 'static', subject: 'dev', tenant: 'local', userKey: JSON.stringify(['static', 'dev']), role: 'approver' };
  const serverInfo = { name: 'destroy-test', version: '1.0.0' };
  const log = options.console === true ? {} : { log: (line: string) => void logs.push(line) };
  let config: MCPackConfig;
  let store: StateStore | undefined;
  const journalDir = options.journal === true || options.journal === undefined ? join(root, 'journal') : undefined;
  if (options.journal === 'none') {
    config = { roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent' };
  } else if (options.journal === false) {
    store = createTestMemoryStateStore();
    config = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      defaultRole: 'agent',
      keys: deploymentKeys(),
      rulebook: RULEBOOK,
      developerApprover: { principal: developer, tokenFile },
    };
  } else {
    const file = join(root, 'manifest.json');
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'destroy-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
        tools: t.definitions.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    config = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      defaultRole: 'agent',
      keys: deploymentKeys(),
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: journalDir!, fsyncProbe: 'off', ...options.journalConfig },
      developerApprover: { principal: developer, tokenFile },
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
    };
  }
  const assembled = assemble(config, {
    ...createBuildBackend(t.definitions),
    serverInfo,
    ...(store === undefined ? {} : { store }),
    ...(journalDir === undefined ? {} : { journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, ...options.journalIo } }),
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, ...log, ...options.evidenceIo },
  });
  const started = await startAssembled(assembled);
  // Bounded, whatever a test left waiting.
  cleanups.push(() => started.handle.destroy({ timeoutMs: 0 }));
  return { started, tools: t, logs, root, journalDir, approver: started.developer?.principal ?? DEVELOPER, store };
}

const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: CallToolResult): string => (result.content as { text?: string }[]).map((c) => c.text ?? '').join('');
const call = (d: Deployment, name: string, args: unknown = {}) => d.started.gate.callTool(d.started.stdioPrincipal, name, args, signal());

/** Every evidence record in the journal file, through recovery's reader (the store may be closed). */
async function evidenceOnDisk(dir: string): Promise<EvidenceRecord[]> {
  const out: JournalRecord[] = [];
  const report = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps(), { onBatch: (b) => void out.push(...b.records) });
  expect(report.damage).toBeNull();
  return out.filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence').map((r) => r.record as unknown as EvidenceRecord);
}

async function evidenceIn(store: StateStore): Promise<EvidenceRecord[]> {
  const out: EvidenceRecord[] = [];
  for await (const [, entry] of store.scan(EVIDENCE_PREFIX)) out.push(entry.value as EvidenceRecord);
  return out;
}

/** The five ways a call reaches the gate (§5.1 step 1 "New calls"). */
const NEW_CALLS: readonly (readonly [string, unknown])[] = [
  ['ping', { n: 1 }],
  ['search_tools', { query: 'ping' }],
  ['call_tool', { name: 'ping', arguments: {} }],
  ['declare_intent', { tools: ['ping'] }],
  ['call_tool', { name: 'declare_intent', arguments: { tools: ['ping'] } }],
];

/** The held refund's hold, from the approver's list. */
async function heldRefund(d: Deployment): Promise<{ holdId: string; statementDigest: Digest }> {
  const held = await call(d, 'refund', { invoice: 'inv_1' });
  expect(held.isError).not.toBe(true);
  const [hold] = (await d.started.handle.approvals.list(d.approver)).holds;
  expect(hold!.status).toBe('pending');
  return { holdId: hold!.holdId, statementDigest: hold!.statementDigest };
}

// ─── The call ────────────────────────────────────────────────────────────────────

describe('§5.1 the call: one promise, never a rejection, the invalid-option line', () => {
  it('returns a promise; every call returns the first call\'s promise, later options ignored', async () => {
    const d = await deployment({ journal: 'none' });
    const first = d.started.handle.destroy();
    expect(first).toBeInstanceOf(Promise);
    expect(d.started.handle.destroy({ timeoutMs: 0 })).toBe(first);
    expect(d.started.handle.destroy({ timeoutMs: 'x' } as never)).toBe(first);
    await expect(first).resolves.toBeUndefined();
    expect(d.started.handle.destroy()).toBe(first);
  });

  it.each([
    ['a negative timeoutMs', { timeoutMs: -1 }],
    ['a fraction', { timeoutMs: 1.5 }],
    ['past 600,000', { timeoutMs: 600_001 }],
    ['not a number', { timeoutMs: '5' }],
    ['NaN', { timeoutMs: Number.NaN }],
    ['another key', { other: 1 }],
    ['another key beside timeoutMs', { timeoutMs: 10, other: 1 }],
    ['not an object', 7],
    ['null', null],
    ['an array', []],
  ])('%s logs the signed line once and uses 5,000 ms', async (_, options) => {
    const d = await deployment({ journal: 'none', console: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const done = d.started.handle.destroy(options as never);
    void d.started.handle.destroy(options as never);
    await done;
    expect(errors.mock.calls.map(([line]) => line)).toEqual([INVALID_LINE]);
  });

  it('a getter that throws, or a proxy that refuses its keys, is invalid: logged, never thrown', async () => {
    const d = await deployment({ journal: 'none', console: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const throwing = Object.defineProperty({}, 'timeoutMs', { enumerable: true, get: () => { throw new Error('boom'); } });
    let done: Promise<void> | undefined;
    expect(() => (done = d.started.handle.destroy(throwing as never))).not.toThrow();
    await expect(done).resolves.toBeUndefined();
    const e = await deployment({ journal: 'none', console: true });
    const proxy = new Proxy({}, { ownKeys: () => { throw new Error('no keys'); } });
    expect(() => (done = e.started.handle.destroy(proxy as never))).not.toThrow();
    await expect(done).resolves.toBeUndefined();
    expect(errors.mock.calls.map(([line]) => line)).toEqual([INVALID_LINE, INVALID_LINE]);
  });

  it('the valid edges log nothing: none, {}, 0, 600,000, and an undefined timeoutMs', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const options of [undefined, {}, { timeoutMs: 0 }, { timeoutMs: 600_000 }, { timeoutMs: undefined }]) {
      const d = await deployment({ journal: 'none', console: true });
      // 600,000 with nothing to wait for takes no time.
      await d.started.handle.destroy(options);
    }
    expect(errors.mock.calls.map(([line]) => line)).not.toContain(INVALID_LINE);
  });
});

// ─── Step 1: stop taking work ──────────────────────────────────────────────────────

describe('§5.1 step 1: a closing copy takes no new work, with or without a journal', () => {
  it('roles only (no evidence): every new call, search_tools and declare_intent included, gets the generic refusal', async () => {
    const d = await deployment({ journal: 'none' });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    const done = d.started.handle.destroy();
    for (const [name, args] of NEW_CALLS) {
      const result = await call(d, name, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(REFUSED);
    }
    await done;
    // After the promise too.
    expect(textOf(await call(d, 'ping'))).toMatch(REFUSED);
    expect(d.tools.calls.count).toBe(1);
  });

  it('the test store in place of a journal: each refusal is recorded as a denied record with rule gate.closing, no tool, its decision ID', async () => {
    const d = await deployment({ journal: false });
    const before = (await evidenceIn(d.store!)).length;
    const done = d.started.handle.destroy();
    const results = await Promise.all(NEW_CALLS.map(([name, args]) => call(d, name, args)));
    await done;
    const ids = results.map((r) => REFUSED.exec(textOf(r))?.[1]);
    expect(ids.every((id) => id !== undefined)).toBe(true);
    const denied = (await evidenceIn(d.store!)).slice(before) as CallerEvidenceRecord[];
    // The calls ran together: their records are in commit order.
    expect(denied.map((r) => [r.phase, r.tool, r.rulesFired, r.decisionId]).sort()).toEqual(
      ids.map((id) => ['denied', null, ['gate.closing'], id]).sort(),
    );
    expect(d.tools.calls.count).toBe(0);
    expect(d.started.handle.metrics().decisions.denied).toBe(NEW_CALLS.length);
  });

  it('a journal: each refusal is a denied record with rule gate.closing in the journal, written before the answer', async () => {
    const sink = testSink();
    const d = await deployment({ evidence: { sink } });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    // A call in flight holds the shutdown at step 2, well before step 8, while the calls are made.
    d.tools.slowGate = latch();
    const slow = call(d, 'slow');
    await vi.waitFor(() => expect(d.tools.slowGate!.entered).toBe(1), { timeout: 30_000 });
    const done = d.started.handle.destroy();
    const results: CallToolResult[] = [];
    for (const [name, args] of NEW_CALLS) results.push(await call(d, name, args));
    const ids = results.map((r) => REFUSED.exec(textOf(r))?.[1]);
    expect(ids.every((id) => id !== undefined)).toBe(true);
    d.tools.slowGate.open();
    expect(textOf(await slow)).toBe('done');
    await done;
    const denied = (await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'denied') as CallerEvidenceRecord[];
    expect(denied.map((r) => [r.tool, r.rulesFired, r.decisionId])).toEqual(ids.map((id) => [null, ['gate.closing'], id]));
    expect(d.tools.calls.count).toBe(2);
  }, 60_000);

  it('a call made after the promise resolved is refused and not recorded (step 8 on: nothing is recorded)', async () => {
    const d = await deployment({ journal: false });
    await d.started.handle.destroy();
    const before = (await evidenceIn(d.store!)).length;
    expect(textOf(await call(d, 'ping'))).toMatch(REFUSED);
    expect((await evidenceIn(d.store!)).length).toBe(before);
  });

  it('approvals: decide and act answer journal_unavailable, with and without a journal; the approver API answers 503; list and get are unchanged', async () => {
    for (const journal of [true, false]) {
      const d = await deployment({ journal });
      const hold = await heldRefund(d);
      // A call in flight holds the shutdown at step 2, so the store is still open for the reads below.
      d.tools.slowGate = latch();
      const slow = call(d, 'slow');
      await vi.waitFor(() => expect(d.tools.slowGate!.entered).toBe(1), { timeout: 30_000 });
      const done = d.started.handle.destroy();
      const request = { decision: 'approve' as const, statementDigest: hold.statementDigest };
      expect(await d.started.handle.approvals.decide(d.approver, hold.holdId, request)).toEqual({ ok: false, reason: 'journal_unavailable' });
      expect(await d.started.handle.approvals.act(d.approver, hold.holdId, { action: 'mark_done' } as never)).toEqual({ ok: false, reason: 'journal_unavailable' });
      const answer = await runRoute(d.started.handle.approvals, d.approver, { name: 'decision', holdId: hold.holdId }, request);
      expect(answer).toBe(ANSWERS.journalUnavailable);
      expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
      expect((await runRoute(d.started.handle.approvals, d.approver, { name: 'action', holdId: hold.holdId }, { action: 'mark_done' })).status).toBe(503);
      // Reads are unchanged: the hold is still pending, never run.
      expect((await d.started.handle.approvals.get(d.approver, hold.holdId))?.status).toBe('pending');
      expect((await d.started.handle.approvals.list(d.approver)).holds.map((h) => h.holdId)).toEqual([hold.holdId]);
      d.tools.slowGate.open();
      expect(textOf(await slow)).toBe('done');
      await done;
      // The slow call ran; the refund never did.
      expect(d.tools.calls.count).toBe(1);
    }
  }, 60_000);

  it('the approver listener closes, with and without a journal: pending and later whenActive() calls reject (§5.6)', async () => {
    for (const journal of [true, false]) {
      const d = await deployment({ journal });
      const surface = servingSurface(d.started);
      const socketPath = join(d.root, 'a.sock');
      const listener: MCPackApproverListener = await surface.createApproverListener({ socketPath });
      await listener.whenActive();
      expect(listener.active).toBe(true);
      await d.started.handle.destroy();
      expect(listener.active).toBe(false);
      await expect(listener.whenActive()).rejects.toThrow('MCPack: the approver listener closed before this copy listened.');
      expect(d.started.handle.metrics().approverListener).toEqual({ active: false });
    }
  }, 60_000);

  it('the listener, events, sweep and compaction duties start stopping at once; the drain duty is kept until the drain stops', async () => {
    const sink = testSink();
    const d = await deployment({ evidence: { sink } });
    const surface = servingSurface(d.started);
    const listener = await surface.createApproverListener({ socketPath: join(d.root, 'a.sock') });
    await listener.whenActive();
    // A run in flight holds the shutdown at step 2, after step 1.
    d.tools.slowGate = latch();
    const slow = call(d, 'slow');
    await vi.waitFor(() => expect(d.tools.slowGate!.entered).toBe(1), { timeout: 30_000 });
    const done = d.started.handle.destroy();
    await vi.waitFor(() => {
      const duties = d.started.handle.metrics().duties!;
      expect([duties.listener.held, duties.sweep.held, duties.compaction.held, duties.drain.held]).toEqual([false, false, false, true]);
    }, { timeout: 30_000 });
    d.tools.slowGate.open();
    expect(textOf(await slow)).toBe('done');
    await done;
    expect(d.started.handle.metrics().duties!.drain.held).toBe(false);
  }, 60_000);

  it('a listener created after destroy() is refused', async () => {
    const d = await deployment({ journal: false });
    const surface = servingSurface(d.started);
    await d.started.handle.destroy();
    await expect(surface.createApproverListener({ socketPath: join(d.root, 'b.sock') })).rejects.toThrow(/^MCPack: /);
  });
});
