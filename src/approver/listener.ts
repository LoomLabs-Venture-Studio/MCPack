/**
 * The approver API's own listener (ADR-004 decision 10; ADR-001; D-18-11,
 * D-18-21; QA M5, L12; TM-09, TM-62, TM-64). Never a path on the MCP
 * endpoint's listener and never an MCP tool.
 *
 * **Where it listens.**
 * - **A Unix domain socket, by default**, in a directory with mode 0700 owned
 *   by this process's user: created so when missing; an existing one that is
 *   a symlink, not a directory, readable or writable by group or others, or
 *   owned by another user is refused. Node can't check a connecting
 *   process's user, so the directory's permissions decide who can connect;
 *   the socket itself is set to 0600. A file already at the socket path is
 *   removed only when it is a socket and a connection to it fails (a
 *   leftover); a live socket, or anything else, refuses startup untouched.
 *   Default path: `<os tmpdir>/mcpack-<uid>/approver.sock`; with a journal,
 *   the per-deployment path of 19-FORMAT-DRAFT §6.4
 *   ({@link journalApproverSocketPath}).
 *
 * **Several copies** (plan 19-12; D-19-22; ADR-004 decision 10 "Several
 * copies"). With a journal the listener is a single duty
 * ({@link startApproverListenerDuty}): `createApproverListener()` resolves
 * at once in every copy, and only the copy holding the listener duty binds
 * the socket (`active`). The others stand by and take over within the duty's
 * retry interval when the holder exits, or after the liveness timeout when it
 * is paused: a socket file left at the path is removed only after a
 * connection to it fails, and a paused holder's socket is replaced only after
 * a health request gets no answer and the duty's liveness timeout passed.
 * The holder listens on a temporary name in the same 0700 directory and
 * renames it into place, so closing an old holder's server never removes
 * the new holder's socket; every heartbeat it checks that the path is still
 * its own, and binds again if not.
 * - **TCP on loopback**, only when asked for (`tcp`); `Host` and `Origin` are
 *   validated there (default: the loopback names). A loopback port can be
 *   taken first by any local process (TM-62).
 * - **Anything else is refused**: a host that isn't loopback needs TLS, which
 *   in this release comes from a TLS-terminating proxy in front of a loopback
 *   listener (with `allowedHosts` naming the public host).
 * - **POSIX only** in this release (D-18-11): on Windows the listener refuses
 *   to start ({@link POSIX_ONLY_MESSAGE}).
 *
 * **Each request**, in order, each refusal a fixed answer that repeats
 * nothing from the request (`src/approver/routes.ts`):
 * 1. on TCP, `Host` and then `Origin` against their allowlists (403); on the
 *    socket, any `Origin` (403: browsers never reach a socket directly);
 * 2. the path and method (404, 405);
 * 3. for a POST, `Content-Type: application/json` (415) and a declared
 *    `Content-Length` within the body limit (413);
 * 4. `Authorization: Bearer` only, never cookies: the developer approver's
 *    token when it is enabled, else the identity hook with endpoint
 *    `'approver'` and the approver API's own audience, so a caller's token
 *    for the MCP endpoint is refused here (AP-6); any failure is 401;
 * 5. only then the body, read with the limit enforced while reading (413),
 *    strict UTF-8, the raw-byte scan (duplicate keys, `__proto__`,
 *    `constructor`, `prototype`, depth) and a JSON object (400);
 * 6. the route, as the authenticated principal.
 *
 * An answer given before the body is read to its end closes the connection,
 * which lingers briefly so a client still sending gets it; a request that
 * arrives after the answer isn't served (`../transport/linger.ts`).
 *
 * **The developer approver** (D-18-21, ADR-004 decision 10): a static
 * approver principal whose bearer token is read once at startup from a file
 * that must be a regular file, not a symlink, owned by this user and not
 * readable or writable by group or others. It is accepted only on this
 * listener, which is always local (the socket or opt-in loopback); the
 * deployment refuses it for HTTP serving (`src/serve.ts`). Its approvals are
 * recorded with `approverKind: 'static'`.
 *
 * Nothing is logged; no token, principal or body reaches an error text.
 *
 * @since v2.0 (Phase 18)
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect, isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  isJsonContentType,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';
import type { ApprovalQueue } from '../approvals/queue.js';
import { admitPrincipal } from '../identity/limits.js';
import { refuseCapitalEntries } from '../transport/allowlist.js';
import { ANSWER_WAIT_MS, closeWithConnection } from '../transport/answers.js';
import type { Answers } from '../transport/answers.js';
import { decodeUtf8Strict, readLimitedBody } from '../transport/ingress.js';
import { ignoredAsClosing, lingerOnClose } from '../transport/linger.js';
import { scanRawJson } from '../transport/raw-scan.js';
import type { DutyHandle, DutyWork } from '../journal/duties.js';
import type { ApproverListenerOptions, MCPackApproverListener } from '../types.js';
import { ANSWERS, matchRoute, runRoute } from './routes.js';
import type { ApproverAnswer } from './routes.js';

/**
 * The refusal on Windows (D-18-11).
 *
 * @since v2.0 (Phase 18)
 */
