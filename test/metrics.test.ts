/**
 * `handle.metrics()` (board Q9 (a); 19-FORMAT-DRAFT §8; 19-07): FS-12, and
 * the registry and sample window behind it. 20-10: the two fields of the
 * signed contracts draft §9 (`clock.recordsLost`, each duty's
 * `fenceRefusals`), `metrics()` after `destroy()` (§5.1), and D9's count as
 * the gate's own (carry 12).
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import type { HoldEventSubscriber } from '../src/events/delivery.js';
import { d9AlertLine } from '../src/evidence/buffer.js';
import type { EvidenceSink } from '../src/evidence/sink.js';
import { DUTY_NAMES } from '../src/journal/duties.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createMetricsRegistry, METRIC_SAMPLES, round3, SampleWindow } from '../src/metrics.js';
import type { MCPackMetrics } from '../src/metrics.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled, EvidenceIo, JournalIo } from '../src/serve.js';
import type { MCPackConfig, MCPackServer } from '../src/types.js';
import { faultFs } from './support/fault-fs.js';

/** Over 1.2 s on a developer machine: room for a runner five times slower than that. */
const SLOW_TEST_TIMEOUT = 30_000;

const dirs: string[] = [];
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** §8's field names, section by section (`decisions` and `plans` end with Phase 21's `wouldDeny` and `wouldHold`, 21A-20). */
const TOP = ['v', 'at', 'copy', 'decisions', 'plans', 'holds', 'clock', 'journal', 'evidence', 'records', 'duties', 'approverListener', 'holdEvents', 'upstreams', 'responses'];
const SECTIONS: Record<string, readonly string[]> = {
  copy: ['writer', 'generation', 'startedAt'],
  decisions: ['allowed', 'denied', 'held', 'refusedD9', 'refusedClock', 'wouldDeny', 'wouldHold'],
  plans: ['approved', 'held', 'unusedBursts', 'refusals', 'wouldDeny', 'wouldHold'],
  holds: ['sweeps', 'sweepErrors', 'expired', 'uncertain', 'deadLetters', 'results', 'tombstones', 'operations', 'windows'],
  clock: ['alarms', 'active', 'stepMs', 'largestStepMs', 'refusals', 'sweepsPaused', 'recordsLost'],
  journal: [
    'state', 'headSeq', 'bytes', 'fsyncProbe', 'flushes', 'flushP99Ms', 'lockWaitP99Ms', 'durableWaitP99Ms', 'durableTimeouts',
    'conflicts', 'compactions', 'lastCompactionAt', 'keptFile',
  ],
  records: ['sizeP99Bytes', 'nearCap', 'truncatedFacts', 'recordTooLargeAtHold', 'recordTooLargeAtDecision'],
  holdEvents: ['readThroughSeq', 'unscoped', 'malformed', 'readFailures', 'cursorFailures', 'subscribers'],
};
const CONFLICTS = ['version', 'notAfter', 'crossCopy', 'recordTooLarge', 'batchTooLarge'];
const PROBE = ['samples', 'p50Ms', 'p99Ms', 'maxMs', 'budgetMs', 'ceilingMs', 'overCeiling'];
const SUBSCRIBER = ['name', 'queued', 'missed', 'ackedThroughSeq', 'delivering', 'delivered', 'failures'];
const DUTY = ['held', 'epoch', 'takeovers', 'fenceRefusals'];

/** Every key path of a snapshot, sorted: `a.b`, `[]` for an array's elements; an empty object or `null` ends a path. */
function keyPaths(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => keyPaths(item, `${path}[]`)))].sort();
  if (typeof value !== 'object' || value === null || Object.keys(value).length === 0) return [path];
  return Object.entries(value)
    .flatMap(([k, v]) => keyPaths(v, path === '' ? k : `${path}.${k}`))
    .sort();
}

