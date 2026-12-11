/**
 * The ingress refusal answers as signed (draft §6.1, D-20-17; plan 20-06),
 * written out here so the tests check the code against the signed table, not
 * against itself, and matchers for the answers that carry a fresh decision ID.
 */
import type { RawScanReason } from '../../src/transport/raw-scan.js';

/** §6.1's texts, by row. The prose is [DOCUMENTED]; codes and statuses are below. */
export const SIGNED_TEXTS = Object.freeze({
  duplicate_key: 'Invalid Request: an object in the message repeats a member name.',
  forbidden_key: 'Invalid Request: the message uses a member name that is not allowed (__proto__, constructor or prototype).',
  too_deep: 'Invalid Request: the message is nested too deeply.',
  lone_surrogate: 'Invalid Request: a string in the message has an unpaired UTF-16 surrogate escape.',
  hook: "Invalid Request: the server's message check refused this message.",
  not_json_rpc: 'Invalid Request: the message is not a JSON-RPC 2.0 message.',
  empty_body: 'Invalid Request: the request body is empty.',
  unreadable_body: 'Invalid Request: the request body could not be read.',
  parse_error: 'Parse error: the message is not valid JSON in UTF-8.',
  too_large: "Message too large: the message is over this server's size limit.",
  batch: 'Batch requests are not supported: send one JSON-RPC message at a time.',
  forbidden: "Forbidden: this request's Host or Origin is not allowed.",
});

/** The four raw-scan reasons and the hook: the rows that carry a decision ID. */
export const SCAN_REASONS: readonly (RawScanReason | 'hook')[] = ['duplicate_key', 'forbidden_key', 'too_deep', 'lone_surrogate', 'hook'];

/** A whole decision ID: `dec_` and 16 random bytes in base64url. */
export const DECISION_ID = /^dec_[A-Za-z0-9_-]{22}$/;

/** A placeholder no real ID equals, swapped for the ID pattern in {@link withDecision}. */
const PLACEHOLDER = 'dec_PLACEHOLDERPLACEHOLDE';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** An answer body exactly as signed: these members in this order, no `error.data`. */
export function signedBody(code: number, text: string, id: string | null = null, decisionId?: string): string {
  const message = decisionId === undefined ? text : `${text} (decision ${decisionId})`;
  return `{"jsonrpc":"2.0","id":${id ?? 'null'},"error":{"code":${code},"message":${JSON.stringify(message)}}}`;
}

/** The exact body of a `-32600` refusal that carries a decision ID, matching any well-formed one. */
export function withDecision(text: string, id: string | null = null): RegExp {
  const [head, tail] = signedBody(-32600, text, id, PLACEHOLDER).split(PLACEHOLDER) as [string, string];
  return new RegExp(`^${escapeRegExp(head)}dec_[A-Za-z0-9_-]{22}${escapeRegExp(tail)}$`);
}

/** A scan or hook refusal of a message whose echoed `id` is `id` (its exact bytes, or null). */
export function scanRefusal(reason: RawScanReason | 'hook', id: string | null = null): RegExp {
  return withDecision(SIGNED_TEXTS[reason], id);
}

/** A refusal for any of the four scan reasons or the hook, with the echoed `id`. */
export function anyScanRefusal(id: string | null = null): RegExp {
  return new RegExp(SCAN_REASONS.map((reason) => `(?:${scanRefusal(reason, id).source})`).join('|'));
}

/** The decision ID at the end of an answer's message, or undefined. */
export function decisionIdOf(body: string): string | undefined {
  return /\(decision (dec_[A-Za-z0-9_-]{22})\)"\}\}$/.exec(body)?.[1];
}

/** The not-JSON-RPC answer, with the echoed `id` (no decision ID). */
export function notJsonRpcAnswer(id: string | null = null): string {
  return signedBody(-32600, SIGNED_TEXTS.not_json_rpc, id);
}

