/**
 * `@llvs/mcpack-oidc`: the OIDC/JWKS bearer-token verifier for `@llvs/mcpack`.
 *
 * `createOidcVerifier` validates every option when it is built (a
 * misconfiguration throws at startup, never as per-request 401s), runs OIDC
 * discovery once per issuer, and returns an `OAuthTokenVerifier` whose
 * `verifyAccessToken` is `verifyJws` with one `JwksCache` per issuer. All
 * state lives in the returned verifier; nothing is kept at module scope.
 * @since v2.0 (Phase 17)
 */
import type { OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { verifyJwsCached } from './jws.js';
import type { IssuerVerifyConfig, JwsAlgorithm, JwsVerifyOptions } from './jws.js';
import { JwksCache, isAllowedUrl } from './jwks.js';
import { DiscoveryError, fetchIssuerMetadata } from './discovery.js';
import type { IssuerMetadata } from './discovery.js';
import { SIGNATURE_CACHE_BOUNDS, SignatureCache } from './signature-cache.js';

export { checkKeyForAlg, verifyJws } from './jws.js';
export type { IssuerVerifyConfig, JwsAlgorithm, JwsVerifyOptions } from './jws.js';

// ─── Public types ───

/**
 * One trusted issuer.
 * @since v2.0 (Phase 17)
 */
export interface OidcIssuerOptions {
  /** The issuer URL, compared exactly with the token's `iss` and the discovery document's `issuer`. */
  issuer: string;
  /** The audiences (RFC 8707 resource URLs) this issuer's tokens may name; a token names exactly one. */
  audiences: readonly string[];
  /** The key set URL. Without it, discovery is required and supplies `jwks_uri`. */
  jwksUri?: string;
  /** Fetch the discovery document at creation (default true). `false` requires `jwksUri`. */
  discovery?: boolean;
  /** Accepted header `typ` values, compared as RFC 7515 media types. Default `['at+jwt', 'JWT']`. */
  typ?: readonly string[];
  /** Claims tried in order for the client ID. Default `['client_id', 'azp']`. */
  clientIdClaims?: readonly string[];
  /** Claims tried in order for the scopes. Default `['scope', 'scp']`. */
  scopeClaims?: readonly string[];
  /** A claim copied to `AuthInfo.extra.tenant`. */
  tenantClaim?: string;
}

/**
 * Options for `createOidcVerifier`. Defaults and accepted ranges are listed
 * in the README; values outside them throw at creation.
 * @since v2.0 (Phase 17)
 */
export interface OidcVerifierOptions {
  issuers: readonly OidcIssuerOptions[];
  /** Default `['ES256', 'RS256']`. */
  algorithms?: readonly JwsAlgorithm[];
  /** Default 60; 0 to 300. */
  clockSkewSeconds?: number;
  /** Default 30 000; 1 000 to 86 400 000, and at most `maxKeyAgeMs`. */
  minRefetchIntervalMs?: number;
  /** Default 600 000; 1 000 to 86 400 000. */
  maxKeyAgeMs?: number;
  /** Default 5 000; 100 to 30 000. Bounds every discovery and key set fetch, body included. */
  timeoutMs?: number;
  /** Default 65 536; 1 024 to 1 048 576. */
  maxResponseBytes?: number;
  /** Default 16 384; 1 024 to 65 536. */
  maxTokenBytes?: number;
  /** Allow `http:` issuers, key sets and audiences on localhost, 127.0.0.1 or [::1]. Tests only. Default false. */
  allowInsecureLocalhost?: boolean;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Milliseconds since the epoch. Default `Date.now`. */
  now?: () => number;
  /**
   * The verified-signature cache: on by default; `false` turns it off. It
   * remembers only that a token's signature verified under one key, so a
   * repeated token skips the public-key operation; every other check still
   * runs on every call. `maxEntries`: default 1 024, 1 to 65 536. `maxTtlMs`:
   * default 300 000, 1 000 to 3 600 000. See the README.
   */
  verifiedTokenCache?: { maxEntries?: number; maxTtlMs?: number } | false;
}

/**
 * What discovery reported for an issuer. Empty when discovery was off or
 * failed, or when the document had no usable `subject_types_supported`.
 * @since v2.0 (Phase 17)
 */
export interface OidcIssuerMetadata {
  readonly subjectTypesSupported?: readonly string[];
}

/**
 * The SDK's `OAuthTokenVerifier`, plus the discovery metadata MCPack's
 * identity configuration reads for its startup checks.
 * @since v2.0 (Phase 17)
 */
export interface OidcVerifier extends OAuthTokenVerifier {
  /** One entry per configured issuer, keyed by the exact issuer URL. Read-only. */
  readonly metadata: ReadonlyMap<string, OidcIssuerMetadata>;
  /** Discovery fetches made at creation, and key set fetches made so far. */
  fetchCounts(): { jwks: number; discovery: number };
}

// ─── Defaults and bounds ───

const SUPPORTED_ALGORITHMS: readonly JwsAlgorithm[] = ['ES256', 'ES384', 'RS256', 'PS256', 'EdDSA'];
const DEFAULT_ALGORITHMS: readonly JwsAlgorithm[] = ['ES256', 'RS256'];
const DEFAULT_TYP: readonly string[] = ['at+jwt', 'JWT'];
const DEFAULT_CLIENT_ID_CLAIMS: readonly string[] = ['client_id', 'azp'];
const DEFAULT_SCOPE_CLAIMS: readonly string[] = ['scope', 'scp'];

interface Bound {
  readonly fallback: number;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
}

const BOUNDS = {
  clockSkewSeconds: { fallback: 60, min: 0, max: 300, integer: false },
  minRefetchIntervalMs: { fallback: 30_000, min: 1_000, max: 86_400_000, integer: true },
  maxKeyAgeMs: { fallback: 600_000, min: 1_000, max: 86_400_000, integer: true },
  timeoutMs: { fallback: 5_000, min: 100, max: 30_000, integer: true },
  maxResponseBytes: { fallback: 65_536, min: 1_024, max: 1_048_576, integer: true },
  maxTokenBytes: { fallback: 16_384, min: 1_024, max: 65_536, integer: true },
} as const satisfies Record<string, Bound>;

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'issuers',
  'algorithms',
  'allowInsecureLocalhost',
  'fetch',
  'now',
  'verifiedTokenCache',
  ...Object.keys(BOUNDS),
]);
const CACHE_KEYS: ReadonlySet<string> = new Set(Object.keys(SIGNATURE_CACHE_BOUNDS));
const ISSUER_KEYS: ReadonlySet<string> = new Set([
  'issuer',
  'audiences',
  'jwksUri',
  'discovery',
  'typ',
  'clientIdClaims',
  'scopeClaims',
  'tenantClaim',
]);
/** A `typ` value: printable ASCII, no leading or trailing space. */
const TYP_VALUE = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;

