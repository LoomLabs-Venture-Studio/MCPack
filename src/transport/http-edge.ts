import { createServer } from 'node:http';
import { refuseCapitalEntries } from './allowlist.js';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  isJsonContentType,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  parseJSONRPCMessage,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server';
import type { AuthInfo, McpHandlerRequestOptions, McpServerFactory } from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';
import { closeWithConnection } from './answers.js';
import type { Answers } from './answers.js';
import { principalFromAuthInfo, tokenFreeAuthInfo } from './auth-info.js';
import { echoRequestId } from './id-echo.js';
import {
  BATCH_REFUSED_BODY,
  EMPTY_REQUEST_BODY,
  FORBIDDEN_BODY,
  PARSE_ERROR_BODY,
  TOO_LARGE_BODY,
  UNREADABLE_REQUEST_BODY,
  answerDecisionId,
  decodeUtf8Strict,
  noopScan,
  notJsonRpcBody,
  readLimitedBody,
  scanRefusedBody,
} from './ingress.js';
import type { IngressScan, ReadBodyResult } from './ingress.js';
import { scanRawJson } from './raw-scan.js';
import type { RawScanReason } from './raw-scan.js';

// ─── Types ─────────────────────────────────────────────────────────────────────

/**
 * The request the edge hands to the SDK's Node adapter: the shape of
 * `NodeIncomingMessageLike` from `@modelcontextprotocol/node`, declared here so this
 * module has no static dependency on that optional package.
 *
 * @since v2.0 (Phase 17)
 */
export interface EdgeNodeRequest extends AsyncIterable<unknown> {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  auth?: AuthInfo;
}

/**
 * The fetch face of an MCP handler, as the SDK's Node adapter takes it.
 *
 * @since v2.0 (Phase 17)
 */
export interface FetchFaceHandler {
  fetch(request: Request, options?: McpHandlerRequestOptions): Promise<Response>;
}

/**
 * The part of `@modelcontextprotocol/node` the edge uses: `toNodeHandler`.
 *
 * @since v2.0 (Phase 17)
 */
export interface NodeAdapterModule {
  toNodeHandler(
    handler: FetchFaceHandler,
    options?: { onerror?: (error: Error) => void },
  ): (req: EdgeNodeRequest, res: ServerResponse, parsedBody?: unknown) => Promise<void>;
}

/**
 * Options of {@link createHttpEdge}.
 *
 * @since v2.0 (Phase 17)
 */
export interface HttpEdgeOptions {
  /** Builds a server per request (the SDK calls it once per HTTP request). */
  factory: McpServerFactory;
  /**
   * Verifies the `Authorization` header and returns the caller's frozen principal.
   * Any throw, or a value that is not a frozen principal, is answered with 401.
   */
  authenticate(endpoint: 'mcp', authorization: string | undefined): Promise<Principal>;
  /** The endpoint's public URL: its path is the one path served, and the metadata document names it. */
  resourceUrl: string;
  /** Authorization server issuer URLs listed in the protected resource metadata (RFC 9728). At least one. */
  authorizationServers: readonly string[];
  /** Listed as `scopes_supported` in the metadata document when given. */
  scopesSupported?: readonly string[];
  /** Per-request body limit in bytes. Default: the SDK's 4 MiB. */
  maxBodyBytes?: number;
  /**
   * Allowed `Host` hostnames (no port; IPv6 in brackets). Default: the resource URL's
   * hostname, plus `localhost`, `127.0.0.1` and `[::1]` when that hostname is one of them.
   */
  allowedHosts?: readonly string[];
  /**
   * Allowed `Origin` hostnames, in the SDK's convention: hostnames without scheme or
   * port, or `<scheme>://*` for an extension scheme. A request without `Origin` is
   * allowed; `Origin: null` never is. Default: as {@link HttpEdgeOptions.allowedHosts}.
   */
  allowedOrigins?: readonly string[];
  /** Raw-byte scan run on every body before parsing. Default: accept everything. */
  scan?: IngressScan;
  /**
   * Internal (19-05; carry C6): called once per body the scan refused, with the
   * authenticated caller and the raw scan's reason or `'hook'`, never with the
   * bytes. It resolves to the decision ID the refusal was recorded under, which
   * the answer carries (20-06). The 400 is written once it settles, so the
   * `denied` evidence record is committed before the refusal is sent. A callback
   * that is absent, throws, rejects or gives anything but a decision ID gets a
   * fresh one. Default: none.
   */
  onScanRefused?: (principal: Principal, reason: RawScanReason | 'hook') => string | Promise<string>;
  /**
   * Internal (22-23): where the Node face enters its requests, for the shutdown to wait for their answers. The fetch
   * face doesn't: the caller's own server sends its answers. Default: none.
   */
  answers?: Answers | undefined;
  /** Loads `@modelcontextprotocol/node`. Injectable so a missing package can be tested. */
  importNode?: () => Promise<NodeAdapterModule>;
}

