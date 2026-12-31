/**
 * The configuration and files of an HTTP upstream (Phase 21B contracts §1.2 to §1.5). Nothing here connects: the entry
 * is validated, then its credential and CA files are read. No refusal repeats what the operator typed, except a file's
 * path: a key, a header name or a value may be a credential in the wrong place.
 *
 * @since v2.0 (Phase 21)
 */
import { X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ownKeysOnce, readOnce } from './backend.js';
import { hasLoneSurrogate } from './canonical.js';
import { escapeForDisplay } from './display.js';
import { unnamed } from './enforce/snapshot.js';
import { checkedFileReason, isLinkRefusal, readCheckedSecret } from './keys/file-provider.js';
import { decodeUtf8Strict } from './transport/ingress.js';

/** An upstream ID: a lowercase letter, then up to 63 lowercase letters, digits, `-` or `_`. */
const UPSTREAM_ID = /^[a-z][a-z0-9_-]{0,63}$/;

/** IDs no upstream may take, besides those that start with `mcpack`: MCPack's two pin sources and two JavaScript names. */
const KEPT_UPSTREAM_IDS: ReadonlySet<string> = new Set(['local', 'wrap', 'prototype', 'constructor']);

/** Which IDs are kept, and why: the end of each refusal of one. */
export const KEPT_UPSTREAM_IDS_TEXT =
  'MCPack keeps "local" and "wrap" for its own tool pins, "prototype" and "constructor" for JavaScript, and every ID that starts with "mcpack" for itself';

/** Whether `id` is one MCPack keeps: no upstream may take it. */
export function isKeptUpstreamId(id: string): boolean {
  return KEPT_UPSTREAM_IDS.has(id) || id.startsWith('mcpack');
}

/** The keys an HTTP upstream entry accepts. */
const HTTP_KEYS: readonly string[] = ['id', 'transport', 'url', 'headers', 'secretHeaders', 'caFile', 'idleTimeoutMs'];

export const HEADERS_MAX = 16;
export const SECRET_HEADERS_MAX = 8;
const URL_MAX = 2_048;
const PATH_MAX_BYTES = 4_096;
const SECRET_MAX_BYTES = 4_096;
const SECRET_MIN_BYTES = 8;
const CA_MAX_BYTES = 256 * 1_024;
const CA_MAX_CERTIFICATES = 16;
const IDLE_DEFAULT_MS = 300_000;
const IDLE_MIN_MS = 1_000;
const IDLE_MAX_MS = 3_600_000;

/**
 * Line breaks a secret's value may not hold once its one trailing `\n` or `\r\n` is removed: `\n`, `\r`, and the other
 * mandatory breaks of Unicode (vertical tab, form feed, NEL, the line and paragraph separators).
 */
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;

/** Visible ASCII without the backslash (§1.2). */
const URL_CHARS = /^[\x21-\x5b\x5d-\x7e]+$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const HEADER_VALUE = /^[\x20-\x7e]{1,1024}$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
const SCHEME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** The headers whose value is a scheme, a space and the credential (RFC 9110 §11.4). */
const AUTHORIZATION = /^(proxy-)?authorization$/i;

/** The headers MCPack or HTTP itself sets (§1.2), by lower-case name, with the spelling a refusal uses. */
const RESERVED: ReadonlyMap<string, string> = new Map(
  [
    'Host',
    'Accept',
    'Accept-Encoding',
    'Connection',
    'Content-Encoding',
    'Content-Length',
    'Content-Type',
    'Expect',
    'Keep-Alive',
    'Last-Event-ID',
    'TE',
    'Trailer',
    'Transfer-Encoding',
    'Upgrade',
    'User-Agent',
  ].map((name) => [name.toLowerCase(), name]),
);
const RESERVED_PREFIXES: readonly string[] = ['Proxy-', 'Mcp-'];

