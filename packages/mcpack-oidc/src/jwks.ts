/**
 * The issuer key cache (JWKS) and the hardened fetch it shares with OIDC
 * discovery (D-17-13, D-17-38; threats TM-05 and TM-01; prototype finding
 * P-19).
 *
 * - Concurrent misses share one fetch, and a fetch (successful or not) starts
 *   a minimum interval during which an unknown `kid` is refused without
 *   fetching. Random `kid` values therefore cannot drive a refetch storm.
 * - Keys older than the maximum age are never served, so a retired key
 *   disappears once the cache refreshes (or stops working if it can't). A key
 *   set's age counts from the moment its fetch started, the earliest its
 *   content can date from, so a key retired while a fetch is in flight is
 *   never served past one maximum age from that request (fix/19-iv14, R2).
 * - Ages are measured on two clocks, and the larger counts (fix/19-iv14,
 *   R1): the system clock `now()`, which never goes backwards here (never
 *   below the latest value read, the gate clock's rule, D-18-51), and the
 *   monotonic clock. A backward step of the system clock (WSL2's time sync
 *   steps it back about 2.6 s every 32 s) can't shorten a key's age: the
 *   monotonic clock keeps counting. A forward step or a suspend (the
 *   monotonic clock stops) still ages keys through the system clock. Where
 *   the monotonic clock runs fast, keys expire early, which fails closed.
 * - Fetches are HTTPS-only (loopback HTTP only behind an explicit test
 *   switch), refuse redirects, have a hard timeout covering the body too,
 *   cap the body size and require a JSON media type and strict UTF-8 JSON.
 * - Every failure becomes "no key" for the caller, never an exception, and
 *   one diagnostic line naming only fixed facts (the configured issuer, the
 *   failure class and the fetch outcome). Response bodies are never logged.
 * @since v2.0 (Phase 17)
 */
import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { MAX_RSA_BITS, checkKeyForAlg } from './jws.js';
import type { JwsAlgorithm } from './jws.js';

// ─── URLs ───

/** Hosts on which plain `http:` is allowed, and only with `allowInsecureLocalhost`. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Printable ASCII without spaces: anything else in a configured URL is refused. */
const URL_CHARACTERS = /^[\x21-\x7E]+$/;

/**
 * Whether `value` is a URL this package may fetch from or trust as an
 * identifier: printable ASCII, absolute, `https:` (or `http:` on a loopback
 * host when `allowInsecureLocalhost` is set), no credentials and no fragment.
 * A query is allowed only when `allowQuery` is set.
 * @since v2.0 (Phase 17)
 */
