/**
 * The key set's maximum age against the clock (fix/19-iv14; IV-14's flake).
 * Regression tests for two bounded weaknesses of the verifier's key cache,
 * found when `identity-http.test.ts` IV-14 failed under load. Deterministic:
 * the verifier's clock and its JWKS fetch are injected; no network, no timers.
 *
 * - Control: IV-14's own sequence refuses the retired key.
 * - R1: the wall clock steps backwards (WSL2's time sync: about 2.6 s every
 *   32 s, measured). The cache's clock never goes back, so a backward step
 *   freezes key age instead of rewinding it, and the retired key is refused.
 * - R2: a JWKS fetch held open while the issuer retires a key. The key set's
 *   age counts from the fetch's start, so the retired key is refused one
 *   maximum age after the request that last saw it published.
 */
import { describe, expect, it, vi } from 'vitest';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { AUDIENCE_MCP, TestIssuer } from './support/identity-kit.js';

const MAX_AGE_MS = 600_000;
const ISSUER = 'https://issuer.test.invalid';
const T0 = 1_800_000_000_000;

async function setup() {
  const issuer = new TestIssuer({ issuer: ISSUER });
  let t = T0;
  let held: { release: () => void } | undefined;
  let holdNext = false;
  let fetches = 0;
  const fetchHook = (async () => {
    fetches += 1;
    // The body is what the issuer publishes when the request is made.
    const body = JSON.stringify(issuer.jwks());
    if (holdNext) {
      holdNext = false;
      await new Promise<void>((release) => (held = { release }));
    }
    return new Response(body, { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: ISSUER, audiences: [AUDIENCE_MCP], jwksUri: `${ISSUER}/jwks`, discovery: false }],
    maxKeyAgeMs: MAX_AGE_MS,
    now: () => t,
    fetch: fetchHook,
  });
  const accepted = (token: string): Promise<boolean> => verifier.verifyAccessToken(token).then(() => true, () => false);
  return {
    issuer,
    verifier,
    accepted,
    clock: { get: () => t, set: (v: number) => (t = v), add: (d: number) => (t += d) },
    hold: () => (holdNext = true),
    release: () => held?.release(),
    fetches: () => fetches,
  };
}

describe('the key set’s maximum age against the clock (IV-14)', () => {
  it('control: the test sequence without a clock step refuses the retired key', async () => {
    const s = await setup();
    const old = s.issuer.activeKid;
    const token = s.issuer.mint({}, { kid: old, ttlSeconds: 3_600, nowSeconds: Math.floor(T0 / 1000) });
    expect(await s.accepted(token)).toBe(true); // keys loaded at T0
    s.issuer.rotate();
    s.issuer.retire(old);
    s.clock.add(1_000); // one second of tests
    s.clock.add(MAX_AGE_MS + 1_000); // the test's offset
    expect(await s.accepted(token)).toBe(false);
  });

  it('R1: a 2.6 s backward wall-clock step in between does not keep the retired key past its maximum age', async () => {
    // The monotonic clock counts the time that really passes; a wall-clock step doesn't touch it.
    let monotonic = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    try {
      const s = await setup();
      const old = s.issuer.activeKid;
      const token = s.issuer.mint({}, { kid: old, ttlSeconds: 3_600, nowSeconds: Math.floor(T0 / 1000) });
      expect(await s.accepted(token)).toBe(true); // keys loaded at T0
      s.issuer.rotate();
      s.issuer.retire(old);
      s.clock.add(1_000); // one second of tests
      monotonic += 1_000;
      s.clock.add(-2_600); // WSL2 time sync steps the wall clock back (measured: 2.54-2.62 s every ~32 s)
      s.clock.add(MAX_AGE_MS + 1_000); // the test's offset: time passing
      monotonic += MAX_AGE_MS + 1_000;
      // 602 s have passed since the keys were loaded; the wall clock reads 599.4 s, the monotonic clock 602 s: stale.
      expect(await s.accepted(token)).toBe(false);
      expect(s.fetches()).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('R2: a key retired while the JWKS fetch is held open is refused one maximum age after that fetch started', async () => {
    const s = await setup();
    const old = s.issuer.activeKid;
    const token = s.issuer.mint({}, { kid: old, ttlSeconds: 7_200, nowSeconds: Math.floor(T0 / 1000) });
    expect(await s.accepted(token)).toBe(true); // keys loaded at T0
    s.clock.set(T0 + MAX_AGE_MS); // stale: the next verify refreshes
    const requestedAt = s.clock.get();
    s.hold();
    const during = s.accepted(token); // the refresh starts; its body still holds the old key
    s.issuer.rotate();
    s.issuer.retire(old); // the issuer stops publishing it while the fetch is in flight
    s.clock.add(4_000); // the fetch takes 4 s (under the 5 s default timeout)
    s.release();
    expect(await during).toBe(true); // the key was published when the request was made: expected
    // One maximum age plus 3 s after the request that last saw the key published: the set is stale, refetched, refused.
    s.clock.set(requestedAt + MAX_AGE_MS + 3_000);
    expect(await s.accepted(token)).toBe(false);
    expect(s.fetches()).toBe(3);
  });
});