// ─── Option reading ───

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === undefined || value === null) return String(value);
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

function refuse(path: string, rule: string, value: unknown): never {
  throw new Error(`MCPack: createOidcVerifier ${path} must be ${rule}, but it is ${describe(value)}.`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(object: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(object, name) ? object[name] : undefined;
}

function refuseUnknownKeys(object: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) refuse(`${path}${JSON.stringify(key)}`, 'a known option', key);
  }
}

function readNumber(opts: Record<string, unknown>, name: keyof typeof BOUNDS): number {
  const bound: Bound = BOUNDS[name];
  const value = own(opts, name);
  if (value === undefined) return bound.fallback;
  const kind = bound.integer ? 'an integer' : 'a number';
  if (typeof value !== 'number' || !Number.isFinite(value) || (bound.integer && !Number.isInteger(value)) || value < bound.min || value > bound.max) {
    refuse(name, `${kind} from ${bound.min} to ${bound.max}`, value);
  }
  return value;
}

function readBoolean(object: Record<string, unknown>, name: string, path: string, fallback: boolean): boolean {
  const value = own(object, name);
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') refuse(path, 'a boolean', value);
  return value;
}

/** A frozen copy of a string list; `nonEmpty` refuses `[]`, and each entry must pass `check`. */
function readList(
  value: unknown,
  path: string,
  rule: string,
  check: (entry: unknown) => boolean,
  opts: { nonEmpty: boolean; unique: boolean },
): readonly string[] {
  if (!Array.isArray(value) || (opts.nonEmpty && value.length === 0)) refuse(path, `a${opts.nonEmpty ? ' non-empty' : 'n'} array of ${rule}`, value);
  const list: unknown[] = Array.from(value);
  list.forEach((entry, i) => {
    if (!check(entry)) refuse(`${path}[${i}]`, rule, entry);
    if (opts.unique && list.indexOf(entry) !== i) refuse(`${path}[${i}]`, `${rule}, listed once`, entry);
  });
  return Object.freeze(list as string[]);
}