/** The plain names that are credential-like (§1.2). */
const CREDENTIAL_NAMES: ReadonlySet<string> = new Set(
  // One literal: the IE-2 guard (test/guards.test.ts) allows exactly this string.
  'key apikey accesskey secretkey privatekey token apitoken accesstoken authtoken idtoken refreshtoken bearer bearertoken auth authorization secret clientsecret apisecret password passwd pwd pass credential credentials sig signature jwt pat cookie session sessionid'.split(' '),
);
/** A header of `headers` or a query parameter is also refused for a plain name with one of these endings. */
const CREDENTIAL_ENDINGS: readonly string[] = ['key', 'token', 'secret', 'password', 'signature'];

/** One validated HTTP upstream: a frozen copy of the entry. */
export interface HttpUpstream {
  readonly id: string;
  readonly transport: 'http';
  /** `new URL(value).href`, used everywhere. */
  readonly url: string;
  /** Empty when `headers` isn't given or is `{}`. */
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  /** Empty when `secretHeaders` isn't given or is `{}`. */
  readonly secretHeaders: readonly { readonly name: string; readonly path: string; readonly scheme?: string }[];
  readonly caFile?: string;
  readonly idleTimeoutMs: number;
}

/** A secret header's file as the gate read it. `value` is the content, without the scheme. */
export interface SecretHeaderRead {
  readonly name: string;
  readonly path: string;
  readonly scheme?: string;
  readonly bytes: Buffer;
  readonly value: string;
}

export interface HttpUpstreamFiles {
  readonly secretHeaders: readonly SecretHeaderRead[];
  /** MCPack's own re-encodings of the CA file's certificates; absent without `caFile`. */
  readonly ca?: readonly string[];
  /** The CA file's bytes, for the fingerprint's keyed digest; absent without `caFile`. */
  readonly caBytes?: Buffer;
}

/** A frozen copy without a prototype, so nothing put on `Object.prototype` reads as one of its members. */
export function bare<T extends object>(members: T): Readonly<T> {
  return Object.freeze(Object.assign(Object.create(null) as T, members));
}

/** `key in value` for an own key only. */
export function has<T extends object, K extends string>(value: T, key: K): value is Extract<T, Record<K, unknown>> {
  return Object.hasOwn(value, key);
}

/** A value's kind for a refusal, never the value itself: arguments and names may carry secrets. */
export function kindOf(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

/** `entry.id`, shared by both transports. */
export function readUpstreamId(id: unknown, label: string): string {
  if (typeof id !== 'string' || !UPSTREAM_ID.test(id)) {
    throw new Error(`MCPack: ${label}.id must be a lowercase letter followed by up to 63 lowercase letters, digits, "-" or "_".`);
  }
  if (isKeptUpstreamId(id)) throw new Error(`MCPack: ${label}.id can't be ${JSON.stringify(id)}: ${KEPT_UPSTREAM_IDS_TEXT}.`);
  return id;
}

/**
 * The value a secret file's bytes give, or why there is none: no NUL, strict UTF-8 (a byte-order mark is kept, as any
 * other character), one trailing `\n` or `\r\n` removed, no other line break.
 */
export function secretValue(bytes: Uint8Array): { readonly value: string } | { readonly reason: string } {
  if (bytes.includes(0)) return { reason: 'holds a NUL or a line break' };
  const text = decodeUtf8Strict(bytes);
  if (text === undefined) return { reason: "isn't UTF-8" };
  const value = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  return LINE_BREAK.test(value) ? { reason: 'holds a NUL or a line break' } : { value };
}

/** A name as §1.2 compares it: lower case, without a leading `x-` or `x_`, then without `-`, `_` and `.`. */
function plainName(name: string): string {
  return name.toLowerCase().replace(/^x[-_]/, '').replace(/[-_.]/g, '');
}

/**
 * The entry of the list, or the ending, that makes `name` credential-like; `undefined` when none does. The `secrets`
 * check asks it too, for the names in `config.enforce.launcher.env`.
 */
export function credentialMatch(name: string): string | undefined {
  const plain = plainName(name);
  return CREDENTIAL_NAMES.has(plain) ? plain : CREDENTIAL_ENDINGS.find((ending) => plain.endsWith(ending));
}

export function isPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    isAbsolute(value) &&
    !value.includes('\u0000') &&
    !hasLoneSurrogate(value) &&
    Buffer.byteLength(value, 'utf8') <= PATH_MAX_BYTES
  );
}