export const POSIX_ONLY_MESSAGE = 'MCPack: the approver API is POSIX-only in this release (named pipes are planned).';

/** What `whenActive()` rejects with once the listener is closed (20-CONTRACTS-DRAFT §5.6): signed text. */
const LISTENER_CLOSED_MESSAGE = 'MCPack: the approver listener closed before this copy listened.';

/** Default body limit: decisions and actions are small (an attestation is at most 4 KiB). */
export const DEFAULT_APPROVER_MAX_BODY_BYTES = 64 * 1024;

/** The longest Unix socket path every POSIX platform takes (macOS: 104 bytes with the terminator). */
const MAX_SOCKET_PATH_BYTES = 103;

const OPTION_KEYS: readonly string[] = [
  'socketPath',
  'tcp',
  'allowedHosts',
  'allowedOrigins',
  'maxBodyBytes',
  'requestTimeoutMs',
  'headersTimeoutMs',
];
const TCP_KEYS: readonly string[] = ['host', 'port'];

/**
 * What the process looks like, read when a listener starts; tests replace it
 * (CN-1's platform stub).
 *
 * @since v2.0 (Phase 18)
 */
export interface ListenerEnvironment {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly tmpdir: string;
}

/**
 * This process's {@link ListenerEnvironment}: its platform, user ID and OS
 * temp directory, read now.
 *
 * @since v2.0 (Phase 18)
 */
export const currentEnvironment = (): ListenerEnvironment => ({ platform: process.platform, uid: process.getuid?.(), tmpdir: tmpdir() });

/**
 * The approver socket's default path, `<os tmpdir>/mcpack-<uid>/approver.sock`:
 * where the listener listens without `socketPath`, and where `mcpack-approve`
 * connects without `--socket`.
 *
 * @since v2.0 (Phase 18)
 */
export function defaultApproverSocketPath(env: Pick<ListenerEnvironment, 'uid' | 'tmpdir'>): string {
  return join(env.tmpdir, `mcpack-${env.uid ?? 'user'}`, 'approver.sock');
}

/**
 * The approver socket's default path with a journal (19-FORMAT-DRAFT §6.4;
 * D-19-22): `<journal.dir>/approver/approver.sock` when that path is at most
 * 103 bytes, otherwise `<os tmpdir>/mcpack-<uid>/<deployment.id>.sock`.
 * `mcpack-approve --journal` follows the same rule.
 *
 * @since v2.0 (Phase 19)
 */
export function journalApproverSocketPath(
  journalDir: string,
  deploymentId: string,
  env: Pick<ListenerEnvironment, 'uid' | 'tmpdir'>,
): string {
  const inJournal = journalSocketPath(journalDir);
  if (inJournal !== undefined) return inJournal;
  return join(env.tmpdir, `mcpack-${env.uid ?? 'user'}`, `${deploymentId}.sock`);
}

/**
 * `<journal.dir>/approver/approver.sock`, or undefined when it is over the
 * 103-byte limit (§6.4).
 *
 * @since v2.0 (Phase 19)
 */
export function journalSocketPath(journalDir: string): string | undefined {
  const path = join(journalDir, 'approver', 'approver.sock');
  return Buffer.byteLength(path, 'utf8') <= MAX_SOCKET_PATH_BYTES ? path : undefined;
}

/**
 * What a listener serves.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApproverListenerInput {
  readonly queue: ApprovalQueue;
  /** The identity hook with endpoint `'approver'`: a principal, or a rejection (401). */
  authenticate(authorization: string | undefined): Promise<Principal>;
  /** The developer approver, when the deployment enables it: its static principal and its token file. */
  readonly developer?: { readonly principal: Principal; readonly tokenFile: string } | undefined;
  readonly options?: ApproverListenerOptions | undefined;
  /** The socket path without `socketPath` (plan 19-12: the per-deployment path, §6.4); default {@link defaultApproverSocketPath}. */
  readonly defaultSocketPath?: string | undefined;
  /** An enforce copy (21A-12b; CTO 2026-12-16): the refusal for a socket the listener would put under the temporary directory. */
  readonly refuseDefaultSocket?: string | undefined;
  /** Internal (22-23): where requests are entered, for the shutdown to wait for their answers; `over` cuts what is open. */
  readonly answers?: Answers | undefined;
  /** How long a listener that stops goes on answering what it has begun (22-23). Default {@link ANSWER_WAIT_MS}. */
  readonly answerBoundMs?: number | undefined;
}

/** The refusal for an approver socket under the temporary directory, in an enforce copy (draft §1.9, A-14, B-21A-16). */
export const APPROVER_SOCKET_UNDER_TMPDIR =
  'MCPack: the approver socket would be under a temporary directory; give createApproverListener({ socketPath }) a path under a directory the enforce check accepts, or shorten journal.dir.';

/** Where a listener listens, as validated. */
type Place =
  | { readonly kind: 'socket'; readonly path: string }
  | { readonly kind: 'tcp'; readonly host: string; readonly port: number };

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'string' ? JSON.stringify(value) : typeof value;
}

