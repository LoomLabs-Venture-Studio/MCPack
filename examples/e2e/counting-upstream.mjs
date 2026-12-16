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
 * With `--journal=<file>`, the gate's journal file, each line also notes the
 * journal's size when the call arrived (`journalBytes`). The gate writes a
 * call's `authorized` evidence record before the call may run, so the
 * journal file up to that size already holds it: the auditor checks that
 * with `mcpack journal verify` on a copy of those bytes. That shows the record
 * was written to the file, not that it was fsynced.
 *
 * Self-tests of the example's checks, chosen by `MCPACK_E2E_FAULT` in its
 * environment. Each makes the run fail. Four of them act on "the large
 * refund": the one call the example makes over the rulebook's approval
 * threshold (`issue_refund` for more than 10,000 cents), which a watch gate
 * forwards at once and an enforce gate holds and runs on approval (a call
 * that carries MCPack's `mcpack/execution-id`). The upstream tells it by
 * either mark, so the same faults serve both modes:
 * - `deliver-twice`: it records the large refund twice, as if the gate had
 *   sent it twice;
 * - `deliver-at-shutdown`: when its stdin ends (the gate stopping), it
 *   records the large refund again, as if something had delivered it a second
 *   time during the shutdown;
 * - `evidence-after-delivery`: for the large refund, it notes the journal's
 *   size from its previous delivery, as if the gate had delivered the call
 *   before writing its `authorized` record;
 * - `fresh-run-key`: for the large refund, it records a fresh random
 *   `mcpack/idempotency-key`, a key MCPack didn't make (a watch gate sends
 *   none; an enforce gate sends the hold's own);
 * - `stderr-error-line`: when its stdin ends (the gate stopping), it writes
 *   an MCPack shutdown error line to its stderr, which is the gate's.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, statSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

/** The value of `--<name>=<value>`, or undefined. */
const option = (name) => {
  const arg = process.argv.slice(2).find((given) => given.startsWith(`--${name}=`));
  return arg === undefined ? undefined : arg.slice(`--${name}=`.length);
};
const ledger = option('ledger');
const journal = option('journal');
const fault = process.env.MCPACK_E2E_FAULT;
const deliverTwice = fault === 'deliver-twice';
const deliverAtShutdown = fault === 'deliver-at-shutdown';
const evidenceAfterDelivery = fault === 'evidence-after-delivery';
const freshRunKey = fault === 'fresh-run-key';
const stderrErrorLine = fault === 'stderr-error-line';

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
/** The last large refund, for `deliver-at-shutdown`. */
let lastLarge;
/** The journal's size noted at the previous delivery, for `evidence-after-delivery`. */
let previousJournalBytes = 0;

/** The rulebook's approval threshold for `issue_refund`, in cents (manifest.json): a refund over it is the large refund. */
const APPROVAL_THRESHOLD = 10_000;

/** Whether this call is the large refund: over the threshold, or run by MCPack on approval (it carries MCPack's execution ID). */
const isLargeRefund = (params) =>
  params._meta?.['mcpack/execution-id'] !== undefined ||
  (params.name === 'issue_refund' && typeof params.arguments?.amount === 'number' && params.arguments.amount > APPROVAL_THRESHOLD);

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

// The gate ends this process's stdin when it stops (proxy mode's close: stdin, then SIGTERM, then SIGKILL).
if (deliverAtShutdown) {
  process.stdin.once('end', () => {
    if (lastLarge !== undefined) record(lastLarge);
  });
}
if (stderrErrorLine) {
  process.stdin.once('end', () => {
    process.stderr.write('MCPack: at shutdown, the final drain failed (a self-test of the example); the shutdown went on.\n');
  });
}

await server.connect(new StdioServerTransport());
