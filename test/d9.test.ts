/**
 * Decision D9: what happens when evidence can't be written (plan 19-09 Task
 * 2; REQ-v2-evidence-failure; D-19-25; ADR-001 §4.4, §4.6; 19-FORMAT-DRAFT
 * §8, §10, §11.2): D9-1 … D9-4, the other causes (disk nearly full, journal
 * failed, disk too slow), the operator line, the reserve's
 * classification, and the pipeline's question at stages 8 and 9.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalQueue } from '../src/approvals/queue.js';
import { ANSWERS, runRoute } from '../src/approver/routes.js';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import {
  ALERT_INTERVAL_MS,
  d9AlertLine,
  D9_CAUSE_RULES,
  EVIDENCE_UNAVAILABLE,
  EvidenceBuffer,
  guardApprovals,
  isFencedBatch,
  isOrdinaryBatch,
  RESERVE_BUFFER_BYTES,
  RESERVE_FREE_BYTES,
  STATFS_INTERVAL_MS,
} from '../src/evidence/buffer.js';
import type { BufferJournal } from '../src/evidence/buffer.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { JournalFailedError } from '../src/journal/fileops.js';
import type { JournalRecord } from '../src/journal/format.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PipelineHooks } from '../src/pipeline/stages.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { journalSlotStore, startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import type { CommitBatch, EvidenceRecord, StateStore } from '../src/state/store.js';
import type { EvidenceConfig, JournalConfig, MCPackConfig } from '../src/types.js';
import { faultFs } from './support/fault-fs.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { quotaFixture, testRing } from './support/counting-upstream.js';

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ─── A served deployment over a journal, with a sink that can go down ─────────

const RULEBOOK = {
  version: 1,
  planApproverRole: 'approver',
  planCaps: {},
  tools: {
    ping: { needsPlan: false },
    refund: { needsPlan: false, effect: 'refund an invoice', hold: { approvalThreshold: 0, approverRole: 'approver' }, sideEffects: 'once', handlerTimeoutMs: 1_000 },
  },
} as Rulebook;

interface Calls {
  count: number;
  /** While set, a handler waits for it after it counted its call (a call in flight). */
  hold?: Promise<void>;
}

function tools(calls: Calls): BuildToolDefinition[] {
  const handler = async (): Promise<string> => {
    calls.count += 1;
    if (calls.hold !== undefined) await calls.hold;
    return 'done';
  };
  return [
    { name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 0 } } }, handler },
    { name: 'refund', description: 'Refund', inputSchema: { type: 'object', properties: { invoice: { type: 'string', maxLength: 16 } } }, handler },
  ] as BuildToolDefinition[];
}

function deploymentKeys(): DeploymentKeysConfig {
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  return { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
}

/** A sink the test turns on and off. */
function switchableSink(): EvidenceSink & { up: boolean; seen: number[] } {
  const sink = {
    name: 'switchable',
    destination: 'test:d9',
    up: false,
    seen: [] as number[],
    write: async (batch: readonly EvidenceRecord[]) => {
      if (!sink.up) throw new Error('sink down');
      sink.seen.push(...batch.map((r) => r.evidenceSeq));
      return { ackedThroughSeq: batch[batch.length - 1]!.evidenceSeq };
    },
    close: async () => undefined,
  };
  return sink;
}

interface Started {
  readonly started: Assembled;
  readonly calls: Calls;
  readonly logs: string[];
  readonly approver: Principal;
}

async function start(over: { evidence?: EvidenceConfig; io?: EvidenceIo; journal?: Partial<JournalConfig>; journalIo?: JournalIo } = {}): Promise<Started> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-d9-'));
  dirs.push(root);
  const calls: Calls = { count: 0 };
  const logs: string[] = [];
  const file = join(root, 'manifest.json');
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1, deployment: { id: 'd9-test', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook: RULEBOOK,
      tools: tools(calls).map((tool) => manifestToolEntry(tool, 'local')),
    }),
  );
  const config: MCPackConfig = {
    roles: { agent: { tools: '*' }, approver: { tools: '*' } },
    defaultRole: 'agent',
    keys: deploymentKeys(),
    manifest: { file, hash: loadManifest(file).hash },
    journal: { dir: join(root, 'journal'), fsyncProbe: 'off', ...over.journal },
    // B-21A-4: enforce mode has no developer approver; a separate, verified approver decides.
    roleMapping: separateApproverMapping('approver'),
    ...(over.evidence === undefined ? {} : { evidence: over.evidence }),
  };
  const assembled = assembleEnforcing(config, {
    ...createBuildBackend(tools(calls)),
    serverInfo: { name: 'd9-test', version: '1.0.0' },
    journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', ...over.journalIo },
    evidenceIo: { drainDelayMs: 1, drainPollMs: 20, drainIntervalMs: 0, drainBackoffMs: { min: 5, max: 20 }, log: (line) => void (line.startsWith('MCPack: enforce mode:') || logs.push(line)), ...over.io },
  });
  const started = await startAssembled(assembled);
  cleanups.push(async () => {
    started.handle.destroy();
    await started.journal?.close();
  });
  return { started, calls, logs, approver: separateApprover() };
}

const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: CallToolResult): string => (result.content as { text?: string }[]).map((c) => c.text ?? '').join('');
const ping = (s: Started, n = 0) => s.started.gate.callTool(s.started.stdioPrincipal, 'ping', { n }, signal());
const metrics = (s: Started) => s.started.handle.metrics();

