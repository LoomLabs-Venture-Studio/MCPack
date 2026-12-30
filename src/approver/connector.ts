/**
 * Approval connectors (D-18-05; ADR-004 decisions 10 and 11; TM-65, TM-66):
 * the small interface any approval tool implements (a chat app, a ticket
 * queue, an internal screen), and a helper that wires one to a verified
 * hold-event webhook receiver and the approver API.
 *
 * The flow for each hold: a signed `hold.created` event arrives; the helper
 * checks it with {@link verifyHoldWebhook}; it fetches the hold's
 * {@link HoldView} through the approver API with the connector's own token;
 * the connector presents it; a decision goes back through the API, bound to
 * the statement digest the view showed. An event carries no authority: it
 * only says which hold to fetch, and a forged one gets nowhere, because
 * seeing and deciding a hold take the connector's own approver token.
 *
 * **The receiver** (18-14's receiver rules):
 * - one `seen` map for the receiver's lifetime, so a captured delivery can't
 *   be replayed and a redelivered event is processed once;
 * - the raw body bytes are verified, never a re-serialised body, and the
 *   body is capped (default 1 MiB) while it is read;
 * - every accepted delivery is answered 204, duplicates included; a delivery
 *   that fails the check is answered 401 and nothing in it is used;
 * - every event of a delivery is handled, also after one failed (the API
 *   unreachable, the connector throwing, a decision to be retried): one hold
 *   doesn't keep the others waiting;
 * - if any failed, the IDs of the events that failed (and only those) are
 *   deleted from `seen` before the 500 answer, so the sender's retry processes
 *   them again and none of the others;
 * - a delivery carrying events already seen, arriving while another is being
 *   handled, is answered 500 (its new events are still handled): the other one
 *   may yet fail, so the sender must not drop those events.
 *
 * **What is processed.** A `hold.created` event: the view is fetched (a hold
 * that is unknown to this approver, or no longer pending, is skipped) and
 * presented once per hold for the receiver's lifetime. Every other event goes
 * to the connector's optional `onEvent` (for example to update a message when
 * a hold is decided elsewhere, completes or expires). A delivery reporting
 * `missed` events makes the helper list the pending holds and present those
 * it hasn't (TM-66): the approver API is the source of truth.
 *
 * Nothing is logged.
 *
 * @since v2.0 (Phase 18)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApprovalDecisionResponse } from '../approvals/queue.js';
import type { KnownApprovalRefusal } from '../approvals/rule-ar.js';
import { verifyHoldWebhook } from '../events/verify.js';
import type { HoldWebhookHeaders } from '../events/verify.js';
import type { KeyRing } from '../keys/provider.js';
import type { HoldEvent } from '../state/store.js';
import { readLimitedBody } from '../transport/ingress.js';
import type { ApproverClient } from './client.js';
import type { HoldView } from './hold-view.js';

// ─── Public types ───────────────────────────────────────────────────────────────

/**
 * A decision on a hold. `attestation` is opaque (base64url, at most 4 KiB),
 * for example the approver's signature over the statement or the signed
 * action; MCPack records it unchanged and never verifies it.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalConnectorDecision {
  readonly decision: 'approve' | 'deny';
  readonly attestation?: string;
}

/**
 * What a connector gets with a view.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalConnectorContext {
  /** The event that announced the hold; undefined when a resynchronising list found it. Never authority. */
  readonly event: HoldEvent | undefined;
  /**
   * Decide this hold now or later (when a person answers), through the
   * approver API with the connector's own token, bound to the
   * `statementDigest` of the view presented. Gives the API's answer; a
   * refusal (`already_decided`, `expired`…) is an answer, not a throw.
   */
  decide(decision: ApprovalConnectorDecision): Promise<ApprovalDecisionResponse>;
}

/**
 * An approval tool, as the helper drives it.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalConnector {
  /**
   * Show a pending hold to a person, or to a policy. Return a decision to
   * have it sent now, or undefined to decide later with `ctx.decide` (or not
   * at all). Return promptly: the webhook is answered once this settles, and
   * the sender gives up after 30 s. Render `view.requestDisplay` and
   * `view.requester`, never `view.request` or `view.requesterExact`; show
   * `view.agentStatement` as the agent's own words.
   */
  present(view: HoldView, ctx: ApprovalConnectorContext): Promise<ApprovalConnectorDecision | undefined>;
  /** Optional: every new event other than `hold.created` (decided, completed, uncertain, expired). Never authority. */
  onEvent?(event: HoldEvent): Promise<void> | void;
}

