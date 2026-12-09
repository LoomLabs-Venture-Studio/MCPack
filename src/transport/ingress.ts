import type { IncomingMessage } from 'node:http';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server';

// ─── Scan hook ─────────────────────────────────────────────────────────────────

/**
 * Inspects one message's raw bytes before anything parses them.
 *
 * Both ingress edges (HTTP and stdio) call the hook once per message, with the exact
 * bytes MCPack read (on stdio, without the line terminator). Only a result whose `ok`
 * is exactly `true` lets the message through. Anything else fails closed: `{ ok: false }`,
 * a truthy non-boolean such as `{ ok: 1 }`, a non-object, or a hook that throws. The
 * edge then answers the fixed {@link INVALID_REQUEST_BODY} error, and the message never
 * reaches the SDK.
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

// ─── Fixed JSON-RPC error bodies ───────────────────────────────────────────────
//
// Constant strings with `id: null`. They never contain any part of the input, so an
// error can't reflect attacker-controlled bytes back to the client or into logs.

/**
 * `-32700 Parse error`: the bytes are not valid UTF-8 or not valid JSON.
 *
 * @since v2.0 (Phase 17)
 */
export const PARSE_ERROR_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}';

/**
 * `-32600 Invalid Request`: valid JSON that is not a JSON-RPC message, or a message
 * the scan hook refused.
 *
 * @since v2.0 (Phase 17)
 */
export const INVALID_REQUEST_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}';

/**
 * `-32600 Message too large`: a message over the byte limit.
 *
 * @since v2.0 (Phase 17)
 */
export const TOO_LARGE_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Message too large"}}';

/**
 * `-32600 Batch requests are not supported`: a JSON array. The 2026-07-28 protocol
 * carries one message per HTTP POST, and MCPack refuses batches on both transports.
 *
 * @since v2.0 (Phase 17)
 */
export const BATCH_REFUSED_BODY =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Batch requests are not supported"}}';

/**
 * `-32600 Forbidden`: a refused `Host` or `Origin` (HTTP edge, plan 17-08).
 *
 * @since v2.0 (Phase 17)
 */
export const FORBIDDEN_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Forbidden"}}';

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
