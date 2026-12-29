/**
 * The StateStore contract suite (ADR-004 `StateStore`, ADR-001 §4.1–4.4,
 * §4.6). Every store runs it: the in-memory store now, Phase 19's file store
 * next. `makeStore` gets the gate clock the store must check `notAfter`
 * against.
 */
import { describe, it, expect } from 'vitest';
import { PERSISTED_LIMITS } from '../../src/contracts.js';
import { createGateClock } from '../../src/state/memory-store.js';
import type { GateClock } from '../../src/state/memory-store.js';
import { buildCallerEvidence, buildHoldEvent, evidenceKey, outboxKey, withRecords } from '../../src/state/records.js';
import type { StateStore } from '../../src/state/store.js';

export type MakeStore = (ctx: { readonly clock: GateClock }) => StateStore | Promise<StateStore>;

/** A clock the test moves by hand. */
export function manualClock(start = 1_000_000): { clock: GateClock; set(ms: number): void } {
  let wall = start;
  return { clock: createGateClock({ wall: () => wall }), set: (ms) => (wall = ms) };
}

export function sampleEvidence(decisionId: string) {
  return buildCallerEvidence({
    ts: 1_000_000,
    phase: 'approval',
    decisionId,
    principalKey: `hmac-sha384:k1:${'a'.repeat(96)}`,
    role: 'support-agent',
    tool: 'refund_payment',
    argHash: null,
    outcome: 'allow',
    rulesFired: [],
    planId: null,
    holdId: 'hold_1',
    policyHash: `sha384:${'b'.repeat(96)}`,
    facts: null,
  });
}

export function sampleEvent(eventId: string) {
  return buildHoldEvent({
    eventId,
    type: 'hold.decided',
    holdId: 'hold_1',
    kind: 'call',
    status: 'approved',
    approverRole: 'finance',
    at: 1_000_000,
  });
}

