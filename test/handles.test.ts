import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { HandleStore, SESSION_HANDLE_PREFIX } from '../src/handles.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** A clock the test moves by hand. */
function manualClock(start = 0): { now: () => number; set: (t: number) => void; advance: (ms: number) => void } {
  let t = start;
  return {
    now: () => t,
    set: (value) => {
      t = value;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

const HANDLE_SHAPE = /^ses_[A-Za-z0-9_-]{32}$/;

const stores: Array<HandleStore<unknown>> = [];

function makeStore<T>(opts: Partial<ConstructorParameters<typeof HandleStore<T>>[0]> = {}): HandleStore<T> {
  const store = new HandleStore<T>({ prefix: SESSION_HANDLE_PREFIX, ...opts });
  stores.push(store as HandleStore<unknown>);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── IH-1 ───────────────────────────────────────────────────────────────────

describe('HandleStore: IH-1 handle entropy', () => {
  it('IH-1: 100,000 minted handles are unique, start with ses_, and carry 32 base64url characters (192 bits)', () => {
    const store = makeStore<number>({ maxPerOwner: 100_000 });
    const seen = new Set<string>();
    for (let i = 0; i < 100_000; i++) {
      const handle = store.mint(`owner-${i % 7}`, i);
      expect(HANDLE_SHAPE.test(handle)).toBe(true);
      seen.add(handle);
    }
    expect(seen.size).toBe(100_000);
    expect(SESSION_HANDLE_PREFIX).toBe('ses_');
  });

  it('IH-1: every one of the 32 random positions uses the whole base64url alphabet (no fixed or low-entropy positions)', () => {
    const store = makeStore<number>({ maxPerOwner: 20_000 });
    const perPosition = Array.from({ length: 32 }, () => new Set<string>());
    for (let i = 0; i < 20_000; i++) {
      const random = store.mint('owner', i).slice(SESSION_HANDLE_PREFIX.length);
      for (let p = 0; p < 32; p++) perPosition[p]!.add(random[p]!);
    }
    for (const symbols of perPosition) expect(symbols.size).toBe(64);
  });

  it('IH-1: the store draws from node:crypto randomBytes(24), never Math.random', () => {
    const source = readFileSync(new URL('../src/handles.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('Math.random');
    expect(source).toMatch(/import \{ randomBytes \} from 'node:crypto';/);
    expect(source).toContain('randomBytes(24)');
  });
});

// ─── IH-2 ───────────────────────────────────────────────────────────────────

describe('HandleStore: IH-2 another principal\'s handle is answered like an unknown one', () => {
  it('IH-2: get(handle, ownerB) for ownerA\'s handle returns undefined, exactly like an unknown handle or a non-string', () => {
    const store = makeStore<{ tag: string }>();
    const value = { tag: 'a' };
    const handle = store.mint('ownerA', value);

    expect(store.get(handle, 'ownerA')).toBe(value);

    const foreign = store.get(handle, 'ownerB');
    const unknown = store.get('ses_unknownunknownunknownunknownunkn', 'ownerB');
    const answers = [foreign, unknown, store.get(42, 'ownerB'), store.get(undefined, 'ownerB'),
      store.get(null, 'ownerB'), store.get({ handle }, 'ownerB'), store.get([handle], 'ownerB'), store.get('', 'ownerB')];
    for (const answer of answers) expect(answer).toBeUndefined();
  });

  it('IH-2: a foreign lookup does not refresh the owner\'s TTL', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('ownerA', 'v');

    clock.set(900);
    expect(store.get(handle, 'ownerB')).toBeUndefined();

    // 1,001 ms after ownerA's last use; a refresh at 900 would have kept it alive.
    clock.set(1001);
    expect(store.get(handle, 'ownerA')).toBeUndefined();
  });

  it('IH-2: a foreign lookup leaves the owner\'s record and its recency untouched', () => {
    const clock = manualClock();
    const store = makeStore<number>({ ttlMs: 1000, maxPerOwner: 2, now: clock.now });
    const first = store.mint('ownerA', 1);
    clock.advance(1);
    const second = store.mint('ownerA', 2);

    // A foreign lookup of the least recently used handle must not move it to the front.
    clock.advance(1);
    expect(store.get(first, 'ownerB')).toBeUndefined();
    expect(store.size).toBe(2);

    clock.advance(1);
    store.mint('ownerA', 3);
    expect(store.get(first, 'ownerA')).toBeUndefined();
    expect(store.get(second, 'ownerA')).toBe(2);
  });

  it('IH-2: a foreign lookup of an expired handle answers the same and does not delete it', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('ownerA', 'v');

    clock.set(5000);
    expect(store.get(handle, 'ownerB')).toBeUndefined();

    // Rewinding the injected clock shows the record is still stored, so the
    // foreign lookup changed nothing.
    clock.set(10);
    expect(store.get(handle, 'ownerA')).toBe('v');
  });

  it('IH-2: Object.prototype names as handles or owners are ordinary strings', () => {
    const store = makeStore<string>();
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(store.get(name, name)).toBeUndefined();
      expect(store.get(name, 'ownerA')).toBeUndefined();
      const handle = store.mint(name, `value-${name}`);
      expect(store.get(handle, name)).toBe(`value-${name}`);
      expect(store.get(handle, 'ownerA')).toBeUndefined();
    }
    store.delete('__proto__');
    store.delete('constructor');
    expect(store.size).toBe(5);
  });
});

// ─── IH-6 ───────────────────────────────────────────────────────────────────

describe('HandleStore: IH-6 sliding TTL, sweep, per-owner cap, pinned handles', () => {
  it('IH-6: a handle used within the TTL stays alive (sliding), and expires after a full TTL of inactivity', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('owner', 'v');

    clock.set(800);
    expect(store.get(handle, 'owner')).toBe('v');
    clock.set(1600); // 1,600 ms after minting, 800 ms after last use
    expect(store.get(handle, 'owner')).toBe('v');
    clock.set(2600); // exactly one TTL after last use: still alive
    expect(store.get(handle, 'owner')).toBe('v');
    clock.set(3601); // one TTL and 1 ms after last use: expired
    expect(store.get(handle, 'owner')).toBeUndefined();
  });

  it('IH-6: the default TTL is 2 hours', () => {
    const clock = manualClock();
    const store = makeStore<string>({ now: clock.now });
    const handle = store.mint('owner', 'v');
    clock.set(7_200_000);
    expect(store.get(handle, 'owner')).toBe('v');
    clock.set(14_400_001);
    expect(store.get(handle, 'owner')).toBeUndefined();
  });

  it('IH-6: an expired handle is deleted on its owner\'s lookup, and stays gone', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('owner', 'v');
    clock.set(1001);
    expect(store.get(handle, 'owner')).toBeUndefined();
    clock.set(0);
    expect(store.get(handle, 'owner')).toBeUndefined();
  });

  it('IH-6: the periodic sweep removes expired records and keeps live ones', () => {
    vi.useFakeTimers();
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, sweepIntervalMs: 60_000, now: clock.now });
    const stale = store.mint('owner', 'stale');
    clock.set(900);
    const fresh = store.mint('owner', 'fresh');

    clock.set(1500); // stale expired (1,500 ms idle), fresh alive (600 ms idle)
    vi.advanceTimersByTime(60_000);

    // Rewind the injected clock: a record the sweep left in place would be
    // live again, so only a deleted record answers undefined here.
    clock.set(950);
    expect(store.get(stale, 'owner')).toBeUndefined();
    expect(store.get(fresh, 'owner')).toBe('fresh');
  });

  it('IH-6: the default sweep runs every 15 minutes', () => {
    vi.useFakeTimers();
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('owner', 'v');
    clock.set(5000);
    vi.advanceTimersByTime(899_999);
    clock.set(0);
    expect(store.get(handle, 'owner')).toBe('v');
    clock.set(5000);
    vi.advanceTimersByTime(1);
    clock.set(0);
    expect(store.get(handle, 'owner')).toBeUndefined();
  });

  it('IH-6: minting the 65th handle for one owner evicts that owner\'s least recently used handle', () => {
    const clock = manualClock();
    const store = makeStore<number>({ now: clock.now });
    const other = store.mint('ownerB', -1);
    const handles: string[] = [];
    for (let i = 0; i < 64; i++) {
      handles.push(store.mint('ownerA', i));
      clock.advance(1);
    }
    expect(store.size).toBe(65);

    // Use handle 0, so handle 1 becomes the least recently used.
    expect(store.get(handles[0], 'ownerA')).toBe(0);
    const extra = store.mint('ownerA', 64);

    expect(store.get(handles[1], 'ownerA')).toBeUndefined();
    expect(store.get(handles[0], 'ownerA')).toBe(0);
    for (let i = 2; i < 64; i++) expect(store.get(handles[i], 'ownerA')).toBe(i);
    expect(store.get(extra, 'ownerA')).toBe(64);
    expect(store.get(other, 'ownerB')).toBe(-1);
    expect(store.size).toBe(65);
  });

  it('IH-6: the per-owner cap is configurable and applies to each owner separately', () => {
    const store = makeStore<number>({ maxPerOwner: 2 });
    const a1 = store.mint('ownerA', 1);
    const a2 = store.mint('ownerA', 2);
    const b1 = store.mint('ownerB', 1);
    const b2 = store.mint('ownerB', 2);
    const a3 = store.mint('ownerA', 3);
    expect(store.get(a1, 'ownerA')).toBeUndefined();
    expect(store.get(a2, 'ownerA')).toBe(2);
    expect(store.get(a3, 'ownerA')).toBe(3);
    expect(store.get(b1, 'ownerB')).toBe(1);
    expect(store.get(b2, 'ownerB')).toBe(2);
    expect(store.size).toBe(4);
  });

  it('IH-6: minting past the global cap evicts the least recently used unpinned handle of any owner', () => {
    const clock = manualClock();
    const store = makeStore<string>({ maxTotal: 3, now: clock.now });
    const a1 = store.mint('ownerA', 'a1');
    clock.advance(1);
    const b1 = store.mint('ownerB', 'b1');
    clock.advance(1);
    const c1 = store.mint('ownerC', 'c1');
    clock.advance(1);

    // ownerA uses a1, so ownerB's b1 becomes the least recently used overall.
    expect(store.get(a1, 'ownerA')).toBe('a1');
    const d1 = store.mint('ownerD', 'd1');

    expect(store.get(b1, 'ownerB')).toBeUndefined();
    expect(store.get(a1, 'ownerA')).toBe('a1');
    expect(store.get(c1, 'ownerC')).toBe('c1');
    expect(store.get(d1, 'ownerD')).toBe('d1');
    expect(store.size).toBe(3);

    // The evicted owner can mint again; that evicts the next least recently used (a1 was used before c1 and d1).
    const b2 = store.mint('ownerB', 'b2');
    expect(store.get(a1, 'ownerA')).toBeUndefined();
    expect(store.get(b2, 'ownerB')).toBe('b2');
    expect(store.size).toBe(3);
  });

  it('IH-6: the default global cap is 100,000 unpinned handles', () => {
    const store = makeStore<number>();
    const oldest = store.mint('owner-0', 0);
    const next = store.mint('owner-1', 1);
    for (let i = 2; i < 100_000; i++) store.mint(`owner-${i % 2000}`, i);
    expect(store.size).toBe(100_000);

    const extra = store.mint('owner-x', -1);
    expect(store.size).toBe(100_000);
    expect(store.get(oldest, 'owner-0')).toBeUndefined();
    expect(store.get(next, 'owner-1')).toBe(1);
    expect(store.get(extra, 'owner-x')).toBe(-1);
  });

  it('IH-6: pinned handles neither count toward the global cap nor get evicted by it', () => {
    const store = makeStore<string>({ maxTotal: 2 });
    const pinnedA = store.mint('ownerA', 'pA', { pinned: true });
    const pinnedB = store.mint('ownerB', 'pB', { pinned: true });
    const u1 = store.mint('ownerA', 'u1');
    const u2 = store.mint('ownerB', 'u2');
    expect(store.size).toBe(4);

    const u3 = store.mint('ownerC', 'u3');
    expect(store.get(u1, 'ownerA')).toBeUndefined();
    expect(store.get(u2, 'ownerB')).toBe('u2');
    expect(store.get(u3, 'ownerC')).toBe('u3');
    expect(store.get(pinnedA, 'ownerA')).toBe('pA');
    expect(store.get(pinnedB, 'ownerB')).toBe('pB');
    expect(store.size).toBe(4);
  });

  it('IH-6: a foreign or unknown lookup does not change which handle the global cap evicts next', () => {
    const clock = manualClock();
    const store = makeStore<string>({ maxTotal: 2, now: clock.now });
    const a1 = store.mint('ownerA', 'a1');
    clock.advance(1);
    const b1 = store.mint('ownerB', 'b1');
    clock.advance(1);

    // ownerB looks up ownerA's handle; a1 must stay the least recently used.
    expect(store.get(a1, 'ownerB')).toBeUndefined();
    expect(store.get('ses_unknown', 'ownerA')).toBeUndefined();
    store.mint('ownerC', 'c1');

    expect(store.get(a1, 'ownerA')).toBeUndefined();
    expect(store.get(b1, 'ownerB')).toBe('b1');
  });

  it('IH-6: an eviction by the owner cap frees a global slot, so the global cap evicts nobody else', () => {
    const store = makeStore<string>({ maxPerOwner: 1, maxTotal: 2 });
    const a1 = store.mint('ownerA', 'a1');
    const b1 = store.mint('ownerB', 'b1');
    const a2 = store.mint('ownerA', 'a2');
    expect(store.get(a1, 'ownerA')).toBeUndefined();
    expect(store.get(a2, 'ownerA')).toBe('a2');
    expect(store.get(b1, 'ownerB')).toBe('b1');
    expect(store.size).toBe(2);
  });

  it('IH-6: the global eviction order survives deletes at its oldest, middle and newest handles', () => {
    const store = makeStore<string>({ maxTotal: 3 });
    const live = (handle: string, owner: string) => store.get(handle, owner) !== undefined;
    const a = store.mint('A', 'a');
    const b = store.mint('B', 'b');
    const c = store.mint('C', 'c');
    store.delete(b); // middle: order a, c
    const d = store.mint('D', 'd'); // a, c, d
    const e = store.mint('E', 'e'); // evicts a: c, d, e
    store.delete(e); // newest: c, d
    expect(live(c, 'C')).toBe(true); // c becomes newest: d, c
    const f = store.mint('F', 'f'); // d, c, f
    const g = store.mint('G', 'g'); // evicts d: c, f, g
    store.delete(c); // oldest: f, g
    const h = store.mint('H', 'h'); // f, g, h
    const i = store.mint('I', 'i'); // evicts f: g, h, i

    expect([a, b, c, d, e, f].map((handle, n) => live(handle, 'ABCDEF'[n]!))).toEqual([false, false, false, false, false, false]);
    expect([live(g, 'G'), live(h, 'H'), live(i, 'I')]).toEqual([true, true, true]);
    expect(store.size).toBe(3);
  });

  it('IH-6: a deleted handle frees its global slot', () => {
    const store = makeStore<string>({ maxTotal: 2 });
    const a1 = store.mint('ownerA', 'a1');
    const b1 = store.mint('ownerB', 'b1');
    store.delete(b1);
    const c1 = store.mint('ownerC', 'c1');
    expect(store.get(a1, 'ownerA')).toBe('a1');
    expect(store.get(c1, 'ownerC')).toBe('c1');
  });

  it('IH-6: size counts live records only', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    expect(store.size).toBe(0);
    store.mint('ownerA', 'a');
    clock.set(500);
    store.mint('ownerB', 'b');
    store.mint('ownerB', 'c', { pinned: true });
    expect(store.size).toBe(3);
    clock.set(1001); // the first record is expired but not yet swept
    expect(store.size).toBe(2);
    clock.set(1501);
    expect(store.size).toBe(1);
  });

  it('IH-6: delete removes a handle; deleting an unknown handle is a no-op', () => {
    const store = makeStore<string>();
    const handle = store.mint('owner', 'v');
    store.delete('ses_unknown');
    expect(store.get(handle, 'owner')).toBe('v');
    store.delete(handle);
    expect(store.get(handle, 'owner')).toBeUndefined();
    expect(store.size).toBe(0);
    store.delete(handle);
    expect(store.size).toBe(0);
  });

  it('IH-6: a deleted handle frees its owner\'s slot', () => {
    const store = makeStore<number>({ maxPerOwner: 2 });
    const a1 = store.mint('ownerA', 1);
    const a2 = store.mint('ownerA', 2);
    store.delete(a2);
    const a3 = store.mint('ownerA', 3);
    expect(store.get(a1, 'ownerA')).toBe(1);
    expect(store.get(a3, 'ownerA')).toBe(3);
  });

  it('IH-6: destroy() clears the timer and every record', () => {
    vi.useFakeTimers();
    const store = makeStore<string>();
    expect(vi.getTimerCount()).toBe(1);
    const handle = store.mint('owner', 'v');
    const pinned = store.mint('owner', 'p', { pinned: true });
    store.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.size).toBe(0);
    expect(store.get(handle, 'owner')).toBeUndefined();
    expect(store.get(pinned, 'owner')).toBeUndefined();
  });

  it('IH-6: the sweep timer is unref\'d so it never keeps the process alive', () => {
    const realSetInterval = globalThis.setInterval;
    const unref = vi.fn();
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
      const timer = realSetInterval(...args);
      const realUnref = timer.unref.bind(timer);
      timer.unref = () => {
        unref();
        return realUnref();
      };
      return timer;
    }) as typeof setInterval);
    makeStore<string>();
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('IH-6: a pinned handle survives idle periods longer than the TTL, the sweep and the per-owner cap', () => {
    vi.useFakeTimers();
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, maxPerOwner: 2, sweepIntervalMs: 60_000, now: clock.now });
    const pinned = store.mint('owner', 'implicit', { pinned: true });

    clock.set(50_000);
    vi.advanceTimersByTime(60_000);
    expect(store.get(pinned, 'owner')).toBe('implicit');

    for (let i = 0; i < 5; i++) store.mint('owner', `extra-${i}`);
    expect(store.get(pinned, 'owner')).toBe('implicit');
    expect(store.size).toBe(3); // the pinned handle plus the cap of 2

    clock.set(500_000);
    vi.advanceTimersByTime(60_000);
    expect(store.get(pinned, 'owner')).toBe('implicit');
    expect(store.size).toBe(1);
  });

  it('IH-6: a pinned handle still refuses a foreign owner, and is gone after delete', () => {
    const store = makeStore<string>();
    const pinned = store.mint('owner', 'implicit', { pinned: true });
    expect(store.get(pinned, 'other')).toBeUndefined();
    expect(store.get(pinned, 'owner')).toBe('implicit');
    store.delete(pinned);
    expect(store.get(pinned, 'owner')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('IH-6: pinned: false behaves like an ordinary handle', () => {
    const clock = manualClock();
    const store = makeStore<string>({ ttlMs: 1000, now: clock.now });
    const handle = store.mint('owner', 'v', { pinned: false });
    clock.set(1001);
    expect(store.get(handle, 'owner')).toBeUndefined();
  });
});

// ─── Construction and mint refusals ─────────────────────────────────────────

describe('HandleStore: setup refusals (fail closed)', () => {
  it.each([
    ['empty', ''],
    ['no underscore', 'ses'],
    ['upper case', 'SES_'],
    ['too short', 'se_'],
    ['too long', 'sessi_'],
    ['digit', 'se1_'],
    ['two underscores', 'ses__'],
    ['not a string', 42],
  ])('a prefix that is %s is refused', (_label, prefix) => {
    expect(() => new HandleStore({ prefix: prefix as string })).toThrow(
      'MCPack: handle prefix must be 3 or 4 lower-case letters followed by "_"',
    );
  });

  it.each(['ses_', 'pln_', 'hold_'])('the prefix %s is accepted, and handles carry it', (prefix) => {
    const store = makeStore<number>({ prefix });
    expect(store.mint('owner', 1).startsWith(prefix)).toBe(true);
  });

  it.each([0, -1, NaN, Infinity, '1000', null])('ttlMs %s is refused', (ttlMs) => {
    expect(() => new HandleStore({ prefix: 'ses_', ttlMs: ttlMs as number })).toThrow(
      'MCPack: config.session.ttl must be a positive finite number of milliseconds',
    );
  });

  it.each([0, -1, 1.5, NaN, Infinity, '64'])('maxPerOwner %s is refused', (maxPerOwner) => {
    expect(() => new HandleStore({ prefix: 'ses_', maxPerOwner: maxPerOwner as number })).toThrow(
      'MCPack: handle maxPerOwner must be a positive integer',
    );
  });

  it.each([0, -1, 1.5, NaN, Infinity, '100000'])('maxTotal %s is refused', (maxTotal) => {
    expect(() => new HandleStore({ prefix: 'ses_', maxTotal: maxTotal as number })).toThrow(
      'MCPack: handle maxTotal must be a positive integer',
    );
  });

  it.each([0, -1, 1.5, NaN, 2 ** 31, '900000'])('sweepIntervalMs %s is refused', (sweepIntervalMs) => {
    expect(() => new HandleStore({ prefix: 'ses_', sweepIntervalMs: sweepIntervalMs as number })).toThrow(
      'MCPack: handle sweepIntervalMs must be a positive integer of at most 2147483647',
    );
  });

  it('a now option that is not a function is refused', () => {
    expect(() => new HandleStore({ prefix: 'ses_', now: 5 as unknown as () => number })).toThrow(
      'MCPack: handle now must be a function',
    );
  });

  it('a refused setup starts no timer', () => {
    vi.useFakeTimers();
    expect(() => new HandleStore({ prefix: 'bad' })).toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([['empty', ''], ['a number', 7], ['undefined', undefined]])(
    'minting for an owner that is %s is refused',
    (_label, owner) => {
      const store = makeStore<number>();
      expect(() => store.mint(owner as string, 1)).toThrow('MCPack: handle owner must be a non-empty string');
      expect(store.size).toBe(0);
    },
  );

  it('get with an empty owner never matches', () => {
    const store = makeStore<number>();
    store.mint('owner', 1);
    expect(store.get('', '')).toBeUndefined();
  });
});
