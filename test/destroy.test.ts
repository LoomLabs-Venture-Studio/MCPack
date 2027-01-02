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
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANSWERS, runRoute } from '../src/approver/routes.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal, ResponseOutput, RiskEngine } from '../src/contracts.js';
import { SINK_POSITION_KEY } from '../src/evidence/drain.js';
import type { Checkpoint, CheckpointStore, EvidenceSink } from '../src/evidence/sink.js';
import { dutyLockName, heartbeatFile } from '../src/journal/duties.js';
import { locksDir } from '../src/journal/dir.js';
import { probeExclusiveInChild } from '../src/journal/locks.js';
import type { LockProvider } from '../src/journal/locks.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import { createFileOps } from '../src/journal/fileops.js';
import type { JournalRecord } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { DeploymentKeysConfig, KeyProvider } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { createMCPackProxy } from '../src/proxy.js';
import { clockRecordsLostLine, servingSurface, shutdownStepFailedLine, startAssembled, SUPERSEDED_EXIT_CODE } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { separateApprover, separateApproverMapping, stdioWithApproverApi } from './support/separate-approver.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import { EVIDENCE_PREFIX } from '../src/state/records.js';
import type { CallerEvidenceRecord, CommitBatch, CommitOptions, Digest, EvidenceRecord, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { EvidenceConfig, JournalConfig, MCPackApproverListener, MCPackConfig, MCPackProxyConfig } from '../src/types.js';
import { faultFs } from './support/fault-fs.js';
import { lockTable } from './support/journal-gate.js';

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
    destination: 'test:destroy',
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

interface Deployment {
  readonly started: Assembled;
  readonly tools: Tools;
  readonly logs: string[];
  readonly root: string;
  readonly keys: DeploymentKeysConfig | KeyProvider;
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
  /** Another copy, or a restart, on this deployment's directory and keys. */
  readonly root?: string;
  readonly keys?: DeploymentKeysConfig | KeyProvider;
  /** Assemble only: the test starts it (a startup that fails). */
  readonly assembleOnly?: boolean;
  /** `slow`'s and `refund`'s handler timeout (default: none for `slow`, 60 s for `refund`). */
  readonly handlerTimeoutMs?: number;
  /** The manifest's configuration generation (default 1): a copy with a higher one supersedes the others. */
  readonly generation?: number;
  /** A risk engine; with it, sessions are in use (21C's internal option). */
  readonly engine?: RiskEngine;
}

/** The rulebook, with `slow` and `refund` timed out after `handlerTimeoutMs` when it is given. */
function rulebookFor(options: DeploymentOptions): Rulebook {
  const ms = options.handlerTimeoutMs;
  if (ms === undefined) return RULEBOOK;
  const tools = RULEBOOK.tools;
  return { ...RULEBOOK, tools: { ...tools, slow: { ...tools.slow!, handlerTimeoutMs: ms }, refund: { ...tools.refund!, handlerTimeoutMs: ms } } } as Rulebook;
}

async function deployment(options: DeploymentOptions = {}): Promise<Deployment> {
  const root = options.root ?? (await tempDir());
  const keys = options.keys ?? deploymentKeys();
  const t = tools();
  const logs: string[] = [];
  // B-21A-4: enforce mode has no developer approver. A separate, verified approver decides in-process, and the
  // approver API is served to verified approvers (its own audience), as a deployment's real approvers are.
  const approverConfig = { identity: stdioWithApproverApi('agent'), roleMapping: separateApproverMapping('approver') };
  const serverInfo = { name: 'destroy-test', version: '1.0.0' };
  const log = options.console === true ? {} : { log: (line: string) => void (line.startsWith('MCPack: enforce mode:') || logs.push(line)) };
  const rulebook = rulebookFor(options);
  let config: MCPackConfig;
  let store: StateStore | undefined;
  const journalDir = options.journal === true || options.journal === undefined ? join(root, 'journal') : undefined;
  if (options.journal === 'none') {
    config = { roles: { agent: { tools: '*' }, approver: { tools: '*' } }, defaultRole: 'agent' };
  } else if (options.journal === false) {
    store = createTestMemoryStateStore();
    config = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      ...approverConfig,
      keys,
      rulebook,
      ...(options.engine === undefined ? {} : { riskEngine: options.engine }),
    };
  } else {
    const file = join(root, options.generation === undefined ? 'manifest.json' : `manifest-g${options.generation}.json`);
    writeFileSync(
      file,
      JSON.stringify({
        mcpackManifest: 1, deployment: { id: 'destroy-test', generation: options.generation ?? 1 }, evidence: { profile: 'facts' }, hooks: options.engine === undefined ? {} : { riskEngine: options.engine.version }, rulebook,
        tools: t.definitions.map((tool) => manifestToolEntry(tool, 'local')),
      }),
    );
    config = {
      roles: { agent: { tools: '*' }, approver: { tools: '*' } },
      ...approverConfig,
      keys,
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: journalDir!, fsyncProbe: 'off', ...options.journalConfig },
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      ...(options.engine === undefined ? {} : { riskEngine: options.engine }),
    };
  }
  const assembled = assembleEnforcing(config, {
    ...createBuildBackend(t.definitions),
    serverInfo,
    ...(store === undefined ? {} : { store }),
    ...(journalDir === undefined ? {} : { journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, ...options.journalIo } }),
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, ...log, ...options.evidenceIo },
  });
  // Bounded, whatever a test left waiting.
  cleanups.push(() => assembled.handle.destroy({ timeoutMs: 0 }));
  const started = options.assembleOnly === true ? assembled : await startAssembled(assembled);
  return { started, tools: t, logs, root, keys, journalDir, approver: separateApprover(), store };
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

/** The drain's position as the journal file holds it: the last `mcpack/sink` record, or null. */
async function positionOnDisk(dir: string): Promise<{ readonly evidenceSeq: number; readonly seq: number } | null> {
  let position: { readonly evidenceSeq: number; readonly seq: number } | null = null;
  const report = await inspectJournal(join(dir, JOURNAL_FILE), createFileOps(), {
    onBatch: (b) => {
      for (const r of b.records) if (r.kind === 'state' && r.key === SINK_POSITION_KEY && r.value !== null) position = r.value as typeof position;
    },
  });
  expect(report.damage).toBeNull();
  return position;
}

/** 1 … n. */
const through = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

const sorted = (values: readonly number[]): number[] => [...values].sort((a, b) => a - b);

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
    expect(errors.mock.calls.map(([line]) => line).filter((line) => !String(line).startsWith('MCPack: enforce mode:'))).toEqual([INVALID_LINE, INVALID_LINE]);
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

// ─── Steps 2 to 8 (Task 2) ──────────────────────────────────────────────────────

/** A checkpoint store that takes every append (compare-and-append isn't the subject), its latest stalled on demand. */
function takingCheckpoints(): CheckpointStore & { appends: number[]; stall: boolean; latestCalls: number } {
  let top: Checkpoint | null = null;
  const store = {
    location: 'remote' as const,
    destination: 'test:destroy',
    appends: [] as number[],
    stall: false,
    latestCalls: 0,
    latest: async (): Promise<Checkpoint | null> => {
      if (!store.stall) return top;
      store.latestCalls += 1;
      // Never answers, and ignores its signal.
      return new Promise<Checkpoint | null>(() => undefined);
    },
    append: async (cp: Checkpoint) => {
      store.appends.push(cp.seq);
      top = cp;
      return { ok: true as const };
    },
  };
  return store;
}

/** Waits until the sink acknowledged every evidence record in the open journal; resolves with the last one's evidenceSeq. */
async function drainedTo(d: Deployment): Promise<number> {
  let last = 0;
  await vi.waitFor(async () => {
    const records = await d.started.journal!.store()!.readAfter(0, { limit: 1_000_000 });
    const evidence = records.filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence');
    last = (evidence.at(-1)?.record as unknown as EvidenceRecord | undefined)?.evidenceSeq ?? 0;
    expect(d.started.handle.metrics().evidence!.ackedThroughEvidenceSeq).toBe(last);
  }, { timeout: 30_000, interval: 10 });
  return last;
}

/** The running drain tries the sink once, then waits a minute: what reaches the sink after that is the final drain's. */
const SLOW_RETRY: EvidenceIo = { drainBackoffMs: { min: 60_000, max: 60_000 } };

