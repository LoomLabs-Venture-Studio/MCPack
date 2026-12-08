/**
 * Receiver-side check of a hold-event webhook delivery (ADR-004 decision 11,
 * red team RT-25; D-18-05). Used by receivers and by the reference approval
 * connector. The wire format is in `webhook.ts`.
 *
 * In order, a delivery is refused when:
 *
 * 1. `malformed`: a signature header is missing, repeated or not in its
 *    format;
 * 2. `unknown_key`: the key ID names no key in the receiver's ring (active or
 *    retired);
 * 3. `bad_signature`: the HMAC of `<timestamp>.<body>` doesn't match
 *    (compared in constant time), so a changed timestamp or body fails here;
 * 4. `stale`: the timestamp is more than `toleranceSeconds` (default 300) from
 *    the receiver's own clock;
 * 5. `malformed`: the signed body is not `{ events: HoldEvent[], missed }`;
 * 6. `replayed`: this very delivery (its signature) was accepted within the
 *    tolerance.
 *
 * An accepted delivery's events are remembered by event ID in `seen` until
 * its timestamp leaves the tolerance; an event seen there before is left out
 * of `events` and counted in `duplicates` (a retry of a delivery that was
 * processed but whose answer was lost). A replay after the tolerance is
 * `stale`. So a captured delivery can't be replayed later.
 *
 * Events carry no authority: a forged or replayed one could at most prompt a
 * screen to refresh. Deciding still takes the approver API (TM-65).
 *
 * @since v2.0 (Phase 18)
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { KeyRing } from '../keys/provider.js';
import type { HoldEvent } from '../state/store.js';
import { parseHoldEvent } from './delivery.js';
import { checkWebhookKey, HOLD_WEBHOOK_HEADERS } from './webhook.js';

/**
 * The request headers: Node's `IncomingHttpHeaders` (any letter case), or a
 * fetch `Headers`.
 *
 * @since v2.0 (Phase 18)
 */
export type HoldWebhookHeaders =
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | { get(name: string): string | null };

/**
 * @since v2.0 (Phase 18)
 */
export interface VerifyHoldWebhookOptions {
  readonly headers: HoldWebhookHeaders;
  /** The body exactly as received: its bytes, or its text decoded as UTF-8. A re-serialised body fails. */
  readonly body: string | Uint8Array;
  /** The deployment's webhook keys, as given to the receiver: the active key and any retired during a rotation. */
  readonly keyRing: KeyRing;
  /** Default 300 (5 minutes). */
  readonly toleranceSeconds?: number;
  /**
   * The receiver's memory of accepted deliveries and event IDs, each with the
   * time (receiver clock, ms) it is kept until. Pass the same map to every
   * call; entries past their time are removed. Several receiver instances need
   * a shared check of their own. A receiver that fails to process an accepted
   * delivery should delete its event IDs before answering an error, so the
   * retry carries them again.
   */
  readonly seen: Map<string, number>;
  /** The receiver's clock, in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * Why a delivery was refused.
 *
 * @since v2.0 (Phase 18)
 */
export type HoldWebhookRejection = 'malformed' | 'unknown_key' | 'bad_signature' | 'stale' | 'replayed';

/**
 * @since v2.0 (Phase 18)
 */
export type VerifyHoldWebhookResult =
  | {
      readonly ok: true;
      readonly keyId: string;
      /** The delivery's timestamp, in seconds. */
      readonly timestamp: number;
      /** The events not seen before, in delivery (`seq`) order. */
      readonly events: readonly HoldEvent[];
      /** Events left out because their ID was seen within the tolerance. */
      readonly duplicates: number;
      /** Events in the receiver's scope dropped from its backlog: list holds to resynchronise. */
      readonly missed: number;
    }
  | { readonly ok: false; readonly reason: HoldWebhookRejection };

/** Default replay tolerance (ADR-004 decision 11). */
export const DEFAULT_TOLERANCE_SECONDS = 300;

const TIMESTAMP = /^[0-9]{1,12}$/;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const SIGNATURE = /^v1=[0-9a-f]{64}$/;

/**
 * One header's value; undefined when missing, or given twice as separate
 * entries. A repeated header joined into one value (`a, b`) fails the format
 * checks instead.
 */
function header(headers: HoldWebhookHeaders, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === 'function') {
    return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  }
  let found: string | undefined;
  for (const [key, value] of Object.entries(headers as Readonly<Record<string, unknown>>)) {
    if (key.toLowerCase() !== name) continue;
    if (found !== undefined || typeof value !== 'string') return undefined;
    found = value;
  }
  return found;
}