/** An options object (or undefined) with only `keys`; anything else is refused. */
function readObject(value: unknown, keys: readonly string[], label: string): Readonly<Record<string, unknown>> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: ${label} must be an object, but it is ${describe(value)}.`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new Error(`MCPack: ${label} has the unknown key ${JSON.stringify(key)}; it accepts ${keys.map((k) => JSON.stringify(k)).join(', ')}.`);
    }
  }
  return Object.fromEntries(keys.map((key) => [key, Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined]));
}

function positiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MCPack: ${label} must be a positive integer, but it is ${typeof value === 'number' ? String(value) : describe(value)}.`);
  }
  return value;
}

function hostList(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry === '')) {
    throw new Error(`MCPack: ${label} must be an array of non-empty strings.`);
  }
  return [...(value as string[])];
}

/** A loopback host: `localhost`, an IPv4 address in 127.0.0.0/8, or `::1`. */
function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIPv4(host) && host.startsWith('127.'));
}

/** Validate the options: where to listen, the allowlists and the limits. */
function readListenerOptions(raw: unknown, env: ListenerEnvironment, defaultSocketPath?: string, refuseDefault?: string) {
  const options = readObject(raw, OPTION_KEYS, 'createApproverListener options');
  if (options.socketPath !== undefined && options.tcp !== undefined) {
    throw new Error('MCPack: createApproverListener takes socketPath or tcp, not both.');
  }
  let place: Place;
  if (options.tcp !== undefined) {
    const tcp = readObject(options.tcp, TCP_KEYS, 'createApproverListener options.tcp');
    const host = tcp.host ?? '127.0.0.1';
    if (typeof host !== 'string' || !isLoopback(host)) {
      throw new Error(
        `MCPack: the approver API listens on loopback TCP only (127.0.0.1, ::1 or localhost), but tcp.host is ${describe(host)}. ` +
          'Any other host needs TLS: put a TLS-terminating proxy in front of a loopback listener and name its host in allowedHosts.',
      );
    }
    const port = tcp.port ?? 0;
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 65_535) {
      throw new Error(`MCPack: createApproverListener options.tcp.port must be an integer from 0 to 65535, but it is ${describe(port)}.`);
    }
    place = { kind: 'tcp', host, port };
  } else {
    if (options.socketPath === undefined && refuseDefault !== undefined) throw new Error(refuseDefault);
    const path = options.socketPath ?? defaultSocketPath ?? defaultApproverSocketPath(env);
    if (typeof path !== 'string' || !isAbsolute(path)) {
      throw new Error(`MCPack: createApproverListener options.socketPath must be an absolute path, but it is ${describe(path)}.`);
    }
    if (Buffer.byteLength(path, 'utf8') > MAX_SOCKET_PATH_BYTES) {
      throw new Error(`MCPack: the approver socket path is ${Buffer.byteLength(path, 'utf8')} bytes; Unix socket paths are limited to ${MAX_SOCKET_PATH_BYTES}.`);
    }
    place = { kind: 'socket', path };
  }
  const allowedHosts = hostList(options.allowedHosts, 'createApproverListener options.allowedHosts');
  const allowedOrigins = hostList(options.allowedOrigins, 'createApproverListener options.allowedOrigins');
  refuseCapitalEntries('allowedHosts', allowedHosts ?? [], 'createApproverListener options.allowedHosts');
  refuseCapitalEntries('allowedOrigins', allowedOrigins ?? [], 'createApproverListener options.allowedOrigins');
  if (place.kind === 'socket' && (allowedHosts !== undefined || allowedOrigins !== undefined)) {
    throw new Error('MCPack: allowedHosts and allowedOrigins apply to the loopback TCP listener only.');
  }
  const requestTimeout = positiveInteger(options.requestTimeoutMs, 'createApproverListener options.requestTimeoutMs', 30_000);
  const headersTimeout = positiveInteger(options.headersTimeoutMs, 'createApproverListener options.headersTimeoutMs', 15_000);
  if (headersTimeout > requestTimeout) {
    throw new Error(`MCPack: headersTimeoutMs (${headersTimeout}) must not exceed requestTimeoutMs (${requestTimeout}).`);
  }
  return {
    place,
    allowedHosts: allowedHosts ?? localhostAllowedHostnames(),
    allowedOrigins: allowedOrigins ?? localhostAllowedOrigins(),
    maxBodyBytes: positiveInteger(options.maxBodyBytes, 'createApproverListener options.maxBodyBytes', DEFAULT_APPROVER_MAX_BODY_BYTES),
    requestTimeout,
    headersTimeout,
  };
}

/** A file's system error code only: never its contents. */
const codeOf = (error: unknown): string =>
  typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : 'unknown error';

/**
 * Make the socket's directory safe and its path free (ADR-004 decision 10):
 * the directory created with mode 0700 when missing, else checked; a
 * leftover socket removed only after a connection to it fails.
 */