/** `metrics()`'s key paths as Phase 19 shipped them (19-FORMAT-DRAFT §8), with no approver listener created. */
const PHASE_19_KEYS = [
  'v', 'at', 'approverListener',
  ...SECTIONS['copy']!.map((k) => `copy.${k}`),
  ...SECTIONS['decisions']!.map((k) => `decisions.${k}`),
  ...SECTIONS['plans']!.map((k) => `plans.${k}`),
  ...SECTIONS['holds']!.map((k) => `holds.${k}`),
  ...SECTIONS['clock']!.filter((k) => k !== 'recordsLost').map((k) => `clock.${k}`),
  ...SECTIONS['journal']!.filter((k) => k !== 'conflicts' && k !== 'fsyncProbe').map((k) => `journal.${k}`),
  ...CONFLICTS.map((k) => `journal.conflicts.${k}`),
  ...PROBE.map((k) => `journal.fsyncProbe.${k}`),
  ...[
    'profile', 'headEvidenceSeq', 'ackedThroughEvidenceSeq', 'bufferBytes', 'bufferLimitBytes', 'atLimit', 'sinkWrites', 'sinkFailures',
    'lastAckAt', 'checkpoints', 'checkpointFailures', 'lastCheckpointSeq', 'gapRecords',
  ].map((k) => `evidence.${k}`),
  ...SECTIONS['records']!.map((k) => `records.${k}`),
  ...DUTY_NAMES.flatMap((name) => ['held', 'epoch', 'takeovers'].map((k) => `duties.${name}.${k}`)),
  ...SECTIONS['holdEvents']!.filter((k) => k !== 'subscribers').map((k) => `holdEvents.${k}`),
  ...SUBSCRIBER.map((k) => `holdEvents.subscribers[].${k}`),
];

/** The two fields the signed contracts draft adds (§9; 20-10). Nothing else changes, and `v` stays 1. */
/** Phase 21 (21A-10; contracts draft §1.6): the copy's mode and report. `enforcement.failed` is an empty array here, so it has no path. */
const SECTION_21_KEYS = ['copy.mode', 'copy.enforcement.checked', 'upstreams', 'responses'];
const SECTION_9_KEYS = ['clock.recordsLost', ...DUTY_NAMES.map((name) => `duties.${name}.fenceRefusals`)];

/** The gate's time at the start of a test that moves the system clock. */
const T0 = 1_900_000_000_000;

/** Let promises and I/O callbacks run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

/** Every number under a `…Ms` key has at most three decimals; every other number is an integer (§8 units). */
function checkUnits(value: unknown, key = ''): void {
  if (typeof value === 'number') {
    if (key.endsWith('Ms')) expect(Math.abs(value * 1000 - Math.round(value * 1000))).toBeLessThan(1e-6);
    else expect(Number.isInteger(value)).toBe(true);
    return;
  }
  if (typeof value === 'object' && value !== null) for (const [k, v] of Object.entries(value)) checkUnits(v, Array.isArray(value) ? key : k);
}

const TOOLS: BuildToolDefinition[] = [
  {
    name: 'record_payment',
    description: 'Record a payment note',
    inputSchema: { type: 'object', properties: { amount: { type: 'integer' }, note: { type: 'string', maxLength: 64 } } },
    handler: () => 'recorded',
  },
] as BuildToolDefinition[];

const RULEBOOK: Rulebook = { version: 1, tools: { record_payment: { needsPlan: false } }, planCaps: {}, planApproverRole: 'agent' };

/** A journal deployment with an in-process hold-event subscriber; `over` adds to its config and I/O seams. */
async function journalDeployment(
  over: { readonly config?: Partial<MCPackConfig>; readonly journalIo?: JournalIo; readonly evidenceIo?: EvidenceIo } = {},
): Promise<Assembled> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-metrics-'));
  dirs.push(root);
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const file = join(root, 'manifest.json');
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1,
      deployment: { id: 'metrics', generation: 3 },
      evidence: { profile: 'facts' },
      hooks: {},
      rulebook: RULEBOOK,
      tools: TOOLS.map((tool) => manifestToolEntry(tool, 'local')),
    }),
  );
  const audit: HoldEventSubscriber = { name: 'audit', scope: { tenant: 'local', roles: ['agent'] }, deliver: async () => ({ ackedThroughSeq: 0 }) };
  const assembled = assembleEnforcing(
    {
      roles: { agent: { tools: '*' } },
      defaultRole: 'agent',
      keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'startup', fsyncBudgetCeilingMs: 10_000 },
      holdEvents: { subscribers: [audit] },
      ...over.config,
    },
    {
      ...createBuildBackend(TOOLS),
      serverInfo: { name: 'metrics', version: '1' },
      journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked', ...over.journalIo },
      ...(over.evidenceIo === undefined ? {} : { evidenceIo: over.evidenceIo }),
    },
  );
  const started = await startAssembled(assembled);
  cleanups.push(async () => {
    started.handle.destroy();
    await started.journal?.close();
  });
  return started;
}

