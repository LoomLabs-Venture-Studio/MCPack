/**
 * What the example's agent sends (D-20-08; draft 3.9): its arguments and the `_meta` of each request, in one place,
 * so the end-to-end run (`run.ts`) and the byte-identity test (`test/watch-bytes.test.ts`, which sends the same
 * requests to the counting upstream with and without the gate) make the same requests.
 *
 * Every request carries an extension key, a valid `traceparent`, a `tracestate` and a `baggage`, each value unique
 * to its request (`agentMeta`), so a key the SDK also sets is told apart by value. The end-to-end run also sends two
 * keys of MCPack's own with each (`agentOwnKeys`), which no gate may pass on.
 */

/** The invoice the agent looks up. */
export const LOOKUP = { invoice_id: 'inv_1002' };
/** A refund with no plan: under the rulebook, `plan.required`. A watch gate forwards it and records `wouldBe`. */
export const UNPLANNED_REFUND = { invoice_id: 'inv_1001', amount: 1_500 };
/** A refund under the plan, under the approval threshold. */
export const SMALL_REFUND = { invoice_id: 'inv_1001', amount: 2_500 };
/**
 * Over the rulebook's approval threshold for issue_refund (10,000 cents): enforce mode holds it for finance; a watch
 * gate forwards it at once. The keys are in this order on purpose: it is not the canonical order (`amount`, then
 * `invoice_id`), so a call forwarded as sent and a call forwarded in canonical form differ.
 */
export const LARGE_REFUND = { invoice_id: 'inv_1002', amount: 25_000 };

/** A 32-digit hex trace ID and a 16-digit span ID, neither all zero, derived from `n` (1 or more). */
const traceId = (n: number): string => n.toString(16).padStart(32, '0');
const spanId = (n: number): string => (n + 0xabc0).toString(16).padStart(16, '0');

/** The `_meta` of the agent's `n`th request (from 1): an extension key, a valid `traceparent`, a `tracestate` and a `baggage`, every value unique to `n`. */
export function agentMeta(n: number): Record<string, unknown> {
  return {
    'e2e-agent/note': `request ${n}: the agent's own _meta`,
    traceparent: `00-${traceId(n)}-${spanId(n)}-01`,
    tracestate: `e2e=r${n}`,
    baggage: `e2e.request=${n}`,
  };
}

/** Keys of MCPack's own that the agent chooses values for (`n` as above): no gate may pass them on, and none may arrive in place of MCPack's. */
export function agentOwnKeys(n: number): Record<string, unknown> {
  return {
    'mcpack/execution-id': `exe_chosen_by_the_agent_${n}`,
    'mcpack/idempotency-key': `idk_chosen_by_the_agent_${n}`,
  };
}

/** Whether `key` is one the gate never passes on, in either mode: MCPack's own family or the MCP-reserved prefix. */
export function isAlwaysStripped(key: string): boolean {
  const prefix = key.includes('/') ? key.slice(0, key.indexOf('/')) : key;
  const labels = prefix.toLowerCase().split('.');
  return key.toLowerCase().startsWith('mcpack') || labels.includes('mcpack') || labels.includes('mcp') || labels.includes('modelcontextprotocol');
}

/**
 * The `_meta` a watch gate forwards of `meta`: every key but the ones always stripped, as sent, in the order sent (draft
 * 3.2: in watch every other key goes on, even one enforce would drop). `undefined` when nothing is left.
 */
export function forwardedMeta(meta: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const kept = Object.entries(meta).filter(([key]) => !isAlwaysStripped(key) && key !== 'progressToken');
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}