async function prepareSocket(path: string, uid: number | undefined): Promise<void> {
  await prepareSocketDir(dirname(path), uid);
  let existing;
  try {
    existing = await fs.lstat(path);
  } catch (error: unknown) {
    if (codeOf(error) === 'ENOENT') return;
    throw new Error(`MCPack: the approver socket path could not be checked (${codeOf(error)}).`);
  }
  if (!existing.isSocket()) {
    throw new Error('MCPack: something other than a socket is at the approver socket path; it was left as it is.');
  }
  if (await accepts(path)) {
    throw new Error('MCPack: another process is listening on the approver socket; stop it or name another socketPath.');
  }
  // A leftover from a process that ended without closing it, inside the 0700 directory.
  await fs.unlink(path);
}

/** The socket's directory: created with mode 0700 when missing, else checked (ADR-004 decision 10). */
async function prepareSocketDir(dir: string, uid: number | undefined): Promise<void> {
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch (error: unknown) {
    if (codeOf(error) !== 'EEXIST') throw new Error(`MCPack: the approver socket's directory could not be created (${codeOf(error)}).`);
  }
  const stats = await fs.lstat(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("MCPack: the approver socket's directory is not a directory (or is a symlink); name a directory of this user's with mode 0700.");
  }
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(
      `MCPack: the approver socket's directory has mode ${(stats.mode & 0o777).toString(8)}; it must be 700, so only this user can connect.`,
    );
  }
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error("MCPack: the approver socket's directory is owned by another user; it must be this process's user's.");
  }
}

/**
 * Whether something may still be serving the socket: only a refused
 * connection (`ECONNREFUSED`) proves it is a leftover; a connection, or any
 * other failure (a full backlog, say), counts as alive, so the file stays.
 */
function accepts(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error: unknown) => resolve(codeOf(error) !== 'ECONNREFUSED'));
  });
}

/** A developer token: one line of 43 to 512 base64url characters (256 bits or more). */
const TOKEN = /^[A-Za-z0-9_-]{43,512}$/;

/** Refuse anything but a private regular file owned by this user. */
function checkTokenFile(stats: { isFile(): boolean; isSymbolicLink(): boolean; mode: number; uid: number }, uid: number | undefined): void {
  if (stats.isSymbolicLink()) throw new Error("MCPack: the developer approver's token file is a symlink; name the file itself.");
  if (!stats.isFile()) throw new Error("MCPack: the developer approver's token file is not a regular file.");
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(
      `MCPack: the developer approver's token file has mode ${(stats.mode & 0o777).toString(8)}; it must be readable and writable by its owner only (600).`,
    );
  }
  if (uid !== undefined && stats.uid !== uid) throw new Error("MCPack: the developer approver's token file is owned by another user.");
}

/**
 * The largest token file read: 16 KiB, past any bearer token the approver
 * client sends (8,192 characters) with its surrounding whitespace.
 *
 * @since v2.0 (Phase 18)
 */
export const TOKEN_FILE_MAX_BYTES = 16 * 1024;

/**
 * Read a private token file once: checked before it is opened, and again on
 * the open descriptor (`O_NOFOLLOW`), so it can't be swapped between. It must
 * be a regular file, not a symlink, owned by `uid`, with no group or other
 * permission bits (600 or stricter), and at most {@link TOKEN_FILE_MAX_BYTES}.
 * Resolves with its contents, surrounding whitespace (the trailing newline)
 * removed; the caller checks the token's format. No error repeats the
 * contents. `readDeveloperToken` and `mcpack-approve` read through it.
 * `judge` sees the open file, by its descriptor, before a byte of it is read,
 * and refuses it by throwing.
 *
 * @since v2.0 (Phase 18)
 */
export async function readPrivateTokenFile(path: string, uid: number | undefined = process.getuid?.(), judge?: (fd: number) => void): Promise<string> {
  // A file system failure names its code only, never the path's contents.
  const unreadable = (error: unknown): never => {
    throw new Error(`MCPack: the developer approver's token file could not be read (${codeOf(error)}).`);
  };
  checkTokenFile(await fs.lstat(path).catch(unreadable), uid);
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(unreadable);
  try {
    checkTokenFile(await handle.stat(), uid);
    judge?.(handle.fd);
    // Read at most one byte past the cap, so a file that grew after the checks is still bounded.
    const buffer = Buffer.alloc(TOKEN_FILE_MAX_BYTES + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      size += bytesRead;
      if (bytesRead === 0 || size === buffer.length) break;
    }
    if (size > TOKEN_FILE_MAX_BYTES) {
      throw new Error(`MCPack: the developer approver's token file is larger than ${TOKEN_FILE_MAX_BYTES} bytes; it must hold one token.`);
    }
    return buffer.toString('utf8', 0, size).trim();
  } finally {
    await handle.close();
  }
}

/**
 * Read the developer approver's token once ({@link readPrivateTokenFile}),
 * and check its format: one token of 43 to 512 base64url characters.
 *
 * @since v2.0 (Phase 18)
 */
