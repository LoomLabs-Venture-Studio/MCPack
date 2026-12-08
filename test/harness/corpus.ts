/**
 * The shared benchmark corpus: the deterministic 50-tool synthetic surface
 * (first written for test/harness/perf-bench.ts, copied by the Phase 16
 * spike) and the Phase 16 W1 workload (a no-op tool and its arguments).
 *
 * One module, so perf-bench and the latency harness measure the same tool
 * surface and the spike's numbers stay comparable.
 *
 * @since v2.0 (Phase 17)
 */

import type { Tool } from '@modelcontextprotocol/server';

const RESOURCES = [
  'customer', 'invoice', 'subscription', 'payment', 'product', 'price',
  'refund', 'coupon', 'transfer', 'payout', 'charge', 'dispute',
  'session', 'webhook', 'token', 'method', 'plan', 'usage',
  'discount', 'event', 'capability', 'order', 'tax', 'shipping', 'document',
];
const ACTIONS = ['create', 'list', 'retrieve', 'update', 'delete', 'cancel'];

/**
 * Deterministic synthetic corpus. Each tool has a name like
 * `<action>_<resource>`, a realistic description, and a small inputSchema
 * with three properties. Cycles through the resource/action grid for stable
 * ordering.
 */
export function buildSyntheticTools(count = 50): Tool[] {
  const tools: Tool[] = [];
  let i = 0;
  while (tools.length < count) {
    const resource = RESOURCES[i % RESOURCES.length]!;
    const action = ACTIONS[Math.floor(i / RESOURCES.length) % ACTIONS.length]!;
    const name = `${action}_${resource}`;
    const description = `${action[0]!.toUpperCase()}${action.slice(1)} a ${resource} record. Useful when working with Stripe-style ${resource} resources for billing, subscription management, or transactional flows.`;
    const inputSchema: Tool['inputSchema'] = {
      type: 'object',
      properties: {
        [`${resource}_id`]: { type: 'string', description: `${resource} identifier` },
        amount: { type: 'number', description: 'Amount in smallest currency unit' },
        currency: { type: 'string', description: 'ISO 4217 currency code' },
      },
      required: action === 'create' ? ['amount', 'currency'] : [`${resource}_id`],
    };
    tools.push({ name, description, inputSchema });
    i++;
  }
  return tools;
}

/** The W1 workload's no-op tool (Phase 16 latency benchmark). */
export const BENCH_TOOL: Tool = {
  name: 'bench_noop',
  description: 'Benchmark no-op tool that records a payment note.',
  inputSchema: {
    type: 'object',
    required: ['customer_id', 'amount'],
    properties: {
      customer_id: { type: 'string' },
      amount: { type: 'integer' },
      currency: { type: 'string' },
      note: { type: 'string' },
      idem: { type: 'string' },
    },
  },
};

/** What the no-op tool returns: about 50 bytes of text. */
export const NOOP_TEXT = 'ok: recorded benchmark call, nothing else happened.';

/** Serialized size of `w1Args(1)`; the harness checks it at start-up. */
export const W1_ARG_BYTES = 161;

/**
 * W1's call arguments for call `i`: 161 bytes of JSON for i = 1 (162 to 165
 * as the counter grows).
 */
export function w1Args(i: number): { customer_id: string; amount: number; currency: string; note: string; idem: string } {
  return {
    customer_id: `cus_${String(i).padStart(10, '0')}`,
    amount: 1000 + (i % 97),
    currency: 'usd',
    note: 'phase16 benchmark payload padding to reach about two hundred bytes of json',
    idem: `op-${i}`,
  };
}