export function readUrl(value: unknown, at: string): string {
  if (typeof value !== 'string') throw new Error(`${at} must be a string, but it is ${kindOf(value)}.`);
  const invalid = `${at} must be an absolute https:// URL of at most 2,048 visible ASCII characters, without a backslash.`;
  if (value.length > URL_MAX || !URL_CHARS.test(value)) throw new Error(invalid);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Node's error quotes the input.
    throw new Error(invalid);
  }
  // `new URL` also reads `https:host` and `https:/host` as `https://host`, so the text is asked.
  if (url.protocol !== 'https:' || !/^https:\/\//i.test(value)) {
    throw new Error(`${at} must start with https://: MCPack sends tool calls and credentials only over verified TLS, on this machine too. See docs/proxy.md.`);
  }
  // `new URL` skips any further slash: `https:///host` would be `https://host`.
  if (value.charAt('https://'.length) === '/') throw new Error(invalid);
  // Node connects to 443 for port 0.
  if (url.port === '0') throw new Error(`${at} must have a port from 1 to 65535, or none.`);
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${at} must not hold a user name or a password: the configuration isn't private. Put the credential in a file and name it in secretHeaders.`);
  }
  // `url.hash` is empty for an empty fragment, so the text is asked.
  if (value.includes('#')) throw new Error(`${at} must not have a fragment (#).`);
  // The host as typed, which `new URL` would decode.
  if (/^[^/?]*%/.test(value.slice('https://'.length))) throw new Error(`${at} must name its host without percent-encoding.`);
  for (const name of url.searchParams.keys()) {
    const match = credentialMatch(name);
    if (match !== undefined) {
      throw new Error(
        `${at} has a query parameter named like a credential ("${match}"): the configuration isn't private. Put the credential in a file and name it in secretHeaders.`,
      );
    }
  }
  return url.href;
}

/** An object with no prototype of its own making: a literal, `Object.create(null)`, from this realm or another. */
export function isPlain(value: object, label: string): boolean {
  const prototype = unnamed(label, () => Object.getPrototypeOf(value) as object | null);
  return prototype === null || unnamed(label, () => Object.getPrototypeOf(prototype) === null);
}

/** `headers` or `secretHeaders` as its own entries in order; `undefined` and `{}` both give none. */
function headerEntries(value: unknown, label: string, max: number): [string, unknown][] {
  if (value === undefined) return [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`MCPack: ${label} must be an object of header names, but it is ${kindOf(value)}.`);
  }
  const names = ownKeysOnce(value, label);
  if (names.length > max) throw new Error(`MCPack: ${label} must name at most ${max} headers, but it names ${names.length}.`);
  const entries: [string, unknown][] = names.map((name) => [name, readOnce(value, name, label)]);
  // A `Map`, `Headers` or class instance keeps what it holds out of its own keys: it would count as not given, and a
  // credential would be dropped without a word.
  if (!isPlain(value, label)) throw new Error(`MCPack: ${label} must be an object of header names, but it is a class instance.`);
  return entries;
}

/**
 * The rules every header name keeps, in both options. Many servers read `_` in a name as `-`, so the two compare as one;
 * `given` holds the names so far, as compared.
 */
export function checkHeaderName(name: string, index: number, label: string, given: Set<string>): void {
  const at = `MCPack: ${label}`;
  if (!HEADER_NAME.test(name)) throw new Error(`${at} entry ${index} is not named by a header name of 1 to 64 characters.`);
  const lower = name.toLowerCase().replaceAll('_', '-');
  const prefix = RESERVED_PREFIXES.find((start) => lower.startsWith(start.toLowerCase()));
  const reserved = RESERVED.get(lower) ?? (prefix === undefined ? undefined : `a header that starts with ${prefix}`);
  if (reserved !== undefined) throw new Error(`${at} can't set ${reserved}: MCPack or HTTP itself sets it.`);
  if (given.has(lower)) throw new Error(`${at} entry ${index} names a header that is already given; header names ignore letter case, and "_" counts as "-".`);
  given.add(lower);
}