export function isAllowedUrl(
  value: unknown,
  opts: { readonly allowInsecureLocalhost: boolean; readonly allowQuery: boolean },
): value is string {
  if (typeof value !== 'string' || !URL_CHARACTERS.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  const schemeOk =
    url.protocol === 'https:' || (url.protocol === 'http:' && opts.allowInsecureLocalhost && LOOPBACK_HOSTS.has(url.hostname));
  if (!schemeOk || url.username !== '' || url.password !== '' || value.includes('#')) return false;
  return opts.allowQuery || !value.includes('?');
}

// ─── Hardened fetch ───

/**
 * Why a fetch was refused. `failure` is the class (`fetch`: no usable answer;
 * `response`: an answer that is not an acceptable JSON document;
 * `document`: JSON that is not what was asked for). `outcome` is a fixed text
 * that may carry numbers (a status, a size, a time) but never response content.
 * @since v2.0 (Phase 17)
 */
export interface FetchFailure {
  readonly failure: 'fetch' | 'response' | 'document';
  readonly outcome: string;
}

/** @since v2.0 (Phase 17) */
export type FetchJsonResult = { readonly ok: true; readonly value: unknown } | ({ readonly ok: false } & FetchFailure);

/** @since v2.0 (Phase 17) */
export interface FetchJsonOptions {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** Strict UTF-8: invalid bytes throw, and a byte-order mark is kept (so JSON.parse refuses it). */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const JSON_TYPES = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)$/;

function failed(failure: FetchFailure['failure'], outcome: string): FetchJsonResult {
  return { ok: false, failure, outcome };
}

function timedOut(timeoutMs: number): FetchJsonResult {
  return failed('fetch', `no complete answer within ${timeoutMs} ms`);
}

/** A `Content-Type` naming JSON (`application/json` or `application/*+json`), parameters allowed. */
function isJsonMediaType(value: string | null): boolean {
  if (value === null) return false;
  const essence = (value.split(';')[0] ?? '').trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return JSON_TYPES.test(essence);
}

/** undici reports `redirect: 'error'` as a TypeError whose cause mentions the redirect. */
function isRedirectError(error: unknown): boolean {
  const cause: unknown = (error as { cause?: unknown } | null)?.cause;
  const message: unknown = (cause as { message?: unknown } | null)?.message;
  return typeof message === 'string' && /redirect/i.test(message);
}

/** The first size of the body buffer; it at least doubles from there, never past the cap. */
const INITIAL_BODY_BYTES = 4 * 1024;
const NO_BYTES = Buffer.alloc(0);

/**
 * The body, or undefined once it passes `maxBytes` (the rest is cancelled,
 * not read). Each chunk is copied into one buffer this function owns, which
 * grows geometrically and never past `maxBytes`. No chunk object is kept, so
 * memory follows the bytes received however small the chunks are (QA W4-L3,
 * the same fix as readLimitedBody's F-1). A chunk that is not bytes throws.
 */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer | undefined> {
  if (response.body === null) return NO_BYTES;
  const reader = response.body.getReader();
  let body = NO_BYTES;
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return body.subarray(0, size);
    if (!(value instanceof Uint8Array)) throw new TypeError('MCPack: a response body chunk is not bytes.');
    const needed = size + value.byteLength;
    if (needed > maxBytes) {
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    if (needed > body.length) {
      const grown = Buffer.alloc(Math.min(maxBytes, Math.max(needed, body.length * 2, INITIAL_BODY_BYTES)));
      body.copy(grown, 0, 0, size);
      body = grown;
    }
    body.set(value, size);
    size = needed;
  }
}

async function readJson(url: string, opts: FetchJsonOptions, signal: AbortSignal): Promise<FetchJsonResult> {
  let response: Response;
  try {
    response = await opts.fetch(url, {
      redirect: 'error',
      signal,
      headers: { accept: 'application/json, application/jwk-set+json' },
    });
  } catch (error) {
    if (signal.aborted) return timedOut(opts.timeoutMs);
    return failed('fetch', isRedirectError(error) ? 'redirect refused' : 'request failed (connection or TLS)');
  }
  try {
    const early = earlyRefusal(response, opts.maxBytes);
    if (early !== undefined) {
      response.body?.cancel().catch(() => undefined);
      return early;
    }
    const bytes = await readCapped(response, opts.maxBytes);
    if (bytes === undefined) return failed('response', `body larger than ${opts.maxBytes} bytes`);
    let value: unknown;
    try {
      value = JSON.parse(UTF8.decode(bytes));
    } catch {
      return failed('response', 'body is not valid JSON');
    }
    return { ok: true, value };
  } catch {
    if (signal.aborted) return timedOut(opts.timeoutMs);
    return failed('response', 'body could not be read');
  }
}

/** Refusals decided from the status line and headers alone. */
function earlyRefusal(response: Response, maxBytes: number): FetchJsonResult | undefined {
  if (response.redirected) return failed('fetch', 'redirect refused');
  if (response.status !== 200) return failed('response', `HTTP status ${response.status}`);
  if (!isJsonMediaType(response.headers.get('content-type'))) return failed('response', 'content type is not JSON');
  const declared = response.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return failed('response', `body larger than ${maxBytes} bytes`);
  }
  return undefined;
}

