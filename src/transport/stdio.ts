import type { Readable, Writable } from 'node:stream';
import { parseJSONRPCMessage, serializeMessage } from '@modelcontextprotocol/server';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/server';
import type { Answers } from './answers.js';
import { echoRequestId } from './id-echo.js';
import {
  BATCH_REFUSED_BODY,
  DEFAULT_MAX_MESSAGE_BYTES,
  PARSE_ERROR_BODY,
  TOO_LARGE_BODY,
  answerDecisionId,
  decodeUtf8Strict,
  noopScan,
  notJsonRpcBody,
  scanRefusedBody,
} from './ingress.js';
import type { IngressScan } from './ingress.js';
import { scanRawJson } from './raw-scan.js';
import type { RawScanReason } from './raw-scan.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * First capacity of the pending-line buffer. A buffer that grew past it for a long
 * message is released once that message ends; one this size is kept for the next.
 */
const INITIAL_LINE_CAPACITY = 16 * 1024;

const NO_BYTES: Buffer = Buffer.alloc(0);

/** The request the SDK keeps open instead of answering it. */
const LISTEN_METHOD = 'subscriptions/listen';

const WRITING = (): boolean => true;
const NOT_WRITING = (): boolean => false;

// ─── Options ───────────────────────────────────────────────────────────────────

/**
 * Options for {@link MCPackStdioTransport}.
 *
 * @since v2.0 (Phase 17)
 */
export interface MCPackStdioTransportOptions {
  /** Per-message byte limit, enforced while reading. Default {@link DEFAULT_MAX_MESSAGE_BYTES} (4 MiB). */
  maxMessageBytes?: number;
  /** Raw-byte hook called once per message before parsing. Default {@link noopScan}. */
  scan?: IngressScan;
  /**
   * Internal (19-05; carry C6): called once per message the scan refused, with
   * the raw scan's reason or `'hook'`, never with the bytes. It returns the
   * decision ID the refusal was recorded under, which the error line carries
   * (20-06). When it returns a promise, the line is written once it settles, so
   * its `denied` evidence record is committed before the refusal is sent.
   * Refusals that wait for their record keep their order among themselves; a
   * refusal without a record (such as a parse error) can go out before them.
   * JSON-RPC needs no order between answers. A callback that is absent, throws,
   * rejects or gives anything but a decision ID gets a fresh one. Default: none.
   */
  onScanRefused?: (reason: RawScanReason | 'hook') => string | Promise<string>;
  /** Internal (22-23): where the connection enters its requests and what it writes, for the shutdown to wait for. Default: none. */
  answers?: Answers;
}

// ─── MCPackStdioTransport ──────────────────────────────────────────────────────

/**
 * MCPack's own stdio server transport: newline-delimited JSON-RPC, read byte by byte
 * by MCPack, so the SDK only ever sees messages MCPack has size-checked, scanned and
 * parsed. Pass it to `serveStdio(factory, { transport })`.
 *
 * The SDK's default stdio transport is deliberately not used (D-17-35): it closes the
 * connection when one message is larger than its buffer, and silently drops lines it
 * can't parse. This transport instead:
 * - splits on the newline byte (`0x0A`) at the `Buffer` level, so a multi-byte UTF-8
 *   character split across two reads is safe;
 * - copies each read into one pending-line buffer it owns, grown geometrically up to the
 *   limit, so memory follows the bytes held, not the number of reads;
 * - enforces the per-message limit while accumulating. A message over the limit gets
 *   one fixed {@link TOO_LARGE_BODY} line the moment it crosses the limit; the rest of
 *   it is discarded up to the next newline and the connection carries on;
 * - strips a trailing `\r` and skips empty lines silently;
 * - calls the scan hook with the message's exact bytes (without the line terminator);
 *   only a result whose `ok` is exactly `true` passes. A message the raw scan or the
 *   hook refuses gets its `-32600` refusal ({@link scanRefusedBody}) with a decision
 *   ID, after `onScanRefused`'s record when it returns a promise (19-05);
 * - decodes strict UTF-8 and parses JSON ({@link PARSE_ERROR_BODY} on failure), refuses
 *   a JSON array ({@link BATCH_REFUSED_BODY}), and validates the JSON-RPC shape with the
 *   SDK's `parseJSONRPCMessage` ({@link notJsonRpcBody} on failure).
 *
 * Every error line is built from a fixed text (draft §6.1). A scan, hook or
 * not-JSON-RPC refusal echoes the request's `id` when the top-level `id` pass finds
 * one (`echoRequestId`, draft §6.2; it runs only on those refusals); every other line
 * has `id: null`. No line holds any other byte of the input. When `output` is backed
 * up after an error line, reading stops until `output` drains. Nothing but JSON-RPC
 * is written to `output`; failures are reported through `onerror` only.
 *
 * @since v2.0 (Phase 17)
 */
