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
