/**
 * MCPack's own HTTPS client transport for proxy mode (21B): it sends each
 * message to a remote MCP server as one POST on a connection of its own, so
 * MCPack, not the SDK, decides who receives the credential and whether a call
 * may have reached the server.
 *
 * The SDK's `StreamableHTTPClientTransport` is deliberately not used: it can
 * send one call twice, leave one waiting for ever, and put the server's text
 * in its errors. This transport:
 * - gives Node every TLS and HTTP setting on every request, so no environment
 *   variable or Node option changes them, and uses no proxy;
 * - adds the headers and writes the first byte in one synchronous step, once
 *   the server's certificate has been checked. A flag set in that step, just
 *   before the write, alone decides between *not sent*
 *   ({@link UpstreamNotSentError}) and *unknown* ({@link UpstreamUnknownError});
 * - follows no redirect, repeats no request and reuses no connection;
 * - reports only its own errors: a fixed text with at most Node's error code
 *   or the HTTP status.
 *
 * Node 22.23.3's own client refuses a valid certificate for the literal address `::1` (22.13.0 takes it): *not sent*.
 *
 * Nothing public reaches this file yet: `transport: 'http'` is still refused.
 *
 * @since v2.0 (Phase 21)
 */
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { createSecureContext, rootCertificates } from 'node:tls';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import { parseJSONRPCMessage } from '@modelcontextprotocol/server';
import type { JSONRPCMessage, RequestId, Transport } from '@modelcontextprotocol/server';
import { decodeUtf8Strict } from './ingress.js';
import { UPSTREAM_MAX_MESSAGE_BYTES } from './upstream-stdio.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Name lookup, TCP and TLS together. */
export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
/** A cancel notice in total, its connection included. */
export const UPSTREAM_CANCEL_NOTICE_MS = 2_000;
/** Forward-secret AEAD suites only. */
const CIPHERS =
  'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:' +
  'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:' +
  'ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256';
/** The shape of Node's and OpenSSL's error codes. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

// ─── Options and errors ────────────────────────────────────────────────────────

/** One header. A secret one's value includes its scheme. */
export interface UpstreamHeader {
  readonly name: string;
  readonly value: string;
}

/** Where {@link UpstreamHttpTransport} connects. Every value is already validated. */
export interface UpstreamHttpOptions {
  readonly url: string;
  readonly headers?: readonly UpstreamHeader[];
  readonly secretHeaders?: readonly UpstreamHeader[];
  /** The CA certificates to trust, as PEM; the list built into Node when absent. */
  readonly ca?: readonly string[];
  /** How long an exchange that was sent may go without receiving a byte. */
  readonly idleTimeoutMs: number;
  /** Asked once a connection's certificate is trusted. Anything but `true`, a throw included, ends the exchange as *not sent*. */
  readonly allowPeer?: (socket: TLSSocket) => boolean;
  /** Default {@link UPSTREAM_CONNECT_TIMEOUT_MS}. */
  readonly connectTimeoutMs?: number;
}

/** Why a message was never sent. The last two are for sessions, which this file doesn't have yet. */
export type NotSentReason = 'unreachable' | 'untrusted' | 'session' | 'tools_changed';

/** No byte of the message was written. `code` is Node's error code, when Node gave one. */
export class UpstreamNotSentError extends Error {
  constructor(readonly reason: NotSentReason, readonly code?: string) {
    super(`MCPack: the message was not sent to the upstream (${reason}${code === undefined ? '' : `, ${code}`}).`);
    this.name = 'UpstreamNotSentError';
  }
}

/** The server may have the message, and gave no usable answer. `status` is the HTTP status it answered with instead, if it did. */
export class UpstreamUnknownError extends Error {
  constructor(readonly status?: number) {
    super(`MCPack: the upstream gave no usable answer${status === undefined ? '' : ` (HTTP ${status})`}; it may have the message.`);
    this.name = 'UpstreamUnknownError';
  }
}

function errorCode(error: unknown): string | undefined {
  const given: unknown = (error as { code?: unknown } | null | undefined)?.code;
  // OpenSSL 3.5 has codes with a slash: `ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE`.
  const code = typeof given === 'string' ? given.replaceAll('/', '_') : '';
  return ERROR_CODE.test(code) ? code : undefined;
}

// ─── Exchange ──────────────────────────────────────────────────────────────────

/** Finds one request's answer in the body of a 200 response, whose end is `end()`. A throw means that the body can't be used. */
interface AnswerReader {
  read(chunk: Buffer): JSONRPCMessage | undefined;
  end(): JSONRPCMessage | undefined;
}

/** A body that is one JSON-RPC message. The rest of the wire format takes this class's place. */
class JsonAnswerReader implements AnswerReader {
  private bytes: Buffer = Buffer.alloc(0);
  private size = 0;

  constructor(private readonly id: RequestId) {}

