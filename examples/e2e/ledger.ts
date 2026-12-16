/**
 * The counting upstream's ledger, and the check the example's driver makes on
 * it (D-20-08).
 *
 * `counting-upstream.mjs` appends one JSON line per `tools/call` it receives,
 * before it answers:
 *
 * ```json
 * {"n":3,"tool":"issue_refund","arguments":{"amount":25000,"invoice_id":"inv_1002"},"_meta":{"mcpack/execution-id":"…","mcpack/idempotency-key":"…"},"journalBytes":40613}
 * ```
 *
 * `arguments` and `_meta` are exactly what arrived (`_meta` only when the
 * request had one). `journalBytes` is the size of the gate's journal file
 * when the call arrived (only when the upstream was told where it is), so an
 * auditor can check that the call's `authorized` record was already in it.
 * The ledger counts deliveries, not effects: an upstream that deduplicated by
 * idempotency key couldn't hide a second run from it.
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
  /** The gate's journal file's size in bytes when the call arrived, before it was answered; when the upstream was given `--journal`. */
  readonly journalBytes?: number;
}

/** The `_meta` keys MCPack sends on a run it starts itself (a held call run on approval), sorted. */
export const RUN_META_KEYS: readonly string[] = Object.freeze(['mcpack/execution-id', 'mcpack/idempotency-key']);

/**
 * The formats of MCPack's two run values (read from `src/`: `exe_` plus 128 random bits in base64url,
 * `src/approvals/run.ts`; `mcpack-idk2-` plus 128 random bits in base64url, chosen once when the hold was
 * admitted and stored with it, `src/holds/admit.ts`, so every attempt of the run sends the same key).
 */
const RUN_META_FORMATS: Readonly<Record<string, RegExp>> = Object.freeze({
  'mcpack/execution-id': /^exe_[A-Za-z0-9_-]{22}$/,
  'mcpack/idempotency-key': /^mcpack-idk2-[A-Za-z0-9_-]{22}$/,
});