async function journalEvidence(s: Started): Promise<EvidenceRecord[]> {
  const records = await s.started.journal!.store()!.readAfter(0, { limit: 1_000_000 });
  return records.filter((r): r is Extract<JournalRecord, { kind: 'evidence' }> => r.kind === 'evidence').map((r) => r.record as unknown as EvidenceRecord);
}

/** Wait until the drain has measured every evidence record in the journal. */
async function measured(s: Started): Promise<void> {
  await vi.waitFor(async () => {
    const all = await journalEvidence(s);
    expect(metrics(s).evidence!.headEvidenceSeq).toBe(all[all.length - 1]!.evidenceSeq);
  }, { timeout: 30_000, interval: 5 });
}

/** Wait until the sink has acknowledged everything in the journal. */
async function drained(s: Started): Promise<number> {
  let head = 0;
  await vi.waitFor(async () => {
    const all = await journalEvidence(s);
    head = all[all.length - 1]!.evidenceSeq;
    expect(metrics(s).evidence!.ackedThroughEvidenceSeq).toBe(head);
  }, { timeout: 30_000, interval: 5 });
  return head;
}

/** Calls until one is refused, waiting for the drain to measure after each; the calls that ran, and the refusal. */
async function fill(s: Started, limit: number, reserve: number): Promise<{ ran: number; refused: CallToolResult; bufferAtRefusal: number }> {
  const completedBefore = (await journalEvidence(s)).filter((r) => r.phase === 'completed').length;
  for (let i = 0; i < 10_000; i += 1) {
    // Each call's completion rides the next flush: wait for it, then for the drain to measure it.
    await vi.waitFor(async () => expect((await journalEvidence(s)).filter((r) => r.phase === 'completed').length).toBe(completedBefore + i), { timeout: 30_000, interval: 5 });
    await measured(s);
    const bufferBefore = metrics(s).evidence!.bufferBytes;
    const result = await ping(s, i);
    if (result.isError === true) {
      // D9-1: the first refusal comes only once the buffer is within the reserve of its limit.
      expect(bufferBefore).toBeGreaterThanOrEqual(limit - reserve);
      return { ran: i, refused: result, bufferAtRefusal: bufferBefore };
    }
    // D9-1: below the reserve, every call runs.
    expect(bufferBefore).toBeLessThan(limit - reserve);
  }
  throw new Error('never refused');
}

const LIMIT = 24_000;
const RESERVE = 4_000;

// ─── D9-1, D9-2 ────────────────────────────────────────────────────────────────

