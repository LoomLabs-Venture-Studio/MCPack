/**
 * The proxy-mode backend for an HTTP upstream (Phase 21B contracts §2.6, §2.7): MCPack's own HTTPS transport
 * (`transport/upstream-http.ts`) under the SDK's `Client`, the strict reading of the tool list, and the startup
 * refusals. No refusal has the URL, a header or any of the server's words.
 *
 * What happens when the server ends the session, and on close, is in `http-sessions.ts` (§3.6, §3.7); here a session is
 * opened, at startup and later.
 *
 * @since v2.0 (Phase 21)
 */
import { isDeepStrictEqual } from 'node:util';
import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/server';
// Types only: erased at run time. The client package is an optional peer.
import type { Client } from '@modelcontextprotocol/client';
import {
  MAX_TOOL_LIST_PAGES,
  REPEATED_CURSOR_TEXT,
  TWO_DEFINITIONS_TEXT,
  connectClientBackend,
  loadClientClass,
} from './backend.js';
import type { ClientBackend } from './backend-types.js';
import { LoginGuard } from './http-login.js';
import { UpstreamMonitor, withheldLine } from './http-monitor.js';
import type { UpstreamMetrics } from './http-monitor.js';
import { HttpSessions } from './http-sessions.js';
import type { HttpUpstream, HttpUpstreamFiles } from './http-upstream.js';
import { manifestToolPins } from './manifest/manifest.js';
import type { HttpRoute } from './manifest/manifest.js';
import { UpstreamHttpTransport, UpstreamNotSentError, UpstreamShared, UpstreamUnknownError } from './transport/upstream-http.js';
import { UPSTREAM_MAX_MESSAGE_BYTES } from './transport/upstream-stdio.js';
import type { ToolDefinition } from './types.js';

/**
 * The only versions MCPack uses over HTTP (§2.6). The client offers the first, and a server may answer any of them: some
 * answer only 2025-11-25. At that version a server may end a call's event stream early and expect a GET for the rest,
 * which MCPack never sends: the call is then *unknown*, as after any end without an answer. In 2026-07-28 mode the SDK's
 * client sends a call again after `input_required`.
 */
export const HTTP_PROTOCOL_VERSIONS: readonly [string, ...string[]] = Object.freeze(['2025-06-18', '2025-03-26', '2025-11-25']);

/**
 * The handshake and every page of the tool list together (§2.6), at startup and for each later session. In enforce mode
 * the login test is part of the start, and of its time.
 */
export const HTTP_STARTUP_MS = 30_000;

/** All pages of one tool list together (§2.6): their size as JSON, and how many tools. */
export const HTTP_LIST_MAX_BYTES = UPSTREAM_MAX_MESSAGE_BYTES;
export const HTTP_LIST_MAX_TOOLS = 2_000;

/** What `assemble` gets, plus the upstream's ID (evidence) and route (fingerprint and binding). */
export interface HttpBackend extends ClientBackend {
  readonly upstream: { readonly id: string };
  readonly route: HttpRoute;
  /** This server's entry in `handle.metrics().upstreams` (§7.5). */
  readonly metrics: () => UpstreamMetrics;
}

const q = JSON.stringify;

function refusal(id: string, text: string): Error {
  return new Error(`MCPack: upstream ${q(id)}${text}`);
}

const repeatsSecret = (id: string): Error =>
  refusal(id, " repeats MCPack's credential or session ID in its handshake or tool list; MCPack won't use it.");

/** A failure to complete `initialize` and `notifications/initialized` (§2.7). `entry` is where the configuration has the server. */
function handshakeFailure(id: string, hasSecrets: boolean, error: unknown, entry = 'config.upstreams[0]'): Error {
  if (error instanceof UpstreamNotSentError) {
    const code = error.code ?? 'error';
    return error.reason === 'untrusted'
      ? refusal(
          id,
          ` has a certificate MCPack doesn't trust (${code}); nothing was sent to it. For a private or company CA, name its certificate in caFile.`,
        )
      : refusal(id, ` could not be reached (${code}); nothing was sent to it.`);
  }
  let status: number | undefined;
  if (error instanceof UpstreamUnknownError) {
    if (error.problem === 'withheld') return repeatsSecret(id);
    if (error.problem === 'bad_session') return refusal(id, " gave a session ID that isn't 1 to 1,024 visible ASCII characters.");
    status = error.status;
  }
  if (status === 401 || status === 403) {
    return hasSecrets
      ? refusal(id, ` refused MCPack's credential (HTTP ${status}).`)
      : refusal(id, ` needs a credential (HTTP ${status}): name it in secretHeaders.`);
  }
  if (status !== undefined && status >= 300 && status <= 399) {
    return refusal(
      id,
      ` answered with a redirect (HTTP ${status}); MCPack doesn't follow redirects. Put the server's final address in ${entry}.url.`,
    );
  }
  // The SDK's own refusal of a version that isn't one of those it was given.
  if (error instanceof Error && error.message.startsWith("Server's protocol version is not supported")) {
    return refusal(id, ` speaks none of the MCP versions MCPack uses over HTTP (${HTTP_PROTOCOL_VERSIONS.join(', ')}).`);
  }
  return refusal(id, ` did not complete the MCP initialize handshake (${status === undefined ? 'no usable answer' : `HTTP ${status}`}).`);
}

