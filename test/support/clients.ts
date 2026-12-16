/**
 * The four-way client matrix for the both-eras tests (plan 17-17, reused by
 * 17-18 and Phase 18): three client kinds, each over MCPack's stdio transport
 * (in process, through `test/support/line-transport.ts`) or its Streamable
 * HTTP endpoint.
 *
 * | Kind          | Client                                   | Negotiated protocol             |
 * |---------------|------------------------------------------|---------------------------------|
 * | `sdk2-modern` | SDK 2.x `Client`, pinned to 2026-07-28   | `2026-07-28`                    |
 * | `sdk2-legacy` | SDK 2.x `Client`, default (legacy) mode  | `2025-11-25`                    |
 * | `sdk1`        | SDK 1.x `Client`                         | the SDK 1.x latest (`2025-11-25` at the locked version) |
 *
 * Every connect asserts the negotiated protocol and throws if it is not the
 * kind's own, so a silent fallback to another era fails the test (QA finding
 * F-7: a Phase 16 benchmark run fell back to the 2025 era unnoticed).
 *
 * - SDK 2.x: `client.getNegotiatedProtocolVersion()`.
 * - SDK 1.x: the `initialize` result the client accepted, read off the wire.
 *   When the transport also records it (the SDK 1.x client calls the
 *   transport's `setProtocolVersion` from SDK 1.x versions on), the two must
 *   agree. SDK 1.0.0, CI's floor, calls nothing, so the wire is the one source
 *   that works on every 1.x version.
 *
 * SDK 1.0.0 has no Streamable HTTP client, so `SDK1_HTTP_AVAILABLE` is false
 * there and `connectHttp('sdk1', …)` throws; tests skip that cell.
 *
 * @since v2.0 (Phase 17)
 */
import type { PassThrough } from 'node:stream';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ClientOptions, FetchLike } from '@modelcontextprotocol/client';
import { Client as Sdk1Client } from '@modelcontextprotocol/sdk/client/index.js';
import { LATEST_PROTOCOL_VERSION as SDK1_LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { LineClientTransport, createStdioPair } from './line-transport.js';

// ─── Contracts ─────────────────────────────────────────────────────────────────

/** One of the three client kinds. @since v2.0 (Phase 17) */
export type ClientKind = 'sdk2-modern' | 'sdk2-legacy' | 'sdk1';

/** Every client kind, in a fixed order. @since v2.0 (Phase 17) */
export const CLIENT_KINDS: readonly ClientKind[] = Object.freeze(['sdk2-modern', 'sdk2-legacy', 'sdk1'] as const);

/** The protocol each kind must negotiate. @since v2.0 (Phase 17) */
export const EXPECTED_PROTOCOL: Readonly<Record<ClientKind, string>> = Object.freeze({
  'sdk2-modern': '2026-07-28',
  'sdk2-legacy': '2025-11-25',
  sdk1: SDK1_LATEST_PROTOCOL_VERSION,
});

// SDK 1.0.0 (CI's SDK floor job) has no Streamable HTTP client; later 1.x versions do.
const sdk1Http = await import('@modelcontextprotocol/sdk/client/streamableHttp.js').catch(() => undefined);

/** False on SDK 1.x versions without a Streamable HTTP client (1.0.0). @since v2.0 (Phase 17) */
export const SDK1_HTTP_AVAILABLE: boolean = sdk1Http !== undefined;

/** A `tools/call` result as the tests read it. @since v2.0 (Phase 17) */
export interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
  structuredContent?: unknown;
  /** 2026-07-28 results carry the server's identity envelope here. */
  _meta?: Record<string, unknown>;
}

/** A parsed `search_tools` response. @since v2.0 (Phase 17) */
export interface SearchResponse {
  tools: Array<{ name: string; loaded?: boolean; schema?: object; description?: string }>;
  total_available: number;
  showing: number;
  session_handle?: string;
}