const DELIVERY_KEYS: ReadonlySet<string> = new Set(['n', 'tool', 'arguments', '_meta', 'journalBytes']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A lone (unpaired) UTF-16 surrogate: with the `u` flag, a valid pair is one code point and doesn't match. */
const LONE_SURROGATE = /\p{Cs}/u;

/** A string's JSON text, for a value or a name; a lone surrogate is refused, never escaped (RFC 8785 §3.2.2.2). */
function canonicalString(value: string): string {
  if (LONE_SURROGATE.test(value)) {
    throw new TypeError('canonicalise: a string with a lone (unpaired) UTF-16 surrogate has no canonical JSON form (RFC 8785 refuses it).');
  }
  return JSON.stringify(value);
}

/**
 * The example's own JCS (RFC 8785) implementation, kept free of dependencies
 * on purpose: an auditor can copy this file and check a ledger without
 * MCPack. Object keys are sorted by UTF-16 code unit at every depth, with no
 * whitespace, and numbers are written as JavaScript writes them. It covers
 * the example's arguments (strings and safe integers), and throws on anything
 * RFC 8785 can't carry exactly: a number that isn't finite, `undefined`, a
 * bigint, a function, a symbol, and a string or a name with a lone UTF-16
 * surrogate, which RFC 8785 refuses rather than escapes.
 */
export function canonicalise(value: unknown): string {
  if (typeof value === 'string') return canonicalString(value);
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalise: a number that is not finite has no canonical JSON form.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalise(item)).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${canonicalString(key)}:${canonicalise(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`canonicalise: a ${typeof value} has no canonical JSON form.`);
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
      (!('_meta' in parsed) || isRecord(parsed._meta)) &&
      (!('journalBytes' in parsed) || (Number.isSafeInteger(parsed.journalBytes) && (parsed.journalBytes as number) >= 0));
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
  /** The `_meta` the caller sent with its calls, if any: none of its values may arrive in place of MCPack's. */
  readonly callerMeta?: Readonly<Record<string, unknown>>;
}

export type DeliveryCheck = { readonly ok: true; readonly delivery: Delivery } | { readonly ok: false; readonly problem: string };

/**
 * Checks the one delivery of `expected.tool` for `expected.arguments.invoice_id`:
 *
 * - exactly one such delivery (a second is a second run, none is a lost one);
 * - its `arguments`, as received, byte-equal to the canonical JSON of what the
 *   agent sent: the gate forwards its validated canonical copy, never the
 *   caller's `plan_handle`;
 * - on a run on approval, `_meta` holding exactly MCPack's two run keys, none
 *   the value the caller sent under that key (`callerMeta`), each in MCPack's
 *   format: `exe_` and `mcpack-idk2-` followed by 22 base64url characters; on a direct call, no `_meta` at all. So the caller's
 *   `_meta` never reaches the upstream, which the run shows only when the
 *   caller sends one.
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
  const canonical = canonicalise(expected.arguments);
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
  const callerMeta = expected.callerMeta ?? {};
  const passedOn = keys.find((key) => Object.hasOwn(callerMeta, key) && meta[key] === callerMeta[key]);
  if (passedOn !== undefined) return { ok: false, problem: `${what} carried the caller's own _meta value for ${passedOn}, not MCPack's` };
  const malformed = keys.find((key) => typeof meta[key] !== 'string' || !RUN_META_FORMATS[key]!.test(meta[key]));
  if (malformed !== undefined) {
    return { ok: false, problem: `${what} carried a ${malformed} that isn't in MCPack's format (${String(RUN_META_FORMATS[malformed])}): ${JSON.stringify(meta[malformed])}` };
  }
  return { ok: true, delivery };
}

// ─── Watch mode (21A-24b; draft 3.9) ───────────────────────────────────────────

/** What one delivery should be when a watch gate forwarded the call. */
export interface ExpectedWatchDelivery {
  readonly tool: string;
  /** The arguments the agent sent, in the order sent and without `plan_handle`: what the upstream receives from a watch gate (draft 2.4). `undefined`: none were sent. */
  readonly arguments: Readonly<Record<string, unknown>> | undefined;
  /** The `_meta` a watch gate forwards of the request's (`forwardedMeta` in `requests.ts`); `undefined` when there is none. */
  readonly meta: Readonly<Record<string, unknown>> | undefined;
}

const sentForm = (args: unknown): string => JSON.stringify(args ?? null);

/**
 * Checks the one delivery of `expected` that a watch gate made:
 *
 * - exactly one delivery of the tool with those arguments, compared as `JSON.stringify` writes them: key order kept
 *   (a watch gate forwards the copy as sent, not the canonical one, draft 2.4), absence kept (`null` in the ledger);
 * - its `_meta` the same keys, values and order as `expected.meta`, and nothing else: none of MCPack's own keys (a
 *   watch gate has no execution ID or idempotency key to send, so one that arrives was not made by it).
 */
export function checkWatchDelivery(deliveries: readonly Delivery[], expected: ExpectedWatchDelivery): DeliveryCheck {
  const sent = sentForm(expected.arguments);
  const invoice = isRecord(expected.arguments) ? String(expected.arguments.invoice_id) : '?';
  const what = `${expected.tool} for ${invoice}`;
  const matching = deliveries.filter((delivery) => delivery.tool === expected.tool && sentForm(delivery.arguments) === sent);
  if (matching.length !== 1) return { ok: false, problem: `${what} was delivered ${matching.length} times, not once` };
  const delivery = matching[0]!;
  const meta = delivery._meta ?? {};
  const want = expected.meta ?? {};
  for (const key of Object.keys(meta)) {
    if (!Object.hasOwn(want, key)) {
      const own = /^mcpack/i.test(key);
      return {
        ok: false,
        problem: own
          ? `${what} carried a ${key} that MCPack never sends on a call it only watches: ${JSON.stringify(meta[key])}`
          : `${what} carried a _meta key the agent did not send, or one the gate always strips: ${key}`,
      };
    }
  }
  const missing = Object.keys(want).find((key) => !Object.hasOwn(meta, key));
  if (missing !== undefined) return { ok: false, problem: `${what} lost the _meta key ${missing}, which a watch gate forwards` };
  if (JSON.stringify(meta) !== JSON.stringify(want)) {
    return { ok: false, problem: `${what} arrived with _meta ${JSON.stringify(meta)}, not the forwarded ${JSON.stringify(want)}` };
  }
  return { ok: true, delivery };
}

/** The records of one hold, as the auditor reads them: the phase and the hash the record names. */
export interface HoldRecordHash {
  readonly phase: string;
  readonly argHash: string | null;
}

/**
 * The four-way `argHash` line (draft 5.1; 21A-05): a hold's `held`, `approval`, its run's `authorized` and its
 * `completed` record name one request in one form, so each carries the hold's content hash and the four are equal.
 * Returns what is wrong, or '' when the four are there and equal. (A watch run makes no hold, so it has none to
 * judge; the enforce flow in the `separate-user` CI job does.)
 */
export function checkHoldArgHashes(records: readonly HoldRecordHash[]): string {
  const phases = ['held', 'approval', 'authorized', 'completed'] as const;
  const problems: string[] = [];
  const hashes = new Set<string>();
  for (const phase of phases) {
    const ofPhase = records.filter((record) => record.phase === phase);
    if (ofPhase.length === 0) problems.push(`no ${phase} record`);
    for (const record of ofPhase) {
      if (record.argHash === null) problems.push(`the ${phase} record has no argHash`);
      else hashes.add(record.argHash);
    }
  }
  if (hashes.size > 1) problems.push(`the hold's records carry ${hashes.size} different argHash values`);
  return problems.join('; ');
}
