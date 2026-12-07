/**
 * JWS verification for OAuth/OIDC access tokens (compact serialization), with
 * only `node:crypto`. The rules are D-17-13 and the hardening of D-17-38:
 * an asymmetric algorithm allowlist with the key type, curve, size and
 * signature length bound to the algorithm; strict base64url; exact issuer;
 * numeric time claims with a clock skew; exactly one URL audience.
 *
 * Every refusal throws the SDK's `OAuthError` with `invalid_token` and a
 * fixed text that never contains a value from the token. The key set
 * (`keyFor`) comes from the caller; nothing here fetches, and keys or key
 * URLs inside the token (`jwk`, `x5c`, `jku`, `x5u`) are never read.
 * @since v2.0 (Phase 17)
 */
import { KeyObject, constants, verify } from 'node:crypto';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { SignatureCache } from './signature-cache.js';

// ─── Types ───

/**
 * The JWS algorithms this verifier can check. `none` and the HMAC algorithms
 * are not in this set and are never accepted, whatever the configuration says.
 * @since v2.0 (Phase 17)
 */
export type JwsAlgorithm = 'ES256' | 'ES384' | 'RS256' | 'PS256' | 'EdDSA';

/**
 * What the verifier needs to know about one trusted issuer.
 * @since v2.0 (Phase 17)
 */
export interface IssuerVerifyConfig {
  /** The issuer URL, compared with the token's `iss` exactly (no normalization). */
  issuer: string;
  /** The audiences (RFC 8707 resource URLs) this issuer's tokens may name. A token names exactly one. */
  audiences: readonly string[];
  /**
   * Accepted JWS header `typ` values (for example `at+jwt` and `JWT`), compared
   * as media types: a value without `/` means `application/<value>`, and ASCII
   * letter case is ignored. A missing `typ` is refused.
   */
  typ: readonly string[];
  /** Claims tried in order for `AuthInfo.clientId` (for example `client_id`, then `azp`). */
  clientIdClaims: readonly string[];
  /** Claims tried in order for `AuthInfo.scopes` (for example `scope`, then `scp`). */
  scopeClaims: readonly string[];
  /** When set, this claim's value is passed on as `AuthInfo.extra.tenant`. */
  tenantClaim?: string;
}

/**
 * Options for `verifyJws`. Values that could weaken a check (a negative or
 * non-finite clock skew, a size cap that is not a positive integer, a clock
 * that does not return a finite number) refuse every token.
 * @since v2.0 (Phase 17)
 */
export interface JwsVerifyOptions {
  /** Trusted issuers by exact issuer URL. */
  trusted: ReadonlyMap<string, IssuerVerifyConfig>;
  /** The issuer's verification key for `kid`, or `undefined` when there is none. */
  keyFor(issuer: string, kid: string, alg: JwsAlgorithm): Promise<KeyObject | undefined>;
  /** The algorithms accepted; names outside `JwsAlgorithm` are ignored. */
  algorithms: readonly JwsAlgorithm[];
  /** Allowed clock difference for `exp`, `nbf` and `iat`, in seconds. */
  clockSkewSeconds: number;
  /** The current time in milliseconds since the epoch. */
  now(): number;
  /** The longest token accepted, in bytes. */
  maxTokenBytes: number;
}

// ─── Refusals ───

/** The only texts a refusal carries. None of them includes a value from the token. */
const REFUSAL = Object.freeze({
  malformed: 'malformed token',
  algorithm: 'unsupported algorithm',
  type: 'unsupported token type',
  issuer: 'untrusted issuer',
  unknownKey: 'unknown signing key',
  keyMismatch: 'signing key does not fit the algorithm',
  signature: 'invalid signature',
  expired: 'token expired',
  notYetValid: 'token not yet valid',
  claims: 'invalid claims',
  audience: 'invalid audience',
  failed: 'token verification failed',
} as const);

type Refusal = (typeof REFUSAL)[keyof typeof REFUSAL];

function refuse(message: Refusal): never {
  throw new OAuthError(OAuthErrorCode.InvalidToken, message);
}

// ─── Algorithms and keys ───

const SUPPORTED: ReadonlySet<string> = new Set<JwsAlgorithm>(['ES256', 'ES384', 'RS256', 'PS256', 'EdDSA']);
const MIN_RSA_BITS = 2048;
/** RSA keys above this size are refused: verification cost grows with the modulus. */
export const MAX_RSA_BITS = 8192;
/** RSA public exponents must be below this (2^32); 65537 is the norm. */
const RSA_EXPONENT_LIMIT = 2n ** 32n;
/** RFC 7518 §3.5: the PS256 salt is as long as the SHA-256 output. */
const PS256_SALT_BYTES = 32;

