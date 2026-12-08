/**
 * MRTR `requestState` codec (ADR-003 §5.9; ADR-001 §5; FU-10, TM-33).
 *
 * The state carries only the `hold_id` and an expiry. It is HMAC-SHA-384
 * sealed under the deployment `requestState` key and bound to the caller's
 * principal: the MAC covers the principal's `budgetKey`, which is never
 * written into the state. A tampered state, one replayed by another
 * principal, one under an unknown key or an expired one all decode to
 * `undefined`, through one code path. A decoded state only means "check the
 * hold again"; it never authorises anything.
 *
 * Wire form: `rs1.<keyId>.<base64url payload>.<base64url mac>`.
 *
 * @since v2.0 (Phase 18)
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Principal } from '../contracts.js';
import type { LoadedKeyRing } from '../keys/provider.js';

/** Default lifetime of a `requestState`: 10 minutes (ADR-001 §5). */
export const REQUEST_STATE_TTL_MS = 10 * 60 * 1000;

const LABEL = 'mcpack-request-state-v1';

function mac(key: Uint8Array, keyId: string, payload: string, budgetKey: string): Buffer {
  return createHmac('sha384', key).update(JSON.stringify([LABEL, keyId, payload, budgetKey])).digest();
}

/**
 * Encode a `requestState` for `holdId`, bound to `principal`.
 *
 * @since v2.0 (Phase 18)
 */
export function encodeRequestState(
  ring: LoadedKeyRing,
  holdId: string,
  principal: Pick<Principal, 'budgetKey'>,
  options: { now?: number; ttlMs?: number } = {},
): string {
  const exp = (options.now ?? Date.now()) + (options.ttlMs ?? REQUEST_STATE_TTL_MS);
  const payload = Buffer.from(JSON.stringify({ hold_id: holdId, exp }), 'utf8').toString('base64url');
  const { id, key } = ring.active;
  return `rs1.${id}.${payload}.${mac(key, id, payload, principal.budgetKey).toString('base64url')}`;
}

/**
 * Decode a `requestState` for `principal`. Returns the hold ID, or
 * `undefined` for anything not issued to this principal under a key of the
 * ring and still within its lifetime.
 *
 * @since v2.0 (Phase 18)
 */
export function decodeRequestState(
  ring: LoadedKeyRing,
  state: unknown,
  principal: Pick<Principal, 'budgetKey'>,
  options: { now?: number } = {},
): string | undefined {
  if (typeof state !== 'string') return undefined;
  const m = /^rs1\.([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(state);
  const key = m === null ? undefined : ring.byId(m[1] as string);
  if (m === null || key === undefined) return undefined;
  const [, keyId, payload, tag] = m as unknown as [string, string, string, string];
  const want = mac(key.key, keyId, payload, principal.budgetKey);
  const got = Buffer.from(tag, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  // Authenticated from here on: the payload is our own JSON.
  const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { hold_id: string; exp: number };
  return (options.now ?? Date.now()) < body.exp ? body.hold_id : undefined;
}