/**
 * MCPack's HTTP ingress edge, with two faces over the same checks.
 *
 * @since v2.0 (Phase 17)
 */
export interface HttpEdge {
  /** The `node:http` request listener. Never rejects. */
  listener(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** The same edge for an in-process `Request` (benchmarks, tests). */
  fetch(request: Request): Promise<Response>;
  /** The URL of the OAuth Protected Resource Metadata document; the 401 challenge names it. */
  readonly resourceMetadataUrl: string;
  /** Closes the SDK handler (in-flight servers are torn down). */
  close(): Promise<void>;
}

/**
 * Options of {@link createHttpServer}.
 *
 * @since v2.0 (Phase 17)
 */
export interface HttpServerOptions {
  /** Time allowed to receive a whole request, headers and body. Default 30,000 ms. */
  requestTimeoutMs?: number;
  /** Time allowed to receive the request headers. Default 15,000 ms; at most `requestTimeoutMs`. */
  headersTimeoutMs?: number;
}

// ─── Fixed answers ─────────────────────────────────────────────────────────────
//
// Every refusal is built from a fixed text (`ingress.ts`, draft §6.1). Only a scan,
// hook or not-JSON-RPC refusal holds a part of the request: the `id` the top-level
// pass echoes (`id-echo.ts`, draft §6.2). The answers that aren't ingress refusals
// (the 401 challenge, 404, 405, 415 and 500) are as they were before Phase 20.

/** A complete HTTP answer: status, headers, body. */
interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const NOT_FOUND_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Not found"}}';
const METHOD_NOT_ALLOWED_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Method not allowed"}}';
const UNSUPPORTED_MEDIA_TYPE_BODY =
  '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Unsupported Media Type: Content-Type must be application/json"}}';
const INTERNAL_ERROR_BODY = '{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}';

/** The one description every 401 carries, whatever the verifier said (research Pitfall 6). */
const INVALID_TOKEN_DESCRIPTION = 'The access token is invalid.';

/** The duck-typed request's stream throws this if the SDK ever tries to read it. */
const STREAM_READ_REFUSED = 'MCPack: the SDK must not read the request stream';

const MISSING_NODE_PEER =
  'MCPack: HTTP serving requires the optional peer dependency @modelcontextprotocol/node. Install it with: npm install @modelcontextprotocol/node';

/**
 * A JSON answer. `close` adds `Connection: close`, for refusals sent before the body
 * was read: the connection then ends instead of Node reading and discarding the rest.
 */
function jsonAnswer(status: number, body: string, close: boolean, extra: Record<string, string> = {}): Answer {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    ...extra,
  };
  if (close) headers.connection = 'close';
  return Object.freeze({ status, headers: Object.freeze(headers), body });
}

const FORBIDDEN = jsonAnswer(403, FORBIDDEN_BODY, true);
const NOT_FOUND = jsonAnswer(404, NOT_FOUND_BODY, true);
const POST_ONLY = jsonAnswer(405, METHOD_NOT_ALLOWED_BODY, true, { allow: 'POST' });
const METADATA_METHOD_NOT_ALLOWED = jsonAnswer(405, METHOD_NOT_ALLOWED_BODY, true, { allow: 'GET, OPTIONS' });

/**
 * The protected resource metadata document is public (RFC 9728), so any web origin
 * may read it: browser-based clients such as MCP Inspector fetch it cross-origin.
 * Only the metadata path carries CORS headers.
 */
const CORS_ANY_ORIGIN: Readonly<Record<string, string>> = Object.freeze({ 'access-control-allow-origin': '*' });

/**
 * The CORS preflight answer on the metadata path: GET, and the one request header
 * the SDK client adds when it discovers the metadata (`MCP-Protocol-Version`). A
 * fixed answer: nothing from the request is echoed.
 */