describe('D9-1, D9-2: the buffer at its limit in enforce mode', () => {
  it('D9-1: with the sink down, decisions continue until the buffer is within the reserve of its limit', async () => {
    const sink = switchableSink();
    const s = await start({ evidence: { sink }, io: { bufferLimitBytes: LIMIT, reserveBytes: RESERVE } });
    const { ran } = await fill(s, LIMIT, RESERVE);
    expect(ran).toBeGreaterThan(3);
    expect(s.calls.count).toBe(ran);
  });

  it('D9-2: the generic refusal, no dispatch, one log line, the metrics; refusals still recorded; nothing accepted is dropped', async () => {
    const sink = switchableSink();
    const s = await start({ evidence: { sink }, io: { bufferLimitBytes: LIMIT, reserveBytes: RESERVE } });
    const { ran, refused } = await fill(s, LIMIT, RESERVE);
    expect(textOf(refused)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    const again = await ping(s, 99);
    expect(textOf(again)).toMatch(/^Refused\./);
    expect(s.calls.count).toBe(ran);
    // §11.2: one line while it lasts (at most once a minute); the agent sees only the generic refusal.
    expect(s.logs).toEqual([d9AlertLine('buffer')]);
    expect(s.logs[0]).toBe("MCPack: evidence can't be written (buffer at its limit); gated calls are refused.");
    const m = metrics(s);
    expect(m.decisions.refusedD9).toBe(2);
    expect(m.decisions.denied).toBe(2);
    expect(m.evidence!.atLimit).toBe(true);
    // Each refusal has its `denied` record, written through the reserve.
    await measured(s);
    const denied = (await journalEvidence(s)).filter((r) => r.phase === 'denied');
    expect(denied).toHaveLength(2);
    for (const record of denied) expect(record).toMatchObject({ outcome: 'deny', rulesFired: [D9_CAUSE_RULES.buffer], tool: 'ping' });
    expect(metrics(s).evidence!.bufferBytes).toBeGreaterThan(LIMIT - RESERVE);

    // The sink comes back: every record the journal accepted reaches it, in order, and calls run again.
    sink.up = true;
    const head = await drained(s);
    expect(sink.seen).toEqual(Array.from({ length: head }, (_, i) => i + 1));
    expect(metrics(s).evidence!.atLimit).toBe(false);
    expect((await ping(s, 100)).isError).not.toBe(true);
    expect(s.calls.count).toBe(ran + 1);
  });

  it('D9-2 (disk nearly full): under the free-space reserve, journal.disk_low; refusals still recorded', async () => {
    const free = { bytes: RESERVE_FREE_BYTES - 1 };
    const s = await start({ io: { freeBytes: async () => free.bytes } });
    const refused = await ping(s);
    expect(refused.isError).toBe(true);
    expect(s.calls.count).toBe(0);
    expect(s.logs).toEqual(["MCPack: evidence can't be written (disk nearly full); gated calls are refused."]);
    expect(metrics(s).decisions.refusedD9).toBe(1);
    expect(metrics(s).evidence!.atLimit).toBe(true);
    await measured(s);
    expect((await journalEvidence(s)).filter((r) => r.phase === 'denied').map((r) => (r as unknown as { rulesFired: string[] }).rulesFired)).toEqual([['journal.disk_low']]);
  });

  it('D9-2 (journal failed): a failed write refuses every later gated call with journal.failed, counted once, logged once', async () => {
    const fault = faultFs();
    const s = await start({ journalIo: { raw: fault.raw } });
    expect((await ping(s, 0)).isError).not.toBe(true);
    fault.fail('write', 'EIO');
    const failing = await ping(s, 1);
    expect(failing.isError).toBe(true);
    for (let i = 2; i < 5; i += 1) expect((await ping(s, i)).isError).toBe(true);
    expect(s.calls.count).toBe(1);
    expect(metrics(s).journal!.state).toBe('failed');
    expect(metrics(s).decisions.refusedD9).toBe(4);
    expect(metrics(s).evidence!.atLimit).toBe(true);
    // The copy also names the cause, and itself as the one to stop (#78).
    expect(s.logs).toEqual([
      expect.stringMatching(/^MCPack: a write to the journal failed \(.*EIO.*\)\. This copy \(writer \d+, pid \d+\) stopped writing and keeps the write lock/),
      "MCPack: evidence can't be written (journal failed); gated calls are refused.",
    ]);
  });

  it('D9-2 (disk too slow): a durable wait that times out logs "disk too slow" once', async () => {
    const fault = faultFs();
    // A disk that doesn't answer until the test lets it: only the durable wait can end the call's commit.
    const stall = { on: false };
    let answer!: () => void;
    const disk = new Promise<void>((resolve) => (answer = resolve));
    fault.before('fsync', () => (stall.on ? disk : undefined));
    // The subject is the durable-wait timeout: 100 ms.
    const s = await start({ journal: { durableWaitTimeoutMs: 100 }, journalIo: { raw: fault.raw } });
    stall.on = true;
    const slow = await ping(s);
    expect(slow.isError).toBe(true);
    expect(s.calls.count).toBe(0);
    expect(s.logs).toContain("MCPack: evidence can't be written (disk too slow); gated calls are refused.");
    expect(metrics(s).decisions.refusedD9).toBe(1);
    stall.on = false;
    answer();
  });
});


// ─── §2.7's table, first column: a call's `authorized` commit (21A-08a) ───────────

const deniedRules = async (s: Started): Promise<unknown[]> =>
  (await journalEvidence(s)).filter((r) => r.phase === 'denied').map((r) => (r as unknown as { rulesFired: string[] }).rulesFired[0]);

const CALLER = Object.freeze({ kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u' }) as unknown as Principal;

describe('a call refused at its commit under D9 or the fence (draft 2.7, first column)', () => {
  it('D9 began after the question: the commit names its cause, the refusal is journal.disk_low, counted in refusedD9, and nothing runs', async () => {
    const free = { bytes: RESERVE_FREE_BYTES * 4 };
    const s = await start({ io: { freeBytes: async () => free.bytes } });
    expect((await ping(s, 0)).isError).not.toBe(true);
    free.bytes = 1;
    // `metrics()` asks D9, which reads the free space again once a second has passed.
    await vi.waitFor(() => expect(metrics(s).evidence!.atLimit).toBe(true), { timeout: 30_000, interval: 100 });
    // D9 is on, but the pipeline's question passes (D9 began after it): only the commit can refuse.
    vi.spyOn(EvidenceBuffer.prototype, 'verdict').mockReturnValueOnce(undefined);
    const refused = await ping(s, 1);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    expect(s.calls.count).toBe(1);
    expect(metrics(s).decisions.refusedD9).toBe(1);
    await measured(s);
    expect(await deniedRules(s)).toEqual(['journal.disk_low']);
    // One decision, one `denied`: no `authorized` record exists for the refused call.
    expect((await journalEvidence(s)).filter((r) => r.phase === 'authorized')).toHaveLength(1);
  });

  it('a call already dispatched still writes `completed` while D9 is active: D9 never refuses what a run leaves behind', async () => {
    const free = { bytes: RESERVE_FREE_BYTES * 4 };
    const s = await start({ io: { freeBytes: async () => free.bytes } });
    let release!: () => void;
    s.calls.hold = new Promise<void>((resolve) => (release = resolve));
    const inFlight = ping(s, 0);
    await vi.waitFor(() => expect(s.calls.count).toBe(1), { timeout: 30_000, interval: 5 });
    free.bytes = 1;
    // `metrics()` asks D9, which reads the free space again once a second has passed.
    await vi.waitFor(() => expect(metrics(s).evidence!.atLimit).toBe(true), { timeout: 30_000, interval: 100 });
    release();
    expect(textOf(await inFlight)).toBe('done');
    await vi.waitFor(async () => expect((await journalEvidence(s)).filter((r) => r.phase === 'completed')).toHaveLength(1), { timeout: 30_000, interval: 5 });
    // And a new call is refused meanwhile.
    s.calls.hold = undefined;
    expect((await ping(s, 1)).isError).toBe(true);
    expect(s.calls.count).toBe(1);
  });

  it('a late success: an `authorized` batch that lands after its durable wait timed out dispatches nothing, shares its decision ID with the `denied` record, and no `completed` follows', async () => {
    const fault = faultFs();
    const stall = { on: false };
    let answer!: () => void;
    const disk = new Promise<void>((resolve) => (answer = resolve));
    fault.before('fsync', () => (stall.on ? disk : undefined));
    // The subject is the durable-wait timeout: 100 ms.
    const s = await start({ journal: { durableWaitTimeoutMs: 100 }, journalIo: { raw: fault.raw } });
    stall.on = true;
    const slow = await ping(s, 7);
    expect(slow.isError).toBe(true);
    expect(textOf(slow)).toMatch(/^Refused\. \(decision dec_[A-Za-z0-9_-]+\)$/);
    expect(s.calls.count).toBe(0);
    stall.on = false;
    answer();
    // The refused batch lands after all: its `authorized` record is on disk beside the `denied` one.
    await vi.waitFor(async () => expect((await journalEvidence(s)).filter((r) => r.phase === 'authorized')).toHaveLength(1), { timeout: 30_000, interval: 5 });
    await vi.waitFor(async () => expect((await journalEvidence(s)).filter((r) => r.phase === 'denied')).toHaveLength(1), { timeout: 30_000, interval: 5 });
    const all = await journalEvidence(s);
    const authorized = all.find((r) => r.phase === 'authorized')!;
    const denied = all.find((r) => r.phase === 'denied')!;
    expect(denied.decisionId).toBe(authorized.decisionId);
    expect((denied as unknown as { rulesFired: string[] }).rulesFired).toEqual(['journal.durable_timeout']);
    expect(all.filter((r) => r.phase === 'completed')).toEqual([]);
    expect(s.calls.count).toBe(0);
    expect(metrics(s).decisions.refusedD9).toBe(1);
  });
});

/**
 * The quotas and pipeline over a memory store whose commit of an `authorized` record answers a chosen conflict:
 * every row of the table's first column, on the reserved path (a rulebook entry) and the unreserved one (none).
 */
describe('a call\'s `authorized` commit conflict maps to its rule, on both paths of stage 9 (draft 2.7 table)', () => {
  const ROWS: readonly (readonly [string, string])[] = [
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:disk', 'journal.disk_low'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['journal_failed', 'journal.failed'],
    ['durable_timeout', 'journal.durable_timeout'],
    ['superseded', 'journal.superseded'],
    ['record_too_large', 'record_too_large'],
    ['something_else', 'quota.store_refused'],
  ];
  const isAuthorizing = (batch: CommitBatch): boolean =>
    Object.entries(batch.put).some(([key, value]) => key.startsWith('evidence/') && (value as { phase?: string } | null)?.phase === 'authorized');

  const reservedPath = (conflict: string) => {
    const f = quotaFixture({ schemas: { free: { type: 'object', properties: { q: { type: 'string' } } } }, rulebook: { version: 1, tools: { free: { needsPlan: false } }, planApproverRole: 'lead', planCaps: {} } as Rulebook });
    const real = f.store.commit.bind(f.store);
    f.store.commit = async (batch, opts) => (isAuthorizing(batch) ? { ok: false, conflict } : real(batch, opts));
    return { run: () => f.call(CALLER, 'free', { q: 'x' }), dispatched: () => f.upstream.received.length };
  };

  const unreservedPath = (conflict: string) => {
    const memory = createMemoryStateStore();
    const store = { ...memory, get: memory.get.bind(memory), scan: memory.scan.bind(memory), commit: async (batch: CommitBatch, opts?: never) => (isAuthorizing(batch) ? { ok: false as const, conflict } : memory.commit(batch, opts)) } as unknown as StateStore;
    const quotas = createQuotas({ store, contentKey: () => testRing(), rulebook: undefined, policyHash: POLICY });
    const dispatched: string[] = [];
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(), isVisible: () => true, hooks: quotas.hooks,
      dispatch: async (call) => (dispatched.push(call.tool), { content: [{ type: 'text', text: 'ok' }] } as CallToolResult),
    });
    return {
      run: () => pipeline({ decisionId: 'dec_a', principal: CALLER, role: undefined, tool: 'anything', args: { a: 1 }, now: 1, signal: signal() }),
      dispatched: () => dispatched.length,
    };
  };

  for (const [name, path] of [['reserved', reservedPath], ['unreserved', unreservedPath]] as const) {
    it.each(ROWS)(`${name} path: ${'%s'} refuses with %s, and nothing is dispatched`, async (conflict, rule) => {
      const f = path(conflict);
      expect(await f.run()).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: [rule] });
      expect(f.dispatched()).toBe(0);
    });
  }

  it('a late `authorized` after a timeout on the unreserved path: zero deliveries and no `completed` record', async () => {
    const memory = createMemoryStateStore();
    const late: (() => Promise<unknown>)[] = [];
    const store = {
      ...memory,
      get: memory.get.bind(memory),
      scan: memory.scan.bind(memory),
      commit: async (batch: CommitBatch, opts?: never) => {
        if (!isAuthorizing(batch)) return memory.commit(batch, opts);
        // The wait timed out, the batch isn't cancelled: it lands after the refusal.
        late.push(() => memory.commit(batch, opts));
        return { ok: false as const, conflict: 'durable_timeout' };
      },
    } as unknown as StateStore;
    const quotas = createQuotas({ store, contentKey: () => testRing(), rulebook: undefined, policyHash: POLICY });
    const dispatched: string[] = [];
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(), isVisible: () => true, hooks: quotas.hooks,
      dispatch: async (call) => (dispatched.push(call.tool), { content: [{ type: 'text', text: 'ok' }] } as CallToolResult),
    });
    const outcome = await pipeline({ decisionId: 'dec_late', principal: CALLER, role: undefined, tool: 'anything', args: { a: 1 }, now: 1, signal: signal() });
    expect(outcome).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['journal.durable_timeout'] });
    await Promise.all(late.splice(0).map((land) => land()));
    expect(dispatched).toEqual([]);
    const phases: string[] = [];
    for await (const [, entry] of memory.scan('evidence/')) phases.push(`${(entry.value as { phase: string }).phase}:${(entry.value as { decisionId: string }).decisionId}`);
    expect(phases).toEqual(['authorized:dec_late']);
  });
});