/**
 * The webhook receiver's settings.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalConnectorReceiverOptions {
  /** The deployment's webhook key ring, shared with the receiver: the active key and any retired during a rotation. */
  readonly keyRing: KeyRing;
  /** Replay tolerance; default 300 s. */
  readonly toleranceSeconds?: number;
  /** The receiver's clock, in milliseconds; default `Date.now`. */
  readonly now?: () => number;
  /** The largest webhook body read; default 1 MiB. */
  readonly maxBodyBytes?: number;
}

/**
 * @since v2.0 (Phase 18)
 */
export interface RunApprovalConnectorOptions {
  readonly connector: ApprovalConnector;
  /** The approver API client, with the connector's own token. */
  readonly client: ApproverClient;
  readonly receiver: ApprovalConnectorReceiverOptions;
}

/**
 * A running connector: the webhook endpoint, as a `node:http` request
 * listener or for a body a framework already read.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalConnectorReceiver {
  /** A `node:http` request listener for the webhook URL: POST only. */
  readonly listener: (req: IncomingMessage, res: ServerResponse) => void;
  /** Check and process one delivery from its headers and raw body bytes; resolves with the HTTP status to answer. */
  receive(delivery: { readonly headers: HoldWebhookHeaders; readonly body: Uint8Array | string }): Promise<number>;
  /** Resolves once every delivery being processed has been answered. */
  idle(): Promise<void>;
}

// ─── Constants ──────────────────────────────────────────────────────────────────

/** Default webhook body limit: a delivery carries at most 100 minimal events. */
export const DEFAULT_CONNECTOR_MAX_BODY_BYTES = 1024 * 1024;
/** Holds presented, remembered for the receiver's lifetime up to this many (oldest forgotten first). */
const PRESENTED_MAX = 10_000;
/**
 * Whether each refusal leaves the hold pending until the gate can answer (the delivery is answered 500 and retried).
 * A reason that isn't here is from a newer gate: it is retried too, so that the hold is read again, and the connector
 * never takes it to mean that the call did not run.
 */
const RETRYABLE: Readonly<Record<KnownApprovalRefusal, boolean>> = Object.freeze({
  not_found: false,
  self_approval: false,
  already_decided: false,
  stale_statement: false,
  expired: false,
  attestation_invalid: false,
  attestation_too_large: false,
  record_too_large: false,
  request_key_unavailable: true,
  caller_check_unavailable: true,
  engine_unavailable: true,
  // D-18-51: the gate's clock alarm; it decides again once the clock catches up.
  clock_unavailable: true,
  // D9 (19-09): the gate's journal can't take a decision now (buffer at its limit, disk nearly full, journal failed).
  journal_unavailable: true,
  watch_mode: false,
});

const retried = (reason: string): boolean => !Object.hasOwn(RETRYABLE, reason) || RETRYABLE[reason as KnownApprovalRefusal];

// ─── The helper ─────────────────────────────────────────────────────────────────

/**
 * Wire a connector to a verified webhook receiver and the approver API.
 *
 * @since v2.0 (Phase 18)
 */
