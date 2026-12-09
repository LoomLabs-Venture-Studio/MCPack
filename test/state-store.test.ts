import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { ToolBackend } from '../src/backend.js';
import { assemble } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { withRecords } from '../src/state/records.js';
import { HASH_ALGS } from '../src/state/store.js';
import type { StateStore } from '../src/state/store.js';
import { assertStoreAllowed, createTestMemoryStateStore } from '../src/state/test-only.js';
import { manualClock, runStoreContract, sampleEvent, sampleEvidence } from './support/store-contract.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REFUSAL = 'MCPack: the in-memory state store is for tests only; enforce mode needs the durable journal (Phase 19).';
/** A minimal rulebook stub; the rulebook types arrive in 18-06. */
const RULEBOOK = { version: 1, tools: {} };

runStoreContract('memory', ({ clock }) => createMemoryStateStore({ clock }));
runStoreContract('memory (test-only factory)', ({ clock }) => createTestMemoryStateStore({ clock }));

describe('gate clock', () => {
  it('SS-3: the gate clock never goes backwards', () => {
    let wall = 1_000;
    let mono = 0;
    const clock = createGateClock({ wall: () => wall, monotonic: () => mono });
    expect(clock.now()).toBe(1_000);
    wall = 2_000;
    expect(clock.now()).toBe(2_000);
    // A backward step of the system clock: time holds, then moves on monotonically.
    wall = 500;
    expect(clock.now()).toBe(2_000);
    mono = 3_000;
    // The floor (1,000 at start) plus 3,000 ms of monotonic time.
    expect(clock.now()).toBe(4_000);
    // A record timestamp from the future raises the floor; an older one or NaN does not.
    clock.observe(10_000);
    expect(clock.now()).toBe(10_000);
    clock.observe(5_000);
    clock.observe(Number.NaN);
    expect(clock.now()).toBe(10_000);
    mono = 3_050;
    expect(clock.now()).toBe(10_050);

    const real = createGateClock();
    const a = real.now();
    expect(real.now()).toBeGreaterThanOrEqual(a);
  });

  it('18-20 finding 1: a fractional monotonic clock gives whole milliseconds, never decreasing and never below the system clock', () => {
    let wall = 1_000;
    let mono = 0.3;
    const clock = createGateClock({ wall: () => wall, monotonic: () => mono });
    // [system clock, monotonic clock] per reading; the floor is 1,000 at monotonic 0.3.
    const steps: ReadonlyArray<readonly [number, number]> = [
      [1_000, 0.3],
      [1_000, 1.7],
      [1_000, 2.9999],
      [1_000, 4.25],
      // The system clock moves ahead, the monotonic term overtakes it, then the system clock steps back.
      [1_010, 5.5],
      [1_010, 11.9],
      [1_002, 12.4],
      [1_002, 12.6],
      [1_002, 1_000.5],
    ];
    const readings: number[] = [];
    for (const [w, m] of steps) {
      wall = w;
      mono = m;
      const t = clock.now();
      expect(Number.isSafeInteger(t)).toBe(true);
      expect(t).toBeGreaterThanOrEqual(wall);
      if (readings.length > 0) expect(t).toBeGreaterThanOrEqual(readings.at(-1)!);
      readings.push(t);
    }
    // Floored, not rounded: monotonic 2.9999 (2.6999 elapsed) reads 1,002.
    expect(readings).toEqual([1_000, 1_001, 1_002, 1_003, 1_010, 1_011, 1_012, 1_012, 2_000]);
  });

  it('18-20 finding 1: observe rounds a fractional record timestamp up, so the gate time after it is a whole millisecond at or above it', () => {
    let mono = 0.5;
    const clock = createGateClock({ wall: () => 1_000, monotonic: () => mono });
    clock.observe(5_000.2);
    expect(clock.now()).toBe(5_001);
    mono = 2.25;
    expect(clock.now()).toBe(5_002);
    // At or below the gate's time: nothing changes.
    clock.observe(5_001.9);
    expect(clock.now()).toBe(5_002);
    // Just above it: up to the next whole millisecond.
    clock.observe(5_002.0001);
    expect(clock.now()).toBe(5_003);
  });

  it('18-20 finding 1: the default clock running ahead of the system clock (the board run) reads whole milliseconds', () => {
    // A record timestamp 60 s ahead puts the gate's time ahead of Date.now, so every
    // reading comes from the floor plus performance.now elapsed time.
    const real = createGateClock();
    const ahead = Date.now() + 60_000;
    real.observe(ahead);
    let previous = ahead;
    for (let i = 0; i < 1_000; i++) {
      const t = real.now();
      expect(Number.isSafeInteger(t)).toBe(true);
      expect(t).toBeGreaterThanOrEqual(previous);
      previous = t;
    }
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

  it('a manual clock stays put without monotonic time', () => {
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
    expect(() => assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK })).toThrow(REFUSAL);
    expect(() =>
      assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK, store: createMemoryStateStore() }),
    ).toThrow(REFUSAL);
    const ok = assemble({ allowAll: true }, { ...input, rulebook: RULEBOOK, store: createTestMemoryStateStore() });
    ok.handle.destroy();
    assemble({ allowAll: true }, input).handle.destroy();
  });

  it('SS-8: the test-only factory is unreachable through the package exports map', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      name: string;
      exports: Record<string, unknown>;
    };
    expect(Object.keys(pkg.exports)).toEqual(['.']);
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