/** A tool list over its bounds, in one page or in several (§2.7). */
function overLimits(id: string): Error {
  return refusal(id, ": tools/list is over MCPack's limits (10 MiB, 1,000 pages or 2,000 tools).");
}

/** A page of the tool list that failed at startup (§2.7). */
function pageFailure(id: string, page: number, error: unknown): Error {
  if (error instanceof UpstreamUnknownError && error.problem === 'withheld') return repeatsSecret(id);
  if (error instanceof UpstreamUnknownError && error.problem === 'too_large') return overLimits(id);
  let what = 'no usable answer';
  if (error instanceof UpstreamUnknownError && error.status !== undefined) what = `HTTP ${error.status}`;
  else if (ProtocolError.isInstance(error)) what = `JSON-RPC error ${Number((error as { code?: unknown }).code)}`;
  return refusal(id, `: tools/list page ${page} failed (${what}).`);
}

/**
 * Every page of `tools/list`, to the end (§2.7). Unlike stdio's reading, a failed first page is no empty list, a
 * repeated cursor and two definitions of one name are refused, and so is a list over its bounds. `failed` gives what is
 * thrown for a page without an answer.
 */
async function strictToolList(
  inner: Client,
  id: string,
  failed: (id: string, page: number, error: unknown) => unknown,
  /** The SDK's own limit for each request; default 60 s. */
  timeout?: number,
): Promise<ToolDefinition[]> {
  const tools = new Map<string, ToolDefinition>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let bytes = 0;
  for (let page = 1; ; page++) {
    let result;
    try {
      result = await inner.request(
        { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
        ...(timeout === undefined ? [] : [{ timeout }]),
      );
    } catch (error: unknown) {
      throw failed(id, page, error);
    }
    bytes += Buffer.byteLength(q(result), 'utf8');
    if (bytes > HTTP_LIST_MAX_BYTES) throw overLimits(id);
    for (const tool of result.tools) {
      const seen = tools.get(tool.name);
      if (seen === undefined) tools.set(tool.name, tool);
      else if (!isDeepStrictEqual(seen, tool)) throw refusal(id, TWO_DEFINITIONS_TEXT);
    }
    if (tools.size > HTTP_LIST_MAX_TOOLS) throw overLimits(id);
    const next: unknown = result.nextCursor;
    if (typeof next !== 'string' || next === '') return [...tools.values()];
    if (cursors.has(next)) throw refusal(id, REPEATED_CURSOR_TEXT);
    if (page === MAX_TOOL_LIST_PAGES) throw overLimits(id);
    cursors.add(next);
    cursor = next;
  }
}

/**
 * What the tools of two sessions are compared by (§3.6): their pins, as a manifest has them, under the names the server
 * gives. A list that startup takes and no manifest can pin (a lone surrogate in a schema, say) is compared by what the
 * pins would cover.
 */
function comparable(tools: readonly ToolDefinition[], id: string): unknown {
  try {
    return manifestToolPins(tools, id);
  } catch {
    const covered = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    return covered.sort((a, b) => (a.name < b.name ? -1 : 1));
  }
}

/**
 * `work`, or `tooSlow` once {@link HTTP_STARTUP_MS} have passed. A failure is thrown when `end` is done, and never later
 * than that limit: `end` then goes on by itself.
 */
async function inTime<T>(
  work: Promise<T>,
  tooSlow: () => Error,
  end: () => Promise<void> = () => Promise.resolve(),
  ms: number = HTTP_STARTUP_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooSlow()), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } catch (error: unknown) {
    await Promise.race([end(), limit]).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The secret headers as the transport sends them. */
function sentHeaders(files: HttpUpstreamFiles) {
  return files.secretHeaders.map(({ name, value, ...rest }) => ({
    name,
    value,
    // Always an own member, `undefined` without one: the transport reads it, and would send an inherited one.
    scheme: Object.hasOwn(rest, 'scheme') ? rest.scheme! : undefined,
  }));
}

/** Why {@link listHttpTools} has no list: `invalid` is something that can't be pinned, `io` everything else. */
export class HttpListError extends Error {
  constructor(
    readonly status: 'invalid' | 'io',
    message: string,
  ) {
    super(message);
  }
}

/** A page without an answer: a JSON-RPC error, a malformed list or a repeated credential can't be pinned. */
function pageStatus(error: unknown): 'invalid' | 'io' {
  if (error instanceof UpstreamUnknownError) return error.problem === 'withheld' || error.problem === 'too_large' ? 'invalid' : 'io';
  return ProtocolError.isInstance(error) || (SdkError.isInstance(error) && error.code === SdkErrorCode.InvalidResult) ? 'invalid' : 'io';
}

/**
 * `mcpack manifest pins --url` (§7.1): open one session, read the whole tool list by startup's rules, end the session.
 * No tool is called and no login test runs. `timeoutMs` covers the first connection to the last page. Every refusal is
 * startup's text (§2.7), in an {@link HttpListError}.
 */
export async function listHttpTools(
  upstream: HttpUpstream,
  files: HttpUpstreamFiles,
  opts: {
    readonly identity: { readonly name: string; readonly version: string };
    readonly timeoutMs: number;
    readonly clientClass: typeof Client;
    /** Gets the gate's line for a withheld message, which says what was repeated; once for each of the two. */
    readonly log: (line: string) => void;
  },
): Promise<ToolDefinition[]> {
  const { id } = upstream;
  const { timeoutMs } = opts;
  const secretHeaders = sentHeaders(files);
  const said = new Set<string>();
  const transport = new UpstreamHttpTransport({
    url: upstream.url,
    headers: upstream.headers,
    secretHeaders,
    shared: new UpstreamShared(files.ca),
    idleTimeoutMs: upstream.idleTimeoutMs,
    allowPeer: undefined,
    onWithheld: (repeated) => {
      if (said.has(repeated)) return;
      said.add(repeated);
      opts.log(withheldLine(id, repeated));
    },
  });
  const client = new opts.clientClass({ ...opts.identity }, { supportedProtocolVersions: [...HTTP_PROTOCOL_VERSIONS] });
  const within = timeoutMs % 1_000 === 0 ? `${timeoutMs / 1_000} s` : `${timeoutMs} ms`;
  const work = async (): Promise<ToolDefinition[]> => {
    try {
      await client.connect(transport, { timeout: timeoutMs });
    } catch (error: unknown) {
      // Once `initialize` is answered the credential has been sent, so a later failure never says nothing was.
      const seen = client.getServerVersion() !== undefined && error instanceof UpstreamNotSentError ? new UpstreamUnknownError() : error;
      const withheld = seen instanceof UpstreamUnknownError && seen.problem === 'withheld';
      throw new HttpListError(withheld ? 'invalid' : 'io', handshakeFailure(id, secretHeaders.length > 0, seen).message);
    }
    try {
      return await strictToolList(client, id, (_id, page, error) => new HttpListError(pageStatus(error), pageFailure(id, page, error).message), timeoutMs);
    } catch (error: unknown) {
      // The list's own refusals: a repeated credential or cursor, two definitions, or over the limits.
      throw error instanceof HttpListError ? error : new HttpListError('invalid', (error as Error).message);
    }
  };
  const tools = await inTime(
    work(),
    () => new HttpListError('io', refusal(id, ` did not finish its handshake and tool list within ${within}.`).message),
    () => transport.endSession(),
    timeoutMs,
  );
  await transport.endSession();
  return tools;
}

/**
 * Connect to `upstream` with the files already read from it: the handshake and the whole tool list within
 * {@link HTTP_STARTUP_MS}, then wrap mode's client half ({@link connectClientBackend}) for the calls, on whatever session
 * is open ({@link HttpSessions}). In enforce mode the login test comes first, in the same time, and every connection of
 * every session keeps the address rule (`src/http-login.ts`). Any refusal ends the session, if the server gave one, and
 * still comes within that limit. The credential stays in the transports for the life of the backend.
 */
export async function createHttpBackend(
  upstream: HttpUpstream,
  files: HttpUpstreamFiles,
  opts: {
    /** The name and version the client sends, and the server info when the upstream gives none. */
    readonly identity: { readonly name: string; readonly version: string };
    readonly peerMissing: string;
    readonly importClient?: () => Promise<unknown>;
    /** Where the configuration has this server, for a refusal; default `config.upstreams[0]`. */
    readonly entry?: string;
    /** Enforce mode, with the operator log: absent in watch mode, where neither the login test nor the address rule runs. */
    readonly enforce?: { readonly log: (line: string) => void };
    /** The operator log for the lines of §7.6; default `console.error`. */
    readonly log?: (line: string) => void;
    /** A steady clock, in milliseconds; default `performance.now()`. */
    readonly now?: () => number;
  },
): Promise<HttpBackend> {
  const ClientClass = await loadClientClass(opts.importClient, opts.peerMissing);
  const { id } = upstream;
  const secretHeaders = sentHeaders(files);
  const shared = new UpstreamShared(files.ca);
  const now = opts.now ?? (() => performance.now());
  const monitor = new UpstreamMonitor(id, opts.log ?? ((line) => console.error(line)), now, secretHeaders.length > 0);
  /** One for all sessions: what the login test finds at startup decides about each later connection too. */
  const guard = Object.hasOwn(opts, 'enforce')
    ? new LoginGuard(upstream, {
        secureContext: shared.secureContext,
        identity: opts.identity,
        protocolVersions: HTTP_PROTOCOL_VERSIONS,
        log: opts.enforce!.log,
        ...(opts.entry === undefined ? {} : { entry: opts.entry }),
      })
    : undefined;
  /**
   * One session's own transport and client; `run` opens the session. `connectError` also gets whether `initialize` was
   * answered. Only the first session has a `subject`: what the server offers besides tools is said once.
   */
  const connect = (
    connectError: (error: unknown, answered: boolean) => Error,
    listTools: (client: Client) => Promise<ToolDefinition[]>,
    subject?: string,
  ) => {
    const transport = new UpstreamHttpTransport({
      url: upstream.url,
      headers: upstream.headers,
      secretHeaders,
      shared,
      idleTimeoutMs: upstream.idleTimeoutMs,
      allowPeer: guard?.allowPeer,
      onRequest: monitor.onRequest,
      onWithheld: monitor.onWithheld,
    });
    const inner = new ClientClass({ ...opts.identity }, { supportedProtocolVersions: [...HTTP_PROTOCOL_VERSIONS] });
    const run = (): Promise<ClientBackend> =>
      connectClientBackend(inner, transport, {
        upstream: id,
        ...(subject === undefined ? {} : { subject }),
        noTools: `MCPack: no tools found on upstream ${q(id)}.`,
        defaultServerInfo: opts.identity,
        ...(opts.log === undefined ? {} : { log: opts.log }),
        connectError: (error) => connectError(error, inner.getServerVersion() !== undefined),
        listTools,
      });
    return { transport, run };
  };
  const first = connect(
    // Once `initialize` is answered the credential has been sent, so a later failure never says nothing was.
    (error, answered) => handshakeFailure(id, secretHeaders.length > 0, answered && error instanceof UpstreamNotSentError ? new UpstreamUnknownError() : error, opts.entry),
    (client) => strictToolList(client, id, pageFailure),
    `upstream ${q(id)}`,
  );
  const start = async (): Promise<ClientBackend> => {
    if (guard === undefined) return first.run();
    await guard.test();
    const opened = await first.run();
    guard.opened();
    return opened;
  };
  const built = await inTime(
    start(),
    () => refusal(id, ' did not finish its handshake and tool list within 30 s.'),
    // Ends every exchange, so a start that was too slow fails too; its own refusal is not used.
    () => {
      guard?.stop();
      return first.transport.endSession();
    },
  ).catch((error: unknown) => {
    throw guard?.refusal() ?? error;
  });
  monitor.started();
  const sessions = new HttpSessions(
    { transport: first.transport, backend: built.backend },
    {
      // A later session: a failure stays what it is, for the reason that the calls which wait for it get.
      open: () => {
        const { transport, run } = connect(
          (error) => error as Error,
          async (client) => {
            const listed = await strictToolList(client, id, (_id, _page, error) => error);
            if (!isDeepStrictEqual(comparable(listed, id), comparable(built.listed, id))) throw new UpstreamNotSentError('tools_changed');
            return listed;
          },
        );
        const backend = inTime(run(), () => new UpstreamNotSentError('session')).then((opened) => opened.backend);
        return { transport, backend };
      },
      monitor,
      now,
    },
  );
  const route: HttpRoute = Object.freeze({
    transport: 'http',
    url: upstream.url,
    headers: upstream.headers,
    secretHeaders: upstream.secretHeaders,
    ...(Object.hasOwn(upstream, 'caFile') ? { caFile: upstream.caFile! } : {}),
    idleTimeoutMs: upstream.idleTimeoutMs,
  });
  return Object.freeze({
    ...built,
    backend: sessions,
    upstream: Object.freeze({ id }),
    route,
    metrics: () => monitor.metrics(),
  });
}