/** A plain header's name and value: neither credential-like nor more than a header can carry. */
export function readPlainHeader(name: string, value: unknown, at: string): HttpUpstream['headers'][number] {
  if (credentialMatch(name) !== undefined) {
    throw new Error(`${at} is named like a credential: the configuration isn't private. Put the value in a file and name it in secretHeaders.`);
  }
  if (typeof value !== 'string' || !HEADER_VALUE.test(value) || value.startsWith(' ') || value.endsWith(' ')) {
    throw new Error(`${at} must be 1 to 1,024 printable ASCII characters, without a space at either end.`);
  }
  return bare({ name, value });
}

export function readSecretHeader(name: string, value: unknown, at: string): HttpUpstream['secretHeaders'][number] {
  const shape = `${at} must be { file, scheme? }.`;
  // `readOnce` and `ownKeysOnce` add the prefix themselves.
  const label = at.slice('MCPack: '.length);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(shape);
  const keys = ownKeysOnce(value, label);
  if (!keys.includes('file') || keys.some((key) => key !== 'file' && key !== 'scheme')) throw new Error(shape);
  const path = readOnce(value, 'file', label);
  if (!isPath(path)) throw new Error(`${at}: file must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.`);
  const scheme = keys.includes('scheme') ? readOnce(value, 'scheme', label) : undefined;
  if (scheme === undefined) return bare({ name, path });
  if (typeof scheme !== 'string' || !SCHEME.test(scheme)) {
    throw new Error(`${at}: scheme must be a letter followed by up to 31 letters, digits, "-" or "_", such as "Bearer".`);
  }
  return bare({ name, path, scheme });
}

/**
 * Validate an entry whose `transport` is `'http'` (§1.2, §1.3). `copy` holds the entry's own values, each read once.
 * No file is read here.
 */
export function readHttpUpstream(copy: Readonly<Record<string, unknown>>, label: string): HttpUpstream {
  Object.keys(copy).forEach((key, index) => {
    if (!HTTP_KEYS.includes(key)) {
      throw new Error(
        `MCPack: ${label} has an unknown key (key ${index + 1}); with transport 'http' it accepts ` +
          `${HTTP_KEYS.map((name) => JSON.stringify(name)).join(', ')}.`,
      );
    }
  });
  const id = readUpstreamId(copy.id, label);
  const url = readUrl(copy.url, `MCPack: ${label}.url`);

  const given = new Set<string>();
  const headers = headerEntries(copy.headers, `${label}.headers`, HEADERS_MAX).map(([name, value], i) => {
    checkHeaderName(name, i + 1, `${label}.headers`, given);
    return readPlainHeader(name, value, `MCPack: ${label}.headers entry ${i + 1}`);
  });
  const secretHeaders = headerEntries(copy.secretHeaders, `${label}.secretHeaders`, SECRET_HEADERS_MAX).map(([name, value], i) => {
    checkHeaderName(name, i + 1, `${label}.secretHeaders`, given);
    return readSecretHeader(name, value, `MCPack: ${label}.secretHeaders entry ${i + 1}`);
  });
  if (secretHeaders.length > 0 && process.platform === 'win32') {
    throw new Error(`MCPack: upstream ${JSON.stringify(id)}: secretHeaders is POSIX only; on Windows a file's mode and owner don't say who can read it.`);
  }

  const { caFile, idleTimeoutMs = IDLE_DEFAULT_MS } = copy;
  if (caFile !== undefined && !isPath(caFile)) {
    throw new Error(`MCPack: ${label}.caFile must be an absolute path of at most 4,096 bytes, without NUL or a lone surrogate.`);
  }
  if (typeof idleTimeoutMs !== 'number' || !Number.isInteger(idleTimeoutMs) || idleTimeoutMs < IDLE_MIN_MS || idleTimeoutMs > IDLE_MAX_MS) {
    throw new Error(`MCPack: ${label}.idleTimeoutMs must be a whole number from 1000 to 3600000.`);
  }
  return bare({
    id,
    transport: 'http' as const,
    url,
    headers: Object.freeze(headers),
    secretHeaders: Object.freeze(secretHeaders),
    ...(caFile === undefined ? {} : { caFile }),
    idleTimeoutMs,
  });
}