describe('a `completed` or `uncertain` record is never refused by D9, whatever its cause', () => {
  it.each([['buffer'], ['disk'], ['failed']] as const)('with the %s cause active, a batch of either goes through to the store', async (cause) => {
    const buffer = new EvidenceBuffer({ limitBytes: cause === 'buffer' ? 10 : 1 << 30, reserveBytes: 0, reserveFreeBytes: 100, log: () => undefined });
    await buffer.start(bufferJournal({ freeBytes: async () => (cause === 'disk' ? 1 : 1 << 30) }));
    if (cause === 'buffer') buffer.observe(1, 10);
    if (cause === 'failed') buffer.markFailed();
    expect(buffer.cause()).toBe(cause);
    const commits: CommitBatch[] = [];
    const store = { commit: async (b: CommitBatch) => (commits.push(b), { ok: true }) } as unknown as StateStore;
    for (const phase of ['completed', 'uncertain']) {
      expect(await buffer.commit(store, { put: { [`evidence/d/${phase}`]: callerRecord(phase, 'allow') } })).toEqual({ ok: true });
    }
    expect(commits).toHaveLength(2);
  });
});

// ─── D9-4: the approver API ────────────────────────────────────────────────────

describe('D9-4: the approver API answers 503 journal_unavailable and the hold stays pending', () => {
  it('D9-4: a decision and a dead-letter action at the limit; after it, the decision goes through', async () => {
    const sink = switchableSink();
    const s = await start({ evidence: { sink }, io: { bufferLimitBytes: LIMIT, reserveBytes: RESERVE } });
    const held = await s.started.gate.callTool(s.started.stdioPrincipal, 'refund', { invoice: 'inv_1' }, signal());
    expect(held.isError).not.toBe(true);
    const [hold] = (await s.started.handle.approvals.list(s.approver)).holds;
    expect(hold!.status).toBe('pending');
    await fill(s, LIMIT, RESERVE);

    const request = { decision: 'approve' as const, statementDigest: hold!.statementDigest };
    expect(await s.started.handle.approvals.decide(s.approver, hold!.holdId, request)).toEqual({ ok: false, reason: 'journal_unavailable' });
    const answer = await runRoute(s.started.handle.approvals, s.approver, { name: 'decision', holdId: hold!.holdId }, request);
    expect([answer.status, answer.body]).toEqual([503, '{"error":"journal_unavailable"}']);
    expect(answer).toBe(ANSWERS.journalUnavailable);
    const action = await runRoute(s.started.handle.approvals, s.approver, { name: 'action', holdId: hold!.holdId }, { action: 'mark_done' });
    expect(action.status).toBe(503);
    expect((await s.started.handle.approvals.get(s.approver, hold!.holdId))!.status).toBe('pending');
    expect(s.calls.count).toBe((await journalEvidence(s)).filter((r) => r.phase === 'completed').length);

    sink.up = true;
    await drained(s);
    const decided = await s.started.handle.approvals.decide(s.approver, hold!.holdId, request);
    expect(decided).toMatchObject({ ok: true });
    expect((await s.started.handle.approvals.get(s.approver, hold!.holdId))!.status).not.toBe('pending');
  });
});

