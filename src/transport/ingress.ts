import type { IncomingMessage } from 'node:http';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server';
import { newDecisionId } from '../pipeline/refusals.js';
import type { RawScanReason } from './raw-scan.js';

// ─── Scan hook ─────────────────────────────────────────────────────────────────

/**
 * Inspects one message's raw bytes before anything parses them.
 *
 * Both ingress edges (HTTP and stdio) call the hook once per message, with the exact
 * bytes MCPack read (on stdio, without the line terminator). Only a result whose `ok`
 * is exactly `true` lets the message through. Anything else fails closed: `{ ok: false }`,
 * a truthy non-boolean such as `{ ok: 1 }`, a non-object, or a hook that throws. The
 * edge then answers the hook's `-32600` refusal ({@link scanRefusedBody}), and the
 * message never reaches the SDK.
 *
 * Since Phase 18 both edges always run the built-in raw scan (`scanRawJson` in
 * `raw-scan.ts`: duplicate keys after unescaping, `__proto__`/`constructor`/`prototype`
 * keys at any depth, nesting deeper than 64, and since Phase 19 a lone (unpaired) UTF-16
 * surrogate escape in any string) before this hook. The hook can only add refusals,
 * never lift one; {@link noopScan} therefore adds nothing.
 *
 * @since v2.0 (Phase 17)
 */
export type IngressScan = (raw: Uint8Array, transport: 'http' | 'stdio') => { ok: true } | { ok: false };

/**
 * The default hook: adds no refusal beyond the built-in raw scan.
 *
 * @since v2.0 (Phase 17)
 */
export const noopScan: IngressScan = () => ({ ok: true });

// ─── Limits ────────────────────────────────────────────────────────────────────

/**
 * Default per-message byte limit on both transports: the SDK's own request body
 * limit (4 MiB).
 *
 * @since v2.0 (Phase 17)
 */
export const DEFAULT_MAX_MESSAGE_BYTES: number = DEFAULT_MAX_REQUEST_BODY_SIZE;

// ─── Refusal answers (draft §6.1, D-20-17) ─────────────────────────────────────
//
// Every refusal is built from a fixed text. Apart from an echoed `id`, which is the
// exact bytes the `id` pass matched (`id-echo.ts`, draft §6.2), no answer holds any
// byte of the input, and no text names a limit, a depth or the hook's reason. The
// prose is documented, not stable: clients must not parse it. Codes and statuses are
// stable.

/**
 * The refusal texts, one per row of draft §6.1. Frozen.
 *
 * @since v2.0 (Phase 20)
 */
export const INGRESS_TEXTS = Object.freeze({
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

/** JSON-RPC's code for a message that isn't a valid request. */
const INVALID_REQUEST_CODE = -32600;

/**
 * One refusal body, members in the signed order:
 * `{"jsonrpc":"2.0","id":<id or null>,"error":{"code":<code>,"message":"<text> (decision dec_…)"}}`.
 * No `error.data`. `id` is the echoed `id`'s exact bytes as text (from `echoRequestId`,
 * so a number or a quoted printable-ASCII string with no `"` or `\`), or null.
 */
function refusalBody(code: number, text: string, id: string | null, decisionId?: string): string {
  const message = decisionId === undefined ? text : `${text} (decision ${decisionId})`;
  return `{"jsonrpc":"2.0","id":${id ?? 'null'},"error":{"code":${code},"message":${JSON.stringify(message)}}}`;
}

/**
 * `-32700`: the bytes are not valid UTF-8 or not valid JSON. Never an `id`.
 *
 * @since v2.0 (Phase 17; text since Phase 20)
 */
export const PARSE_ERROR_BODY: string = refusalBody(-32700, INGRESS_TEXTS.parse_error, null);

/**
 * `-32600`: an empty HTTP body. Never an `id`.
 *
 * @since v2.0 (Phase 20)
 */
export const EMPTY_REQUEST_BODY: string = refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.empty_body, null);

/**
 * `-32600`: an HTTP body the fetch face could not read (the stream failed or was
 * locked, or a chunk was not bytes). Never an `id`.
 *
 * @since v2.0 (Phase 20)
 */
export const UNREADABLE_REQUEST_BODY: string = refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.unreadable_body, null);

/**
 * `-32600`: a message over the byte limit (HTTP 413). Never an `id`.
 *
 * @since v2.0 (Phase 17; text since Phase 20)
 */
export const TOO_LARGE_BODY: string = refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.too_large, null);

/**
 * `-32600`: a JSON array. The 2026-07-28 protocol carries one message per HTTP POST,
 * and MCPack refuses batches on both transports. Never an `id`.
 *
 * @since v2.0 (Phase 17; text since Phase 20)
 */
export const BATCH_REFUSED_BODY: string = refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.batch, null);

/**
 * `-32600`: a refused `Host` or `Origin` (HTTP 403, plan 17-08). Never an `id`.
 *
 * @since v2.0 (Phase 17; text since Phase 20)
 */
export const FORBIDDEN_BODY: string = refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.forbidden, null);

/**
 * `-32600`: valid JSON that is not a JSON-RPC 2.0 message, with the message's echoed
 * `id` (or null). No decision ID: nothing is recorded for it.
 *
 * @since v2.0 (Phase 20)
 */