/** One connected client of any kind. @since v2.0 (Phase 17) */
export interface ConnectedClient {
  readonly kind: ClientKind;
  /** The negotiated protocol, already asserted equal to {@link EXPECTED_PROTOCOL}. */
  readonly protocol: string;
  /** `tools/list`, as names. */
  listTools(): Promise<string[]>;
  /** `search_tools` with `args`; throws if the result is an error. */
  search(args: Record<string, unknown>): Promise<SearchResponse>;
  /** `tools/call` of `name`, the raw result; `meta`, if given, is sent as the request's `_meta` (21A-21b). */
  call(name: string, args?: Record<string, unknown>, meta?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/** Options shared by both connect functions. @since v2.0 (Phase 17) */
export interface ConnectOptions {
  /** Default `{ name: 'eras-<kind>', version: '1' }` (IE-2 overrides it). */
  readonly clientInfo?: { name: string; version: string };
}

/** Options for {@link connectHttp}. @since v2.0 (Phase 17) */
export interface HttpConnectOptions extends ConnectOptions {
  /** Called with every HTTP response the client receives (for example to read its headers). */
  readonly onResponse?: (response: Response) => void;
}

/** What {@link connectStdio} gives the server side: MCPack's `serveStdio` fits. @since v2.0 (Phase 17) */
export type StdioServe = (io: { input: PassThrough; output: PassThrough }) => Promise<{ close(): Promise<void> }>;

// ─── Era assertion ─────────────────────────────────────────────────────────────

/**
 * Throw unless `negotiated` is the protocol `kind` must negotiate (F-7).
 *
 * @since v2.0 (Phase 17)
 */
export function assertEra(kind: ClientKind, negotiated: string | undefined): string {
  const expected = EXPECTED_PROTOCOL[kind];
  if (negotiated !== expected) {
    throw new Error(`clients: a ${kind} client negotiated ${String(negotiated)}, expected ${expected} (silent era fallback, F-7)`);
  }
  return negotiated;
}

/**
 * Record the `protocolVersion` of the first `initialize` result that reaches
 * the client through `transport`. Both SDK 1.x clients assign the transport's
 * `onmessage` in `connect`, so the setter sees it.
 */
function recordInitialize(transport: object): () => string | undefined {
  let version: string | undefined;
  let handler: ((message: unknown, extra?: unknown) => void) | undefined;
  Object.defineProperty(transport, 'onmessage', {
    configurable: true,
    enumerable: true,
    get: () => handler,
    set: (fn: ((message: unknown, extra?: unknown) => void) | undefined) => {
      handler =
        fn === undefined
          ? undefined
          : (message, extra) => {
              const result = (message as { result?: { protocolVersion?: unknown; serverInfo?: unknown } }).result;
              if (version === undefined && typeof result?.protocolVersion === 'string' && result.serverInfo !== undefined) {
                version = result.protocolVersion;
              }
              fn(message, extra);
            };
    },
  });
  return () => version;
}

/** The SDK 1.x era: the wire's `initialize` result, cross-checked with what the transport recorded. */
function sdk1Protocol(wire: string | undefined, recorded: string | undefined): string | undefined {
  if (recorded !== undefined && recorded !== wire) {
    throw new Error(`clients: the sdk1 transport recorded ${recorded} but initialize returned ${String(wire)}`);
  }
  return wire;
}

/** A line transport that also records what the SDK 1.x client sets as its protocol version. */
class RecordingLineTransport extends LineClientTransport {
  protocolVersion: string | undefined;
  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }
}

// ─── Clients ───────────────────────────────────────────────────────────────────

const MODERN: ClientOptions = { versionNegotiation: { mode: { pin: '2026-07-28' } } };

/** SDK 1.0.0's client requires an options object with capabilities. */
const SDK1_OPTIONS = { capabilities: {} };

function clientInfoFor(kind: ClientKind, opts: ConnectOptions | undefined): { name: string; version: string } {
  return opts?.clientInfo ?? { name: `eras-${kind}`, version: '1' };
}

function sdk2Client(kind: ClientKind, opts: ConnectOptions | undefined): Client {
  return kind === 'sdk2-modern' ? new Client(clientInfoFor(kind, opts), MODERN) : new Client(clientInfoFor(kind, opts));
}

function parseSearch(result: ToolResult): SearchResponse {
  const text = result.content[0]?.text;
  if (result.isError === true || text === undefined) throw new Error(`clients: search_tools failed: ${JSON.stringify(result)}`);
  return JSON.parse(text) as SearchResponse;
}

/** The common surface over either SDK's client. */
function wrapClient(
  kind: ClientKind,
  protocol: string,
  client: {
    listTools(): Promise<{ tools: Array<{ name: string }> }>;
    callTool(params: { name: string; arguments: Record<string, unknown>; _meta?: Record<string, unknown> }): Promise<unknown>;
  },
  close: () => Promise<void>,
): ConnectedClient {
  const call = async (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>): Promise<ToolResult> =>
    (await client.callTool({ name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) })) as ToolResult;
  let closed = false;
  return Object.freeze({
    kind,
    protocol,
    listTools: async () => (await client.listTools()).tools.map((tool) => tool.name),
    search: async (args: Record<string, unknown>) => parseSearch(await call('search_tools', args)),
    call,
    close: async () => {
      if (closed) return;
      closed = true;
      await close();
    },
  });
}

