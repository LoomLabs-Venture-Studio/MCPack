/**
 * The signed hold-event webhook (ADR-004 decision 11; ADR-001 §5 webhook
 * key; D-18-05). A {@link HoldEventSubscriber} that POSTs each delivery to a
 * URL, signed so a receiver can reject forgeries and replays
 * ({@link verifyHoldWebhook} in `verify.ts`).
 *
 * Wire format (version 1; ADR-004 left it to Phase 18):
 *
 * - `POST <url>`, `content-type: application/json`, body the UTF-8 JSON
 *   `{"events":[HoldEvent…],"missed":<n>}`. Events carry only ADR-004's
 *   minimal fields (a plan hold's also `approverRoles`).
 * - `mcpack-webhook-timestamp`: the gate time in whole seconds since the epoch.
 * - `mcpack-webhook-key-id`: the ID of the webhook key that signed it.
 * - `mcpack-webhook-signature`: `v1=` and the lowercase hex HMAC-SHA-256,
 *   under that key, of the ASCII timestamp, a `.`, and the body bytes exactly
 *   as sent.
 *
 * Any 2xx answer acknowledges every event in the delivery. Anything else, a
 * redirect included (never followed), a network error or the delivery's
 * signal aborting fails it, and the delivery duty retries with backoff. The
 * active webhook key signs; retired keys stay with receivers during a
 * rotation. The URL must be `https:`, or `http:` to a loopback host, because
 * even hold IDs, timing and status tell an observer about approval activity
 * (red team RT-25).
 *
 * @since v2.0 (Phase 18)
 */
import { createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { KeyRing } from '../keys/provider.js';
import { KEY_BYTES } from '../keys/provider.js';
import type { HoldEvent } from '../state/store.js';
import { checkScope } from './delivery.js';
import type { HoldEventSubscriber } from './delivery.js';

/** The webhook's header names (lowercase). */
export const HOLD_WEBHOOK_HEADERS = Object.freeze({
  timestamp: 'mcpack-webhook-timestamp',
  keyId: 'mcpack-webhook-key-id',
  signature: 'mcpack-webhook-signature',
});

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * The signature header value for a delivery: `v1=` and the hex HMAC-SHA-256
 * of `<timestamp>.<body>` under the key.
 *
 * @internal
 */
export function holdWebhookSignature(key: Uint8Array, timestamp: number, body: Uint8Array): string {
  return `v1=${createHmac('sha256', key).update(`${timestamp}.`, 'utf8').update(body).digest('hex')}`;
}

/**
 * A key of a webhook key ring, checked: an ID of [A-Za-z0-9_-]{1,32} and 32
 * key bytes. The refusal names the key ID only.
 *
 * @internal
 */
export function checkWebhookKey(entry: unknown, where: string): { readonly id: string; readonly key: Uint8Array } {
  const { id, key } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
  if (typeof id !== 'string' || !KEY_ID.test(id)) {
    throw new Error(`MCPack: ${where} must have an id matching /^[A-Za-z0-9_-]{1,32}$/.`);
  }
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) {
    throw new Error(`MCPack: ${where} (key ID ${JSON.stringify(id)}) must be ${KEY_BYTES} key bytes.`);
  }
  return { id, key: Uint8Array.from(key) };
}

/**
 * A webhook URL, parsed and checked: `https:`, or `http:` to a loopback host.
 * A refusal never repeats the URL (it may carry credentials); it names
 * `where` and, for a wrong scheme, the scheme only.
 *
 * @internal
 */
export function holdWebhookUrl(value: unknown, where: string): URL {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    // The URL is never repeated: it may carry credentials.
    throw new Error(`MCPack: ${where} is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) {
    throw new Error(`MCPack: ${where} must use https: (http: only to a loopback host), but it uses ${url.protocol}//.`);
  }
  return url;
}

/**
 * @since v2.0 (Phase 18)
 */
export interface WebhookSubscriberOptions {
  /**
   * Unique among the deployment's subscribers; it keys the acknowledged position. Default `webhook <origin>` (scheme,
   * host and port only: a path may carry a secret, and the name reaches logs and metrics).
   */
  readonly name?: string;
  readonly url: string | URL;
  readonly scope: HoldEventSubscriber['scope'];
  /** The deployment's webhook keys (ADR-001 §5): the active key signs. */
  readonly keyRing: KeyRing;
  /** The gate clock, in milliseconds. */
  readonly now: () => number;
}

/**
 * A webhook subscriber for the delivery duty.
 *
 * @since v2.0 (Phase 18)
 */
export function webhookSubscriber(options: WebhookSubscriberOptions): HoldEventSubscriber {
  const url = holdWebhookUrl(options.url, 'the hold-event webhook URL');
  const signing = checkWebhookKey(options.keyRing?.active, 'the hold-event webhook keyRing.active');
  if (typeof options.now !== 'function') throw new Error('MCPack: the hold-event webhook needs the gate clock (now).');
  const now = options.now;
  const name = options.name ?? `webhook ${url.origin}`;
  const scope = checkScope(options.scope, 'the hold-event webhook');

  return Object.freeze({
    name,
    scope,
    async deliver(
      delivery: { readonly events: readonly HoldEvent[]; readonly missed: number },
      signal: AbortSignal,
    ): Promise<{ readonly ackedThroughSeq: number }> {
      const body = Buffer.from(JSON.stringify({ events: delivery.events, missed: delivery.missed }), 'utf8');
      const timestamp = Math.floor(now() / 1000);
      const status = await post(url, body, {
        'content-type': 'application/json',
        'content-length': String(body.length),
        [HOLD_WEBHOOK_HEADERS.timestamp]: String(timestamp),
        [HOLD_WEBHOOK_HEADERS.keyId]: signing.id,
        [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(signing.key, timestamp, body),
      }, signal);
      if (status < 200 || status > 299) throw new Error(`MCPack: the hold-event webhook answered HTTP ${status}.`);
      return { ackedThroughSeq: delivery.events.reduce((top, e) => Math.max(top, e.seq), 0) };
    },
  });
}

/** POST the body; resolves with the status code once the answer's head arrives (the answer's body is discarded). */
function post(url: URL, body: Buffer, headers: Record<string, string>, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    // A fresh connection per delivery, closed after it: nothing lingers between deliveries.
    const req = send(url, { method: 'POST', headers, signal, agent: false }, (res) => {
      resolve(res.statusCode!);
      res.destroy();
    });
    req.on('error', reject);
    req.end(body);
  });
}