/**
 * Check a hold-event webhook delivery against the receiver's keys and clock.
 *
 * @since v2.0 (Phase 18)
 */
export function verifyHoldWebhook(options: VerifyHoldWebhookOptions): VerifyHoldWebhookResult {
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance <= 0) {
    throw new Error('MCPack: toleranceSeconds must be a positive number of seconds.');
  }
  if (!(options.seen instanceof Map)) throw new Error('MCPack: verifyHoldWebhook needs a seen Map, kept across calls.');
  const ring = options.keyRing;
  const keys = [ring?.active, ...(Array.isArray(ring?.retired) ? ring.retired : [])].map((k, i) =>
    checkWebhookKey(k, i === 0 ? 'keyRing.active' : `keyRing.retired[${i - 1}]`),
  );
  const nowMs = (options.now ?? Date.now)();
  const refuse = (reason: HoldWebhookRejection): VerifyHoldWebhookResult => ({ ok: false, reason });

  // 1. The headers.
  const ts = header(options.headers, HOLD_WEBHOOK_HEADERS.timestamp);
  const keyId = header(options.headers, HOLD_WEBHOOK_HEADERS.keyId);
  const signature = header(options.headers, HOLD_WEBHOOK_HEADERS.signature);
  if (
    ts === undefined ||
    !TIMESTAMP.test(ts) ||
    keyId === undefined ||
    !KEY_ID.test(keyId) ||
    signature === undefined ||
    !SIGNATURE.test(signature)
  ) {
    return refuse('malformed');
  }
  // 2. The key.
  const key = keys.find((k) => k.id === keyId);
  if (key === undefined) return refuse('unknown_key');
  // 3. The signature, in constant time (both are 64 hex digits).
  const body = typeof options.body === 'string' ? Buffer.from(options.body, 'utf8') : options.body;
  const timestamp = Number(ts);
  const expected = createHmac('sha256', key.key).update(`${timestamp}.`, 'utf8').update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'))) return refuse('bad_signature');
  // 4. The receiver's clock.
  if (Math.abs(nowMs / 1000 - timestamp) > tolerance) return refuse('stale');
  // 5. The body.
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    return refuse('malformed');
  }
  const { events: raw, missed } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
  if (!Array.isArray(raw) || !Number.isSafeInteger(missed) || (missed as number) < 0) return refuse('malformed');
  const events = raw.map((e) => parseHoldEvent(e));
  if (events.some((e) => e === undefined)) return refuse('malformed');
  // 6. Replays, then duplicates.
  for (const [id, until] of options.seen) if (until < nowMs) options.seen.delete(id);
  if (options.seen.has(signature)) return refuse('replayed');
  const until = (timestamp + tolerance) * 1000;
  options.seen.set(signature, until);
  const fresh: HoldEvent[] = [];
  for (const event of events as HoldEvent[]) {
    if (options.seen.has(event.eventId)) continue;
    options.seen.set(event.eventId, until);
    fresh.push(event);
  }
  return Object.freeze({
    ok: true as const,
    keyId,
    timestamp,
    events: Object.freeze(fresh),
    duplicates: events.length - fresh.length,
    missed: missed as number,
  });
}