// ─── The files ─────────────────────────────────────────────────────────────────

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'error';
}

/** A secret header's file (§1.4): the key file's checks, then what a header can carry. */
function readSecretHeaderFile(path: string, scheme: string | undefined): { bytes: Buffer; value: string } | { reason: string } {
  let read: ReturnType<typeof readCheckedSecret>;
  try {
    read = readCheckedSecret(path, { maxBytes: SECRET_MAX_BYTES });
  } catch (error: unknown) {
    return { reason: `can't be read (${errorCode(error)})` };
  }
  if (!has(read, 'bytes')) return { reason: checkedFileReason(read) };
  const { bytes } = read;
  const judge = (): { value: string } | { reason: string } => {
    if (bytes.length > SECRET_MAX_BYTES) return { reason: 'is over 4,096 bytes' };
    const secret = secretValue(bytes);
    if (has(secret, 'reason')) return secret;
    const { value } = secret;
    if (Buffer.byteLength(value, 'utf8') < SECRET_MIN_BYTES) return { reason: 'is under 8 bytes' };
    if (!PRINTABLE.test(value)) return { reason: "holds a character a header can't carry" };
    if (value.startsWith(' ') || value.endsWith(' ')) return { reason: 'starts or ends with a space' };
    if (scheme !== undefined && value.toLowerCase().startsWith(`${scheme.toLowerCase()} `)) return { reason: 'already starts with its scheme' };
    return secret;
  };
  const judged = judge();
  if (has(judged, 'reason')) {
    bytes.fill(0);
    return judged;
  }
  return { bytes, value: judged.value };
}

/**
 * The CA file's bytes (§1.5): opened once without following a link, a regular file owned by root or this user that
 * group and others can't write, at most 256 KiB. On Windows the owner and mode aren't judged.
 */
