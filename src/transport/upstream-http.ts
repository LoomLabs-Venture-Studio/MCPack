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
 * - ends the server's session with one `DELETE` when it is told to, and
 *   opens no other: that is the backend's part (`http-sessions.ts`);
 * - checks every message from the server before the SDK's client sees it
 *   (`upstream-messages.ts`), and withholds one that repeats a credential or
 *   the ID of a session in use; only from the message's own `_meta` are the
 *   keys with that ID removed instead (`upstream-secrets.ts`);
 * - reports only its own errors: a fixed text with at most Node's error code
 *   or the HTTP status.
 *
 * Node 22.23.3's own client refuses a valid certificate for the literal address `::1` (22.13.0 takes it): *not sent*.
 *
 * @since v2.0 (Phase 21)
 */
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { createSecureContext, rootCertificates } from 'node:tls';
import type { ConnectionOptions, SecureContext, TLSSocket } from 'node:tls';
import type { JSONRPCMessage, JSONRPCRequest, RequestId, Transport } from '@modelcontextprotocol/server';
import { bodyReader, forClient, readMessage } from './upstream-messages.js';
import { SESSION_HEADER, SessionsInUse, UpstreamSecrets, withheldAnswer } from './upstream-secrets.js';
import type { Repeated, UpstreamSecretHeader } from './upstream-secrets.js';
import { UPSTREAM_MAX_MESSAGE_BYTES } from './upstream-stdio.js';

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Name lookup, TCP and TLS together. */
export const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;
/** A cancel notice, a reply to the server or the `DELETE` in total, its connection included; also the body of a 2xx to a message without an answer. */
export const UPSTREAM_NOTICE_MS = 2_000;
/** How much of that body is read. */
export const UPSTREAM_NOTICE_BODY_BYTES = 64 * 1024;
/** Informational (1xx) responses to one message. */
export const UPSTREAM_MAX_INFORMATIONAL = 16;
/** Requests from the server on one call's event stream. */
export const UPSTREAM_MAX_REQUESTS = 16;
/** MCPack's replies to them that are under way at one time; the rest wait. */
export const UPSTREAM_MAX_REPLIES = 4;
/** How many wait, and the length of their JSON together: each repeats an ID that the server chose. One over either is dropped. */
export const UPSTREAM_MAX_WAITING_REPLIES = 64;
export const UPSTREAM_MAX_WAITING_LENGTH = 1024 * 1024;
/** Forward-secret AEAD suites only. */
const CIPHERS =
  'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:' +
  'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:' +
  'ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256';
const CONTENT_TYPE: UpstreamHeader = { name: 'Content-Type', value: 'application/json' };
/** Sent with every message; Node adds `Content-Length`, `Host` and `Connection`. */
const OWN_HEADERS: readonly UpstreamHeader[] = [
  CONTENT_TYPE,
  { name: 'Accept', value: 'application/json, text/event-stream' },
  { name: 'Accept-Encoding', value: 'identity' },
  { name: 'User-Agent', value: 'mcpack' },
];
/** The shape of Node's and OpenSSL's error codes. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

// ─── Options and errors ────────────────────────────────────────────────────────

/** One header that isn't a secret. */
export interface UpstreamHeader {
  readonly name: string;
  readonly value: string;
}

/** What the transports of one backend have in common, one for each session. */
export class UpstreamShared {
  /**
   * One context for every connection, because reading the CA list blocks the process for 3 to 12 ms. Node takes these
   * four settings from it, and would ignore them beside it; it takes all the others from each request. No TLS session is
   * resumed: Node gives a connection only a session that the agent kept, and a transport's agent keeps none.
   */
  readonly secureContext: SecureContext;
  readonly sessions = new SessionsInUse();

  /** `ca` as in {@link UpstreamHttpOptions}. */
  constructor(ca?: readonly string[]) {
    this.secureContext = createSecureContext({
      ca: [...(ca ?? rootCertificates)],
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      ciphers: CIPHERS,
    });
  }
}