/**
 * Whether `key` is a public key of the type, curve and size `alg` requires:
 * ES256 a P-256 EC key, ES384 a P-384 EC key, RS256 an RSA key and PS256 an
 * RSA or RSA-PSS key of 2048 to `MAX_RSA_BITS` bits with an odd public
 * exponent e, 3 <= e < 2^32, EdDSA an Ed25519 key. Secret
 * (`oct`) keys, private keys, anything that is not a `KeyObject` and any
 * algorithm outside `JwsAlgorithm` give `false`.
 * @since v2.0 (Phase 17)
 */
export function checkKeyForAlg(key: KeyObject, alg: JwsAlgorithm): boolean {
  if (!(key instanceof KeyObject) || key.type !== 'public') return false;
  const type = key.asymmetricKeyType;
  const details = key.asymmetricKeyDetails ?? {};
  const rsaBits = details.modulusLength ?? 0;
  const e = details.publicExponent;
  const rsaSized =
    rsaBits >= MIN_RSA_BITS &&
    rsaBits <= MAX_RSA_BITS &&
    typeof e === 'bigint' &&
    e % 2n === 1n &&
    e >= 3n &&
    e < RSA_EXPONENT_LIMIT;
  switch (alg) {
    case 'ES256':
      return type === 'ec' && details.namedCurve === 'prime256v1';
    case 'ES384':
      return type === 'ec' && details.namedCurve === 'secp384r1';
    case 'RS256':
      return type === 'rsa' && rsaSized;
    case 'PS256':
      return (type === 'rsa' || type === 'rsa-pss') && rsaSized;
    case 'EdDSA':
      return type === 'ed25519';
    default:
      return false;
  }
}

/** The exact signature length `alg` produces with `key` (ECDSA in IEEE P1363 form). */
function signatureBytes(alg: JwsAlgorithm, key: KeyObject): number {
  switch (alg) {
    case 'ES256':
    case 'EdDSA':
      return 64;
    case 'ES384':
      return 96;
    case 'RS256':
    case 'PS256':
      return Math.ceil((key.asymmetricKeyDetails?.modulusLength ?? 0) / 8);
  }
}