const signal = (): AbortSignal => new AbortController().signal;

describe('FS-12: handle.metrics()', () => {
  it('FS-12: handle.metrics() is frozen, has the §8 field names and units, holds no identity or argument, and its sections are null where not configured', async () => {
    const server: MCPackServer = await createMCPackServer({ name: 'm', version: '1', tools: TOOLS, roles: { agent: '*' }, defaultRole: 'agent' } as never);
    cleanups.push(() => server.handle.destroy());
    const before = server.handle.metrics();
    expect(Object.keys(before)).toEqual(TOP);
    expect(before.v).toBe(1);
    // Not configured: no journal, evidence sink, duties, listener or hold events.
    expect([before.journal, before.evidence, before.duties, before.approverListener, before.holdEvents]).toEqual([null, null, null, null, null]);
    expect(before.copy).toEqual({ writer: null, generation: null, startedAt: before.copy.startedAt, mode: 'watch', enforcement: { checked: false, failed: [] } });
    expect(before.records).toEqual({ sizeP99Bytes: 0, nearCap: 0, truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 });
    for (const section of ['copy', 'decisions', 'plans', 'holds', 'clock', 'records'] as const) {
      expect(Object.keys(before[section])).toEqual(section === 'copy' ? [...SECTIONS['copy']!, 'mode', 'enforcement'] : SECTIONS[section]);
    }
    expect(isDeepFrozen(before)).toBe(true);
    checkUnits(before);
    expect(before.at).toBeGreaterThanOrEqual(before.copy.startedAt);
    // A snapshot is a copy: later calls don't change it.
    expect(before.decisions.allowed).toBe(0);
    expect(() => {
      (before.decisions as { allowed: number }).allowed = 5;
    }).toThrow(TypeError);
  });

  it('counts tool-call decisions, and holds counts and timings only', async () => {
    const started = await journalDeployment();
    const principal = started.stdioPrincipal!;
    const secret = 'note-that-must-not-leak';
    expect((await started.gate.callTool(principal, 'record_payment', { amount: 1, note: secret }, signal())).isError).not.toBe(true);
    await started.gate.callTool(principal, 'no_such_tool', {}, signal());
    await started.gate.callTool(principal, 'call_tool', 'not arguments', signal());
    const m: MCPackMetrics = started.handle.metrics();
    expect(m.decisions).toEqual({ allowed: 1, denied: 2, held: 0, refusedD9: 0, refusedClock: 0, wouldDeny: 0, wouldHold: 0 });
    expect(m.copy).toMatchObject({ writer: 1, generation: 3 });
    expect(Object.keys(m.journal!)).toEqual(SECTIONS['journal']);
    expect(Object.keys(m.journal!.conflicts)).toEqual(CONFLICTS);
    expect(Object.keys(m.journal!.fsyncProbe!)).toEqual(PROBE);
    expect(m.journal).toMatchObject({ state: 'ok', compactions: 0, lastCompactionAt: null, keptFile: false });
    expect(m.journal!.headSeq).toBeGreaterThan(0);
    expect(m.journal!.flushes).toBeGreaterThan(0);
    expect(m.records.sizeP99Bytes).toBeGreaterThan(0);
    expect(Object.keys(m.holdEvents!)).toEqual(SECTIONS['holdEvents']);
    expect(m.holdEvents!.subscribers.map((s) => s.name)).toEqual(['audit']);
    expect(Object.keys(m.holdEvents!.subscribers[0]!)).toEqual(SUBSCRIBER);
    expect(Object.keys(m.duties!)).toEqual([...DUTY_NAMES]);
    for (const name of DUTY_NAMES) expect(Object.keys(m.duties![name])).toEqual(DUTY);
    expect(isDeepFrozen(m)).toBe(true);
    checkUnits(m);
    // No identity, pseudonym, argument or hold ID: only counts, timings and configuration labels.
    const text = JSON.stringify(m);
    for (const leak of [secret, principal.userKey, principal.subject, principal.quotaKey, 'hmac-', 'dec_', 'hold_']) {
      expect(text).not.toContain(leak);
    }
  });
});