export async function readDeveloperToken(path: string, uid: number | undefined = process.getuid?.()): Promise<string> {
  const token = await readPrivateTokenFile(path, uid);
  if (!TOKEN.test(token)) {
    throw new Error("MCPack: the developer approver's token file must hold one token of 43 to 512 base64url characters (256 bits or more).");
  }
  return token;
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/** Write an answer; `close` answers drop the connection after it. */
function write(res: ServerResponse, answer: ApproverAnswer): void {
  res.writeHead(answer.status, answer.headers);
  res.end(answer.body);
}

/**
 * Write an answer given before the body was read to its end: a `close` one lingers
 * first, so a client still sending receives it (`../transport/linger.ts`).
 */
function writeEarly(req: IncomingMessage, res: ServerResponse, answer: ApproverAnswer): void {
  if (answer.headers.connection === 'close') lingerOnClose(req.socket);
  write(res, answer);
}

/** Parse a body: strict UTF-8, the raw-byte scan, then a JSON object; undefined otherwise. */
function parseBody(bytes: Uint8Array): object | undefined {
  if (!scanRawJson(bytes).ok) return undefined;
  const text = decodeUtf8Strict(bytes);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A listener's validated options, its request handler and a server factory (both modes). */
interface Approver {
  readonly options: ReturnType<typeof readListenerOptions>;
  readonly place: Place;
  newServer(): Serving;
}

/** A server that answers what it has begun before it closes. */
interface Serving {
  readonly server: Server;
  /** Stop listening (another copy may listen at the same place then), answer what has begun, then close the rest. */
  close(): Promise<void>;
}

/** Validate the options and read the developer token once; refusals as {@link startApproverListener}'s. */
async function prepareApprover(input: ApproverListenerInput, env: ListenerEnvironment): Promise<Approver> {
  if (env.platform === 'win32') throw new Error(POSIX_ONLY_MESSAGE);
  const options = readListenerOptions(input.options, env, input.defaultSocketPath, input.refuseDefaultSocket);
  const { place } = options;
  const developer = input.developer;
  const developerToken = developer === undefined ? undefined : sha256(await readDeveloperToken(developer.tokenFile, env.uid));

  /**
   * The developer approver's token, else the identity hook; any failure, or a principal that fails the
   * identity check (draft §7), is undefined. Only the checked copy is used; one MCPack made or admitted
   * (the identity runtime's, the developer approver's static principal) is used as it is.
   */
  const authenticate = async (authorization: string | undefined): Promise<Principal | undefined> => {
    if (typeof authorization !== 'string') return undefined;
    if (developerToken !== undefined) {
      // The scheme is case-insensitive (RFC 7235); the token is compared in constant time.
      const presented = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization)?.[1];
      if (presented !== undefined && timingSafeEqual(sha256(presented), developerToken)) return admitPrincipal(developer!.principal);
    }
    try {
      return admitPrincipal(await input.authenticate(authorization));
    } catch {
      return undefined;
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 1. Host and Origin (TCP); no Origin at all on the socket.
    if (place.kind === 'tcp') {
      // A second `Host` line is refused (RFC 9112 3.2): `headers.host` keeps only the first.
      if ((req.headersDistinct.host?.length ?? 0) > 1) return writeEarly(req, res, ANSWERS.repeatedHost);
      if (!validateHostHeader(req.headers.host, options.allowedHosts).ok) return writeEarly(req, res, ANSWERS.forbidden);
      if (!validateOriginHeader(req.headers.origin, options.allowedOrigins).ok) return writeEarly(req, res, ANSWERS.forbidden);
    } else if (req.headers.origin !== undefined) {
      return writeEarly(req, res, ANSWERS.forbidden);
    }
    // 2. The path and method.
    const match = matchRoute(req.method, req.url);
    if (!match.ok) return writeEarly(req, res, match.answer);
    // 3. A POST's media type and declared length, from the headers alone.
    if (match.body) {
      if (!isJsonContentType(req.headers['content-type'])) return writeEarly(req, res, ANSWERS.unsupportedMediaType);
      // Node's parser has already refused a Content-Length that isn't plain digits.
      const declared = req.headers['content-length'];
      if (declared !== undefined && Number(declared) > options.maxBodyBytes) return writeEarly(req, res, ANSWERS.tooLarge);
    }
    // 4. Bearer authentication, before any byte of the body is read.
    const principal = await authenticate(req.headers.authorization);
    if (principal === undefined) return writeEarly(req, res, ANSWERS.unauthorized);
    // 5. The body.
    let body: object | undefined;
    if (match.body) {
      const read = await readLimitedBody(req, options.maxBodyBytes);
      if (!read.ok) {
        if (read.reason === 'too_large') return writeEarly(req, res, ANSWERS.tooLarge);
        res.destroy();
        return;
      }
      body = parseBody(read.bytes);
      if (body === undefined) return write(res, ANSWERS.invalidRequest);
    }
    // 6. The route.
    write(res, await runRoute(input.queue, principal, match.route, body));
  };

  const newServer = (): Serving => {
    const begun = new Set<ServerResponse>();
    let closing: Promise<void> | undefined;
    const cut = (): void => server.closeAllConnections();
    const server = createServer(
      {
        requestTimeout: options.requestTimeout,
        headersTimeout: options.headersTimeout,
        connectionsCheckingInterval: Math.min(1_000, Math.ceil(options.headersTimeout / 2)),
      },
      (req, res) => {
        // Arrived after an answer that closes the connection: not served, authenticated or counted.
        if (ignoredAsClosing(req.socket)) return;
        const left = input.answers?.begin(() => res.headersSent);
        begun.add(res);
        res.once('close', () => {
          begun.delete(res);
          left?.();
          if (closing !== undefined && begun.size === 0) cut();
        });
        closeWithConnection(req, res);
        // Every step answers for itself; anything unforeseen drops the connection.
        handle(req, res).catch(() => res.destroy());
      },
    );
    /**
     * 22-23: a decision in flight is carried out, so its approver hears of it. Listening ends at once, and idle
     * connections close with it (Node); the rest are cut once nothing begun is left, past the bound, or when the
     * shutdown is over.
     */
    const close = (): Promise<void> =>
      (closing ??= new Promise<void>((resolve) => {
        const bound = setTimeout(cut, input.answerBoundMs ?? ANSWER_WAIT_MS);
        // An open connection keeps the process alive; the bound alone doesn't.
        bound.unref();
        input.answers?.over.addEventListener('abort', cut, { once: true });
        server.close(() => {
          clearTimeout(bound);
          input.answers?.over.removeEventListener('abort', cut);
          resolve();
        });
        if (begun.size === 0 || input.answers?.over.aborted === true) cut();
      }));
    return { server, close };
  };
  return { options, place, newServer };
}

/**
 * A listener's `whenActive()` (20-CONTRACTS-DRAFT §5.6): calls wait until the
 * listener says `wake()` while `active()` holds, or until `close()` or their
 * signal rejects them. At the call, the listener's own state decides first
 * (closed rejects, active resolves); the signal only bounds a wait. After the
 * call, the first event decides, and the abort listener is removed when the
 * promise settles. Nothing is polled: the listener wakes the waiters when it
 * binds.
 */
function activeWaiters(state: { readonly active: () => boolean; readonly closed: () => boolean }): {
  whenActive(signal?: AbortSignal): Promise<void>;
  wake(): void;
  close(): void;
} {
  const waiting = new Set<{ readonly resolve: () => void; readonly reject: (error: unknown) => void }>();
  const closedError = (): Error => new Error(LISTENER_CLOSED_MESSAGE);
  return {
    whenActive: (signal?: AbortSignal): Promise<void> => {
      if (state.closed()) return Promise.reject(closedError());
      if (state.active()) return Promise.resolve();
      if (signal?.aborted === true) return Promise.reject(signal.reason);
      return new Promise<void>((resolve, reject) => {
        const settle = (finish: () => void): void => {
          waiting.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          finish();
        };
        const waiter = { resolve: () => settle(resolve), reject: (error: unknown) => settle(() => reject(error)) };
        const onAbort = (): void => waiter.reject(signal!.reason);
        waiting.add(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    wake: () => {
      if (!state.active()) return;
      for (const waiter of [...waiting]) waiter.resolve();
    },
    close: () => {
      for (const waiter of [...waiting]) waiter.reject(closedError());
    },
  };
}

/** Listen on a path or a loopback port; rejects with the §-style refusal. */
function listen(server: Server, at: { readonly path: string } | { readonly port: number; readonly host: string }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: unknown): void => reject(new Error(`MCPack: the approver API could not listen (${codeOf(error)}).`));
    server.once('error', onError);
    const ready = (): void => {
      server.off('error', onError);
      resolve();
    };
    if ('path' in at) server.listen(at.path, ready);
    else server.listen(at.port, at.host, ready);
  });
}

/**
 * Start the approver API's listener; resolves once it is listening. Refuses
 * with `MCPack: …` on Windows, for unsafe or unknown options, an unsafe socket
 * directory, a live or foreign file at the socket path, or an unsafe
 * developer token file.
 *
 * @since v2.0 (Phase 18)
 */
export async function startApproverListener(
  input: ApproverListenerInput,
  env: ListenerEnvironment = currentEnvironment(),
): Promise<MCPackApproverListener> {
  const { place, newServer } = await prepareApprover(input, env);
  if (place.kind === 'socket') await prepareSocket(place.path, env.uid);
  // Node removes the socket file when the server closes.
  const { server, close } = newServer();
  await listen(server, place.kind === 'socket' ? { path: place.path } : { port: place.port, host: place.host });
  let address: MCPackApproverListener['address'];
  if (place.kind === 'socket') {
    try {
      // Belt and braces: the 0700 directory already decides who connects.
      await fs.chmod(place.path, 0o600);
    } catch (error: unknown) {
      await close();
      throw new Error(`MCPack: the approver socket's mode could not be set (${codeOf(error)}).`);
    }
    address = Object.freeze({ socketPath: place.path });
  } else {
    const bound = server.address() as { address: string; port: number };
    address = Object.freeze({ host: bound.address, port: bound.port });
  }
  // One copy: this listener is the deployment's, so it is active until closed.
  let open = true;
  const waiters = activeWaiters({ active: () => open, closed: () => !open });
  return Object.freeze({
    address,
    get active() {
      return open;
    },
    whenActive: waiters.whenActive,
    close: () => {
      open = false;
      waiters.close();
      return close();
    },
  });
}

/**
 * What `whenActive()` rejects with in a watch copy (21A-20; contracts draft 2.6, A-14, B-21A-13): signed text. A watch
 * copy's approver listener never listens, so waiting for it would wait forever.
 */
export const WATCH_LISTENER_MESSAGE =
  "MCPack: this deployment runs in watch mode (config.enforce isn't given), so its approver listener never listens.";

/** The one operator line a watch copy logs when an approver listener is asked for (contracts draft 2.6) [DOCUMENTED]. */
export const WATCH_LISTENER_LINE = "MCPack: watch mode: the approver listener doesn't listen; a watch copy approves nothing.";

/**
 * A watch copy's approver listener (21A-20; contracts draft 2.6): the options are checked as an enforce copy's are, so
 * one script serves a deployment in either mode, and nothing is bound, created or read: no socket, no directory, no
 * token file. `active` stays false and `whenActive()` rejects at once. `address` is where an enforce copy would listen.
 *
 * @since v2.0 (Phase 21)
 */
export function startWatchApproverListener(
  input: ApproverListenerInput,
  env: ListenerEnvironment = currentEnvironment(),
): MCPackApproverListener {
  if (env.platform === 'win32') throw new Error(POSIX_ONLY_MESSAGE);
  const { place } = readListenerOptions(input.options, env, input.defaultSocketPath, undefined);
  const address: MCPackApproverListener['address'] =
    place.kind === 'socket' ? Object.freeze({ socketPath: place.path }) : Object.freeze({ host: place.host, port: place.port });
  return Object.freeze({
    address,
    active: false,
    whenActive: (): Promise<void> => Promise.reject(new Error(WATCH_LISTENER_MESSAGE)),
    close: (): Promise<void> => Promise.resolve(),
  });
}

// ─── The listener duty (plan 19-12) ─────────────────────────────────────────────

/**
 * How long a health request to an existing socket may go unanswered before
 * its listener counts as paused (plan 19-12).
 *
 * @since v2.0 (Phase 19)
 */
export const APPROVER_HEALTH_TIMEOUT_MS = 2_000;

/**
 * What a health request to a socket found: `refused` (nothing listens: a
 * leftover file, or none), `alive` (an HTTP answer came) or `silent`
 * (connected, but no answer within the timeout, or another failure).
 *
 * @since v2.0 (Phase 19)
 */
export type SocketProbe = 'refused' | 'alive' | 'silent';

/**
 * Send one health request (`GET /v1/health`, which the routes answer without
 * authentication) to the socket at `path` and report what came back. Any
 * HTTP answer proves a live listener; only `ECONNREFUSED` or `ENOENT` prove
 * there is none.
 *
 * @since v2.0 (Phase 19)
 */
export function probeApproverSocket(path: string, timeoutMs = APPROVER_HEALTH_TIMEOUT_MS): Promise<SocketProbe> {
  return new Promise((resolve) => {
    const socket = connect(path);
    // Called once per probe in practice (the socket is destroyed with the first answer); a second resolve is a no-op.
    const done = (answer: SocketProbe): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => done('silent'), timeoutMs);
    timer.unref();
    socket.once('connect', () => {
      socket.write('GET /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    });
    socket.once('data', () => done('alive'));
    socket.once('error', (error: unknown) => {
      const code = codeOf(error);
      done(code === 'ECONNREFUSED' || code === 'ENOENT' ? 'refused' : 'silent');
    });
  });
}

/**
 * Where the listener duty registers its work: the deployment's duties
 * (`src/journal/duties.ts`), as `src/serve.ts` connects them.
 *
 * @since v2.0 (Phase 19)
 */
export interface ApproverDutyHost {
  /** Register the listener duty's work; `socket` is recorded in its epoch record (§6.4, `mcpack-approve --journal`). */
  register(work: DutyWork, socket: string | undefined): DutyHandle;
  /** Stop the work and release the duty. */
  unregister(): Promise<void>;
}

/** Test seams of the listener duty. @since v2.0 (Phase 19) */
export interface ApproverDutyOptions {
  readonly healthTimeoutMs?: number;
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
}

/**
 * The approver listener as a single duty (plan 19-12; D-19-22; module
 * comment): validates its options, the socket directory and the developer
 * token as {@link startApproverListener} does (the same refusals), then
 * resolves at once. `active` is true while this copy holds the listener duty
 * and listens; `close()` gives the duty up, so another copy takes it at its
 * next try.
 *
 * @since v2.0 (Phase 19)
 */
export async function startApproverListenerDuty(
  input: ApproverListenerInput,
  host: ApproverDutyHost,
  env: ListenerEnvironment = currentEnvironment(),
  dutyOptions: ApproverDutyOptions = {},
): Promise<MCPackApproverListener> {
  const { place, newServer } = await prepareApprover(input, env);
  if (place.kind === 'socket') await prepareSocketDir(dirname(place.path), env.uid);
  const log = dutyOptions.log ?? ((line: string) => console.error(line));
  const healthTimeoutMs = dutyOptions.healthTimeoutMs ?? APPROVER_HEALTH_TIMEOUT_MS;
  let lastLine: string | undefined;
  const logOnce = (line: string): void => {
    if (line !== lastLine) log(line);
    lastLine = line;
  };

  let bound: { readonly serving: Serving; readonly ino: number | undefined; readonly address: MCPackApproverListener['address'] } | undefined;
  let binding: Promise<void> | undefined;
  let duty: DutyHandle | undefined;
  let temps = 0;
  let closing: Promise<void> | undefined;
  /** `active`: this copy holds the listener duty and listens (19-12), until closed. */
  const isActive = (): boolean => closing === undefined && duty?.held === true && bound !== undefined;
  const waiters = activeWaiters({ active: isActive, closed: () => closing !== undefined });

  /** The socket file at the path, if it is still the one this copy bound. */
  const stillOurs = async (path: string, ino: number | undefined): Promise<boolean> => {
    try {
      return (await fs.lstat(path)).ino === ino;
    } catch {
      return false;
    }
  };

  const unbind = async (): Promise<void> => {
    const current = bound;
    if (current === undefined) return;
    bound = undefined;
    // Remove the path only while it is still this copy's socket; the server's own (temporary) name is gone already.
    // Another copy renaming its socket into place between the check and the removal loses it until its next beat
    // (it binds again then); renaming the path away to check it would take a live socket from its clients.
    if (place.kind === 'socket' && (await stillOurs(place.path, current.ino))) await fs.rm(place.path, { force: true });
    // Not awaited: the duty goes to another copy at once, while this one answers what it has begun (22-23).
    void current.serving.close();
  };

  /** Whether the socket path is free to take: nothing there, a leftover, or a paused holder's socket. */
  const pathFree = async (path: string): Promise<boolean> => {
    let existing;
    try {
      existing = await fs.lstat(path);
    } catch (error: unknown) {
      if (codeOf(error) === 'ENOENT') return true;
      logOnce(`MCPack: the approver socket path could not be checked (${codeOf(error)}).`);
      return false;
    }
    if (!existing.isSocket()) {
      logOnce('MCPack: something other than a socket is at the approver socket path; it was left as it is.');
      return false;
    }
    const probe = await probeApproverSocket(path, healthTimeoutMs);
    // A live listener (the last holder, closing) keeps it; a leftover or a paused holder's gives it up.
    return probe !== 'alive';
  };

  const bindOnce = async (): Promise<void> => {
    if (bound !== undefined || duty?.held !== true) return;
    const serving = newServer();
    const { server } = serving;
    if (place.kind === 'tcp') {
      // A fixed port is the setup for several copies: one holder binds it. With port 0, two copies holding the duty
      // at once (a takeover's short overlap) would each listen, on two ports.
      try {
        await listen(server, { port: place.port, host: place.host });
      } catch (error: unknown) {
        logOnce(error instanceof Error ? error.message : String(error));
        return;
      }
      const at = server.address() as { address: string; port: number };
      bound = { serving, ino: undefined, address: Object.freeze({ host: at.address, port: at.port }) };
      return;
    }
    if (!(await pathFree(place.path)) || duty?.held !== true) return;
    // A temporary name in the same 0700 directory, renamed into place: the server's own name is the temporary one.
    temps += 1;
    const temp = join(dirname(place.path), `.l${process.pid.toString(36)}${temps.toString(36)}`);
    try {
      await fs.rm(temp, { force: true });
      await listen(server, { path: temp });
      await fs.chmod(temp, 0o600);
      // This copy's own socket, read before the rename (review I-7): read at the path after it, it could be another
      // copy's that a rename at the same moment put there, and this copy's stop would then remove that live socket.
      const ino = (await fs.lstat(temp)).ino;
      await fs.rename(temp, place.path);
      bound = { serving, ino, address: Object.freeze({ socketPath: place.path }) };
      lastLine = undefined;
      // A duty lost meanwhile: the duty's stop() unbinds once this bind settled.
    } catch (error: unknown) {
      await serving.close();
      await fs.rm(temp, { force: true });
      logOnce(`MCPack: the approver API could not listen (${codeOf(error)}).`);
    }
  };

  /** One bind or check at a time. */
  const settle = (): Promise<void> => {
    binding ??= (async () => {
      try {
        if (bound !== undefined && place.kind === 'socket' && !(await stillOurs(place.path, bound.ino))) {
          // Another copy's socket replaced this one's (or it was removed): bind again while the duty is this copy's.
          const stale = bound;
          bound = undefined;
          void stale.serving.close();
        }
        await bindOnce();
      } finally {
        binding = undefined;
      }
      // Every start and beat ends here: a copy that now listens wakes its whenActive() calls (§5.6).
      waiters.wake();
    })();
    return binding;
  };

  const work: DutyWork = {
    start: async (handle) => {
      duty = handle;
      await settle();
    },
    beat: async (handle) => {
      duty = handle;
      await settle();
    },
    stop: async () => {
      await binding;
      await unbind();
    },
  };
  duty = host.register(work, place.kind === 'socket' ? place.path : undefined);
  return Object.freeze({
    get address() {
      return bound?.address ?? (place.kind === 'socket' ? Object.freeze({ socketPath: place.path }) : Object.freeze({ host: place.host, port: place.port }));
    },
    get active() {
      return isActive();
    },
    whenActive: waiters.whenActive,
    close: () => {
      if (closing === undefined) {
        closing = host.unregister();
        waiters.close();
      }
      return closing;
    },
  });
}
