import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { validateRing, type LoadedKeyRing } from '../src/keys/provider.js';
import {
  seal,
  open,
  sealAd,
  sealCounterKey,
  SealCounter,
  SealOpenError,
  SealLimitError,
  SealBlock,
  memorySealCounterStore,
  NONCE_BYTES,
  type SealCounterStore,
} from '../src/crypto/seal.js';
import { keyedDigest, verifyKeyedDigest, saltedDigest, SALT_BYTES } from '../src/crypto/digest.js';
import { encodeRequestState, decodeRequestState, REQUEST_STATE_TTL_MS } from '../src/crypto/request-state.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';

const k = (id: string) => ({ id, key: randomBytes(32) });
function ring(active = k('k1'), retired: { id: string; key: Uint8Array }[] = []): LoadedKeyRing {
  return validateRing({ active, retired }, 'request', 'test');
}
const bytes = (s: string) => Buffer.from(s, 'utf8');
const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');
async function block(r: LoadedKeyRing, n = 64) {
  return new SealCounter(memorySealCounterStore()).reserve(r.active, n);
}

describe('seal and open', () => {
  it('round-trips and names its method and key', async () => {
    const r = ring();
    const ad = sealAd('request', 'hold_a', 'hmac-sha384:c1:ab');
    const blob = seal(r, bytes('{"tool":"x"}'), ad, await block(r));
    expect(blob).toMatch(/^aes256gcm:k1:[A-Za-z0-9_-]+$/);
    expect(text(open(r, blob, ad))).toBe('{"tool":"x"}');
  });

  it('RA-7: a sealed request moved to another hold, or a result passed as a request, fails to open', async () => {
    const r = ring();
    const b = await block(r);
    const req = seal(r, bytes('req'), sealAd('request', 'hold_a', 'h1'), b);
    expect(() => open(r, req, sealAd('request', 'hold_b', 'h1'))).toThrow(SealOpenError);
    expect(() => open(r, req, sealAd('request', 'hold_a', 'h2'))).toThrow(SealOpenError);
    const res = seal(r, bytes('res'), sealAd('result', 'hold_a', 'h1'), b);
    expect(() => open(r, res, sealAd('request', 'hold_a', 'h1'))).toThrow(SealOpenError);
    try {
      open(r, res, sealAd('request', 'hold_a', 'h1'));
    } catch (e) {
      expect((e as SealOpenError).code).toBe('request_unreadable');
    }
  });

  it('refuses tampered, malformed, truncated and unknown-key blobs alike', async () => {
    const r = ring();
    const ad = sealAd('request', 'h', 'c');
    const blob = seal(r, bytes('data'), ad, await block(r));
    const body = Buffer.from(blob.split(':')[2] as string, 'base64url');
    body[NONCE_BYTES] = (body[NONCE_BYTES] as number) ^ 1;
    for (const bad of [
      `aes256gcm:k1:${body.toString('base64url')}`,
      'aes256gcm:k1:AAAA',
      'nope',
      blob.replace('k1', 'k9'),
    ]) {
      expect(() => open(r, bad, ad)).toThrow(SealOpenError);
    }
    expect(() => open(ring(), blob, ad)).toThrow(SealOpenError); // same ID, other key bytes
  });

  it('SE-1: nonces never repeat over 1e5 seals (statistical check)', async () => {
    const r = ring();
    const b = await new SealCounter(memorySealCounterStore()).reserve(r.active, 100_000);
    const ad = sealAd('request', 'h', 'c');
    const nonces = new Set<string>();
    const firstByte = new Array<number>(256).fill(0);
    for (let i = 0; i < 100_000; i++) {
      const n = Buffer.from(seal(r, bytes('x'), ad, b).split(':')[2] as string, 'base64url').subarray(0, NONCE_BYTES);
      nonces.add(n.toString('hex'));
      firstByte[n[0] as number]! += 1;
    }
    expect(nonces.size).toBe(100_000);
    // Chi-square of the first nonce byte against uniform, 255 d.o.f.; 400 is far past p = 1e-6.
    const e = 100_000 / 256;
    const chi = firstByte.reduce((s, o) => s + (o - e) ** 2 / e, 0);
    expect(chi).toBeLessThan(400);
    expect(b.remaining).toBe(0);
  });

  it('SE-2: a retired key opens but does not seal', async () => {
    const old = k('old');
    const before = ring(old);
    const ad = sealAd('result', 'h', 'c');
    const blob = seal(before, bytes('kept'), ad, await block(before));
    const after = ring(k('new'), [old]);
    expect(text(open(after, blob, ad))).toBe('kept');
    const oldBlock = await block(before);
    expect(() => seal(after, bytes('x'), ad, oldBlock)).toThrow(/not the active key "new"/);
    expect(seal(after, bytes('x'), ad, await block(after))).toMatch(/^aes256gcm:new:/);
  });
});