  /** Copies the chunk: a body in one-byte chunks must not cost a `Buffer` for each. */
  read(chunk: Buffer): undefined {
    const needed = this.size + chunk.length;
    if (needed > this.bytes.length) {
      const grown = Buffer.alloc(Math.max(needed, this.bytes.length * 2, 16 * 1024));
      this.bytes.copy(grown, 0, 0, this.size);
      this.bytes = grown;
    }
    chunk.copy(this.bytes, this.size);
    this.size = needed;
  }

  end(): JSONRPCMessage | undefined {
    const message = parseJSONRPCMessage(JSON.parse(decodeUtf8Strict(this.bytes.subarray(0, this.size)) ?? ''));
    return !('method' in message) && message.id === this.id ? message : undefined;
  }
}

/** What every exchange of one transport shares. */
interface ExchangeSettings extends Pick<UpstreamHttpOptions, 'allowPeer' | 'idleTimeoutMs'> {
  readonly url: URL;
  readonly request: RequestOptions & Pick<ConnectionOptions, 'ALPNProtocols' | 'secureContext'>;
  readonly headers: readonly UpstreamHeader[];
  readonly connectTimeoutMs: number;
  readonly deliver: (answer: JSONRPCMessage) => void;
}

/** One message on a connection of its own. The first event that ends it wins; later ones do nothing. */
class Exchange {
  /** Resolves once the answer was delivered (without a reader: on any 2xx); rejects with one of this file's errors. */
  readonly done: Promise<void>;
  /** Resolves once the connection has closed. */
  readonly closed: Promise<void>;
  private settle!: (error?: Error) => void;
  private request: ClientRequest | undefined;
  private body = '';
  private ended = false;
  /** Set just before the first write and never reset: from then on the server may have the message. */
  private sent = false;
  /** Keeps the connection open after the end, until {@link release}. */
  private held = false;
  private readonly connectTimer: NodeJS.Timeout;
  private idleTimer: NodeJS.Timeout | undefined;

  /** `reader` is absent for a message that has no answer. */
  constructor(private readonly settings: ExchangeSettings, message: JSONRPCMessage, private readonly reader?: AnswerReader) {
    this.done = new Promise((resolve, reject) => {
      this.settle = (error) => (error === undefined ? resolve() : reject(error));
    });
    this.connectTimer = setTimeout(() => this.fail(), settings.connectTimeoutMs);
    this.closed = new Promise((resolve) => {
      try {
        this.body = JSON.stringify(message);
        this.request = this.connect(resolve);
      } catch (error: unknown) {
        this.fail(error);
        resolve();
      }
    });
  }

  /** Ends it without an answer, and closes the connection. */
  fail(error?: unknown, reason: NotSentReason = 'unreachable'): void {
    this.end(this.sent ? new UpstreamUnknownError() : new UpstreamNotSentError(reason, errorCode(error)));
  }

  /** Ends it because its caller gave up. True when the server is owed a notice: the connection is then held. */
  giveUp(): boolean {
    if (this.ended) return false;
    this.held = this.sent;
    this.fail();
    return this.held;
  }

  /** Closes the connection. */
  release(): void {
    try {
      this.request?.destroy();
    } catch {
      // Nothing may be thrown out of a listener, where it would stop the process.
    }
  }

  private end(error?: Error, answer?: JSONRPCMessage): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.connectTimer);
    clearTimeout(this.idleTimer);
    try {
      if (answer !== undefined) this.settings.deliver(answer);
      this.settle(error);
    } catch {
      this.settle(new UpstreamUnknownError());
    }
    if (!this.held) this.release();
  }

  /** Starts connecting, without any configured header: Node prints those under `NODE_DEBUG`, and `Expect` would make it send early. */
  private connect(closed: () => void): ClientRequest {
    const request = httpsRequest(this.settings.url, this.settings.request);
    request.on('error', (error) => {
      // Node sets `authorizationError` when it refuses the certificate, and only then.
      const refused = Boolean((request.socket as TLSSocket | null)?.authorizationError);
      this.fail(error, refused ? 'untrusted' : 'unreachable');
    });
    request.on('close', () => {
      this.fail();
      closed();
    });
    request.once('socket', (socket) => {
      socket.once('secureConnect', () => this.onSecure(request, socket as TLSSocket));
      socket.on('data', () => {
        if (!this.ended) this.idleTimer?.refresh();
      });
    });
    request.on('response', (response) => this.onResponse(response));
    return request;
  }

  /**
   * The certificate has been checked and nothing has been written. All of
   * this is one synchronous step, and nothing is thrown out of it.
   */
  private onSecure(request: ClientRequest, socket: TLSSocket): void {
    try {
      if (this.ended) return void socket.destroy();
      const { allowPeer, headers } = this.settings;
      if (!socket.authorized || (allowPeer !== undefined && allowPeer(socket) !== true)) return this.fail(undefined, 'untrusted');
      for (const { name, value } of headers) request.setHeader(name, value);
      clearTimeout(this.connectTimer);
    } catch {
      return this.fail(undefined, 'untrusted');
    }
    // `allowPeer` isn't this file's code: it may have ended the exchange.
    if (this.ended) return;
    this.sent = true;
    try {
      this.idleTimer = setTimeout(() => this.fail(), this.settings.idleTimeoutMs);
      request.end(this.body);
    } catch {
      this.fail();
    }
  }

  private onResponse(response: IncomingMessage): void {
    // A body that is cut short gives an `error` here, and no `end`.
    response.on('error', () => this.fail());
    if (this.ended) return;
    const status = response.statusCode ?? 0;
    const { reader } = this;
    if (reader === undefined && status >= 200 && status < 300) return this.end();
    if (reader === undefined || status !== 200) return this.end(new UpstreamUnknownError(status));
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > UPSTREAM_MAX_MESSAGE_BYTES) this.fail();
      else this.take(() => reader.read(chunk));
    });
    response.on('end', () => {
      this.take(() => reader.end());
      this.fail();
    });
  }

  /** Runs one step of the reader; an answer ends the exchange. */
  private take(step: () => JSONRPCMessage | undefined): void {
    if (this.ended) return;
    try {
      const answer = step();
      if (answer !== undefined) this.end(undefined, answer);
    } catch {
      this.fail();
    }
  }
}