export const EMPTY_ANSWER = signedBody(-32600, SIGNED_TEXTS.empty_body);
export const UNREADABLE_ANSWER = signedBody(-32600, SIGNED_TEXTS.unreadable_body);
export const PARSE_ERROR_ANSWER = signedBody(-32700, SIGNED_TEXTS.parse_error);
export const TOO_LARGE_ANSWER = signedBody(-32600, SIGNED_TEXTS.too_large);
export const BATCH_ANSWER = signedBody(-32600, SIGNED_TEXTS.batch);
export const FORBIDDEN_ANSWER = signedBody(-32600, SIGNED_TEXTS.forbidden);

/**
 * Seeded refused messages for the sentinel property test (T-20-06-01): every
 * message carries `sentinel` in member names, values and nesting, and the
 * answer may hold it only inside an echoed `id`. `echo` is the `id` bytes the
 * answer must carry (§6.2 rows with an echoable `id`), else null; `hook` marks
 * a message only the test's scan hook refuses (it contains `HOOK_MARK`).
 */
export interface RefusedCase {
  readonly bytes: Buffer;
  readonly row: 'scan' | 'hook' | 'not_json_rpc' | 'parse_error' | 'batch';
  readonly echo: string | null;
}

/** The bytes a test's scan hook refuses. */
export const HOOK_MARK = 'hook-refuses-this';

/** mulberry32: a small seeded generator. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function refusedCases(seed: number, count: number, sentinel: string): RefusedCase[] {
  const random = generator(seed);
  const int = (n: number): number => Math.floor(random() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const cases: RefusedCase[] = [];
  for (let n = 0; n < count; n++) {
    // The id: echoable (a number, or a short string, sometimes carrying the sentinel) or not.
    const idText = pick([
      String(int(1000)),
      `"req-${int(1000)}"`,
      `"${sentinel}-${int(100)}"`,
      'null',
      `"${sentinel}".repeat`,
      `{"${sentinel}":1}`,
      `"${'s'.repeat(129)}"`,
      '1.5',
    ]);
    const validId = /^(?:0|-?[1-9][0-9]{0,14})$/.test(idText) || /^"[\x20\x21\x23-\x5b\x5d-\x7e]{1,128}"$/.test(idText);
    const nested = `{"${sentinel}":["${sentinel}",{"k":"${sentinel}"}],"n":${int(100)}}`;
    const trigger = pick(['dup', 'proto', 'deep', 'lone', 'hook', 'not_json_rpc', 'parse_error', 'batch'] as const);
    let body: string;
    switch (trigger) {
      case 'dup':
        body = `{"jsonrpc":"2.0","id":${idText},"method":"${sentinel}","params":{"${sentinel}":1,"${sentinel}":2,"x":${nested}}}`;
        break;
      case 'proto':
        body = `{"jsonrpc":"2.0","method":"tools/call","id":${idText},"params":{"a":${nested},"b":{"__proto__":"${sentinel}"}}}`;
        break;
      case 'deep':
        body = `{"id":${idText},"jsonrpc":"2.0","method":"m","params":${'['.repeat(70)}"${sentinel}"${']'.repeat(70)}}`;
        break;
      case 'lone':
        body = `{"jsonrpc":"2.0","id":${idText},"method":"m","params":{"${sentinel}":"\\ud800${sentinel}"}}`;
        break;
      case 'hook':
        body = `{"jsonrpc":"2.0","id":${idText},"method":"${HOOK_MARK}","params":${nested}}`;
        break;
      case 'not_json_rpc':
        body = `{"jsonrpc":"1.0","id":${idText},"method":"${sentinel}","params":${nested}}`;
        break;
      case 'parse_error':
        body = `{"jsonrpc":"2.0","id":${idText},"method":"${sentinel}","params":${nested}`;
        break;
      default:
        body = `[{"jsonrpc":"2.0","id":${idText},"method":"${sentinel}","params":${nested}}]`;
    }
    const row: RefusedCase['row'] =
      trigger === 'hook' || trigger === 'not_json_rpc' || trigger === 'parse_error' || trigger === 'batch' ? trigger : 'scan';
    // A not-JSON-RPC message with an id the SDK can't read as an id, or no
    // valid id at all, still echoes only a valid one.
    const echoes = row === 'scan' || row === 'hook' || row === 'not_json_rpc';
    cases.push({ bytes: Buffer.from(body, 'utf8'), row, echo: echoes && validId ? idText : null });
  }
  return cases;
}