describe('§9 (20-10): clock.recordsLost and each duty\'s fenceRefusals; metrics() after destroy(); D9 counted by the gate', () => {
  const pay = (started: Assembled, amount = 1) => started.gate.callTool(started.stdioPrincipal!, 'record_payment', { amount }, signal());

  it('§9: v stays 1, and the key paths are Phase 19\'s with the two additions only', async () => {
    const started = await journalDeployment();
    expect((await pay(started)).isError).not.toBe(true);
    const m = started.handle.metrics();
    expect(m.v).toBe(1);
    expect(keyPaths(m)).toEqual([...PHASE_19_KEYS, ...SECTION_9_KEYS, ...SECTION_21_KEYS].sort());
    expect(m.clock.recordsLost).toBe(0);
    for (const name of DUTY_NAMES) expect(m.duties![name].fenceRefusals).toBe(0);
  });

  it('§9: clock.recordsLost counts the clock records the store refused twice (when written, and once more with the next batch), as the gate counts them', async () => {
    // The alarm's operator lines go to stderr's warning stream; the journal's D9 line to the evidence log.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fault = faultFs();
    const clock = { wall: T0 };
    const started = await journalDeployment({ journalIo: { raw: fault.raw, wall: () => clock.wall }, evidenceIo: { log: () => undefined } });
    expect((await pay(started, 1)).isError).not.toBe(true);
    // An fsync error puts the journal in the failed state: every later write fails.
    fault.fail('fsync', 'EIO');
    expect((await pay(started, 2)).isError).toBe(true);
    // The system clock steps a minute back: the alarm's `raised` record can't be written; the next batch (a refusal's
    // record) tries it once more, and that fails too.
    clock.wall = T0 - 60_000;
    expect(started.handle.metrics().clock).toMatchObject({ alarms: 1, active: true, recordsLost: 0 });
    await settle();
    expect((await pay(started, 3)).isError).toBe(true);
    await vi.waitFor(() => expect(started.handle.metrics().clock.recordsLost).toBe(1));
    // It catches up: the `cleared` record is lost the same way.
    clock.wall = T0;
    expect(started.handle.metrics().clock).toMatchObject({ alarms: 1, active: false, recordsLost: 1 });
    await settle();
    expect((await pay(started, 4)).isError).toBe(true);
    await vi.waitFor(() => expect(started.handle.metrics().clock.recordsLost).toBe(2));
    expect(started.gate.clockMetrics().recordsLost).toBe(2);
  });

  it('§5.1, §9: metrics() still reads after destroy() and the journal\'s close, with the last values', async () => {
    const started = await journalDeployment();
    expect((await pay(started)).isError).not.toBe(true);
    const before = started.handle.metrics();
    expect(before.duties!.drain.held).toBe(true);
    started.handle.destroy();
    await started.journal!.close();
    let after: MCPackMetrics | undefined;
    expect(() => (after = started.handle.metrics())).not.toThrow();
    expect(Object.keys(after!)).toEqual(TOP);
    expect(keyPaths(after)).toEqual(keyPaths(before));
    expect(after!.decisions).toEqual(before.decisions);
    expect(after!.clock).toMatchObject({ alarms: 0, recordsLost: 0 });
    // The duties were given up at the close; their counts stay.
    for (const name of DUTY_NAMES) expect(after!.duties![name]).toEqual({ ...before.duties![name], held: false });
    expect(isDeepFrozen(after)).toBe(true);
    checkUnits(after);
  });

  it('carry 12: the evidence buffer\'s D9 refusals (evidence.buffer_full, journal.disk_low) are the gate\'s own count, which metrics() reports as it is', async () => {
    // The disk nearly full: journal.disk_low.
    const lowLog: string[] = [];
    const low = await journalDeployment({ evidenceIo: { freeBytes: async () => 0, log: (line) => void lowLog.push(line) } });
    expect((await pay(low)).isError).toBe(true);
    expect(lowLog).toEqual([expect.stringMatching(/^MCPack: enforce mode: /), d9AlertLine('disk')]);
    expect(low.gate.decisionMetrics()).toMatchObject({ allowed: 0, denied: 1, refusedD9: 1 });
    expect(low.handle.metrics().decisions).toEqual(low.gate.decisionMetrics());
    // The buffer at its limit with the sink down (startup's own evidence fills a 1-byte buffer): evidence.buffer_full.
    const fullLog: string[] = [];
    const down: EvidenceSink = { name: 'down', destination: 'test:name-300', write: async () => Promise.reject(new Error('down')), close: async () => undefined };
    const full = await journalDeployment({
      config: { evidence: { sink: down } },
      evidenceIo: { bufferLimitBytes: 1, reserveBytes: 0, log: (line) => void fullLog.push(line) },
    });
    for (let amount = 1; amount <= 3; amount += 1) expect((await pay(full, amount)).isError).toBe(true);
    expect(fullLog).toEqual([expect.stringMatching(/^MCPack: enforce mode: /), d9AlertLine('buffer')]);
    expect(full.gate.decisionMetrics()).toMatchObject({ allowed: 0, denied: 3, refusedD9: 3 });
    expect(full.handle.metrics().decisions).toEqual(full.gate.decisionMetrics());
  }, SLOW_TEST_TIMEOUT);
});