describe('the fence: which batches isFencedBatch fences (draft 1.7 part 3)', () => {
  const rec = (phase: string, outcome: string) => ({ phase, outcome, decisionId: 'dec_x' });
  const withEvidence = (state: Record<string, unknown>, ...records: unknown[]): CommitBatch => ({
    put: { ...state, ...Object.fromEntries(records.map((r, i) => [`evidence/x${i}/p`, r])) },
  });

  it('fences every ordinary batch, an approval or dead-letter record that writes state, and a plan refusal that writes state', () => {
    expect(isFencedBatch(withEvidence({}, rec('authorized', 'allow')))).toBe(true);
    expect(isFencedBatch(withEvidence({ k: 1 }, rec('held', 'hold')))).toBe(true);
    // An approver's decision that changes a hold, whatever its outcome (a denial deletes the sealed request).
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('approval', 'deny')))).toBe(true);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 }, 'requests/h': null }, rec('approval', 'deny')))).toBe(true);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('approval', 'allow')))).toBe(true);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('dead_letter', 'deny')))).toBe(true);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('dead_letter', 'allow')))).toBe(true);
    // A refusal that takes a creation-rate token writes the admission record beside its plan record.
    expect(isFencedBatch(withEvidence({ 'admission/u': { tokens: 19 } }, rec('plan', 'deny')))).toBe(true);
  });

  it('leaves alone a refusal that only writes evidence, what a run leaves behind, the sweep, gate records and outbox-only batches', () => {
    expect(isFencedBatch(withEvidence({}, rec('approval', 'deny')))).toBe(false);
    expect(isFencedBatch(withEvidence({}, rec('dead_letter', 'deny')))).toBe(false);
    expect(isFencedBatch(withEvidence({}, rec('plan', 'deny')))).toBe(false);
    expect(isFencedBatch(withEvidence({ 'admission/u': { tokens: 19 } }, rec('denied', 'deny')))).toBe(false);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('completed', 'allow')))).toBe(false);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('uncertain', 'allow')))).toBe(false);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, rec('expired', 'deny')))).toBe(false);
    expect(isFencedBatch(withEvidence({ 'holds/h': { s: 1 } }, { phase: 'gap', cause: 'torn_tail' }))).toBe(false);
    expect(isFencedBatch({ put: { k: 1 } })).toBe(false);
    expect(isFencedBatch({ put: { 'outbox/e': { eventId: 'e' }, 'evidence/x/p': rec('approval', 'deny') } })).toBe(false);
    expect(isFencedBatch({ put: { 'evidence/x': 'odd', k: 1 } })).toBe(false);
  });
});