/** Where {@link UpstreamHttpTransport} connects. Every value is already validated. */
export interface UpstreamHttpOptions {
  readonly url: string;
  readonly headers?: readonly UpstreamHeader[];
  readonly secretHeaders?: readonly UpstreamSecretHeader[];
  /** The CA certificates to trust, as PEM; the list built into Node when absent. */
  readonly ca?: readonly string[];
  /** Shared with the backend's other transports, in place of `ca`; the transport's own when absent, as are its `sessions`. */
  readonly shared?: Pick<UpstreamShared, 'secureContext'> & Partial<Pick<UpstreamShared, 'sessions'>>;
  /** How long an exchange that was sent may go without receiving a byte. */
  readonly idleTimeoutMs: number;
  /**
   * Asked once a connection's certificate is trusted. Anything but `true`, a throw included, ends the exchange as *not
   * sent*. Required, if only as `undefined` (watch mode): a transport made without enforce mode's address rule
   * (`http-login.ts`) by mistake would send to any address.
   */
  readonly allowPeer: ((socket: TLSSocket) => boolean) | undefined;
  /** Told of each message from the server that was withheld, and what it repeated. */
  readonly onWithheld?: (repeated: Repeated) => void;
  /** Told of each request as it starts; what it returns is told once how that request ended. */
  readonly onRequest?: (method: string) => (end: RequestEnd) => void;
  /** Default {@link UPSTREAM_CONNECT_TIMEOUT_MS}. */
  readonly connectTimeoutMs?: number;
}

/** How one request ended (the operator's counts and lines, `http-monitor.ts`). */
export interface RequestEnd {
  /** The error the request failed with; absent when its answer was delivered. */
  readonly error?: UpstreamNotSentError | UpstreamUnknownError;
  /**
   * Why the connection was no good, when nothing was sent for that reason: not when the caller gave up or the transport
   * closed. `address` is the rule of enforce mode (`allowPeer`).
   */
  readonly connection?: 'unreachable' | 'untrusted' | 'address';
}

/** Why a message was never sent. The last two are the backend's: no session to send it on (`http-sessions.ts`). */
export type NotSentReason = 'unreachable' | 'untrusted' | 'session' | 'tools_changed';

/** No byte of the message was written. `code` is Node's error code, when Node gave one. */
export class UpstreamNotSentError extends Error {
  constructor(readonly reason: NotSentReason, readonly code?: string) {
    super(`MCPack: the message was not sent to the upstream (${reason}${code === undefined ? '' : `, ${code}`}).`);
    this.name = 'UpstreamNotSentError';
  }
}

/**
 * The answer to anything but a `tools/call` repeated a credential or a session ID; `initialize` gave a session ID that
 * MCPack refuses; a request's response body was over {@link UPSTREAM_MAX_MESSAGE_BYTES}.
 */
export type AnswerProblem = 'withheld' | 'bad_session' | 'too_large';