// ─── UpstreamHttpTransport ─────────────────────────────────────────────────────

export class UpstreamHttpTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];

  private readonly agent = new Agent({ keepAlive: false, maxCachedSessions: 0, proxyEnv: undefined });
  private readonly settings: ExchangeSettings;
  /** The requests that wait for an answer, by ID, for a cancel notice to find. */
  private readonly calls = new Map<RequestId, Exchange>();
  /** Every exchange whose connection hasn't closed. */
  private readonly open = new Set<Exchange>();
  private started = false;
  private closing: Promise<void> | undefined;

  constructor(options: UpstreamHttpOptions) {
    this.settings = {
      url: new URL(options.url),
      request: {
        method: 'POST',
        agent: this.agent,
        // One context for every connection, because reading the CA list blocks the process for 3 to 12 ms. Node takes
        // these four settings from it, and would ignore them beside it; it takes all the others from each request.
        // No session is resumed: Node gives a connection only a session that the agent kept, and this one keeps none.
        secureContext: createSecureContext({
          ca: [...(options.ca ?? rootCertificates)],
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.3',
          ciphers: CIPHERS,
        }),
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
        insecureHTTPParser: false,
        maxHeaderSize: 16_384,
      },
      headers: [...(options.headers ?? []), ...(options.secretHeaders ?? []), { name: 'Content-Type', value: 'application/json' }],
      allowPeer: options.allowPeer,
      connectTimeoutMs: options.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: options.idleTimeoutMs,
      deliver: (answer) => this.onmessage?.(answer),
    };
  }

  /** Opens nothing: each message has its own connection. May be called once. */
  async start(): Promise<void> {
    if (this.started) throw new Error('MCPack: the upstream transport was already started.');
    this.started = true;
  }

  /**
   * Resolves once a request's answer has been given to `onmessage`, or the
   * server has accepted anything else; rejects with one of this file's errors.
   */
  async send(message: JSONRPCMessage): Promise<void> {
    if ('method' in message && message.method === 'notifications/cancelled') return this.cancel(message);
    if (!this.started || this.closing !== undefined) throw new UpstreamNotSentError('unreachable');
    if (!('method' in message && 'id' in message)) return this.exchange(message).done;
    const { id } = message;
    const call = this.exchange(message, new JsonAnswerReader(id));
    this.calls.set(id, call);
    try {
      await call.done;
    } finally {
      if (this.calls.get(id) === call) this.calls.delete(id);
    }
  }

  /** Ends every exchange, waits until every connection has closed and calls `onclose` once. Safe to call more than once. */
  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  private async stop(): Promise<void> {
    const open = [...this.open];
    for (const exchange of open) exchange.fail();
    // One that had already ended may still be held for its cancel notice.
    for (const exchange of open) exchange.release();
    this.agent.destroy();
    await Promise.all(open.map((exchange) => exchange.closed));
    this.onclose?.();
  }

  private exchange(message: JSONRPCMessage, reader?: AnswerReader): Exchange {
    const exchange = new Exchange(this.settings, message, reader);
    this.open.add(exchange);
    void exchange.closed.then(() => this.open.delete(exchange));
    return exchange;
  }

  /**
   * The SDK's notice that a caller gave up. The call is found and ended in
   * the same synchronous step. If it was never sent, neither is the notice;
   * else the server gets one, and then the call's own connection is closed.
   */
  private async cancel(notice: JSONRPCMessage & { params?: { requestId?: unknown } }): Promise<void> {
    const call = this.calls.get(notice.params?.requestId as RequestId);
    if (call === undefined || !call.giveUp()) return;
    const sending = this.exchange(notice);
    const limit = setTimeout(() => sending.fail(), UPSTREAM_CANCEL_NOTICE_MS);
    await sending.done.catch(() => {});
    clearTimeout(limit);
    call.release();
  }
}