describe('§5.1 steps 2 to 8: in order, within the one bound', () => {
  it('a sink that answers: once the promise resolves the sink holds every evidence record through the target, and the stored position is the target', async () => {
    const sink = testSink();
    sink.up = false;
    const d = await deployment({ evidence: { sink }, evidenceIo: SLOW_RETRY });
    for (let n = 0; n < 5; n += 1) expect(textOf(await call(d, 'ping', { n }))).toBe('done');
    await vi.waitFor(() => expect(sink.writes).toBeGreaterThan(0), { timeout: 30_000 });
    expect(sink.seen).toEqual([]);
    sink.up = true;
    await d.started.handle.destroy();
    const onDisk = await evidenceOnDisk(d.journalDir!);
    const target = Math.max(...onDisk.map((r) => r.evidenceSeq));
    // Each call's completed record rode a durable: false batch: step 3's flush wrote it before the target was fixed.
    expect(onDisk.filter((r) => r.phase === 'completed')).toHaveLength(5);
    expect(sorted(sink.seen)).toEqual(through(target));
    expect((await positionOnDisk(d.journalDir!))?.evidenceSeq).toBe(target);
    expect(d.started.handle.metrics().evidence).toMatchObject({ ackedThroughEvidenceSeq: target });
    expect(sink.closed).toBe(1);
  }, 60_000);

  it('a sink that never answers: the promise resolves within D + the journal\'s bound + 2 s, and the journal opens again', async () => {
    const sink = testSink();
    sink.hold = latch();
    const d = await deployment({ evidence: { sink, sinkTimeoutMs: 600_000 } });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await vi.waitFor(() => expect(sink.hold!.entered).toBeGreaterThan(0), { timeout: 30_000 });
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 1_000 });
    const took = performance.now() - t0;
    // The final drain waited for the write until its deadline, ⌊7D/8⌋, and aborted it.
    expect(took).toBeGreaterThanOrEqual(875 - 10);
    expect(took).toBeLessThan(1_000 + 2_000 + 2_000);
    const again = await deployment({ root: d.root, keys: d.keys, evidence: { sink: testSink() } });
    expect(textOf(await call(again, 'ping'))).toBe('done');
  }, 60_000);

  it('a run on approval in flight is awaited: it finishes, and its completed record reaches the sink', async () => {
    const sink = testSink();
    const d = await deployment({ evidence: { sink } });
    d.tools.refundGate = latch();
    const { holdId, statementDigest } = await heldRefund(d);
    expect(await d.started.handle.approvals.decide(d.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(d.tools.refundGate!.entered).toBe(1), { timeout: 30_000 });
    const done = d.started.handle.destroy({ timeoutMs: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    d.tools.refundGate.open();
    await done;
    const completed = (await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'completed' && r.tool === 'refund');
    expect(completed).toHaveLength(1);
    expect(sink.seen).toContain(completed[0]!.evidenceSeq);
    expect(d.tools.calls.count).toBe(1);
  }, 60_000);

  it('a run on approval still going at the runs deadline is left running: the next copy sees it executing', async () => {
    const d = await deployment();
    // Never opened: the run outlives the copy, as after a crash.
    d.tools.refundGate = latch();
    const { holdId, statementDigest } = await heldRefund(d);
    expect(await d.started.handle.approvals.decide(d.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(d.tools.refundGate!.entered).toBe(1), { timeout: 30_000 });
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 400 });
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(200 - 10);
    expect(took).toBeLessThan(400 + 2_000 + 2_000);
    expect((await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'completed' && r.tool === 'refund')).toEqual([]);
    const again = await deployment({ root: d.root, keys: d.keys });
    expect((await again.started.handle.approvals.get(again.approver, holdId))?.status).toBe('executing');
  }, 60_000);

  // 20-RV-2 (m1): "Runs and calls that finish in step 2 write their completed or uncertain records before step 4 fixes
  // the target, so the final drain sends them" (§15.1), a late result included: one that comes after the handler timeout.

  it('a run past its handler timeout whose tool answers in step 2: its late completed record is written before the target, and the final drain sends it', async () => {
    const sink = testSink();
    const d = await deployment({ evidence: { sink }, handlerTimeoutMs: 200 });
    d.tools.refundGate = latch();
    const { holdId, statementDigest } = await heldRefund(d);
    expect(await d.started.handle.approvals.decide(d.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(d.tools.refundGate!.entered).toBe(1), { timeout: 30_000 });
    // The handler timeout passes while the tool works on: the run is a dead letter.
    await vi.waitFor(async () => expect((await d.started.handle.approvals.get(d.approver, holdId))?.status).toBe('uncertain'), { timeout: 30_000 });
    const done = d.started.handle.destroy({ timeoutMs: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The tool answers in step 2: a late success, which settles the dead letter.
    d.tools.refundGate.open();
    await done;
    const onDisk = await evidenceOnDisk(d.journalDir!);
    expect(onDisk.filter((r) => r.phase === 'completed' && r.tool === 'refund')).toHaveLength(1);
    // Every record on disk, the late one the last, reached the sink: it was written before the target was fixed.
    expect(sorted(sink.seen)).toEqual(through(Math.max(...onDisk.map((r) => r.evidenceSeq))));
    expect(d.tools.calls.count).toBe(1);
  }, 60_000);

  it('a direct call past its handler timeout whose tool answers in step 2: its late completed record is written before the target, and the final drain sends it', async () => {
    const sink = testSink();
    const d = await deployment({ evidence: { sink }, handlerTimeoutMs: 200 });
    d.tools.slowGate = latch();
    // The caller has the uncertain answer at the handler timeout; the tool works on.
    expect(textOf(await call(d, 'slow'))).toMatch(/^Outcome unknown: /);
    expect(d.tools.slowGate.entered).toBe(1);
    const done = d.started.handle.destroy({ timeoutMs: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    d.tools.slowGate.open();
    await done;
    const onDisk = await evidenceOnDisk(d.journalDir!);
    expect(onDisk.filter((r) => r.phase === 'completed' && r.tool === 'slow').map((r) => (r as CallerEvidenceRecord).rulesFired)).toEqual([['quota.completed_late']]);
    expect(sorted(sink.seen)).toEqual(through(Math.max(...onDisk.map((r) => r.evidenceSeq))));
  }, 60_000);

  it('a late answer that never comes doesn\'t extend step 2: a dead letter\'s tool and a timed-out call still working are left at the runs deadline', async () => {
    const d = await deployment({ handlerTimeoutMs: 200 });
    // Never opened: neither tool ever answers.
    d.tools.refundGate = latch();
    d.tools.slowGate = latch();
    const { holdId, statementDigest } = await heldRefund(d);
    expect(await d.started.handle.approvals.decide(d.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await d.started.handle.approvals.get(d.approver, holdId))?.status).toBe('uncertain'), { timeout: 30_000 });
    expect(textOf(await call(d, 'slow'))).toMatch(/^Outcome unknown: /);
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 400 });
    const took = performance.now() - t0;
    // Step 2 waited for both tools until the runs deadline, ⌊D/2⌋, and no longer.
    expect(took).toBeGreaterThanOrEqual(200 - 10);
    expect(took).toBeLessThan(400 + 2_000 + 2_000);
    expect((await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'completed')).toEqual([]);
  }, 60_000);

  it.each([400, 0])('a settlement that keeps losing to another writer doesn\'t hold it back: D = %i', async (timeoutMs) => {
    const d = await deployment({ handlerTimeoutMs: 50 });
    // Another writer changes the operation just before every settlement of it, so none ever commits.
    const store = d.started.journal!.store() as StateStore;
    const commit = store.commit;
    let lost = 0;
    Object.assign(store, {
      commit: async (batch: CommitBatch, opts?: CommitOptions) => {
        const op = Object.keys(batch.put).find((k) => k.startsWith('op/'));
        const found = op === undefined ? undefined : await store.get(op, { fresh: true });
        if (found !== undefined) {
          lost += 1;
          await commit({ put: { [op!]: found.value } });
        }
        return commit(batch, opts);
      },
    });
    d.tools.slowGate = latch();
    const answer = call(d, 'slow');
    await vi.waitFor(() => expect(lost).toBeGreaterThan(20), { timeout: 30_000 });
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs });
    // Within D plus the journal's bound (2 s), plus 2 s for a loaded machine.
    expect(performance.now() - t0).toBeLessThan(timeoutMs + 2_000 + 2_000);
    // The tries end too, and the call is answered.
    expect(textOf(await answer)).toMatch(/^Outcome unknown: /);
    const after = lost;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lost).toBe(after);
    expect((await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'uncertain')).toEqual([]);
  }, 60_000);

  /**
   * The durable wait of the two copies below, and so the journal's bound in their `destroy()`. A reservation must be
   * on disk within it, with each flush taking up to 1 s.
   */
  const HELD_WAIT = 4_000;

  /** A copy that can't have the journal's write lock while `cut`, another copy, and a call of the first whose timeout is still to be recorded: the caller was answered, its batch waits. */
  const heldUp = async () => {
    const table = lockTable();
    const own = table.provider();
    const lock = { cut: false };
    const journalConfig = { durableWaitTimeoutMs: HELD_WAIT };
    // The other copy starts first and holds the duties, so no duty's release keeps this one waiting for the lock.
    const other = await deployment({ handlerTimeoutMs: 50, journalConfig, journalIo: { locks: table.provider() } });
    await vi.waitFor(() => expect(other.started.handle.metrics().duties?.sweep?.held).toBe(true), { timeout: 30_000 });
    const d = await deployment({
      handlerTimeoutMs: 50,
      journalConfig,
      root: other.root,
      keys: other.keys,
      journalIo: { locks: { ...own, tryExclusive: (name) => !(lock.cut && name === 'write') && own.tryExclusive(name) } },
    });
    // Cut as the tool is called: its reservation is on disk, and the record of its timeout, 50 ms later, can't be.
    d.tools.slowGate = { ...latch(), enter: () => void (lock.cut = true) };
    expect(textOf(await call(d, 'slow'))).toMatch(/^Outcome unknown: /);
    expect(d.started.journal!.store()!.journalMetrics().durableTimeouts).toBeGreaterThan(0);
    // The other copy writes the call's operation first, so the waiting batch has lost and must be made again.
    const store = other.started.journal!.store()!;
    for await (const [key, entry] of store.scan('op/', { fresh: true })) {
      // It can't lose (it expects nothing): the flush is what says it is written, however long that takes.
      await store.commit({ put: { [key]: entry.value } });
      await store.flush();
    }
    return { d, lock };
  };

  it('a settlement still held up when destroy() is called is waited for, past the runs deadline too: tried again and written before the journal closes', async () => {
    const { d, lock } = await heldUp();
    const D = 2 * HELD_WAIT + 6_000;
    // Past step 2's deadline (D / 2) and the journal's own bound after it.
    const freed = D / 2 + HELD_WAIT + 600;
    const t0 = performance.now();
    const destroyed = d.started.handle.destroy({ timeoutMs: D });
    setTimeout(() => (lock.cut = false), freed);
    await expect(destroyed).resolves.toBeUndefined();
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(freed - 10);
    expect(took).toBeLessThan(D + HELD_WAIT + 2_000);
    const uncertain = (await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'uncertain') as CallerEvidenceRecord[];
    expect(uncertain.map((r) => r.rulesFired)).toEqual([['quota.uncertain_timeout']]);
  }, 60_000);

  it.each([1_000, 0])('a settlement held up for good doesn\'t hold it back: D = %i', async (timeoutMs) => {
    const { d, lock } = await heldUp();
    const t0 = performance.now();
    await expect(d.started.handle.destroy({ timeoutMs })).resolves.toBeUndefined();
    // Within D plus the journal's bound, plus 2 s for a loaded machine.
    expect(performance.now() - t0).toBeLessThan(timeoutMs + HELD_WAIT + 2_000);
    await d.started.gate.settlementsIdle();
    lock.cut = false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'uncertain')).toEqual([]);
  }, 60_000);

  it('D = 0: no wait for calls in flight, no final drain, no checkpoint attempt; the sink\'s close is called, and waited for within the journal\'s bound only', async () => {
    const cps = takingCheckpoints();
    const sink = Object.assign(testSink(), { checkpoints: cps });
    const d = await deployment({ evidence: { sink, checkpointIntervalMs: 600_000 }, evidenceIo: SLOW_RETRY });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    // Startup's checkpoint, then the first acknowledgement's at once; the next waits for the interval.
    await vi.waitFor(() => expect(cps.appends).toHaveLength(2), { timeout: 30_000 });
    expect(textOf(await call(d, 'ping', { n: 1 }))).toBe('done');
    await drainedTo(d);
    const anchored = [...cps.appends];
    // The sink goes down; a call leaves evidence a final drain would send.
    sink.up = false;
    const writes = sink.writes;
    expect(textOf(await call(d, 'ping', { n: 2 }))).toBe('done');
    await vi.waitFor(() => expect(sink.writes).toBe(writes + 1), { timeout: 30_000 });
    sink.up = true;
    sink.closeGate = latch();
    // A call in flight isn't waited for (it never finishes).
    d.tools.slowGate = latch();
    void call(d, 'slow').catch(() => undefined);
    await vi.waitFor(() => expect(d.tools.slowGate!.entered).toBe(1), { timeout: 30_000 });
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 0 });
    // 20-RV-10: the close that never finishes holds destroy() back for the journal's bound (2 s), not longer.
    expect(performance.now() - t0).toBeLessThan(0 + 2_000 + 1_000);
    expect(d.logs).toContain(shutdownStepFailedLine('closing the evidence sink', new Error("it didn't finish within the shutdown's bound")));
    expect(sink.writes).toBe(writes + 1);
    expect(cps.appends).toEqual(anchored);
    expect(sink.closeGate.entered).toBe(1);
    // What wasn't sent stays in the journal for the next holder.
    const onDisk = await evidenceOnDisk(d.journalDir!);
    expect((await positionOnDisk(d.journalDir!))!.evidenceSeq).toBeLessThan(Math.max(...onDisk.map((r) => r.evidenceSeq)));
  }, 60_000);

  it('two copies: the other copy takes the drain duty only after the final drain\'s last commit, and sends from that position', async () => {
    const table = lockTable();
    const sink = testSink();
    sink.up = false;
    const io = (): JournalIo => ({ allowTmpfsForTests: true, probe: async () => 'blocked', locks: table.provider(), duties: { timers: false } });
    const a = await deployment({ evidence: { sink }, journalIo: io(), evidenceIo: SLOW_RETRY });
    const b = await deployment({ root: a.root, keys: a.keys, evidence: { sink }, journalIo: io(), evidenceIo: SLOW_RETRY });
    expect(a.started.handle.metrics().duties!.drain.held).toBe(true);
    expect(b.started.handle.metrics().duties!.drain.held).toBe(false);
    for (let n = 0; n < 3; n += 1) {
      expect(textOf(await call(a, 'ping', { n }))).toBe('done');
      expect(textOf(await call(b, 'ping', { n }))).toBe('done');
    }
    // B's last completed record is on disk before A fixes its target (A's flush is its own queue's).
    await b.started.journal!.store()!.flush();
    // A's final drain sends; its write waits on the latch while B tries the duties.
    sink.up = true;
    const hold = latch();
    sink.hold = hold;
    const done = a.started.handle.destroy({ timeoutMs: 30_000 });
    await vi.waitFor(() => expect(hold.entered).toBe(1), { timeout: 30_000 });
    await b.started.journal!.duties()!.tick();
    expect(b.started.handle.metrics().duties!.drain.held).toBe(false);
    sink.hold = undefined;
    hold.open();
    await done;
    // Everything through the target, both copies' records, is at the sink and recorded as acknowledged.
    const target = (await positionOnDisk(a.journalDir!))!.evidenceSeq;
    expect(target).toBe(Math.max(...(await evidenceOnDisk(a.journalDir!)).map((r) => r.evidenceSeq)));
    expect(sorted(sink.seen)).toEqual(through(target));
    // B takes the duty at its next try, and sends from A's position.
    await b.started.journal!.duties()!.tick();
    expect(b.started.handle.metrics().duties!.drain.held).toBe(true);
    await vi.waitFor(() => expect(b.started.journal!.evidence.drain()!.status().position.evidenceSeq).toBe(target), { timeout: 30_000 });
  }, 60_000);

  it('proxy: an upstream that ignores the end of its stdin and SIGTERM is killed within D + 4 s', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const root = await tempDir();
    const log = join(root, 'upstream.log');
    const fixture = fileURLToPath(new URL('./support/proxy-upstream.mjs', import.meta.url));
    const surface = await createMCPackProxy({
      allowAll: true,
      upstreams: [{ id: 'payments', transport: 'stdio', command: process.execPath, args: [fixture, `--log=${log}`, '--mode=stubborn'] }],
    } as MCPackProxyConfig);
    cleanups.push(() => surface.handle.destroy({ timeoutMs: 0 }));
    const events = (): { event: string; pid?: number }[] => readFileSync(log, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { event: string; pid?: number });
    const pid = events().find((e) => e.event === 'start')!.pid!;
    const t0 = performance.now();
    await surface.handle.destroy({ timeoutMs: 500 });
    const took = performance.now() - t0;
    // Both grace periods ran (2 s after its stdin ended, 2 s after SIGTERM), then SIGKILL.
    expect(took).toBeGreaterThanOrEqual(3_900);
    expect(took).toBeLessThan(500 + 4_000 + 2_000);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(events().map((e) => e.event)).toEqual(expect.arrayContaining(['stdin-end', 'sigterm']));
  }, 60_000);

  it('a duty stop that never settles: the promise still resolves within D + the journal\'s bound', async () => {
    const d = await deployment({ journalIo: { compaction: { start: () => undefined, stop: () => new Promise<void>(() => undefined) } } });
    expect(d.started.handle.metrics().duties!.compaction.held).toBe(true);
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 1_000 });
    const took = performance.now() - t0;
    // Step 8 waited for it until start + D, then went on.
    expect(took).toBeGreaterThanOrEqual(1_000 - 10);
    expect(took).toBeLessThan(1_000 + 2_000 + 2_000);
  }, 60_000);

  it('a step that fails is logged once, and the next steps still run: the promise resolves and the journal closes', async () => {
    const sink = Object.assign(testSink(), {
      close: (): Promise<void> => {
        throw new Error('the sink broke');
      },
    });
    const d = await deployment({
      evidence: { sink },
      journalIo: { compaction: { start: () => undefined, stop: () => Promise.reject(new Error('the compaction broke')) } },
    });
    expect(textOf(await call(d, 'ping', { n: 1 }))).toBe('done');
    // Nothing here waits for the bound: it is only room for a slow disk, as the final drain must send all of it.
    await d.started.handle.destroy({ timeoutMs: 30_000 });
    const failed = d.logs.filter((line) => line.startsWith('MCPack: at shutdown, '));
    expect(failed).toEqual(
      expect.arrayContaining([
        shutdownStepFailedLine('closing the evidence sink', new Error('the sink broke')),
      ]),
    );
    for (const line of failed) expect(line).toMatch(/^MCPack: at shutdown, .+ failed \(.+\); the shutdown went on\.$/);
    expect(new Set(failed).size).toBe(failed.length);
    // The steps after them ran: the final drain sent everything, and the journal closed (its locks are free).
    expect(sorted(sink.seen)).toEqual(through(Math.max(...(await evidenceOnDisk(d.journalDir!)).map((r) => r.evidenceSeq))));
    // The default sink after the test's own: another configuration (21A-03), so generation 2.
    const again = await deployment({ root: d.root, keys: d.keys, generation: 2 });
    expect(textOf(await call(again, 'ping', { n: 2 }))).toBe('done');
  }, 60_000);

  it('a compaction in progress is awaited to its end, past D: its tick first waits up to 10 s for the checkpoint store', async () => {
    const cps = takingCheckpoints();
    const sink = Object.assign(testSink(), { checkpoints: cps });
    const clock = { wall: Date.now() };
    const d = await deployment({ evidence: { sink }, journalIo: { wall: () => clock.wall, compactionTimers: false } });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    // A day later the daily compaction is due; its tick first asks the checkpoint store, which never answers.
    clock.wall += 25 * 3_600_000;
    cps.stall = true;
    let compacted: number | undefined;
    void d.started.journal!.compaction()!.tick().then(() => (compacted = performance.now()));
    await vi.waitFor(() => expect(cps.latestCalls).toBe(1), { timeout: 30_000 });
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 500 });
    const resolved = performance.now();
    expect(compacted).toBeDefined();
    expect(resolved).toBeGreaterThanOrEqual(compacted!);
    expect(resolved - t0).toBeGreaterThan(500 + 5_000);
    expect(resolved - t0).toBeLessThan(500 + 10_000 + 5_000);
    expect(d.started.handle.metrics().journal!.compactions).toBe(1);
  }, 60_000);

  // 20-RV-4 (finding 2 (a)): a step may be cut short, but no later step runs under a write or a lock an earlier one
  // still holds, even once the bound is spent; and the bound isn't extended.

  it('a spent bound keeps the order: with D = 0 and a write in flight that ignores its abort, the sink closes and the drain duty\'s lock is released only once it settled', async () => {
    const table = lockTable();
    const other = table.provider();
    const lockFree = (): boolean => {
      const taken = other.tryExclusive(dutyLockName('drain'));
      if (taken) other.release(dutyLockName('drain'));
      return taken;
    };
    const events: string[] = [];
    let slow = false;
    let entered!: () => void;
    const inWrite = new Promise<void>((resolve) => (entered = resolve));
    const sink: EvidenceSink = {
      name: 'order-sink',
      destination: 'test:name-833',
      write: async (batch) => {
        if (slow) {
          entered();
          // It ignores its abort, and settles 300 ms later.
          await new Promise((resolve) => setTimeout(resolve, 300));
          events.push(`write settled, lock ${lockFree() ? 'free' : 'held'}`);
        }
        return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
      },
      close: async () => void events.push('sink closed'),
    };
    const d = await deployment({ evidence: { sink }, journalIo: { locks: table.provider() } });
    expect(d.started.handle.metrics().duties!.drain.held).toBe(true);
    slow = true;
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await inWrite;
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 0 });
    events.push(`destroy resolved, lock ${lockFree() ? 'free' : 'held'}`);
    // D + the journal's bound (2 s): the journal's close waited for the write within its own bound.
    expect(performance.now() - t0).toBeLessThan(0 + 2_000 + 1_000);
    expect(events).toEqual(['write settled, lock held', 'sink closed', 'destroy resolved, lock free']);
  }, 60_000);

  // 20-RV-10 (review round 2, review finding #2): with the bound spent before the drain is quiet, the sink's close either
  // finishes within destroy()'s bound, a failure logged as that step's, or is never called once destroy() resolved.

  it('a spent bound: the sink\'s close still finishes before destroy() resolves, and its failure is logged as the step\'s', async () => {
    let closeStarted = false;
    let closeFinished = false;
    let entered!: () => void;
    const inWrite = new Promise<void>((resolve) => (entered = resolve));
    let slow = false;
    const sink: EvidenceSink = {
      name: 'slow-close',
      destination: 'test:name-868',
      write: async (batch) => {
        if (slow) {
          entered();
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
      },
      close: async () => {
        closeStarted = true;
        await new Promise((resolve) => setTimeout(resolve, 150));
        closeFinished = true;
        throw new Error('sink close failed');
      },
    };
    const d = await deployment({ evidence: { sink } });
    slow = true;
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await inWrite;
    await d.started.handle.destroy({ timeoutMs: 0 });
    expect([closeStarted, closeFinished]).toEqual([true, true]);
    expect(d.logs).toContain(shutdownStepFailedLine('closing the evidence sink', new Error('sink close failed')));
  }, 60_000);

  it('a spent bound and a write that outlasts the journal\'s bound: the sink is never closed after destroy() resolved, and the log says so', async () => {
    let closed = 0;
    let entered!: () => void;
    const inWrite = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const hung = new Promise<void>((resolve) => (release = resolve));
    cleanups.push(() => release());
    let slow = false;
    const sink: EvidenceSink = {
      name: 'hung-write',
      destination: 'test:name-901',
      write: async (batch) => {
        if (slow) {
          entered();
          await hung;
        }
        return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
      },
      close: async () => void (closed += 1),
    };
    // The journal's bound, which destroy() waits out here; the call's reservation must be on disk within it too.
    const d = await deployment({ evidence: { sink }, journalConfig: { durableWaitTimeoutMs: HELD_WAIT } });
    slow = true;
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await inWrite;
    await d.started.handle.destroy({ timeoutMs: 0 });
    release();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toBe(0);
    expect(d.logs).toContain(shutdownStepFailedLine('closing the evidence sink', new Error("it was not called, as a sink write or the drain duty's release was still running")));
  }, 60_000);

  // 20-RV-10 (review round 2, review finding #5): step 8 waits for the drain duty's release, within the journal's bound,
  // before the store closes, so the release can still zero the heartbeat (a surviving copy takes the duty at once).

  it('a spent bound: the drain duty\'s release, held back by a write that ignores its abort, still zeroes the heartbeat', async () => {
    let slow = false;
    let entered!: () => void;
    const inWrite = new Promise<void>((resolve) => (entered = resolve));
    const sink: EvidenceSink = {
      name: 'late-write',
      destination: 'test:name-930',
      write: async (batch) => {
        if (slow) {
          entered();
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
      },
      close: async () => undefined,
    };
    const d = await deployment({ evidence: { sink } });
    const hb = heartbeatFile(d.journalDir!, 'drain');
    expect(statSync(hb).mtimeMs).toBeGreaterThan(0);
    slow = true;
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await inWrite;
    await d.started.handle.destroy({ timeoutMs: 0 });
    expect(statSync(hb).mtimeMs).toBe(0);
  }, 60_000);

  // 20-RV-10 (review finding #5 (b)): the stops of the sweep and events duties, unregistered in step 1, are waited for within
  // the journal's bound before its locks are released, with a spent bound too.

  it('a spent bound: the sweep duty\'s stop is waited for, within the journal\'s bound, before destroy() resolves', async () => {
    const events: string[] = [];
    const d = await deployment({ journalConfig: { durableWaitTimeoutMs: 1_000 } });
    const duties = d.started.journal!.duties()!;
    const unregister = duties.unregister.bind(duties);
    // The sweep duty's stop takes 300 ms to settle.
    duties.unregister = async (name) => {
      await unregister(name);
      if (name === 'sweep') {
        await new Promise((resolve) => setTimeout(resolve, 300));
        events.push('sweep stop settled');
      }
    };
    await d.started.handle.destroy({ timeoutMs: 0 });
    events.push('destroy resolved');
    expect(events).toEqual(['sweep stop settled', 'destroy resolved']);
  }, 60_000);

  it('a spent bound and a duty stop that never settles: destroy() resolves within the journal\'s bound', async () => {
    // The bound is also what the start's own records have to reach the disk.
    const bound = 2_000;
    const d = await deployment({ journalConfig: { durableWaitTimeoutMs: bound } });
    const duties = d.started.journal!.duties()!;
    const unregister = duties.unregister.bind(duties);
    duties.unregister = async (name) => {
      await unregister(name);
      if (name === 'events') await new Promise<void>(() => undefined);
    };
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 0 });
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(bound - 10);
    expect(took).toBeLessThan(bound + 2_000);
    // The journal did close, in the little time it gets past the bound: nothing says that it didn't.
    expect(d.logs.filter((line) => line.includes('closing the journal'))).toEqual([]);
  }, 60_000);

  // 20-RV-10 (CTO, item 3): step 8 is one deadline. A sink write that never settles holds the release back for the
  // journal's bound; the store's close then gets only the time left, so a write lock held elsewhere, with a batch
  // queued behind it, doesn't add a second bound: destroy() stays within D + the journal's bound.

  it('the double fault: a hung sink write and the journal\'s write lock held elsewhere resolve within D + the journal\'s bound', async () => {
    const table = lockTable();
    const other = table.provider();
    let slow = false;
    let entered!: () => void;
    const inWrite = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const hung = new Promise<void>((resolve) => (release = resolve));
    cleanups.push(() => release());
    const sink: EvidenceSink = {
      name: 'hung-write',
      destination: 'test:name-1000',
      write: async (batch) => {
        if (slow) {
          entered();
          await hung;
        }
        return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
      },
      close: async () => undefined,
    };
    const bound = 1_000;
    const d = await deployment({ evidence: { sink }, journalIo: { locks: table.provider() }, journalConfig: { durableWaitTimeoutMs: bound } });
    slow = true;
    expect(textOf(await call(d, 'ping'))).toBe('done');
    await inWrite;
    // Another process takes the journal's write lock for good, as soon as the gate's last flush has released it; a
    // call's batch queues behind it.
    await vi.waitFor(() => expect(other.tryExclusive('write')).toBe(true), { timeout: 20_000, interval: 1 });
    cleanups.push(() => other.release('write'));
    void call(d, 'ping', { n: 1 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs: 0 });
    expect(performance.now() - t0).toBeLessThan(bound + 600);
  }, 60_000);

  // A flush can't be given up: its bytes may still reach the journal, so no other copy may write until it has ended. The
  // locks are the real ones here, and another process asks for them.

  for (const D of [0, 1_000]) {
    for (const when of ['a flush in flight', "the shutdown's own first flush"] as const) {
      it(`a disk that never answers, D = ${D}, ${when}: destroy() resolves within D + the journal's bound and logs one line, and the write and presence locks are free only once the flush has ended`, async () => {
        const disk = faultFs();
        const hung = latch();
        let hang = false;
        disk.before('fsync', async () => {
          if (!hang) return;
          hung.enter();
          await hung.wait;
        });
        const d = await deployment({ journalIo: { raw: disk.raw } });
        cleanups.push(() => hung.open());
        const askedElsewhere = async (): Promise<string[]> =>
          Promise.all(['write', 'presence'].map((name) => probeExclusiveInChild(join(locksDir(d.journalDir!), `${name}.lock`))));
        expect(textOf(await call(d, 'ping'))).toBe('done');
        hang = true;
        const waiting = when === 'a flush in flight' ? call(d, 'ping', { n: 1 }) : undefined;
        if (waiting !== undefined) await vi.waitFor(() => expect(hung.entered).toBe(1), { timeout: 20_000, interval: 1 });
        // The moment each timer is due, which a slow runner doesn't move, and the end of the journal's bound.
        const due: number[] = [];
        const { setTimeout: realTimer } = globalThis;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) => {
          due.push(performance.now() + ms);
          return realTimer(run, ms);
        }) as typeof setTimeout);
        cleanups.push(() => vi.restoreAllMocks());
        const store = d.started.journal!.store()!;
        const close = store.close.bind(store);
        let bound = Number.NaN;
        store.close = (options) => {
          bound = performance.now() + options!.timeoutMs!;
          return close(options);
        };
        const t0 = performance.now();
        const resolved = d.started.handle.destroy({ timeoutMs: D }).then(() => performance.now() - t0);
        const took = await Promise.race([resolved, new Promise<'never'>((resolve) => setTimeout(() => resolve('never'), 20_000))]);
        expect(took).not.toBe('never');
        // The journal's bound (2 s), and half a second for a close that is nearly done.
        expect(took).toBeGreaterThanOrEqual(2_000 - 10);
        expect(took).toBeLessThan(D + 2_000 + 500 + 2_000);
        expect(due.some((at) => Math.abs(at - (bound + 500)) < 50)).toBe(true);
        expect(hung.entered).toBe(1);
        expect(await askedElsewhere()).toEqual(['blocked', 'blocked']);
        expect(d.logs.filter((line) => line.startsWith('MCPack: at shutdown, closing the journal failed'))).toEqual([
          "MCPack: at shutdown, closing the journal failed (it didn't finish within the shutdown's bound, as when the disk doesn't answer; " +
            "this copy keeps the journal's locks until it does, or until the process ends); the shutdown went on.",
        ]);
        if (waiting !== undefined) expect(textOf(await waiting)).toMatch(REFUSED);
        // The disk answers: the flush ends, then both locks go, and the journal is whole for the next copy.
        hang = false;
        hung.open();
        await vi.waitFor(async () => expect(await askedElsewhere()).toEqual(['acquired', 'acquired']), { timeout: 20_000, interval: 50 });
        const again = await deployment({ root: d.root, keys: d.keys });
        expect(textOf(await call(again, 'ping', { n: 2 }))).toBe('done');
        // The refused call never ran, although its record reached the disk after all.
        expect(d.tools.calls.count).toBe(1);
      }, 60_000);
    }
  }

  // 20-RV-4 (finding 2 (b)): §15.1 step 5, "its position is committed ... after each acknowledgement and before it
  // sends again or stops", for an acknowledgement just before the drain deadline.

  it('the final drain owns its deadline: a write the sink acknowledges just before it has its position committed, and anchored by step 6, before the drain stops', async () => {
    const cps = takingCheckpoints();
    const sink = Object.assign(testSink(), { checkpoints: cps });
    sink.up = false;
    const D = 10_000;
    const drainBy = Math.floor((7 * D) / 8);
    let t0 = Number.POSITIVE_INFINITY;
    const d = await deployment({
      evidence: { sink, checkpointIntervalMs: 600_000 },
      evidenceIo: {
        ...SLOW_RETRY,
        // The final drain's acknowledgement is recorded only once the drain deadline has passed.
        beforeAck: async () => {
          const left = t0 + drainBy + 200 - performance.now();
          if (left > 0 && left <= drainBy + 200) await new Promise((resolve) => setTimeout(resolve, left));
        },
      },
    });
    for (let n = 0; n < 3; n += 1) expect(textOf(await call(d, 'ping', { n }))).toBe('done');
    await vi.waitFor(() => expect(sink.writes).toBeGreaterThan(0), { timeout: 30_000 });
    expect(sink.seen).toEqual([]);
    // The final drain's write is acknowledged 750 ms before the drain deadline.
    sink.up = true;
    const hold = latch();
    sink.hold = hold;
    t0 = performance.now();
    const timer = setTimeout(() => hold.open(), drainBy - 750);
    cleanups.push(() => clearTimeout(timer));
    await d.started.handle.destroy({ timeoutMs: D });
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(drainBy + 200 - 10);
    expect(took).toBeLessThan(D + 2_000 + 2_000);
    const onDisk = await evidenceOnDisk(d.journalDir!);
    const target = onDisk.reduce((a, b) => (b.evidenceSeq > a.evidenceSeq ? b : a));
    expect(sorted(sink.seen)).toEqual(through(target.evidenceSeq));
    expect((await positionOnDisk(d.journalDir!))?.evidenceSeq).toBe(target.evidenceSeq);
    // Step 6's one checkpoint attempt anchored it.
    expect(cps.appends.at(-1)).toBe(target.seq);
  }, 60_000);
});