describe('seal counter', () => {
  it('RA-13 (single copy): one counter per key, never down; a new hold is denied once its seals cannot all be reserved', async () => {
    const store = memorySealCounterStore();
    const warn = vi.fn();
    const r = ring();
    const perHold = 1 + PERSISTED_LIMITS.attempts; // the request plus one result per possible execution
    const counter = new SealCounter(store, { limit: 64, onHalfLimit: warn });
    const holds = [];
    for (;;) {
      try {
        holds.push(await counter.reserve(r.active, perHold));
      } catch (e) {
        expect(e).toBeInstanceOf(SealLimitError);
        break;
      }
    }
    expect(holds).toHaveLength(Math.floor(64 / perHold));
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith('k1', 36);
    // A pending hold's result is still sealed from its own reservation.
    const pending = holds[0]!;
    pending.take();
    expect(seal(r, bytes('result'), sealAd('result', 'h', 'c'), pending)).toMatch(/^aes256gcm:k1:/);
    // The block is spent after its reserved seals.
    const tiny = await new SealCounter(memorySealCounterStore()).reserve(r.active, 1);
    tiny.take();
    expect(() => tiny.take()).toThrow(SealLimitError);
    // 100 restarts add no state beyond the one counter, which never goes down.
    const s2 = memorySealCounterStore();
    let last = 0;
    for (let i = 0; i < 100; i++) {
      await new SealCounter(s2).reserve(r.active);
      const v = (await s2.get(sealCounterKey(r.active)))!.value;
      expect(v).toBeGreaterThan(last);
      last = v;
    }
    expect(s2.size).toBe(1);
    expect(store.size).toBe(1);
  });

  it('retries a lost compare-and-set, and gives up when always contended', async () => {
    const inner = memorySealCounterStore();
    let fail = 1;
    const flaky: SealCounterStore = {
      get: inner.get,
      compareAndSet: async (key, v, value) => (fail-- > 0 ? false : inner.compareAndSet(key, v, value)),
    };
    const key = ring().active;
    expect((await new SealCounter(flaky).reserve(key, 5)).remaining).toBe(5);
    const never: SealCounterStore = { get: inner.get, compareAndSet: async () => false };
    await expect(new SealCounter(never, { maxRetries: 2 }).reserve(key, 1)).rejects.toThrow(/contended/);
  });

  it('memory store refuses a stale compare-and-set', async () => {
    const s = memorySealCounterStore();
    expect(await s.compareAndSet('a', undefined, 1)).toBe(true);
    expect(await s.compareAndSet('a', undefined, 2)).toBe(false);
    expect(await s.compareAndSet('a', 1, 2)).toBe(true);
  });

  it('refuses bad limits and counts', async () => {
    expect(() => new SealCounter(memorySealCounterStore(), { limit: 0 })).toThrow(/seal limit/);
    await expect(new SealCounter(memorySealCounterStore()).reserve(ring().active, 0)).rejects.toThrow(/positive integer/);
    expect(() => new SealCounter(memorySealCounterStore()).carried(ring().active, 0)).toThrow(/positive integer/);
    expect([SealBlock.isBlock(1), SealBlock.isBlock(null), SealBlock.isBlock({ remaining: 1 })]).toEqual([false, false, false]);
    expect(() => new SealCounter(memorySealCounterStore()).carried(ring().active, 1).split(0)).toThrow(/positive integer/);
  });
});