const nonEmptyString = (entry: unknown): boolean => typeof entry === 'string' && entry !== '';

interface IssuerSettings {
  readonly config: IssuerVerifyConfig;
  readonly jwksUri: string | undefined;
  readonly discover: boolean;
}

interface Settings {
  readonly issuers: readonly IssuerSettings[];
  readonly algorithms: readonly JwsAlgorithm[];
  readonly clockSkewSeconds: number;
  readonly minRefetchIntervalMs: number;
  readonly maxKeyAgeMs: number;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly maxTokenBytes: number;
  readonly allowInsecureLocalhost: boolean;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  /** `false` when the verified-signature cache is off. */
  readonly verifiedTokenCache: { readonly maxEntries: number; readonly maxTtlMs: number } | false;
}

/** `verifiedTokenCache`: `false`, or an object with only known keys, each an integer within its bound. */
function readCacheOptions(input: Record<string, unknown>): Settings['verifiedTokenCache'] {
  const raw = own(input, 'verifiedTokenCache');
  if (raw === false) return false;
  if (raw !== undefined && !isObject(raw)) refuse('verifiedTokenCache', 'false or an object', raw);
  const object = raw ?? {};
  refuseUnknownKeys(object, CACHE_KEYS, 'verifiedTokenCache.');
  const read = (name: keyof typeof SIGNATURE_CACHE_BOUNDS): number => {
    const bound = SIGNATURE_CACHE_BOUNDS[name];
    const value = own(object, name);
    if (value === undefined) return bound.fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < bound.min || value > bound.max) {
      refuse(`verifiedTokenCache.${name}`, `an integer from ${bound.min} to ${bound.max}`, value);
    }
    return value;
  };
  return Object.freeze({ maxEntries: read('maxEntries'), maxTtlMs: read('maxTtlMs') });
}

function readIssuer(raw: unknown, i: number, allowInsecureLocalhost: boolean, seen: Set<string>): IssuerSettings {
  const path = `issuers[${i}]`;
  if (!isObject(raw)) refuse(path, 'an object', raw);
  refuseUnknownKeys(raw, ISSUER_KEYS, `${path}.`);
  const urlRule = `an absolute https: URL${allowInsecureLocalhost ? ' (or http: on a loopback host)' : ''}`;
  const issuer = own(raw, 'issuer');
  if (!isAllowedUrl(issuer, { allowInsecureLocalhost, allowQuery: false })) {
    refuse(`${path}.issuer`, `${urlRule} with no credentials, query or fragment`, issuer);
  }
  if (seen.has(issuer)) refuse(`${path}.issuer`, 'an issuer listed once', issuer);
  seen.add(issuer);
  const audiences = readList(
    own(raw, 'audiences'),
    `${path}.audiences`,
    `${urlRule} with no credentials, query or fragment`,
    (entry) => isAllowedUrl(entry, { allowInsecureLocalhost, allowQuery: false }),
    { nonEmpty: true, unique: true },
  );
  const jwksUri = own(raw, 'jwksUri');
  if (jwksUri !== undefined && !isAllowedUrl(jwksUri, { allowInsecureLocalhost, allowQuery: true })) {
    refuse(`${path}.jwksUri`, `${urlRule} with no credentials or fragment`, jwksUri);
  }
  const discover = readBoolean(raw, 'discovery', `${path}.discovery`, true);
  if (!discover && jwksUri === undefined) refuse(`${path}.jwksUri`, 'set when discovery is false', jwksUri);
  const typRaw = own(raw, 'typ');
  const typ =
    typRaw === undefined
      ? DEFAULT_TYP
      : readList(typRaw, `${path}.typ`, 'media type names', (entry) => typeof entry === 'string' && TYP_VALUE.test(entry), {
          nonEmpty: true,
          unique: false,
        });
  const claimList = (name: string, fallback: readonly string[]): readonly string[] => {
    const value = own(raw, name);
    return value === undefined
      ? fallback
      : readList(value, `${path}.${name}`, 'non-empty claim names', nonEmptyString, { nonEmpty: false, unique: false });
  };
  const clientIdClaims = claimList('clientIdClaims', DEFAULT_CLIENT_ID_CLAIMS);
  const scopeClaims = claimList('scopeClaims', DEFAULT_SCOPE_CLAIMS);
  const tenantClaim = own(raw, 'tenantClaim');
  if (tenantClaim !== undefined && !nonEmptyString(tenantClaim)) refuse(`${path}.tenantClaim`, 'a non-empty claim name', tenantClaim);
  const config: IssuerVerifyConfig = Object.freeze({
    issuer,
    audiences,
    typ,
    clientIdClaims,
    scopeClaims,
    ...(tenantClaim !== undefined ? { tenantClaim: tenantClaim as string } : {}),
  });
  return Object.freeze({ config, jwksUri: jwksUri as string | undefined, discover });
}