export class MCPackStdioTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];

  private readonly maxMessageBytes: number;
  private readonly scan: IngressScan;
  private readonly onScanRefused: MCPackStdioTransportOptions['onScanRefused'];
  private readonly answers: Answers | undefined;
  /** Error lines that wait for a scan refusal's record, in order. */
  private refusals: Promise<void> = Promise.resolve();
  /** The current message's bytes are `line[0, size)`. */
  private line: Buffer = NO_BYTES;
  private size = 0;
  private skipping = false;
  private started = false;
  private closed = false;
  /** The requests handed to the SDK that have no answer yet, by `id` (22-23). */
  private readonly asked = new Map<string | number, () => void>();
  /** An error line filled `output`: input is paused until `drain`. */
  private awaitingDrain = false;
  /** The revision `initialize` negotiated on this connection (2025 era), once the SDK reports it. */
  private negotiated: string | undefined;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    opts?: MCPackStdioTransportOptions,
  ) {
    const max = opts?.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new Error(`MCPack: maxMessageBytes must be a positive integer, got ${JSON.stringify(max)}`);
    }
    this.maxMessageBytes = max;
    this.scan = opts?.scan ?? noopScan;
    this.onScanRefused = opts?.onScanRefused;
    this.answers = opts?.answers;
  }

  /**
   * Bytes of the current, incomplete message held in memory. Never above the
   * per-message limit.
   *
   * @internal Exposed for tests.
   */
  get bufferedBytes(): number {
    return this.size;
  }

  /**
   * Capacity of the one buffer that holds the current message. Never above the
   * per-message limit.
   *
   * @internal Exposed for tests.
   */
  get bufferedCapacity(): number {
    return this.line.length;
  }

  /**
   * The protocol revision this connection's `initialize` negotiated, as the
   * SDK's `Server` reported it through {@link setProtocolVersion}; undefined
   * before that, and on a 2026-07-28 connection, which has no handshake.
   *
   * @internal Read by the gate's MRTR guard (20-06, S3).
   */
  get negotiatedProtocolVersion(): string | undefined {
    return this.negotiated;
  }

  /**
   * `Transport.setProtocolVersion`: the SDK's `Server` calls it when it answers
   * `initialize` (through `serveStdio`'s connection channel). Records the
   * version; anything but a string is ignored.
   */
  setProtocolVersion(version: string): void {
    if (typeof version === 'string') this.negotiated = version;
  }

  /**
   * Starts reading `input`. `serveStdio` calls it; it may be called only once.
   * The end of `input` closes the transport.
   */
  async start(): Promise<void> {
    if (this.started) throw new Error('MCPack: stdio transport already started');
    this.started = true;
    this.input.on('data', this.onData);
    this.input.on('end', this.onInputEnd);
    this.input.on('close', this.onInputEnd);
    this.input.on('error', this.onInputError);
    // Stays attached after close, so a late write failure (EPIPE) is never an
    // uncaught 'error' event.
    this.output.on('error', this.onOutputError);
    if (this.input.readableEnded || this.input.destroyed) setImmediate(this.onInputEnd);
  }

  /** Writes one message as a single line; resolves once `output` has accepted it. */
  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) throw new Error('MCPack: stdio transport is closed');
    const line = serializeMessage(message);
    const answered = 'method' in message || message.id === undefined ? undefined : this.asked.get(message.id);
    if (answered !== undefined) this.asked.delete((message as { id: string | number }).id);
    const sent = this.answers?.begin(WRITING);
    await new Promise<void>((resolve, reject) => {
      this.output.write(line, (error) => {
        sent?.();
        answered?.();
        if (error) reject(error);
        else resolve();
      });
    });
  }

  /** Stops reading, drops any partial message and calls `onclose` once. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.input.off('data', this.onData);
    this.input.off('end', this.onInputEnd);
    this.input.off('close', this.onInputEnd);
    this.input.off('error', this.onInputError);
    this.output.off('drain', this.onDrain);
    this.awaitingDrain = false;
    if (this.input.listenerCount('data') === 0) this.input.pause();
    this.discard();
    // No answer comes any more; what is being written still counts until it has left.
    for (const none of this.asked.values()) none();
    this.asked.clear();
    this.onclose?.();
  }

  // ─── Reading ─────────────────────────────────────────────────────────────────

  private readonly onData = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let from = 0;
    let newline = bytes.indexOf(NEWLINE);
    while (newline !== -1 && !this.closed) {
      this.append(bytes.subarray(from, newline));
      this.endMessage();
      from = newline + 1;
      newline = bytes.indexOf(NEWLINE, from);
    }
    if (!this.closed) this.append(bytes.subarray(from));
  };

  /** Adds part of the current message, enforcing the limit before anything is kept. */
  private append(part: Buffer): void {
    if (this.skipping || part.length === 0) return;
    const needed = this.size + part.length;
    if (needed > this.maxMessageBytes) {
      this.discard();
      this.skipping = true;
      this.writeFixed(TOO_LARGE_BODY);
      return;
    }
    if (needed > this.line.length) {
      const capacity = Math.min(this.maxMessageBytes, Math.max(needed, this.line.length * 2, INITIAL_LINE_CAPACITY));
      const grown = Buffer.alloc(capacity);
      this.line.copy(grown, 0, 0, this.size);
      this.line = grown;
    }
    part.copy(this.line, this.size);
    this.size = needed;
  }

  /** A newline arrived: the current message is complete. */
  private endMessage(): void {
    if (this.skipping) {
      // The oversized message ends here; its one error line was already written.
      this.skipping = false;
      return;
    }
    // A copy of its own, as before: the line buffer is reused for the next message.
    let raw = Buffer.from(this.line.subarray(0, this.size));
    this.discard();
    if (raw[raw.length - 1] === CARRIAGE_RETURN) raw = raw.subarray(0, raw.length - 1);
    if (raw.length === 0) return;
    this.handleMessage(raw);
  }

  private handleMessage(raw: Buffer): void {
    const refused = this.scanRefusal(raw);
    if (refused !== undefined) return this.refuseScanned(refused, echoRequestId(raw));
    const text = decodeUtf8Strict(raw);
    if (text === undefined) return this.writeFixed(PARSE_ERROR_BODY);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return this.writeFixed(PARSE_ERROR_BODY);
    }
    if (Array.isArray(value)) return this.writeFixed(BATCH_REFUSED_BODY);
    let message: JSONRPCMessage;
    try {
      message = parseJSONRPCMessage(value);
    } catch {
      return this.writeFixed(notJsonRpcBody(echoRequestId(raw)));
    }
    this.noteRequest(message);
    try {
      this.onmessage?.(message);
    } catch (error) {
      this.reportError(error);
    }
  }

  /** Enters a request in the answers waited for at a shutdown (22-23): not a subscription, which stays open, and not one its caller cancelled, which gets none. */
  private noteRequest(message: JSONRPCMessage): void {
    if (this.answers === undefined || !('method' in message)) return;
    if ('id' in message) {
      if (message.method === LISTEN_METHOD) return;
      const before = this.asked.get(message.id);
      const done = this.answers.begin(NOT_WRITING);
      this.asked.set(message.id, before === undefined ? done : () => (before(), done()));
    } else if (message.method === 'notifications/cancelled') {
      const id = (message.params as { requestId?: unknown } | undefined)?.requestId as string | number;
      this.asked.get(id)?.();
      this.asked.delete(id);
    }
  }

  /** Why the scan refused the message, or undefined when it passes. Only `ok === true` passes; a scan hook that throws fails closed too. */
  private scanRefusal(raw: Buffer): RawScanReason | 'hook' | undefined {
    // The built-in raw scan (ADR-003 §5a) always runs first; the hook can only add refusals.
    const scanned = scanRawJson(raw);
    if (!scanned.ok) return scanned.reason;
    try {
      return this.scan(raw, 'stdio').ok === true ? undefined : 'hook';
    } catch (error) {
      this.reportError(error);
      return 'hook';
    }
  }

  /**
   * The refusal of a scanned message, with its echoed `id` (read before anything
   * waits, so the bytes aren't held) and the decision ID of its record, written
   * after the record when one is written (19-05).
   */
  private refuseScanned(reason: RawScanReason | 'hook', id: string | null): void {
    let recorded: string | Promise<string> | undefined;
    try {
      recorded = this.onScanRefused?.(reason);
    } catch (error) {
      this.reportError(error);
    }
    if (!(recorded instanceof Promise)) return this.writeFixed(scanRefusedBody(reason, id, answerDecisionId(recorded)));
    // Settled into a value at once, so a rejection is handled even while earlier refusals still wait (20-RV-5: never an
    // unhandledRejection); it is reported in its turn, and the answer then gets a fresh decision ID.
    const pending = recorded.then(
      (decisionId) => ({ decisionId }),
      (error: unknown) => ({ error }),
    );
    this.refusals = this.refusals
      .then(() => pending)
      .then((settled) => {
        if ('error' in settled) this.reportError(settled.error);
        if (!this.closed) this.writeFixed(scanRefusedBody(reason, id, answerDecisionId('decisionId' in settled ? settled.decisionId : undefined)));
      })
      // The queue itself never rejects: a write that throws is reported, and later refusals still answer.
      .catch((error: unknown) => this.reportError(error));
  }

  private discard(): void {
    this.size = 0;
    if (this.line.length > INITIAL_LINE_CAPACITY) this.line = NO_BYTES;
  }

  // ─── Writing and events ──────────────────────────────────────────────────────

  /**
   * Writes one error line. If `output` is now backed up (the client isn't reading),
   * stops reading `input` until `output` drains. The rest of the current read is still
   * framed, so at most one read's worth of error lines is queued past the high-water mark.
   */
  private writeFixed(body: string): void {
    const sent = this.answers?.begin(WRITING);
    if (this.output.write(body + '\n', () => sent?.()) || this.awaitingDrain) return;
    this.awaitingDrain = true;
    this.input.pause();
    this.output.once('drain', this.onDrain);
  }

  /** `close` removes this listener, so it only ever resumes an open transport. */
  private readonly onDrain = (): void => {
    this.awaitingDrain = false;
    this.input.resume();
  };

  private reportError(error: unknown): void {
    this.onerror?.(error instanceof Error ? error : new Error(String(error)));
  }

  private readonly onInputEnd = (): void => {
    void this.close();
  };

  private readonly onInputError = (error: Error): void => {
    this.reportError(error);
  };

  private readonly onOutputError = (error: Error): void => {
    if (this.closed) return;
    this.reportError(error);
    void this.close();
  };
}