/**
 * GET `url` and parse a JSON body, hardened: `redirect: 'error'`, a hard
 * timeout over the whole exchange (it holds even if `fetch` ignores the abort
 * signal), only status 200 with a JSON media type, a body cap enforced while
 * reading, strict UTF-8 and JSON. Never throws: a failure is a result.
 * @since v2.0 (Phase 17)
 */
export async function fetchJson(url: string, opts: FetchJsonOptions): Promise<FetchJsonResult> {
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const deadline = new Promise<FetchJsonResult>((resolve) => {
    signal.addEventListener('abort', () => resolve(timedOut(opts.timeoutMs)), { once: true });
  });
  return Promise.race([readJson(url, opts, signal), deadline]);
}

// ─── Key import ───

/** Defined in jws.ts (checkKeyForAlg enforces it); re-exported so existing imports keep working. */
export { MAX_RSA_BITS };
const KEY_TYPES: ReadonlySet<string> = new Set(['EC', 'RSA', 'OKP']);
/** Members only a private or symmetric JWK has. A key set that publishes one is broken; such keys are refused. */
const PRIVATE_MEMBERS: readonly string[] = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];

interface CachedKey {
  readonly key: KeyObject;
  /** The JWK's `alg`, when it declares one. */
  readonly alg: string | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(object: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(object, name) ? object[name] : undefined;
}

/**
 * One JWK as a usable signing key, or undefined. Kept only when: it has a
 * non-empty `kid`; `kty` is EC, RSA or OKP (never `oct`); it has no private
 * members; `use` is absent or `sig`; `key_ops`, if present, includes
 * `verify`; `alg`, if present, is one of `algorithms`; Node can import it;
 * an RSA modulus is at most `MAX_RSA_BITS`; and it fits (`checkKeyForAlg`,
 * which also bounds the RSA size and public exponent) at least one allowed algorithm (its own `alg` when it declares one).
 */
function toSigningKey(jwk: unknown, algorithms: readonly JwsAlgorithm[]): { kid: string; cached: CachedKey } | undefined {
  if (!isObject(jwk)) return undefined;
  const kid = own(jwk, 'kid');
  const kty = own(jwk, 'kty');
  const use = own(jwk, 'use');
  const ops = own(jwk, 'key_ops');
  const alg = own(jwk, 'alg');
  if (typeof kid !== 'string' || kid === '' || typeof kty !== 'string' || !KEY_TYPES.has(kty)) return undefined;
  if (PRIVATE_MEMBERS.some((member) => Object.hasOwn(jwk, member))) return undefined;
  if (use !== undefined && use !== 'sig') return undefined;
  if (ops !== undefined && !(Array.isArray(ops) && ops.includes('verify'))) return undefined;
  if (alg !== undefined && (typeof alg !== 'string' || !algorithms.includes(alg as JwsAlgorithm))) return undefined;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return undefined;
  }
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) > MAX_RSA_BITS) return undefined;
  const usable = algorithms.some((a) => (alg === undefined || alg === a) && checkKeyForAlg(key, a));
  return usable ? { kid, cached: { key, alg: alg as string | undefined } } : undefined;
}

/** The usable keys of a JWK set by `kid`, or undefined when the document is not a JWK set. */
function readKeySet(value: unknown, algorithms: readonly JwsAlgorithm[]): Map<string, CachedKey[]> | undefined {
  const keys = isObject(value) ? own(value, 'keys') : undefined;
  if (!Array.isArray(keys)) return undefined;
  const byKid = new Map<string, CachedKey[]>();
  for (const jwk of keys) {
    const imported = toSigningKey(jwk, algorithms);
    if (imported === undefined) continue;
    const list = byKid.get(imported.kid);
    if (list === undefined) byKid.set(imported.kid, [imported.cached]);
    else list.push(imported.cached);
  }
  return byKid;
}

// ─── JwksCache ───

/** A moment on the cache's two clocks (R1). */
interface Instant {
  readonly system: number;
  readonly monotonic: number;
}