// ─── 21C contracts §6.5: a response hook at shutdown ─────────────────────────────

describe('SS-12: destroy() and a direct call whose answer is being checked', () => {
  const WITHHELD = /^The call ran, but MCPack couldn't confirm that its answer was recorded, so the answer isn't shown\./;
  /** A hook that answers when `open` is called, or never. */
  const checking = () => {
    const state = { runs: 0, aborted: false, open: (): void => undefined };
    const engine: RiskEngine = {
      name: 'detector', version: '1',
      evaluateCall: () => ({ outcome: 'allow', scores: {}, rulesFired: [] }) as never,
      evaluateResponse: (_ctx, abort) => {
        state.runs += 1;
        abort.addEventListener('abort', () => (state.aborted = true));
        return new Promise<ResponseOutput>((resolve) => (state.open = () => resolve({ scores: { pii: 1 }, rulesFired: [{ id: 'd.pii' }] })));
      },
    };
    return { state, engine };
  };
  const settledAs = async (d: Deployment): Promise<unknown> =>
    (await evidenceOnDisk(d.journalDir!)).filter((r) => r.phase === 'completed').map((r) => (r as CallerEvidenceRecord).rulesFired);

  it('waits for the hook and its settlement: the answer is given, and what the hook found is on disk', async () => {
    const { state, engine } = checking();
    const d = await deployment({ engine });
    const answer = call(d, 'ping');
    await vi.waitFor(() => expect(state.runs).toBe(1));
    let done = false;
    // Room for a slow runner: the wait for work in flight is half of this.
    const destroying = d.started.handle.destroy({ timeoutMs: 60_000 }).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([done, state.aborted]).toEqual([false, false]);
    state.open();
    expect(textOf(await answer)).toBe('done');
    await destroying;
    expect(await settledAs(d)).toEqual([['quota.completed', 'd.pii']]);
  });

  it.each([[600], [0]])('a hook that hangs is aborted at the end of step 2, and its answer is marked and given (timeoutMs %i)', async (timeoutMs) => {
    const { state, engine } = checking();
    const d = await deployment({ engine });
    const answer = call(d, 'ping');
    await vi.waitFor(() => expect(state.runs).toBe(1));
    const destroying = d.started.handle.destroy({ timeoutMs });
    // Without a step 2 the check ends at once, not when the hook's own second is over.
    await new Promise((resolve) => setImmediate(resolve));
    expect(state.aborted).toBe(timeoutMs === 0);
    await destroying;
    expect(state.aborted).toBe(true);
    expect(textOf(await answer)).toBe('done');
    expect(await settledAs(d)).toEqual([['quota.completed', 'response.timeout']]);
    expect(d.started.handle.metrics().responses).toEqual({ checked: 0, unscreened: 1, withheldFailed: 0, withheldSlow: 0 });
  });

  /**
   * A copy whose `count` answers of one person are being checked, beside another copy that holds the duties: then no
   * duty's release keeps this one's journal open while the settlements take their turns (QA of PR #80, finding 1).
   */
  const besideAnother = async (count: number, boundMs: number, locksOf = (locks: LockProvider): LockProvider => locks) => {
    const table = lockTable();
    const { state, engine } = checking();
    const journalConfig = { durableWaitTimeoutMs: boundMs };
    const other = await deployment({ engine, journalConfig, journalIo: { locks: table.provider() } });
    await vi.waitFor(() => expect(Object.values(other.started.handle.metrics().duties!).filter((duty) => duty.held).length).toBeGreaterThanOrEqual(3), { timeout: 30_000 });
    const d = await deployment({ engine, journalConfig, root: other.root, keys: other.keys, journalIo: { locks: locksOf(table.provider()) } });
    const answers = Array.from({ length: count }, (_, n) => call(d, 'ping', { n }));
    await vi.waitFor(() => expect(state.runs).toBe(count), { timeout: 30_000 });
    return { d, answers };
  };

  it.each([
    [2, 0], [2, 100], [2, 1_000],
    [12, 0], [12, 100], [12, 1_000],
  ])('%i answers of one person whose hooks hang: each is marked, on disk and given (timeoutMs %i)', async (count, timeoutMs) => {
    // The bound has room for a slow runner.
    const { d, answers } = await besideAnother(count, 30_000);
    await d.started.handle.destroy({ timeoutMs });
    expect((await Promise.all(answers)).map(textOf)).toEqual(answers.map(() => 'done'));
    expect(await settledAs(d)).toEqual(answers.map(() => ['quota.completed', 'response.timeout']));
    expect(d.started.handle.metrics().responses).toEqual({ checked: 0, unscreened: count, withheldFailed: 0, withheldSlow: 0 });
  }, 90_000);

  it.each([[0], [1_000]])("settlements that can't land are waited for inside the journal's own bound, then withheld (timeoutMs %i)", async (timeoutMs) => {
    let cut = false;
    const bound = 4_000;
    const { d, answers } = await besideAnother(12, bound, (locks) => ({ ...locks, tryExclusive: (name) => !(cut && name === 'write') && locks.tryExclusive(name) }));
    cut = true;
    const t0 = performance.now();
    await d.started.handle.destroy({ timeoutMs });
    // D plus the journal's bound once, not twice, plus 2 s for a loaded machine.
    expect(performance.now() - t0).toBeLessThan(timeoutMs + bound + 2_000);
    for (const answer of await Promise.all(answers)) expect(textOf(answer)).toMatch(WITHHELD);
    expect(await settledAs(d)).toEqual([]);
    expect(d.started.handle.metrics().responses).toEqual({ checked: 0, unscreened: 12, withheldFailed: 12, withheldSlow: 0 });
  }, 60_000);

  it.each([[false], [true]])('an answer that comes after step 2 is marked without running the hook; once the journal is closed it is withheld (journal: %s)', async (journal) => {
    const { state, engine } = checking();
    const d = await deployment({ engine, journal });
    d.tools.slowGate = latch();
    const answer = call(d, 'slow');
    await vi.waitFor(() => expect(d.tools.slowGate!.entered).toBe(1));
    await d.started.handle.destroy({ timeoutMs: 0 });
    d.tools.slowGate.open();
    expect(textOf(await answer)).toMatch(journal ? WITHHELD : /^done$/);
    expect([state.runs, d.started.handle.metrics().responses!.unscreened]).toEqual([0, 1]);
    expect(d.logs.filter((line) => line.includes("session couldn't be read"))).toEqual([]);
  });

  it.each([[600], [0]])("a settlement that can't land gives the fixed text, and destroy() resolves (timeoutMs %i)", async (timeoutMs) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { state, engine } = checking();
    const fault = faultFs();
    const d = await deployment({ engine, journalIo: { raw: fault.raw } });
    const answer = call(d, 'ping');
    await vi.waitFor(() => expect(state.runs).toBe(1));
    fault.fail('fsync', 'EIO');
    await d.started.handle.destroy({ timeoutMs });
    expect(textOf(await answer)).toMatch(WITHHELD);
    expect(d.started.handle.metrics().responses).toMatchObject({ unscreened: 1, withheldFailed: 1 });
    expect(d.logs.filter((line) => line.includes("session couldn't be read"))).toEqual([]);
  });
});