function readOptions(input: unknown): Settings {
  if (!isObject(input)) refuse('options', 'an object', input);
  refuseUnknownKeys(input, OPTION_KEYS, 'option ');
  const allowInsecureLocalhost = readBoolean(input, 'allowInsecureLocalhost', 'allowInsecureLocalhost', false);
  const rawIssuers = own(input, 'issuers');
  if (!Array.isArray(rawIssuers) || rawIssuers.length === 0) refuse('issuers', 'a non-empty array', rawIssuers);
  const seen = new Set<string>();
  const issuers = Object.freeze(Array.from(rawIssuers as unknown[], (raw, i) => readIssuer(raw, i, allowInsecureLocalhost, seen)));
  const rawAlgorithms = own(input, 'algorithms');
  const algorithms =
    rawAlgorithms === undefined
      ? DEFAULT_ALGORITHMS
      : (readList(rawAlgorithms, 'algorithms', `one of ${SUPPORTED_ALGORITHMS.join(', ')}`, (entry) =>
          SUPPORTED_ALGORITHMS.includes(entry as JwsAlgorithm),
        { nonEmpty: true, unique: true }) as readonly JwsAlgorithm[]);
  const minRefetchIntervalMs = readNumber(input, 'minRefetchIntervalMs');
  const maxKeyAgeMs = readNumber(input, 'maxKeyAgeMs');
  if (minRefetchIntervalMs > maxKeyAgeMs) {
    refuse('minRefetchIntervalMs', `at most maxKeyAgeMs (${maxKeyAgeMs})`, minRefetchIntervalMs);
  }
  const fetchImpl = own(input, 'fetch') ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') refuse('fetch', 'a function (or the global fetch must exist)', fetchImpl);
  const now = own(input, 'now') ?? Date.now;
  if (typeof now !== 'function') refuse('now', 'a function', now);
  const sample: unknown = (now as () => unknown)();
  if (typeof sample !== 'number' || !Number.isFinite(sample)) refuse('now()', 'a finite number of milliseconds', sample);
  return Object.freeze({
    issuers,
    algorithms,
    clockSkewSeconds: readNumber(input, 'clockSkewSeconds'),
    minRefetchIntervalMs,
    maxKeyAgeMs,
    timeoutMs: readNumber(input, 'timeoutMs'),
    maxResponseBytes: readNumber(input, 'maxResponseBytes'),
    maxTokenBytes: readNumber(input, 'maxTokenBytes'),
    allowInsecureLocalhost,
    fetch: fetchImpl as typeof fetch,
    now: now as () => number,
    verifiedTokenCache: readCacheOptions(input),
  });
}

// ─── Read-only metadata ───

class ReadonlyMetadataMap extends Map<string, OidcIssuerMetadata> {
  constructor(entries: Iterable<readonly [string, OidcIssuerMetadata]>) {
    super();
    for (const [issuer, metadata] of entries) super.set(issuer, metadata);
    Object.freeze(this);
  }

  override set(): this {
    throw new TypeError('MCPack: the OIDC verifier metadata is read-only.');
  }

  override delete(): boolean {
    throw new TypeError('MCPack: the OIDC verifier metadata is read-only.');
  }

  override clear(): void {
    throw new TypeError('MCPack: the OIDC verifier metadata is read-only.');
  }
}

// ─── createOidcVerifier ───

/** `now`, never below the latest value it has returned (fix/19-iv14). */
function nonDecreasing(now: () => number): () => number {
  let highWater = Number.NEGATIVE_INFINITY;
  return () => {
    const time = now();
    if (time > highWater) highWater = time;
    return highWater;
  };
}

