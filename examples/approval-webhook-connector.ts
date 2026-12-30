/**
 * A reference approval connector (D-18-05): a webhook receiver that shows each
 * pending hold on an approval screen and sends the person's decision back
 * through the approver API. A chat app, a ticket queue or an internal tool
 * fits the same shape: replace the stub screen.
 *
 * How it fits together:
 *
 * 1. The deployment sends signed hold events to this receiver
 *    (`holdEvents.webhooks: [{ url, scope: { tenant, roles } }]`) and serves
 *    the approver API (`createApproverListener()`).
 * 2. `runApprovalConnector` checks each delivery with the deployment's webhook
 *    key (shared with this receiver), fetches the hold's view through the
 *    approver API with this connector's own approver token, and hands it to
 *    `present`.
 * 3. The screen shows a card and answers now, or later through the `decide`
 *    function it was given. The decision goes back through the approver API,
 *    bound to the statement the card showed.
 *
 * An event never approves anything: a forged one fails the signature check,
 * and even a genuine one only names a hold, which this connector can see and
 * decide only with its own token.
 *
 * It imports only the package's public entry, as your project would
 * (`test/examples-guard.test.ts` keeps every example to the public API).
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApproverClient, runApprovalConnector } from '@llvs/mcpack';
import type {
  ApprovalConnector,
  ApprovalConnectorReceiver,
  ApproverClientOptions,
  HoldEvent,
  HoldView,
  KeyRing,
} from '@llvs/mcpack';

// ─── What a screen shows ────────────────────────────────────────────────────────

/**
 * One hold as an approval card. Every string comes from the view's display
 * fields, whose invisible and BiDi characters MCPack already wrote as visible
 * escapes: `requestDisplay`, never `request`; `requester`, never
 * `requesterExact`. The agent's own words are labelled as such and decide
 * nothing.
 */
export interface ApprovalCard {
  readonly holdId: string;
  readonly title: string;
  /** The facts the gate computed (target, measure, effect…), one `name: value` line each. */
  readonly facts: readonly string[];
  /** Exactly what will run, as display text; absent for a plan hold. */
  readonly request: string | undefined;
  readonly requestedBy: string | undefined;
  /** The agent's own description of its goal: untrusted, shown apart from the facts. */
  readonly agentSays: string | undefined;
  readonly expiresAt: number | undefined;
  /** This approver would be refused as approving their own request. */
  readonly selfApproval: boolean;
}

/** Build the card from a view. */
export function approvalCard(view: HoldView): ApprovalCard {
  const facts = Object.entries(view.statement?.facts ?? {}).map(([name, value]) =>
    typeof value === 'object' ? `${name}: (shortened, ${value.bytes} bytes)` : `${name}: ${String(value)}`,
  );
  const who = view.requester;
  return {
    holdId: view.holdId,
    title: `${view.tool} (${view.kind} hold)`,
    facts,
    request: view.requestDisplay,
    requestedBy: who === undefined ? undefined : `${who.subject} via ${who.clientId ?? 'unknown client'} (${who.issuer})`,
    agentSays: view.agentStatement,
    expiresAt: view.statement?.expiresAt,
    selfApproval: view.selfApproval,
  };
}

// ─── A stub screen ──────────────────────────────────────────────────────────────

/** An approval screen: show a card and answer now, or keep `decide` and answer when the person does. */
export interface ApprovalScreen {
  show(card: ApprovalCard, decide: (answer: 'approve' | 'deny') => Promise<void>): Promise<'approve' | 'deny' | undefined>;
  /** A hold's later events: decided elsewhere, completed, expired. */
  update(holdId: string, event: HoldEvent): void;
  /** Something the person should know about a decision sent later. */
  note(holdId: string, text: string): void;
}

/**
 * A stub screen that keeps cards in memory. `policy` answers a card at once
 * (a test, a demo); without one, cards wait in `pending` for `answer()`.
 */
export function stubScreen(policy?: (card: ApprovalCard) => 'approve' | 'deny' | undefined) {
  const cards: ApprovalCard[] = [];
  const updates: { readonly holdId: string; readonly type: HoldEvent['type']; readonly status: HoldEvent['status'] }[] = [];
  const pending = new Map<string, (answer: 'approve' | 'deny') => Promise<void>>();
  const notes: { readonly holdId: string; readonly text: string }[] = [];
  const screen: ApprovalScreen = {
    async show(card, decide) {
      cards.push(card);
      const answer = card.selfApproval ? undefined : policy?.(card);
      if (answer === undefined) pending.set(card.holdId, decide);
      return answer;
    },
    update(holdId, event) {
      updates.push({ holdId, type: event.type, status: event.status });
      if (event.type !== 'hold.created') pending.delete(holdId);
    },
    note(holdId, text) {
      notes.push({ holdId, text });
    },
  };
  return {
    screen,
    cards,
    updates,
    notes,
    /** The person answers a waiting card. */
    async answer(holdId: string, answer: 'approve' | 'deny'): Promise<void> {
      const decide = pending.get(holdId);
      if (decide === undefined) throw new Error('No card is waiting for that hold.');
      pending.delete(holdId);
      await decide(answer);
    },
  };
}

// ─── The connector ──────────────────────────────────────────────────────────────

/** The connector: each pending hold becomes a card; the screen's answer is the decision. */
export function screenConnector(screen: ApprovalScreen): ApprovalConnector {
  return {
    async present(view, ctx) {
      const answer = await screen.show(approvalCard(view), async (later) => {
        const sent = await ctx.decide({ decision: later });
        // A later version may add reasons (both lists are open), so no reason is read as "the call did not run":
        // the person is told to read the hold again before deciding anything.
        const reason = sent.ok ? sent.refusal : sent.reason;
        if (reason !== undefined) screen.note(view.holdId, `Check this hold before deciding again: the answer was "${reason}".`);
      });
      return answer === undefined ? undefined : { decision: answer };
    },
    onEvent(event) {
      screen.update(event.holdId, event);
    },
  };
}

/** Where the receiver listens, and how it reaches the approver API. */
export interface ApprovalWebhookConnectorOptions {
  readonly screen: ApprovalScreen;
  /** The deployment's webhook key ring, shared with this receiver. */
  readonly webhookKeyRing: KeyRing;
  /** The approver API (its socket or URL) and this connector's own approver token. */
  readonly approver: ApproverClientOptions;
  /** Default 127.0.0.1 and any free port. Anything but loopback belongs behind a TLS-terminating proxy. */
  readonly host?: string;
  readonly port?: number;
  /** The receiver's clock, in milliseconds; default `Date.now`. */
  readonly now?: () => number;
}

/** Start the receiver: the webhook URL to configure, the receiver, and how to stop it. */
export async function startApprovalWebhookConnector(options: ApprovalWebhookConnectorOptions): Promise<{
  readonly url: string;
  readonly receiver: ApprovalConnectorReceiver;
  close(): Promise<void>;
}> {
  const receiver = runApprovalConnector({
    connector: screenConnector(options.screen),
    client: createApproverClient(options.approver),
    receiver: { keyRing: options.webhookKeyRing, ...(options.now === undefined ? {} : { now: options.now }) },
  });
  const server = createServer(receiver.listener);
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve));
  const { address, port } = server.address() as AddressInfo;
  return {
    url: `http://${address.includes(':') ? `[${address}]` : address}:${port}/mcpack/hold-events`,
    receiver,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await receiver.idle();
    },
  };
}
