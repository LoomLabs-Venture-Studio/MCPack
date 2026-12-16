import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { ToolBackend } from '../src/backend.js';
import { createMCPackServer } from '../src/build.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { assemble } from '../src/serve.js';
import { CLOCK_TOLERANCE_MS, createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { withRecords } from '../src/state/records.js';
import { HASH_ALGS } from '../src/state/store.js';
import type { StateStore } from '../src/state/store.js';
import { assertStoreAllowed, createTestMemoryStateStore } from '../src/state/test-only.js';
import { manualClock, runStoreContract, sampleEvent, sampleEvidence } from './support/store-contract.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REFUSAL = 'MCPack: the in-memory state store is for tests only; enforce mode needs the durable journal (Phase 19).';
const JOURNAL_REFUSAL = 'MCPack: config.journal.dir is required in enforce mode when a rulebook or a risk engine is configured';
/** A minimal rulebook stub; the rulebook types arrive in 18-06. */
const RULEBOOK = { version: 1, tools: {} };

runStoreContract('memory', ({ clock }) => createMemoryStateStore({ clock }));
runStoreContract('memory (test-only factory)', ({ clock }) => createTestMemoryStateStore({ clock }));

describe('gate clock', () => {
  it('SS-3 (D-18-51): the gate clock never goes backwards: a backward step holds it at its high-water mark until the system clock passes it', () => {
    let wall = 1_000;
    const clock = createGateClock({ wall: () => wall });
    expect(clock.now()).toBe(1_000);
    wall = 2_000;
    expect(clock.now()).toBe(2_000);
    // A backward step of the system clock: time holds at the high-water mark, with no stopwatch term.
    wall = 500;
    expect(clock.now()).toBe(2_000);
    wall = 1_999;
    expect(clock.now()).toBe(2_000);
    wall = 2_001;
    expect(clock.now()).toBe(2_001);
    // A record timestamp from the future raises the mark; an older one or NaN does not.
    clock.observe(10_000);
    expect(clock.now()).toBe(10_000);
    clock.observe(5_000);
    clock.observe(Number.NaN);
    expect(clock.now()).toBe(10_000);
    wall = 10_050;
    expect(clock.now()).toBe(10_050);

    const real = createGateClock();
    const a = real.now();
    expect(real.now()).toBeGreaterThanOrEqual(a);
  });

  it('D-18-51 (18-20 finding 2, the WSL2 case): a monotonic clock running 1.24x moves nothing; the gate time is the system clock exactly', () => {
    // The board's host: performance.now ran 1.24x against a correct system clock. The old rule
    // (floor plus monotonic elapsed time) read 144 s ahead after these 10 minutes.
    const start = Date.UTC(2026, 11, 8, 12);
    let wall = start;
    let mono = 0;
    const fast = vi.spyOn(performance, 'now').mockImplementation(() => mono);
    try {
      // An old caller's monotonic source is ignored too.
      const clock = createGateClock({ wall: () => wall, monotonic: () => mono } as Parameters<typeof createGateClock>[0]);
      for (let elapsed = 0; elapsed <= 600_000; elapsed += 15_000) {
        wall = start + elapsed;
        mono = elapsed * 1.24;
        expect(clock.now()).toBe(wall);
        expect(clock.alarm()).toBeUndefined();
      }
      // The default clock (Date.now) never reads performance.now either.
      const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => wall);
      try {
        const real = createGateClock();
        wall += 15_000;
        mono = 10_000_000;
        expect(real.now()).toBe(wall);
      } finally {
        dateNow.mockRestore();
      }
      expect(fast).not.toHaveBeenCalled();
    } finally {
      fast.mockRestore();
    }
  });

  it('D-18-51: within the 5 s tolerance (a 3 s step back) the time holds at the mark with no alarm, then resumes', () => {
    let wall = 100_000;
    const clock = createGateClock({ wall: () => wall });
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toBeUndefined();
    wall = 97_000;
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toEqual({ stepMs: 3_000, active: false });
    wall = 99_999;
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toEqual({ stepMs: 1, active: false });
    wall = 100_000;
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toBeUndefined();
    wall = 100_250;
    expect(clock.now()).toBe(100_250);
    expect(clock.alarm()).toBeUndefined();
  });

  it('D-18-51: more than 5 s behind (a 60 s step back) raises the alarm; it clears once the system clock is within 5 s again', () => {
    let wall = 100_000;
    const clock = createGateClock({ wall: () => wall });
    clock.now();
    wall = 40_000;
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toEqual({ stepMs: 60_000, active: true });
    expect(CLOCK_TOLERANCE_MS).toBe(5_000);
    // alarm() reads no clock: it answers for the last reading.
    wall = 100_000;
    expect(clock.alarm()).toEqual({ stepMs: 60_000, active: true });
    // The boundary: exactly 5 s behind is within the tolerance; one more millisecond is not.
    wall = 94_999;
    clock.now();
    expect(clock.alarm()).toEqual({ stepMs: 5_001, active: true });
    wall = 95_000;
    expect(clock.now()).toBe(100_000);
    expect(clock.alarm()).toEqual({ stepMs: 5_000, active: false });
    wall = 100_001;
    expect(clock.now()).toBe(100_001);
    expect(clock.alarm()).toBeUndefined();
  });

  it('D-18-51: observe(ts) more than 5 s ahead of the system clock (a record from the future) raises the alarm; exactly 5 s does not', () => {
    let wall = 100_000;
    const clock = createGateClock({ wall: () => wall });
    clock.observe(105_000);
    expect(clock.alarm()).toEqual({ stepMs: 5_000, active: false });
    clock.observe(105_000.5);
    expect(clock.now()).toBe(105_001);
    expect(clock.alarm()).toEqual({ stepMs: 5_001, active: true });
    wall = 105_001;
    expect(clock.now()).toBe(105_001);
    expect(clock.alarm()).toBeUndefined();
  });

  it('18-20 finding 1: observe rounds a fractional record timestamp up, so the gate time after it is a whole millisecond at or above it', () => {
    const clock = createGateClock({ wall: () => 1_000 });
    clock.observe(5_000.2);
    expect(clock.now()).toBe(5_001);
    // At or below the gate's time: nothing changes.
    clock.observe(5_000.9);
    expect(clock.now()).toBe(5_001);
    // Just above it: up to the next whole millisecond.
    clock.observe(5_001.0001);
    expect(clock.now()).toBe(5_002);
    // 4,002 ms ahead of the system clock: within the tolerance.
    expect(clock.alarm()).toEqual({ stepMs: 4_002, active: false });
    // A fractional system clock is floored.
    let wall = 9_000.7;
    const fractional = createGateClock({ wall: () => wall });
    expect(fractional.now()).toBe(9_000);
    wall = 9_001.999;
    expect(fractional.now()).toBe(9_001);
  });

  it('18-20 finding 1 (D-18-51): with the default clock and a record 60 s ahead, the gate time holds at that whole millisecond and the alarm is active', () => {
    const real = createGateClock();
    const ahead = Date.now() + 60_000.4;
    real.observe(ahead);
    const held = Math.ceil(ahead);
    for (let i = 0; i < 1_000; i++) expect(real.now()).toBe(held);
    expect(real.alarm()?.active).toBe(true);
    expect(Number.isSafeInteger(real.alarm()!.stepMs)).toBe(true);
  });
});