describe('the registry and the sample window', () => {
  it('registers, replaces and snapshots sections as frozen copies; a section without a provider is null', () => {
    const copy = { writer: null, generation: null, startedAt: 7, mode: 'watch' as const, enforcement: { checked: false, failed: [] } };
    const zero = { allowed: 0, denied: 0, held: 0, refusedD9: 0, refusedClock: 0, wouldDeny: 0, wouldHold: 0 };
    const registry = createMetricsRegistry(() => 9, {
      copy: () => copy,
      decisions: () => zero,
      plans: () => ({ approved: 0, held: 0, unusedBursts: 0, refusals: { 'plan.above_cap_limit': 2 }, wouldDeny: 0, wouldHold: 0 }),
      holds: () => ({ sweeps: 0, sweepErrors: 0, expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0 }),
      clock: () => ({ alarms: 0, active: false, stepMs: 0, largestStepMs: 0, refusals: 0, sweepsPaused: 0, recordsLost: 0 }),
      records: () => ({ sizeP99Bytes: 0, nearCap: 0, truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 }),
    });
    const first = registry.snapshot();
    expect(first.at).toBe(9);
    expect(first.approverListener).toBeNull();
    expect(Object.isFrozen(copy)).toBe(false);
    registry.register('approverListener', () => ({ active: true }));
    expect(registry.snapshot().approverListener).toEqual({ active: true });
    registry.register('approverListener', () => ({ active: false }));
    expect(registry.snapshot().approverListener).toEqual({ active: false });
    expect(registry.snapshot().plans.refusals).toEqual({ 'plan.above_cap_limit': 2 });
  });

  it('a p99 is nearest rank over the last 1,024 samples, 0 with none; milliseconds have three decimals', () => {
    const window = new SampleWindow();
    expect(window.p99()).toBe(0);
    for (let i = 1; i <= 100; i += 1) window.add(i);
    expect(window.p99()).toBe(99);
    // Older samples leave the window.
    for (let i = 0; i < METRIC_SAMPLES; i += 1) window.add(1);
    expect(window.p99()).toBe(1);
    expect(round3(1.23456)).toBe(1.235);
  });
});