function verifySignature(alg: JwsAlgorithm, input: Buffer, key: KeyObject, signature: Buffer): boolean {
  switch (alg) {
    case 'ES256':
      return verify('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, signature);
    case 'ES384':
      return verify('sha384', input, { key, dsaEncoding: 'ieee-p1363' }, signature);
    case 'RS256':
      return verify('sha256', input, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
    case 'PS256':
      return verify(
        'sha256',
        input,
        { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: PS256_SALT_BYTES },
        signature,
      );
    case 'EdDSA':
      return verify(null, input, key, signature);
  }
}

// ─── Decoding ───

const SEGMENT = /^[A-Za-z0-9_-]+$/;
/** Strict UTF-8: invalid bytes throw, and a byte-order mark is kept (so JSON.parse refuses it). */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Decode one base64url segment strictly. Node's decoder drops characters
 * outside the alphabet and ignores stray trailing bits, so the characters
 * are checked first and the result must re-encode to the same text.
 */
function decodeSegment(segment: string): Buffer {
  if (!SEGMENT.test(segment)) refuse(REFUSAL.malformed);
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) refuse(REFUSAL.malformed);
  return bytes;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObject(bytes: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(UTF8.decode(bytes));
  } catch {
    refuse(REFUSAL.malformed);
  }
  if (!isObject(value)) refuse(REFUSAL.malformed);
  return value;
}

/** An own property only, so a claim name like `constructor` never reads `Object.prototype`. */
function own(object: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(object, name) ? object[name] : undefined;
}

function isNumericDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A `typ` value as the media type it names (RFC 7515 §4.1.9): without a `/`
 * it means `application/<typ>`, and media type names are case-insensitive
 * (RFC 6838 §4.2), so ASCII letters are lowercased. Only ASCII: `toLowerCase`
 * would also fold characters such as the Kelvin sign into ASCII letters.
 * Nothing is trimmed and parameters are kept, so they must match verbatim.
 */
function typMediaType(typ: string): string {
  const full = typ.includes('/') ? typ : `application/${typ}`;
  return full.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}

// ─── Options ───

function validOptions(opts: JwsVerifyOptions, nowMs: unknown): boolean {
  return (
    Array.isArray(opts.algorithms) &&
    Number.isFinite(opts.clockSkewSeconds) &&
    opts.clockSkewSeconds >= 0 &&
    Number.isSafeInteger(opts.maxTokenBytes) &&
    opts.maxTokenBytes > 0 &&
    Number.isFinite(nowMs)
  );
}

function validConfig(config: IssuerVerifyConfig): boolean {
  return (
    Array.isArray(config.audiences) &&
    Array.isArray(config.typ) &&
    Array.isArray(config.clientIdClaims) &&
    Array.isArray(config.scopeClaims) &&
    (config.tenantClaim === undefined || typeof config.tenantClaim === 'string')
  );
}

// ─── Claims for AuthInfo ───

/** The first configured client-ID claim the token carries; it must be a string. `''` when none is present. */
function clientIdOf(payload: Record<string, unknown>, names: readonly string[]): string {
  for (const name of names) {
    if (!Object.hasOwn(payload, name)) continue;
    const value = payload[name];
    if (typeof value !== 'string') refuse(REFUSAL.claims);
    return value;
  }
  return '';
}

/**
 * The first configured scope claim the token carries: a space-separated
 * string or an array of strings. Any other type refuses the token rather than
 * falling through to the next claim.
 */
function scopesOf(payload: Record<string, unknown>, names: readonly string[]): string[] {
  for (const name of names) {
    if (!Object.hasOwn(payload, name)) continue;
    const value = payload[name];
    if (typeof value === 'string') return value.split(' ').filter((scope) => scope.length > 0);
    if (Array.isArray(value) && value.every((scope) => typeof scope === 'string')) return [...(value as string[])];
    refuse(REFUSAL.claims);
  }
  return [];
}

// ─── verifyJws ───

/**
 * Verify a compact-serialized JWS access token and return the SDK's
 * `AuthInfo`:
 * - `token`: the input; `clientId`: the first of `clientIdClaims` the token
 *   carries, else `''`; `scopes`: from the first of `scopeClaims` it carries
 * - `expiresAt`: `exp`; `resource`: the one audience as a `URL`
 * - `extra`: `{ iss, sub, act, aud (raw), tenant (when `tenantClaim` is set),
 *   claims (a frozen shallow copy of the payload) }`
 *
 * Checks, in order: size cap; three strict base64url segments; header (JSON
 * object, allowlisted `alg`, string `kid`, no `crit`); payload (JSON object);
 * exact `iss` among `trusted`; header `typ` in the issuer's list (as RFC 7515
 * media types); the key from
 * `keyFor` fits the algorithm; signature length and value; numeric `exp`
 * (required), `nbf` and `iat` (optional) against `now()` with the skew;
 * exactly one audience that is a URL and one of the issuer's audiences.
 *
 * Throws `OAuthError(invalid_token)` with a fixed text for every refusal,
 * including unexpected errors and invalid options.
 * @since v2.0 (Phase 17)
 */
export async function verifyJws(token: string, opts: JwsVerifyOptions): Promise<AuthInfo> {
  return verifyJwsCached(token, opts, undefined);
}

/**
 * `verifyJws` with a verified-signature cache (internal; `createOidcVerifier`
 * builds one per verifier). Every check runs as in `verifyJws`; only the
 * public-key operation is skipped when `cache` holds the token's signature
 * as verified under the very key `keyFor` serves for it now. A token is added
 * to `cache` only after every check has passed.
 * @since v2.0 (Phase 17)
 */
export async function verifyJwsCached(token: string, opts: JwsVerifyOptions, cache: SignatureCache | undefined): Promise<AuthInfo> {
  try {
    return await check(token, opts, cache);
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    refuse(REFUSAL.failed);
  }
}

async function check(token: unknown, opts: JwsVerifyOptions, cache: SignatureCache | undefined): Promise<AuthInfo> {
  const nowMs = opts.now();
  if (!validOptions(opts, nowMs)) refuse(REFUSAL.failed);

  // Shape. Every allowed character is one byte, so `length` bounds the bytes.
  if (typeof token !== 'string' || token.length > opts.maxTokenBytes) refuse(REFUSAL.malformed);
  const segments = token.split('.');
  if (segments.length !== 3) refuse(REFUSAL.malformed);
  const [headerSegment, payloadSegment, signatureSegment] = segments as [string, string, string];
  const headerBytes = decodeSegment(headerSegment);
  const payloadBytes = decodeSegment(payloadSegment);
  const signature = decodeSegment(signatureSegment);

  // Header. `jku`, `x5u`, `jwk` and `x5c` are never read.
  const header = parseObject(headerBytes);
  const alg = own(header, 'alg');
  if (typeof alg !== 'string' || !SUPPORTED.has(alg) || !opts.algorithms.includes(alg as JwsAlgorithm)) {
    refuse(REFUSAL.algorithm);
  }
  const algorithm = alg as JwsAlgorithm;
  const kid = own(header, 'kid');
  if (typeof kid !== 'string' || kid.length === 0) refuse(REFUSAL.malformed);
  if (Object.hasOwn(header, 'crit')) refuse(REFUSAL.malformed);

  // Payload and issuer.
  const payload = parseObject(payloadBytes);
  const iss = own(payload, 'iss');
  if (typeof iss !== 'string') refuse(REFUSAL.issuer);
  const config = opts.trusted.get(iss);
  if (config === undefined || config.issuer !== iss) refuse(REFUSAL.issuer);
  if (!validConfig(config)) refuse(REFUSAL.failed);
  const typ = own(header, 'typ');
  if (typeof typ !== 'string') refuse(REFUSAL.type);
  const mediaType = typMediaType(typ);
  if (!config.typ.some((entry) => typeof entry === 'string' && typMediaType(entry) === mediaType)) {
    refuse(REFUSAL.type);
  }

  // Key and signature.
  let key: unknown;
  try {
    key = await opts.keyFor(iss, kid, algorithm);
  } catch {
    refuse(REFUSAL.unknownKey);
  }
  if (key === undefined || key === null) refuse(REFUSAL.unknownKey);
  if (!checkKeyForAlg(key as KeyObject, algorithm)) refuse(REFUSAL.keyMismatch);
  const publicKey = key as KeyObject;
  if (signature.length !== signatureBytes(algorithm, publicKey)) refuse(REFUSAL.signature);
  // A cache hit replaces only the public-key operation; every check below still runs.
  const digest = cache?.digest(token);
  const cached = digest !== undefined && cache!.hit(digest, publicKey, nowMs);
  let valid = cached;
  if (!cached) {
    try {
      valid = verifySignature(algorithm, Buffer.from(`${headerSegment}.${payloadSegment}`, 'ascii'), publicKey, signature);
    } catch {
      valid = false;
    }
  }
  if (!valid) refuse(REFUSAL.signature);

  // Time claims: numbers only. Each comparison accepts only when it is true.
  const nowSeconds = nowMs / 1000;
  const skew = opts.clockSkewSeconds;
  const exp = own(payload, 'exp');
  if (!isNumericDate(exp)) refuse(REFUSAL.claims);
  if (!(nowSeconds < exp + skew)) refuse(REFUSAL.expired);
  if (Object.hasOwn(payload, 'nbf')) {
    const nbf = payload.nbf;
    if (!isNumericDate(nbf)) refuse(REFUSAL.claims);
    if (!(nbf - skew <= nowSeconds)) refuse(REFUSAL.notYetValid);
  }
  if (Object.hasOwn(payload, 'iat')) {
    const iat = payload.iat;
    if (!isNumericDate(iat)) refuse(REFUSAL.claims);
    if (!(iat - skew <= nowSeconds)) refuse(REFUSAL.notYetValid);
  }

  // Audience: one string (or a one-element array), a URL, listed for this issuer.
  const rawAud = own(payload, 'aud');
  const aud: unknown = Array.isArray(rawAud) ? (rawAud.length === 1 ? rawAud[0] : undefined) : rawAud;
  if (typeof aud !== 'string' || !URL.canParse(aud) || !config.audiences.includes(aud)) refuse(REFUSAL.audience);
  const resource = new URL(aud);

  const extra: Record<string, unknown> = {
    iss,
    sub: own(payload, 'sub'),
    act: own(payload, 'act'),
    aud: rawAud,
    claims: Object.freeze({ ...payload }),
  };
  if (config.tenantClaim !== undefined) extra.tenant = own(payload, config.tenantClaim);

  const info: AuthInfo = {
    token,
    clientId: clientIdOf(payload, config.clientIdClaims),
    scopes: scopesOf(payload, config.scopeClaims),
    expiresAt: exp,
    resource,
    extra,
  };
  // Every check passed: only now is the signature remembered.
  if (digest !== undefined && !cached) cache!.add(digest, publicKey, exp * 1000, nowMs);
  return info;
}
