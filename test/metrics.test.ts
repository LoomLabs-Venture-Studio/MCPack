/**
 * `handle.metrics()` (board Q9 (a); 19-FORMAT-DRAFT §8; 19-07): FS-12, and
 * the registry and sample window behind it.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import type { HoldEventSubscriber } from '../src/events/delivery.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { createMetricsRegistry, METRIC_SAMPLES, round3, SampleWindow } from '../src/metrics.js';
import type { MCPackMetrics } from '../src/metrics.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { assemble, startAssembled } from '../src/serve.js';
import type { Assembled } from '../src/serve.js';
import type { MCPackServer } from '../src/types.js';

const dirs: string[] = [];
const cleanups: (() => Promise<unknown> | unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** §8's field names, section by section. */
const TOP = ['v', 'at', 'copy', 'decisions', 'plans', 'holds', 'clock', 'journal', 'evidence', 'records', 'duties', 'approverListener', 'holdEvents'];
const SECTIONS: Record<string, readonly string[]> = {
  copy: ['writer', 'generation', 'startedAt'],
  decisions: ['allowed', 'denied', 'held', 'refusedD9', 'refusedClock'],
  plans: ['approved', 'held', 'unusedBursts', 'refusals'],
  holds: ['sweeps', 'sweepErrors', 'expired', 'uncertain', 'deadLetters', 'results', 'tombstones', 'operations', 'windows'],
  clock: ['alarms', 'active', 'stepMs', 'largestStepMs', 'refusals', 'sweepsPaused'],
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

/** A journal deployment with an in-process hold-event subscriber. */
async function journalDeployment(): Promise<Assembled> {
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
  const assembled = assemble(
    {
      roles: { agent: { tools: '*' } },
      defaultRole: 'agent',
      keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'startup', fsyncBudgetCeilingMs: 10_000 },
      holdEvents: { subscribers: [audit] },
    },
    { ...createBuildBackend(TOOLS), serverInfo: { name: 'metrics', version: '1' }, journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' } },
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
    expect(before.copy).toEqual({ writer: null, generation: null, startedAt: before.copy.startedAt });
    expect(before.records).toEqual({ sizeP99Bytes: 0, nearCap: 0, truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 });
    for (const section of ['copy', 'decisions', 'plans', 'holds', 'clock', 'records'] as const) {
      expect(Object.keys(before[section])).toEqual(SECTIONS[section]);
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
    expect(m.decisions).toEqual({ allowed: 1, denied: 2, held: 0, refusedD9: 0, refusedClock: 0 });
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
    expect(isDeepFrozen(m)).toBe(true);
    checkUnits(m);
    // No identity, pseudonym, argument or hold ID: only counts, timings and configuration labels.
    const text = JSON.stringify(m);
    for (const leak of [secret, principal.userKey, principal.subject, principal.budgetKey, 'hmac-', 'dec_', 'hold_']) {
      expect(text).not.toContain(leak);
    }
  });
});

describe('the registry and the sample window', () => {
  it('registers, replaces and snapshots sections as frozen copies; a section without a provider is null', () => {
    const copy = { writer: null, generation: null, startedAt: 7 };
    const zero = { allowed: 0, denied: 0, held: 0, refusedD9: 0, refusedClock: 0 };
    const registry = createMetricsRegistry(() => 9, {
      copy: () => copy,
      decisions: () => zero,
      plans: () => ({ approved: 0, held: 0, unusedBursts: 0, refusals: { 'plan.above_cap_limit': 2 } }),
      holds: () => ({ sweeps: 0, sweepErrors: 0, expired: 0, uncertain: 0, deadLetters: 0, results: 0, tombstones: 0, operations: 0, windows: 0 }),
      clock: () => ({ alarms: 0, active: false, stepMs: 0, largestStepMs: 0, refusals: 0, sweepsPaused: 0 }),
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