export function runApprovalConnector(options: RunApprovalConnectorOptions): ApprovalConnectorReceiver {
  const { connector, client, receiver } = (options ?? {}) as Partial<RunApprovalConnectorOptions>;
  if (typeof connector?.present !== 'function' || (connector.onEvent !== undefined && typeof connector.onEvent !== 'function')) {
    throw new Error('MCPack: runApprovalConnector needs a connector with a present(view, ctx) function (and onEvent, if any, a function).');
  }
  if (typeof client?.getHold !== 'function' || typeof client.listHolds !== 'function' || typeof client.decide !== 'function') {
    throw new Error('MCPack: runApprovalConnector needs an approver client (createApproverClient).');
  }
  if (typeof receiver !== 'object' || receiver === null) {
    throw new Error('MCPack: runApprovalConnector needs receiver options { keyRing }.');
  }
  const keyRing = receiver.keyRing;
  const maxBodyBytes = receiver.maxBodyBytes ?? DEFAULT_CONNECTOR_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error('MCPack: the connector receiver maxBodyBytes must be a positive integer.');
  }
  // One seen map for the receiver's lifetime (18-14). A first check now refuses a bad ring or tolerance at startup.
  const seen = new Map<string, number>();
  const verify = (headers: HoldWebhookHeaders, body: Uint8Array | string) =>
    verifyHoldWebhook({
      headers,
      body,
      keyRing,
      seen,
      ...(receiver.toleranceSeconds === undefined ? {} : { toleranceSeconds: receiver.toleranceSeconds }),
      ...(receiver.now === undefined ? {} : { now: receiver.now }),
    });
  verify({}, '');

  const presented = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();

  /** The view, presented once per hold; a decision it returns is sent. A failure forgets the hold, so a retry presents it again. */
  const present = async (view: HoldView, event: HoldEvent | undefined): Promise<void> => {
    if (view.status !== 'pending' || presented.has(view.holdId)) return;
    presented.add(view.holdId);
    if (presented.size > PRESENTED_MAX) presented.delete(presented.values().next().value!);
    try {
      const ctx: ApprovalConnectorContext = Object.freeze({
        event,
        decide: (d: ApprovalConnectorDecision) =>
          client.decide(view.holdId, {
            decision: d?.decision,
            statementDigest: view.statementDigest,
            ...(d?.attestation === undefined ? {} : { attestation: d.attestation }),
          }),
      });
      const decision = await connector.present(view, ctx);
      if (decision === undefined) return;
      if (decision.decision !== 'approve' && decision.decision !== 'deny') {
        throw new TypeError("MCPack: an approval connector's decision must be 'approve' or 'deny'.");
      }
      const answer = await ctx.decide(decision);
      // Retried with the delivery, which presents the hold again only while it is pending.
      if (!answer.ok && retried(answer.reason)) throw new Error('MCPack: the decision can be retried later.');
    } catch (error: unknown) {
      presented.delete(view.holdId);
      throw error;
    }
  };

  /**
   * List every pending hold this approver may decide and present those not yet presented (after `missed`), except
   * those that already failed in this delivery. Every listed hold is tried; false when one failed.
   */
  const resync = async (failedHolds: ReadonlySet<string>): Promise<boolean> => {
    let ok = true;
    let cursor: string | undefined;
    do {
      const page = await client.listHolds({ status: 'pending', limit: 100, ...(cursor === undefined ? {} : { cursor }) });
      for (const view of page.holds) {
        if (failedHolds.has(view.holdId)) continue;
        await present(view, undefined).catch(() => (ok = false));
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return ok;
  };

  /** Handle every event, then resynchronise if `missed`. One failure doesn't stop the rest. */
  const process = async (events: readonly HoldEvent[], missed: number): Promise<{ ok: boolean; failed: readonly string[] }> => {
    const failed: string[] = [];
    const failedHolds = new Set<string>();
    for (const event of events) {
      try {
        if (event.type === 'hold.created') {
          if (presented.has(event.holdId)) continue;
          // Fetched with the connector's own token: what it can't see, it can't present (TM-65).
          const view = await client.getHold(event.holdId);
          if (view !== undefined) await present(view, event);
        } else {
          await connector.onEvent?.(event);
        }
      } catch {
        failed.push(event.eventId);
        if (event.type === 'hold.created') failedHolds.add(event.holdId);
      }
    }
    // A list that fails leaves ok false: the sender's retry carries `missed` again.
    const resynced = missed > 0 ? await resync(failedHolds).catch(() => false) : true;
    return { ok: failed.length === 0 && resynced, failed };
  };

  const receive = async (delivery: { readonly headers: HoldWebhookHeaders; readonly body: Uint8Array | string }): Promise<number> => {
    const verdict = verify(delivery?.headers ?? {}, delivery?.body ?? '');
    if (!verdict.ok) return 401;
    // Events seen before may still be being handled by another delivery, which may yet fail: not to be acknowledged.
    const unsettled = verdict.duplicates > 0 && inFlight.size > 0;
    const work = process(verdict.events, verdict.missed);
    inFlight.add(work);
    try {
      const { ok, failed } = await work;
      // The retry must process what failed again (18-14), and nothing else.
      for (const eventId of failed) seen.delete(eventId);
      return ok && !unsettled ? 204 : 500;
    } finally {
      inFlight.delete(work);
    }
  };

  const answer = (res: ServerResponse, status: number, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'cache-control': 'no-store', ...headers }).end();
  };

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      if (req.method !== 'POST') return answer(res, 405, { allow: 'POST', connection: 'close' });
      const read = await readLimitedBody(req, maxBodyBytes);
      if (!read.ok) {
        if (read.reason === 'too_large') return answer(res, 413, { connection: 'close' });
        res.destroy();
        return;
      }
      answer(res, await receive({ headers: req.headers, body: read.bytes }));
    })().catch(() => res.destroy());
  };

  return Object.freeze({
    listener,
    receive,
    idle: async () => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  });
}