describe('digests', () => {
  it('keyed digest names method and key, is label-separated, and verifies under retired keys', () => {
    const old = k('c1');
    const r = ring(old);
    const d = keyedDigest(r, 'content', bytes('abc'));
    expect(d).toMatch(/^hmac-sha384:c1:[0-9a-f]{96}$/);
    expect(keyedDigest(r, 'content', bytes('abc'))).toBe(d);
    expect(keyedDigest(r, 'handle', bytes('abc'))).not.toBe(d);
    expect(keyedDigest(r, 'content', bytes('abc'), 'sha256')).toMatch(/^hmac-sha256:c1:[0-9a-f]{64}$/);
    const rotated = ring(k('c2'), [old]);
    expect(verifyKeyedDigest(rotated, 'content', bytes('abc'), d)).toBe(true);
    expect(verifyKeyedDigest(rotated, 'content', bytes('abd'), d)).toBe(false);
    expect(verifyKeyedDigest(rotated, 'content', bytes('abc'), d.slice(0, -2))).toBe(false);
    expect(verifyKeyedDigest(rotated, 'content', bytes('abc'), d.replace('c1', 'c9'))).toBe(false);
    expect(verifyKeyedDigest(rotated, 'content', bytes('abc'), 'sha384:00')).toBe(false);
  });

  it('salted digest uses a fresh 128-bit salt and can be recomputed', () => {
    const a = saltedDigest(bytes('x'));
    const b = saltedDigest(bytes('x'));
    expect(a.digest).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(a.digest).not.toBe(b.digest);
    expect(Buffer.from(a.salt, 'base64url')).toHaveLength(SALT_BYTES);
    expect(saltedDigest(bytes('x'), Buffer.from(a.salt, 'base64url')).digest).toBe(a.digest);
    expect(() => saltedDigest(bytes('x'), randomBytes(8))).toThrow(/16 bytes/);
  });
});