describe('memory store details', () => {
  it('opens with an empty recovery report and scans with a limit', async () => {
    const store = createMemoryStateStore();
    expect(store.durability).toBe('memory');
    expect(store.sharing).toBe('process');
    await store.commit({ put: { 'p/b': 2, 'p/a': 1, 'q/c': 3 } });
    const report = await store.open();
    expect(report).toMatchObject({ records: 3, epoch: 1, configGeneration: 0, tornTailBytes: 0 });
    const keys: string[] = [];
    for await (const [key, entry] of store.scan('p/', { limit: 1 })) keys.push(`${key}=${String(entry.value)}`);
    expect(keys).toEqual(['p/a=1']);
  });

  it('refuses a batch over 4 MiB', async () => {
    const store = createMemoryStateStore();
    const chunk = 'x'.repeat(PERSISTED_LIMITS.recordBytes - 64);
    const put: Record<string, string> = {};
    for (let i = 0; i < Math.ceil(PERSISTED_LIMITS.batchBytes / chunk.length) + 1; i++) put[`k${i}`] = chunk;
    expect(await store.commit({ put })).toEqual({ ok: false, conflict: 'batch_too_large' });
    expect(await store.get('k0')).toBeUndefined();
  });

  it('rejects a commit when the store closes while it waits', async () => {
    const store = createMemoryStateStore();
    const pending = store.commit({ put: { a: 1 } });
    await store.close();
    await expect(pending).rejects.toThrow('MCPack: the state store is closed.');
    await expect(store.open()).rejects.toThrow(/closed/);
  });

  it('withRecords refuses a key the batch already writes and keeps notAfter', () => {
    const evidence = sampleEvidence('dec_1');
    expect(() => withRecords({ put: {} }, { evidence: [evidence, evidence] })).toThrow(/already writes/);
    expect(() => withRecords({ put: {}, expect: { 'outbox/e': 0 } }, { events: [sampleEvent('e')] })).toThrow(
      /already writes/,
    );
    expect(withRecords({ put: { a: 1 } }, {})).toEqual({ expect: {}, put: { a: 1 } });
    expect(withRecords({ put: {}, notAfter: 5 }, {}).notAfter).toBe(5);
  });

  it('copies ADR-004 HASH_ALGS', () => {
    expect(HASH_ALGS).toEqual(['sha256', 'sha384', 'sha512']);
  });

  it('P1-2: a record is copied at commit and frozen on first read; every read answers that one frozen copy', async () => {
    const store = createMemoryStateStore();
    const value = { list: [{ n: 1 }], text: 'a' };
    await store.commit({ put: { v: value } });
    // Changed after the commit and before any read: the store keeps what was committed.
    value.list[0]!.n = 2;
    value.list.push({ n: 3 });
    const first = await store.get<typeof value>('v');
    expect(first).toEqual({ version: 1, value: { list: [{ n: 1 }], text: 'a' } });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first!.value.list)).toBe(true);
    expect(Object.isFrozen(first!.value.list[0])).toBe(true);
    expect(() => (first!.value.list as unknown[]).push(1)).toThrow(TypeError);
    expect(await store.get('v', { fresh: true })).toBe(first);
    const scanned: unknown[] = [];
    for await (const [, entry] of store.scan('v')) scanned.push(entry);
    expect(scanned).toEqual([first]);
    expect(scanned[0]).toBe(first);
    // A record scanned before any get is frozen too, and the get answers the same copy.
    await store.commit({ put: { w: { m: [1] } } });
    const seen: unknown[] = [];
    for await (const [, entry] of store.scan('w')) seen.push(entry);
    expect(Object.isFrozen((seen[0] as { value: { m: number[] } }).value.m)).toBe(true);
    expect(await store.get('w')).toBe(seen[0]);
  });

  it('P1-2: the record limit measures JSON.stringify([key, value]) in UTF-8 bytes, escapes and multi-byte characters included', async () => {
    const store = createMemoryStateStore();
    const key = 'k"\\é\u2028';
    const sized = (extra: number): string => {
      const base = Buffer.byteLength(JSON.stringify([key, '']), 'utf8');
      return 'é'.repeat(Math.floor((PERSISTED_LIMITS.recordBytes - base) / 2)) + 'x'.repeat(((PERSISTED_LIMITS.recordBytes - base) % 2) + extra);
    };
    expect(Buffer.byteLength(JSON.stringify([key, sized(0)]), 'utf8')).toBe(PERSISTED_LIMITS.recordBytes);
    expect(await store.commit({ put: { [key]: sized(0) } })).toEqual({ ok: true });
    expect(await store.commit({ put: { [key]: sized(1) } })).toEqual({ ok: false, conflict: 'record_too_large' });
    expect((await store.get<string>(key))?.value).toBe(sized(0));
  });

  it('a manual clock stepped back stays at its high-water mark', () => {
    const { clock, set } = manualClock(10);
    set(5);
    expect(clock.now()).toBe(10);
  });
});