/** Before any fetch: every age since it is +Infinity. */
const NEVER: Instant = Object.freeze({ system: Number.NEGATIVE_INFINITY, monotonic: Number.NEGATIVE_INFINITY });

/**
 * Options for `JwksCache`. Times are in milliseconds; `now()` returns
 * milliseconds since the epoch.
 * @since v2.0 (Phase 17)
 */
export interface JwksCacheOptions {
  jwksUri: string;
  fetch: typeof fetch;
  /** The system clock; the cache never reads less than the latest value it has read (see the module comment). */
  now: () => number;
  /** The monotonic clock (ms); default `performance.now()`. Ages count by the larger of the two (R1). */
  monotonic?: () => number;
  /** After any fetch, misses are refused without fetching for this long. */
  minRefetchIntervalMs: number;
  /** Keys loaded longer ago than this are never served. */
  maxAgeMs: number;
  timeoutMs: number;
  maxBytes: number;
  /** Allow `http:` JWKS URLs on localhost, 127.0.0.1 or [::1] (tests only). */
  allowInsecureLocalhost: boolean;
  algorithms: readonly JwsAlgorithm[];
  /** The configured issuer, named in diagnostics. Nothing else from the cache is logged. */
  issuer?: string;
  /**
   * Called when a key set fetch starts and again when its keys replace the
   * cached ones. The verifier clears its verified-signature cache here.
   */
  onKeysChanging?: () => void;
}

function requireNumber(value: unknown, name: string): void {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error(`MCPack: JwksCache ${name} must be a positive integer.`);
  }
}

/**
 * One issuer's signing keys, fetched on demand (see the module comment).
 * `keyFor` never throws and never fetches more than once per
 * `minRefetchIntervalMs`, however many callers miss at once.
 * @since v2.0 (Phase 17)
 */
export class JwksCache {
  readonly #jwksUri: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #minRefetchIntervalMs: number;
  readonly #maxAgeMs: number;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #algorithms: readonly JwsAlgorithm[];
  readonly #issuer: string;
  readonly #monotonic: () => number;
  #keys: ReadonlyMap<string, readonly CachedKey[]> = new Map();
  /** When the fetch that loaded `#keys` started (R2). */
  #loadedAt: Instant = NEVER;
  #lastFetchAt: Instant = NEVER;
  /** The latest system time read (R1). */
  #highWater = Number.NEGATIVE_INFINITY;
  #inflight: Promise<void> | undefined;
  #fetchCount = 0;
  readonly #onKeysChanging: () => void;

  constructor(opts: JwksCacheOptions) {
    if (typeof opts.allowInsecureLocalhost !== 'boolean') {
      throw new Error('MCPack: JwksCache allowInsecureLocalhost must be a boolean.');
    }
    if (!isAllowedUrl(opts.jwksUri, { allowInsecureLocalhost: opts.allowInsecureLocalhost, allowQuery: true })) {
      throw new Error(
        'MCPack: JwksCache jwksUri must be an absolute https: URL (http: only on a loopback host with ' +
          'allowInsecureLocalhost) with no credentials or fragment.',
      );
    }
    requireNumber(opts.minRefetchIntervalMs, 'minRefetchIntervalMs');
    requireNumber(opts.maxAgeMs, 'maxAgeMs');
    requireNumber(opts.timeoutMs, 'timeoutMs');
    requireNumber(opts.maxBytes, 'maxBytes');
    if (!Array.isArray(opts.algorithms)) throw new Error('MCPack: JwksCache algorithms must be an array.');
    if (typeof opts.fetch !== 'function' || typeof opts.now !== 'function') {
      throw new Error('MCPack: JwksCache fetch and now must be functions.');
    }
    if (opts.monotonic !== undefined && typeof opts.monotonic !== 'function') {
      throw new Error('MCPack: JwksCache monotonic must be a function.');
    }
    this.#monotonic = opts.monotonic ?? ((): number => performance.now());
    if (opts.onKeysChanging !== undefined && typeof opts.onKeysChanging !== 'function') {
      throw new Error('MCPack: JwksCache onKeysChanging must be a function.');
    }
    this.#onKeysChanging = opts.onKeysChanging ?? ((): void => undefined);
    this.#jwksUri = opts.jwksUri;
    this.#fetch = opts.fetch;
    this.#now = opts.now;
    this.#minRefetchIntervalMs = opts.minRefetchIntervalMs;
    this.#maxAgeMs = opts.maxAgeMs;
    this.#timeoutMs = opts.timeoutMs;
    this.#maxBytes = opts.maxBytes;
    this.#algorithms = Object.freeze([...opts.algorithms]);
    this.#issuer = opts.issuer ?? '(unnamed)';
  }