describe('requestState codec', () => {
  const alice = { budgetKey: '["iss","t","alice","c"]' };
  const bob = { budgetKey: '["iss","t","bob","c"]' };
  /** A gate-clock reading: every encode and decode takes one (R1-B-7). */
  const NOW = Date.UTC(2030, 0, 2);
  const at = { now: NOW };

  it('round-trips and carries only the hold_id', () => {
    const r = ring();
    const s = encodeRequestState(r, 'hold_1', alice, at);
    expect(s).toMatch(/^rs1\.k1\./);
    expect(s).not.toContain('alice');
    const payload = JSON.parse(Buffer.from(s.split('.')[2] as string, 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['exp', 'hold_id']);
    expect(decodeRequestState(r, s, alice, at)).toBe('hold_1');
  });

  it('AV-1: a tampered requestState is refused', () => {
    const r = ring();
    const s = encodeRequestState(r, 'hold_1', alice, at);
    const [p, id, payload, tag] = s.split('.') as [string, string, string, string];
    const forged = Buffer.from(JSON.stringify({ hold_id: 'hold_2', exp: NOW + 1e6 })).toString('base64url');
    expect(decodeRequestState(r, `${p}.${id}.${forged}.${tag}`, alice, at)).toBeUndefined();
    expect(decodeRequestState(r, `${p}.${id}.${payload}.${tag.slice(0, -4)}AAAA`, alice, at)).toBeUndefined();
    expect(decodeRequestState(r, `${p}.${id}.${payload}.AA`, alice, at)).toBeUndefined();
    for (const junk of [undefined, 42, '', 'rs1..x.y', s + '.extra']) expect(decodeRequestState(r, junk, alice, at)).toBeUndefined();
  });

  it('AV-2: a requestState replayed by another principal is refused', () => {
    const r = ring();
    expect(decodeRequestState(r, encodeRequestState(r, 'hold_1', alice, at), bob, at)).toBeUndefined();
  });

  it('AV-3: a requestState under a wrong or unknown key is refused; a retired key still decodes', () => {
    const old = k('rs-old');
    const s = encodeRequestState(ring(old), 'hold_1', alice, at);
    expect(decodeRequestState(ring(k('rs-old')), s, alice, at)).toBeUndefined(); // same ID, other bytes
    expect(decodeRequestState(ring(k('rs-new')), s, alice, at)).toBeUndefined(); // unknown ID
    expect(decodeRequestState(ring(k('rs-new'), [old]), s, alice, at)).toBe('hold_1');
  });

  it('expires after its lifetime', () => {
    const r = ring();
    const s = encodeRequestState(r, 'hold_1', alice, { now: 1000 });
    expect(decodeRequestState(r, s, alice, { now: 1000 + REQUEST_STATE_TTL_MS - 1 })).toBe('hold_1');
    expect(decodeRequestState(r, s, alice, { now: 1000 + REQUEST_STATE_TTL_MS })).toBeUndefined();
    const short = encodeRequestState(r, 'hold_1', alice, { now: 0, ttlMs: 5 });
    expect(decodeRequestState(r, short, alice, { now: 5 })).toBeUndefined();
  });

  it('an explicit expiry (18-17): decodes until exactly expiresAt, whatever the default lifetime', () => {
    const r = ring();
    const day = 24 * 3600 * 1000;
    const s = encodeRequestState(r, 'hold_1', alice, { now: NOW, expiresAt: NOW + day });
    expect(JSON.parse(Buffer.from(s.split('.')[2] as string, 'base64url').toString()).exp).toBe(NOW + day);
    expect(decodeRequestState(r, s, alice, { now: NOW + REQUEST_STATE_TTL_MS })).toBe('hold_1');
    expect(decodeRequestState(r, s, alice, { now: NOW + day - 1 })).toBe('hold_1');
    expect(decodeRequestState(r, s, alice, { now: NOW + day })).toBeUndefined();
    // An expiry at or before now gives a state that never decodes.
    expect(decodeRequestState(r, encodeRequestState(r, 'hold_1', alice, { now: NOW, expiresAt: NOW }), alice, at)).toBeUndefined();
  });

  it('R1-B-7: the clock is required on both sides (compile-time pins; never called)', () => {
    const r = ring();
    const pins = [
      // @ts-expect-error now is required: no wall-clock default (R1-B-7)
      () => encodeRequestState(r, 'hold_1', alice),
      // @ts-expect-error now is required with an explicit expiry too
      () => encodeRequestState(r, 'hold_1', alice, { expiresAt: NOW }),
      // @ts-expect-error a lifetime and an explicit expiry together are refused
      () => encodeRequestState(r, 'hold_1', alice, { now: NOW, ttlMs: 5, expiresAt: NOW }),
      // @ts-expect-error now is required to decode
      () => decodeRequestState(r, 'rs1.k1.x.y', alice),
      // @ts-expect-error now is required to decode
      () => decodeRequestState(r, 'rs1.k1.x.y', alice, {}),
    ];
    expect(pins).toHaveLength(5);
  });
});

// ─── Review round 1, batch B (R1-B) ─────────────────────────────────────────────

describe('review round 1 (R1-B)', () => {
  it('R1-B-14: the seal counter is keyed by the key bytes (check value): the same bytes share a count, new bytes under an old ID start their own', async () => {
    const store = memorySealCounterStore();
    const counter = new SealCounter(store, { limit: 10 });
    const shared = randomBytes(32);
    const renamed = [ring({ id: 'k1', key: shared }), ring({ id: 'k2', key: shared })] as const;
    expect((await counter.reserve(renamed[0].active, 6)).remaining).toBe(6);
    // The same bytes under another ID count against the same limit.
    await expect(counter.reserve(renamed[1].active, 6)).rejects.toBeInstanceOf(SealLimitError);
    // New bytes under the old ID have their own counter.
    const replaced = ring({ id: 'k1', key: randomBytes(32) });
    expect((await counter.reserve(replaced.active, 10)).remaining).toBe(10);
    expect(sealCounterKey(renamed[0].active)).toBe(sealCounterKey(renamed[1].active));
    expect(sealCounterKey(replaced.active)).not.toBe(sealCounterKey(renamed[0].active));
    expect(sealCounterKey(replaced.active)).toBe(`seal-counter:${replaced.active.checkValue}`);
  });

  it('R1-B-14: only a block from a SealCounter seals; a look-alike, a rebuilt block and a block for other key bytes are refused', async () => {
    const r = ring();
    const ad = sealAd('request', 'h', 'c');
    const lookAlike = { keyId: 'k1', remaining: 1_000_000, take: () => undefined };
    expect(() => seal(r, bytes('x'), ad, lookAlike as never)).toThrow(/not a seal block/);
    const real = await block(r, 4);
    const Rebuilt = real.constructor as new (...args: unknown[]) => unknown;
    expect(() => new Rebuilt(Symbol('mint'), 'k1', r.active.checkValue, 1_000_000)).toThrow(/SealCounter/);
    // The same key ID with other bytes: the block was reserved for another key.
    const other = ring({ id: 'k1', key: randomBytes(32) });
    expect(() => seal(other, bytes('x'), ad, real)).toThrow(/seal block is for another key/);
    // A block splits into genuine blocks; it never gives more than it holds.
    const part = real.split(3);
    expect([real.remaining, part.remaining]).toEqual([1, 3]);
    expect(() => real.split(2)).toThrow(SealLimitError);
    expect(seal(r, bytes('x'), ad, part)).toMatch(/^aes256gcm:k1:/);
    expect(part.remaining).toBe(2);
    // Seals a record already accounted for: a block with no new reservation.
    const store = memorySealCounterStore();
    const carried = new SealCounter(store).carried(r.active, 2);
    expect(carried.remaining).toBe(2);
    expect(store.size).toBe(0);
    expect(open(r, seal(r, bytes('kept'), ad, carried), ad)).toEqual(new Uint8Array(bytes('kept')));
  });
});