// ─── The buffer's parts ────────────────────────────────────────────────────────

const POLICY = `sha384:${'0'.repeat(96)}` as const;

function bufferJournal(over: Partial<BufferJournal> = {}): BufferJournal {
  return { freeBytes: async () => 1 << 30, ackedEvidenceSeq: 0, ...over };
}

const callerRecord = (phase: string, outcome: string) => ({ phase, outcome, decisionId: 'dec_x' });

describe('the reserve: which batches are ordinary', () => {
  it('only records that let a call run or hold it are ordinary', () => {
    const batch = (...records: unknown[]): CommitBatch => ({ put: Object.fromEntries(records.map((r, i) => [`evidence/x${i}/p`, r])) });
    for (const [phase, outcome] of [['authorized', 'allow'], ['held', 'hold'], ['plan', 'allow'], ['plan', 'hold'], ['approval', 'allow'], ['dead_letter', 'allow']]) {
      expect([phase, outcome, isOrdinaryBatch(batch(callerRecord(phase!, outcome!)))]).toEqual([phase, outcome, true]);
    }
    for (const [phase, outcome] of [['denied', 'deny'], ['plan', 'deny'], ['approval', 'deny'], ['expired', 'deny'], ['completed', 'allow'], ['completed', 'deny'], ['uncertain', 'allow']]) {
      expect([phase, outcome, isOrdinaryBatch(batch(callerRecord(phase!, outcome!)))]).toEqual([phase, outcome, false]);
    }
    expect(isOrdinaryBatch(batch({ phase: 'gap', cause: 'torn_tail' }))).toBe(false);
    expect(isOrdinaryBatch({ put: { 'mcpack/sink': { v: 0 }, 'evidence/n': null } })).toBe(false);
    expect(isOrdinaryBatch({ put: { 'evidence/x': 'odd' } })).toBe(false);
    expect(isOrdinaryBatch(batch(callerRecord('denied', 'deny'), callerRecord('authorized', 'allow')))).toBe(true);
    expect([RESERVE_BUFFER_BYTES, RESERVE_FREE_BYTES, STATFS_INTERVAL_MS, ALERT_INTERVAL_MS]).toEqual([1_048_576, 67_108_864, 1_000, 60_000]);
  });

  it('a refused ordinary batch never reaches the store; reserve batches do; results and failures are watched', async () => {
    const logs: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 100, reserveBytes: 10, log: (l) => logs.push(l) });
    await buffer.start(bufferJournal());
    const commits: CommitBatch[] = [];
    let answer: () => Promise<unknown> = async () => ({ ok: true });
    const store = { commit: async (b: CommitBatch) => (commits.push(b), answer()) } as unknown as StateStore;
    let woken = 0;
    buffer.onCommitted = () => (woken += 1);
    const ordinary: CommitBatch = { put: { 'evidence/a/authorized': callerRecord('authorized', 'allow') } };
    const reserve: CommitBatch = { put: { 'evidence/a/denied': callerRecord('denied', 'deny') } };
    expect(await buffer.commit(store, ordinary)).toEqual({ ok: true });
    buffer.observe(1, 95);
    // 21A-08a: the conflict names its cause.
    expect(await buffer.commit(store, ordinary)).toEqual({ ok: false, conflict: `${EVIDENCE_UNAVAILABLE}:buffer` });
    expect(await buffer.commit(store, reserve)).toEqual({ ok: true });
    expect(commits).toHaveLength(2);
    expect(woken).toBe(2);
    answer = async () => ({ ok: false, conflict: 'durable_timeout' });
    expect(await buffer.commit(store, reserve)).toEqual({ ok: false, conflict: 'durable_timeout' });
    answer = async () => ({ ok: false, conflict: 'version:x' });
    expect(await buffer.commit(store, reserve)).toEqual({ ok: false, conflict: 'version:x' });
    answer = async () => Promise.reject(new Error('other'));
    await expect(buffer.commit(store, reserve)).rejects.toThrow('other');
    expect(buffer.cause()).toBe('buffer');
    answer = async () => Promise.reject(new JournalFailedError({ op: 'write', code: 'EIO' } as never));
    await expect(buffer.commit(store, reserve)).rejects.toThrow(JournalFailedError);
    expect(buffer.cause()).toBe('failed');
    expect(logs).toEqual([d9AlertLine('buffer'), d9AlertLine('slow'), d9AlertLine('failed')]);
  });
});

