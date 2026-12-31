/**
 * A client for the approver API, wire v0 (ADR-004 decision 10; D-18-05).
 * Approval connectors and the developer command-line approver talk to the
 * approver listener through it, each with its own bearer token for the
 * approver API's audience: an event carries no authority, so seeing a hold
 * and deciding it always take this token (TM-65).
 *
 * **Where it connects:** exactly one of `socketPath`, `url` and `journal`.
 * - `socketPath`: the listener's Unix socket (POSIX only). Before each
 *   request, and so before any token is sent, the socket is checked: a socket
 *   (not a symlink or another file) owned by this user, in a directory that
 *   is not a symlink, is owned by this user and has no group or other
 *   permission bits (mode 700). Otherwise nothing is sent. A socket that
 *   isn't there yet is a `network` error with one fixed message (B-20-13).
 * - `journal`: the deployment's `journal.dir` (20-CONTRACTS-DRAFT §5.5; POSIX
 *   only). The socket is found as `mcpack-approve --journal` finds it
 *   ({@link journalSocketFor}): `<journal>/approver/approver.sock` when that
 *   path is at most 103 bytes, otherwise the socket the listener duty's record
 *   names, read from the journal. It is looked for before each request until
 *   found, then kept for the client's life; the lookup counts against the
 *   request's `timeoutMs`. Construction stays synchronous and does no I/O.
 *   Then the socket is checked as for `socketPath`.
 * - `url`: the API's base URL, `https:` (for example a TLS-terminating proxy
 *   in front of a loopback listener), or `http:` to a loopback host only (the
 *   listener's opt-in TCP), so a token never crosses a network in clear. No
 *   user name, password, query or fragment; a base path is kept.
 *
 * **The token** is a string, or a function asked before each request (for
 * tokens that expire). It must be an RFC 6750 bearer token of at most 8,192
 * characters. It is never logged, stored on the client or repeated: no error
 * text carries the token, the URL, the socket path or anything the API sent,
 * except the API's fixed error code.
 *
 * **Answers.** Lists and views come back as the API sent them. `getHold` and
 * `getDeadLetter` give undefined for 404 (unknown, or not this approver's).
 * `decide` and `act` give the API's answer for 200 and for every refusal
 * (`{ ok: false, reason }`, whatever its status). D9's fixed answer, HTTP 503
 * `{"error":"journal_unavailable"}` (19-FORMAT-DRAFT §11.2; 19-09), is the
 * refusal it stands for, `{ ok: false, reason: 'journal_unavailable' }`: the
 * gate's journal couldn't take the decision in time. It may still be recorded,
 * so get the hold again before sending another. Anything else, and any transport
 * failure, throws an {@link ApproverClientError}.
 *
 * @since v2.0 (Phase 18)
 */
import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, isAbsolute } from 'node:path';
import type { DeadLetterAction, DeadLetterActionResponse, DeadLetterView } from '../approvals/dead-letter.js';
import type { ApprovalDecisionResponse } from '../approvals/queue.js';
import type { ApprovalDecisionRequest } from '../approvals/rule-ar.js';
import type { HoldStatus } from '../state/store.js';
import type { HoldView } from './hold-view.js';
import { POSIX_ONLY_MESSAGE } from './listener.js';
import { journalSocketFor } from './socket-lookup.js';

// ─── Public types ───────────────────────────────────────────────────────────────

/**
 * Options for {@link createApproverClient}: exactly one of `socketPath`,
 * `url` and `journal`, and the client's own token.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverClientOptions {
  /** The approver listener's Unix socket: an absolute path. */
  readonly socketPath?: string;
  /** The approver API's base URL: `https:`, or `http:` to a loopback host. */
  readonly url?: string | URL;
  /**
   * The deployment's journal.dir, an absolute path; the client finds the approver socket as `mcpack-approve --journal` does.
   *
   * @since v2.0 (Phase 20)
   */
  readonly journal?: string;
  /** A bearer token for the approver API's audience, or a function giving one before each request. */
  readonly token: string | (() => string | Promise<string>);
  /** Per request, in milliseconds; default 30,000. */
  readonly timeoutMs?: number;
}