/**
 * Build a token verifier for the configured issuers.
 *
 * Every option is validated first, and anything invalid or out of range
 * throws `MCPack: createOidcVerifier …` before any network request. Then
 * discovery runs once per issuer (unless `discovery: false`):
 * - the document must name the issuer exactly, or creation rejects;
 * - its `jwks_uri` is used unless `jwksUri` is configured;
 * - if discovery fails and `jwksUri` is configured, creation continues
 *   without subject-type metadata and logs one line; without `jwksUri`,
 *   creation rejects with an error naming the issuer.
 * Key sets are fetched on first use, never at creation.
 * @since v2.0 (Phase 17)
 */
export async function createOidcVerifier(opts: OidcVerifierOptions): Promise<OidcVerifier> {
  const settings = readOptions(opts);
  const fetchOptions = {
    fetch: settings.fetch,
    timeoutMs: settings.timeoutMs,
    maxBytes: settings.maxResponseBytes,
    allowInsecureLocalhost: settings.allowInsecureLocalhost,
  };
  let discoveryFetches = 0;
  const discovered = await Promise.allSettled(
    settings.issuers.map(async ({ config, discover }): Promise<IssuerMetadata | undefined> => {
      if (!discover) return undefined;
      discoveryFetches += 1;
      return fetchIssuerMetadata(config.issuer, fetchOptions);
    }),
  );

  // The verifier's clock (fix/19-iv14): `now`, never below the latest value it returned (the gate clock's rule,
  // D-18-51). A backward step of the system clock can't make an expired token or a verified signature valid again.
  const now = nonDecreasing(settings.now);
  // One verified-signature cache per verifier, cleared whenever any key set is fetched.
  const signatures = settings.verifiedTokenCache === false ? undefined : new SignatureCache(settings.verifiedTokenCache);
  const onKeysChanging = (): void => signatures?.clear();
  const caches = new Map<string, JwksCache>();
  const trusted = new Map<string, IssuerVerifyConfig>();
  const metadata: Array<readonly [string, OidcIssuerMetadata]> = [];
  settings.issuers.forEach(({ config, jwksUri: configuredJwksUri }, i) => {
    const outcome = discovered[i]!;
    let document: IssuerMetadata | undefined;
    if (outcome.status === 'fulfilled') {
      document = outcome.value;
    } else {
      const error: unknown = outcome.reason;
      const mismatch = error instanceof DiscoveryError && error.kind === 'issuer-mismatch';
      if (configuredJwksUri === undefined || mismatch || !(error instanceof DiscoveryError)) throw error;
      console.warn(
        `MCPack: OIDC discovery failed for issuer ${JSON.stringify(config.issuer)} (${error.kind}: ${error.outcome}); ` +
          'using the configured jwksUri. No subject-type metadata is available for this issuer.',
      );
    }
    const jwksUri = configuredJwksUri ?? (document as IssuerMetadata).jwksUri;
    caches.set(
      config.issuer,
      new JwksCache({
        jwksUri,
        fetch: settings.fetch,
        now,
        minRefetchIntervalMs: settings.minRefetchIntervalMs,
        maxAgeMs: settings.maxKeyAgeMs,
        timeoutMs: settings.timeoutMs,
        maxBytes: settings.maxResponseBytes,
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        algorithms: settings.algorithms,
        issuer: config.issuer,
        onKeysChanging,
      }),
    );
    trusted.set(config.issuer, config);
    const types = document?.subjectTypesSupported;
    metadata.push([config.issuer, Object.freeze(types === undefined ? {} : { subjectTypesSupported: types })]);
  });

  // verifyJws asks only for trusted issuers, and every trusted issuer has a cache.
  const keyFor: JwsVerifyOptions['keyFor'] = async (issuer, kid, alg) => caches.get(issuer)?.keyFor(kid, alg);
  const jwsOptions: JwsVerifyOptions = Object.freeze({
    trusted,
    keyFor,
    algorithms: settings.algorithms,
    clockSkewSeconds: settings.clockSkewSeconds,
    now,
    maxTokenBytes: settings.maxTokenBytes,
  });

  return Object.freeze({
    verifyAccessToken: (token: string) => verifyJwsCached(token, jwsOptions, signatures),
    metadata: new ReadonlyMetadataMap(metadata),
    fetchCounts: () => ({
      jwks: [...caches.values()].reduce((sum, cache) => sum + cache.fetchCount, 0),
      discovery: discoveryFetches,
    }),
  });
}