describe('the buffer', () => {
  it('measures in order, acknowledges forward only, and compacts its sizes', async () => {
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30 });
    await buffer.start(bufferJournal({ ackedEvidenceSeq: 10 }));
    expect([buffer.headEvidenceSeq, buffer.ackedEvidenceSeq, buffer.bytes]).toEqual([10, 10, 0]);
    buffer.observe(9, 5);
    expect(() => buffer.observe(12, 5)).toThrow('MCPack: internal: evidence 12 measured after 10.');
    for (let seq = 11; seq <= 10_010; seq += 1) buffer.observe(seq, 3);
    expect(buffer.bytes).toBe(30_000);
    buffer.ack(9_010);
    expect([buffer.ackedEvidenceSeq, buffer.bytes]).toEqual([9_010, 3_000]);
    buffer.ack(5);
    expect(buffer.ackedEvidenceSeq).toBe(9_010);
    buffer.ack(1 << 30);
    expect([buffer.ackedEvidenceSeq, buffer.bytes]).toEqual([10_010, 0]);
    buffer.observe(10_011, 4);
    expect(buffer.bytes).toBe(4);
  });

  it('reads statfs at most once a second, in the background; an unreadable one keeps the last reading', async () => {
    let now = 0;
    const readings: (number | Error)[] = [RESERVE_FREE_BYTES - 1, RESERVE_FREE_BYTES, new Error('statfs')];
    let reads = 0;
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, now: () => now, log: () => undefined });
    expect(buffer.cause()).toBeUndefined();
    await buffer.start(bufferJournal({ freeBytes: async () => { reads += 1; const next = readings.shift()!; if (next instanceof Error) throw next; return next; } }));
    expect(buffer.cause()).toBe('disk');
    now = 999;
    expect(buffer.cause()).toBe('disk');
    expect(reads).toBe(1);
    now = 1_000;
    buffer.cause();
    buffer.cause();
    await vi.waitFor(() => expect(buffer.cause()).toBeUndefined());
    expect(reads).toBe(2);
    now = 2_500;
    buffer.cause();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reads).toBe(3);
    expect(buffer.cause()).toBeUndefined();
  });

  it('logs each cause at most once a minute', () => {
    let now = 0;
    const logs: string[] = [];
    const buffer = new EvidenceBuffer({ limitBytes: 1, now: () => now, log: (l) => logs.push(l) });
    buffer.alert('buffer');
    buffer.alert('buffer');
    buffer.alert('disk');
    now = ALERT_INTERVAL_MS - 1;
    buffer.alert('buffer');
    now = ALERT_INTERVAL_MS;
    buffer.alert('buffer');
    expect(logs).toEqual([d9AlertLine('buffer'), d9AlertLine('disk'), d9AlertLine('buffer')]);
    expect(d9AlertLine('slow')).toBe("MCPack: evidence can't be written (disk too slow); gated calls are refused.");
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    new EvidenceBuffer({ limitBytes: 1 }).alert('failed');
    expect(spy).toHaveBeenCalledWith("MCPack: evidence can't be written (journal failed); gated calls are refused.");
  });

  it("the verdict: the refusal's rule by cause (the gate counts every D9 refusal, carry 12); nothing is left to a gap record", async () => {
    const buffer = new EvidenceBuffer({ limitBytes: 10, reserveBytes: 0, log: () => undefined });
    await buffer.start(bufferJournal());
    expect(buffer.verdict()).toBeUndefined();
    buffer.observe(1, 10);
    expect(buffer.verdict()).toEqual({ rule: 'evidence.buffer_full' });
    buffer.markFailed();
    expect(buffer.verdict()).toEqual({ rule: 'journal.failed' });
    const section = buffer.metrics('facts', { sinkWrites: 1, sinkFailures: 2, lastAckAt: 3 });
    expect(section).toMatchObject({ atLimit: true, sinkWrites: 1, sinkFailures: 2, lastAckAt: 3 });
    // 21A-08a: no `unrecorded` member; `gapRecords` counts only a repaired torn tail's `gap` record.
    expect(section).not.toHaveProperty('unrecorded');
    expect(section.gapRecords).toBe(0);
    buffer.countStartupGap();
    expect(buffer.metrics('raw', { sinkWrites: 0, sinkFailures: 0, lastAckAt: null }).gapRecords).toBe(1);
  });

  it('the conflict names the cause of each ordinary refusal: buffer, disk, failed', async () => {
    const ordinary: CommitBatch = { put: { 'evidence/a/authorized': callerRecord('authorized', 'allow') } };
    const store = { commit: async () => ({ ok: true }) } as unknown as StateStore;
    const buffer = new EvidenceBuffer({ limitBytes: 10, reserveBytes: 0, log: () => undefined });
    await buffer.start(bufferJournal());
    buffer.observe(1, 10);
    expect(await buffer.commit(store, ordinary)).toEqual({ ok: false, conflict: 'evidence_unavailable:buffer' });
    const disk = new EvidenceBuffer({ limitBytes: 1 << 30, reserveFreeBytes: 100, log: () => undefined });
    await disk.start(bufferJournal({ freeBytes: async () => 1 }));
    expect(await disk.commit(store, ordinary)).toEqual({ ok: false, conflict: 'evidence_unavailable:disk' });
    const failed = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    await failed.start(bufferJournal());
    failed.markFailed();
    expect(await failed.commit(store, ordinary)).toEqual({ ok: false, conflict: 'evidence_unavailable:failed' });
  });
});

describe("the gate's store (serve.ts journalSlotStore)", () => {
  it('refuses before the journal opens; then forwards open, get, scan and close to it, and commits through D9', async () => {
    const slot: Parameters<typeof journalSlotStore>[0] = {};
    const clock = createGateClock();
    const buffer = new EvidenceBuffer({ limitBytes: 1 << 30, log: () => undefined });
    const store = journalSlotStore(slot, clock, buffer);
    expect([store.durability, store.sharing, store.clock]).toEqual(['durable', 'host', clock]);
    await expect(store.open()).rejects.toThrow("MCPack: internal: the journal isn't open yet.");
    await expect(store.close()).resolves.toBeUndefined();
    const seen: string[] = [];
    slot.store = {
      open: async () => (seen.push('open'), { records: 0 }),
      get: async (key: string) => (seen.push(`get ${key}`), undefined),
      commit: async () => (seen.push('commit'), { ok: true }),
      scan: async function* (prefix: string) {
        seen.push(`scan ${prefix}`);
        yield ['k', { version: 1, value: 1 }];
      },
      close: async () => void seen.push('close'),
    } as never;
    expect(await store.open()).toEqual({ records: 0 });
    expect(await store.get('k')).toBeUndefined();
    expect(await store.commit({ put: { k: 1 } })).toEqual({ ok: true });
    const scanned: unknown[] = [];
    for await (const entry of store.scan('k')) scanned.push(entry);
    expect(scanned).toEqual([['k', { version: 1, value: 1 }]]);
    await store.close();
    expect(seen).toEqual(['open', 'get k', 'commit', 'scan k', 'close']);
  });
});