describe('§5.1 "Other callers": the three startup failures call destroy({ timeoutMs: 0 })', () => {
  it('a key load that fails, a journal that doesn\'t open, evidence that doesn\'t start: each rejects with its own message, refuses calls, and leaves no lock held', async () => {
    const table = lockTable();
    const free = (): boolean => {
      const other = table.provider();
      const taken = other.tryExclusive('presence');
      other.close();
      return taken;
    };
    // The key load.
    const throwing: KeyProvider = {
      name: 'vault',
      load: async () => {
        throw new Error('vault unreachable');
      },
    };
    const keys = await deployment({ keys: throwing, assembleOnly: true, journalIo: { locks: table.provider() } });
    await expect(startAssembled(keys.started)).rejects.toThrow(/failed to load/);
    expect(textOf(await call(keys, 'ping'))).toMatch(REFUSED);
    expect(free()).toBe(true);
    // The journal: its file isn't a journal.
    const journal = await deployment({ assembleOnly: true, journalIo: { locks: table.provider() } });
    mkdirSync(journal.journalDir!, { recursive: true });
    writeFileSync(join(journal.journalDir!, JOURNAL_FILE), 'not a journal\n');
    const journalRefusal = await startAssembled(journal.started).then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
    expect(journalRefusal).toMatch(/^MCPack: /);
    expect(journalRefusal).not.toMatch(/failed to load/);
    expect(textOf(await call(journal, 'ping'))).toMatch(REFUSED);
    expect(free()).toBe(true);
    // Evidence: the free-space reading fails.
    const evidence = await deployment({
      assembleOnly: true,
      journalIo: { locks: table.provider() },
      evidenceIo: {
        freeBytes: async () => {
          throw new Error('statfs failed');
        },
      },
    });
    await expect(startAssembled(evidence.started)).rejects.toThrow('statfs failed');
    expect(textOf(await call(evidence, 'ping'))).toMatch(REFUSED);
    expect(free()).toBe(true);
  }, 60_000);

  // 20-RV-4 (finding 2 (c)): "A superseded copy has already given up every duty ... so it has no final drain to send
  // and no duty stop to wait for" (§15.1): its resignation is awaited, within the journal's bound.

  it('the generation drain gives up its duties before destroy({ timeoutMs: 0 }) and its exit: a duty still stopping holds them back', async () => {
    const table = lockTable();
    const exits: number[] = [];
    const stopping = latch();
    const a = await deployment({
      journalIo: {
        locks: table.provider(),
        exit: (code) => void exits.push(code),
        compaction: {
          start: () => undefined,
          stop: async () => {
            stopping.enter();
            await stopping.wait;
          },
        },
      },
    });
    expect(a.started.handle.metrics().duties!.compaction.held).toBe(true);
    // Generation 2 starts beside it; A reads its writer record and drains, with nothing in flight.
    await deployment({ root: a.root, keys: a.keys, generation: 2, journalIo: { locks: table.provider() } });
    // A's own reads may have got there first; otherwise catch it up now (read and started in one synchronous step).
    const store = a.started.journal!.store()!;
    if (store.supersededBy === null) await store.catchUp();
    await vi.waitFor(() => expect(stopping.entered).toBe(1), { timeout: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(exits).toEqual([]);
    stopping.open();
    await vi.waitFor(() => expect(exits).toEqual([SUPERSEDED_EXIT_CODE]), { timeout: 30_000 });
  }, 60_000);

  it('the generation drain: a duty stop that never settles holds the exit back for the journal\'s bound, and no longer', async () => {
    const table = lockTable();
    let exitedAt: number | undefined;
    const a = await deployment({
      journalConfig: { durableWaitTimeoutMs: 500 },
      journalIo: {
        locks: table.provider(),
        exit: () => void (exitedAt ??= performance.now()),
        compaction: { start: () => undefined, stop: () => new Promise<void>(() => undefined) },
      },
    });
    const t0 = performance.now();
    await deployment({ root: a.root, keys: a.keys, generation: 2, journalIo: { locks: table.provider() } });
    const store = a.started.journal!.store()!;
    if (store.supersededBy === null) await store.catchUp();
    await vi.waitFor(() => expect(exitedAt).toBeDefined(), { timeout: 30_000 });
    expect(exitedAt! - t0).toBeGreaterThanOrEqual(500 - 10);
    expect(exitedAt! - t0).toBeLessThan(500 + 5_000);
  }, 60_000);

  it.each([true, false])('the generation drain: a run\'s settlement the journal\'s lock holds back is waited for, and not for ever (freed: %s)', async (freed) => {
    const table = lockTable();
    const own = table.provider();
    let cut = false;
    let exitedAt: number | undefined;
    const a = await deployment({
      journalConfig: { durableWaitTimeoutMs: WAIT },
      journalIo: {
        locks: { ...own, tryExclusive: (name) => !(cut && name === 'write') && own.tryExclusive(name) },
        exit: () => void (exitedAt ??= performance.now()),
      },
    });
    const { holdId, statementDigest } = await heldRefund(a);
    a.tools.refundGate = latch();
    expect(await a.started.handle.approvals.decide(a.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(a.tools.refundGate!.entered).toBe(1), { timeout: 30_000 });
    cut = true;
    a.tools.refundGate.open();
    const store = a.started.journal!.store()!;
    await vi.waitFor(() => expect(store.journalMetrics().durableTimeouts).toBeGreaterThan(0), { timeout: 30_000 });
    const t0 = performance.now();
    await deployment({ root: a.root, keys: a.keys, generation: 2, journalIo: { locks: table.provider() } });
    if (store.supersededBy === null) await store.catchUp();
    // Past the drain's other waits and the journal's close bound (WAIT), well inside the drain's own (BOUND).
    const freedAt = WAIT + 1_000;
    if (freed) setTimeout(() => (cut = false), freedAt);
    await vi.waitFor(() => expect(exitedAt).toBeDefined(), { timeout: 30_000 });
    // Freed: soon after. Not freed: the drain's own bound, the resignation's and the journal's close.
    expect(exitedAt! - t0).toBeGreaterThanOrEqual((freed ? freedAt : BOUND) - 10);
    if (!freed) expect(exitedAt! - t0).toBeLessThan(BOUND + 2 * WAIT + 5_000);
    expect((await evidenceOnDisk(a.journalDir!)).filter((r) => r.phase === 'completed')).toHaveLength(freed ? 1 : 0);
  }, 60_000);

  // The tool answers, so nothing is left dispatched and no run is in flight: only the call's settlements are.
  it('the generation drain: a direct call\'s settlements the journal\'s lock holds back are waited for', async () => {
    const table = lockTable();
    const own = table.provider();
    let cut = false;
    let exitedAt: number | undefined;
    const a = await deployment({
      handlerTimeoutMs: 100,
      journalConfig: { durableWaitTimeoutMs: WAIT },
      journalIo: {
        locks: { ...own, tryExclusive: (name) => !(cut && name === 'write') && own.tryExclusive(name) },
        exit: () => void (exitedAt ??= performance.now()),
      },
    });
    const gate = latch();
    const enter = gate.enter;
    gate.enter = () => {
      cut = true;
      enter();
    };
    a.tools.slowGate = gate;
    await call(a, 'slow');
    gate.open();
    await deployment({ root: a.root, keys: a.keys, generation: 2, handlerTimeoutMs: 100, journalConfig: { durableWaitTimeoutMs: WAIT }, journalIo: { locks: table.provider() } });
    const t0 = performance.now();
    const store = a.started.journal!.store()!;
    if (store.supersededBy === null) await store.catchUp();
    // Past the drain's other waits and the journal's close bound (WAIT), well inside the drain's own (BOUND).
    const freedAt = WAIT + 1_000;
    setTimeout(() => (cut = false), freedAt);
    await vi.waitFor(() => expect(exitedAt).toBeDefined(), { timeout: 30_000 });
    expect(exitedAt! - t0).toBeGreaterThanOrEqual(freedAt - 10);
    const records = (await evidenceOnDisk(a.journalDir!)).filter((r) => r.phase === 'uncertain' || r.phase === 'completed');
    expect(records.map((r) => r.phase).sort()).toEqual(['completed', 'uncertain']);
  }, 60_000);

  // 22-15. The drain's bound: 5 s plus the journal's durable wait, once every call and run has an outcome.
  // A reservation must be on disk within the wait, with each flush taking up to 1 s.
  const WAIT = 4_000;
  const BOUND = 5_000 + WAIT;
  /**
   * A copy with `slow` called and still working, then a copy of generation 2 beside it: when the first one exited, from
   * just before the second one started. `hold`: whether the first one can have the journal's write lock.
   */
  const superseded = async (handlerTimeoutMs: number, before?: (a: Deployment, first: { readonly told: Promise<CallToolResult>; answer(): void; hold(cut: boolean): void }) => Promise<void>) => {
    const table = lockTable();
    const own = table.provider();
    let cut = false;
    const hold = (value: boolean): void => void (cut = value);
    let exitedAt: number | undefined;
    const a = await deployment({
      handlerTimeoutMs,
      journalConfig: { durableWaitTimeoutMs: WAIT },
      journalIo: {
        locks: { ...own, tryExclusive: (name) => !(cut && name === 'write') && own.tryExclusive(name) },
        exit: () => void (exitedAt ??= performance.now()),
      },
    });
    const gate = (a.tools.slowGate = latch());
    const told = call(a, 'slow');
    await vi.waitFor(() => expect(gate.entered).toBe(1), { timeout: 30_000 });
    await before?.(a, { told, answer: () => gate.open(), hold });
    // Past its handler timeout, the caller has the uncertain answer; the tool works on.
    if (handlerTimeoutMs < BOUND) expect(textOf(await told)).toMatch(/^Outcome unknown: /);
    const from = performance.now();
    await deployment({ root: a.root, keys: a.keys, generation: 2, handlerTimeoutMs, journalIo: { locks: table.provider() } });
    const store = a.started.journal!.store()!;
    if (store.supersededBy === null) await store.catchUp();
    let answeredAt = Number.NaN;
    return {
      answer: (): void => {
        answeredAt = performance.now();
        gate.open();
      },
      /** How long after the answer the copy exited. */
      exitedAfterAnswer: () => exitedAt! - answeredAt,
      hold,
      told,
      exited: async () => {
        await vi.waitFor(() => expect(exitedAt).toBeDefined(), { timeout: 40_000 });
        return exitedAt! - from;
      },
      outcomes: async () => (await evidenceOnDisk(a.journalDir!)).filter((r) => r.phase === 'uncertain' || r.phase === 'completed').map((r) => (r as CallerEvidenceRecord).rulesFired[0]),
    };
  };

  it('the generation drain: tools past their handler timeout that never answer, a call\'s and a run\'s, hold the exit back for the drain\'s bound, and no longer', async () => {
    const d = await superseded(200, async (a) => {
      a.tools.refundGate = latch();
      const { holdId, statementDigest } = await heldRefund(a);
      expect(await a.started.handle.approvals.decide(a.approver, holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
      await vi.waitFor(async () => expect((await a.started.handle.approvals.get(a.approver, holdId))?.status).toBe('uncertain'), { timeout: 30_000 });
    });
    const took = await d.exited();
    expect(took).toBeGreaterThanOrEqual(BOUND - 10);
    expect(took).toBeLessThan(BOUND + 3 * WAIT + 10_000);
    expect((await d.outcomes()).sort()).toEqual(['hold.uncertain', 'quota.uncertain_timeout']);
    // An answer after the exit is written nowhere: the operation stays uncertain, for an operator.
    d.answer();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await d.outcomes()).toHaveLength(2);
  }, 90_000);

  it('the generation drain: a tool past its handler timeout that answers within the bound has its late record written, and the copy exits then', async () => {
    const d = await superseded(200);
    setTimeout(d.answer, 1_000);
    await d.exited();
    // The bound would have ended about 8 s after the answer.
    expect(d.exitedAfterAnswer()).toBeGreaterThanOrEqual(0);
    expect(d.exitedAfterAnswer()).toBeLessThan(6_000);
    expect(await d.outcomes()).toEqual(['quota.uncertain_timeout', 'quota.completed_late']);
  }, 90_000);

  it('the generation drain: a success whose record the journal\'s lock holds back, its caller answered already, is written before the exit', async () => {
    const d = await superseded(60_000, async (_, { told, answer, hold }) => {
      hold(true);
      answer();
      expect(textOf(await told)).toBe('done');
    });
    // Past the drain's other waits and the journal's close bound, well inside the drain's own.
    const freed = WAIT + 1_000;
    setTimeout(() => d.hold(false), freed);
    expect(await d.exited()).toBeGreaterThanOrEqual(freed - 10);
    expect(await d.outcomes()).toEqual(['quota.completed']);
  }, 90_000);

  it('the generation drain: a tool within its handler timeout is waited for however long it takes, past the bound', async () => {
    const d = await superseded(60_000);
    const answersAt = BOUND + 1_500;
    setTimeout(d.answer, answersAt);
    expect(await d.exited()).toBeGreaterThanOrEqual(answersAt - 10);
    expect(textOf(await d.told)).toBe('done');
    expect(await d.outcomes()).toEqual(['quota.completed']);
  }, 90_000);
});

describe('§5.1, §9: metrics() after destroy(), with the last values', () => {
  it('the listener duty keeps its epoch and takeovers once its listener closes, and after destroy()', async () => {
    const d = await deployment();
    const listener = await servingSurface(d.started).createApproverListener();
    await vi.waitFor(() => expect(listener.active).toBe(true), { timeout: 30_000 });
    const held = d.started.handle.metrics().duties!.listener;
    expect(held.held).toBe(true);
    expect(held.epoch).toBeGreaterThan(0);
    await listener.close();
    expect(d.started.handle.metrics().duties!.listener).toEqual({ ...held, held: false });
    await d.started.handle.destroy();
    expect(d.started.handle.metrics().duties!.listener).toEqual({ ...held, held: false });
  }, 60_000);

  it('clock.recordsLost counts the clock records the shutdown couldn\'t write, and the line is logged once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fault = faultFs();
    const clock = { wall: Date.now() };
    const d = await deployment({ journalIo: { raw: fault.raw, wall: () => clock.wall } });
    expect(textOf(await call(d, 'ping'))).toBe('done');
    // An fsync error puts the journal in the failed state; then the system clock steps a minute back.
    fault.fail('fsync', 'EIO');
    expect(textOf(await call(d, 'ping', { n: 1 }))).toMatch(REFUSED);
    clock.wall -= 60_000;
    expect(d.started.handle.metrics().clock).toMatchObject({ alarms: 1, active: true, recordsLost: 0 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const t0 = performance.now();
    await d.started.handle.destroy();
    // A failed journal ends the final drain at once: nothing it acknowledges can be recorded.
    expect(performance.now() - t0).toBeLessThan(3_000);
    expect(d.started.handle.metrics().clock.recordsLost).toBe(1);
    expect(d.logs.filter((line) => line.includes('clock alarm record'))).toEqual([clockRecordsLostLine(1, 'failed', 2_000)]);
  }, 60_000);
});
