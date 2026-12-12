/**
 * The counting upstream's ledger, and the check the example's driver makes on
 * it (D-20-08).
 *
 * `counting-upstream.mjs` appends one JSON line per `tools/call` it receives,
 * before it answers:
 *
 * ```json
 * {"n":3,"tool":"issue_refund","arguments":{"amount":25000,"invoice_id":"inv_1002"},"_meta":{"mcpack/execution-id":"…","mcpack/idempotency-key":"…"}}
 * ```
 *
 * `arguments` and `_meta` are exactly what arrived (`_meta` only when the
 * request had one). The ledger counts deliveries, not effects: an upstream
 * that deduplicated by idempotency key couldn't hide a second run from it.
 */
import { existsSync, readFileSync } from 'node:fs';

/** One `tools/call` the upstream received. */
export interface Delivery {
  /** Its position in the ledger, from 1. */
  readonly n: number;
  readonly tool: string;
  readonly arguments: unknown;
  /** The request's `_meta`, when it had one. */
  readonly _meta?: Readonly<Record<string, unknown>>;
}

/** The `_meta` keys MCPack sends on a run it starts itself (a held call run on approval), sorted. */
export const RUN_META_KEYS: readonly string[] = Object.freeze(['mcpack/execution-id', 'mcpack/idempotency-key']);

const DELIVERY_KEYS: ReadonlySet<string> = new Set(['n', 'tool', 'arguments', '_meta']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * RFC 8785-style canonical JSON for plain data: object keys sorted by UTF-16
 * code unit at every depth, no whitespace. Enough for the example's
 * arguments (strings and safe integers); throws on anything JSON can't carry
 * exactly.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: a number that is not finite has no canonical JSON form.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} has no canonical JSON form.`);
}

/** The deliveries in a ledger's text. A line that isn't a delivery fails the whole ledger: it is never skipped. */
export function parseLedger(text: string): readonly Delivery[] {
  const deliveries: Delivery[] = [];
  const rows = text.split('\n');
  if (rows[rows.length - 1] === '') rows.pop();
  rows.forEach((row, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch {
      parsed = undefined;
    }
    const valid =
      isRecord(parsed) &&
      Object.keys(parsed).every((key) => DELIVERY_KEYS.has(key)) &&
      Number.isSafeInteger(parsed.n) &&
      typeof parsed.tool === 'string' &&
      'arguments' in parsed &&
      (!('_meta' in parsed) || isRecord(parsed._meta));
    if (!valid) throw new Error(`ledger line ${index + 1} isn't a delivery record.`);
    deliveries.push(parsed as unknown as Delivery);
  });
  return deliveries;
}

/** The deliveries in a ledger file; none when the upstream hasn't written it yet. */
export function readLedger(file: string): readonly Delivery[] {
  return existsSync(file) ? parseLedger(readFileSync(file, 'utf8')) : [];
}

/** What one delivery should be. */
export interface ExpectedDelivery {
  readonly tool: string;
  /** The arguments the agent sent, without `plan_handle`: what the tool should receive. They name the invoice. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** True for a held call MCPack ran on approval; false for a direct call. */
  readonly ranOnApproval: boolean;
}

export type DeliveryCheck = { readonly ok: true; readonly delivery: Delivery } | { readonly ok: false; readonly problem: string };

/**
 * Checks the one delivery of `expected.tool` for `expected.arguments.invoice_id`:
 *
 * - exactly one such delivery (a second is a second run, none is a lost one);
 * - its `arguments`, as received, byte-equal to the canonical JSON of what the
 *   agent sent: the gate forwards its validated canonical copy, never the
 *   caller's `plan_handle`;
 * - on a run on approval, `_meta` holding exactly MCPack's two run keys, each
 *   a non-empty string; on a direct call, no `_meta` at all (the caller's
 *   `_meta` never reaches the upstream).
 */
export function checkDelivery(deliveries: readonly Delivery[], expected: ExpectedDelivery): DeliveryCheck {
  const invoice = expected.arguments.invoice_id;
  if (typeof invoice !== 'string') throw new TypeError('checkDelivery: the expected arguments must name an invoice_id.');
  const what = `${expected.tool} for ${invoice}`;
  const matching = deliveries.filter(
    (delivery) => delivery.tool === expected.tool && isRecord(delivery.arguments) && delivery.arguments.invoice_id === invoice,
  );
  if (matching.length !== 1) return { ok: false, problem: `${what} was delivered ${matching.length} times, not once` };
  const delivery = matching[0]!;
  const received = JSON.stringify(delivery.arguments);
  const canonical = canonicalJson(expected.arguments);
  if (received !== canonical) return { ok: false, problem: `${what} arrived with arguments ${received}, not the canonical ${canonical}` };
  const meta = delivery._meta;
  if (!expected.ranOnApproval) {
    return meta === undefined ? { ok: true, delivery } : { ok: false, problem: `${what} carried _meta, but it was a direct call` };
  }
  if (meta === undefined) return { ok: false, problem: `${what} carried no _meta, but MCPack ran it on approval` };
  const keys = Object.keys(meta).sort();
  if (JSON.stringify(keys) !== JSON.stringify(RUN_META_KEYS)) {
    return { ok: false, problem: `${what} carried _meta keys ${JSON.stringify(keys)}, not exactly ${JSON.stringify(RUN_META_KEYS)}` };
  }
  if (!keys.every((key) => typeof meta[key] === 'string' && meta[key] !== '')) {
    return { ok: false, problem: `${what} carried an empty or non-string MCPack _meta value` };
  }
  return { ok: true, delivery };
}
