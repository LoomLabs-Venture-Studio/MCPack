/**
 * The example's upstream (D-20-08): a real SDK 2.x MCP server over stdio, the
 * server MCPack's proxy mode puts its gate in front of. Two tools:
 * `lookup_invoice` (a read) and `issue_refund` (an amount in cents).
 *
 * It keeps a ledger: every `tools/call` it receives is appended to the file
 * given by `--ledger=<file>` before it answers, one JSON line each, with the
 * tool, the exact `arguments` and the `_meta` as they arrived (see
 * `ledger.ts`). The ledger counts deliveries, not effects: nothing here
 * deduplicates, so a second run of a held call would show as a second line.
 * Without `--ledger` it records nothing (as when `mcpack manifest pins` starts
 * it only to list its tools).
 *
 * A self-test of the example's checks: with `MCPACK_E2E_FAULT=deliver-twice`
 * in its environment, it records a call MCPack runs on approval twice, as if
 * the gate had sent it twice. The run must then fail.
 */
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

const ledgerArg = process.argv.slice(2).find((arg) => arg.startsWith('--ledger='));
const ledger = ledgerArg === undefined ? undefined : ledgerArg.slice('--ledger='.length);
const deliverTwice = process.env.MCPACK_E2E_FAULT === 'deliver-twice';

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

let deliveries = 0;

/** Append one delivery to the ledger, before the call is answered. */
function record(params) {
  if (ledger === undefined) return;
  deliveries += 1;
  const line = {
    n: deliveries,
    tool: params.name,
    arguments: params.arguments ?? null,
    ...(params._meta === undefined ? {} : { _meta: params._meta }),
  };
  appendFileSync(ledger, `${JSON.stringify(line)}\n`);
}

const server = new Server({ name: 'counting-upstream', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler('tools/list', () => ({ tools: TOOLS }));

server.setRequestHandler('tools/call', (request) => {
  const params = request.params;
  record(params);
  if (deliverTwice && params._meta?.['mcpack/execution-id'] !== undefined) record(params);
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

await server.connect(new StdioServerTransport());