describe('guardApprovals', () => {
  const principal = { kind: 'static' } as Principal;
  const base = (fail?: () => unknown): ApprovalQueue => ({
    list: async () => ({ holds: [] }),
    get: async () => undefined,
    decide: async () => (fail === undefined ? { ok: true, status: 'approved' } : Promise.reject(fail())),
    deadLetters: async () => ({ items: [] }),
    deadLetter: async () => undefined,
    act: async () => (fail === undefined ? { ok: true, status: 'completed' } : Promise.reject(fail())),
  });

  it('reads pass through; decisions answer journal_unavailable while D9 lasts or when the journal fails under them', async () => {
    const buffer = new EvidenceBuffer({ limitBytes: 10, reserveBytes: 0, log: () => undefined });
    await buffer.start(bufferJournal());
    const open = guardApprovals(base(), buffer);
    expect(await open.list(principal)).toEqual({ holds: [] });
    expect(await open.get(principal, 'h')).toBeUndefined();
    expect(await open.deadLetters(principal)).toEqual({ items: [] });
    expect(await open.deadLetter(principal, 'h')).toBeUndefined();
    expect(await open.decide(principal, 'h', { decision: 'deny', statementDigest: POLICY })).toEqual({ ok: true, status: 'approved' });
    expect(await open.act(principal, 'h', { action: 'mark_done' } as never)).toEqual({ ok: true, status: 'completed' });

    await expect(guardApprovals(base(() => new Error('store')), buffer).decide(principal, 'h', { decision: 'deny', statementDigest: POLICY })).rejects.toThrow('store');
    const failing = guardApprovals(base(() => new JournalFailedError({ op: 'write', code: 'EIO' } as never)), buffer);
    expect(await failing.act(principal, 'h', { action: 'mark_done' } as never)).toEqual({ ok: false, reason: 'journal_unavailable' });
    expect(buffer.cause()).toBe('failed');
    expect(await open.decide(principal, 'h', { decision: 'deny', statementDigest: POLICY })).toEqual({ ok: false, reason: 'journal_unavailable' });
  });
});

// ─── The pipeline's question ───────────────────────────────────────────────────

describe('the pipeline asks the journal once, before stage 8 or stage 9', () => {
  const PRINCIPAL = Object.freeze({ kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u' }) as unknown as Principal;
  const engine = (outcome: Decision['outcome']): RiskEngine => ({
    name: 'e', version: '1',
    evaluateCall: (ctx) => ({ outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {}, rulesFired: [{ id: `e.${outcome}` }] }),
  });
  const build = (verdict: { rule: string } | undefined, riskEngine?: RiskEngine) => {
    const ran: string[] = [];
    let asked = 0;
    let admitted = 0;
    const hooks: PipelineHooks = {
      journal: () => ((asked += 1), verdict),
      admitHold: () => ((admitted += 1), { content: [{ type: 'text', text: 'held' }] }),
      reserve: () => true,
    };
    const run = createPipeline({
      mode: 'enforce',
      schemas: new Map([['t', {}]]), isVisible: () => true, riskEngine, hooks,
      dispatch: async (call) => (ran.push(call.tool), { content: [{ type: 'text', text: 'ran' }] }),
    });
    const call = (args: unknown = {}) => run({ decisionId: 'dec_0000000000000000000000', principal: PRINCIPAL, role: 'r', tool: 't', args, now: 1, signal: signal() });
    return { call, ran, asked: () => asked, admitted: () => admitted };
  };
  const D9 = { rule: 'evidence.buffer_full' };

  it('no rule and no engine (the direct path): refused at stage 9, in every mode', async () => {
    const enforce = build(D9);
    expect(await enforce.call()).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['evidence.buffer_full'] });
    expect([enforce.ran, enforce.asked()]).toEqual([[], 1]);
    const open = build(undefined);
    expect(await open.call()).toMatchObject({ stage: 9, outcome: 'allow' });
  });

  it('a held call: refused at stage 8 without admission; a call refused earlier is never asked', async () => {
    const enforce = build(D9, engine('hold'));
    expect(await enforce.call()).toMatchObject({ stage: 8, outcome: 'deny', rulesFired: ['evidence.buffer_full'] });
    expect([enforce.admitted(), enforce.ran, enforce.asked()]).toEqual([0, [], 1]);
    const open = build(undefined, engine('hold'));
    expect(await open.call()).toMatchObject({ stage: 8, outcome: 'hold' });
    expect(open.admitted()).toBe(1);

    const allowed = build(D9, engine('allow'));
    expect(await allowed.call()).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['evidence.buffer_full'] });
    const denied = build(D9, engine('deny'));
    expect(await denied.call()).toMatchObject({ stage: 7, rulesFired: ['e.deny'] });
    expect(denied.asked()).toBe(0);
    expect(await denied.call([1])).toMatchObject({ stage: 5 });
  });
});
