/**
 * The 50-tool synthetic corpus and query list from test/harness/perf-bench.ts,
 * copied (same algorithm, same order) so spike numbers are comparable with the
 * v1.1 perf harness. Percentile method is also the same (floor index).
 */
export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const RESOURCES = [
  'customer', 'invoice', 'subscription', 'payment', 'product', 'price',
  'refund', 'coupon', 'transfer', 'payout', 'charge', 'dispute',
  'session', 'webhook', 'token', 'method', 'plan', 'usage',
  'discount', 'event', 'capability', 'order', 'tax', 'shipping', 'document',
];
const ACTIONS = ['create', 'list', 'retrieve', 'update', 'delete', 'cancel'];

export function buildSyntheticTools(count = 50): ToolDef[] {
  const tools: ToolDef[] = [];
  let i = 0;
  while (tools.length < count) {
    const resource = RESOURCES[i % RESOURCES.length]!;
    const action = ACTIONS[Math.floor(i / RESOURCES.length) % ACTIONS.length]!;
    const name = `${action}_${resource}`;
    const description = `${action[0]!.toUpperCase()}${action.slice(1)} a ${resource} record. Useful when working with Stripe-style ${resource} resources for billing, subscription management, or transactional flows.`;
    tools.push({
      name,
      description,
      inputSchema: {
        type: 'object',
        properties: {
          [`${resource}_id`]: { type: 'string', description: `${resource} identifier` },
          amount: { type: 'number', description: 'Amount in smallest currency unit' },
          currency: { type: 'string', description: 'ISO 4217 currency code' },
        },
        required: action === 'create' ? ['amount', 'currency'] : [`${resource}_id`],
      },
    });
    i++;
  }
  return tools;
}

export const QUERIES = [
  'create a new customer record',
  'list recent invoices',
  'cancel a subscription for a buyer',
  'issue a refund on a recent payment',
  'find products with a given price',
  'set up recurring billing',
  'show all coupons',
  'create a payment intent for a charge',
  'list all webhooks configured',
  'retrieve a single invoice by id',
];

export function percentile(samples: number[], pct: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length))]!;
}

export function summarize(samples: number[]) {
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { n: samples.length, p50: r(percentile(samples, 50)), p95: r(percentile(samples, 95)), p99: r(percentile(samples, 99)), p999: r(percentile(samples, 99.9)), max: r(Math.max(...samples)) };
}

/** ~200 bytes of JSON arguments for the W1 gated-call workload. */
export function w1Args(i: number) {
  return { customer_id: `cus_${String(i).padStart(10, '0')}`, amount: 1000 + (i % 97), currency: 'usd', note: 'phase16 benchmark payload padding to reach about two hundred bytes of json', idem: `op-${i}` };
}