const METADATA_PREFLIGHT: Answer = Object.freeze({
  status: 204,
  headers: Object.freeze({
    ...CORS_ANY_ORIGIN,
    'access-control-allow-methods': 'GET',
    'access-control-allow-headers': 'mcp-protocol-version',
    'access-control-max-age': '86400',
  }),
  body: '',
});
const UNSUPPORTED_MEDIA_TYPE = jsonAnswer(415, UNSUPPORTED_MEDIA_TYPE_BODY, true);
const TOO_LARGE = jsonAnswer(413, TOO_LARGE_BODY, true);
const EMPTY_REQUEST = jsonAnswer(400, EMPTY_REQUEST_BODY, false);
const UNREADABLE_REQUEST = jsonAnswer(400, UNREADABLE_REQUEST_BODY, false);
const PARSE_ERROR = jsonAnswer(400, PARSE_ERROR_BODY, false);
const BATCH_REFUSED = jsonAnswer(400, BATCH_REFUSED_BODY, false);
const NOT_JSON_RPC_NO_ID = jsonAnswer(400, notJsonRpcBody(null), false);
const INTERNAL_ERROR = jsonAnswer(500, INTERNAL_ERROR_BODY, false);

function writeAnswer(res: ServerResponse, answer: Answer): void {
  res.writeHead(answer.status, answer.headers);
  res.end(answer.body);
}

/**
 * 413 with `Connection: close` once the body passed the limit part-way through the
 * read. The connection lingers like every other early answer (see
 * {@link lingerOnClose}), so a client still uploading receives the whole 413 instead of
 * a reset. The request stays paused: no more of the body is read, and the socket is
 * destroyed when the client closes or after {@link LINGER_MS}.
 */
function answerTooLarge(req: IncomingMessage, res: ServerResponse): void {
  lingerOnClose(req.socket);
  writeAnswer(res, TOO_LARGE);
}

/**
 * How long a connection stays open, discarding input, after an answer sent before
 * its body was read.
 */
const LINGER_MS = 2_000;

/**
 * Sockets closing after an answer sent before the body was read, each with the
 * number of later requests that arrived on it. No later request on such a socket is
 * served (see the top of the edge's listener).
 */
const closing = new WeakMap<Socket, number>();

/**
 * Requests that arrived with `Expect: 100-continue` on a server from
 * {@link createHttpServer}, which handles Node's `checkContinue` event. For these the
 * edge sends `100 Continue` itself, and only once the caller is authenticated: a caller
 * without a valid token gets its 401 without ever being asked to send its body.
 */
const awaitingContinue = new WeakSet<IncomingMessage>();

/**
 * Later requests ignored on a closing socket before it is destroyed. A well-behaved
 * client sends none after `Connection: close`, and a pipelining client a few at most;
 * past this, the connection is destroyed, so a flood can't make Node parse and hold
 * requests for the whole linger.
 */
const MAX_REQUESTS_WHILE_CLOSING = 8;

/**
 * Makes this socket close gracefully after its `Connection: close` answer.
 *
 * Node calls `socket.destroySoon()` once such an answer is written. Destroying a
 * socket while the client is still sending its body makes the TCP stack send a
 * reset, and the client can lose the answer it was about to read (measured: most
 * clients sending 1 to 4 MiB lost an early 401). Here the socket half-closes instead
 * (FIN after the answer) while Node keeps reading and discarding the unread body,
 * and it is destroyed when the client closes or after {@link LINGER_MS}. Nothing is
 * buffered. Node keeps parsing what arrives meanwhile, so the socket is also marked
 * as closing: any later request on it is never served.
 */
function lingerOnClose(socket: Socket): void {
  closing.set(socket, 0);
  socket.destroySoon = (): void => {
    socket.end();
    const timer = setTimeout(() => socket.destroy(), LINGER_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
}

function toResponse(answer: Answer): Response {
  // A 204 may not carry a body, not even an empty one, in a fetch Response.
  return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: answer.headers });
}

// ─── Startup checks ────────────────────────────────────────────────────────────

function describeValue(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : typeof value;
}

/** Copies a list of non-empty strings (URLs when `urls`), or throws naming the bad entry. */
function stringList(name: string, value: unknown, urls = false): string[] {
  if (!Array.isArray(value)) throw new Error(`MCPack: ${name} must be an array of strings, got ${describeValue(value)}.`);
  return value.map((entry: unknown, index) => {
    if (typeof entry !== 'string' || entry === '' || (urls && !URL.canParse(entry))) {
      throw new Error(`MCPack: ${name}[${index}] must be a non-empty ${urls ? 'URL ' : ''}string, got ${describeValue(entry)}.`);
    }
    return entry;
  });
}