  /** JWKS fetches started so far, successful or not. */
  get fetchCount(): number {
    return this.#fetchCount;
  }

  /**
   * The key for `kid` that fits `alg`, or undefined: unknown kid, no key
   * that fits, more than one that fits (ambiguous), keys past their maximum
   * age, or a failed fetch. Never throws.
   */
  async keyFor(kid: string, alg: JwsAlgorithm): Promise<KeyObject | undefined> {
    try {
      if (this.#fresh()) {
        const hit = this.#select(kid, alg);
        if (hit !== undefined) return hit;
      }
      // A miss or stale keys: join the fetch in flight, or start one if the interval allows.
      if (this.#inflight === undefined && this.#since(this.#lastFetchAt) < this.#minRefetchIntervalMs) return undefined;
      this.#inflight ??= this.#refresh().finally(() => {
        this.#inflight = undefined;
      });
      await this.#inflight;
      return this.#fresh() ? this.#select(kid, alg) : undefined;
    } catch {
      return undefined;
    }
  }

  #fresh(): boolean {
    return this.#since(this.#loadedAt) < this.#maxAgeMs;
  }

  /** Now on both clocks (R1): the system clock never below the latest value read, and the monotonic clock. */
  #instant(): Instant {
    const now = this.#now();
    if (now > this.#highWater) this.#highWater = now;
    return { system: this.#highWater, monotonic: this.#monotonic() };
  }

  /** Time since `then`, by whichever clock says more (R1); +Infinity since `NEVER`. */
  #since(then: Instant): number {
    const now = this.#instant();
    return Math.max(now.system - then.system, now.monotonic - then.monotonic);
  }

  #select(kid: string, alg: JwsAlgorithm): KeyObject | undefined {
    if (!this.#algorithms.includes(alg)) return undefined;
    const fits = (this.#keys.get(kid) ?? []).filter(
      (cached) => (cached.alg === undefined || cached.alg === alg) && checkKeyForAlg(cached.key, alg),
    );
    return fits.length === 1 ? fits[0]!.key : undefined;
  }

  async #refresh(): Promise<void> {
    // R2: the keys this fetch returns are as old as the request, not the response.
    const startedAt = this.#instant();
    this.#lastFetchAt = startedAt;
    this.#fetchCount += 1;
    this.#onKeysChanging();
    const result = await fetchJson(this.#jwksUri, { fetch: this.#fetch, timeoutMs: this.#timeoutMs, maxBytes: this.#maxBytes });
    if (!result.ok) {
      this.#report(result);
      return;
    }
    const keys = readKeySet(result.value, this.#algorithms);
    if (keys === undefined) {
      this.#report({ failure: 'document', outcome: 'not a JWK set (no "keys" array)' });
      return;
    }
    this.#onKeysChanging();
    this.#keys = keys;
    this.#loadedAt = startedAt;
  }

  #report(failure: FetchFailure): void {
    console.warn(
      `MCPack: OIDC key set refresh failed for issuer ${JSON.stringify(this.#issuer)} ` +
        `(${failure.failure}: ${failure.outcome}); unknown kids and keys past their maximum age ` +
        'are refused until a refresh succeeds.',
    );
  }
}