/** The server may have the message, and gave no usable answer. `status` is the HTTP status it answered with instead, if it did. */
export class UpstreamUnknownError extends Error {
  constructor(readonly status?: number, readonly problem?: AnswerProblem) {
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

/** What every exchange of one transport shares. */
interface ExchangeSettings extends Pick<UpstreamHttpOptions, 'allowPeer' | 'idleTimeoutMs' | 'onWithheld'> {
  readonly request: RequestOptions & Pick<ConnectionOptions, 'ALPNProtocols' | 'secureContext'>;
  /** The configured ones and MCPack's own, but for the secret ones. */
  readonly headers: UpstreamHeader[];
  readonly secrets: UpstreamSecrets;
  readonly connectTimeoutMs: number;
  readonly deliver: (message: JSONRPCMessage) => void;
}

/** One message, or the `DELETE`, on a connection of its own. The first event that ends it wins; later ones do nothing. */
class Exchange {
  /** Resolves once the answer was delivered (to anything but a request: on any 2xx); rejects with one of this file's errors. */
  readonly done: Promise<void>;
  /** Resolves once the connection has closed. */
  readonly closed: Promise<void>;
  private settle!: (error?: Error) => void;
  readonly #settings: ExchangeSettings;
  /** It holds the secret headers once they are added: private, so printing an exchange doesn't show them. */
  #request: ClientRequest | undefined;
  private body = '';
  private ended = false;
  /** Set just before the first write and never reset: from then on the server may have the message. */
  private sent = false;
  /** Keeps the connection open after the end, until {@link release}. */
  private held = false;
  /** The server has taken a message that has no answer. Nothing can go wrong any more. */
  private accepted = false;
  /** How many requests the server sent on this one's event stream. */
  private asked = 0;
  private readonly connectTimer: NodeJS.Timeout;
  /** Why no connection could be used, for {@link RequestEnd}. */
  #connection: RequestEnd['connection'];
  private idleTimer: NodeJS.Timeout | undefined;

  /** `question` is the message if it has an answer. No message: the `DELETE` that ends the session. */
  constructor(
    settings: ExchangeSettings,
    message: JSONRPCMessage | undefined,
    private readonly question?: JSONRPCRequest,
    private readonly ended_?: (end: RequestEnd) => void,
  ) {
    // Without a body there is no `Content-Type`: some servers refuse an empty JSON body.
    this.#settings =
      message === undefined
        ? { ...settings, request: { ...settings.request, method: 'DELETE' }, headers: settings.headers.filter((header) => header !== CONTENT_TYPE) }
        : settings;
    this.done = new Promise((resolve, reject) => {
      this.settle = (error) => (error === undefined ? resolve() : reject(error));
    });
    this.connectTimer = setTimeout(() => this.fail(undefined, 'unreachable', 'unreachable'), settings.connectTimeoutMs);
    this.closed = new Promise((resolve) => {
      try {
        if (message !== undefined) this.body = JSON.stringify(message);
        this.#request = this.connect(resolve);
      } catch (error: unknown) {
        this.fail(error);
        resolve();
      }
    });
  }

  /**
   * Ends it without an answer, and closes the connection. `connection` only when the connection is what failed;
   * `problem` is named only on an *unknown* end.
   */
  fail(error?: unknown, reason: NotSentReason = 'unreachable', connection?: RequestEnd['connection'], problem?: AnswerProblem): void {
    // One that has ended may still be held. What it may receive is bounded all the same.
    if (this.ended) return this.release();
    if (this.accepted) return this.end();
    if (!this.sent) this.#connection = connection;
    this.end(this.sent ? new UpstreamUnknownError(undefined, problem) : new UpstreamNotSentError(reason, errorCode(error)));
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
      this.#request?.destroy();
    } catch {
      // Nothing may be thrown out of a listener, where it would stop the process.
    }
  }

  private end(error?: Error, answer?: JSONRPCMessage): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.connectTimer);
    clearTimeout(this.idleTimer);
    let failed = error;
    try {
      if (answer !== undefined) this.#settings.deliver(answer);
    } catch {
      failed = new UpstreamUnknownError();
    }
    this.settle(failed);
    try {
      this.ended_?.({
        ...(failed === undefined ? {} : { error: failed as UpstreamNotSentError | UpstreamUnknownError }),
        ...(this.#connection === undefined ? {} : { connection: this.#connection }),
      });
    } catch {
      // Counts and lines never change how a request ends.
    }
    if (!this.held) this.release();
  }