/**
 * Connect a `kind` client to MCPack's HTTP endpoint at `url`, sending
 * `Authorization: Bearer <token>` on every request, and assert its era.
 * `token` undefined sends no `Authorization` header (the connect is then
 * expected to fail with 401).
 *
 * @since v2.0 (Phase 17)
 */
export async function connectHttp(
  kind: ClientKind,
  url: URL,
  token: string | undefined,
  opts?: HttpConnectOptions,
): Promise<ConnectedClient> {
  const requestInit: RequestInit = { headers: token === undefined ? {} : { Authorization: `Bearer ${token}` } };
  const onResponse = opts?.onResponse;
  const fetchFn: FetchLike | undefined =
    onResponse === undefined
      ? undefined
      : async (input, init) => {
          const response = await fetch(input, init);
          onResponse(response);
          return response;
        };

  if (kind === 'sdk1') {
    if (sdk1Http === undefined) throw new Error('clients: this SDK 1.x version has no Streamable HTTP client');
    const transport = new sdk1Http.StreamableHTTPClientTransport(url, { requestInit, ...(fetchFn === undefined ? {} : { fetch: fetchFn }) });
    const wire = recordInitialize(transport);
    const client = new Sdk1Client(clientInfoFor(kind, opts), SDK1_OPTIONS);
    await client.connect(transport);
    const protocol = assertEra(kind, sdk1Protocol(wire(), transport.protocolVersion));
    return wrapClient(kind, protocol, client, () => client.close());
  }

  const client = sdk2Client(kind, opts);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit, ...(fetchFn === undefined ? {} : { fetch: fetchFn }) }));
  const protocol = assertEra(kind, client.getNegotiatedProtocolVersion());
  return wrapClient(kind, protocol, client, () => client.close());
}

/**
 * Connect a `kind` client over a fresh pair of in-process pipes served by
 * `serve` (for example `(io) => surface.serveStdio(io)`), and assert its era.
 * Closing the client also closes the served connection.
 *
 * @since v2.0 (Phase 17)
 */
export async function connectStdio(kind: ClientKind, serve: StdioServe, opts?: ConnectOptions): Promise<ConnectedClient> {
  const pair = createStdioPair();
  const served = await serve({ input: pair.serverInput, output: pair.serverOutput });
  const closeBoth = async (client: { close(): Promise<void> }): Promise<void> => {
    try {
      await client.close();
    } finally {
      await served.close();
    }
  };

  if (kind === 'sdk1') {
    // The same pipes as the pair's own client, with the protocol version recorded.
    const transport = new RecordingLineTransport(pair.serverOutput, pair.serverInput);
    const wire = recordInitialize(transport);
    const client = new Sdk1Client(clientInfoFor(kind, opts), SDK1_OPTIONS);
    await client.connect(transport);
    const protocol = assertEra(kind, sdk1Protocol(wire(), transport.protocolVersion));
    return wrapClient(kind, protocol, client, () => closeBoth(client));
  }

  const client = sdk2Client(kind, opts);
  await client.connect(pair.client);
  const protocol = assertEra(kind, client.getNegotiatedProtocolVersion());
  return wrapClient(kind, protocol, client, () => closeBoth(client));
}