export function runStoreContract(name: string, makeStore: MakeStore): void {
  describe(`StateStore contract: ${name}`, () => {
    const fresh = async () => {
      const manual = manualClock();
      const store = await makeStore({ clock: manual.clock });
      await store.open();
      return { store, ...manual };
    };

    it('SS-1: a commit whose expected version is stale conflicts and changes nothing', async () => {
      const { store } = await fresh();
      expect(await store.commit({ expect: { a: 0 }, put: { a: 1 } })).toEqual({ ok: true });
      const first = await store.get<number>('a');
      expect(first?.value).toBe(1);
      // expect 0 on an existing key conflicts.
      const again = await store.commit({ expect: { a: 0 }, put: { a: 2, b: 1 } });
      expect(again.ok).toBe(false);
      expect(await store.get('b')).toBeUndefined();
      // The current version commits; the old one now conflicts.
      expect(await store.commit({ expect: { a: first!.version }, put: { a: 2 } })).toEqual({ ok: true });
      expect((await store.commit({ expect: { a: first!.version }, put: { a: 3 } })).ok).toBe(false);
      expect((await store.get<number>('a', { fresh: true }))?.value).toBe(2);
      // Delete, then recreate: the version never repeats.
      const second = await store.get<number>('a');
      expect(await store.commit({ expect: { a: second!.version }, put: { a: null } })).toEqual({ ok: true });
      expect(await store.get('a')).toBeUndefined();
      expect(await store.commit({ expect: { a: 0 }, put: { a: 9 } })).toEqual({ ok: true });
      expect((await store.get('a'))!.version).toBeGreaterThan(second!.version);
    });

    it('SS-2: notAfter refuses a commit at or past it, by the gate clock', async () => {
      const { store, set } = await fresh();
      expect(await store.commit({ put: { k: 1 }, notAfter: 1_000_001 })).toEqual({ ok: true });
      set(1_000_001);
      expect(await store.commit({ put: { k: 2 }, notAfter: 1_000_001 })).toEqual({ ok: false, conflict: 'notAfter' });
      // The wall clock stepping back does not un-expire it.
      set(500);
      expect(await store.commit({ put: { k: 3 }, notAfter: 1_000_001 })).toEqual({ ok: false, conflict: 'notAfter' });
      expect((await store.get<number>('k'))?.value).toBe(1);
    });

    it('SS-4: evidence and outbox entries commit with the state change, both or neither', async () => {
      const { store } = await fresh();
      const evidence = sampleEvidence('dec_1');
      const event = sampleEvent('evt_1');
      await store.commit({ expect: { 'hold/1': 0 }, put: { 'hold/1': { status: 'pending' } } });
      const held = await store.get('hold/1');

      // A stale expect on the state change: no evidence, no event.
      const stale = withRecords(
        { expect: { 'hold/1': held!.version + 1 }, put: { 'hold/1': { status: 'approved' } } },
        { evidence: [evidence], events: [event] },
      );
      expect((await store.commit(stale)).ok).toBe(false);
      expect(await store.get(evidenceKey(evidence))).toBeUndefined();
      expect(await store.get(outboxKey(event))).toBeUndefined();

      // An oversized evidence record refuses the state change too.
      const big = buildCallerEvidence({ ...evidence, decisionId: 'dec_big', args: 'x'.repeat(PERSISTED_LIMITS.recordBytes) });
      const tooBig = withRecords(
        { expect: { 'hold/1': held!.version }, put: { 'hold/1': { status: 'approved' } } },
        { evidence: [big] },
      );
      expect(await store.commit(tooBig)).toEqual({ ok: false, conflict: 'record_too_large' });
      expect((await store.get<{ status: string }>('hold/1'))?.value.status).toBe('pending');

      // The good batch: all three land.
      const good = withRecords(
        { expect: { 'hold/1': held!.version }, put: { 'hold/1': { status: 'approved' } }, notAfter: 2_000_000 },
        { evidence: [evidence], events: [event] },
      );
      expect(await store.commit(good)).toEqual({ ok: true });
      expect((await store.get<{ status: string }>('hold/1'))?.value.status).toBe('approved');
      expect((await store.get(evidenceKey(evidence)))?.value).toEqual(evidence);
      expect((await store.get(outboxKey(event)))?.value).toEqual(event);

      // Records are never overwritten.
      expect((await store.commit(withRecords({ put: {} }, { evidence: [evidence] }))).ok).toBe(false);

      const scanned: string[] = [];
      for await (const [key] of store.scan('evidence/')) scanned.push(key);
      expect(scanned).toEqual([evidenceKey(evidence)]);
    });

    it('SS-5: 100 concurrent CAS increments: exactly the successful ones count', async () => {
      const { store } = await fresh();
      await store.commit({ expect: { n: 0 }, put: { n: 0 } });
      const once = async (): Promise<boolean> => {
        const cur = await store.get<number>('n');
        return (await store.commit({ expect: { n: cur!.version }, put: { n: cur!.value + 1 } })).ok;
      };
      const results = await Promise.all(Array.from({ length: 100 }, once));
      const won = results.filter(Boolean).length;
      expect(won).toBeGreaterThanOrEqual(1);
      expect((await store.get<number>('n'))?.value).toBe(won);

      // With retries, all 100 land exactly once.
      await store.commit({ put: { m: 0 } });
      const retry = async (): Promise<void> => {
        for (;;) {
          const cur = await store.get<number>('m', { fresh: true });
          if ((await store.commit({ expect: { m: cur!.version }, put: { m: cur!.value + 1 } })).ok) return;
        }
      };
      await Promise.all(Array.from({ length: 100 }, retry));
      expect((await store.get<number>('m'))?.value).toBe(100);
    });

    it('SS-6: a record over 16 KiB is refused, and so is the whole batch', async () => {
      const { store } = await fresh();
      const fits = 'x'.repeat(PERSISTED_LIMITS.recordBytes - 64);
      expect(await store.commit({ put: { ok: fits } })).toEqual({ ok: true });
      const over = 'x'.repeat(PERSISTED_LIMITS.recordBytes);
      expect(await store.commit({ put: { small: 1, big: over } })).toEqual({ ok: false, conflict: 'record_too_large' });
      expect(await store.get('small')).toBeUndefined();
      // A value with no JSON form is refused, not stored as nothing.
      expect((await store.commit({ put: { u: undefined } })).ok).toBe(false);
      expect((await store.commit({ put: { b: 1n } })).ok).toBe(false);
    });

    it('getMany: every key at one instant, in the order given, with the version `expect` takes', async () => {
      const { store } = await fresh();
      await store.commit({ put: { a: { n: 1 }, b: { n: 2 } } });
      const [b, none, a, again] = await store.getMany(['b', 'none', 'a', 'b'], { fresh: true });
      expect([b, none, a].map((read) => read!.value)).toEqual([{ n: 2 }, undefined, { n: 1 }]);
      expect([b, none, a].map((read) => read!.queued)).toEqual([false, false, false]);
      expect(again).toEqual(b);
      expect([none!.version, a!.version]).toEqual([0, (await store.get('a'))!.version]);
      expect(Object.isFrozen(a!.value)).toBe(true);
      expect(await store.getMany(['a'])).toEqual([a]);
      expect(await store.getMany([])).toEqual([]);
      // A batch that moves a value from one key to another is seen whole or not at all. It is queued as soon as the
      // store gives way after its `nth` look at the first key; which look is the read is the store's own affair. The
      // memory store applies a batch one microtask after the call, the file store queues it within the call.
      const soon = store.durability === 'memory' ? (run: () => void) => run() : queueMicrotask;
      for (let nth = 1; nth <= 4; nth += 1) {
        const [from, to] = [`from-${nth}`, `to-${nth}`];
        await store.commit({ put: { [from]: nth } });
        const { version } = (await store.get(from))!;
        const keys = [from, to];
        let looks = 0;
        Object.defineProperty(keys, 0, {
          get() {
            if ((looks += 1) === nth) soon(() => void store.commit({ expect: { [from]: version, [to]: 0 }, put: { [from]: null, [to]: nth } }));
            return from;
          },
        });
        const both = await store.getMany(keys, { fresh: true });
        expect(both.filter((read) => read.version !== 0).map((read) => read.value)).toEqual([nth]);
      }
      for (const special of ['evidence/x', 'outbox/x']) await expect(store.getMany(['a', special])).rejects.toThrow('MCPack: internal: getMany reads state keys only.');
      await store.close();
      await expect(store.getMany(['a'])).rejects.toThrow(/closed/);
    });

    it('returns frozen copies and closes', async () => {
      const { store } = await fresh();
      const value = { nested: { n: 1 } };
      await store.commit({ put: { v: value } });
      value.nested.n = 2;
      const read = await store.get<{ nested: { n: number } }>('v');
      expect(read?.value.nested.n).toBe(1);
      expect(Object.isFrozen(read?.value.nested)).toBe(true);
      expect(await store.commit({ put: { v: null } }, { durable: false })).toEqual({ ok: true });
      await store.close();
      await expect(store.get('v')).rejects.toThrow(/closed/);
      await expect(store.commit({ put: {} })).rejects.toThrow(/closed/);
    });
  });
}