function readCaBytes(path: string): { bytes: Buffer } | { reason: string } {
  let fd: number | undefined;
  let buffer: Buffer | undefined;
  try {
    const before = lstatSync(path);
    if (before.isSymbolicLink()) return { reason: 'is a symbolic link' };
    if (!before.isFile()) return { reason: 'is not a regular file' };
    // O_NONBLOCK: a FIFO swapped in after the lstat must not hang startup.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { reason: 'is not a regular file' };
    if (process.platform !== 'win32') {
      if ((stats.mode & 0o022) !== 0) return { reason: `is writable by group or others (mode ${(stats.mode & 0o777).toString(8)})` };
      if (stats.uid !== 0 && stats.uid !== process.getuid?.()) return { reason: 'is not owned by root or the user running MCPack' };
    }
    buffer = Buffer.alloc(CA_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      length += n;
      if (n === 0 || length === buffer.length) break;
    }
    if (length <= CA_MAX_BYTES) return { bytes: buffer.subarray(0, length) };
    // The file may hold a private key by mistake, here as in every refusal.
    buffer.fill(0);
    return { reason: 'is over 256 KiB' };
  } catch (error: unknown) {
    buffer?.fill(0);
    return { reason: isLinkRefusal(error) ? 'is a symbolic link' : `can't be read (${errorCode(error)})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const BEGIN = '-----BEGIN CERTIFICATE-----';
const END = '-----END CERTIFICATE-----';
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/**
 * Parse a CA file strictly (§1.5). Node silently ignores every certificate behind a block it can't read, so only
 * `CERTIFICATE` blocks, blank lines and `#` lines are accepted, each block must be a CA's certificate, and what is
 * returned is MCPack's own re-encoding of each.
 */
function parseCaPem(bytes: Buffer): { certificates: string[] } | { reason: string } {
  const text = bytes.toString('latin1');
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines.some((line) => !line.startsWith('#') && PRIVATE_KEY.test(line))) return { reason: 'holds a private key' };
  // A CR without its LF ends a line for other readers: behind a `#` it would hide a certificate.
  if (/\r(?!\n)/.test(text)) return { reason: 'holds something other than certificates' };
  const blocks: (string[] | undefined)[] = [];
  let body: string[] | undefined;
  for (const line of lines) {
    if (body !== undefined) {
      if (line === END) {
        blocks.push(body);
        body = undefined;
      } else body.push(line);
    } else if (line === BEGIN) body = [];
    else if (!(/^[ \t]*$/.test(line) || line.startsWith('#'))) return { reason: 'holds something other than certificates' };
  }
  // A block that never ends is a block that can't be read.
  if (body !== undefined) blocks.push(undefined);
  if (blocks.length === 0) return { reason: 'holds no certificate' };
  if (blocks.length > CA_MAX_CERTIFICATES) return { reason: 'holds more than 16 certificates' };
  const certificates: string[] = [];
  for (const [index, block] of blocks.entries()) {
    const unreadable = { reason: `holds a certificate that can't be read (block ${index + 1})` };
    if (block === undefined || !block.every((line) => /^[A-Za-z0-9+/=]*[ \t]*$/.test(line))) return unreadable;
    let certificate: X509Certificate;
    try {
      certificate = new X509Certificate(`${BEGIN}\n${block.join('\n')}\n${END}\n`);
    } catch {
      return unreadable;
    }
    // The block holds its certificate and nothing behind it: a second one there would be dropped without a word.
    if (!Buffer.from(block.join(''), 'base64').equals(certificate.raw)) return unreadable;
    if (!certificate.ca) return { reason: `holds a certificate that isn't a CA's (block ${index + 1})` };
    certificates.push(certificate.toString());
  }
  return { certificates };
}

/**
 * Read an HTTP upstream's files: each secret header's, in the order given, then the CA file. A failure refuses startup
 * with the file's number or kind, its path and fixed text, and zeroes what was already read. The caller zeroes the
 * returned bytes.
 *
 * An `Authorization` value with a space and no `scheme` is refused too, in both modes: it may bring its own scheme,
 * however written. The login test (`http-login.ts`) would replace the scheme along with the credential, so a server that takes any token of that scheme would refuse the
 * test's request for its form alone, and pass.
 */
export function readHttpUpstreamFiles(upstream: HttpUpstream): HttpUpstreamFiles {
  const reads: SecretHeaderRead[] = [];
  const refuse = (what: string, path: string, reason: string): Error =>
    new Error(`MCPack: upstream ${JSON.stringify(upstream.id)}: ${what} (${escapeForDisplay(path)}) ${reason}; see docs/proxy.md.`);
  try {
    for (const [index, header] of upstream.secretHeaders.entries()) {
      const read = readSecretHeaderFile(header.path, header.scheme);
      if (has(read, 'reason')) throw refuse(`secret file ${index + 1}`, header.path, read.reason);
      reads.push(bare({ ...header, ...read }));
      if (header.scheme === undefined && AUTHORIZATION.test(header.name) && read.value.includes(' ')) {
        // The name is one of two, so it may be shown; of the value nothing at all.
        throw new Error(
          `MCPack: upstream ${JSON.stringify(upstream.id)}: the file of secretHeaders.${header.name} starts with an authentication scheme; name it in scheme and keep only the credential in the file.`,
        );
      }
    }
    const { caFile } = upstream;
    if (caFile === undefined) return bare({ secretHeaders: Object.freeze(reads) });
    const file = readCaBytes(caFile);
    const parsed = has(file, 'reason') ? file : parseCaPem(file.bytes);
    if (has(parsed, 'reason')) {
      if (has(file, 'bytes')) file.bytes.fill(0);
      throw refuse('the CA file', caFile, parsed.reason);
    }
    const caBytes = has(file, 'bytes') ? file.bytes : undefined;
    return bare({ secretHeaders: Object.freeze(reads), ca: Object.freeze(parsed.certificates), ...(caBytes === undefined ? {} : { caBytes }) });
  } catch (error: unknown) {
    for (const read of reads) read.bytes.fill(0);
    throw error;
  }
}