  /** Starts connecting, without any configured header: Node prints those under `NODE_DEBUG`, and `Expect` would make it send early. */
  private connect(closed: () => void): ClientRequest {
    const request = httpsRequest(this.#settings.request);
    request.on('error', (error) => {
      // Node sets `authorizationError` when it refuses the certificate, and only then.
      const refused = Boolean((request.socket as TLSSocket | null)?.authorizationError);
      const reason = refused ? 'untrusted' : 'unreachable';
      this.fail(error, reason, reason);
    });
    request.on('close', () => {
      this.fail();
      closed();
    });
    request.once('socket', (socket) => {
      socket.once('secureConnect', () => this.onSecure(request, socket as TLSSocket));
      socket.on('data', () => {
        if (!this.ended && !this.accepted) this.idleTimer?.refresh();
      });
    });
    let informational = 0;
    request.on('information', () => {
      if (++informational > UPSTREAM_MAX_INFORMATIONAL) this.fail();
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
      const { allowPeer, headers, secrets } = this.#settings;
      if (!socket.authorized) return this.fail(undefined, 'untrusted', 'untrusted');
      if (allowPeer !== undefined && allowPeer(socket) !== true) return this.fail(undefined, 'untrusted', 'address');
      for (const { name, value } of headers) request.setHeader(name, value);
      secrets.addTo(request);
      clearTimeout(this.connectTimer);
    } catch {
      return this.fail(undefined, 'untrusted');
    }
    // `allowPeer` isn't this file's code: it may have ended the exchange.
    if (this.ended) return;
    this.sent = true;
    try {
      this.idleTimer = setTimeout(() => this.fail(), this.#settings.idleTimeoutMs);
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
    const { question } = this;
    if (question === undefined ? status < 200 || status > 299 : status !== 200) return this.end(new UpstreamUnknownError(status));
    if (question === undefined) return this.onAccepted(response);
    if (question.method === 'initialize') {
      const id = response.headers[SESSION_HEADER.toLowerCase()];
      const { secrets, onWithheld } = this.#settings;
      if (id !== undefined && !secrets.keepSession(id)) {
        // A server that gives the credential back as its session ID repeated it.
        const repeated = secrets.repeatsCredential(String(id));
        if (repeated) onWithheld?.('credential');
        return this.end(new UpstreamUnknownError(undefined, repeated ? 'withheld' : 'bad_session'));
      }
    }
    const reader = bodyReader(response.headers);
    if (reader === undefined) return this.fail();
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > UPSTREAM_MAX_MESSAGE_BYTES) this.fail(undefined, undefined, undefined, 'too_large');
      else this.take(question, () => reader.read(chunk));
    });
    response.on('end', () => {
      this.take(question, () => reader.end());
      this.fail();
    });
  }

  /** Any 2xx is success, whatever its body does. A little of it is read, so that a server that sends one isn't cut off. */
  private onAccepted(response: IncomingMessage): void {
    this.accepted = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.end(), UPSTREAM_NOTICE_MS);
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size >= UPSTREAM_NOTICE_BODY_BYTES) this.end();
    });
    response.on('end', () => this.end());
  }

  /** Runs one step of reading the body. Nothing that follows the answer, or another end, is looked at. */
  private take(question: JSONRPCRequest, step: () => Iterable<Buffer>): void {
    if (this.ended) return;
    try {
      for (const bytes of step()) {
        this.onMessage(question, bytes);
        if (this.ended) return;
      }
    } catch {
      this.fail();
    }
  }

  private onMessage(question: JSONRPCRequest, bytes: Buffer): void {
    const { deliver, onWithheld, secrets } = this.#settings;
    let message = readMessage(bytes, question.id);
    if (message.kind === 'request' && ++this.asked > UPSTREAM_MAX_REQUESTS) return this.fail();
    let repeated = secrets.foundIn(message.raw);
    if (repeated === 'session') {
      message = secrets.withoutSession(message);
      repeated = secrets.foundIn(message.raw);
    }
    if (repeated !== undefined) onWithheld?.(repeated);
    if (message.kind !== 'answer') {
      if (repeated === undefined) deliver(forClient(message));
    } else if (repeated === undefined) this.end(undefined, forClient(message));
    else if (question.method === 'tools/call') this.end(undefined, withheldAnswer(question.id, message.raw));
    else this.end(new UpstreamUnknownError(undefined, 'withheld'));
  }
}

// ─── UpstreamHttpTransport ─────────────────────────────────────────────────────