function requireFunction(name: string, value: unknown): void {
  if (typeof value !== 'function') throw new Error(`MCPack: ${name} must be a function, got ${describeValue(value)}.`);
}

function parseResourceUrl(value: unknown): URL {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    throw new Error(`MCPack: resourceUrl must be an absolute http or https URL, got ${describeValue(value)}.`);
  }
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`MCPack: resourceUrl must be an absolute http or https URL, got ${describeValue(value)}.`);
  }
  return url;
}

function positiveInteger(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MCPack: ${name} must be a positive integer, got ${typeof value === 'number' ? String(value) : describeValue(value)}.`);
  }
  return value;
}

// ─── Fetch-face body reader ────────────────────────────────────────────────────

const CONTENT_LENGTH = /^\d+$/;
const INITIAL_BODY_CAPACITY = 16 * 1024;
const NO_BYTES: Buffer = Buffer.alloc(0);
const ignore = (): void => {};

/**
 * Reads a fetch `Request` body with the same memory rule as `readLimitedBody` (the
 * declared `Content-Length` was already checked before authentication): each chunk
 * is copied into one buffer that grows geometrically up to `maxBytes`, and the first
 * chunk past the limit stops the read and cancels the stream. A chunk that is not a
 * `Uint8Array`, or a stream that errors, is `aborted`.
 */
async function readFetchBody(request: Request, maxBytes: number): Promise<ReadBodyResult> {
  if (request.body === null) return { ok: true, bytes: NO_BYTES };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return { ok: false, reason: 'aborted' };
  }
  let body = NO_BYTES;
  let size = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return { ok: false, reason: 'aborted' };
    }
    if (chunk.done) return { ok: true, bytes: body.subarray(0, size) };
    const value: unknown = chunk.value;
    if (!(value instanceof Uint8Array)) {
      reader.cancel().catch(ignore);
      return { ok: false, reason: 'aborted' };
    }
    const needed = size + value.byteLength;
    if (needed > maxBytes) {
      reader.cancel().catch(ignore);
      return { ok: false, reason: 'too_large' };
    }
    if (needed > body.length) {
      const grown = Buffer.alloc(Math.min(maxBytes, Math.max(needed, body.length * 2, INITIAL_BODY_CAPACITY)));
      body.copy(grown, 0, 0, size);
      body = grown;
    }
    body.set(value, size);
    size = needed;
  }
}

// ─── The edge ──────────────────────────────────────────────────────────────────

/** A refusal from the body or authentication steps. */
interface Refusal {
  readonly ok: false;
  readonly answer: Answer;
}

/**
 * A scan refusal: its answer is built once its record gives the decision ID. `id`
 * is the echoed `id`, read while the bytes are at hand.
 */
interface ScanRefusal {
  readonly ok: false;
  readonly scan: RawScanReason | 'hook';
  readonly id: string | null;
}

/** A parsed body, a refusal with its answer, or a scan refusal. */
type Parsed = { readonly ok: true; readonly parsed: object } | Refusal | ScanRefusal;

/** What the checks before authentication need: no body byte is read for them. */
interface RequestHead {
  readonly method: string;
  readonly path: string;
  readonly host: string | null | undefined;
  readonly origin: string | null | undefined;
  readonly contentType: string | null | undefined;
  readonly contentLength: string | null | undefined;
}

/** The path of an origin-form request target (`/path?query`), or undefined for any other form. */
function originFormPath(target: string | undefined): string | undefined {
  if (target === undefined || !target.startsWith('/') || target.startsWith('//')) return undefined;
  const query = target.indexOf('?');
  return query === -1 ? target : target.slice(0, query);
}

/**
 * Builds MCPack's HTTP ingress edge in front of the SDK's per-request handler
 * (`createMcpHandler(factory)` with its default stateless legacy serving, D-17-04).
 *
 * Every request passes these checks in order, and each refusal is a fixed answer
 * that never reaches the factory:
 * 1. `Host` against its allowlist → 403, then `Origin` against its allowlist → 403,
 *    except on the metadata path (the document is public);
 * 2. path and method: on the metadata path, `GET` serves the RFC 9728 document
 *    without authentication and with `Access-Control-Allow-Origin: *`, `OPTIONS`
 *    gets a fixed CORS preflight (204), any other method → 405; any other path
 *    → 404; a method other than `POST` → 405;
 * 3. `Content-Type` other than `application/json` (parameters allowed) → 415;
 * 4. a declared `Content-Length` over the limit (or not plain digits) → 413, from the
 *    header alone;
 * 5. `authenticate('mcp', Authorization)`: a throw, or a value that isn't a frozen
 *    principal → 401 with `WWW-Authenticate: Bearer error="invalid_token",
 *    error_description="The access token is invalid.", resource_metadata="…"`;
 * 6. only now the body, read by MCPack with the byte limit enforced while reading
 *    (over the limit → 413 with `Connection: close`; the request stays paused and the
 *    connection lingers, then closes);
 *    then empty → 400 `-32600`; scan refusal (anything but `{ ok: true }`, or a throw)
 *    → 400 `-32600` with the echoed `id` and a decision ID, once `onScanRefused` has
 *    recorded it (19-05, 20-06); invalid UTF-8 or JSON → 400 `-32700`; a JSON array
 *    → 400 `-32600` (batch); anything else that isn't a JSON-RPC 2.0 message (the
 *    SDK's `parseJSONRPCMessage`, as on stdio) → 400 `-32600` with the echoed `id`.
 *
 * So a caller without a valid token never has its body read, buffered or parsed.
 * Every answer sent before the body is read (steps 1 to 5) carries
 * `Connection: close`; on the Node face the connection then lingers briefly,
 * discarding input, so a client still sending its body receives the whole answer;
 * on the fetch face the body stream is cancelled. The body is parsed once, and the
 * edge hands the parsed value to the SDK (`parsedBody`), so the SDK never reads the
 * request stream, with the `Authorization` header removed and a token-free
 * `AuthInfo` that carries the principal (D-17-34).
 *
 * Rejects if `@modelcontextprotocol/node` can't be loaded, or if an option is invalid.
 *
 * @since v2.0 (Phase 17)
 */
export async function createHttpEdge(opts: HttpEdgeOptions): Promise<HttpEdge> {
  // ── Snapshot and check the options ──
  requireFunction('factory', opts.factory);
  requireFunction('authenticate', opts.authenticate);
  const resource = parseResourceUrl(opts.resourceUrl);
  const resourceUrl = opts.resourceUrl;
  const authorizationServers = stringList('authorizationServers', opts.authorizationServers, true);
  if (authorizationServers.length === 0) throw new Error('MCPack: authorizationServers must list at least one authorization server.');
  const scopesSupported = opts.scopesSupported === undefined ? undefined : stringList('scopesSupported', opts.scopesSupported);
  const maxBodyBytes =
    opts.maxBodyBytes === undefined ? DEFAULT_MAX_REQUEST_BODY_SIZE : positiveInteger('maxBodyBytes', opts.maxBodyBytes);
  const loopback = localhostAllowedHostnames().includes(resource.hostname);
  const defaultHosts = loopback ? [resource.hostname, ...localhostAllowedHostnames()] : [resource.hostname];
  const defaultOrigins = loopback ? [resource.hostname, ...localhostAllowedOrigins()] : [resource.hostname];
  const allowedHosts = opts.allowedHosts === undefined ? defaultHosts : stringList('allowedHosts', opts.allowedHosts);
  const allowedOrigins = opts.allowedOrigins === undefined ? defaultOrigins : stringList('allowedOrigins', opts.allowedOrigins);
  refuseCapitalEntries('allowedHosts', allowedHosts);
  refuseCapitalEntries('allowedOrigins', allowedOrigins);
  if (opts.scan !== undefined) requireFunction('scan', opts.scan);
  if (opts.onScanRefused !== undefined) requireFunction('onScanRefused', opts.onScanRefused);
  const onScanRefused = opts.onScanRefused;
  if (opts.importNode !== undefined) requireFunction('importNode', opts.importNode);
  const scan: IngressScan = opts.scan ?? noopScan;
  const authenticate = opts.authenticate.bind(opts);
  const importNode = opts.importNode ?? ((): Promise<NodeAdapterModule> => import('@modelcontextprotocol/node'));

  // ── Load the optional Node adapter before building anything ──
  let adapter: NodeAdapterModule;
  try {
    adapter = await importNode();
  } catch {
    throw new Error(MISSING_NODE_PEER);
  }
  if (typeof adapter?.toNodeHandler !== 'function') throw new Error(MISSING_NODE_PEER);

  const warned = new Set<string>();
  const warnOnce = (key: string, text: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(text);
  };

  const handler = createMcpHandler(opts.factory);
  const node = adapter.toNodeHandler(handler, {
    onerror: () => warnOnce('adapter', 'MCPack: the SDK Node adapter failed to serve a request (answered 500).'),
  });

  // ── Fixed documents and answers for this endpoint ──
  const resourcePath = resource.pathname;
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const metadataPath = new URL(resourceMetadataUrl).pathname;
  const metadata: Record<string, unknown> = {
    resource: resourceUrl,
    authorization_servers: authorizationServers,
    bearer_methods_supported: ['header'],
  };
  if (scopesSupported !== undefined) metadata.scopes_supported = scopesSupported;
  const METADATA = jsonAnswer(200, JSON.stringify(metadata), false, CORS_ANY_ORIGIN);

  const challenge = bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, INVALID_TOKEN_DESCRIPTION), {
    resourceMetadataUrl,
  });
  const challengeBody = await challenge.text();
  const challengeHeaders: Record<string, string> = Object.fromEntries(challenge.headers);
  challengeHeaders['content-length'] = String(Buffer.byteLength(challengeBody));
  // A 401 is always sent before the body is read.
  challengeHeaders.connection = 'close';
  const CHALLENGE: Answer = Object.freeze({
    status: challenge.status,
    headers: Object.freeze(challengeHeaders),
    body: challengeBody,
  });

  // ── Checks shared by both faces ──

  /** Steps 1 to 4. Undefined means "authenticate". */
  const checkHead = (head: RequestHead): Answer | undefined => {
    if (!validateHostHeader(head.host, allowedHosts).ok) return FORBIDDEN;
    // The public metadata document is readable from any web origin, so its path
    // answers before the Origin check (the Host check above still applies).
    if (head.path === metadataPath) {
      if (head.method === 'GET') return METADATA;
      if (head.method === 'OPTIONS') return METADATA_PREFLIGHT;
      return METADATA_METHOD_NOT_ALLOWED;
    }
    if (!validateOriginHeader(head.origin, allowedOrigins).ok) return FORBIDDEN;
    if (head.path !== resourcePath) return NOT_FOUND;
    if (head.method !== 'POST') return POST_ONLY;
    if (!isJsonContentType(head.contentType)) return UNSUPPORTED_MEDIA_TYPE;
    const declared = head.contentLength;
    if (declared !== null && declared !== undefined && (!CONTENT_LENGTH.test(declared) || Number(declared) > maxBodyBytes)) {
      return TOO_LARGE;
    }
    return undefined;
  };

  /** Why the scan refused the body, or undefined when it passes. Only a result whose `ok` is exactly `true` passes; a throw is a refusal. */
  const scanRefusal = (bytes: Uint8Array): RawScanReason | 'hook' | undefined => {
    // The built-in raw scan (ADR-003 §5a) always runs first; the hook can only add refusals.
    const scanned = scanRawJson(bytes);
    if (!scanned.ok) return scanned.reason;
    let result: unknown;
    try {
      result = scan(bytes, 'http');
    } catch {
      warnOnce('scan', 'MCPack: the ingress scan hook threw; the request was refused.');
      return 'hook';
    }
    return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === true ? undefined : 'hook';
  };

  /**
   * Step 6 after the read: empty, scan, then UTF-8, JSON, batch, object and
   * JSON-RPC checks. The `id` pass runs only on a refusal that echoes the `id`.
   */
  const checkBody = (bytes: Uint8Array): Parsed => {
    if (bytes.length === 0) return { ok: false, answer: EMPTY_REQUEST };
    const refused = scanRefusal(bytes);
    if (refused !== undefined) return { ok: false, scan: refused, id: echoRequestId(bytes) };
    const text = decodeUtf8Strict(bytes);
    if (text === undefined) return { ok: false, answer: PARSE_ERROR };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, answer: PARSE_ERROR };
    }
    if (Array.isArray(parsed)) return { ok: false, answer: BATCH_REFUSED };
    if (typeof parsed !== 'object' || parsed === null) return { ok: false, answer: NOT_JSON_RPC_NO_ID };
    // The SDK checks `parsedBody` again itself: it takes no message already checked.
    try {
      parseJSONRPCMessage(parsed);
    } catch {
      return { ok: false, answer: jsonAnswer(400, notJsonRpcBody(echoRequestId(bytes)), false) };
    }
    return { ok: true, parsed };
  };

  /**
   * A refused body's answer. A scan refusal's `denied` record (19-05) is written
   * first, and the answer carries its decision ID; a callback that fails changes
   * nothing but that the ID is a fresh one.
   */
  const refusalAnswer = async (auth: AuthInfo, body: Refusal | ScanRefusal): Promise<Answer> => {
    if (!('scan' in body)) return body.answer;
    let decisionId: unknown;
    if (onScanRefused !== undefined) {
      try {
        decisionId = await onScanRefused(principalFromAuthInfo(auth)!, body.scan);
      } catch {
        warnOnce('scan-record', 'MCPack: a scan refusal could not be recorded; the request was refused.');
      }
    }
    return jsonAnswer(400, scanRefusedBody(body.scan, body.id, answerDecisionId(decisionId)), false);
  };

  /** Step 5: the token-free AuthInfo for the caller, or undefined (answer 401). */
  const authenticateCaller = async (authorization: string | undefined): Promise<AuthInfo | undefined> => {
    let value: unknown;
    try {
      value = await authenticate('mcp', authorization);
    } catch {
      return undefined;
    }
    let info: AuthInfo | undefined;
    try {
      info = tokenFreeAuthInfo(value as Principal);
    } catch {
      info = undefined;
    }
    // The principal must read back out of the AuthInfo the SDK will carry.
    if (info === undefined || principalFromAuthInfo(info) !== value) {
      warnOnce('principal', 'MCPack: authenticate returned a value that is not a frozen Principal; the request was refused.');
      return undefined;
    }
    return info;
  };

  // ── Node face ──

  /**
   * Writes an answer sent before the body is read. Every answer that closes the
   * connection, a 413 from the declared length included, lingers first (see
   * {@link lingerOnClose}).
   */
  const answerBeforeBody = (req: IncomingMessage, res: ServerResponse, answer: Answer): void => {
    if (answer.headers.connection === 'close') lingerOnClose(req.socket);
    writeAnswer(res, answer);
  };

  /**
   * Step 6 on the Node face: the parsed body, or undefined once a refusal has been
   * written. The raw bytes live only in this frame, so they are garbage once the SDK
   * has the request.
   */
  const readNodeBody = async (req: IncomingMessage, res: ServerResponse, auth: AuthInfo): Promise<object | undefined> => {
    const read = await readLimitedBody(req, maxBodyBytes);
    if (!read.ok) {
      if (read.reason === 'too_large') answerTooLarge(req, res);
      else res.destroy();
      return undefined;
    }
    const body = checkBody(read.bytes);
    if (!body.ok) {
      writeAnswer(res, await refusalAnswer(auth, body));
      return undefined;
    }
    return body.parsed;
  };

  const listener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A request on a connection that already got an answer with `Connection: close`
    // (QA W3-M1): never checked, authenticated, built or answered, and no state is
    // kept for it. It is left unread rather than destroyed at once, because destroying
    // the socket while the client is still sending would reset the connection and the
    // client could lose the first answer; past MAX_REQUESTS_WHILE_CLOSING it is
    // destroyed anyway.
    const later = closing.get(req.socket);
    if (later !== undefined) {
      if (later >= MAX_REQUESTS_WHILE_CLOSING) req.socket.destroy();
      else closing.set(req.socket, later + 1);
      return;
    }
    const left = opts.answers?.begin(() => res.headersSent);
    if (left !== undefined) res.once('close', left);
    closeWithConnection(req, res);
    try {
      const target = req.url;
      const refusal = checkHead({
        method: String(req.method),
        path: originFormPath(target) ?? '',
        host: req.headers.host,
        origin: req.headers.origin,
        contentType: req.headers['content-type'],
        contentLength: req.headers['content-length'],
      });
      if (refusal !== undefined) {
        answerBeforeBody(req, res, refusal);
        return;
      }
      const auth = await authenticateCaller(req.headers.authorization);
      if (auth === undefined) {
        answerBeforeBody(req, res, CHALLENGE);
        return;
      }
      // Only an authenticated caller that sent `Expect: 100-continue` is told to send its body.
      if (awaitingContinue.has(req)) res.writeContinue();
      const parsedBody = await readNodeBody(req, res, auth);
      if (parsedBody === undefined) return;
      // Nobody can hear its answer any more (its body ended after an answer that ends the connection), and the SDK
      // wouldn't be told: it isn't run.
      if (res.destroyed) return;
      // A subscription's stream stays open; it is no answer to wait for.
      if ((parsedBody as { method?: unknown }).method === 'subscriptions/listen') left?.();
      const headers: Record<string, string | string[] | undefined> = { ...req.headers };
      delete headers.authorization;
      const edgeReq: EdgeNodeRequest = {
        method: 'POST',
        url: target,
        headers,
        auth,
        [Symbol.asyncIterator](): AsyncIterator<unknown> {
          throw new Error(STREAM_READ_REFUSED);
        },
      };
      await node(edgeReq, res, parsedBody);
    } catch {
      warnOnce('internal', 'MCPack: the HTTP edge could not answer a request.');
      if (res.headersSent) res.destroy();
      else writeAnswer(res, INTERNAL_ERROR);
    }
  };

  // ── Fetch face ──

  /** An answer sent before the body is read: the body stream is cancelled, never read. */
  const answerFetchBeforeBody = (request: Request, answer: Answer): Response => {
    request.body?.cancel().catch(ignore);
    return toResponse(answer);
  };

  /** Step 6 on the fetch face; as on the Node face, the raw bytes stay in this frame. */
  const readFetchFaceBody = async (request: Request): Promise<Parsed> => {
    const read = await readFetchBody(request, maxBodyBytes);
    if (!read.ok) return { ok: false, answer: read.reason === 'too_large' ? TOO_LARGE : UNREADABLE_REQUEST };
    return checkBody(read.bytes);
  };

  const fetchFace = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const refusal = checkHead({
        method: request.method,
        path: url.pathname,
        host: request.headers.get('host') ?? url.host,
        origin: request.headers.get('origin'),
        contentType: request.headers.get('content-type'),
        contentLength: request.headers.get('content-length'),
      });
      if (refusal !== undefined) return answerFetchBeforeBody(request, refusal);
      const auth = await authenticateCaller(request.headers.get('authorization') ?? undefined);
      if (auth === undefined) return answerFetchBeforeBody(request, CHALLENGE);
      const body = await readFetchFaceBody(request);
      if (!body.ok) return toResponse(await refusalAnswer(auth, body));
      // The SDK takes the body from `parsedBody` and never reads the Request's own
      // (on the Node face the stream refuses to be read). So the forwarded Request
      // carries no body: nothing is serialized again or wrapped in a stream per
      // request, and none of the original body's framing headers is kept.
      const headers = new Headers(request.headers);
      headers.delete('authorization');
      headers.delete('content-length');
      headers.delete('content-encoding');
      headers.delete('transfer-encoding');
      const forwarded = new Request(url, { method: 'POST', headers, signal: request.signal });
      return await handler.fetch(forwarded, { authInfo: auth, parsedBody: body.parsed });
    } catch {
      warnOnce('internal', 'MCPack: the HTTP edge could not answer a request.');
      return toResponse(INTERNAL_ERROR);
    }
  };

  return Object.freeze({
    listener,
    fetch: fetchFace,
    resourceMetadataUrl,
    close: () => handler.close(),
  });
}

// ─── node:http server ──────────────────────────────────────────────────────────

/**
 * Creates (does not start) a `node:http` server that serves `edge`, with
 * `requestTimeout` and `headersTimeout` set, so a client that sends headers and then
 * stalls, or never finishes its headers, is cut off (Node answers 408 and closes the
 * connection). The server checks for expired requests at least once a second.
 *
 * A request with `Expect: 100-continue` is handed to the edge without Node's automatic
 * `100 Continue` (the server handles `checkContinue`): the edge sends it only after
 * authentication, so a caller without a valid token is never asked for its body. A
 * plain `node:http` server running `edge.listener` keeps Node's automatic answer.
 *
 * @since v2.0 (Phase 17)
 */
export function createHttpServer(edge: HttpEdge, opts: HttpServerOptions = {}): HttpServer {
  const requestTimeout = positiveInteger('requestTimeoutMs', opts.requestTimeoutMs ?? 30_000);
  const headersTimeout = positiveInteger('headersTimeoutMs', opts.headersTimeoutMs ?? 15_000);
  if (headersTimeout > requestTimeout) {
    throw new Error(`MCPack: headersTimeoutMs (${headersTimeout}) must not exceed requestTimeoutMs (${requestTimeout}).`);
  }
  const server = createServer(
    { requestTimeout, headersTimeout, connectionsCheckingInterval: Math.min(1_000, Math.ceil(headersTimeout / 2)) },
    (req, res) => {
      edge.listener(req, res).catch(() => res.destroy());
    },
  );
  server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
    awaitingContinue.add(req);
    edge.listener(req, res).catch(() => res.destroy());
  });
  return server;
}