export function notJsonRpcBody(id: string | null): string {
  return refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS.not_json_rpc, id);
}

/**
 * `-32600`: a message the raw scan (`reason`) or the deployment's scan hook (`'hook'`)
 * refused, with the message's echoed `id` (or null) and the decision ID its `denied`
 * record carries.
 *
 * @since v2.0 (Phase 20)
 */
export function scanRefusedBody(reason: RawScanReason | 'hook', id: string | null, decisionId: string): string {
  return refusalBody(INVALID_REQUEST_CODE, INGRESS_TEXTS[reason], id, decisionId);
}

/** A decision ID as `newDecisionId()` makes it: `dec_` and 16 bytes in base64url. */
const DECISION_ID = /^dec_[A-Za-z0-9_-]{22}$/;

/**
 * The decision ID a scan refusal's answer carries: `value` when it is a well-formed
 * decision ID (the one `onScanRefused` recorded under), otherwise a fresh one, so
 * nothing but a decision ID ever reaches the answer.
 *
 * @since v2.0 (Phase 20)
 */
export function answerDecisionId(value: unknown): string {
  return typeof value === 'string' && DECISION_ID.test(value) ? value : newDecisionId();
}

// ─── HTTP body reader ──────────────────────────────────────────────────────────

/**
 * Outcome of {@link readLimitedBody}.
 *
 * @since v2.0 (Phase 17)
 */
export type ReadBodyResult = { ok: true; bytes: Buffer } | { ok: false; reason: 'too_large' | 'aborted' };

/** A `Content-Length` value is only ever plain decimal digits. */
const CONTENT_LENGTH = /^\d+$/;

/** First capacity of a body buffer whose final size isn't known yet. */
const INITIAL_BODY_CAPACITY = 16 * 1024;

const NO_BYTES: Buffer = Buffer.alloc(0);

/**
 * Reads an HTTP request body with a byte limit enforced while reading.
 *
 * - A `Content-Length` above `maxBytes`, or one that isn't plain decimal digits, is
 *   refused as `too_large` at once: no listener is attached and no body byte is read.
 * - A request that already closed, errored or ended before the call is `aborted` at
 *   once: it will never deliver its body.
 * - Otherwise each chunk is copied, as it arrives, into one buffer the reader owns; no
 *   chunk is kept. The buffer grows geometrically, never past the declared
 *   `Content-Length` (a body of the declared size fills it exactly) and never past
 *   `maxBytes`. So memory follows the bytes received, not the number of chunks. The
 *   first chunk that would take the total past `maxBytes` stops the read: the buffer is
 *   dropped, the reader's listeners are removed and the stream is paused. The caller
 *   then answers 413 with `Connection: close` and destroys the request.
 * - A request that errors or closes before its end is `aborted`.
 *
 * It never parses the bytes. An empty body is `{ ok: true }` with zero bytes; the HTTP
 * edge refuses empty POSTs itself, because the SDK would otherwise read the body.
 *
 * @since v2.0 (Phase 17)
 */
export function readLimitedBody(req: IncomingMessage, maxBytes: number): Promise<ReadBodyResult> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!CONTENT_LENGTH.test(declared) || Number(declared) > maxBytes)) {
    return Promise.resolve({ ok: false, reason: 'too_large' });
  }
  // Listeners attached now would never fire: the body is gone or was already read.
  if (req.destroyed || req.errored !== null || req.readableEnded) {
    return Promise.resolve({ ok: false, reason: 'aborted' });
  }
  const expected = declared === undefined ? undefined : Number(declared);

  return new Promise((resolve) => {
    let body = NO_BYTES;
    let size = 0;

    const finish = (result: ReadBodyResult): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onAbort);
      req.off('close', onAbort);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      const needed = size + chunk.length;
      if (needed > maxBytes) {
        body = NO_BYTES;
        req.pause();
        finish({ ok: false, reason: 'too_large' });
        return;
      }
      if (needed > body.length) {
        // Node's parser never delivers more than the declared length; a stream that
        // does may still grow up to maxBytes, as before.
        const ceiling = expected !== undefined && needed <= expected ? expected : maxBytes;
        const grown = Buffer.alloc(Math.min(ceiling, Math.max(needed, body.length * 2, INITIAL_BODY_CAPACITY)));
        body.copy(grown, 0, 0, size);
        body = grown;
      }
      chunk.copy(body, size);
      size = needed;
    };
    const onEnd = (): void => finish({ ok: true, bytes: body.subarray(0, size) });
    // `error` (a reset or destroyed stream) and `close` before `end` both mean the body
    // will never be complete. `finish` removes this listener, so a `close` that follows
    // a normal `end` never reaches it.
    const onAbort = (): void => finish({ ok: false, reason: 'aborted' });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onAbort);
    req.on('close', onAbort);
  });
}

// ─── UTF-8 ─────────────────────────────────────────────────────────────────────

/**
 * Fatal decoder: invalid UTF-8 throws instead of becoming U+FFFD. `ignoreBOM: true`
 * keeps a leading byte-order mark in the text (JSON then refuses it) rather than
 * silently dropping bytes the scan hook saw.
 */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Decodes bytes as UTF-8, or returns `undefined` if they aren't valid UTF-8.
 *
 * @since v2.0 (Phase 17)
 */
export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
}