export class UpstreamHttpTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];

  readonly #agent = new Agent({ keepAlive: false, maxCachedSessions: 0, proxyEnv: undefined });
  readonly #settings: ExchangeSettings;
  readonly #onRequest: UpstreamHttpOptions['onRequest'];
  /** The requests that wait for an answer, by ID, for a cancel notice to find. */
  private readonly calls = new Map<RequestId, Exchange>();
  /** Every exchange whose connection hasn't closed. */
  private readonly open = new Set<Exchange>();
  /** How many replies to the server are under way, and those that wait for their turn, with the length of their JSON. */
  private replying = 0;
  private readonly waiting: Array<{ readonly message: JSONRPCMessage; readonly length: number }> = [];
  private waitingLength = 0;
  private started = false;
  private closing: Promise<void> | undefined;
  private ending: Promise<void> | undefined;

  constructor(options: UpstreamHttpOptions) {
    const { secureContext, sessions } = options.shared ?? new UpstreamShared(options.ca);
    const url = new URL(options.url);
    this.#settings = {
      // Plain members, never the `URL` itself: under `NODE_DEBUG=https` Node prints what it is given, query string and all.
      request: {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: url.port === '' ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        agent: this.#agent,
        secureContext,
        rejectUnauthorized: true,
        ALPNProtocols: ['http/1.1'],
        insecureHTTPParser: false,
        maxHeaderSize: 16_384,
      },
      headers: [...(options.headers ?? []), ...OWN_HEADERS],
      secrets: new UpstreamSecrets(options.secretHeaders ?? [], sessions),
      allowPeer: options.allowPeer,
      onWithheld: options.onWithheld,
      connectTimeoutMs: options.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS,
      idleTimeoutMs: options.idleTimeoutMs,
      deliver: (message) => this.onmessage?.(message),
    };
    this.#onRequest = options.onRequest;
  }

  /** Opens nothing: each message has its own connection. May be called once. */
  async start(): Promise<void> {
    if (this.started) throw new Error('MCPack: the upstream transport was already started.');
    this.started = true;
  }

  /** The SDK's client calls it once `initialize` has settled the version: every later request names it. */
  setProtocolVersion(version: string): void {
    this.#settings.headers.push({ name: 'MCP-Protocol-Version', value: version });
  }

  /**
   * Resolves once a request's answer has been given to `onmessage`, or the
   * server has accepted anything else; rejects with one of this file's errors.
   * A reply to the server that has to wait resolves without waiting: until then
   * the SDK's client keeps the server's whole request.
   */
  async send(message: JSONRPCMessage): Promise<void> {
    if ('method' in message && message.method === 'notifications/cancelled') return this.cancel(message);
    if (!this.started || this.closing !== undefined) throw new UpstreamNotSentError('unreachable');
    if (!('method' in message)) return this.reply(message);
    if (!('id' in message)) return this.exchange(message).done;
    const { id } = message;
    const call = this.exchange(message, message, this.#onRequest?.(message.method));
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

  /** Whether the server gave a session ID: every later request carries it. */
  get hasSession(): boolean {
    return this.#settings.secrets.hasSession;
  }

  /** Whether the server gave another session of the backend, still in use, the same ID: a `DELETE` would end that one too. */
  get sharesSession(): boolean {
    return this.#settings.secrets.sharesSession;
  }

  /** Once it is closed, and its `DELETE` is over if it gets one: no session's messages are searched for its ID any more. */
  forgetSession(): void {
    this.#settings.secrets.forgetSession();
  }

  /**
   * Closes, and tells the server that its session is over, if it gave a session ID: with one `DELETE`, also when this is
   * called again, within {@link UPSTREAM_NOTICE_MS} and whatever the answer is. Also after {@link close}, which sends none.
   */
  endSession(): Promise<void> {
    this.ending ??= this.tellServer();
    return this.ending;
  }

  private async tellServer(): Promise<void> {
    const closed = this.close();
    if (this.hasSession) await this.notify();
    await Promise.all([closed, this.idle()]);
  }

  /** Resolves once no connection is open and no reply waits. It stops nothing: a cancel notice under way still goes out. */
  async idle(): Promise<void> {
    while (this.open.size > 0) await Promise.all([...this.open].map((exchange) => exchange.closed));
  }

  private async stop(): Promise<void> {
    this.waiting.length = 0;
    const open = [...this.open];
    for (const exchange of open) exchange.fail();
    // One that had already ended may still be held for its cancel notice.
    for (const exchange of open) exchange.release();
    this.#agent.destroy();
    await Promise.all(open.map((exchange) => exchange.closed));
    this.onclose?.();
  }

  private exchange(message?: JSONRPCMessage, request?: JSONRPCRequest, ended?: (end: RequestEnd) => void): Exchange {
    const exchange = new Exchange(this.#settings, message, request, ended);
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
    await this.notify(notice);
    call.release();
  }

  /** Sends a reply to a request from the server, or lets it wait, or drops it. */
  private async reply(message: JSONRPCMessage): Promise<void> {
    if (this.replying === UPSTREAM_MAX_REPLIES) {
      if (this.waiting.length === UPSTREAM_MAX_WAITING_REPLIES) return;
      const { length } = JSON.stringify(message);
      if (this.waitingLength + length > UPSTREAM_MAX_WAITING_LENGTH) return;
      this.waiting.push({ message, length });
      this.waitingLength += length;
      return;
    }
    this.replying++;
    await this.notify(message);
    this.replying--;
    const next = this.waiting.shift();
    if (next === undefined) return;
    this.waitingLength -= next.length;
    // It takes this one's place, and `send` doesn't wait for it.
    void this.reply(next.message);
  }

  /** Sends a message, or without one the `DELETE`, whose failure changes nothing, within {@link UPSTREAM_NOTICE_MS}. */
  private async notify(message?: JSONRPCMessage): Promise<void> {
    const sending = this.exchange(message);
    const limit = setTimeout(() => sending.fail(), UPSTREAM_NOTICE_MS);
    await sending.done.catch(() => {});
    clearTimeout(limit);
  }
}