/**
 * The approver API v0, as one approver (the token's principal) sees it.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverClient {
  /** `GET /v0/holds`: the holds this approver may decide, a page at a time (`next` is the following page's cursor). */
  listHolds(filter?: {
    readonly status?: HoldStatus;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<{ readonly holds: readonly HoldView[]; readonly next?: string }>;
  /** `GET /v0/holds/{holdId}`: the view, or undefined when the hold is unknown or not this approver's. */
  getHold(holdId: string): Promise<HoldView | undefined>;
  /** `POST /v0/holds/{holdId}/decision`: only `decision`, `statementDigest` and `attestation` are sent. */
  decide(holdId: string, request: ApprovalDecisionRequest): Promise<ApprovalDecisionResponse>;
  /** `GET /v0/dead-letters`: the dead letters this operator may act on. */
  listDeadLetters(filter?: {
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<{ readonly items: readonly DeadLetterView[]; readonly next?: string }>;
  /** `GET /v0/dead-letters/{holdId}`: the view, or undefined. */
  getDeadLetter(holdId: string): Promise<DeadLetterView | undefined>;
  /** `POST /v0/dead-letters/{holdId}/action`. */
  act(holdId: string, action: DeadLetterAction): Promise<DeadLetterActionResponse>;
}

/**
 * Why a request failed. The listener's fixed error codes (`invalid_token`,
 * `invalid_request`, `forbidden`, `not_found`, `method_not_allowed`,
 * `unsupported_media_type`, `too_large`, `unavailable`); `http_error` for
 * any other status; `bad_response` for an answer that isn't the route's JSON
 * (or is over 16 MiB); `timeout`; `network` (including a socket that isn't
 * there yet, or a journal that names none: nothing was sent); `unsafe_socket`
 * (nothing was sent); `token_unavailable` (the token function failed or gave
 * no bearer token).
 *
 * @since v2.0 (Phase 18)
 */
export type ApproverClientErrorCode =
  | 'invalid_token'
  | 'invalid_request'
  | 'forbidden'
  | 'not_found'
  | 'method_not_allowed'
  | 'unsupported_media_type'
  | 'too_large'
  | 'unavailable'
  | 'http_error'
  | 'bad_response'
  | 'timeout'
  | 'network'
  | 'unsafe_socket'
  | 'token_unavailable';

/**
 * A failed approver API request. The message is fixed text: never the token,
 * the URL, the socket path or the answer's body.
 *
 * @since v2.0 (Phase 18)
 */
export class ApproverClientError extends Error {
  readonly code: ApproverClientErrorCode;
  /** The HTTP status, when the API answered. */
  readonly status: number | undefined;

  constructor(code: ApproverClientErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ApproverClientError';
    this.code = code;
    this.status = status;
  }
}

// ─── Constants ──────────────────────────────────────────────────────────────────

/** Default per-request timeout. */
export const DEFAULT_APPROVER_CLIENT_TIMEOUT_MS = 30_000;
/** The largest answer read: a page of 100 views, each with an 8 KiB request and its display form. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** The longest delay a timer keeps (2^31 − 1 ms, about 24.8 days); past it, Node fires after 1 ms (20-RV-4). */
const MAX_TIMER_MS = 2_147_483_647;
/** RFC 6750 `b64token`. */
const BEARER = /^[A-Za-z0-9\-._~+/]+=*$/;
/**
 * The longest bearer token the client sends, in characters (all ASCII, so
 * also bytes): 8 KiB.
 *
 * @since v2.0 (Phase 18)
 */
export const MAX_TOKEN_CHARS = 8_192;
const HOLD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const OPTION_KEYS: readonly string[] = ['socketPath', 'url', 'journal', 'token', 'timeoutMs'];
/** No socket at the path yet, or a journal that names none (20-CONTRACTS-DRAFT §5.5; B-20-13): one fixed text, in every mode. */
const NO_LISTENER = 'MCPack: no approver listener is listening at this socket yet; no token was sent.';
/** The listener's fixed error bodies (`src/approver/routes.ts`). */
const API_ERRORS: ReadonlySet<string> = new Set([
  'invalid_token',
  'invalid_request',
  'forbidden',
  'not_found',
  'method_not_allowed',
  'unsupported_media_type',
  'too_large',
  'unavailable',
]);

/** D9's fixed 503 body (`src/approver/routes.ts`, §11.2), answered as the refusal it stands for (19-09). */
const JOURNAL_UNAVAILABLE = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

/**
 * What the process looks like, read when a client is created; tests replace
 * it.
 *
 * @internal
 */
export interface ApproverClientEnvironment {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
}

const currentEnvironment = (): ApproverClientEnvironment => ({ platform: process.platform, uid: process.getuid?.() });

// ─── Helpers ────────────────────────────────────────────────────────────────────

/** A system error's code (`ECONNREFUSED`…), or a fixed word: never its message. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error';
}

/**
 * Whether `value` is a bearer token the client sends: RFC 6750 `b64token`
 * characters, at most {@link MAX_TOKEN_CHARS}. `mcpack-approve` checks its
 * token file's contents with it.
 *
 * @since v2.0 (Phase 18)
 */
export function isBearer(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TOKEN_CHARS && BEARER.test(value);
}

/** Whether `value` is a URL naming a loopback host, by the client's own rule (a trailing dot aside). `mcpack-approve`'s. @internal */
export function isLoopbackUrl(value: string): boolean {
  try {
    return LOOPBACK.test(new URL(value).hostname.replace(/\.$/, ''));
  } catch {
    return false;
  }
}

type Place =
  | { readonly kind: 'socket'; readonly path: string }
  | { readonly kind: 'journal'; readonly dir: string }
  | { readonly kind: 'url'; readonly origin: string; readonly base: string; readonly tls: boolean };

/** The base URL, checked; no refusal repeats it. */
function placeOfUrl(value: unknown): Place {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error('MCPack: the approver client url is not a valid URL.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) {
    throw new Error(
      `MCPack: the approver client url must use https: (http: only to a loopback host), but it uses ${url.protocol}//.`,
    );
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new Error('MCPack: the approver client url must have no user name, password, query or fragment.');
  }
  return { kind: 'url', origin: url.origin, base: url.pathname.replace(/\/+$/, ''), tls: url.protocol === 'https:' };
}

/**
 * Whether `value` is a hold ID the API's path takes: 1 to 128 characters of
 * `[A-Za-z0-9_-]`. The client never sends anything else.
 *
 * @since v2.0 (Phase 18)
 */
export function isHoldId(value: unknown): value is string {
  return typeof value === 'string' && HOLD_ID.test(value);
}

/** A hold ID as the API's path segment takes it; anything else is never sent. */
function holdPath(holdId: unknown): string {
  if (!isHoldId(holdId)) {
    throw new TypeError('MCPack: a hold ID is 1 to 128 characters of [A-Za-z0-9_-].');
  }
  return holdId;
}

/** A list query from the filter's own keys. */
function queryOf(filter: Readonly<Record<string, unknown>> | undefined, keys: readonly string[]): string {
  const query = new URLSearchParams();
  for (const key of keys) {
    const value = filter?.[key];
    if (value !== undefined) query.set(key, String(value));
  }
  const text = query.toString();
  return text === '' ? '' : `?${text}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Refuse to send a token to a socket that isn't this user's own: a socket,
 * not a symlink, owned by `uid`, in a real directory owned by `uid` with no
 * group or other bits (ADR-004 decision 10). Throws an
 * {@link ApproverClientError} with code `unsafe_socket`, or `network` with a
 * fixed message when nothing is at the path yet (`ENOENT`: no listener has
 * bound it; 20-CONTRACTS-DRAFT §5.5, B-20-13). The client runs it before
 * every request; `mcpack-approve` also runs it before it reads its token file.
 *
 * @since v2.0 (Phase 18)
 */
export async function checkSocket(path: string, uid: number | undefined): Promise<void> {
  const unsafe = (what: string): never => {
    throw new ApproverClientError('unsafe_socket', `MCPack: the approver socket ${what}; no token was sent.`);
  };
  let socket: Awaited<ReturnType<typeof fs.lstat>> | undefined;
  let dir: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    socket = await fs.lstat(path);
    dir = await fs.lstat(dirname(path));
  } catch (error: unknown) {
    // A socket that isn't there yet is not an unsafe one (open item 5); any other failure is.
    if (socket === undefined && codeOf(error) === 'ENOENT') throw new ApproverClientError('network', NO_LISTENER);
    return unsafe(`could not be checked (${codeOf(error)})`);
  }
  if (!socket.isSocket()) unsafe('is not a socket (a symlink or another kind of file)');
  if (!dir.isDirectory()) unsafe('directory is not a directory (it may be a symlink)');
  if (uid !== undefined && (socket.uid !== uid || dir.uid !== uid)) unsafe('or its directory is owned by another user');
  if ((dir.mode & 0o077) !== 0) unsafe(`directory has mode ${(dir.mode & 0o777).toString(8)}; it must be 700`);
}

// ─── The client ─────────────────────────────────────────────────────────────────

/**
 * A client for the approver API.
 *
 * @since v2.0 (Phase 18)
 */
export function createApproverClient(
  options: ApproverClientOptions,
  /** @internal Tests replace the platform and user ID. */
  env: ApproverClientEnvironment = currentEnvironment(),
): ApproverClient {
  if (!isObject(options)) throw new Error('MCPack: createApproverClient needs an options object { socketPath | url | journal, token }.');
  for (const key of Object.keys(options)) {
    if (!OPTION_KEYS.includes(key)) {
      throw new Error(
        `MCPack: createApproverClient options have the unknown key ${JSON.stringify(key)}; they accept ` +
          `${OPTION_KEYS.map((k) => JSON.stringify(k)).join(', ')}.`,
      );
    }
  }
  const { socketPath, url, journal, token, timeoutMs: timeoutOption } = options;
  if ([socketPath, url, journal].filter((value) => value !== undefined).length !== 1) {
    throw new Error('MCPack: createApproverClient needs exactly one of socketPath, url and journal.');
  }
  let place: Place;
  if (url !== undefined) {
    place = placeOfUrl(url);
  } else {
    if (env.platform === 'win32') throw new Error(POSIX_ONLY_MESSAGE);
    // Checked only: construction does no I/O (§5.5; D-20-23 (7)). The journal is read by the first request.
    const [path, name] = socketPath !== undefined ? [socketPath, 'socketPath'] : [journal, 'journal'];
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new Error(`MCPack: the approver client ${name} must be an absolute path.`);
    }
    place = socketPath !== undefined ? { kind: 'socket', path } : { kind: 'journal', dir: path };
  }
  // The token is checked now when given as a string, and before each request when it is a function.
  if (typeof token !== 'function' && !isBearer(token)) {
    throw new Error(`MCPack: the approver client token must be a bearer token (RFC 6750 characters, at most ${MAX_TOKEN_CHARS}).`);
  }
  const timeoutMs = timeoutOption ?? DEFAULT_APPROVER_CLIENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('MCPack: the approver client timeoutMs must be a positive integer.');
  }

  const tokenNow = async (): Promise<string> => {
    if (typeof token !== 'function') return token;
    let value: unknown;
    try {
      value = await token();
    } catch {
      value = undefined;
    }
    if (!isBearer(value)) {
      throw new ApproverClientError('token_unavailable', "MCPack: the approver client's token function failed or gave no bearer token.");
    }
    return value;
  };

  /** With `journal`: the socket once found, kept for the client's life; and a lookup in progress, shared by the requests that wait for it. */
  let found: string | undefined;
  let finding: Promise<string | undefined> | undefined;

  /**
   * The socket to send to: `socketPath`; with `journal`, the one found by `mcpack-approve --journal`'s rule, looked
   * for before each request until found (§5.5). A journal that names no socket is `network`.
   */
  const socketOf = async (at: Exclude<Place, { readonly kind: 'url' }>): Promise<string> => {
    if (at.kind === 'socket') return at.path;
    if (found === undefined) {
      finding ??= journalSocketFor(at.dir).finally(() => {
        finding = undefined;
      });
      const path = await finding;
      if (path === undefined) throw new ApproverClientError('network', NO_LISTENER);
      found = path;
    }
    return found;
  };

  /**
   * One request: the token; then, within `timeoutMs`, the socket (found, then checked) and HTTP. Resolves with the
   * status and the parsed JSON body. Once the time has passed, nothing is sent.
   */
  const send = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: unknown }> => {
    const bearer = await tokenNow();
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, accept: 'application/json' };
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      // A timeoutMs past what a timer keeps waits that long at most (20-RV-4: never 1 ms).
      const timer = setTimeout(() => {
        settle(() => reject(new ApproverClientError('timeout', `MCPack: the approver API did not answer within ${timeoutMs} ms.`)));
        controller.abort();
      }, Math.min(timeoutMs, MAX_TIMER_MS));
      timer.unref?.();
      const onAnswer = (res: IncomingMessage): void => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            settle(() => reject(new ApproverClientError('bad_response', 'MCPack: the approver API answer is too large.', res.statusCode)));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error: unknown) => {
          settle(() => reject(new ApproverClientError('network', `MCPack: the approver API connection failed (${codeOf(error)}).`)));
        });
        res.on('end', () => {
          const status = res.statusCode!;
          let json: unknown;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            settle(() => reject(new ApproverClientError('bad_response', `MCPack: the approver API answered HTTP ${status} without JSON.`, status)));
            return;
          }
          settle(() => resolve({ status, json }));
        });
      };
      const start = async (): Promise<void> => {
        const common = { method, headers, agent: false as const, signal: controller.signal };
        let open: () => ClientRequest;
        if (place.kind === 'url') {
          const at = place;
          open = () => (at.tls ? httpsRequest : httpRequest)(new URL(`${at.base}${path}`, at.origin), common, onAnswer);
        } else {
          // The journal lookup and the socket check count against timeoutMs (§5.5).
          const socketPath = await socketOf(place);
          if (!settled) await checkSocket(socketPath, env.uid);
          open = () => httpRequest({ ...common, socketPath, path }, onAnswer);
        }
        // The time passed meanwhile: the timeout has answered, and nothing is sent.
        if (settled) return;
        const req = open();
        req.on('error', (error: unknown) => {
          settle(() => reject(new ApproverClientError('network', `MCPack: the approver API could not be reached (${codeOf(error)}).`)));
        });
        req.end(payload);
      };
      start().catch((error: unknown) => settle(() => reject(error)));
    });
  };

  /** An answer that isn't the route's: the API's fixed error code, or `http_error`. */
  const failed = (status: number, json: unknown): ApproverClientError => {
    const error = isObject(json) && typeof json['error'] === 'string' && API_ERRORS.has(json['error']) ? json['error'] : undefined;
    const code = (error ?? 'http_error') as ApproverClientErrorCode;
    return new ApproverClientError(code, `MCPack: the approver API answered HTTP ${status} (${code}).`, status);
  };
  const badShape = (status: number): ApproverClientError =>
    new ApproverClientError('bad_response', `MCPack: the approver API answered HTTP ${status} with an unexpected body.`, status);

  const list = async <K extends 'holds' | 'items'>(path: string, key: K): Promise<unknown> => {
    const { status, json } = await send('GET', path);
    if (status !== 200) throw failed(status, json);
    if (!isObject(json) || !Array.isArray(json[key]) || (json['next'] !== undefined && typeof json['next'] !== 'string')) {
      throw badShape(status);
    }
    return json;
  };
  const view = async (path: string): Promise<unknown> => {
    const { status, json } = await send('GET', path);
    if (status === 404) return undefined;
    if (status !== 200) throw failed(status, json);
    if (!isObject(json)) throw badShape(status);
    return json;
  };
  /** A decision or action: 200 with `ok: true`, or a refusal `{ ok: false, reason }` at any status. */
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const { status, json } = await send('POST', path, body);
    if (isObject(json) && json['ok'] === false && typeof json['reason'] === 'string') return json;
    if (status === 200 && isObject(json) && json['ok'] === true) return json;
    // D9 (§11.2): the fixed 503 is a refusal to retry, never a generic http_error.
    if (status === 503 && isObject(json) && json['error'] === 'journal_unavailable') return JOURNAL_UNAVAILABLE;
    throw failed(status, json);
  };

  return Object.freeze({
    listHolds: async (filter?: Parameters<ApproverClient['listHolds']>[0]) =>
      (await list(`/v0/holds${queryOf(filter, ['status', 'cursor', 'limit'])}`, 'holds')) as Awaited<ReturnType<ApproverClient['listHolds']>>,
    getHold: async (holdId: string) => (await view(`/v0/holds/${holdPath(holdId)}`)) as HoldView | undefined,
    decide: async (holdId: string, request: ApprovalDecisionRequest) => {
      const path = `/v0/holds/${holdPath(holdId)}/decision`;
      // Only the decision's own keys: the API refuses any other (400).
      const { decision, statementDigest, attestation } = isObject(request) ? (request as ApprovalDecisionRequest) : ({} as ApprovalDecisionRequest);
      return (await post(path, { decision, statementDigest, ...(attestation === undefined ? {} : { attestation }) })) as ApprovalDecisionResponse;
    },
    listDeadLetters: async (filter?: Parameters<ApproverClient['listDeadLetters']>[0]) =>
      (await list(`/v0/dead-letters${queryOf(filter, ['cursor', 'limit'])}`, 'items')) as Awaited<ReturnType<ApproverClient['listDeadLetters']>>,
    getDeadLetter: async (holdId: string) => (await view(`/v0/dead-letters/${holdPath(holdId)}`)) as DeadLetterView | undefined,
    act: async (holdId: string, action: DeadLetterAction) =>
      (await post(`/v0/dead-letters/${holdPath(holdId)}/action`, action)) as DeadLetterActionResponse,
  });
}
