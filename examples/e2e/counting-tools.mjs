/**
 * The example upstream's two tools and its ledger, shared by `counting-upstream.mjs` (stdio) and
 * `https-upstream.mjs` (HTTPS). See the first of those for the ledger and the self-tests.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, statSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';

const INVOICE_ID = {
  type: 'string',
  maxLength: 8,
  pattern: '^inv_[0-9]{4}$',
  description: 'The invoice ID, for example inv_1001',
};

const TOOLS = [
  {
    name: 'lookup_invoice',
    description: "Look up an invoice by its ID: the customer, the amount in cents and whether it is paid.",
    inputSchema: {
      type: 'object',
      properties: { invoice_id: INVOICE_ID },
      required: ['invoice_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'issue_refund',
    description: 'Refund part or all of a paid invoice to the customer. The amount is in cents.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_id: INVOICE_ID,
        amount: { type: 'integer', minimum: 1, maximum: 10000000, description: 'The amount to refund, in cents' },
      },
      required: ['invoice_id', 'amount'],
      additionalProperties: false,
    },
  },
];

/** The invoices this upstream knows: test data only. */
const INVOICES = {
  inv_1001: { customer: 'cus_ada', amount: 4200, paid: true },
  inv_1002: { customer: 'cus_grace', amount: 31000, paid: true },
};

/** The rulebook's approval threshold for `issue_refund`, in cents (manifest.json): a refund over it is the large refund. */
const APPROVAL_THRESHOLD = 10_000;

/** Whether this call is the large refund: over the threshold, or run by MCPack on approval (it carries MCPack's execution ID). */
const isLargeRefund = (params) =>
  params._meta?.['mcpack/execution-id'] !== undefined ||
  (params.name === 'issue_refund' && typeof params.arguments?.amount === 'number' && params.arguments.amount > APPROVAL_THRESHOLD);

/**
 * One upstream's state (its ledger counts and the self-test it plays), and `newServer()`, which builds an SDK server
 * over it: the stdio upstream builds one, the HTTPS one builds one for each request.
 */
export function createCountingUpstream({ ledger, journal, fault }) {
  const deliverTwice = fault === 'deliver-twice';
  const evidenceAfterDelivery = fault === 'evidence-after-delivery';
  const freshRunKey = fault === 'fresh-run-key';
  let deliveries = 0;
  /** The last large refund, for `deliver-at-shutdown`. */
  let lastLarge;
  /** The journal's size noted at the previous delivery, for `evidence-after-delivery`. */
  let previousJournalBytes = 0;

  /** Append one delivery to the ledger, before the call is answered; `journalBytes` when the journal is known. */
  function record(params, journalBytes) {
    if (ledger === undefined) return;
    deliveries += 1;
    const meta =
      freshRunKey && isLargeRefund(params)
        ? { ...params._meta, 'mcpack/idempotency-key': randomUUID() }
        : params._meta;
    const line = {
      n: deliveries,
      tool: params.name,
      arguments: params.arguments ?? null,
      ...(meta === undefined ? {} : { _meta: meta }),
      ...(journalBytes === undefined ? {} : { journalBytes }),
    };
    appendFileSync(ledger, `${JSON.stringify(line)}\n`);
  }

  function newServer() {
    const server = new Server({ name: 'counting-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler('tools/list', () => ({ tools: TOOLS }));

    server.setRequestHandler('tools/call', (request) => {
      const params = request.params;
      const large = isLargeRefund(params);
      // The journal's size now, as the call arrives: its authorized record must already be in these bytes.
      const journalBytes = journal === undefined ? undefined : statSync(journal).size;
      record(params, evidenceAfterDelivery && large ? previousJournalBytes : journalBytes);
      previousJournalBytes = journalBytes ?? 0;
      if (large) lastLarge = params;
      if (deliverTwice && large) record(params, journalBytes);
      const args = params.arguments ?? {};
      const invoice = typeof args.invoice_id === 'string' && Object.hasOwn(INVOICES, args.invoice_id) ? INVOICES[args.invoice_id] : undefined;
      if (params.name === 'lookup_invoice' && invoice !== undefined) {
        return { content: [{ type: 'text', text: JSON.stringify({ invoice_id: args.invoice_id, ...invoice }) }] };
      }
      if (params.name === 'issue_refund' && invoice !== undefined) {
        return { content: [{ type: 'text', text: `Refunded ${args.amount} cents on ${args.invoice_id} (delivery ${deliveries} at this upstream).` }] };
      }
      return { content: [{ type: 'text', text: `No such invoice or tool.` }], isError: true };
    });

    return server;
  }

  return {
    newServer,
    /** `deliver-at-shutdown`: record the large refund once more. */
    deliverLastLargeAgain() {
      if (lastLarge !== undefined) record(lastLarge);
    },
  };
}