// ─── Enforce-mode guard ─────────────────────────────────────────────────────────

describe('enforce-mode store guard', () => {
  const durable: StateStore = { ...createMemoryStateStore(), durability: 'durable', sharing: 'host' };
  const processShared: StateStore = { ...createMemoryStateStore(), durability: 'durable', sharing: 'process' };

  it('SS-7: enforce mode with a rulebook refuses the memory store; the test-only factory passes', () => {
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: RULEBOOK, store: createMemoryStateStore() })).toThrow(
      REFUSAL,
    );
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: RULEBOOK, store: undefined })).toThrow(REFUSAL);
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: RULEBOOK, store: processShared })).toThrow(REFUSAL);
    expect(() =>
      assertStoreAllowed({ mode: 'enforce', rulebook: RULEBOOK, store: createTestMemoryStateStore() }),
    ).not.toThrow();
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: RULEBOOK, store: durable })).not.toThrow();
    // No rulebook, or watch mode: nothing to guard.
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: undefined, store: createMemoryStateStore() })).not.toThrow();
    expect(() => assertStoreAllowed({ mode: 'watch', rulebook: RULEBOOK, store: createMemoryStateStore() })).not.toThrow();

    // assemble() runs the guard before anything else is built.
    const backend: ToolBackend = { call: async () => ({ content: [] }) };
    const input = {
      backend,
      toolDefinitions: [{ name: 'list_payments', description: 'List payments', inputSchema: { type: 'object' as const } }],
      serverInfo: { name: 'ss-7', version: '1.0.0' },
    };
    // Without an injected store, 19-07's journal requirement answers (FS-7).
    expect(() => assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK })).toThrow(JOURNAL_REFUSAL);
    expect(() =>
      assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK, store: createMemoryStateStore() }),
    ).toThrow(REFUSAL);
    const ok = assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK, store: createTestMemoryStateStore() });
    ok.handle.destroy();
    assemble({ allowAll: true }, input).handle.destroy();
  });

  it('SS-7 (D-18-52): enforce mode with a risk engine and no rulebook refuses the memory store at startup; the test-only factory passes; watch mode is unaffected', async () => {
    const engine: RiskEngine = {
      name: 'always-allow',
      version: '1',
      evaluateCall: (ctx) => ({
        outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash,
        engine: { name: 'always-allow', version: '1' }, scores: {}, rulesFired: [],
      }),
    };
    // The guard itself: a risk engine alone is enough to guard.
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: engine, store: undefined })).toThrow(REFUSAL);
    expect(() =>
      assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: engine, store: createMemoryStateStore() }),
    ).toThrow(REFUSAL);
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: engine, store: processShared })).toThrow(
      REFUSAL,
    );
    expect(() =>
      assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: engine, store: createTestMemoryStateStore() }),
    ).not.toThrow();
    expect(() => assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: engine, store: durable })).not.toThrow();
    expect(() =>
      assertStoreAllowed({ mode: 'watch', rulebook: undefined, riskEngine: engine, store: createMemoryStateStore() }),
    ).not.toThrow();
    expect(() =>
      assertStoreAllowed({ mode: 'enforce', rulebook: undefined, riskEngine: undefined, store: createMemoryStateStore() }),
    ).not.toThrow();

    // At startup, through assemble(): config.riskEngine alone, on the default or the memory store, is refused
    // before anything is built; a malformed engine is refused by the guard first (fail closed).
    const backend: ToolBackend = { call: async () => ({ content: [] }) };
    const input = {
      backend,
      toolDefinitions: [{ name: 'list_payments', description: 'List payments', inputSchema: { type: 'object' as const } }],
      serverInfo: { name: 'ss-7-engine', version: '1.0.0' },
    };
    expect(() => assemble({ allowAll: true, riskEngine: engine }, input)).toThrow(JOURNAL_REFUSAL);
    expect(() => assemble({ allowAll: true, riskEngine: engine }, { ...input, store: createMemoryStateStore() })).toThrow(REFUSAL);
    expect(() => assemble({ allowAll: true, riskEngine: null as unknown as RiskEngine }, input)).toThrow(JOURNAL_REFUSAL);
    const ok = assemble({ allowAll: true, riskEngine: engine }, { ...input, store: createTestMemoryStateStore() });
    expect(ok.riskEngine).toMatchObject({ name: 'always-allow', version: '1' }); // the frozen copy (21A-06)
    ok.handle.destroy();
    // Watch mode doesn't exist at startup yet: it is refused on its own, before the guard.
    expect(() => assemble({ allowAll: true, mode: 'watch', riskEngine: engine }, input)).toThrow(/watch-only mode is not available yet/);

    // Through the public entry point: the deployment the 18-21 review found starts no more.
    await expect(
      createMCPackServer({
        name: 'engine-only', version: '1.0.0', allowAll: true, riskEngine: engine,
        tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: () => 'pong' }],
      }),
    ).rejects.toThrow(JOURNAL_REFUSAL);
  });

  it('SS-8:the test-only factory is unreachable through the package exports map', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      name: string;
      exports: Record<string, unknown>;
    };
    // The conformance suite is the one other entry (20-05b, draft §3.1).
    expect(Object.keys(pkg.exports)).toEqual(['.', './conformance']);
    expect(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')).not.toMatch(/test-only/);

    // Resolve through Node's own package self-reference, from the package root.
    const probe = (specifier: string): string => {
      const code =
        `try { console.log('ok ' + import.meta.resolve(${JSON.stringify(specifier)})); }` +
        ` catch (error) { console.log('err ' + error.code); }`;
      return execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, encoding: 'utf8' }).trim();
    };
    expect(probe(pkg.name)).toMatch(/^ok file:.*\/dist\/index\.js$/);
    expect(probe(`${pkg.name}/state/test-only`)).toBe('err ERR_PACKAGE_PATH_NOT_EXPORTED');
    expect(probe(`${pkg.name}/dist/state/test-only.js`)).toBe('err ERR_PACKAGE_PATH_NOT_EXPORTED');
  });
});
